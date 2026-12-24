import type { AppTickerRepositoryPort } from "../../../../../core/app-service-ports";
import { ListingArgError } from "../../../../../cli/listing-arg";
import { resolveTickersForCli, upsertSnapshotListing } from "../../../../../cli/ticker-resolution";
import {
  brokerVenueCodes, chooseIsinListing, compatibleListingFields, importListingIdentity, importListingKey, isinAnswerLacksVenue, isLiveIsinResult,
  listingChoiceDetail, listingMismatch, matchesIsinResult, recognizedVenue, venueOf,
} from "../../../../../portfolio/positions-import/listing";
import { MAX_IMPORT_POSITIONS } from "../../../../../portfolio/positions-import/parse";
import { attachSavedTickers, attachZeroSummaryResolutions, listingTargets, type ImportSymbolResolution, type ListingConflict, type ListingOption } from "../../../../../portfolio/positions-import/plan";
import { codeListingsKey, fileCusips, listingGroupKey, savedCusip } from "../../../../../portfolio/positions-import/row-match";
import { tickerHasListingSuffix } from "../../../../../sources/listing-symbols";
import { movedAwayChange, tickerChangeLine } from "../../../../../tickers/ticker-changes";
import type { DataProvider } from "../../../../../types/data-provider";
import type { InstrumentSearchResult } from "../../../../../types/instrument";
import type { TickerRecord } from "../../../../../types/ticker";
import { chunked, mapWithConcurrency } from "../../../../../utils/concurrency";
import { errorMessage } from "../../../../../utils/errors";
import { isKnownExchangeCode } from "../../../../../utils/exchanges";
import { portfolioExchange } from "../../../../../portfolio/display-ticker";
import {
  ibkrZeroLookupKey,
  MAX_IBKR_ZERO_SUMMARY_LOOKUPS,
  skippedGroupsForPositions,
  zeroSummariesForPositions,
  type IbkrSkippedGroup,
  type IbkrZeroSummary,
} from "../../../../../portfolio/positions-import/ibkr-rows";
import { isinsOfCusip, PositionsFileError } from "../../../../../portfolio/positions-import/cells";
import type { FilePosition, SkippedFileRow } from "../../../../../portfolio/positions-import/rows";

