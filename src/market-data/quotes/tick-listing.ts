import type { Quote } from "../../types/financials";

// Resolution can replace the reported exchange or fill a missing unit.
// Keep the price source's evidence separate from the display metadata.
const originalPrints = new WeakMap<Quote, Quote>();

function sourceOf(quote: Quote): Quote {
  return originalPrints.get(quote) ?? quote;
}

function reportedBookTime(quote: Quote): number | undefined {
  const time = quote.provenance?.priceBookTime;
  if (time !== undefined) return time ?? undefined;
  return quote.bidAskTime ?? (quote.overnightPriceKind === "mark" ? quote.lastUpdated : undefined);
}

/** Only the price source can date its midpoint or withdraw it. */
export function priceBookTime(quote: Quote): number | undefined {
  return reportedBookTime(sourceOf(quote));
}

/** Keep the source clock through copies and JSON without redating a displayed book. */
export function withPriceBookTime<T extends Quote>(quote: T, source: Quote): T {
  const time = priceBookTime(source);
  return Object.is(time, reportedBookTime(quote)) ? quote
    : { ...quote, provenance: { ...quote.provenance, priceBookTime: time ?? null } };
}

function listingFields(quote: Quote, book = false) {
  // A saved contribution can repeat its only venue in both fields.
  const listing = quote.listingExchangeName ?? (book ? quote.exchangeName : undefined);
  const exchange = quote.exchangeName ?? (book ? listing : undefined);
  return [quote.symbol, listing, exchange, quote.tradingExchangeName, quote.routingExchangeName,
    quote.currency, quote.providerPriceDivisor ?? 1];
}

export function bookKey(quote: Quote): string {
  const source = sourceOf(quote);
  return JSON.stringify([...listingFields(source, true), source.providerId, source.dataSource]);
}

export function tickListing(quote: Quote): string {
  const source = sourceOf(quote);
  const listing = listingFields(source);
  if (quote.overnightPriceKind) listing.push(source.providerId, source.dataSource);
  return listing.join("\0");
}

export function rememberTickListing(stored: Quote, print: Quote): void {
  const source = sourceOf(print);
  if (stored.symbol !== source.symbol || stored.currency !== source.currency
    || stored.providerPriceDivisor !== source.providerPriceDivisor || stored.exchangeName !== source.exchangeName
    || stored.listingExchangeName !== source.listingExchangeName || stored.tradingExchangeName !== source.tradingExchangeName
    || stored.routingExchangeName !== source.routingExchangeName || stored.providerId !== source.providerId
    || stored.dataSource !== source.dataSource
    || !Object.is(reportedBookTime(stored), reportedBookTime(source))) originalPrints.set(stored, source);
}

export function originalTickListing(quote: Quote): Quote {
  const print = originalPrints.get(quote);
  return print ? withPriceBookTime({
    ...quote, symbol: print.symbol, currency: print.currency, providerPriceDivisor: print.providerPriceDivisor,
    providerId: print.providerId, dataSource: print.dataSource, exchangeName: print.exchangeName,
    listingExchangeName: print.listingExchangeName, tradingExchangeName: print.tradingExchangeName,
    routingExchangeName: print.routingExchangeName,
  }, print) : quote;
}

export function sameTickListing(current: Quote | null | undefined, next: Quote): boolean {
  return !!current && tickListing(current) === tickListing(next);
}
