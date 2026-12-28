import { useAppLanguage } from "../../../../i18n/react";
import { useAsyncResource } from "../../../../react/async-resource";
import { logFailure } from "../../../../utils/log-failure";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  buildTickerSearchCandidates,
  isOtherVenueItem,
  searchTickerCandidates,
} from "../../../../tickers/search";
import { useOptionalAppSelector } from "../../../../state/app/context";
import { hasAmbiguousTickerContracts } from "../../../../core/state/app/instrument";
import type { BrokerContractRef } from "../../../../types/instrument";
import type { TickerRecord } from "../../../../types/ticker";
import { searchChartSeriesCatalogs } from "../../../../capabilities/chart-series";
import { SERIES_CATALOG_CAPABILITY_ID } from "../../../../series/capability";
import type { SeriesCatalogEntry } from "../../../../series/types";
import { getSharedRegistry } from "../../../registry";
import {
  analyzeSeriesSearchQuery,
  buildCapabilitySeriesSuggestions,
  buildSeriesCatalogSuggestions,
  type SeriesCatalogInstrument,
  type SeriesCatalogSuggestion,
} from "./series-catalog";

const EMPTY_TICKERS: ReadonlyMap<string, TickerRecord> = new Map();
const EMPTY_RECENT: readonly string[] = [];
const EMPTY_PLUGINS: readonly string[] = [];
const EMPTY_ENTRIES: readonly SeriesCatalogEntry[] = [];
const NO_SUBSCRIPTION = () => () => {};
const MAX_SERIES_SUGGESTIONS = 8;
const DEFAULT_CATALOG_INSTRUMENTS: readonly SeriesCatalogInstrument[] = [
  { symbol: "AAPL", exchange: "NASDAQ", name: "Apple Inc." },
  { symbol: "MSFT", exchange: "NASDAQ", name: "Microsoft Corporation" },
  { symbol: "GOOGL", exchange: "NASDAQ", name: "Alphabet Inc." },
  { symbol: "AMZN", exchange: "NASDAQ", name: "Amazon.com Inc." },
  { symbol: "NVDA", exchange: "NASDAQ", name: "NVIDIA Corporation" },
  { symbol: "TSLA", exchange: "NASDAQ", name: "Tesla Inc." },
  { symbol: "META", exchange: "NASDAQ", name: "Meta Platforms Inc." },
  { symbol: "BRK.B", exchange: "NYSE", name: "Berkshire Hathaway Inc." },
  { symbol: "JPM", exchange: "NYSE", name: "JPMorgan Chase & Co." },
  { symbol: "V", exchange: "NYSE", name: "Visa Inc." },
  { symbol: "BTC-USD", exchange: "CCC", name: "Bitcoin USD" },
  { symbol: "ETH-USD", exchange: "CCC", name: "Ethereum USD" },
];

function instrumentFromTicker(ticker: TickerRecord): SeriesCatalogInstrument {
  const brokerContract = !hasAmbiguousTickerContracts(ticker)
    ? ticker.metadata.broker_contracts?.[0]
    : undefined;
  return {
    symbol: ticker.metadata.ticker,
    ...(ticker.metadata.exchange ? { exchange: ticker.metadata.exchange } : {}),
    ...(ticker.metadata.name ? { name: ticker.metadata.name } : {}),
    ...(ticker.metadata.assetCategory ? { assetCategory: ticker.metadata.assetCategory } : {}),
    ...(brokerContract ? { brokerContract } : {}),
  };
}

