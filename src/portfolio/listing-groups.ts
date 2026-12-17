import { hongKongWorkingCode, listingSuffixExchange } from "../sources/listing-symbols";
import { classifyInstrumentType } from "../tickers/instrument-kind";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { parsePublicTickerKey } from "../utils/exchanges";
import { compatibleVenues, portfolioVenue as market } from "../utils/portfolio-venue";

/** A comparison key only. Keep the stored spelling, including the original lot and group keys. */
export function savedListingIdentity(metadata: TickerMetadata) {
  const parsed = parsePublicTickerKey(metadata.ticker);
  const match = /^(?:(SH|SZ|HK)\.?)?(\d{1,6})(?:\.(HK|SS|SH|SZ))?$/.exec(parsed.symbol);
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
  const conflict = venues.some((other) => !compatibleVenues(other, venue))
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
