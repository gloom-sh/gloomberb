import { useCallback, useMemo } from "react";
import type { CloudAltKpiPoint, CloudAltKpiSeries } from "../../../api-client/altdata";
import {
  CompositeChart,
  DataTableStackView,
  PaneStatusBody,
  QueryBar,
  StatGrid,
  usePaneNoticeFooter,
  usePaneStatusLinkFooter,
  useQueryBarSearch,
  type DataTableCell,
  type DataTableColumn,
  type QueryBarFilter,
} from "../../../components";
import { staticSeries } from "../../../components/chart/static/series";
import { useAsyncResource, useAutoRefresh, usePluginPaneState, useShortcut } from "../../../public/react";
import { usePaneInstance } from "../../../state/app/context";
import { usePaneTickerIdentity } from "../../../state/hooks/pane-ticker";
import { colors } from "../../../theme/colors";
import type { PaneProps } from "../../../types/plugin";
import { Box } from "../../../ui";
import { isPlainKey } from "../../../utils/keyboard";
import { useCloudAccessFooter } from "../shared/cloud-upgrade";
import { listingIdentity } from "../shared/ticker-request";
import { loadAltKpis } from "./client";
import {
  ALT_KPI_COLUMNS,
  ALT_KPI_COUNTRY_OPTIONS,
  ALT_KPI_POINT_COLUMNS,
  formatKpiValue,
  formatPctDelta,
  kpiChartPoints,
  recentKpiPoints,
  sortAltKpis,
  type AltKpiSort,
} from "./model";

const PANELS = [{ id: "main" }];

