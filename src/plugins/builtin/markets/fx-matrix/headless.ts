import type { HeadlessPaneColumn, HeadlessPaneDefinition, HeadlessRowsResult } from "../../../../types/plugin";
import { combinedChangeBasisLabel } from "../../../../market-data/market/change-basis";
import { resolveEntryData } from "../../../../market-data/selectors";
import { formatPercentRaw } from "../../../../utils/format";
import { formatReaderTime } from "../../../../utils/utc-time";
import { servedFromSavedCopy } from "../../../../data/saved-copies";
import { fxPairObservation, fxRateObservations } from "../../shared/fx-rate-freshness";
import { loadFxBoard, type FxLegReading } from "./client";
import { crossMovePercent } from "./direction";
import { formatAmountFigure, formatFxBoardAmount, parseFxBoardAmount, parseFxBoardCurrencies, withAmountCurrencies, type FxBoardAmount } from "./amount";
import { displayedFxRate, FX_CURRENCY_KEYWORDS, formatRate, resolveCurrencies, type FxCurrency } from "./pairs";
import { FX_MATRIX_REPORT_OPTIONS, fxMatrixReportNotices } from "./settings";

const iso = (time: number | null | undefined) => time != null && Number.isFinite(time) ? new Date(time).toISOString() : null;

const MOVE_COLUMN: HeadlessPaneColumn = { key: "movePercent", header: "Move", align: "right", format: (value) => typeof value === "number" ? formatPercentRaw(value) : "—" };
const CROSS_COLUMNS: HeadlessPaneColumn[] = [
  { key: "pair", header: "Pair" },
  { key: "rate", header: "Rate", align: "right", format: (value, row) => typeof value === "number" ? formatRate(value, String(row.quote)) : "—" },
  MOVE_COLUMN,
  // A time and status every cross shares are no columns; one stale or late cross brings them back.
  { key: "asOf", header: "As of", shrink: false, omitWhenSame: true, format: (value) => typeof value === "string" ? formatReaderTime(value) : "—" },
  { key: "stale", header: "Status", omitWhenSame: true, format: (value, row) => (
    row.rate == null ? "unavailable" : value ? "stale" : row.asOf == null ? "time unknown" : "current"
  ) },
];

/** The amount a report was asked to convert (`fn FXC 2500000 EUR`), in the quote currency of each of its crosses. */
const AMOUNT_COLUMN: HeadlessPaneColumn = {
  key: "converted", header: "Amount", align: "right",
  format: (value, row) => typeof value === "number" ? `${formatAmountFigure(value, String(row.quote))} ${String(row.quote)}` : "",
};

/**
 * The columns with the move's header naming its close, as `quote` names a
 * pair's (`Move vs Wed 21 Oct close`), in the text report; exports keep
 * `Move`, so a column read by its name stays where it was. With an amount,
 * its column follows the rate.
 */
function crossColumns(basis: string | null, amount: boolean): HeadlessPaneColumn[] {
  const columns = amount ? CROSS_COLUMNS.flatMap((column) => column.key === "rate" ? [column, AMOUNT_COLUMN] : [column]) : CROSS_COLUMNS;
  return basis ? columns.map((column) => column === MOVE_COLUMN ? { ...column, textHeader: `Move ${basis}` } : column) : columns;
}

/** `fn FXC 2500000 EUR`: the amount typed after the function, as the pane's Amount field reads it; null for none. */
const typedArgument = (argument: string | string[] | null | undefined) => Array.isArray(argument) ? argument.join(" ") : argument ?? "";

function reportAmount(argument: string | string[] | null | undefined): FxBoardAmount & { to: FxCurrency | null } | null {
  const typed = typedArgument(argument);
  // Currencies alone (`fn FXC TRY`) are added to the board, as `FXC TRY` adds them in the app: no amount.
  if (parseFxBoardCurrencies(typed)) return null;
  const request = parseFxBoardAmount(typed);
  if (request && "error" in request) throw new Error(request.error);
  return request;
}

/** The board a report reads: its currencies, with the ones its argument names added at the end as the pane adds them. */
function reportCurrencies(args: { argument?: string | string[] | null; options: Record<string, unknown> }): FxCurrency[] {
  const currencies = resolveCurrencies(args.options.currencies);
  const added = parseFxBoardCurrencies(typedArgument(args.argument));
  if (added) return [...currencies, ...added.filter((code) => !currencies.includes(code))];
  const amount = reportAmount(args.argument);
  return amount ? withAmountCurrencies(currencies, amount) : currencies;
}

