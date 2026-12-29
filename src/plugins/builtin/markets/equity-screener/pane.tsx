import { useAppLanguage } from "../../../../i18n/react";
import { screenHeader, screenHint, screenText } from "./labels";
import { tc, tf } from "../../../../i18n";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Box,
  ScrollBox,
  Text,
  useRendererHost,
  useUiCapabilities,
  type ScrollBoxRenderable,
} from "../../../../ui";
import { withCompanyLogo } from "../../../../components/company-logo";
import {
  Button,
  confirmDialog,
  DataTableStackView,
  DataTableView,
  KeyValueRow,
  Notice,
  PageStackView,
  PaneStatusBody,
  QueryBar,
  TextField,
  usePaneFooter,
  usePaneNoticeFooter,
  usePaneTabs,
  useRowNotes,
  useTableLoadMore,
  type DataTableCell,
  type DataTableColumn,
  type DataTableVisibleRange,
  type SelectControl,
} from "../../../../components";
import {
  useAppSelector,
  useAsyncResource,
  useAutoRefresh,
  usePaneSettingValue,
  usePluginAppActions,
  usePluginPaneState,
  useShortcut,
} from "../../../../public/react";
import { useDialog } from "../../../../ui/dialog";
import { useThemeColors } from "../../../../theme/theme-context";
import { priceColor, shownPriceColor, type ThemeColors } from "../../../../theme/colors";
import { apiClient } from "../../../../api-client";
import {
  LETTER_GRADE_FIELDS,
  MEMBERSHIP_FIELDS,
  NUMERIC_FIELDS,
  type NumericField,
  type ScreenCriterion,
  type ScreenDefinition,
  type ScreenField,
} from "../../../../api-client/equity-screener";
import type { PaneProps } from "../../../../types/plugin";
import { MISSING_VALUE, formatPercentileRank, formatPercentRaw } from "../../../../utils/format";
import { wrapTextLines } from "../../../../utils/text-wrap";
import { EXTENDED_SESSION_LABELS, extendedSessionStateLabel, type ExtendedSession } from "../../../../market-data/market/status";
import { useTickerColumn } from "../../shared/column-fit";
import { useOpenDescription } from "../../shared/open-description";
import { useMembersMenu } from "../../shared/members-menu";
import { useResearchCloudSession } from "../../shared/research-cloud-session";
import { INITIAL_STREAM_RANGE, streamWindowRows } from "../../shared/use-quote-board";
import { useSampledValue } from "../../../../state/hooks/live-ticker-financials";
import { usePlanAccess } from "../../../../api-client/plan-access";
import { useQuoteDelayFooter, SignInWall } from "../../../cloud-ui";
import { CriterionEditor } from "./criterion-editor";
import { ideaMetricSetting, SCREEN_IDEAS, screenIdea } from "./ideas";
import { screenNotices, screenResultInfo } from "./footer";
import { ScreenTickerCheck } from "./ticker-check";
import {
  fetchSavedScreens,
  fetchScreenFields,
  screenerApi,
  validateSavedScreen,
} from "./client";
import {
  columnWidth,
  criterionText as reportCriterion,
  formatCriterion,
  DEFAULT_SCREEN,
  dividendYieldBasis,
  formatScreenMetric,
  formatScreenValue,
  GRADE_DISPLAY_FIELDS,
  MAX_SYMBOL_VALUES,
  gradeRankText,
  metricDate,
  screenAsOfInformative,
  parseScreenDefinition,
  resultFields,
  screenMetricSetting,
  screenColumnLabel,
  screenCurrencyEmpty,
  screenDefinitionKey,
  screenDetailValue,
  screenLabel,
  screenRowId,
  screenSignValue,
  screenListings,
  listingReadNotes,
  screenYtdBase,
  screenShowsStale,
  splitGradeReason,
  STALE_FIGURE_NOTICE,
  pressedScreenSort,
} from "./model";
import { findNamedCollection, readWatchlistArgument } from "../../../../portfolio/collection-name";
import { useScreenResults } from "./results";
import { useRefreshAnchor } from "./refresh-anchor";
import { screenWatchlistList } from "./watchlist";
import { unmatchedCategoryText, unmatchedCategoryValues } from "./categories";
import { liveScreenPlaces, overlayLiveScreenRows, placeLiveScreenRows, screenExtendedMove, screenExtendedSessions, type LiveScreenRow } from "./live";
import { useLiveQuoteEntries } from "../../../../state/hooks/quote-streaming";
import { buildScreenerQuoteTargets } from "../../../../market-data/quotes/screener-live-quotes";
import { useLiveStreamingSetting } from "../../../../state/hooks/live-streaming";
import { dropColumnsToFit, getTableWidth, keepUnfittedTableColumns } from "../../../../components/ui/table-layout";
import {
  activeInValues,
  applyCurrencyFilter,
  applyExchangeFilter,
  applySectorFilter,
  applySortMetric,
  buildCurrencyOptions,
  buildExchangeOptions,
  buildSectorOptions,
  exchangeHomeCurrency,
  groupedFieldOptions,
  isMonetaryField,
  parseEqsArg,
  type ScreenUpdateResult,
} from "./screen-filters";
import { publicTickerKey } from "../../../../utils/exchanges";

/** How often a live sort re-reads the figures it orders by. */
const LIVE_ORDER_SAMPLE_MS = 5_000;
const screenTabs = () => [
  { value: "results", label: screenText("Results") },
  { value: "criteria", label: screenText("Criteria") },
  { value: "saved", label: screenText("Saved") },
  { value: "ideas", label: screenText("Ideas") },
];
/** A criterion as the pane draws it; what it exports and the CLI prints keep the `>=` a shell can type. */
const criterionText = (criterion: ScreenCriterion) => formatCriterion(criterion, screenText).replace(" >= ", " ≥ ").replace(" <= ", " ≤ ");
function criteriaCell(criteria: readonly ScreenCriterion[]) {
  return { text: criteria.map(criterionText).join("; "), value: criteria.map(reportCriterion).join("; ") };
}

const errorText = (error: unknown) =>
  screenText(error instanceof Error ? error.message : "Request failed.");
const date = (value: string | null) => value?.slice(0, 10) ?? MISSING_VALUE;
const rank = (value: number | null) =>
  value == null ? MISSING_VALUE : value.toFixed(0);

const EXTENDED_COLUMN_PREFIX = "ext:";

/**
 * Symbol and name, then the focus metric with its covered-universe percentile and date, then the
 * screen's criteria and context metrics as width allows.
 */
