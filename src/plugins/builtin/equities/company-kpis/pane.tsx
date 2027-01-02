import { useInResearchTab } from "../ticker-detail/research-tab-keys";
import { useBusinessFallback } from "../ticker-detail/business-coverage";
import { formatDay } from "../../../../utils/day-format";
import { useCallback, useMemo, useRef } from "react";
import { isAccessDenied } from "../../../../api-client/errors";
import type { KpiObservation } from "../../../../api-client/company-kpis";
import { listingAbroad } from "../../../../api-client/paths";
import { ChartTableHeader, DataTableStackView, DetailScrollBody, EmptyState, KeyValueRow, Notice, PaneStatusBody, QueryBar, SectionHeading,
  useChartTableSelection, usePaneMenuItems, usePaneNoticeFooter, usePaneStatusFooter, usePaneTabs, type DataTableCell, type PaneHint } from "../../../../components";
import { useCompanyDataFooter } from "../../../../components/layout/pane/status-footer";
import { usePaneResource } from "../../shared/pane-resource";
import { useOpenFilingLink } from "../../shared/open-filing";
import { usePaneSettingValue, usePluginAppActions, usePluginPaneState } from "../../../../public/react";
import { usePaneTickerIdentity } from "../../../../state/hooks/pane-ticker";
import { useThemeColors } from "../../../../theme/theme-context";
import { quoteBlockStyle } from "../../../../components/ui/quote";
import { ClippedText } from "../../../../components/ui/display";
import type { PaneProps } from "../../../../types/plugin";
import { Box, Text, useUiCapabilities, type ScrollBoxRenderable } from "../../../../ui";
import { SignInWall, proUpgradeHints, useCloudUpgradeAction, Blurred, LockedOverlay, UpgradeLabel } from "../../../cloud-ui";
import { useOpenDescription } from "../../shared/open-description";
import { isCloudSessionRequired, useResearchCloudSession } from "../../shared/research-cloud-session";
import { cachedCompanyData, loadCompanyData, KPI_UNAVAILABLE, validateCompanyData, type CompanyDataset, type CompanyMode } from "./client";
import { useCompanyEvidence } from "./screenshot-evidence";
import { allGuidance, allObservations, basisLabel, changeText, changeTone, companyCellDay, companyCellText, companyColumns, companyEmptyState, EVIDENCE_COLUMN_DROP_ORDER, dimensionLabel, directionLabel, directionTone, fitCompanyColumns, guideGroupKey, guidanceSeries, guidanceIssueNote, fiscalLabel,
  isGuidance, exactObservation, kpiPeriodView, kpiPeriodViews, observationValue, observationChange, observationChart, periodOrder, outcomeLabel, QUIET_COLUMNS, rangeText, scopeWords, seriesDetail, seriesLabel, seriesLabels, seriesName,
  seriesOrder, unitLabel, valueText, companyPreviewNote, kpiPeriodViewSplit, type CompanyRow } from "./model";
import { PriceSparkline } from "../../../../components/price-sparkline/view";
import type { PricePoint } from "../../../../types/financials";
import { toneColor, withoutQuietColumns } from "../../shared/research-cells";
import { logFailure } from "../../../../utils/log-failure";
import { currentKpiSeries } from "./latest";
import { taiwanRevenueCode, taiwanUsReadthroughTicker } from "../../../../api-client/taiwan-revenue";
import { TaiwanMonthlyStockView, TaiwanUsReadthroughView } from "./taiwan-monthly-view";
import { timestampFooterSegment } from "../../../../components/layout/pane/footer/freshness";

