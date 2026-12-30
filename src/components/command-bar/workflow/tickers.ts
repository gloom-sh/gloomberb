import { getLanguage, tf } from "../../../i18n";
import { collectionDisplayName } from "../../../i18n/workspace-names";
import { indexRootSuggestion, uncarriedIndexFor, uncarriedIndexLine } from "../../../tickers/index-roots";
import type { Dispatch } from "react";
import type { AppAction, AppState } from "../../../state/app/context";
import type { TickerSaveExpectation } from "../../../data/ticker-writes";
import type { AppTickerRepositoryPort } from "../../../core/app-service-ports";
import type { PluginRegistry } from "../../../plugins/registry";
import { isManualPortfolio } from "../../../portfolio/mutations";
import { findNamedCollection, readWatchlistArgument, watchlistMemberSymbol } from "../../../portfolio/collection-name";
import { orderWatchlistItems } from "../../../portfolio/watchlist-order";
import type { DataProvider } from "../../../types/data-provider";
import type { Portfolio, TickerRecord, Watchlist } from "../../../types/ticker";
import { AmbiguousTickerError, resolveTickerSearch, upsertTickerFromSearchResult } from "../../../tickers/search";
import { MAX_TICKER_LIST_SIZE, parseTickerListInput, TICKER_LIST_SEPARATOR } from "../../../tickers/list";
import { resolveTickerOpenTarget, type ExpectedListing, type TickerOpenTarget } from "../../../tickers/open-target";
import { resolvedTickerOpenKey } from "../../../tickers/saved-listing";
import { settleTypedListingKey } from "../../../tickers/listing-venues";
import { StagedTickerRepository } from "../../../cli/staged-tickers";
import { shortcutTickerArgument } from "../routes/root/ticker-first";
import { resolvedListingKey, tickerHasListingSuffix } from "../../../sources/listing-symbols";
import { isProviderBusy } from "../../../sources/provider-errors";
import { isSharedExchangeCode, parsePublicTickerKey, publicTickerKey, typedExchangeCode } from "../../../utils/exchanges";
import { logFailure } from "../../../utils/log-failure";

export interface SharedWorkflowDeps {
  dataProvider: DataProvider;
  tickerRepository: AppTickerRepositoryPort;
  pluginRegistry: PluginRegistry;
  dispatch: Dispatch<AppAction>;
  getState: () => AppState;
}

export type TickerInputDeps = SharedWorkflowDeps & {
  pendingTickers?: Map<string, { ticker: TickerRecord; created: boolean }>;
};

function publishTicker(deps: TickerInputDeps, ticker: TickerRecord, created: boolean) {
  const symbol = ticker.metadata.ticker;
  if (deps.pendingTickers) {
    // The row the app holds needs no publishing, and can be edited before the rest of the list is read.
    if (!created && deps.getState().tickers.get(symbol) === ticker) return;
    deps.pendingTickers.set(symbol, { ticker, created: created || !!deps.pendingTickers.get(symbol)?.created });
    return;
  }
  deps.dispatch({ type: "UPDATE_TICKER", ticker });
  if (created) deps.pluginRegistry.events.emit("ticker:added", { symbol, ticker });
}

export type CollectionKind = "watchlist" | "portfolio";
export type CollectionMembershipAction = "add" | "remove";

interface CollectionTargetOption {
  id: string;
  label: string;
  description?: string;
}

export interface ResolvedTickerInput extends Pick<TickerOpenTarget, "instrument" | "listing"> {
  symbol: string;
  ticker: TickerRecord;
  created: boolean;
  source: "local" | "provider";
  nameCollisionHint?: string;
}

function getTickerSearchContext(state: AppState, collectionId: string | null) {
  const activePortfolio = state.config.portfolios.find((portfolio) => portfolio.id === collectionId);
  return {
    preferBroker: true,
    interactive: true,
    brokerId: activePortfolio?.brokerId,
    brokerInstanceId: activePortfolio?.brokerInstanceId,
  };
}

/** Saves a provider listing as a ticker record, as the command bar does before a collection command. */
export async function materializeResolvedTicker(
  resolvedTicker: NonNullable<Awaited<ReturnType<typeof resolveTickerSearch>>>,
  deps: TickerInputDeps,
): Promise<ResolvedTickerInput> {
  if (resolvedTicker.kind === "local") {
    return {
      symbol: resolvedTicker.ticker.metadata.ticker,
      ticker: resolvedTicker.ticker,
      created: false,
      source: "local",
      nameCollisionHint: resolvedTicker.nameCollisionHint,
    };
  }

  const { ticker, created } = await upsertTickerFromSearchResult(
    deps.tickerRepository,
    resolvedTicker.result,
  );
  publishTicker(deps, ticker, created);

  return {
    symbol: ticker.metadata.ticker,
    ticker,
    created,
    source: "provider",
    nameCollisionHint: resolvedTicker.nameCollisionHint,
  };
}

