import { followLiveSparklinePrice } from "../../components/price-sparkline/model";
import { headlineQuoteDisplay } from "../column-values";
import { changeBasisSessionDate, quoteChangeBasis } from "../../market-data/market/change-basis";
import { getActiveQuoteDisplay, quoteDotMarketState, quoteHeadlineTime } from "../../market-data/market/status";
import { isQuoteStaleForDisplay } from "../../market-data/quotes/freshness";
import { baseSecuritySeries } from "../../time-series/base-series";
import { resolveStudies } from "../../time-series/studies/resolve";
import { DAY_MS } from "../../time-series/chart-bounds";
import type { ChartSpec, ResolvedSeries, TimeSeriesPoint } from "../../time-series/types";
import type { PricePoint, Quote, TickerFinancials } from "../../types/financials";
import type { WatchlistFormula } from "../../types/ticker";
import { tf } from "../../i18n";
import { canonicalExchange } from "../../utils/exchanges";
import { isFiniteNumber } from "../../utils/guards";
import { dailyBarDate } from "../../utils/price-history";
import { formulaChartSpec, legKey } from "./spec";

/** What a leg's listing has loaded, and for a future what its price counts (`USD / barrel`). */
export interface FormulaLegData {
  financials: TickerFinancials | null | undefined;
  priceUnit?: string | null;
  /** Its daily bars, for a value of an earlier session than its quote's (`legsNeedingCloses`). The history of `financials` may hold weekly ones. */
  closes?: readonly PricePoint[] | null;
}

export interface FormulaRowValue {
  /** Null while a leg has no price that belongs with the others'. */
  value: number | null;
  /** The value less the formula at the legs' previous closes; null when they are not of one session. */
  change: number | null;
  /** Null too when the previous value is zero or below, where a percent says nothing. */
  changePercent: number | null;
  /** The formula's series as the chart resolves it, for its unit and decimals; null when it cannot be computed. */
  series: ResolvedSeries | null;
  /** The leg the row is dated by: the one that is closed or stale beside one that trades, else the older. */
  dated: Quote | null;
  /** When that leg's price is from. */
  asOf: number | null;
  /** The legs do not trade together now: a value is of the older leg's session and is not live. */
  apart: boolean;
  /** Why there is no value, or what the chart warns of. */
  note: string | null;
}

/** The two days the studies are asked for: they read a formula's values by date, and these are the previous close and now. */
const PREVIOUS = new Date(Date.UTC(2000, 0, 3));
const CURRENT = new Date(PREVIOUS.getTime() + DAY_MS);

interface ComputedFormula {
  points: TimeSeriesPoint[];
  series: ResolvedSeries | null;
  error: string | null;
  warning: string | null;
}

/** A study's message without the study's name before it, which the row already is. */
const withoutStudyName = (message: string | undefined) => message?.replace(/^(?:Ratio|Spread|Formula): /, "") ?? null;

/** The formula worked out by the chart's own studies over `points`, each leg's prices by date. */
function computeFormula(spec: ChartSpec, legs: readonly FormulaLegData[], points: ReadonlyArray<readonly TimeSeriesPoint[]>): ComputedFormula {
  const base = spec.series.flatMap((series, index) => {
    const { financials, priceUnit } = legs[index]!;
    // The leg's unit and currency are read as the chart reads them; its prices are the ones given.
    const resolved = baseSecuritySeries(series, { ...financials, priceHistory: [] } as unknown as TickerFinancials, index, "1d", undefined, priceUnit);
    return resolved ? [{ ...resolved, points: [...points[index]!] }] : [];
  });
  const { series, errors, warnings } = resolveStudies(base, spec.studies, "1d");
  const [output] = series;
  return {
    points: output?.points ?? [],
    series: output ?? null,
    error: withoutStudyName(errors[0]),
    warning: output && output.points.length > 0 ? withoutStudyName(warnings[0]) : null,
  };
}

