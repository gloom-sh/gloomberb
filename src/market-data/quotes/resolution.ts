import type {
  Quote,
  QuoteContribution,
  QuoteContributionMap,
  QuoteDataSource,
  QuoteFieldProvenance,
  QuoteProvenance,
  SessionConfidence,
  TickerFinancials,
} from "../../types/financials";
import { mergeQuoteMetadata, quoteMetadataFromQuote } from "./metadata";
import { withSavedCopyMarkOf } from "../../data/saved-copies";
import { resolvePriceBasis } from "../market/price-basis";
import { futuresContractByCode } from "../futures-board";
import { hasLikelyQuoteUnitMismatch } from "../../utils/currency-units";
import { debugLog } from "../../utils/debug-log";
import { parsePublicTickerKey } from "../../utils/exchanges";
import { futuresListingVenue } from "../../utils/futures-generic";
import {
  dailyNavDate,
  hasValidQuoteObservationTime,
  isExtendedHoursExchange,
  isQuoteStaleForCurrentSession,
  isSavedOptionQuote,
  isVerifiedClosedOptionQuote,
} from "./freshness";
import { advancesMidpointWithdrawal, overnightQuoteOrder } from "./overnight-order";
import { rememberTickListing, withPriceBookTime } from "./tick-listing";
import { activeUsExtendedHoursSession, isTimestampStaleForExchangeSession } from "../market/freshness";
import {
  finalizeSessionFields,
  getQuoteContributionKey,
  isFuturesQuote,
  mergeQuoteContribution,
  normalizeQuoteContribution,
  quoteContributionValues,
  seedQuoteContributions,
} from "./contributions";

export {
  mergeQuoteContributionMaps,
  seedQuoteContributions,
} from "./contributions";

const quoteResolutionLog = debugLog.createLogger("quote-resolution");
const FUTURES_BOOK_MAX_SKEW_MS = 3_000;

const PRICE_FIELD_KEYS = [
  "symbol",
  "price",
  "currency",
  "changeSessionDate",
  "open",
  "mark",
  "lastUpdated",
  "receivedAt",
  "delivery",
  "stale",
] as const;

const SESSION_FIELD_KEYS = [
  "marketState",
  "sessionConfidence",
 ] as const;

const PRE_SESSION_FIELD_KEYS = [
  "preMarketPrice",
  "preMarketChange",
  "preMarketChangePercent",
 ] as const;

const POST_SESSION_FIELD_KEYS = [
  "postMarketPrice",
  "postMarketChange",
  "postMarketChangePercent",
] as const;

const DESCRIPTIVE_FIELD_KEYS = [
  "high52w",
  "low52w",
  "marketCap",
  "volume",
  "name",
  "instrumentType",
] as const;

function isBrokerProvider(providerId?: string): boolean {
  return providerId === "ibkr";
}

const PROVIDER_KIND_RANK: Record<string, number> = { "gloomberb-cloud": 0, gloom: 1, ibkr: 2 };
const DAILY_REFERENCE_RANK: Record<string, number> = { gloom: 0, "gloomberb-cloud": 1, ibkr: 2 };

function providerKindRank(providerId?: string): number {
  return PROVIDER_KIND_RANK[providerId ?? ""] ?? 3;
}

function dailyReferenceRank(providerId?: string): number {
  return DAILY_REFERENCE_RANK[providerId ?? ""] ?? 3;
}

/** A broker's live feed first, then any fresh live feed, then everything else by observation time. */
function priceRank(quote: QuoteContribution, now: number): number {
  if (quote.dataSource !== "live") return 2;
  if (quote.providerId === "ibkr") return 0;
  return isQuoteContributionStaleForCurrentSession(quote, now) ? 2 : 1;
}

const priceProviderTieRank = providerKindRank;

function quoteUpdateTime(quote: QuoteContribution): number {
  return quote.lastUpdated ?? quote.receivedAt ?? 0;
}

function sessionConfidenceRank(confidence?: SessionConfidence): number {
  switch (confidence) {
    case "explicit":
      return 0;
    case "derived":
      return 1;
    case "unknown":
    default:
      return 2;
  }
}

