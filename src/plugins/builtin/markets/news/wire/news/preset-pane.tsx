import { newsLabel } from "../news-labels";
import { useCallback, useMemo } from "react";
import { Box } from "../../../../../../ui";
import type { CloudAltLocalNewsPayload } from "../../../../../../api-client/altdata";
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

export interface NewsPresetPaneConfig {
  paneKey: string;
  title: string;
  query: NewsQuery;
  columns: NewsColumnId[];
  defaultSort: NewsSortPreference;
  emptyStateTitle: string;
  emptyStateHint: string;
  /** Enables a Region filter in QueryBar to filter the unified Gloom Wire by market region. */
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
  const activeRegion = regionalFilter && region !== "ALL" && LOCAL_NEWS_REGIONS.some((item) => item.value === region)
    ? region
    : null;
  const effectiveQuery = useMemo<NewsQuery>(
    () => (activeRegion ? { ...query, regions: [activeRegion] } : query),
    [activeRegion, query],
  );

  const [storedFeeds] = usePluginConfigState<unknown>("feeds", null);
  const [storedDisabledIds] = usePluginConfigState<unknown>("disabledDefaultFeedIds", null);
  // The first query can finish before RSS registers, and desktop queries may
  // use Cloud alone. A settings failure must remain visible in either case.
  const feedSettings = useMemo(() => query.feed === "latest" && !activeRegion
    ? parseNewsFeedSettings(storedFeeds, storedDisabledIds)
    : null, [activeRegion, query.feed, storedFeeds, storedDisabledIds]);
  const settingsError = feedSettings?.error;
  const snapshotSuffix = useMemo(() => (
    feedSettings ? newsFeedSnapshotSuffix(feedSettings) : ""
  ), [feedSettings]);
  const snapshotKey = activeRegion
    ? `${paneKey}:region:${activeRegion}:articles`
    : snapshotSuffix ? `${paneKey}:${snapshotSuffix}:articles` : `${paneKey}:articles`;
  const newsState = useNewsArticles(effectiveQuery);
  const error = settingsError ?? newsState.error;
  const persisted = usePersistedNewsArticles(snapshotKey, {
    articles: newsState.articles,
    phase: newsState.phase,
    error,
  });
  const articles = useNewsMuteFilter(persisted, newsMutesApplyToFeed(query.feed));
  const { scrollRef, onBodyScrollActivity } = useNewsTableLoadMore(effectiveQuery, newsState);
  // The aggregator opens a query in "loading", so the first paint is a loading
  // body rather than a definitive empty wire.
  const loading = newsState.phase === "loading"
    || (newsState.phase === "refreshing" && persisted.length === 0);

  const { search, searchQuery, ...stack } = useNewsArticleStack({
    paneKey: activeRegion ? `${paneKey}:region:${activeRegion}` : paneKey,
    articles,
    focused,
    width,
    columns,
    defaultSort,
    refreshing: loading && persisted.length > 0,
    error,
    feedAccess: newsState.access,
  });
  const emptyCopy = newsListEmptyCopy({
    query: searchQuery,
    loadedCount: persisted.length,
    unmutedCount: articles.length,
    fallback: activeRegion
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
