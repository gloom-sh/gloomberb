import { errorMessage } from "../../../utils/errors";
import { logFailure } from "../../../utils/log-failure";
import { quoteTradingDay } from "../../../market-data/quotes/day-range";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DataTableCell, DataTableVisibleRange, PaneFooterSegment } from "../../../components";
import { footerTimeText, savedCopyFooterSegment } from "../../../components/layout/pane/footer/model";
import { oldestSavedCopyAt, savedCopyAt } from "../../../data/saved-copies";
import { useQuoteEntries } from "../../../market-data/hooks";
import { getRegularSessionDisplay, quoteDotMarketState, quoteHeadlineTime, quoteSessionColor, quoteSessionLabel, type QuoteSessionState } from "../../../market-data/market/status";
import type { InstrumentRef } from "../../../market-data/request-types";
import type { QueryEntry } from "../../../market-data/result-types";
import { buildQuoteKey, resolveEntryData } from "../../../market-data/selectors";
import { useAppVisible, usePaneVisible } from "../../../state/app/activity";
import { useQuoteStreaming } from "../../../state/hooks/quote-streaming";
import { colors, priceColor } from "../../../theme/colors";
import type { MarketDataRequestContext, QuoteBatchResult, QuoteSubscriptionTarget } from "../../../types/data-provider";
import type { Quote } from "../../../types/financials";
import { MISSING_VALUE, formatPercentRaw } from "../../../utils/format";
import { useAssetData } from "../../runtime";
import { formatReaderClock, readerDate } from "../../../utils/utc-time";
import { t, tf } from "../../../i18n";

export interface BoardQuoteState {
  quote: Quote | null;
  loading: boolean;
  error: string | null;
  /** The quote is the last good one, kept because the newest load returned nothing. */
  stale: boolean;
  /** When the board's own load last answered this symbol with a current quote. */
  answeredAt?: number;
}

export type BoardQuoteMap = Map<string, BoardQuoteState>;

export interface QuoteBoardOptions {
  /** Stream the board over the shared quote feed. Off, the snapshot poll carries every symbol. */
  liveStreaming?: boolean;
  /**
   * Symbols on screen, including any overscan. They stream at full rate and
   * rank first when the plan caps how many symbols one client may stream;
   * the rest of the board streams at the off-screen cadence. Omitted, every
   * symbol counts as on screen.
   */
  visibleSymbols?: ReadonlySet<string> | null;
  selectedSymbol?: string | null;
  /** Snapshot poll cadence for on-screen symbols the stream is not carrying. */
  fallbackIntervalMs?: number;
  /**
   * Paint each listed symbol's cached quote, however old, as the network is asked, and refresh the
   * listed symbols in a few batches at once.
   */
  cacheFirst?: boolean;
  /**
   * With `cacheFirst`, the symbols the board lists now (after its search and
   * collapsed sections): only these are fetched, and the others keep their
   * cached quote until they are listed. Omitted, every symbol is listed.
   * Keep the reference stable until its contents change.
   */
  listedSymbols?: ReadonlySet<string> | null;
  /** How long a cache-first refresh waits for one batch, and for each symbol it asks for alone. */
  refreshTimeoutMs?: number;
}

/**
 * The snapshot poll covers what the stream cannot: symbols the plan's stream cap evicted, listings no
 * live feed carries, and a dropped connection.
 */
const QUOTE_BOARD_FALLBACK_MS = 60_000;
/** An open market the stream has not moved for this long is polled as well. */
const STREAM_SILENCE_MS = 3 * 60_000;
/** The feed answers a new subscription with a snapshot; give it this long before polling around it. */
const STREAM_CONNECT_GRACE_MS = 10_000;
/** A dropped stream's symbols are asked for within this long, each client at a random moment in it. */
const STREAM_DROP_REFRESH_SPREAD_MS = 5_000;

/** A cache-first refresh splits the listed symbols into at most this many batches, sent at once. */
const QUOTE_REFRESH_BATCHES = 4;
/** And sends no batch smaller than this, so a short list is one request. */
const QUOTE_REFRESH_MIN_BATCH = 8;
/** A batch still unanswered after this long is given up and its rows keep their cached quote. */
const QUOTE_REFRESH_TIMEOUT_MS = 5_000;

const EMPTY_STATE: BoardQuoteState = { quote: null, loading: false, error: null, stale: false };

function boardInstrument(symbol: string): InstrumentRef {
  return { symbol, exchange: "" };
}

/** A price its source answered as its last, not a current one. A listing that no longer trades has nothing newer. */
function isFlaggedStale(quote: Quote): boolean {
  return quote.stale === true && !quote.delisting;
}

