import { hongKongWorkingCode, listingSuffixVenue } from "../sources/listing-symbols";
import type { Quote } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import { canonicalTickerKey, parsePublicTickerKey } from "../utils/exchanges";
import { logFailure } from "../utils/log-failure";
import { portfolioVenue } from "../utils/portfolio-venue";
import { readExchangeNames } from "./search/mainland-names";
import { shortCompanyName } from "./company-name";
import { currentListingName } from "./listing-name";
import type { SnapshotListing } from "./search/name-snapshot";
import pairs from "./search/hk-counter-pairs.json";

type Directory = "shares" | "exchange";
type Entry = Pick<SnapshotListing, "name" | "currency" | "type"> & { simplified: string };
const indexes = new Map<Directory, Promise<Map<string, Entry>>>();

const SIX_DIGITS = /^\d{6}$/;
/**
 * The venues that list by number, with the shape of their codes. A venue is here for how it codes its listings, never for
 * how a symbol starts: 3IN is a London ticker, 1COV a Frankfurt one. `CODE_SPACES` names the venues that share an entry.
 */
const NUMBER_CODES: Readonly<Record<string, RegExp>> = {
  HKEX: /^\d{1,5}$/,
  SSE: SIX_DIGITS,
  SZSE: SIX_DIGITS,
  BJSE: SIX_DIGITS,
  // 7203, 285A since 2024, 25935 for a preferred share.
  JPX: /^\d[\dA-Z]\d[\dA-Z]\d?$/,
  // 005930, 02826K for a preferred share, 0052D0 for a fund.
  KRX: /^\d{4}[\dA-Z]{2}$/,
  // 2330, 006208, 00679B, 2881A, 2887Z1.
  TWSE: /^\d{4,6}(?:[A-Z]\d?)?$/,
  // 1155, 5235SS.
  BURSAMY: /^\d{4}[A-Z]{0,2}$/,
  TADAWUL: /^\d{4}$/,
  // Bombay also goes by letters (RELIANCE:BSE), which read as a ticker.
  BSE: SIX_DIGITS,
};
/** Boards and spellings whose codes are one series: 247540:KRX trades on KOSDAQ and 5274:TWSE on TPEx under the same number. */
const CODE_SPACES: Readonly<Record<string, string>> = { KOSDAQ: "KRX", TPEX: "TWSE", KLSE: "BURSAMY", XKLS: "BURSAMY", MYX: "BURSAMY" };
const codeSpace = (exchange?: string | null) => {
  const venue = portfolioVenue(exchange);
  return CODE_SPACES[venue] ?? venue;
};

/**
 * The listing a number-coded row names, as its code and venue, or null: for a ticker of letters, a venue that does not
 * list by number, and a row whose symbol and saved venue disagree. The one rule for which rows a list shows a name beside.
 */
export function numberCodedListing(ticker: string, exchange: string): string | null {
  if (typeof ticker !== "string" || typeof exchange !== "string") return null;
  const parsed = parsePublicTickerKey(ticker);
  if (!/^\d/.test(parsed.symbol)) return null;
  const suffix = listingSuffixVenue(parsed.symbol) ?? listingSuffixVenue(parsed.symbol, parsed.exchange || exchange);
  const venues = [codeSpace(parsed.exchange), codeSpace(exchange), codeSpace(suffix?.exchange)].filter(Boolean);
  const venue = venues[0];
  if (!venue || venues.some((value) => value !== venue)) return null;
  const symbol = suffix?.symbol ?? parsed.symbol;
  if (!NUMBER_CODES[venue]?.test(symbol)) return null;
  const code = venue === "HKEX" ? hongKongWorkingCode(symbol) : symbol;
  return code ? `${code}:${venue}` : null;
}

/** The number-coded listings the Chinese name directories cover, by the same key. */
export function collectionListingKey(ticker: string, exchange: string) {
  const key = numberCodedListing(ticker, exchange);
  return key && /:(?:HKEX|SSE|SZSE)$/.test(key) ? key : null;
}

// Route to a chunk by code range, then require an exact listing in that directory.
function directory(key: string): Directory {
  return key.endsWith(":HKEX") || /^(5|15)/.test(key) ? "exchange" : "shares";
}

async function buildIndex(kind: Directory) {
  const source: { names: SnapshotListing[]; simplified?: Record<string, string> } = kind === "exchange"
    ? await readExchangeNames()
    : (await import("./search/mainland-names.chunk.js")).directory;
  const simplified = source.simplified ?? {};
  const index = new Map<string, Entry>();
  for (const row of source.names) {
    const name = row.alias || row.name;
    if (!/\p{Script=Han}/u.test(name)) continue;
    index.set(row.code + ":" + row.exchange, {
      name, currency: row.currency, type: row.type,
      simplified: row.exchange === "HKEX" ? Array.from(name.normalize("NFKC"), char => simplified[char] ?? char).join("") : name,
    });
  }
  return index;
}

function load(kind: Directory) {
  let pending = indexes.get(kind);
  if (!pending) {
    pending = buildIndex(kind).catch((error) => {
      indexes.delete(kind);
      logFailure("collection-names", "Could not load exchange names")(error);
      return new Map<string, Entry>();
    });
    indexes.set(kind, pending);
  }
  return pending;
}

