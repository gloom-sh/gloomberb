import { useNewsDisplay } from "../../../../../../news/display-language";
import { useAppLanguage } from "../../../../../../i18n/react";
import { translatedHintLabel } from "../../../../../../components/ui/key-hint-words";
import { newsLabel } from "../news-labels";
import { MISSING_VALUE } from "../../../../../../utils/format";
import { useCallback, useEffect, useMemo, useState, type ReactNode, type RefObject } from "react";
import type { ScrollBoxRenderable } from "../../../../../../ui";
import {
  buildSectionedRows,
  DataTableStackView,
  EMPTY_TABLE_CELL,
  isSectionedItemRow,
  TickerBadgeList,
  sortStackItems,
  usePaneFooter,
  type DataTableCell,
  type DataTableColumn,
  type SectionedRow,
  type StackSortPreference,
} from "../../../../../../components";
import { getTableWidth, tableColumnWidth } from "../../../../../../components/ui/table-layout";
import type { MarketNewsItem } from "../../../../../../types/news-source";
import { colors } from "../../../../../../theme/colors";
import { collectNewsDisplayTickers } from "../../../../../../news/ticker-symbols";
import { useLoadNewsStory } from "../../../../../../news/hooks";
import { logFailure } from "../../../../../../utils/log-failure";
import { nextHeaderSort } from "../../../../../../utils/sort-values";
import { formatWeekdayDay } from "../../../../../../utils/datetime-format";
import { hasClockText, readerClockZone, zoneColumnLabelBounded, type ColumnZoneLabel } from "../../../../../../utils/utc-time";
import { maxTimeZoneLabelLength, timeZoneLabel } from "../../../../../../utils/zoned-date-time";
import { formatNewsCategoryForColumn } from "../categories";
import { useOpenTickerChoice } from "../../../../shared/ticker-choice";
import { usePinnedList } from "../../../../../../components/use-pinned-moment";
import { useReaderClockZone } from "../../../../../../components/use-reader-clock-zone";
import {
  MIN_HEADLINE_WIDTH,
  NEWS_CLOCK_WIDTH,
  NEWS_SOURCE_WIDTH,
  NEWS_TIME_WIDTH,
  WHOLE_HEADLINE_WIDTH,
  newsClockCell,
  newsHeadlineCell,
  newsSourceCell,
  newsTimeCell,
} from "./row";

export type NewsColumnId =
  | "rank"
  | "time"
  | "source"
  | "title"
  | "tickers"
  | "categories"
  | "sentiment"
  | "importance";

const SENTIMENT_ORDER: Record<string, number> = { negative: -1, neutral: 0, positive: 1 };

/**
 * Ticker badges are laid out by content, so a column that cannot fit them all
 * bleeds stray characters into the next column. Keep only the badges that fit.
 */
function fitTickerSymbols(symbols: string[], width: number): string[] {
  const fitted: string[] = [];
  let used = 0;
  for (const symbol of symbols) {
    const badgeWidth = symbol.length + 3;
    if (used + badgeWidth > width) break;
    used += badgeWidth;
    fitted.push(symbol);
  }
  return fitted;
}

export type NewsSortPreference = StackSortPreference<NewsColumnId>;

type NewsTableColumn = DataTableColumn & { id: NewsColumnId };

interface NewsArticleStackBaseProps {
  articles: MarketNewsItem[];
  focused: boolean;
  width: number;
  readArticleIds?: ReadonlySet<string>;
  selectedArticleId: string | null;
  setSelectedArticleId: (articleId: string | null) => void;
  sortPreference: NewsSortPreference;
  setSortPreference: (preference: NewsSortPreference) => void;
  onOpenArticle: (article: MarketNewsItem) => void;
  onArticleRead?: (articleId: string) => void;
  columns: NewsColumnId[];
  emptyContent?: ReactNode;
  emptyStateTitle: string;
  emptyStateHint?: string;
  titleForArticle?: (article: MarketNewsItem) => string;
  scrollRef?: RefObject<ScrollBoxRenderable | null>;
  onBodyScrollActivity?: () => void;
}

