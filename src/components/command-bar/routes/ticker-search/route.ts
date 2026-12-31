import { tickerLookupText } from "../root/ticker-first";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { AppState } from "../../../../state/app/context";
import type { DataProvider } from "../../../../types/data-provider";
import type { TickerSearchCandidate } from "../../../../tickers/search";
import { candidateExchange, findExactTickerSearchMatch, LISTING_SEARCH_LIMIT, searchTickerCandidates, symbolSearchQuery } from "../../../../tickers/search";
import { endsInLegalForm, readNearMissListing, readTerminalListingCode } from "../../../../tickers/terminal-codes";
import { canonicalExchange } from "../../../../utils/exchanges";
import { normalizeTickerSymbol } from "../../../../tickers/search/ranking";
import {
  mergeTickerSearchResultItems,
  QUICK_LOOK_TICKER_SEARCH_OPTIONS,
  tickerSearchFailureItems,
  withTypedInstrumentCandidates,
} from "./results";
import type { ResultItem } from "../../list/model";

export function resolveTickerSearchRouteQueries(routeQuery: string): {
  rawQuery: string;
  rewrittenQuery: string | null;
} {
  const rawQuery = symbolSearchQuery(tickerLookupText(routeQuery));
  if (!rawQuery) return { rawQuery: "", rewrittenQuery: null };
  const rewritten = (endsInLegalForm(rawQuery) ? null : readTerminalListingCode(rawQuery)?.key)
    ?? readNearMissListing(rawQuery)?.symbol
    ?? null;
  return {
    rawQuery,
    rewrittenQuery: rewritten && rewritten.toUpperCase() !== rawQuery.toUpperCase() ? rewritten : null,
  };
}

function candidateDedupeKey(candidate: TickerSearchCandidate): string {
  return `${candidate.symbol.trim().toUpperCase()}|${canonicalExchange(candidateExchange(candidate) ?? candidate.right)}|${candidate.contractKey ?? ""}`;
}