export function resultColumns(
  width: number,
  definition: ScreenDefinition,
  metric: NumericField,
  asOf: boolean,
  extendedSessions: readonly ExtendedSession[] = [],
  ytdBase: string | null = null,
  /** Other metrics `--metric` asked for, shown first after the focus metric. */
  otherMetrics: readonly NumericField[] = [],
): DataTableColumn[] {
  const [focus, ...others] = resultFields(definition, metric, otherMetrics);
  const metricColumn = (field: NumericField, form: "pane" | "compact"): DataTableColumn => {
    const label = screenColumnLabel(field, ytdBase, form);
    const displayLabel = field === "returnYtdPercent" && ytdBase
      ? tf(form === "compact" ? "YTD% {date}" : "YTD% vs {date}", { date: ytdBase })
      : tc("eqs-column:", label);
    return { id: `m:${field}`, label, displayLabel, width: columnWidth(field, displayLabel), align: "right" };
  };
  const extendedColumns = extendedSessions.map((session): DataTableColumn => ({
    id: `${EXTENDED_COLUMN_PREFIX}${session}`,
    ...screenHeader(extendedSessionStateLabel(session)),
    width: 9,
    align: "right",
  }));
  // The extended move reads beside CHG%, or first after the focus metric when that is CHG%.
  const extras = (form: "pane" | "compact") => [
    ...(focus === "changePercent" ? extendedColumns : []),
    ...others.flatMap((field) => field === "changePercent" ? [metricColumn(field, form), ...extendedColumns] : [metricColumn(field, form)]),
  ];
  const build = (
    extra: DataTableColumn[],
    exchange: boolean,
    sector: boolean,
    form: "pane" | "compact",
  ): DataTableColumn[] => [
    { id: "symbol", ...screenHeader("SYMBOL"), width: 8, align: "left" },
    { id: "name", ...screenHeader("NAME"), width: 18, flexGrow: 1, align: "left" },
    ...(exchange ? [{ id: "exchange", ...screenHeader("EXCH"), width: 7, align: "left" as const }] : []),
    ...(sector ? [{ id: "sector", ...screenHeader("SECTOR"), width: 22, align: "left" as const }] : []),
    metricColumn(focus!, form),
    { id: "percentile", ...screenHeader("PCTL"), width: 4, align: "right" },
    ...(asOf ? [{ id: "date", ...screenHeader("AS OF"), width: 10, align: "left" as const }] : []),
    ...extra,
  ];
  // Measured the way the table draws them (header floor, gaps, lead gaps), so a
  // column is only added when it fits whole.
  const fits = (columns: DataTableColumn[]) => getTableWidth(columns) <= width;
  // Columns are chosen with YTD's short header (`YTD% 31 Dec`), which reads
  // `YTD% vs 31 Dec` when that still fits: naming the close never costs a column.
  const compact = extras("compact");
  let shown = 0;
  while (shown < compact.length && fits(build(compact.slice(0, shown + 1), false, false, "compact"))) shown++;
  const exchange = fits(build(compact.slice(0, shown), true, false, "compact"));
  const sector = exchange && fits(build(compact.slice(0, shown), true, true, "compact"));
  const readable = extras("pane");
  const named = build(readable.slice(0, shown), exchange, sector, "pane");
  if (shown === readable.length && exchange && sector && fits(named)) return named;
  const fitted = fits(named) ? named : dropColumnsToFit(build(compact.slice(0, shown), exchange, sector, "compact"), width - 1, ["name", "percentile"]);
  return keepUnfittedTableColumns(fitted, build(readable, true, true, "pane"));
}
/** One cell of the Results table: localized on screen, with English export values only when present. */
export function resultCell(
  row: LiveScreenRow,
  column: Pick<DataTableColumn, "id">,
  metric: NumericField,
  colors: ThemeColors,
  logos = false,
): DataTableCell {
  if (column.id.startsWith(EXTENDED_COLUMN_PREFIX)) {
    // The extended print's move from the close in PRICE and CHG%.
    const move = screenExtendedMove(row, column.id.slice(EXTENDED_COLUMN_PREFIX.length) as ExtendedSession);
    return move == null
      ? { text: MISSING_VALUE, color: colors.textDim }
      : { text: formatPercentRaw(move), color: shownPriceColor(move, 2, colors) };
  }
  const field = column.id.startsWith("m:")
    ? (column.id.slice(2) as NumericField)
    : null;
  if (field) {
    const observation = row.metrics[field];
    // A move by its sign (one that prints 0.0 stays neutral), a grade by its side of the middle.
    const sign = screenSignValue(field, observation.value);
    const change = sign == null ? undefined : priceColor(sign, colors);
    const localized = field === "gradeComposite" || MEMBERSHIP_FIELDS.some((id) => id === field);
    return {
      text: formatScreenMetric(field, observation, row.quotedUnitDivisor, screenText),
      ...(localized && observation.value != null && Number.isFinite(observation.value)
        ? { value: formatScreenMetric(field, observation, row.quotedUnitDivisor) }
        : {}),
      color: observation.state === "stale" ? colors.warning : change,
    };
  }
  const focus = row.metrics[metric];
  if (column.id === "percentile")
    return { text: rank(focus.percentile.value) };
  if (column.id === "date") {
    // Every row's date, a stale one in warning: the column is shown only when the dates differ or one is stale.
    const date = metricDate(focus);
    return { text: date.text, color: focus.state === "stale" ? colors.warning : date.text === MISSING_VALUE ? colors.textMuted : colors.textDim };
  }
  if (column.id === "sector" && row.sector) return { text: screenText(row.sector), value: row.sector };
  if (column.id === "name") return withCompanyLogo({ text: row.name ?? MISSING_VALUE }, row.name ? row : null, logos);
  return { text: String(row[column.id as "symbol"] ?? MISSING_VALUE), ...(column.id === "symbol" ? { listing: publicTickerKey(row.symbol, row.exchange ?? undefined) } : {}) };
}
const loadFields = () => fetchScreenFields();
const criterionRowId = (row: { id: string }) => row.id;
const rowSymbol = (row: { symbol: string }) => row.symbol;
const criterionSignature = (row: { criterion: ScreenCriterion }) => JSON.stringify(row.criterion);
const DETAIL_LABEL_WIDTH = 24;
/** A long note under a value, wrapped to the detail's width rather than cut: one row per line, the label on the first. */
function WrappedDetailRows({ label, text, width }: { label: string; text: string; width: number }) {
  // The detail's padding, the label column and the gap after it.
  const lines = wrapTextLines(text, Math.max(16, width - 2 - DETAIL_LABEL_WIDTH - 1));
  return (
    <>
      {lines.map((line, index) => (
        <KeyValueRow key={index} label={index === 0 ? label : ""} labelWidth={DETAIL_LABEL_WIDTH} value={line} emphasis={false} />
      ))}
    </>
  );
}
function ScreenDetail({
  row,
  width,
  height,
}: {
  row: LiveScreenRow;
  width: number;
  height: number;
}) {
  const locked = NUMERIC_FIELDS.filter((field) => row.metrics[field]?.access === "pro");
  return (
    <ScrollBox width={width} height={height} scrollY>
      <Box paddingX={1} flexDirection="column">
        <KeyValueRow
          label={screenText("Listing")}
          value={`${row.symbol}:${row.exchange}`}
          detail={[row.currency, row.sector && screenText(row.sector), row.industry && screenText(row.industry)].filter(Boolean).join(" \u00b7 ") || MISSING_VALUE}
        />
        {/* What the caller can read first; the fields Gloom Pro unlocks together at the end, named once. */}
        {NUMERIC_FIELDS.filter((field) => row.metrics[field]?.access !== "pro").map((field) => {
          const metric = row.metrics[field];
          const stamp = metricDate(metric);
          // A grade's company note (graded on another line of the company) is said once, above the grades.
          const reason = GRADE_DISPLAY_FIELDS.has(field) ? splitGradeReason(metric.reason).own : metric.reason;
          const company = field === LETTER_GRADE_FIELDS[0] ? splitGradeReason(metric.reason).company : null;
          const extended = field === "changePercent" ? row.extended : undefined;
          const basis = field === "dividendYieldPercent" ? dividendYieldBasis(metric) : null;
          // A grade's rank in its sector and the inputs it read, and its notes: peers, N/M or stale inputs, its company.
          const graded = GRADE_DISPLAY_FIELDS.has(field) && metric.value !== null ? gradeRankText(metric) : null;
          return (
            <Fragment key={field}>
              {company ? <WrappedDetailRows label={screenText("Grades")} text={company} width={width} /> : null}
              <KeyValueRow
                label={screenText(screenLabel(field))}
                labelWidth={24}
                value={screenDetailValue(field, metric, row.quotedUnitDivisor, screenText)}
                detail={
                  metric.value === null
                    ? (reason ?? screenText("unavailable"))
                    : [
                        graded || metric.percentile.value == null ? null : formatPercentileRank(metric.percentile.value),
                        stamp.collected ? tf("collected {date}", { date: stamp.text }) : stamp.text,
                        metric.state === "available" ? null : screenText(metric.state),
                      ].filter(Boolean).join(" \u00b7 ")
                }
              />
              {extended ? (
                // The pre-market, after-hours or overnight print, from the close in Price.
                <KeyValueRow
                  label={EXTENDED_SESSION_LABELS[extended.session]}
                  labelWidth={24}
                  value={`${formatScreenValue("price", extended.price, row.quotedUnitDivisor, row.metrics.price.unit)} ${row.metrics.price.unit}`}
                  detail={`${formatPercentRaw(extended.changePercent)}${extended.mark ? " mid" : ""}`}
                />
              ) : null}
              {basis ? <KeyValueRow label={screenText("Yield basis")} labelWidth={24} value={basis} /> : null}
              {graded ? <WrappedDetailRows label={screenText("Ranked")} text={graded} width={width} /> : null}
              {graded && reason ? <WrappedDetailRows label={screenText("Note")} text={reason} width={width} /> : null}
            </Fragment>
          );
        })}
        {locked.length ? (
          <WrappedDetailRows
            label="Gloom Pro"
            text={tf(locked.length === 1 ? "{count} field needs Gloom Pro: {fields}." : "{count} fields need Gloom Pro: {fields}.", {
              count: locked.length,
              fields: locked.map((field) => screenText(screenLabel(field))).join(", "),
            })}
            width={width}
          />
        ) : null}
      </Box>
    </ScrollBox>
  );
}
export function EquityScreenerPane(props: PaneProps) {
  const session = useResearchCloudSession();
  const [seed] = usePaneSettingValue<string | undefined>(
    "definition",
    undefined,
  );
  // A ready screen from Ideas (`--preset`), which opens on its own metric.
  const [presetId] = usePaneSettingValue<string | undefined>("preset", undefined);
  // An optional exchange shortcut argument, e.g. `EQS HKEX` or `EQS JPX`.
  const [arg] = usePaneSettingValue<string | undefined>("arg", undefined);
  const preset = screenIdea(presetId);
  const argScreen = parseEqsArg(arg);
  let initial: ScreenDefinition;
  try {
    initial = preset?.definition ?? (seed ? parseScreenDefinition(JSON.parse(seed)) : (argScreen ?? DEFAULT_SCREEN));
  } catch (error) {
    return (
      <PaneStatusBody subject={screenText("screen definition")} error={errorText(error)} />
    );
  }
  const argMetric = argScreen && (NUMERIC_FIELDS as readonly string[]).includes(argScreen.sort.field)
    ? (argScreen.sort.field as NumericField)
    : undefined;
  return (
    <EquityScreenView
      key={`${preset?.id ?? seed ?? arg ?? "default"}:${session.requestKey}`}
      {...props}
      initial={initial}
      initialMetric={preset?.metric ?? argMetric ?? "marketCap"}
      initialMetricSetting={preset ? ideaMetricSetting(preset) : undefined}
    />
  );
}
function EquityScreenView({
  width,
  height,
  focused,
  initial,
  initialMetric,
  initialMetricSetting,
}: PaneProps & { initial: ScreenDefinition; initialMetric: NumericField; initialMetricSetting?: string }) {
  const language = useAppLanguage();
  const colors = useThemeColors(),
    dialog = useDialog(),
    host = useRendererHost();
  const isDesktopWeb = useUiCapabilities().nativePaneChrome === true;
  const logos = isDesktopWeb;
  const { notify } = usePluginAppActions();
  const openDescription = useOpenDescription();
  const session = useResearchCloudSession(),
    access = usePlanAccess();
  const [definition, setDefinition] = usePluginPaneState("definition", initial);
  const [metricSetting, setMetric] = usePaneSettingValue<string>(
    "metric",
    initialMetricSetting ?? initialMetric,
  );
  // `--metric trailingPE,dividendYieldPercent` leads with the first and adds the others as columns.
  const [metric, ...otherMetrics] = screenMetricSetting(metricSetting, initialMetric);
  const [mode, setMode] = usePluginPaneState("mode", "results");
  const [selectedId, setSelectedId] = usePluginPaneState<string | null>(
    "selected",
    null,
  );
  const [openId, setOpenId] = usePluginPaneState<string | null>("open", null);
  const [selectedCriterion, setSelectedCriterion] = usePluginPaneState(
    "criterion",
    "0",
  );
  const [editing, setEditing] = useState<number | null>(null);
  const [resultsEditing, setResultsEditing] = useState<number | null>(null);
  const [autoNote, setAutoNote] = useState<string | null>(null);
  const anyEditing = editing !== null || resultsEditing !== null;
  const [savedSelectedId, setSavedSelectedId] = usePluginPaneState<
    string | null
  >("savedSelected", null);
  const [ideaSelectedId, setIdeaSelectedId] = usePluginPaneState(
    "ideaSelected",
    SCREEN_IDEAS[0]!.id,
  );
  const [currentSavedId, setCurrentSavedId] = usePluginPaneState<string | null>(
    "currentSaved",
    null,
  );
  const [saving, setSaving] = useState(false),
    [exporting, setExporting] = useState(false);
  const [saveFocus, setSaveFocus] = useState("name");
  const [saveForm, setSaveForm] = useState(false),
    [name, setName] = useState("");
  // The reader's own screen not kept is theirs to act on; anything else that failed answers the key just pressed.
  const [actionError, setActionError] = useState<{ text: string; unsaved?: string } | null>(null);
  const [check, setCheck] = useState<{
    definition: ScreenDefinition;
    snapshotId?: string;
  } | null>(null);
  const fields = useAsyncResource(loadFields);
  const savedLoader = useCallback(
    () => fetchSavedScreens(),
    [session.requestKey],
  );
  const saved = useAsyncResource(
    access.emailVerified && (mode === "saved" || saveForm) ? savedLoader : null,
  );
  const results = useScreenResults(definition, session.requestKey);
  const data = results.data;
  const snapshotRows = data?.rows ?? [];
  // Price, change, volume and market cap stream for the rows on screen; the
  // screen itself (membership, order, percentiles) stays the snapshot's.
  const liveStreaming = useLiveStreamingSetting();
  const [visibleRange, setVisibleRange] = useState<DataTableVisibleRange>(INITIAL_STREAM_RANGE);
  const streamTargets = useMemo(() => {
    const selectedRow = snapshotRows.find((row) => screenRowId(row) === selectedId);
    return buildScreenerQuoteTargets(streamWindowRows(snapshotRows, visibleRange, selectedRow), selectedRow?.symbol ?? null);
  }, [selectedId, snapshotRows, visibleRange]);
  const { entries: liveEntries } = useLiveQuoteEntries(streamTargets, {
    freshnessScopeKey: `equity-screener:${JSON.stringify(definition)}`,
    liveStreaming,
  });
  const liveRows = useMemo(() => overlayLiveScreenRows(snapshotRows, liveEntries), [liveEntries, snapshotRows]);
  // A sort on a field the quotes move is redone on the figures shown, so the
  // column reads monotone. Re-sorting on every tick would reshuffle rows under
  // the cursor; the order is taken from values sampled every few seconds,
  // and at once when the screen or its pages change, or a row's first quote
  // reprices it (a capture taken as the quotes land reads in order too).
  const quotedRows = useMemo(() => liveRows.reduce((count, row, index) => count + (row !== snapshotRows[index] ? 1 : 0), 0),
    [liveRows, snapshotRows]);
  const orderRows = useSampledValue(
    liveRows,
    LIVE_ORDER_SAMPLE_MS,
    `${data?.snapshot?.id ?? ""}:${JSON.stringify(definition.sort)}:${snapshotRows.length}:${quotedRows}`,
  );
  const places = useMemo(() => liveScreenPlaces(orderRows, definition.sort), [definition.sort, orderRows]);
  const rows = useMemo(() => placeLiveScreenRows(liveRows, places), [liveRows, places]);
  const { anchor: refreshAnchor, release: releaseRefreshAnchor } = useRefreshAnchor(data?.snapshot?.id ?? null, rows, visibleRange.start);
  const opened = openId ? rows.find((row) => screenRowId(row) === openId) : undefined;
  const selected =
    opened ?? rows.find((row) => screenRowId(row) === selectedId) ?? rows[0];
  const currentSaved = saved.data?.find((row) => row.id === currentSavedId);
  // The pane menu's Save to Watchlist… takes the matches loaded, in the order shown (the first page is 100). A live
  // quote changes the rows but not who they are, so the menu is rebuilt only when the order does.
  const shownOrder = useMemo(() => [...places.keys()].join(" "), [places]);
  const watchlistList = useMemo(
    () => mode === "results" && !openId && data && screenDefinitionKey(data.definition) === screenDefinitionKey(definition)
      ? screenWatchlistList({ definition, rows, matched: data.universe.matched, savedName: currentSaved?.name })
      : null,
    [currentSaved?.name, data, definition, mode, openId, shownOrder],
  );
  useMembersMenu("equity-screener:watchlist", watchlistList);
  // A watchlist's name typed for the symbol field reads as its symbols, as `fn EQS` reads it.
  const watchlists = useAppSelector((state) => state.config.watchlists);
  const tickers = useAppSelector((state) => state.tickers);
  const readWatchlist = useCallback((typed: string) => {
    const watchlist = findNamedCollection(watchlists, typed);
    if (!watchlist) return null;
    const members = screenListings([...tickers.values()]
      .filter((ticker) => ticker.metadata.watchlists.includes(watchlist.id))
      .map((ticker) => ticker.metadata));
    return members.length ? readWatchlistArgument(typed, watchlist, members, MAX_SYMBOL_VALUES) : null;
  }, [tickers, watchlists]);
  // How a saved criterion read a watchlist's name stays on its row until the criterion changes.
  const criterionRows = useMemo(
    () => definition.criteria.map((criterion, index) => ({ id: String(index), criterion })),
    [definition.criteria],
  );
  const criterionNotes = useRowNotes<(typeof criterionRows)[number], string>(criterionRows, {
    key: criterionRowId,
    signature: criterionSignature,
  });
  const selectedSaved =
    saved.data?.find((row) => row.id === savedSelectedId) ?? saved.data?.[0];
  useEffect(() => {
    if (
      openId &&
      data &&
      !opened &&
      data.nextCursor &&
      !results.loading &&
      !results.loadingMore
    )
      results.loadMore();
  }, [
    openId,
    data,
    opened,
    results.loading,
    results.loadingMore,
    results.loadMore,
  ]);
  const tableScroll = useRef<ScrollBoxRenderable>(null);
  const queryControl = useRef<SelectControl>(null);
  const loadMoreNearEnd = useTableLoadMore(
    tableScroll,
    !opened && !results.loading && !results.loadingMore && !!data?.nextCursor,
    results.loadMore,
  );
  const loadMore = useCallback((source?: "programmatic" | "user") => {
    if (source === "user") releaseRefreshAnchor();
    loadMoreNearEnd();
  }, [loadMoreNearEnd, releaseRefreshAnchor]);
  const metricFields = fields.data?.fields.filter((field) => field.kind === "number") ?? [];
  // AS OF earns its column when it says something on the rows drawn (screenAsOfInformative).
  const staleFocus = useMemo(() => screenAsOfInformative(rows, metric), [metric, rows]);
  // A pre-market, after-hours or overnight column only while a row has such a print.
  const extendedSessions = useMemo(() => screenExtendedSessions(rows), [rows]);
  // YTD names the close it is measured from, `31 Dec`.
  const assembledAt = data?.snapshot?.assembledAt;
  const ytdBase = useMemo(() => screenYtdBase(snapshotRows, assembledAt), [assembledAt, snapshotRows]);
  // A screen its currency emptied says so, not that no company matches.
  const currencyEmpty = data && data.rows.length === 0 ? screenCurrencyEmpty(data.definition, data.universe, tf) : null;
  // A criterion's name that matches nothing (`Utility`) says so with the names it was likely meant as.
  const unmatchedNames = data && data.rows.length === 0
    ? unmatchedCategoryValues(data.definition, data).map(unmatchedCategoryText).join(" ") || null
    : null;
  // A symbol longer than the column's set width shows whole out of the name's spare cells.
  const columns = useTickerColumn(resultColumns(width, definition, metric, staleFocus, extendedSessions, ytdBase, otherMetrics), rows, rowSymbol, width, "symbol");
  // The amber cells' legend, among the notices while one is drawn.
  const staleShown = useMemo(() => screenShowsStale(
    rows,
    columns.flatMap((column) => (column.id.startsWith("m:") ? [column.id.slice(2) as NumericField] : [])),
    columns.some((column) => column.id === "date") ? metric : null,
  ), [columns, metric, rows]);
  const exchangeOptions = useMemo(
    () => buildExchangeOptions(data?.universe.exchanges),
    [data?.universe.exchanges, language],
  );
  const sectorOptions = useMemo(
    () => buildSectorOptions(data?.universe.sectors),
    [data?.universe.sectors, language],
  );
  const currencySelectOptions = useMemo(() => {
    const codes = buildCurrencyOptions([
      ...(definition.currency ? [definition.currency] : []),
      ...(data?.universe.currencies ?? []),
    ]);
    return [
      { value: "all", label: screenText("All currencies") },
      ...codes.map((entry) => ({ value: entry.value, label: entry.label })),
    ];
  }, [data?.universe.currencies, definition.currency, language]);
  const selectedExchanges = useMemo(() => activeInValues(definition, "exchange"), [definition]);
  const selectedSectors = useMemo(() => activeInValues(definition, "sector"), [definition]);
  const metricOptions = useMemo(
    () => metricFields.length
      ? groupedFieldOptions(metricFields).map((option) => ({
          ...option,
          value: option.value as NumericField,
        }))
      : [{ value: metric, label: screenText(screenLabel(metric)) }],
    [metric, metricFields, language],
  );
  const watchlistNames = useMemo(() => watchlists.map((watchlist) => watchlist.name), [watchlists]);
  // Criteria not already represented by the Exchange / Sector top-bar menus appear as editable pills in the strip.
  const extraCriteria = useMemo(
    () => definition.criteria
      .map((criterion, index) => ({ criterion, index }))
      .filter(({ criterion }) => !(criterion.op === "in" && (criterion.field === "exchange" || criterion.field === "sector"))),
    [definition.criteria],
  );
  const apply = (next: ScreenDefinition) => {
    try {
      setDefinition(parseScreenDefinition(next));
      setOpenId(null);
      setCheck(null);
      setActionError(null);
      setAutoNote(null);
    } catch (error) {
      setActionError({ text: errorText(error) });
    }
  };
  const applyUpdate = (result: ScreenUpdateResult) => {
    if (result.nextMetric) setMetric(result.nextMetric);
    apply(result.definition);
    if (result.note) setAutoNote(result.note);
  };
  const commitCriterion = (targetIndex: number, criterion: ScreenCriterion, note: string | null) => {
    if (criterion.field === "exchange" && criterion.op === "in" && "value" in criterion && Array.isArray(criterion.value)) {
      const baseCriteria = targetIndex >= 0
        ? definition.criteria.filter((_, idx) => idx !== targetIndex)
        : definition.criteria;
      applyUpdate(applyExchangeFilter(
        { ...definition, criteria: baseCriteria },
        criterion.value as string[],
        data?.universe.currencies,
      ));
      return;
    }
    const criteria = [...definition.criteria];
    if (targetIndex < 0) criteria.push(criterion);
    else criteria[targetIndex] = criterion;
    let nextCurrency = definition.currency;
    let currencyNote: string | null = null;
    if (nextCurrency === null && "value" in criterion && isMonetaryField(criterion.field)) {
      const homeCurrencies = [...new Set(selectedExchanges.map(exchangeHomeCurrency).filter((code): code is string => !!code))];
      nextCurrency = homeCurrencies.length === 1 ? homeCurrencies[0]! : "USD";
      currencyNote = tf("Currency set to {currency} for monetary filter.", { currency: nextCurrency });
    }
    apply({ ...definition, currency: nextCurrency, criteria });
    if (currencyNote) setAutoNote(currencyNote);
    criterionNotes.setNote(String(targetIndex < 0 ? criteria.length - 1 : targetIndex), note);
  };
  const removeCriterionAt = (index: number) => {
    apply({
      ...definition,
      criteria: definition.criteria.filter((_, idx) => idx !== index),
    });
    setResultsEditing((current) => {
      if (current === null || current < 0) return current;
      if (current === index) return null;
      return current > index ? current - 1 : current;
    });
  };
  const clearAllFilters = () => {
    apply({ ...definition, criteria: [] });
    setResultsEditing(null);
  };
  const switchMode = (next: string) => {
    setMode(next);
    setEditing(null);
    setResultsEditing(null);
    setSaveForm(false);
    setCheck(null);
    setActionError(null);
    setAutoNote(null);
  };
  const research = () => {
    if (selected) openDescription(selected.symbol, selected.exchange);
  };
  const startCheck = () => {
    setCheck({
      definition,
      snapshotId: data?.snapshot && screenDefinitionKey(data.definition) === screenDefinitionKey(definition)
        ? data.snapshot.id
        : undefined,
    });
    setActionError(null);
  };
  const checkHint = { id: "check", key: "t", label: screenHint("Check ticker", "check ticker"), title: screenText("Check ticker"), onPress: startCheck, disabled: false };
  const startSave = () => {
    if (!access.emailVerified) { switchMode("saved"); return; }
    setName(currentSaved?.name ?? "");
    setSaveForm(true);
    setSaveFocus("name");
    setActionError(null);
  };
  const save = async (copy = false) => {
    if (saving || !name.trim()) return;
    setSaving(true);
    setActionError(null);
    const requestSession = session.requestKey;
    try {
      const entry = validateSavedScreen(
        currentSaved && !copy
          ? await screenerApi.update(
              currentSaved.id,
              currentSaved.revision,
              name.trim(),
              definition,
            )
          : await screenerApi.create(
              name.trim(),
              definition,
            ),
      );
      if (
        requestSession !==
        JSON.stringify([
          apiClient.getCurrentUser()?.id ?? null,
          access.emailVerified,
        ])
      )
        return;
      setCurrentSavedId(entry.id);
      setSavedSelectedId(entry.id);
      setSaveForm(false);
      setMode("saved");
      await saved.reloadAndWait();
      notify({ body: tf("Saved {name}", { name: entry.name }), type: "success" });
    } catch (error) {
      setActionError({ text: errorText(error), unsaved: "Screen not saved" });
    } finally {
      setSaving(false);
    }
  };
  const removeSaved = async () => {
    const entry = selectedSaved;
    if (!entry || saving) return;
    const confirmed = await confirmDialog(dialog, {
      closeOnClickOutside: false,
      title: screenText("Delete saved screen?"),
      body: [entry.name],
      confirmLabel: screenText("Delete"),
    });
    if (!confirmed) return;
    setSaving(true);
    try {
      await screenerApi.remove(entry.id, entry.revision);
      await saved.reloadAndWait();
      if (currentSavedId === entry.id) setCurrentSavedId(null);
      notify({ body: screenText("Screen deleted"), type: "success" });
    } catch (error) {
      setActionError({ text: errorText(error), unsaved: "Screen not deleted" });
    } finally {
      setSaving(false);
    }
  };
  const exportAll = async () => {
    if (!data?.snapshot || exporting) return;
    setExporting(true);
    setActionError(null);
    try {
      if (!host.saveTextFile)
        throw new Error("File export is unavailable in this renderer.");
      const file = await screenerApi.export(
        data.definition,
        data.snapshot.id,
      );
      if (file.snapshotId !== data.snapshot.id || typeof file.csv !== "string")
        throw new Error("Export snapshot did not match the displayed screen.");
      const location = await host.saveTextFile({
        name: file.filename,
        text: file.csv,
        mimeType: "text/csv",
      });
      notify({ body: tf("Exported {location}", { location }), type: "success" });
    } catch (error) {
      setActionError({ text: errorText(error) });
    } finally {
      setExporting(false);
    }
  };
  useAutoRefresh(results.updatedAt, results.load);
  const openQueryControl = () => queryControl.current?.open();
  const hints =
    saveForm || anyEditing || check || mode === "ideas"
      ? []
      : mode === "criteria"
        ? [
            {
              id: "add",
              key: "a",
              label: screenHint("Add filter", "dd filter"),
              onPress: () => setEditing(-1),
              disabled: !fields.data || definition.criteria.length >= 20,
            },
            ...(fields.data
              ? [{ id: "currency", key: "c", label: screenHint("Currency", "urrency"), onPress: openQueryControl }]
              : []),
            {
              id: "remove",
              key: "d",
              label: screenHint("Delete filter", "elete filter"),
              onPress: () => removeCriterionAt(Number(selectedCriterion)),
              disabled: !definition.criteria.length,
            },
            checkHint,
          ]
        : mode === "saved"
          ? [
              {
                id: "delete",
                key: "d",
                label: screenHint("Delete", "elete"),
                onPress: () => {
                  void removeSaved();
                },
                disabled: !selectedSaved || saving,
              },
            ]
          : [
              ...(!opened
                ? [
                    {
                      id: "add-filter",
                      key: "a",
                      label: screenHint("Add filter", "dd filter"),
                      onPress: () => setResultsEditing(-1),
                      disabled: !fields.data || definition.criteria.length >= 20,
                    },
                  ]
                : []),
              // The ranking metric's menu; the query bar hides while a row is open.
              ...(data && !opened
                ? [{ id: "metric", key: "m", label: screenHint("Metric", "etric"), onPress: openQueryControl }]
                : []),
              { id: "save", key: "s", label: screenHint("Save screen", "ave screen"), onPress: startSave },
              checkHint,
              {
                id: "export",
                key: "x",
                label: screenHint("Export All", "port all"),
                title: screenText("Export All"),
                onPress: () => {
                  void exportAll();
                },
                disabled: !data?.snapshot || exporting,
              },
              {
                id: "research",
                key: "o",
                label: screenHint("Open research", "pen research"),
                onPress: research,
                disabled: !selected,
              },
            ];
  // Signed out or free, the quotes streamed over the snapshot's rows are delayed ones.
  const quoteDelay = useQuoteDelayFooter(Array.from(liveEntries.values(), (entry) => entry.data ?? entry.lastGoodData), "screener-delay");
  usePaneFooter(
    "equity-screener",
    () => check ? null : ({
      info: [
        ...(results.loading || results.loadingMore
          ? [
              {
                id: "loading",
                progress: true,
                parts: [
                  {
                    text: screenText(results.loadingMore ? "loading more" : "loading screen"),
                    tone: "muted" as const,
                  },
                ],
              },
            ]
          : []),
        ...screenResultInfo(data),
        ...(saving || exporting
          ? [
              {
                id: "busy",
                parts: [
                  {
                    text: screenText(saving ? "saving" : "exporting"),
                    tone: "muted" as const,
                  },
                ],
              },
            ]
          : []),
        // The save form says it beside its button.
        ...(actionError && !saveForm
          ? [
              {
                id: "action-error",
                inWords: actionError.unsaved ? "act-now" as const : "answer" as const,
                parts: [{ text: actionError.unsaved ? `${screenText(actionError.unsaved)}: ${actionError.text}` : actionError.text, tone: "warning" as const }],
                ...(actionError.unsaved ? { variants: [[{ text: screenText(actionError.unsaved), tone: "warning" as const }]] } : {}),
              },
            ]
          : []),
        ...(quoteDelay ? [quoteDelay] : []),
      ],
      hints,
    }),
    [
      quoteDelay,
      results.loading,
      results.loadingMore,
      data,
      saving,
      exporting,
      hints,
      check,
      actionError,
      saveForm,
    ],
  );
  usePaneNoticeFooter({
    registrationId: "equity-screener:notices",
    focused,
    enabled: !check,
    notices: [
      ...screenNotices(data?.warnings).map(screenText),
      ...screenNotices(opened?.warnings),
      ...(staleShown ? [screenText(STALE_FIGURE_NOTICE)] : []),
      ...[
        results.error && screenText(results.error),
        fields.error && screenText(fields.error),
        mode === "saved" ? saved.error : null,
      ].filter((value): value is string => !!value),
    ],
  });
  useShortcut(
    (event) => {
      if (!saveForm) return;
      const ring = [
        "name",
        "save",
        ...(currentSaved ? ["copy"] : []),
        "cancel",
      ];
      if (event.name === "tab") {
        event.preventDefault();
        event.stopPropagation();
        setSaveFocus((current) => ring[(ring.indexOf(current) + (event.shift ? -1 : 1) + ring.length) % ring.length]!);
      } else if (event.name === "escape") {
        event.preventDefault();
        event.stopPropagation();
        setSaveForm(false);
      } else if (
        ["enter", "return"].includes(event.name ?? "") &&
        !event.targetEditable
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (saveFocus === "cancel") setSaveForm(false);
        else void save(saveFocus === "copy");
      }
    },
    {
      enabled: focused && saveForm,
      allowEditable: true,
      phase: "before",
      scope: "equity-screen-save",
    },
  );
  useShortcut((event) => {
    if (
      !focused ||
      event.targetEditable ||
      event.ctrl ||
      event.meta ||
      check ||
      anyEditing
    )
      return;
    if (saveForm) {
      if (event.name === "escape") {
        event.preventDefault();
        setSaveForm(false);
      }
      return;
    }
    if (event.name === "r") {
      event.preventDefault();
      results.load();
      if (mode === "saved") saved.reload();
      return;
    }
    // Hint keys are single unmodified letters.
    const hint = event.shift || event.alt || event.super ? undefined : hints.find(
      (hint) => hint.key === event.name && !hint.disabled,
    );
    if (hint) {
      event.preventDefault();
      hint.onPress();
    }
  });
  const { strip: tabStrip, rows: tabRows } = usePaneTabs({
    tabs: screenTabs(),
    activeValue: mode,
    onSelect: switchMode,
    focused: focused && !saveForm && !anyEditing && !check,
    dense: true,
  });
  const bodyHeight = Math.max(5, height - 1 - tabRows);
  const saveContent = !access.emailVerified ? (
    <SignInWall
      placement="eqs-save-signin"
      action={screenText("save and open your screens")}
      needsVerification={session.needsVerification}
    />
  ) : (
    <Box paddingX={1} paddingTop={1} flexDirection="column" gap={1}>
      <TextField
        label={screenText("Screen name")}
        value={name}
        onChange={setName}
        onSubmit={() => {
          void save();
        }}
        focused={focused && saveFocus === "name"}
        onMouseDown={() => setSaveFocus("name")}
        width={Math.min(45, width - 4)}
      />
      {actionError ? (
        <Notice tone="negative">{actionError.text}</Notice>
      ) : null}
      <Box flexDirection="row" gap={1}>
        <Button
          label={screenText(currentSaved ? "Update screen" : "Save screen")}
          variant="primary"
          active={focused && saveFocus === "save"}
          disabled={saving || !name.trim()}
          onPress={() => {
            void save();
          }}
        />
        {currentSaved ? (
          <Button
            label={screenText("Save copy")}
            variant="secondary"
            active={focused && saveFocus === "copy"}
            disabled={saving || !name.trim()}
            onPress={() => {
              void save(true);
            }}
          />
        ) : null}
        <Button
          label={screenText("Cancel")}
          variant="secondary"
          active={focused && saveFocus === "cancel"}
          onPress={() => setSaveForm(false)}
        />
      </Box>
    </Box>
  );
  const editingCriterion =
    editing !== null && editing >= 0 ? definition.criteria[editing] : undefined;
  const resultsEditingCriterion =
    resultsEditing !== null && resultsEditing >= 0 ? definition.criteria[resultsEditing] : undefined;
  const body =
    mode === "criteria" ? (
      <PaneStatusBody
        loading={fields.loading && !fields.data}
        error={!fields.data && fields.error ? screenText(fields.error) : null}
        subject={screenText("screen fields")}
      >
        {fields.data ? (
          <PageStackView
            focused={focused && !saveForm}
            detailOpen={editing !== null}
            onBack={() => setEditing(null)}
            detailTitle={
              editingCriterion ? criterionText(editingCriterion) : screenText("New filter")
            }
            detailContent={
              editing !== null ? (
                <CriterionEditor
                  key={editing}
                  fields={fields.data.fields}
                  value={editingCriterion ?? null}
                  universe={data?.universe}
                  watchlistNames={watchlistNames}
                  focused={focused}
                  width={width}
                  readWatchlist={readWatchlist}
                  onCancel={() => setEditing(null)}
                  onDelete={editing >= 0 ? () => { removeCriterionAt(editing); setEditing(null); } : undefined}
                  onSave={(criterion, note) => {
                    commitCriterion(editing, criterion, note);
                    setEditing(null);
                  }}
                />
              ) : null
            }
            rootContent={
              <>
                <QueryBar
                  width={width}
                  filters={[
                    {
                      id: "exchange",
                      kind: "multi",
                      label: screenText("Exchange"),
                      values: selectedExchanges,
                      emptyLabel: screenText("All"),
                      options: exchangeOptions,
                      onChange: (next) =>
                        applyUpdate(applyExchangeFilter(definition, next, data?.universe.currencies)),
                    },
                    {
                      id: "sector",
                      kind: "multi",
                      label: screenText("Sector"),
                      values: selectedSectors,
                      emptyLabel: screenText("All"),
                      options: sectorOptions,
                      onChange: (next) => apply(applySectorFilter(definition, next)),
                    },
                    {
                      id: "currency",
                      label: screenText("Currency"),
                      controlRef: queryControl,
                      value: definition.currency ?? "all",
                      defaultValue: "all",
                      options: currencySelectOptions,
                      onChange: (value: string) =>
                        applyUpdate(applyCurrencyFilter(definition, value === "all" ? null : value)),
                    },
                  ]}
                />
                <Box
                  paddingX={1}
                  flexDirection="row"
                  flexWrap="wrap"
                  columnGap={1}
                  rowGap={isDesktopWeb ? 1 : 0}
                  alignItems="center"
                >
                  <Button
                    label={screenText("+ Add filter")}
                    variant="secondary"
                    compact
                    disabled={!fields.data || definition.criteria.length >= 20}
                    onPress={() => setEditing(-1)}
                  />
                  {definition.criteria.length > 0 ? (
                    <Button
                      label={screenText("Clear all")}
                      variant="plain"
                      compact
                      onPress={clearAllFilters}
                    />
                  ) : null}
                  {autoNote ? <Text fg={colors.textDim}>{autoNote}</Text> : null}
                </Box>
                <DataTableView
                  columns={[
                    {
                      id: "criterion",
                      ...screenHeader("CRITERION"),
                      width: 20,
                      flexGrow: 1,
                      align: "left",
                    },
                    // Each criterion's ×, as each Results filter chip has one.
                    { id: "remove", label: "", width: 1, align: "right" },
                  ]}
                  items={criterionRows}
                  focused={focused && editing === null && !saveForm}
                  rootWidth={width}
                  rootHeight={Math.max(4, bodyHeight - 2)}
                  getItemKey={(row) => row.id}
                  selection={{
                    kind: "id",
                    selectedId: selectedCriterion,
                    getId: (row) => row.id,
                    onChange: setSelectedCriterion,
                  }}
                  onActivate={(row) => setEditing(Number(row.id))}
                  renderCell={(row, column) => {
                    if (column.id === "remove")
                      return {
                        text: "×",
                        color: colors.textDim,
                        onMouseDown: (event: { stopPropagation?: () => void; preventDefault?: () => void }) => {
                          event?.stopPropagation?.();
                          event?.preventDefault?.();
                          removeCriterionAt(Number(row.id));
                        },
                      };
                    // A symbol criterion also says which listed members the screener matched as another line, or not at all.
                    const listed = row.criterion.field === "symbol" && data
                      && screenDefinitionKey(data.definition) === screenDefinitionKey(definition)
                      ? listingReadNotes(data.listings?.filter((read) => "value" in row.criterion && (row.criterion.value as readonly unknown[]).includes(read.value)), data.definition.currency)
                      : [];
                    const note = [criterionNotes.noteFor(row), ...listed].filter(Boolean).join(" ");
                    return { text: criterionText(row.criterion), value: reportCriterion(row.criterion), ...(note ? { note } : {}) };
                  }}
                  sortColumnId={null}
                  sortDirection="asc"
                  emptyStateTitle={screenText("No criteria. All covered equities match.")}
                />
              </>
            }
          />
        ) : null}
      </PaneStatusBody>
    ) : mode === "ideas" ? (
      <DataTableView
        columns={[
          { id: "name", ...screenHeader("SCREEN"), width: 28, align: "left" },
          { id: "criteria", ...screenHeader("CRITERIA"), width: 20, flexGrow: 1, align: "left" },
        ]}
        items={SCREEN_IDEAS}
        focused={focused && !saveForm}
        rootWidth={width}
        rootHeight={bodyHeight}
        getItemKey={(row) => row.id}
        selection={{
          kind: "id",
          selectedId: ideaSelectedId,
          getId: (row) => row.id,
          onChange: setIdeaSelectedId,
        }}
        onActivate={(row) => {
          setMetric(ideaMetricSetting(row));
          apply(row.definition);
          setCurrentSavedId(null);
          setMode("results");
        }}
        renderCell={(row, column) => column.id === "name"
          ? { text: tc("eqs-idea:", row.name), value: row.name }
          : criteriaCell(row.definition.criteria)}
        sortColumnId={null}
        sortDirection="asc"
        emptyStateTitle={screenText("No ideas.")}
      />
    ) : mode === "saved" ? (
      !access.emailVerified ? (
        <SignInWall
          placement="eqs-signin"
          action={screenText("save and open your screens")}
          needsVerification={session.needsVerification}
        />
      ) : (
        <PaneStatusBody
          loading={saved.loading && !saved.data}
          error={!saved.data && saved.error ? screenText(saved.error) : null}
          subject={screenText("saved screens")}
        >
          <DataTableView
            columns={[
              { id: "name", ...screenHeader("SCREEN"), width: 28, align: "left" },
              {
                id: "criteria",
                ...screenHeader("CRITERIA"),
                width: 20,
                flexGrow: 1,
                align: "left",
              },
              { id: "updatedAt", ...screenHeader("UPDATED"), width: 11, align: "left" },
            ]}
            items={saved.data ?? []}
            focused={focused && !saveForm}
            rootWidth={width}
            rootHeight={bodyHeight}
            getItemKey={(row) => row.id}
            selection={{
              kind: "id",
              selectedId: selectedSaved?.id ?? null,
              getId: (row) => row.id,
              onChange: setSavedSelectedId,
            }}
            onActivate={(row) => {
              apply(row.definition);
              setCurrentSavedId(row.id);
              setMode("results");
            }}
            renderCell={(row, column) => {
              if (column.id === "name") return { text: row.name };
              if (column.id === "updatedAt") return { text: date(row.updatedAt) };
              return criteriaCell(row.definition.criteria);
            }}
            sortColumnId={null}
            sortDirection="asc"
            emptyStateTitle={screenText("No saved screens.")}
          />
        </PaneStatusBody>
      )
    ) : (
      // Top filter bar + visible active criteria strip + optional inline editor stay above results.
      <>
        {!opened ? (
          <>
            <QueryBar
              width={width}
              filters={[
                {
                  id: "exchange",
                  kind: "multi",
                  label: screenText("Exchange"),
                  values: selectedExchanges,
                  emptyLabel: screenText("All"),
                  options: exchangeOptions,
                  onChange: (next) =>
                    applyUpdate(applyExchangeFilter(definition, next, data?.universe.currencies)),
                },
                {
                  id: "sector",
                  kind: "multi",
                  label: screenText("Sector"),
                  values: selectedSectors,
                  emptyLabel: screenText("All"),
                  options: sectorOptions,
                  onChange: (next) => apply(applySectorFilter(definition, next)),
                },
                {
                  id: "currency",
                  label: screenText("Currency"),
                  value: definition.currency ?? "all",
                  defaultValue: "all",
                  options: currencySelectOptions,
                  onChange: (value: string) =>
                    applyUpdate(applyCurrencyFilter(definition, value === "all" ? null : value)),
                },
                {
                  id: "metric",
                  label: screenText("Metric"),
                  controlRef: queryControl,
                  value: metric,
                  options: metricOptions,
                  onChange: (value: string) => {
                    const nextMetric = value as NumericField;
                    setMetric(nextMetric);
                    applyUpdate(applySortMetric(definition, nextMetric));
                  },
                },
              ]}
            />
            <Box
              paddingX={1}
              flexDirection="row"
              flexWrap="wrap"
              columnGap={1}
              rowGap={isDesktopWeb ? 1 : 0}
              alignItems="center"
            >
              {/* Whole words and whole chips: a narrow pane wraps them onto the next line, never cuts them. */}
              <Box flexShrink={0}>
                <Text fg={colors.textDim}>{screenText("Filters:")}</Text>
              </Box>
              {extraCriteria.map(({ criterion, index }) => {
                const label = criterionText(criterion);
                return (
                  // The terminal's compact chip has no inset, so a column keeps its threshold off the ×.
                  <Box key={`${index}:${label}`} flexDirection="row" alignItems="center" flexShrink={0} columnGap={isDesktopWeb ? 0 : 1}>
                    <Button
                      label={label}
                      variant={resultsEditing === index ? "primary" : "ghost"}
                      compact
                      title={screenText("Click to edit filter")}
                      onPress={() => setResultsEditing(resultsEditing === index ? null : index)}
                    />
                    <Button
                      label={tf("Remove {filter}", { filter: label })}
                      displayLabel="×"
                      variant="plain"
                      compact
                      title={tf("Remove {filter}", { filter: label })}
                      onPress={() => removeCriterionAt(index)}
                    />
                  </Box>
                );
              })}
              <Button
                label={screenText(resultsEditing === -1 ? "Close filter" : "+ Add filter")}
                variant={resultsEditing === -1 ? "primary" : "secondary"}
                compact
                disabled={!fields.data || definition.criteria.length >= 20}
                onPress={() => setResultsEditing(resultsEditing === -1 ? null : -1)}
              />
              {extraCriteria.length > 0 ? (
                <Button
                  label={screenText("Clear all")}
                  variant="plain"
                  compact
                  onPress={clearAllFilters}
                />
              ) : null}
              {autoNote ? <Text fg={colors.textDim}>{autoNote}</Text> : null}
            </Box>
            {resultsEditing !== null && fields.data ? (
              <CriterionEditor
                key={`results:${resultsEditing}`}
                inline
                fields={fields.data.fields}
                value={resultsEditingCriterion ?? null}
                universe={data?.universe}
                watchlistNames={watchlistNames}
                focused={focused && !saveForm && !check}
                width={width}
                readWatchlist={readWatchlist}
                onCancel={() => setResultsEditing(null)}
                onDelete={resultsEditing >= 0 ? () => removeCriterionAt(resultsEditing) : undefined}
                onSave={(criterion, note) => {
                  commitCriterion(resultsEditing, criterion, note);
                  setResultsEditing(null);
                }}
              />
            ) : null}
          </>
        ) : null}
        <PaneStatusBody
          loading={results.loading && !data}
          error={!data && results.error ? screenText(results.error) : null}
          subject={screenText("equity screen")}
        >
          <DataTableStackView
            columns={columns}
            items={rows}
            focused={focused && !saveForm && !anyEditing}
            rootWidth={width}
            rootHeight={Math.max(4, bodyHeight - (opened ? 0 : resultsEditing !== null ? 9 : 2))}
            scrollRef={tableScroll}
            onBodyScrollActivity={loadMore}
            scrollToIndex={refreshAnchor?.index}
            scrollToIndexAlign={refreshAnchor ? "start" : "nearest"}
            scrollToIndexVersion={refreshAnchor?.version ?? 0}
            resetScrollKey={JSON.stringify(definition)}
            visibleRangeKey={JSON.stringify(definition)}
            onVisibleRangeChange={setVisibleRange}
            getItemKey={screenRowId}
            selection={{
              kind: "id",
              selectedId: selectedId ?? (rows[0] ? screenRowId(rows[0]) : null),
              getId: screenRowId,
              onChange: setSelectedId,
            }}
            onActivate={(row) => setOpenId(screenRowId(row))}
            detailOpen={!!opened}
            onBack={() => setOpenId(null)}
            detailTitle={opened?.name ?? opened?.symbol}
            detailContent={
              opened ? (
                <ScreenDetail
                  row={opened}
                  width={width}
                  height={bodyHeight - 2}
                />
              ) : null
            }
            renderCell={(row, column) => resultCell(row, column, metric, colors, logos)}
            sortColumnId={
              (NUMERIC_FIELDS as readonly string[]).includes(definition.sort.field)
                ? `m:${definition.sort.field}`
                : definition.sort.field
            }
            sortDirection={definition.sort.direction}
            onHeaderClick={(id) => {
              const field = id.startsWith("m:")
                ? (id.slice(2) as NumericField)
                : id === "percentile" || id === "date"
                  ? metric
                  : ["symbol", "sector", "exchange"].includes(id)
                    ? (id as ScreenField)
                    : null;
              if (!field) return;
              const nextSort = pressedScreenSort(definition.sort, field);
              if ((NUMERIC_FIELDS as readonly string[]).includes(field)) {
                setMetric(field as NumericField);
                applyUpdate(applySortMetric(definition, field as NumericField, nextSort.direction));
              } else {
                apply({ ...definition, sort: nextSort });
              }
            }}
            emptyStateTitle={(unmatchedNames ? null : currencyEmpty?.title) ?? screenText("No equities match this screen.")}
            emptyStateHint={unmatchedNames
              ?? (currencyEmpty ? `${currencyEmpty.detail} ${tf("Choose {currency} to screen in the base currency.", { currency: currencyEmpty.base.currency! })}` : undefined)}
          />
        </PaneStatusBody>
      </>
    );
  return (
    <Box width={width} height={height} flexDirection="column">
      {tabStrip}
      <PageStackView
        focused={focused}
        detailOpen={saveForm || !!check}
        onBack={() => { setSaveForm(false); setCheck(null); }}
        detailTitle={screenText(check ? "Check ticker" : "Save screen")}
        rootContent={body}
        detailContent={check ? (
          <ScreenTickerCheck
            definition={check.definition}
            snapshotId={check.snapshotId}
            width={width}
            height={bodyHeight - 1}
            focused={focused}
          />
        ) : saveForm ? saveContent : null}
      />
    </Box>
  );
}