function getCollectionOptions(
  state: AppState,
  kind: CollectionKind,
): Array<Portfolio | Watchlist> {
  if (kind === "watchlist") {
    return state.config.watchlists;
  }
  return state.config.portfolios.filter(isManualPortfolio);
}

export function getCollectionTargetOptions(
  state: AppState,
  kind: CollectionKind,
  action: CollectionMembershipAction,
  ticker: TickerRecord | null,
): CollectionTargetOption[] {
  const collections = getCollectionOptions(state, kind);
  const membershipIds = ticker
    ? new Set(kind === "watchlist" ? ticker.metadata.watchlists : ticker.metadata.portfolios)
    : new Set<string>();

  return collections
    .filter((collection) => {
      if (!ticker) return true;
      const isMember = membershipIds.has(collection.id);
      return action === "add" ? !isMember : isMember;
    })
    .map((collection) => {
      const label = collectionDisplayName(collection, state.config);
      return {
        id: collection.id,
        label,
        description: tf(action === "add" ? 'Add to "{name}"' : 'Remove from "{name}"', { name: label }),
      };
    });
}

export function resolvePreferredCollectionTarget(
  state: AppState,
  kind: CollectionKind,
  activeCollectionId: string | null,
  action: CollectionMembershipAction,
  ticker: TickerRecord | null,
): string | null {
  if (!activeCollectionId) return null;
  const options = getCollectionTargetOptions(state, kind, action, ticker);
  return options.some((option) => option.id === activeCollectionId) ? activeCollectionId : null;
}

export function resolveSoleCollectionTarget(
  state: AppState,
  kind: CollectionKind,
  action: CollectionMembershipAction,
  ticker: TickerRecord | null,
): string | null {
  const options = getCollectionTargetOptions(state, kind, action, ticker);
  return options.length === 1 ? options[0]!.id : null;
}

export async function resolveTickerInput(
  rawInput: string | undefined,
  activeTicker: string | null,
  collectionId: string | null,
  deps: TickerInputDeps,
  options: {
    expectedListing?: ExpectedListing;
    throwUnresolved?: boolean;
    preserveListingKey?: boolean;
    includeNameCollisionHint?: boolean;
  } = {},
): Promise<ResolvedTickerInput | null> {
  const state = deps.getState();
  let resolvedTicker;
  try {
    let query = rawInput?.trim() || activeTicker || "";
    // The ticker already in focus is its saved row, never its key read as typed (VOD on LSE as the US line).
    const activeRow = !rawInput?.trim() && !!activeTicker && state.tickers.has(activeTicker);
    // An index no source carries (TOPIX) is no fund that tracks it: interactive callers open ticker search, which lists them.
    if (uncarriedIndexFor(query)) return null;
    // A row saved under the very key typed is what it means (`resolveTickerOpenTarget`).
    if (options.preserveListingKey && !activeRow && !state.tickers.has(query.toUpperCase())) {
      // 7203:TSE is the venue its symbol trades on among those TSE names, kept as 7203:JPX would be.
      query = await settleTypedListingKey(query, {
        store: { loadTicker: (key) => deps.tickerRepository.loadTicker(key), loadAllTickers: async () => [...state.tickers.values()] },
        dataProvider: deps.dataProvider,
      });
    }
    const namedVenue = !!parsePublicTickerKey(query).exchange && !isSharedExchangeCode(typedExchangeCode(query));
    if (options.preserveListingKey && !activeRow && (namedVenue || tickerHasListingSuffix(query.toUpperCase()))) {
      // Commands and incoming layouts must preserve the same validated listing
      // key, including when the repository already stores a bare-symbol holding.
      const target = await resolveTickerOpenTarget({
        query: state.tickers.has(query.toUpperCase()) ? query : publicTickerKey(query),
        expectedListing: options.expectedListing,
        tickers: state.tickers,
        dataProvider: deps.dataProvider,
        tickerRepository: deps.tickerRepository,
        searchContext: getTickerSearchContext(state, collectionId),
      });
      if (!target) return null;
      const source = state.tickers.has(target.symbol) ? "local" : "provider";
      publishTicker(deps, target.ticker, target.created);
      return { ...target, source };
    }
    resolvedTicker = await resolveTickerSearch({
      query: rawInput,
      activeTicker,
      tickers: state.tickers,
      dataProvider: deps.dataProvider,
      searchContext: getTickerSearchContext(state, collectionId),
      includeNameCollisionHint: options.includeNameCollisionHint,
      savedRow: activeRow,
    });
  } catch (error) {
    // Interactive callers already open ticker search for unresolved input: it
    // offers the listings, and says so when search is too busy to answer.
    if ((error instanceof AmbiguousTickerError || isProviderBusy(error)) && !options.throwUnresolved) return null;
    // The caller says the listing it asked for could not be verified, whichever step failed.
    if (options.expectedListing) {
      logFailure("command-bar", "Could not verify the expected listing")(error);
      return null;
    }
    throw error;
  }
  if (!resolvedTicker) return null;
  return materializeResolvedTicker(resolvedTicker, deps);
}