function toProvenance(quote: QuoteContribution | undefined): QuoteFieldProvenance | undefined {
  if (!quote?.providerId) return undefined;
  return {
    providerId: quote.providerId,
    dataSource: quote.dataSource,
  };
}

function assignField(
  target: Partial<Quote>,
  provenance: QuoteProvenance,
  field: string,
  quote: QuoteContribution | undefined,
): void {
  if (!quote) return;
  const value = (quote as unknown as Record<string, unknown>)[field];
  if (value === undefined) return;
  (target as Record<string, unknown>)[field] = value;
  provenance.fields ??= {};
  provenance.fields[field] = toProvenance(quote)!;
}

function pickField(
  target: Partial<Quote>,
  provenance: QuoteProvenance,
  field: string,
  candidates: QuoteContribution[],
): QuoteContribution | undefined {
  for (const candidate of candidates) {
    if ((candidate as unknown as Record<string, unknown>)[field] === undefined) continue;
    assignField(target, provenance, field, candidate);
    return candidate;
  }
  return undefined;
}

function finitePositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function hasFuturesBook(quote: QuoteContribution): boolean {
  const { bid, ask, bidAskTime, lastUpdated, price } = quote;
  if ((bid == null && ask == null) || (bid != null && !Number.isFinite(bid)) || (ask != null && !Number.isFinite(ask)) ||
    (bid != null && ask != null && bid > ask) || quote.futuresPriceKind === "settlement" ||
    !finitePositiveNumber(lastUpdated) || !finitePositiveNumber(bidAskTime) ||
    Math.abs(lastUpdated - bidAskTime) > FUTURES_BOOK_MAX_SKEW_MS) return false;
  if (lastUpdated !== bidAskTime) return true;
  const { symbol, exchange } = parsePublicTickerKey(quote.symbol);
  const root = futuresListingVenue(symbol, exchange)?.root;
  const slack = (futuresContractByCode(root)?.tick ?? 0) * (1 + 1e-8);
  return (bid == null || price >= bid - slack) && (ask == null || price <= ask + slack);
}

function buildDailyReferenceCandidates(
  candidates: QuoteContribution[],
  priceProvider: QuoteContribution | undefined,
): QuoteContribution[] {
  return [...candidates]
    .filter((quote) => finitePositiveNumber(quote.previousClose))
    .sort((left, right) => {
      if (priceProvider) {
        const leftMismatch = hasLikelyQuoteUnitMismatch(priceProvider, left) ? 1 : 0;
        const rightMismatch = hasLikelyQuoteUnitMismatch(priceProvider, right) ? 1 : 0;
        if (leftMismatch !== rightMismatch) return leftMismatch - rightMismatch;
      }
      const providerDelta = dailyReferenceRank(left.providerId) - dailyReferenceRank(right.providerId);
      if (providerDelta !== 0) return providerDelta;
      return (right.lastUpdated ?? 0) - (left.lastUpdated ?? 0);
    });
}

function assignDailyChangeFields(
  target: Partial<Quote>,
  provenance: QuoteProvenance,
  priceProvider: QuoteContribution | undefined,
  candidates: QuoteContribution[],
): void {
  // Never synthesize a move from previousClose when the winning price source
  // explicitly reports no change basis (for example a dormant stale quote) or
  // is stale without a change figure.
  if (
    priceProvider?.changeBasis === "none"
    || (priceProvider?.stale === true && !Number.isFinite(priceProvider.change ?? Number.NaN))
  ) {
    if (priceProvider.changeBasis === "none") assignField(target, provenance, "changeBasis", priceProvider);
    return;
  }

  const referenceProvider = buildDailyReferenceCandidates(candidates, priceProvider)[0];
  if (!referenceProvider) {
    pickField(target, provenance, "previousClose", candidates);
    // A move not from a previous close says what it is from (a coin's 24 hours),
    // and that is said by the source whose move it is.
    assignField(target, provenance, "changeBasis", pickField(target, provenance, "change", candidates));
    pickField(target, provenance, "changePercent", candidates);
    return;
  }

  assignField(target, provenance, "previousClose", referenceProvider);
  // The day that close is from comes with it, from the same source.
  if (referenceProvider.previousCloseDate) target.previousCloseDate = referenceProvider.previousCloseDate;
  if (referenceProvider.previousCloseSource) target.previousCloseSource = referenceProvider.previousCloseSource;
  const price = target.price;
  const previousClose = target.previousClose;
  if (!finitePositiveNumber(price) || !finitePositiveNumber(previousClose)) {
    assignField(target, provenance, "changeBasis", pickField(target, provenance, "change", candidates));
    pickField(target, provenance, "changePercent", candidates);
    return;
  }

  target.change = price - previousClose;
  target.changePercent = (target.change / previousClose) * 100;
  provenance.fields ??= {};
  const referenceProvenance = toProvenance(referenceProvider);
  if (referenceProvenance) {
    provenance.fields.change = referenceProvenance;
    provenance.fields.changePercent = referenceProvenance;
  }
}

