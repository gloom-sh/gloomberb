import { formatLevelPercentTo, MISSING_VALUE, formatFixed } from "../../../../utils/format";
import type { HeadlessPaneDefinition } from "../../../../types/plugin";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { DATE_OPTION_EXAMPLES } from "../../../../utils/calendar-date";
import {
  expirationOptionSeconds, OPTION_EXPIRATION_FORMAT, OPTION_EXPIRATION_PLACEHOLDER, readOptionExpiration,
} from "../../../../utils/option-expiry";
import { resolveHeadlessInstrument } from "../../shared/headless-market-data";
import {
  createScenarioDependencies, loadScenarioMarket, SCENARIO_STRATEGIES, scenarioControlsFromSettings, scenarioPositionFromSettings,
  scenarioSpotBasis, scenarioSpotStamp, suppliedScenarioInputs, type ScenarioMarketSnapshot,
} from "./client";
import { earlierOptionSession, scenarioFreshness, scenarioQuoteTime } from "./freshness";
import { baseConversionLabel } from "../../../../cli/base-conversion-label";
import { loadScenarioFx, netPremiumTotal, scenarioMoneyTotals, scenarioNeedsFx } from "./base-totals";
import { cashSecuredPut, cspReportEntries, loadNextEarningsDate } from "./csp";
import { formatSpotTime } from "../options/model-spot";
import { closeSurfaceTag } from "../vol-surface/stored";
import { formatCloseSurfaceLegsSummary } from "./model";
import { formatDay } from "../../../../components/ui/day-cell";
import { readerDate } from "../../../../utils/utc-time";
import { amountUnit, buildScenario, currencyLabel, exportPercent, parseLegs, scenarioDateLabels, scenarioDayText, scenarioValueUnit } from "./model";
import { hedgeInputsFromSettings, hedgeReportEntries, scenarioHedgeBudget, seededLegQuotes } from "./hedge";
import { collarReportEntries, scenarioCollar } from "./collar";
import { modelDividendYieldNote } from "../../../../market-data/model-dividend-yield";
import { listingFateEmpty, loadListingFate } from "../../../../tickers/listing-fate";

// Float noise at a flat origin or a breakeven prints as 0.00, not -0.00.
const money = (value: unknown) => typeof value === "number" && Number.isFinite(value)
  ? (Math.abs(value) < 0.005 ? 0 : value).toLocaleString("en-US", { useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 2 })
  : MISSING_VALUE;
const percent = (value: unknown) => typeof value === "number" ? `${formatFixed(value * 100, 2)}%` : MISSING_VALUE;
const supplied = (value: unknown) => value != null && value !== "";
// A seeded entry is a quote midpoint, often to the half cent (5.495), so it keeps up to four decimals.
const premium = (value: unknown) => typeof value === "number"
  ? value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4, useGrouping: false }) : MISSING_VALUE;
/** Entry prices and spot are quoted per share of the underlying. */
const PRICE_UNIT = "per share";
/** Formats a valuation timestamp on the reader's clock, adding its UTC day when local and UTC dates differ (so it aligns with the UTC scenario grid). */
const formatValuedTime = (time: number): string => {
  const local = formatSpotTime(time);
  const utcDay = new Date(time).toISOString().slice(0, 10);
  return readerDate(time) !== utcDay ? `${local} (${formatDay(utcDay)} UTC)` : local;
};
/** The Valuation entries, in model order, with the unit each is in. */
const VALUATION_LABELS: Record<string, (currency: string) => string> = {
  price: () => "Value", pnl: () => "P&L", delta: () => "Delta (shares)", gamma: () => "Gamma (shares per 1.00 move)",
  thetaPerDay: (currency) => `Theta (${currency} per day)`, vegaPerPoint: (currency) => `Vega (${currency} per vol point)`,
  rhoPerPoint: (currency) => `Rho (${currency} per rate point)`,
};
/** The unit an export names beside each Valuation figure: `per` is the currency for the position (`USD per contract`). */
const VALUATION_UNITS: Record<string, (currency: string, per: string) => string> = {
  price: (_currency, per) => per, pnl: (_currency, per) => per, delta: () => "shares", gamma: () => "shares per 1.00 move",
  thetaPerDay: (currency) => `${currency} per day`, vegaPerPoint: (currency) => `${currency} per vol point`,
  rhoPerPoint: (currency) => `${currency} per rate point`,
};

