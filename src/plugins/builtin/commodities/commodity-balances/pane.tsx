import { useCallback, useEffect, useMemo, useState } from "react";
import {
  buildSectionedRows,
  DataTableView,
  EMPTY_TABLE_CELL,
  isSectionedItemRow,
  PaneStatusBody,
  usePaneNoticeFooter,
  usePaneStatusFooter,
  usePaneTabs,
  type DataTableCell,
  type DataTableColumn,
  type SectionedRow,
} from "../../../../components";
import { type PaneFooterSegment } from "../../../../components/layout/pane/footer";
import { useUtcDay } from "../../../../react/auto-refresh";
import { useAppLanguage } from "../../../../i18n/react";
import { usePaneResource } from "../../shared/pane-resource";
import { usePaneInstance } from "../../../../state/app/context";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps } from "../../../../types/plugin";
import { Box, TextAttributes, useUiCapabilities } from "../../../../ui";
import { withCountryFlag, withFlagRoom } from "../../../../components/ui/country-flag";
import { markHiddenTableColumns, unitInHeader } from "../../../../components/ui/table-layout";
import { MISSING_VALUE } from "../../../../utils/format";
import { nextHeaderSort } from "../../../../utils/sort-values";
import { usePluginPaneState } from "../../../runtime";
import { fetchCommodityBalances } from "./client";
import { commodityBalancesHeadless } from "./headless";
import { reportFooterInfo } from "../../shared/source-footer";
import {
  BALANCE_SORT,
  PRICE_SORT,
  balanceAttributes,
  balancesByCrop,
  balanceValueColumn,
  formatBalanceValue,
  formatForecast,
  sortPriceRows,
  type BalanceColumnId,
  type BalanceRow,
  type CountryBalance,
  type PriceColumnId,
  type PriceForecast,
} from "./model";

const PANE_ID = "commodity-balances";
const EMPTY_ROWS: BalanceRow[] = [];
type BoardRow = SectionedRow<CountryBalance>;
const boardRowKey = (row: BoardRow) => row.key;
const cropHeader = (row: BoardRow) => row.kind === "section" ? { text: row.label } : null;
const EMPTY_PRICES: PriceForecast[] = [];

type BalanceColumn = DataTableColumn & { id: BalanceColumnId };
type PriceColumn = DataTableColumn & { id: PriceColumnId };

/** The header over a crop's countries names the crop and its unit; an export has them as columns. */
function balanceBoardColumns(attributes: readonly string[], flagged: boolean): BalanceColumn[] {
  const country: BalanceColumn = { id: "country", label: "Country", width: 16, align: "left", flexGrow: 1 };
  const shown: BalanceColumn[] = [
    withFlagRoom(country, flagged),
    ...attributes.map((attribute): BalanceColumn => ({ id: balanceValueColumn(attribute), label: attribute, width: Math.max(10, attribute.length), align: "right" })),
    { id: "year", label: "Year", width: 8, align: "left", omitWhenSame: true },
  ];
  return markHiddenTableColumns([
    { id: "crop", label: "Crop", width: 10, align: "left" }, ...shown, { id: "unit", label: "Unit", width: 20, align: "left" },
  ], shown);
}

const PRICE_COLUMNS: PriceColumn[] = [
  { id: "crop", label: "Crop", width: 12, align: "left", flexGrow: 1 },
  { id: "forecast", label: "Forecast", width: 10, align: "right" },
  { id: "unit", label: "Unit", width: 8, align: "left" },
  { id: "season", label: "Season", width: 8, align: "left", omitWhenSame: true },
];

const TABS = [
  { label: "Balances", value: "balances" },
  { label: "Prices", value: "prices" },
];