/** What a load hands the board for a symbol. */
type LoadedQuoteState = BoardQuoteState & { interim?: true };
type LoadedQuoteMap = Map<string, LoadedQuoteState>;

/**
 * A failed refresh must not blank a board that was showing prices a second ago: keep the last good
 * quote and mark it stale instead.
 */
function mergeQuotes(previous: BoardQuoteMap, loaded: LoadedQuoteMap): BoardQuoteMap {
  const next: BoardQuoteMap = new Map(previous);
  const now = Date.now();
  for (const [symbol, state] of loaded) {
    const kept = previous.get(symbol)?.quote ?? null;
    if (state.interim) {
      if (!kept) next.set(symbol, { ...(previous.get(symbol) ?? EMPTY_STATE), quote: state.quote, loading: true, stale: true });
      continue;
    }
    const current = state.quote && !isFlaggedStale(state.quote) ? state.quote : null;
    const retained = current ?? (state.quote && (state.quote.lastUpdated ?? 0) >= (kept?.lastUpdated ?? 0) ? state.quote : kept);
    next.set(symbol, {
      quote: retained,
      loading: false,
      error: state.error,
      stale: !current && retained !== null,
      ...(current ? { answeredAt: now } : {}),
    });
  }
  return next;
}

function finitePrice(quote: Quote | null): quote is Quote {
  return !!quote && typeof quote.price === "number" && Number.isFinite(quote.price);
}

/**
 * Whether the stream is keeping a symbol current: it delivered since this subscription started (the
 * server sends a snapshot on subscribe, so a quiet closed market still counts), the connection has not marked it stale, and an open market has not gone silent.
 */
export function isStreamCarryingQuote(
  entry: QueryEntry<Quote> | undefined,
  subscriptionStartedAt: number,
  now: number,
): boolean {
  const quote = resolveEntryData(entry);
  if (!finitePrice(quote) || quote.stale === true) return false;
  const receivedAt = quote.receivedAt;
  if (typeof receivedAt !== "number" || !Number.isFinite(receivedAt) || receivedAt < subscriptionStartedAt) return false;
  return quote.marketState !== "REGULAR" || now - receivedAt <= STREAM_SILENCE_MS;
}

/** The newer of the board's snapshot and the shared feed's quote, per symbol. */
export function overlayStreamQuote(base: BoardQuoteState, streamed: Quote | null): BoardQuoteState {
  if (!finitePrice(streamed)) return base;
  const baseTime = base.quote?.lastUpdated ?? 0;
  const streamedTime = streamed.lastUpdated ?? 0;
  if (base.quote && streamedTime < baseTime) return base;
  // The feed's entry opens on a saved copy; the board's own answer replaces it, though a closed market has nothing newer.
  if (base.answeredAt != null && streamedTime === baseTime && savedCopyAt(streamed) != null) return base;
  const baseDay = base.quote ? quoteTradingDay(base.quote) : null;
  const streamedDay = quoteTradingDay(streamed);
  if (streamedTime === baseTime && baseDay != null && streamedDay != null && streamedDay < baseDay) return base;
  const laterSession = baseDay != null && streamedDay != null && streamedDay > baseDay;
  const sessionChanged =
    (base.quote?.changeSessionDate != null && streamed.changeSessionDate != null && streamed.changeSessionDate !== base.quote.changeSessionDate)
    || (baseDay != null && streamedDay != null && streamedDay !== baseDay);
  const preserveHistoryBaseline =
    base.quote != null
    && !sessionChanged
    && streamedTime === baseTime
    && streamed.price === base.quote.price
    && base.quote.previousCloseSource === "history"
    && streamed.previousCloseSource !== "history";
  const effectiveStreamed = preserveHistoryBaseline
    ? {
      ...streamed,
      previousClose: base.quote!.previousClose,
      previousCloseDate: base.quote!.previousCloseDate,
      previousCloseSource: base.quote!.previousCloseSource,
      change: base.quote!.change,
      changePercent: base.quote!.changePercent,
    }
    : streamed;
  if (effectiveStreamed.stale === true && base.quote && !base.stale && base.answeredAt != null
    && base.answeredAt >= (effectiveStreamed.receivedAt ?? 0)) {
    return streamedTime > baseTime || laterSession ? { ...base, quote: { ...effectiveStreamed, stale: false }, error: null } : base;
  }
  if (base.quote === effectiveStreamed && !base.stale && base.error === null) return base;
  return { quote: effectiveStreamed, loading: base.loading, error: null, stale: effectiveStreamed.stale === true };
}

