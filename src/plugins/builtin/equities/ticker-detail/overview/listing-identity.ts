import { collectionListingKey, sharesPairIsin } from "../../../../../tickers/collection-names";
import { savedStockDisplay } from "../../../../../tickers/search/listing-index";
import { classifyInstrumentType } from "../../../../../tickers/instrument-kind";
import type { Quote } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { currentListingName } from "../../../../../tickers/listing-name";
import { displayTickerKey, publicTickerKey } from "../../../../../utils/exchanges";

export interface ListingIdentity {
  /** What the heading leads with: a verified directory name, else the quote or saved name. */
  name: string;
  /** The quote or saved name, kept when a directory name replaces the heading. */
  originalName: string;
  /** Whether the heading came from the verified directory rather than the original name. */
  localized: boolean;
  /** The listing code with its venue. */
  code: string;
  /** The exchange shown beside the listing. */
  exchange: string;
  /** The quote currency, never the portfolio's base currency. */
  currency: string;
}

/** Keeps the detail heading, code, exchange, quote currency and original name tied to the same listing. */
export function listingIdentity(
  ticker: TickerRecord,
  quote: Quote | undefined,
  { directoryName, venue }: { directoryName?: string | null; venue?: string | null } = {},
): ListingIdentity {
  const originalName = currentListingName(ticker, quote)?.trim() ?? "";
  const localizedName = directoryName?.trim() ?? "";
  const listingVenue = ticker.metadata.exchange?.trim() || quote?.listingExchangeName?.trim()
    || quote?.exchangeName?.trim() || "";
  const code = displayTickerKey(publicTickerKey(ticker.metadata.ticker, listingVenue));
  const exchange = venue?.trim() || listingVenue;
  const currency = (quote?.currency || ticker.metadata.currency || "").trim().toUpperCase();
  return {
    name: localizedName || originalName,
    originalName,
    localized: localizedName.length > 0,
    code,
    exchange,
    currency,
  };
}

/** A pane may overlay a search result on its ticker. Only the underlying saved row owns a personal label. */
export function savedListingLabel(
  saved: TickerRecord | undefined,
  ticker: TickerRecord,
  quote: Quote | undefined,
  directoryName: string | undefined,
): string | undefined {
  if (!saved || !directoryName) return;
  const meta = saved.metadata;
  const name = typeof meta.name === "string" ? meta.name.trim() : "";
  const key = collectionListingKey(meta.ticker, meta.exchange);
  if (!key || !name || name === directoryName || collectionListingKey(name, meta.exchange) === key
    || meta.broker_contracts?.length || !sharesPairIsin(key, meta.isin)
    || collectionListingKey(ticker.metadata.ticker, ticker.metadata.exchange) !== key) return;

  const unit = (value?: string) => key.endsWith(":HKEX") && value === "CNH" ? "CNY" : value;
  const kind = classifyInstrumentType(meta.assetCategory);
  if (!kind || !meta.currency || unit(meta.currency) !== unit(ticker.metadata.currency)
    || kind !== classifyInstrumentType(ticker.metadata.assetCategory)) return;
  if (quote) {
    const venue = quote.listingExchangeName || quote.exchangeName;
    if (!venue || collectionListingKey(quote.symbol, venue) !== key || quote.delisting
      || unit(quote.currency) !== unit(meta.currency) || classifyInstrumentType(quote.instrumentType) !== kind) return;
    if (typeof quote.providerId === "string" && quote.providerId.trim() && name === quote.name?.trim()) return;
  }
  return savedStockDisplay(meta) ? undefined : name;
}