function uniqueCatalogInstruments(
  instruments: readonly SeriesCatalogInstrument[],
): SeriesCatalogInstrument[] {
  const seen = new Set<string>();
  return instruments.filter((instrument) => {
    const key = `${instrument.symbol}:${instrument.exchange ?? ""}:${instrument.assetCategory ?? ""}:${instrument.brokerContract?.conId ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function candidateToInstrument(candidate: {
  symbol: string;
  ticker?: TickerRecord;
  result?: { primaryExchange?: string; exchange?: string; name?: string; type?: string; brokerContract?: BrokerContractRef };
}): SeriesCatalogInstrument {
  const exchange = candidate.ticker?.metadata.exchange
    || candidate.result?.primaryExchange
    || candidate.result?.exchange;
  const name = candidate.ticker?.metadata.name || candidate.result?.name;
  const assetCategory = candidate.ticker?.metadata.assetCategory || candidate.result?.type;
  const brokerContract = candidate.result
    ? candidate.result.brokerContract
    : (candidate.ticker && !hasAmbiguousTickerContracts(candidate.ticker)
      ? candidate.ticker.metadata.broker_contracts?.[0]
      : undefined);
  return {
    symbol: candidate.symbol,
    ...(exchange ? { exchange } : {}),
    ...(name ? { name } : {}),
    ...(assetCategory ? { assetCategory } : {}),
    ...(brokerContract ? { brokerContract } : {}),
  };
}

/**
 * Every registered series of the plugins that are switched on. On the
 * desktop, series only the Bun process has (files in the profile's series
 * folder) are asked for once and listed after the rest; elsewhere, sources
 * that change while the app runs catch up when the catalog opens.
 */
export function useRegisteredSeries() {
  const registry = getSharedRegistry();
  const series = registry?.series;
  const version = useSyncExternalStore(
    series ? series.subscribe.bind(series) : NO_SUBSCRIPTION,
    () => series?.getVersion() ?? 0,
    () => 0,
  );
  const disabledPlugins = useOptionalAppSelector((state) => state.config.disabledPlugins, EMPTY_PLUGINS);
  const remoteLoader = useMemo(() => registry?.usesRemoteCapabilities && series ? async () => {
    try {
      const result = await registry.invokeCapability<{ entries: SeriesCatalogEntry[] }>(SERIES_CATALOG_CAPABILITY_ID, "list", {});
      if (!Array.isArray(result?.entries)) throw new Error("Invalid series catalog response");
      return result.entries;
    } catch (error) {
      logFailure("chart-composer.use-series-catalog", "Load remote chart series catalog failed")(error);
      throw new Error("Series catalog unavailable.");
    }
  } : null, [registry, series]);
  const remote = useAsyncResource(remoteLoader);

  useEffect(() => {
    if (registry && series && !registry.usesRemoteCapabilities) {
      series.refresh().catch(logFailure("chart-composer.use-series-catalog", "Refreshing the chart series catalog failed"));
    }
  }, [registry, series]);
  const retry = useCallback(async () => {
    if (remoteLoader) await remote.reloadAndWait();
    else await series?.refresh();
  }, [remoteLoader, remote.reloadAndWait, series]);

  const entries = useMemo(() => {
    const local = series?.catalog() ?? EMPTY_ENTRIES;
    let entries = local;
    if (remote.data?.length) {
      const known = new Set(local.map((entry) => entry.id));
      const extra = remote.data.filter((entry) => !known.has(entry.id));
      if (extra.length) entries = [...local, ...extra];
    }
    if (disabledPlugins.length === 0) return entries;
    const disabled = new Set(disabledPlugins);
    return entries.some((entry) => disabled.has(entry.pluginId))
      ? entries.filter((entry) => !disabled.has(entry.pluginId))
      : entries;
  }, [disabledPlugins, remote.data, series, version]);
  return { entries, loading: remote.loading, error: remote.error, retry };
}

export function useCatalogUniverse(query: string): {
  instruments: SeriesCatalogInstrument[];
  loading: boolean;
} {
  const tickers = useOptionalAppSelector((state) => state.tickers, EMPTY_TICKERS);
  const recentSymbols = useOptionalAppSelector((state) => state.recentTickers, EMPTY_RECENT);
  const watchlist = useMemo(
    () => [...tickers.values()].map(instrumentFromTicker),
    [tickers],
  );
  const recents = useMemo(
    () => recentSymbols.flatMap((symbol) => {
      const ticker = tickers.get(symbol);
      if (ticker) return [instrumentFromTicker(ticker)];
      const trimmed = symbol.trim();
      return trimmed ? [{ symbol: trimmed }] : [];
    }),
    [recentSymbols, tickers],
  );
  const [search, setSearch] = useState<{
    query: string;
    instruments: SeriesCatalogInstrument[];
    loading: boolean;
  }>({ query: "", instruments: [], loading: false });

  useEffect(() => {
    const instrumentQuery = query.trim();
    if (!instrumentQuery || instrumentQuery.includes(":")) {
      setSearch((current) => (
        current.query === "" && current.instruments.length === 0 && !current.loading
          ? current
          : { query: "", instruments: [], loading: false }
      ));
      return;
    }

    const applyLocal = () => {
      const candidates = buildTickerSearchCandidates({
        query: instrumentQuery,
        tickers,
        providerResults: [],
        totalLimit: 12,
        localLimit: 8,
        includeOptionContracts: true,
      });
      setSearch({
        query: instrumentQuery,
        instruments: candidates.filter((candidate) => !isOtherVenueItem(candidate)).map(candidateToInstrument),
        loading: false,
      });
    };

    const registry = getSharedRegistry();
    if (!registry) {
      applyLocal();
      return;
    }

    let cancelled = false;
    setSearch({ query: instrumentQuery, instruments: [], loading: true });
    const timer = setTimeout(() => {
      void searchTickerCandidates({
        query: instrumentQuery,
        tickers,
        dataProvider: registry.marketData,
        totalLimit: 12,
        localLimit: 8,
        includeOptionContracts: true,
      }).then((candidates) => {
        if (cancelled) return;
        setSearch({
          query: instrumentQuery,
          instruments: candidates.filter((candidate) => !isOtherVenueItem(candidate)).map(candidateToInstrument),
          loading: false,
        });
      }).catch(() => {
        if (!cancelled) applyLocal();
      });
    }, 80);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, tickers]);

  const searched = search.query === query.trim() ? search.instruments : [];
  const instruments = useMemo(() => {
    const merged = uniqueCatalogInstruments([...watchlist, ...recents, ...searched]);
    return merged.length > 0 ? merged : [...DEFAULT_CATALOG_INSTRUMENTS];
  }, [recents, searched, watchlist]);

  return {
    instruments,
    loading: search.loading && search.query === query.trim(),
  };
}

export interface SeriesCatalogSearchResult {
  suggestions: SeriesCatalogSuggestion[];
  instruments: SeriesCatalogInstrument[];
  loading: boolean;
  /** Set when a lookup failed, so an outage is never reported as zero matches. */
  error: string | null;
  retry: () => Promise<void>;
}

function searchFailureMessage(error: unknown): string {
  return error instanceof Error && error.message.trim() ? error.message : "Series search failed.";
}

/** Shared smart-series search used by both inline quick-add and the full editor. */
export function useSeriesCatalogSuggestions({
  query,
  defaultInstrument,
  enabled,
}: {
  query: string;
  defaultInstrument: SeriesCatalogInstrument;
  enabled: boolean;
}): SeriesCatalogSearchResult {
  const tickers = useOptionalAppSelector((state) => state.tickers, EMPTY_TICKERS);
  const registered = useRegisteredSeries();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(async () => {
    setAttempt((value) => value + 1);
    await registered.retry();
  }, [registered.retry]);
  const language = useAppLanguage();
  const analysis = useMemo(() => analyzeSeriesSearchQuery(query), [language, query]);
  const [providerSearch, setProviderSearch] = useState<{
    query: string;
    suggestions: SeriesCatalogSuggestion[];
    loading: boolean;
    error: string | null;
  }>({ query: "", suggestions: [], loading: false, error: null });
  const [search, setSearch] = useState<{
    query: string;
    instruments: SeriesCatalogInstrument[];
    loading: boolean;
    error: string | null;
  }>({ query: "", instruments: [], loading: false, error: null });

  useEffect(() => {
    const normalizedQuery = query.trim();
    const registry = getSharedRegistry();
    if (!enabled || !normalizedQuery || !registry) {
      setProviderSearch({ query: "", suggestions: [], loading: false, error: null });
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setProviderSearch({ query: normalizedQuery, suggestions: [], loading: true, error: null });
    const timer = setTimeout(() => {
      void searchChartSeriesCatalogs(registry, normalizedQuery, MAX_SERIES_SUGGESTIONS, controller.signal).then(({ items, errors }) => {
        if (!cancelled) setProviderSearch({
          query: normalizedQuery,
          suggestions: buildCapabilitySeriesSuggestions(items),
          loading: false,
          error: errors.join(" ") || null,
        });
      }).catch((error: unknown) => {
        if (controller.signal.aborted || cancelled) return;
        setProviderSearch({
          query: normalizedQuery,
          suggestions: [],
          loading: false,
          error: searchFailureMessage(error),
        });
      });
    }, 250);
    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [attempt, enabled, query]);

  useEffect(() => {
    const instrumentQuery = analysis.instrumentQuery.trim();
    if (!enabled || !instrumentQuery || analysis.directInstrument) {
      setSearch({ query: "", instruments: [], loading: false, error: null });
      return;
    }

    const registry = getSharedRegistry();
    if (!registry) {
      setSearch({ query: instrumentQuery, instruments: [], loading: false, error: null });
      return;
    }

    let cancelled = false;
    setSearch({ query: instrumentQuery, instruments: [], loading: true, error: null });
    const timer = setTimeout(() => {
      void searchTickerCandidates({
        query: instrumentQuery,
        tickers,
        dataProvider: registry.marketData,
        totalLimit: 4,
        localLimit: 3,
        includeOptionContracts: false,
      }).then((candidates) => {
        if (cancelled) return;
        setSearch({
          query: instrumentQuery,
          instruments: candidates.filter((candidate) => !isOtherVenueItem(candidate)).map(candidateToInstrument),
          loading: false,
          error: null,
        });
      }).catch((error: unknown) => {
        if (!cancelled) {
          setSearch({
            query: instrumentQuery,
            instruments: [],
            loading: false,
            error: searchFailureMessage(error),
          });
        }
      });
    }, 80);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [analysis.directInstrument, analysis.instrumentQuery, attempt, enabled, tickers]);

  const instruments = search.query === analysis.instrumentQuery
    ? search.instruments
    : [];
  // Securities and metrics come first: they are what most searches are after,
  // and they arrive well before plugin catalogs (which can take seconds), so
  // late plugin results append below instead of pushing the list around.
  const suggestions = useMemo(() => {
    const builtIn = buildSeriesCatalogSuggestions(query, defaultInstrument, instruments, MAX_SERIES_SUGGESTIONS, registered.entries);
    const provider = providerSearch.query === query.trim() ? providerSearch.suggestions : [];
    return [...builtIn, ...provider.filter((entry) => !builtIn.some((candidate) => candidate.id === entry.id))]
      .slice(0, MAX_SERIES_SUGGESTIONS);
  }, [defaultInstrument, instruments, language, providerSearch, query, registered.entries]);

  return {
    suggestions,
    instruments,
    retry,
    loading: registered.loading || (search.loading && search.query === analysis.instrumentQuery)
      || (providerSearch.loading && providerSearch.query === query.trim()),
    error: [registered.error,
      search.query === analysis.instrumentQuery ? search.error : null,
      providerSearch.query === query.trim() ? providerSearch.error : null,
    ].filter(Boolean).join(" ") || null,
  };
}
