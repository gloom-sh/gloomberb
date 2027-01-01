import { useNewsDisplay } from "../../../../news/display-language";
import { useCallback, useMemo, type ReactNode } from "react";
import { ColumnGrid, SectionHeading, type ColumnGridCell, type ColumnGridColumn } from "../../../../components";
import { t, tf } from "../../../../i18n";
import { useNewsArticles } from "../../../../news/hooks";
import { useAppSelector } from "../../../../state/app/context";
import type { MarketNewsItem } from "../../../../types/news-source";
import type { TickerRecord } from "../../../../types/ticker";
import { Box, useUiCapabilities } from "../../../../ui";
import { clipToDisplayWidth } from "../../../../utils/format";
import { usePluginAppActions, usePluginPaneState } from "../../../runtime";
import { withPluginStateNamespace } from "../../../runtime/context";
import { newsPluginMeta } from "../../builtin-plugin-meta";
import { newsMutesApplyToFeed, useNewsMuteFilter } from "./wire/mutes";
import { useNewsReadState } from "./wire/read-state";
import { openNewsStoryPane } from "./wire/news/pop-out";
import { newsFeedRealtime } from "./wire/news/footer";
import { CLOUD_NEWS_DELAY_HOURS } from "../../../../api-client/plan-access";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";
import { formatDay } from "../../../../utils/day-format";
import { formatReaderClockLabel, readerDate, readerColumnZoneLabel, readerZoneLabel, withCellZoneLabel } from "../../../../utils/utc-time";
import {
  MIN_HEADLINE_WIDTH,
  NEWS_SOURCE_WIDTH,
  NEWS_TIME_WIDTH,
  newsHeadlineCell,
  newsSourceCell,
  newsTimeCell,
  type NewsRowCell,
} from "./wire/news/row";
import { tickerNewsQuery, tickerNewsStateKeys } from "./ticker-news";

/** Enough to see what is being said about the company; the News view has the rest. */
const OVERVIEW_STORY_COUNT = 3;
const COLUMN_GAP = 1;
/** The desktop's headline never gets narrower than this many characters; the grid clips past it. */
const HEADLINE_MIN_TRACK = 16;

export interface NewsPreview {
  rows: Array<{ id: string; when: string; source: string; text: string; read: boolean; action: string; open: () => void }>;
  delay?: string;
  openAll: () => void;
}

interface TickerNewsHeadlinesProps {
  preview?: (news: NewsPreview) => ReactNode;
  openAll: () => void;
  ticker: TickerRecord;
  /** The terminal's width for the rows, in cells, and what the desktop decides the source column from. */
  width: number;
  /**
   * Shows this pane's News view, and says whether it could: a pane locked to
   * one view, or with no News view, opens a story in a pane of its own.
   */
  openNewsView?: () => boolean;
  /** Under the headlines while there are any: the way into the ticker's full news. */
  children?: ReactNode;
}

function gridCell(cell: NewsRowCell, width: number, desktop: boolean): { text: string; color: string; attributes?: number } {
  // The terminal cuts with an ellipsis, as the news tables do; the desktop and the web cut in CSS.
  return { ...cell, text: desktop ? cell.text : clipToDisplayWidth(cell.text, width) };
}

/**
 * A ticker's latest company news, newest first, as a short section of an overview: the time, the
 * source and the headline, as the news tables show a story, under a heading that names the zone of the times (`News · HKT`).
 */