function renderSeriesCell(row: CloudAltKpiSeries, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell {
  const text =
    column.id === "entityName" ? row.entityName
      : column.id === "metricName" ? row.metricName
      : column.id === "geography" ? (row.geography || "-")
      : column.id === "frequency" ? row.frequency
      : column.id === "latestValue" ? formatKpiValue(row.latestValue, row.unit)
      : column.id === "yoyPct" ? formatPctDelta(row.yoyPct)
      : (row.latestDate ?? "-");
  if (state.selected) return { text, color: colors.selectedText };
  if (column.id === "yoyPct") {
    return { text, color: row.yoyPct == null ? colors.textMuted : row.yoyPct > 0 ? colors.positive : row.yoyPct < 0 ? colors.negative : colors.text };
  }
  return { text, color: column.id === "geography" || column.id === "frequency" || column.id === "latestDate" ? colors.textMuted : colors.text };
}

function renderPointCell(unit: string) {
  return (row: CloudAltKpiPoint, column: DataTableColumn, _index: number, state: { selected: boolean }): DataTableCell => {
    const text =
      column.id === "date" ? row.date
        : column.id === "value" ? formatKpiValue(row.value, unit)
        : column.id === "yoyPct" ? formatPctDelta(row.yoyPct)
        : formatPctDelta(row.momPct);
    if (state.selected) return { text, color: colors.selectedText };
    if (column.id === "yoyPct") {
      return { text, color: row.yoyPct == null ? colors.textMuted : row.yoyPct > 0 ? colors.positive : row.yoyPct < 0 ? colors.negative : colors.text };
    }
    return { text, color: column.id === "momPct" ? colors.textMuted : colors.text };
  };
}

function SeriesDetail({ item, width, height, focused }: { item: CloudAltKpiSeries; width: number; height: number; focused: boolean }) {
  const points = useMemo(() => recentKpiPoints(item), [item]);
  const chartPoints = useMemo(() => kpiChartPoints(item), [item]);
  const chartHeight = height >= 16 ? Math.max(5, Math.min(11, Math.floor(height * 0.36))) : 0;
  const chartSeries = useMemo(
    () => [staticSeries(chartPoints, { id: item.seriesId, label: item.metricName, color: colors.borderFocused, style: "line", calendarSpaced: true })],
    [chartPoints, item.seriesId, item.metricName],
  );
  return (
    <DataTableStackView<CloudAltKpiPoint, DataTableColumn>
      focused={focused}
      rootWidth={width}
      rootHeight={height}
      emptyStateTitle="No observations recorded yet."
      columns={ALT_KPI_POINT_COLUMNS}
      items={points}
      freezeFirstColumn
      getItemKey={(row) => row.date}
      renderCell={renderPointCell(item.unit)}
      resetScrollKey={item.seriesId}
      selection={{ kind: "index", selectedIndex: points.length ? 0 : -1, onChange: () => undefined }}
      sortColumnId="date"
      sortDirection="desc"
      detailOpen={false}
      onBack={() => undefined}
      detailContent={null}
      rootBefore={
        <Box flexDirection="column" flexShrink={0}>
          <StatGrid
            width={width}
            items={[
              { id: "latest", label: "Latest", value: formatKpiValue(item.latestValue, item.unit), detail: item.latestDate ?? undefined },
              { id: "yoy", label: "YoY", value: formatPctDelta(item.yoyPct), detail: item.trend ?? undefined },
              { id: "freq", label: "Cadence", value: item.frequency, detail: item.geography || undefined },
              { id: "unit", label: "Unit", value: item.unit },
            ]}
          />
          {chartHeight > 0 && chartPoints.length > 1 ? (
            <CompositeChart width={width} height={chartHeight} panels={PANELS} series={chartSeries} />
          ) : null}
        </Box>
      }
    />
  );
}

export function AltKpisPane({ width, height, focused }: Pick<PaneProps, "width" | "height" | "focused">) {
  const { ticker } = usePaneTickerIdentity();
  const listing = listingIdentity(ticker?.metadata.ticker);
  const paneParams = usePaneInstance()?.params;
  const initialQuery = typeof paneParams?.query === "string" ? paneParams.query : "";
  const [query, setQuery] = usePluginPaneState<string>("alt-kpis:query", initialQuery);
  const [country, setCountry] = usePluginPaneState<string>("alt-kpis:country", "");
  const [sort, setSort] = usePluginPaneState<AltKpiSort>("alt-kpis:sort", { column: "latestDate", direction: "desc" });
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("alt-kpis:selected", null);
  const [openId, setOpenId] = usePluginPaneState<string | null>("alt-kpis:open", null);

  const search = useQueryBarSearch();
  const activeTerm = query.trim() || listing?.symbol || "";
  const loader = useCallback(
    (force: boolean) => loadAltKpis({
      ...(activeTerm ? { q: activeTerm } : {}),
      ...(country ? { country } : {}),
      limit: 40,
    }, force),
    [activeTerm, country],
  );
  const resource = useAsyncResource(loader);
  const data = resource.data?.payload ?? null;

  useAutoRefresh(resource.updatedAt, resource.load);
  useShortcut((event) => {
    if (!focused || search.active) return;
    if (isPlainKey(event, "r")) { event.preventDefault(); void resource.reload(); }
  });

  const filters = useMemo<QueryBarFilter[]>(() => [
    {
      id: "country",
      label: "Market",
      value: country,
      defaultValue: "",
      options: ALT_KPI_COUNTRY_OPTIONS,
      onChange: (value: string) => { setCountry(value); setOpenId(null); },
    },
  ], [country, setCountry, setOpenId]);

  const accessFooter = useCloudAccessFooter({
    delayLabel: "preview",
    showDelayLabel: false,
    focused,
    degraded: (data?.locked ?? 0) > 0,
    segmentId: "alt-kpis-access",
    placement: "alt-kpis-footer",
  });

  usePaneNoticeFooter({
    registrationId: "alt-kpis:notices",
    focused,
    notices: resource.data?.refreshError ? [resource.data.refreshError] : [],
  });

  const rows = useMemo(() => (data ? sortAltKpis(data.series, sort) : []), [data, sort]);
  const selectedIndex = Math.max(0, rows.findIndex((r) => r.seriesId === selectedId));
  const selectedSeries = rows[selectedIndex] ?? rows[0] ?? null;
  const openSeries = rows.find((r) => r.seriesId === openId) ?? null;

  const previewChartPoints = useMemo(() => kpiChartPoints(selectedSeries), [selectedSeries]);
  const previewChartSeries = useMemo(
    () => selectedSeries ? [staticSeries(previewChartPoints, { id: selectedSeries.seriesId, label: `${selectedSeries.entityName} · ${selectedSeries.metricName}`, color: colors.borderFocused, style: "line", calendarSpaced: true })] : [],
    [selectedSeries, previewChartPoints],
  );
  const chartHeight = height >= 18 ? Math.max(5, Math.min(10, Math.floor(height * 0.3))) : 0;

  const todayUtc = new Date().toISOString().slice(0, 10);
  const asOfDay = data?.asOf?.slice(0, 10) ?? null;

  usePaneStatusLinkFooter({
    registrationId: "alt-kpis",
    focused,
    loading: resource.loading,
    error: resource.error,
    url: null,
    info: [
      ...(asOfDay && asOfDay !== todayUtc ? [{ id: "asof", parts: [{ text: `as of ${asOfDay}`, tone: "muted" as const }] }] : []),
      ...(accessFooter.segment ? [accessFooter.segment] : []),
    ],
  });

  return (
    <Box flexDirection="column" width={width} height={height}>
      <QueryBar
        width={width}
        search={{
          value: query,
          onChange: (val) => { setQuery(val); setOpenId(null); },
          placeholder: ["Filter ticker or KPI entity", "Ticker or entity"],
          focused,
          ...search.searchProps,
        }}
        filters={filters}
      />
      <PaneStatusBody
        loading={resource.loading && !data}
        error={!data ? resource.error : null}
        subject="operational KPIs"
        empty={!resource.loading && !resource.error && !!data && rows.length === 0}
        emptyTitle="No operational KPI series matched this filter."
      >
        {data ? (
          <DataTableStackView<CloudAltKpiSeries, DataTableColumn>
            focused={focused && !search.active}
            rootWidth={width}
            rootHeight={Math.max(4, height - 1)}
            emptyStateTitle="No KPI series."
            columns={ALT_KPI_COLUMNS}
            items={rows}
            freezeFirstColumn
            getItemKey={(row) => row.seriesId}
            renderCell={renderSeriesCell}
            resetScrollKey={`${activeTerm}:${country}`}
            selection={{
              kind: "index",
              selectedIndex: rows.length ? selectedIndex : -1,
              onChange: (idx) => setSelectedId(rows[idx]?.seriesId ?? null),
            }}
            onActivate={(row) => setOpenId(row.seriesId)}
            detailOpen={Boolean(openSeries)}
            onBack={() => setOpenId(null)}
            detailTitle={openSeries ? `${openSeries.entityName} · ${openSeries.metricName}` : undefined}
            detailContent={openSeries ? <SeriesDetail item={openSeries} width={width} height={Math.max(4, height - 3)} focused={focused && !search.active} /> : null}
            sortColumnId={sort.column}
            sortDirection={sort.direction}
            onHeaderClick={(col) => setSort((cur) => ({
              column: col as AltKpiSort["column"],
              direction: cur.column === col && cur.direction === "desc" ? "asc" : "desc",
            }))}
            rootBefore={
              <Box flexDirection="column" flexShrink={0}>
                {selectedSeries ? (
                  <StatGrid
                    width={width}
                    items={[
                      { id: "entity", label: "Selected", value: selectedSeries.entityName, detail: selectedSeries.primarySymbol ?? undefined },
                      { id: "latest", label: selectedSeries.metricName, value: formatKpiValue(selectedSeries.latestValue, selectedSeries.unit), detail: selectedSeries.latestDate ?? undefined },
                      { id: "yoy", label: "YoY", value: formatPctDelta(selectedSeries.yoyPct), detail: selectedSeries.trend ?? undefined },
                    ]}
                  />
                ) : null}
                {chartHeight > 0 && previewChartPoints.length > 1 ? (
                  <CompositeChart width={width} height={chartHeight} panels={PANELS} series={previewChartSeries} />
                ) : null}
              </Box>
            }
          />
        ) : null}
      </PaneStatusBody>
    </Box>
  );
}
