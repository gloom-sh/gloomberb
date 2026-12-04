export { MarketBoardStack, type MarketBoardRow, type MarketBoardStackProps } from "./market-board";

export { PriceSelectorDialog } from "./price-selector-dialog";
export { StaticChartSurface } from "./chart/static";
export { CurveSurface, curveGhostColors, curveSlope, curveStrip, curveSurfaceMinRows, historyStatistics } from "./chart/curve";
export type { CurveSurfaceProps, CurveSlopeReadout, CurvePoint, CurveSeries, CurveSeriesRole, CurveXScale, HistoryObservation, HistoryStatistics } from "./chart/curve";
export type { StaticChartOverlay, StaticChartXMarker } from "./chart/static/chart-surface";
// The time-series chart: one or more panels of resolved series with axes,
// a cursor, and range selection. Ticker overview, polls, econ statistics,
// and prediction markets all draw with it.
export { CompositeChart, pricePointsToResolvedSeries } from "./chart/composite";
// Figures, then a chart, then a table: the header zone, its size rule at every
// pane size, and the selection the chart and the table share.
export {
  ChartRead, ChartStrip, ChartTableHeader, chartTableChromeRows, chartTableLayout, formatBpAxis, formatCompactAxis, formatPercentAxis,
  spanAxisFormatter, spanDigits, useChartReadRows, useChartTableLayout, useChartTableSelection,
} from "./chart-table";
export type {
  ChartBandMode, ChartReadProps, ChartStripSpec, ChartTableChart, ChartTableHeaderProps, ChartTableLayout,
  ChartTableSelection,
} from "./chart-table";
export { scalarPoint, stackedSeries, staticSeries, type StackedLayer } from "./chart/static/series";
export type {
  CompositeAxisDomain,
  CompositeAxisSide,
  CompositeChartColors,
  CompositeChartProps,
  CompositeChartScene,
  CompositeCursorValue,
  CompositePanelScene,
  CompositeProjectedPoint,
  CompositeProjectedSeries,
  PricePointsToResolvedSeriesOptions,
} from "./chart/composite";
// A static chart's callers project their own points and pick a palette; these
// are the same helpers the host's gauges and sparklines use to do that.
export type { ProjectedChartPoint } from "./chart/core/data";
export { resolveChartPalette } from "./chart/core/palette";
export { getLocalPlotPointer, type ChartMouseEvent } from "./chart/core/pointer";
export { resolveNativeBitmapSize, shouldRenderNativeBitmap } from "./chart/native/bitmap-support";
export { drawCircle, drawLine, fillOpaque, parseHex } from "./chart/native/raster/primitives";
export type { NativeChartBitmap } from "./chart/native/chart-rasterizer";
export {
  buildMetricTreemapNavigationTiles,
  findMetricTreemapNeighbor,
  MetricTreemapSurface,
  type MetricTreemapDirection,
  type MetricTreemapItem,
} from "./metric-treemap";
export { SpeedometerGauge } from "./speedometer-gauge";
export type { SpeedometerSegment } from "./speedometer-gauge";
export { TickerListTableView, useTickerRowPaneMenu } from "./ticker/list-table-view";
export type { TickerListVisibleRange } from "./ticker/list-table-view";
// What `TickerListTableView` puts in each configured column, and the value it
// sorts on. A pane that shows the user's own column set has to read them the
// same way or its rows disagree with the portfolio's.
export { getColumnValue, getSortValue } from "../portfolio/column-values";
export type { ColumnContext } from "../portfolio/column-values";
export { TickerBadgeList } from "./ticker/badge/list";
export { TickerBadgeText } from "./ticker/badge/text";
// One `useInlineTickers` catalog entry in running text. With `badgeQuotes`
// the badge follows its own symbol's quote, so a tick re-renders the chip
// rather than the document around it.
export { InlineTickerBadge } from "./ticker/badge";
export type { InlineTickerBadgeProps } from "./ticker/badge";
export { InputSearchBar, useSearchFocusUp, useSearchUpRootKeyDown } from "./input-search-bar";
export { DetailReader, type DetailFact } from "./reader/detail-reader";
export { PriceSparkline } from "./price-sparkline/view";
export { SplitBar } from "./ui/split-bar";
export { openFormModal } from "./form-modal/request";
export { compositeAxisTicks } from "./chart/composite/format";
export { statToneColor } from "./ui/stat-grid";
export {
  humanLabel, listingCell, missingCell, NO_VALUE, PartsBar, shareCell, signedColor, toneColor, withoutQuietColumns,
  type StateTone,
} from "../plugins/builtin/shared/research-cells";
export { isTableScrollNearEnd, useTableLoadMore } from "./table-view-shared";
// An offset-paged list behind that scroll trigger: first page, appended pages,
// dedupe, aborts and a failed page that keeps what is loaded.
export { usePagedRows } from "./paged-rows";
export type { PageLoader, PageRequest, PagedRows, PagedRowsOptions, RowPage } from "./paged-rows";
export { DataTableView } from "./data-table/view";
export type {
  DataTableBodyStatus,
  DataTableKeyEvent,
  DataTableRootKeyContext,
  DataTableSelectionChangeReason,
} from "./data-table/view";
// Grouped table rows: header rows with a count, skipped by selection and export.
export {
  buildSectionedRows,
  EMPTY_TABLE_CELL,
  isSectionedItemRow,
  renderSectionedRowHeader,
  sectionedRowsHeight,
} from "./data-table/sections";
export type { SectionedRow, TableSection } from "./data-table/sections";
export { DataTableStackView } from "./data-table/stack-view";
// Row cells that cost real work to derive (formatting, unit resolution,
// per-row lookups) recomputed only when that row's data version changes, so a
// table re-render on selection or scroll does not redo all of it.
export { createRowValueCache } from "./ui/row-value-cache";
export type { RowValueCache } from "./ui/row-value-cache";
// What the last action on one row came to, kept for that row until the next
// action on it or until its own status moves on (docs/pane-conventions.md,
// "Row messages"): its status cell says it, never the footer or a toast.
export { useRowNotes } from "./ui/row-notes";
export type { RowNotes } from "./ui/row-notes";
export { FeedDataTableStackView } from "./feed-data-table/stack-view";
export type { FeedDataTableItem, FeedDataTableTimeColumn } from "./feed-data-table/stack-view";
export { activeStackIndex, sortStackItems } from "./feed-stack-controller";
export type { StackSortPreference } from "./feed-stack-controller";
export { PaneFooterScope, usePaneFooter, usePaneMenuItems } from "./layout/pane/footer";
export { NestedPaneTabs, usePaneHeaderTabs } from "./layout/pane/header-tabs";
export type { PaneHeaderTabsRegistration } from "./layout/pane/header-tabs";
export { usePaneTabs } from "./layout/pane/pane-tabs";
export type { PaneTabs, PaneTabsOptions } from "./layout/pane/pane-tabs";
// The common footer shapes on top of `usePaneFooter`: a status segment that
// changes with loading/error state, and one that also carries a link.
export { useCompanyDataFooter, usePaneStatusFooter, usePaneStatusLinkFooter } from "./layout/pane/status-footer";
export { timestampFooterSegment } from "./layout/pane/footer/freshness";
export { useSavedCopyFooter } from "./layout/pane/footer/registration";
export { usePaneNoticeFooter, type UsePaneNoticeFooterOptions } from "./use-pane-notice-footer";
export { handleRefreshKey, loadingErrorFooterInfo, usePaneRefreshKey } from "./data-table/table-pane";
export { usePinnedList } from "./use-pinned-moment";
export { ClippedText, NATIVE_CLIP_STYLE } from "./ui/display";
export { FLAT_SURFACE_STYLE, TOOLTIP_SURFACE_STYLE } from "./ui/frame";
export { cardSurfaceStyle } from "./ui/card";
export { statGridWithin } from "./ui/stat-grid";
export { dropColumnsToFit, getTableWidth, keepUnfittedTableColumns, markHiddenTableColumns, unfittedTableColumns } from "./ui/table-layout";
export type { PaneFooterPressEvent, PaneFooterSegment, PaneHint } from "./layout/pane/footer";
// Data a source delivers late: the footer's yellow clock, its detail on hover.
export { DELAYED_SEGMENT, delayedFooterSegment, splitDelayedStatus } from "./layout/pane/footer";
export {
  getPaneSidebarWidth,
  getPaneSidebarWidthRange,
  PaneSidebar,
  PaneSidebarAction,
  PaneSidebarList,
  PaneSidebarRow,
  readStoredPaneSidebarWidth,
  shouldShowPaneSidebar,
} from "./layout/pane/sidebar";
export type {
  PaneSidebarActionRenderState,
  PaneSidebarRenderState,
  PaneSidebarResize,
  PaneSidebarRowRenderState,
} from "./layout/pane/sidebar";
export { useExternalLinkFooter } from "./use-external-link-footer";
// Markdown as the app renders it, for panes that show text written by someone
// else: a model's answer, a release note, a fetched article.
export { MarkdownText } from "./markdown-text";
// The shared UI kit. Listed by name rather than re-exported with `*` because
// this file is the public `gloomberb/components` surface: a kit component
// reaches plugins only once it is added here.
export {
  ActionRow, Badge, BulletList, Button, ButtonActionScope, Card, Checkbox, ChoiceDialog, choiceDialog, ColumnGrid, ColumnGridPair, ConfirmDialog, confirmDialog,
  COUNTRY_FLAG_CELLS, CountryFlag, CountryFlagLead, DataTable, dayCell,
  DetailScrollBody, DialogFrame, DisclosureMarker, Divider, EmptyState, ExternalLink, ExternalLinkText, FieldGrid, FieldLabel,
  fieldFrameStyle, fieldGridColumns, FRAMED_TEXTAREA_DESKTOP_STYLE, fieldGridRows, FigureList, formatDay, formatDayTime, getMessageComposerBlockHeight, GridFieldView, Icon, ICON_GLYPHS,
  IconButton, InlineQuickAddRow, KeyValueRow, ListView, loadingText, Menu, MenuPopover,
  MessageComposer, MultiSelectDialogButton, MultiSelectDialogContent, Notice, NumberField, RowNote,
  NumberPromptDialog, openUrl, PageStackView, PaneLinkMenu, PaneStatusBody, Popover, Prose,
  QueryBar, RangeTrack, RatioBar, READING_WIDTH, RemoteImage, Section, SectionHeading, SegmentedControl, SelectButton, ShortcutHint,
  Spinner, StatGrid, statGridColumns, statGridRows, Tabs, TextField, TextPromptDialog, unavailableText,
  useFieldRing, usePaneLinkMenuEntry, useQueryBarSearch, withCountryFlag, withFlagRoom,
} from "./ui";
export type {
  ActionRowProps, BadgeProps, BulletListProps, ButtonProps, ButtonVariant, CardProps, CheckboxProps, ChoiceDialogChoice, ColumnGridCell,
  ColumnGridColumn, ColumnGridLink, ColumnGridPairProps, ColumnGridProps, ConfirmDialogOptions, CountryFlagProps,
  DataTableCell, DataTableColumn, DataTableColumnReorder, DataTableProps, DataTableRowSource, DataTableVisibleRange, DayCellForm, DetailScrollBodyProps, DialogFrameProps,
  DisclosureMarkerProps, DividerProps, EmptyStateProps, FieldGridProps, FieldLabelProps, FieldRing, FieldRingOptions,
  FigureListItem, FigureListProps, GridField,
  IconButtonPressEvent, IconButtonProps, IconName, IconProps, InlineQuickAddRowProps,
  KeyValueRowProps, ListRowState, ListViewItem, ListViewProps, MenuItem, MenuPopoverProps,
  MenuProps, MultiSelectDialogButtonHandle, MultiSelectPopoverAnchorPoint, MultiSelectRowAction,
  NoticeProps, NumberFieldProps, PaneStatusBodyProps, PopoverProps, ProseProps, QueryBarFilter,
  QueryBarMultiFilter, QueryBarProps, QueryBarSearch, QueryBarSearchFocus, QueryBarSelectFilter, QueryBarTextFilter,
  QueryBarToggleFilter, QueryBarView, RangeTrackProps, RatioBarProps, SectionHeadingProps, SectionProps, SegmentedControlProps,
  SelectButtonOption, SelectButtonProps, SelectControl, StatGridProps, StatItem, StatusRetry, TabsProps,
  TextFieldProps, TextPromptDialogProps,
} from "./ui";
export { usePaneTicker } from "../state/app/context";