function mergeCandidateLists(primary: readonly TickerSearchCandidate[], secondary: readonly TickerSearchCandidate[]): TickerSearchCandidate[] {
  const seen = new Set<string>();
  const merged: TickerSearchCandidate[] = [];
  for (const list of [primary, secondary]) {
    for (const candidate of list) {
      const key = candidateDedupeKey(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(candidate);
    }
  }
  return merged;
}

function hasLiteralSymbolMatch(candidates: readonly TickerSearchCandidate[], query: string): boolean {
  const target = normalizeTickerSymbol(query);
  if (!target) return false;
  return candidates.some((candidate) => normalizeTickerSymbol(candidate.symbol || candidate.label) === target);
}

function mergeLocalItems(primary: readonly ResultItem[], secondary: readonly ResultItem[]): ResultItem[] {
  if (secondary.length === 0) return [...primary];
  const seen = new Set(primary.map((item) => item.id));
  return [...primary, ...secondary.filter((item) => !seen.has(item.id))];
}

interface TickerRouteAnswer {
  rawQuery: string;
  effectiveQuery: string;
  candidates: TickerSearchCandidate[];
}

/** One spelling's lookup: its rows so far, and why they may not be all of them. */
interface RouteLookup {
  candidates: TickerSearchCandidate[];
  failure?: Error;
}

/**
 * Searches the typed query directly so literal tickers (`USB-PA`) and company-name lookups (`nestle sw`)
 * are preserved, while also searching any terminal/suffix rewrite (`mbg-de` -> `MBG.DE`, `vow3 de` -> `VOW3.DE`)
 * and promoting its listing when no literal exact match exists.
 */
export async function searchTickerRouteCandidates(options: {
  isolated?: boolean;
  routeQuery: string;
  /** Told why rows that did list may not be all of them. */
  onIncomplete?: (error: Error) => void;
  /** Rows a fast source found while a slower one is still being asked. */
  onPartial?: (answer: TickerRouteAnswer) => void;
  /** Whether the last whole answer for the text is still on screen (`searchTickerCandidates`). */
  shown?: boolean;
  tickers: AppState["tickers"];
  dataProvider: DataProvider;
  brokerId?: string | null;
  brokerInstanceId?: string | null;
  homeVenue?: string | null;
}): Promise<TickerRouteAnswer> {
  const { rawQuery, rewrittenQuery } = resolveTickerSearchRouteQueries(options.routeQuery);
  if (!rawQuery) return { rawQuery: "", effectiveQuery: "", candidates: [] };
  const raw: RouteLookup = { candidates: [] };
  const rewritten: RouteLookup = { candidates: [] };
  const answer = (): TickerRouteAnswer => {
    if (!rewrittenQuery) return { rawQuery, effectiveQuery: rawQuery, candidates: raw.candidates };
    const hasLiteralExact = hasLiteralSymbolMatch(raw.candidates, rawQuery);
    const hasRewrittenExact = findExactTickerSearchMatch(rewritten.candidates, rewrittenQuery) !== null;
    const preferRewrite = !hasLiteralExact && hasRewrittenExact;
    return {
      rawQuery,
      effectiveQuery: preferRewrite ? rewrittenQuery : rawQuery,
      candidates: preferRewrite
        ? mergeCandidateLists(rewritten.candidates, raw.candidates)
        : mergeCandidateLists(raw.candidates, rewritten.candidates),
    };
  };
  const lookUp = async (query: string, lookup: RouteLookup) => {
    try {
      lookup.candidates = await searchTickerCandidates({
        query,
        onIncomplete: (error) => { lookup.failure = error; },
        shown: options.shown,
        onPartial: options.onPartial && ((candidates) => {
          lookup.candidates = candidates;
          options.onPartial!(answer());
        }),
        tickers: options.tickers,
        dataProvider: options.dataProvider,
        searchContext: {
          ...(options.isolated ? { isolated: true } : {}),
          preferBroker: true,
          interactive: true,
          limit: LISTING_SEARCH_LIMIT,
          brokerId: options.brokerId ?? undefined,
          brokerInstanceId: options.brokerInstanceId ?? undefined,
        },
        // The rows the CLI's search reads, so CAR Group on ASX (CAR's eleventh row) is offered too.
        totalLimit: LISTING_SEARCH_LIMIT,
        homeVenue: options.homeVenue,
        ...QUICK_LOOK_TICKER_SEARCH_OPTIONS,
      });
    } catch (error) {
      lookup.failure = error instanceof Error ? error : new Error("Search failed", { cause: error });
    }
  };
  await Promise.all([lookUp(rawQuery, raw), rewrittenQuery ? lookUp(rewrittenQuery, rewritten) : null]);

  const found = answer();
  // Unanswered, the rewrite leaves the list short of the listing it names, unless the text itself is a
  // symbol or found that listing anyway.
  const named = hasLiteralSymbolMatch(raw.candidates, rawQuery)
    || (rewrittenQuery != null && findExactTickerSearchMatch(found.candidates, rewrittenQuery) !== null);
  const failure = raw.failure ?? (named ? undefined : rewritten.failure);
  if (failure) {
    if (options.shown || found.candidates.length === 0) throw failure;
    options.onIncomplete?.(failure);
  }
  return found;
}

/**
 * One search of the route's list. Rows a fast source found are drawn at once, only the whole answer is
 * cached, and nothing is drawn or cached once a newer search has taken over.
 */
export async function runTickerRouteSearch(
  search: Omit<Parameters<typeof searchTickerRouteCandidates>[0], "onIncomplete" | "onPartial">,
  list: {
    isCurrent: () => boolean;
    draw: (answer: TickerRouteAnswer, failure?: Error) => void;
    drawFailure: (error: unknown) => void;
    cache: (candidates: TickerSearchCandidate[]) => void;
  },
): Promise<void> {
  let failure: Error | undefined;
  let closed = false;
  const draw = (answer: TickerRouteAnswer) => {
    if (!closed && list.isCurrent()) list.draw(answer, failure);
  };
  try {
    const answer = await searchTickerRouteCandidates({
      ...search,
      onIncomplete: (error) => { failure = error; },
      onPartial: draw,
    });
    if (!failure && list.isCurrent()) list.cache(answer.candidates);
    draw(answer);
  } catch (error) {
    closed = true;
    if (list.isCurrent()) list.drawFailure(error);
  }
}

export function useTickerSearchRouteResults(options: {
  brokerId?: string | null;
  brokerInstanceId?: string | null;
  buildTickerSearchResultItems: (candidates: TickerSearchCandidate[], query: string) => ResultItem[];
  dataProvider: DataProvider;
  getTickers: () => AppState["tickers"];
  /** The venue of the user's own market, whose lines of the company a word names lead. */
  homeVenue?: string | null;
  localTickerSearchResultItems: (query?: string, options?: { category?: string; limit?: number }) => ResultItem[];
  readTickerSearchCache: (
    query: string,
    brokerId?: string | null,
    brokerInstanceId?: string | null,
  ) => TickerSearchCandidate[] | null;
  routeQuery: string | null;
  /** A fresh request for the same text when the user explicitly retries. */
  searchTarget?: unknown;
  skipTickerSearchDebounceRef: { current: boolean };
  writeTickerSearchCache: (
    query: string,
    candidates: TickerSearchCandidate[],
    brokerId?: string | null,
    brokerInstanceId?: string | null,
  ) => void;
}): {
  tickerSearchPending: boolean;
  tickerSearchResults: ResultItem[];
} {
  const {
    brokerId,
    brokerInstanceId,
    buildTickerSearchResultItems,
    dataProvider,
    getTickers,
    homeVenue,
    localTickerSearchResultItems,
    readTickerSearchCache,
    routeQuery,
    skipTickerSearchDebounceRef,
    writeTickerSearchCache,
  } = options;
  const { searchTarget } = options;
  const [tickerSearchResults, setTickerSearchResults] = useState<ResultItem[]>([]);
  const [tickerSearchPending, setTickerSearchPending] = useState(false);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchRequestIdRef = useRef(0);

  const resetTickerSearchRoute = useCallback(() => {
    searchRequestIdRef.current += 1;
    setTickerSearchPending(false);
    setTickerSearchResults([]);
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
  }, []);

  useLayoutEffect(() => {
    if (routeQuery == null) {
      resetTickerSearchRoute();
      return;
    }

    const { rawQuery, rewrittenQuery } = resolveTickerSearchRouteQueries(routeQuery);
    if (!rawQuery) {
      searchRequestIdRef.current += 1;
      setTickerSearchPending(false);
      setTickerSearchResults(localTickerSearchResultItems(undefined, { limit: 8 }));
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
      return;
    }

    const collectLocalItems = () => mergeLocalItems(
      localTickerSearchResultItems(rawQuery, { limit: 6 }),
      rewrittenQuery ? localTickerSearchResultItems(rewrittenQuery, { limit: 6 }) : [],
    );
    const cacheQuery = rawQuery;
    setTickerSearchPending(true);
    const localItems = collectLocalItems();
    // A provider or the HTTP client can otherwise hand an old retry to a new visit.
    const cachedCandidates = searchTarget ? null : readTickerSearchCache(
      cacheQuery,
      brokerId,
      brokerInstanceId,
    );
    const cachedDisplayQuery = cachedCandidates && rewrittenQuery
      && !hasLiteralSymbolMatch(cachedCandidates, rawQuery)
      && findExactTickerSearchMatch(cachedCandidates, rewrittenQuery) !== null
      ? rewrittenQuery
      : rawQuery;
    const cachedItems = cachedCandidates && mergeTickerSearchResultItems(
      cachedDisplayQuery,
      buildTickerSearchResultItems(withTypedInstrumentCandidates(cachedDisplayQuery, cachedCandidates, getTickers()), cachedDisplayQuery),
      localItems,
    );
    setTickerSearchResults(cachedItems ?? localItems);
    const requestId = ++searchRequestIdRef.current;
    const searchDelay = skipTickerSearchDebounceRef.current ? 0 : 200;
    skipTickerSearchDebounceRef.current = false;

    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    searchTimerRef.current = setTimeout(async () => {
      const isCurrent = () => requestId === searchRequestIdRef.current;
      await runTickerRouteSearch({
        routeQuery,
        tickers: getTickers(),
        dataProvider,
        brokerId,
        brokerInstanceId,
        homeVenue,
        isolated: !!searchTarget,
        shown: !!cachedItems,
      }, {
        isCurrent,
        draw: ({ effectiveQuery, candidates }, failure) => {
          const rows = mergeTickerSearchResultItems(
            effectiveQuery,
            buildTickerSearchResultItems(withTypedInstrumentCandidates(effectiveQuery, candidates, getTickers()), effectiveQuery),
            collectLocalItems(),
          );
          setTickerSearchResults(failure ? tickerSearchFailureItems(failure, effectiveQuery, rows) : rows);
        },
        drawFailure: (error) => setTickerSearchResults(tickerSearchFailureItems(error, rawQuery, cachedItems ?? collectLocalItems())),
        cache: (candidates) => {
          if (!searchTarget) writeTickerSearchCache(cacheQuery, candidates, brokerId, brokerInstanceId);
        },
      });
      if (isCurrent()) setTickerSearchPending(false);
    }, searchDelay);

    return () => {
      searchRequestIdRef.current++;
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, [
    brokerId,
    brokerInstanceId,
    buildTickerSearchResultItems,
    dataProvider,
    getTickers,
    homeVenue,
    localTickerSearchResultItems,
    readTickerSearchCache,
    resetTickerSearchRoute,
    routeQuery,
    searchTarget,
    skipTickerSearchDebounceRef,
    writeTickerSearchCache,
  ]);

  return {
    tickerSearchPending,
    tickerSearchResults,
  };
}
