import { hongKongWorkingCode, listingSuffixVenue } from "../sources/listing-symbols";
import type { Quote } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import { canonicalTickerKey, parsePublicTickerKey } from "../utils/exchanges";
import { logFailure } from "../utils/log-failure";
import { portfolioVenue } from "../utils/portfolio-venue";
import { readExchangeNames } from "./search/mainland-names";
import type { SnapshotListing } from "./search/name-snapshot";
import pairs from "./search/hk-counter-pairs.json";

type Directory = "shares" | "exchange";
type Entry = Pick<SnapshotListing, "name" | "currency" | "type"> & { simplified: string };
const indexes = new Map<Directory, Promise<Map<string, Entry>>>();

/** Exact directory key, including a known venue, only when the symbol and metadata agree. */
export function collectionListingKey(ticker: string, exchange: string) {
  if (typeof ticker !== "string" || typeof exchange !== "string") return null;
  const parsed = parsePublicTickerKey(ticker);
  const suffix = listingSuffixVenue(parsed.symbol);
  const venues = [portfolioVenue(parsed.exchange), portfolioVenue(exchange), suffix?.exchange].filter(Boolean);
  const venue = venues[0];
  if (!venue || venues.some((value) => value !== venue)) return null;
  const symbol = suffix?.symbol ?? parsed.symbol;
  if (venue === "HKEX") {
    const code = hongKongWorkingCode(symbol);
    return code ? code + ":HKEX" : null;
  }
  return (venue === "SSE" || venue === "SZSE") && /^\d{6}$/.test(symbol) ? symbol + ":" + venue : null;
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
  return ({ metadata }: TickerRecord, quote?: Quote | null) => {
    const key = collectionListingKey(metadata.ticker, metadata.exchange);
    if (!key || metadata.broker_contracts?.length) return;
    const index = directory(key) === "shares" ? stocks : listings;
    const row = index && index.get(key);
    if (!row || !compatible(row, metadata.currency, metadata.assetCategory)) return;
    if (metadata.isin && key.endsWith(":HKEX")) {
      const code = key.split(":")[0];
      const pair = pairs.pairs.find(([hkd, rmb]) => code === hkd || code === rmb);
      if (pair && pair[2] !== metadata.isin) return;
    }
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
}
