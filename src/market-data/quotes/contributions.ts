import { resolvePriceBasis } from "../market/price-basis";
import { withSavedCopyMarkOf } from "../../data/saved-copies";
import { isAlwaysOpenExchange } from "../market/freshness";
import type {
  MarketState,
  Quote,
  QuoteContribution,
  QuoteContributionMap,
  SessionConfidence,
  TickerFinancials,
} from "../../types/financials";
import { classifyInstrumentType } from "../../tickers/instrument-kind";
import { parsePublicTickerKey } from "../../utils/exchanges";
import { futuresListingVenue } from "../../utils/futures-generic";
import { quoteTradingDay, reconcileQuoteDayRange } from "./day-range";
import { overnightQuoteOrder } from "./overnight-order";
import { rememberTickListing, withPriceBookTime } from "./tick-listing";

const RETAINED_DESCRIPTIVE_FIELDS = ["high52w", "low52w", "marketCap", "name", "instrumentType"] as const;
const PRICE_DENOMINATED_DESCRIPTIVE_FIELDS: ReadonlySet<string> = new Set(["high52w", "low52w", "marketCap"]);
/** Values that belong to one trading day. */
const TRADING_DAY_FIELDS = [
  "changeSessionDate", "previousClose", "previousCloseDate", "previousCloseSource", "open", "volume", "mark", "bid", "ask", "bidSize", "askSize",
  "bidAskTime", "lastTradePrice", "lastTradeTime",
] as const;

/** Whether two observations from one source describe different trading days. */
function isOtherTradingDay(current: Quote, next: Quote): boolean {
  if (!current.changeSessionDate && !next.changeSessionDate) return false;
  const currentDay = quoteTradingDay(current);
  const nextDay = quoteTradingDay(next);
  return currentDay !== null && nextDay !== null && nextDay !== currentDay;
}

/** Whether two observations are known to describe the same trading day. */
function isSameTradingDay(current: Quote, next: Quote): boolean {
  const currentDay = quoteTradingDay(current);
  return currentDay !== null && currentDay === quoteTradingDay(next);
}

function inferQuoteProviderId(quote: Quote | QuoteContribution): string {
  if (quote.providerId?.trim()) return quote.providerId;
  return "quote";
}

function inferSessionConfidence(
  quote: Quote | QuoteContribution,
  providerId: string,
): SessionConfidence {
  if (quote.sessionConfidence) return quote.sessionConfidence;
  if (providerId === "ibkr") return "unknown";
  if (quote.marketState) return providerId === "gloomberb-cloud" ? "derived" : "derived";
  return "unknown";
}

/** A CCC coin trades through the equity close. */
function alwaysOpenSession(quote: Pick<Quote, "listingExchangeName" | "exchangeName" | "instrumentType" | "marketState">): { marketState: MarketState; sessionConfidence: SessionConfidence } | null {
  const open = isAlwaysOpenExchange(quote.listingExchangeName ?? quote.exchangeName)
    || classifyInstrumentType(quote.instrumentType) === "crypto";
  if (!open || quote.marketState === "REGULAR") return null;
  return { marketState: "REGULAR", sessionConfidence: "derived" };
}

function normalizeListingExchange(
  quote: Quote | QuoteContribution,
  providerId: string,
): { listingExchangeName?: string; listingExchangeFullName?: string } {
  const listingExchangeName = quote.listingExchangeName ?? quote.exchangeName;
  const listingExchangeFullName = quote.listingExchangeFullName ?? quote.fullExchangeName ?? listingExchangeName;
  if (providerId === "ibkr" && listingExchangeName === "SMART") {
    return {
      listingExchangeName: undefined,
      listingExchangeFullName: undefined,
    };
  }
  return { listingExchangeName, listingExchangeFullName };
}

function shouldProjectSessionPrice(quote: Quote | QuoteContribution): boolean {
  // An explicit market state identifies the session, not which session supplied
  // the last trade. Delayed snapshots can still contain the regular close.
  return quote.dataSource === "live";
}