export function CommodityBalancesPane({ width, height, focused }: PaneProps) {
  const colors = useThemeColors();
  const request = useCallback(() => fetchCommodityBalances(), []);
  const { data, loading, error } = usePaneResource(request, { focused });
  const [tab, setTab] = usePluginPaneState("tab", "balances");
  const [balanceSort, setBalanceSort] = usePluginPaneState("balanceSort", BALANCE_SORT);
  const [priceSort, setPriceSort] = usePluginPaneState("priceSort", PRICE_SORT);
  const [balanceId, setBalanceId] = usePluginPaneState<string | null>("selectedBalance", null);
  const [priceId, setPriceId] = usePluginPaneState<string | null>("selectedPrice", null);
  const prices = data?.prices ?? EMPTY_PRICES;
  const activeTab = tab === "prices" ? "prices" : "balances";
  const balanceRows = useMemo<BoardRow[]>(
    () => buildSectionedRows(balancesByCrop(data?.rows ?? EMPTY_ROWS, balanceSort)
      .map(({ crop, unit, countries }) => ({ key: crop, label: `${crop} · ${unit}`, items: countries })), (row) => row.id),
    [balanceSort, data?.rows],
  );
  const countryRows = useMemo(() => balanceRows.filter(isSectionedItemRow), [balanceRows]);
  const priceRows = useMemo(() => sortPriceRows(prices, priceSort), [priceSort, prices]);
  // PSD coffee opens the board at coffee's first row, once per command: a later move is the reader's.
  const pane = usePaneInstance();
  const requestedCrop = pane?.params?.crop ?? null;
  const cropRequest = requestedCrop ? `${requestedCrop}|${pane?.params?.tabAt ?? ""}` : "";
  const [shownRequest, setShownRequest] = usePluginPaneState("cropRequest", "");
  // The row the request scrolls to the top, until the reader sorts or moves on.
  const [cropAnchor, setCropAnchor] = useState<{ id: string; version: number } | null>(null);
  const { strip, rows: tabRows } = usePaneTabs({
    tabs: TABS,
    activeValue: activeTab,
    onSelect: (value) => setTab(value),
    focused,
    compact: true,
    variant: "underline",
    queryBarWidth: width,
  });
  const utcDay = useUtcDay();
  const language = useAppLanguage();
  // Its source and the estimates' month, as `fn PSD` ends.
  const info = useMemo<PaneFooterSegment[]>(() => {
    if (!data) return [];
    const year = data.marketYear;
    return [
      ...reportFooterInfo(commodityBalancesHeadless, { sections: [], ...(data.month ? { metadata: { asOf: `${data.month}-01` } } : {}) }),
      ...(year ? [{ id: "year", parts: [{ text: year, tone: "muted" as const }] }] : []),
    ];
  }, [data, language, utcDay]);

  usePaneStatusFooter({
    registrationId: PANE_ID,
    loading,
    error: data ? error : null,
    stale: !!data?.stale,
    // Each balance behind its month says so by name below.
    staleNotice: data?.gaps[0],
    info,
  });
  usePaneNoticeFooter({ registrationId: `${PANE_ID}:notices`, focused, notices: data?.gaps ?? [] });

  const cropPending = !!cropRequest && cropRequest !== shownRequest;
  useEffect(() => {
    if (!cropPending || !data) return;
    setShownRequest(cropRequest);
    const first = countryRows.find((row) => row.item.crop === requestedCrop);
    if (!first) return;
    setTab("balances");
    setBalanceId(first.key);
    setCropAnchor((current) => ({ id: first.key, version: (current?.version ?? 0) + 1 }));
  }, [countryRows, cropPending, cropRequest, data, requestedCrop, setBalanceId, setShownRequest, setTab]);
  // The crop's header above its first country.
  const anchorIndex = cropAnchor ? balanceRows.findIndex((row) => row.key === cropAnchor.id) - 1 : -1;

  useEffect(() => {
    // The crop's row is chosen above; the first row would overwrite it in the same pass.
    if (cropPending || countryRows.length === 0) return;
    if (balanceId && countryRows.some((row) => row.key === balanceId)) return;
    setBalanceId(countryRows[0]!.key);
  }, [balanceId, countryRows, cropPending, setBalanceId]);

  useEffect(() => {
    if (priceRows.length === 0) return;
    if (priceId && priceRows.some((row) => row.id === priceId)) return;
    setPriceId(priceRows[0]!.id);
  }, [priceId, priceRows, setPriceId]);

  const onBalanceHeader = useCallback((columnId: string) => {
    setCropAnchor(null);
    setBalanceSort((current) => nextHeaderSort(current, columnId as BalanceColumnId, {
      firstDirection: columnId.startsWith("value:") ? "desc" : "asc",
      resetTo: BALANCE_SORT,
    }));
  }, [setBalanceSort]);
  const onPriceHeader = useCallback((columnId: string) => {
    setPriceSort((current) => nextHeaderSort(current, columnId as PriceColumnId, {
      firstDirection: columnId === "forecast" ? "desc" : "asc",
      resetTo: PRICE_SORT,
    }));
  }, [setPriceSort]);
  // The desktop and the web lead each country with its flag.
  const flagged = useUiCapabilities().nativePaneChrome === true;
  const balanceColumns = useMemo(() => balanceBoardColumns(balanceAttributes(data?.rows ?? EMPTY_ROWS), flagged), [data?.rows, flagged]);
  const priceColumns = useMemo(() => unitInHeader(PRICE_COLUMNS, priceRows.map((row) => row.unit), ["forecast"]), [priceRows]);
  const renderBalanceCell = useCallback((boardRow: BoardRow, column: BalanceColumn): DataTableCell => {
    if (!isSectionedItemRow(boardRow)) return EMPTY_TABLE_CELL;
    const row = boardRow.item;
    switch (column.id) {
      case "crop":
        return { text: row.crop, color: colors.textBright, attributes: TextAttributes.BOLD };
      case "country":
        return withCountryFlag({ text: row.country, color: colors.text }, row.country, flagged);
      default: {
        const value = row.values[column.id.slice("value:".length)];
        return value === undefined ? { text: MISSING_VALUE, color: colors.textMuted }
          : { text: formatBalanceValue(value), value, color: colors.text };
      }
      case "unit":
        return { text: row.unit, color: colors.textMuted };
      case "year":
        return { text: row.year, color: colors.textMuted };
    }
  }, [colors, flagged]);
  const renderPriceCell = useCallback((row: PriceForecast, column: PriceColumn): DataTableCell => {
    switch (column.id) {
      case "crop":
        return { text: row.crop, color: colors.textBright, attributes: TextAttributes.BOLD };
      case "forecast":
        return { text: formatForecast(row.forecast), value: row.forecast, color: colors.text };
      case "unit":
        return { text: row.unit, color: colors.textMuted };
      case "season":
        return { text: row.season, color: colors.textMuted };
    }
  }, [colors]);

  if (loading && !data) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        {strip}
        <PaneStatusBody loading align="center" />
      </Box>
    );
  }

  if (!data) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        {strip}
        <PaneStatusBody error={error} errorTitle="Crop balances unavailable." />
      </Box>
    );
  }

  const tableHeight = Math.max(1, height - tabRows);
  return (
    <Box flexDirection="column" width={width} height={height}>
      {strip}
      {activeTab === "prices" ? (
        <DataTableView<PriceForecast, PriceColumn>
          focused={focused}
          rootWidth={width}
          rootHeight={tableHeight}
          columns={priceColumns}
          items={priceRows}
          getItemKey={(row) => row.id}
          sortColumnId={priceSort.columnId}
          sortDirection={priceSort.direction}
          onHeaderClick={onPriceHeader}
          onSortChange={(columnId, direction) => setPriceSort({ columnId: columnId as PriceColumnId, direction })}
          selectedTextOverridesCellColor
          selection={{
            kind: "id",
            selectedId: priceId,
            getId: (row) => row.id,
            onChange: (id) => setPriceId(id),
          }}
          renderCell={renderPriceCell}
          emptyStateTitle="No price forecasts."
          resetScrollKey={activeTab}
        />
      ) : (
        <DataTableView<BoardRow, BalanceColumn>
          focused={focused}
          rootWidth={width}
          rootHeight={tableHeight}
          columns={balanceColumns}
          items={balanceRows}
          getItemKey={boardRowKey}
          isNavigable={isSectionedItemRow}
          renderSectionHeader={cropHeader}
          sortColumnId={balanceSort.columnId}
          sortDirection={balanceSort.direction}
          onHeaderClick={onBalanceHeader}
          onSortChange={(columnId, direction) => {
            setCropAnchor(null);
            setBalanceSort({ columnId: columnId as BalanceColumnId, direction });
          }}
          selectedTextOverridesCellColor
          selection={{
            kind: "id",
            selectedId: balanceId,
            getId: boardRowKey,
            onChange: (id) => {
              if (id !== cropAnchor?.id) setCropAnchor(null);
              setBalanceId(id);
            },
          }}
          scrollToIndex={anchorIndex >= 0 ? anchorIndex : undefined}
          scrollToIndexAlign={anchorIndex >= 0 ? "start" : "nearest"}
          scrollToIndexVersion={cropAnchor?.version ?? 0}
          renderCell={renderBalanceCell}
          emptyStateTitle="No crop balances."
          resetScrollKey={activeTab}
        />
      )}
    </Box>
  );
}
