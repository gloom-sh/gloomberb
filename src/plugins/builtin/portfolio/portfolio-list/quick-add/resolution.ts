import { listingChoices, localNameQuery, readListingQuote, savedChoice, verifiedListing, type QuickAddListing } from "../../../../../tickers/collection-listings";
import { logFailure } from "../../../../../utils/log-failure";
import { foldTypedText, hasNonLatinLetters } from "../../../../../utils/typed-text";
import { getSharedRegistry } from "../../../../registry";
import {
  AmbiguousContractError,
  AmbiguousTickerError,
  listingChoiceQuery,
  resolveTickerSearch,
  type ResolvedTickerSearch,
} from "../../../../../tickers/search";
import { readListingNames } from "../../../../../tickers/search/listing-names";
import { findListingOfCompanyName, isCompanyNameInput } from "../../../../../tickers/company-name-listing";
import { readExactJapaneseName, readJapaneseName, type JapaneseNameReading } from "../../../../../tickers/search/japanese-names";
import type { DataProvider } from "../../../../../types/data-provider";
import type { Quote } from "../../../../../types/financials";
import type { TickerRecord } from "../../../../../types/ticker";
import { listingAbroadVenue } from "../../../../../utils/sec";
import { canonicalExchange, parsePublicTickerKey, publicTickerKey } from "../../../../../utils/exchanges";
import { isProviderBusy } from "../../../../../sources/provider-errors";
import { addSymbolList, readPastedList, type PastedListRead } from "../../../../../components/command-bar/commands/collection-list";
import type { SymbolRow } from "../../../../../cli/symbol-rows";
import { resolveFormulaAdd, type FoundFormula } from "../../../../../portfolio/formula-rows/add";
import { formulaRefusal, watchlistFormulas } from "../../../../../portfolio/watchlist-formulas";
import type { AppConfig } from "../../../../../types/config";
import { quotedListingName } from "../../../../../tickers/listing-name";
import { savedListingKey } from "../../../../../tickers/saved-listing";
import {
  describeFormerIssuer,
  describeTickerChange,
  isUsSymbolVenue,
  quotedListing,
  startTickerChangeLookup,
  tickerChangeLine,
  type FormerIssuer,
  type TickerChange,
} from "../../../../../tickers/ticker-changes";

const QUICK_ADD_MAX_QUERY_LENGTH = 32;
/**
 * The listing syntax `quote` and `watchlist add` take: a slash writes a pair as crypto exchanges and
 * FX desks do (BTC/GBP, EUR/USD), `=X` and `=F` a pair's and a future's listing (EURUSD=X, CL=F), `^` an index (^GSPC), a colon the venue (SAN:EPA), and `&` is in some symbols (M&M.NS).
 */
