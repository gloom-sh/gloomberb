import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getSharedRegistry } from "../../plugins/registry";
import { useAppDispatch, useAppGetState, useAppSelector } from "../app/context";
import { AmbiguousTickerError } from "../../tickers/search";
import { collectUniqueTickerSymbols } from "../../tickers/tokenizer";
import { resolveInlineTickerTarget } from "../../tickers/inline-target";
import { indexSymbolForCashtag } from "../../tickers/terminal-codes";
import { useQuoteStreaming } from "./quote-streaming";
import {
  inlineTickerQuoteFailures,
  inlineTickerResolutionFailures,
  type InlineTickerFailureKind,
} from "./inline-ticker-failures";
import { getSharedMarketDataCoordinator, resolveEntryValue } from "../../market-data/coordinator";
import { useQuoteEntries } from "../../market-data/hooks";
import { instrumentFromTicker, type InstrumentRef } from "../../market-data/request-types";
import { buildQuoteKey } from "../../market-data/selectors";
import type { QueryEntry } from "../../market-data/result-types";
import type { AppAction } from "../app/context";
import { fireAndForget } from "../../utils/fire-and-forget";
import type { PluginRegistry } from "../../plugins/registry";
import type { Quote, TickerFinancials } from "../../types/financials";
import type { TickerRecord } from "../../types/ticker";
import { TICKER_RESEARCH_PANE_ID } from "../../types/config";

/**
 * `ambiguous` is not a failure to show as one: the symbol resolved to several listings, so the badge
 * stays a badge and opening it asks which listing was meant.
 */
type InlineTickerStatus = "loading" | "ready" | "ambiguous" | "missing";

export interface InlineTickerCatalogEntry {
  status: InlineTickerStatus;
  ticker: TickerRecord | null;
  quote: Quote | null;
  /**
   * Set by `badgeQuotes`: the badge reads its own live quote, and `quote` is
   * only the price known when the catalog was built (enough to size a layout).
   */
  liveBadge?: boolean;
}

export interface UseInlineTickersOptions {
  liveQuotes?: boolean;
  /** How long a badge must stay mounted before it resolves anything. */
  settleMs?: number;
  /** Leave live prices to the badges. */
  badgeQuotes?: boolean;
}

/**
 * Badges print the day's change rounded to 0.1%, so they gain nothing from the fast lane a portfolio
 * row or a detail price gets.
 */
const INLINE_TICKER_STREAM_WEIGHT = 20;

const NO_INSTRUMENTS: InstrumentRef[] = [];
const resolutionInFlight = new Map<string, Promise<TickerRecord | null>>();
const quoteInFlight = new Map<string, Promise<void>>();
/**
 * The ticker a cashtag resolved to when the key differs ($7203:TSE opens 7203:JPX),
 * or when the cashtag had to choose between an index and a stock.
 */
const listingKeys = new Map<string, string>();

function tickerKey(symbol: string): string | undefined {
  return listingKeys.get(symbol) ?? (indexSymbolForCashtag(symbol) ? undefined : symbol);
}

/** The saved ticker a badge's symbol stands for: its own, or the listing its tag resolved to. */
function badgeTicker(tickers: ReadonlyMap<string, TickerRecord>, symbol: string): TickerRecord | null {
  const key = tickerKey(symbol);
  return key ? tickers.get(key) ?? null : null;
}

function normalizeSymbols(texts: readonly string[]): string[] {
  return collectUniqueTickerSymbols(texts);
}

function quoteFailureKind(entry: QueryEntry<Quote> | undefined): InlineTickerFailureKind {
  const reasonCode = entry?.error?.reasonCode;
  return reasonCode === "NOT_FOUND" || reasonCode === "BAD_MAPPING" || reasonCode === "NO_DATA"
    ? "unknown"
    : "error";
}

interface InlineTickerContext {
  tickers: ReadonlyMap<string, TickerRecord>;
  financials: ReadonlyMap<string, TickerFinancials>;
  dispatch: (action: AppAction) => void;
  registry: PluginRegistry | undefined;
}