/** A locked placeholder, or with `note` the line above them saying what free shows and what Pro adds. */
type Item = { id: string; row: CompanyRow } | { id: string; row: null; note?: string };
const getId = (item: Item) => item.id;
const isNote = (item: Item) => "note" in item && !!item.note;
function DisclosureEvidence({ row, sourceId, onSource, width }: { row: CompanyRow; sourceId: string | null; onSource: (id: string) => void; width: number }) {
  const colors = useThemeColors();
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const evidence = row.evidence.find((entry) => entry.id === sourceId) ?? row.evidence[0]!;
  // The desktop's detail body already holds the pane's inset.
  return <Box flexDirection="column" paddingX={desktop ? 0 : 1}>
    {row.evidence.length > 1 ? <QueryBar width={Math.max(1, width - 4)} filters={[{ id: "source", label: "Document", value: evidence.id,
      options: row.evidence.map((entry) => ({ value: entry.id, label: `${formatDay(entry.publishedAt)} · ${entry.title}` })), onChange: onSource }]} /> : null}
    <KeyValueRow label="Value" value={isGuidance(row) ? rangeText(row) : observationValue(row)} detail={row.currency || row.unit === "volume" || row.unit === "count" ? unitLabel(row) : undefined} labelWidth={18} />
    <KeyValueRow label="Fiscal period" value={row.period.label} detail={row.period.end ? row.period.start ? `${formatDay(row.period.start)} to ${formatDay(row.period.end)}` : `${row.period.kind === "instant" ? "As of" : "Ended"} ${formatDay(row.period.end)}` : "Calendar dates unavailable"} labelWidth={18} />
    <KeyValueRow label="Basis" value={basisLabel(row.basis)} labelWidth={18} />
    <KeyValueRow label="Scope" value={(desktop ? scopeWords(seriesLabels(row)) : dimensionLabel(row.dimensions)) || "Consolidated"} labelWidth={18} />
    <KeyValueRow label="Definition" value={row.metric.definition} labelWidth={18} />
    <KeyValueRow label="Revision" value={`${row.revision}${row.current ? " · current" : " · superseded"}${!isGuidance(row) && (row.conflict || row.contested) ? " · conflicting disclosures" : ""}`} labelWidth={18} />
    {row.revisionReason ? <KeyValueRow label="Correction" value={row.revisionReason} labelWidth={18} /> : null}
    {isGuidance(row) ? <>
      <KeyValueRow label="Issued" value={formatDay(row.issuedDate)} detail={directionLabel(row)} labelWidth={18} />
      <KeyValueRow label="Source range" value={row.rangeText} labelWidth={18} />
      {row.conditions ? <KeyValueRow label="Conditions" value={row.conditions} labelWidth={18} /> : null}
      <KeyValueRow label="Later actual" value={row.actual ? valueText(row, row.actual.value) : "Pending"} detail={row.actual ? outcomeLabel(row) : undefined} labelWidth={18} />
    </> : null}
    <Box key={evidence.id} flexDirection="column" paddingTop={1}>
      <SectionHeading title="Source evidence" />
      <KeyValueRow label="Document" value={evidence.title} labelWidth={18} />
      <KeyValueRow label="Published" value={formatDay(evidence.publishedAt)} detail={`${evidence.country} · ${evidence.language}`} labelWidth={18} />
      <KeyValueRow label="Confidence" value={`${Math.round(evidence.confidence * 100)}%`} detail={evidence.quoteMatchMode === "exact" ? "Exact text match" : "Normalized text match"} labelWidth={18} />
      {/* The filing's own words: on the desktop, the quote block. */}
      {desktop
        ? <Box marginY={1} style={quoteBlockStyle()}><Text fg={colors.textBright} wrapText>{evidence.quote}</Text></Box>
        : <Box paddingY={1}><Text fg={colors.textBright}>{evidence.quote}</Text></Box>}
      <Text fg={colors.textDim}>{evidence.url}</Text>
    </Box>
  </Box>;
}