function compatible(row: Entry, currency?: string, type?: string) {
  if (currency && typeof currency !== "string") return false;
  if (currency?.trim() && currency.trim().toUpperCase() !== row.currency) return false;
  if (!type) return true;
  if (typeof type !== "string") return false;
  return row.type === "ETF" ? /^ETF$/i.test(type) : /^(STK|STOCK|EQUITY|COMMON STOCK)$/i.test(type);
}

/** Whether a Hong Kong row's saved ISIN is the one its code's two counters share. */
export function sharesPairIsin(key: string, isin?: string) {
  if (!isin || !key.endsWith(":HKEX")) return true;
  const code = key.split(":")[0];
  const pair = pairs.pairs.find(([hkd, rmb]) => code === hkd || code === rmb);
  return !pair || pair[2] === isin;
}

const sameCurrency = (saved: unknown, quoted: unknown) => typeof saved !== "string" || typeof quoted !== "string"
  || !saved.trim() || !quoted.trim() || saved.trim().toUpperCase() === quoted.trim().toUpperCase();

export function nameDirectories(tickers: readonly TickerRecord[]) {
  const needed = new Set<Directory>();
  for (const { metadata } of tickers) {
    if (metadata.broker_contracts?.length) continue;
    const key = collectionListingKey(metadata.ticker, metadata.exchange);
    if (key) needed.add(directory(key));
  }
  return { shares: needed.has("shares"), exchange: needed.has("exchange") };
}

/** Whether a saved row is the listing `key` names. A bare symbol names no venue, so the row's own quote has to confirm it. */
export function savedListingConfirmed(key: string, { metadata }: TickerRecord, quote?: Quote | null): boolean {
  const saved = canonicalTickerKey(metadata.ticker, metadata.exchange);
  if (saved === key) return true;
  if (parsePublicTickerKey(key).exchange || parsePublicTickerKey(saved).symbol !== key || !quote) return false;
  const listing = collectionListingKey(metadata.ticker, metadata.exchange);
  return !!listing && listing === collectionListingKey(quote.symbol, quote.listingExchangeName || quote.exchangeName || "");
}

export async function collectionNames(language: string, shares: boolean, exchange: boolean) {
  if (language !== "zh-CN" && language !== "zh-TW") return undefined;
  const [stocks, listings] = await Promise.all([shares && load("shares"), exchange && load("exchange")]);
  const find = (key: string | null) => key ? (directory(key) === "shares" ? stocks : listings) || undefined : undefined;
  const resolve = ({ metadata }: TickerRecord, quote?: Quote | null) => {
    const key = collectionListingKey(metadata.ticker, metadata.exchange);
    if (!key || metadata.broker_contracts?.length) return;
    const row = find(key)?.get(key);
    if (!row || !compatible(row, metadata.currency, metadata.assetCategory)) return;
    if (!sharesPairIsin(key, metadata.isin)) return;
    if (quote) {
      const venue = quote.listingExchangeName || quote.exchangeName || key.split(":")[1]!;
      if (collectionListingKey(quote.symbol, venue) !== key) return;
      // Some feeds use EQUITY for an ETF between full quotes. Only trust that
      // broader label when the saved listing and the exchange both say ETF.
      const genericEquity = row.type === "ETF" && metadata.assetCategory?.toUpperCase() === "ETF"
        && quote.instrumentType === "EQUITY";
      if (!compatible(row, quote.currency, genericEquity ? undefined : quote.instrumentType)) return;
    }
    return language === "zh-CN" ? row.simplified : row.name;
  };
  return Object.assign(resolve, {
    /** Whether the directory has this code, even where the row or its quote says it is another listing. */
    lists({ metadata }: TickerRecord) {
      const key = collectionListingKey(metadata.ticker, metadata.exchange);
      return !!key && !!find(key)?.has(key);
    },
  });
}

type NameDirectory = NonNullable<Awaited<ReturnType<typeof collectionNames>>>;

/**
 * The name a list shows with a number-coded row, in any language: in Chinese the directory's own, else the listing's name
 * without its legal form. Undefined where the row or its quote may be another listing, and while a Chinese list's
 * directory is still loading (`names` absent).
 */
export function numberCodedName(ticker: TickerRecord, quote: Quote | null | undefined, language: string, names?: NameDirectory): string | undefined {
  const { metadata } = ticker;
  const key = numberCodedListing(metadata.ticker, metadata.exchange);
  if (!key || metadata.broker_contracts?.length) return;
  if (language.startsWith("zh-") && collectionListingKey(metadata.ticker, metadata.exchange)) {
    const verified = names?.(ticker, quote);
    if (verified || !names || names.lists(ticker)) return verified;
  }
  const venue = key.slice(key.indexOf(":") + 1);
  if (!sharesPairIsin(key, metadata.isin)) return;
  if (quote && (numberCodedListing(quote.symbol, quote.listingExchangeName || quote.exchangeName || venue) !== key
    || !sameCurrency(metadata.currency, quote.currency))) return;
  const name = currentListingName(ticker, quote) ?? quote?.name?.trim();
  // A row saved before its name was known can hold its own code there, as another source spells it (0700.HK).
  if (!name || numberCodedListing(name, venue) === key) return;
  // "Hyundai Mobis Co.,Ltd" runs its legal form together.
  return shortCompanyName(name.replace(/,(?=\p{L})/gu, ", "));
}