export async function resolveTickerInputOrThrow(
  rawInput: string | undefined,
  activeTicker: string | null,
  collectionId: string | null,
  deps: TickerInputDeps,
  options: { preserveListingKey?: boolean; includeNameCollisionHint?: boolean } = {},
): Promise<ResolvedTickerInput> {
  const resolved = await resolveTickerInput(rawInput, activeTicker, collectionId, deps, { ...options, throwUnresolved: true });
  if (!resolved) {
    const typed = rawInput ?? activeTicker ?? "";
    // An index no source carries (TOPIX) says so and names its funds; a bare index root (VIX) is quoted as ^VIX.
    const index = uncarriedIndexFor(typed);
    if (index) throw new Error(uncarriedIndexLine(index));
    const suggestion = indexRootSuggestion(typed.trim());
    throw new Error(`No ticker match found for "${typed}".${suggestion ? ` ${suggestion}` : ""}`);
  }
  return resolved;
}

/** The ticker with the collection added to or removed from it; `changed` is false when it already was as asked. */
export function withCollectionMembership(
  ticker: TickerRecord,
  kind: CollectionKind,
  action: CollectionMembershipAction,
  collectionId: string,
): { changed: boolean; ticker: TickerRecord } {
  const field = kind === "watchlist" ? "watchlists" : "portfolios";
  const currentValues = ticker.metadata[field];
  const nextValues = action === "add"
    ? (currentValues.includes(collectionId) ? currentValues : [...currentValues, collectionId])
    : currentValues.filter((entry) => entry !== collectionId);

  if (nextValues.length === currentValues.length && nextValues.every((entry, index) => entry === currentValues[index])) {
    return { changed: false, ticker };
  }

  return {
    changed: true,
    ticker: {
      ...ticker,
      metadata: {
        ...ticker.metadata,
        [field]: nextValues,
      },
    },
  };
}

export async function applyCollectionMembershipChange(
  ticker: TickerRecord,
  kind: CollectionKind,
  action: CollectionMembershipAction,
  collectionId: string,
  deps: SharedWorkflowDeps,
  snapshot?: TickerSaveExpectation,
): Promise<{ changed: boolean; ticker: TickerRecord }> {
  const result = withCollectionMembership(ticker, kind, action, collectionId);
  if (!result.changed) return result;

  if (!snapshot) {
    await deps.tickerRepository.saveTicker(result.ticker);
    deps.dispatch({ type: "UPDATE_TICKER", ticker: result.ticker });
    return result;
  }
  const saved = await deps.tickerRepository.saveTicker(result.ticker, snapshot, deps.getState) ?? result.ticker;
  deps.dispatch({ type: "UPDATE_TICKER", ticker: saved });
  return { changed: true, ticker: saved };
}

/** Only interactive QQ reads localize the note. Other commands keep the same text as fn. */
export interface TickerListReading {
  minimum?: number;
  maximum?: number;
  paneId?: string;
  notes?: string[];
  onTruncated?: (note: string) => void;
}

/** Empty watchlists fall through to ordinary ticker input. */
export function findPopulatedWatchlist(rawInput: string, state: AppState) {
  const watchlist = /[,;\n]/.test(rawInput) ? null : findNamedCollection(state.config.watchlists, rawInput);
  if (!watchlist) return null;
  const members = [...state.tickers.values()].filter((ticker) => ticker.metadata.watchlists.includes(watchlist.id));
  return members.length ? { watchlist, members } : null;
}

export async function resolveTickerListInput(...args: Parameters<typeof prepareTickerListInput>): Promise<string[]> {
  const list = await prepareTickerListInput(...args);
  await list.commit?.();
  return list.symbols;
}

/** A list as read. Nothing of it is saved until `commit`, once the pane or setting it is for is accepted. */
export interface PreparedTickerList {
  symbols: string[];
  /** Reads the list's unsaved tickers as saved ones, and holds back whatever else is saved through it for `commit`. */
  lookup?: TickerInputDeps;
  commit?: () => Promise<void>;
}