/** USD per unit, USD itself as 1; null for a leg with no usable rate. */
function usdPerUnit(readings: ReadonlyMap<string, FxLegReading>, currency: string): number | null {
  if (currency === "USD") return 1;
  const rate = resolveEntryData(readings.get(currency)?.entry);
  return rate != null && Number.isFinite(rate) && rate > 0 ? rate : null;
}

/**
 * One row per ordered cross, the row currency first, as the pane's matrix
 * reads: one unit of `base` buys `rate` of `quote`, through the USD legs. Each
 * leg is dated as the pane dates it for `fn` and `shot` (`fxRateObservations`),
 * a cross as `fx <PAIR>` dates one (`fxPairObservation`): as old as its older
 * leg, stale when either leg is. It moves from both legs' previous daily
 * closes, the pane's tint rule, and the Move header names that close. The
 * report itself is dated by the legs, so its closing line is the one the
 * pane's capture ends with.
 */
function projectFxCrosses(
  currencies: readonly FxCurrency[],
  readings: ReadonlyMap<string, FxLegReading>,
  options: { notices?: string[]; now?: number; amount?: FxBoardAmount | null } = {},
): HeadlessRowsResult {
  const now = options.now ?? Date.now();
  const rates = new Map(currencies.flatMap((currency) => {
    const rate = usdPerUnit(readings, currency);
    return rate == null ? [] : [[currency as string, rate] as const];
  }));
  const observations = fxRateObservations(currencies, rates, (currency) => ({
    entry: readings.get(currency)?.entry,
    legQuote: readings.get(currency)?.quote,
  }), now);
  const observed = new Map(observations.map((observation) => [observation.currency, observation]));
  const reference = (currency: string) => currency === "USD" ? 1 : readings.get(currency)?.reference ?? null;

  // With an amount, its crosses come first, each with the amount in its quote currency at the board's rate.
  const amount = options.amount ?? null;
  const bases = amount ? [amount.currency, ...currencies.filter((currency) => currency !== amount.currency)] : currencies;
  const rows = bases.flatMap((base) => currencies.filter((quote) => quote !== base).map((quote) => {
    const pair = `${base}/${quote}`;
    const baseRate = rates.get(base);
    const quoteRate = rates.get(quote);
    // A missing leg leaves the cross unavailable, never at parity.
    if (baseRate == null || quoteRate == null) return { pair, base, quote, rate: null, ...(amount ? { converted: null } : {}), movePercent: null, asOf: null };
    // A cross drawn from a leg's saved copy, its refresh having failed, is as old as that copy.
    const saved = [base, quote].flatMap((currency) => readings.get(currency)?.savedAt ?? []);
    const legs = [base, quote].flatMap((currency) => observed.get(currency) ?? []);
    const observation = fxPairObservation(legs);
    const baseReference = reference(base);
    const quoteReference = reference(quote);
    const rawRate = baseRate / quoteRate;
    const converting = amount?.currency === base;
    const rate = converting ? displayedFxRate(rawRate, quote) : rawRate;
    return servedFromSavedCopy({
      pair,
      base,
      quote,
      rate,
      ...(amount ? { converted: converting ? amount.amount * rate : null } : {}),
      movePercent: baseReference != null && quoteReference != null
        ? crossMovePercent(baseRate, baseReference, quoteRate, quoteReference)
        : null,
      // Unknown when either leg's observation time is.
      asOf: legs.every((leg) => leg.quoteTime) ? observation?.quoteTime ?? null : null,
      stale: observation?.stale ?? false,
      ...(observation?.dataSource ? { dataSource: observation.dataSource } : {}),
      ...(observation?.delayMinutes ? { delayMinutes: observation.delayMinutes } : {}),
    }, saved.length > 0 ? Math.min(...saved) : Number.NaN);
  }));

  // The close the moves are read from: the board's one trading day (fxBoardMoveDay), never mixed closes.
  const moveBasis = combinedChangeBasisLabel(currencies.map((currency) => readings.get(currency)?.changeBasis));
  const unavailable = currencies.filter((currency) => !rates.has(currency));
  const errors = unavailable.flatMap((currency) => {
    const error = readings.get(currency)?.error;
    return error ? [`${currency}: ${error}`] : [];
  });
  return {
    columns: crossColumns(moveBasis, amount != null),
    rows,
    ...(rows.length === 0 ? { empty: "One currency has no crosses. Add another, such as --currencies USD,EUR." } : {}),
    complete: unavailable.length === 0,
    unavailableSymbols: unavailable,
    ...(errors.length ? { errors } : {}),
    freshness: { observations },
    metadata: {
      ...(options.notices?.length ? { notices: options.notices } : {}),
      currencies,
      ...(amount ? { amount: { amount: amount.amount, currency: amount.currency } } : {}),
      unit: "quote currency per one unit of the base currency",
      method: "the base currency's USD rate divided by the quote currency's; the two legs' observation times can differ",
      movePercent: "the cross against both legs' previous daily closes, from each pair's quote; empty where a leg has no current pair quote",
      ...(moveBasis ? { changeBasis: moveBasis } : {}),
      legs: currencies.filter((currency) => currency !== "USD").map((currency) => {
        const reading = readings.get(currency);
        const observation = observed.get(currency);
        return {
          currency,
          symbol: reading?.leg.symbol ?? null,
          usdPerUnit: rates.get(currency) ?? null,
          previousCloseUsdPerUnit: reading?.reference ?? null,
          asOf: observation?.quoteTime ?? null,
          fetchedAt: iso(reading?.entry?.fetchedAt),
          stale: observation?.stale ?? null,
          ...(observation?.dataSource ? { dataSource: observation.dataSource } : {}),
          ...(observation?.delayMinutes ? { delayMinutes: observation.delayMinutes } : {}),
        };
      }),
      methodology: "docs/research-data.md#fx-matrix",
    },
  };
}

