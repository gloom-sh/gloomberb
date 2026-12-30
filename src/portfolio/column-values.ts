import { listingCurrency, portfolioQuote } from "./valuation-quote";
import { portfolioDisplayTicker, portfolioExchange } from "./display-ticker";
// Public API: gloomberb/components re-exports getColumnValue, getSortValue and
// ColumnContext from here, so external plugins depend on their names and shapes.
import { exportedListingKey, listedSymbol } from "./listed-symbol";
import { comparablePriceEarnings, formatPriceEarnings } from "../utils/price-earnings";
import { convertMarketCapitalization, listedMarketCapitalization } from "../utils/market-capitalization";
import type { ColumnConfig } from "../types/config";
import type { AnalystResearchData, CorporateActionsData, MarketState, Quote, TickerFinancials } from "../types/financials";
import type { EarningsEvent } from "../types/data-provider";
import type { TickerRecord } from "../types/ticker";
import type { PeriodPnlRow } from "./period-pnl";
import type { ReportTime } from "../utils/utc-time";
import { colors, priceColor, shownPriceColor } from "../theme/colors";
import { getLanguage } from "../i18n";
import { formatQuoteAgeWithSource, formatQuoteBookCell, resolveQuoteAgeTimestamp } from "../market-data/quotes/time";
import { isQuoteStaleForDisplay } from "../market-data/quotes/freshness";
import { delistingStateLabel } from "../market-data/quotes/delisting";
import { formatFeedTime, formatShortDate, parseDisplayDate, type ShortDateOptions } from "../utils/datetime-format";
import { MISSING_VALUE, convertCurrency, formatCompact, formatCompactAmount, formatNumber, formatPercentRaw, formatTradeSize } from "../utils/format";
import {
  formatMarketCost,
  formatMarketCostWithCurrency,
  quoteFormatOptions,
  formatMarketPrice,
  formatMarketPriceWithCurrency,
  formatMarketQuantity,
  formatSignedMarketPrice,
  withCurrencyMinorDigits,
  withStablePriceDigits,
  type MarketFormatOptions,
} from "../market-data/market/format";
import {
  EXTENDED_SESSION_MARKS,
  extendedPrintSession,
  getActiveQuoteDisplay,
  getCompletedRegularSessionDisplay,
  getExtendedSessionDisplay,
  marketChangeColor,
  marketPriceColor,
  marketStateDot,
  headlineCloseDate,
  quoteDotMarketState,
  quoteHeadlineTime,
  quoteSessionStateLabel,
  type ActiveQuoteDisplay,
  type ExtendedSession,
  type SessionPriceDisplay,
} from "../market-data/market/status";
import { formatOptionTicker } from "../utils/options";
import { distributionHistory, forwardYieldMayHaveLapsed, lapsedDividend } from "../utils/forward-dividend";
import { isIndexLevel, quoteVolumeCurrency, reportedQuoteVolume } from "../market-data/market/index-level";
import { futuresQuoteFromSettle } from "../market-data/market/change-basis";
import { perpetualDisplaySymbol, perpetualListing } from "../tickers/perpetual-listing";
import { premiumToUnderlying, type PerpetualPremiumRow } from "../market-data/perpetual-premium";
import { currentListingName } from "../tickers/listing-name";
import { PRICE_SPARKLINE_COLUMN_ID } from "../components/price-sparkline/view";
import { followLiveSparklinePrice, resolveSparklineHistory, sparklineValues } from "../components/price-sparkline/model";
import {
  analystTargetDisplayCurrency,
  listingDividendYield,
  liveDividendYield,
  liveFiftyTwoWeekRange,
  liveForwardPE,
  liveMarketCapitalization,
  liveTrailingPE,
  measuresTrailingYield,
  targetReferencePrice,
} from "../market-data/quotes/live-valuation";
import {
  getPortfolioPositionMetrics,
  getPortfolioQuoteDisplay,
  isOptionTicker,
  optionContractSizeLabel,
  resolvePortfolioMarketValue,
  resolvePortfolioPositionPnl,
  portfolioPnlPercent,
  signedPositionDirection,
  type PortfolioPositionMetrics,
  type PortfolioPositionPnl,
} from "./position-metrics";
import {
  getPortfolioValuationDisplay,
  getPortfolioValuationTime,
  valuationTimeIso,
  valuesAtNominalPrice,
  valuesAtSettlement,
  type PortfolioValuationBasis,
} from "./valuation-basis";
import { futuresQuantityText, futuresSettlementDisplay, type PortfolioFuturesTerms } from "./futures-positions";
import { isFiniteNumber } from "../utils/guards";
import { formatBasisPoints } from "../utils/basis-points";
import { isYieldIndexSymbol } from "../tickers/index-roots";
import { currencyCodeLabel, heldCurrencyUnit } from "../utils/currency-units";
import {
  allocationFigures,
  formatAllocationDrift,
  formatAllocationWeight,
  formatTradeUnits,
  holdingTarget,
  type AllocationFigures,
  type WeightBasis,
} from "./allocation";

/**
 * A position's move on the day in the book's currency: its price's move, and where the currency's own
 * move is known (`fxDayMoves`) that too, its value before taken at the previous FX close.
 */
function positionDayPnl(
  position: { units: number; isNotional: boolean },
  quote: { price: number; change: number },
  quoteCurrency: string,
  ctx: Pick<ColumnContext, "baseCurrency" | "fxDayMoves">,
  toBaseQuote: (value: number) => number,
): number {
  const units = position.units;
  const factor = quoteCurrency === ctx.baseCurrency || position.isNotional ? undefined : ctx.fxDayMoves?.get(quoteCurrency);
  if (factor == null || !Number.isFinite(factor) || factor <= 0) return toBaseQuote(units * quote.change);
  return toBaseQuote(units * quote.price) - toBaseQuote(units * (quote.price - quote.change)) / factor;
}

export interface ColumnContext {
  /** Active display language: localized compact cells invalidate when it changes. */
  language?: string;
  collectionName?: (ticker: TickerRecord, quote?: Quote | null) => string | undefined;
  activeTab?: string;
  /** The market most of the list's listings trade in (listHomeMarket): a row outside it shows its venue (BA:LSE). */
  homeMarket?: string;
  /** Money columns convert into this: a portfolio's totals currency, else the base currency. */
  baseCurrency: string;
  exchangeRates: Map<string, number>;
  /**
   * Each currency's move on the day against `baseCurrency`, as a factor (1.001 for +0.1%): DAY holds a
   * holding's currency move with its price's, as the summary's day and `portfolio show` do.
   */
  fxDayMoves?: ReadonlyMap<string, number>;
  /** Clock for quote age (per second while shown) and day-based columns. */
  now: number;
  /**
   * What market values, P&L, weights and the day's move are priced at, and LAST, CHG and CHG% show with
   * it (rowHeadlineDisplay).
   */
  valuationBasis?: PortfolioValuationBasis;
  /**
   * What a portfolio's weights divide by (allocationWeightBase): its priced holdings at net market value
   * plus its cash, or, for a book that holds a short, its gross exposure.
   */
  portfolioWeightBase?: number;
  /** Which of the two `portfolioWeightBase` is. */
  portfolioWeightBasis?: WeightBasis;
  /** The portfolio's target weights in percent, by symbol. */
  portfolioTargets?: Readonly<Record<string, number>>;
  supplementalVersion?: number;
  analystResearch?: Map<string, AnalystResearchData | null>;
  corporateActions?: Map<string, CorporateActionsData | null>;
  earningsEvents?: Map<string, EarningsEvent | null>;
  /** Each row's stock perpetual by ticker, null for none; a row is missing while its lookup loads. */
  perpetuals?: ReadonlyMap<string, ListedPerpetual | null>;
  /** Moves whenever `perpetuals` does. */
  perpetualsVersion?: number;
  /**
   * Each future's contract size and settlement by symbol (loadPortfolioFuturesTerms):
   * at the close a future is valued, and its Last shown, at its settlement.
   */
  futuresTerms?: ReadonlyMap<string, PortfolioFuturesTerms>;
  /** Moves whenever `futuresTerms` does. */
  futuresTermsVersion?: number;
  /**
   * P&L over a period instead of since cost (the pane's P&L From): P&L shows each row's P&L between the
   * two closes and P&L% its contribution to the book.
   */
  periodPnl?: { rows: ReadonlyMap<string, PeriodPnlRow>; pending: boolean; lines?: readonly PeriodSummaryLine[] | null };
  /** Moves whenever `periodPnl` does. */
  periodPnlVersion?: number;
}

