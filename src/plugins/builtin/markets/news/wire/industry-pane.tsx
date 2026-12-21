import { tf } from "../../../../../i18n";
import { useAppLanguage } from "../../../../../i18n/react";
import { newsLabel } from "./news-labels";
import { useEffect, useMemo } from "react";
import type { PaneProps } from "../../../../../types/plugin";
import type { MarketNewsItem } from "../../../../../types/news-source";
import type { NewsQuery } from "../../../../../news/types";
import { useNewsArticles, useNewsTableLoadMore } from "../../../../../news/hooks";
import { usePluginPaneState } from "../../../../runtime";
import { PaneStatusBody, QueryBar, type QueryBarFilter, type SelectButtonOption } from "../../../../../components";
import { usePaneInstance, usePaneTitle } from "../../../../../state/app/context";
import { newsListEmptyCopy } from "./filter-articles";
import { newsMutesApplyToFeed, useNewsMuteFilter } from "./mutes";
import { useNewsArticleStack } from "./news/preset-pane";
import {
  NewsArticleStackView,
  type NewsColumnId,
  type NewsSortPreference,
} from "./news/table";
import { LettersBody } from "./letters/pane";
import { usePersistedNewsArticles } from "./persisted-articles";
import {
  NEWS_INDUSTRY_CODES,
  NEWS_QUERY_PRESETS,
  type NewsIndustryCode,
  parseNewsIndustryCode,
} from "../../../../../news/query-presets";

export const TOPIC_NEWS_TITLE = "Topic News";

const DEFAULT_SORT: NewsSortPreference = { columnId: "time", direction: "desc" };
const COLUMNS: NewsColumnId[] = ["time", "source", "title", "tickers", "categories", "sentiment"];
const VALID_CODES = NEWS_INDUSTRY_CODES.filter((entry) => entry.code !== "ALL")
  .map((entry) => entry.code)
  .join(" ");
interface IndustryArticles {
  articles: MarketNewsItem[];
  loading: boolean;
  error: string | null;
  query: NewsQuery | null;
  newsState: ReturnType<typeof useNewsArticles>;
}

/** A topic code asks the service for its own feed. */
function useIndustryArticles(entry: NewsIndustryCode | null): IndustryArticles {
  const topicQuery = entry?.topic ? NEWS_QUERY_PRESETS.topic(entry.topic) : null;
  const sectorQuery = entry && !entry.topic ? NEWS_QUERY_PRESETS.sectorAll : null;
  const topicState = useNewsArticles(topicQuery);
  const sectorState = useNewsArticles(sectorQuery);
  const topicArticles = usePersistedNewsArticles(
    `industry:topic:${entry?.topic ?? "none"}:articles`,
    topicState,
  );
  const allArticles = usePersistedNewsArticles("industry:sector:all:articles", sectorState);
  const sector = entry?.sector;
  const sectorArticles = useMemo(() => (
    sector
      ? allArticles.filter((article) => article.sectors.some((value) => value.toLowerCase() === sector))
      : allArticles
  ), [allArticles, sector]);

  const query = topicQuery ?? sectorQuery;
  const newsState = topicQuery ? topicState : sectorState;
  const shown = topicQuery ? topicArticles : sectorQuery ? sectorArticles : [];
  const persisted = topicQuery ? topicArticles : allArticles;
  return {
    articles: shown,
    loading: !!query && (newsState.phase === "loading"
      || (newsState.phase === "refreshing" && persisted.length === 0)),
    error: query ? newsState.error : null,
    query,
    newsState,
  };
}

export function IndustryPane(props: PaneProps) {
  const pane = usePaneInstance();
  // Held a sector id before NI took codes; the parser reads both.
  const [savedCode, setSavedCode] = usePluginPaneState<string>("industry:category", pane?.params?.code ?? "ALL");
  const entry = parseNewsIndustryCode(savedCode);
  const code = entry?.code ?? savedCode.trim().toUpperCase();
  usePaneTitle(code === "ALL" ? TOPIC_NEWS_TITLE : `NI ${code}`);

  const language = useAppLanguage();
  const options = useMemo<SelectButtonOption[]>(() => {
    const topics: SelectButtonOption[] = NEWS_INDUSTRY_CODES.map((topic) => ({
      value: topic.code,
      label: newsLabel(topic.label),
      keywords: [topic.code, topic.label],
      description: topic.code === "ALL" ? undefined : topic.code,
    }));
    if (!entry) topics.push({ value: code, label: code, description: newsLabel("Unknown code"), disabled: true });
    return topics;
  }, [code, entry, language]);
  const codeFilter: QueryBarFilter = {
    id: "code",
    label: newsLabel("Topic"),
    title: newsLabel("NI code"),
    value: code,
    defaultValue: "ALL",
    options,
    onChange: setSavedCode,
  };
  // Letters are links, not stories: they have their own list and none of the news hooks.
  if (entry?.letters) {
    return <LettersBody focused={props.focused} width={props.width} height={props.height} codeFilter={codeFilter} />;
  }
  return <IndustryNewsBody {...props} entry={entry} code={code} codeFilter={codeFilter} />;
}

function IndustryNewsBody({ focused, width, height, entry, code, codeFilter }: PaneProps & {
  entry: NewsIndustryCode | null;
  code: string;
  codeFilter: QueryBarFilter;
}) {
  const loaded = useIndustryArticles(entry);
  const articles = useNewsMuteFilter(loaded.articles, newsMutesApplyToFeed(loaded.query?.feed));
  const { scrollRef, onBodyScrollActivity } = useNewsTableLoadMore(loaded.query, loaded.newsState);
  const { search, searchQuery, ...stack } = useNewsArticleStack({
    paneKey: "industry",
    listKey: code,
    articles,
    focused,
    width,
    columns: COLUMNS,
    defaultSort: DEFAULT_SORT,
    refreshing: loaded.loading && loaded.articles.length > 0,
    error: loaded.error,
    feedAccess: loaded.query ? loaded.newsState.access : null,
  });
  const { setSelectedArticleId } = stack;

  useEffect(() => {
    setSelectedArticleId(null);
  }, [code, setSelectedArticleId]);

  const fallbackCopy = {
    title: entry ? tf("No {topic} news yet", { topic: newsLabel(entry.label) }) : tf("{code} is not an NI code", { code }),
    hint: entry ? newsLabel("Stories appear here as the wires publish them.") : tf("Codes: {codes}", { codes: VALID_CODES }),
  };
  const emptyCopy = entry
    ? newsListEmptyCopy({
      query: searchQuery,
      loadedCount: loaded.articles.length,
      unmutedCount: articles.length,
      fallback: fallbackCopy,
    })
    : fallbackCopy;
  const rootBefore = (
    <QueryBar
      width={width}
      search={search}
      filters={[codeFilter]}
    />
  );

  return (
    <NewsArticleStackView
      {...stack}
      rootHeight={height}
      rootBefore={rootBefore}
      impliedCategory={entry?.category}
      emptyContent={entry ? (
        <PaneStatusBody
          loading={loaded.loading}
          error={loaded.error}
          empty
          subject={newsLabel("Topic news")}
          emptyTitle={emptyCopy.title}
          emptyMessage={emptyCopy.hint}
        />
      ) : (
        <PaneStatusBody
          empty
          subject={newsLabel("Topic news")}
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
