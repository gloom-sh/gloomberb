import type { AppTickerRepositoryPort } from "../../../../../core/app-service-ports";
import { ListingArgError } from "../../../../../cli/listing-arg";
import { resolveTickersForCli, upsertSnapshotListing } from "../../../../../cli/ticker-resolution";
import {
  brokerVenueCodes, chooseIsinListing, importListingIdentity, isLiveIsinResult,
  listingChoiceDetail, listingMismatch, matchesIsinResult, prefersBrokerVenue,
} from "../../../../../portfolio/positions-import/listing";
import {
  ibkrZeroLookupKey,
  MAX_IBKR_ZERO_SUMMARY_LOOKUPS,
  MAX_IMPORT_POSITIONS,
  PositionsFileError,
  skippedGroupsForPositions,
  zeroSummariesForPositions,
  type FilePosition,
  type IbkrSkippedGroup,
  type IbkrZeroSummary,
} from "../../../../../portfolio/positions-import/parse";
import { attachSavedTickers, attachZeroSummaryResolutions, listingTargets, type ImportSymbolResolution, type ListingConflict, type ListingOption } from "../../../../../portfolio/positions-import/plan";
import { tickerHasListingSuffix } from "../../../../../sources/listing-symbols";
import { movedAwayChange, tickerChangeLine } from "../../../../../tickers/ticker-changes";
import type { DataProvider } from "../../../../../types/data-provider";
import type { InstrumentSearchResult } from "../../../../../types/instrument";
import type { TickerRecord } from "../../../../../types/ticker";
import { chunked, mapWithConcurrency } from "../../../../../utils/concurrency";
import { errorMessage } from "../../../../../utils/errors";
import { isKnownExchangeCode } from "../../../../../utils/exchanges";

export interface PositionSymbolLookup {
  resolutions: Map<string, ImportSymbolResolution>;
  /** Read-only listing identities resolved for skipped zero-share IBKR summaries (validation only, never imported). */
  zeroSummaryResolutions?: Map<string, readonly TickerRecord[]>;
  /** Listings the lookup found that are not saved yet, by key: the import saves them, a cancel drops them. */
  unsaved: Set<string>;
  /** Each `listings` key several positions answer to that names no one of them: the import is refused over it. */
  conflicts: ListingConflict[];
}

/** The rows one ISIN search returns: every listing of a security fits well within it. */
const ISIN_SEARCH_LIMIT = 30;
/** ISINs in one batched search request, as the service runs them. */
const ISIN_BATCH_SIZE = 100;
/** ISINs searched at once when the provider cannot batch them. */
const ISIN_SEARCH_CONCURRENCY = 4;

/** A symbol with the venue the file names, where the venue is one the app knows: SAP and Xetra look up SAP:XETRA. */
function withVenue(symbol: string, exchange: string | null): string {
  if (!exchange || symbol.includes(":") || tickerHasListingSuffix(symbol)) return symbol;
  const venue = brokerVenueCodes(exchange).find((code) => isKnownExchangeCode(code));
  return venue ? `${symbol}:${venue}` : symbol;
}

/**
 * Every listing a search finds for each ISIN, or the error that kept it from
 * answering. One batched request per hundred where the provider takes them;
 * an ISIN the batch left out is searched on its own.
 */
async function searchIsins(isins: readonly string[], dataProvider: DataProvider): Promise<Map<string, InstrumentSearchResult[] | Error>> {
  const answers = new Map<string, InstrumentSearchResult[] | Error>();
  if (dataProvider.searchBatch) {
    for (const chunk of chunked(isins, ISIN_BATCH_SIZE)) {
      const batch = await dataProvider.searchBatch(chunk, { limit: ISIN_SEARCH_LIMIT }).catch(() => null);
      if (!batch) continue;
      for (const [query, rows] of batch) answers.set(query.trim().toUpperCase(), rows);
    }
  }
  const rest = isins.filter((isin) => !answers.has(isin));
  await mapWithConcurrency(rest, ISIN_SEARCH_CONCURRENCY, async (isin) => {
    try {
      answers.set(isin, await dataProvider.search(isin));
    } catch (error) {
      answers.set(isin, error instanceof Error ? error : new Error(String(error)));
    }
  });
  return answers;
}

