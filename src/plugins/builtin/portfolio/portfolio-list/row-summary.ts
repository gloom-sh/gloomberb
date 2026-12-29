import type { Quote } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";
import { equityListingKey } from "../../../../tickers/search/mainland-names";
import { currentListingName } from "../../../../tickers/listing-name";
import { listingCurrency } from "../../../../portfolio/valuation-quote";
import { listedSymbol } from "../../../../portfolio/listed-symbol";
import { portfolioDisplayTicker } from "../../../../portfolio/display-ticker";
import { clipToDisplayWidth, displayWidth } from "../../../../utils/format";

const SUMMARY_SEPARATOR = " · ";

/**
 * The one-line identity shown above a table when an automatic Name column did not fit.
 * Its name is the same verified directory name the column would show, falling back to the
 * listing's original name; the currency is the quote's listing currency, never a lot's cost currency.
 * The listing key and currency stay whole first, and the name spends only the width left over.
 */
export function portfolioRowSummary({
  ticker: savedTicker,
  quote: candidate,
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
  const budget = Math.max(1, Math.floor(width) - 2);
  // A watchlist snapshot can still hold the issuer's other trading counter.
  // Keep the selected row's identity even when that quote has a plausible name.
  const ticker = portfolioDisplayTicker(savedTicker);
  const { metadata } = ticker;
  const venue = candidate?.listingExchangeName || candidate?.exchangeName || metadata.exchange;
  const quote = candidate?.symbol && equityListingKey(candidate.symbol, venue) === equityListingKey(metadata.ticker, metadata.exchange)
    ? candidate : undefined;
  const name = (collectionName?.(ticker, quote)
    ?? currentListingName(ticker, quote)
    ?? ticker.metadata.name?.trim()
    ?? "").trim().replace(/[\r\n\t]+/g, " ");
  const symbol = listedSymbol(ticker, metadata.ticker, homeMarket).trim();
  const currency = listingCurrency(ticker, quote).trim();
  const identity = [symbol, currency].filter(Boolean).join(SUMMARY_SEPARATOR);
  if (!identity) return name ? clipToDisplayWidth(name, budget) : null;
  if (!name || name === symbol || name === metadata.ticker) return clipToDisplayWidth(identity, budget);
  const full = `${name}${SUMMARY_SEPARATOR}${identity}`;
  if (displayWidth(full) <= budget) return full;
  const identityWidth = displayWidth(identity);
  if (identityWidth > budget) return clipToDisplayWidth(identity, budget);
  const nameWidth = budget - identityWidth - displayWidth(SUMMARY_SEPARATOR);
  if (nameWidth < 1) return identity;
  return `${clipToDisplayWidth(name, nameWidth)}${SUMMARY_SEPARATOR}${identity}`;
}