/** A line under a period's rows (`FX HKD`, `HKD total`): its label, P&L and contribution. */
export interface PeriodSummaryLine {
  id: string;
  label: string;
  /** Null when every holding it covers is left out. */
  pnl: number | null;
  contribution: number | null;
}

/** A row's P&L or contribution over the pane's period: `…` while the closes load, `—` without both. */
function periodPnlCell(period: NonNullable<ColumnContext["periodPnl"]>, symbol: string, field: "pnl" | "contribution"): { text: string; color?: string } {
  const row = period.rows.get(symbol);
  if (!row) return { text: period.pending ? "…" : MISSING_VALUE };
  return periodPnlFigure(row[field], field);
}

/** A period's P&L (`pnl`) or contribution figure as the P&L and P&L% cells show it, the FX line's included. */
export function periodPnlFigure(value: number | null | undefined, field: "pnl" | "contribution"): { text: string; color?: string; value?: number } {
  if (value == null || !Number.isFinite(value)) return { text: MISSING_VALUE };
  return field === "pnl"
    ? { text: formatCompactAmount(value, { signed: true, locale: getLanguage() }), color: shownPriceColor(value, 2), value }
    : { text: formatPercentRaw(value), color: shownPriceColor(value, 2), value };
}

/** A row's stock perpetual as PERP% and FUND 8H read it; rates are fractions. */
interface ListedPerpetual extends PerpetualPremiumRow {
  marketId: string;
  /** Funding per eight hours, whatever interval the venue pays on. */
  fundingRate8h: number | null;
  /** The venue's latest reading is old. */
  stale: boolean;
}

/** The two perpetual columns: what each reads from the row's contract. */
const PERPETUAL_FIELDS = { perp_premium: "underlyingPremium", perp_funding: "fundingRate8h" } as const;

/** A perpetual's rate in percent: two decimals for a premium, four for funding, as PERP shows them. */
export function formatPerpetualRate(value: number, decimals: number): string {
  const fixed = Math.abs(value * 100).toFixed(decimals);
  return `${/[1-9]/.test(fixed) ? (value > 0 ? "+" : "-") : ""}${fixed}%`;
}

/** PERP% is against the row's own stock quote while that is live (premiumToUnderlying). */
function perpetualValue(columnId: keyof typeof PERPETUAL_FIELDS, symbol: string, ctx: ColumnContext, quote: Quote | undefined): { pending: boolean; data: ListedPerpetual | null; value: number | null } {
  const perp = mapData(ctx.perpetuals, symbol);
  const value = !perp.data ? null
    : columnId === "perp_premium" ? premiumToUnderlying(perp.data, quote) : perp.data[PERPETUAL_FIELDS[columnId]];
  return { ...perp, value: value ?? null };
}

/** Position and calendar dates as "Jan 5", read in UTC. */
const MONTH_DAY: ShortDateOptions = { year: false, utc: true, fallback: MISSING_VALUE };

/** A day column: "5 Jan" on screen, the ISO day in an export (an empty cell without one), as AS OF exports its day. */
function dayCell(date: Date | null): { text: string; value: string | null } {
  const text = formatShortDate(date, MONTH_DAY);
  return { text, value: date && Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : null };
}

function startOfUtcDay(date: Date): number {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

function daysSince(value: Date | string | number | null | undefined, now: number): number | null {
  const date = parseDisplayDate(value);
  if (!date) return null;
  const days = Math.floor((startOfUtcDay(new Date(now)) - startOfUtcDay(date)) / 86_400_000);
  return days >= 0 ? days : null;
}

function formatHeldDays(days: number | null): string {
  if (days == null) return MISSING_VALUE;
  if (days < 365) return `${days}d`;
  return `${formatNumber(days / 365, 1)}y`;
}

function activePositions(ticker: TickerRecord, activeTab: string | undefined): TickerRecord["metadata"]["positions"] {
  return activeTab
    ? ticker.metadata.positions.filter((position) => position.portfolio === activeTab)
    : ticker.metadata.positions;
}

function earliestDateAcquired(ticker: TickerRecord, activeTab: string | undefined): Date | null {
  return activePositions(ticker, activeTab)
    .map((position) => parseDisplayDate(position.dateAcquired))
    .filter((date): date is Date => date != null)
    .sort((left, right) => left.getTime() - right.getTime())[0] ?? null;
}

function positionSideLabel(ticker: TickerRecord, activeTab: string | undefined): string | null {
  const positions = activePositions(ticker, activeTab);
  if (positions.length === 0) return null;
  const shortCount = positions.filter((position) => signedPositionDirection(position) < 0).length;
  if (shortCount === 0) return "LONG";
  if (shortCount === positions.length) return "SHORT";
  return "MIX";
}

/**
 * The currency a row is listed in: its position's, else its quote's or the one saved with it. An index's level is in
 * points and has none, and a row whose currency no source gave (a coin pair before its quote) shows none, never the
 * dollars it is valued in meanwhile: a row not held has no position currency, only that fallback.
 */
function listedCurrency(
  metrics: Pick<PortfolioPositionMetrics, "positionCount" | "positionCurrency">,
  ticker: TickerRecord,
  quote: TickerFinancials["quote"],
): string {
  const held = metrics.positionCount > 0 ? metrics.positionCurrency : "";
  if (!held && isIndexLevel(quote?.instrumentType || ticker.metadata.assetCategory)) return "";
  return (held || quote?.currency || ticker.metadata.currency || "").toUpperCase();
}

function compactText(value: string | null | undefined): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : MISSING_VALUE;
}

function targetValue(data: AnalystResearchData | null | undefined): number | null {
  const target = data?.priceTarget;
  return target?.average ?? target?.median ?? target?.high ?? target?.low ?? null;
}

function mapData<T>(map: ReadonlyMap<string, T | null> | undefined, symbol: string): { pending: boolean; data: T | null } {
  if (!map) return { pending: false, data: null };
  if (!map.has(symbol)) return { pending: true, data: null };
  return { pending: false, data: map.get(symbol) ?? null };
}

function futureOrLatestDate<T>(
  values: readonly T[],
  getDate: (value: T) => string | Date | number | null | undefined,
  now: number,
): Date | null {
  const dates = values
    .map(getDate)
    .map(parseDisplayDate)
    .filter((date): date is Date => date != null)
    .sort((left, right) => left.getTime() - right.getTime());
  if (dates.length === 0) return null;
  const today = startOfUtcDay(new Date(now));
  return dates.find((date) => startOfUtcDay(date) >= today) ?? dates.at(-1) ?? null;
}

function nextEarningsDate(symbol: string, ctx: ColumnContext): { pending: boolean; date: Date | null } {
  const event = mapData(ctx.earningsEvents, symbol);
  if (event.pending) return { pending: true, date: null };
  if (event.data) return { pending: false, date: event.data.earningsDate };

  const actions = mapData(ctx.corporateActions, symbol);
  if (actions.pending) return { pending: true, date: null };
  return {
    pending: false,
    date: futureOrLatestDate(actions.data?.earnings ?? [], (earning) => earning.date, ctx.now),
  };
}

