import { MISSING_VALUE } from "../../../../utils/format";
import { itemNavigationStep, navigationKeyLabel, useKeybindings } from "../../../../app/keybindings";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DataTableView,
  PaneStatusBody, usePaneMenuItems, usePaneTabs, usePaneStatusFooter,
  type DataTableCell,
  type DataTableKeyEvent
} from "../../../../components";
import { handleRefreshKey } from "../../../../components/data-table/table-pane";
import { usePinnedList } from "../../../../components/use-pinned-moment";
import { useAsyncResource } from "../../../../react/async-resource";
import { useShortcut } from "../../../../react/input";
import { colors } from "../../../../theme/colors";
import { TICKER_RESEARCH_PANE_ID } from "../../../../types/config";
import type { PaneProps } from "../../../../types/plugin";
import { Box, TextAttributes } from "../../../../ui";
import { isPlainKey } from "../../../../utils/keyboard";
import { cycleSortPreference } from "../../../../utils/sort-values";
import { useConnectionHealth, usePluginPaneState, usePluginTickerActions } from "../../../runtime";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { usePaneSettingValue } from "../../../../public/react";
import { tcStrictInLanguage } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { acquireMarketHaltsHealth, fetchMarketHalts } from "./client";
import {
  DEFAULT_HALT_SORT,
  HALT_FILTERS,
  HALT_SORT_COLUMN_IDS,
  MARKET_HALTS_PANE_ID,
  buildHaltColumns,
  filterHalts,
  etIsoDate,
  formatEtDate,
  formatEtResumption,
  formatEtTime,
  formatHaltAge,
  formatHaltDuration,
  haltStatusColor,
  haltsEmptyTitle,
  haltStatusLabel,
  nextHaltFilter,
  nextHaltSort,
  resolveHaltStatus,
  sortHalts,
  type HaltColumn,
  type HaltFilter,
  type HaltRecord,
  type HaltSortPreference,
} from "./model";

const haltId = (row: HaltRecord) => row.id;
const haltMoment = (row: HaltRecord) => row.haltedAt;

/** Halted rows flip to resumed on the clock alone, so the pane re-reads it. */
const EMPTY_RECORDS: HaltRecord[] = [];
const STATUS_TICK_MS = 15_000;
const HALT_REFRESH_MS = 60_000;
const HALT_FILTER_TABS = HALT_FILTERS.map((entry) => ({ label: entry.label, value: entry.value as string }));

