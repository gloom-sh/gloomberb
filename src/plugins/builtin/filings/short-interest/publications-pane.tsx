import { MISSING_VALUE } from "../../../../utils/format";
import { formatDay } from "../../../../components/ui/day-cell";
import { useCallback, useMemo } from "react";
import { ChartTableHeader, DataTableStackView, EmptyState, PaneStatusBody, useChartTableSelection, usePaneNoticeFooter, usePaneStatusLinkFooter, type ChartTableChart, type DataTableCell, type StatItem } from "../../../../components";
import { DetailReader } from "../../../../components/reader/detail-reader";
import { usePaneResource } from "../../shared/pane-resource";
import { usePluginPaneState } from "../../../../public/react";
import { useUtcDay } from "../../../../react/auto-refresh";
import { colors } from "../../../../theme/colors";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import type { PaneProps } from "../../../../types/plugin";
import { isKnownNonUsEquityTicker } from "../../../../utils/sec";
import { listingIdentity } from "../../shared/ticker-request";
import { cachedPublication, loadPublication, type PublicationKind } from "./publications-client";
import { publicationHeadless } from "./publications-headless";
import { reportFooterInfo } from "../../shared/source-footer";
import { publicationAxisValue, publicationCell, publicationChartSeries, publicationChartValue, publicationColumns, publicationRows, sharedFailIdentity, type PublicationColumn, type PublicationRow } from "./publications-model";
import { formatReaderSeconds } from "../../../../utils/utc-time";
import { registeredName } from "../../../../tickers/company-name";