/**
 * DIV%: the yield at the live price; a trailing one as DVD measures it from
 * the cash history once that has loaded (listingDividendYield), and none
 * once a forward yield's dividend has stopped (lapsedDividend), pending while
 * the history that says so loads.
 */
function currentDividendYield(
  symbol: string,
  quote: TickerFinancials["quote"],
  fundamentals: TickerFinancials["fundamentals"],
  ctx: ColumnContext,
): { pending: boolean; value: number | null } {
  const now = new Date(ctx.now);
  // The rows the corporate actions are loaded for (usePortfolioSupplementalData); a trailing yield is never withdrawn, so it does not wait.
  if (measuresTrailingYield(fundamentals)) {
    return { pending: false, value: listingDividendYield(quote, fundamentals, mapData(ctx.corporateActions, symbol).data, now) ?? null };
  }
  const value = liveDividendYield(quote, fundamentals) ?? null;
  if (value == null || !forwardYieldMayHaveLapsed(fundamentals, now)) return { pending: false, value };
  const actions = mapData(ctx.corporateActions, symbol);
  if (actions.pending) return { pending: true, value: null };
  return { pending: false, value: lapsedDividend(fundamentals!.exDividendDate, distributionHistory(actions.data, now), now) ? null : value };
}

function exDividendDate(symbol: string, ctx: ColumnContext): { pending: boolean; date: Date | null } {
  const actions = mapData(ctx.corporateActions, symbol);
  if (actions.pending) return { pending: true, date: null };
  return {
    pending: false,
    date: futureOrLatestDate(actions.data?.dividends ?? [], (dividend) => dividend.exDate, ctx.now),
  };
}

/** LAST, CHG and quote-derived columns show the traded price; positions in
 * options are valued at their mark (see getPortfolioQuoteDisplay). */
function tradedQuoteDisplay(
  metrics: ReturnType<typeof getPortfolioPositionMetrics>,
  valuation: ActiveQuoteDisplay | null,
  quote: TickerFinancials["quote"],
): ActiveQuoteDisplay | null {
  return valuation && metrics.valuesAtMark ? getActiveQuoteDisplay(quote) : valuation;
}

/**
 * The regular session's price and move, as `quote` heads Last: once the
 * session is over, and in the pre-market while the quote carries the last
 * session's close and move, that close and its move, frozen, because the EXT%
 * column carries the extended print measured from that close. Until the close,
 * and wherever no close is reported (a pre-market quote without it, venues
 * without extended hours), the traded price as above. A watchlist's LAST and
 * CHG% (its Avg Day averages this CHG%), and a book's valued at the regular
 * close, which is this price; a book valued at the latest print shows that
 * print instead (rowHeadlineDisplay).
 */
export function headlineQuoteDisplay(
  traded: ActiveQuoteDisplay | null,
  quote: TickerFinancials["quote"],
): ActiveQuoteDisplay | null {
  return traded ? getCompletedRegularSessionDisplay(quote) ?? traded : null;
}

/**
 * LAST, CHG and CHG% of a row: the price its figures use, so LAST times the
 * shares is MKT VAL and CHG times them is DAY. In a book valued at the latest
 * print, that print and its move from the close DAY measures from, naming its
 * session when it is a pre-market, after-hours or overnight trade (`AH
 * 158.78`); an option shows its trade, valued at its mark. A book at the
 * regular close, and a list that values nothing (no `valuationBasis`, a
 * watchlist), show the regular session as `quote` heads it
 * (headlineQuoteDisplay), with the extended print in EXT%.
 */
function rowHeadlineDisplay(
  traded: ActiveQuoteDisplay | null,
  quote: TickerFinancials["quote"],
  ctx: Pick<ColumnContext, "valuationBasis">,
): SessionPriceDisplay | null {
  if (ctx.valuationBasis !== "latest-print" || !traded) return headlineQuoteDisplay(traded, quote);
  const session = extendedPrintSession(quote, traded.price);
  return session ? { ...traded, session } : traded;
}

/**
 * The quote an AGE cell measures: a completed session's price is as old as its close, the time the row's as_of
 * gives (quoteHeadlineTime), not its latest after-hours print or the moment it was received.
 */
function agedQuote<Q extends Quote | null | undefined>(quote: Q): Q {
  if (!quote) return quote;
  const headlineAt = quoteHeadlineTime(quote);
  return Number.isFinite(headlineAt) && headlineAt < quote.lastUpdated ? { ...quote, receivedAt: undefined, lastUpdated: headlineAt } : quote;
}

/**
 * When a row's LAST was observed, its AS OF: in a book, the price its value
 * uses (getPortfolioValuationTime); in a list that values nothing (no
 * `valuationBasis`, a watchlist), the regular session `quote` heads it with
 * (rowHeadlineDisplay), dated as `quote` dates it: once the session is over at
 * its close, never at the after-hours print EXT% shows beside it.
 */
function rowAsOfTime(
  quote: Quote | undefined,
  ctx: Pick<ColumnContext, "valuationBasis">,
  metrics: PortfolioPositionMetrics,
  settlement: Parameters<typeof getPortfolioValuationTime>[3],
): ReportTime | null {
  if (ctx.valuationBasis == null && quote && !quote.nominalPrice) {
    const time = quoteHeadlineTime(quote);
    return Number.isFinite(time) && time > 0 ? { time, dateOnly: false } : null;
  }
  return getPortfolioValuationTime(quote, ctx.valuationBasis, metrics, settlement);
}

// A watchlist has no position to value. Its volume, time and percent move need no currency.
function rowQuote(ticker: TickerRecord, quote: Quote | null | undefined, ctx: ColumnContext): Quote | undefined {
  return ctx.activeTab || ctx.valuationBasis ? portfolioQuote(ticker, quote, ctx.activeTab) : quote ?? undefined;
}

/**
 * A row's AS OF as an export writes it (an ISO instant in UTC, or the day of
 * a close or settlement the venue gives no hour for): what a list's Export
 * CSV dates each row by, so its as_of is its LAST's.
 */
export function getRowAsOfIso(ticker: TickerRecord, financials: TickerFinancials | undefined, ctx: ColumnContext): string | null {
  const sent = rowQuote(ticker, financials?.quote, ctx);
  const { position: positionMetrics } = rowPositionMetrics(ticker, ctx, listingCurrency(ticker, sent), sent);
  const futures = positionMetrics.isFuture ? ctx.futuresTerms?.get(ticker.metadata.ticker) : undefined;
  return valuationTimeIso(rowAsOfTime(futuresQuoteFromSettle(sent, futures), ctx, positionMetrics, futures?.settlement));
}

/** CHG% as shown: the headline's, else the quote's own when no position price is usable. */
function headlineChangePercent(
  headline: ActiveQuoteDisplay | null,
  quote: TickerFinancials["quote"],
): number | undefined {
  if (headline) return headline.changePercent;
  return quote ? (getCompletedRegularSessionDisplay(quote) ?? quote).changePercent : undefined;
}

/** The 52W% cell's muted mark for a range read from the stored daily bars (Quote.yearRangeBasis). */
export const RANGE_FROM_BARS_NOTE = "bars";

function fiftyTwoWeekPosition(displayQuote: ActiveQuoteDisplay | null, quote: TickerFinancials["quote"]): number | null {
  const range = displayQuote ? liveFiftyTwoWeekRange(quote, displayQuote.price) : null;
  return displayQuote && range ? ((displayQuote.price - range.low) / (range.high - range.low)) * 100 : null;
}

