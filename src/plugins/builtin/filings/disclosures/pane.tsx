import { translatedHintLabel } from "../../../../components/ui/key-hint-words";
import { t, tc, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiClient } from "../../../../api-client";
import type {
  CloudDisclosureCategory,
  CloudDisclosureDocumentPayload,
  CloudDisclosureItem,
  CloudDisclosureSummaryPayload,
} from "../../../../api-client/disclosures";
import {
  EmptyState,
  FeedDataTableStackView,
  QueryBar,
  Spinner,
  usePaneStatusLinkFooter,
  type FeedDataTableItem,
  type FeedDataTableTimeColumn,
  type PaneHint,
  type QueryBarFilter,
} from "../../../../components";
import { useAppSelector, usePaneSettingValue } from "../../../../public/react";
import { useShortcut } from "../../../../react/input";
import { useThemeColors } from "../../../../theme/theme-context";
import type { DetailFact } from "../../../../components/reader/detail-reader";
import type { PaneProps } from "../../../../types/plugin";
import { isPlainKey } from "../../../../utils/keyboard";
import { logFailure } from "../../../../utils/log-failure";
import { useDebouncedPluginPaneState, usePluginPaneState } from "../../../runtime";
import { SignInWall } from "../../../cloud-ui";
import {
  type DisclosureReaderDocumentState,
  type DisclosureReaderSummaryState,
} from "../../shared/disclosure-reader";
import { useOpenDescription } from "../../shared/open-description";
import { useOpenFilingLink } from "../../shared/open-filing";
import { toneColor } from "../../shared/research-cells";
import {
  CLOUD_SESSION_REQUIRED,
  isCloudSessionRequired,
  useResearchCloudSession,
} from "../../shared/research-cloud-session";
import {
  ALL_VALUE,
  buildScopeOptions,
  DISCLOSURE_CATEGORY_LABELS,
  DISCLOSURE_CATEGORY_OPTIONS,
  DISCLOSURE_MARKET_OPTIONS,
  disclosureCategoryTone,
  disclosureDetailBody,
  disclosureHeadline,
  disclosureTitle,
  disclosureScopeParams,
  disclosureSourceLabel,
  disclosureTimeCell,
  formatDisclosureFullLocalTime,
  PAN_ASIA_VALUE,
  parseDisclosuresArg,
  symbolsForScope,
} from "./model";

export const DISCLOSURES_PANE_ID = "disclosures";

/** A US filing is read in the SEC pane under the company's ticker, by the accession the feed keys it by. */
const filingTarget = (item: Pick<CloudDisclosureItem, "exchange" | "symbol" | "listingKey" | "externalId">) =>
  ({ symbol: item.exchange === "US" ? item.symbol : item.listingKey, accession: item.externalId });

const LIVE_POLL_INTERVAL_MS = 25_000;
const INITIAL_LIMIT = 100;

type CachedSummaryState = DisclosureReaderSummaryState;
type CachedDocumentState = DisclosureReaderDocumentState;