type NewsRow = SectionedRow<MarketNewsItem>;

const articleId = (article: MarketNewsItem) => article.id;
const rowKey = (row: NewsRow) => row.key;
const articleMoment = (article: MarketNewsItem) => article.publishedAt.getTime();

function compareText(a: string, b: string): number {
  return a.localeCompare(b, "en-US", { sensitivity: "base" });
}

function compareArticle(a: MarketNewsItem, b: MarketNewsItem, columnId: NewsColumnId): number {
  switch (columnId) {
    case "rank":
      return 0; // rank uses the incoming order directly
    case "importance":
      return a.importance - b.importance;
    case "time":
      return a.publishedAt.getTime() - b.publishedAt.getTime();
    case "source":
      return compareText(a.source, b.source);
    case "title":
      return compareText(a.title, b.title);
    case "tickers":
      return compareText(
        collectNewsDisplayTickers(a.tickers).join(" "),
        collectNewsDisplayTickers(b.tickers).join(" "),
      );
    case "categories":
      return compareText(a.categories.join(" "), b.categories.join(" "));
    case "sentiment":
      return (SENTIMENT_ORDER[a.sentiment ?? ""] ?? 0) - (SENTIMENT_ORDER[b.sentiment ?? ""] ?? 0);
  }
}

function sortNewsArticles(
  articles: MarketNewsItem[],
  preference: NewsSortPreference,
): MarketNewsItem[] {
  if (preference.columnId === "rank") {
    return preference.direction === "desc" ? articles : [...articles].reverse();
  }
  return sortStackItems(
    articles,
    preference,
    compareArticle,
    (a, b) => b.publishedAt.getTime() - a.publishedAt.getTime(),
  );
}

/** Day headers sit only over a list in time order, either way round: in any other the days are mixed. */
function newsListedByDay(groupByDay: boolean, preference: NewsSortPreference): boolean {
  return groupByDay && preference.columnId === "time";
}

/**
 * The stories in their order, each of the reader's days under its header when listed by day. The header
 * has no count: older stories load as the list scrolls, so a day's would be of what has loaded.
 */
export function newsTableRows(articles: MarketNewsItem[], preference: NewsSortPreference, groupByDay = false): NewsRow[] {
  const sorted = sortNewsArticles(articles, preference);
  if (!newsListedByDay(groupByDay, preference)) return sorted.map((item) => ({ kind: "item", key: item.id, item }));
  const days = new Map<string, MarketNewsItem[]>();
  for (const article of sorted) {
    const label = formatWeekdayDay(article.publishedAt, { year: true });
    const day = days.get(label);
    if (day) day.push(article);
    else days.set(label, [article]);
  }
  return buildSectionedRows([...days].map(([label, items]) => ({ label, items })), articleId);
}

const renderDayHeader = (row: NewsRow) => (row.kind === "section" ? { text: row.label } : null);

const FIXED_COLUMN_WIDTHS: Record<Exclude<NewsColumnId, "title">, number> = {
  rank: 4,
  time: NEWS_TIME_WIDTH,
  source: NEWS_SOURCE_WIDTH,
  tickers: 18,
  categories: 10,
  sentiment: 4,
  // Wide enough to keep the sort indicator next to the label.
  importance: 7,
};

const COLUMN_LABELS: Record<Exclude<NewsColumnId, "time">, string> = {
  rank: "#",
  source: "SOURCE",
  title: "HEADLINE",
  tickers: "TICKERS",
  categories: "CATEGORY",
  sentiment: "SENT",
  importance: "SCORE",
};

