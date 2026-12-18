import type { TickerMetadata, TickerPosition } from "../types/ticker";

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

/** On a first-pull retry an older client can send a stale destination
 * alongside the alias that supplied the extra purchases. Keep only lots
 * still held here, covered by receipts and repeated on that alias. */
export function replayedPurchases(
  local: TickerMetadata, pulled: TickerMetadata, alias: TickerMetadata,
): TickerPosition[] {
  const receipts = [...local.mergedLots?.[alias.ticker] ?? []];
  const omitted = [...local.positions];
  for (const lot of pulled.positions) {
    const key = lotFingerprint(lot);
    const index = omitted.findIndex((entry) => lotFingerprint(entry) === key);
    if (index < 0) return [];
    omitted.splice(index, 1);
  }
  const recovered: TickerPosition[] = [];
  for (const lot of alias.positions) {
    const key = lotFingerprint(lot);
    const receipt = receipts.indexOf(key);
    if (receipt < 0) continue;
    receipts.splice(receipt, 1);
    const index = omitted.findIndex((entry) => lotFingerprint(entry) === key);
    if (index >= 0) recovered.push(...omitted.splice(index, 1));
  }
  return recovered;
}