function resolveBadgeTicker(
  symbol: string,
  { tickers, dispatch, registry }: Pick<InlineTickerContext, "tickers" | "dispatch" | "registry">,
): Promise<TickerRecord | null> {
  if (!registry) return Promise.resolve(null);
  const pending = resolutionInFlight.get(symbol);
  if (pending) return pending;

  const resolution = resolveInlineTickerTarget({
    query: symbol, tickers, dataProvider: registry.marketData, tickerRepository: registry.tickerRepository,
  }).then((target) => {
    if (!target) {
      inlineTickerResolutionFailures.record(symbol, "unknown");
      return null;
    }
    const { ticker, created } = target;
    const key = ticker.metadata.ticker;
    if (key !== symbol || indexSymbolForCashtag(symbol)) listingKeys.set(symbol, key);
    else listingKeys.delete(symbol);
    if (tickers.get(key) !== ticker) dispatch({ type: "UPDATE_TICKER", ticker });
    if (created) registry.events.emit("ticker:added", { symbol: key, ticker });
    inlineTickerResolutionFailures.clear(symbol);
    return ticker;
  }).catch((error: unknown) => {
    inlineTickerResolutionFailures.record(symbol, error instanceof AmbiguousTickerError ? "ambiguous" : "error");
    return null;
  }).finally(() => {
    resolutionInFlight.delete(symbol);
  });
  resolutionInFlight.set(symbol, resolution);
  return resolution;
}

interface QuoteRequest {
  instrument: InstrumentRef;
  context: InlineTickerContext;
}

/** Every badge in a table is its own component asking for its own symbol. */
let pendingQuoteBatch: { requests: Map<string, QuoteRequest>; promise: Promise<void> } | null = null;

function queueQuoteLoad(symbol: string, request: QuoteRequest): Promise<void> {
  if (!pendingQuoteBatch) {
    const requests = new Map<string, QuoteRequest>();
    // A batch that fails rejects for every badge in it, which records the failure.
    const promise = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        pendingQuoteBatch = null;
        loadInlineQuotes(requests).then(resolve, reject);
      }, 0);
    });
    pendingQuoteBatch = { requests, promise };
  }
  pendingQuoteBatch.requests.set(symbol, request);
  return pendingQuoteBatch.promise;
}

async function loadInlineQuotes(requests: Map<string, QuoteRequest>): Promise<void> {
  const batch = [...requests.entries()];
  if (batch.length === 0) return;
  const coordinator = getSharedMarketDataCoordinator();

  if (coordinator) {
    const entries = await coordinator.loadQuotesBatch(batch.map(([, request]) => request.instrument));
    batch.forEach(([symbol, request], index) => {
      const entry = entries[index];
      const quote = entry ? resolveEntryValue(entry) : null;
      if (quote) {
        inlineTickerQuoteFailures.clear(symbol);
        request.context.dispatch({ type: "MERGE_QUOTE", symbol: request.instrument.symbol, quote });
        return;
      }
      inlineTickerQuoteFailures.record(symbol, quoteFailureKind(entry));
    });
    return;
  }

  // Without a coordinator there is nothing to batch through, so each symbol
  // asks the provider directly.
  await Promise.all(batch.map(async ([symbol, { instrument, context }]) => {
    const provider = context.registry?.marketData;
    if (!provider) {
      // Nobody to ask is an answer too: unrecorded, the next pass would ask again at once.
      inlineTickerQuoteFailures.record(symbol, "error");
      return;
    }
    try {
      const quote = await provider.getQuote(
        instrument.symbol,
        instrument.exchange ?? "",
        instrument.instrument
          ? {
            brokerId: instrument.brokerId,
            brokerInstanceId: instrument.brokerInstanceId,
            instrument: instrument.instrument,
          }
          : undefined,
      );
      inlineTickerQuoteFailures.clear(symbol);
      context.dispatch({ type: "MERGE_QUOTE", symbol: instrument.symbol, quote });
    } catch {
      inlineTickerQuoteFailures.record(symbol, "error");
    }
  }));
}

function subscribeQuoteKeys(keys: readonly string[], listener: () => void): () => void {
  const coordinator = getSharedMarketDataCoordinator();
  if (!coordinator || keys.length === 0) return () => {};
  if (typeof coordinator.subscribeKeys === "function") return coordinator.subscribeKeys(keys, listener);
  return coordinator.subscribe(listener);
}

