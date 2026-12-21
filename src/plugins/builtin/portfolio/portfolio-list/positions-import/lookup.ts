import type { AppTickerRepositoryPort } from "../../../../../core/app-service-ports";
import { ListingArgError } from "../../../../../cli/listing-arg";
import { StagedTickerRepository, type TickerSource } from "../../../../../cli/staged-tickers";
import { resolveTickersForCli } from "../../../../../cli/ticker-resolution";
import { brokerVenueCodes, chooseIsinListing, listingChoiceDetail, listingMismatch, matchesIsinResult } from "../../../../../portfolio/positions-import/listing";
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
import { upsertTickerFromSearchResult } from "../../../../../tickers/search/upsert";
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

function readOnlyTickerSource(source: TickerSource): TickerSource {
  return {
    loadTicker: async (symbol) => {
      const row = await source.loadTicker(symbol);
      return row ? structuredClone(row) : null;
    },
    loadAllTickers: async () => (await source.loadAllTickers()).map((row) => structuredClone(row)),
    saveTicker: async () => {},
  };
}

/**
 * Resolves validation-only IBKR rows (zero-share summaries and skipped net-zero groups) through
 * the same ISIN/symbol listing resolution as nonzero rows, backed by a cloned read-only overlay
 * so validation-only rows never mutate staged or persisted state.
 * Deduplicates identical lookup specs and enforces explicit lookup bounds before any network call.
 */
async function resolveValidationListings(
  zeros: readonly IbkrZeroSummary[],
  skippedGroups: readonly IbkrSkippedGroup[],
  staging: StagedTickerRepository,
  dataProvider: DataProvider,
  existingIsinAnswers: ReadonlyMap<string, InstrumentSearchResult[] | Error>,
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
  const readOnlyBase = readOnlyTickerSource(staging);
  const zeroStaging = new StagedTickerRepository(readOnlyBase);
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
      })
      : null;
    if (choice?.kind === "listing" || (choice?.kind === "conflict" && choice.candidate)) {
      const { ticker } = await upsertTickerFromSearchResult(zeroStaging, choice.kind === "listing" ? choice.result : choice.candidate!);
      setGroup(lookupSymbols, [ticker]);
    } else if (choice?.kind === "choose") {
      const candidates: TickerRecord[] = [];
      for (const result of choice.results) {
        const { ticker } = await upsertTickerFromSearchResult(new StagedTickerRepository(readOnlyBase), result);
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
    for (const lookup of await resolveTickersForCli([...queries.keys()], zeroStaging, dataProvider, undefined, { currentSnapshot: true })) {
      const keys = queries.get(lookup.input) ?? [];
      if (lookup.error || lookup.listingEnd || movedAwayChange(lookup.change)) {
        for (const key of keys) resolved.set(key, []);
        continue;
      }
      const key = lookup.ticker.metadata.ticker;
      const ticker = await zeroStaging.loadTicker(key) ?? lookup.ticker;
      for (const zeroKey of keys) resolved.set(zeroKey, [ticker]);
    }
  }
  return resolved;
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
  // Snapshot pre-lookup saved rows across all portfolios/watchlists before staging can mutate any copy.
  const savedBefore = (await store.loadAllTickers()).map((row) => structuredClone(row));
  const staging = new StagedTickerRepository(readOnlyTickerSource(store));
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
  const targets = listings?.size ? listingTargets(positions, listings) : null;
  for (const position of positions) {
    const chosen = targets?.picked.get(position.lookupSymbol);
    if (chosen) ask(chosen, position.lookupSymbol);
    else if (position.isin) continue;
    // The ticker as `portfolio add` reads it; the lookup key can carry the venue that tells two rows of it apart.
    else ask(withVenue(position.ticker ?? position.lookupSymbol, position.exchange), position.lookupSymbol);
  }

  const isinAnswers = await searchIsins([...new Set(byIsin.map((position) => position.isin!))], dataProvider);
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
      })
      : null;
    if (choice?.kind === "listing") {
      const { ticker, created } = await upsertTickerFromSearchResult(staging, choice.result);
      if (created && !ticker.metadata.isin) ticker.metadata.isin = isin;
      noteUnsaved(ticker);
      resolutions.set(position.lookupSymbol, { ticker, notes: choice.note ? [choice.note] : [] });
    } else if (choice?.kind === "choose") {
      const readOnlyChoiceBase = readOnlyTickerSource(store);
      const options: ListingOption[] = [];
      for (const result of choice.results) {
        // Each candidate runs in its own cloned read-only staging so unpicked or losing candidates
        // never mutate live staging or persisted tickers.
        const { ticker, created } = await upsertTickerFromSearchResult(new StagedTickerRepository(readOnlyChoiceBase), result);
        if (created && !ticker.metadata.isin) ticker.metadata.isin = isin;
        options.push({ ticker, detail: listingChoiceDetail(result) });
      }
      resolutions.set(position.lookupSymbol, { choices: options, reason: choice.reason });
    } else if (choice?.kind === "conflict") {
      // Keep a sole rejected hit as read-only Flex overlap evidence. Never retry a
      // contradictory ISIN answer as an unconstrained symbol lookup.
      const evidence = position.ibkrEvidence?.length && choice.candidate
        ? (await upsertTickerFromSearchResult(new StagedTickerRepository(readOnlyTickerSource(store)), choice.candidate)).ticker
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

  // A conflict refuses the import: the symbols are not looked up for nothing.
  if (conflicts.length > 0) return { resolutions, unsaved, conflicts };
  if (queries.size > 0) {
    for (const lookup of await resolveTickersForCli([...queries.keys()], staging, dataProvider, undefined, { ...options, currentSnapshot: true })) {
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
      const key = lookup.ticker.metadata.ticker;
      const ticker = await staging.loadTicker(key) ?? lookup.ticker;
      for (const key of keys) {
        const position = byKey.get(key)!;
        const { ticker: symbol, exchange, currency, isin } = ticker.metadata;
        const answer = position.isin && isinAnswers.get(position.isin);
        const manual = targets?.picked.has(key) || answered.has(key);
        if (manual && position.isin && (Array.isArray(answer) && answer.length
          ? !answer.some((row) => matchesIsinResult(row, symbol, exchange)
            && !listingMismatch(position, row.symbol, row.primaryExchange || row.exchange, row.currency))
          : isin?.toUpperCase() !== position.isin)) {
          resolutions.set(key, { error: `${lookup.input} does not match the file's listing for ISIN ${position.isin}.` });
          continue;
        }
        noteUnsaved(ticker);
        resolutions.set(key, { ticker, notes: change ? [change] : [] });
      }
    }
  }
  const zeros = zeroSummaries ?? zeroSummariesForPositions(positions) ?? [];
  const skipped = skippedGroups ?? skippedGroupsForPositions(positions) ?? [];
  const hasOpenIbkr = positions.some((p) => !!p.ibkrEvidence?.length);
  const needZeros = zeros.length > 0 && (hasOpenIbkr || skipped.length > 0);
  const needSkipped = skipped.length > 0 && (hasOpenIbkr || zeros.length > 0 || skipped.length > 1);
  const zeroSummaryResolutions = needZeros || needSkipped
    ? await resolveValidationListings(needZeros ? zeros : [], needSkipped ? skipped : [], staging, dataProvider, isinAnswers)
    : undefined;
  if (zeroSummaryResolutions?.size) {
    attachZeroSummaryResolutions(resolutions, zeroSummaryResolutions);
  }
  return { resolutions, ...(zeroSummaryResolutions?.size ? { zeroSummaryResolutions } : {}), unsaved, conflicts };
}
