import type { EnterpriseValueCheck, Fundamentals, Quote, TickerFinancials } from "../../types/financials";
import { enterpriseValueComputed, priceEarningsEps } from "../../utils/fundamentals";
import { priceScopedEarnings } from "../../utils/statement-scope";
import { formatReaderTime, type ReportTime } from "../../utils/utc-time";
import { latestRegularSessionClose, quoteFeedDelayMinutes } from "../market/freshness";
import { getCompletedRegularSessionDisplay, getRegularSessionDisplay } from "../market/status";
import { quoteTradingDay } from "./day-range";
import { viewMarketCapitalization, type ViewMarketCapitalization } from "../../utils/market-capitalization";
import { isPositiveNumber as positive } from "../../utils/guards";

export function regularSessionMarketCapitalization(financials: Pick<TickerFinancials, "quote" | "fundamentals">) {
  const priced = atRegularSessionPrice(financials);
  return viewMarketCapitalization(priced.quote, priced.fundamentals, regularSessionValuationPrice(priced.quote));
}

/**
 * The price a quote's valuation figures are read at: the regular session's, as the headline reads it
 * (getRegularSessionDisplay).
 */
export function regularSessionValuationPrice(quote: Quote | null | undefined): number | null {
  if (!quote || quote.priceBasis === "percent-of-par") return null;
  const price = getRegularSessionDisplay(quote)?.price;
  return positive(price) ? price : null;
}

/**
 * When the completed regular session the quote reports closed: the venue's close on that day from its
 * calendar, or the day alone when the calendar does not give the hour.
 */
function regularCloseTime(quote: Quote): ReportTime | null {
  const date = quote.regularCloseSessionDate ?? quoteTradingDay(quote);
  const exchange = quote.listingExchangeName || quote.exchangeName;
  const close = exchange && Number.isFinite(quote.lastUpdated) ? latestRegularSessionClose(exchange, quote.lastUpdated) : null;
  if (close && (!date || close.date === date)) return { time: close.close, dateOnly: false };
  const day = date ? Date.parse(`${date}T00:00:00Z`) : Number.NaN;
  return Number.isFinite(day) ? { time: day, dateOnly: true } : null;
}

/**
 * When the price regularSessionValuationPrice reads is from: once the regular
 * session is over (and in the pre-market while the quote carries the last
 * session's close), that session's close; while it trades, the quote's own
 * time. A figure measured at that price is dated by it, never by an
 * after-hours or pre-market print. Null without a dated quote.
 */
export function regularSessionValuationTime(quote: Quote | null | undefined): ReportTime | null {
  if (!quote) return null;
  const close = getCompletedRegularSessionDisplay(quote) ? regularCloseTime(quote) : null;
  if (close) return close;
  return Number.isFinite(quote.lastUpdated) && quote.lastUpdated > 0 ? { time: quote.lastUpdated, dateOnly: false } : null;
}

/** When a figure read at regularSessionValuationPrice is priced (regularSessionValuationStamp). */
export interface ValuationPriceStamp {
  /** `2026-12-01 19:45 UTC`, or `2026-11-30` for a close the calendar gives no hour for. */
  at: string;
  /** The price is a completed regular session's close. */
  close: boolean;
  /** `15 min delayed` or `real-time` while the session trades; null for a close, or a feed that states no lag. */
  feed: string | null;
}

/**
 * When a figure read at regularSessionValuationPrice is priced, for a report that sets it beside the statement
 * periods it divides by: the quote's time and feed while the session trades, the session's close once it is over.
 * Null without a dated quote.
 */
export function regularSessionValuationStamp(quote: Quote | null | undefined): ValuationPriceStamp | null {
  const time = regularSessionValuationTime(quote);
  if (!quote || !time) return null;
  if (getCompletedRegularSessionDisplay(quote)) return { at: formatReaderTime(time), close: true, feed: null };
  const delay = quoteFeedDelayMinutes(quote);
  return { at: formatReaderTime(time), close: false, feed: delay != null ? `${delay} min delayed` : quote.dataSource === "live" ? "real-time" : null };
}

/** "the 2026-12-01 19:45 UTC price (15 min delayed)", "the 2026-11-30 21:00 UTC close". */
function valuationPriceText(stamp: ValuationPriceStamp): string {
  return stamp.close ? `the ${stamp.at} close` : `the ${stamp.at} price${stamp.feed ? ` (${stamp.feed})` : ""}`;
}

