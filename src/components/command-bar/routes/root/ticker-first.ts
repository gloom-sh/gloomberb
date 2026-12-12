import { COMPANIES } from "../../../../tickers/market-companies";
import { readTerminalListingCode } from "../../../../tickers/terminal-codes";

/**
 * A ticker as one word: a plain one (NFE, BRK.B, 0700, VOD:LSE), or one in the listing syntax of an
 * index (^GSPC), a currency pair (USDJPY=X) or a future (ES=F), as `DES ^GSPC` takes it.
 */
const TICKER_WORD = /^(?:\$?[A-Za-z0-9][A-Za-z0-9.\-]{0,11}|\^[A-Za-z0-9][A-Za-z0-9.\-]{0,11}|[A-Za-z0-9][A-Za-z0-9.\-]{0,11}=[XF])(?::[A-Za-z0-9]{1,8})?$/i;

/**
 * The ticker a query names before a function code: one word, or a terminal code (`NFE US Equity`, `VOD
 * LN`) read as its listing.
 */
function tickerBeforeCode(text: string): string | null {
  const words = text.trim().split(/\s+/);
  if (words.length === 1) return TICKER_WORD.test(words[0]!) ? words[0]!.replace(/^\$/, "").toUpperCase() : null;
  return readTerminalListingCode(text)?.key ?? null;
}

/**
 * A query in Bloomberg's word order, the ticker first, as the bar reads it: `NFE CDS` and `NFE US
 * Equity CDS` are `CDS NFE`, when `takesTicker` says the last word is a function code that takes one.
 */
export function tickerFirstQuery(query: string, takesTicker: (code: string) => boolean): string | null {
  const words = query.trim().split(/\s+/);
  if (words.length < 2 || readTerminalListingCode(query) != null) return null;
  const code = words.at(-1)!.toUpperCase();
  if (!takesTicker(code)) return null;
  const ticker = tickerBeforeCode(words.slice(0, -1).join(" "));
  return ticker ? `${code} ${ticker}` : null;
}

const companySymbols = new Map(COMPANIES.map(([symbol, exchange, name, currency]) =>
  [name.toLowerCase(), currency === "USD" ? symbol : `${symbol}:${exchange}`]));
const views = new Map([["chart", "GP"], ["price chart", "GP"], ["earnings", "ERN"], ["financials", "FA"],
  ["price history", "HP"], ["analysts", "ANR"], ["options", "OMON"]]);

function subjectSymbol(input: string): string | null {
  const subject = input.trim();
  const company = companySymbols.get(subject.toLowerCase());
  if (company && (subject !== subject.toUpperCase() || subject.length > 5)) return company;
  // Don't convert arbitrary phrases or question words into tickers.
  if (/^(how|why|what|when|who|show|my|today|the|stock|price|market|which|a|an|are|is|does|can|top|all|date|dates|week|month|year|live|data|news|and|for|or|vs|about|rate|rates)$/i.test(subject)
    && subject !== subject.toUpperCase()) return null;
  if (/^[a-z]{6,}$/i.test(subject)) return null;
  return tickerBeforeCode(subject);
}

/** Translate only complete requests. The ordinary shortcut path still checks
 * plugin availability, resolves listings, and validates every argument. */
export function plainPaneQuery(query: string): string | null {
  const text = query.trim().replace(/\s+/g, " ").replace(/\?$/, "");
  if (/^(?:what moved(?: today)?|(?:today's |market |top )?movers(?: today)?)$/i.test(text)) return "MOST";
  const pair = /^(?:compare )?(.+?) (?:vs\.?|versus) (.+)$/i.exec(text)
    ?? /^compare (.+?) (?:and|with|to) (.+)$/i.exec(text);
  if (pair) {
    const left = subjectSymbol(pair[1]!);
    const right = subjectSymbol(pair[2]!);
    return left && right && left !== right ? `RV ${left},${right}` : null;
  }
  const lower = text.toLowerCase();
  for (const [view, code] of views) {
    const subject = lower.endsWith(` ${view}`) ? text.slice(0, -view.length - 1)
      : lower.startsWith(`${view} `) ? text.slice(view.length + 1).replace(/^for /i, "") : null;
    const symbol = subject && subjectSymbol(subject);
    if (symbol) return `${code} ${symbol}`;
  }
  return null;
}
