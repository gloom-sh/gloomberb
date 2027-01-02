import { foldTypedText } from "../../../../utils/typed-text";
import { COMPANIES } from "../../../../tickers/market-companies";
import { listingChoiceQuery } from "../../../../tickers/search";
import { readTerminalListingCode } from "../../../../tickers/terminal-codes";

/**
 * A ticker as one word: a plain one (NFE, BRK.B, 0700, VOD:LSE), or one in the listing syntax of an
 * index (^GSPC), a currency pair (USDJPY=X) or a future (ES=F), as `DES ^GSPC` takes it.
 */
const TICKER_WORD = /^(?:\$?[A-Za-z0-9][A-Za-z0-9.\-]{0,11}|\^[A-Za-z0-9][A-Za-z0-9.\-]{0,11}|[A-Za-z0-9][A-Za-z0-9.\-]{0,11}=[XF])(?::[A-Za-z0-9]{1,8})?$/i;

// Width variants occupy one UTF-16 unit each. Keep the original query for editing,
// natural language, and arguments such as collection names and plugin text.
function narrowCode(text: string): string {
  return text.replace(/[Ａ-Ｚａ-ｚ０-９：]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0));
}

/** Fold only a standalone listing code. Commands, names and free-form arguments keep their spelling. */
export function tickerLookupText(query: string): string {
  const text = query.trim();
  if (!/[！-～]/.test(text) || !/^[!-~！-～]+$/.test(text)) return text;
  const folded = foldTypedText(text);
  return TICKER_WORD.test(folded) || /^[A-Za-z0-9^][A-Za-z0-9.\-]{0,20}:$/.test(folded) ? folded : text;
}

/** The listing choice the text asks for (`NET:`, `NET:N`), in either width. */
export function typedListingChoice(query: string): { symbol: string; suffix: string } | null {
  return listingChoiceQuery(tickerLookupText(query));
}

export function shortcutLookupText(query: string): string {
  return query.replace(/^[A-Za-z0-9Ａ-Ｚａ-ｚ０-９]+(?=\s|$)\u3000?/, token => narrowCode(token).replace("\u3000", " "));
}

export function shortcutTickerArgument(text: string, kind: string | null | undefined): string {
  if (kind !== "ticker" && kind !== "ticker-list") return text;
  const folded = narrowCode(text);
  // A list field can also name a saved watchlist. Only an explicit venue distinguishes it.
  if (kind === "ticker-list" && !folded.includes(":")) return text;
  return TICKER_WORD.test(folded) ? folded : text;
}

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
  const code = narrowCode(words.at(-1)!).toUpperCase();
  if (!takesTicker(code)) return null;
  const ticker = tickerBeforeCode(shortcutTickerArgument(words.slice(0, -1).join(" "), "ticker"));
  return ticker ? `${code} ${ticker}` : null;
}

/** Keep an unknown or differently listed ticker literal. */
export function companyLabel(key: string): string {
  return COMPANIES.find(([symbol, exchange, , currency]) =>
    key === `${symbol}:${exchange}` || (key === symbol && currency === "USD"))?.[2] ?? key;
}

const companySymbols = new Map(COMPANIES.map(([symbol, exchange, name, currency]) =>
  [name.toLowerCase(), currency === "USD" ? symbol : `${symbol}:${exchange}`]));
companySymbols.set("google", "GOOGL");
companySymbols.set("facebook", "META");

// Try longer names first so “price history” and “price chart” never
// become requests for the price of a ticker named HISTORY or CHART.
const views = new Map([
  ["price history", "HP"], ["price chart", "GP"], ["stock price", "DES"], ["dividend yield", "DVD"],
  ["overview", "DES"], ["price", "DES"], ["profile", "DES"], ["chart", "GP"], ["earnings", "ERN"],
  ["financials", "FA"], ["analysts", "ANR"], ["options", "OMON"], ["news", "CN"],
  ["returns", "RETURN"], ["dividends", "DVD"], ["dividend", "DVD"],
]);

// Short words in a question or category search are not company names.
// Explicit symbols like LOW and NOW still work.
const commonWords = new Set((
  "how why what when who show my today the stock price market which a an are is does can top all date dates week month year " +
  "live data news and for or vs about rate rates chart view quote open high low now on in of it us china world best latest day " +
  "local tech trade oil gold fund etf stocks index daily last next yield"
).split(" "));

function subjectSymbol(input: string): string | null {
  const subject = input.trim();
  const company = companySymbols.get(subject.toLowerCase());
  // An explicit listing, a $-prefixed symbol or an actual command still
  // takes the literal ticker. Keep ASML on its US line when typed as a code.
  if (company && subject !== company.split(":")[0]) return company;
  if (subject !== subject.toUpperCase() && commonWords.has(subject.toLowerCase())) return null;
  if (/^[a-z]{6,}$/i.test(subject)) return null;
  return tickerBeforeCode(subject);
}

/** Translate only complete requests. The ordinary shortcut path still checks
 * plugin availability, resolves listings, and validates every argument. */
export function plainPaneQuery(query: string): string | null {
  const text = query.trim().replace(/\s+/g, " ").replace(/\?$/, "")
    .replace(/^(?:show(?: me)?|open) (?:a |the )?(?=.+ .+)/i, "");
  if (/^(?:what moved(?: today)?|(?:today's |market |top )?movers(?: today)?)$/i.test(text)) return "MOST";
  // In a request for a price file, CSV names the format. Explicit tickers (HP CSV, $CSV) stay literal.
  const prices = text.replace(/^(?:download|export|save) (?:the )?/i, "")
    .replace(/ (?:(?:as|to|in) )?(?:csv|excel)$/i, "");
  if (prices !== text && /^(?:historical prices?|prices|price history|price data)$/i.test(prices)) return "HP";
  const pair = /^(?:compare )?(.+?) (?:vs\.?|versus) (.+)$/i.exec(text)
    ?? /^compare (.+?) (?:and|with|to) (.+)$/i.exec(text);
  if (pair) {
    const left = subjectSymbol(pair[1]!);
    const right = subjectSymbol(pair[2]!);
    return left && right && left !== right ? `RV ${left},${right}` : null;
  }
  const lower = text.toLowerCase();
  if (views.has(lower)) return null;
  // DVD already accepts “dividend <company>” through catalog discovery.
  // Leave the original case and name intact for its company search.
  if (/^dividends? (?!yield |for |of |on )/i.test(text)) return null;
  for (const [view, code] of views) {
    const subject = lower.endsWith(` ${view}`) ? text.slice(0, -view.length - 1)
      : lower.startsWith(`${view} `) ? text.slice(view.length + 1).replace(/^(?:for|of|on) /i, "") : null;
    const symbol = subject && subjectSymbol(subject);
    if (symbol) return `${code} ${symbol}`;
  }
  return null;
}
