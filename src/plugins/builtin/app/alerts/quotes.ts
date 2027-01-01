import { alertCurrencyUnit, alertListingCurrency, alertQuoteError, alertVenue, conflictingAlertReading, missingAlertCounter, quoteVenue } from "../../../../market-data/quotes/alert-listing";
import { savedCopyAt } from "../../../../data/saved-copies";
import { OtherListingMiss } from "../../../../sources/provider-errors";
import type { DataProvider } from "../../../../types/data-provider";
import { chunked } from "../../../../utils/concurrency";
import type { Quote } from "../../../../types/financials";
import { extendedPrintSession, extendedPrintTime, getActiveQuoteDisplay, quoteHeadlineTime, quoteSessionStateLabel } from "../../../../market-data/market/status";
import { isPenceQuotedLine } from "../../../../market-data/market/format";
import { isQuoteStaleForCurrentSession } from "../../../../market-data/quotes/freshness";
import { priceBookTime, withPriceBookTime } from "../../../../market-data/quotes/tick-listing";
import { hasInvalidMidpointTime, isUnpricedWithdrawal } from "../../../../market-data/quotes/overnight-order";
import { futuresContractByWord } from "../../../../market-data/futures-board";
import { isFuturesInstrument } from "../../../../market-data/futures-contract";
import { readMove } from "./move";
import { regularSessionAlertQuote } from "./session";
import type { AlertRule } from "./types";
import { createBaseConverter } from "../../../../cli/base-converter";
import { baseConversionLabel } from "../../../../cli/base-conversion-label";
import { alertPriceWithCurrency } from "./price-text";

export function normalizeAlertSymbol(value: string | null | undefined): string {
  return value?.trim().toUpperCase() ?? "";
}

export function createQuoteErrorMessage(
  symbol: string,
  error?: unknown,
): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error instanceof Error && error.message.trim()) return error.message;
  return `No quote found for "${symbol}".`;
}

// The router asks for an exact venue. A US transfer or an alias can still be the
// same alert listing. Check the original answer here and its unit again per rule.
function routedQuote(target: { symbol: string; exchange: string }, error: unknown): Quote {
  const miss = error instanceof OtherListingMiss ? error : error instanceof Error ? error.cause : undefined;
  if (!(miss instanceof OtherListingMiss)) throw error;
  const conflict = alertQuoteError(target, miss.quote);
  if (conflict) throw new Error(conflict);
  return miss.quote;
}

export async function resolveAlertQuote(
  marketData: Pick<DataProvider, "getQuote">,
  symbol: string,
  exchange = "",
): Promise<Quote> {
  const quote = await marketData.getQuote(symbol, exchange).catch(error => routedQuote({ symbol, exchange }, error));
  return alertQuote(quote, symbol);
}

/** Listings quoted in one request of the alert poll: as many as a signed-out caller's batch may read. */
const ALERT_QUOTE_BATCH = 100;

/**
 * Quotes for many listings, a hundred to a request and one request after another, each read as
 * `resolveAlertQuote` reads one: five hundred move rules are five requests a check, not five hundred.
 */
export async function resolveAlertQuotes(
  marketData: Pick<DataProvider, "getQuote" | "getQuotesBatch">,
  targets: ReadonlyArray<{ symbol: string; exchange: string }>,
): Promise<Array<Quote | string>> {
  const asked = targets.map((target) => ({ symbol: target.symbol, exchange: target.exchange }));
  const one = (target: { symbol: string; exchange: string }) => resolveAlertQuote(marketData, target.symbol, target.exchange)
    .catch((error: unknown) => createQuoteErrorMessage(target.symbol, error));
  if (!marketData.getQuotesBatch) return Promise.all(asked.map(one));
  const answers: Array<Quote | string> = [];
  for (const chunk of chunked(asked, ALERT_QUOTE_BATCH)) {
    const results = await marketData.getQuotesBatch(chunk).catch((error: unknown) => chunk.map((target) => ({ target, quote: null, error })));
    answers.push(...chunk.map((target) => {
      const result = results.find((entry) => entry.target === target)
        ?? results.find((entry) => entry.target.symbol === target.symbol && (entry.target.exchange ?? "") === target.exchange);
      try {
        const quote = result?.quote ?? routedQuote(target, result?.error);
        return alertQuote(quote, target.symbol);
      } catch (error) {
        return createQuoteErrorMessage(target.symbol, error);
      }
    }));
  }
  return answers;
}

/** Saved copies and withdrawn books can still carry a recent price suitable for display. */
export function isCurrentAlertQuote(quote: Quote, now = Date.now()): boolean {
  return savedCopyAt(quote) == null && !hasInvalidMidpointTime(quote, now)
    && !isUnpricedWithdrawal(quote, now) && !isQuoteStaleForCurrentSession(quote, now);
}