/** "price 2026-12-01 19:45 UTC, 15 min delayed", "price close 2026-11-30 21:00 UTC": a report footer's word on it. */
export function valuationPriceFooter(stamp: ValuationPriceStamp): string {
  return `price ${stamp.close ? "close " : ""}${stamp.at}${stamp.feed ? `, ${stamp.feed}` : ""}`;
}

/**
 * What a table of period multiples whose newest column is priced today says of its prices: that column is the
 * first, or the last with the newest period on the right (`AppConfig.newestPeriod`).
 */
export function valuationColumnsPriceNote(stamp: ValuationPriceStamp, newestRight = false): string {
  return `The ${newestRight ? "last" : "first"} column is priced at ${valuationPriceText(stamp)}; the others at the close on or before each period end.`;
}

function scaled(value: number | undefined, ratio: number): number | undefined {
  return value != null && Number.isFinite(value) ? value * ratio : value;
}

/** An amount in whole units of its currency, as sources serve a market cap or an enterprise value. */
function scaledAmount(value: number | undefined, ratio: number): number | undefined {
  const amount = scaled(value, ratio);
  return amount != null && Number.isFinite(amount) ? Math.round(amount) : amount;
}

/** How far each price-derived figure moves: the ratio of the new price to the one it was measured at. */
interface FigureMoves {
  trailingPE: number;
  forwardPE: number;
  dividendYield: number;
  marketCap: number;
  /** The move from the price the enterprise value's equity part was measured at. */
  enterpriseValue: number;
}

/**
 * The served EV check at the moved figures, so its note reads the EV and the
 * market cap the rows show: the EV it describes is the moved one, and the
 * computed EV moves with the cap. A withdrawn EV, shown nowhere, moves with
 * the cap as the computed one does. A computed EV (an insurer's) is the
 * moved EV itself. The status stays the one Gloom Cloud judged.
 */
function movedEnterpriseValueCheck(
  check: EnterpriseValueCheck | undefined,
  served: number | undefined,
  enterpriseValue: number | undefined,
  movedCap: number | undefined,
): EnterpriseValueCheck | undefined {
  if (!check || movedCap == null || !Number.isFinite(movedCap) || check.marketCap == null || !Number.isFinite(check.marketCap)) return check;
  const shift = movedCap - check.marketCap;
  if (shift === 0 && served === enterpriseValue) return check;
  const finiteComputed = check.computed != null && Number.isFinite(check.computed);
  if (check.status === "computed" && finiteComputed && served === check.computed && enterpriseValue != null) {
    return { ...check, marketCap: movedCap, computed: enterpriseValue,
      ...(check.source != null ? { source: check.source + shift } : {}) };
  }
  // The bridge Gloom Cloud serves in place of a provider EV more than 5% off it: the moved EV is the moved bridge.
  const minority = check.minorityAndPreferred != null && Number.isFinite(check.minorityAndPreferred) && check.minorityAndPreferred > 0
    ? check.minorityAndPreferred : 0;
  if (check.status === "differs" && finiteComputed && served === check.computed! + minority && served !== check.source
    && enterpriseValue != null) {
    return { ...check, marketCap: movedCap, computed: enterpriseValue - minority,
      ...(check.source != null ? { source: check.source + shift } : {}) };
  }
  const describesServed = check.status !== "withdrawn" && check.status !== "not-meaningful" && served === check.source;
  const source = check.source == null ? undefined
    : describesServed && enterpriseValue != null ? enterpriseValue : check.source + shift;
  return {
    ...check,
    ...(source != null ? { source } : {}),
    marketCap: movedCap,
    ...(finiteComputed ? { computed: check.computed! + shift } : {}),
  };
}

/**
 * The fundamentals with Gloom Cloud's bridge (market cap + debt - cash + minority interest, served in place of a
 * provider EV more than 5% off it) adding `cap`, the market cap a report shows beside it. A stale quote's figures stay
 * as served (atRegularSessionPrice), so a report that still prices its cap at that quote's regular session would
 * otherwise bridge from the price Gloom Cloud measured at: COHR's 44.36B at an after-hours print beside the 44.08B
 * close cap. Debt, cash and minority interest stay as served. Only the bridge's own currency and share basis: a cap in
 * another currency, or a provider's the count shown does not tie to, is another figure, and the bridge keeps its own.
 */
