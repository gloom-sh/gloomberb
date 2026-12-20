import type { Quote } from "../types/financials";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { resolveCurrencyUnit } from "../utils/currency-units";
import { normalizedResearchAlias, resolveCollectionTicker, tickerListingKey } from "../components/command-bar/workflow/collection-ticker";
import { conflictingIsins, matchesListingChoice, savedChoice, type QuickAddListing } from "./collection-listings";
import { hydrateTickerMetadata } from "./metadata";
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

/** Serializable listing evidence for the storage transaction, including over desktop RPC. */
interface ListingTarget {
  collectionId: string;
  choice: QuickAddListing;
  quote: Pick<Quote, "currency" | "instrumentType">;
}

export interface ListingCreation extends ListingTarget {
  createOnly: "portfolio" | "watchlist";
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

/** Only this collection may change. The snapshot and evidence travel together over desktop RPC. */
export interface ListingEdit extends ListingTarget {
  kind: ListingCreation["createOnly"];
  base: TickerRecord;
}

export function listingEdit(
  verified: Pick<ListingTarget, "choice" | "quote">, kind: ListingEdit["kind"],
  collectionId: string, base: TickerRecord,
): ListingEdit {
  const { choice, quote } = verified;
  return { kind, collectionId, base, choice, quote: { currency: quote.currency, instrumentType: quote.instrumentType } };
}

/** A caller with only a verified row must still identify one unambiguous collection change. */
function snapshotEdit(base: TickerRecord, proposed: TickerRecord): ListingEdit | null {
  const { metadata } = base;
  const key = tickerListingKey(base);
  if (!key) return null;
  const watchlists = proposed.metadata.watchlists.filter(id => !metadata.watchlists.includes(id));
  const portfolios = new Set(proposed.metadata.portfolios.filter(id => !metadata.portfolios.includes(id)));
  for (const portfolio of new Set(proposed.metadata.positions.map(lot => lot.portfolio))) {
    if (JSON.stringify(targetLots(proposed, portfolio)) !== JSON.stringify(targetLots(base, portfolio))) {
      portfolios.add(portfolio);
    }
  }
  if (watchlists.length + portfolios.size !== 1) return null;
  const { currency, assetCategory: type, isin, ticker: savedSymbol, name } = metadata;
  return {
    base, kind: watchlists.length ? "watchlist" : "portfolio", collectionId: watchlists[0] ?? [...portfolios][0]!,
    choice: { key, name, savedSymbol, verify: { currency, type, isin } },
    quote: { currency, instrumentType: type },
  };
}

function targetLots(row: TickerRecord, portfolio: string) {
  return row.metadata.positions.filter(lot => lot.portfolio === portfolio);
}

/** Resolve from durable rows under the writer lock. Copy only the confirmed target onto the latest row. */
export function resolveListingEdit(
  stored: Record<string, TickerMetadata>, proposed: TickerRecord, expected: ListingEdit | TickerRecord,
): TickerMetadata | null {
  const edit = "base" in expected ? expected : snapshotEdit(expected, proposed);
  if (!edit) return null;
  const { base, kind, collectionId, choice, quote } = edit;
  const symbol = base.metadata.ticker;
  const raw = stored[symbol];
  if (!raw || !collectionId || choice.savedSymbol !== symbol || proposed.metadata.ticker !== symbol) return null;
  try {
    const rows = new Map(Object.entries(stored).map(([key, metadata]) =>
      [key, { metadata: hydrateTickerMetadata(metadata as unknown as Record<string, unknown>) }]));
    const current = rows.get(symbol)!;
    if (current.metadata.ticker !== symbol
      || (base.metadata.isin?.trim() && !current.metadata.isin?.trim())
      || savedChoice(choice, rows, kind, collectionId, quote, choice.verify?.companyId) !== current
      || !matchesListingChoice(current, choice) || !sameListingIdentity(base, current)
      || !sameListingIdentity(base, proposed)) return null;

    const field = kind === "portfolio" ? "portfolios" : "watchlists";
    const member = current.metadata[field].includes(collectionId);
    if (member !== base.metadata[field].includes(collectionId) || !proposed.metadata[field].includes(collectionId)) return null;
    const updated = member ? { ...raw } : { ...raw, [field]: [...current.metadata[field], collectionId] };
    if (kind === "portfolio") {
      const original = JSON.stringify(targetLots(base, collectionId));
      // Compare whole lots, including IDs when present. A profile array merge can
      // otherwise silently accept a replacement or discard unrelated holdings.
      if (JSON.stringify(targetLots(current, collectionId)) !== original) return null;
      const next = targetLots(proposed, collectionId);
      if (JSON.stringify(next) !== original) {
        if (next.length !== 1) return null;
        updated.positions = [...(raw.positions ?? []).filter(lot => lot.portfolio !== collectionId), ...next];
      }
    }
    return updated;
  } catch {
    // Invalid records and ambiguous aliases cannot establish the verified owner.
    return null;
  }
}
