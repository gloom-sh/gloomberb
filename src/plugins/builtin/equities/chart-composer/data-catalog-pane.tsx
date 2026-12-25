import { logFailure } from "../../../../utils/log-failure";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Box } from "../../../../ui";
import {
  DataTableView,
  QueryBar,
  usePaneTabs,
  useQueryBarSearch,
  type DataTableCell,
  type DataTableColumn,
} from "../../../../components";
import { usePaneRefreshKey } from "../../../../components/data-table/table-pane";
import { useAppLanguage } from "../../../../i18n/react";
import { errorMessage } from "../../../../utils/errors";
import type { PaneProps } from "../../../../types/plugin";
import { colors } from "../../../../theme/colors";
import { nextHeaderSort, type SortDirection } from "../../../../utils/sort-values";
import { useSearchUpRootKeyDown } from "../../../../components/input-search-bar";
import { usePaneSettingValue } from "../../../../state/app/context";
import { usePluginAppActions, usePluginPaneState } from "../../../runtime";
import { usePaneStatusLinkFooter } from "../../../../components/layout/pane/status-footer";
import { PaneTemplateInputStep } from "../../../../components/pane-template-wizard";
import { type PromptContext, useDialog } from "../../../../ui/dialog";
import {
  CHART_COMPOSER_TEMPLATE_ID,
  DATA_CATALOG_PANE_ID,
  catalogEmptyCopy,
  catalogExpressionForRow,
  catalogInstrumentMatchesQuery,
  catalogPlacedSeriesForRow,
  catalogRowsForListedCrypto,
  catalogRowsForResolvedInstruments,
  catalogRowsFromEntries,
  catalogTabs,
  compareCatalogGroups,
  compareCatalogText,
  filterCatalogRows,
  rankCatalogMatches,
  frequencyRank,
  looksLikeCatalogTickerQuery,
  mergeCatalogRows,
  normalizeCatalogFilter,
  type CatalogFilterId,
  type CatalogSeriesRow,
} from "./catalog-inventory";
import { useCatalogUniverse, useRegisteredSeries } from "./use-series-catalog";
import { buildRegisteredSeriesChart } from "./presets";
import { currencyCodeLabel } from "../../../../utils/currency-units";
import {
  chartCatalogEmptyCopy,
  chartCatalogFrequencyLabel,
  chartCatalogGroupLabel,
  chartErrorMessage,
  chartHint,
  chartSeriesDisplayLabel,
  chartSeriesNameCell,
  chartTemplate,
  chartText,
  localizeChartCatalogColumns,
} from "./chart-display";

type CatalogColumnId = "series" | "group" | "unit" | "frequency" | "publisher" | "expression";
type CatalogColumn = DataTableColumn & { id: CatalogColumnId };

interface CatalogSortPreference {
  columnId: CatalogColumnId;
  direction: SortDirection;
}

const DEFAULT_SORT: CatalogSortPreference = { columnId: "group", direction: "asc" };

const FREQUENCY_LABELS: Record<CatalogSeriesRow["frequency"], string> = {
  intraday: "Intraday",
  daily: "Daily",
  weekly: "Weekly",
  monthly: "Monthly",
  quarterly: "Quarterly",
  annual: "Annual",
  irregular: "Irregular",
};

function compareRows(columnId: CatalogColumnId, left: CatalogSeriesRow, right: CatalogSeriesRow): number {
  switch (columnId) {
    case "series":
      return compareCatalogText(left.label, right.label);
    case "group":
      return compareCatalogGroups(left.group, right.group);
    case "unit":
      return compareCatalogText(left.unit, right.unit);
    case "frequency":
      return frequencyRank(left.frequency) - frequencyRank(right.frequency);
    case "publisher":
      // Blank publishers (market data) sort after the named ones, either way.
      if (!left.publisher || !right.publisher) return 0;
      return compareCatalogText(left.publisher, right.publisher);
    case "expression":
      return compareCatalogText(left.expression, right.expression);
  }
}

function sortRows(rows: CatalogSeriesRow[], { columnId, direction }: CatalogSortPreference): CatalogSeriesRow[] {
  // Rows arrive in the default order, so the default sort is free.
  if (columnId === DEFAULT_SORT.columnId && direction === DEFAULT_SORT.direction) return rows;
  const sign = direction === "asc" ? 1 : -1;
  return [...rows].sort((left, right) => {
    if (columnId === "publisher" && !left.publisher !== !right.publisher) return left.publisher ? -1 : 1;
    return sign * compareRows(columnId, left, right) || left.order - right.order;
  });
}