export function MarketHaltsPane({ focused, width, height }: PaneProps) {
  const language = useAppLanguage();
  const { pinTicker } = usePluginTickerActions();
  const connectionHealth = useConnectionHealth();
  const request = useCallback(() => fetchMarketHalts(connectionHealth), [connectionHealth]);
  const { data, status, error, updatedAt: fetchedAt, load } = useAsyncResource(request, { savedCopy: { key: ["market-halts"] } });
  const records = data ?? EMPTY_RECORDS;
  const [initialTab] = usePaneSettingValue("initialTab", "all");
  const [filter, setFilter] = usePluginPaneState<HaltFilter>("filter",
    HALT_FILTERS.find(({ value }) => value === initialTab)?.value ?? "all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sortPreference, setSortPreference] = useState<HaltSortPreference>(DEFAULT_HALT_SORT);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => acquireMarketHaltsHealth(connectionHealth), [connectionHealth]);
  useEffect(() => { setNow(Date.now()); }, [fetchedAt]);
  // Halts start and lift within minutes; the app-wide interval (30 min by default) would show a halt long after it ended.
  useAutoRefresh(fetchedAt, load, { intervalMs: HALT_REFRESH_MS });

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), STATUS_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const rows = useMemo(
    () => sortHalts(filterHalts(records, filter, now), sortPreference, now),
    [filter, now, records, sortPreference],
  );

  // A crosshair pinned in the tab picks the newest halt by then and mutes the later ones.
  const { pinnedRow, isAfterPin } = usePinnedList<HaltRecord>("market-halts:pin", {
    rows, getId: haltId, moment: haltMoment, selectedId, select: setSelectedId,
  });

  useEffect(() => {
    if (selectedId && rows.some((row) => row.id === selectedId)) return;
    setSelectedId((pinnedRow ?? rows[0])?.id ?? null);
  }, [pinnedRow, rows, selectedId]);

  const refresh = useCallback(() => load(), [load]);
  const selectFilter = useCallback((value: string) => setFilter(value as HaltFilter), [setFilter]);
  const cycleFilter = useCallback(() => setFilter((current) => nextHaltFilter(current)), [setFilter]);
  const columns = useMemo(() => buildHaltColumns(width), [width]);
  // A narrow pane drops columns; the sort keys only step through the ones on screen.
  const sortColumnIds = useMemo(
    () => HALT_SORT_COLUMN_IDS.filter((id) => columns.some((column) => column.id === id)),
    [columns],
  );
  const cycleSort = useCallback((step: 1 | -1) => {
    setSortPreference((current) => cycleSortPreference(sortColumnIds, current, step));
  }, [sortColumnIds]);
  const handleHeaderClick = useCallback((columnId: string) => {
    setSortPreference((current) => nextHaltSort(current, columnId));
  }, []);
  const openTicker = useCallback((record: HaltRecord) => {
    pinTicker(record.symbol, { floating: true, paneType: TICKER_RESEARCH_PANE_ID });
  }, [pinTicker]);

  const bindings = useKeybindings();
  const handlePaneKey = useCallback((event: DataTableKeyEvent): boolean => {
    if (handleRefreshKey(event, refresh, { stopPropagation: true })) return true;
    if (isPlainKey(event, "f")) {
      event.preventDefault?.();
      event.stopPropagation?.();
      cycleFilter();
      return true;
    }
    const step = itemNavigationStep(bindings, event);
    if (step) {
      event.preventDefault?.();
      event.stopPropagation?.();
      cycleSort(step);
      return true;
    }
    return false;
  }, [bindings, cycleFilter, cycleSort, refresh]);

  usePaneMenuItems("market-halts:sort-keys", () => [
    { id: "sort-previous", label: tcStrictInLanguage(language, "market-halts:", "Previous Sort Column"), accelerator: navigationKeyLabel(bindings, "prev-item"), onSelect: () => cycleSort(-1) },
    { id: "sort-next", label: tcStrictInLanguage(language, "market-halts:", "Next Sort Column"), accelerator: navigationKeyLabel(bindings, "next-item"), onSelect: () => cycleSort(1) },
  ], [bindings, cycleSort, language]);

  useShortcut((event) => {
    if (event.targetEditable || event.defaultPrevented || event.propagationStopped) return;
    handlePaneKey(event as DataTableKeyEvent);
  }, { enabled: focused });

  // The only partition of this pane: the desktop draws it in the title bar and
  // the body starts with the table instead of spending a row on the strip.
  const { strip: tabs, rows: tabRows } = usePaneTabs({
    tabs: HALT_FILTER_TABS,
    activeValue: filter,
    onSelect: selectFilter,
    focused,
    keyboardNavigation: false,
    viewNavigation: "Halt Filter",
    compact: true,
    variant: "bare",
  });

  usePaneStatusFooter({
    registrationId: MARKET_HALTS_PANE_ID,
    loading: status === "loading",
    error,
    hints: [{ id: "filter", key: "f", label: "ilter", onPress: cycleFilter }],
  });

  const renderCell = useCallback((
    row: HaltRecord,
    column: HaltColumn,
    _index: number,
    rowState: { selected: boolean },
  ): DataTableCell => {
    const selectedColor = rowState.selected ? colors.selectedText : undefined;
    switch (column.id) {
      case "symbol":
        return {
          text: row.symbol,
          listing: row.symbol,
          color: selectedColor ?? colors.textBright,
          attributes: TextAttributes.BOLD,
        };
      case "market":
        return { text: row.market, color: selectedColor ?? colors.textDim };
      case "company":
        return { text: row.company, color: selectedColor ?? colors.text };
      case "code":
        return { text: row.reasonCode || MISSING_VALUE, color: selectedColor ?? colors.textDim };
      case "reason":
        return { text: row.reason, color: selectedColor ?? colors.text };
      case "date":
        return { text: formatEtDate(row.haltedAt), value: etIsoDate(row.haltedAt), color: selectedColor ?? colors.textMuted };
      case "age":
        return { text: formatHaltAge(row, now), color: selectedColor ?? colors.textMuted };
      case "halted":
        return { text: formatEtTime(row.haltedAt), color: selectedColor ?? colors.textMuted };
      case "quote":
        return {
          text: formatEtResumption(row.quoteResumeAt, row.haltedAt),
          color: selectedColor ?? colors.textDim,
        };
      case "trade":
        return {
          text: formatEtResumption(row.tradeResumeAt, row.haltedAt),
          color: selectedColor ?? colors.textDim,
        };
      case "duration":
        return { text: formatHaltDuration(row, now), color: selectedColor ?? colors.textMuted };
      case "status": {
        const rowStatus = resolveHaltStatus(row, now);
        return {
          text: haltStatusLabel(rowStatus),
          color: selectedColor ?? haltStatusColor(rowStatus),
          attributes: rowStatus === "resumed" ? 0 : TextAttributes.BOLD,
        };
      }
    }
  }, [now]);

  if (status === "loading" && records.length === 0) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        {tabs}
        <PaneStatusBody loading align="center" loadingLabel="Loading trading halts..." />
      </Box>
    );
  }

  if (status === "error" && records.length === 0) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        {tabs}
        <PaneStatusBody error={error} errorTitle="Trading halts unavailable." />
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={width} height={height}>
      {tabs}
      <DataTableView<HaltRecord, HaltColumn>
        focused={focused}
        rootWidth={width}
        rootHeight={Math.max(1, height - tabRows)}
        selection={{
          kind: "id",
          selectedId,
          getId: (row) => row.id,
          onChange: (id) => setSelectedId(id),
        }}
        onRootKeyDown={handlePaneKey}
        columns={columns}
        items={rows}
        sortColumnId={sortPreference.columnId}
        sortDirection={sortPreference.direction}
        onHeaderClick={handleHeaderClick}
        getItemKey={(row) => row.id}
        onActivate={openTicker}
        renderCell={renderCell}
        isRowMuted={isAfterPin}
        emptyStateTitle={haltsEmptyTitle(filter)}
      />
    </Box>
  );
}