/** The overnight session's fields cleared: a quote in a session of the exchange's own has none. */
const NO_OVERNIGHT_PRICE = {
  overnightPrice: undefined,
  overnightChange: undefined,
  overnightChangePercent: undefined,
  overnightPriceKind: undefined,
} as const;

export function finalizeSessionFields(
  quote: QuoteContribution,
  options: { allowPriceProjection?: boolean } = {},
): QuoteContribution {
  const allowPriceProjection = options.allowPriceProjection !== false;
  const canProjectSessionPrice = allowPriceProjection && shouldProjectSessionPrice(quote);

  if (quote.marketState === "PRE") {
    return {
      ...quote,
      ...NO_OVERNIGHT_PRICE,
      preMarketPrice: quote.preMarketPrice ?? (canProjectSessionPrice ? quote.price : undefined),
      preMarketChange: quote.preMarketChange ?? (canProjectSessionPrice ? quote.change : undefined),
      preMarketChangePercent: quote.preMarketChangePercent ?? (canProjectSessionPrice ? quote.changePercent : undefined),
      postMarketPrice: undefined,
      postMarketChange: undefined,
      postMarketChangePercent: undefined,
    };
  }

  if (quote.marketState === "POST") {
    return {
      ...quote,
      ...NO_OVERNIGHT_PRICE,
      preMarketPrice: undefined,
      preMarketChange: undefined,
      preMarketChangePercent: undefined,
      postMarketPrice: quote.postMarketPrice ?? (canProjectSessionPrice ? quote.price : undefined),
      // A daily move uses the previous day's close, not the after-hours baseline.
      postMarketChange: quote.postMarketChange,
      postMarketChangePercent: quote.postMarketChangePercent,
    };
  }

  if (quote.marketState != null) {
    return {
      ...quote,
      ...(quote.marketState === "REGULAR" ? NO_OVERNIGHT_PRICE : {}),
      preMarketPrice: undefined,
      preMarketChange: undefined,
      preMarketChangePercent: undefined,
      postMarketPrice: undefined,
      postMarketChange: undefined,
      postMarketChangePercent: undefined,
      extendedSessionPrint: undefined,
    };
  }

  return quote;
}

export function getQuoteContributionKey(quote: Quote | QuoteContribution): string {
  return inferQuoteProviderId(quote);
}

export function isFuturesQuote(quote: Quote | undefined): boolean {
  if (!quote) return false;
  const { symbol, exchange } = parsePublicTickerKey(quote.symbol);
  const kind = classifyInstrumentType(quote.instrumentType);
  return quote.futuresPriceKind != null || kind === "future" || symbol.endsWith("=F")
    || kind === null && futuresListingVenue(symbol, exchange) != null;
}

export function normalizeQuoteContribution(
  quote: Quote | QuoteContribution | null | undefined,
): QuoteContribution | undefined {
  if (!quote) return undefined;
  const providerId = inferQuoteProviderId(quote);
  const { listingExchangeName, listingExchangeFullName } = normalizeListingExchange(quote, providerId);
  const routingExchangeName = quote.routingExchangeName;
  const routingExchangeFullName = quote.routingExchangeFullName ?? routingExchangeName;
  // Keep the reported exchange on the contribution. The canonical quote
  // can display the listing exchange without losing evidence about the print.
  const exchangeName = quote.exchangeName ?? listingExchangeName;
  const session = alwaysOpenSession({ ...quote, listingExchangeName, exchangeName });

  const normalized = finalizeSessionFields(reconcileQuoteDayRange({
    ...quote,
    providerId,
    listingExchangeName,
    listingExchangeFullName,
    routingExchangeName,
    routingExchangeFullName,
    exchangeName,
    fullExchangeName: quote.fullExchangeName ?? listingExchangeFullName,
    ...session,
    sessionConfidence: session?.sessionConfidence ?? inferSessionConfidence(quote, providerId),
  }));
  rememberTickListing(normalized, quote);
  return normalized;
}