function TickerNewsHeadlinesView({ ticker, width, openNewsView, children, preview, openAll }: TickerNewsHeadlinesProps) {
  useReaderClockZone();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const newsOff = useAppSelector((state) => state.config.disabledPlugins.includes(newsPluginMeta.id));
  const query = useMemo(() => tickerNewsQuery(ticker), [ticker]);
  const feed = useNewsArticles(newsOff ? null : query);
  const unmuted = useNewsMuteFilter(feed.articles, newsMutesApplyToFeed(query?.feed));
  const latest = useMemo(
    () => [...unmuted].sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime()).slice(0, OVERVIEW_STORY_COUNT),
    [unmuted],
  );
  const display = useNewsDisplay(latest);
  const { readArticleIds, markArticleRead } = useNewsReadState();
  const { createPaneFromTemplate } = usePluginAppActions();
  // The News view's own state for this ticker, which it opens the story from.
  const stateKeys = tickerNewsStateKeys(ticker.metadata.ticker);
  const [, setSelectedArticleId] = usePluginPaneState<string | null>(stateKeys.selectedArticleId, null);
  const [, setOpenArticleId] = usePluginPaneState<string | null>(stateKeys.openArticleId, null);
  const openStory = useCallback((article: MarketNewsItem) => {
    markArticleRead(article.id);
    if (openNewsView?.()) {
      setSelectedArticleId(article.id);
      setOpenArticleId(article.id);
      return;
    }
    openNewsStoryPane(article, createPaneFromTemplate);
  }, [createPaneFromTemplate, markArticleRead, openNewsView, setOpenArticleId, setSelectedArticleId]);

  const delayed = newsFeedRealtime(feed.access ?? null) === false;

  const previewTime = (time: number) => {
    const day = readerDate(time), today = readerDate(Date.now());
    return day === today ? formatReaderClockLabel(time) : formatDay(day, day.slice(0, 4) === today.slice(0, 4) ? "no-year" : "full");
  };
  if (preview) return preview({
    rows: latest.map((article) => ({
      id: article.id, when: previewTime(article.publishedAt.getTime()), source: newsSourceCell(article).text,
      text: newsHeadlineCell(display(article), { read: readArticleIds.has(article.id) }).text, read: readArticleIds.has(article.id),
      action: t("Read"), open: () => openStory(article),
    })),
    delay: latest.length && delayed ? tf("{count}h delayed", { count: CLOUD_NEWS_DELAY_HOURS }) : undefined,
    openAll,
  });
  if (latest.length === 0) return null;
  const instants = latest.map((article) => article.publishedAt.getTime());
  const zoneLabel = readerColumnZoneLabel(instants);
  const timeWidth = zoneLabel.kind === "mixed"
    ? NEWS_TIME_WIDTH + 1 + instants.reduce((max, at) => Math.max(max, readerZoneLabel(at).length), 0)
    : NEWS_TIME_WIDTH;

  // A narrow pane gives the headline the source's room, as the news tables do.
  const showSource = width - timeWidth - NEWS_SOURCE_WIDTH - COLUMN_GAP * 2 >= MIN_HEADLINE_WIDTH;
  const headlineWidth = Math.max(1, width - timeWidth - COLUMN_GAP - (showSource ? NEWS_SOURCE_WIDTH + COLUMN_GAP : 0));
  const columns: ColumnGridColumn[] = [
    { width: timeWidth },
    ...(showSource ? [{ width: NEWS_SOURCE_WIDTH, gapBefore: COLUMN_GAP }] : []),
    { width: headlineWidth, growFrom: Math.min(headlineWidth, HEADLINE_MIN_TRACK), gapBefore: COLUMN_GAP },
  ];
  const rows = latest.map((article): ColumnGridCell[] => {
    const timeCell = newsTimeCell(article);
    const labeledTime = zoneLabel.kind === "mixed"
      ? { ...timeCell, text: withCellZoneLabel(timeCell.text, article.publishedAt.getTime()) }
      : timeCell;
    return [
      gridCell(labeledTime, timeWidth, desktop),
      ...(showSource ? [gridCell(newsSourceCell(article), NEWS_SOURCE_WIDTH, desktop)] : []),
      {
        ...gridCell(newsHeadlineCell(display(article), { read: readArticleIds.has(article.id) }), headlineWidth, desktop),
        link: { label: tf("Open {label}", { label: article.title }), onOpen: () => openStory(article) },
      },
    ];
  });

  return (
    <Box flexDirection="column" data-gloom-role="overview-news">
      {/* The times are on the reader's clock, which the heading names when they share one season (or each cell names
          when they span a DST change). Stories held back for an account without real-time news say so, as the news tables' footer does. */}
      <SectionHeading title={[t("News"), ...(zoneLabel.kind === "single" ? [zoneLabel.label] : []), ...delayed ? [tf("{count}h delayed", { count: CLOUD_NEWS_DELAY_HOURS })] : []].join(" · ")} />
      <ColumnGrid columns={columns} rows={rows} width={width} role="news-headlines" />
      {children}
    </Box>
  );
}

/**
 * Read and written in the News plugin's own state, wherever it is drawn: the stories marked read are
 * the news tables', and a story opened here is the one the pane's News view shows.
 */
export const TickerNewsHeadlines = withPluginStateNamespace(newsPluginMeta.id, TickerNewsHeadlinesView);