export function withBridgeAtMarketCap(fundamentals: Fundamentals | undefined, cap: ViewMarketCapitalization | null): Fundamentals | undefined {
  const check = fundamentals?.enterpriseValueCheck;
  const served = fundamentals?.enterpriseValue;
  if (!fundamentals || !check || !cap || cap.otherBasis || check.status !== "differs" || cap.currency !== check.currency
    || !positive(check.marketCap) || !positive(served) || !positive(cap.value) || !enterpriseValueComputed(fundamentals, check.currency)) {
    return fundamentals;
  }
  const shift = cap.value - check.marketCap;
  if (shift === 0) return fundamentals;
  const enterpriseValue = served + shift;
  if (!(enterpriseValue > 0)) return fundamentals;
  return {
    ...fundamentals,
    enterpriseValue,
    enterpriseValueCheck: movedEnterpriseValueCheck(check, served, enterpriseValue, cap.value),
    enterpriseToRevenue: scaled(fundamentals.enterpriseToRevenue, enterpriseValue / served),
  };
}

function moveFigures(fundamentals: Fundamentals, currency: string | undefined, moves: FigureMoves): Fundamentals {
  const cap = fundamentals.marketCapCurrency === currency ? fundamentals.marketCap : undefined;
  const movedCap = cap != null ? scaledAmount(cap, moves.marketCap) : undefined;
  const served = fundamentals.enterpriseValue;
  // A computed EV already contains the check's exact cap. Reprice that leg once, with the same rounding
  // as the displayed cap. Only a provider EV can have been measured at the price implied by earnings.
  const bridge = fundamentals.enterpriseValueCheck;
  const computedCap = bridge?.currency === currency && positive(bridge?.marketCap)
    && (bridge.status === "computed" && served === bridge.computed || enterpriseValueComputed(fundamentals, currency))
    ? bridge.marketCap : undefined;
  const enterpriseValue = served != null && Number.isFinite(served) && served !== 0 && movedCap != null && Number.isFinite(movedCap)
    ? computedCap === undefined ? Math.round(served + movedCap * (1 - 1 / moves.enterpriseValue)) : served + (movedCap - computedCap)
    : served;
  const enterpriseValueRatio = positive(served) && positive(enterpriseValue) ? enterpriseValue / served : null;
  const check = fundamentals.enterpriseValueCheck?.currency === currency
    ? movedEnterpriseValueCheck(fundamentals.enterpriseValueCheck, served, enterpriseValue, movedCap)
    : fundamentals.enterpriseValueCheck;
  return {
    ...fundamentals,
    ...(check ? { enterpriseValueCheck: check } : {}),
    trailingPE: scaled(fundamentals.trailingPE, moves.trailingPE),
    forwardPE: scaled(fundamentals.forwardPE, moves.forwardPE),
    dividendYield: scaled(fundamentals.dividendYield, 1 / moves.dividendYield),
    marketCap: cap != null ? movedCap : fundamentals.marketCap,
    enterpriseValue,
    enterpriseToRevenue: enterpriseValueRatio != null ? scaled(fundamentals.enterpriseToRevenue, enterpriseValueRatio) : fundamentals.enterpriseToRevenue,
  };
}

/**
 * A fundamentals block's price-derived figures moved by `ratio`, a new price
 * over the price they were measured at: the trailing and forward P/E and the
 * market cap in `currency` (the quote's) move with it and the dividend yield
 * against it. Only the equity part of the enterprise value moves, by as much
 * as that cap does, and EV/Sales with it; with no cap in the quote's currency
 * to say how large that part is, both stay as served, as does a zero or
 * non-finite enterprise value (the source's gap). PEG stays as served.
 */
export function movePriceDerivedFigures(fundamentals: Fundamentals, currency: string | undefined, ratio: number): Fundamentals {
  return moveFigures(fundamentals, currency, { trailingPE: ratio, forwardPE: ratio, dividendYield: ratio, marketCap: ratio, enterpriseValue: ratio });
}

/**
 * How far from the prices around it (the quote's and the regular session's)
 * a price implied by a served figure may sit to be read as the one it was
 * measured at: a print a few minutes older than the quote, or the close.
 * Further off, the per-share figure is on another basis (another currency or
 * share class), and the figure is read as measured at the quote's price.
 */
const MEASURED_PRICE_TOLERANCE = 0.03;