export function mergeQuoteContribution(
  current: QuoteContribution | undefined,
  nextQuote: Quote | QuoteContribution,
): QuoteContribution {
  const next = normalizeQuoteContribution(nextQuote);
  if (!next) {
    throw new Error("Cannot merge an empty quote contribution");
  }
  if (!current) return next;
  // Whichever of the two came last, an overnight midpoint its source withdrew does not cover what withdrew it.
  if (overnightQuoteOrder(next, current) < 0) return mergeQuoteContribution(next, current);

  // NAV and futures prices are dated observations. A new read replaces the old price fields as a set.
  const future = isFuturesQuote(current) || isFuturesQuote(next);
  if (current.priceObservation != null || next.priceObservation != null || future) {
    return { ...next, name: next.name ?? current.name, ...(future ? { instrumentType: next.instrumentType ?? current.instrumentType } : {}) };
  }

  const priorBasis = resolvePriceBasis(current.priceBasis, current.instrumentType);
  const samePriceBasis = priorBasis !== null && priorBasis === resolvePriceBasis(next.priceBasis, next.instrumentType || current.instrumentType);
  const timeOnlyBook = next.bid == null && next.ask == null
    && (next.bidAskTime != null || next.overnightPriceKind === "mark");
  const merged: QuoteContribution = {
    ...current,
    ...reconcileQuoteDayRange(next, current),
    // Close provenance belongs to this observation; never borrow an anchor
    // from another session, listing or currency when a new quote omits it.
    ...(!samePriceBasis ? {
      previousClose: next.previousClose, previousCloseDate: next.previousCloseDate, previousCloseSource: next.previousCloseSource, bid: next.bid, ask: next.ask,
      open: next.open, mark: next.mark, high52w: next.high52w, low52w: next.low52w,
      lastTradePrice: next.lastTradePrice, lastTradeTime: next.lastTradeTime,
      preMarketPrice: next.preMarketPrice, preMarketChange: next.preMarketChange,
      preMarketChangePercent: next.preMarketChangePercent,
      postMarketPrice: next.postMarketPrice, postMarketChange: next.postMarketChange,
      postMarketChangePercent: next.postMarketChangePercent,
    } : {}),
    // A new book owns its own time and mark. A timestamp alone cannot redate the previous sides.
    ...(timeOnlyBook || next.bid !== undefined || next.ask !== undefined || !samePriceBasis
      ? { bidAskTime: next.bidAskTime, mark: next.mark } : {}),
    ...(timeOnlyBook ? { bid: undefined, ask: undefined, bidSize: undefined, askSize: undefined } : {}),
    priceBasis: next.priceBasis,
    // Said of this observation's price; a tick that does not say leaves it unknown.
    extendedSessionPrint: next.extendedSessionPrint,
    overnightPrice: next.overnightPrice,
    overnightChange: next.overnightChange,
    overnightChangePercent: next.overnightChangePercent,
    overnightPriceKind: next.overnightPriceKind,
    // A recovered midpoint does not inherit the withdrawal's stale flag.
    ...(next.overnightPriceKind === "mark" ? { stale: next.stale } : {}),
    // The board this observation was read on; one read on the listing's own line names none.
    tradingExchangeName: next.tradingExchangeName,
    // Whether the listing no longer trades is said with each observation: a symbol that trades again drops it.
    delisting: next.delisting,
    // So is a price being the venue's nominal close, nothing having traded: a quote after a trade drops it.
    nominalPrice: next.nominalPrice,
    // So is a pair's price being its bar's close, and why a stale one stands; a bar's close is no trade.
    intradayBar: next.intradayBar,
    staleReason: next.staleReason,
    ...(next.intradayBar ? { lastTradePrice: next.lastTradePrice, lastTradeTime: next.lastTradeTime } : {}),
    regularClose: next.regularClose,
    regularCloseSessionDate: next.regularClose != null ? next.regularCloseSessionDate : undefined,
    regularChange: next.regularClose != null ? next.regularChange : undefined,
    regularChangePercent: next.regularClose != null ? next.regularChangePercent : undefined,
  };

  // Where a 52-week range comes from is said of that range: it goes with the range the merge keeps.
  if (next.high52w !== undefined || next.low52w !== undefined) {
    const relayed = next.yearRangeBasis === undefined && next.high52w === current.high52w && next.low52w === current.low52w;
    const basis = relayed ? current.yearRangeBasis : next.yearRangeBasis;
    if (basis) merged.yearRangeBasis = basis;
    else delete merged.yearRangeBasis;
  }

  // What a coin's day range and volume measure goes with the range the merge keeps, as the 52-week range's does:
  // a tick relaying the same range keeps the word, one with another range says its own or none.
  if (next.high !== undefined || next.low !== undefined) {
    const relayed = next.statsBasis === undefined && next.high === current.high && next.low === current.low;
    const basis = relayed ? current.statsBasis : next.statsBasis;
    if (basis) merged.statsBasis = basis;
    else delete merged.statsBasis;
    if (relayed ? current.rangeWidened : next.rangeWidened) merged.rangeWidened = true;
    else delete merged.rangeWidened;
  }

  // What this observation's move is from, when not its previous close (a coin's
  // 24 hours), is said with each one: a quote back on its
  // previous close drops an earlier "24h", and one on 24 hours drops the
  // earlier close its move no longer runs from.
  if (next.changeBasis == null) {
    delete merged.changeBasis;
  } else if (next.previousClose === undefined) {
    delete merged.previousClose;
    delete merged.previousCloseDate;
    delete merged.previousCloseSource;
  }
  // The day a previous close is from is said of that close and that session: a tick that names
  // none keeps it while both are the same, and drops it otherwise. A close can repeat across
  // sessions (a flat day), so the trading day decides, not the close alone.
  if (next.previousCloseDate === undefined) {
    const sameClose = next.previousClose === undefined || next.previousClose === current.previousClose;
    if (samePriceBasis && sameClose && merged.previousClose === current.previousClose && current.previousCloseDate && isSameTradingDay(current, next)) {
      merged.previousCloseDate = current.previousCloseDate;
    } else {
      delete merged.previousCloseDate;
    }
  }
  const sameSession = !isOtherTradingDay(current, next)
    && (
      current.changeSessionDate == null
      || next.changeSessionDate == null
      || current.changeSessionDate === next.changeSessionDate
    );
  const preserveHistoryBaseline =
    samePriceBasis
    && sameSession
    && current.previousCloseSource === "history"
    && next.previousCloseSource !== "history"
    && current.lastUpdated != null
    && next.lastUpdated === current.lastUpdated
    && next.price === current.price;
  if (preserveHistoryBaseline) {
    merged.previousClose = current.previousClose;
    merged.previousCloseDate = current.previousCloseDate;
    merged.previousCloseSource = current.previousCloseSource;
    merged.change = current.change;
    merged.changePercent = current.changePercent;
  } else if (next.previousCloseSource === undefined) {
    const sameClose = next.previousClose === undefined || next.previousClose === current.previousClose;
    if (samePriceBasis && sameClose && merged.previousClose === current.previousClose && current.previousCloseSource && isSameTradingDay(current, next)) {
      merged.previousCloseSource = current.previousCloseSource;
    } else {
      delete merged.previousCloseSource;
    }
  }
  // So is a close its daily closes could not date: the next reading says it again.
  if (next.previousCloseUndated === undefined) delete merged.previousCloseUndated;
  // And the exchange whose own trade the price is: a composite or streamed tick after it names none.
  if (next.priceVenue === undefined) delete merged.priceVenue;

  if (isOtherTradingDay(current, next)) {
    const record = merged as unknown as Record<string, unknown>;
    for (const field of TRADING_DAY_FIELDS) {
      if (next[field] === undefined) delete record[field];
    }
  }

  // Leaving a descriptive field out is not a retraction. Price-denominated
  // ones only carry over while the price convention is unchanged.
  for (const field of RETAINED_DESCRIPTIVE_FIELDS) {
    if (merged[field] === undefined && current[field] !== undefined && (samePriceBasis || !PRICE_DENOMINATED_DESCRIPTIVE_FIELDS.has(field))) {
      (merged as unknown as Record<string, unknown>)[field] = current[field];
    }
  }

  if (next.marketState == null && current.marketState != null) {
    merged.marketState = current.marketState;
  }
  if (next.sessionConfidence == null && current.sessionConfidence != null) {
    merged.sessionConfidence = current.sessionConfidence;
  }

  if ((current.marketState === "PRE" || current.marketState === "POST") && next.marketState == null
    && samePriceBasis) {
    const canProjectNextSessionPrice = shouldProjectSessionPrice(next);
    merged.marketState = current.marketState;
    if (current.marketState === "PRE") {
      merged.preMarketPrice = next.preMarketPrice ?? (canProjectNextSessionPrice ? next.price : current.preMarketPrice);
      merged.preMarketChange = next.preMarketChange ?? (canProjectNextSessionPrice ? next.change : current.preMarketChange);
      merged.preMarketChangePercent = next.preMarketChangePercent ?? (canProjectNextSessionPrice ? next.changePercent : current.preMarketChangePercent);
    } else {
      merged.postMarketPrice = next.postMarketPrice ?? (canProjectNextSessionPrice ? next.price : current.postMarketPrice);
      const changesPostPrice = next.postMarketPrice != null || canProjectNextSessionPrice;
      merged.postMarketChange = next.postMarketChange ?? (changesPostPrice ? undefined : current.postMarketChange);
      merged.postMarketChangePercent = next.postMarketChangePercent ?? (changesPostPrice ? undefined : current.postMarketChangePercent);
    }
  }

  const result = withSavedCopyMarkOf(withPriceBookTime(finalizeSessionFields(merged), next), next);
  rememberTickListing(result, next);
  return result;
}

