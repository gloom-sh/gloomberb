import { Box } from "../../../../ui";
import { composeBuiltinPlugin, type PluginModule } from "../../plugin-module";
import { newsPluginMeta } from "../../builtin-plugin-meta";
import { useArticleSummary, useResolvedEntryValue } from "../../../../market-data/hooks";
import { instrumentFromTicker } from "../../../../market-data/request-types";
import { useCallback } from "react";
import { useDebouncedPluginPaneState, usePluginPaneState } from "../../../runtime";
import { EmptyState, PaneStatusBody, QueryBar, usePaneNoticeFooter } from "../../../../components";
import { useCompanyDataFooter } from "../../../../components/layout/pane/status-footer";
import { newsFallbackNotice } from "../../../../sources/gloomberb-cloud/news";
import { newsMuteSettingsDef, newsMutesApplyToFeed, useNewsMuteFilter } from "./wire/mutes";
import { t, tf } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { newsListEmptyCopy } from "./wire/filter-articles";
import { useNewsListSearch, useNewsListSearchHint } from "./wire/news/list-search";
import { usePopOutNewsArticle } from "./wire/news/pop-out";
import { useLoadNewsStory, useNewsArticles, useNewsTableLoadMore } from "../../../../news/hooks";
import { newsWireModule } from "./wire";
import { NewsDetailView, useNewsArticleDetail } from "./wire/news/detail-view";
import {
  NewsArticleStackView,
  type NewsSortPreference,
} from "./wire/news/table";
import { useNewsArticleFooter } from "./wire/news/footer";
import { usePersistedNewsArticles } from "./wire/persisted-articles";
import { newsLabel } from "./wire/news-labels";
import { useNewsReadState } from "./wire/read-state";
import { createTickerSurfacePaneTemplate } from "../../shared/ticker-surface";
import { tickerNewsHeadless } from "./headless";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { TICKER_NEWS_TAB_ID, TICKER_NEWS_TEMPLATE_ID, tickerNewsQuery, tickerNewsStateKeys } from "./ticker-news";
import { displayTickerKey } from "../../../../utils/exchanges";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import type { TickerRecord } from "../../../../types/ticker";

type NewsOrder = "rank" | "latest";

/** What the Sort control offers. A column header can put the list in any other order. */
const ORDER_SORTS: Record<NewsOrder, NewsSortPreference> = {
  rank: { columnId: "rank", direction: "desc" },
  latest: { columnId: "time", direction: "desc" },
};

/** The choice a sort is, none for an order only a column header gives: the control then marks neither. */
export function tickerNewsOrder({ columnId, direction }: NewsSortPreference): NewsOrder | "" {
  if (direction !== "desc") return "";
  return columnId === "rank" ? "rank" : columnId === "time" ? "latest" : "";
}

export function tickerNewsEmptyCopy(
  ticker: Pick<TickerRecord, "metadata">,
  query: string,
  loadedCount: number,
  unmutedCount: number,
) {
  const displaySymbol = displayTickerKey(ticker.metadata.ticker);
  return newsListEmptyCopy({
    query,
    loadedCount,
    unmutedCount,
    fallback: {
      title: tf("No news for {symbol}", { symbol: displaySymbol }),
      hint: t("Stories appear as sources publish them."),
    },
  });
}

