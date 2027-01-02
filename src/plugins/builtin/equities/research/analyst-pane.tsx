import { useAppLanguage } from "../../../../i18n/react";
import { localizeScopedColumns, scopedTemplate } from "../../../../i18n/scoped-display";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Box, Text, TextAttributes, useUiCapabilities } from "../../../../ui";
import {
  chartTableChromeRows,
  ChartTableHeader,
  DataTableView,
  PaneStatusBody,
  scalarPoint,
  spanAxisFormatter,
  staticSeries,
  useChartTableSelection,
  useExternalLinkFooter,
  type ChartTableSelection,
  type DataTableCell,
  type DataTableKeyEvent,
  QueryBar,
  RangeTrack,
  SplitBar,
} from "../../../../components";
import type { ResolvedSeries } from "../../../../time-series/types";
import type { AnalystResearchData } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";
import { useTickerFinancials } from "../../../../market-data/hooks";
import { useLiveTickerFinancials } from "../../../../state/hooks/live-ticker-financials";
import { colors } from "../../../../theme/colors";
import { OverviewLink } from "../ticker-detail/overview/links";
import { keepUnfittedTableColumns } from "../../../../components/ui/table-layout";
import { dayCell } from "../../../../components/ui/day-cell";
import { displayWidth, MISSING_VALUE, formatPercent } from "../../../../utils/format";
import { nextHeaderSort } from "../../../../utils/sort-values";
import { useAssetData } from "../../../runtime";
import { handleRefreshKey, useClampSelectedIndex } from "../../../../components/data-table/table-pane";
import { SignInWall } from "../../../cloud-ui";
import { isCloudSessionRequired, useResearchCloudSession } from "../../shared/research-cloud-session";
import { useBoundTicker as useSymbolBinding, useTickerRequest } from "../../shared/ticker-request";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";
import { hasAnalystCoverage, loadAnalystResearch, noAnalystActionsText, noAnalystCoverageText } from "./client";
import { sentenceStart } from "../../../../components/ui/header-case";
import {
  DEFAULT_RATING_SORT,
  analystReferencePrice,
  analystText,
  analystTargetCurrency,
  analystTargetRange,
  formatAnalystPrice,
  formatPriceTarget,
  buildAnalystFooterInfo,
  buildMeanTargetHistory,
  buildRatingColumns,
  fitRatingColumns,
  RATING_COLUMN_DROP_ORDER,
  firstRatingSortDirection,
  formatRatingTarget,
  ratingReason,
  ratingReasonFooterWidth,
  ratingReasonSource,
  ratingSplit,
  ratingTargetDelta,
  sortRatingRows,
  targetUpside,
  type AnalystTargetHistoryPoint,
  type RatingColumn,
  type RatingColumnId,
  type RatingSortPreference,
} from "./analyst-model";

const MIN_CHART_POINTS = 3;

type RatingRow = AnalystResearchData["ratings"][number];

function ratingActionColor(action: string | undefined): string {
  const normalized = action?.toLowerCase() ?? "";
  if (normalized.includes("upgrade")) return colors.marketUp;
  if (normalized.includes("downgrade")) return colors.marketDown;
  return colors.textDim;
}

type ActionView = "all" | "rating" | "target";

function actionMatches(row: RatingRow, view: ActionView): boolean {
  if (view === "rating") return /^(upgrade|downgrade)$/i.test(row.action?.trim() ?? "");
  if (view === "target") return !!ratingTargetDelta(row);
  return true;
}