function buildAcceptedPriceCandidates(contributions: QuoteContribution[], now: number): {
  accepted: QuoteContribution[];
  rejectedProviders: string[];
} {
  const ranks = new Map(contributions.map((quote) => [quote, priceRank(quote, now)] as const));
  const sorted = [...contributions]
    // Even a stale research snapshot must have its own NAV evidence. Canonical
    // fallbacks cannot supply a missing observation time or security type.
    .filter((quote) => Number.isFinite(quote.price)
      && (quote.priceObservation == null || dailyNavDate(quote, now) !== null))
    .sort((left, right) => {
      const rankDelta = ranks.get(left)! - ranks.get(right)!;
      if (rankDelta !== 0) return rankDelta;
      if (ranks.get(left)! > 0) {
        const updateDelta = quoteUpdateTime(right) - quoteUpdateTime(left);
        if (updateDelta !== 0) return updateDelta;
      }
      const providerDelta = priceProviderTieRank(left.providerId) - priceProviderTieRank(right.providerId);
      if (providerDelta !== 0) return providerDelta;
      return quoteUpdateTime(right) - quoteUpdateTime(left);
    });

  const accepted: QuoteContribution[] = [];
  const rejectedProviders: string[] = [];
  let referenceQuote: QuoteContribution | undefined;

  for (const candidate of sorted) {
    if (referenceQuote && hasLikelyQuoteUnitMismatch(referenceQuote, candidate)) {
      rejectedProviders.push(candidate.providerId);
      quoteResolutionLog.warn("Rejected quote contribution due to likely unit mismatch", {
        acceptedProviderId: referenceQuote.providerId,
        acceptedPrice: referenceQuote.price,
        rejectedProviderId: candidate.providerId,
        rejectedPrice: candidate.price,
        symbol: candidate.symbol,
        currency: candidate.currency,
      });
      continue;
    }
    accepted.push(candidate);
    referenceQuote ??= candidate;
  }

  return { accepted, rejectedProviders };
}

export function isQuoteContributionStaleForCurrentSession(contribution: Quote, now = Date.now()): boolean {
  if (contribution.overnightPriceKind === "mark" || contribution.priceObservation != null || contribution.marketState != null) {
    return isQuoteStaleForCurrentSession(contribution, now);
  }
  // A price-only source can be combined with independent session metadata.
  // Its observation must still belong to the current active session.
  if (!hasValidQuoteObservationTime(contribution, now)) return true;
  if (isSavedOptionQuote(contribution)) return true;
  if (isVerifiedClosedOptionQuote(contribution, now)) return false;
  if (contribution.stale === true) return true;
  // A tolerated future stamp belongs to the session in progress, not the next one.
  const timestamp = Math.min(contribution.lastUpdated, now);
  const exchange = contribution.listingExchangeName || contribution.exchangeName;
  const activeSession = isExtendedHoursExchange(contribution) ? activeUsExtendedHoursSession(now, exchange) : null;
  if (activeSession && activeUsExtendedHoursSession(timestamp, exchange) !== activeSession) return true;
  return isTimestampStaleForExchangeSession(timestamp, exchange, now);
}

