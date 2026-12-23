import { tf } from "../../../../i18n";
import { sgxVolumeColumns, sgxVolumeEmpty } from "../short-volume/sgx";
import { jpxColumns, jpxEmpty } from "./jpx";
import { useCallback, useMemo, useState } from "react";
import { apiClient } from "../../../../api-client";
import { ChartTableHeader, DataTableView, PaneStatusBody, useChartTableSelection, usePaneStatusLinkFooter, type ChartTableChart } from "../../../../components";
import { usePaneResource } from "../../shared/pane-resource";
import { useThemeColors } from "../../../../theme/theme-context";
import type { PaneProps } from "../../../../types/plugin";
import { isAccessDenied } from "../../../../api-client/errors";
import { SignInWall } from "../../../cloud-ui";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { sfcColumns, sfcEmpty, sfcValue } from "./sfc";
import { balanceColumns, balanceEmpty, readExchangeBalances } from "./exchange-balances";
import { exchangeAxisValue, exchangeChartSeries, exchangeChartValue, exchangeRowDate, type ExchangeReportRow, type ExchangeReportVenue } from "./exchange-chart";

const NO_ROWS: ExchangeReportRow[] = [];
const rowKey = (row: ExchangeReportRow) => row.line == null ? row.day : row.day + ":" + row.line;

async function loadReport(symbol: string, venue: ExchangeReportVenue) {
  if (venue === "SGX") {
    const data = await apiClient.getSgxShortSales(symbol);
    return { rows: data.points.map(row => ({ ...row })), empty: sgxVolumeEmpty(data), page: "https://www.sgx.com/securities/trading", source: "Singapore Exchange" };
  }
  if (venue === "JPX") {
    const data = await apiClient.getJpxShortPositions(symbol);
    return { rows: data.points.map(row => ({ ...row })), empty: jpxEmpty(data), page: data.page, source: data.source };
  }
  if (venue === "HKEX") {
    const data = await apiClient.getSfcShortPositions(symbol);
    return { rows: data.points.map(row => ({ ...row })), empty: sfcEmpty(data), page: data.page, source: data.source };
  }
  const data = await readExchangeBalances(apiClient, symbol, venue);
  return { rows: data.points.map(row => ({ ...row })), empty: balanceEmpty(data), page: undefined, source: venue };
}

export function ExchangePositionsPane({ symbol, venue, focused, width, height }: Pick<PaneProps, "focused" | "width" | "height"> & {symbol: string; venue: ExchangeReportVenue}) {
  const colors = useThemeColors();
  const session = useResearchCloudSession();
  const read = useCallback(() => loadReport(symbol, venue), [symbol, venue, session.requestKey]);
  const resource = usePaneResource(read, { focused, autoRefresh: false, clearOnError: isAccessDenied });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const data = resource.data;
  const rows: ExchangeReportRow[] = data?.rows ?? NO_ROWS;
  const current = rows.find(row => rowKey(row) === selectedId) ?? rows[0];
  const hk = venue === "HKEX";
  const columns = useMemo(() => (hk ? sfcColumns : venue === "SGX" ? sgxVolumeColumns : venue === "JPX" ? jpxColumns : balanceColumns(venue)).map(column => ({
    id: column.key, label: column.header, width: column.width, align: "align" in column ? column.align : "left" as const,
  })), [hk, venue]);
  // The venue's reported position (SGX: the day's sales) over the rows behind it: one selection across both.
  const series = useMemo(() => exchangeChartSeries(venue, rows, { accent: colors.borderFocused, text: colors.textDim }), [colors.textDim, colors.borderFocused, rows, venue]);
  const rowDate = useCallback((row: ExchangeReportRow) => exchangeRowDate(venue, row), [venue]);
  const link = useChartTableSelection({
    rows, getId: rowKey, getDate: rowDate, selectedId: current ? rowKey(current) : null, onSelect: setSelectedId, focused, enabled: series.length > 0,
  });
  const chart = useMemo<ChartTableChart | null>(() => series.length ? {
    series, formatValue: exchangeChartValue, formatAxisValue: exchangeAxisValue, remoteKind: "exchange-short-history", ...link,
  } : null, [link, series]);
  usePaneStatusLinkFooter({ registrationId: "exchange-short-positions", focused, loading: resource.loading, error: resource.error,
    label: hk ? "weekly report" : "daily report", source: data?.source, url: current?.sourceUrl ?? data?.page, showOpenHint: !!(current || data?.page) });
  if (!data && resource.error && /\bsign-in\b/i.test(resource.error)) {
    return <SignInWall placement="exchange-short-signin" action={tf("view {venue} short sale reports", { venue })} needsVerification={session.needsVerification} />;
  }
  return <PaneStatusBody loading={resource.loading && !data} error={data ? null : resource.error} subject={venue === "SGX" ? "SGX executed short sales" : hk ? "SFC reportable short positions" : venue === "JPX" ? "JPX short seller disclosures" : "Short sale balances"}
    empty={!!data && !rows.length} emptyTitle={data?.empty}>
    <DataTableView focused={focused} rootWidth={width} rootHeight={height} freezeFirstColumn columns={columns} items={rows}
      rootBefore={chart ? <ChartTableHeader width={width} height={height} tableRows={rows.length} tableColumns={columns} chart={chart} /> : undefined}
      selection={{ kind: "id", selectedId: current ? rowKey(current) : null, getId: rowKey, onChange: setSelectedId }}
      emptyStateTitle={data?.empty ?? "No reported positions."} sortColumnId="day" sortDirection="desc" getItemKey={rowKey}
      renderCell={(row, column) => ({ text: sfcValue(row[column.id]), value: row[column.id] ?? null })} />
  </PaneStatusBody>;
}
