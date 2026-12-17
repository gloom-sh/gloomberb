import type { TickerMetadata } from "../types/ticker";
import { savedListingIdentity } from "./listing-groups";

export function conflictingListingRows(rows: readonly TickerMetadata[], aliasWithNameHistory?: string): boolean {
  const currencies = new Set<string>();
  const kinds = new Set<string>();
  const isins = new Set<string>();
  const names = new Set<string>();
  for (const row of rows) {
    const identity = savedListingIdentity(row);
    if (!identity || identity.conflict) return true;
    if (identity.currency) currencies.add(identity.currency);
    if (identity.kind) kinds.add(identity.kind);
    if (row.isin?.trim()) isins.add(row.isin.trim().toUpperCase());
    const display = row.custom?.collectionDisplayName;
    if (display && typeof display === "object" && "key" in display && "name" in display) {
      if (display.key !== identity.key) return true;
      if (row.ticker !== aliasWithNameHistory && typeof display.name === "string") names.add(display.name.trim());
    }
  }
  return currencies.size > 1 || kinds.size > 1 || isins.size > 1 || names.size > 1;
}