const point = (date: Date, value: number): TimeSeriesPoint => ({ date, observedAt: date, value }) as TimeSeriesPoint;

interface LegPrice {
  quote: Quote;
  /** LAST as the leg's own row shows it, and the close its move is from. */
  price: number;
  previous: number | null;
  /** The exchange's date of the session the price is of; for one that trades round the clock, its UTC day. */
  session: string | null;
  /** Its move is over the last 24 hours, from no close: a perpetual's, or a coin's its source has no UTC day for. */
  rolling: boolean;
}

function legPrice(quote: Quote | null | undefined): LegPrice | null {
  if (!quote || quote.delisting || !isFiniteNumber(quote.price)) return null;
  const display = headlineQuoteDisplay(getActiveQuoteDisplay(quote), quote);
  if (!display || !isFiniteNumber(display.price)) return null;
  const rolling = quoteChangeBasis(quote)?.kind === "24h";
  return {
    quote,
    price: display.price,
    previous: isFiniteNumber(display.change) ? display.price - display.change : null,
    session: changeBasisSessionDate(quote) ?? (rolling ? new Date(quote.lastUpdated).toISOString().slice(0, 10) : null),
    rolling,
  };
}

/** The date of the close a leg's move is measured from, when the quote says it. */
function previousCloseDate(quote: Quote): string | null {
  const basis = quoteChangeBasis(quote);
  if (basis?.kind === "utc day" && basis.day) return new Date(Date.parse(`${basis.day}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);
  return basis?.kind === "close" || basis?.kind === "settle" ? basis.date : null;
}

/** Whether the legs' moves are from one close, as far as their quotes date it, or all over the last 24 hours. */
function moveTogether(legs: readonly LegPrice[], oneSession: boolean): boolean {
  if (legs.some((leg) => leg.rolling)) return legs.every((leg) => leg.rolling);
  const closes = new Set(legs.map((leg) => previousCloseDate(leg.quote)));
  return closes.size === 1 ? oneSession || !closes.has(null) : oneSession && closes.size === 2 && closes.has(null);
}

/** The exchange's date of a daily bar. */
const barDay = (bar: PricePoint, exchange: string) => dailyBarDate(new Date(bar.date).getTime(), exchange);

/** A leg's close of an earlier session than its quote's, as the chart draws it: its daily bar's, or its quote's previous close. */
function closeOfSession(leg: LegPrice, session: string, bars: FormulaLegData["closes"], exchange: string): number | null {
  // A bar of a day still in progress when it was read has no close yet.
  const bar = bars?.findLast((entry) => !entry.partial && barDay(entry, exchange) === session);
  if (isFiniteNumber(bar?.close)) return bar.close;
  return previousCloseDate(leg.quote) === session ? leg.previous : null;
}

/** Whether a leg trades now and says so: what its price needs to stand beside another's of now. */
const isTrading = ({ quote }: LegPrice, now: number) => quoteDotMarketState(quote, now) === "REGULAR" && !isQuoteStaleForDisplay(quote, now);

/** The leg of the older session, for legs that neither trade together nor closed on one day; null when one's is unknown. */
function olderSession(legs: readonly LegPrice[], now: number): LegPrice | null {
  if (legs.some((leg) => leg.session == null) || legs.every((leg) => isTrading(leg, now))) return null;
  const older = legs.reduce((oldest, leg) => (leg.session! < oldest.session! ? leg : oldest));
  return legs.some((leg) => leg.session !== older.session) ? older : null;
}

/**
 * The legs whose daily bars the row's value needs: it is then of an older session than their quotes know a price for.
 * A coin's quote has its price at 00:00 UTC, which is near its bar's close and not it, so its bar is read too.
 */
export function legsNeedingCloses(legs: readonly FormulaLegData[], now = Date.now()): number[] {
  const prices = legs.map((leg) => legPrice(leg.financials?.quote));
  if (prices.some((price) => !price)) return [];
  const priced = prices as LegPrice[];
  const session = olderSession(priced, now)?.session;
  return session ? priced.flatMap((leg, index) => (
    leg.session !== session && (previousCloseDate(leg.quote) !== session || quoteChangeBasis(leg.quote)?.kind === "utc day") ? [index] : []
  )) : [];
}

const noValue = (note: string | null, dated: LegPrice | null = null): FormulaRowValue => ({
  value: null, change: null, changePercent: null, series: null, dated: dated?.quote ?? null,
  asOf: dated ? quoteHeadlineTime(dated.quote) : null, apart: false, note,
});

/** The leg the row is dated by. A closed or stale leg beside one that trades says so whichever printed last. */
function datingLeg(legs: readonly LegPrice[], live: (leg: LegPrice) => boolean): LegPrice {
  const resting = legs.filter((leg) => !live(leg));
  const candidates = resting.length > 0 ? resting : legs;
  return candidates.reduce((older, leg) => (quoteHeadlineTime(leg.quote) < quoteHeadlineTime(older.quote) ? leg : older));
}

/**
 * A formula row's value and move, from the quotes its legs already have: the chart's formula at each leg's LAST, and at
 * each leg's previous close where those are of one day. Legs that do not trade together and are of different sessions
 * (Tokyo's Friday beside New York's Thursday, a coin's Sunday beside a share's Friday) are never mixed: the value is
 * then the formula on the older leg's session, dated by it, with no move.
 */
export function formulaRowValue(
  formula: WatchlistFormula,
  legs: readonly FormulaLegData[],
  { now = Date.now(), spec = formulaChartSpec(formula) }: { now?: number; spec?: ChartSpec | null } = {},
): FormulaRowValue {
  if (!spec) return noValue("This version cannot read the formula.");
  const prices = legs.map((leg) => legPrice(leg.financials?.quote));
  const missing = prices.flatMap((price, index) => (price ? [] : [index]));
  if (missing.length > 0) {
    // Nothing answered yet says nothing; a leg with a quote and no price is why the row is blank.
    const named = missing.filter((index) => legs[index]!.financials?.quote || prices.some(Boolean));
    return noValue(named.length > 0 ? `No price for ${named.map((index) => legKey(formula.legs[index]!)).join(", ")}.` : null);
  }
  const priced = prices as LegPrice[];
  const live = (leg: LegPrice) => isTrading(leg, now);
  const oldest = olderSession(priced, now);
  if (oldest) {
    const closes = priced.map((leg, index) => (leg.session === oldest.session ? leg.price
      : closeOfSession(leg, oldest.session!, legs[index]!.closes, formula.legs[index]!.exchange)));
    if (closes.some((price) => price == null)) {
      const sessions = [...new Set(priced.map(({ session }) => session))].sort().join(", ");
      return { ...noValue(`Its listings' prices are not of one session: ${sessions}.`, oldest), apart: true };
    }
    return { ...finish(spec, legs, closes as number[], null), dated: oldest.quote, asOf: quoteHeadlineTime(oldest.quote), apart: true };
  }
  const dated = datingLeg(priced, live);
  const symbolsOf = (state: boolean) => formula.legs.flatMap(({ symbol }, index) => (live(priced[index]!) === state ? [symbol] : []));
  const [trading, resting] = [symbolsOf(true), symbolsOf(false)];
  // Two listings of one venue whose quotes do not date their session (a broker's futures) are of the same one.
  const oneSession = new Set(priced.map(({ session, quote }) => session ?? (canonicalExchange(quote.listingExchangeName || quote.exchangeName) || quote.symbol))).size === 1;
  if (!oneSession && resting.length > 0) return { ...noValue("Its listings' prices are not of one session.", dated), apart: true };
  const stale = priced.filter((leg) => isQuoteStaleForDisplay(leg.quote, now)).length;
  // One leg gone quiet while another trades: the price stands with its age, a move would not be one.
  const quiet = stale > 0 && stale < priced.length;
  const comparable = !quiet && priced.every((leg) => leg.previous != null) && moveTogether(priced, oneSession);
  const valued = finish(spec, legs, priced.map((leg) => leg.price), comparable ? priced.map((leg) => leg.previous!) : null);
  const apart = quiet || (trading.length > 0 && resting.length > 0);
  return {
    ...valued, dated: dated.quote, asOf: Math.min(...priced.map((leg) => quoteHeadlineTime(leg.quote))), apart,
    // Its price is of the close, the other's of now, on one day: the chart's bar of that day, and not what the ratio was at the close.
    note: valued.note ?? (apart && !quiet ? tf("Moves with {trading} after the {closed} close.", { trading: trading.join(", "), closed: resting.join(", ") }) : null),
  };
}

