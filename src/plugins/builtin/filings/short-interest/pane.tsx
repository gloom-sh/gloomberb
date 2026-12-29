import { useCallback, useEffect, useMemo, useState } from "react";
import {
  chartTableChromeRows,
  ChartTableHeader,
  DataTableView,
  EmptyState,
  PaneStatusBody,
  scalarPoint,
  staticSeries,
  unavailableText,
  useChartTableSelection,
  usePaneFooter,
  type DataTableCell,
} from "../../../../components";
import { createDataTableCsv } from "../../../../components/data-table/export";
import { loadingErrorFooterInfo, usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { dropColumnsToFit } from "../../../../components/ui/table-layout";
import { useAsyncResource } from "../../../../react/async-resource";
import { useCloudDisplayScope } from "../../../../api-client/plan-access";
import { colors } from "../../../../theme/colors";
import { dayCell } from "../../../../components/ui/day-cell";
import { Box, TextAttributes } from "../../../../ui";
import { isKnownNonUsEquityTicker } from "../../../../utils/sec";
import { nextHeaderSort } from "../../../../utils/sort-values";
import { usePluginPaneState } from "../../../runtime";
import {
  DEFAULT_SORT,
  buildColumns,
  buildRows,
  formatMaybeCompact,
  formatSharesAxis,
  shortInterestFigures,
  sortRows,
  type ShortInterestColumn,
  type ShortInterestColumnId,
  type ShortInterestRow,
  type SortPreference,
} from "./model";
import { shortInterestPublicationSegments } from "./schedule";
import type { ShortInterestRecord } from "./types";
import { loadShortInterestWithFloat } from "./watch-client";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { t } from "../../../../i18n";

const EMPTY_RECORDS: ShortInterestRecord[] = [];
/**
 * A narrow pane gives up the float's date before it scrolls: the figures above
 * the chart date the newest settlement's float, and exports keep the column.
 */
const DROP_ORDER = ["floatAsOf"] as const;
const rowKey = (row: ShortInterestRow) => row.key;
const rowDate = (row: ShortInterestRow) => row.record.settlementDate;

function ShortInterestView({ width, height, focused }: { width: number; height: number; focused: boolean }) {
  const { ticker } = usePaneTickerIdentity();
  const symbol = ticker?.metadata.ticker ?? null;

  const skipNonUs = isKnownNonUsEquityTicker(ticker);
  const request = useCallback(() => loadShortInterestWithFloat(symbol!), [symbol]);
  const scope = useCloudDisplayScope();
  const resource = useAsyncResource(scope && symbol && !skipNonUs ? request : null, {
    clearOnError: true,
    savedCopy: scope ? { key: ["short-interest", scope, symbol, ticker?.metadata.exchange] } : null,
  });
  const { error, updatedAt, reload: refresh } = resource;
  const records = resource.data?.records ?? EMPTY_RECORDS;
  const latestSettlements = resource.data?.source === "gloom" && records.length > 0;
  const cloudSessionRequired = latestSettlements && resource.data?.cloudSessionRequired === true;
  const status = skipNonUs ? "loaded" : resource.status;
  const [sortPreference, setSortPreference] = usePluginPaneState<SortPreference>(
    "short-interest:sort",
    DEFAULT_SORT,
  );
  // Null follows the newest settlement, including after a reload.
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  useEffect(() => { if (updatedAt !== null) setSelectedKey(null); }, [updatedAt]);

  const rows = useMemo(() => buildRows(records), [records]);
  const sortedRows = useMemo(() => sortRows(rows, sortPreference), [rows, sortPreference]);
  const allColumns = useMemo(() => buildColumns(records), [records]);
  const columns = useMemo(() => dropColumnsToFit(allColumns, width - 1, DROP_ORDER), [allColumns, width]);
  // The header row, plus the scrollbar row once the columns overflow the pane.
  const tableChromeRows = chartTableChromeRows(columns, width);
  const effectiveKey = sortedRows.some((row) => row.key === selectedKey) ? selectedKey : sortedRows[0]?.key ?? null;
  const figures = useMemo(() => shortInterestFigures(records), [records]);
  // The legend reads the same as the SHARES SHORT column.
  const series = useMemo(() => [staticSeries(
    [...records]
      .sort((left, right) => left.settlementDate.getTime() - right.settlementDate.getTime())
      .map((record) => scalarPoint(record.settlementDate, record.sharesShort)),
    { id: "shares-short", label: "Shares short", color: colors.borderFocused, calendarSpaced: true },
  )], [records]);
  const link = useChartTableSelection({
    rows: sortedRows, getId: rowKey, getDate: rowDate, selectedId: effectiveKey, onSelect: setSelectedKey, focused,
  });

  const handleHeaderClick = useCallback((columnId: string) => {
    setSortPreference((current) => nextHeaderSort(current, columnId as ShortInterestColumnId, { firstDirection: "desc" }));
  }, [setSortPreference]);

  usePaneRefreshKey(refresh, { focused });

  const renderCell = useCallback((
    row: ShortInterestRow,
    column: ShortInterestColumn,
  ): DataTableCell => {
    switch (column.id) {
      case "settlementDate":
        return { ...dayCell(row.settlementDate), color: colors.textDim };
      case "publishedDate":
        return { ...dayCell(row.publishedDate), color: colors.textDim };
      case "sharesShort":
        return { text: row.sharesShort, color: colors.textBright, attributes: TextAttributes.BOLD };
      case "shortRatio":
        return { text: row.shortRatio, color: colors.text };
      case "averageDailyVolume":
        return { text: row.averageDailyVolume, color: colors.textDim };
      case "shortPercentFloat":
        return { text: row.shortPercentFloat, color: colors.text };
      case "floatAsOf":
        return { ...dayCell(row.floatAsOf), color: colors.textDim };
    }
  }, []);

  // When the newest settlement shown was published and the next is due, as `fn SI` dates it.
  const latestSettlement = useMemo(() => rows.map((row) => row.settlementDate).sort().at(-1) ?? null, [rows]);
  usePaneFooter("short-interest", () => ({
    info: [
      ...loadingErrorFooterInfo(status === "loading", status === "error" ? error?.slice(0, 60) : null),
      ...shortInterestPublicationSegments(latestSettlement),
      ...(latestSettlements ? [{
        id: "source",
        ...(cloudSessionRequired ? { inWords: "plan" as const } : { notice: t("Only the latest 2 settlements are available."), standing: true }),
        parts: [{
          text: cloudSessionRequired ? "latest 2 settlements, sign in for history" : "latest 2 settlements",
          tone: "warning" as const,
        }],
      }] : []),
    ],
  }), [cloudSessionRequired, error, status, latestSettlements, latestSettlement]);

  if (!ticker || !symbol) {
    return <EmptyState title="No ticker selected." message="Select a ticker to view short interest." />;
  }

  const noRecords = records.length === 0;
  return (
    <PaneStatusBody
      loading={noRecords && (status === "idle" || status === "loading")}
      error={noRecords && status === "error" ? error : null}
      empty={noRecords && status === "loaded"}
      subject="short interest"
      errorTitle={unavailableText("Short interest")}
      emptyTitle={skipNonUs ? "US equities only" : "No short interest data"}
      emptyMessage={skipNonUs ? "Short interest data is available for US equities." : `No short interest found for ${symbol}.`}
    >
      <Box flexDirection="column" width={width} height={height}>
        <DataTableView<ShortInterestRow, ShortInterestColumn>
          focused={focused}
          selection={{ kind: "id", selectedId: effectiveKey, getId: rowKey, onChange: (id) => setSelectedKey(id) }}
          rootWidth={width}
          rootHeight={height}
          rootBefore={<ChartTableHeader width={width} height={height} tableRows={sortedRows.length} tableChromeRows={tableChromeRows}
            // Two settlements (the signed-out fallback) are a line between numbers the
            // figures and rows already give, so the chart waits for a real history.
            figures={figures} chart={records.length >= 3 ? {
            series, formatValue: formatMaybeCompact, formatAxisValue: formatSharesAxis, remoteKind: "short-interest-history", ...link,
          } : null} />}
          columns={columns}
          freezeFirstColumn
          items={sortedRows}
          sortColumnId={sortPreference.columnId}
          sortDirection={sortPreference.direction}
          onHeaderClick={handleHeaderClick}
          getItemKey={rowKey}
          renderCell={renderCell}
          exportCsv={() => createDataTableCsv({ columns: allColumns, items: sortedRows, renderCell })}
          selectedTextOverridesCellColor
          emptyStateTitle="No data"
        />
      </Box>
    </PaneStatusBody>
  );
}

export { ShortInterestView };
