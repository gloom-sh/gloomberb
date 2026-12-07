import type { CliCommandDef } from "../../../types/plugin";
import type { Quote } from "../../../types/financials";
import { withMarketData } from "../../context";
import { takeOption, takeFlagOption } from "../command-utils";
import { isQuoteStaleForCurrentSession } from "../../../market-data/quotes/freshness";
import { quotedFxPair, fxRateDigits } from "../../../utils/currency-pair";
import { isoDateOption, isoDateToday } from "../../../utils/calendar-date";
import { apiClient } from "../../../api-client";
import { type FxCloseReading, dailyFxLeg, fxCloseOnDate } from "../../../market-data/fx-closes";
import { zonedDateTimeParts } from "../../../utils/zoned-date-time";
import type { CliResultColumn } from "../../result";
import { fxInterventionLatestNote } from "../../../market-data/fx-interventions";
import { formatReaderClockLabel, formatReaderMoment, formatUtcDayTime, parseInstant, readerZoneLabel } from "../../../utils/utc-time";
import { rowsFreshness } from "../../freshness";
import { readFxQuoteRate, fxPairListing, fxQuoteRateObservation, fxQuoteRateMove, METAL_NAMES } from "../../fx-quote-rate";
import { quoteBarNotes } from "../../../market-data/quotes/intraday-bar";
import { isPesoDollarPair, loadPesoDollarRates, pesoDollarRatesJson, pesoDollarRateLines } from "../../peso-dollar-rates";
import { controlledSpotRate, controlledSpotRateNote } from "../../../market-data/depositary-pair";
import { providerMissReason } from "../../../sources/provider-errors";
import type { MarketContext } from "../../types";
import { errorMessage } from "../../quote-answer";
import { parseFxArgs, crossRate, type FxQuotedFigure, describeFxRate, describeFxLegs, fxUnitRate, fxSideCode, describeFxConversion, type FxRequest, FX_USAGE, formatFxRate, formatFxAmount } from "../../fx-pair";
import { formatSignedPercent, parseForwardTenor, shortRateFor, impliedForward, forwardCarry, IMPLIED_FORWARD_LABEL, shortRateGrowthText, formatForwardPoints, describeShortRate, describeCarrySides } from "../../fx-forward";
import { unavailableOnServer } from "../../../plugins/builtin/shared/cloud-resource";
import { loadInterventionsFor } from "./shared";

/** `fx`'s forward form, for its usage line. */
export const FX_FORWARD_USAGE = "fx [amount] <base>/<quote> --forward <tenor>";