function filterFreshQuoteCandidates(
  contributions: QuoteContribution[],
  now: number,
): { accepted: QuoteContribution[]; rejectedProviders: string[] } {
  if (!contributions.some((contribution) => !isQuoteContributionStaleForCurrentSession(contribution, now))) {
    return { accepted: contributions, rejectedProviders: [] };
  }

  const accepted: QuoteContribution[] = [];
  const rejectedProviders = new Set<string>();

  for (const contribution of contributions) {
    if (isQuoteContributionStaleForCurrentSession(contribution, now)) {
      rejectedProviders.add(contribution.providerId);
      quoteResolutionLog.warn("Rejected stale quote contribution for the current session", {
        providerId: contribution.providerId,
        price: contribution.price,
        marketState: contribution.marketState,
        lastUpdated: contribution.lastUpdated,
        exchange: contribution.listingExchangeName ?? contribution.exchangeName,
        symbol: contribution.symbol,
      });
      continue;
    }
    accepted.push(contribution);
  }

  return {
    accepted,
    rejectedProviders: [...rejectedProviders],
  };
}

function buildSessionCandidates(contributions: QuoteContribution[]): QuoteContribution[] {
  return [...contributions]
    .filter((quote) => (
      quote.marketState !== undefined
      || quote.sessionConfidence !== undefined
      || quote.preMarketPrice !== undefined
      || quote.postMarketPrice !== undefined
    ))
    .sort((left, right) => {
      const confidenceDelta = sessionConfidenceRank(left.sessionConfidence) - sessionConfidenceRank(right.sessionConfidence);
      if (confidenceDelta !== 0) return confidenceDelta;
      const providerDelta = providerKindRank(left.providerId) - providerKindRank(right.providerId);
      if (providerDelta !== 0) return providerDelta;
      return (right.lastUpdated ?? 0) - (left.lastUpdated ?? 0);
    });
}

function matchesPreMarketState(state?: QuoteContribution["marketState"]): boolean {
  return state === "PRE" || state === "PREPRE";
}

function matchesPostMarketState(state?: QuoteContribution["marketState"]): boolean {
  return state === "POST" || state === "POSTPOST";
}

function compareByProviderAndTime(left: QuoteContribution, right: QuoteContribution): number {
  return (providerKindRank(left.providerId) - providerKindRank(right.providerId))
    || ((right.lastUpdated ?? 0) - (left.lastUpdated ?? 0));
}

function buildListingCandidates(contributions: QuoteContribution[]): QuoteContribution[] {
  return contributions
    .filter((quote) => quote.listingExchangeName || quote.listingExchangeFullName)
    .sort(compareByProviderAndTime);
}

function buildRoutingCandidates(contributions: QuoteContribution[]): QuoteContribution[] {
  return contributions
    .filter((quote) => isBrokerProvider(quote.providerId) && (quote.routingExchangeName || quote.routingExchangeFullName))
    .sort((left, right) => (right.lastUpdated ?? 0) - (left.lastUpdated ?? 0));
}

function buildDescriptiveCandidates(contributions: QuoteContribution[]): QuoteContribution[] {
  return [...contributions].sort(compareByProviderAndTime);
}

