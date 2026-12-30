import { dayCell } from "../../../../components/ui/day-cell";
import { itemNavigationStep, navigationKeyLabel, useKeybindings } from "../../../../app/keybindings";
import { MISSING_VALUE } from "../../../../utils/format";
import { registeredName } from "../../../../tickers/company-name";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AppLanguage } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { createDataTableCsv } from "../../../../components/data-table/export";
import {
  ChartTableHeader,
  DataTableStackView,
  DataTableView,
  EmptyState, PaneStatusBody, spanAxisFormatter, staticSeries,
  useChartTableSelection,
  usePaneMenuItems,
  usePaneNoticeFooter,
  type DataTableCell,
  type DataTableKeyEvent,
  type PaneFooterSegment,
  type StatItem
} from "../../../../components";
import { isLockedRow, lockedRowsOf, type LockedRow } from "../../../../components/data-table/locked-rows";
import type { CloudCdsHistoryPointPayload } from "../../../../api-client";
import { isProRefusalText } from "../../../../api-client/errors";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { signedMoveColor } from "../../../../components/market-board";
import { useAsyncResource } from "../../../../react/async-resource";
import { usePaneSettingValue } from "../../../../public/react";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { TextAttributes, useUiCapabilities } from "../../../../ui";
import { cycleSortPreference, nextHeaderSort } from "../../../../utils/sort-values";
import { proUpgradeHints } from "../../../cloud-prompts";
import { lockedTableOverlay, useCloudUpgradeAction } from "../../../cloud-ui";
import { usePluginPaneState } from "../../../runtime";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { usePaneStatusFooter } from "../../../../components/layout/pane/status-footer";
import { usePaneFooterSubject } from "../../../../components/layout/pane/footer/registration";
import { usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { deriveHeadlessFreshness } from "../../../../cli/pane-functions/freshness";
import {
  CDS_TRADE_DAYS,
  loadCdsActivity,
  loadCdsSpreadHistory,
  loadCdsSpreadLevels,
  loadEntityCdsActivity,
  type CdsActivityLoader,
  type CdsSpreadHistory,
  type CdsSpreadHistoryLoader,
  type CdsSpreadLevelsLoader,
} from "./client";
import { freshnessFooterSegment } from "../../shared/source-footer";
import { PRO_CDS_HISTORY } from "../credit-boards/model";
import { creditLockedCell, lockedHistoryChart } from "../preview";
import {
  DEFAULT_ISSUER_SORT,
  DEFAULT_TRADE_SORT,
  ISSUER_SORT_COLUMN_IDS,
  buildIssuerColumns,
  buildTradeColumns,
  sharedUpfrontCurrency,
  sharedTradeCoupon,
  cdsFreshness,
  cdsObservationOf,
  formatBp,
  formatEventStamp,
  formatMaturity,
  formatNotional,
  formatPoints,
  formatQuoted,
  formatQuotedMove,
  formatUpfront,
  hasPointsQuotes,
  issuerListSort,
  lastTradeOf,
  noTradesMessage,
  resolveIssuerQuery,
  sortIssuers,
  sortTrades,
  quotedLevel,
  quotedPoints,
  spreadPoints,
  spreadChartPoints,
  summarizeIssuers,
  tradeSortColumnIds,
  tradesForEntity,
  tradesForIssuer,
  withSpreadLevels,
  type CdsIssuerSummary,
  type CdsQuoteUnit,
  type CdsTrade,
  type IssuerColumn,
  type IssuerColumnId,
  type IssuerSortPreference,
  type TradeColumn,
  type TradeColumnId,
  type TradeSortPreference,
} from "./model";
import {
  cdsDisplayNotional,
  cdsDisplayUpfront,
  cdsNoLevelMessage,
  cdsNoTradesMessage,
  cdsLockedHistoryText,
  cdsLockedRowsShort,
  cdsLockedRowsText,
  cdsSpreadFigures,
  cdsText,
  localizeCdsColumns,
} from "./display";
import { usePaneInstance } from "../../../../state/app/context";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";

function renderIssuerCell(
  row: CdsIssuerSummary,
  column: IssuerColumn,
): DataTableCell {
  switch (column.id) {
    case "issuer":
      return {
        text: registeredName(row.issuer),
        color: colors.textBright,
        attributes: TextAttributes.BOLD,
      };
    case "trades":
      return { text: String(row.trades), color: colors.text };
    case "last":
      return { text: formatEventStamp(row.lastTradeAt), ...(Number.isFinite(row.lastTradeAt) ? { value: new Date(row.lastTradeAt).toISOString() } : {}), color: colors.textMuted };
    case "spread": {
      const { unit, level } = quotedLevel(row);
      return { text: formatQuoted(unit, level), color: level == null ? colors.textDim : colors.text };
    }
    case "1w":
      return moveCell(quotedLevel(row).unit, quotedLevel(row).change1w);
    case "1m":
      return moveCell(quotedLevel(row).unit, quotedLevel(row).change1m);
  }
}

/**
 * A 1W or 1M move as the index board draws one: wider (more points upfront)
 * is adverse, and a move that prints as 0.0 is not coloured.
 */
function moveCell(unit: CdsQuoteUnit, value: number | null): DataTableCell {
  const shown = value == null ? null : Number(value.toFixed(1));
  return { text: formatQuotedMove(unit, value), color: signedMoveColor(shown, "up", colors) };
}

// Table-shaped adapters live at module level so memoized rows keep their
// identity between pane renders.
const issuerKey = (row: CdsIssuerSummary | LockedRow) => isLockedRow(row) ? row.id : row.key;
const tradeKey = (trade: CdsTrade | LockedRow) => trade.id;
/**
 * Trades on another contract than the one the 5Y line follows are dimmed, so
 * the headline, the line and the bright rows describe the same instrument.
 */
function renderTradeCell(row: CdsTrade, column: TradeColumn, lineMaturity: string | null, upfrontCurrency: string | null): DataTableCell {
  const dimmed = lineMaturity && row.maturity !== lineMaturity ? colors.textDim : undefined;
  switch (column.id) {
    case "time":
      return { text: formatEventStamp(row.eventAt), ...(Number.isFinite(row.eventAt) ? { value: new Date(row.eventAt).toISOString() } : {}), color: dimmed ?? colors.textMuted };
    case "maturity":
      return { ...dayCell(formatMaturity(row.maturity)), color: dimmed ?? colors.text };
    case "notional":
      return { text: formatNotional(row), color: dimmed ?? colors.textBright };
    case "currency":
      return { text: row.currency ?? MISSING_VALUE, color: dimmed ?? colors.textDim };
    case "coupon":
      return { text: formatBp(row.couponBp), color: dimmed ?? colors.text };
    case "spread":
      return {
        text: formatBp(row.spreadBp),
        color: dimmed ?? (row.spreadBp == null ? colors.textDim : colors.textBright),
      };
    case "points":
      return {
        text: formatPoints(row.pointsUpfront),
        color: dimmed ?? (row.pointsUpfront == null ? colors.textDim : colors.textBright),
      };
    case "upfront":
      return {
        text: formatUpfront(row, upfrontCurrency),
        color: dimmed ?? (row.upfront == null ? colors.textDim : colors.text),
      };
  }
}

function renderDisplayTradeCell(
  row: CdsTrade,
  column: TradeColumn,
  lineMaturity: string | null,
  upfrontCurrency: string | null,
  language: AppLanguage,
): DataTableCell {
  const cell = renderTradeCell(row, column, lineMaturity, upfrontCurrency);
  if (language !== "zh-CN") return cell;
  const text = column.id === "notional" ? cdsDisplayNotional(row, language)
    : column.id === "upfront" ? cdsDisplayUpfront(row, upfrontCurrency, language)
      : cell.text;
  return text === cell.text ? cell : { ...cell, text, reportText: cell.reportText ?? cell.text };
}

function CdsTradeTable({
  trades,
  lockedTrades,
  onUpgrade,
  focused,
  width,
  height,
  sort,
  onSort,
  selectedId,
  onSelect,
  onKeyDown,
  before,
  lineMaturity = null,
  emptyMessage,
  language,
}: {
  trades: CdsTrade[];
  /** How many trades the free preview leaves out. */
  lockedTrades: number;
  onUpgrade: () => void;
  focused: boolean;
  width: number;
  height?: number;
  sort: TradeSortPreference;
  onSort: (columnId: TradeColumnId) => void;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onKeyDown: (event: DataTableKeyEvent) => boolean;
  before?: ReactNode;
  /** The contract the 5Y line follows today. */
  lineMaturity?: string | null;
  /** What an empty table says: the window and the name searched. */
  emptyMessage: string;
  language: AppLanguage;
}) {
  const points = hasPointsQuotes(trades);
  // One upfront currency for every print heads the column instead of trailing each amount.
  const upfrontCurrency = useMemo(() => sharedUpfrontCurrency(trades), [trades]);
  const columns = useMemo(
    () => localizeCdsColumns(buildTradeColumns(width, points, upfrontCurrency), language),
    [language, points, upfrontCurrency, width],
  );
  const desktop = !!useUiCapabilities().nativePaneChrome;
  const lockedText = cdsLockedRowsText("trades", lockedTrades, language);
  const lockedShort = cdsLockedRowsShort("trades", lockedTrades, language);
  const items = useMemo<(CdsTrade | LockedRow)[]>(() => [...trades, ...lockedRowsOf(lockedTrades)], [lockedTrades, trades]);
  const renderTradeRow = useCallback((row: CdsTrade | LockedRow, column: TradeColumn) => (
    isLockedRow(row)
      ? creditLockedCell({ desktop, label: row.lockedIndex === 0 && column.id === "time", text: lockedText, short: lockedShort, dimColor: colors.textDim, onUpgrade })
      : renderDisplayTradeCell(row, column, lineMaturity, upfrontCurrency, language)
  ), [desktop, language, lineMaturity, lockedShort, lockedText, onUpgrade, upfrontCurrency]);
  return (
    <DataTableView<CdsTrade | LockedRow, TradeColumn>
      focused={focused}
      rootWidth={width}
      rootHeight={height}
      rootBefore={before}
      selection={{
        kind: "id",
        selectedId,
        getId: (trade) => trade.id,
        onChange: (id, row) => { if (!isLockedRow(row)) onSelect(id); },
      }}
      onActivate={lockedTrades ? (row) => { if (isLockedRow(row)) onUpgrade(); } : undefined}
      onRootKeyDown={onKeyDown}
      columns={columns}
      items={items}
      sortColumnId={sort.columnId}
      sortDirection={sort.direction}
      onHeaderClick={(columnId) => onSort(columnId as TradeColumnId)}
      getItemKey={tradeKey}
      bodyAfter={lockedTableOverlay(lockedRowsOf(lockedTrades).length, desktop, lockedText, onUpgrade, "cds-trades-upgrade")}
      renderCell={renderTradeRow}
      // The file keeps the English columns and figures, in the order the reader gave the columns.
      exportCsv={(inReaderOrder) => createDataTableCsv({
        columns: inReaderOrder(buildTradeColumns(width, points, upfrontCurrency)),
        items: trades,
        renderCell: (trade, column) => renderTradeCell(trade, column, lineMaturity, upfrontCurrency),
      })}
      selectedTextOverridesCellColor
      emptyStateTitle={emptyMessage}
    />
  );
}

/** Points upfront on the chart's axis: `58pts`, `57.6pts`. */
const formatPointsAxis = spanAxisFormatter((value, digits) => `${value.toFixed(digits)}pts`, 1);
/** Spreads on the chart's axis, a tag to the table's precision: whole bp from 100bp, tenths below. */
const formatSpreadAxis = spanAxisFormatter((value, digits) => `${value.toFixed(digits)}bp`, (value) => Math.abs(value) >= 100 ? 0 : 1);

const NO_TRADES: CdsTrade[] = [];
const NO_ISSUERS: CdsIssuerSummary[] = [];
const NO_POINTS: CloudCdsHistoryPointPayload[] = [];
const NO_LINE: CdsSpreadHistory = {
  issuer: null,
  points: NO_POINTS,
  change1W: null,
  change1M: null,
  quote: "spread",
  couponBp: null,
  upfrontPts: null,
  change1WPts: null,
  change1MPts: null,
  noLevelReason: null,
};
/**
 * The 5Y line has one point per New York trade date, dated at UTC midnight, so
 * a trade's cursor is its New York day, not its time: an afternoon print would
 * otherwise snap to the next day's point.
 */
const tradeDate = (trade: CdsTrade) =>
  new Date(`${new Date(trade.eventAt).toLocaleDateString("en-CA", { timeZone: "America/New_York" })}T00:00:00Z`);

/**
 * The issuer's figures, then its 5Y line over the trades, sized by the chart
 * table layout. The selected trade is the chart's cursor. A name without a
 * level says why in the chart's band, when the server can say.
 */
function IssuerHeader({ issuer, line, trades, tableRows = trades.length, width, height, focused, loading, selectedId, onSelect, onUpgrade, language }: {
  /** Left out in the stack detail, whose title already names the issuer. */
  issuer?: string;
  line: CdsSpreadHistory;
  trades: readonly CdsTrade[];
  /** The rows the table under it draws, the free preview's locked ones included. */
  tableRows?: number;
  width: number;
  height: number;
  focused: boolean;
  loading: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onUpgrade: () => void;
  language: AppLanguage;
}) {
  // The level and its moves, as the index board heads its detail, then whose
  // spread it is and the range: in a short pane the figures at the end give
  // way. While the history loads the level holds its place, so the trades do
  // not move when it lands.
  const { points } = line;
  // A name quoted upfront charts in points, as its figures read.
  const unit: CdsQuoteUnit = line.quote === "upfront" && line.upfrontPts != null ? "pts" : "bp";
  const charted = useMemo(() => unit === "pts" ? quotedPoints(line) : spreadPoints(points), [line, points, unit]);
  const shown = loading && !points.length
    ? [{ id: "spread", label: cdsText("5Y spread", language), value: MISSING_VALUE }]
    : cdsSpreadFigures(line, trades, language);
  const why = !points.length ? cdsNoLevelMessage(line.noLevelReason, null, language) : null;
  const moves = shown.filter((item) => item.id === "spread" || item.id === "1w" || item.id === "1m");
  // A coupon every print shares leaves the table; an upfront level already names its coupon.
  const coupon = unit === "pts" ? null : sharedTradeCoupon(trades);
  const figures: StatItem[] = [
    ...moves,
    ...(issuer ? [{ id: "issuer", label: cdsText("Issuer", language), value: issuer }] : []),
    ...shown.filter((item) => !moves.includes(item)),
    ...(coupon != null ? [{ id: "coupon", label: cdsText("Coupon", language), value: formatBp(coupon) }] : []),
  ];
  const series = useMemo(() => [staticSeries(spreadChartPoints(charted), {
    id: "cds-5y", label: cdsText(unit === "pts" ? "5Y upfront" : "5Y spread", language), color: colors.positive, calendarSpaced: true,
  })], [charted, unit, language]);
  // Until a trade is picked the cursor rests, so the legend reads the line's last level, the one the figures quote:
  // Goodyear's first trade row put 1021bp on 25 Nov under a 1013bp figure dated 27 Nov.
  const link = useChartTableSelection({
    rows: trades, getId: tradeKey, getDate: tradeDate,
    selectedId: selectedId && trades.some((trade) => trade.id === selectedId) ? selectedId : null,
    defaultId: trades[0]?.id ?? null,
    onSelect, focused,
  });
  return (
    <ChartTableHeader width={width} height={height} tableRows={tableRows} figures={figures}
      tableColumns={localizeCdsColumns(buildTradeColumns(width, hasPointsQuotes(trades), sharedUpfrontCurrency(trades)), language)}
      chart={line.preview && !why ? lockedHistoryChart(cdsLockedHistoryText(line.preview.historyStart, language), cdsText(PRO_CDS_HISTORY, language), onUpgrade)
        : points.length >= 2 || loading || why ? {
        series,
        formatValue: (value: number) => formatQuoted(unit, value),
        formatAxisValue: unit === "pts" ? formatPointsAxis : formatSpreadAxis,
        remoteKind: "cds-spread-history", loading, ...link,
        ...(why ? { empty: why } : {}),
      } : null} />
  );
}

interface CdsPaneProps extends PaneProps {
  /** The one reference entity to show, already resolved for the pane's ticker (Ticker Research). */
  entity?: string;
  /** Injected by tests so the pane renders without the cloud backend. */
  loadActivity?: CdsActivityLoader;
  loadHistory?: CdsSpreadHistoryLoader;
  loadLevels?: CdsSpreadLevelsLoader;
}

/**
 * The line `fn CDS` and `shot CDS` end with, from the same declaration:
 * `Source: DTCC · last trade 2026-10-09 · lag 2 days`.
 */
function cdsStatusSegments(lastTrade: number | string | null, observation: string, language: AppLanguage): PaneFooterSegment[] {
  if (lastTrade == null) return [];
  const freshness = deriveHeadlessFreshness({ shape: "rows" }, { rows: [], freshness: cdsFreshness(lastTrade, cdsText(observation, language)) });
  const segment = freshnessFooterSegment(freshness, { id: "cds-freshness" });
  return segment.parts.length ? [segment] : [];
}

export function CdsPane({
  paneId,
  focused,
  width,
  height,
  entity: givenEntity,
  loadActivity,
  loadHistory = loadCdsSpreadHistory,
  loadLevels = loadCdsSpreadLevels,
}: CdsPaneProps) {
  const language = useAppLanguage();
  const { symbol, ticker } = usePaneTickerIdentity();
  const params = usePaneInstance()?.params;
  // The entity a signal measured holds only while the pane stays on the ticker it was opened for.
  const entity = givenEntity ?? (params?.cdsEntityOf === symbol ? params?.cdsEntity : undefined);
  const issuerQuery = useMemo(() => entity ?? resolveIssuerQuery(symbol, ticker), [entity, symbol, ticker]);
  const scope = useCloudDisplayScope();
  const desktop = !!useUiCapabilities().nativePaneChrome;
  const openUpgrade = useCloudUpgradeAction("cds");

  // `CDS --sort 1m` (and its shot) opens the list on that order; the headers re-sort it from there, and a reload keeps theirs.
  const [openingSort] = usePaneSettingValue<string>("sort", "trades");
  const openingIssuerSort = useMemo(() => issuerListSort(openingSort), [openingSort]);
  const [issuerSort, setIssuerSort] = usePluginPaneState<IssuerSortPreference>("issuerSort", openingIssuerSort);
  const [tradeSort, setTradeSort] = useState<TradeSortPreference>(DEFAULT_TRADE_SORT);
  // Selection and the open issuer live in pane state so a reload or a shared
  // layout comes back to the same row.
  const [selectedIssuerKey, setSelectedIssuerKey] = usePluginPaneState<string | null>("selectedIssuerKey", null);
  const [selectedTradeId, setSelectedTradeId] = usePluginPaneState<string | null>("selectedTradeId", null);
  const [detailOpen, setDetailOpen] = usePluginPaneState("detailOpen", false);
  // Held in a ref so an inline loader prop cannot turn every render into a fetch.
  const loadActivityRef = useRef(loadActivity);
  loadActivityRef.current = loadActivity;

  const request = useCallback(
    () => loadActivityRef.current?.(issuerQuery) ?? (entity ? loadEntityCdsActivity(entity) : loadCdsActivity(issuerQuery)),
    [entity, issuerQuery],
  );
  const { data: activity, status, error, updatedAt: fetchedAt, load } = useAsyncResource(request, {
    savedCopy: scope !== null ? { key: ["cds-activity", scope, issuerQuery, symbol, ticker?.metadata.exchange], version: 2 } : null,
  });
  useAutoRefresh(fetchedAt, load);

  const trades = activity?.trades ?? NO_TRADES;
  // A plan without the trades lists the first issuers, each with its latest level, and counts the rest.
  const preview = activity?.preview ?? null;
  const summaries = useMemo(() => (issuerQuery ? NO_ISSUERS : preview?.issuers ?? summarizeIssuers(trades)), [issuerQuery, preview, trades]);
  // Every listed issuer's latest 5Y level, one request beside the trades, so the list ranks by it as `fn CDS` does.
  const loadLevelsRef = useRef(loadLevels);
  loadLevelsRef.current = loadLevels;
  const levelsRequest = useCallback(() => loadLevelsRef.current(), []);
  const levels = useAsyncResource(issuerQuery ? null : levelsRequest, {
    savedCopy: scope !== null ? { key: ["cds-levels", scope], version: 2 } : null,
  });
  useAutoRefresh(levels.updatedAt, levels.load);
  const issuers = useMemo(
    () => (issuerQuery ? [] : sortIssuers(withSpreadLevels(summaries, levels.data), issuerSort)),
    [issuerQuery, issuerSort, levels.data, summaries],
  );
  const selectedSummary = issuers.find((row) => row.key === selectedIssuerKey) ?? null;

  // The 5Y line follows the name the tape was queried for: the resolved company
  // for a bound ticker, the open row in the market-wide list.
  const historyIssuer = issuerQuery
    ? activity?.issuer ?? null
    : detailOpen && selectedSummary ? selectedSummary.issuer : null;
  const loadHistoryRef = useRef(loadHistory);
  loadHistoryRef.current = loadHistory;
  const historyRequest = useCallback(() => loadHistoryRef.current(historyIssuer!), [historyIssuer]);
  const history = useAsyncResource(historyIssuer ? historyRequest : null, {
    savedCopy: scope !== null ? { key: ["cds-history", scope, historyIssuer], version: 2 } : null,
  });
  useAutoRefresh(history.updatedAt, history.load);
  const resolvedEntity = history.data?.issuer ?? activity?.issuer ?? null;
  const visibleTrades = useMemo(() => sortTrades(
    issuerQuery
      ? tradesForEntity(trades, resolvedEntity, !!entity || Boolean(history.data?.issuer))
      : selectedIssuerKey ? tradesForIssuer(trades, selectedIssuerKey) : [],
    tradeSort,
  ), [entity, history.data?.issuer, issuerQuery, resolvedEntity, selectedIssuerKey, tradeSort, trades]);
  const lockedTrades = !preview ? 0 : issuerQuery ? preview.lockedRows : selectedSummary?.trades ?? 0;
  const spreadLine = history.data ?? NO_LINE;
  const spreadPoints = spreadLine.points;
  // The band holds its rows while the first history loads, so the trades do not jump.
  const historyLoading = !!historyIssuer && history.loading && !history.data;
  const lineMaturity = spreadPoints.at(-1)?.maturity ?? null;
  // A level older than the prints after it says why those prints set none; with no level at all the chart band says it.
  const staleLevel = spreadPoints.length ? cdsNoLevelMessage(spreadLine.noLevelReason, spreadPoints.at(-1)!.date, language) : null;
  // Without it a failed request reads as a name with no 5Y line.
  const issuerNotices = [
    ...(historyIssuer && history.error && !history.data ? [cdsText("5Y spread history unavailable.", language)] : []),
    ...(historyIssuer && staleLevel ? [language === "zh-CN" ? `${staleLevel}。` : `${staleLevel}.`] : []),
  ];
  usePaneFooterSubject(historyIssuer);
  usePaneNoticeFooter({
    registrationId: `${paneId}:cds-history`,
    focused,
    states: issuerNotices,
    notices: [
      ...issuerNotices,
      ...(summaries.length && levels.error && !levels.data ? [cdsText("5Y spreads unavailable.", language)] : []),
    ],
  });

  useEffect(() => {
    if (issuerQuery) return;
    if (selectedIssuerKey && issuers.some((row) => row.key === selectedIssuerKey)) return;
    setSelectedIssuerKey(issuers[0]?.key ?? null);
    setDetailOpen(false);
  }, [issuerQuery, issuers, selectedIssuerKey]);

  const tradePoints = hasPointsQuotes(visibleTrades);
  const cycleTradeSort = useCallback((step: 1 | -1) => {
    setTradeSort((current) => {
      const next = cycleSortPreference<TradeColumnId>(tradeSortColumnIds(tradePoints), current, step);
      return { columnId: next.columnId ?? DEFAULT_TRADE_SORT.columnId, direction: next.direction };
    });
  }, [tradePoints]);
  const cycleIssuerSort = useCallback((step: 1 | -1) => {
    setIssuerSort((current) => {
      const next = cycleSortPreference<IssuerColumnId>(ISSUER_SORT_COLUMN_IDS, current, step);
      return { columnId: next.columnId ?? DEFAULT_ISSUER_SORT.columnId, direction: next.direction };
    });
  }, []);

  usePaneRefreshKey(() => {
    load();
    if (!issuerQuery) levels.load();
    if (historyIssuer) history.load();
  }, { focused });

  const bindings = useKeybindings();
  const handleKey = useCallback((event: DataTableKeyEvent, cycle: (step: 1 | -1) => void): boolean => {
    const step = itemNavigationStep(bindings, event);
    if (step) {
      event.preventDefault?.();
      event.stopPropagation?.();
      cycle(step);
      return true;
    }
    return false;
  }, [bindings]);
  const handleIssuerKey = useCallback(
    (event: DataTableKeyEvent) => handleKey(event, cycleIssuerSort),
    [cycleIssuerSort, handleKey],
  );
  const handleTradeKey = useCallback(
    (event: DataTableKeyEvent) => handleKey(event, cycleTradeSort),
    [cycleTradeSort, handleKey],
  );
  // The pane menu names the sort keys for whichever table is in front.
  const tradesInFront = !!issuerQuery || (detailOpen && !!selectedSummary);
  const hasActivity = !!activity;
  usePaneMenuItems("cds:sort-keys", () => !hasActivity ? null : [
    { id: "sort-next", label: cdsText("Next Sort Column", language), accelerator: navigationKeyLabel(bindings, "next-item"),
      onSelect: () => (tradesInFront ? cycleTradeSort : cycleIssuerSort)(1) },
    { id: "sort-previous", label: cdsText("Previous Sort Column", language), accelerator: navigationKeyLabel(bindings, "prev-item"),
      onSelect: () => (tradesInFront ? cycleTradeSort : cycleIssuerSort)(-1) },
  ], [bindings, cycleIssuerSort, cycleTradeSort, hasActivity, language, tradesInFront]);

  // Dated by the last trade of what is in front: the issuer's, or the whole tape's.
  const lastTrade = tradesInFront
    ? lastTradeOf(visibleTrades, spreadPoints)
    : activity ? lastTradeOf(preview ? preview.issuers.map((row) => ({ eventAt: row.lastTradeAt })) : trades) : null;
  const observation = cdsObservationOf(lastTrade, tradesInFront ? spreadPoints : undefined);
  const footerInfo = useMemo(() => cdsStatusSegments(lastTrade, observation, language), [language, lastTrade, observation]);
  usePaneStatusFooter({
    registrationId: paneId,
    loading: status === "loading"
      || (!!historyIssuer && history.loading && !history.data)
      || (!issuerQuery && levels.loading && !levels.data),
    error: error && cdsText(error, language),
    info: footerInfo,
    hints: proUpgradeHints(preview || history.data?.preview, openUpgrade),
  });
  const lockedIssuers = preview?.lockedRows ?? 0;
  const lockedText = cdsLockedRowsText("issuers", lockedIssuers, language);
  const lockedShort = cdsLockedRowsShort("issuers", lockedIssuers, language);
  const issuerRows = useMemo<(CdsIssuerSummary | LockedRow)[]>(() => [...issuers, ...lockedRowsOf(lockedIssuers)], [issuers, lockedIssuers]);
  // The free preview has no moves, and counts the issuers it leaves out.
  const hidesMoves = !!preview;
  const renderIssuerRow = useCallback((row: CdsIssuerSummary | LockedRow, column: IssuerColumn) => (
    isLockedRow(row) || (hidesMoves && (column.id === "1w" || column.id === "1m"))
      ? creditLockedCell({ desktop, label: isLockedRow(row) && row.lockedIndex === 0 && column.id === "issuer", text: lockedText, short: lockedShort, dimColor: colors.textDim, onUpgrade: openUpgrade })
      : renderIssuerCell(row, column)
  ), [desktop, hidesMoves, lockedShort, lockedText, openUpgrade]);
  const emptyMessage = cdsNoTradesMessage(noTradesMessage({
    query: issuerQuery ? activity?.query ?? issuerQuery : selectedSummary?.issuer ?? null,
    issuer: issuerQuery ? activity?.issuer ?? null : selectedSummary?.issuer ?? null,
    days: activity?.days ?? CDS_TRADE_DAYS,
    // A name the covered issuers do not have, once the tape has neither trades nor a line under it.
    unmatched: issuerQuery && activity?.unmatched && !visibleTrades.length && history.data && !history.data.issuer ? activity.unmatched : null,
  }), language);

  if (status === "loading" && !activity) {
    return (
      <PaneStatusBody loading align="center" width={width} height={height} loadingLabel="Loading CDS activity..." />
    );
  }
  if (!activity && isProRefusalText(error)) return <PaneStatusBody error={error} width={width} height={height} />;
  if (!activity) {
    // The reason lives in the footer, so the body never repeats it.
    return <EmptyState title={cdsText("CDS activity unavailable.", language)} />;
  }

  if (issuerQuery) {
    // The pane title already carries the ticker, so the body leads with the
    // issuer name the backend was actually queried for, which is the expanded
    // company name once instrument search has resolved a bare symbol.
    const header = (
      <IssuerHeader issuer={activity.issuer ?? issuerQuery} line={spreadLine} trades={visibleTrades}
        tableRows={visibleTrades.length + lockedRowsOf(lockedTrades).length} onUpgrade={openUpgrade}
        width={width} height={height} focused={focused} loading={historyLoading}
        selectedId={selectedTradeId} onSelect={setSelectedTradeId} language={language} />
    );
    return (
      <CdsTradeTable
        trades={visibleTrades}
        lockedTrades={lockedTrades}
        onUpgrade={openUpgrade}
        focused={focused}
        width={width}
        height={height}
        sort={tradeSort}
        onSort={(columnId) => setTradeSort((current) => nextHeaderSort(current, columnId, { resetTo: DEFAULT_TRADE_SORT }))}
        selectedId={selectedTradeId}
        onSelect={setSelectedTradeId}
        onKeyDown={handleTradeKey}
        before={header}
        lineMaturity={lineMaturity}
        emptyMessage={emptyMessage}
        language={language}
      />
    );
  }

  const issuerColumns = localizeCdsColumns(buildIssuerColumns(), language);
  return (
    <DataTableStackView<CdsIssuerSummary | LockedRow, IssuerColumn>
      focused={focused}
      detailOpen={detailOpen && !!selectedSummary}
      onBack={() => setDetailOpen(false)}
      detailTitle={selectedSummary?.issuer}
      detailContent={selectedSummary ? (
        <CdsTradeTable
          trades={visibleTrades}
          lockedTrades={lockedTrades}
          onUpgrade={openUpgrade}
          focused={focused && detailOpen}
          width={width}
          before={spreadPoints.length || historyLoading || spreadLine.noLevelReason ? (
            <IssuerHeader line={spreadLine} trades={visibleTrades} width={width}
              tableRows={visibleTrades.length + lockedRowsOf(lockedTrades).length} onUpgrade={openUpgrade}
              height={Math.max(0, height - 1)} focused={focused && detailOpen} loading={historyLoading}
              selectedId={selectedTradeId} onSelect={setSelectedTradeId} language={language} />
          ) : undefined}
          sort={tradeSort}
          onSort={(columnId) => setTradeSort((current) => nextHeaderSort(current, columnId, { resetTo: DEFAULT_TRADE_SORT }))}
          selectedId={selectedTradeId}
          onSelect={setSelectedTradeId}
          onKeyDown={handleTradeKey}
          lineMaturity={lineMaturity}
          emptyMessage={emptyMessage}
          language={language}
        />
      ) : null}
      onDetailKeyDown={handleTradeKey}
      rootWidth={width}
      rootHeight={height}
      selection={{
        kind: "id",
        selectedId: selectedIssuerKey,
        getId: issuerKey,
        onChange: (id, row) => { if (!isLockedRow(row)) setSelectedIssuerKey(id); },
      }}
      onActivate={(row) => {
        if (isLockedRow(row)) return openUpgrade();
        setSelectedIssuerKey(row.key);
        setSelectedTradeId(null);
        setDetailOpen(true);
      }}
      onRootKeyDown={handleIssuerKey}
      columns={issuerColumns}
      items={issuerRows}
      sortColumnId={issuerSort.columnId}
      sortDirection={issuerSort.direction}
      onHeaderClick={(columnId) => setIssuerSort((current) => (
        nextHeaderSort(current, columnId as IssuerColumnId, { resetTo: DEFAULT_ISSUER_SORT })
      ))}
      getItemKey={issuerKey}
      renderCell={renderIssuerRow}
      bodyAfter={lockedTableOverlay(lockedRowsOf(lockedIssuers).length, desktop, lockedText, openUpgrade, "cds-issuers-upgrade")}
      selectedTextOverridesCellColor
      emptyStateTitle={error ? cdsText("CDS activity unavailable.", language) : emptyMessage}
    />
  );
}
