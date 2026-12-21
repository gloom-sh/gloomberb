import { newsLabel } from "../news-labels";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Box } from "../../../../../../ui";
import { apiClient } from "../../../../../../api-client";
import type { CloudAltLocalNewsItem, CloudAltLocalNewsPayload } from "../../../../../../api-client/altdata";
import { cloudNewsSnapshotScope } from "../../../../../../news/cloud-session";
import { RegionalNewsCache } from "../../../../../../news/regional-cache";
import type { NewsAccess, NewsArticle, NewsQuery } from "../../../../../../news/types";
import { useLoadNewsStory, useNewsArticles, useNewsTableLoadMore } from "../../../../../../news/hooks";
import type { PaneProps } from "../../../../../../types/plugin";
import { useDebouncedPluginPaneState, usePluginConfigState, usePluginPaneState } from "../../../../../runtime";
import { PaneStatusBody, QueryBar, type QueryBarFilter, type QueryBarSearch } from "../../../../../../components";
import { NewsDetailView, useNewsArticleDetail } from "./detail-view";
import {
  NewsArticleStackView,
  type NewsColumnId,
  type NewsSortPreference,
} from "./table";
import { useNewsArticleFooter } from "./footer";
import { useNewsReadState } from "../read-state";
import { usePersistedNewsArticles } from "../persisted-articles";
import { t } from "../../../../../../i18n";
import { useAppLanguage } from "../../../../../../i18n/react";
import { newsListEmptyCopy } from "../filter-articles";
import { useNewsListSearch, useNewsListSearchHint } from "./list-search";
import { newsMutesApplyToFeed, useNewsMuteFilter } from "../mutes";
import { usePopOutNewsArticle } from "./pop-out";
import { newsFeedSnapshotSuffix, parseNewsFeedSettings } from "../feed-config";

interface NewsArticleStackOptions {
  /** Prefix of every key the pane persists, and of its footer registration. */
  paneKey: string;
  listKey?: string;
  articles: NewsArticle[];
  focused: boolean;
  width: number;
  columns: NewsColumnId[];
  defaultSort: NewsSortPreference;
  /** Rows stay on screen while a refresh runs, so the footer says it is loading. */
  refreshing: boolean;
  error: string | null;
  /** Which news the rows are, from the service's answer, for the footer's real-time or delayed label. */
  feedAccess?: NewsAccess | null;
  regionalAccess?: Pick<CloudAltLocalNewsPayload, "pro" | "locked"> | null;
}

/** Selection, sort, the open story, read state and the footer of a wire pane, as the props its NewsArticleStackView needs. */
export function useNewsArticleStack({
  paneKey,
  listKey,
  articles,
  focused,
  width,
  columns,
  defaultSort,
  refreshing,
  error,
  feedAccess,
  regionalAccess,
}: NewsArticleStackOptions) {
  const [selectedArticleId, setSelectedArticleId] = useDebouncedPluginPaneState<string | null>(
    `${paneKey}:selectedArticleId`,
    null,
  );
  const [sortPreference, setSortPreference] = usePluginPaneState<NewsSortPreference>(
    `${paneKey}:sort`,
    defaultSort,
  );
  const search = useNewsListSearch(articles, paneKey, listKey);
  const visibleArticles = search.filteredArticles;
  const loadNewsStory = useLoadNewsStory();
  const { detailArticle, detailLoading, detailError, openArticle, closeDetail } = useNewsArticleDetail(
    visibleArticles,
    regionalAccess === undefined ? loadNewsStory : undefined,
    `${paneKey}:openArticleId`,
  );
  const { readArticleIds, markArticleRead } = useNewsReadState();
  const detailOpen = !!detailArticle;
  const listFocused = focused && !search.searchFocused;
  const readableArticle = detailArticle
    ?? visibleArticles.find((article) => article.id === selectedArticleId)
    ?? null;
  const popOutArticle = usePopOutNewsArticle(closeDetail);
  const popOutReadable = useCallback(() => {
    if (!readableArticle) return;
    markArticleRead(readableArticle.id);
    popOutArticle(readableArticle);
  }, [markArticleRead, popOutArticle, readableArticle]);
  const openListedArticle = useCallback((article: NewsArticle) => {
    search.blurSearch();
    openArticle(article);
  }, [openArticle, search.blurSearch]);
  const searchBar: QueryBarSearch = {
    value: search.searchQuery,
    onChange: search.setSearchQuery,
    focused: focused && !detailOpen,
    ...search.searchProps,
  };

  useNewsListSearchHint(`news-wire:${paneKey}`, focused && !detailOpen, search.focusSearch);
  useNewsArticleFooter({
    registrationId: `news-wire:${paneKey}`,
    focused: listFocused,
    article: detailArticle,
    loading: detailLoading || refreshing,
    error: [error, detailError].filter(Boolean).join(" ") || null,
    onPopOut: readableArticle ? popOutReadable : undefined,
    feedAccess,
    regionalAccess,
  });

  return {
    articles: visibleArticles,
    focused: listFocused,
    width,
    columns,
    readArticleIds,
    selectedArticleId,
    setSelectedArticleId,
    sortPreference: columns.includes(sortPreference.columnId) ? sortPreference : defaultSort,
    setSortPreference,
    onOpenArticle: openListedArticle,
    onArticleRead: markArticleRead,
    detailOpen,
    onBack: closeDetail,
    detailContent: detailArticle ? (
      <NewsDetailView
        item={detailArticle}
        focused={listFocused}
        width={width}
      />
    ) : (
      <Box flexGrow={1} />
    ),
    search: searchBar,
    searchQuery: search.searchQuery,
    initialScrollIndex: search.initialScrollIndex,
    onVisibleRangeChange: search.onVisibleRangeChange,
    visibleRangeKey: search.visibleRangeKey,
  };
}