export function resolveCanonicalQuote(
  quoteContributions: QuoteContributionMap | undefined,
  now = Date.now(),
): { quote?: Quote; provenance?: QuoteProvenance } {
  const contributions = quoteContributionValues(quoteContributions);
  if (contributions.length === 0) return {};

  const { accepted: freshQuoteCandidates } = filterFreshQuoteCandidates(contributions, now);
  const effectiveQuoteCandidates = freshQuoteCandidates.length > 0 ? freshQuoteCandidates : contributions;
  const { accepted: acceptedPriceCandidates, rejectedProviders } = buildAcceptedPriceCandidates(effectiveQuoteCandidates, now);
  if (acceptedPriceCandidates.length === 0) return {};

  let sessionCandidates = buildSessionCandidates(effectiveQuoteCandidates);
  let listingCandidates = buildListingCandidates(contributions);
  const routingCandidates = buildRoutingCandidates(contributions);
  const descriptiveCandidates = buildDescriptiveCandidates(contributions);

  const resolved: Partial<Quote> = {};
  const provenance: QuoteProvenance = {
    rejectedPriceProviders: rejectedProviders.length > 0 ? rejectedProviders : undefined,
  };

  const priceProvider = pickField(resolved, provenance, "price", acceptedPriceCandidates);
  // The selected response owns the price convention; metadata enrichment must
  // not declare units for another provider's price or supply incompatible anchors.
  assignField(resolved, provenance, "priceBasis", priceProvider);
  assignField(resolved, provenance, "priceObservation", priceProvider);
  // The board whose line gave that price, when the source read another than the listing asked for.
  assignField(resolved, provenance, "tradingExchangeName", priceProvider);
  const isNav = priceProvider?.priceObservation === "nav";
  if (isNav) {
    sessionCandidates = priceProvider ? [priceProvider] : [];
    listingCandidates = sessionCandidates;
  } else {
    sessionCandidates = sessionCandidates.filter((quote) => quote.priceObservation == null);
  }
  const selectedBasis = resolvePriceBasis(priceProvider?.priceBasis, priceProvider?.instrumentType);
  const compatiblePrice = (candidate: QuoteContribution) => candidate === priceProvider
    || !isNav && candidate.priceObservation == null
      && selectedBasis !== null && resolvePriceBasis(candidate.priceBasis, candidate.instrumentType) === selectedBasis;
  const compatiblePriceCandidates = acceptedPriceCandidates.filter(compatiblePrice);
  const future = isFuturesQuote(priceProvider);
  for (const field of PRICE_FIELD_KEYS) {
    if (field === "price") continue;
    if (future) assignField(resolved, provenance, field, priceProvider);
    else pickField(resolved, provenance, field, compatiblePriceCandidates);
  }
  const highProvider = pickField(resolved, provenance, "high", compatiblePriceCandidates);
  const lowProvider = pickField(resolved, provenance, "low", compatiblePriceCandidates);
  const rangeProvider = highProvider === lowProvider ? highProvider : undefined;
  assignField(resolved, provenance, "dayRangeBasis", rangeProvider);
  assignField(resolved, provenance, "dayRangeSessionDate", rangeProvider);
  const bookProvider = future
    ? priceProvider && hasFuturesBook(priceProvider) ? priceProvider : undefined
    : compatiblePriceCandidates.find((candidate) => candidate.bid != null || candidate.ask != null);
  for (const field of ["bid", "ask", "bidSize", "askSize", "bidAskTime"] as const) {
    if (field !== "bidAskTime" || finitePositiveNumber(bookProvider?.bidAskTime)) assignField(resolved, provenance, field, bookProvider);
  }
  // Without a displayed spread the price source can still date a midpoint or its withdrawal.
  if (!future && !bookProvider && finitePositiveNumber(priceProvider?.bidAskTime)) {
    assignField(resolved, provenance, "bidAskTime", priceProvider);
  }
  if (priceProvider && typeof priceProvider.lastTradePrice === "number" && Number.isFinite(priceProvider.lastTradePrice)) {
    assignField(resolved, provenance, "lastTradePrice", priceProvider);
    if (finitePositiveNumber(priceProvider.lastTradeTime)) assignField(resolved, provenance, "lastTradeTime", priceProvider);
  }
  assignDailyChangeFields(resolved, provenance, priceProvider, future && priceProvider ? [priceProvider] : compatiblePriceCandidates);
  provenance.price = toProvenance(priceProvider);

  const sessionProvider = sessionCandidates[0];
  if (sessionProvider) {
    for (const field of SESSION_FIELD_KEYS) {
      assignField(resolved, provenance, field, sessionProvider);
    }
    provenance.session = toProvenance(sessionProvider);
  }

  const preSessionCandidates = sessionCandidates.filter((quote) => compatiblePrice(quote) && matchesPreMarketState(quote.marketState));
  for (const field of PRE_SESSION_FIELD_KEYS) {
    pickField(resolved, provenance, field, preSessionCandidates);
  }

  const postSessionCandidates = sessionCandidates.filter((quote) => compatiblePrice(quote) && matchesPostMarketState(quote.marketState));
  for (const field of POST_SESSION_FIELD_KEYS) {
    pickField(resolved, provenance, field, postSessionCandidates);
  }

  const listingProvider = listingCandidates[0];
  if (listingProvider) {
    assignField(resolved, provenance, "listingExchangeName", listingProvider);
    assignField(resolved, provenance, "listingExchangeFullName", listingProvider);
    resolved.exchangeName = resolved.listingExchangeName;
    resolved.fullExchangeName = resolved.listingExchangeFullName;
    provenance.fields ??= {};
    if (resolved.exchangeName !== undefined) {
      provenance.fields.exchangeName = toProvenance(listingProvider)!;
    }
    if (resolved.fullExchangeName !== undefined) {
      provenance.fields.fullExchangeName = toProvenance(listingProvider)!;
    }
    provenance.listing = toProvenance(listingProvider);
  }

  const routingProvider = routingCandidates[0];
  if (routingProvider) {
    assignField(resolved, provenance, "routingExchangeName", routingProvider);
    assignField(resolved, provenance, "routingExchangeFullName", routingProvider);
    provenance.routing = toProvenance(routingProvider);
  }

  let descriptiveProvider: QuoteContribution | undefined;
  for (const field of DESCRIPTIVE_FIELD_KEYS) {
    const ownsPriceField = field === "high52w" || field === "low52w" || isNav && (field === "volume" || field === "marketCap");
    const provider = pickField(resolved, provenance, field, ownsPriceField ? descriptiveCandidates.filter(compatiblePrice) : descriptiveCandidates);
    descriptiveProvider ??= provider;
  }
  provenance.descriptive = toProvenance(descriptiveProvider);
  // Descriptive enrichment cannot turn an unknown-unit bond observation into
  // an ordinary share price by replacing its source-reported security type.
  if (isNav || priceProvider?.instrumentType?.trim().toUpperCase() === "BOND") {
    assignField(resolved, provenance, "instrumentType", priceProvider);
  }

  const canonical = finalizeSessionFields({
    symbol: String(resolved.symbol ?? priceProvider?.symbol ?? contributions[0]!.symbol ?? ""),
    providerId: priceProvider?.providerId ?? contributions[0]!.providerId,
    price: Number(resolved.price ?? priceProvider?.price ?? 0),
    priceBasis: priceProvider?.priceBasis,
    priceObservation: priceProvider?.priceObservation,
    futuresPriceKind: priceProvider?.futuresPriceKind,
    // The price's own source unit, like its basis; another provider's divisor does not apply.
    ...(typeof priceProvider?.providerPriceDivisor === "number" ? { providerPriceDivisor: priceProvider.providerPriceDivisor } : {}),
    currency: String(resolved.currency ?? priceProvider?.currency ?? contributions[0]!.currency ?? ""),
    change: resolved.change ?? Number.NaN,
    changePercent: resolved.changePercent ?? Number.NaN,
    // What that move is from when it is not previousClose; absent when it is.
    ...(resolved.changeBasis ? { changeBasis: resolved.changeBasis } : {}),
    previousClose: resolved.previousClose as Quote["previousClose"],
    ...(resolved.previousCloseDate ? { previousCloseDate: resolved.previousCloseDate } : {}),
    ...(resolved.previousCloseSource ? { previousCloseSource: resolved.previousCloseSource } : {}),
    regularClose: priceProvider?.regularClose,
    regularCloseSessionDate: priceProvider?.regularClose != null ? priceProvider.regularCloseSessionDate : undefined,
    regularChange: priceProvider?.regularClose != null ? priceProvider.regularChange : undefined,
    regularChangePercent: priceProvider?.regularClose != null ? priceProvider.regularChangePercent : undefined,
    changeSessionDate: resolved.changeSessionDate as Quote["changeSessionDate"],
    high52w: resolved.high52w as Quote["high52w"],
    low52w: resolved.low52w as Quote["low52w"],
    // Said of the range, so it comes with the provider whose range it is.
    yearRangeBasis: contributions.find((quote) => quote.high52w === resolved.high52w && quote.low52w === resolved.low52w)?.yearRangeBasis,
    dayRangeBasis: resolved.dayRangeBasis,
    dayRangeSessionDate: resolved.dayRangeSessionDate ?? null,
    ...(rangeProvider?.statsBasis ? { statsBasis: rangeProvider.statsBasis } : {}),
    ...(rangeProvider?.rangeWidened ? { rangeWidened: true } : {}),
    // Said of the price, so it comes with it.
    dailyClose: priceProvider?.dailyClose,
    // So is a price nothing traded at being the venue's nominal close of its session.
    nominalPrice: priceProvider?.nominalPrice,
    marketCap: resolved.marketCap as Quote["marketCap"],
    volume: resolved.volume as Quote["volume"],
    name: resolved.name as Quote["name"],
    instrumentType: resolved.instrumentType as Quote["instrumentType"],
    lastUpdated: Number(resolved.lastUpdated ?? priceProvider?.lastUpdated ?? sessionProvider?.lastUpdated ?? now),
    receivedAt: resolved.receivedAt as Quote["receivedAt"],
    delivery: resolved.delivery as Quote["delivery"],
    stale: resolved.stale as Quote["stale"],
    exchangeName: resolved.exchangeName as Quote["exchangeName"],
    fullExchangeName: resolved.fullExchangeName as Quote["fullExchangeName"],
    listingExchangeName: resolved.listingExchangeName as Quote["listingExchangeName"],
    listingExchangeFullName: resolved.listingExchangeFullName as Quote["listingExchangeFullName"],
    tradingExchangeName: resolved.tradingExchangeName as Quote["tradingExchangeName"],
    routingExchangeName: resolved.routingExchangeName as Quote["routingExchangeName"],
    routingExchangeFullName: resolved.routingExchangeFullName as Quote["routingExchangeFullName"],
    marketState: resolved.marketState as Quote["marketState"],
    sessionConfidence: resolved.sessionConfidence as Quote["sessionConfidence"],
    preMarketPrice: resolved.preMarketPrice as Quote["preMarketPrice"],
    preMarketChange: resolved.preMarketChange as Quote["preMarketChange"],
    preMarketChangePercent: resolved.preMarketChangePercent as Quote["preMarketChangePercent"],
    postMarketPrice: resolved.postMarketPrice as Quote["postMarketPrice"],
    postMarketChange: resolved.postMarketChange as Quote["postMarketChange"],
    postMarketChangePercent: resolved.postMarketChangePercent as Quote["postMarketChangePercent"],
    // Said of the price, so it comes with it.
    extendedSessionPrint: priceProvider?.extendedSessionPrint,
    overnightPrice: priceProvider?.overnightPrice,
    overnightChange: priceProvider?.overnightChange,
    overnightChangePercent: priceProvider?.overnightChangePercent,
    overnightPriceKind: priceProvider?.overnightPriceKind,
    // An index's regular sessions come with the print they date.
    indexSession: priceProvider?.indexSession,
    // A listing that no longer trades: the price is its last trade.
    delisting: priceProvider?.delisting,
    // The one exchange whose own trade or book the price is, when it is one's.
    ...(priceProvider?.priceVenue ? { priceVenue: priceProvider.priceVenue } : {}),
    // A perpetual's funding, open interest and premium are of the reading that gave its price.
    ...(priceProvider?.perpetual ? { perpetual: priceProvider.perpetual } : {}),
    bid: resolved.bid as Quote["bid"],
    ask: resolved.ask as Quote["ask"],
    bidSize: resolved.bidSize as Quote["bidSize"],
    askSize: resolved.askSize as Quote["askSize"],
    bidAskTime: resolved.bidAskTime as Quote["bidAskTime"],
    open: resolved.open as Quote["open"],
    high: resolved.high as Quote["high"],
    low: resolved.low as Quote["low"],
    mark: resolved.mark as Quote["mark"],
    lastTradePrice: resolved.lastTradePrice as Quote["lastTradePrice"],
    lastTradeTime: resolved.lastTradeTime as Quote["lastTradeTime"],
    dataSource: (resolved.dataSource as QuoteDataSource | undefined) ?? priceProvider?.dataSource,
    provenance,
  }, {
    allowPriceProjection: false,
  });

  // A different feed can supply the displayed spread and its timestamp.
  const timed = priceProvider && !future ? withPriceBookTime(canonical, priceProvider) : canonical;
  const quote = withSavedCopyMarkOf(timed, priceProvider);
  if (priceProvider) rememberTickListing(quote, priceProvider);
  return { quote, provenance: quote.provenance };
}