/** The words behind a short label, on hover on the desktop and the web. */
const COLUMN_TITLES: Partial<Record<NewsColumnId, string>> = {
  sentiment: "Sentiment",
};
/** A column's measured header label (matching what DataTable will draw). */
function columnLabel(id: NewsColumnId, timeZone: string, timeZoneState: ColumnZoneLabel): string {
  if (id !== "time") return COLUMN_LABELS[id];
  return timeZoneState.kind === "mixed" ? "TIME" : `TIME ${timeZoneState.label || timeZoneLabel(timeZone)}`;
}

const SPELLED_SENTIMENT = "SENTIMENT";
/** A headline at least this wide still reads with SENTIMENT spelled out beside it. */
const SPELLED_SENTIMENT_MIN_HEADLINE_WIDTH = 60;

const columnAlign = (id: NewsColumnId): "left" | "right" =>
  id === "rank" || id === "importance" ? "right" : "left";

/**
 * What a narrowing pane gives up, in order, to keep the headline readable: a
 * step with a width shrinks that column, one without drops it, once the
 * headline is under `below`. A category and a publisher go for a headline that
 * reads whole; the tickers and the feed's marks stay until it hardly reads.
 * Time and rank are never given up.
 */
const NARROW_STEPS: { id: Exclude<NewsColumnId, "title">; width?: number; below: number }[] = [
  { id: "categories", below: WHOLE_HEADLINE_WIDTH },
  { id: "source", below: WHOLE_HEADLINE_WIDTH },
  // Room for one badge and its change.
  { id: "tickers", width: 10, below: WHOLE_HEADLINE_WIDTH },
  { id: "tickers", below: MIN_HEADLINE_WIDTH },
  { id: "sentiment", below: MIN_HEADLINE_WIDTH },
  { id: "importance", below: MIN_HEADLINE_WIDTH },
];

/**
 * Measures and lays out news table columns for `width`, reserving the extra cells
 * a mixed-season time column (e.g. CET + CEST) adds in DataTable so narrow panes
 * drop optional columns or trim the headline instead of clipping the last column.
 */
export function buildNewsColumns(
  width: number,
  requestedIds: NewsColumnId[],
  timeZone: string = readerClockZone(),
  articles: readonly MarketNewsItem[] = [],
  { now, byDay = false }: { now?: number; byDay?: boolean } = {},
): NewsTableColumn[] {
  const widths = { ...FIXED_COLUMN_WIDTHS, ...(byDay ? { time: NEWS_CLOCK_WIDTH } : {}) };
  // The rank numbers the feed's own order, which a list by day is not in.
  let columnIds = byDay ? requestedIds.filter((id) => id !== "rank") : requestedIds;
  const timeZoneState = zoneColumnLabelBounded(
    timeZone,
    articles.length,
    (index) => {
      const article = articles[index]!;
      return byDay || hasClockText(newsTimeCell(article, now).text) ? article.publishedAt.getTime() : Number.NaN;
    },
  );
  // DataTable adds `maxTimeZoneLabelLength(timeZone) + 1` to `clockLabel` columns when mixed;
  // budget that final width here before NARROW_STEPS and headlineWidth run.
  const mixedTimeExtra = timeZoneState.kind === "mixed" ? maxTimeZoneLabelLength(timeZone) + 1 : 0;

  // Measured the way the table lays columns out (header floors, gaps, padding,
  // the extra gutter after a right-aligned column), with a one-cell headline.
  // Anything the other columns do not take is the headline's, so the last
  // column never falls off the right edge.
  const headlineWidth = () => width + 1 - getTableWidth(columnIds.map((id) => (
    id === "title"
      ? { width: 1, align: columnAlign(id) }
      : {
        width: id === "time" ? widths.time + mixedTimeExtra : widths[id],
        label: columnLabel(id, timeZone, timeZoneState),
        align: columnAlign(id),
      }
  )));

  if (columnIds.includes("title")) {
    for (const step of NARROW_STEPS) {
      if (headlineWidth() >= step.below) continue;
      if (!columnIds.includes(step.id)) continue;
      if (step.width === undefined) {
        columnIds = columnIds.filter((id) => id !== step.id);
      } else {
        widths[step.id] = step.width;
      }
    }
  }
  // SENTIMENT in full once the headline has room to spare for it.
  let sentimentSpelled = false;
  if (columnIds.includes("sentiment") && columnIds.includes("title")) {
    // Measured as drawn: a header label sets the column's floor.
    const spelledWidth = tableColumnWidth({ width: widths.sentiment, label: SPELLED_SENTIMENT });
    const extra = spelledWidth - tableColumnWidth({ width: widths.sentiment, label: COLUMN_LABELS.sentiment });
    if (headlineWidth() - extra >= SPELLED_SENTIMENT_MIN_HEADLINE_WIDTH) {
      widths.sentiment = spelledWidth;
      sentimentSpelled = true;
    }
  }
  const titleWidth = Math.max(16, headlineWidth());

  return columnIds.map((id) => ({
    id,
    label: id === "sentiment" && sentimentSpelled ? SPELLED_SENTIMENT : id === "time" ? "TIME UTC" : columnLabel(id, timeZone, timeZoneState),
    ...(id === "time" ? { clockLabel: "TIME" } : {}),
    ...(COLUMN_TITLES[id] && !(id === "sentiment" && sentimentSpelled) ? { title: COLUMN_TITLES[id] } : {}),
    width: id === "title" ? titleWidth : widths[id],
    align: columnAlign(id),
    flexGrow: id === "title" ? 1 : undefined,
  }));
}