export function alertQuoteFreshnessError(quote: Quote, symbol: string, now = Date.now()): string | null {
  return isCurrentAlertQuote(quote, now) ? null : `The quote for "${symbol}" is stale.`;
}

/** A quote an alert may be judged on, at the price its active session shows; throws for a stale one or one with no price. */
export function alertQuote(quote: Quote, symbol: string): Quote {
  // A last known price is not the price now: it must neither trigger an alert nor set its baseline.
  const error = alertQuoteFreshnessError(quote, symbol);
  if (error) throw new Error(error);
  const display = getActiveQuoteDisplay(quote);
  if (!display || !Number.isFinite(display.price)) {
    throw new Error(`No quote found for "${symbol}".`);
  }
  return withPriceBookTime({
    ...quote,
    price: display.price,
    change: display.change ?? Number.NaN,
    changePercent: display.changePercent ?? Number.NaN,
  }, quote);
}

/** Do this only after accepting a quote. A rejected quote cannot change even the crossing baseline. */
export function acceptAlertListing(rule: AlertRule, quote: Quote): void {
  const market = alertVenue(rule);
  const lastUnit = alertCurrencyUnit(rule.lastQuoteCurrency);
  const nextUnit = alertCurrencyUnit(quote.currency);
  const incompatible = conflictingAlertReading(rule, rule.lastQuoteExchange, rule.lastQuoteCurrency);
  if (!market || incompatible) {
    // Clear unverified units before pinning the venue, even on a currency-less answer.
    rule.lastQuoteCurrency = undefined;
    rule.lastQuotePence = undefined;
    rule.lastDisplayPrice = undefined;
  }
  const unverified = !rule.move && rule.condition === "crosses" && missingAlertCounter(rule.symbol, market, lastUnit);
  if (!market || incompatible || unverified || (lastUnit && nextUnit && lastUnit !== nextUnit)) {
    rule.lastCheckedPrice = undefined;
    rule.lastQuoteUpdatedAt = undefined;
  }
  rule.exchange ||= market || quoteVenue(quote);
  rule.listingCurrency = alertListingCurrency(rule) || quote.currency || undefined;
}

export function alertQuoteListingFields(quote: Quote): Pick<AlertRule, "lastQuoteCurrency" | "lastQuoteExchange" | "lastQuotePence"> {
  const exchange = quoteVenue(quote);
  return {
    ...(quote.currency ? { lastQuoteCurrency: quote.currency } : {}),
    ...(exchange ? { lastQuoteExchange: exchange } : {}),
    lastQuotePence: isPenceQuotedLine(quote) || undefined,
  };
}

export function alertQuoteObservationTime(quote: Quote): number | undefined {
  const time = quote.overnightPriceKind === "mark" ? priceBookTime(quote)
    : extendedPrintSession(quote, quote.price) ? extendedPrintTime(quote) : quoteHeadlineTime(quote);
  return time != null && Number.isFinite(time) && time > 0 ? time : undefined;
}

export function quoteAlertFields(
  quote: Quote,
  checkedAt = Date.now(),
): Pick<
  AlertRule,
  | "lastCheckedPrice"
  | "lastDisplayPrice"
  | "lastCheckedAt"
  | "lastQuoteUpdatedAt"
  | "lastQuoteSource"
  | "lastQuoteProviderId"
  | "lastQuoteCurrency"
  | "lastQuoteExchange"
  | "lastQuotePence"
  | "lastQuoteSession"
  | "lastQuoteClosed"
> & { lastCheckError?: undefined } {
  return {
    lastCheckedPrice: quote.price,
    lastDisplayPrice: undefined,
    lastCheckedAt: checkedAt,
    lastQuoteUpdatedAt: alertQuoteObservationTime(quote),
    lastQuoteSource: quote.dataSource,
    lastQuoteProviderId: quote.providerId,
    ...alertQuoteListingFields(quote),
    // An after-hours print says so wherever the reading is shown, as `quote` names it beside Last.
    lastQuoteSession: extendedPrintSession(quote, quote.price) ?? undefined,
    lastQuoteClosed: quoteSessionStateLabel(quote, checkedAt) === "CLOSED" || undefined,
    lastCheckError: undefined,
  };
}

/**
 * Display-only fields from a verified completed regular close when an alert's
 * session filter rejects the live quote (for example `--session regular` outside
 * regular hours). Leaves `lastCheckedPrice` and `lastCheckedAt` unset so a
 * closed display price never becomes a `crosses` trigger baseline.
 */
