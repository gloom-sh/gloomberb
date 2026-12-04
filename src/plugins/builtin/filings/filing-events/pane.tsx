import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiClient } from "../../../../api-client";
import { ApiRequestError } from "../../../../api-client/errors";
import type { IssuerListingParams } from "../../../../api-client/paths";
import {
  BulletList,
  EmptyState,
  ExternalLinkText,
  PaneStatusBody,
  Prose,
  READING_WIDTH,
  SectionHeading,
  usePaneFooter,
} from "../../../../components";
import { handleRefreshKey, loadingErrorFooterInfo } from "../../../../components/data-table/table-pane";
import { useShortcut } from "../../../../react/input";
import { colors, hoverBg } from "../../../../theme/colors";
import {
  Box,
  ScrollBox,
  Text,
  useUiCapabilities,
  type ScrollBoxRenderable,
} from "../../../../ui";
import { truncateToDisplayWidth } from "../../../../utils/format";
import { isPlainKey } from "../../../../utils/keyboard";
import { useOpenFilingLink } from "../../shared/open-filing";
import { useProFeatureWall, type ProFeatureWallCopy, type ReadGuard } from "../../../cloud-ui";
import { useBoundTicker, useIssuerListing, useTickerRequest } from "../../shared/ticker-request";
import { EK_LOCK } from "./lock-note";
import {
  buildFilingEventsFeed,
  resolveFeedScrollTop,
  type FilingEventEntry,
} from "./feed";

export const FILING_EVENTS_PANE_ID = "filing-events";

const EK_WALL: ProFeatureWallCopy = {
  placement: "ek-wall",
  action: "read 8-K filings",
  title: "8-K filings are part of Gloom Cloud Pro.",
  message: "Every 8-K classified by item and read: agreements, executive changes, auditor changes, restructurings, and what each one said.",
  lock: EK_LOCK,
};

/** Cells "8-K/A" takes, so the items of every row start in one column. */
const FORM_WIDTH = 5;

/** One filing: when it was filed, what it was about, and what it said. */
function FilingEntry({
  entry,
  nativePaneChrome,
  onOpen,
  onSelect,
  proseWidth,
  selected,
}: {
  entry: FilingEventEntry;
  nativePaneChrome: boolean;
  onOpen: () => void;
  onSelect: () => void;
  proseWidth: number;
  selected: boolean;
}) {
  // Desktop chrome clips the row itself; the terminal has to be told where the
  // row ends, or a third item label runs off it mid-word.
  const items = nativePaneChrome
    ? entry.itemsLabel
    : truncateToDisplayWidth(entry.itemsLabel, Math.max(4, proseWidth - entry.filedLabel.length - FORM_WIDTH - 4));
  return (
    <Box
      flexDirection="column"
      marginTop={entry.spaced ? 1 : 0}
      backgroundColor={selected ? hoverBg(colors) : undefined}
      data-gloom-role="filing-event"
      data-gloom-row="true"
      data-gloom-interactive="true"
      onMouseDown={onSelect}
    >
      <Box height={1} width="100%" flexDirection="row" gap={2} overflow="hidden">
        <ExternalLinkText
          url={entry.docUrl}
          label={entry.filedLabel}
          color={selected ? colors.selectedText : colors.textDim}
          onOpen={onOpen}
        />
        <Box width={FORM_WIDTH} flexShrink={0}>
          <Text fg={selected ? colors.selectedText : colors.textMuted}>{entry.form}</Text>
        </Box>
        <Text fg={selected ? colors.selectedText : entry.material ? colors.warning : colors.textDim}>
          {items}
        </Text>
      </Box>
      {entry.headline ? (
        <Prose text={entry.headline} width={proseWidth} color={colors.textBright} />
      ) : null}
      <BulletList items={entry.points} width={proseWidth} color={colors.text} />
      {entry.people.map((person) => (
        <Prose
          key={`${person.name}-${person.detail}`}
          text={person.detail}
          width={proseWidth}
          color={colors.textDim}
          prefix={`${person.name}  `}
          prefixColor={colors.textBright}
        />
      ))}
    </Box>
  );
}

/**
 * The latest 8-Ks of a listing. The service answers 404 when it can tie no
 * filer to the ticker, as for a listing abroad whose company files none:
 * that is no 8-Ks, not a failure.
 */
async function fetchFilingEvents(ticker: string, listing: IssuerListingParams) {
  try {
    return await apiClient.getFilingEvents(ticker, 100, listing);
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return { ticker, events: [] };
    throw error;
  }
}

interface FilingEventsPaneProps {
  focused: boolean;
  width: number;
  height: number;
}

export function FilingEventsPane(props: FilingEventsPaneProps) {
  const { wall, guard } = useProFeatureWall(EK_WALL, props);
  return wall ?? <FilingEventsReader {...props} guard={guard} />;
}