const LOCAL_NEWS_REGIONS = [
  { value: "ALL", label: "Global wire" },
  { value: "ASIA", label: "Asia local (all)" },
  { value: "HK", label: "Hong Kong (HK)" },
  { value: "JP", label: "Japan (JP)" },
  { value: "KR", label: "Korea (KR)" },
  { value: "CN", label: "China (CN)" },
  { value: "TW", label: "Taiwan (TW)" },
  { value: "SG", label: "Singapore (SG)" },
  { value: "IN", label: "India (IN)" },
  { value: "AU", label: "Australia (AU)" },
  { value: "MY", label: "Malaysia (MY)" },
  { value: "TH", label: "Thailand (TH)" },
  { value: "ID", label: "Indonesia (ID)" },
  { value: "VN", label: "Vietnam (VN)" },
  { value: "PH", label: "Philippines (PH)" },
] as const;

const regionalCache = new RegionalNewsCache(cloudNewsSnapshotScope);
const subscribeRegionalScope = (listener: () => void) => apiClient.subscribeCurrentUser(() => {
  regionalCache.current();
  listener();
});

function localNewsItemToArticle(item: CloudAltLocalNewsItem): NewsArticle {
  const parsed = new Date(item.publishedAt);
  const publishedAt = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const summaryParts = [
    item.titleOriginal ? `Original headline: ${item.titleOriginal}` : null,
    item.summary,
  ].filter(Boolean);
  return {
    id: `local:${item.id}`,
    title: item.title,
    url: item.url ?? "",
    source: item.country ? `${item.country} · ${item.publisher}` : item.publisher,
    publishedAt,
    summary: summaryParts.join("\n\n") || undefined,
    topic: item.category || "local_news",
    topics: item.country ? [item.country] : [],
    sectors: [],
    categories: [item.country, item.language].filter((v): v is string => Boolean(v)),
    tickers: item.symbol ? [item.symbol] : [],
    scores: { importance: 0, urgency: 0, marketImpact: 0, novelty: 0, confidence: 0 },
    isBreaking: false,
    isDeveloping: false,
    importance: 0,
  };
}

export interface NewsPresetPaneConfig {
  paneKey: string;
  title: string;
  query: NewsQuery;
  columns: NewsColumnId[];
  defaultSort: NewsSortPreference;
  emptyStateTitle: string;
  emptyStateHint: string;
  /** Enables a Region filter in QueryBar to switch between the global wire and regional local financial press. */
  regionalFilter?: boolean;
}