export function displayOnlyQuoteAlertFields(
  quote: Quote,
  checkedAt = Date.now(),
): Pick<
  AlertRule,
  | "lastCheckedPrice"
  | "lastDisplayPrice"
  | "lastQuoteUpdatedAt"
  | "lastQuoteSource"
  | "lastQuoteProviderId"
  | "lastQuoteCurrency"
  | "lastQuoteExchange"
  | "lastQuotePence"
  | "lastQuoteSession"
  | "lastQuoteClosed"
> & { lastCheckError?: undefined } {
  return {
    lastCheckedPrice: undefined,
    lastDisplayPrice: quote.price,
    lastQuoteUpdatedAt: alertQuoteObservationTime(quote),
    lastQuoteSource: quote.dataSource,
    lastQuoteProviderId: quote.providerId,
    ...alertQuoteListingFields(quote),
    lastQuoteSession: undefined,
    lastQuoteClosed: quoteSessionStateLabel(quote, checkedAt) === "CLOSED" || undefined,
    lastCheckError: undefined,
  };
}

/** How far past the check that read it a last print's time may be, for clocks apart, and still be one. */
const PRINT_CLOCK_SKEW_MS = 5 * 60_000;

/** Ignore a saved observation whose clock ran too far ahead of its check. */
export function lastAlertObservation(alert: Pick<AlertRule, "lastQuoteUpdatedAt" | "lastCheckedAt" | "lastCheckedPrice">): number {
  if (alert.lastCheckedPrice == null && alert.lastCheckedAt == null) return 0;
  const seen = alert.lastQuoteUpdatedAt;
  if (seen == null || !Number.isFinite(seen)) return 0;
  if (alert.lastCheckedAt != null && seen > alert.lastCheckedAt + PRINT_CLOCK_SKEW_MS) return 0;
  return seen;
}

/**
 * Whether a quote printed before the one an alert was last checked on: a cached copy older than what
 * the alert has already seen (at launch, a quote read minutes before the app last closed).
 */
export function printedBeforeLastCheck(
  alert: Pick<AlertRule, "lastQuoteUpdatedAt" | "lastCheckedAt" | "lastCheckedPrice">,
  quote: Quote,
  since = lastAlertObservation(alert),
): boolean {
  if (quote.overnightPriceKind === "mark") {
    const book = alertQuoteObservationTime(quote);
    return book == null || book < since;
  }
  return Number.isFinite(quote.lastUpdated) && quote.lastUpdated < since;
}

/**
 * A move rule's fields from a quote: those a price rule takes, with the
 * reading the quote's move (in percent) and the close it is measured from.
 */
export function moveQuoteFields(
  quote: Quote,
  checkedAt = Date.now(),
  { regularHoursOnly = false }: { regularHoursOnly?: boolean } = {},
): Partial<ReturnType<typeof quoteAlertFields>> & Pick<AlertRule, "lastMoveBasis"> {
  const effectiveQuote = regularHoursOnly ? regularSessionAlertQuote(quote) : quote;
  if (!effectiveQuote) {
    return {
      ...alertQuoteListingFields(quote),
      lastCheckedPrice: undefined,
      lastDisplayPrice: undefined,
      lastMoveBasis: undefined,
    };
  }
  const reading = readMove(effectiveQuote, checkedAt, { regularHoursOnly });
  return { ...quoteAlertFields(effectiveQuote, checkedAt), lastCheckedPrice: reading?.percent, lastMoveBasis: reading?.basis };
}

export function quoteErrorAlertFields(
  error: string,
  checkedAt = Date.now(),
): Pick<AlertRule, "lastCheckedAt" | "lastCheckError"> {
  return {
    lastCheckedAt: checkedAt,
    lastCheckError: error,
  };
}

/** How many times the last price a target may be, either way, before it reads as a typo or another instrument's price. */
const MAX_TARGET_RATIO = 10;

/** A price as typed or quoted, never in exponent form: 85,000, 37.35, 0.0000001234. */
const priceText = (value: number) => value.toLocaleString("en-US", Math.abs(value) >= 1
  ? { maximumFractionDigits: 2 }
  : { maximumSignificantDigits: 4 });

/**
 * "GOLD is Gold.com, Inc.; for Gold, the future is GC=F (gloom alerts add GC=F below 3700).": a
 * commodity's word typed bare that a security trades as (GOLD is Gold.com, WTI is W&T Offshore), with the future it may have meant, as `quote` says it.
 */
