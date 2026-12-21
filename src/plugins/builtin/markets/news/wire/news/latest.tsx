import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { useKeybindings } from "../../../../../../app/keybindings";
import { ListView, type ListViewItem } from "../../../../../../components";
import { useScrollBoxScrollActivity } from "../../../../../../components/table-view-shared";
import { listCursorMove } from "../../../../../../components/ui/list-view";
import { usePaneScrollPosition } from "../../../../../../components/use-scrollbox-layout";
import { useAppLanguage } from "../../../../../../i18n/react";
import { useShortcut } from "../../../../../../react/input";
import { colors } from "../../../../../../theme/colors";
import type { MarketNewsItem } from "../../../../../../types/news-source";
import { Box, ScrollBox, Text, TextAttributes, useUiCapabilities, type ScrollBoxRenderable } from "../../../../../../ui";
import { formatDay } from "../../../../../../utils/day-format";
import { clipToDisplayWidth, displayWidth, MISSING_VALUE } from "../../../../../../utils/format";
import { wrapTextLines } from "../../../../../../utils/text-wrap";
import { isPlainKey } from "../../../../../../utils/keyboard";
import { formatReaderClock, readerDate, readerZoneLabel } from "../../../../../../utils/utc-time";
import { newsHeadlineCell } from "./row";

interface NewsListRow extends ListViewItem {
  article?: MarketNewsItem;
  publisher?: string;
}

// Articles arrive newest first. A shared byline belongs on the day, a mix
// of publishers needs a byline on every story, including on a phone.
function newsDays(articles: MarketNewsItem[]): NewsListRow[] {
  const rows: NewsListRow[] = [];
  let heading: NewsListRow | undefined;
  let previous: string | undefined;
  for (const article of articles) {
    const epoch = article.publishedAt.getTime();
    const day = Number.isFinite(epoch) ? formatDay(readerDate(epoch)) + " · " + readerZoneLabel(epoch) : MISSING_VALUE;
    if (!heading || previous !== day) {
      heading = { id: "day:" + article.id, kind: "heading", label: day, detail: article.source, disabled: true, translate: false };
      rows.push(heading);
      previous = day;
    } else if (heading.detail !== article.source) {
      heading.detail = "";
    }
    rows.push({ id: article.id, article, label: newsHeadlineCell(article).text, detail: formatReaderClock(epoch), translate: false });
  }
  for (const row of rows) {
    if (!row.article) heading = row;
    else if (!heading?.detail) row.publisher = row.article.source;
  }
  return rows;
}

// OpenTUI has no line clamp. Fit text to the same fixed rows the list
// scrolls by, with the full headline still on the item and in its detail.
function terminalHeadline(text: string, cells: number, narrow: boolean): string {
  const title = text.replace(/\s+/g, " ").trim();
  if (!narrow || displayWidth(title) <= cells) return clipToDisplayWidth(title, cells);
  const first = wrapTextLines(title, cells, 1)[0] ?? "";
  return first + "\n" + clipToDisplayWidth(title.slice(first.length).trimStart(), cells);
}