/** Reads a list and saves nothing. */
export async function prepareTickerListInput(
  rawInput: string,
  collectionId: string | null,
  deps: SharedWorkflowDeps,
  keepToken?: (token: string) => boolean,
  reading?: TickerListReading,
): Promise<PreparedTickerList> {
  const minimum = reading?.minimum ?? 1;
  function checkCount(count: number) {
    if (count < minimum) throw new Error(tf("Enter at least {minimum} tickers.", { minimum }));
  }

  // A watchlist's name stands for its symbols, as `fn` reads it (`SIW HY3`), with the note saying so.
  const named = findPopulatedWatchlist(rawInput, deps.getState());
  if (named) {
    const { watchlist } = named;
    const members = orderWatchlistItems(watchlist, named.members, (ticker) => ticker.metadata.ticker)
      .map((ticker) => watchlistMemberSymbol(ticker.metadata));
    const read = readWatchlistArgument(rawInput, watchlist, members, reading?.maximum);
    const total = members.length;
    const limit = read.symbols.length;
    const truncated = limit < total;
    let note = read.note;
    if (reading?.paneId === "quote-monitor" && getLanguage() === "zh-CN") {
      const name = watchlist.name;
      note = truncated
        ? tf("Using the first {limit} of {total} tickers from watchlist {name}.", { limit, total, name })
        : tf("Using {total} tickers from watchlist {name}.", { total, name });
    }
    reading?.notes?.push(note);
    if (truncated) reading?.onTruncated?.(note);
    if (minimum <= 1) return { symbols: read.symbols };
    const distinct = new Map<string, string>();
    for (const symbol of read.symbols) {
      const key = resolvedListingKey(symbol);
      if (!distinct.has(key)) distinct.set(key, symbol);
    }
    checkCount(distinct.size);
    return { symbols: [...distinct.values()] };
  }

  // A function that takes more than ten (QQ) reads its own cap, as `fn` does.
  const input = rawInput.split(TICKER_LIST_SEPARATOR).map((word) => shortcutTickerArgument(word, "ticker-list")).join(" ");
  const tokens = parseTickerListInput(input, reading?.maximum ?? MAX_TICKER_LIST_SIZE);
  checkCount(tokens.length);

  // The first lookup may create a MIC row before a later alias, ambiguity or failure
  // makes the list invalid. Stage both the writes and their notifications.
  const staged = new StagedTickerRepository(deps.tickerRepository);
  const pendingTickers = new Map<string, { ticker: TickerRecord; created: boolean }>();
  const lookup: TickerInputDeps = {
    ...deps,
    tickerRepository: staged,
    pendingTickers,
    // A later ticker reads the rows the earlier ones found, as it would once they were saved.
    getState() {
      const state = deps.getState();
      if (pendingTickers.size === 0) return state;
      const tickers = new Map(state.tickers);
      for (const [symbol, { ticker }] of pendingTickers) tickers.set(symbol, ticker);
      return { ...state, tickers };
    },
  };
  const symbols: string[] = [];
  const seen = new Set<string>();
  const rows = new Set<string>();
  for (const token of tokens) {
    if (keepToken?.(token)) {
      if (!seen.has(token)) symbols.push(token);
      seen.add(token);
      continue;
    }
    const { symbol: row, ticker } = await resolveTickerInputOrThrow(token, null, collectionId, lookup, { preserveListingKey: true });
    // A list keeps only keys, so a listing typed with its venue keeps it where the saved row's key leaves it out (VOD on LSE).
    const symbol = parsePublicTickerKey(token).exchange || tickerHasListingSuffix(token) ? resolvedTickerOpenKey(ticker) : row;
    const key = minimum > 1 ? resolvedListingKey(row, ticker.metadata.exchange) : symbol;
    if (seen.has(key)) {
      if (!rows.has(row)) {
        staged.discard(row);
        pendingTickers.delete(row);
      }
      continue;
    }
    seen.add(key);
    rows.add(row);
    symbols.push(symbol);
  }

  checkCount(symbols.length);
  return {
    symbols,
    lookup,
    async commit() {
      const outdated = await staged.discardOutdated();
      await staged.commit();
      for (const [symbol, { created }] of pendingTickers) {
        const saved = await deps.tickerRepository.loadTicker(symbol);
        // A ticker deleted while the list was looked up stays deleted: the pane reads its symbol without one.
        if (saved) publishTicker(deps, saved, created && !outdated.has(symbol));
      }
    },
  };
}