/** The pane's ticker, with the venue and company a listing abroad is asked about by. */
function useCompanyListing() {
  const { symbol, ticker } = usePaneTickerIdentity();
  const abroad = symbol ? listingAbroad(symbol, ticker?.metadata.exchange, ticker?.metadata.name) : null;
  return { symbol, exchange: abroad?.exchange, name: abroad?.name, key: JSON.stringify([symbol, abroad?.exchange, abroad?.name]) };
}
export function CompanyKpisPane(props: Pick<PaneProps, "width" | "height" | "focused">) {
  const { key, ...listing } = useCompanyListing();
  return <CompanyView key={`${key}:kpis`} {...props} {...listing} mode="kpis" />;
}
export function CompanyGuidancePane(props: Pick<PaneProps, "width" | "height" | "focused">) {
  const { key, ...listing } = useCompanyListing();
  return <CompanyView key={`${key}:guidance`} {...props} {...listing} mode="guidance" />;
}
function CompanyView({ symbol, exchange, name, mode, width, height, focused }: Pick<PaneProps, "width" | "height" | "focused"> & { symbol: string | null; exchange?: string; name?: string; mode: CompanyMode }) {
  const colors = useThemeColors();
  const openFilingLink = useOpenFilingLink();
  const desktop = !!useUiCapabilities().nativePaneChrome;
  const { createPaneFromTemplate } = usePluginAppActions();
  const openDescription = useOpenDescription();
  const session = useResearchCloudSession();
  const { accessKey } = session;
  const openUpgrade = useCloudUpgradeAction(mode === "kpis" ? "kpis" : "guide");
  const [snapshotSetting] = usePaneSettingValue<CompanyDataset | null>("companySnapshot", null);
  const snapshot = useMemo(() => { try { return snapshotSetting ? validateCompanyData(snapshotSetting) : null; } catch (error) { return logFailure("company-kpis.pane", "Validate company disclosures snapshot failed", null)(error); } }, [snapshotSetting]);
  const loader = useCallback((force: boolean) => snapshot ? Promise.resolve({ payload: snapshot, stale: false, refreshError: null })
    : loadCompanyData(mode, symbol!, accessKey, force, { exchange, name }), [mode, symbol, exchange, name, accessKey, snapshot]);
  const resource = usePaneResource(symbol ? loader : null, { focused, initialData: () => symbol ? cachedCompanyData(mode, symbol, accessKey, { exchange, name }) : null, clearOnError: isAccessDenied });
  const data = resource.data?.payload;
  const kpis = data && "series" in data ? data : null;
  const guidance = data && "guidance" in data ? data : null;
  const twCode = mode === "kpis" ? taiwanRevenueCode(symbol, exchange) : null;
  const twUsTicker = mode === "kpis" && !twCode ? taiwanUsReadthroughTicker(symbol, exchange) : null;
  const hasTwMonthly = Boolean(twCode || twUsTicker);
  const nested = useInResearchTab();
  const stateKey = nested ? `company:${mode}` : "company";
  const [openingTab] = usePaneSettingValue("tab", twCode ? "monthly" : "table");
  const [tabValue, setTab] = usePluginPaneState<string>(`${stateKey}:tab`, openingTab);
  const tab = data?.access === "preview" && tabValue === "history" ? "table" : ["table", "chart", "evidence", ...(mode === "guidance" ? ["history"] : []), ...(hasTwMonthly ? ["monthly"] : [])].includes(tabValue) ? tabValue : twCode ? "monthly" : "table";
  const [openingMetric] = usePaneSettingValue("metric", "all");
  const [metric, setMetric] = usePluginPaneState<string>(`${stateKey}:metric`, openingMetric);
  const [plotKey, setPlotKey] = usePluginPaneState<string>(`${stateKey}:plot`, "");
  const [openingRow] = usePaneSettingValue<string>("row", "");
  const [selectedId, setSelected] = usePluginPaneState<string | null>(`${stateKey}:selected:${tab}`, openingRow || null);
  const [openId, setOpen] = usePluginPaneState<string | null>(`${stateKey}:open`, null);
  const [sourceId, setSource] = usePluginPaneState<string | null>(`${stateKey}:source`, null);
  // KPIs: the Table lists one kind of period at a time (Quarterly, Annual), each with its own change.
  const [storedPeriod, setPeriod] = usePluginPaneState<string>(`${stateKey}:period`, "quarter");
  // The desktop lists KPIs by metric, each series named in plain words; the terminal keeps its frames.
  const [sort, setSort] = usePluginPaneState<{ column: string; direction: "asc" | "desc" }>(`${stateKey}:sort`,
    desktop && mode === "kpis" ? { column: "metric", direction: "asc" } : { column: "period", direction: "desc" });
  const detailScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const observations = useMemo(() => kpis ? allObservations(kpis) : [], [kpis]);
  const guides = useMemo(() => guidance ? allGuidance(guidance) : [], [guidance]);
  const allRows = useMemo<CompanyRow[]>(() => [...observations, ...guides], [observations, guides]);
  const eligible = useMemo(() => allRows.filter((row) => metric === "all" || row.metricId === metric), [allRows, metric]);
  // The table lists the series the company still reports (currentKpiSeries); the chart and evidence every figure.
  const latestIds = useMemo(() => new Set(kpis ? currentKpiSeries(kpis.series).map((series) => series.latest.id) : []), [kpis]);
  const periodViews = useMemo(() => mode === "kpis" && tab === "table" ? kpiPeriodViews(eligible.filter((row) => latestIds.has(row.id))) : [], [eligible, latestIds, mode, tab]);
  const periodView = kpiPeriodView(storedPeriod, periodViews);
  const plotOptions = useMemo(() => mode === "kpis"
    ? [...new Map(eligible.filter((row) => !isGuidance(row)).map((row) => [`${row.seriesKey}:${row.period.kind}`, { value: `${row.seriesKey}:${row.period.kind}`, label: `${desktop ? seriesName(row) : seriesLabel(row)} · ${row.period.kind}` }])).values()]
    : [...new Map(eligible.filter(isGuidance).map((row) => [guideGroupKey(row), { value: guideGroupKey(row), label: `${desktop ? seriesName(row) : seriesLabel(row)} · ${row.period.label}` }])).values()], [eligible, mode, desktop]);
  const requested = eligible.find((row) => row.id === openingRow);
  const targetPlot = requested ? (isGuidance(requested) ? guideGroupKey(requested) : `${requested.seriesKey}:${requested.period.kind}`) : null;
  const activePlot = plotOptions.some((option) => option.value === plotKey) ? plotKey : targetPlot ?? plotOptions[0]?.value ?? "";
  const rows = useMemo(() => {
    const values = eligible.filter((row) => tab === "chart" ? (isGuidance(row) ? guideGroupKey(row) : `${row.seriesKey}:${row.period.kind}`) === activePlot
      : tab === "history" ? isGuidance(row) && !!row.actual
      : tab === "evidence" ? true : isGuidance(row) ? guidance?.guidance.some((current) => current.id === row.id) : latestIds.has(row.id) && (!periodView || row.period.kind === periodView));
    const key = (row: CompanyRow): string | number | null => {
      const guide = isGuidance(row) ? row : null;
      return sort.column === "metric" ? row.metric.name : sort.column === "value" ? guide ? guide.point ?? guide.low ?? guide.high : (row as KpiObservation).value
        : sort.column === "issued" ? guide?.issuedDate ?? null : sort.column === "confidence" ? row.confidence
        : sort.column === "actual" ? guide?.actual?.value ?? null : sort.column === "outcome" ? guide ? outcomeLabel(guide) : null
        : sort.column === "basis" ? row.basis : sort.column === "unit" ? unitLabel(row) : sort.column === "scope" ? dimensionLabel(row.dimensions)
        : sort.column === "published" ? row.evidence[0]!.publishedAt : sort.column === "revision" ? row.revision
        : sort.column === "quote" ? row.evidence[0]!.quote : sort.column === "change" ? guide ? directionLabel(guide) : observationChange(row as KpiObservation, observations).value
        : periodOrder(row);
    };
    const direction = sort.direction === "asc" ? 1 : -1;
    if (desktop && sort.column === "metric") return [...values].sort((a, b) => (seriesOrder(a, b) || periodOrder(b).localeCompare(periodOrder(a)) || a.id.localeCompare(b.id)) * direction);
    return [...values].sort((a, b) => { const x = key(a), y = key(b);
      return x === null || y === null ? x === y ? a.id.localeCompare(b.id) : x === null ? 1 : -1
        : (x < y ? -1 : x > y ? 1 : a.metric.name.localeCompare(b.metric.name) || dimensionLabel(a.dimensions).localeCompare(dimensionLabel(b.dimensions)) || a.id.localeCompare(b.id)) * direction;
    });
  }, [eligible, tab, activePlot, guidance, latestIds, periodView, sort, observations, desktop]);
  const selected = rows.find((row) => row.id === selectedId) ?? rows[0];
  const openRow = allRows.find((row) => row.id === openId);
  const activeRow = openRow ?? selected;
  useBusinessFallback(mode === "kpis" && !resource.loading && (resource.error === KPI_UNAVAILABLE || data?.status === "unavailable"));
  const preview = data?.access === "preview";
  const lockedCount = preview ? Math.min(2, data.lockedRows) : 0;
  // The figures Free shows can sit in several Period views: the note says where, so its count matches the table.
  const viewSplit = preview && tab === "table" ? kpiPeriodViewSplit(eligible.filter((row) => latestIds.has(row.id)), periodView) : null;
  const previewNote = preview ? `${companyPreviewNote(data, mode === "guidance")}${viewSplit ? ` Of those, ${viewSplit}.` : ""}` : null;
  const items = useMemo<Item[]>(() => [...rows.map((row) => ({ id: row.id, row })),
    ...Array.from({ length: lockedCount }, (_, index) => ({ id: `locked:${index}`, row: null }))], [rows, lockedCount]);
  const issueNotes = guidance?.guidance.flatMap((row) => {
    const note = guidanceIssueNote(row, guidance.guidance);
    return note ? [`${row.metric.name}: ${note}.`] : [];
  }) ?? [];
  // One trend per series beside its latest value, once a series has three comparable points.
  const trends = useMemo(() => {
    const map = new Map<string, PricePoint[]>();
    for (const series of kpis?.series ?? []) {
      const points = series.observations.filter((row) => row.current && !row.conflict && !row.contested && exactObservation(row) && row.period.end && row.period.kind === series.latest.period.kind)
        .sort((a, b) => periodOrder(a).localeCompare(periodOrder(b))).map((row) => ({ date: new Date(row.period.end!), close: row.value }));
      if (points.length >= 3) map.set(series.latest.id, points);
    }
    return map;
  }, [kpis]);
  const columns = useMemo(() => {
    const shown = withoutQuietColumns(companyColumns(mode === "guidance", tab === "evidence", tab === "history", mode === "kpis" && tab === "table" && trends.size > 0 && width >= 100, desktop, periodView),
      rows, (row, id) => id === "basis" ? basisLabel(row.basis) : id === "scope" ? dimensionLabel(row.dimensions) || "Consolidated" : "", QUIET_COLUMNS);
    // Evidence is a wide ledger that scrolls; the other tabs fit the pane.
    const visible = preview ? shown.filter(column => !["change", "outcome", "actual", "revision"].includes(column.id)) : shown;
    return tab === "evidence" ? visible : fitCompanyColumns(visible, width, tab === "history");
  }, [mode, tab, trends, rows, width, desktop, periodView, preview]);
  const emptyState = companyEmptyState(mode, symbol ?? "", { tab, hasRows: allRows.length > 0 });
  const metricOptions = useMemo(() => [{ value: "all", label: "All metrics" }, ...[...new Map(allRows.map((row) => [row.metricId, { value: row.metricId, label: row.metric.name }])).values()]], [allRows]);
  const kpiChart = useMemo(() => observationChart(rows.filter((row): row is KpiObservation => !isGuidance(row)), colors.borderFocused), [rows, colors.borderFocused]);
  const series = useMemo(() => tab !== "chart" ? [] : mode === "kpis" ? kpiChart.series
    : guidanceSeries(guides, selected && isGuidance(selected) ? selected : undefined, { low: colors.textMuted, high: colors.borderFocused, actual: colors.positive }), [tab, mode, kpiChart, guides, selected, colors]);
  const link = useChartTableSelection({ rows, getId: (row) => row.id, getDate: (row) => isGuidance(row) ? new Date(row.issuedDate) : kpiChart.dates.get(row.id) ?? null,
    selectedId: selected?.id ?? null, onSelect: setSelected, focused: focused && !openRow, enabled: tab === "chart" });
  const signInWall = !data && isCloudSessionRequired(resource.error);
  const { strip, rows: tabRows } = usePaneTabs(symbol && !signInWall ? { tabs: [{ value: "table", label: mode === "guidance" ? "Tracker" : "Table" }, { value: "chart", label: "Chart" },
    ...(mode === "guidance" ? [{ value: "history", label: "History" }] : []),
    ...(twCode ? [{ value: "monthly", label: "Monthly Sales" }] : twUsTicker ? [{ value: "monthly", label: "TW Supply Chain" }] : []),
    { value: "evidence", label: "Evidence" }], activeValue: tab,
    keyboardNavigation: !nested,
    onSelect: (value) => { if (preview && value === "history") { void openUpgrade().catch(logFailure("company-kpis.pane", "Open upgrade failed")); return; } setTab(value); setOpen(null); }, focused, dense: true } : null);
  useCompanyEvidence(data ?? null, mode, tab, rows.map((row) => row.id));
  const hints: PaneHint[] = [
    ...(activeRow ? [{ id: "evidence", key: "e", label: "vidence", onPress: () => setOpen(activeRow.id) },
      { id: "source", key: "o", label: "pen source", onPress: () => openFilingLink((activeRow.evidence.find((entry) => entry.id === sourceId) ?? activeRow.evidence[0]!).url, { symbol }) }] : []),
    ...(symbol ? [{ id: "related", key: "c", label: mode === "kpis" ? "ompany guidance" : "ompany KPIs", onPress: () => createPaneFromTemplate(mode === "kpis" ? "company-guidance-pane" : "company-kpis-pane", { symbol }) },
    ] : []),
    ...proUpgradeHints(preview, openUpgrade),
  ];
  usePaneMenuItems("company-disclosures:research", () => symbol ? [
    { id: "description", label: "Description (DES)", onSelect: () => openDescription(symbol) },
    { id: "financials", label: "Financial Analysis (FA)", onSelect: () => createPaneFromTemplate("financial-analysis-pane", { symbol }) },
    { id: "price-chart", label: "Price Chart (G)", onSelect: () => createPaneFromTemplate("chart-composer-pane", { arg: symbol }) },
  ] : null, [symbol, createPaneFromTemplate, openDescription]);
  usePaneStatusFooter({ registrationId: "company-kpis", loading: resource.loading, error: data ? resource.error : null, stale: resource.data?.stale,
    info: [timestampFooterSegment("as-of", "as of", data?.asOf?.slice(0, 10))].filter((segment) => segment !== null), hints });
  usePaneNoticeFooter({ registrationId: "company-kpis:notices", focused, states: [resource.data?.refreshError], notices: [resource.data?.refreshError,
    data?.truncated && data.access === "full" ? "The response reached its stored-record limit. Narrow the metric or date range in a CLI or REST query." : null,
    data?.coverage.conflicts ? "Conflicting disclosures are retained in Evidence and excluded from comparable trends." : null].filter((value): value is string => !!value) });
  // A receipt's or foreign line's disclosures are its company's, read from the home line.
  useCompanyDataFooter(data?.companyFrom);
  if (!symbol) return <EmptyState title="Select a ticker." />;
  if (signInWall) return <SignInWall placement="company-kpis-signin" action={mode === "guidance" ? "view company guidance" : "view company KPIs"} needsVerification={session.needsVerification} />;
  const bodyHeight = Math.max(3, height - tabRows);
  const query = <QueryBar width={width} filters={[{ id: "metric", label: "Metric", value: metric, defaultValue: "all", options: metricOptions,
    onChange: (value: string) => { setMetric(value); setSelected(null); setOpen(null); } },
    ...(periodView && periodViews.length > 1 ? [{ id: "period", label: "Period", inline: periodViews.length <= 4, value: periodView, options: periodViews,
      onChange: (value: string) => { setPeriod(value); setSelected(null); } }] : []),
    ...(tab === "chart" && plotOptions.length ? [{ id: "series", label: "Series", value: activePlot,
      options: plotOptions, onChange: (value: string) => { setPlotKey(value); setSelected(null); } }] : [])]} />;
  const renderCell = (item: Item, column: (typeof columns)[number], _index: number, state: { selected: boolean }): DataTableCell => {
    const row = item.row;
    if (!row) {
      if (isNote(item)) return { text: "" };
      if (!desktop && column.id === "metric" && item.id === "locked:0") return { text: "Unlock with Pro", content: <UpgradeLabel text="Unlock with Pro" onPress={openUpgrade} />, onMouseDown: openUpgrade };
      return desktop ? { text: "", content: <Blurred><Text fg={colors.textDim}>{column.id === "metric" ? "Additional disclosure" : "Hidden"}</Text></Blurred> } : { text: "░░░░░", color: colors.textDim };
    }
    const guide = isGuidance(row) ? row : null;
    if (column.id === "trend") {
      const points = trends.get(row.id);
      if (!points) return { text: "" };
      const change = observationChange(row as KpiObservation, observations).value;
      const tone = changeTone(row as KpiObservation, change);
      return { text: "", content: <PriceSparkline priceHistory={points} width={column.width} period="all" trend={tone === "marketUp" ? "positive" : tone === "marketDown" ? "negative" : "neutral"} /> };
    }
    if (column.id === "change") {
      if (guide) return { text: directionLabel(guide), color: toneColor(directionTone(guide), colors), keepColorWhenSelected: guide.direction === "raised" || guide.direction === "cut" };
      const change = observationChange(row as KpiObservation, observations);
      return { text: changeText(change), value: change.value, color: toneColor(changeTone(row as KpiObservation, change.value, change.notMeaningful), colors) };
    }
    if (desktop && column.id === "metric") {
      // The series in plain words: the metric bright, what tells it apart dim. The detail starts from no width and takes
      // what the name leaves, so it gives way first and the name is cut only when it alone does not fit.
      const detail = seriesDetail(row);
      return { text: detail ? `${row.metric.name}  ${detail}` : row.metric.name, content: <Box flexDirection="row" height={1} overflow="hidden" flexShrink={1} minWidth={0}>
        <ClippedText fg={state.selected ? colors.selectedText : colors.textBright} text={row.metric.name} width={column.width} />
        {detail ? <ClippedText fg={state.selected ? colors.selectedText : colors.textDim} lead="  " text={detail} width={column.width} flex="1 1 0%" /> : null}
      </Box> };
    }
    const text = column.id === "metric" && !columns.some((entry) => entry.id === "basis")
      ? [row.metricId === "eps" ? "EPS" : row.metric.name, seriesDetail(row)].filter(Boolean).join(" · ")
      : companyCellText(row, column.id, observations, "sign");
    return { text, ...(column.id === "value" && !guide ? { value: exactObservation(row as KpiObservation) ? (row as KpiObservation).value : observationValue(row as KpiObservation) } : column.id === "actual" ? { value: guide?.actual?.value } : column.id === "issued" || column.id === "published" ? { value: companyCellDay(row, column.id) } : {}),
      color: column.id === "metric" ? colors.textBright : column.id === "value" || column.id === "actual" ? colors.textBright
        : column.id === "outcome" && guide?.actual ? guide.actual.favorable === "beat" ? colors.marketUp : guide.actual.favorable === "miss" ? colors.marketDown : colors.text
        : column.id === "period" || column.id === "basis" || column.id === "scope" || column.id === "issued" || column.id === "published" || column.id === "revision" || column.id === "confidence" ? colors.textDim : colors.text,
      keepColorWhenSelected: column.id === "outcome" && (guide?.actual?.favorable === "beat" || guide?.actual?.favorable === "miss") };
  };
  return <Box width={width} height={height} flexDirection="column">
    {strip}
    {tab === "monthly" && twCode ? <TaiwanMonthlyStockView code={twCode} width={width} height={bodyHeight} focused={focused} />
      : tab === "monthly" && twUsTicker ? <TaiwanUsReadthroughView usTicker={twUsTicker} width={width} height={bodyHeight} focused={focused} />
      : <PaneStatusBody loading={!data && resource.loading} error={!data && resource.error !== KPI_UNAVAILABLE ? resource.error : null}
      empty={!data && resource.error === KPI_UNAVAILABLE} emptyTitle={KPI_UNAVAILABLE} subject="company disclosures">
      {data ? <DataTableStackView<Item> focused={focused} rootWidth={width} rootHeight={bodyHeight} columns={columns} columnDropOrder={tab === "evidence" ? EVIDENCE_COLUMN_DROP_ORDER : undefined} items={items} getItemKey={getId}
        selection={{ kind: "id", selectedId: selected?.id ?? null, getId, onChange: setSelected }}
        onActivate={(item) => item.row ? setOpen(item.row.id) : isNote(item) ? undefined : openUpgrade()} renderCell={renderCell}
        isNavigable={(item) => !isNote(item)} renderSectionHeader={(item) => "note" in item && item.note ? { text: item.note } : null} freezeFirstColumn selectedTextOverridesCellColor showHorizontalScrollbar
        detailOpen={!!openRow} onBack={() => setOpen(null)} detailTitle={openRow ? `${desktop ? seriesName(openRow) : openRow.metric.name} · ${fiscalLabel(openRow)}` : undefined}
        detailScrollRef={detailScrollRef} detailContent={openRow ? <DetailScrollBody ref={detailScrollRef} resetScrollKey={openRow.id}><DisclosureEvidence row={openRow} sourceId={sourceId} onSource={setSource} width={width} /></DetailScrollBody> : null}
        sortColumnId={sort.column} sortDirection={sort.direction} onHeaderClick={(column) => setSort((previous) => ({ column, direction: previous.column === column && previous.direction === "desc" ? "asc" : "desc" }))}
        resetScrollKey={`${mode}:${symbol}:${tab}:${metric}:${activePlot}:${periodView ?? ""}`}
        emptyStateTitle={emptyState.title} emptyStateHint={emptyState.hint}
        rootBefore={<ChartTableHeader width={width} height={bodyHeight} tableRows={items.length} tableColumns={columns} query={query}
          chart={tab === "chart" ? { series, ...(mode === "kpis" ? { xAxis: kpiChart.xAxis, viewport: kpiChart.viewport } : {}), empty: preview ? "Full history is available with Pro." : "History is accumulating. Two comparable disclosures are needed for a trend.",
            formatValue: (value) => selected ? `${valueText(selected, value)}${selected.currency ? ` ${unitLabel(selected)}` : ""}` : String(value),
            formatAxisValue: (value) => selected ? valueText(selected, value) : String(value), remoteKind: "company-disclosure-history", ...link } : null} />}
        bodyAfter={<Box flexDirection="column" width={width}>
          {mode === "guidance" && selected && !columns.some((column) => column.id === "period") ? <Notice tone="muted">{`${seriesName(selected)} · ${fiscalLabel(selected)}`}</Notice> : null}
          {issueNotes.map((note) => <Notice key={note}>{note}</Notice>)}
          {previewNote ? <Notice tone="muted">{previewNote}</Notice> : null}
          {lockedCount && desktop ? <LockedOverlay rows={lockedCount} text={mode === "guidance" ? "Upgrade for revisions and actual results" : "Upgrade for all KPIs and history"} onPress={openUpgrade} /> : null}
        </Box>}
      /> : null}
    </PaneStatusBody>}
  </Box>;
}