function renderCell(row: PublicationRow, column: PublicationColumn, _index: number, state: { selected: boolean }): DataTableCell {
  const value = row[column.id] ?? null;
  return { text: publicationCell(column, value), value, color: state.selected ? colors.selectedText : value === null ? colors.textMuted : colors.text };
}
export function ShortSidePublicationPane({ kind, width, height, focused }: Pick<PaneProps, "width" | "height" | "focused"> & { kind: PublicationKind }) {
  const { ticker } = usePaneTickerIdentity();
  const symbol = listingIdentity(ticker?.metadata.ticker)?.symbol ?? null;
  const foreign = !!ticker && isKnownNonUsEquityTicker(ticker);
  const subject = kind === "ftd" ? "fails to deliver" : "weekly off-exchange volume";
  const loader = useCallback((force: boolean) => loadPublication(symbol!, kind, force), [symbol, kind]);
  const resource = usePaneResource(symbol && !foreign ? loader : null, {
    focused,
    initialData: () => symbol && !foreign ? cachedPublication(symbol, kind) : null,
  });
  const data = resource.data?.payload;
  const rows = useMemo(() => data ? publicationRows(data) : [], [data]);
  const shared = useMemo(() => kind === "ftd" ? sharedFailIdentity(rows) : undefined, [kind, rows]);
  // The open detail names every fact of its row; the table drops what every row shares.
  const detailColumns = publicationColumns(kind);
  const columns = publicationColumns(kind, shared);
  const identity = useMemo<StatItem[]>(() => [
    ...(shared?.cusip ? [{ id: "cusip", label: "CUSIP", value: shared.cusip }] : []),
    ...(shared?.security ? [{ id: "security", label: "Security", value: registeredName(shared.security) }] : []),
  ], [shared]);
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>(`${kind}:selected`, null);
  const [openId, setOpenId] = usePluginPaneState<string | null>(`${kind}:open`, null);
  const rowKey = (row: PublicationRow) => `${symbol}:${row.id}`;
  const selectedIndex = Math.max(0, rows.findIndex((row) => rowKey(row) === selectedId));
  const openRow = rows.find((row) => rowKey(row) === openId);
  const selected = openRow ?? rows[selectedIndex];
  // Fail shares against the reported price, or the ATS share by week, over the rows: one selection across both.
  const series = useMemo(() => publicationChartSeries(kind, rows, { accent: colors.borderFocused, text: colors.textDim }), [kind, rows]);
  const link = useChartTableSelection({
    rows, getId: rowKey, getDate: (row) => new Date(`${row.date}T00:00:00Z`), selectedId: rows[selectedIndex] ? rowKey(rows[selectedIndex]!) : null,
    onSelect: setSelectedId, focused: focused && !openRow,
  });
  const chart = useMemo<ChartTableChart | null>(() => series.length ? {
    series, formatValue: publicationChartValue, formatAxisValue: publicationAxisValue, remoteKind: `short-side-${kind}-history`, ...link,
  } : null, [kind, link, series]);
  // The footer dates the data once it is not today's, so the pane draws again when the UTC day turns.
  useUtcDay();
  usePaneNoticeFooter({ registrationId: `${kind}:notices`, focused, states: [resource.data?.refreshError],
    notices: [...(data?.warnings ?? []), ...(resource.data?.refreshError ? [resource.data.refreshError] : [])] });
  usePaneStatusLinkFooter({ registrationId: kind, focused, loading: resource.loading, error: resource.error,
    url: selected?.sourceUrl ?? data?.source.url ?? null, showOpenHint: true,
    // Its source and newest date when it is not today's, as `fn FTD` and `fn ATS` end.
    info: data ? reportFooterInfo(publicationHeadless(kind), { sections: [{ title: "", columns: [], rows: publicationRows(data) }] }) : [],
    stale: !!data && resource.data?.stale,
  });
  if (!symbol) return <EmptyState title="No ticker selected." message={`Select a US stock to view ${subject}.`} />;
  if (foreign) return <EmptyState title="US listings only." message={`Select a US stock to view ${subject}.`} />;
  return <PaneStatusBody loading={resource.loading && !data} error={!data ? resource.error : null} subject={subject}
    empty={!resource.loading && !resource.error && !!data && !rows.length} emptyTitle={`No published ${subject} for this stock.`}>
    {data ? <DataTableStackView<PublicationRow, PublicationColumn>
      focused={focused} rootWidth={width} rootHeight={height} columns={columns} items={rows} freezeFirstColumn
      sortColumnId={null} sortDirection="desc" emptyStateTitle={`No published ${subject} for this stock.`}
      rootBefore={identity.length || chart
        ? <ChartTableHeader width={width} height={height} tableRows={rows.length} tableColumns={columns} figures={identity} chart={chart} />
        : undefined}
      getExportMetadata={() => [...(shared?.cusip ? [["cusip", shared.cusip]] : []), ...(shared?.security ? [["security", shared.security]] : [])]}
      getItemKey={rowKey} renderCell={renderCell} resetScrollKey={`${kind}:${symbol}`}
      selection={{ kind: "index", selectedIndex: rows.length ? selectedIndex : -1, onChange: (index) => setSelectedId(rows[index] ? rowKey(rows[index]!) : null) }}
      onActivate={(row) => setOpenId(rowKey(row))} detailOpen={!!openRow} onBack={() => setOpenId(null)}
      detailTitle={openRow ? kind === "ftd" ? `${formatDay(openRow.date)} · ${openRow.cusip}` : `Week of ${formatDay(openRow.date)}` : undefined}
      detailContent={openRow ? <DetailReader width={width} resetScrollKey={rowKey(openRow)} facts={[
        ...detailColumns.filter((column) => column.id !== "date" && column.id !== "cusip").map((column) => ({ label: column.detailLabel,
          value: openRow[column.id] == null ? "Not published" : typeof openRow[column.id] === "number" && column.id !== "atsSharePercent" && column.id !== "price"
            ? Number(openRow[column.id]).toLocaleString("en-US", { maximumFractionDigits: 6 }) : publicationCell(column, openRow[column.id] ?? null) })),
        { label: "Published through", value: data.sourceAsOf ?? MISSING_VALUE },
        { label: "Retrieved", value: data.loadedAt ? formatReaderSeconds(data.loadedAt) || data.loadedAt : MISSING_VALUE },
      ]} /> : null}
    /> : null}
  </PaneStatusBody>;
}