export function upsertQuoteContributionMap(
  current: QuoteContributionMap | undefined,
  quote: Quote | QuoteContribution,
  options: { rejectUnitMismatch?: boolean; now?: number } = {},
): QuoteContributionMap {
  const normalized = normalizeQuoteContribution(quote);
  if (!normalized) return current ?? {};
  const now = options.now ?? Date.now();
  const key = getQuoteContributionKey(normalized);
  const held = current?.[key];
  // A last trade from an earlier day still takes back its source's overnight midpoint.
  const withdraws = held != null && advancesMidpointWithdrawal(normalized, held);
  if (!withdraws && isQuoteContributionStaleForCurrentSession(normalized, now) && quoteContributionValues(current).some((contribution) => !isQuoteContributionStaleForCurrentSession(contribution, now))) {
    quoteResolutionLog.warn("Rejected incoming stale quote contribution for the current session", {
      incomingProviderId: normalized.providerId,
      incomingPrice: normalized.price,
      lastUpdated: normalized.lastUpdated,
      marketState: normalized.marketState,
      exchange: normalized.listingExchangeName ?? normalized.exchangeName,
      symbol: normalized.symbol,
    });
    return current ?? {};
  }
  if (options.rejectUnitMismatch) {
    const acceptedQuote = resolveCanonicalQuote(current).quote;
    if (acceptedQuote && hasLikelyQuoteUnitMismatch(acceptedQuote, normalized)) {
      quoteResolutionLog.warn("Rejected incoming quote contribution due to likely unit mismatch", {
        acceptedProviderId: acceptedQuote.providerId,
        acceptedPrice: acceptedQuote.price,
        incomingProviderId: normalized.providerId,
        incomingPrice: normalized.price,
        symbol: normalized.symbol,
        currency: normalized.currency,
      });
      return current ?? {};
    }
  }
  const nextMap = { ...(current ?? {}) };
  let baseContribution = nextMap[key];

  if (!baseContribution && key !== "quote") {
    const genericContribution = nextMap.quote;
    if (genericContribution?.providerId === "quote") {
      baseContribution = genericContribution;
      delete nextMap.quote;
    }
  }

  return {
    ...nextMap,
    [key]: mergeQuoteContribution(baseContribution, normalized),
  };
}