/** The row's weight, target, drift and trade, from its own live value and the pane's total. */
function rowAllocation(
  ticker: TickerRecord,
  activeQuote: ActiveQuoteDisplay | null,
  baseMetrics: ReturnType<typeof getPortfolioPositionMetrics>,
  toBaseQuote: (value: number) => number,
  ctx: ColumnContext,
): AllocationFigures & { unpriced: boolean } {
  const held = baseMetrics.positionCount > 0;
  const unitPrice = activeQuote ? toBaseQuote(activeQuote.price) : null;
  const marketValue = held ? resolvePortfolioMarketValue(baseMetrics, unitPrice)?.net ?? null : 0;
  const contractPrice = unitPrice != null && (baseMetrics.isOption || baseMetrics.isFuture) && baseMetrics.multiplierHint > 1
    ? unitPrice * baseMetrics.multiplierHint : unitPrice;
  return {
    ...allocationFigures(
      { held, marketValue, units: baseMetrics.totalShares, unitPrice: contractPrice },
      ctx.portfolioWeightBase,
      holdingTarget(ctx.portfolioTargets, ticker.metadata.ticker),
    ),
    unpriced: held && marketValue == null,
  };
}

/** A held position without a price says so where its allocation would be. */
const UNPRICED = "n/a";

/**
 * The symbol the Ticker column shows after its market-state dot: an option reads as its contract (`AAPL C $300
 * Dec'26`, from an OCC code or a broker's symbol), a perpetual as its venue writes it (`BZUSDT`, `xyz:BRENTOIL`),
 * the venue being its exchange.
 */
export function tickerDisplayName(ticker: TickerRecord): string {
  if (isOptionTicker(ticker)) return formatOptionTicker(ticker.metadata.ticker);
  const perpetual = perpetualListing(ticker.metadata.ticker, portfolioExchange(ticker.metadata));
  return perpetual ? perpetualDisplaySymbol(perpetual) : ticker.metadata.ticker;
}

export function resolvePortfolioPriceValue(
  activeQuote: ActiveQuoteDisplay | null,
  brokerMarkPrice: number | undefined,
  formatOptions: MarketFormatOptions = {},
  maxWidth?: number,
  marketState?: MarketState,
): { text: string; color?: string } {
  if (activeQuote) {
    return {
      text: formatMarketPrice(activeQuote.price, { ...formatOptions, maxWidth }),
      color: marketPriceColor(activeQuote.change, marketState),
    };
  }
  if (brokerMarkPrice != null) {
    return { text: formatMarketPrice(brokerMarkPrice, { ...formatOptions, maxWidth }) };
  }
  return { text: MISSING_VALUE };
}

/**
 * What Last and Chg show for a future valued at the close: the settlement it is valued at and the move
 * from the one before, so its value is still Last times its quantity.
 */
function settledHeadline(
  metrics: PortfolioPositionMetrics,
  ctx: Pick<ColumnContext, "valuationBasis">,
  futures: PortfolioFuturesTerms | undefined,
): ActiveQuoteDisplay | null {
  return futures?.settlement && valuesAtSettlement(metrics, ctx.valuationBasis ?? "latest-print")
    ? futuresSettlementDisplay(futures.settlement) : null;
}

/** One contract as the terms word it ("100 oz"), else its multiplier ("100"); none while the size is unknown. */
function futuresContractSizeLabel(
  futures: PortfolioFuturesTerms | undefined,
  multiplier: number,
  metrics: Pick<PortfolioPositionMetrics, "unknownContractSize">,
): { size: string } | null {
  if (futures?.size) return futures.size;
  return !metrics.unknownContractSize && multiplier > 1 ? { size: formatMarketQuantity(multiplier) } : null;
}

interface RowPositionMetrics {
  quoteCurrency: string;
  quote: Quote | undefined;
  /** What the figures were worked out for: a context that disagrees works them out again. */
  activeTab: string | undefined;
  baseCurrency: string;
  exchangeRates: Map<string, number>;
  /** In the position's own currency. */
  position: PortfolioPositionMetrics;
  /** Converted into the pane's currency (`ctx.baseCurrency`). */
  base: PortfolioPositionMetrics;
}

/** Each shared context's row figures, by record. */
const sharedRowMetrics = new WeakMap<ColumnContext, WeakMap<TickerRecord, RowPositionMetrics>>();
const rowMetricsByOwner = new WeakMap<object, WeakMap<TickerRecord, RowPositionMetrics>>();

/**
 * Lets the cells and sort keys read with `ctx` work out each row's position figures once per quote,
 * rather than twice a cell: a pane's rows recompute every visible cell when a quote ticks.
 */
export function sharePositionMetrics<T extends ColumnContext>(ctx: T, owner: object = ctx): T {
  let rows = rowMetricsByOwner.get(owner);
  if (!rows) {
    rows = new WeakMap();
    rowMetricsByOwner.set(owner, rows);
  }
  sharedRowMetrics.set(ctx, rows);
  return ctx;
}

function computeRowPositionMetrics(ticker: TickerRecord, ctx: ColumnContext, quoteCurrency: string, quote: Quote | undefined): RowPositionMetrics {
  const { activeTab, baseCurrency, exchangeRates } = ctx;
  return {
    quoteCurrency,
    quote,
    activeTab,
    baseCurrency,
    exchangeRates,
    position: getPortfolioPositionMetrics(ticker, ctx.activeTab, quoteCurrency, undefined, quote),
    base: getPortfolioPositionMetrics(ticker, ctx.activeTab, quoteCurrency, {
      currency: baseCurrency,
      convert: (value, currency) => convertCurrency(value, currency, baseCurrency, exchangeRates),
    }, quote),
  };
}

/** A row's position figures, in its own currency and in the pane's (sharePositionMetrics). */
function rowPositionMetrics(
  ticker: TickerRecord,
  ctx: ColumnContext,
  quoteCurrency: string,
  quote: Quote | undefined,
): RowPositionMetrics {
  const rows = sharedRowMetrics.get(ctx);
  if (!rows) return computeRowPositionMetrics(ticker, ctx, quoteCurrency, quote);
  const cached = rows.get(ticker);
  if (
    cached
    && cached.quote === quote
    && cached.quoteCurrency === quoteCurrency
    && cached.activeTab === ctx.activeTab
    && cached.baseCurrency === ctx.baseCurrency
    && cached.exchangeRates === ctx.exchangeRates
  ) return cached;
  const entry = computeRowPositionMetrics(ticker, ctx, quoteCurrency, quote);
  rows.set(ticker, entry);
  return entry;
}