/** The table keeps the series name and its expression; the rest fold away as the pane narrows. */
function buildColumns(width: number, showGroup: boolean): CatalogColumn[] {
  const expressionWidth = Math.min(30, Math.max(16, Math.floor(width * 0.26)));
  const columns: CatalogColumn[] = [
    { id: "series", label: "SERIES", width: 18, flexGrow: 1, align: "left" },
  ];
  if (showGroup && width >= 70) columns.push({ id: "group", label: "KIND", width: 12, align: "left", omitWhenSame: true });
  if (width >= 84) columns.push({ id: "unit", label: "UNIT", width: 14, align: "left", omitWhenEmpty: true });
  if (width >= 96) columns.push({ id: "frequency", label: "FREQ", width: 9, align: "left", omitWhenEmpty: true });
  if (width >= 60) columns.push({ id: "publisher", label: "PUBLISHER", width: 10, align: "left", omitWhenEmpty: "visible" });
  columns.push({ id: "expression", label: "EXPRESSION", width: expressionWidth, align: "left" });
  return columns;
}

export function DataCatalogPane({ focused, width, height }: PaneProps) {
  const language = useAppLanguage();
  const { createPaneFromTemplate, notify } = usePluginAppActions();
  const dialog = useDialog();
  const [seedQuery] = usePaneSettingValue("query", "");
  const [searchQuery, setSearchQuery] = useState(seedQuery);
  const [savedFilter, setFilter] = usePluginPaneState<CatalogFilterId>("activeTab", "all");
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>("selectedId", null);
  const [sortPreference, setSortPreference] = useState<CatalogSortPreference>(DEFAULT_SORT);
  const { active: searchFocused, focus: focusSearch, searchProps } = useQueryBarSearch();

  const { entries, loading: catalogLoading, error: catalogError, retry } = useRegisteredSeries();
  usePaneRefreshKey(() => { void retry(); }, { focused, enabled: !searchFocused });
  const catalogRows = useMemo(() => catalogRowsFromEntries(entries), [entries]);
  const filter = normalizeCatalogFilter(savedFilter, catalogRows);
  const tickerQuery = looksLikeCatalogTickerQuery(searchQuery);
  const { instruments, loading: universeLoading } = useCatalogUniverse(
    tickerQuery ? searchQuery : "",
  );
  const loading = catalogLoading || (tickerQuery && universeLoading);
  const emptyCopy = chartCatalogEmptyCopy(catalogEmptyCopy(loading, searchQuery), language);

  const listedCrypto = useMemo(
    () => catalogRowsForListedCrypto(catalogRows, instruments),
    [catalogRows, instruments],
  );
  const rows = useMemo(() => {
    const resolvedRows = tickerQuery
      ? catalogRowsForResolvedInstruments(
        catalogRows,
        instruments.filter((instrument) => catalogInstrumentMatchesQuery(instrument, searchQuery)),
      )
      : [];
    const merged = mergeCatalogRows(catalogRows, [...resolvedRows, ...listedCrypto]);
    const sorted = sortRows(filterCatalogRows(merged, filter, searchQuery), sortPreference);
    return rankCatalogMatches(sorted, searchQuery);
  }, [catalogRows, filter, instruments, listedCrypto, searchQuery, sortPreference, tickerQuery]);

  useEffect(() => {
    if (selectedId && rows.some((row) => row.id === selectedId)) return;
    setSelectedId(rows[0]?.id ?? null);
  }, [rows, selectedId]);

  const selectedRow = useMemo(
    () => rows.find((row) => row.id === selectedId) ?? null,
    [rows, selectedId],
  );
  const selectedUrl = selectedRow?.url ?? null;

  const columns = useMemo(
    () => localizeChartCatalogColumns(buildColumns(width, filter === "all"), language),
    [filter, language, width],
  );

  // A series that says where it is drawn, or draws several lines, opens as the chart it builds.
  const chartPlacedSeries = useCallback((row: CatalogSeriesRow, ticker?: string): boolean => {
    if (!row.seriesName) return false;
    const series = catalogPlacedSeriesForRow(row, ticker);
    if (!series) return true;
    let chartSpec: ReturnType<typeof buildRegisteredSeriesChart>;
    try {
      chartSpec = buildRegisteredSeriesChart(series, series.symbol);
    } catch (error) {
      notify({ body: error instanceof Error ? chartErrorMessage(errorMessage(error), language)
        : chartTemplate("{series} cannot be charted.", { series: chartSeriesDisplayLabel(series.name, language) }, language), type: "error" });
      return true;
    }
    createPaneFromTemplate(CHART_COMPOSER_TEMPLATE_ID, { shareData: { chartSpec } });
    return true;
  }, [createPaneFromTemplate, language, notify]);

  const chartSelected = useCallback(async (row: CatalogSeriesRow | null) => {
    if (!row) return;
    const shownLabel = chartSeriesDisplayLabel(row.label, language);
    if (row.input) {
      const option = row.input === "option";
      const crypto = row.input === "crypto";
      const ticker = await dialog.prompt<string>({
        closeOnClickOutside: true,
        content: (context: PromptContext<string>) => (
          <PaneTemplateInputStep
            {...context}
            step={{
              key: "ticker",
              label: chartTemplate("Chart {series}", { series: shownLabel }, language),
              placeholder: option ? "AAPL 260618C00200000" : crypto ? "BTC-USD" : "AAPL",
              type: "text",
              body: [option
                ? chartTemplate("Enter an option symbol to chart {series}.", { series: shownLabel }, language)
                : crypto
                  ? chartTemplate("Enter a crypto pair to chart {series}.", { series: shownLabel }, language)
                  : chartTemplate("Enter a ticker to chart {series}.", { series: shownLabel }, language)],
            }}
          />
        ),
      }).catch(logFailure("chart-composer.data-catalog-pane", "Open chart ticker prompt failed"));
      if (chartPlacedSeries(row, ticker)) return;
      const expression = catalogExpressionForRow(row, ticker);
      if (!expression) return;
      createPaneFromTemplate(CHART_COMPOSER_TEMPLATE_ID, { arg: expression });
      return;
    }
    if (chartPlacedSeries(row)) return;
    createPaneFromTemplate(CHART_COMPOSER_TEMPLATE_ID, { arg: row.template });
  }, [chartPlacedSeries, createPaneFromTemplate, dialog, language]);

  // `/` and `g` are footer hints, which bind their own keys; the table only
  // hands the cursor up into the search from its first row.
  const handleRootKeyDown = useSearchUpRootKeyDown(focusSearch);

  const renderCell = useCallback((
    row: CatalogSeriesRow,
    column: CatalogColumn,
  ): DataTableCell => {
    switch (column.id) {
      case "series":
        return { ...chartSeriesNameCell(row.label, language), color: colors.textBright };
      case "group": {
        const group = chartCatalogGroupLabel(row.group, language);
        return {
          text: group,
          ...(group !== row.group ? { value: row.group, reportText: row.group } : {}),
          color: colors.textDim,
        };
      }
      case "unit":
        return { text: currencyCodeLabel(row.unit), color: colors.textDim };
      case "frequency": {
        const raw = FREQUENCY_LABELS[row.frequency];
        const frequency = chartCatalogFrequencyLabel(raw, language);
        return {
          text: frequency,
          ...(frequency !== raw ? { value: raw, reportText: raw } : {}),
          color: colors.textDim,
        };
      }
      case "publisher":
        return { text: row.publisher, color: colors.textMuted };
      case "expression":
        return { text: row.expression, color: colors.text };
    }
  }, [language]);


  usePaneStatusLinkFooter({
    registrationId: DATA_CATALOG_PANE_ID,
    focused,
    url: selectedUrl,
    source: selectedUrl ? selectedRow?.publisher : null,
    label: chartText("source", language),
    loading,
    error: catalogError ? chartErrorMessage(errorMessage(catalogError), language) : null,
    hints: [
      { id: "graph", key: "g", label: chartHint("Graph", "raph", language), title: chartText("Graph", language), onPress: () => chartSelected(selectedRow), disabled: !selectedRow },
      { id: "search", key: "/", label: chartHint("Search", "search", language), title: chartText("Search", language), onPress: focusSearch },
    ],
    showOpenHint: !!selectedUrl,
  });

  const tabs = useMemo(
    () => catalogTabs(catalogRows).map((entry) => ({ label: chartCatalogGroupLabel(entry.label, language), value: entry.id })),
    [catalogRows, language],
  );
  const selectFilter = useCallback((value: string) => setFilter(value), [setFilter]);
  const { strip: tabStrip } = usePaneTabs({
    tabs,
    activeValue: filter,
    onSelect: selectFilter,
    focused: focused && !searchFocused,
    compact: true,
  });

  return (
    <DataTableView<CatalogSeriesRow, CatalogColumn>
      focused={focused && !searchFocused}
      rootWidth={width}
      rootHeight={height}
      rootBefore={(
        <Box flexDirection="column">
          <QueryBar
            width={width}
            search={{
              value: searchQuery,
              onChange: setSearchQuery,
              placeholder: chartText("series or expression", language),
              focused,
              ...searchProps,
              debounceMs: 80,
            }}
          />
          {tabStrip}
        </Box>
      )}
      selection={{
        kind: "id",
        selectedId,
        getId: (row) => row.id,
        onChange: (id) => setSelectedId(id),
      }}
      onRootKeyDown={handleRootKeyDown}
      columns={columns}
      items={rows}
      sortColumnId={sortPreference.columnId}
      sortDirection={sortPreference.direction}
      onHeaderClick={(columnId) => setSortPreference((current) => nextHeaderSort(current, columnId as CatalogColumnId, {
        resetTo: DEFAULT_SORT,
      }))}
      getItemKey={(row) => row.id}
      onActivate={chartSelected}
      renderCell={renderCell}
      // A series' limitation is its row's, under the table while it is selected; the footer is the catalog's.
      rowNote={(row) => row.limitation ? `${chartSeriesDisplayLabel(row.label, language)}: ${row.limitation}` : null}
      selectedTextOverridesCellColor
      emptyStateTitle={emptyCopy.title}
      emptyStateHint={emptyCopy.hint}
    />
  );
}