/** Saturday or Sunday, for a YYYY-MM-DD day. */
function isWeekendDay(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/**
 * `fx --date`: a past day as YYYY-MM-DD, or today on a weekend, which reads the
 * Friday close; a weekday's close is not in yet, so today is refused then, as
 * is a day ahead.
 */
function readFxDate(value: string, ctx: Parameters<CliCommandDef["execute"]>[1]): string {
  let date: string;
  try {
    date = isoDateOption(value, "date");
  } catch (error) {
    return ctx.fail(error instanceof Error ? error.message : String(error));
  }
  if (!date) return ctx.fail("--date takes a day, such as --date 2026-09-02.");
  const today = isoDateToday();
  // A weekend has no close of its own, so today's, on a Saturday or a Sunday, is the Friday close, which is final.
  if (date > today || (date === today && !isWeekendDay(date))) {
    return ctx.fail(`${date} has no daily close yet: --date takes a day before today (${today} UTC), or today on a weekend.`, "Without --date, fx gives the latest rate.");
  }
  return date;
}

/**
 * What the source line says of a day's FX closes: when they were taken, on
 * the reader's clock and New York's (`daily FX close at 05:00 SGT, 17:00 ET`),
 * when the service says, as for the days it sums from hourly bars. An older
 * day is its source's own day bar, whose cutoff the source does not state
 * and which moves with it (21:00 UTC one season, 20:00 UTC another), so the
 * line says that rather than a time.
 */
function fxCloseBasis(closedAt: ReadonlyArray<string | undefined>): string {
  if (closedAt.length === 0) return "daily FX close";
  if (closedAt.some((at) => !at)) return "daily FX close: the source's day bar, no cutoff time published";
  const clock = (at: string) => {
    const time = parseInstant(at);
    const newYork = zonedDateTimeParts(time, "America/New_York");
    const pad = (value: number) => String(value).padStart(2, "0");
    // On the reader's clock, and New York's beside it, where the close is cut, unless that is the reader's.
    const reader = formatReaderClockLabel(time);
    return readerZoneLabel(time) === "ET" ? reader : `${reader}, ${pad(newYork.hour)}:${pad(newYork.minute)} ET`;
  };
  return `daily FX close at ${[...new Set(closedAt.map((at) => clock(at!)))].join(" and ")}`;
}

/**
 * `fx <pair> --date <day>`: the rate at that day's daily FX closes, read as
 * a position's purchase-date cost reads them (`fxCloseOnDate`): each
 * currency's USD pair at its close of the day, or of the last trading day
 * before it, which the answer then says, crossed through USD as the latest
 * rate is.
 */
async function runFxOnDate(
  parsed: Exclude<ReturnType<typeof parseFxArgs>, { error: string }>,
  date: string,
  args: readonly string[],
  market: MarketContext,
  ctx: Parameters<CliCommandDef["execute"]>[1],
) {
  const { request, amount, toUsdByDefault } = parsed;
  const { currency, baseCurrency } = request;
  const history = market.fxHistory ?? apiClient;
  const codes = [...new Set([currency, baseCurrency].filter((code) => code !== "USD"))];
  const legs = new Map<string, FxCloseReading>([["USD", { rate: 1, date }]]);
  if (currency !== baseCurrency) {
    for (const code of codes) {
      const leg = dailyFxLeg(code);
      if (!leg) return ctx.fail(`${code} has no daily FX closes to read a rate for ${date} from.`);
      let reading: FxCloseReading | null;
      try {
        reading = await fxCloseOnDate(leg, date, history);
      } catch (error) {
        return ctx.fail(`The daily ${code} FX closes could not be read.`, error instanceof Error ? error.message : String(error));
      }
      if (!reading) {
        return ctx.fail(`No ${leg.invert ? `USD/${code}` : `${code}/USD`} daily close in the week up to ${date}.`,
          "Without --date, fx gives the latest rate.");
      }
      legs.set(code, reading);
    }
  }
  const from = legs.get(currency), into = legs.get(baseCurrency);
  // Converted at the closes as sent, never at a rounded rate; the line names each close it used.
  const rate = currency === baseCurrency ? 1 : crossRate(from?.rate, into?.rate);
  const closes: FxQuotedFigure[] = codes.flatMap((code) => {
    const leg = dailyFxLeg(code), close = legs.get(code)?.close;
    return leg && close != null ? [{ pair: leg.invert ? `USD/${code}` : `${code}/USD`, figure: close }] : [];
  });
  const rateLine = closes.length > 1
    ? `${describeFxRate(request, rate)}  ·  ${describeFxLegs(closes)}`
    : describeFxRate(request, rate, closes[0]);
  // A cross is as old as its older close; a weekend or holiday reads the trading day before it.
  const closeDate = [...legs.values()].map((leg) => leg.date).sort()[0]!;
  // When the closes were taken (17:00 New York), or that the source does not say: a central bank's fixing is another time.
  const basis = fxCloseBasis(codes.map((code) => legs.get(code)?.closedAt));
  // A minor unit (ZAc) is converted at its fraction of the major currency's close; the row is in the unit typed.
  const unitRate = fxUnitRate(request, rate);
  const converted = amount == null ? null : amount * unitRate;
  const row = {
    ...fxRowSides(request, rate), rate: unitRate, asOf: closeDate, stale: false, inverse: 1 / unitRate, date,
    ...(amount == null ? {} : { amount, converted }),
  };
  const warnings = [
    ...request.readAs ?? [],
    ...closeDate < date ? [[...legs.values()].some((leg) => leg.copiedClose === date)
      // The source repeated the day's open as its close and nothing rebuilt it: no close of that day is known.
      ? `No daily close on ${date}: the source repeated that day's open as its close. This is the close of ${closeDate}, the trading day before it.`
      : `No daily close on ${date}, a weekend or market holiday: this is the close of ${closeDate}, the trading day before it.`] : [],
    ...fxDefaultUsdWarning(toUsdByDefault && amount != null, fxSideCode(request, "currency"), args[0]!.trim(), ` --date ${date}`),
  ];
  ctx.printResult({
    data: [row],
    // A past close is what was asked for, never stale.
    freshness: rowsFreshness([], { status: "not-a-feed", basis, asOf: closeDate }),
    warnings: warnings.length > 0 ? warnings : undefined,
  }, {
    text: () => amount == null && !request.units ? rateLine : `${describeFxConversion(request, amount ?? 1, rate)}\n${rateLine}`,
    exportIdentity: { symbolOrSeries: row.pair, currencyOrUnit: `${row.baseCurrency} per ${row.currency}`, interval: "1day" },
    columns: fxSpotColumns({ historical: true, hasAmount: amount != null }),
  });
}

function fxDefaultUsdWarning(enabled: boolean | undefined, code: string, rawAmount: string, extra = "", forward = false): string[] {
  if (!enabled) return [];
  return [forward
    ? `No second currency given, so ${code} is priced against USD; for another, write fx ${rawAmount} ${code}/<to>${extra}.`
    : `No target currency given, so ${code} is converted to USD; for another, write fx ${rawAmount} ${code}/<to>${extra}.`];
}

function fxSpotColumns({ historical = false, hasMove = false, hasAmount = false }): CliResultColumn<Record<string, unknown>>[] {
  return [
    { key: "currency", header: "Currency" },
    { key: "baseCurrency", header: "Base" },
    { key: "rate", header: "Rate", align: "right" },
    ...(historical ? [{ key: "date", header: "Date" }, { key: "asOf", header: "Close" }] : [{ key: "asOf", header: "As Of" }]),
    { key: "stale", header: "Stale" },
    { key: "pair", header: "Pair" },
    { key: "inverse", header: "Inverse", align: "right" },
    ...(hasMove ? [
      { key: "changePercent", header: "Chg %", align: "right" as const },
      { key: "previousClose", header: "Previous close", align: "right" as const },
    ] : []),
    ...(hasAmount ? [
      { key: "amount", header: "Amount", align: "right" as const },
      { key: "converted", header: "Converted", align: "right" as const },
    ] : []),
  ];
}

/**
 * The sides of an `fx` row as typed: a minor unit's code (ZAc/USD) where one
 * was, with the major pair its rate is read from beside it.
 */
function fxRowSides(request: FxRequest, majorRate: number) {
  const currency = fxSideCode(request, "currency"), baseCurrency = fxSideCode(request, "baseCurrency");
  return {
    currency, baseCurrency, pair: `${currency}/${baseCurrency}`,
    ...request.units ? { majorPair: `${request.currency}/${request.baseCurrency}`, majorRate } : {},
  };
}

/**
 * What one unit of `quote` (a forward's quote currency) is worth in the
 * reader's currency at spot, to show a carry in it: 1 when they are the same,
 * the forward's own spot inverted when the reader's is the pair's base,
 * otherwise the pair's own quote. Null when no conversion is needed; the
 * sentence saying why it is missing when no quote came back.
 */
async function carryInCurrency(
  quote: string,
  reader: string,
  base: string,
  spot: number,
  market: MarketContext,
  forceRefresh: boolean | undefined,
): Promise<{ rate: number; text: string } | { missing: string } | null> {
  if (reader === quote) return null;
  const marketText = (rate: number) => {
    const quoted = quotedFxPair(quote, reader, rate);
    return `${quoted.pair} ${quoted.rate.toFixed(fxRateDigits(quoted.pair.slice(4), quoted.rate))}`;
  };
  if (reader === base) return { rate: 1 / spot, text: marketText(1 / spot) };
  // A failed read is said in the carry's warning, with the reason it gave; the forward itself stands.
  const read = await readFxQuoteRate(quote, reader, (targets, options) => market.dataProvider.getQuotesBatch(targets, options),
    { forceRefresh: forceRefresh === true }).catch((error: unknown) => ({ failed: errorMessage(error) }));
  if (read && "rate" in read) return { rate: read.rate, text: marketText(read.rate) };
  const reason = read && "failed" in read && read.failed ? ` (${read.failed})` : "";
  return { missing: `The carry is not shown in ${reader}, your base currency: no ${quote}/${reader} rate came back${reason}.` };
}

/**
 * `USD/MXN -0.68% on the day (previous close 18.75924)`: the move of the pair
 * as markets quote it, as `quote` gives it, whichever way round it was asked.
 */
function describeFxMove(currency: string, baseCurrency: string, rate: number, move: { percent: number; previousRate: number }): string {
  const now = quotedFxPair(currency, baseCurrency, rate);
  const before = quotedFxPair(currency, baseCurrency, move.previousRate);
  const percent = (now.rate / before.rate - 1) * 100;
  return `${now.pair} ${formatSignedPercent(percent, 2)} on the day (previous close ${before.rate.toFixed(fxRateDigits(before.pair.slice(4), before.rate))})`;
}

export async function runFx(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const dateOption = takeOption(args, "--date");
  const { given: forwardAsked, value: forwardOption } = takeFlagOption(args, "--forward");
  // `fx USD/BRL --forward` and `fx --forward USD/BRL` name no tenor: say what --forward takes, never print spot alone
  // or the bare usage line.
  if (forwardAsked && (!forwardOption?.trim() || (args.length === 0 && !/^\s*\d/.test(forwardOption)))) {
    const pair = args.length ? args.join(" ") : forwardOption?.trim() || "<base>/<quote>";
    ctx.fail("--forward takes a tenor: 30d, 2w, 3m, up to 1y.", `For the 3-month forward: gloom fx ${pair} --forward 3m`);
  }
  if (args.length === 0) ctx.fail(`Usage: gloom ${FX_USAGE}`);
  // A forward is implied from today's spot and the latest short rates, which are all Gloom Cloud serves.
  if (dateOption != null && forwardOption != null) {
    ctx.fail(
      "fx --forward does not take --date: the forward is implied from today's spot and the latest short rates, and past short rates are not served.",
      `For that day's close: gloom fx ${args.join(" ")} --date ${dateOption}. For today's forward, drop --date.`,
    );
  }
  const date = dateOption == null ? null : readFxDate(dateOption, ctx);
  const tenor = forwardOption == null ? null : parseForwardTenor(forwardOption);
  if (tenor && "error" in tenor) ctx.fail(tenor.error, `Usage: gloom ${FX_FORWARD_USAGE}`);
  await withMarketData(ctx, async (market) => {
    const parsed = parseFxArgs(args, market.config.baseCurrency);
    if ("error" in parsed) return ctx.fail(parsed.error, `Usage: gloom ${forwardOption == null ? FX_USAGE : FX_FORWARD_USAGE}`);
    if (date) return runFxOnDate(parsed, date, args, market, ctx);
    const { request, amount, toUsdByDefault } = parsed;
    const { currency, baseCurrency } = request;
    const pair = `${currency}/${baseCurrency}`;
    // A forward is a pair of currencies; pence or cents have none of their own.
    if (tenor && request.units) {
      const typed = `${fxSideCode(request, "currency")}/${fxSideCode(request, "baseCurrency")}`;
      ctx.fail(`Forwards are on currencies, not their minor units: ${typed} is quoted as ${pair}.`, `gloom fx ${pair} --forward ${forwardOption}`);
    }
    if (tenor && currency === baseCurrency) ctx.fail(`${pair} has no forward: both sides are ${currency}.`, `Usage: gloom ${FX_FORWARD_USAGE}`);
    // A carry is on an amount held: zero or less holds nothing, and a sign would turn who earns it around.
    if (tenor && amount != null && !(amount > 0)) {
      ctx.fail(`The carry is on an amount above zero; ${args[0]!.trim()} is not.`,
        `For the forward alone, drop the amount: gloom fx ${pair} --forward ${forwardOption}.`);
    }
    // The short rates are read alongside spot. A failed read is held as a value, not left to reject
    // unobserved while spot loads, and is raised where the forward needs the rates.
    const shortRates = tenor && !("error" in tenor) ? apiClient.getCloudShortRates().then(
      (payload) => ({ payload }),
      (error: unknown) => ({ error: unavailableOnServer(error, "Forwards are not available from Gloom Cloud yet: it serves no short rates.") }),
    ) : null;
    // A yen pair's rate names Japan's latest intervention in it; a conversion is about the amount, not the pair.
    const interventionPair = amount == null && !tenor && currency !== baseCurrency && (currency === "JPY" || baseCurrency === "JPY")
      ? { base: currency, quote: baseCurrency } : null;
    const interventions = loadInterventionsFor(interventionPair, market);
    // The pair's own quote, as `quote` and the FX board read it; a pair with none is crossed through the dollar.
    const now = Date.now();
    const read = await readFxQuoteRate(currency, baseCurrency, (targets, options) => market.dataProvider.getQuotesBatch(targets, options),
      { forceRefresh: ctx.cliOptions.refresh, now });
    if (read && "missing" in read) {
      // A reason the data service gave for a missing quote (spot gold is not quoted) says more than the generic line;
      // a symbol that names nothing (USDXYZ=X) or a source with nothing to say (No quote provider available) does not.
      const reason = read.errors.map((error) => providerMissReason(error)
        ?? (typeof error === "string" && !/^(?:Not a ticker|No quote provider)\b|unavailable/i.test(error) ? error : undefined)).find(Boolean);
      if (reason) ctx.fail(reason);
      ctx.fail(
        `Exchange rate unavailable for ${read.missing.join(" and ")}.`,
        `No quote came back for ${fxPairListing(currency, baseCurrency).symbol}${currency !== "USD" && baseCurrency !== "USD" ? " or the dollar pairs it crosses from" : ""}. Check the ISO code.`,
      );
    }
    const quoted = read && !("missing" in read) ? read : null;
    // A conversion uses the quote as sent (or the cross of the dollar pairs as sent), never a rounded rate,
    // and the rate line prints each figure it used.
    const rate = quoted ? quoted.rate : 1;
    const observation = quoted ? fxQuoteRateObservation(quoted, now) : null;
    const asOf = observation && Number.isFinite(observation.updatedAt) ? new Date(observation.updatedAt).toISOString() : null;
    // A rate older than its feed's delay is stale, as `quote` says of the same quote.
    const stale = observation?.stale === true;
    // A minor unit (ZAc) is converted at its fraction of the major currency's rate; the row is in the unit typed.
    const unitRate = fxUnitRate(request, rate);
    const converted = amount == null ? null : amount * unitRate;
    // The day's move, as `quote` gives the pair's: against the previous daily close.
    const move = quoted ? fxQuoteRateMove(quoted) : null;
    const row = {
      ...fxRowSides(request, rate), rate: unitRate, asOf, stale, inverse: 1 / unitRate,
      ...(move ? { changePercent: move.percent, previousClose: move.previousRate } : {}),
      ...(quoted ? { quotes: quoted.quotes.map(({ symbol }) => symbol), ...(quoted.viaUsd ? { via: "USD" } : {}) } : {}),
      ...(quoted?.derivedFrom ? { derived: true, derivedFrom: quoted.derivedFrom } : {}),
      ...(amount == null ? {} : { amount, converted }),
    };
    // The closing line is the quote's own, as `quote` prints it: its time, and stale once older than the feed's delay.
    const freshness = observation ? rowsFreshness([observation], undefined, undefined, now) : undefined;
    // A rate that is its pair's bar says which bar, and a stale one why it stands; --refresh says when it found nothing newer.
    const rateNotes = (quoted?.quotes ?? []).flatMap(({ symbol, quote }) => [
      ...quoteBarNotes(symbol, quote, now),
      ...ctx.cliOptions.refresh && !quote.staleReason && isQuoteStaleForCurrentSession(quote, now)
        ? [`${symbol}: --refresh found no newer quote than ${formatReaderMoment(quote.lastUpdated, now)}.`] : [],
    ]);
    if (tenor && shortRates && !("error" in tenor)) {
      const read = await shortRates;
      if ("error" in read) throw read.error;
      const { rates } = read.payload;
      // BASE/QUOTE: the forward needs the rate of each; a missing one is named, never filled in.
      const base = shortRateFor(currency, rates);
      const quote = shortRateFor(baseCurrency, rates);
      const missing = [base, quote].flatMap((lookup) => "error" in lookup ? [lookup.error] : []);
      if ("error" in base || "error" in quote) {
        return ctx.fail(`No ${tenor.label} forward for ${pair}. ${missing.join(" ")}`, "The forward is implied from both currencies' short rates by covered interest parity.");
      }
      const implied = impliedForward(rate, tenor.days, base.rate, quote.rate);
      const forwardDate = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + tenor.days * 86_400_000).toISOString().slice(0, 10);
      const rateFields = (short: typeof base.rate) => ({
        currency: short.currency, name: short.name, tenor: short.tenor, value: short.value, asOf: short.asOf,
        dayCountBasis: short.dayCountBasis, ...(short.compounding ? { compounding: short.compounding } : {}),
        publisher: short.publisher, sourceUrl: short.sourceUrl, stale: short.stale,
        ...(short.attribution ? { attribution: short.attribution } : {}),
      });
      // A publisher's licence asks for its attribution wherever its rate is shown (MAS's SORA).
      const attributions = [...new Set([base.rate, quote.rate].flatMap((short) => short.attribution
        ? [`${short.name}: ${short.attribution.text.replace(/\.$/, "")} (${short.attribution.licenceUrl}).`] : []))];
      const staleRates = [base.rate, quote.rate].filter((short) => short.stale)
        .map((short) => `${short.name} (${short.currency}) is the last copy read, dated ${short.asOf ?? "undated"}; its source could not be read since.`);
      // With an amount, the carry: the forward points on it over the tenor, in the quote currency and in the
      // reader's base currency at spot, and the side that earns it.
      const carry = amount == null ? null : forwardCarry(amount, implied);
      const readerCurrency = market.config.baseCurrency;
      const carryConversion = carry ? await carryInCurrency(baseCurrency, readerCurrency, currency, rate, market, ctx.cliOptions.refresh) : null;
      const forwardRow = {
        pair, tenor: tenor.label, days: tenor.days, forwardDate, spot: rate, spotAsOf: asOf, forward: implied.forward,
        points: implied.points, pointSize: implied.pointSize, premiumPercent: implied.premiumPercent, annualizedPercent: implied.annualizedPercent,
        baseRate: rateFields(base.rate), quoteRate: rateFields(quote.rate), method: "covered interest parity", label: IMPLIED_FORWARD_LABEL,
        ...(carry ? {
          amount, carry: carry.value, carryCurrency: baseCurrency, carryEarnedBy: carry.earnedBy,
          ...(carryConversion && "rate" in carryConversion
            ? { carryConverted: carry.value * carryConversion.rate, carryConvertedCurrency: readerCurrency, carryConversionRate: carryConversion.rate }
            : {}),
        } : {}),
      };
      const growth = (short: typeof base.rate) => shortRateGrowthText(short, tenor.days);
      const compoundedOverBusinessDays = [base.rate, quote.rate].filter((short) => short.compounding === "business-252").map((short) => short.name);
      const compoundedDaily = [base.rate, quote.rate].filter((short) => short.compounding === "daily-365").map((short) => short.name);
      const simple = [base.rate, quote.rate].filter((short) => !short.compounding).map((short) => short.name);
      // How each leg grows, named: a compounded rate by how it compounds, the rest as simple interest.
      const growthNote = [
        ...compoundedOverBusinessDays.length > 0
          ? [`${compoundedOverBusinessDays.join(" and ")} compounds over business days (252 a year, taken as 252/365 of the ${tenor.days} days)`] : [],
        ...compoundedDaily.length > 0 ? [`${compoundedDaily.join(" and ")} compounds daily on ACT/365`] : [],
        ...simple.length === 2 ? [`each rate earns simple interest over the ${tenor.days} days`]
          : simple.length === 1 ? [`${simple[0]} earns simple interest`] : [],
      ].join(", ");
      // A currency typed as its name (yen) says which code it was read as, as the spot answer does.
      const forwardControl = controlledSpotRateNote([currency, baseCurrency]);
      const forwardWarnings = [
        ...request.readAs ?? [], ...rateNotes, ...staleRates,
        ...forwardControl ? [forwardControl] : [],
        ...fxDefaultUsdWarning(toUsdByDefault && amount != null, currency, args[0]!.trim(), ` --forward ${tenor.label}`, true),
        ...carryConversion && "missing" in carryConversion ? [carryConversion.missing] : [],
      ];
      return ctx.printResult({ data: [forwardRow], freshness, ...(forwardWarnings.length > 0 ? { warnings: forwardWarnings } : {}) }, {
        text: () => [
          `${pair} ${tenor.label} forward ${formatFxRate(implied.forward)}, ${IMPLIED_FORWARD_LABEL}`,
          `Spot ${formatFxRate(rate)} · forward points ${formatForwardPoints(implied.points)} (pips of ${implied.pointSize}) · ${implied.premiumPercent >= 0 ? "premium" : "discount"} ${formatSignedPercent(implied.premiumPercent)} over ${tenor.days} days to ${forwardDate}, ${formatSignedPercent(implied.annualizedPercent, 2)} a year (×360/${tenor.days})`,
          `${currency} rate: ${describeShortRate(base.rate)}`,
          `${baseCurrency} rate: ${describeShortRate(quote.rate)}`,
          `Covered interest parity: ${formatFxRate(rate)} × ${growth(quote.rate)} / ${growth(base.rate)}; ${growthNote}, standing in for a ${tenor.label} term rate.`,
          ...carry ? [
            `Carry on ${formatFxAmount(carry.amount, currency)} over ${tenor.days} days: ${formatFxAmount(carry.value, baseCurrency)}${carryConversion && "rate" in carryConversion
              ? `, ${formatFxAmount(carry.value * carryConversion.rate, readerCurrency)} at spot ${carryConversion.text}` : ""}`,
            describeCarrySides(carry, currency, baseCurrency, tenor.days),
          ] : [],
          ...attributions,
        ].join("\n"),
        exportIdentity: { symbolOrSeries: pair, currencyOrUnit: `${baseCurrency} per ${currency}`, interval: `forward ${tenor.label}` },
        columns: [
          { key: "pair", header: "Pair" },
          { key: "tenor", header: "Tenor" },
          { key: "days", header: "Days", align: "right" },
          { key: "forwardDate", header: "Forward date" },
          { key: "spot", header: "Spot", align: "right" },
          { key: "forward", header: "Forward", align: "right" },
          { key: "points", header: "Points", align: "right" },
          { key: "premiumPercent", header: "Premium %", align: "right" },
          { key: "annualizedPercent", header: "Annualized %", align: "right" },
          ...(carry ? [
            { key: "amount", header: "Amount", align: "right" as const },
            { key: "carry", header: "Carry", align: "right" as const },
            { key: "carryCurrency", header: "Carry currency" },
            { key: "carryEarnedBy", header: "Earned by" },
            ...(carryConversion && "rate" in carryConversion ? [
              { key: "carryConverted", header: `Carry (${readerCurrency})`, align: "right" as const },
            ] : []),
          ] : []),
        ],
      });
    }
    // An amount with one currency names no target; the answer says it went to USD.
    const warnings = [
      // A currency typed as its name (yen) says which code it was read as.
      ...request.readAs ?? [],
      ...fxDefaultUsdWarning(toUsdByDefault && amount != null, fxSideCode(request, "currency"), args[0]!.trim()),
      ...rateNotes,
    ];
    const record = await interventions;
    const interventionNote = record && interventionPair ? fxInterventionLatestNote(record, interventionPair) : null;
    if (interventionNote) warnings.push(interventionNote);
    // The peso's dollar rate is the official one; the market rates Buenos Aires prices imply follow it, each with its inputs.
    const peso = isPesoDollarPair(currency, baseCurrency)
      ? await loadPesoDollarRates((targets) => market.dataProvider.getQuotesBatch(targets, { forceRefresh: ctx.cliOptions.refresh }))
      : null;
    const spotControl = !peso ? controlledSpotRate([currency, baseCurrency]) : null;
    if (peso && peso.missing.length > 0) warnings.push(`No price for ${peso.missing.join(", ")}, so the rates from ${peso.missing.length === 1 ? "it are" : "them are"} left out.`);
    // A cross says so, naming the dollar pairs it is read from: the pair has no quote of its own.
    // A metal with no spot quote is priced from its continuous future, and says which month and price that is.
    const metal = quoted?.derivedFrom ? (METAL_NAMES[currency] ? currency : baseCurrency) : null;
    const rateText = [
      describeFxRate(request, rate, quoted && !quoted.viaUsd ? quoted.quotes[0] : undefined),
      ...move ? [describeFxMove(currency, baseCurrency, rate, move)] : [],
      ...quoted?.viaUsd ? [describeFxLegs(quoted.quotes)] : [],
      ...metal ? [metalFutureText(METAL_NAMES[metal]!.toLowerCase(), quoted!.derivedFrom!, quoted!.quotes[0]?.quote)] : [],
      ...peso ? [`${peso.spotKind} rate`] : spotControl ? [`${spotControl.currency} ${spotControl.kind} rate`] : [],
    ].join("  ·  ");
    ctx.printResult({ data: [peso ? { ...row, ...pesoDollarRatesJson(peso) } : spotControl ? { ...row, spotKind: spotControl.kind } : row], freshness, warnings: warnings.length > 0 ? warnings : undefined }, {
      // The conversion, then the rate it used; the source line under it dates that rate.
      text: () => [
        // A minor unit says what one of it is, the conversion's step to its major currency, without an amount too.
        ...amount == null && !request.units ? [] : [describeFxConversion(request, amount ?? 1, rate)],
        rateText,
        ...peso ? pesoDollarRateLines(peso) : [],
      ].join("\n"),
      // The rate is the base currency's price of one unit of the other, at the latest quote of each leg: USD per ZAR.
      exportIdentity: { symbolOrSeries: row.pair, currencyOrUnit: `${row.baseCurrency} per ${row.currency}`, interval: quoted?.derivedFrom ? `derived from ${quoted.derivedFrom}` : "spot" },
      columns: fxSpotColumns({ hasMove: !!move, hasAmount: amount != null }),
    });
  });
}

/**
 * What a metal's rate is derived from: its continuous future, the month that holds now (GC=F is gold's most active,
 * Feb 2027 while Dec 2026 still trades, never "the front month"), and its settlement where the price is one:
 * "derived: gold from GC=F, the continuous future, now Gold Feb 2027 at its Fri 4 Dec settle (spot gold is not quoted)".
 */
function metalFutureText(metal: string, future: string, quote: Quote | undefined): string {
  const month = quote?.name?.trim();
  const held = month && /\b[A-Z][a-z]{2} \d{4}$/.test(month) ? `, now ${month}` : "";
  const session = quote?.futuresPriceKind === "settlement" ? quote.changeSessionDate : null;
  const settle = session && /^\d{4}-\d{2}-\d{2}$/.test(session)
    ? ` at its ${formatUtcDayTime({ time: Date.parse(`${session}T00:00:00Z`), dateOnly: true })} settle` : "";
  return `derived: ${metal} from ${future}, the continuous future${held}${settle} (spot ${metal} is not quoted)`;
}
