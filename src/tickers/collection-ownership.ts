import type { Quote } from "../types/financials";
import type { TickerRecord } from "../types/ticker";
import { resolveCurrencyUnit } from "../utils/currency-units";
import { normalizedResearchAlias, resolveCollectionTicker, tickerListingKey } from "../components/command-bar/workflow/collection-ticker";
import { conflictingIsins, matchesListingChoice, savedChoice, type QuickAddListing } from "./collection-listings";
import { equityListingKey } from "./search/mainland-names";
import { classifyInstrumentKind } from "./search/ranking";

export function normalizedTickerListingKey(ticker: TickerRecord): string {
  // Ordinary position forms can also open on a ticker without a verified venue.
  return tickerListingKey(ticker) ?? equityListingKey(ticker.metadata.ticker, ticker.metadata.exchange);
}

function normalizedTickerCurrency(ticker: TickerRecord): string {
  const unit = resolveCurrencyUnit(ticker.metadata.currency);
  return `${unit.currency}:${unit.divisor}`;
}

/** Whether two records still name the same listing, ignoring memberships, lots and other editable metadata. */
export function sameListingIdentity(left: TickerRecord, right: TickerRecord): boolean {
  if (normalizedTickerListingKey(left) !== normalizedTickerListingKey(right)) return false;
  if (normalizedTickerCurrency(left) !== normalizedTickerCurrency(right)) return false;
  if (conflictingIsins(left.metadata.isin, right.metadata.isin)) return false;
  const leftKind = classifyInstrumentKind(left.metadata.assetCategory);
  const rightKind = classifyInstrumentKind(right.metadata.assetCategory);
  return leftKind === rightKind || leftKind === "other" || rightKind === "other";
}

/** The verified identity and expected source of a new row, also sent over desktop RPC. */
export interface ListingCreation {
  createOnly: "portfolio" | "watchlist";
  collectionId: string;
  choice: QuickAddListing;
  quote: Pick<Quote, "currency" | "instrumentType">;
}

export function listingCreation(
  { choice, quote }: { choice: QuickAddListing; quote: Quote },
  kind: ListingCreation["createOnly"], collectionId: string,
): ListingCreation {
  return { createOnly: kind, collectionId, choice, quote: { currency: quote.currency, instrumentType: quote.instrumentType } };
}

/** Run the same ownership check on the form's snapshot and under the store's write lock. */
export function resolveListingCreation(
  rows: Map<string, TickerRecord>, opened: TickerRecord, expected: ListingCreation,
): TickerRecord | null {
  const { choice, quote, createOnly: kind, collectionId } = expected;
  if (rows.has(opened.metadata.ticker) || tickerListingKey(opened) !== choice.key) return null;
  try {
    const source = savedChoice(choice, rows, kind, collectionId, quote, choice.verify?.companyId);
    // A staged listing had no saved row. Only ordinary AP can have a research
    // source, which must still resolve to exactly the same free destination.
    if (!choice.savedSymbol) return source ? null : opened;
    if (kind !== "portfolio" || !source || source.metadata.ticker !== choice.savedSymbol
      || !matchesListingChoice(source, choice) || !sameListingIdentity(source, opened)) return null;
    const destination = resolveCollectionTicker(source, rows, kind, collectionId);
    if (destination.metadata.ticker === opened.metadata.ticker) return destination;
    const normalized = normalizedResearchAlias(source, rows);
    if (normalized) {
      const typed = resolveCollectionTicker(normalized, rows, kind, collectionId);
      if (typed.metadata.ticker === opened.metadata.ticker) return typed;
    }
  } catch {
    // Conflicting evidence or an ambiguous owner cannot authorize a new row.
  }
  return null;
}
