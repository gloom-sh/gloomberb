import { useCallback, useEffect, useRef, useState } from "react";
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
  const rawQuery = symbolSearchQuery(routeQuery);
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

/**
 * Searches the typed query directly so literal tickers (`USB-PA`) and company-name lookups (`nestle sw`)
 * are preserved, while also searching any terminal/suffix rewrite (`mbg-de` -> `MBG.DE`, `vow3 de` -> `VOW3.DE`)
 * and promoting its listing when no literal exact match exists.
 */
export async function searchTickerRouteCandidates(options: {
  routeQuery: string;
  onIncomplete?: (error: Error) => void;
  tickers: AppState["tickers"];
  dataProvider: DataProvider;
  brokerId?: string | null;
  brokerInstanceId?: string | null;
  homeVenue?: string | null;
}): Promise<{
  rawQuery: string;
  effectiveQuery: string;
  candidates: TickerSearchCandidate[];
}> {
  const { rawQuery, rewrittenQuery } = resolveTickerSearchRouteQueries(options.routeQuery);
  if (!rawQuery) return { rawQuery: "", effectiveQuery: "", candidates: [] };
  const runSearch = (query: string) => searchTickerCandidates({
    query,
    onIncomplete: options.onIncomplete,
    tickers: options.tickers,
    dataProvider: options.dataProvider,
    searchContext: {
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

  if (!rewrittenQuery) {
    return {
      rawQuery,
      effectiveQuery: rawQuery,
      candidates: await runSearch(rawQuery),
    };
  }

  const [rawResult, rewrittenResult] = await Promise.allSettled([
    runSearch(rawQuery),
    runSearch(rewrittenQuery),
  ]);
  if (rawResult.status === "rejected") {
    if (rewrittenResult.status === "rejected" || !rewrittenResult.value.length) throw rawResult.reason;
    options.onIncomplete?.(rawResult.reason);
  }
  const rawCandidates = rawResult.status === "fulfilled" ? rawResult.value : [];
  const rewrittenCandidates = rewrittenResult.status === "fulfilled" ? rewrittenResult.value : [];
  const hasLiteralExact = hasLiteralSymbolMatch(rawCandidates, rawQuery);
  const hasRewrittenExact = findExactTickerSearchMatch(rewrittenCandidates, rewrittenQuery) !== null;
  const preferRewrite = !hasLiteralExact && hasRewrittenExact;
  return {
    rawQuery,
    effectiveQuery: preferRewrite ? rewrittenQuery : rawQuery,
    candidates: preferRewrite
      ? mergeCandidateLists(rewrittenCandidates, rawCandidates)
      : mergeCandidateLists(rawCandidates, rewrittenCandidates),
  };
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

  useEffect(() => {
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
    const cachedCandidates = readTickerSearchCache(
      cacheQuery,
      brokerId,
      brokerInstanceId,
    );
    const cachedDisplayQuery = cachedCandidates && rewrittenQuery
      && !hasLiteralSymbolMatch(cachedCandidates, rawQuery)
      && findExactTickerSearchMatch(cachedCandidates, rewrittenQuery) !== null
      ? rewrittenQuery
      : rawQuery;
    setTickerSearchResults(cachedCandidates
      ? mergeTickerSearchResultItems(
        cachedDisplayQuery,
        buildTickerSearchResultItems(withTypedInstrumentCandidates(cachedDisplayQuery, cachedCandidates, getTickers()), cachedDisplayQuery),
        localItems,
      )
      : localItems);
    const requestId = ++searchRequestIdRef.current;
    const searchDelay = skipTickerSearchDebounceRef.current ? 0 : 200;
    skipTickerSearchDebounceRef.current = false;

    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    searchTimerRef.current = setTimeout(async () => {
      try {
        let failure: Error | undefined;
        const { effectiveQuery, candidates: combined } = await searchTickerRouteCandidates({
          routeQuery,
          onIncomplete: (error) => { failure = error; },
          tickers: getTickers(),
          dataProvider,
          brokerId,
          brokerInstanceId,
          homeVenue,
        });
        if (requestId !== searchRequestIdRef.current) return;
        if (!failure) writeTickerSearchCache(
          cacheQuery,
          combined,
          brokerId,
          brokerInstanceId,
        );
        const rows = mergeTickerSearchResultItems(
          effectiveQuery,
          buildTickerSearchResultItems(withTypedInstrumentCandidates(effectiveQuery, combined, getTickers()), effectiveQuery),
          collectLocalItems(),
        );
        setTickerSearchResults(failure ? tickerSearchFailureItems(failure, effectiveQuery, rows) : rows);
      } catch (error) {
        if (requestId !== searchRequestIdRef.current) return;
        setTickerSearchResults(tickerSearchFailureItems(error, rawQuery, collectLocalItems()));
      } finally {
        if (requestId === searchRequestIdRef.current) {
          setTickerSearchPending(false);
        }
      }
    }, searchDelay);

    return () => {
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
    skipTickerSearchDebounceRef,
    writeTickerSearchCache,
  ]);

  return {
    tickerSearchPending,
    tickerSearchResults,
  };
}