export const optionsScenarioHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle", argument: { kind: "ticker", description: "Underlying ticker", examples: ["AAPL --strategy put"] },
  usListingsOnly: "Options data",
  describe: (args) => `OSA ${args.symbols[0] ?? ""}`,
  description: "A typed or chain-seeded options position valued across spot, date and volatility: its legs, value and Greeks, expiry risk and a "
    + "scenario P&L grid. With --nav and --budget-bps, how many contracts a hedge budget buys, the premium spent, the notional protected and "
    + "coverage of an equity sleeve. --strategy csp sells a cash-secured put: cash secured, premium, yield on cash, annualised yield, "
    + "the bid, ask and spread with the yield at the bid, distance out of the money, break-even, days to expiry and whether earnings fall "
    + "before expiry; CSP ranks the same put across several names. --strategy collar buys a put and sells "
    + "a call against the shares they cover: net premium, floor, cap and breakevens of the hedged position.",
  discovery: { screenshotReadiness: "ready", limitations: ["European scenario values do not model early assignment or exercise."] },
  options: [
    { key: "tab", type: "enum", values: [{ value: "payoff" }, { value: "grid", label: "P&L grid" }, { value: "legs" }], defaultValue: "payoff",
      description: "Initial view", pluginState: { pluginId: "ticker-research", key: "activeTabId" } },
    { key: "legs", type: "string", description: "Semicolon-separated side,strike,YYYY-MM-DD,signed quantity,entry price per share,IV percent[,multiplier]" },
    { key: "strategy", type: "enum", values: SCENARIO_STRATEGIES.map((value) => ({ value })),
      example: "AAPL --strategy collar --shares 100", exampleWithoutArgument: true,
      description: "Build a position from current two-sided chain quotes: a call vertical, a straddle, one long put (a protective put), "
        + "csp, one short put sold at its midpoint with the cash to buy the shares set aside (a cash-secured put), "
        + "or collar, one long put and one short call on the same expiry with the shares they cover" },
    { key: "strike", type: "string", description: "The --strategy strike: the put, the vertical's long call or the straddle. Nearest the money when omitted" },
    { key: "delta", type: "string", placeholder: "0.30", example: "AAPL --strategy csp --delta 0.30", exampleWithoutArgument: true,
      description: "The --strategy csp or put picked by its delta instead of --strike: the one whose delta is nearest this, as a put's delta reads without its sign" },
    { key: "putStrike", aliases: ["put-strike"], type: "string",
      description: "The --strategy collar put bought. The quoted strike nearest 10% below spot when omitted" },
    { key: "callStrike", aliases: ["call-strike"], type: "string",
      description: "The --strategy collar call sold, on the put's expiry. The quoted strike nearest 10% above spot when omitted" },
    { key: "shares", type: "string", example: "--shares 100",
      description: "Shares of the underlying held with the options; negative for short. Typed --legs buy them at the position's spot (--spot when typed), "
        + "a --strategy seed at the spot its quotes imply, where --spot is a what-if. "
        + "A collar defaults to 100 shares. With nonzero shares, a collar or protective put uses whole contracts and reports any unhedged remainder; 0 values the options alone" },
    { key: "expiration", aliases: ["expiry"], type: "string", placeholder: OPTION_EXPIRATION_PLACEHOLDER,
      description: `Chain expiry for --strategy, as ${OPTION_EXPIRATION_FORMAT}`, normalize: (value) => expirationOptionSeconds(value) },
    { key: "spot", type: "string", description: "Underlying price override, per share" },
    { key: "rate", type: "string", description: "Continuously compounded annual risk-free rate, percent" },
    { key: "dividendYield", aliases: ["dividend-yield"], type: "string", description: "Continuous annual dividend yield, percent" },
    { key: "currency", type: "string", description: "Currency of typed inputs; must match the chain for a seed. Chain-seeded totals also show your profile base currency" },
    { key: "asOf", aliases: ["as-of"], type: "string", description: `Position valuation date, as ${DATE_OPTION_EXAMPLES}, or a UTC ISO timestamp` },
    { key: "date", type: "string", description: `Scenario date, as ${DATE_OPTION_EXAMPLES}, or a UTC ISO timestamp` },
    { key: "volShift", aliases: ["vol-shift"], type: "string", defaultValue: "0", description: "Parallel volatility shift, percentage points" },
    { key: "spotRange", aliases: ["spot-range"], type: "string", defaultValue: "30", description: "Spot grid range above and below current spot, percent" },
    { key: "nav", type: "string", description: "Portfolio NAV for a hedge budget, such as 100m, 2.5bn, 250k, 1,000,000 or $100m. Needs --budget-bps" },
    { key: "budgetBps", aliases: ["budget-bps"], type: "string", example: "--nav 100m --budget-bps 50",
      description: "Hedge budget in basis points of --nav (50 is 0.5%): the report says how many of the position it buys, the premium, and the notional protected" },
    { key: "sleeve", aliases: ["equity-sleeve"], type: "string", description: "Equity sleeve the hedge protects, for coverage = notional / sleeve. Same amount forms as --nav" },
  ],
  async load(args, ctx) {
    const symbol = args.symbols[0]!;
    // Several names to sell puts on are a screen, not one scenario.
    const names = args.rawArgument.split(/[\s,;]+/).filter(Boolean);
    if (names.length > 1 && args.options.strategy === "csp") {
      throw new Error(`OSA values one underlying. To rank cash-secured puts across ${names.join(", ")}: gloom fn CSP ${names.join(" ")}`);
    }
    const settings: Record<string, unknown> = { ...ctx.settings, ...args.options, symbol };
    // Bad hedge inputs fail before any market request.
    hedgeInputsFromSettings(settings);
    const suppliedInputs = suppliedScenarioInputs(settings);
    let market: ScenarioMarketSnapshot;
    let instrument: Awaited<ReturnType<typeof resolveHeadlessInstrument>> | null = null;
    if (suppliedInputs) {
      // An explicit position can be valued offline and must never depend on unrelated market requests.
      market = { ...parsePublicTickerKey(symbol), spot: null, currency: "", asOf: Date.now(), chain: null, expirationDates: [], rate: null,
        dividendYield: null, source: null, underlyingQuote: null, rateAsOf: [], warnings: [] };
    } else {
      instrument = await resolveHeadlessInstrument(ctx, symbol);
      const typedExpiries = typeof settings.legs === "string" && settings.legs.trim() ? parseLegs(settings.legs).map((leg) => leg.expiration) : [];
      const expiration = readOptionExpiration(args.options.expiration);
      market = await loadScenarioMarket({ instrument, expiration: expiration ?? undefined,
        rateExpiration: typedExpiries.length ? Math.min(...typedExpiries) : undefined, signal: ctx.signal,
      }, createScenarioDependencies(ctx.marketData, ctx.apiClient));
    }
    // A cash-secured put says whether earnings fall before it expires; the calendar is read only for one.
    const earningsDate = settings.strategy === "csp" ? await loadNextEarningsDate(ctx.marketData, symbol) : null;
    ctx.signal.throwIfAborted();
    const position = scenarioPositionFromSettings(settings, market);
    const controls = position ? scenarioControlsFromSettings(settings, position) : null;
    const scenario = position && controls ? buildScenario(position, controls) : null;
    const base = ctx.config?.baseCurrency ?? position?.currency ?? "";
    const needsFx = !!position && position.optionQuotesAt !== undefined && scenarioNeedsFx(position.currency, base);
    const fx = needsFx ? await loadScenarioFx(ctx.marketData, position.currency, base) : null;
    const hedge = scenarioHedgeBudget(settings, position, market);
    // A typed rate or yield stands in for the source that could not supply one.
    const marketWarnings = market.warnings.filter((warning) => !(supplied(settings.dividendYield) && warning.startsWith("Dividend yield unavailable"))
      && !(supplied(settings.rate) && warning.startsWith("Treasury")));
    const loadErrors = scenario ? [...new Set([...marketWarnings, ...scenario.warnings])]
      : [...marketWarnings, "No position supplied; add --legs or select --strategy"];
    // A symbol with no option chain at all says what became of it when something did (TWTR stopped
    // trading, FB is a fund now) in place of the chain's errors.
    const fate = instrument && !market.chain && !scenario
      ? listingFateEmpty(await loadListingFate(instrument, ctx.marketData, market.underlyingQuote ? { quote: market.underlyingQuote } : {}), loadErrors) : null;
    const errors = fate?.errors ?? loadErrors;
    const midVolatility = !!position?.legs.some((leg) => leg.volatilitySource === "mid");
    const hasVolatilitySource = !!position?.legs.some((leg) => leg.volatilitySource === "mid" || leg.volatilitySource === "close-surface");
    // A seeded strategy starts at the spot its quote mids imply; the last print is reported beside it.
    const lastPrint = midVolatility && !supplied(settings.spot) && market.spot != null && money(market.spot) !== money(position!.spot)
      ? market.spot : null;
    const spotBasis = position ? scenarioSpotBasis(settings, position, market) : null;
    const csp = position && settings.strategy === "csp"
      ? cashSecuredPut(position, spotBasis!, earningsDate, seededLegQuotes(position, market.chain).get(position.legs[0]?.id ?? "")) : null;
    // A collar seeded, or one typed with the shares it hedges.
    const collar = position && (settings.strategy === "collar" || position.underlying) ? scenarioCollar(position, spotBasis!) : null;
    const lastSession = market.underlyingQuote && spotBasis === "implied by option quotes"
      ? scenarioSpotBasis({}, { spot: market.spot!, legs: [] }, market) : null;
    const earlierSession = spotBasis === "implied by option quotes" && earlierOptionSession(position?.optionQuotesAt, market.underlyingQuote, market.modelSpot);
    const spotObservedAt = market.modelSpot?.basis === "close" ? market.modelSpot.observedAt : (position?.asOf ?? market.asOf);
    const underlyingQuoteAt = market.modelSpot && market.modelSpot.basis !== "last" ? market.modelSpot.observedAt : (market.underlyingQuote?.lastUpdated ?? null);
    const currency = position ? currencyLabel(position.currency) : null;
    const dividendNote = supplied(settings.dividendYield) ? null
      : modelDividendYieldNote({ basis: market.dividendYieldBasis ?? "stated", lastPaid: market.dividendLastPaid, historyEnds: market.dividendHistoryEnds });
    // Value, P&L, risk and the grid add every contract; entry prices and spot are per share.
    const valueUnit = position ? scenarioValueUnit(position) : null;
    const per = `${currency} ${valueUnit}`;
    // What an export names beside each number: the currency (or `currency unknown`) and what it is for.
    const exportCurrency = position ? amountUnit(position.currency) : "";
    const exportPer = `${exportCurrency} ${valueUnit}`;
    const future = market.symbol === "^VIX";
    const perShare = future ? "pts" : `${exportCurrency} ${PRICE_UNIT}`;
    return {
      freshness: scenarioFreshness(market, suppliedInputs),
      sections: scenario ? [
        { title: "Position", columns: [
          { key: "side", header: "Side" }, { key: "strike", header: "Strike" }, { key: "expiry", header: "Expiry" },
          { key: "quantity", header: "Contracts" }, { key: "price", header: future ? "Entry (pts)" : "Entry/share", format: premium },
          { key: "volatility", header: "IV", format: (value) => typeof value === "number" ? `${formatFixed(value * 100, 2)}%` : MISSING_VALUE },
          ...(hasVolatilitySource ? [{ key: "volatilityFrom", header: "IV from" }] : []),
          { key: "multiplier", header: "Multiplier" },
        ], rows: position!.legs.map((leg) => ({ ...leg, expiry: new Date(leg.expiration * 1000).toISOString().slice(0, 10),
          ...(hasVolatilitySource ? {
            volatilityFrom: leg.volatilitySource === "mid" ? "quote mid"
              : leg.volatilitySource === "close-surface" && leg.volatilityAsOf ? `ATM IV from ${closeSurfaceTag(leg.volatilityAsOf)}`
                : "provider",
          } : {}) })) },
        { title: "Inputs", entries: [
          { key: "spot", label: future ? "Future" : lastPrint != null ? "Spot implied by option quotes" : "Spot", value: position!.spot, unit: perShare,
            formatted: future ? `${position!.spot.toFixed(4)} pts (${spotBasis})` : `${money(position!.spot)} ${PRICE_UNIT}${earlierSession ? " (earlier option session)"
              : lastPrint == null && spotBasis ? ` (${scenarioSpotStamp(spotBasis, spotObservedAt)})` : ""}` },
          ...(lastPrint != null ? [{ key: "last", label: "Last price", value: lastPrint, unit: perShare,
            formatted: `${money(lastPrint)} ${PRICE_UNIT}${lastSession && lastSession !== "last price" ? ` (${scenarioSpotStamp(lastSession, market.underlyingQuote?.lastUpdated ?? market.asOf)})` : ""}` }] : []),
          ...(position!.optionQuotesAt !== undefined ? [
            { key: "optionQuotesAt", label: "Option quotes", value: position!.optionQuotesAt == null ? null : new Date(position!.optionQuotesAt).toISOString(), formatted: scenarioQuoteTime(position!.optionQuotesAt) },
            { key: "underlyingQuoteAt", label: "Underlying quote", value: underlyingQuoteAt ? new Date(underlyingQuoteAt).toISOString() : null,
              formatted: scenarioQuoteTime(underlyingQuoteAt) },
          ] : []),
          ...(position!.underlying ? [{ key: "shares", label: "Shares held", value: position!.underlying.quantity, unit: "shares",
            formatted: `${position!.underlying.quantity.toLocaleString("en-US")} at ${money(position!.underlying.price)} ${PRICE_UNIT}` }] : []),
          ...(position!.unhedgedShares ? [{ key: "unhedgedShares", label: "Unhedged odd lot", value: position!.unhedgedShares, unit: "shares" }] : []),
          // The figures are valued at the scenario date; its spot, IVs and rate are as of the position's own time.
          ...(scenario.controls.date !== position!.asOf ? [
            { key: "asOf", label: "As of", value: new Date(position!.asOf).toISOString(), formatted: formatValuedTime(position!.asOf) },
            { key: "valuedAt", label: "Valued at", value: new Date(scenario.controls.date).toISOString(), formatted: formatValuedTime(scenario.controls.date) },
          ] : [{ key: "asOf", label: "Valued at", value: new Date(position!.asOf).toISOString(), formatted: formatValuedTime(position!.asOf) }]),
          { key: "rate", label: "Rate", value: exportPercent(position!.rate), unit: "%", formatted: percent(position!.rate) },
          // A yield read as 0 because no dividend was paid, or the dividend stopped, says so; a stated or typed one is the figure alone.
          ...(future ? [] : [{ key: "dividendYield", label: "Dividend yield", value: exportPercent(position!.dividendYield), unit: "%", formatted: percent(position!.dividendYield)
            + (dividendNote ? ` (${dividendNote})` : "") }]),
          { key: "currency", label: "Currency", value: position!.currency, formatted: currency! },
        ] },
        ...(hedge ? [{ title: "Hedge budget", entries: hedgeReportEntries(hedge) }] : []),
        ...(csp ? [{ title: "Cash-secured put", entries: cspReportEntries(csp) }] : []),
        ...(collar ? [{ title: "Collar", entries: collarReportEntries(collar) }] : []),
        { title: `Valuation (${per})`, entries: [
          ...(position!.optionQuotesAt === undefined ? [] : [{ key: "netPremiumTotal", label: "Net premium total", value: netPremiumTotal(position!), formatted: money(netPremiumTotal(position!)), unit: exportPer }]),
          ...Object.entries(scenario.valuation).map(([key, value]) => ({ key,
          label: (VALUATION_LABELS[key]?.(currency!) ?? key).replace("shares", future ? `${currency}/pt` : "shares"), value, formatted: money(value),
          ...(VALUATION_UNITS[key] ? { unit: VALUATION_UNITS[key]!(exportCurrency, exportPer).replace("shares", future ? `${currency}/pt` : "shares") } : {}) }))] },
        { title: `Expiry risk (${per})`, entries: [
          { key: "breakevens", label: future ? "Breakevens (pts)" : "Breakevens (spot)", value: scenario.expiryRisk.breakevens, unit: perShare,
            formatted: scenario.expiryRisk.breakevens.map(money).join(", ") || "none" },
          { key: "maxProfit", label: "Max profit", value: scenario.expiryRisk.maxProfit, unit: exportPer, formatted: scenario.expiryRisk.unlimitedProfit ? "Unlimited" : money(scenario.expiryRisk.maxProfit) },
          { key: "maxLoss", label: "Max loss", value: scenario.expiryRisk.maxLoss, unit: exportPer, formatted: scenario.expiryRisk.unlimitedLoss ? "Unlimited" : money(scenario.expiryRisk.maxLoss) },
          ...(scenario.expiryRisk.reason ? [{ key: "limitation", label: "Limitation", value: scenario.expiryRisk.reason }] : []),
        ] },
        { title: `Scenario grid (P&L, ${per} · UTC dates)`, columns: [
          { key: "spot", header: future ? "VX (pts)" : "Spot/share", format: money },
          { key: "move", header: "Move", format: (value) => typeof value === "number" && Number.isFinite(value) ? formatLevelPercentTo(value, 1) : MISSING_VALUE },
          ...scenarioDateLabels(scenario.dates).map((label, index) => ({ key: `date${index}`, header: label, textHeader: scenarioDayText(label), format: money })),
        ], rows: scenario.grid.map((row) => ({ spot: row.spot, move: row.move,
          ...Object.fromEntries(row.values.map((value, index) => [`date${index}`, value])) })) },
        ...(needsFx ? [{ title: `Base totals (${base})`, entries: [
          { key: "fx", label: "FX", value: fx?.mark ? baseConversionLabel(fx.mark) : fx ? "Fixed unit conversion" : "Rate unavailable" },
          ...(fx ? scenarioMoneyTotals(scenario).map(({ key, label, value, unlimited }) => ({ key, label,
            value: value == null ? null : value * fx.factor, unit: base, formatted: unlimited ? "Unlimited" : money(value == null ? null : value * fx.factor) })) : []),
        ] }] : []),
        ...(fx ? [{ title: `Scenario grid (P&L, ${base} · UTC dates)`, columns: [
          { key: "spot", header: future ? "VX (pts)" : `Spot/share (${exportCurrency})`, format: money },
          ...scenarioDateLabels(scenario.dates).map((label, index) => ({ key: `date${index}`, header: label, textHeader: scenarioDayText(label), format: money })),
        ], rows: scenario.grid.map((row) => ({ spot: row.spot,
          ...Object.fromEntries(row.values.map((value, index) => [`date${index}`, value * fx.factor])) })) }] : []),
      ] : [],
      complete: scenario != null && errors.length === 0,
      unavailableSymbols: scenario ? [] : [symbol], errors, ...(fate?.empty ? { empty: fate.empty } : {}),
      ...(position ? (() => {
        const closeSurfaceNote = formatCloseSurfaceLegsSummary(position.legs, closeSurfaceTag);
        return closeSurfaceNote ? { notes: [closeSurfaceNote] } : {};
      })() : {}),
      metadata: { scenario, position, controls, market, ...(needsFx ? { fx } : {}), ...(hedge ? { hedge } : {}), ...(csp ? { csp } : {}), ...(collar ? { collar } : {}),
        ...(position ? { spot: { price: position.spot, basis: spotBasis, valuedAt: new Date(position.asOf).toISOString() } } : {}),
        inputSource: suppliedInputs ? "user" : "market",
        unit: position?.currency || "currency unspecified",
        // Leg entry prices and spot are per share; value, P&L, risk, Greeks in currency and the grid are for valueUnit.
        ...(position ? { units: { currency: position.currency, price: future ? "pts" : PRICE_UNIT, value: valueUnit } } : {}),
        methodology: "docs/research-data.md#options-scenario-analysis" },
    };
  },
};