/**
 * Looks up each of the file's positions without saving anything: a symbol
 * as `portfolio add` reads it (on the venue the file names, when the app
 * knows it), an ISIN by searching it and taking the listing the file's
 * venue, ticker or currency names (`chooseIsinListing`), or offering its
 * listings to choose from. `listings` names the listing to use for a
 * position by its own key, ISIN or symbol (the CLI's --listing); a key that
 * several positions answer to (one ISIN on two listings) goes only to the one
 * of them still waiting for a choice, and is a conflict when none or several
 * are, so a listing that resolved on its own never moves. A current snapshot
 * is read: a position never moves to a successor ticker, though a historical
 * lookup can still resolve the old listing.
 */
function pushQueryKey(queries: Map<string, string[]>, query: string, key: string): void {
  const list = queries.get(query);
  if (list) list.push(key);
  else queries.set(query, [key]);
}

type ValidationLookupItem = Pick<
  IbkrZeroSummary,
  "lookupSymbol" | "isin" | "ticker" | "symbol" | "exchange" | "listingCurrency" | "currency"
>;

/**
 * Every query sees the same saved listings. Upserts enrich individual records in place,
 * so give them detached copies and keep their results local to the query that found them.
 * Only the planner can assign final keys once every row has resolved independently.
 */
function tickerSnapshot(saved: readonly TickerRecord[]): AppTickerRepositoryPort {
  const byKey = new Map(saved.map((row) => [row.metadata.ticker, row]));
  return {
    loadTicker: async (symbol) => {
      const row = byKey.get(symbol);
      return row ? structuredClone(row) : null;
    },
    // Local search only reads the listings. Avoid copying all saved lots for every query.
    loadAllTickers: async () => [...saved],
    createTicker: async (metadata) => ({ metadata }),
    saveTicker: async () => {},
    deleteTicker: async () => { throw new Error("Cannot delete tickers during import lookup."); },
  };
}

/**
 * Resolves validation-only IBKR rows (zero-share summaries and skipped net-zero groups)
 * against the same snapshot as open positions.
 * Deduplicates identical lookup specs and enforces explicit lookup bounds before any network call.
 */
async function resolveValidationListings(
  zeros: readonly IbkrZeroSummary[],
  skippedGroups: readonly IbkrSkippedGroup[],
  snapshot: AppTickerRepositoryPort,
  dataProvider: DataProvider,
  existingIsinAnswers: ReadonlyMap<string, InstrumentSearchResult[] | Error>,
  rowsByIsin: ReadonlyMap<string, readonly FilePosition[]>,
): Promise<Map<string, readonly TickerRecord[]>> {
  const zeroLookupKeys = new Set<string>();
  const skippedLookupKeys = new Set<string>();
  const byLookupKey = new Map<string, { sample: ValidationLookupItem; lookupSymbols: string[] }>();
  const register = (item: ValidationLookupItem, bucket: Set<string>) => {
    const key = ibkrZeroLookupKey(item);
    bucket.add(key);
    const entry = byLookupKey.get(key);
    if (entry) entry.lookupSymbols.push(item.lookupSymbol);
    else byLookupKey.set(key, { sample: item, lookupSymbols: [item.lookupSymbol] });
  };
  for (const zero of zeros) register(zero, zeroLookupKeys);
  for (const group of skippedGroups) register(group, skippedLookupKeys);
  if (zeroLookupKeys.size > MAX_IBKR_ZERO_SUMMARY_LOOKUPS) {
    throw new PositionsFileError(
      `The IBKR file lists ${zeroLookupKeys.size.toLocaleString("en-US")} distinct zero-share summary listings alongside open positions, and validation takes at most ${MAX_IBKR_ZERO_SUMMARY_LOOKUPS.toLocaleString("en-US")}. Filter out closed zero positions or export one level of detail.`,
      "too-many",
    );
  }
  if (skippedLookupKeys.size > MAX_IMPORT_POSITIONS) {
    throw new PositionsFileError(
      `The file lists more than ${MAX_IMPORT_POSITIONS.toLocaleString("en-US")} positions, and an import takes at most ${MAX_IMPORT_POSITIONS.toLocaleString("en-US")}. Import each account's export on its own.`,
      "too-many",
    );
  }
  const resolved = new Map<string, readonly TickerRecord[]>();
  const setGroup = (lookupSymbols: readonly string[], tickers: readonly TickerRecord[]) => {
    for (const key of lookupSymbols) resolved.set(key, tickers);
  };
  const queries = new Map<string, string[]>();
  const byIsin: { sample: ValidationLookupItem; lookupSymbols: string[] }[] = [];
  for (const group of byLookupKey.values()) {
    if (group.sample.isin) byIsin.push(group);
    else {
      const query = withVenue(group.sample.ticker ?? group.sample.symbol, group.sample.exchange);
      for (const key of group.lookupSymbols) pushQueryKey(queries, query, key);
    }
  }
  const missingIsins = [...new Set(byIsin.map(({ sample }) => sample.isin!).filter((isin) => !existingIsinAnswers.has(isin)))];
  const fetchedIsins = missingIsins.length ? await searchIsins(missingIsins, dataProvider) : new Map<string, InstrumentSearchResult[] | Error>();
  for (const { sample: item, lookupSymbols } of byIsin) {
    const isin = item.isin!;
    const answer = existingIsinAnswers.get(isin) ?? fetchedIsins.get(isin);
    const choice = Array.isArray(answer)
      ? chooseIsinListing(isin, answer, {
        exchange: item.exchange,
        listingCurrency: item.listingCurrency,
        costCurrency: item.currency,
        ticker: item.ticker,
      }, rowsByIsin.get(isin))
      : null;
    const single = choice?.kind === "listing" ? choice.result : choice?.kind === "conflict" ? choice.candidate : null;
    if (single) {
      const { ticker } = await upsertSnapshotListing(snapshot, single);
      setGroup(lookupSymbols, [ticker]);
    } else if (choice?.kind === "choose") {
      const candidates: TickerRecord[] = [];
      for (const result of choice.results) {
        const { ticker } = await upsertSnapshotListing(snapshot, result);
        candidates.push(ticker);
      }
      setGroup(lookupSymbols, candidates);
    } else if (item.ticker) {
      const query = withVenue(item.ticker, item.exchange);
      for (const key of lookupSymbols) pushQueryKey(queries, query, key);
    } else {
      setGroup(lookupSymbols, []);
    }
  }
  if (queries.size > 0) {
    for (const lookup of await resolveTickersForCli([...queries.keys()], snapshot, dataProvider, undefined, { currentSnapshot: true })) {
      const keys = queries.get(lookup.input) ?? [];
      if (lookup.error || lookup.listingEnd || movedAwayChange(lookup.change)) {
        for (const key of keys) resolved.set(key, []);
        continue;
      }
      setGroup(keys, [lookup.ticker]);
    }
  }
  return resolved;
}