export const fxMatrixHeadless: HeadlessPaneDefinition<"rows"> = {
  shape: "rows",
  argument: {
    kind: "free-text", optional: true, placeholder: "amount or currencies",
    examples: ['"2500000 EUR"', "USD,TRY"],
    description: "An amount to convert into each currency, as the pane's Amount field takes it (2500000 EUR, 2,500,000 EUR/USD), or currencies to add to the board (TRY, USD,TRY).",
  },
  description: "Cross rates between currencies, one row per ordered pair, each with its move since the previous close, observation time and stale flag.",
  freshness: { source: "Gloom Cloud" },
  describe: (args) => {
    const amount = reportAmount(args.argument);
    return `FX Cross Rates | ${reportCurrencies(args).join(" ")}${amount ? ` | ${formatFxBoardAmount(amount)}` : ""}`;
  },
  discovery: {
    // A currency's code or name finds the board (`catalog yen`, `catalog chf`), and so do the safe havens it
    // carries, the yen and the franc. Searched, never listed: the catalog's Keywords line stays short.
    intents: ["fx", "forex", "currency", "cross rates", "exchange rates", "safe haven", ...FX_CURRENCY_KEYWORDS],
    limitations: ["Indicative crosses through USD legs, whose observation times can differ."],
    screenshotReadiness: "live-dom",
  },
  options: [...FX_MATRIX_REPORT_OPTIONS],
  columns: CROSS_COLUMNS,
  // Ask Gloom gets every cross of all 45 currencies inside its result limit:
  // the pair names both codes, and each leg's feed and delay are in metadata.
  compact: (result) => ({
    ...result,
    rows: result.rows.map(({ pair, rate, converted, movePercent, asOf, stale }) => ({
      pair,
      rate: typeof rate === "number" ? (typeof converted === "number" ? rate : Number(rate.toPrecision(6))) : null,
      ...(converted === undefined ? {} : { converted: typeof converted === "number" ? Number(converted.toFixed(2)) : null }),
      movePercent: typeof movePercent === "number" ? Number(movePercent.toFixed(3)) : null,
      asOf,
      ...(stale === undefined ? {} : { stale }),
    })),
  }),
  async load(args, ctx) {
    const amount = reportAmount(args.argument);
    const currencies = reportCurrencies(args);
    const readings = await loadFxBoard(currencies, ctx.marketData, { forceRefresh: ctx.refresh });
    ctx.signal.throwIfAborted();
    const legs = [...readings.values()];
    // Nothing to cross: say why instead of a board of dashes.
    if (legs.length > 0 && legs.every((reading) => reading.entry == null)) {
      throw new Error(`Exchange rates unavailable for ${legs.map(({ leg }) => leg.currency).join(", ")}: ${legs[0]!.error}`);
    }
    return projectFxCrosses(currencies, readings, { notices: fxMatrixReportNotices(args.options, currencies), amount });
  },
};