export function mergeQuoteContributionMaps(
  preferred: QuoteContributionMap | undefined,
  fallback: QuoteContributionMap | undefined,
): QuoteContributionMap | undefined {
  const entries = new Map<string, QuoteContribution>();

  for (const source of [fallback, preferred]) {
    if (!source) continue;
    for (const [key, quote] of Object.entries(source)) {
      const normalized = normalizeQuoteContribution(quote);
      if (!normalized) continue;
      const contributionKey = key || getQuoteContributionKey(normalized);
      entries.set(
        contributionKey,
        mergeQuoteContribution(entries.get(contributionKey), normalized),
      );
    }
  }

  if (entries.size === 0) return undefined;
  return Object.fromEntries(entries.entries());
}

function cloneQuoteContributionMap(map: QuoteContributionMap | undefined): QuoteContributionMap | undefined {
  return mergeQuoteContributionMaps(map, undefined);
}

export function quoteContributionValues(map: QuoteContributionMap | undefined): QuoteContribution[] {
  return Object.values(map ?? {});
}

export function seedQuoteContributions(financials: TickerFinancials | null | undefined): QuoteContributionMap | undefined {
  if (!financials) return undefined;
  if (financials.quoteContributions && Object.keys(financials.quoteContributions).length > 0) {
    return cloneQuoteContributionMap(financials.quoteContributions);
  }
  const normalizedQuote = normalizeQuoteContribution(financials.quote);
  if (!normalizedQuote) return undefined;
  const key = getQuoteContributionKey(normalizedQuote);
  return { [key]: normalizedQuote };
}