/**
 * `financials` with every figure measured at a price moved to the quote's
 * regular session price (regularSessionValuationPrice): the quote's market
 * cap and the fundamentals' price-derived figures, as movePriceDerivedFigures
 * moves them. Gloom Cloud measures them at a recent print, which after the
 * close is an after-hours one and before the open a pre-market one, and not
 * always the same print for each figure (a cap can already be the close's
 * while the P/E is the print's), so each moves from the price its own
 * per-share base implies: P/E times EPS, forward P/E times forward EPS, the
 * dividend rate over the yield, the cap over the shares outstanding; the
 * enterprise value, which has none, from the multiples' price. Without one, a
 * figure is read as measured at the quote's price. A P/E times its EPS
 * is then the close. While the session trades the regular session price is
 * the quote's and nothing moves. A stale quote, or stale fundamentals
 * (measured at some older price), are left as they are.
 */
export function atRegularSessionPrice<T extends Pick<TickerFinancials, "quote" | "fundamentals" | "statementScope">>(financials: T): T {
  const priced = moveToRegularSession(financials);
  const stats = priced.fundamentals;
  if (!stats || (!financials.statementScope && stats.scopedEarnings === undefined)) return priced;
  const scopedEarnings = financials.statementScope && financials.statementScope.basis !== "standalone" ? null : stats.scopedEarnings ?? null;
  const quote = financials.quote;
  return { ...priced, fundamentals: priceScopedEarnings({ ...stats, scopedEarnings }, regularSessionValuationPrice(quote),
    quote, regularSessionValuationTime(quote)?.time) };
}

function moveToRegularSession<T extends Pick<TickerFinancials, "quote" | "fundamentals">>(financials: T): T {
  const quote = financials.quote;
  if (!quote || quote.stale || !positive(quote.price)) return financials;
  const price = regularSessionValuationPrice(quote);
  if (price == null) return financials;
  const fundamentals = financials.fundamentals;
  if (price === quote.price) {
    if (!fundamentals || fundamentals.stale === true || fundamentals.dividendYieldBasis === "trailing") return financials;
    const rate = fundamentals.dividendRate;
    const stored = fundamentals.dividendYield;
    if (!positive(rate) || !positive(stored)) return financials;
    if (quote.currency && fundamentals.marketCapCurrency && quote.currency !== fundamentals.marketCapCurrency) return financials;
    const drift = price / (rate / stored);
    if (drift > 1.5 || drift < 1 / 1.5) return financials;
    const repriced = rate / price;
    return repriced === stored ? financials : { ...financials, fundamentals: { ...fundamentals, dividendYield: repriced } };
  }
  const low = Math.min(price, quote.price) * (1 - MEASURED_PRICE_TOLERANCE);
  const high = Math.max(price, quote.price) * (1 + MEASURED_PRICE_TOLERANCE);
  /** The price a figure was measured at, when the one its per-share base implies is near enough to be it. */
  const near = (implied: number | undefined) => (positive(implied) && implied >= low && implied <= high ? implied : undefined);
  const moveFrom = (implied: number | undefined) => price / (near(implied) ?? quote.price);
  const per = (value: number | undefined, base: number | undefined) => (value != null && base != null ? value * base : undefined);
  const shares = fundamentals?.sharesOutstanding;
  const capMove = (cap: number | undefined) => moveFrom(positive(cap) && positive(shares) ? cap / shares : undefined);
  if (!fundamentals || fundamentals.stale === true) {
    return { ...financials, quote: { ...quote, marketCap: scaledAmount(quote.marketCap, capMove(quote.marketCap)) } };
  }
  const trailing = per(fundamentals.trailingPE, priceEarningsEps(fundamentals, quote.currency));
  const forward = per(fundamentals.forwardPE, fundamentals.forwardEps);
  const dividend = fundamentals.dividendRate != null && positive(fundamentals.dividendYield)
    ? fundamentals.dividendRate / fundamentals.dividendYield : undefined;
  return {
    ...financials,
    quote: { ...quote, marketCap: scaledAmount(quote.marketCap, capMove(quote.marketCap)) },
    fundamentals: moveFigures(fundamentals, quote.currency, {
      trailingPE: moveFrom(trailing),
      forwardPE: moveFrom(forward),
      dividendYield: moveFrom(dividend),
      marketCap: capMove(fundamentals.marketCap),
      enterpriseValue: moveFrom(near(trailing) ?? near(forward) ?? near(dividend)),
    }),
  };
}