export function DisclosuresPane({ width, height, focused }: PaneProps) {
  const language = useAppLanguage();
  const colors = useThemeColors();
  const openFilingLink = useOpenFilingLink();
  const openDescription = useOpenDescription();
  const cloudSession = useResearchCloudSession();
  const config = useAppSelector((state) => state.config);
  const tickerMap = useAppSelector((state) => state.tickers);
  const allTickers = useMemo(() => [...tickerMap.values()], [tickerMap]);

  const [initialArg] = usePaneSettingValue("arg", "");
  const parsedArg = useMemo(
    () =>
      parseDisclosuresArg(
        typeof initialArg === "string" ? initialArg : undefined,
        config.watchlists,
        config.portfolios,
      ),
    [initialArg, config.watchlists, config.portfolios],
  );

  const [scope, setScope] = usePluginPaneState<string>(
    "scope",
    parsedArg.scope ?? ALL_VALUE,
  );
  const [market, setMarket] = usePluginPaneState<string>(
    "market",
    parsedArg.market ?? PAN_ASIA_VALUE,
  );
  const [category, setCategory] = usePluginPaneState<string>(
    "category",
    ALL_VALUE,
  );
  const [includeRoutine, setIncludeRoutine] = usePluginPaneState<boolean>(
    "includeRoutine",
    false,
  );
  const [searchQuery, setSearchQuery] = usePluginPaneState<string>("query", "");
  const [searchActive, setSearchActive] = useState(false);

  const [selectedIdx, setSelectedIdx] = useDebouncedPluginPaneState<number>(
    "selectedIdx",
    0,
  );
  const [openItemId, setOpenItemIdState] = useDebouncedPluginPaneState<
    string | null
  >("openDisclosureId", null);
  const setOpenItemId = useCallback(
    (next: string | null) => setOpenItemIdState(next, { immediate: true }),
    [setOpenItemIdState],
  );

  const scopeOptions = useMemo(
    () =>
      buildScopeOptions(
        config.watchlists,
        config.portfolios,
        parsedArg.customSymbols,
      ),
    [config.watchlists, config.portfolios, parsedArg.customSymbols, language],
  );

  const scopedSymbols = useMemo(
    () => symbolsForScope(scope, allTickers),
    [scope, allTickers],
  );

  const [rows, setRows] = useState<CloudDisclosureItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latestIdRef = useRef<number | null>(null);

  const [summaries, setSummaries] = useState<
    Record<number, CachedSummaryState>
  >({});
  const requestedSummaryIdsRef = useRef<Set<number>>(new Set());
  const [documents, setDocuments] = useState<
    Record<number, CachedDocumentState>
  >({});
  const requestedDocumentIdsRef = useRef<Set<number>>(new Set());

  const buildRequest = useCallback(
    (afterId?: number) => ({
      ...disclosureScopeParams(market, scopedSymbols),
      ...(category !== ALL_VALUE
        ? { categories: [category as CloudDisclosureCategory] }
        : {}),
      includeRoutine,
      ...(searchQuery.trim() ? { q: searchQuery.trim() } : {}),
      ...(afterId != null ? { afterId } : {}),
      limit: INITIAL_LIMIT,
    }),
    [market, scopedSymbols, category, includeRoutine, searchQuery],
  );

  const emptyScope = scopedSymbols !== null && scopedSymbols.length === 0;

  const loadFull = useCallback(
    async (background = false) => {
      if (emptyScope) {
        setRows([]);
        setLoading(false);
        setRefreshing(false);
        setError(null);
        latestIdRef.current = null;
        return;
      }
      if (background) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await apiClient.getCloudDisclosures(buildRequest());
        setRows(res.items);
        latestIdRef.current = res.latestId;
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Failed to load disclosures";
        setError(message);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [buildRequest, emptyScope],
  );

  const pollIncremental = useCallback(async () => {
    if (emptyScope) return;
    const afterId = latestIdRef.current;
    if (afterId == null) {
      await loadFull(true);
      return;
    }
    try {
      const res = await apiClient.getCloudDisclosures(buildRequest(afterId));
      if (res.items.length > 0) {
        const incoming = [...res.items].reverse();
        const maxId = Math.max(afterId, ...res.items.map((item) => item.id));
        latestIdRef.current = maxId;
        setRows((prev) => {
          const seen = new Set(incoming.map((i) => i.id));
          return [...incoming, ...prev.filter((i) => !seen.has(i.id))].slice(
            0,
            250,
          );
        });
      }
    } catch (err) {
      logFailure("disclosures", "Background live disclosure poll failed")(err);
    }
  }, [buildRequest, emptyScope, loadFull]);

  useEffect(() => {
    loadFull(false).catch(logFailure("disclosures", "Initial disclosure load failed"));
  }, [loadFull, cloudSession.requestKey]);

  useEffect(() => {
    const timer = setInterval(() => {
      pollIncremental().catch(logFailure("disclosures", "Incremental disclosure poll failed"));
    }, LIVE_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [pollIncremental]);

  const openDisclosure = useMemo(
    () => rows.find((item) => String(item.id) === openItemId) ?? null,
    [rows, openItemId],
  );

  const openDisclosureId = openDisclosure?.id ?? null;
  const openDisclosureHasSummary = Boolean(
    openDisclosure &&
      openDisclosure.summaryStatus === "ready" &&
      openDisclosure.summaryEn,
  );

  // Load the clean formatted full document body immediately on open so every
  // filing is readable inside the app without leaving to a browser.
  useEffect(() => {
    if (openDisclosureId == null) return;
    if (requestedDocumentIdsRef.current.has(openDisclosureId)) return;
    requestedDocumentIdsRef.current.add(openDisclosureId);

    const controller = new AbortController();
    const id = openDisclosureId;
    setDocuments((prev) => ({
      ...prev,
      [id]: {
        loading: true,
        error: null,
        text: null,
        truncated: false,
      },
    }));

    apiClient
      .getCloudDisclosureDocument(id, { signal: controller.signal })
      .then((res: CloudDisclosureDocumentPayload) => {
        setDocuments((prev) => ({
          ...prev,
          [id]: {
            loading: false,
            error: null,
            text: res.text,
            truncated: res.truncated,
            language: res.language,
          },
        }));
        if (res.summaryEn || res.translatedBodyEn) {
          setSummaries((prev) => {
            const current = prev[id];
            if (current?.summaryEn && current.translatedBodyEn) return prev;
            return {
              ...prev,
              [id]: {
                loading: current?.loading ?? false,
                error: null,
                summaryEn: current?.summaryEn ?? res.summaryEn,
                summaryPoints: current?.summaryPoints.length
                  ? current.summaryPoints
                  : (res.summaryPoints ?? []),
                translatedBodyEn:
                  current?.translatedBodyEn ?? res.translatedBodyEn ?? null,
                model: current?.model ?? res.summaryModel,
              },
            };
          });
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) {
          requestedDocumentIdsRef.current.delete(id);
          return;
        }
        setDocuments((prev) => ({
          ...prev,
          [id]: {
            loading: false,
            error:
              err instanceof Error ? err.message : "Failed to load document",
            text: null,
            truncated: false,
          },
        }));
      });

    return () => controller.abort();
  }, [openDisclosureId]);

  // Clear summary request memo when auth state changes so signing in unlocks AI summaries.
  useEffect(() => {
    requestedSummaryIdsRef.current.clear();
  }, [cloudSession.requestKey]);

  // Trigger single-call translate + summarize on demand when opening a
  // disclosure that doesn't already have a cached summary.
  useEffect(() => {
    if (openDisclosureId == null || openDisclosureHasSummary) return;
    if (!apiClient.isSignedIn()) {
      setSummaries((prev) => ({
        ...prev,
        [openDisclosureId]: {
          loading: false,
          error: CLOUD_SESSION_REQUIRED,
          summaryEn: prev[openDisclosureId]?.summaryEn ?? null,
          summaryPoints: prev[openDisclosureId]?.summaryPoints ?? [],
          translatedBodyEn: prev[openDisclosureId]?.translatedBodyEn ?? null,
          model: prev[openDisclosureId]?.model ?? null,
        },
      }));
      return;
    }
    if (requestedSummaryIdsRef.current.has(openDisclosureId)) return;
    requestedSummaryIdsRef.current.add(openDisclosureId);

    const controller = new AbortController();
    const id = openDisclosureId;
    setSummaries((prev) => ({
      ...prev,
      [id]: {
        loading: true,
        error: null,
        summaryEn: prev[id]?.summaryEn ?? null,
        summaryPoints: prev[id]?.summaryPoints ?? [],
        translatedBodyEn: prev[id]?.translatedBodyEn ?? null,
        model: prev[id]?.model ?? null,
      },
    }));

    apiClient
      .summarizeCloudDisclosure(id, { signal: controller.signal })
      .then((res: CloudDisclosureSummaryPayload) => {
        setSummaries((prev) => ({
          ...prev,
          [id]: {
            loading: false,
            error:
              res.summaryStatus === "ready"
                ? null
                : "Summary unavailable for this filing.",
            summaryEn: res.summaryEn,
            summaryPoints: res.summaryPoints ?? [],
            translatedBodyEn:
              res.translatedBodyEn ?? prev[id]?.translatedBodyEn ?? null,
            model: res.model,
          },
        }));
        if (res.summaryStatus === "ready" && res.summaryEn) {
          setRows((prev) =>
            prev.map((item) =>
              item.id === id
                ? {
                    ...item,
                    titleEn: res.titleEn || item.titleEn,
                    category: res.category || item.category,
                    summaryStatus: "ready",
                    summaryEn: res.summaryEn,
                    summaryPoints: res.summaryPoints ?? [],
                    summaryModel: res.model,
                  }
                : item,
            ),
          );
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) {
          requestedSummaryIdsRef.current.delete(id);
          return;
        }
        setSummaries((prev) => ({
          ...prev,
          [id]: {
            loading: false,
            error:
              err instanceof Error ? err.message : "Failed to summarize filing",
            summaryEn: prev[id]?.summaryEn ?? null,
            summaryPoints: prev[id]?.summaryPoints ?? [],
            translatedBodyEn: prev[id]?.translatedBodyEn ?? null,
            model: prev[id]?.model ?? null,
          },
        }));
      });

    return () => controller.abort();
  }, [openDisclosureId, openDisclosureHasSummary, cloudSession.requestKey]);

  const selectedDisclosure = openDisclosure ?? rows[selectedIdx] ?? null;

  useShortcut(
    (event) => {
      if (searchActive) return;
      if (isPlainKey(event, "r")) {
        loadFull(true).catch(logFailure("disclosures", "Manual disclosure refresh failed"));
      } else if (isPlainKey(event, "d") && selectedDisclosure) {
        openDescription(
          selectedDisclosure.symbol,
          selectedDisclosure.exchange === "US"
            ? undefined
            : selectedDisclosure.exchange,
        );
      }
    },
    { enabled: focused, scope: "disclosures" },
  );

  const hints = useMemo<PaneHint[]>(() => {
    const out: PaneHint[] = [];
    if (selectedDisclosure) {
      out.push({
        id: "disc-des",
        key: "d",
        label: translatedHintLabel("Security Description", "es"),
        title: tf("Open {ticker}", { ticker: selectedDisclosure.listingKey }),
        onPress: () =>
          openDescription(
            selectedDisclosure.symbol,
            selectedDisclosure.exchange === "US"
              ? undefined
              : selectedDisclosure.exchange,
          ),
      });
    }
    return out;
  }, [selectedDisclosure, openDescription, language]);

  const authWall = isCloudSessionRequired(error) && rows.length === 0;

  const openDocumentLoading =
    openDisclosureId != null && Boolean(documents[openDisclosureId]?.loading);

  usePaneStatusLinkFooter({
    registrationId: "disclosures",
    focused,
    url: openDisclosure?.url ?? selectedDisclosure?.url ?? null,
    source: selectedDisclosure?.publisher,
    label: t("filing"),
    // A US filing opens in the SEC pane; another exchange's announcement in the browser.
    onOpen: (url) => {
      const item = openDisclosure ?? selectedDisclosure;
      openFilingLink(url, item ? filingTarget(item) : {});
    },
    loading: loading || refreshing || openDocumentLoading,
    error: authWall ? null : error,
    hints,
    showOpenHint: Boolean(openDisclosure?.url ?? selectedDisclosure?.url),
  });

  const queryFilters = useMemo<QueryBarFilter[]>(
    () => [
      {
        id: "scope",
        label: t("Scope"),
        value: scope,
        defaultValue: ALL_VALUE,
        options: scopeOptions,
        onChange: (value: string) => {
          setScope(value);
          setSelectedIdx(0, { immediate: true });
          setOpenItemId(null);
        },
      },
      {
        id: "market",
        label: t("Market"),
        value: market,
        defaultValue: scope.startsWith("tickers:") ? ALL_VALUE : PAN_ASIA_VALUE,
        options: DISCLOSURE_MARKET_OPTIONS.map(({ value, label }) => ({ value, label: t(label) })),
        onChange: (value: string) => {
          setMarket(value);
          setSelectedIdx(0, { immediate: true });
          setOpenItemId(null);
        },
      },
      {
        id: "category",
        label: t("Category"),
        value: category,
        defaultValue: ALL_VALUE,
        options: DISCLOSURE_CATEGORY_OPTIONS.map(({ value, label }) => ({ value, label: label === "Results" ? tc("disclosure:", "Results") : t(label) })),
        onChange: (value: string) => {
          setCategory(value);
          setSelectedIdx(0, { immediate: true });
          setOpenItemId(null);
        },
      },
      {
        id: "routine",
        kind: "toggle",
        label: t("Show routine"),
        short: t("Routine"),
        value: includeRoutine,
        defaultValue: false,
        onChange: (value: boolean) => {
          setIncludeRoutine(value);
          setSelectedIdx(0, { immediate: true });
          setOpenItemId(null);
        },
      },
    ],
    [
      language,
      scope,
      scopeOptions,
      market,
      category,
      includeRoutine,
      setScope,
      setMarket,
      setCategory,
      setIncludeRoutine,
      setSelectedIdx,
      setOpenItemId,
    ],
  );

  const queryBar = (
    <QueryBar
      width={width}
      filters={queryFilters}
      search={{
        value: searchQuery,
        onChange: (value: string) => {
          setSearchQuery(value);
          setSelectedIdx(0, { immediate: true });
        },
        placeholder: t("Filter ticker, company or headline"),
        focused,
        active: searchActive,
        onActiveChange: setSearchActive,
        debounceMs: 250,
      }}
    />
  );

  const timeColumn = useMemo<FeedDataTableTimeColumn>(
    () => ({
      label: t("Local Time"),
      width: language === "zh-TW" ? 14 : 13,
      instant: true,
      format: (ts) => String(ts).slice(5, 16).replace("T", " "),
    }),
    [language],
  );

  const feedItems = useMemo<FeedDataTableItem[]>(() => {
    return rows.map((item) => {
      const catLabel =
        item.category === "results" ? tc("disclosure:", "Results") : t(DISCLOSURE_CATEGORY_LABELS[item.category] ?? "Corporate");
      const summaryState: CachedSummaryState =
        summaries[item.id] ?? {
          loading: false,
          error: null,
          summaryEn: item.summaryEn,
          summaryPoints: item.summaryPoints,
          translatedBodyEn: null,
          model: item.summaryModel,
        };
      const documentState: CachedDocumentState | null =
        documents[item.id] ?? null;
      const facts: DetailFact[] = [
        {
          label: t("Company"),
          value: `${item.companyName} (${item.listingKey})`,
          link: {
            label: tf("Open {ticker}", { ticker: item.listingKey }),
            onOpen: () =>
              openDescription(
                item.symbol,
                item.exchange === "US" ? undefined : item.exchange,
              ),
          },
        },
        {
          label: t("Exchange"),
          value: `${item.exchange} · ${item.publisher}`,
        },
        {
          label: t("Released"),
          value: formatDisclosureFullLocalTime(item, language),
        },
        {
          label: t("Category"),
          value: item.rawCategory
            ? `${catLabel} · ${item.rawCategory}`
            : catLabel,
          color: toneColor(
            disclosureCategoryTone(item.category, item.priceSensitive),
            colors,
          ),
        },
        ...(item.priceSensitive
          ? [
              {
                label: t("Flag"),
                value: t("Price Sensitive"),
                color: toneColor("accent", colors),
              },
            ]
          : []),
        {
          label: t("Document"),
          value: item.fileSize
            ? `${item.publisher} (${item.fileSize})`
            : item.publisher,
          link: {
            label: t("Open filing"),
            onOpen: () => openFilingLink(item.url, filingTarget(item)),
          },
        },
      ];

      return {
        id: String(item.id),
        eyebrow: disclosureSourceLabel(item),
        eyebrowColor: toneColor(
          disclosureCategoryTone(item.category, item.priceSensitive),
          colors,
        ),
        title: disclosureHeadline(item, language),
        timestamp: item.publishedAt,
        // Read at render time so a timed release can age past exchange midnight between feed updates.
        get timestampDisplay() { return disclosureTimeCell(item, language); },
        detailTitle: disclosureTitle(item, language),
        detailFacts: facts,
        detailMeta: [
          `${item.companyName} (${item.listingKey})`,
          `${item.publisher} · ${catLabel}`,
          formatDisclosureFullLocalTime(item, language),
        ],
        detailBody: disclosureDetailBody(item, summaryState, documentState, language),
        detailBodyFormat: "markdown",
      };
    });
  }, [rows, summaries, documents, language, colors, openFilingLink, openDescription]);

  if (authWall) {
    return (
      <SignInWall
        placement="disclosures-signin"
        action="view live global disclosures"
        needsVerification={cloudSession.needsVerification}
      />
    );
  }

  if (loading && rows.length === 0) {
    return <Spinner label={t("Loading live disclosures...")} />;
  }

  if (emptyScope) {
    return (
      <EmptyState
        title={t("No tickers in selected watchlist or portfolio.")}
        message={t("Add Asian or US stocks to this list, or switch Scope to All names.")}
      />
    );
  }

  return (
    <FeedDataTableStackView
      width={width}
      height={height}
      focused={focused}
      items={feedItems}
      selectedIdx={selectedIdx}
      onSelect={setSelectedIdx}
      openItemId={openItemId}
      onOpenItemIdChange={setOpenItemId}
      rootBefore={queryBar}
      sourceLabel="Ticker · Exchange"
      titleLabel="Disclosure"
      timeColumn={timeColumn}
      emptyStateTitle={
        error
          ? "Live disclosures unavailable."
          : "No disclosures match the current filters."
      }
      emptyStateHint={
        error ??
        "Try widening the market, clearing the search, or toggling Show routine."
      }
    />
  );
}