function quoteKeysVersion(keys: readonly string[]): number {
  const coordinator = getSharedMarketDataCoordinator();
  if (!coordinator || keys.length === 0) return 0;
  if (typeof coordinator.getKeysVersion === "function") return coordinator.getKeysVersion(keys);
  return coordinator.getVersion();
}

function readQuote(instrument: InstrumentRef): Quote | null {
  const entry = getSharedMarketDataCoordinator()?.getQuoteEntry(instrument);
  return entry ? resolveEntryValue(entry) : null;
}

/** Which of the instruments have any quote yet, as a string that only changes when one arrives or goes away. */
function useQuotePresence(instruments: readonly InstrumentRef[]): string {
  const keys = useMemo(() => instruments.map((instrument) => buildQuoteKey(instrument)), [instruments]);
  const subscribe = useCallback((listener: () => void) => subscribeQuoteKeys(keys, listener), [keys]);
  const getSnapshot = useCallback(
    () => instruments.map((instrument) => (readQuote(instrument) ? "1" : "0")).join(""),
    [instruments],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => "");
}

/** One badge's live quote. */
export function useInlineTickerQuote(
  symbol: string | null,
  ticker: TickerRecord | null | undefined,
): Quote | null {
  const { instrument, subscribe, keys } = useInlineQuoteSubscription(symbol, ticker);
  const getSnapshot = useCallback(() => quoteKeysVersion(keys), [keys]);
  const version = useSyncExternalStore(subscribe, getSnapshot, () => 0);
  return useMemo(() => (instrument ? readQuote(instrument) : null), [instrument, version]);
}

