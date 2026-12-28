import { getLanguage, type AppLanguage } from "../i18n";
import { scopedTemplate, scopedText } from "../i18n/scoped-display";
import { formatMarketPrice } from "../market-data/market/format";
import { QUOTE_BOOK_UNDATED, quoteBookTimeParts } from "../market-data/quotes/time";
import { formatTradeSize } from "../utils/format";
import type { Quote } from "../types/financials";

const CONTEXT = "price-selector:";

export function priceSelectorText(text: string, language: AppLanguage = getLanguage()): string {
  return scopedText(CONTEXT, text, language);
}

function priceSelectorTemplate(
  template: string,
  params: Record<string, string | number>,
  language: AppLanguage = getLanguage(),
): string {
  return scopedTemplate(CONTEXT, template, params, language);
}

export function priceSelectorContext(
  quote: Quote | undefined,
  assetCategory?: string,
  language: AppLanguage = getLanguage(),
): string {
  if (!quote) return priceSelectorText("No quote data available", language);
  const parts: string[] = [];
  parts.push(priceSelectorTemplate("Last {price}", {
    price: formatMarketPrice(quote.price, { assetCategory }),
  }, language));
  if (quote.bid != null) {
    const bid = formatMarketPrice(quote.bid, { assetCategory });
    parts.push(quote.bidSize != null
      ? priceSelectorTemplate("Bid {price} × {size}", { price: bid, size: formatTradeSize(quote.bidSize) }, language)
      : priceSelectorTemplate("Bid {price}", { price: bid }, language));
  }
  if (quote.ask != null) {
    const ask = formatMarketPrice(quote.ask, { assetCategory });
    parts.push(quote.askSize != null
      ? priceSelectorTemplate("Ask {price} × {size}", { price: ask, size: formatTradeSize(quote.askSize) }, language)
      : priceSelectorTemplate("Ask {price}", { price: ask }, language));
  }
  if (quote.bid != null && quote.ask != null) {
    parts.push(priceSelectorTemplate("Spd {spread}", {
      spread: formatMarketPrice(quote.ask - quote.bid, { assetCategory }),
    }, language));
  }
  const book = displayQuoteBookTime(quote, language);
  if (book) parts.push(priceSelectorTemplate("Book {book}", { book }, language));
  return parts.join(" · ");
}

/** Translate qualifiers only. A clock is already in the reader's time zone. */
export function displayQuoteBookTime(quote: Quote | undefined, language = getLanguage()): string {
  return quoteBookTimeParts(quote).map((part, index) =>
    index === 0 && part !== QUOTE_BOOK_UNDATED ? part : priceSelectorText(part, language)
  ).join(" · ");
}

export function displayBookCell(text: string, language: AppLanguage): string {
  if (language !== "zh-CN") return text;
  return text.replace(/\b(?:not dated|snap|lunch|closed|PM|AH)\b/g, (mark) =>
    mark === QUOTE_BOOK_UNDATED ? priceSelectorText(mark, language) : scopedText("book:", mark, language));
}