function NewsPresetPane({
  focused,
  width,
  height,
  paneKey,
  title,
  query,
  columns,
  defaultSort,
  emptyStateTitle,
  emptyStateHint,
  regionalFilter = false,
}: PaneProps & NewsPresetPaneConfig) {
  const [region, setRegion] = usePluginPaneState<string>(`${paneKey}:region`, "ALL");
  const useRegional = regionalFilter && region !== "ALL" && LOCAL_NEWS_REGIONS.some((item) => item.value === region);
  const scope = useSyncExternalStore(subscribeRegionalScope, regionalCache.current, regionalCache.current);
  const [regionalResult, setRegionalResult] = useState<{
    scope: typeof scope;
    region: string;
    payload?: CloudAltLocalNewsPayload;
    error?: string;
  } | null>(null);
  const result = regionalResult?.scope === scope && regionalResult.region === region ? regionalResult : null;
  const regionalPayload = result?.payload;
  const regionalArticles = useMemo(() => regionalPayload?.items.map(localNewsItemToArticle) ?? [], [regionalPayload]);
  const regionalError = result?.error ?? null;

  useEffect(() => {
    setRegionalResult(null);
    if (!useRegional || !scope.scope) return;
    const controller = new AbortController();
    void regionalCache.load(scope, region, controller.signal, () => apiClient.getCloudAltLocalNews(
        { country: region === "ASIA" ? undefined : region, limit: 80 },
        { signal: controller.signal },
      ))
      .then((payload) => {
        if (payload && !controller.signal.aborted && scope === regionalCache.current()) {
          setRegionalResult({ scope, region, payload });
        }
      })
      .catch((err) => {
        if (controller.signal.aborted || scope !== regionalCache.current()) return;
        setRegionalResult({ scope, region, error: err instanceof Error ? err.message : newsLabel("Unable to load regional news.") });
      });
    return () => controller.abort();
  }, [region, scope, useRegional]);

  const [storedFeeds] = usePluginConfigState<unknown>("feeds", null);
  const [storedDisabledIds] = usePluginConfigState<unknown>("disabledDefaultFeedIds", null);
  // The first query can finish before RSS registers, and desktop queries may
  // use Cloud alone. A settings failure must remain visible in either case.
  const feedSettings = useMemo(() => query.feed === "latest"
    ? parseNewsFeedSettings(storedFeeds, storedDisabledIds)
    : null, [query.feed, storedFeeds, storedDisabledIds]);
  const settingsError = feedSettings?.error;
  const snapshotSuffix = useMemo(() => (
    feedSettings ? newsFeedSnapshotSuffix(feedSettings) : ""
  ), [feedSettings]);
  const snapshotKey = snapshotSuffix ? `${paneKey}:${snapshotSuffix}:articles` : `${paneKey}:articles`;
  const newsState = useNewsArticles(query);
  const wireError = settingsError ?? newsState.error;
  const persisted = usePersistedNewsArticles(snapshotKey, {
    articles: newsState.articles,
    phase: newsState.phase,
    error: wireError,
  });
  const wireArticles = useNewsMuteFilter(persisted, newsMutesApplyToFeed(query.feed));
  const { scrollRef, onBodyScrollActivity } = useNewsTableLoadMore(query, newsState);
  // The aggregator opens a query in "loading", so the first paint is a loading
  // body rather than a definitive empty wire.
  const wireLoading = newsState.phase === "loading"
    || (newsState.phase === "refreshing" && persisted.length === 0);

  const articles = useRegional ? regionalArticles : wireArticles;
  const loading = useRegional ? !result : wireLoading;
  const error = useRegional ? regionalError : wireError;

  const { search, searchQuery, ...stack } = useNewsArticleStack({
    paneKey: useRegional ? `${paneKey}:region:${region}` : paneKey,
    articles,
    focused,
    width,
    columns,
    defaultSort,
    refreshing: !useRegional && wireLoading && persisted.length > 0,
    error,
    feedAccess: useRegional ? null : newsState.access,
    regionalAccess: useRegional ? regionalPayload ?? null : undefined,
  });
  const emptyCopy = newsListEmptyCopy({
    query: searchQuery,
    loadedCount: useRegional ? regionalArticles.length : persisted.length,
    unmutedCount: articles.length,
    fallback: useRegional
      ? { title: t("No regional articles"), hint: t("Try another market or clear the filter.") }
      : { title: t(emptyStateTitle), hint: t(emptyStateHint) },
  });

  const language = useAppLanguage();
  const filters: QueryBarFilter[] | undefined = useMemo(() => {
    if (!regionalFilter) return undefined;
    return [{
      kind: "select",
      id: "region",
      label: "Region",
      value: region,
      options: LOCAL_NEWS_REGIONS.map((item) => ({ value: item.value, label: t(item.label) })),
      onChange: setRegion,
    }];
  }, [language, region, regionalFilter, setRegion]);

  return (
    <NewsArticleStackView
      {...stack}
      rootHeight={height}
      rootBefore={(
        <QueryBar
          width={width}
          search={search}
          filters={filters}
        />
      )}
      emptyContent={(
        <PaneStatusBody
          loading={loading}
          error={error}
          empty
          subject={title === "Breaking news" ? newsLabel(title) : t(title)}
          emptyTitle={emptyCopy.title}
          emptyMessage={emptyCopy.hint}
        />
      )}
      emptyStateTitle={emptyCopy.title}
      emptyStateHint={emptyCopy.hint}
      scrollRef={scrollRef}
      onBodyScrollActivity={onBodyScrollActivity}
    />
  );
}

export function createNewsPresetPane(config: NewsPresetPaneConfig) {
  return function PresetNewsPane(props: PaneProps) {
    return <NewsPresetPane {...props} {...config} />;
  };
}
