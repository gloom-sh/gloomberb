import { isQuoteStaleForCurrentSession } from "../market-data/quotes/freshness";
import { resolveTickerSearch, upsertTickerFromSearchResult } from "../tickers/search";
import { listingChoices, readListingQuote, retainListingIsin, savedChoice, verifiedListing, type QuickAddListing } from "../tickers/collection-listings";
import { readListingNames } from "../tickers/search/listing-names";
import { equityListingKey } from "../tickers/search/mainland-names";
import { parseExplicitVenueQuery } from "../tickers/search/ranking";
import type { DataProvider } from "../types/data-provider";
import type { TickerRecord } from "../types/ticker";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { foldTypedText } from "../utils/typed-text";
import { StagedTickerRepository, type TickerSource } from "./staged-tickers";

export function isListingName(input: string) {
  return /\p{Script=Han}|ETF/iu.test(foldTypedText(input));
}

/** Only exchange names and ETF phrases. Plain codes and other company names keep their usual resolver. */
export async function namedListings(input: string, tickers: Map<string, TickerRecord>, provider: DataProvider, exchange?: string) {
  const raw = foldTypedText(input).trim();
  const explicit = parseExplicitVenueQuery(raw);
  const base = explicit?.baseQuery ?? raw;
  const suffix = /\.(HK|SS|SH|SZ)$/i.exec(base);
  const text = suffix ? base.slice(0, -suffix[0].length) : base;
  if (!isListingName(text)) return null;
  // A second, conflicting qualifier must not fall back to a provider alias.
  const unqualified = text.split(":", 1)[0]!.trim();
  const matches = await readListingNames(unqualified, { required: true });
  if (!matches) return null;
  if (text.includes(":")) throw new Error("Invalid listing exchange");

  const venues = new Set<string>();
  if (exchange) venues.add(canonicalExchange(exchange));
  if (explicit) venues.add(explicit.exactVenue ?? explicit.typedCode);
  if (suffix) {
    const code = suffix[1]!.toUpperCase();
    venues.add(code === "HK" ? "HKEX" : code === "SZ" ? "SZSE" : "SSE");
  }
  const venue = [...venues][0];
  if (venues.size > 1 || (venue && !["HKEX", "SSE", "SZSE"].includes(venue))) throw new Error("Conflicting listing exchange");
  const query = venue ? text + ":" + venue : text;
  const scoped = venue ? await readListingNames(query, { required: true }) : matches;
  if (!scoped?.listings.length) throw new Error("No listing on the requested exchange");
  const choices = await listingChoices(query, tickers, provider, scoped);
  if (!choices?.length) throw new Error("No matching listing");
  return { choices, exact: scoped.exact && scoped.listings.length === 1 && choices.length === 1 };
}

/** Verification reads do not replace the live rows on which ordinary edits are based. */
export async function listingSnapshot(store: TickerSource, symbol: string, source?: string) {
  // Snapshot mode waits for both repository promises and queued commits.
  // The cleanup wait alone accepts failed writes and has no deadline.
  const rows = await store.loadAllTickers("snapshot", source ? [symbol, source] : [symbol]);
  return new Map(rows.map(ticker => [ticker.metadata.ticker, ticker]));
}

/** Re-resolve the selected key without saved aliases. Never publish a tentative row. */
export async function verifiedAddWithChoice(
  choice: QuickAddListing, store: TickerSource, provider: DataProvider,
  kind: "watchlist" | "portfolio", collectionId: string,
) {
  const { symbol, exchange } = parsePublicTickerKey(choice.key);
  if (!exchange) return null;
  const found = await resolveTickerSearch({ query: choice.key, activeTicker: null, tickers: new Map(), dataProvider: provider });
  if (found?.kind !== "provider") return null;
  const quote = await readListingQuote(provider, symbol, exchange);
  if (!quote || isQuoteStaleForCurrentSession(quote) || !verifiedListing(choice, found, quote)) return null;
  const tickers = await listingSnapshot(store, choice.key, choice.savedSymbol);
  const saved = savedChoice(choice, tickers, kind, collectionId, quote, found.result.companyId);
  // A local directory choice may only learn the issuer here. Retain it
  // through the picker or position form for the confirmation lookup.
  const companyId = found.result.companyId;
  const verifiedChoice = companyId ? { ...choice, verify: { ...choice.verify, companyId } } : choice;
  if (choice.savedSymbol && choice.savedSymbol !== saved?.metadata.ticker) return null;
  if (saved) {
    const confirmed = retainListingIsin(verifiedChoice, saved);
    return { ticker: saved, quote, searchName: found.result.name, choice: { ...confirmed, savedSymbol: saved.metadata.ticker } };
  }
  // Staging also probes bare and venue-qualified keys. Keep those reads on the same snapshot.
  const staged = new StagedTickerRepository(store, tickers);
  const { ticker, created } = await upsertTickerFromSearchResult(staged, {
    ...found.result, currency: quote.currency, exchange,
  });
  if (!created || equityListingKey(ticker.metadata.ticker, ticker.metadata.exchange) !== choice.key) return null;
  return { ticker, quote, choice: verifiedChoice };
}

export async function verifiedAdd(...args: Parameters<typeof verifiedAddWithChoice>) {
  return (await verifiedAddWithChoice(...args))?.ticker ?? null;
}
