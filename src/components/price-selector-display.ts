import { getLanguage, type AppLanguage } from "../i18n";
import { scopedTemplate, scopedText } from "../i18n/scoped-display";
import { formatMarketPrice } from "../market-data/market/format";
import { formatQuoteBookTime } from "../market-data/quotes/time";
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

const ZH_BOOK_SEGMENTS: Readonly<Record<string, string>> = {
  "not dated": "无时间",
  "real-time": "实时",
  delayed: "延迟",
  snapshot: "快照",
  "pre-market book": "盘前报价",
  "pre-market": "盘前",
  "after-hours book": "盘后报价",
  "after-hours": "盘后",
  overnight: "夜盘",
  closed: "已收盘",
  lunch: "午休",
  "midday break": "午休",
  "regular session": "常规时段",
  "last quote": "最近报价",
  "last quote, off-market": "最近报价（盘外）",
  "session unknown": "时段未知",
};

function translateBookTime(raw: string, language: AppLanguage): string {
  if (language !== "zh-CN") return raw;
  return raw
    .split(" · ")
    .map((segment) => ZH_BOOK_SEGMENTS[segment] ?? segment)
    .join(" · ");
}

export function priceSelectorPresetLabel(label: string, language: AppLanguage = getLanguage()): string {
  return priceSelectorText(label, language);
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
  const rawBookTime = formatQuoteBookTime(quote);
  const bookTime = rawBookTime ? translateBookTime(rawBookTime, language) : rawBookTime;
  if (bookTime) parts.push(priceSelectorTemplate("Book {book}", { book: bookTime }, language));
  return parts.join(" · ");
}