function FilingEventsReader({
  focused,
  width,
  guard,
}: FilingEventsPaneProps & { guard: ReadGuard }) {
  const { symbol, exchange, ticker: boundTicker } = useBoundTicker();
  const ticker = symbol ? symbol.toUpperCase() : null;
  const { name } = useIssuerListing(boundTicker);
  const nativePaneChrome = useUiCapabilities().nativePaneChrome === true;
  const openFilingLink = useOpenFilingLink();

  const loadFilingEvents = useCallback(
    (key: string, venue: string) => guard(fetchFilingEvents(key, { exchange: venue, name })),
    [guard, name],
  );
  const { data, loading, error, reload } = useTickerRequest(loadFilingEvents, ticker, exchange, ["filing-events", name ?? null]);
  const events = data?.events ?? [];
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);

  useEffect(() => {
    const scrollBox = scrollRef.current;
    if (scrollBox) scrollBox.scrollTop = 0;
    setSelectedId(null);
  }, [ticker]);

  const bodyWidth = Math.max(12, width - 2);
  const proseWidth = Math.min(bodyWidth, READING_WIDTH);
  // Desktop chrome wraps the paragraphs itself, across the whole pane; the
  // terminal wraps at the reading width. Measuring against whichever is in use
  // keeps the entry offsets on the lines the reader actually sees.
  const feed = useMemo(
    () => buildFilingEventsFeed(events, nativePaneChrome ? bodyWidth : proseWidth),
    [bodyWidth, events, nativePaneChrome, proseWidth],
  );
  const selectedIndex = Math.max(
    0,
    feed.entries.findIndex((entry) => entry.id === selectedId),
  );
  const selected = feed.entries[selectedIndex] ?? null;

  useEffect(() => {
    const scrollBox = scrollRef.current;
    if (!scrollBox?.viewport || !selected) return;
    scrollBox.scrollTop = resolveFeedScrollTop({
      entry: selected,
      scrollTop: scrollBox.scrollTop,
      viewportHeight: scrollBox.viewport.height,
    });
  }, [selected]);

  const openFiling = useCallback(() => {
    if (selected?.docUrl) openFilingLink(selected.docUrl, { symbol: ticker });
  }, [openFilingLink, selected, ticker]);

  /** Selects entry `next`; false when the selection stays, so the key can scroll a tall entry instead. */
  const selectEntry = useCallback((next: number): boolean => {
    const entries = feed.entries;
    if (entries.length === 0) return false;
    const index = Math.max(0, Math.min(entries.length - 1, next));
    if (index === selectedIndex) return false;
    setSelectedId(entries[index]?.id ?? null);
    return true;
  }, [feed.entries, selectedIndex]);

  /** The entry about one screen away, so PageUp and PageDown keep the selection on screen. */
  const pageTarget = useCallback((direction: 1 | -1): number => {
    const entries = feed.entries;
    const current = entries[selectedIndex];
    if (!current) return selectedIndex;
    const page = Math.max(1, (scrollRef.current?.viewport?.height ?? 10) - 1);
    const target = current.top + direction * page;
    if (direction > 0) {
      let index = selectedIndex + 1;
      while (index + 1 < entries.length && entries[index + 1]!.top <= target) index += 1;
      return index;
    }
    let index = selectedIndex - 1;
    while (index - 1 >= 0 && entries[index - 1]!.top >= target) index -= 1;
    return index;
  }, [feed.entries, selectedIndex]);

  useShortcut(
    (event) => {
      if (handleRefreshKey(event, () => reload())) return;
      if (isPlainKey(event, "o", "enter", "return")) {
        event.preventDefault();
        openFiling();
        return;
      }
      if (isPlainKey(event, "home") && selectEntry(0)) {
        // The top of the feed, so the first section heading shows too.
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
        event.preventDefault();
        return;
      }
      const moved = isPlainKey(event, "j", "down") ? selectEntry(selectedIndex + 1)
        : isPlainKey(event, "k", "up") ? selectEntry(selectedIndex - 1)
          : isPlainKey(event, "pagedown") ? selectEntry(pageTarget(1))
            : isPlainKey(event, "pageup") ? selectEntry(pageTarget(-1))
              : isPlainKey(event, "end") ? selectEntry(feed.entries.length - 1)
                : false;
      // A moved selection scrolls itself into view; the pane scroll keys must
      // not scroll the feed a second time.
      if (moved) event.preventDefault();
    },
    { enabled: focused, scope: FILING_EVENTS_PANE_ID },
  );

  usePaneFooter(FILING_EVENTS_PANE_ID, () => {
    const info = loadingErrorFooterInfo(loading, ticker ? error : null);
    const hints = selected
      ? [{ id: "open", key: "o", label: "pen filing", onPress: openFiling }]
      : [];
    return { info, hints };
  }, [loading, error, ticker, selected, openFiling]);

  if (!ticker) return <EmptyState title="Select a ticker." />;
  if (loading && !data) {
    return <PaneStatusBody loading align="center" loadingLabel="Loading 8-Ks..." />;
  }
  if (error && !data) {
    return (
      <PaneStatusBody
        error={error ?? "Could not load 8-K filings."}
        errorTitle="Could not load 8-K filings."
      />
    );
  }
  if (data && events.length === 0) {
    return (
      <EmptyState title={`No 8-K on file for ${ticker} in the last six months.`} />
    );
  }

  return (
    <Box
      flexDirection="column"
      flexGrow={1}
      flexShrink={1}
      flexBasis={0}
      minHeight={0}
      overflow="hidden"
    >
      <ScrollBox
        ref={scrollRef}
        flexGrow={1}
        flexShrink={1}
        flexBasis={0}
        minHeight={0}
        scrollY
        focusable={false}
        paddingX={1}
      >
        <Box
          flexDirection="column"
          width={nativePaneChrome ? "100%" : bodyWidth}
        >
          {feed.sections.map((section, index) => (
            <Box key={section.id} flexDirection="column">
              <SectionHeading marginTop={index === 0 ? 0 : 1} title={section.title} />
              {section.entries.map((entry) => (
                <FilingEntry
                  key={entry.id}
                  entry={entry}
                  nativePaneChrome={nativePaneChrome}
                  onOpen={() => {
                    setSelectedId(entry.id);
                    openFilingLink(entry.docUrl, { symbol: ticker });
                  }}
                  onSelect={() => setSelectedId(entry.id)}
                  proseWidth={proseWidth}
                  selected={entry.id === selected?.id}
                />
              ))}
            </Box>
          ))}

        </Box>
      </ScrollBox>
    </Box>
  );
}