/** `promise`, or a timeout error once `timeoutMs` has passed (never, without one). */
function within<T>(promise: Promise<T>, timeoutMs: number | undefined, onLate?: (late: T) => void): Promise<T> {
  if (timeoutMs == null) return promise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (onLate) promise.then(onLate, logFailure("shared.use-quote-board", "Late board quote read failed"));
      reject(new Error("Quote refresh timed out"));
    }, timeoutMs);
  });
  return Promise.race([promise, timedOut]).finally(() => clearTimeout(timer));
}

/**
 * Quotes for `subset`, handed to `apply` as they land: the batch's answer at once, then each symbol it
 * left without a current quote, asked for alone into its own row.
 */
async function requestBoardQuotes(
  dataProvider: NonNullable<ReturnType<typeof useAssetData>>,
  subset: readonly string[],
  forceRefresh: boolean,
  apply: (loaded: LoadedQuoteMap) => void,
  timeoutMs?: number,
): Promise<void> {
  const askAlone = async (symbol: string, context: MarketDataRequestContext | undefined, fallback: Quote | null = null) => {
    const answered = (quote: Quote): BoardQuoteState => ({ quote, loading: false, error: null, stale: false });
    let state: BoardQuoteState;
    try {
      const request = dataProvider.getQuote(symbol, "", context);
      state = answered(await within(request, timeoutMs, (late) => apply(new Map([[symbol, answered(late)]]))));
    } catch (error: unknown) {
      state = { quote: fallback, loading: false, error: fallback ? null : errorMessage(error), stale: false };
    }
    apply(new Map([[symbol, state]]));
  };

  if (dataProvider.getQuotesBatch) {
    const applyBatch = async (results: QuoteBatchResult[]) => {
      const bySymbol = new Map(results.map((result) => [result.target.symbol, result]));
      const answered: LoadedQuoteMap = new Map();
      const followUps: QuoteBatchResult[] = [];
      for (const symbol of subset) {
        const result = bySymbol.get(symbol);
        if (result?.followUp) {
          followUps.push(result);
          continue;
        }
        answered.set(symbol, {
          quote: result?.quote ?? null,
          loading: false,
          error: result?.error ? errorMessage(result.error) : null,
          stale: false,
        });
      }
      // A symbol asked for again alone shows the batch's dated quote meanwhile on a row with none (a cold board), so
      // what reads its quote (a future's contract month, which FUT's returns read the contract's history by) starts
      // now rather than after a round trip. A row that has a quote keeps it (mergeQuotes).
      for (const result of followUps) {
        if (finitePrice(result.quote ?? null)) {
          answered.set(result.target.symbol, { quote: result.quote!, loading: true, error: null, stale: true, interim: true });
        }
      }
      if (answered.size > 0) apply(answered);
      await Promise.all(followUps.map((result) => askAlone(result.target.symbol, { cacheMode: result.followUp }, result.quote)));
    };
    const results = await within(dataProvider.getQuotesBatch(
      subset.map((symbol) => ({ symbol, exchange: "" })),
      { forceRefresh, deferFollowUps: true },
    ), timeoutMs, (late) => {
      applyBatch(late).catch(logFailure("shared.use-quote-board", "Apply late board quotes failed"));
    });
    await applyBatch(results);
    return;
  }

  const context = forceRefresh ? { cacheMode: "refresh" as const } : undefined;
  await Promise.all(subset.map((symbol) => askAlone(symbol, context)));
}

/** Cached quotes painted under a board that is already loading: a row takes one when it has none or an older one. */
function paintCachedQuotes(previous: BoardQuoteMap, cached: readonly { target: { symbol: string }; quote: Quote | null }[]): BoardQuoteMap {
  let next: BoardQuoteMap | null = null;
  for (const { target, quote } of cached) {
    const state = previous.get(target.symbol);
    if (!state || !finitePrice(quote)) continue;
    if (state.quote && (state.quote.lastUpdated ?? 0) >= (quote.lastUpdated ?? 0)) continue;
    next ??= new Map(previous);
    next.set(target.symbol, { ...state, quote, stale: !state.loading && (!state.quote || state.stale) });
  }
  return next ?? previous;
}

function inBatches(symbols: readonly string[]): string[][] {
  const size = Math.max(QUOTE_REFRESH_MIN_BATCH, Math.ceil(symbols.length / QUOTE_REFRESH_BATCHES));
  const batches: string[][] = [];
  for (let index = 0; index < symbols.length; index += size) batches.push(symbols.slice(index, index + size));
  return batches;
}

function sameBoard(left: BoardQuoteMap, right: BoardQuoteMap): boolean {
  if (left.size !== right.size) return false;
  const leftEntries = [...left];
  let index = 0;
  for (const [symbol, state] of right) {
    const [leftSymbol, leftState] = leftEntries[index++]!;
    if (leftSymbol !== symbol || leftState !== state) return false;
  }
  return true;
}

