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