/** Keep track of a rejected update even when it came from the same provider as the stored price. */
export function resolveQuoteUpdate(financials: TickerFinancials | null | undefined, incoming?: Quote | null) {
  const previous = seedQuoteContributions(financials);
  const quoteContributions = incoming
    ? upsertQuoteContributionMap(previous, incoming, { rejectUnitMismatch: true }) : previous;
  const { quote } = resolveCanonicalQuote(quoteContributions);
  let updatedProvider: string | undefined;
  if (incoming && quoteContributions !== previous) {
    const key = getQuoteContributionKey(incoming);
    const prior = previous?.[key];
    if (!prior || overnightQuoteOrder(incoming, prior) >= 0) updatedProvider = key;
  }
  return { quote, quoteContributions, updatedProvider };
}

export function resolveTickerFinancialsQuoteState(
  financials: TickerFinancials | null | undefined,
  incomingQuote?: Quote | QuoteContribution | null,
): TickerFinancials | null {
  if (!financials && !incomingQuote) return null;

  const baseFinancials: TickerFinancials = financials ?? {
    annualStatements: [],
    quarterlyStatements: [],
    priceHistory: [],
  };

  const { quote, quoteContributions } = resolveQuoteUpdate(baseFinancials, incomingQuote);
  const metadataQuote = quote ?? incomingQuote ?? baseFinancials.quote;
  return {
    ...baseFinancials,
    quote,
    // Listing identity remains useful when the price is stale or unavailable.
    // Keep its source timestamp/stale flag rather than presenting it as a quote.
    quoteMetadata: mergeQuoteMetadata(
      metadataQuote ? quoteMetadataFromQuote(metadataQuote) : undefined,
      baseFinancials.quoteMetadata,
    ),
    quoteContributions,
  };
}