interface OverlayCacheEntry {
  base: BoardQuoteState;
  streamed: Quote | null;
  result: BoardQuoteState;
}

/** Quotes for a board of index, futures or FX symbols (world indices, futures, the movers index strip). */
export function useQuoteBoard(symbols: string[], options: QuoteBoardOptions = {}): {
  quotes: BoardQuoteMap;
  refresh: () => void;
} {
  const {
    liveStreaming = true,
    visibleSymbols = null,
    selectedSymbol = null,
    fallbackIntervalMs = QUOTE_BOARD_FALLBACK_MS,
    cacheFirst = false,
    listedSymbols = null,
    refreshTimeoutMs = QUOTE_REFRESH_TIMEOUT_MS,
  } = options;
  const dataProvider = useAssetData();
  const appVisible = useAppVisible();
  const paneVisible = usePaneVisible();
  const [snapshots, setSnapshots] = useState<BoardQuoteMap>(new Map());
  // A manual refresh can land after an in-flight poll, so only the newest
  // request is allowed to write.
  const fetchGenRef = useRef(0);
  const lastLoadAtRef = useRef(0);

  const targets = useMemo<QuoteSubscriptionTarget[]>(() => symbols.map((symbol) => {
    const selected = symbol === selectedSymbol;
    const visible = !visibleSymbols || visibleSymbols.has(symbol) || selected;
    return {
      symbol,
      exchange: "",
      surface: "screener",
      visible,
      selected,
      weight: selected ? 100 : visible ? 70 : 20,
    };
  }), [selectedSymbol, symbols, visibleSymbols]);
  useQuoteStreaming(targets, { enabled: liveStreaming });
  const instruments = useMemo(() => symbols.map(boardInstrument), [symbols]);
  const entries = useQuoteEntries(instruments);
  // Counted from when the feed could first answer this symbol set.
  const streamKey = `${appVisible && liveStreaming ? "live" : "off"}\u001f${symbols.join("\u001f")}`;
  const streamStartRef = useRef({ key: streamKey, at: Date.now() });
  if (streamStartRef.current.key !== streamKey) streamStartRef.current = { key: streamKey, at: Date.now() };

  const load = useCallback((forceRefresh: boolean, subset: readonly string[] = symbols) => {
    // A background top-up writes only if no full load started after it, and
    // never cancels one: a full load is what clears the loading markers.
    const background = subset !== symbols;
    if (!background) fetchGenRef.current += 1;
    const gen = fetchGenRef.current;
    lastLoadAtRef.current = Date.now();

    // A background top-up must not flash "loading" in the footer every minute.
    if (!background) {
      setSnapshots((prev) => {
        const next: BoardQuoteMap = new Map();
        for (const symbol of symbols) {
          next.set(symbol, { ...(prev.get(symbol) ?? EMPTY_STATE), loading: !!dataProvider });
        }
        return next;
      });
    }
    if (!dataProvider || subset.length === 0) return;

    requestBoardQuotes(dataProvider, subset, forceRefresh, (loaded) => {
      if (fetchGenRef.current !== gen) return;
      setSnapshots((prev) => mergeQuotes(prev, loaded));
    }).catch((error: unknown) => {
      if (fetchGenRef.current !== gen) return;
      const message = errorMessage(error);
      const failed: BoardQuoteMap = new Map(subset.map((symbol) => [
        symbol,
        { quote: null, loading: false, error: message, stale: false },
      ]));
      setSnapshots((prev) => mergeQuotes(prev, failed));
    });
  }, [dataProvider, symbols]);

  const listedRef = useRef(listedSymbols);
  listedRef.current = listedSymbols;
  // Symbols a cache-first board has asked the network for since its last full load.
  const requestedRef = useRef(new Set<string>());

  /**
   * Refreshes `subset` a few batches at once. Each batch's rows paint as it
   * answers, and a symbol it leaves to be asked for alone fills its own row
   * later; a batch or a symbol that fails or times out keeps its rows' cached
   * quotes.
   */
  const refreshInBatches = useCallback((subset: readonly string[], forceRefresh: boolean, gen: number) => {
    if (!dataProvider) return;
    const apply = (loaded: LoadedQuoteMap) => {
      if (fetchGenRef.current !== gen) return;
      setSnapshots((prev) => mergeQuotes(prev, loaded));
    };
    for (const batch of inBatches(subset)) {
      requestBoardQuotes(dataProvider, batch, forceRefresh, apply, refreshTimeoutMs)
        .catch((error: unknown) => apply(new Map(batch.map((symbol) => [
          symbol,
          { quote: null, loading: false, error: errorMessage(error), stale: false },
        ]))));
    }
  }, [dataProvider, refreshTimeoutMs]);

  /**
   * Paints `subset`'s cached quotes, however old. Asked after the refresh, so
   * the network request is on its way while the cache is read.
   */
  const paintFromCache = useCallback((subset: readonly string[], gen: number) => {
    if (!dataProvider?.getQuotesBatch || subset.length === 0) return;
    dataProvider.getQuotesBatch(subset.map((symbol) => ({ symbol, exchange: "" })), { cacheOnly: true })
      .then((cached) => {
        if (fetchGenRef.current !== gen) return;
        setSnapshots((prev) => paintCachedQuotes(prev, cached));
      })
      .catch(logFailure("shared.use-quote-board", "Paint cached board quotes failed"));
  }, [dataProvider]);

  /** The cache-first full load: the listed symbols' cached quotes at once, then from the network. */
  const loadCacheFirst = useCallback((forceRefresh: boolean) => {
    fetchGenRef.current += 1;
    const gen = fetchGenRef.current;
    lastLoadAtRef.current = Date.now();
    const listed = listedRef.current;
    const requested = symbols.filter((symbol) => !listed || listed.has(symbol));
    requestedRef.current = new Set(requested);
    setSnapshots((prev) => {
      const next: BoardQuoteMap = new Map();
      for (const symbol of symbols) {
        next.set(symbol, { ...(prev.get(symbol) ?? EMPTY_STATE), loading: !!dataProvider && requestedRef.current.has(symbol) });
      }
      return next;
    });
    if (!dataProvider || requested.length === 0) return;
    refreshInBatches(requested, forceRefresh, gen);
    if (!forceRefresh) paintFromCache(requested, gen);
  }, [dataProvider, paintFromCache, refreshInBatches, symbols]);

  const refresh = useCallback(() => (cacheFirst ? loadCacheFirst(true) : load(true)), [cacheFirst, load, loadCacheFirst]);

  useEffect(() => {
    if (cacheFirst) loadCacheFirst(false);
    else load(false);
    return () => {
      fetchGenRef.current += 1;
    };
  }, [cacheFirst, load, loadCacheFirst]);

  // A symbol listed for the first time since the last full load (a search
  // cleared, a section opened) is fetched then; the others keep what they have.
  const listedKey = listedSymbols ? [...listedSymbols].sort().join("\u001f") : null;
  useEffect(() => {
    if (!cacheFirst || !dataProvider) return;
    const listed = listedRef.current;
    const pending = symbols.filter((symbol) => (!listed || listed.has(symbol)) && !requestedRef.current.has(symbol));
    if (pending.length === 0) return;
    for (const symbol of pending) requestedRef.current.add(symbol);
    setSnapshots((prev) => {
      const next: BoardQuoteMap = new Map(prev);
      for (const symbol of pending) next.set(symbol, { ...(prev.get(symbol) ?? EMPTY_STATE), loading: true });
      return next;
    });
    refreshInBatches(pending, false, fetchGenRef.current);
    paintFromCache(pending, fetchGenRef.current);
  }, [cacheFirst, dataProvider, listedKey, paintFromCache, refreshInBatches, symbols]);

  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  useEffect(() => {
    if (!paneVisible || !dataProvider || symbols.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = () => {
      const now = Date.now();
      const due = symbols.filter((symbol) => {
        if (visibleSymbols && !visibleSymbols.has(symbol) && symbol !== selectedSymbol) return false;
        if (!liveStreaming) return true;
        const entry = entriesRef.current.get(buildQuoteKey(boardInstrument(symbol)));
        return !isStreamCarryingQuote(entry, streamStartRef.current.at, now);
      });
      if (due.length > 0) load(true, due);
      else lastLoadAtRef.current = now;
      schedule();
    };
    const schedule = () => {
      const due = lastLoadAtRef.current + fallbackIntervalMs;
      // Coming back into view resubscribes; the snapshot the feed sends on
      // subscribe usually lands before a poll would.
      const settled = liveStreaming
        ? streamStartRef.current.at + Math.min(STREAM_CONNECT_GRACE_MS, fallbackIntervalMs)
        : 0;
      timer = setTimeout(poll, Math.max(0, Math.max(due, settled) - Date.now()));
    };
    schedule();
    return () => {
      if (timer) clearTimeout(timer);
    };
  }, [dataProvider, fallbackIntervalMs, liveStreaming, load, paneVisible, selectedSymbol, symbols, visibleSymbols]);

  // The symbols whose feed quote reads stale: the stream went down while
  // their market trades. The board then runs as it does without streaming:
  // they are all asked for now, as a first load would, and the poll keeps
  // the ones on screen current. A row reads stale only when a refresh fails.
  const interrupted = useMemo(() => (liveStreaming
    ? symbols.filter((symbol) => resolveEntryData(entries.get(buildQuoteKey(boardInstrument(symbol))))?.stale === true).join("\u001f")
    : ""), [entries, liveStreaming, symbols]);
  useEffect(() => {
    if (!interrupted || !paneVisible || !dataProvider) return;
    // At a random moment within a few seconds, so clients a server restart dropped together do not ask together.
    const timer = setTimeout(() => {
      const now = Date.now();
      const due = interrupted.split("\u001f").filter((symbol) =>
        !isStreamCarryingQuote(entriesRef.current.get(buildQuoteKey(boardInstrument(symbol))), streamStartRef.current.at, now));
      if (due.length > 0) load(true, due);
    }, Math.random() * STREAM_DROP_REFRESH_SPREAD_MS);
    return () => clearTimeout(timer);
  }, [dataProvider, interrupted, load, paneVisible]);

  // Settings changes must affect rows and footer status in the same render,
  // including the frame before the next request effect starts. Unchanged
  // symbols keep their state object so memoized rows can skip the work.
  const overlayCacheRef = useRef(new Map<string, OverlayCacheEntry>());
  const previousQuotesRef = useRef<BoardQuoteMap>(new Map());
  const quotes = useMemo(() => {
    const cache = overlayCacheRef.current;
    const nextCache = new Map<string, OverlayCacheEntry>();
    const next: BoardQuoteMap = new Map();
    for (const symbol of symbols) {
      const base = snapshots.get(symbol);
      if (!base) continue;
      const streamed = resolveEntryData(entries.get(buildQuoteKey(boardInstrument(symbol))));
      const cached = cache.get(symbol);
      const result = cached && cached.base === base && cached.streamed === streamed
        ? cached.result
        : overlayStreamQuote(base, streamed);
      nextCache.set(symbol, { base, streamed, result });
      next.set(symbol, result);
    }
    overlayCacheRef.current = nextCache;
    const previous = previousQuotesRef.current;
    if (sameBoard(previous, next)) return previous;
    previousQuotesRef.current = next;
    return next;
  }, [entries, snapshots, symbols]);

  return { quotes, refresh };
}

/** Rows streamed beyond the visible window so a short scroll lands on live prices. */
const BOARD_STREAM_OVERSCAN = 4;
/** The same margin for the long scrolling tables that stream by window. */
const TABLE_STREAM_OVERSCAN = 8;
/** Before the table reports its window, stream what a full-height pane shows. */
export const INITIAL_STREAM_RANGE: DataTableVisibleRange = { start: 0, end: 40 };

/**
 * The rows a long table streams: those on screen plus overscan, and the
 * selected row wherever it is, so its detail stays live after a scroll.
 */
export function streamWindowRows<T>(
  rows: readonly T[],
  range: DataTableVisibleRange,
  selected: T | undefined,
): T[] {
  const window = rows.slice(Math.max(0, range.start - TABLE_STREAM_OVERSCAN), range.end + TABLE_STREAM_OVERSCAN);
  return selected && !window.includes(selected) ? [...window, selected] : window;
}

/**
 * The symbols of the rows on screen plus overscan, as a set that keeps its
 * identity while its contents do not change. `rowSymbols` holds one entry per
 * table row, null for section headers. Before the table reports its window
 * this returns null, which the board reads as "all on screen".
 */
export function useVisibleBoardSymbols(
  rowSymbols: readonly (string | null)[],
  range: DataTableVisibleRange | null,
  overscan = BOARD_STREAM_OVERSCAN,
): ReadonlySet<string> | null {
  const key = range
    ? rowSymbols
      .slice(Math.max(0, range.start - overscan), range.end + overscan)
      .filter((symbol): symbol is string => !!symbol)
      .join("\u001f")
    : null;
  return useMemo(() => (key == null ? null : new Set(key ? key.split("\u001f") : [])), [key]);
}

export interface QuoteBoardStatus {
  loading: number;
  /** Symbols showing their last good quote after a failed load. */
  stale: number;
  staleSymbol: string | null;
  /** Symbols with no quote to show at all. */
  unavailable: number;
  latestTs: number;
  /** When the oldest quote shown from a saved copy was saved; null when none is. Its refresh has failed once nothing is `loading`. */
  savedAt: number | null;
}

/** `nameOf` is what the board calls a row where that is not its feed's symbol: DXY, not DX-Y.NYB. */
export function quoteBoardStatus(quotes: BoardQuoteMap, nameOf?: (symbol: string) => string | undefined): QuoteBoardStatus {
  let loading = 0;
  let stale = 0;
  let staleSymbol: string | null = null;
  let unavailable = 0;
  let latestTs = 0;
  for (const [symbol, state] of quotes) {
    if (state.loading) loading += 1;
    // A row still waiting on its own read shows the batch's price meanwhile: it is loading, not stale, so a
    // picture taken before every read answers counts stale rows as the board's report does.
    if (state.stale && !state.loading) {
      stale += 1;
      staleSymbol = stale === 1 ? nameOf?.(symbol) ?? state.quote?.symbol ?? symbol : null;
    }
    else if (!state.quote && !state.loading) unavailable += 1;
    latestTs = Math.max(latestTs, state.quote?.lastUpdated ?? 0);
  }
  return { loading, stale, staleSymbol, unavailable, latestTs, savedAt: oldestSavedCopyAt(Array.from(quotes.values(), (state) => state.quote)) };
}

/** The quotes a board shows, for the footer's delayed clock (`useQuoteDelayFooter`). */
export function* boardQuotes(quotes: BoardQuoteMap): Generator<Quote | null> {
  for (const state of quotes.values()) yield state.quote;
}

/** What the ⚠ says of quotes older than they should be, by name when there is one. */
function staleQuotesNotice(count: number, symbol?: string | null): string {
  if (symbol) return tf("The quote for {symbol} is out of date.", { symbol });
  return count === 1 ? t("1 quote is out of date.") : tf("{count} quotes are out of date.", { count });
}

/** What the ⚠ says of listings with no quote to show. */
function unavailableQuotesNotice(count: number): string {
  return count === 1 ? t("1 quote could not be loaded.") : tf("{count} quotes could not be loaded.", { count });
}

/** Board footer status: everything here changes as loads succeed or fail. */
export function quoteBoardFooterInfo(status: QuoteBoardStatus): PaneFooterSegment[] {
  const info: PaneFooterSegment[] = [];
  if (status.loading > 0) info.push({ id: "loading", progress: true, parts: [{ text: "loading", tone: "muted" }] });
  if (status.stale > 0) {
    info.push({ id: "stale", notice: staleQuotesNotice(status.stale, status.staleSymbol), parts: [{ text: `${status.staleSymbol ?? status.stale} stale`, tone: "warning" }] });
  }
  if (status.unavailable > 0) {
    info.push({ id: "error", notice: unavailableQuotesNotice(status.unavailable), parts: [{ text: `${status.unavailable} unavailable`, tone: "warning" }] });
  }
  if (status.savedAt != null) {
    info.push(savedCopyFooterSegment("saved-copy", status.savedAt, Date.now(), status.loading > 0));
  } else if (status.latestTs > 0 && new Date(status.latestTs).toISOString().slice(0, 10) !== new Date().toISOString().slice(0, 10)) {
    // The newest quote's time when it is not from today, the UTC day a report's footer also counts by: today's board is not dated.
    info.push({ id: "fresh", quoteStatus: true, parts: [{ text: footerTimeText(status.latestTs), tone: "muted" }] });
  }
  return info;
}

/**
 * Board session indicator: one cell whose shape says the session as well as
 * its colour, so a narrow board without the session column still tells open
 * from closed without colour: open `●`, extended hours `◐`, closed `○`,
 * unknown `◌`. A closed market is muted, not red: on a weekend every row is
 * closed and nothing is wrong.
 */
function marketStatusDot(state: QuoteSessionState | undefined): { char: string; color: string } {
  switch (state) {
    case "REGULAR":
      return { char: "●", color: colors.positive };
    case "PRE":
    case "POST":
    case "PREPRE":
    case "POSTPOST":
    case "LUNCH":
      return { char: "◐", color: colors.warning };
    case "CLOSED":
      return { char: "○", color: colors.textMuted };
    default:
      return { char: "◌", color: colors.textMuted };
  }
}

const ERROR_MESSAGE_MAX_LENGTH = 48;

/**
 * The reason a board is empty, taken from the per-symbol errors the board
 * records. It speaks for the whole board, so a trailing "for ES=F" goes.
 */
export function boardErrorMessage(quotes: BoardQuoteMap): string | null {
  let total = 0;
  let unavailable = 0;
  let message: string | null = null;
  for (const [symbol, state] of quotes) {
    total += 1;
    if (state.quote || state.loading) continue;
    unavailable += 1;
    if (!message && state.error) {
      const suffix = ` for ${symbol}`;
      message = state.error.endsWith(suffix) ? state.error.slice(0, -suffix.length) : state.error;
    }
  }
  if (total === 0 || unavailable < total || !message) return null;
  return message.length > ERROR_MESSAGE_MAX_LENGTH
    ? `${message.slice(0, ERROR_MESSAGE_MAX_LENGTH - 1)}…`
    : message;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * 24-hour, on the reader's clock, which the TIME column's header names, so the
 * cell stays 5 wide and never clips. A quote from an earlier day there shows its
 * date instead, so a closed market's last print is not read as a time today.
 */
function formatQuoteTime(lastUpdated: number | undefined, now = Date.now()): string {
  if (!lastUpdated) return MISSING_VALUE;
  const day = readerDate(lastUpdated);
  if (day !== readerDate(now)) return `${Number(day.slice(8, 10))} ${MONTHS[Number(day.slice(5, 7)) - 1]}`;
  return formatReaderClock(lastUpdated);
}

/** The quote columns every board draws the same way. */
export type QuoteBoardCellKind = "status" | "price" | "change" | "changePercent" | "time";

export interface QuoteBoardCellFormat {
  /** Spell out the session instead of a colored dot. */
  sessionText?: boolean;
  /** The moment the status cell reads the venue's session at, in ms; the current time when omitted. */
  now?: number;
  useObservation?: boolean;
  /** Called with the quote at its headline: a finite price. */
  formatPrice: (quote: Quote) => string;
  /** Called with the quote at its headline: a finite change; the text carries its sign. */
  formatChange: (quote: Quote) => string;
}

/** Each quote's figures as the board shows them, cached so a held quote keeps one object. */
const boardHeadlines = new WeakMap<Quote, Quote>();

/**
 * The quote with its regular session's price and move (getRegularSessionDisplay),
 * as `ticker` reads it: after the close its close and move, never an extended
 * print, which a board of these columns has nowhere to show. Its time is that
 * price's (quoteHeadlineTime), as `quote` dates it.
 */
export function boardHeadlineQuote(quote: Quote): Quote {
  if (quote.futuresPriceKind) return quote;
  const cached = boardHeadlines.get(quote);
  if (cached) return cached;
  const display = getRegularSessionDisplay(quote);
  const lastUpdated = quoteHeadlineTime(quote);
  const headline = (!display || (display.price === quote.price && display.change === quote.change && display.changePercent === quote.changePercent))
    && lastUpdated === quote.lastUpdated
    ? quote
    : {
      ...quote,
      ...display ? { price: display.price, change: display.change ?? Number.NaN, changePercent: display.changePercent ?? Number.NaN } : {},
      lastUpdated,
    };
  boardHeadlines.set(quote, headline);
  return headline;
}

/** A row is loading while it has no quote yet, so none of its cells shows a no-data dash. */
export function isBoardRowLoading(state: BoardQuoteState | undefined): boolean {
  return !state?.quote && (state?.loading ?? true);
}

export function renderQuoteBoardCell(
  kind: QuoteBoardCellKind,
  state: BoardQuoteState | undefined,
  format: QuoteBoardCellFormat,
): DataTableCell {
  const quote = state?.quote && !format.useObservation ? boardHeadlineQuote(state.quote) : state?.quote;
  // One row must not mix a loading marker with a no-data marker.
  if (isBoardRowLoading(state)) return { text: kind === "status" ? "" : "…", color: colors.textDim };

  switch (kind) {
    case "status": {
      if (state?.stale && !state.loading) return { text: format.sessionText ? "STALE" : "!", value: "stale", color: colors.warning };
      if (format.sessionText) {
        return { text: quoteSessionLabel(quote, format.now) ?? MISSING_VALUE, color: quoteSessionColor(quote, colors, format.now) };
      }
      const dot = marketStatusDot(quoteDotMarketState(quote, format.now));
      // The dot is a picture; the export says which session it means.
      return { text: dot.char, value: quoteSessionLabel(quote, format.now), color: dot.color };
    }
    case "price":
      if (!quote || !Number.isFinite(quote.price)) return { text: MISSING_VALUE, color: colors.textDim };
      // A retained quote still beats a dash; dim it so stale is visible.
      return { text: format.formatPrice(quote), value: quote.price, color: state?.stale ? colors.textDim : undefined };
    case "change":
      if (!quote || !Number.isFinite(quote.change)) return { text: MISSING_VALUE, color: colors.textDim };
      // No raw value: a change is a difference of two prices, so its float noise would outlive the text.
      return { text: format.formatChange(quote), color: priceColor(quote.change) };
    case "changePercent":
      if (!quote || !Number.isFinite(quote.changePercent)) return { text: MISSING_VALUE, color: colors.textDim };
      return {
        text: formatPercentRaw(quote.changePercent),
        value: quote.changePercent,
        color: priceColor(quote.changePercent),
      };
    case "time":
      return {
        text: formatQuoteTime(quote?.lastUpdated),
        // A Date, so the export writes it whole and a rendered-view report dates the board by its quotes.
        value: quote?.lastUpdated ? new Date(quote.lastUpdated) : null,
        color: colors.textDim,
      };
  }
}
