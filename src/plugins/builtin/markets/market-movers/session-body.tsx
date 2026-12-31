import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  CloudSessionMoversCategory,
  CloudSessionMoversSide,
} from "../../../../api-client/market-movers";
import { CLOUD_QUOTE_DELAY_MINUTES, useCloudDisplayScope, usePlanAccess } from "../../../../api-client/plan-access";
import { isPermanentClientError, sourceDidNotAnswer } from "../../../../api-client/errors";
import { useListDelayFooter, ProWall, SignInWall } from "../../../cloud-ui";
import { t, tc } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { useStableColumns } from "../../../../components/ui/data-table/stable-columns";
import { useLocalizedColumns, useTickerColumn } from "../../shared/column-fit";
import { DataTableView, EmptyState, QueryBar, usePaneFooter, type DataTableKeyEvent } from "../../../../components";
import { staleFooterSegment } from "../../../../components/layout/pane/status-footer";
import { handleRefreshKey, loadFailureNotice } from "../../../../components/data-table/table-pane";
import {
  buildScreenerQuoteTargets,
  resolveScreenerQuoteFeedStatus,
} from "../../../../market-data/quotes/screener-live-quotes";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { useAsyncResource } from "../../../../react/async-resource";
import { useLiveQuoteEntries } from "../../../../state/hooks/quote-streaming";
import { TICKER_RESEARCH_PANE_ID } from "../../../../types/config";
import { Box, useUiCapabilities } from "../../../../ui";
import { useThemeColors } from "../../../../theme/theme-context";
import { publicTickerKey } from "../../../../utils/exchanges";
import { nextHeaderSort } from "../../../../utils/sort-values";
import { usePluginPaneState, usePluginTickerActions } from "../../../runtime";
import { loadSessionMovers, SessionMoversAccessError } from "./client";
import { ANY_FLOAT, minFloatEmptyTitle, minFloatFilter, minFloatShares, partialFloatFooter } from "./min-float";
import { moverFreshnessFooter, SESSION_PART, shownListSession, summaryFooterSegments } from "./footer";
import type { MarketSummaryQuote } from "./screener";
import { isProOnlyTab } from "./model";
import {
  earlierSessionLabel,
  overlaySessionMovers,
  resolveSide,
  sessionListIsLive,
  sessionSides,
  sortSessionRows,
  type SessionMoverRow,
  type SessionMoverSortPreference,
  type UsSession,
} from "./session";
import { buildSessionMoverColumns, renderSessionMoverCell, type SessionMoverColumn } from "./session-table";

const DEFAULT_SORT: SessionMoverSortPreference = { columnId: null, direction: "asc" };
/** The lists are rebuilt once a minute; live quotes move the rows in between. */
const LIST_REFRESH_MS = 60_000;
const NO_ROWS: SessionMoverRow[] = [];
const rowKey = (row: Pick<SessionMoverRow, "symbol" | "exchange">) => publicTickerKey(row.symbol, row.exchange);
const rowSymbol = (row: { symbol: string }) => row.symbol;

/** Pre-market, after-hours and gap lists. */
export function SessionMoversBody(props: {
  view: CloudSessionMoversCategory;
  session: UsSession;
  focused: boolean;
  width: number;
  height: number;
  summaryQuotes: MarketSummaryQuote[];
  liveStreaming: boolean;
}) {
  const access = usePlanAccess();
  const themeColors = useThemeColors();
  const proOnly = isProOnlyTab(props.view);
  const [denied, setDenied] = useState(false);
  const deny = useCallback(() => setDenied(true), []);
  // A refusal is about the plan the account had then; a new plan asks again.
  useEffect(() => setDenied(false), [access.signedIn, access.emailVerified, access.tier]);
  const entitled = !proOnly || (access.emailVerified && access.hasProAccess && !denied);
  // Behind a wall the footer still carries the index summary; the list registers its own.
  usePaneFooter("market-movers-wall", () => (
    entitled ? null : { info: summaryFooterSegments(props.summaryQuotes) }
  ), [entitled, props.summaryQuotes, themeColors]);

  if (proOnly && !access.signedIn) return <SignInWall placement="most-signin" width={props.width} height={props.height} action="see gap movers" />;
  if (proOnly && !access.emailVerified) return <SignInWall placement="most-signin" width={props.width} height={props.height} action="see gap movers" needsVerification />;
  if (!entitled) {
    return (
      <ProWall
        placement="most-wall"
        width={props.width} height={props.height}
        title={t("Gap movers are part of Gloom Cloud Pro.")}
        message={t("Every listed US stock that opened away from its prior close, with relative volume, VWAP, float and catalysts.")}
      />
    );
  }
  // A new plan reads the list again: live with Plus or Pro, a delay before without.
  return <SessionMoversTable key={access.tier} {...props} onDenied={proOnly ? deny : undefined} />;
}