function actionColumns(rows: RatingRow[], currency: string | undefined, width: number, view: ActionView) {
  const compact = width < 86;
  const year = String(new Date().getFullYear());
  const shortDates = compact && rows.every((row) => !row.date || row.date.startsWith(year));
  const columns = buildRatingColumns(rows, currency)
    .filter((column) => view !== "rating" || !["target", "prior"].includes(column.id))
    .map((column): RatingColumn => {
      switch (column.id) {
        case "date": return shortDates ? { ...column, width: 7 } : column;
        case "firm": return compact
          ? { ...column, width: 17, flexGrow: 1, fitFloor: 10 }
          : column;
        case "current": return view === "rating"
          ? { ...column, label: "RATING CHANGE", width: 29, flexGrow: 1, fitFloor: 17 }
          : { ...column, width: Math.min(column.width, compact ? 12 : 13) };
        case "target": return {
          ...column, align: "right",
          // An outlying pair of prices with decimals shouldn't narrow every firm.
          width: compact ? Math.max(12, column.targetCurrentWidth ?? 0) : Math.max(8, column.width - 2),
        };
        default: return column;
      }
    });
  // Leave the room for the name and the new rating, retaining full export columns.
  const shown = columns.filter(({ id }) => id !== "prior" && (!compact || (id !== "action" && id !== "reason")));
  return keepUnfittedTableColumns(shown, columns);
}

const historyDate = (point: AnalystTargetHistoryPoint) => Date.parse(`${point.date}T00:00:00Z`);

interface AnalystQuoteBinding {
  symbol: string | null;
  ticker: TickerRecord | null;
}

