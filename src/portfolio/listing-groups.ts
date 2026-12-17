import { hongKongWorkingCode, listingSuffixExchange, tickerHasListingSuffix } from "../sources/listing-symbols";
import { classifyInstrumentType } from "../tickers/instrument-kind";
import type { TickerMetadata, TickerPosition, TickerRecord } from "../types/ticker";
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

/**
 * A lot as the fields sync keeps of it (`sanitizePosition`), so a copy that
 * went through sync, or through an older build, reads as the same lot.
 */
export function lotFingerprint(lot: TickerPosition): string {
  const costFx = lot.costFxRate != null && lot.costFxCurrency ? [lot.costFxRate, lot.costFxCurrency] : [null, null];
  return JSON.stringify([
    lot.portfolio, lot.shares, lot.avgCost ?? null, lot.currency ?? null, lot.dateAcquired ?? null, ...costFx,
    lot.broker, lot.side ?? null, lot.multiplier ?? null,
  ]);
}

/** Only a migration that can consume the receipt may count an overlap once. */
function canReplay(source: TickerMetadata, destination: TickerMetadata): boolean {
  const receipts = destination.mergedLots?.[source.ticker];
  return !!receipts?.length && tickerHasListingSuffix(parsePublicTickerKey(source.ticker).symbol)
    && !tickerHasListingSuffix(parsePublicTickerKey(destination.ticker).symbol)
    && !source.broker_contracts?.length && !destination.broker_contracts?.length
    && source.positions.every((lot) => lot.broker === "manual" && receipts.includes(lotFingerprint(lot)))
    && destination.positions.every((lot) => lot.broker === "manual");
}

/** Compare manual purchases even when the same ticker also belongs to a broker.
 * A changed rate is not proof of a separate purchase. */
export function checkListingOverlap(
  previous: ReadonlyMap<string, TickerRecord>,
  incoming: readonly TickerRecord[],
  phase: "before" | "after",
): void {
  const manual = (row?: TickerMetadata) => row?.positions.filter((lot) => lot.broker === "manual") ?? [];
  const purchase = (lot: TickerPosition) => lotFingerprint({ ...lot, costFxRate: undefined, costFxCurrency: undefined });
  for (const rows of savedListingGroups(incoming).values()) {
    if (rows.length < 2) continue;
    const holdings = rows.map((row) => {
      const before = manual(previous.get(row.ticker)?.metadata);
      const lots = manual(row);
      const unchanged = before.length === lots.length
        && before.every((lot, index) => lotFingerprint(lot) === lotFingerprint(lots[index]!));
      return { row, unchanged, keys: new Set(lots.map(purchase)) };
    }).filter(({ keys }) => keys.size);
    for (const [i, left] of holdings.entries()) {
      for (const right of holdings.slice(i + 1)) {
        if (left.unchanged && right.unchanged) continue;
        const a = left.row;
        const b = right.row;
        if (phase === "before" && (canReplay(a, b) || canReplay(b, a))) continue;
        if (a.mergedLots?.[b.ticker]?.length || b.mergedLots?.[a.ticker]?.length
          || [...left.keys].some((key) => right.keys.has(key))) {
          throw new Error(`Review ${a.ticker} and ${b.ticker} on the sending device before syncing. Their purchase lots overlap.`);
        }
      }
    }
  }
}
