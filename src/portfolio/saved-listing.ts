import { hongKongWorkingCode, listingSuffixExchange } from "../sources/listing-symbols";
import { classifyInstrumentType } from "../tickers/instrument-kind";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";

function market(value?: string): string {
  const venue = canonicalExchange(value);
  if (venue === "HK") return "HKEX";
  if (venue === "SHG" || venue === "SS" || venue === "SH") return "SSE";
  if (venue === "SZ") return "SZSE";
  if (venue === "SMART" || venue === "AUTO" || venue === "BEST") return "";
  return venue;
}

/** A comparison key only. Keep the stored spelling, including the original lot and group keys. */
export function savedListingIdentity(metadata: TickerMetadata) {
  const parsed = parsePublicTickerKey(metadata.ticker);
  const match = /^(?:(SH|SZ)\.?)?(\d{1,6})(?:\.(HK|SS|SH|SZ))?$/.exec(parsed.symbol);
  if (!match) return null;
  const [, prefix, digits = "", suffix] = match;
  const venues = [
    market(prefix), market(listingSuffixExchange(parsed.symbol) ?? suffix),
    market(parsed.exchange), market(metadata.exchange),
  ].filter(Boolean);
  const venue = venues[0];
  if (venue !== "HKEX" && venue !== "SSE" && venue !== "SZSE") return null;
  const code = venue === "HKEX" ? hongKongWorkingCode(digits) : digits;
  if (!code || (venue !== "HKEX" && digits.length !== 6)) return null;
  const kind = classifyInstrumentType(metadata.assetCategory);
  const currency = metadata.currency?.trim().toUpperCase();
  const conflict = venues.some((other) => other !== venue) || !currency
    || (!!metadata.assetCategory?.trim() && kind !== "equity" && kind !== "fund");
  return { key: code + ":" + venue, currency, kind, conflict };
}

/** Inspect the whole group before moving any member, so input order cannot decide ownership. */
export function savedListingGroups(tickers: readonly TickerRecord[]) {
  const groups = new Map<string, TickerMetadata[]>();
  for (const { metadata } of tickers) {
    const identity = savedListingIdentity(metadata);
    if (!identity) continue;
    const rows = groups.get(identity.key) ?? [];
    rows.push(metadata);
    groups.set(identity.key, rows);
  }
  return groups;
}

export function conflictingListingRows(rows: readonly TickerMetadata[]): boolean {
  const currencies = new Set<string>();
  const kinds = new Set<string>();
  const isins = new Set<string>();
  const names = new Set<string>();
  for (const row of rows) {
    const identity = savedListingIdentity(row);
    if (!identity || identity.conflict) return true;
    currencies.add(identity.currency);
    if (identity.kind) kinds.add(identity.kind);
    if (row.isin?.trim()) isins.add(row.isin.trim().toUpperCase());
    const display = row.custom?.collectionDisplayName;
    if (display && typeof display === "object" && "key" in display && "name" in display) {
      if (display.key !== identity.key) return true;
      if (typeof display.name === "string") names.add(display.name.trim());
    }
  }
  return currencies.size > 1 || kinds.size > 1 || isins.size > 1 || names.size > 1;
}