export function getColumnValue(
  col: ColumnConfig,
  ticker: TickerRecord,
  financials: TickerFinancials | undefined,
  ctx: ColumnContext,
): {
  text: string; note?: string; color?: string; value?: number | string | null; valueUnit?: string; pnlBasis?: PortfolioPositionPnl["basis"];
  /** LAST's: the extended session of the print the row is at (`AH`), which a view without LAST names beside the move. */
  session?: ExtendedSession;
} {
  ticker = portfolioDisplayTicker(ticker);
  const sent = rowQuote(ticker, financials?.quote, ctx);

  const fundamentals = financials?.fundamentals;
  const quoteCurrency = listingCurrency(ticker, sent);

  const { position: positionMetrics, base: baseMetrics } = rowPositionMetrics(ticker, ctx, quoteCurrency, sent);
  const futures = positionMetrics.isFuture ? ctx.futuresTerms?.get(ticker.metadata.ticker) : undefined;
  // A future's move as FUT and `quote` measure it with its terms.
  const quote = futuresQuoteFromSettle(sent, futures);
  // The latest print, which the quote columns read, and the price the position is valued at.
  const liveQuote = getPortfolioQuoteDisplay(positionMetrics, quote);
  const activeQuote = getPortfolioValuationDisplay(positionMetrics, quote, ctx.valuationBasis, futures?.settlement);
  const displayQuote = tradedQuoteDisplay(positionMetrics, liveQuote, quote);
  const headlineQuote: SessionPriceDisplay | null = settledHeadline(positionMetrics, ctx, futures) ?? rowHeadlineDisplay(displayQuote, quote, ctx);
  const { positionCurrency, totalShares, totalCost, totalCostUnits, totalPriceUnits, multiplierHint, brokerMarkPrice } = positionMetrics;

  const toBaseQuote = (value: number) =>
    convertCurrency(value, quoteCurrency, ctx.baseCurrency, ctx.exchangeRates);
  const positionPnl = resolvePortfolioPositionPnl(baseMetrics,
    activeQuote ? toBaseQuote(activeQuote.price) : null);
  const formatOptions: MarketFormatOptions = {
    assetCategory: ticker.metadata.assetCategory,
    multiplier: multiplierHint,
    priceBasis: positionMetrics.priceBasis,
  };
  // Streamed prices keep one decimal count per instrument, so a tick landing on
  // a whole dime does not print 150.1 and jump the column's digits.
  const currentQuoteOptions = withStablePriceDigits(
    { ...formatOptions, ...quoteFormatOptions(quote, ticker.metadata.assetCategory, financials?.quoteMetadata?.instrumentType) },
    quoteCurrency,
    quote,
  );
  const markOptions = withStablePriceDigits(formatOptions, positionCurrency || quoteCurrency, { price: brokerMarkPrice });

  switch (col.id) {
    case "ticker": {
      // A print older than its venue's latest session pictures no session, not the market's current one.
      const statusDot = marketStateDot(quoteDotMarketState(quote, ctx.now));
      // An export names the listing with its venue, without the dot: BA:LSE, never a bare BA read as Boeing.
      return { text: `${statusDot} ${listedSymbol(ticker, tickerDisplayName(ticker), ctx.homeMarket)}`, value: exportedListingKey(ticker) };
    }
    case "name": {
      const name = ctx.collectionName?.(ticker, quote);
      const original = currentListingName(ticker, quote) || ticker.metadata.name || quote?.name;
      return name ? { text: name, value: original ?? "" } : { text: compactText(original) };
    }
    case "asset_type":
      return { text: compactText(ticker.metadata.assetCategory) };
    case "exchange":
      return {
        text: compactText(
          // A row saved as 247540:KRX shows KOSDAQ, the board its quote is read on.
          quote?.tradingExchangeName
          || quote?.listingExchangeName
          || quote?.exchangeName
          || quote?.routingExchangeName
          || ticker.metadata.exchange,
        ),
      };
    case "currency":
      return { text: compactText(currencyCodeLabel(listedCurrency(positionMetrics, ticker, quote))) };
    case "sector":
      return { text: compactText(ticker.metadata.sector || financials?.profile?.sector) };
    case "industry":
      return { text: compactText(ticker.metadata.industry || financials?.profile?.industry) };
    case "tags":
      return { text: ticker.metadata.tags.length > 0 ? ticker.metadata.tags.join(",") : MISSING_VALUE };
    case "price": {
      const cell = resolvePortfolioPriceValue(headlineQuote, brokerMarkPrice, headlineQuote ? currentQuoteOptions : markOptions, col.width, quote?.marketState);
      // An extended-hours print says which session it is from, before it so the digits stay aligned: AH 158.78.
      // The table widens the column to fit; an export keeps the price.
      const session = headlineQuote?.session;
      return session ? { ...cell, text: `${EXTENDED_SESSION_MARKS[session]} ${cell.text}`, value: headlineQuote.price, session } : cell;
    }
    case "change":
      if (!headlineQuote) return { text: MISSING_VALUE };
      // A listing that no longer trades has no day's move: its last session's is years old.
      if (quote?.delisting) return { text: delistingStateLabel(quote.delisting), color: colors.warning };
      return {
        text: formatSignedMarketPrice(headlineQuote.change, { ...currentQuoteOptions, maxWidth: col.width }),
        color: marketChangeColor(headlineQuote.change, quote?.marketState),
      };
    case "bid":
      return { text: quote?.bid != null ? formatMarketPrice(quote.bid, { ...currentQuoteOptions, maxWidth: col.width }) : MISSING_VALUE };
    case "ask":
      return { text: quote?.ask != null ? formatMarketPrice(quote.ask, { ...currentQuoteOptions, maxWidth: col.width }) : MISSING_VALUE };
    case "spread":
      return {
        text: quote?.bid != null && quote?.ask != null
          ? formatMarketPrice(quote.ask - quote.bid, { ...currentQuoteOptions, maxWidth: col.width })
          : MISSING_VALUE,
      };
    case "spread_pct": {
      if (!isFiniteNumber(quote?.bid) || !isFiniteNumber(quote?.ask)) return { text: MISSING_VALUE };
      const midpoint = (quote.bid + quote.ask) / 2;
      if (midpoint === 0) return { text: MISSING_VALUE };
      return { text: formatPercentRaw(((quote.ask - quote.bid) / Math.abs(midpoint)) * 100) };
    }
    case "bid_ask_size": {
      if (!isFiniteNumber(quote?.bidSize) && !isFiniteNumber(quote?.askSize)) return { text: MISSING_VALUE };
      return { text: `${formatTradeSize(quote?.bidSize, { compact: true })}/${formatTradeSize(quote?.askSize, { compact: true })}` };
    }
    case "book_time": {
      // On the reader's clock, as the header says, behind its session and feed marks (◷AH 24 Nov 23:40); the words are the ticket's and DES's.
      const book = formatQuoteBookCell(quote, ctx.now);
      if (!book) return { text: MISSING_VALUE };
      // A book the source sent without its time says so, never borrows the trade's, and exports no time.
      if (!book.dated) return { text: book.text, color: colors.textDim };
      // An export writes the instant whole, as ISO: the cell leaves out the year and the seconds.
      return { text: book.text, value: new Date(quote!.bidAskTime!).toISOString() };
    }
    case "change_pct": {
      if (quote?.delisting) return { text: delistingStateLabel(quote.delisting), color: colors.warning };
      const changePercent = headlineChangePercent(headlineQuote, quote);
      if (!quote) return { text: MISSING_VALUE };
      // A yield moves in basis points (-5.4bp), as `quote` and QQ give it, not a percent of a percent. An export keeps
      // the percent to the cell's two decimals, as QQ's Change % does beside its Chg bp.
      const move = headlineQuote?.change;
      const yieldMove = isYieldIndexSymbol(ticker.metadata.ticker) && isFiniteNumber(move) ? move : null;
      return {
        text: yieldMove != null ? formatBasisPoints(yieldMove, 1) : formatPercentRaw(changePercent),
        color: marketChangeColor(changePercent, quote.marketState),
        ...(isFiniteNumber(changePercent) ? { value: Math.round(changePercent * 100) / 100 } : {}),
      };
    }
    case "volume": {
      const volume = reportedQuoteVolume(quote);
      return { text: volume != null ? formatCompact(volume, { fixedDecimals: true, locale: getLanguage() }) : MISSING_VALUE, value: volume };
    }
    case "dollar_volume": {
      const traded = tradedValue(quote, displayQuote, toBaseQuote);
      return { text: traded == null ? MISSING_VALUE : formatCompact(traded, { fixedDecimals: true, locale: getLanguage() }), value: traded };
    }
    case "range_52w": {
      const position = fiftyTwoWeekPosition(displayQuote, quote);
      if (position == null) return { text: MISSING_VALUE };
      // A range the service read from the stored daily bars, the source's being no year's, says so as the ticker pane does.
      return { text: formatPercentRaw(Math.max(0, Math.min(100, position))),
        ...(quote?.yearRangeBasis === "daily-bars" ? { note: RANGE_FROM_BARS_NOTE } : {}) };
    }
    case "market_cap": {
      const cap = liveMarketCapitalization(quote, fundamentals);
      const value = cap ? listedMarketCapitalization(convertMarketCapitalization(cap.value, cap.currency, ctx.baseCurrency, ctx.exchangeRates)) : null;
      // An export writes the whole figure, not the three digits the cell shows (72.27B), in the base currency it names.
      return { text: value == null ? MISSING_VALUE : formatCompact(value, { fixedDecimals: true, locale: getLanguage() }), value, valueUnit: ctx.baseCurrency };
    }
    case "pe":
      return { text: formatPriceEarnings(liveTrailingPE(quote, fundamentals)) };
    case "forward_pe":
      return { text: formatPriceEarnings(liveForwardPE(quote, fundamentals)) };
    case "dividend_yield": {
      const dividendYield = currentDividendYield(ticker.metadata.ticker, quote, fundamentals, ctx);
      if (dividendYield.pending) return { text: "…" };
      return { text: dividendYield.value != null ? `${(dividendYield.value * 100).toFixed(2)}%` : MISSING_VALUE };
    }
    case "ext_hours": {
      const changePercent = getExtendedSessionDisplay(quote)?.changePercent;
      if (!isFiniteNumber(changePercent)) return { text: MISSING_VALUE };
      return { text: formatPercentRaw(changePercent), color: shownPriceColor(changePercent, 2) };
    }
    case "side":
      return { text: positionSideLabel(ticker, ctx.activeTab) ?? MISSING_VALUE };
    case "shares":
      if (positionMetrics.positionCount === 0) return { text: MISSING_VALUE };
      // Futures and listed options count contracts and say what each one is: -1,000 × 100 oz, -100 × 100 sh.
      return positionMetrics.isFuture
        ? { text: futuresQuantityText(formatMarketQuantity(totalShares, formatOptions), futuresContractSizeLabel(futures, multiplierHint, positionMetrics)) }
        : positionMetrics.isOption && multiplierHint > 1
          ? { text: futuresQuantityText(formatMarketQuantity(totalShares, formatOptions), { size: optionContractSizeLabel(multiplierHint) }) }
          : { text: formatMarketQuantity(totalShares, { ...formatOptions, maxWidth: col.width }) };
    case "avg_cost": {
      if (totalCostUnits === 0 || !Number.isFinite(totalCost)) return { text: MISSING_VALUE };
      const avgCost = totalCost / Math.abs(totalCostUnits);
      const costOptions = { ...withCurrencyMinorDigits(formatOptions, positionCurrency), maxWidth: col.width };
      // A minor-unit cost (GBp, ZAc, ILA) carries its unit so 75.50p never reads as pounds beside a GBP Last.
      if (positionCurrency && heldCurrencyUnit(positionCurrency).divisor !== 1) {
        return { text: formatMarketCostWithCurrency(avgCost, positionCurrency, costOptions) };
      }
      // A money cost keeps its currency's minor unit, as `portfolio show` prints it: 45.50, not 45.5.
      return { text: formatMarketCost(avgCost, costOptions) };
    }
    case "cost_basis":
      // Signed, as the value is: a short's cost is what it was sold for, negative.
      if (baseMetrics.positionCount === 0 || !Number.isFinite(baseMetrics.signedCost)) return { text: MISSING_VALUE };
      return { text: formatCompact(baseMetrics.signedCost, { locale: getLanguage() }), value: baseMetrics.signedCost };
    case "mkt_value": {
      if (baseMetrics.positionCount === 0) return { text: MISSING_VALUE };
      const marketValue = resolvePortfolioMarketValue(baseMetrics, activeQuote ? toBaseQuote(activeQuote.price) : null)?.net;
      return marketValue == null ? { text: UNPRICED } : { text: formatCompactAmount(marketValue, { locale: getLanguage() }), value: marketValue };
    }
    case "weight": {
      const allocation = rowAllocation(ticker, activeQuote, baseMetrics, toBaseQuote, ctx);
      return { text: allocation.unpriced ? UNPRICED : formatAllocationWeight(allocation.weight) };
    }
    case "target_weight":
      return { text: formatAllocationWeight(holdingTarget(ctx.portfolioTargets, ticker.metadata.ticker)) };
    case "drift": {
      const allocation = rowAllocation(ticker, activeQuote, baseMetrics, toBaseQuote, ctx);
      if (allocation.unpriced && allocation.targetWeight != null) return { text: UNPRICED };
      const text = formatAllocationDrift(allocation.drift);
      return { text, color: /[1-9]/.test(text) ? priceColor(allocation.drift!) : undefined };
    }
    case "trade": {
      const allocation = rowAllocation(ticker, activeQuote, baseMetrics, toBaseQuote, ctx);
      if (allocation.unpriced && allocation.targetWeight != null) return { text: UNPRICED };
      const text = formatTradeUnits(allocation.tradeUnits, { units: totalShares, assetCategory: ticker.metadata.assetCategory });
      // The cell shows the trade rounded; exports and rendered-view reports keep the full figure.
      return { text, value: allocation.tradeUnits, color: /[1-9]/.test(text) ? priceColor(allocation.tradeUnits!) : undefined };
    }
    case "trade_value": {
      const allocation = rowAllocation(ticker, activeQuote, baseMetrics, toBaseQuote, ctx);
      if (allocation.unpriced && allocation.targetWeight != null) return { text: UNPRICED };
      const text = formatCompactAmount(allocation.tradeValue ?? undefined, { signed: true, locale: getLanguage() });
      return { text, value: allocation.tradeValue, color: /[1-9]/.test(text) ? priceColor(allocation.tradeValue!) : undefined };
    }
    case "day_pnl":
      if (quote?.delisting) return { text: delistingStateLabel(quote.delisting), color: colors.warning };
      if (activeQuote && isFiniteNumber(activeQuote.change) && Number.isFinite(positionMetrics.grossPriceUnits) && positionMetrics.grossPriceUnits !== 0) {
        const dayPnl = positionDayPnl({ units: totalPriceUnits, isNotional: positionMetrics.isNotional }, { price: activeQuote.price, change: activeQuote.change }, quoteCurrency, ctx, toBaseQuote);
        return { text: formatCompactAmount(dayPnl, { signed: true, locale: getLanguage() }), color: shownPriceColor(dayPnl, 2), value: dayPnl };
      }
      return { text: MISSING_VALUE };
    case "pnl": {
      if (ctx.periodPnl) return periodPnlCell(ctx.periodPnl, ticker.metadata.ticker, "pnl");
      const pnl = positionPnl.value;
      return pnl === null ? { text: MISSING_VALUE, pnlBasis: positionPnl.basis }
        : { text: formatCompactAmount(pnl, { signed: true, locale: getLanguage() }), color: shownPriceColor(pnl, 2), value: pnl, pnlBasis: positionPnl.basis };
    }
    case "pnl_pct": {
      if (ctx.periodPnl) return periodPnlCell(ctx.periodPnl, ticker.metadata.ticker, "contribution");
      const percent = portfolioPnlPercent(positionPnl.value, baseMetrics.totalCost);
      return percent === null ? { text: MISSING_VALUE } : { text: formatPercentRaw(percent), color: shownPriceColor(percent, 2) };
    }
    case "mark_delta":
      if (!liveQuote || brokerMarkPrice == null || liveQuote.price === 0 || positionMetrics.priceBasis !== (quote?.priceBasis ?? "per-unit") || positionCurrency !== quoteCurrency) return { text: MISSING_VALUE };
      {
        const percent = ((brokerMarkPrice - liveQuote.price) / Math.abs(liveQuote.price)) * 100;
        return { text: formatPercentRaw(percent), color: shownPriceColor(percent, 2) };
      }
    case "acq_date": {
      return dayCell(earliestDateAcquired(ticker, ctx.activeTab));
    }
    case "held": {
      return { text: formatHeldDays(daysSince(earliestDateAcquired(ticker, ctx.activeTab), ctx.now)) };
    }
    case "target": {
      const analyst = mapData(ctx.analystResearch, ticker.metadata.ticker);
      if (analyst.pending) return { text: "…" };
      const value = targetValue(analyst.data);
      // The target's own currency: one in pounds under a quote in pence reads £, not p.
      const currency = analystTargetDisplayCurrency(analyst.data, quoteCurrency, displayQuote?.price);
      return {
        text: value == null
          ? MISSING_VALUE
          : formatMarketPriceWithCurrency(value, currency, { ...formatOptions, maxWidth: col.width }),
      };
    }
    case "target_pct": {
      const analyst = mapData(ctx.analystResearch, ticker.metadata.ticker);
      if (analyst.pending) return { text: "…" };
      const value = targetValue(analyst.data);
      const current = targetReferencePrice(analyst.data, quoteCurrency, displayQuote?.price);
      if (value == null || !current) return { text: MISSING_VALUE };
      const percent = ((value - current) / Math.abs(current)) * 100;
      return { text: formatPercentRaw(percent), color: shownPriceColor(percent, 2) };
    }
    case "rating": {
      const analyst = mapData(ctx.analystResearch, ticker.metadata.ticker);
      if (analyst.pending) return { text: "…" };
      return { text: analyst.data?.recommendationRating != null ? formatNumber(analyst.data.recommendationRating, 1) : MISSING_VALUE };
    }
    case "ex_div": {
      const result = exDividendDate(ticker.metadata.ticker, ctx);
      if (result.pending) return { text: "…" };
      return dayCell(result.date);
    }
    case "next_earn": {
      const result = nextEarningsDate(ticker.metadata.ticker, ctx);
      if (result.pending) return { text: "…" };
      return dayCell(result.date);
    }
    case "perp_premium":
    case "perp_funding": {
      const perp = perpetualValue(col.id, ticker.metadata.ticker, ctx, quote);
      if (perp.pending) return { text: "…" };
      if (perp.value == null) return { text: MISSING_VALUE };
      // An old venue reading keeps its figure, dimmed, as PERP shows a stale market.
      const decimals = col.id === "perp_funding" ? 4 : 2;
      return {
        text: formatPerpetualRate(perp.value, decimals),
        color: perp.data?.stale ? colors.textDim : shownPriceColor(perp.value * 100, decimals),
      };
    }
    case "latency": {
      const aged = agedQuote(quote);
      const at = resolveQuoteAgeTimestamp(aged, ctx.now);
      // An export writes the age in seconds, the delayed mark (◷) being the cell's alone.
      return { text: formatQuoteAgeWithSource(aged, ctx.now, { seconds: true }),
        ...(at != null ? { value: Math.max(0, Math.floor((ctx.now - at) / 1000)), valueUnit: "s" } : {}) };
    }
    case "as_of": {
      const time = rowAsOfTime(quote, ctx, positionMetrics, futures?.settlement);
      if (!time) return { text: MISSING_VALUE };
      // On the reader's clock, as the header says; a close the venue's calendar gives no hour for is dated by its day.
      // An export writes the date with it, as ISO: 16:49 alone says nothing of which day.
      const iso = new Date(time.time).toISOString();
      // A price nothing traded at says so; its export keeps the day of the session it is the venue's price for.
      if (valuesAtNominalPrice(quote, positionMetrics, ctx.valuationBasis)) return { text: "nominal", color: colors.warning, value: iso.slice(0, 10) };
      const clock = time.dateOnly ? formatShortDate(time.time, MONTH_DAY) : formatFeedTime(time.time, ctx.now, MISSING_VALUE, { dayToday: true });
      const stale = ctx.valuationBasis == null && isQuoteStaleForDisplay(quote, ctx.now);
      const closed = ctx.valuationBasis == null && (headlineCloseDate(quote) != null || quoteSessionStateLabel(quote, ctx.now) === "CLOSED");
      // A future's price after its session is the exchange's settlement, dated at its minute (quoteHeadlineTime).
      const closing = quote?.futuresPriceKind === "settlement" ? "settle" : "close";
      return {
        // Every row names its day: a bare 00:47 beside Fri 21:00 reads as the same evening.
        text: stale ? `${clock} stale` : closed ? `${clock} ${closing}` : clock,
        ...(stale ? { color: colors.warning } : {}),
        value: time.dateOnly ? iso.slice(0, 10) : iso,
      };
    }
    case PRICE_SPARKLINE_COLUMN_ID:
      return { text: "" };
    default:
      return { text: MISSING_VALUE };
  }
}

