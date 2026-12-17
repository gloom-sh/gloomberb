import { readNearMissListing } from "./terminal-codes";
import { getLanguage } from "../i18n";
import { hongKongWorkingCode, listingSuffixExchange, resolvedListingKey } from "../sources/listing-symbols";
import type { Quote } from "../types/financials";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { logFailure } from "../utils/log-failure";
import { classifyInstrumentType } from "./instrument-kind";
import { currentListingName } from "./listing-name";
import type { SnapshotListing } from "./search/name-snapshot";

type LocalName = NonNullable<TickerMetadata["chineseName"]>;

function listingKey(symbol: string, exchange: string): string {
  const parsed = parsePublicTickerKey(symbol);
  const mainland = /^(?:\d{6}\.SH|(?:SH|SZ)\.?\d{6})$/.test(parsed.symbol) ? readNearMissListing(parsed.symbol) : null;
  const code = mainland?.symbol ?? parsed.symbol;
  const venue = parsed.exchange || canonicalExchange(exchange) || listingSuffixExchange(code);
  if (venue === "HKEX") {
    const hk = hongKongWorkingCode(code.replace(/\.HK$/, ""));
    if (hk) return hk + ":HKEX";
  }
  return resolvedListingKey(code, venue);
}

function directoryKey(row: TickerMetadata): string | null {
  const key = listingKey(row.ticker, canonicalExchange(row.exchange) === "SMART" ? "" : row.exchange);
  if (!/^(?:\d{4,5}:HKEX|\d{6}:(SSE|SZSE))$/.test(key)) return null;
  const venue = canonicalExchange(row.exchange);
  return venue && venue !== "SMART" && !key.endsWith(":" + venue) ? null : key;
}

const names = new Map<string, LocalName>();
const loads = new Map<string, Promise<void>>();

function index(listings: readonly SnapshotListing[], simplified?: Record<string, string>) {
  for (const row of listings) {
    const name = row.alias || row.name;
    if (!/\p{Script=Han}/u.test(name)) continue;
    const key = row.code + ":" + row.exchange;
    const cn = row.exchange === "HKEX" && simplified
      ? Array.from(name.normalize("NFKC"), char => simplified[char] ?? char).join("")
      : name;
    names.set(key, { key, name, cn, currency: row.currency, type: row.type });
  }
}

function loadDirectory(kind: "shares" | "exchange"): Promise<void> {
  const pending = loads.get(kind);
  if (pending) return pending;
  const task = (kind === "shares"
    ? import("./search/mainland-names.chunk.js").then(({ directory }) => index(directory.names))
    : import("./search/exchange-names.chunk.js").then(({ directory }) => index(directory.names, directory.simplified))
  ).catch(error => {
    loads.delete(kind);
    logFailure("collection-names", "Could not read local listing names")(error);
  });
  loads.set(kind, task);
  return task;
}

/** An old membership can be displayed from the bundled directory before its next save. */
export async function loadCollectionNames(tickers: readonly TickerRecord[]): Promise<void> {
  const needed = new Set<Promise<void>>();
  for (const { metadata } of tickers) {
    const key = directoryKey(metadata);
    if (key) needed.add(loadDirectory(key.endsWith(":HKEX") || /^(?:5|15[89])/.test(key) ? "exchange" : "shares"));
  }
  await Promise.all(needed);
}

function verifiedName(metadata: TickerMetadata): LocalName | undefined {
  const key = directoryKey(metadata);
  if (!key) return undefined;
  const row = names.get(key) ?? metadata.chineseName;
  if (!row || row.key !== key || (metadata.currency && metadata.currency !== row.currency)) return undefined;
  const kind = classifyInstrumentType(metadata.assetCategory);
  if (metadata.assetCategory && kind !== (row.type === "ETF" ? "fund" : "equity")) return undefined;
  return row;
}

/** Cache a listing-bound copy on regular writes. Never overwrite the provider name or sync derived data. */
export async function withCollectionName(metadata: TickerMetadata): Promise<TickerMetadata> {
  if (!metadata.watchlists?.length && !metadata.portfolios?.length) return metadata;
  if (!directoryKey(metadata)) return metadata;
  await loadCollectionNames([{ metadata }]);
  const chineseName = verifiedName(metadata);
  return chineseName ? { ...metadata, chineseName } : metadata;
}

export function customListingName(metadata: TickerMetadata): string | undefined {
  const value = metadata.custom?.collectionDisplayName;
  if (!value || typeof value !== "object" || !("key" in value) || !("name" in value)
    || typeof value.name !== "string" || typeof value.key !== "string") return undefined;
  if (value.key !== listingKey(metadata.ticker, metadata.exchange)) {
    if (canonicalExchange(metadata.exchange) !== "SMART" || metadata.broker_contracts?.length
      || value.key !== directoryKey(metadata)) return undefined;
  }
  return value.name.trim() || undefined;
}

export function withCustomListingName(ticker: TickerRecord, name: string): TickerRecord {
  const { metadata } = ticker;
  const custom = { ...metadata.custom };
  if (name.trim()) custom.collectionDisplayName = { key: listingKey(metadata.ticker, metadata.exchange), name: name.trim() };
  else delete custom.collectionDisplayName;
  return { ...ticker, metadata: { ...metadata, custom } };
}

export function matchesCollectionQuote(metadata: TickerMetadata, quote: Quote): boolean {
  const key = directoryKey(metadata);
  if (!key) return true;
  const venue = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  return !!quote.symbol && (!venue || key.endsWith(":" + venue))
    && listingKey(quote.symbol, venue || metadata.exchange) === key
    && (!quote.currency || !metadata.currency || quote.currency === metadata.currency);
}

export function hasCollectionName({ metadata }: TickerRecord): boolean {
  return !!customListingName(metadata) || (getLanguage().startsWith("zh-") && !!verifiedName(metadata));
}

export function collectionListingName(ticker: TickerRecord, quote?: Quote | null, language = getLanguage()): string | null {
  const { metadata } = ticker;
  const custom = customListingName(metadata);
  if (custom) return custom;
  const ownQuote = quote && matchesCollectionQuote(metadata, quote) ? quote : null;
  const current = currentListingName(ticker, ownQuote);
  // A verified rename takes precedence over a snapshot from an earlier release.
  if (ownQuote?.name?.trim() === current && (current !== metadata.name?.trim() || /\p{Script=Han}/u.test(current))) return current;
  if (language === "zh-CN" || language === "zh-TW") {
    const local = verifiedName(metadata);
    if (local) return language === "zh-CN" ? local.cn : local.name;
  }
  return current;
}