/**
 * A bare query can return a saved ticker or a preferred quote. Only offer
 * alternatives independently resolved for this symbol elsewhere in the file.
 */
function checkSymbolDefaults(
  positions: readonly FilePosition[],
  resolutions: Map<string, ImportSymbolResolution>,
  explicit: ReadonlyMap<string, string> | undefined,
): void {
  const resolved = positions.flatMap((position) => {
    const result = resolutions.get(position.lookupSymbol);
    if (!result || !("ticker" in result)) return [];
    const { ticker, exchange, currency, isin } = result.ticker.metadata;
    if (position.isin && isin && position.isin !== isin.toUpperCase()) return [];
    if (listingMismatch(position, ticker, exchange, currency)) return [];
    const identity = importListingIdentity(ticker, exchange);
    return [{ position, result, identity, isin: position.isin ?? isin?.toUpperCase() }];
  });
  for (const listings of Map.groupBy(resolved, (row) => row.identity.symbol).values()) {
    if (listings.length < 2) continue;
    for (const { position, result, identity, isin } of listings) {
      if (explicit?.has(position.lookupSymbol) || !identity.exchange) continue;
      // Live ISIN searches already considered every compatible hit. For a symbol
      // fallback, the planner verifies the saved ISIN before accepting the row.
      if (position.isin && (result.isinFallback !== "symbol" || result.ticker.metadata.isin?.toUpperCase() !== position.isin)) continue;
      const options = new Map([[identity.exchange, result.ticker]]);
      const preferred = result.ticker.metadata;
      for (const other of listings) {
        const venue = other.identity.exchange;
        if (!venue || options.has(venue) || (isin && other.isin && isin !== other.isin)) continue;
        const candidate = other.result.ticker.metadata;
        if (position.isin && candidate.isin?.toUpperCase() !== position.isin) continue;
        if (!listingMismatch(other.position, preferred.ticker, preferred.exchange, preferred.currency)
          && !prefersBrokerVenue(other.position.exchange, venue, identity.exchange)) continue;
        if (!listingMismatch(position, candidate.ticker, candidate.exchange, candidate.currency)) {
          options.set(venue, other.result.ticker);
        }
      }
      if (options.size > 1) resolutions.set(position.lookupSymbol, {
        choices: [...options.values()].map((ticker) => ({ ticker, detail: listingChoiceDetail(ticker.metadata) })),
        reason: `${options.size} listings for ${position.symbol}: choose one`,
      });
    }
  }
}