interface NewsArticleStackViewProps extends NewsArticleStackBaseProps {
  /** In time order, heads each of the reader's days, and its rows give the time alone. */
  groupByDay?: boolean;
  /**
   * The category the feed is chosen by (M&A for NI MNA): a story of it shows
   * no category, since the topic says it, and a list of only such stories has
   * no CATEGORY column. A story filed under another category still names it.
   */
  impliedCategory?: string;
  initialScrollIndex?: number | null;
  onVisibleRangeChange?: (range: { start: number; end: number }) => void;
  visibleRangeKey?: string;
  detailOpen: boolean;
  onBack: () => void;
  detailContent: ReactNode;
  detailTitle?: string;
  rootBefore?: ReactNode;
  rootHeight?: number;
  onRootKeyDown?: (event: {
    name?: string;
    preventDefault?: () => void;
    stopPropagation?: () => void;
  }) => boolean | void;
}

export function NewsArticleStackView({
  articles,
  groupByDay = false,
  focused,
  width,
  readArticleIds,
  rootHeight,
  selectedArticleId,
  setSelectedArticleId,
  sortPreference,
  setSortPreference,
  onOpenArticle,
  onArticleRead,
  detailOpen,
  onBack,
  scrollRef,
  onBodyScrollActivity,
  initialScrollIndex,
  onVisibleRangeChange,
  visibleRangeKey,
  detailContent,
  detailTitle,
  rootBefore,
  onRootKeyDown,
  columns: columnIds,
  emptyContent,
  emptyStateTitle,
  emptyStateHint,
  titleForArticle,
  impliedCategory,
}: NewsArticleStackViewProps) {
  const ranks = useMemo(() => columnIds.includes("rank")
    ? new Map(articles.map((item, index) => [item.id, index + 1]))
    : null, [articles, columnIds]);
  // The TIME header names the zone the rows' times are on, which `config set timezone` can change while the pane is open.
  const clockZone = useReaderClockZone();
  const language = useAppLanguage();
  const byDay = newsListedByDay(groupByDay, sortPreference);
  const rows = useMemo(
    () => newsTableRows(articles, sortPreference, groupByDay),
    [articles, clockZone, groupByDay, language, sortPreference],
  );
  const [range, setRange] = useState({ start: 0, end: 0 });
  const reportRange = useCallback((next: { start: number; end: number }) => {
    setRange(current => current.start === next.start && current.end === next.end ? current : next);
    onVisibleRangeChange?.(next);
  }, [onVisibleRangeChange]);
  const display = useNewsDisplay(detailOpen ? [] : rows.slice(range.start, range.end).filter(isSectionedItemRow).map(row => row.item));
  const sortedArticles = useMemo(() => rows.filter(isSectionedItemRow).map((row) => row.item), [rows]);
  const selectedIdx = sortedArticles.findIndex((article) => article.id === selectedArticleId);
  const columns = useMemo(() => buildNewsColumns(width, columnIds, clockZone, sortedArticles, { byDay }).map((column) => ({
    ...column,
    displayLabel: newsLabel(column.clockLabel ?? column.label),
    title: column.title ? newsLabel(column.title) : undefined,
    ...(impliedCategory && column.id === "categories" ? { omitWhenEmpty: true } : {}),
  })), [byDay, clockZone, columnIds, impliedCategory, language, sortedArticles, width]);

  const openArticle = useCallback((article: MarketNewsItem) => {
    onArticleRead?.(article.id);
    onOpenArticle(article);
  }, [onArticleRead, onOpenArticle]);
  // The service merges a fetched story into the feed's article, and the
  // detail skips its own fetch once the article carries story items, so a
  // story warmed while the cursor rests on its row opens without a wait.
  // Nothing else happens here: read state is only marked on open.
  const loadNewsStory = useLoadNewsStory();
  const prefetchStory = useCallback((article: MarketNewsItem) => {
    if ((article.items?.length ?? 0) > 0) return;
    void loadNewsStory(article.id).catch(logFailure("news.table", "Prefetch news story failed"));
  }, [loadNewsStory]);

  // A crosshair pinned in the tab picks the newest story out by then, and
  // mutes the ones published after it, badges and all. The selection follows
  // the pin when it moves, not when a story streams in, so a row the user
  // picked stays put.
  const { pinnedRow, isAfterPin } = usePinnedList<MarketNewsItem>("news-table:pin", {
    enabled: !detailOpen,
    rows: sortedArticles,
    getId: articleId,
    moment: articleMoment,
    selectedId: selectedArticleId,
    select: setSelectedArticleId,
  });
  const isRowMuted = useCallback((row: NewsRow) => isSectionedItemRow(row) && isAfterPin(row.item), [isAfterPin]);
  const fallbackArticleId = pinnedRow?.id ?? sortedArticles[0]?.id ?? null;

  useEffect(() => {
    if (fallbackArticleId === null) {
      if (selectedArticleId !== null) setSelectedArticleId(null);
      return;
    }
    if (selectedArticleId === null || selectedIdx < 0) {
      setSelectedArticleId(fallbackArticleId);
    }
  }, [fallbackArticleId, selectedArticleId, selectedIdx, setSelectedArticleId]);

  // [t]icker opens a company the cursor row mentions, as clicking its badge does.
  // An open story registers its own.
  const openTickerChoice = useOpenTickerChoice();
  const rowTickersKey = detailOpen || selectedIdx < 0
    ? ""
    : collectNewsDisplayTickers(sortedArticles[selectedIdx]!.tickers).join(" ");
  usePaneFooter("news-table:ticker", () => (rowTickersKey ? {
    order: -1,
    hints: [{ id: "ticker", key: "t", label: translatedHintLabel("Ticker", "icker"), onPress: () => openTickerChoice(rowTickersKey.split(" ")) }],
  } : null), [language, openTickerChoice, rowTickersKey]);

  const renderCell = useCallback((
    row: NewsRow,
    column: NewsTableColumn,
    index: number,
    rowState: { selected: boolean },
  ): DataTableCell => {
    if (!isSectionedItemRow(row)) return EMPTY_TABLE_CELL;
    const { item } = row;
    switch (column.id) {
      case "rank":
        return { text: String(ranks?.get(item.id) ?? index + 1), color: colors.textDim };
      case "time":
        return { ...(byDay ? newsClockCell(item) : newsTimeCell(item)), value: item.publishedAt };
      case "source":
        return newsSourceCell(item);
      case "title":
        // Unclipped: the table fits it to the width the column really gets,
        // which on desktop is wider than the width it was laid out at.
        return newsHeadlineCell(display(item), { read: readArticleIds?.has(item.id), title: titleForArticle?.(item) });
      case "tickers": {
        const tickers = fitTickerSymbols(collectNewsDisplayTickers(item.tickers), column.width);
        // Nothing drawn, so the headline reads on over it.
        if (tickers.length === 0) return EMPTY_TABLE_CELL;
        return {
          text: tickers.join(" "),
          content: (
            <TickerBadgeList
              symbols={tickers}
              width={column.width}
              fallbackColor={rowState.selected ? colors.selectedText : colors.textBright}
            />
          ),
          color: colors.textBright,
        };
      }
      case "categories": {
        const category = formatNewsCategoryForColumn(item.categories[0]);
        const hidden = category && category === impliedCategory;
        const label = newsLabel(category);
        return {
          text: hidden ? "" : label || MISSING_VALUE,
          ...(hidden || label !== category ? { value: category } : {}),
          ...(!hidden && label !== category ? { reportText: category } : {}),
          color: colors.textDim,
        };
      }
      case "sentiment": {
        const sentiment = item.sentiment;
        // Most stories are neither: only the ones that lean are marked, and an export keeps the word.
        const raw = sentiment ? sentiment.slice(0, 3) : MISSING_VALUE;
        const text = sentiment === "positive" ? "▲" : sentiment === "negative" ? "▼" : "";
        return {
          text,
          ...(text ? {} : { mayBeBlank: true }),
          value: raw,
          reportText: raw,
          color: sentiment === "positive"
            ? colors.marketUp
            : sentiment === "negative"
              ? colors.marketDown
              : colors.textDim,
        };
      }
      case "importance":
        return {
          text: String(item.importance),
          color: item.importance >= 80 ? colors.positive : colors.textDim,
        };
    }
  }, [display, byDay, impliedCategory, language, readArticleIds, titleForArticle, clockZone, ranks]);

  return (
    <DataTableStackView<NewsRow, NewsTableColumn>
      focused={focused}
      detailOpen={detailOpen}
      onBack={onBack}
      detailContent={detailContent}
      detailTitle={detailTitle}
      selection={{
        kind: "id",
        selectedId: selectedArticleId,
        getId: rowKey,
        onChange: (id) => setSelectedArticleId(id),
      }}
      isNavigable={isSectionedItemRow}
      renderSectionHeader={byDay ? renderDayHeader : undefined}
      onActivate={(row) => { if (isSectionedItemRow(row)) openArticle(row.item); }}
      prefetchDetail={(row) => { if (isSectionedItemRow(row)) prefetchStory(row.item); }}
      prefetchOnHover
      rootBefore={rootBefore}
      rootHeight={rootHeight}
      onRootKeyDown={onRootKeyDown}
      columns={columns}
      items={rows}
      sortColumnId={sortPreference.columnId}
      sortDirection={sortPreference.direction}
      onHeaderClick={(columnId) => setSortPreference(nextHeaderSort(sortPreference, columnId as NewsColumnId, {
        firstDirection: columnId === "title" || columnId === "source" || columnId === "categories" ? "asc" : "desc",
      }))}
      getItemKey={rowKey}
      renderCell={renderCell}
      isRowMuted={isRowMuted}
      selectedTextOverridesCellColor
      emptyContent={emptyContent}
      emptyStateTitle={emptyStateTitle}
      emptyStateHint={emptyStateHint}
      showHorizontalScrollbar={false}
      scrollRef={scrollRef}
      onBodyScrollActivity={onBodyScrollActivity}
      initialScrollIndex={initialScrollIndex}
      onVisibleRangeChange={reportRange}
      visibleRangeKey={visibleRangeKey}
    />
  );
}
