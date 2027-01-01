import { useNewsDisplay } from "../../../../../../news/display-language";
import { translatedHintLabel } from "../../../../../../components/ui/key-hint-words";
import { Box, Text, useRendererHost, useUiCapabilities } from "../../../../../../ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MarketNewsItem, NewsStoryItem } from "../../../../../../types/news-source";
import { colors } from "../../../../../../theme/colors";
import { ArticleReader } from "../../../../../../components/reader/article-reader";
import type { ArticleBlock } from "../../../../../../components/reader/article-text";
import { ActionRow, choiceDialog, ExternalLinkText } from "../../../../../../components/ui";
import { usePaneFooter } from "../../../../../../components/layout/pane/footer";
import { getLanguage, t, tc, tf } from "../../../../../../i18n";
import { useAppLanguage } from "../../../../../../i18n/react";
import { useOptionalDialog } from "../../../../../../ui/dialog";
import { useOpenFilingLink } from "../../../../shared/open-filing";
import { useOpenTickerChoice } from "../../../../shared/ticker-choice";
import { collectNewsDisplayTickers } from "../../../../../../news/ticker-symbols";
import { useInlineTickers } from "../../../../../../state/hooks/inline-tickers";
import { truncateToDisplayWidth } from "../../../../../../utils/format";
import { wrapTextLines } from "../../../../../../utils/text-wrap";
import { formatReaderTime } from "../../../../../../utils/utc-time";
import { formatDetailDate, formatDetailTime, formatShortDate, readerClockZone } from "../../../../../../utils/datetime-format";
import { zonedDateKey } from "../../../../../../utils/zoned-date-time";
import { mergeNewsArticle, newsArticleRevision } from "../../../../../../news/news-model";
import { usePluginAppActions, usePluginPaneState } from "../../../../../runtime";
import { newsCategories } from "../news-labels";
import { shareItemExcerpt } from "../../../../../../shares/item";
import { usePaneShareItem } from "../../../../../../shares/pane-item";
import type { NewsInsiderFiling } from "../../../../../../news/types";
import {
  groupInsiderFilings,
  insiderFilingSummary,
  insiderGroupHeading,
  insiderGroupTotal,
  rankStoryCoverage,
  type InsiderFilingGroup,
} from "./story-evidence";

/** INS opens on one insider's lines of a company: the rows a story's filings are. */
const INSIDER_TEMPLATE_ID = "insider-pane";
/** Said in English: the empty state and the footer that show it translate it. */
export const STORY_DETAIL_UNAVAILABLE = "Story detail unavailable.";

function hasStoryItems(article: MarketNewsItem | null): boolean {
  return (article?.items?.length ?? 0) > 0;
}

/** A story as one answer covers it: the same id and revision ask nothing new, whatever the object. */
function storyRevisionKey(article: MarketNewsItem): string {
  return `${article.id}\n${newsArticleRevision(article)}`;
}

/**
 * The open story is pane state, not component state: it is part of what the
 * pane shows, so it survives a relaunch and travels with a shared pane. A
 * receiver's feed may no longer list the story, so an id the feed cannot
 * explain is fetched by id before it is given up on.
 */