export function commodityFutureNote(
  typed: string,
  quote: Pick<Quote, "name" | "instrumentType">,
  retry: ((symbol: string) => string | null) | null = null,
): string | null {
  const symbol = typed.trim().toUpperCase();
  if (symbol.includes(":")) return null;
  const contract = futuresContractByWord(symbol);
  if (!contract || isFuturesInstrument(symbol, quote.instrumentType)) return null;
  const command = retry?.(contract.symbol);
  return `${symbol} is ${quote.name?.trim() || "a security"}; for ${contract.name}, the future is ${contract.symbol}${command ? ` (${command})` : ""}.`;
}

/**
 * Why a price target is refused: more than ten times the last price, or under a tenth of it, which is
 * a slip or another instrument's price (bitcoin's, typed on the BTC fund).
 */
export function farTargetMessage(symbol: string, target: number, last: number | null | undefined, coinNote: string | null, pence = false): string | null {
  if (last == null || !Number.isFinite(last) || last <= 0) return null;
  const above = target > last * MAX_TARGET_RATIO;
  if (!above && target >= last / MAX_TARGET_RATIO) return null;
  const how = above ? `more than ${MAX_TARGET_RATIO} times` : `under 1/${MAX_TARGET_RATIO} of`;
  // A London line quoted in pence says both in pence, the unit its quote shows (7,000p, 119.4p).
  const text = (value: number) => pence ? `${priceText(Number((value * 100).toPrecision(12)))}p` : priceText(value);
  return `A target of ${text(target)} is ${how} ${symbol}'s last price of ${text(last)}. ${coinNote ?? "Check the price and the symbol."}`;
}

export function alertCurrencyMismatch(typed: string | undefined, quoted: string | undefined, listing: string): string | null {
  const currency = quoted?.trim().toUpperCase();
  if (!typed || alertCurrencyUnit(typed) === alertCurrencyUnit(currency)) return null;
  return currency ? `${listing} is quoted in ${currency}, not ${typed}. Set the target in ${currency}.`
    : `Cannot verify the ${typed} target: the quote currency for ${listing} is unavailable.`;
}

export async function assertAlertCurrency(level: { price: number; currency?: string }, quote: Quote, listing: string,
  marketData: Pick<DataProvider, "getExchangeRate" | "getCachedQuery" | "revalidatesInBackground" | "getQuotesBatch">): Promise<void> {
  const mismatch = alertCurrencyMismatch(level.currency, quote.currency, listing);
  if (!mismatch) return;
  if (!quote.currency || !level.currency) throw new Error(mismatch);
  const convert = createBaseConverter(marketData, quote.currency);
  const amount = await convert(level.price, level.currency);
  const mark = convert.conversions()[0];
  if (!Number.isFinite(amount) || mark?.asOf == null) throw new Error(mismatch);
  const suggested = alertPriceWithCurrency({ symbol: quote.symbol, lastQuoteCurrency: quote.currency, lastQuotePence: isPenceQuotedLine(quote) }, amount);
  throw new Error(`${mismatch} About ${suggested} (${baseConversionLabel(mark)}).`);
}

/**
 * A level read in the unit its line's quote shows. On a London line quoted
 * in pence, `70p` is £0.70, and so is a bare 70 when 70 in pounds is ten
 * times off the price and 70p is not (VOD at 119.4p); the note says how it
 * was read. Pence on a line not quoted in them is refused, naming its unit.
 */
export function levelInQuoteUnit(
  level: { price: number; pence?: boolean; typed?: string; currency?: string },
  quote: Pick<Quote, "currency" | "providerPriceDivisor" | "price">,
  listing: string,
): { price: number; pence: boolean; note: string | null } {
  const mismatch = alertCurrencyMismatch(level.currency, quote.currency, listing);
  if (mismatch) throw new Error(mismatch);
  const pence = isPenceQuotedLine(quote);
  if (level.pence && !pence) {
    const currency = quote.currency?.trim().toUpperCase() || "";
    // A London line priced in pounds takes the level in pounds; anywhere else, pence mean nothing.
    if (currency !== "GBP") throw new Error(`${listing} trades in ${currency || "its own currency"}; pence (p) only apply to London prices.`);
    const typed = Number((level.price * 100).toPrecision(12));
    throw new Error(`${listing} is quoted in pounds (GBP), not pence: type ${typed / 100} for ${typed}p.`);
  }
  if (!pence || level.pence || level.currency) return { price: level.price, pence, note: null };
  const inPence = Number((level.price / 100).toPrecision(12));
  if (!farTargetMessage(listing, level.price, quote.price, null) || farTargetMessage(listing, inPence, quote.price, null)) return { price: level.price, pence, note: null };
  const typed = level.typed ?? String(level.price);
  return { price: inPence, pence, note: `Read ${typed} as ${typed}p: ${listing} is quoted in pence.` };
}