/**
 * The value a row's volume traded, in the base currency: shares or contracts at the price, or a coin's volume
 * itself, which is already a value in its quote currency (quoteVolumeCurrency), never priced again.
 */
function tradedValue(
  quote: Quote | null | undefined,
  displayQuote: { price: number } | null | undefined,
  toBaseQuote: (value: number) => number,
): number | null {
  const volume = reportedQuoteVolume(quote);
  if (volume == null) return null;
  const value = quoteVolumeCurrency(quote) ? volume : displayQuote ? displayQuote.price * volume : null;
  const converted = value == null ? null : toBaseQuote(value);
  return isFiniteNumber(converted) ? converted : null;
}

export function getSortValue(
  col: ColumnConfig,
  ticker: TickerRecord,
  financials: TickerFinancials | undefined,
  ctx: ColumnContext,
): number | string | null {
  ticker = portfolioDisplayTicker(ticker);
  const sent = rowQuote(ticker, financials?.quote, ctx);

  const fundamentals = financials?.fundamentals;
  const quoteCurrency = listingCurrency(ticker, sent);

  const { position: positionMetrics, base: baseMetrics } = rowPositionMetrics(ticker, ctx, quoteCurrency, sent);
  const futures = positionMetrics.isFuture ? ctx.futuresTerms?.get(ticker.metadata.ticker) : undefined;
  // A future's move as FUT and `quote` measure it with its terms.
  const quote = futuresQuoteFromSettle(sent, futures);
  const liveQuote = getPortfolioQuoteDisplay(positionMetrics, quote);
  const activeQuote = getPortfolioValuationDisplay(positionMetrics, quote, ctx.valuationBasis, futures?.settlement);
  const displayQuote = tradedQuoteDisplay(positionMetrics, liveQuote, quote);
  const headlineQuote = settledHeadline(positionMetrics, ctx, futures) ?? rowHeadlineDisplay(displayQuote, quote, ctx);
  const { positionCurrency, totalShares, totalCost, totalCostUnits, totalPriceUnits, brokerMarkPrice } = positionMetrics;

  const toBaseQuote = (value: number) =>
    convertCurrency(value, quoteCurrency, ctx.baseCurrency, ctx.exchangeRates);
  const positionPnl = resolvePortfolioPositionPnl(baseMetrics,
    activeQuote ? toBaseQuote(activeQuote.price) : null);

  switch (col.id) {
    case "ticker":
      return ticker.metadata.ticker;
    case "name":
      return ctx.collectionName?.(ticker, quote) || currentListingName(ticker, quote) || ticker.metadata.name || quote?.name || null;
    case "asset_type":
      return ticker.metadata.assetCategory ?? null;
    case "exchange":
      return quote?.tradingExchangeName
        ?? quote?.listingExchangeName
        ?? quote?.exchangeName
        ?? quote?.routingExchangeName
        ?? portfolioExchange(ticker.metadata);
    case "currency":
      return listedCurrency(positionMetrics, ticker, quote) || null;
    case "sector":
      return ticker.metadata.sector || financials?.profile?.sector || null;
    case "industry":
      return ticker.metadata.industry || financials?.profile?.industry || null;
    case "tags":
      return ticker.metadata.tags.join(",");
    case "price":
      if (headlineQuote) return headlineQuote.price;
      if (brokerMarkPrice != null) return brokerMarkPrice;
      return null;
    case "bid":
      return quote?.bid ?? null;
    case "ask":
      return quote?.ask ?? null;
    case "spread":
      return quote?.bid != null && quote?.ask != null ? quote.ask - quote.bid : null;
    case "spread_pct": {
      if (!isFiniteNumber(quote?.bid) || !isFiniteNumber(quote?.ask)) return null;
      const midpoint = (quote.bid + quote.ask) / 2;
      return midpoint !== 0 ? ((quote.ask - quote.bid) / Math.abs(midpoint)) * 100 : null;
    }
    case "bid_ask_size":
      return isFiniteNumber(quote?.bidSize) || isFiniteNumber(quote?.askSize)
        ? (quote?.bidSize ?? 0) + (quote?.askSize ?? 0)
        : null;
    case "book_time":
      return quote?.bid != null || quote?.ask != null ? quote.bidAskTime ?? null : null;
    case "change":
      return quote?.delisting ? null : headlineQuote?.change ?? null;
    case "change_pct":
      return quote?.delisting ? null : headlineChangePercent(headlineQuote, quote) ?? null;
    case "volume":
      return reportedQuoteVolume(quote);
    case "dollar_volume":
      return tradedValue(quote, displayQuote, toBaseQuote);
    case "range_52w":
      return fiftyTwoWeekPosition(displayQuote, quote);
    case "market_cap": {
      const cap = liveMarketCapitalization(quote, fundamentals);
      return cap ? listedMarketCapitalization(convertMarketCapitalization(cap.value, cap.currency, ctx.baseCurrency, ctx.exchangeRates)) : null;
    }
    case "pe":
      return comparablePriceEarnings(liveTrailingPE(quote, fundamentals));
    case "forward_pe":
      return comparablePriceEarnings(liveForwardPE(quote, fundamentals));
    case "dividend_yield":
      return currentDividendYield(ticker.metadata.ticker, quote, fundamentals, ctx).value;
    case "ext_hours":
      return getExtendedSessionDisplay(quote)?.changePercent ?? null;
    case "side":
      return positionSideLabel(ticker, ctx.activeTab);
    case "shares":
      return positionMetrics.positionCount > 0 ? totalShares : null;
    case "avg_cost":
      return positionMetrics.priceBasis !== null && totalCostUnits !== 0 && Number.isFinite(totalCost) ? totalCost / Math.abs(totalCostUnits) : null;
    case "cost_basis":
      return baseMetrics.positionCount > 0 && Number.isFinite(baseMetrics.signedCost) ? baseMetrics.signedCost : null;
    case "mkt_value":
      return resolvePortfolioMarketValue(baseMetrics, activeQuote ? toBaseQuote(activeQuote.price) : null)?.net ?? null;
    case "weight":
      return rowAllocation(ticker, activeQuote, baseMetrics, toBaseQuote, ctx).weight;
    case "target_weight":
      return holdingTarget(ctx.portfolioTargets, ticker.metadata.ticker) ?? null;
    case "drift": {
      // Drift sorts by its size, an overweight and an underweight alike: the largest is the first to trade.
      const drift = rowAllocation(ticker, activeQuote, baseMetrics, toBaseQuote, ctx).drift;
      return drift == null ? null : Math.abs(drift);
    }
    case "trade":
      return rowAllocation(ticker, activeQuote, baseMetrics, toBaseQuote, ctx).tradeUnits;
    case "trade_value":
      return rowAllocation(ticker, activeQuote, baseMetrics, toBaseQuote, ctx).tradeValue;
    case "day_pnl_pct":
    case "day_pnl":
      if (quote?.delisting) return null;
      if (activeQuote && isFiniteNumber(activeQuote.change) && Number.isFinite(positionMetrics.grossPriceUnits) && positionMetrics.grossPriceUnits !== 0) {
        const pnl = positionDayPnl({ units: totalPriceUnits, isNotional: positionMetrics.isNotional }, { price: activeQuote.price, change: activeQuote.change }, quoteCurrency, ctx, toBaseQuote);
        if (col.id === "day_pnl") return pnl;
        const factor = quoteCurrency === ctx.baseCurrency || positionMetrics.isNotional ? undefined : ctx.fxDayMoves?.get(quoteCurrency);
        const previous = toBaseQuote(positionMetrics.grossPriceUnits * (activeQuote.price - activeQuote.change))
          / (factor != null && Number.isFinite(factor) && factor > 0 ? factor : 1);
        return previous && Number.isFinite(pnl) ? pnl / previous * 100 : null;
      }
      return null;
    case "pnl":
      return ctx.periodPnl ? ctx.periodPnl.rows.get(ticker.metadata.ticker)?.pnl ?? null : positionPnl.value;
    case "pnl_pct":
      return ctx.periodPnl ? ctx.periodPnl.rows.get(ticker.metadata.ticker)?.contribution ?? null
        : portfolioPnlPercent(positionPnl.value, baseMetrics.totalCost);
    case "mark_delta":
      return liveQuote && brokerMarkPrice != null && liveQuote.price !== 0 && positionMetrics.priceBasis === (quote?.priceBasis ?? "per-unit") && positionCurrency === quoteCurrency
        ? ((brokerMarkPrice - liveQuote.price) / Math.abs(liveQuote.price)) * 100
        : null;
    case "acq_date":
      return earliestDateAcquired(ticker, ctx.activeTab)?.getTime() ?? null;
    case "held":
      return daysSince(earliestDateAcquired(ticker, ctx.activeTab), ctx.now);
    case "target": {
      const analyst = mapData(ctx.analystResearch, ticker.metadata.ticker);
      return analyst.pending ? null : targetValue(analyst.data);
    }
    case "target_pct": {
      const analyst = mapData(ctx.analystResearch, ticker.metadata.ticker);
      const value = analyst.pending ? null : targetValue(analyst.data);
      const current = targetReferencePrice(analyst.data, quoteCurrency, displayQuote?.price);
      return value != null && current ? ((value - current) / Math.abs(current)) * 100 : null;
    }
    case "rating": {
      const analyst = mapData(ctx.analystResearch, ticker.metadata.ticker);
      return analyst.pending ? null : analyst.data?.recommendationRating ?? null;
    }
    case "ex_div": {
      const result = exDividendDate(ticker.metadata.ticker, ctx);
      return result.pending ? null : result.date?.getTime() ?? null;
    }
    case "next_earn": {
      const result = nextEarningsDate(ticker.metadata.ticker, ctx);
      return result.pending ? null : result.date?.getTime() ?? null;
    }
    case "perp_premium":
    case "perp_funding":
      return perpetualValue(col.id, ticker.metadata.ticker, ctx, quote).value;
    case "latency":
      return quote ? ctx.now - (resolveQuoteAgeTimestamp(agedQuote(quote), ctx.now) ?? ctx.now) : null;
    case "as_of":
      return rowAsOfTime(quote, ctx, positionMetrics, futures?.settlement)?.time ?? null;
    case PRICE_SPARKLINE_COLUMN_ID: {
      // The trend the sparkline draws: its window, closed by the live price.
      const history = followLiveSparklinePrice(financials?.priceHistory ?? [], quote, {
        assetCategory: quote?.instrumentType ?? ticker.metadata.assetCategory,
      });
      const values = sparklineValues(resolveSparklineHistory(history));
      const first = values[0];
      const last = values.at(-1);
      return first != null && last != null && first !== 0 ? ((last - first) / Math.abs(first)) * 100 : null;
    }
    default:
      return null;
  }
}