/** One fact about a symbol's quote, such as whether it is real-time. */
export function useInlineTickerQuoteFact<T extends string | number | boolean | null>(
  symbol: string | null,
  ticker: TickerRecord | null | undefined,
  select: (quote: Quote | null) => T,
): T {
  const { instrument, subscribe } = useInlineQuoteSubscription(symbol, ticker);
  const getSnapshot = () => select(instrument ? readQuote(instrument) : null);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function useInlineQuoteSubscription(symbol: string | null, ticker: TickerRecord | null | undefined) {
  const instrument = useMemo(
    () => (symbol ? instrumentFromTicker(ticker ?? null, symbol) : null),
    [symbol, ticker],
  );
  const key = instrument ? buildQuoteKey(instrument) : null;
  const keys = useMemo(() => (key ? [key] : []), [key]);
  const subscribe = useCallback((listener: () => void) => subscribeQuoteKeys(keys, listener), [keys]);
  return { instrument, keys, subscribe };
}

/** Opens a ticker link in Ticker Research, on its `tabId` view when one is named. */
export function useInlineTickerOpener(): (symbol: string, exchange?: string, tabId?: string) => void {
  const registry = getSharedRegistry();
  return useCallback((symbol: string, exchange?: string, tabId?: string) => {
    registry?.pinTicker(symbol, {
      floating: true,
      paneType: TICKER_RESEARCH_PANE_ID,
      ...(typeof exchange === "string" ? { exchange } : {}),
      ...(tabId ? { tabId } : {}),
    });
  }, [registry]);
}

/** Opens the listing a cashtag badge uses, including when its lookup is still pending. */
export function useTickerBadgeOpener(cashtag = true): (symbol: string) => void {
  const registry = getSharedRegistry();
  const getState = useAppGetState();
  const dispatch = useAppDispatch();
  const openLink = useInlineTickerOpener();
  return useCallback((symbol: string) => {
    const { tickers } = getState();
    const ticker = cashtag ? badgeTicker(tickers, symbol) : tickers.get(symbol);
    if (ticker) openLink(ticker.metadata.ticker, ticker.metadata.exchange);
    else if (cashtag && indexSymbolForCashtag(symbol)) {
      fireAndForget(resolveBadgeTicker(symbol, { tickers, dispatch, registry }).then((resolved) => {
        if (resolved) openLink(resolved.metadata.ticker, resolved.metadata.exchange);
      }), "open inline ticker");
    } else openLink(symbol);
  }, [cashtag, dispatch, getState, openLink, registry]);
}

export function useInlineTickers(
  texts: readonly string[],
  options: UseInlineTickersOptions = {},
): {
  catalog: Record<string, InlineTickerCatalogEntry>;
  openTicker: (symbol: string) => void;
} {
  const liveQuotes = options.liveQuotes ?? true;
  const badgeQuotes = liveQuotes && options.badgeQuotes === true;
  const settleMs = Math.max(0, options.settleMs ?? 0);
  const dispatch = useAppDispatch();
  const tickers = useAppSelector((state) => state.tickers);
  const financials = useAppSelector((state) => state.financials);
  const registry = getSharedRegistry();
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [settled, setSettled] = useState(settleMs <= 0);
  const textsKey = texts.join("\u0000");
  const symbols = useMemo(() => normalizeSymbols(texts), [textsKey]);
  const symbolsKey = symbols.join("|");
  // A lookup can point a symbol at a saved ticker's key without changing any ticker.
  const badgeKeys = symbols.map(tickerKey).join("|");
  const financialsEffectTarget = liveQuotes ? financials : null;
  const latestRef = useRef<InlineTickerContext>({ tickers, financials, dispatch, registry });

  latestRef.current = { tickers, financials, dispatch, registry };

  useEffect(() => {
    if (settled) return;
    const timer = setTimeout(() => setSettled(true), settleMs);
    return () => clearTimeout(timer);
  }, [settleMs, settled]);

  const instruments = useMemo(() => {
    if (!liveQuotes) return NO_INSTRUMENTS;
    return symbols.flatMap((symbol) => {
      const ticker = badgeTicker(tickers, symbol);
      const instrument = ticker ? instrumentFromTicker(ticker) : null;
      return instrument ? [instrument] : [];
    });
  }, [badgeKeys, liveQuotes, symbolsKey, tickers]);
  const streamingTargets = useMemo(() => {
    if (!settled) return [];
    return instruments.map((instrument) => ({
      symbol: instrument.symbol,
      exchange: instrument.exchange,
      surface: "inline" as const,
      visible: false,
      weight: INLINE_TICKER_STREAM_WEIGHT,
      context: instrument.instrument
        ? {
          brokerId: instrument.brokerId,
          brokerInstanceId: instrument.brokerInstanceId,
          instrument: instrument.instrument,
        }
        : undefined,
    }));
  }, [instruments, settled]);

  useQuoteStreaming(streamingTargets);
  // The stream fills the coordinator, so reading it here is what makes a badge
  // tick with the market instead of freezing on its first snapshot. With
  // `badgeQuotes` the host only learns when a first quote lands; the badges
  // follow the ticks themselves.
  const observed = settled ? instruments : NO_INSTRUMENTS;
  const quoteEntries = useQuoteEntries(badgeQuotes ? NO_INSTRUMENTS : observed);
  const quotePresence = useQuotePresence(badgeQuotes ? observed : NO_INSTRUMENTS);
  const readStreamedQuote = useCallback((symbol: string): Quote | null => {
    const ticker = badgeTicker(latestRef.current.tickers, symbol);
    const instrument = ticker ? instrumentFromTicker(ticker) : null;
    if (!instrument) return null;
    if (badgeQuotes) return readQuote(instrument);
    const entry = quoteEntries.get(buildQuoteKey(instrument));
    return entry ? resolveEntryValue(entry) : null;
  }, [badgeQuotes, quoteEntries, quotePresence]);

  useEffect(() => {
    if (!settled) return;
    // A rebound registry is a new provider, a reconnect, or a network that came
    // back, and none of the old verdicts survive it.
    inlineTickerResolutionFailures.scopeTo(registry);
    inlineTickerQuoteFailures.scopeTo(registry);

    let mounted = true;
    const notify = () => {
      if (!mounted) return;
      setRefreshVersion((value) => value + 1);
    };
    const now = Date.now();
    const pendingQuotes = new Map<string, InstrumentRef>();

    for (const symbol of symbols) {
      const current = latestRef.current;
      const currentTicker = badgeTicker(current.tickers, symbol);
      const currentQuote = liveQuotes && currentTicker
        ? readStreamedQuote(symbol) ?? current.financials.get(currentTicker.metadata.ticker)?.quote ?? null
        : null;

      if (currentTicker && (!liveQuotes || currentQuote)) {
        inlineTickerResolutionFailures.clear(symbol);
        if (liveQuotes) inlineTickerQuoteFailures.clear(symbol);
        continue;
      }

      if (!currentTicker) {
        // With no registry there is nothing to ask: a lookup would settle at
        // once with nothing learnt, wake this effect and start again.
        if (!registry || inlineTickerResolutionFailures.read(symbol, now)) continue;
        fireAndForget(resolveBadgeTicker(symbol, current).then(notify), "inline ticker resolution");
        continue;
      }

      if (!liveQuotes || quoteInFlight.has(symbol) || inlineTickerQuoteFailures.read(symbol, now)) continue;
      const instrument = instrumentFromTicker(currentTicker, symbol);
      if (instrument) pendingQuotes.set(symbol, instrument);
    }

    if (pendingQuotes.size > 0) {
      const context = latestRef.current;
      let batch: Promise<void> | undefined;
      for (const [symbol, instrument] of pendingQuotes) {
        batch = queueQuoteLoad(symbol, { instrument, context });
      }
      const request = batch!
        .catch(() => {
          for (const symbol of pendingQuotes.keys()) {
            inlineTickerQuoteFailures.record(symbol, "error");
          }
        })
        .finally(() => {
          for (const symbol of pendingQuotes.keys()) {
            if (quoteInFlight.get(symbol) === request) quoteInFlight.delete(symbol);
          }
        });
      for (const symbol of pendingQuotes.keys()) {
        quoteInFlight.set(symbol, request);
      }
      void request.finally(notify);
    }

    return () => {
      mounted = false;
    };
  }, [
    dispatch,
    financialsEffectTarget,
    liveQuotes,
    readStreamedQuote,
    refreshVersion,
    registry,
    settled,
    symbols,
    symbolsKey,
    tickers,
  ]);

  // Nothing re-renders when a cached failure ages out, so the earliest retry
  // wakes the effect that would otherwise wait for unrelated state to change.
  useEffect(() => {
    if (!settled) return;
    const now = Date.now();
    const deadlines = [
      inlineTickerResolutionFailures.nextRetryAt(symbols, now),
      liveQuotes ? inlineTickerQuoteFailures.nextRetryAt(symbols, now) : null,
    ].filter((deadline): deadline is number => deadline != null);
    if (deadlines.length === 0) return;
    const timer = setTimeout(
      () => setRefreshVersion((value) => value + 1),
      Math.max(0, Math.min(...deadlines) - now) + 50,
    );
    return () => clearTimeout(timer);
  }, [liveQuotes, refreshVersion, settled, symbols, symbolsKey]);

  const openTicker = useTickerBadgeOpener();

  const catalog = useMemo(() => {
    const entries: Record<string, InlineTickerCatalogEntry> = {};
    for (const symbol of symbols) {
      const ticker = badgeTicker(tickers, symbol);
      const quote = liveQuotes && ticker
        ? readStreamedQuote(symbol) ?? financials.get(ticker.metadata.ticker)?.quote ?? null
        : null;
      const resolutionFailure = ticker ? null : inlineTickerResolutionFailures.read(symbol);
      // A ticker the provider cannot price is still a ticker: it keeps its badge and simply shows no change.
      const status: InlineTickerStatus = ticker
        ? liveQuotes && !quote && !inlineTickerQuoteFailures.read(symbol)
          ? "loading"
          : "ready"
        : resolutionFailure === "ambiguous"
          ? "ambiguous"
          : resolutionFailure
            ? "missing"
            : "loading";
      entries[symbol] = badgeQuotes ? { status, ticker, quote, liveBadge: true } : { status, ticker, quote };
    }
    return entries;
  }, [badgeQuotes, financials, liveQuotes, readStreamedQuote, refreshVersion, symbols, tickers]);

  return { catalog, openTicker };
}
