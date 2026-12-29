import type { Quote } from "../types/financials";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import type { AppConfig } from "../types/config";
import { adoptFirstPositionCurrency, hasOpenPortfolioPositions, isManualPortfolio } from "../portfolio/mutations";
import { resolvePortfolioTotalsCurrency } from "../portfolio/totals-currency";
import { resolveCurrencyUnit } from "../utils/currency-units";
import { tickerListingKey } from "./listing-identity";
import { conflictingIsins, matchesListingChoice, savedChoice, type QuickAddListing } from "./collection-listings";
import { hydrateTickerMetadata } from "./metadata";
import { equityListingKey } from "./search/mainland-names";
import { classifyInstrumentKind } from "./search/ranking";

function normalizedTickerListingKey(ticker: TickerRecord): string {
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
  valuation?: { currency: string; portfolioCurrency: string; firstPosition: boolean };
  choice: QuickAddListing;
  quote: Pick<Quote, "currency" | "instrumentType">;
}

export type ListingState = () => { config: AppConfig; tickers?: ReadonlyMap<string, TickerRecord> };

/** Read the current target inside the write lock, including in the desktop backend. */
export function checkListingTarget(
  expected: ListingCreation | ListingEdit, getState: ListingState, rows?: Map<string, TickerRecord>,
): void {
  const { config, tickers } = getState();
  const { collectionId, valuation } = expected;
  const kind = "createOnly" in expected ? expected.createOnly : expected.kind;
  if (kind === "watchlist") {
    if (!config.watchlists.some(list => list.id === collectionId && !list.teamId)) {
      throw new Error("Choose a manual watchlist.");
    }
    return;
  }
  const portfolio = config.portfolios.find(p => p.id === collectionId);
  if (!portfolio || !isManualPortfolio(portfolio)) throw new Error("Choose a manual portfolio.");
  if (!valuation) return;
  const first = valuation.firstPosition
    && !(rows && hasOpenPortfolioPositions(collectionId, rows.values()))
    && !(tickers && hasOpenPortfolioPositions(collectionId, tickers.values()));
  const adopted = first && adoptFirstPositionCurrency(config, collectionId, valuation.currency);
  const target = adopted ? adopted.portfolios.find(p => p.id === collectionId) : portfolio;
  if (resolvePortfolioTotalsCurrency(target, config.baseCurrency) !== valuation.portfolioCurrency) {
    throw new Error("Portfolio currency changed. Reopen the position to confirm Cost FX.");
  }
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
    if (!choice.savedSymbol && !savedChoice(choice, rows, kind, collectionId, quote, choice.verify?.companyId)) {
      return opened;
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

/** A listing can belong to a portfolio even before its first lot is recorded. */
export function samePortfolioHolding(base: TickerRecord, current: TickerRecord, portfolioId: string): boolean {
  return base.metadata.portfolios.includes(portfolioId) === current.metadata.portfolios.includes(portfolioId)
    && lotSignature(base, portfolioId) === lotSignature(current, portfolioId);
}

function targetLots(row: TickerRecord, portfolio: string) {
  return row.metadata.positions.filter(lot => lot.portfolio === portfolio);
}

// A form, SQLite and desktop RPC can each supply the same lot in a different
// field order. Hydrate both sides before comparing the complete set of lots.
function lotSignature(row: TickerRecord, portfolio: string): string {
  const lots = targetLots(row, portfolio);
  const { positions } = hydrateTickerMetadata({ positions: lots });
  return JSON.stringify(positions.map((lot, index) => {
    const ids = lots[index] as unknown as Record<string, unknown>;
    return JSON.stringify([ids.id, ids.instanceId, ids.lotId, lot]);
  }).sort());
}

/** Resolve from durable rows under the writer lock. Copy only the confirmed target onto the latest row. */
export function resolveListingEdit(
  stored: { rows: Map<string, TickerRecord>; raw: Map<string, TickerMetadata> },
  proposed: TickerRecord, edit: ListingEdit,
): TickerMetadata | null {
  const { base, kind, collectionId } = edit;
  const symbol = base.metadata.ticker;
  const raw = stored.raw.get(symbol);
  if (!raw || !collectionId || proposed.metadata.ticker !== symbol) return null;
  try {
    const { rows } = stored;
    const current = rows.get(symbol)!;
    if (current.metadata.ticker !== symbol) return null;
    const { choice, quote } = edit;
    if (choice.savedSymbol !== symbol || (base.metadata.isin?.trim() && !current.metadata.isin?.trim())
      || savedChoice(choice, rows, edit.kind, collectionId, quote, choice.verify?.companyId) !== current
      || !matchesListingChoice(current, choice) || !sameListingIdentity(base, current)
      || !sameListingIdentity(base, proposed)) return null;

    const field = kind === "watchlist" ? "watchlists" : "portfolios";
    const member = current.metadata[field].includes(collectionId);
    if (member !== base.metadata[field].includes(collectionId) || !proposed.metadata[field].includes(collectionId)) return null;
    const updated = member ? { ...raw } : { ...raw, [field]: [...current.metadata[field], collectionId] };
    if (kind !== "watchlist") {
      const original = lotSignature(base, collectionId);
      // Compare whole lots, including IDs when present. A profile array merge can
      // otherwise silently accept a replacement or discard unrelated holdings.
      if (lotSignature(current, collectionId) !== original) return null;
      const next = targetLots(proposed, collectionId);
      if (lotSignature(proposed, collectionId) !== original) {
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