export async function lookUpFilePositions(
  positions: readonly FilePosition[],
  { tickers, store, dataProvider, listings, zeroSummaries, skippedGroups }: {
    tickers?: ReadonlyMap<string, TickerRecord>;
    store: AppTickerRepositoryPort;
    dataProvider: DataProvider;
    listings?: ReadonlyMap<string, string>;
    zeroSummaries?: readonly IbkrZeroSummary[];
    skippedGroups?: readonly IbkrSkippedGroup[];
  }, options?: Pick<NonNullable<Parameters<typeof resolveTickersForCli>[4]>, "onRetry" | "onProgress">,
): Promise<PositionSymbolLookup> {
  const savedBefore = (await store.loadAllTickers()).map((row) => structuredClone(row));
  const snapshot = tickerSnapshot(savedBefore);
  const resolutions = new Map<string, ImportSymbolResolution>();
  attachSavedTickers(resolutions, savedBefore);
  const unsaved = new Set<string>();
  const noteUnsaved = (ticker: TickerRecord) => {
    if (tickers && !tickers.has(ticker.metadata.ticker)) unsaved.add(ticker.metadata.ticker);
  };
  /** Symbol lookups, each with the positions it answers for. */
  const queries = new Map<string, string[]>();
  const ask = (query: string, key: string) => pushQueryKey(queries, query, key);
  const byKey = new Map(positions.map((position) => [position.lookupSymbol, position]));
  const byIsin = positions.filter((position) => position.isin);
  const rowsByIsin = Map.groupBy(byIsin, (position) => position.isin!);
  const targets = listings?.size ? listingTargets(positions, listings) : null;
  for (const position of positions) {
    const chosen = targets?.picked.get(position.lookupSymbol);
    if (chosen) ask(chosen, position.lookupSymbol);
    else if (!position.isin) ask(withVenue(position.ticker ?? position.lookupSymbol, position.exchange), position.lookupSymbol);
  }

  const isinAnswers = await searchIsins([...rowsByIsin.keys()], dataProvider);
  // A file can name another listing by symbol alone. Index these rows by
  // symbol, then let the same venue and currency checks decide compatibility.
  const symbolRows = Map.groupBy(positions.filter((row) => !row.isin && row.ticker),
    (row) => importListingIdentity(row.ticker!, row.exchange ?? undefined).symbol);
  for (const [isin, rows] of rowsByIsin) {
    const hits = isinAnswers.get(isin);
    if (!symbolRows.size || !Array.isArray(hits) || hits.length < 2) continue;
    const symbols = new Set(hits.filter(isLiveIsinResult).map((hit) => importListingIdentity(hit.symbol, hit.exchange).symbol));
    for (const symbol of symbols) rows.push(...(symbolRows.get(symbol) ?? []));
  }
  for (const position of byIsin) {
    if (targets?.picked.has(position.lookupSymbol)) continue;
    const isin = position.isin!;
    const answer = isinAnswers.get(isin);
    const choice = Array.isArray(answer)
      ? chooseIsinListing(isin, answer, {
        exchange: position.exchange,
        listingCurrency: position.listingCurrency,
        sharedCurrency: position.sharedCurrency,
        costCurrency: position.currency,
        ticker: position.ticker,
      }, rowsByIsin.get(isin))
      : null;
    if (choice?.kind === "listing") {
      const { ticker, created } = await upsertSnapshotListing(snapshot, choice.result);
      if (created && !ticker.metadata.isin) ticker.metadata.isin = isin;
      noteUnsaved(ticker);
      resolutions.set(position.lookupSymbol, { ticker, notes: choice.note ? [choice.note] : [] });
    } else if (choice?.kind === "choose") {
      const options: ListingOption[] = [];
      for (const result of choice.results) {
        const { ticker, created } = await upsertSnapshotListing(snapshot, result);
        if (created && !ticker.metadata.isin) ticker.metadata.isin = isin;
        options.push({ ticker, detail: listingChoiceDetail(result) });
      }
      resolutions.set(position.lookupSymbol, { choices: options, reason: choice.reason });
    } else if (choice?.kind === "conflict") {
      // Keep a sole rejected hit as read-only Flex overlap evidence. Never retry a
      // contradictory ISIN answer as an unconstrained symbol lookup.
      const evidence = position.ibkrEvidence?.length && choice.candidate
        ? (await upsertSnapshotListing(snapshot, choice.candidate)).ticker
        : undefined;
      resolutions.set(position.lookupSymbol, { error: choice.reason, evidence });
    } else if (position.ticker) {
      // Search knows no listing of the ISIN (or could not answer): the ticker beside it is looked up instead.
      ask(withVenue(position.ticker, position.exchange), position.lookupSymbol);
    } else {
      resolutions.set(position.lookupSymbol, {
        error: answer instanceof Error ? `Could not look up ISIN ${isin}: ${errorMessage(answer, "the search failed")}` : `No listing found for ISIN ${isin}.`,
      });
    }
  }

  const conflicts: ListingConflict[] = [];
  const answered = new Set<string>();
  const resolveQueries = async () => {
    if (!queries.size) return;
    for (const lookup of await resolveTickersForCli([...queries.keys()], snapshot, dataProvider, undefined, { ...options, currentSnapshot: true })) {
      const keys = queries.get(lookup.input) ?? [lookup.input];
      const set = (resolution: ImportSymbolResolution) => { for (const key of keys) resolutions.set(key, resolution); };
      if (lookup.error) {
        const details = lookup.error instanceof ListingArgError ? lookup.error.details : null;
        set({ error: [lookup.error.message, details].filter(Boolean).join(" ").replace(/\s*\n\s*/g, " ") });
        continue;
      }
      const change = tickerChangeLine(lookup.change);
      if (lookup.listingEnd || movedAwayChange(lookup.change)) {
        set({ error: [lookup.listingEnd, change].filter(Boolean).join(" ") });
        continue;
      }
      const { ticker } = lookup;
      for (const key of keys) {
        const position = byKey.get(key)!;
        let isinFallback: "symbol" | "confirmed" | undefined;
        if (position.isin) {
          const { ticker: symbol, exchange } = ticker.metadata;
          const answer = isinAnswers.get(position.isin);
          if (!Array.isArray(answer) || !answer.some(isLiveIsinResult)) {
            // The plan also has the target holdings and can check saved ISIN evidence.
            isinFallback = targets?.picked.has(key) || answered.has(key) ? "confirmed" : "symbol";
          } else if (!answer.some((row) => matchesIsinResult(row, position, symbol, exchange))) {
            resolutions.set(key, { error: `${lookup.input} does not match the file's listing for ISIN ${position.isin}.`, evidence: ticker });
            continue;
          }
        }
        noteUnsaved(ticker);
        resolutions.set(key, { ticker, notes: change ? [change] : [], ...(isinFallback ? { isinFallback } : {}) });
      }
    }
    queries.clear();
  };
  await resolveQueries();
  checkSymbolDefaults(positions, resolutions, targets?.picked);

  // A shared override can only be assigned once all automatic choices are known.
  for (const [key, { listing, positions: named }] of targets?.shared ?? []) {
    const waiting = named.filter((position) => {
      const resolution = resolutions.get(position.lookupSymbol);
      return !!resolution && "choices" in resolution && !answered.has(position.lookupSymbol);
    });
    if (waiting.length === 1) {
      const position = waiting[0]!;
      answered.add(position.lookupSymbol);
      resolutions.delete(position.lookupSymbol);
      ask(listing, position.lookupSymbol);
    } else {
      conflicts.push({ key, listing, keys: (waiting.length > 1 ? waiting : named).map((position) => position.lookupSymbol), waiting: waiting.length > 1 });
    }
  }

  if (conflicts.length > 0) return { resolutions, unsaved, conflicts };
  await resolveQueries();
  const zeros = zeroSummaries ?? zeroSummariesForPositions(positions) ?? [];
  const skipped = skippedGroups ?? skippedGroupsForPositions(positions) ?? [];
  const hasOpenIbkr = positions.some((p) => !!p.ibkrEvidence?.length);
  const needZeros = zeros.length > 0 && (hasOpenIbkr || skipped.length > 0);
  const needSkipped = skipped.length > 0 && (hasOpenIbkr || zeros.length > 0 || skipped.length > 1);
  const zeroSummaryResolutions = needZeros || needSkipped
    ? await resolveValidationListings(needZeros ? zeros : [], needSkipped ? skipped : [], snapshot, dataProvider, isinAnswers, rowsByIsin)
    : undefined;
  if (zeroSummaryResolutions?.size) {
    attachZeroSummaryResolutions(resolutions, zeroSummaryResolutions);
  }
  return { resolutions, ...(zeroSummaryResolutions?.size ? { zeroSummaryResolutions } : {}), unsaved, conflicts };
}