/** The reported target and live upside are separate from the reconstructed mean by firm. */
function AnalystHeader({ data, history, series, currency, width, height, tableRows, tableChromeRows, binding, link, view, onChange }: {
  view: ActionView;
  onChange: (view: ActionView) => void;
  data: AnalystResearchData | null;
  history: readonly AnalystTargetHistoryPoint[];
  series: ResolvedSeries[];
  currency: string | undefined;
  width: number;
  height: number;
  tableRows: number;
  tableChromeRows: number;
  binding: AnalystQuoteBinding;
  link: ChartTableSelection;
}) {
  const financials = useTickerFinancials(binding.ticker ? binding.symbol : null, binding.ticker);
  const target = data?.priceTarget;
  const reference = analystReferencePrice(data, financials?.quote);
  const upside = targetUpside(target, reference.price);
  const [historyOpen, setHistoryOpen] = useState(false);
  const formatValue = useCallback(() => "", []);
  const formatAxisValue = useMemo(
    () => spanAxisFormatter((value, digits) => formatPriceTarget(Number(value.toFixed(digits)), currency), 2),
    [currency],
  );
  const split = ratingSplit(data);
  const range = analystTargetRange(target);
  const low = formatPriceTarget(range?.low, currency);
  const high = formatPriceTarget(range?.high, currency);
  const canChart = history.length >= MIN_CHART_POINTS;
  const cursorTime = link.cursorDate?.getTime();
  const shown = cursorTime == null ? history.at(-1)
    : history.findLast((point) => historyDate(point) <= cursorTime) ?? history[0];
  const referenceLabel = !reference.live ? "reference price" : reference.close ? "close" : "last";
  const firms = shown ? scopedTemplate("anr:", "{count} firms", { count: shown.firms }) : "";
  if (!hasAnalystCoverage(data)) return null;
  const compact = height < 14;
  return (
    <Box flexDirection="column" flexShrink={0}>
      {(target || split || canChart) && (
        <Box flexDirection="column" paddingX={1} style={{
          paddingBlock: compact ? "var(--gloom-space-xs)" : "var(--gloom-space-md)",
          gap: compact ? 0 : "var(--gloom-space-sm)",
        }}>
          {(target || canChart) && (
            <Box flexDirection="row" alignItems="center" justifyContent="space-between">
              <Text fg={colors.textDim}>{analystText(target ? "Consensus target" : "Price targets")}</Text>
              {canChart && <OverviewLink expanded={historyOpen} label={analystText("target history")} text={analystText("Target history")}
                onPress={() => setHistoryOpen((open) => !open)} />}
            </Box>
          )}
          {target && (
            <Box flexDirection="row" alignItems="baseline" flexWrap="wrap" gap={1}>
              <Text fg={colors.textBright} attributes={TextAttributes.BOLD} style={{ fontSize: "var(--gloom-type-title)", lineHeight: 1.2 }}>
                {formatAnalystPrice(target.average, currency)}
              </Text>
              {upside != null && <>
                <Text attributes={TextAttributes.BOLD} fg={upside === 0 ? colors.text : upside > 0 ? colors.marketUp : colors.marketDown}>
                  {formatPercent(upside)}
                </Text>
                <Text fg={colors.textDim}>
                  {scopedTemplate("anr:", "vs {price} {basis}", {
                    price: formatAnalystPrice(reference.price, currency), basis: analystText(referenceLabel),
                  })}
                </Text>
              </>}
            </Box>
          )}
          {range && (
            <Box flexDirection="row" alignItems="center" gap={1}>
              <Text fg={colors.textDim}>{low}</Text>
              <Box flexGrow={1} flexDirection="column" minWidth={0}>
                <RangeTrack position={range.position} markerColor={colors.borderFocused} outside fill
                  width={width - displayWidth(low) - displayWidth(high) - 4} />
              </Box>
              <Text fg={colors.textDim}>{high}</Text>
            </Box>
          )}
          {split && (
            <Box flexDirection="column" style={{ gap: "var(--gloom-space-xs)" }}>
              {split.period && <Text fg={colors.textDim}>{split.period}</Text>}
              <Box flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
                <Text fg={colors.text} attributes={TextAttributes.BOLD}>{split.buy} {analystText("Buy")}</Text>
                <Text fg={colors.text} attributes={TextAttributes.BOLD}>{split.hold} {analystText("Hold")}</Text>
                <Text fg={colors.text} attributes={TextAttributes.BOLD}>{split.sell} {analystText("Sell")}</Text>
              </Box>
              <SplitBar width={width - 2} parts={[
                { id: "buy", value: split.buy, color: colors.marketUp },
                { id: "hold", value: split.hold, color: colors.textMuted },
                { id: "sell", value: split.sell, color: colors.marketDown },
              ]} />
            </Box>
          )}
        </Box>
      )}
      {historyOpen && canChart && (
        <ChartTableHeader width={width} height={Math.max(1, height - 7)} tableRows={tableRows} tableChromeRows={tableChromeRows}
          chart={{
            series, formatValue, formatAxisValue, remoteKind: "analyst-mean-target", ...link,
            legendAccessory: <Text fg={colors.textMuted}>{firms}</Text>, legendAccessoryWidth: firms.length,
          }} />
      )}
      {!!data?.ratings.length && (
        <QueryBar width={width} view={{
          label: analystText("Actions"), start: true, value: view, onChange,
          options: [
            { label: analystText("All"), value: "all" },
            { label: analystText("Rating changes"), value: "rating" },
            { label: analystText("Target changes"), value: "target" },
          ],
        }} />
      )}
    </Box>
  );
}

/**
 * Stream the bound symbol and keep the status bar's price freshness current.
 * Rendered beside the table so a tick redraws the footer, not the ratings.
 * The selected action's reason, when coverage gave one, is a link there.
 */
function AnalystFooter({ data, loading, error, width, binding, focused, reason }: {
  data: AnalystResearchData | null;
  loading: boolean;
  error: string | null;
  width: number;
  binding: AnalystQuoteBinding;
  focused: boolean;
  reason: ReturnType<typeof ratingReason>;
}) {
  // The upside is a percentage; about one update a second is enough for it.
  const financials = useLiveTickerFinancials(binding.ticker ? binding.symbol : null, binding.ticker, {
    surface: "detail",
    visible: false,
    weight: 40,
  });
  const reference = analystReferencePrice(data, financials?.quote);
  const language = useAppLanguage();
  const info = useMemo(
    () => buildAnalystFooterInfo(data, { width: width - ratingReasonFooterWidth(reason), loading, error, reference }),
    [language, data, error, loading, reason, reference.close, reference.freshness, reference.live, reference.price, reference.sessionDate, reference.time?.time, width],
  );
  useExternalLinkFooter({
    registrationId: "analyst-research",
    focused,
    url: reason?.url,
    source: reason ? ratingReasonSource(reason) : null,
    info,
  });
  return null;
}