function TickerNewsView({ width, height, focused }: { width: number; height: number; focused: boolean }) {
  const language = useAppLanguage();
  const { ticker } = usePaneTickerIdentity();
  const symbol = ticker?.metadata.ticker ?? "none";
  const stateKeys = tickerNewsStateKeys(symbol);
  const [selectedArticleId, setSelectedArticleId] = useDebouncedPluginPaneState<string | null>(
    stateKeys.selectedArticleId,
    null,
  );
  // "rank" once the saved sort applies; until the reader picks one the list is the latest news.
  const [order, setOrder] = usePluginPaneState<NewsOrder>("ticker-news:order", "latest");
  const [savedSort, setSavedSort] = usePluginPaneState<NewsSortPreference>("ticker-news:sort", ORDER_SORTS.rank);
  const sortPreference = order === "latest" ? ORDER_SORTS.latest : savedSort;
  const setSortPreference = useCallback((next: NewsSortPreference) => {
    setSavedSort(next);
    setOrder(tickerNewsOrder(next) === "latest" ? "latest" : "rank");
  }, [setOrder, setSavedSort]);
  const instrument = instrumentFromTicker(ticker, ticker?.metadata.ticker ?? null);
  const newsQuery = tickerNewsQuery(ticker);
  const newsState = useNewsArticles(newsQuery);
  const loaded = usePersistedNewsArticles(
    `articles:${instrument?.symbol ?? "none"}:${instrument?.exchange ?? ""}`,
    newsState,
  );
  const news = useNewsMuteFilter(loaded, newsMutesApplyToFeed(newsQuery?.feed));
  const search = useNewsListSearch(news, "ticker-news", symbol);
  const visibleArticles = search.filteredArticles;
  const { readArticleIds, markArticleRead } = useNewsReadState();
  const { scrollRef, onBodyScrollActivity } = useNewsTableLoadMore(newsQuery, newsState);
  const loadNewsStory = useLoadNewsStory();
  const { detailArticle, detailLoading, detailError, openArticle, closeDetail } = useNewsArticleDetail(
    visibleArticles,
    loadNewsStory,
    stateKeys.openArticleId,
  );
  const popOutArticle = usePopOutNewsArticle(closeDetail);
  const openListedArticle = useCallback((article: typeof visibleArticles[number]) => {
    search.blurSearch();
    openArticle(article);
  }, [openArticle, search.blurSearch]);
  const loading = newsState.phase === "loading"
    || (newsState.phase === "refreshing" && loaded.length === 0);
  const error = newsState.error;
  const articleSummaryEntry = useArticleSummary(
    detailArticle && !detailArticle.summary ? detailArticle.url : null,
  );
  const fetchedSummary = useResolvedEntryValue(articleSummaryEntry);
  const loadingSummary = articleSummaryEntry?.phase === "loading"
    || articleSummaryEntry?.phase === "refreshing";
  const detailWithSummary = detailArticle && !detailArticle.summary && fetchedSummary
    ? { ...detailArticle, summary: fetchedSummary }
    : detailArticle;
  const detailOpen = !!detailWithSummary;
  const listFocused = focused && !search.searchFocused;
  const selectedArticle = visibleArticles.find((article) => article.id === selectedArticleId) ?? null;
  const readableArticle = detailWithSummary ?? selectedArticle;
  const popOutReadable = useCallback(() => {
    if (!readableArticle) return;
    markArticleRead(readableArticle.id);
    popOutArticle(readableArticle);
  }, [markArticleRead, popOutArticle, readableArticle]);

  useNewsListSearchHint("ticker-news", focused && !detailOpen, search.focusSearch);
  // A coin pair or a future no story is filed under lists the stories that mention the coin or the commodity; the footer says so.
  const searchedFor = loaded[0]?.searchedFor;
  const selectedSymbol = instrument?.symbol;
  const fallbackNotice = searchedFor && selectedSymbol
    ? language === "zh-CN"
      ? tf("No stories are filed under {ticker}; these mention {searchedFor}.", {
        ticker: selectedSymbol,
        searchedFor,
      })
      : newsFallbackNotice(selectedSymbol, searchedFor)
    : null;
  usePaneNoticeFooter({
    registrationId: "ticker-news-notices",
    notices: fallbackNotice ? [fallbackNotice] : [],
    focused,
  });
  useNewsArticleFooter({
    registrationId: "news",
    focused: listFocused,
    article: detailArticle,
    // Stale rows stay on screen during a refresh or a failure, so the pane says
    // so in the footer instead of replacing them.
    loading: detailLoading || (loading && loaded.length > 0),
    error: [error, detailError].filter(Boolean).join(" ") || null,
    info: loadingSummary
      ? [{
        id: "summary",
        parts: [{ text: language === "zh-CN" ? t("summary loading") : "summary loading", tone: "muted" as const }],
      }]
      : undefined,
    onPopOut: readableArticle ? popOutReadable : undefined,
    feedAccess: newsState.access,
  });
  // A receipt's or foreign line's stories are its company's, read from the home line.
  useCompanyDataFooter(newsState.companyFrom, !detailOpen);

  useRemoteUiNode(ticker && newsState.phase === "ready" && !error && !loaded.length
    ? { role: "report-empty-answer", label: "News", getMetadata: () => ({ text: `No news for ${symbol}` }) } : null);
  if (!ticker) {
    return (
      <Box paddingX={1} paddingY={1}>
        <EmptyState title="No ticker selected." message="Pick a ticker to load its news." />
      </Box>
    );
  }

  const emptyCopy = tickerNewsEmptyCopy(ticker, search.searchQuery, loaded.length, news.length);

  return (
    <NewsArticleStackView
      articles={visibleArticles}
      focused={listFocused}
      width={width}
      rootHeight={height}
      readArticleIds={readArticleIds}
      selectedArticleId={selectedArticleId}
      setSelectedArticleId={setSelectedArticleId}
      groupByDay
      sortPreference={sortPreference}
      setSortPreference={setSortPreference}
      onOpenArticle={openListedArticle}
      onArticleRead={markArticleRead}
      detailOpen={detailOpen}
      onBack={closeDetail}
      detailContent={detailWithSummary ? (
        <NewsDetailView
          item={detailWithSummary}
          focused={listFocused}
          width={width}
        />
      ) : (
        <Box flexGrow={1} />
      )}
      columns={["rank", "time", "source", "title", "categories", "sentiment"]}
      rootBefore={(
        <QueryBar
          width={width}
          filters={[{
            id: "order", label: "Sort", inline: true, value: tickerNewsOrder(sortPreference),
            options: [{ value: "rank", label: newsLabel("Top") }, { value: "latest", label: newsLabel("Latest") }],
            onChange: (value: NewsOrder) => {
              setSortPreference(ORDER_SORTS[value]);
              // The other list starts at its first story.
              setSelectedArticleId(null);
              scrollRef.current?.scrollTo(0);
            },
          }]}
          search={{
            value: search.searchQuery,
            onChange: search.setSearchQuery,
            focused: focused && !detailOpen,
            ...search.searchProps,
          }}
        />
      )}
      emptyContent={(
        <PaneStatusBody
          loading={loading}
          error={error}
          empty
          subject="News"
          emptyTitle={emptyCopy.title}
          emptyMessage={emptyCopy.hint}
        />
      )}
      emptyStateTitle={emptyCopy.title}
      emptyStateHint={emptyCopy.hint}
      scrollRef={scrollRef}
      onBodyScrollActivity={onBodyScrollActivity}
      initialScrollIndex={search.initialScrollIndex}
      onVisibleRangeChange={search.onVisibleRangeChange}
      visibleRangeKey={search.visibleRangeKey}
    />
  );
}

export const tickerNewsModule: PluginModule = {
  panes: [
    {
      id: "ticker-news",
      name: "Ticker News",
      icon: "C",
      component: TickerNewsView,
      defaultPosition: "right",
      shareItem: { open: true, ticker: true },
      tickerFollower: true,
      defaultMode: "floating",
      defaultFloatingSize: { width: 100, height: 32 },
      settings: (context) => newsMuteSettingsDef(context, "Ticker News Settings"),
    },
  ],

  paneTemplates: [
    {
      ...createTickerSurfacePaneTemplate({
        id: TICKER_NEWS_TEMPLATE_ID,
        paneId: "ticker-news",
        label: "Ticker News",
        description: "Company news for the selected ticker.",
        keywords: ["company", "ticker", "news", "headlines", "cn"],
        shortcut: "CN",
        publicShare: true,
      }),
      headless: tickerNewsHeadless,
    },
  ],

  setup(ctx) {
    ctx.registerTickerResearchTab({
      id: TICKER_NEWS_TAB_ID,
      name: "News",
      order: 40,
      component: TickerNewsView,
    });
  },
};

export const newsPlugin = composeBuiltinPlugin({
  ...newsPluginMeta,
  modules: [tickerNewsModule, newsWireModule],
});