function SessionMoversTable({ view, session, focused, width, summaryQuotes, liveStreaming, onDenied }: {
  view: CloudSessionMoversCategory;
  session: UsSession;
  focused: boolean;
  width: number;
  summaryQuotes: MarketSummaryQuote[];
  liveStreaming: boolean;
  /** Gaps: the server refused the list for the account's plan. */
  onDenied?: () => void;
}) {
  const { pinTicker } = usePluginTickerActions();
  const scope = useCloudDisplayScope();
  const themeColors = useThemeColors();
  const [savedSide, setSavedSide] = usePluginPaneState<CloudSessionMoversSide>("sessionSide", "up");
  const side = resolveSide(view, savedSide);
  const [minFloatValue, setMinFloatValue] = usePluginPaneState<string>("minFloat", ANY_FLOAT);
  const minFloat = minFloatShares(minFloatValue);
  const listKey = JSON.stringify([view, side, minFloat, scope]);
  const loader = useCallback(async (forceRefresh: boolean) => {
    try {
      return await loadSessionMovers(view, side, { forceRefresh, minFloat });
    } catch (error) {
      if (error instanceof SessionMoversAccessError || isPermanentClientError(error)) throw error;
      throw sourceDidNotAnswer("Session movers temporarily unavailable");
    }
  }, [minFloat, scope, side, view]);
  const { data: payload, loading, error: loadError, updatedAt, savedAt, load, reload } = useAsyncResource(loader, {
    savedCopy: scope ? { key: ["session-movers", listKey] } : null,
    clearOnError: (error) => {
      if (!(error instanceof SessionMoversAccessError)) return isPermanentClientError(error);
      onDenied?.();
      return true;
    },
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sortPreference, setSortPreference] = useState<SessionMoverSortPreference>(DEFAULT_SORT);
  const listRows = payload?.items ?? NO_ROWS;
  // A free account's list is the one built a delay before: no live prices on its rows.
  const delayed = payload?.access === "delayed";
  const sessionTrading = !!payload && sessionListIsLive(view, payload.session, session);
  const live = sessionTrading && !delayed;
  // While the list's session trades it is rebuilt every minute, and a failed or stale answer is asked for again as often.
  const refreshEachMinute = sessionListIsLive(view, session.date, session) || !payload || payload.stale === true;

  useEffect(() => {
    setSelectedId(null);
  }, [listKey]);
  useAutoRefresh(updatedAt, load, { intervalMs: refreshEachMinute ? LIST_REFRESH_MS : null });

  // A finished list keeps the prices it closed at, so it holds no quote subscriptions.
  const quoteTargets = useMemo(
    () => (live ? buildScreenerQuoteTargets(listRows, selectedId) : []),
    [listRows, live, selectedId],
  );
  const { entries, freshnessNow, subscriptionStartedAt } = useLiveQuoteEntries(quoteTargets, {
    freshnessScopeKey: `market-movers:${listKey}`,
    liveStreaming,
  });
  const sessionDate = payload?.session;
  const language = useAppLanguage();
  const quotedRows = useMemo(() => (live ? overlaySessionMovers(listRows, entries) : listRows), [entries, listRows, live]);
  const setColumns = useMemo(
    () => buildSessionMoverColumns(view, width, { float: minFloat != null, sessionDate, rows: quotedRows }),
    [language, minFloat, quotedRows, sessionDate, view, width],
  );
  // A ticker longer than the column shows whole out of the name's cells.
  // A price tick that changes no width keeps the columns, so only its own row draws again.
  const fittedColumns = useTickerColumn(useStableColumns(setColumns), listRows, rowSymbol, width, "symbol", "name");
  const columns = useLocalizedColumns(fittedColumns);
  // The sort survives a change of list, but not onto a column this list or width does not show.
  const sort = columns.some((column) => column.id === sortPreference.columnId) ? sortPreference : DEFAULT_SORT;
  const rows = useMemo(
    () => sortSessionRows(quotedRows, sort),
    [quotedRows, sort],
  );
  const feedStatus = useMemo(
    () => resolveScreenerQuoteFeedStatus(quoteTargets, entries, { now: freshnessNow, subscriptionStartedAt }),
    [entries, freshnessNow, quoteTargets, subscriptionStartedAt],
  );

  useEffect(() => {
    if (selectedId && rows.some((row) => rowKey(row) === selectedId)) return;
    setSelectedId(rows[0] ? rowKey(rows[0]) : null);
  }, [rows, selectedId]);

  // A list whose session is over is dated by it (`Fri 20 Nov pre-market`), which also names an earlier session's day.
  const shownSession = payload?.phase === "closed"
    ? shownListSession(payload.asOf, freshnessNow, { session: payload.session, ...(SESSION_PART[view] ? { part: SESSION_PART[view] } : {}) }) : null;
  const sessionLabel = payload && !shownSession ? earlierSessionLabel(payload.session, session) : null;
  const quoteDelay = useListDelayFooter(delayed ? payload.delayMinutes ?? CLOUD_QUOTE_DELAY_MINUTES : null, "movers-delay");
  usePaneFooter("market-movers", () => ({
    info: [
      ...(loadError ? [{ id: "load-error", notice: loadFailureNotice(loadError), parts: [{ text: loadError, tone: "warning" as const }] }] : []),
      ...(quoteDelay ? [quoteDelay] : []),
      ...(payload ? moverFreshnessFooter(payload.asOf, shownSession, freshnessNow) : []),
      ...(sessionLabel ? [{ id: "session", parts: [{ text: sessionLabel, tone: "muted" as const }] }] : []),
      ...(loading ? [{ id: "loading", progress: true, parts: [{ text: t("loading"), tone: "muted" as const }] }] : []),
      // Live quotes need no word, nor delayed ones, which never stream (the delay says it); a real-time list mixing
      // streamed and polled quotes, or only polling, says so.
      ...(feedStatus && feedStatus !== "live" && !quoteDelay ? [{ id: "feed", parts: [{ text: feedStatus, tone: "muted" as const }] }] : []),
      ...(payload?.stale && savedAt == null ? [staleFooterSegment()] : []),
      // A float the source does not date says so once, while the FLOAT column shows.
      ...partialFloatFooter(columns.some((column) => column.id === "floatShares"), rows),
      ...summaryFooterSegments(summaryQuotes),
    ],
  }), [columns, feedStatus, freshnessNow, loadError, loading, payload, quoteDelay, rows, savedAt, sessionLabel, shownSession, summaryQuotes, themeColors]);

  const openRow = useCallback((row: SessionMoverRow) => {
    pinTicker(rowKey(row), { floating: true, paneType: TICKER_RESEARCH_PANE_ID, instrument: null });
  }, [pinTicker]);
  const handleHeaderClick = useCallback((columnId: string) => {
    setSortPreference(nextHeaderSort(sort, columnId as SessionMoverColumn["id"], { resetTo: DEFAULT_SORT }));
  }, [sort]);
  const logos = useUiCapabilities().nativePaneChrome === true;
  const renderCell = useCallback((row: SessionMoverRow, column: SessionMoverColumn) => renderSessionMoverCell(row, column, logos), [logos]);
  const handleKeyDown = useCallback((event: DataTableKeyEvent) => (
    handleRefreshKey(event, reload, { stopPropagation: true })
  ), [reload]);

  const sides = sessionSides(view).map((side) => ({ ...side, label: tc("movers", side.label) }));
  // Until this list's first answer the table is loading, including the frame
  // between a change of list and its request going out.
  const emptyTitle = payload ? (minFloat != null ? minFloatEmptyTitle(minFloatValue) : t("No movers yet.")) : loadError ?? t("Loading movers...");
  return (
    <DataTableView<SessionMoverRow, SessionMoverColumn>
      focused={focused}
      rootBefore={(
        <QueryBar
          width={Math.max(1, width - 2)}
          filters={[{
            id: "side",
            label: view === "gaps" ? tc("movers", "Gap") : tc("movers", "List"),
            inline: true,
            value: side,
            options: sides,
            onChange: (value: CloudSessionMoversSide) => setSavedSide(value),
          }, minFloatFilter(minFloatValue, setMinFloatValue)]}
        />
      )}
      selection={{ kind: "id", selectedId, getId: rowKey, onChange: setSelectedId }}
      onRootKeyDown={handleKeyDown}
      resetScrollKey={listKey}
      sortable
      columns={columns}
      items={rows}
      sortColumnId={sort.columnId}
      sortDirection={sort.direction}
      onHeaderClick={handleHeaderClick}
      getItemKey={rowKey}
      onActivate={openRow}
      renderCell={renderCell}
      selectedTextOverridesCellColor
      emptyStateTitle={emptyTitle}
      emptyContent={loadError && !payload ? (
        <Box paddingX={1} paddingY={1}>
          <EmptyState title={loadError} message="Try again in a moment." />
        </Box>
      ) : undefined}
    />
  );
}