export function useNewsArticleDetail(
  articles: MarketNewsItem[],
  loadArticleDetail?: (articleId: string) => Promise<MarketNewsItem | null>,
  stateKey = "openArticleId",
) {
  const [detailArticleId, setDetailArticleId] = usePluginPaneState<string | null>(stateKey, null);
  const [request, setRequest] = useState<{
    base: MarketNewsItem;
    article?: MarketNewsItem;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const [standalone, setStandalone] = useState<{
    id: string;
    article: MarketNewsItem | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  // The revisions of the open story asked for. The feed takes an answer in as a new object, and
  // one with no coverage (no items, or an empty list) still has none: keyed by object, that copy
  // would be asked for again, and its answer would make another, without end.
  const requestedRevisions = useRef(new Set<string>());
  const standaloneRequestId = useRef<string | null>(null);
  const listedDetailArticle = useMemo(
    () => articles.find((article) => article.id === detailArticleId) ?? null,
    [articles, detailArticleId],
  );
  const currentStandalone = standalone?.id === detailArticleId ? standalone : null;
  const baseDetailArticle = listedDetailArticle ?? currentStandalone?.article ?? null;
  // The service owns cached stories. A local completion only belongs to the
  // exact feed revision that requested it; it must never cover a newer update.
  const currentRequest = request?.base === baseDetailArticle ? request : null;
  const detailArticle = currentRequest?.article ?? baseDetailArticle;

  useEffect(() => {
    if (!detailArticleId || listedDetailArticle) {
      standaloneRequestId.current = null;
      return;
    }
    if (currentStandalone) {
      if (!currentStandalone.loading && !currentStandalone.article) setDetailArticleId(null);
      return;
    }
    if (!loadArticleDetail) {
      setDetailArticleId(null);
      return;
    }
    const id = detailArticleId;
    // The pending marker re-runs this effect; the request it belongs to must
    // not be cancelled by that re-run, only by a change of story.
    if (standaloneRequestId.current === id) return;
    standaloneRequestId.current = id;
    setStandalone({ id, article: null, loading: true, error: null });
    void loadArticleDetail(id)
      .then((article) => {
        if (standaloneRequestId.current !== id) return;
        setStandalone({ id, article: article?.id === id ? article : null, loading: false, error: null });
      })
      .catch((error: unknown) => {
        if (standaloneRequestId.current !== id) return;
        setStandalone({ id, article: null, loading: false, error: error instanceof Error ? error.message : STORY_DETAIL_UNAVAILABLE });
      });
  }, [currentStandalone, detailArticleId, listedDetailArticle, loadArticleDetail, setDetailArticleId]);

  useEffect(() => {
    if (!baseDetailArticle || hasStoryItems(baseDetailArticle) || !loadArticleDetail) return;
    // A story fetched by id is already the detail; asking again adds nothing.
    if (baseDetailArticle === currentStandalone?.article) return;
    const revision = storyRevisionKey(baseDetailArticle);
    if (requestedRevisions.current.has(revision)) return;
    requestedRevisions.current.add(revision);
    let active = true;
    setRequest({ base: baseDetailArticle, loading: true, error: null });
    void loadArticleDetail(baseDetailArticle.id)
      .then((article) => {
        if (article && article.id !== baseDetailArticle.id) throw new Error("Story detail identity mismatch.");
        const merged = article ? mergeNewsArticle(baseDetailArticle, article) : undefined;
        // The feed shows the story as merged here next: that revision is answered too.
        if (merged) requestedRevisions.current.add(storyRevisionKey(merged));
        if (!active) return;
        setRequest({ base: baseDetailArticle, article: merged, loading: false, error: null });
      })
      .catch((error: unknown) => {
        if (!active) return;
        setRequest({ base: baseDetailArticle, loading: false, error: error instanceof Error ? error.message : STORY_DETAIL_UNAVAILABLE });
      });
    return () => { active = false; };
  }, [baseDetailArticle, currentStandalone?.article, loadArticleDetail]);

  const openArticle = useCallback((article: MarketNewsItem) => {
    requestedRevisions.current.clear();
    standaloneRequestId.current = null;
    setDetailArticleId(article.id);
  }, [setDetailArticleId]);
  const closeDetail = useCallback(() => {
    requestedRevisions.current.clear();
    standaloneRequestId.current = null;
    setDetailArticleId(null);
    setRequest(null);
    setStandalone(null);
  }, [setDetailArticleId]);

  return {
    detailArticle,
    detailLoading: (currentRequest?.loading ?? false) || (currentStandalone?.loading ?? false),
    detailError: currentRequest?.error ?? currentStandalone?.error ?? null,
    openArticle,
    closeDetail,
  };
}

function wrapText(text: string, width: number): string[] {
  return text ? wrapTextLines(text, width) : [];
}

function newsDetailDate(value: Date): string {
  return getLanguage() === "zh-CN" && Number.isFinite(value.getTime())
    ? formatReaderTime(value)
    : formatDetailDate(value, undefined, readerClockZone());
}

function storyItemDate(value: Date | string): Date {
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? new Date(0) : date;
}

/** When the newest of a story's outlets published. */
function newestItemTime(items: readonly NewsStoryItem[]): number {
  return items.reduce((newest, entry) => Math.max(newest, storyItemDate(entry.publishedAt).getTime()), 0);
}

const NATIVE_STRETCH_STYLE = { minWidth: 0 };
/** A story is its summary and its coverage: the reader has no article text for it. */
const NO_BODY: ArticleBlock[] = [];
const NATIVE_TEXT_STYLE = { display: "block" };

function TextLines({
  text,
  width,
  color,
  attributes,
  nativePaneChrome,
}: {
  text: string | undefined;
  width: number;
  color: string;
  attributes?: number;
  nativePaneChrome: boolean;
}) {
  if (!text) return null;
  if (nativePaneChrome) {
    return (
      <Text fg={color} attributes={attributes} wrapText width="100%" style={NATIVE_TEXT_STYLE}>
        {text}
      </Text>
    );
  }

  return wrapText(text, width).map((line, index) => (
    <Box key={index} height={1}>
      <Text fg={color} attributes={attributes}>{line}</Text>
    </Box>
  ));
}

/**
 * The time alone, its zone named as the header's is, on the story's own day, which the header already dates; the date
 * otherwise. On the reader's clock, as the news lists' times are (newsTimeCell), its day counted there.
 */
function coverageTime(value: Date, storyDay: Date): string {
  const zone = readerClockZone();
  return zonedDateKey(value.getTime(), zone) === zonedDateKey(storyDay.getTime(), zone)
    ? formatDetailTime(value, undefined, zone) : newsDetailDate(value);
}

function NewsStoryTimelineItemView({
  item,
  storyTitle,
  storySummary,
  storyDay,
  width,
  nativePaneChrome,
}: {
  item: NewsStoryItem;
  /** An outlet's headline that is the story's own is not printed again. */
  storyTitle: string;
  /** Nor its summary, when it is the story's lead, printed above. */
  storySummary: string | undefined;
  storyDay: Date;
  width: number;
  nativePaneChrome: boolean;
}) {
  const time = coverageTime(storyItemDate(item.publishedAt), storyDay);
  const title = item.title.trim() === storyTitle.trim() ? "" : item.title;
  const summary = item.summary && item.summary.trim() !== item.title.trim() && item.summary.trim() !== storySummary?.trim() ? item.summary : "";
  const source = item.sourceName || item.sourceKey;
  const contentWidth = Math.max(10, width - 2);
  const sourceLabel = nativePaneChrome ? source : truncateToDisplayWidth(source, Math.max(4, width - time.length - 4));

  return (
    <Box flexDirection="column" width={nativePaneChrome ? "100%" : width} style={nativePaneChrome ? NATIVE_STRETCH_STYLE : undefined}>
      <Box height={nativePaneChrome ? undefined : 1} flexDirection="row" flexWrap={nativePaneChrome ? "wrap" : undefined} gap={nativePaneChrome ? 1 : undefined} width={nativePaneChrome ? "100%" : undefined} style={nativePaneChrome ? NATIVE_STRETCH_STYLE : undefined}>
        <Text fg={colors.textDim}>{nativePaneChrome ? time : `${time}  `}</Text>
        <ExternalLinkText url={item.url} label={sourceLabel} color={colors.textBright} />
      </Box>
      <Box flexDirection="column" paddingLeft={2} width={nativePaneChrome ? "100%" : undefined} style={nativePaneChrome ? NATIVE_STRETCH_STYLE : undefined}>
        <TextLines text={title} width={contentWidth} color={colors.text} nativePaneChrome={nativePaneChrome} />
        <TextLines text={summary} width={contentWidth} color={colors.textDim} nativePaneChrome={nativePaneChrome} />
      </Box>
    </Box>
  );
}

/**
 * One filing a story reports: its accession, a link to the filing as filed,
 * and what its lines add up to.
 */
function StoryFilingView({ filing, width, nativePaneChrome }: { filing: NewsInsiderFiling; width: number; nativePaneChrome: boolean }) {
  const filed = tf("filed {date}", { date: formatShortDate(`${filing.filedOn}T00:00:00Z`, { utc: true }) });
  const label = `Form ${filing.form} ${filing.accession}`;
  const openFilingLink = useOpenFilingLink();
  return (
    <Box flexDirection="column" width={nativePaneChrome ? "100%" : width} style={nativePaneChrome ? NATIVE_STRETCH_STYLE : undefined}>
      <Box height={nativePaneChrome ? undefined : 1} flexDirection="row" flexWrap={nativePaneChrome ? "wrap" : undefined} gap={nativePaneChrome ? 1 : undefined}>
        {filing.url
          ? <ExternalLinkText url={filing.url} label={label} color={colors.textBright} onOpen={(url) => openFilingLink(url, { symbol: filing.ticker, accession: filing.accession })} />
          : <Text fg={colors.textBright}>{label}</Text>}
        <Text fg={colors.textDim}>{nativePaneChrome ? filed : `  ${filed}`}</Text>
      </Box>
      <Box flexDirection="column" paddingLeft={2} width={nativePaneChrome ? "100%" : undefined} style={nativePaneChrome ? NATIVE_STRETCH_STYLE : undefined}>
        <TextLines text={insiderFilingSummary(filing)} width={Math.max(10, width - 2)} color={colors.text} nativePaneChrome={nativePaneChrome} />
      </Box>
    </Box>
  );
}

/**
 * The Form 4s a story about insiders trading reports, each insider's together:
 * who and where (a row that opens their lines in INS), what they add up to
 * when there are several, then each filing.
 */
function StoryFilingsView({ groups, width, nativePaneChrome, onOpen }: {
  groups: readonly InsiderFilingGroup[];
  width: number;
  nativePaneChrome: boolean;
  onOpen: (group: InsiderFilingGroup) => void;
}) {
  return (
    <Box flexDirection="column" gap={1} width={nativePaneChrome ? "100%" : width} style={nativePaneChrome ? NATIVE_STRETCH_STYLE : undefined}>
      {groups.map((group) => (
        <Box key={group.key} flexDirection="column">
          <ActionRow label={insiderGroupHeading(group)} onPress={() => onOpen(group)} />
          {group.filings.length > 1
            ? <TextLines text={insiderGroupTotal(group)} width={width} color={colors.textDim} nativePaneChrome={nativePaneChrome} />
            : null}
          {group.filings.map((filing) => (
            <StoryFilingView key={filing.accession} filing={filing} width={width} nativePaneChrome={nativePaneChrome} />
          ))}
        </Box>
      ))}
    </Box>
  );
}

export function NewsDetailView({ item, focused, width, showTitle = true }: {
  item: MarketNewsItem;
  focused: boolean;
  width: number;
  /** Off where the pane's own title is the headline, as in a story popped out to its own pane. */
  showTitle?: boolean;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const display = useNewsDisplay([item], true);
  const translated = useMemo(() => display(item), [display, item]);
  // The story is what a link to the pane is about: its headline and summary.
  usePaneShareItem(() => ({ title: item.title, excerpt: shareItemExcerpt(item.summary) }));
  const tickers = useMemo(
    () => collectNewsDisplayTickers(item.tickers),
    [item.tickers],
  );
  const tickerTexts = useMemo(() => tickers.map((ticker) => `$${ticker}`), [tickers]);
  const { catalog } = useInlineTickers(tickerTexts, { badgeQuotes: true });
  // The outlets that tell the story first, a wider post the story took in after them.
  const timelineItems = useMemo(() => rankStoryCoverage(item.items, item), [item]);
  const displayItems = useMemo(() => new Map(translated.items?.map(entry => [entry.id, entry])), [translated.items]);
  const filingGroups = useMemo(() => groupInsiderFilings(item.insiderFilings ?? []), [item.insiderFilings]);
  const language = useAppLanguage();
  const filingsLabel = tc("news:", "Filings");
  const categoryLabels = useMemo(
    () => newsCategories(item.categories).join(" \u00b7 "),
    [item.categories, language],
  );
  const lastUpdatedAt = new Date(Math.max(
    storyItemDate(item.publishedAt).getTime(),
    newestItemTime(timelineItems),
  ));

  // The badges and outlet links, for the keyboard: [t]icker opens a mentioned
  // company, [s]ources picks another outlet's coverage to read.
  const openTickerChoice = useOpenTickerChoice();
  // The same symbols a click can open: plain text never named an instrument.
  // Keyed by text, since the catalog is rebuilt on every quote.
  const openableKey = tickers.filter((ticker) => catalog[ticker] && catalog[ticker].status !== "missing").join(" ");
  const openableTickers = useMemo(() => (openableKey ? openableKey.split(" ") : []), [openableKey]);
  const dialog = useOptionalDialog();
  const rendererHost = useRendererHost();
  const coverage = useMemo(() => timelineItems.filter((entry) => !!entry.url), [timelineItems]);
  const coverageLabel = tc("news", "Coverage");
  const hasOtherCoverage = coverage.some((entry) => entry.url !== item.url);
  const chooseSource = useCallback(() => {
    if (!dialog || coverage.length === 0) return;
    void choiceDialog(dialog, {
      title: coverageLabel,
      choices: coverage.map((entry, index) => ({
        id: String(index),
        label: entry.sourceName || entry.sourceKey,
        detail: newsDetailDate(storyItemDate(entry.publishedAt)),
        description: entry.title,
      })),
      logSource: "news.detail-view",
      logMessage: "Choose news coverage failed",
    }).then((choice) => {
      const url = choice ? coverage[Number(choice)]?.url : undefined;
      if (url) void rendererHost.openExternal(url);
    });
  }, [coverage, coverageLabel, dialog, rendererHost]);
  // A filing's insider opens their lines in INS: the rows the story's numbers come from.
  const { createPaneFromTemplate } = usePluginAppActions();
  const openFilingRows = useCallback((group: InsiderFilingGroup) => {
    if (!group.ticker) return;
    createPaneFromTemplate(INSIDER_TEMPLATE_ID, { symbol: group.ticker, values: { insider: group.insider } });
  }, [createPaneFromTemplate]);
  const openableGroups = useMemo(() => filingGroups.filter((group) => group.ticker), [filingGroups]);
  const chooseFilings = useCallback(() => {
    if (openableGroups.length === 1) {
      openFilingRows(openableGroups[0]!);
      return;
    }
    if (!dialog || openableGroups.length === 0) return;
    void choiceDialog(dialog, {
      title: filingsLabel,
      choices: openableGroups.map((group, index) => ({
        id: String(index),
        label: insiderGroupHeading(group),
        description: insiderGroupTotal(group),
      })),
      logSource: "news.detail-view",
      logMessage: "Choose story filing failed",
    }).then((choice) => {
      const group = choice ? openableGroups[Number(choice)] : undefined;
      if (group) openFilingRows(group);
    });
  }, [dialog, filingsLabel, openFilingRows, openableGroups]);
  usePaneFooter("news-detail:story", () => ({
    order: -1,
    hints: [
      ...(openableTickers.length > 0
        ? [{ id: "ticker", key: "t", label: translatedHintLabel("Ticker", "icker"), onPress: () => openTickerChoice(openableTickers) }]
        : []),
      ...(hasOtherCoverage && dialog
        ? [{ id: "sources", key: "s", label: translatedHintLabel("News Sources", "ources"), onPress: chooseSource }]
        : []),
      ...(openableGroups.length > 0
        ? [{ id: "filings", key: "f", label: filingsLabel === "Filings" ? "ilings" : ` ${filingsLabel}`, title: t("Open Filing Rows"), onPress: chooseFilings }]
        : []),
    ],
  }), [chooseFilings, chooseSource, dialog, filingsLabel, hasOtherCoverage, language, openTickerChoice, openableGroups.length, openableTickers]);

  // Show Coverage whenever more than one outlet reported it, or when the wire's
  // own headline or publisher label (e.g. Gloom Wire) differs from the cited item.
  const showTimeline = timelineItems.length > 1
    || (timelineItems.length === 1 && (
      timelineItems[0]!.title.trim() !== item.title.trim()
      || (timelineItems[0]!.sourceName || timelineItems[0]!.sourceKey).trim() !== item.source.trim()
    ));
  const coverageWidth = Math.max(20, Math.min(72, Math.floor(width) - 6));

  return (
    <ArticleReader
      articleKey={item.id}
      title={showTitle || translated.title !== item.title ? translated.title : null}
      meta={[item.source, newsDetailDate(lastUpdatedAt), categoryLabels]}
      tickers={tickers}
      lead={translated.summary}
      facts={translated.keyFacts}
      body={NO_BODY}
      focused={focused}
      width={width}
      height={0}
      sections={filingGroups.length > 0 ? [{
        label: filingsLabel,
        content: (
          <StoryFilingsView
            groups={filingGroups}
            width={coverageWidth}
            nativePaneChrome={nativePaneChrome === true}
            onOpen={openFilingRows}
          />
        ),
      }] : undefined}
      childrenLabel={showTimeline ? coverageLabel : undefined}
    >
      {showTimeline && (
        <Box flexDirection="column" gap={1} width={nativePaneChrome ? "100%" : coverageWidth} style={nativePaneChrome ? NATIVE_STRETCH_STYLE : undefined}>
          {timelineItems.map((timelineItem) => (
            <NewsStoryTimelineItemView
              key={timelineItem.id}
              item={displayItems.get(timelineItem.id) ?? timelineItem}
              storyTitle={translated.title}
              storySummary={translated.summary}
              storyDay={lastUpdatedAt}
              width={coverageWidth}
              nativePaneChrome={nativePaneChrome === true}
            />
          ))}
        </Box>
      )}
    </ArticleReader>
  );
}