export function LatestNewsList({
  articles, selectedId, onSelect, onOpen, prefetch, readIds, muted, width, focused, clockZone, scrollRef, onScroll, listKey,
}: {
  articles: MarketNewsItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onOpen: (article: MarketNewsItem) => void;
  prefetch: (article: MarketNewsItem) => void;
  readIds?: ReadonlySet<string>;
  muted: (article: MarketNewsItem) => boolean;
  width: number;
  focused: boolean;
  clockZone: string;
  scrollRef: RefObject<ScrollBoxRenderable | null>;
  onScroll?: () => void;
  listKey?: string;
}) {
  const language = useAppLanguage();
  const navigation = useKeybindings();
  const { nativePaneChrome } = useUiCapabilities();
  const rows = useMemo(() => newsDays(articles), [articles, clockZone, language]);
  const selected = rows.findIndex((row) => row.article && row.id === selectedId);
  const cursor = useRef(selected);
  cursor.current = selected;
  const narrow = width < 76;
  const rowHeight = nativePaneChrome ? narrow ? 2.25 : 1.5 : narrow ? 2 : 1;
  usePaneScrollPosition(scrollRef, "news:latest", listKey);
  useScrollBoxScrollActivity({ scrollRef, onVerticalScroll: onScroll });

  // Moving the cursor or the shared pin reveals the story. Fetching more
  // rows while reading leaves the scroll position alone.
  const headingAbove = rows[selected - 1]?.kind === "heading";
  useLayoutEffect(() => {
    const box = scrollRef.current;
    const height = box?.viewport?.height;
    if (!box || !height || selected < 0) return;
    const top = (headingAbove && height >= rowHeight * 2 ? selected - 1 : selected) * rowHeight;
    const bottom = (selected + 1) * rowHeight;
    if (top < box.scrollTop) box.scrollTo(top);
    else if (bottom > box.scrollTop + height) box.scrollTo(bottom - height);
  }, [headingAbove, rowHeight, scrollRef, selected, selectedId]);

  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel, listKey]);
  const warm = (article: MarketNewsItem) => {
    cancel();
    timer.current = setTimeout(() => prefetch(article), 120);
  };
  const select = (index: number) => {
    const article = rows[index]?.article;
    if (!article) return;
    cursor.current = index;
    onSelect(article.id);
    warm(article);
  };
  const open = (index: number) => {
    cancel();
    const article = rows[index]?.article;
    if (article) onOpen(article);
  };
  useShortcut((event) => {
    if (!focused || event.defaultPrevented || event.propagationStopped || event.targetEditable) return;
    const move = listCursorMove(event, (scrollRef.current?.viewport?.height ?? 1) / rowHeight, navigation);
    if (!move && !isPlainKey(event, "return", "enter")) return;
    event.preventDefault();
    event.stopPropagation();
    if (move) select(move(rows, cursor.current));
    else open(cursor.current);
  });

  return (
    <ScrollBox ref={scrollRef} scrollY flexGrow={1} minHeight={0} focusable={false}>
      <ListView items={rows} selectedIndex={selected} selection="fill" surface="plain" rowGap={0}
        bgColor={colors.panel} rowHeight={rowHeight} onSelect={select} onActivate={(_, index) => open(index)}
        remoteLabel="Latest news" renderRow={(item, state, index) => {
          const { article, publisher } = rows[index]!;
          if (!article) return (
            <Box flexDirection="row" width="100%" height="100%" gap={1} alignItems="center" justifyContent="space-between">
              <Text fg={colors.textBright} attributes={TextAttributes.BOLD}>{item.label}</Text>
              <Text fg={colors.textMuted} truncate wrapMode="none" flexShrink={1}>
                {nativePaneChrome ? item.detail : clipToDisplayWidth(item.detail ?? "", width - displayWidth(item.label) - 2)}
              </Text>
            </Box>
          );
          const quiet = muted(article) || readIds?.has(article.id);
          const title = narrow && publisher ? publisher + " · " + item.label : item.label;
          // The scrollbar, clock and gap, then an optional byline and gap.
          const cells = Math.max(1, width - 8 - (!narrow && publisher ? 16 : 0));
          return (
            <Box flexDirection="row" width="100%" height="100%" gap={1} alignItems="center"
              onMouseOver={() => warm(article)} onMouseOut={cancel}>
              <Text fg={colors.textDim} width={6}>{item.detail}</Text>
              <Box flexGrow={1} flexBasis={0} minWidth={0} overflow="hidden">
                <Text fg={quiet ? colors.textMuted : colors.text} attributes={state.selected ? TextAttributes.BOLD : undefined}
                  wrapText={!!nativePaneChrome} wrapMode={nativePaneChrome ? "word" : "none"} style={{
                    fontFamily: "var(--gloom-font-reading)", fontSize: narrow ? "var(--gloom-type-body)" : "var(--gloom-type-ui)",
                    minWidth: 0, lineHeight: 1.3, display: "-webkit-box", WebkitBoxOrient: "vertical",
                    WebkitLineClamp: narrow ? 2 : 1, overflow: "hidden",
                  }}>{nativePaneChrome ? title : terminalHeadline(title, cells, narrow)}</Text>
              </Box>
              {!narrow && publisher && (
                <Text width={15} fg={colors.textDim} truncate wrapMode="none">
                  {nativePaneChrome ? publisher : clipToDisplayWidth(publisher, 15)}
                </Text>
              )}
            </Box>
          );
        }} />
    </ScrollBox>
  );
}