function finish(spec: ChartSpec, legs: readonly FormulaLegData[], current: readonly number[], previous: readonly number[] | null): Pick<FormulaRowValue, "value" | "change" | "changePercent" | "series" | "note"> {
  const computed = computeFormula(spec, legs, current.map((price, index) => [
    ...previous ? [point(PREVIOUS, previous[index]!)] : [], point(CURRENT, price),
  ]));
  const at = (date: Date) => computed.points.find((entry) => entry.date.getTime() === date.getTime())?.value;
  const value = at(CURRENT);
  if (computed.error || !isFiniteNumber(value)) {
    return { value: null, change: null, changePercent: null, series: null, note: computed.error ?? computed.warning };
  }
  const before = previous ? at(PREVIOUS) : null;
  const change = isFiniteNumber(before) ? value - before : null;
  return {
    value,
    change,
    changePercent: change != null && before! > 0 ? (change / before!) * 100 : null,
    series: computed.series,
    note: computed.warning,
  };
}

/** How many of a leg's latest bars a sparkline's month needs, daily or weekly. */
const HISTORY_BARS = 60;

/** The formula over the legs' latest bars and live prices, on the dates every leg has: what the row's sparkline draws. */
export function formulaHistory(formula: WatchlistFormula, legs: readonly FormulaLegData[], spec = formulaChartSpec(formula)): PricePoint[] {
  if (!spec) return [];
  const points = legs.map(({ financials }, index) => {
    // Each leg ends at its live price, as its own row's sparkline does.
    const history = followLiveSparklinePrice(financials?.priceHistory ?? [], financials?.quote, { assetCategory: financials?.quote?.instrumentType }).slice(-HISTORY_BARS);
    const byDay = new Map(history.flatMap((bar) => (isFiniteNumber(bar.close) ? [[barDay(bar, formula.legs[index]!.exchange), bar.close] as const] : [])));
    return [...byDay].sort(([left], [right]) => left.localeCompare(right)).map(([day, close]) => point(new Date(`${day}T00:00:00Z`), close));
  });
  if (points.some((leg) => leg.length === 0)) return [];
  return computeFormula(spec, legs, points).points.flatMap(({ date, value }) => (isFiniteNumber(value) ? [{ date, close: value }] : []));
}

/** Why the chart would not draw the formula for listings in these currencies, before any is quoted; null when it would. */
export function formulaUnitError(formula: WatchlistFormula, legs: ReadonlyArray<{ currency?: string; instrumentType?: string; priceUnit?: string | null }>): string | null {
  const spec = formulaChartSpec(formula);
  if (!spec) return null;
  const data = legs.map(({ currency, instrumentType, priceUnit }): FormulaLegData => ({
    financials: { quote: { currency, instrumentType, price: 1, lastUpdated: 0 } as Quote } as TickerFinancials, priceUnit,
  }));
  return computeFormula(spec, data, data.map(() => [point(CURRENT, 1)])).error;
}
