import { parsePublicTickerKey } from "../utils/exchanges";
import { tickerHasListingSuffix } from "../sources/listing-symbols";
import type { TickerMetadata, TickerPosition, TickerRecord } from "../types/ticker";
import { savedListingGroups, savedListingIdentity } from "./listing-groups";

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

function purchase(lot: TickerPosition): string {
  return lotFingerprint({ ...lot, costFxRate: undefined, costFxCurrency: undefined });
}

/** Only a migration that can consume the receipt may count an overlap once. */
export function canReplay(source: TickerMetadata, destination: TickerMetadata): boolean {
  const receipts = destination.mergedLots?.[source.ticker];
  if (!receipts?.length || savedListingIdentity(source)?.conflict || savedListingIdentity(destination)?.conflict) return false;
  if (!tickerHasListingSuffix(parsePublicTickerKey(source.ticker).symbol)
    || parsePublicTickerKey(source.ticker).symbol.split(".")[0] !== parsePublicTickerKey(destination.ticker).symbol
    || source.broker_contracts?.length || destination.broker_contracts?.length
    || [...source.positions, ...destination.positions].some((lot) => lot.broker !== "manual")) return false;

  // An older snapshot may repeat only a subset. Consume each copy once
  // against the live destination. New purchases are safe only when every
  // receipt is accounted for and the extra lots do not overlap.
  const remaining = [...receipts];
  const destinationLots = [...destination.positions];
  const additions: TickerPosition[] = [];
  for (const lot of source.positions) {
    const key = lotFingerprint(lot);
    const receipt = remaining.indexOf(key);
    if (receipt < 0) {
      additions.push(lot);
      continue;
    }
    const match = destinationLots.findIndex((other) => lotFingerprint(other) === key);
    if (match < 0) return false;
    remaining.splice(receipt, 1);
    destinationLots.splice(match, 1);
  }
  return !additions.length || (!remaining.length
    && !additions.some((lot) => destinationLots.some((other) => purchase(lot) === purchase(other))));
}

/** Compare manual purchases even when the same ticker also belongs to a broker.
 * A changed rate is not proof of a separate purchase. */
export function checkListingOverlap(
  previous: ReadonlyMap<string, TickerRecord>,
  incoming: readonly TickerRecord[],
  phase: "before" | "after",
): void {
  const manual = (row?: TickerMetadata) => row?.positions.filter((lot) => lot.broker === "manual") ?? [];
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
