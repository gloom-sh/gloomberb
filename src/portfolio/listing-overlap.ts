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
function canReplay(source: TickerMetadata, destination: TickerMetadata): boolean {
  const receipts = destination.mergedLots?.[source.ticker];
  if (!receipts?.length || savedListingIdentity(source)?.conflict || savedListingIdentity(destination)?.conflict) return false;
  if (!tickerHasListingSuffix(parsePublicTickerKey(source.ticker).symbol)
    || parsePublicTickerKey(source.ticker).symbol.split(".")[0] !== parsePublicTickerKey(destination.ticker).symbol
    || source.broker_contracts?.length || destination.broker_contracts?.length
    || [...source.positions, ...destination.positions].some((lot) => lot.broker !== "manual")) return false;

  // A legacy device can buy more after migration. Match every receipt
  // against both live rows, one for one, before accepting extra lots.
  const sourceLots = [...source.positions];
  const destinationLots = [...destination.positions];
  for (const receipt of receipts) {
    for (const lots of [sourceLots, destinationLots]) {
      const index = lots.findIndex((lot) => lotFingerprint(lot) === receipt);
      if (index < 0) return false;
      lots.splice(index, 1);
    }
  }
  return !sourceLots.some((lot) => destinationLots.some((other) => purchase(lot) === purchase(other)));
}

/** Compare manual purchases even when the same ticker also belongs to a broker.
 * A changed rate is not proof of a separate purchase. */
export function checkListingOverlap(
  previous: ReadonlyMap<string, TickerRecord>,
  incoming: readonly TickerRecord[],
  phase: "before" | "after",
  resolve?: (left: TickerMetadata, right: TickerMetadata) => void,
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
          if (resolve) resolve(a, b);
          else throw new Error(`Review ${a.ticker} and ${b.ticker} on the sending device before syncing. Their purchase lots overlap.`);
        }
      }
    }
  }
}