const QUICK_ADD_SYMBOL_RE = /^[A-Z0-9^][A-Z0-9.\-/=^:&\s]*$/i;
const QUICK_ADD_NAME_RE = /^\p{L}[\p{L}\p{M}\p{N}\s.&'’·・-]*$/u;
/** What a refusal says the row takes. */
export const QUICK_ADD_REFUSAL = "Try AAPL, EURUSD=X, ^GSPC or a list";
/** The separators a pasted list carries; a typed line of symbols has spaces. */
const QUICK_ADD_LIST_SEPARATOR = /[,;\t\r\n]/;

export type QuickAddCollectionKind = "portfolio" | "watchlist";

interface ResolvedQuickAdd {
  query: string;
  symbol: string;
  resolved: ResolvedTickerSearch;
  ticker: TickerRecord | null;
  quote: Quote | null;
  /** The symbol changed (FB became META), as `watchlist add` says it. */
  change: TickerChange | null;
  /** The company that last held the symbol merged into another (GOGL, now CMB.Tech's CMBT), as `watchlist add` says it. */
  formerIssuer?: FormerIssuer | null;
}

export type QuickAddValidation =
  | { status: "idle"; query: "" }
  /** `progress`: a pasted list's symbols looked up so far, of how many. */
  | { status: "checking"; query: string; progress?: { looked: number; total: number } }
  | (ResolvedQuickAdd & { status: "ready" })
  | (ResolvedQuickAdd & { status: "duplicate" })
  /** Ask explicitly for ambiguous symbols and for every offline name match. */
  | { status: "choose"; query: string; listings?: readonly QuickAddListing[] }
  | { status: "missing"; query: string; message: string }
  | { status: "error"; query: string; message: string }
  /** A ratio or a spread (RSP/SPY), and whether the list already has it. */
  | { status: "formula"; query: string; found: FoundFormula; listed: boolean }
  /**
   * A pasted list (`usd/jpy, EUR/JPY, gbp-chf`, a sheet's column of 300 codes), every entry of it read and
   * decided as `watchlist add` decides it (`checkQuickAddList`): `rows` say what Enter adds and what it leaves out.
   */
  | ({ status: "list"; query: string } & QuickAddListCheck);

/** A pasted list as read, and each of its symbols as the add would settle it, nothing saved. */
export interface QuickAddListCheck {
  list: PastedListRead;
  rows: SymbolRow[];
}

export const IDLE_VALIDATION: QuickAddValidation = { status: "idle", query: "" };

export function normalizeQuickAddQuery(value: string): string {
  const query = foldTypedText(value).replace(/^\s*\$/, "").trim().replace(/\s+/g, " ");
  return QUICK_ADD_SYMBOL_RE.test(query) ? query.toUpperCase() : query;
}

/**
 * Whether what was typed may be several symbols: a pasted list's separators, or words with spaces
 * between them, which `watchlist add` reads as a company's name or as the symbols it holds.
 */
export function mayBeQuickAddList(value: string): boolean {
  const folded = foldTypedText(value);
  return QUICK_ADD_LIST_SEPARATOR.test(folded) || isCompanyNameInput(folded);
}

/** A single exchange name can itself contain spaces. Keep explicit lists on the batch path. */
export async function isSpacedListingName(value: string): Promise<boolean> {
  const text = foldTypedText(value).trim();
  if (QUICK_ADD_LIST_SEPARATOR.test(text) || text.length > QUICK_ADD_MAX_QUERY_LENGTH) return false;
  if (!/\p{Script=Han}/u.test(text) && !/^\d+\s+ETF$/i.test(text)) return false;
  const matches = await readListingNames(text, { required: true });
  return !!(matches?.exact || matches?.fundCount);
}

export function isPlausibleListingQuery(query: string): boolean {
  if (!query || query.length > QUICK_ADD_MAX_QUERY_LENGTH) return false;
  if (QUICK_ADD_SYMBOL_RE.test(query) || QUICK_ADD_NAME_RE.test(query)) return true;
  const name = localNameQuery(query);
  return !!name && /\p{Script=Han}/u.test(name.text) && /^[\p{Script=Han}A-Z0-9*()& -]+$/u.test(name.text);
}

async function resolveQuickAddListing(query: string, tickers: Map<string, TickerRecord>, dataProvider: DataProvider) {
  const search = (value: string) => resolveTickerSearch({ query: value, activeTicker: null, tickers, dataProvider });
  if (QUICK_ADD_SYMBOL_RE.test(query)) return search(query);

  const searchJapanese = (reading: JapaneseNameReading) => {
    if (reading.total > 1) {
      throw new AmbiguousTickerError(query, reading.listings.map(({ key }) => key),
        Object.fromEntries(reading.listings.map(({ key, name }) => [key, name])));
    }
    return search(reading.listings[0]!.key);
  };
  const native = hasNonLatinLetters(query);
  const japanese = native ? await readJapaneseName(query) : null;
  if (japanese) return searchJapanese(japanese);

  const exact = await search(query);
  if (exact) return exact;
  const named = await findListingOfCompanyName(dataProvider, query, { oneWord: !isCompanyNameInput(query), quoted: true });
  if (named) return search(publicTickerKey(named.symbol, named.exchange));

  const kanji = native ? await readExactJapaneseName(query) : null;
  return kanji ? searchJapanese(kanji) : null;
}

function tickerBelongsToCollection(
  ticker: TickerRecord | null,
  collectionKind: QuickAddCollectionKind,
  collectionId: string,
): boolean {
  if (!ticker) return false;
  return collectionKind === "portfolio"
    ? ticker.metadata.portfolios.includes(collectionId)
    : ticker.metadata.watchlists.includes(collectionId);
}

function quoteContextFromResolved(resolved: ResolvedTickerSearch) {
  const instrument = resolved.kind === "provider"
    ? resolved.result.brokerContract
    : resolved.ticker.metadata.broker_contracts?.[0];
  return instrument
    ? {
        brokerId: instrument.brokerId,
        brokerInstanceId: instrument.brokerInstanceId,
        instrument,
      }
    : undefined;
}

function exchangeFromResolved(resolved: ResolvedTickerSearch): string | undefined {
  return resolved.kind === "provider"
    ? resolved.result.exchange
    : resolved.ticker.metadata.exchange;
}

/** A search row named as its listing's own quote names it, when the quote prices that listing and names it otherwise. */
function withQuotedListingName(resolved: ResolvedTickerSearch, quote: Quote | null): ResolvedTickerSearch {
  if (resolved.kind !== "provider") return resolved;
  const result = resolved.result;
  const name = quotedListingName(result.exchange === "SMART" ? result.primaryExchange || result.exchange : result.exchange, quote);
  return name && name !== result.name ? { ...resolved, result: { ...result, name } } : resolved;
}

export function tickerNameFromValidation(
  validation: Extract<QuickAddValidation, { status: "ready" | "duplicate" }>,
): string {
  if (validation.ticker?.metadata.name) return validation.ticker.metadata.name;
  return validation.resolved.kind === "provider" ? validation.resolved.result.name : "";
}

export function exchangeLabelFromValidation(
  validation: Extract<QuickAddValidation, { status: "ready" | "duplicate" }>,
): string {
  if (validation.resolved.kind === "provider") {
    const result = validation.resolved.result;
    return result.exchange === "SMART" ? result.primaryExchange || result.exchange : result.exchange || "";
  }
  return validation.ticker?.metadata.exchange || "";
}

/** The symbol key can already store another listing. */
function tickerForResolved(
  resolved: ResolvedTickerSearch,
  tickers: Map<string, TickerRecord>,
): TickerRecord | null {
  if (resolved.kind === "local") return resolved.ticker;
  const result = resolved.result;
  const exchange = canonicalExchange(result.exchange === "SMART" ? result.primaryExchange : result.exchange);
  const bare = parsePublicTickerKey(resolved.symbol).symbol;
  const qualified = publicTickerKey(bare, exchange || undefined);
  // Under the venue's key, or another spelling of it (600519:SSE).
  const qualifiedTicker = qualified === bare ? undefined : tickers.get(savedListingKey(tickers, qualified));
  if (qualifiedTicker) return qualifiedTicker;
  const saved = tickers.get(bare) ?? tickers.get(resolved.symbol) ?? null;
  if (!saved) return null;
  const savedExchange = canonicalExchange(saved.metadata.exchange);
  if (exchange && savedExchange && exchange !== savedExchange) return null;
  return saved;
}

export async function resolveQuickAddValidation({
  query,
  collectionId,
  collectionKind,
  tickers,
  financials,
  selected,
}: {
  selected?: QuickAddListing;
  query: string;
  tickers: Map<string, TickerRecord>;
  financials: Map<string, { quote?: Quote | null }>;
} & ({ collectionKind: "pane"; collectionId?: never } | { collectionKind: QuickAddCollectionKind; collectionId: string })): Promise<QuickAddValidation> {
  if (!query) return IDLE_VALIDATION;
  if (!isPlausibleListingQuery(query)) {
    return { status: "missing", query, message: QUICK_ADD_REFUSAL };
  }

  const registry = getSharedRegistry();
  if (!registry) {
    return { status: "error", query, message: "Ticker lookup unavailable" };
  }

  try {
    if (collectionKind !== "pane" && !selected) {
      const listings = await listingChoices(query, tickers, registry.marketData);
      if (listings) return { status: "choose", query, listings };
      // An exchange suffix without a matching name belongs to the original listing picker.
      if (localNameQuery(query)?.exchange) {
        if (listingChoiceQuery(query)) return { status: "choose", query };
        if (hasNonLatinLetters(query)) return { status: "missing", query, message: "No exact ticker match" };
      }
    }
    if (selected?.verify && collectionKind !== "pane") {
      const failure = { status: "error", query, message: "Could not verify listing" } as const;
      // A search that cannot answer is the same failed check as a quote that cannot.
      const found = await resolveQuickAddListing(query, new Map(), registry.marketData)
        .catch(logFailure("portfolio-list.quick-add.resolution", "Search to verify a listing failed", null));
      if (selected.key !== query || found?.kind !== "provider") return failure;
      const { symbol, exchange } = parsePublicTickerKey(query);
      const quote = await readListingQuote(registry.marketData, symbol, exchange);
      if (!quote || !verifiedListing(selected, found, quote)) return failure;
      const ticker = savedChoice(selected, tickers, collectionKind, collectionId, quote, found.result.companyId);
      // Some index listings omit currency. Only fill it from the independently verified quote.
      const listing = found.result.currency ? found : { ...found, result: { ...found.result, currency: quote.currency } };
      return {
        status: tickerBelongsToCollection(ticker, collectionKind, collectionId) ? "duplicate" : "ready",
        query, symbol: ticker?.metadata.ticker ?? symbol, ticker, quote, change: null,
        resolved: ticker ? { kind: "local", symbol: ticker.metadata.ticker, ticker } : withQuotedListingName(listing, quote),
      };
    }
    // Beside the search, so a symbol that changed (FB is now META) costs no wait.
    const changes = startTickerChangeLookup(registry.marketData, query);
    const found = await resolveQuickAddListing(query, tickers, registry.marketData);
    if (!found) {
      const payload = await changes.settle();
      const line = tickerChangeLine(describeTickerChange(query, payload, null)) ?? describeFormerIssuer(query, payload, null)?.note;
      return { status: "missing", query, message: line ?? "No exact ticker match" };
    }

    const symbol = found.symbol;
    const ticker = tickerForResolved(found, tickers);
    const cachedQuote = ticker ? financials.get(ticker.metadata.ticker)?.quote ?? null : null;
    // A listing its own quote vouched for comes with it.
    let quote = cachedQuote ?? (found.kind === "provider" ? found.quote ?? null : null);
    if (!quote) {
      try {
        quote = await registry.marketData.getQuote(
          symbol,
          exchangeFromResolved(found),
          quoteContextFromResolved(found),
        );
      } catch (error) {
        logFailure("portfolio-list.quick-add.resolution", "Read quick-add quote failed")(error);
        quote = null;
      }
    }
    // The listing's own quote names it, over a search row that names another listing's company:
    // search's BA on LSE read "The Boeing Company" while its quote is BAE Systems, and the row was saved so.
    const resolved = withQuotedListingName(found, quote);

    // A listing abroad is not the US symbol the changes are of.
    const venue = resolved.kind === "provider" && resolved.result.exchange === "SMART"
      ? resolved.result.primaryExchange
      : exchangeFromResolved(resolved);
    const payload = isUsSymbolVenue(venue) ? await changes.settle() : null;
    const name = ticker?.metadata.name || (resolved.kind === "provider" ? resolved.result.name : "");
    return {
      status: collectionKind !== "pane" && tickerBelongsToCollection(ticker, collectionKind, collectionId) ? "duplicate" : "ready",
      query,
      // A pane has no saved membership to tell two listings of a company apart.
      symbol: collectionKind === "pane"
        ? publicTickerKey(symbol, parsePublicTickerKey(query).exchange ?? listingAbroadVenue(symbol, venue) ?? undefined)
        : ticker?.metadata.ticker ?? symbol,
      resolved,
      ticker,
      quote,
      change: describeTickerChange(query, payload, quote ? quotedListing(quote) : { name }),
      formerIssuer: describeFormerIssuer(query, payload, quote ? quotedListing(quote) : { name }),
    };
  } catch (error) {
    if (!selected?.verify && error instanceof AmbiguousTickerError && !(error instanceof AmbiguousContractError)) {
      return collectionKind !== "pane" && QUICK_ADD_SYMBOL_RE.test(query) ? { status: "choose", query } : {
        status: "choose",
        query,
        listings: error.listings.map((key) => ({ key, name: error.listingNames[key] ?? "" })),
      };
    }
    return { status: "error", query, message: isProviderBusy(error) ? "Search is busy" : "Ticker lookup failed" };
  }
}

/** A ratio or a spread typed into the row, as `watchlist add` takes it, or why it is refused; null when the text is a symbol's or a company's. */
export async function checkQuickAddFormula({ text, collection, config, ...lookup }: {
  text: string;
  collection: { kind: QuickAddCollectionKind; id: string };
  config: AppConfig;
} & Parameters<typeof resolveFormulaAdd>[1]): Promise<QuickAddValidation | null> {
  const query = normalizeQuickAddQuery(text);
  const found = await resolveFormulaAdd(foldTypedText(text), lookup);
  if (!found) return null;
  if (found.kind === "refused") return { status: "error", query, message: found.message };
  const refusal = formulaRefusal(config, collection)?.(found.formula.expression);
  if (refusal) return { status: "error", query, message: refusal };
  return { status: "formula", query, found, listed: !!watchlistFormulas(config.watchlists.find((entry) => entry.id === collection.id))[found.key] };
}

/**
 * A pasted list read as `watchlist add` reads it and each symbol decided as it would add it
 * (`addSymbolList`, a dry run): its lines and cells, any length, a sheet's noise named as no symbol rather than refusing the list, and a symbol whose company moved or whose line stopped trading left for a choice.
 */
export async function checkQuickAddList({
  value,
  collectionId,
  collectionKind,
  dataProvider,
  tickerRepository,
  getTickers,
  config,
  onProgress,
}: {
  value: string;
  collectionId: string;
  collectionKind: QuickAddCollectionKind;
  config: AppConfig;
  dataProvider: DataProvider;
  tickerRepository: Parameters<typeof addSymbolList>[0]["tickerRepository"];
  getTickers: () => ReadonlyMap<string, TickerRecord>;
  onProgress?: (looked: number, total: number) => void;
}): Promise<QuickAddListCheck | { entry: string }> {
  const list = await readPastedList(foldTypedText(value), dataProvider);
  if (list.symbols.length === 1 && list.notes.length === 0) return { entry: list.symbols[0]! };
  const { rows } = await addSymbolList({
    list, collection: { kind: collectionKind, id: collectionId }, config, dataProvider, tickerRepository, getTickers, onProgress, dryRun: true,
  });
  return { list, rows };
}

