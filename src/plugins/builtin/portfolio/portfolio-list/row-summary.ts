import type { Quote } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";
import { currentListingName } from "../../../../tickers/listing-name";
import { listingCurrency } from "../../../../portfolio/valuation-quote";
import { listedSymbol } from "../../../../portfolio/listed-symbol";
import { tickerDisplayName } from "../../../../portfolio/column-values";
import { clipToDisplayWidth } from "../../../../utils/format";

/**
 * The one-line identity shown above a table when an automatic Name column did not fit.
 * Its name is the same verified directory name the column would show, falling back to the
 * listing's original name; the currency is the quote's listing currency, never a lot's cost currency.
 */
export function portfolioRowSummary({
  ticker,
  quote,
  collectionName,
  homeMarket,
  width,
}: {
  ticker: TickerRecord;
  quote?: Quote | null;
  collectionName?: (ticker: TickerRecord, quote?: Quote | null) => string | undefined;
  homeMarket?: string;
  width: number;
}): string | null {
  const name = collectionName?.(ticker, quote)
    ?? currentListingName(ticker, quote)
    ?? ticker.metadata.name?.trim()
    ?? "";
  const symbol = listedSymbol(ticker, tickerDisplayName(ticker), homeMarket);
  const currency = listingCurrency(ticker, quote ?? undefined);
  const text = [name, symbol, currency].filter(Boolean).join(" · ");
  if (!text) return null;
  return clipToDisplayWidth(text, Math.max(1, Math.floor(width) - 2));
}