export function AnalystResearchView({ focused, width, height }: { focused: boolean; width: number; height: number }) {
  const dataProvider = useAssetData();
  const cloudSession = useResearchCloudSession();
  const { symbol, exchange, ticker } = useSymbolBinding();
  const binding = useMemo<AnalystQuoteBinding>(() => ({ symbol, ticker }), [symbol, ticker]);
  const [sortPreference, setSortPreference] = useState<RatingSortPreference>(DEFAULT_RATING_SORT);
  const loader = useCallback((nextSymbol: string, nextExchange: string, forceRefresh: boolean) => {
    if (!dataProvider) throw new Error("Analyst data unavailable");
    return loadAnalystResearch(
      dataProvider,
      nextSymbol,
      nextExchange,
      forceRefresh ? { cacheMode: "refresh" } : undefined,
    );
  }, [dataProvider, cloudSession.requestKey]);
  const { data, loading, error, reload } = useTickerRequest<AnalystResearchData>(loader, symbol, exchange, ["analyst-research", cloudSession.requestKey]);
  const authWall = !data && isCloudSessionRequired(error);
  // A listing no analyst covers loads as research with nothing in it: the body says so, the footer has nothing to add.
  const noCoverage = !!data && !hasAnalystCoverage(data);
  // A failure with nothing loaded is the body's to say; one behind data on screen (a refresh), the footer's.
  const failedEmpty = !!symbol && !data && !loading && !!error && !authWall;
  const language = useAppLanguage();
  const [view, setView] = useState<ActionView>("all");
  const rows = useMemo(() => sortRatingRows(
    (data?.ratings ?? []).filter((row) => actionMatches(row, view)), sortPreference,
  ), [data?.ratings, sortPreference, view]);
  const ratingCurrency = analystTargetCurrency(data);
  // The terminal draws every column and scrolls to the ones past its edge, so it has no fit to make room for.
  const { nativePaneChrome } = useUiCapabilities();
  const columns = useMemo(() => {
    const set = localizeScopedColumns("anr:", actionColumns(rows, ratingCurrency, width, view), language);
    return nativePaneChrome ? fitRatingColumns(set, width) : set;
  }, [language, rows, nativePaneChrome, ratingCurrency, width, view]);
  const [selectedIdx, setSelectedIdx] = useState(0);
  useEffect(() => { setSelectedIdx(0); }, [symbol, exchange]);
  const changeView = useCallback((next: ActionView) => {
    setView(next);
    setSelectedIdx(0);
    if (next === "rating" && (sortPreference.columnId === "target" || sortPreference.columnId === "prior")) {
      setSortPreference(DEFAULT_RATING_SORT);
    }
  }, [sortPreference.columnId]);
  useClampSelectedIndex(rows.length, selectedIdx, setSelectedIdx);

  const targetHistory = useMemo(() => buildMeanTargetHistory(data?.ratings ?? []), [data?.ratings]);
  const firstTarget = targetHistory[0]?.average;
  const lastTarget = targetHistory.at(-1)?.average;
  // Read the line the way the table reads a raise or a cut.
  const targetColor = firstTarget == null || lastTarget == null || lastTarget === firstTarget ? colors.textBright
    : lastTarget > firstTarget ? colors.marketUp : colors.marketDown;
  const series = useMemo(() => [staticSeries(
    targetHistory.map((point) => scalarPoint(new Date(historyDate(point)), point.average)),
    { id: "mean-target", label: analystText("Mean of latest targets · 12M"), color: targetColor, style: "step", calendarSpaced: true },
  )], [targetHistory, targetColor, language]);
  // Each action sits on the line at its date; one before the line starts has no point.
  const ratingIds = useMemo(() => new Map((data?.ratings ?? []).map((row, index) => [row, String(index)])), [data?.ratings]);
  const ratingId = useCallback((row: RatingRow) => ratingIds.get(row) ?? "", [ratingIds]);
  const lineStart = targetHistory[0] ? historyDate(targetHistory[0]) : null;
  const ratingDate = useCallback((row: RatingRow) => {
    const time = Date.parse(`${row.date}T00:00:00Z`);
    return lineStart != null && Number.isFinite(time) && time >= lineStart ? new Date(time) : null;
  }, [lineStart]);
  const link = useChartTableSelection({
    rows, getId: ratingId, getDate: ratingDate,
    selectedId: rows[selectedIdx] ? ratingId(rows[selectedIdx]!) : null,
    onSelect: (id) => setSelectedIdx(Math.max(0, rows.findIndex((row) => ratingId(row) === id))),
    focused,
  });
  // The header row, plus the scrollbar row once the columns overflow the pane.
  const tableChromeRows = chartTableChromeRows(columns, width);

  const renderCell = useCallback((
    row: RatingRow,
    column: RatingColumn,
    index: number,
    rowState: { selected: boolean },
  ): DataTableCell => {
    switch (column.id) {
      case "date": {
        const day = dayCell(row.date);
        const repeated = !!row.date && rows[index - 1]?.date === row.date && !rowState.selected;
        const text = repeated ? "" : column.width < 11 ? dayCell(row.date, "no-year").text : day.text;
        return { ...day, text, reportText: day.text, mayBeBlank: repeated, color: colors.textDim };
      }
      case "firm":
        return { text: row.firm, color: colors.textBright, attributes: TextAttributes.BOLD };
      case "action":
        return { text: row.action ?? MISSING_VALUE, color: ratingActionColor(row.action) };
      case "current": {
        if (view !== "rating") return { text: row.current ?? MISSING_VALUE, color: colors.text };
        const before = row.prior ? row.prior + " → " : "";
        const after = row.current || row.action || MISSING_VALUE;
        return {
          text: before + after,
          content: <Box flexDirection="row" width="100%">
            {before && <Text fg={colors.textMuted} flexShrink={1} truncate style={{ minWidth: 0 }}>{row.prior}</Text>}
            {before && <Text fg={colors.textMuted}> → </Text>}
            <Text fg={ratingActionColor(row.action)} flexShrink={0} attributes={TextAttributes.BOLD}>{after}</Text>
          </Box>,
        };
      }
      case "target": {
        const delta = ratingTargetDelta(row);
        const text = formatRatingTarget(row, ratingCurrency).trim();
        if (text === MISSING_VALUE) return { text, color: colors.textDim };
        const current = formatPriceTarget(row.currentPriceTarget ?? row.priorPriceTarget, ratingCurrency);
        const color = !delta ? colors.textBright : delta > 0 ? colors.marketUp : colors.marketDown;
        return {
          text, color, attributes: TextAttributes.BOLD,
          content: <Box flexDirection="row" width="100%" justifyContent="flex-end">
            {!!delta && displayWidth(text) <= column.width && (
              <Text fg={colors.textMuted}>{formatPriceTarget(row.priorPriceTarget, ratingCurrency)} → </Text>
            )}
            <Text fg={color} attributes={TextAttributes.BOLD}>{current}</Text>
          </Box>,
        };
      }
      case "prior":
        return { text: row.prior ?? MISSING_VALUE, color: colors.textDim };
      case "reason":
        // Leave the cell blank where coverage gave no reason.
        return { text: sentenceStart(ratingReason(row)?.text ?? ""), color: colors.textDim };
    }
  }, [ratingCurrency, rows, view]);

  const handleKeyDown = useCallback((event: DataTableKeyEvent) => {
    return handleRefreshKey(event, reload, { stopPropagation: true });
  }, [reload]);
  const handleHeaderClick = useCallback((columnId: string) => {
    setSortPreference((current) => nextHeaderSort(current, columnId as RatingColumnId, {
      firstDirection: firstRatingSortDirection,
    }));
  }, []);

  const selectedRow = rows.length > 0 ? rows[selectedIdx] : undefined;
  const filteredEmpty = !!data?.ratings.length && !rows.length;
  const actionsEmptyTitle = filteredEmpty
    ? analystText(view === "rating" ? "No rating changes" : "No target changes")
    : loading ? analystText("Loading analyst data...") : error ?? (data && symbol ? noAnalystActionsText(symbol, exchange) : analystText("No analyst data"));
  // Consensus target and ratings rendered while the lower actions table is empty (e.g. non-North-American listings).
  const hasCoverageWithoutActions = !!symbol && !authWall && !loading && !error && !noCoverage && hasAnalystCoverage(data) && !data?.ratings.length;
  const confirmedNoCoverage = !!symbol && !authWall && !loading && !error && noCoverage;
  const emptyAnswerText = confirmedNoCoverage
    ? noAnalystCoverageText(symbol ?? data?.symbol ?? "")
    : hasCoverageWithoutActions ? actionsEmptyTitle : null;
  useRemoteUiNode(emptyAnswerText
    ? { role: "report-empty-answer", label: confirmedNoCoverage ? "Analyst research" : "Analyst actions", getMetadata: () => ({ text: emptyAnswerText }) }
    : null);
  useRemoteUiNode(confirmedNoCoverage
    ? { role: "pane-empty-result", label: "Analyst research" }
    : null);
  if (!symbol) return <PaneStatusBody empty emptyTitle="Select a ticker." />;
  const footer = (
    <AnalystFooter
      data={authWall || noCoverage ? null : data}
      loading={loading}
      error={authWall || failedEmpty ? null : error}
      width={width}
      binding={binding}
      focused={focused}
      reason={authWall || !selectedRow ? null : ratingReason(selectedRow)}
    />
  );

  if (authWall) {
    return (
      <>
        {footer}
        <SignInWall placement="analyst-signin" action="view analyst research" needsVerification={cloudSession.needsVerification} />
      </>
    );
  }

  return (
    <>
      {footer}
      <DataTableView<RatingRow, RatingColumn>
        focused={focused}
        selection={{
          kind: "index",
          selectedIndex: rows.length > 0 ? selectedIdx : -1,
          onChange: (index) => setSelectedIdx(index),
        }}
        rootWidth={width}
        rootHeight={height}
        rootBefore={(
          <AnalystHeader
            view={view}
            onChange={changeView}
            data={data}
            history={targetHistory}
            series={series}
            currency={ratingCurrency}
            width={width}
            height={height}
            tableRows={rows.length}
            tableChromeRows={tableChromeRows}
            binding={binding}
            link={link}
          />
        )}
        onRootKeyDown={handleKeyDown}
        columns={columns}
        columnDropOrder={RATING_COLUMN_DROP_ORDER}
        items={rows}
        sortColumnId={sortPreference.columnId}
        sortDirection={sortPreference.direction}
        onHeaderClick={handleHeaderClick}
        getItemKey={(row, index) => `${row.date}:${row.firm}:${index}`}
        renderCell={renderCell}
        selectedTextOverridesCellColor
        status={noCoverage ? { empty: true, emptyTitle: noAnalystCoverageText(symbol ?? data?.symbol ?? "") }
          : failedEmpty && error ? { error, subject: "Analyst research" } : undefined}
        emptyStateTitle={actionsEmptyTitle}
      />
    </>
  );
}