export interface PositionSymbolLookup {
  resolutions: Map<string, ImportSymbolResolution>;
  /** Read-only listing identities resolved for skipped zero-share IBKR summaries and bare security codes (validation only, never imported). */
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
 * listings to choose from. When search has the ISIN on other venues but not on
 * the file's, the file's symbol is looked up there and offered to confirm.
 * `listings` names the listing to use for a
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
  "lookupSymbol" | "isin" | "ticker" | "symbol" | "exchange" | "listingCurrency" | "sharedCurrency" | "currency"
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
  isinAnswers: Map<string, InstrumentSearchResult[] | Error>,
): Promise<Map<string, readonly TickerRecord[]>> {
  const skippedSets = new Set(skippedGroups.map((group) => group.setId));
  const byLookupKey = new Map<string, { sample: ValidationLookupItem; lookupSymbols: string[] }>();
  const register = (item: ValidationLookupItem) => {
    const key = ibkrZeroLookupKey(item);
    const entry = byLookupKey.get(key);
    if (entry) entry.lookupSymbols.push(item.lookupSymbol);
    else byLookupKey.set(key, { sample: item, lookupSymbols: [item.lookupSymbol] });
  };
  for (const zero of zeros) register(zero);
  if (byLookupKey.size > MAX_IBKR_ZERO_SUMMARY_LOOKUPS) {
    throw new PositionsFileError(
      `The IBKR file lists ${byLookupKey.size.toLocaleString("en-US")} distinct zero-share summary listings alongside open positions, and validation takes at most ${MAX_IBKR_ZERO_SUMMARY_LOOKUPS.toLocaleString("en-US")}. Filter out closed zero positions or export one level of detail.`,
      "too-many",
    );
  }
  // A single closed position can have several validation lookups.
  if (skippedSets.size > MAX_IMPORT_POSITIONS) {
    throw new PositionsFileError(
      `The file lists more than ${MAX_IMPORT_POSITIONS.toLocaleString("en-US")} positions, and an import takes at most ${MAX_IMPORT_POSITIONS.toLocaleString("en-US")}. Import each account's export on its own.`,
      "too-many",
    );
  }
  for (const group of skippedGroups) register(group);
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
  const missingIsins = [...new Set(byIsin.map(({ sample }) => sample.isin!).filter((isin) => !isinAnswers.has(isin)))];
  for (const [isin, answer] of missingIsins.length ? await searchIsins(missingIsins, dataProvider) : []) isinAnswers.set(isin, answer);
  for (const { sample: item, lookupSymbols } of byIsin) {
    const isin = item.isin!;
    const answer = isinAnswers.get(isin);
    const choice = Array.isArray(answer)
      ? chooseIsinListing(isin, answer, {
        exchange: recognizedVenue(item.exchange),
        listingCurrency: item.listingCurrency,
        sharedCurrency: item.sharedCurrency,
        costCurrency: item.currency,
        ticker: item.ticker,
      })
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
 * Every live listing of the codes the left-out rows give, so the plan can tell whose they are. Any answer already
 * here is used. A code is only searched when no other row or saved listing has it and a position has no code to
 * compare it with, or when a saved listing puts a position's CUSIP under another symbol than the file does.
 */
async function resolveCodeListings(
  positions: readonly FilePosition[],
  skipped: readonly SkippedFileRow[],
  unresolved: readonly { isin: string | null }[],
  saved: readonly TickerRecord[],
  answers: Map<string, InstrumentSearchResult[] | Error>,
  snapshot: AppTickerRepositoryPort,
  dataProvider: DataProvider,
): Promise<Map<string, readonly TickerRecord[]>> {
  const known = saved.flatMap(({ metadata }) => {
    const exchange = portfolioExchange(metadata);
    if (exchange === null) return [];
    const cusip = savedCusip(metadata);
    return cusip || metadata.isin
      ? [{ cusip, isin: metadata.isin?.toUpperCase(), symbol: importListingIdentity(metadata.ticker, exchange).symbol }] : [];
  });
  const byCusip = Map.groupBy(known, (item) => item.cusip);
  const bySymbol = Map.groupBy(known, (item) => item.symbol);
  const wanted = new Set<string>();
  for (const position of positions) {
    if (position.isin) continue;
    for (const cusip of fileCusips(position)) {
      if (byCusip.get(cusip)?.some((item) => item.symbol !== position.ticker)
        || (position.ticker && bySymbol.get(position.ticker)?.some((item) => item.cusip && item.cusip !== cusip))) wanted.add(cusip);
    }
  }
  const given = new Set(unresolved.flatMap(({ isin }) => isin ?? []));
  const uncompared = positions.some((position) => !position.isin && !fileCusips(position).size && !(position.ticker && bySymbol.has(position.ticker)));
  const tied = new Set([...known, ...positions.map((position) => ({ isin: position.isin, cusip: savedCusip({ isin: position.isin ?? undefined }) }))]
    .flatMap(({ isin, cusip }) => [isin, cusip]).concat(positions.flatMap((position) => [...fileCusips(position)])));
  for (const { kind, symbol, ticker, isin, cusip } of skipped) {
    const code = isin ?? cusip;
    if (!code) continue;
    given.add(code);
    // A row with no shares, or of another instrument, is no part of a position's total.
    const adds = kind === "noShares" || kind === "noTicker" || kind === "wknOnly";
    if (adds && uncompared && !ticker && (!symbol || symbol === isin) && ![code, savedCusip({ isin })].some((known) => known && tied.has(known))) wanted.add(code);
  }
  // Without an answer the plan takes a code for any holding it could be.
  if (wanted.size > MAX_IMPORT_POSITIONS) wanted.clear();
  const isinsOf = (code: string) => code.length === 9 ? isinsOfCusip(code) : [code];
  const missing = [...new Set([...wanted].flatMap(isinsOf))].filter((isin) => !answers.has(isin));
  for (const [isin, answer] of missing.length ? await searchIsins(missing, dataProvider) : []) answers.set(isin, answer);
  const resolved = new Map<string, readonly TickerRecord[]>();
  for (const code of new Set([...wanted, ...given])) {
    const listings: TickerRecord[] = [];
    for (const isin of isinsOf(code)) {
      const answer = answers.get(isin);
      for (const hit of Array.isArray(answer) ? answer.filter(isLiveIsinResult) : []) listings.push((await upsertSnapshotListing(snapshot, hit)).ticker);
    }
    if (listings.length) resolved.set(codeListingsKey(code), listings);
  }
  return resolved;
}

/**
 * A missing field used to let two rows share a lookup. Keep those rows
 * independent, then check their answers against the whole file, including
 * failed lookups. A name in the CSV is evidence, never a selectable result.
 */
async function reconcileListings(
  positions: readonly FilePosition[],
  resolutions: Map<string, ImportSymbolResolution>,
  explicit: ReadonlyMap<string, string> | undefined,
  saved: readonly TickerRecord[],
  answers: ReadonlyMap<string, InstrumentSearchResult[] | Error>,
  snapshot: AppTickerRepositoryPort,
): Promise<void> {
  const keyOf = ({ metadata: m }: TickerRecord) => {
    const exchange = portfolioExchange(m);
    return exchange === null ? `malformed:${m.ticker}` : importListingKey(m.ticker, exchange);
  };
  const agrees = (row: FilePosition, { metadata: m }: TickerRecord) => {
    const exchange = portfolioExchange(m);
    return exchange !== null
      && (!row.isin || !m.isin || m.isin.toUpperCase() === row.isin)
      && !listingMismatch(row, m.ticker, exchange, m.currency);
  };
  const validSaved = saved.filter((ticker) => portfolioExchange(ticker.metadata) !== null);
  const savedByIsin = Map.groupBy(validSaved, (ticker) => ticker.metadata.isin?.toUpperCase());
  // A symbol-only row can also name a line of an ISIN found elsewhere in the file.
  const symbols = new Map<string, Set<string>>();
  for (const [isin, hits] of answers) {
    const names = new Set<string>();
    for (const { metadata: m } of savedByIsin.get(isin) ?? []) names.add(importListingIdentity(m.ticker, m.exchange).symbol);
    if (Array.isArray(hits)) {
      for (const hit of hits) if (hit.symbol) names.add(importListingIdentity(hit.symbol, venueOf(hit)).symbol);
    }
    symbols.set(isin, names);
  }

  // Read only the original answers while deciding which ones need confirmation.
  const rows = positions.map((row) => {
    const answer = resolutions.get(row.lookupSymbol);
    const candidate = answer && "ticker" in answer ? answer.ticker : undefined;
    const verified = !row.isin || !answer || !("isinFallback" in answer) || !answer.isinFallback
      || savedByIsin.get(row.isin)?.some((item) => keyOf(item) === keyOf(answer.ticker));
    const ticker = candidate && verified && agrees(row, candidate) ? candidate : undefined;
    const identity = row.ticker ? importListingIdentity(row.ticker, row.exchange ?? undefined) : null;
    const symbol = identity?.symbol ?? null;
    if (symbol && row.isin) symbols.get(row.isin)?.add(symbol);
    const isin = row.isin ?? ticker?.metadata.isin?.toUpperCase();
    // A refused quote currency cannot justify an automatic preference
    // between two venues for the same symbol.
    const constraints = answer && "error" in answer ? { ...row, listingCurrency: null } : row;
    return { row, symbol, isin, answer, ticker, constraints, venue: identity?.exchange };
  });
  const named = rows.filter(({ row }) => row.ticker || row.exchange || (row.listingCurrency && !row.sharedCurrency));
  for (const current of rows) {
    const { row, symbol, isin, answer, ticker } = current;
    if (!answer) continue;
    // The planner checks every set. Here only automatic defaults need
    // alternatives, including a symbol fallback to a saved venue.
    if (explicit?.has(row.lookupSymbol) || current.venue) continue;
    if (("ticker" in answer && !ticker) || (!row.isin && "error" in answer)) continue;
    const peers = named.filter((other) => {
      if (current === other) return false;
      if (row.setId === other.row.setId) return true;
      if (symbol && other.symbol && symbol !== other.symbol) return false;
      if (isin && other.isin) {
        if (isin !== other.isin) return false;
      } else if (symbol !== other.symbol) {
        const security = isin ?? other.isin;
        const name = symbol ?? other.symbol;
        if (!security || !name || !symbols.get(security)?.has(name)) return false;
      }
      return compatibleListingFields(current.constraints, other.constraints);
    });
    if (!peers.length) continue;

    // An automatic pick must satisfy every compatible declaration and agree
    // with every verified answer, independent of which row was read first.
    if (ticker && peers.every((other) => other.ticker && keyOf(other.ticker) === keyOf(ticker))) continue;

    const hits = row.isin && answers.get(row.isin);
    const live = Array.isArray(hits) ? hits.filter(isLiveIsinResult) : [];
    const known = row.isin ? savedByIsin.get(row.isin) : undefined;
    const options = new Map<string, ListingOption>();
    const offer = (candidate: TickerRecord) => {
      if (options.has(keyOf(candidate)) || !agrees(row, candidate)) return;
      const m = candidate.metadata;
      if (row.isin && !(live.length
        ? live.some((hit) => matchesIsinResult(hit, row, m.ticker, m.exchange))
        : known && known.some((item) => keyOf(item) === keyOf(candidate)))) return;
      options.set(keyOf(candidate), { ticker: candidate, detail: listingChoiceDetail(m) });
    };
    if (ticker) offer(ticker);
    if ("choices" in answer) for (const option of answer.choices) offer(option.ticker);
    for (const other of peers) if (other.ticker) offer(other.ticker);
    for (const hit of live) {
      const venue = venueOf(hit);
      if (listingMismatch(row, hit.symbol, venue, hit.currency) || options.has(importListingKey(hit.symbol, venue))) continue;
      if (!peers.some((peer) => !listingMismatch(peer.row, hit.symbol, venue, hit.currency))) continue;
      const { ticker: candidate, created } = await upsertSnapshotListing(snapshot, hit);
      if (created && !candidate.metadata.isin) candidate.metadata.isin = row.isin!;
      offer(candidate);
    }
    const protectedKeys = new Set(peers.flatMap((other) => other.ticker ? [keyOf(other.ticker)] : []));
    if (!options.size) {
      // The ISIN can link a symbol to this security through a different venue
      // without verifying the venue in the file. Keep that link on failure.
      if ("error" in answer && protectedKeys.size) {
        resolutions.set(row.lookupSymbol, { ...answer, unavailable: [...protectedKeys] });
      }
      continue;
    }
    for (const item of validSaved) {
      if (agrees(row, item) && peers.some((peer) => agrees(peer.row, item))) protectedKeys.add(keyOf(item));
    }
    resolutions.set(row.lookupSymbol, {
      choices: [...options.values()],
      reason: `Confirm the listing for ${row.symbol} before combining it with other rows in the file.`,
      unavailable: [...protectedKeys].filter((key) => !options.has(key)),
    });
  }
}

export async function lookUpFilePositions(
  positions: readonly FilePosition[],
  { tickers, store, dataProvider, listings, zeroSummaries, skippedGroups, skippedRows = [] }: {
    tickers?: ReadonlyMap<string, TickerRecord>;
    store: AppTickerRepositoryPort;
    dataProvider: DataProvider;
    listings?: ReadonlyMap<string, string>;
    zeroSummaries?: readonly IbkrZeroSummary[];
    skippedGroups?: readonly IbkrSkippedGroup[];
    /** The rows the parser left out, which can still be more of a position. */
    skippedRows?: readonly SkippedFileRow[];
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
  const targets = listings?.size ? listingTargets(positions, listings) : null;
  for (const position of positions) {
    const chosen = targets?.picked.get(position.lookupSymbol);
    if (chosen) ask(chosen, position.lookupSymbol);
    else if (!position.isin) ask(withVenue(position.ticker ?? position.lookupSymbol, position.exchange), position.lookupSymbol);
  }

  const isinAnswers = await searchIsins([...new Set(byIsin.map((row) => row.isin!))], dataProvider);
  const conflicts: ListingConflict[] = [];
  const answered = new Set<string>();
  const resolveQueries = async () => {
    if (!queries.size) return;
    for (const lookup of await resolveTickersForCli([...queries.keys()], snapshot, dataProvider, undefined, { ...options, currentSnapshot: true })) {
      const keys = queries.get(lookup.input) ?? [lookup.input];
      const set = (resolution: { error: string }) => {
        for (const key of keys) {
          // An ISIN answer that already refused the row stays the reason, with why its symbol did not settle it either.
          const refused = resolutions.get(key);
          resolutions.set(key, refused && "error" in refused ? { ...refused, error: `${refused.error} ${resolution.error}` } : resolution);
        }
      };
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
        let isinElsewhere = false;
        if (position.isin) {
          const { ticker: symbol } = ticker.metadata;
          const exchange = portfolioExchange(ticker.metadata);
          if (exchange === null) {
            resolutions.set(key, { error: `Saved ticker ${symbol} has a malformed listing exchange.` });
            continue;
          }
          const answer = isinAnswers.get(position.isin);
          const live = Array.isArray(answer) && answer.some(isLiveIsinResult);
          isinElsewhere = live && isinAnswerLacksVenue(answer, position) && !listingMismatch(position, symbol, exchange, ticker.metadata.currency);
          if (!live || isinElsewhere) {
            // The plan also has the target holdings and can check saved ISIN evidence.
            isinFallback = targets?.picked.has(key) || answered.has(key) ? "confirmed" : "symbol";
          } else if (!answer.some((row) => matchesIsinResult(row, position, symbol, exchange))) {
            if (!resolutions.has(key)) {
              resolutions.set(key, { error: `${lookup.input} does not match the file's listing for ISIN ${position.isin}.`, evidence: ticker });
            }
            continue;
          }
        }
        noteUnsaved(ticker);
        resolutions.set(key, {
          ticker, notes: change ? [change] : [], ...(isinFallback ? { isinFallback } : {}), ...(isinElsewhere ? { isinElsewhere } : {}),
        });
      }
    }
    queries.clear();
  };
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
      // Keep a sole rejected hit as read-only Flex overlap evidence. Never retry a contradictory ISIN answer as
      // an unconstrained symbol lookup. An answer without the file's venue contradicts nothing: the file's own
      // listing is looked up there, and the row stays refused unless that agrees with every field it gives.
      const evidence = position.ibkrEvidence?.length && choice.candidate
        ? (await upsertSnapshotListing(snapshot, choice.candidate)).ticker
        : undefined;
      resolutions.set(position.lookupSymbol, { error: choice.reason, evidence });
      if (position.ticker && Array.isArray(answer) && isinAnswerLacksVenue(answer, position)) {
        ask(withVenue(position.ticker, position.exchange), position.lookupSymbol);
      }
    } else if (position.ticker) {
      // Search knows no listing of the ISIN (or could not answer): the ticker beside it is looked up instead.
      ask(withVenue(position.ticker, position.exchange), position.lookupSymbol);
    } else {
      resolutions.set(position.lookupSymbol, {
        error: answer instanceof Error ? `Could not look up ISIN ${isin}: ${errorMessage(answer, "the search failed")}` : `No listing found for ISIN ${isin}.`,
      });
    }
  }

  await resolveQueries();
  await reconcileListings(positions, resolutions, targets?.picked, savedBefore, isinAnswers, snapshot);

  // A shared override can only be assigned once all automatic choices are known.
  for (const [key, { listing, positions: named }] of targets?.shared ?? []) {
    const waiting = named.filter((position) => {
      const resolution = resolutions.get(position.lookupSymbol);
      if (!resolution || answered.has(position.lookupSymbol)) return false;
      if ("choices" in resolution) return true;
      // The plan asks to confirm a listing no ISIN evidence backs, so it waits for a choice too.
      return "ticker" in resolution && resolution.isinFallback === "symbol" && !savedBefore.some((saved) =>
        saved.metadata.isin?.toUpperCase() === position.isin && listingGroupKey(saved) === listingGroupKey(resolution.ticker));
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
    ? await resolveValidationListings(needZeros ? zeros : [], needSkipped ? skipped : [], snapshot, dataProvider, isinAnswers)
    : new Map<string, readonly TickerRecord[]>();
  for (const [code, listings] of await resolveCodeListings(
    positions, skippedRows, [...skipped, ...positions.filter((position) => !("ticker" in (resolutions.get(position.lookupSymbol) ?? {})))], savedBefore, isinAnswers, snapshot, dataProvider,
  )) {
    zeroSummaryResolutions.set(code, listings);
  }
  if (zeroSummaryResolutions.size) {
    attachZeroSummaryResolutions(resolutions, zeroSummaryResolutions);
  }
  return { resolutions, ...(zeroSummaryResolutions.size ? { zeroSummaryResolutions } : {}), unsaved, conflicts };
}
