import { statName, statText } from "./display";
import { useAppLanguage } from "../../../../i18n/react";
import { displayCell, localizeScopedColumns } from "../../../../i18n/scoped-display";
import { useCallback, useMemo } from "react";
import { daysInTextCell } from "../../../../components/ui/day-cell";
import { formatDaysInText } from "../../../../utils/day-format";
import {
  QueryBar, PaneStatusBody, useExternalLinkFooter, usePaneNoticeFooter, type DataTableCell,
  type DataTableColumn,
  type PaneFooterSegment
} from "../../../../components";
import { fredSeriesUrl } from "../../../../sources/gloomberb-cloud/fred-series";
import { useAsyncResource } from "../../../../react/async-resource";
import { usePaneSettingValue } from "../../../../state/app/context";
import { colors } from "../../../../theme/colors";
import type { PaneProps } from "../../../../types/plugin";
import { MISSING_VALUE, formatNumber } from "../../../../utils/format";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { usePaneStatusFooter } from "../../../../components/layout/pane/status-footer";
import { savedCopyFooterSegment } from "../../../../components/layout/pane/footer";
import { SeriesListDetail, useSeriesList } from "../../shared/series-list-detail";
import { apiClient } from "../../../../api-client";
import { Box } from "../../../../ui";
import { countryOptions, countryStats } from "./countries";
import { countryStatLoader, getCachedStatsBundle, getGdpNowPrevious, loadStatsBundle, unansweredErrors } from "./client";
import { categoryLabel, changeColor, statValueText, type StatCategoryId } from "./defs";
import { StatDetail } from "./detail";
import { DEFAULT_STAT_ID } from "./stats";
import { selectStatViews, STALE_WORD, statViewStale, type StatRangeId, type StatViewModel } from "./view";
import { laggingSeriesNote } from "../../../../cli/commands/fred-series";
import { paneSourceName } from "../../../../cli/pane-functions/freshness";
import { t } from "../../../../i18n";

const loadCountryStat = countryStatLoader(apiClient);

const LIST_WIDTH = 60;
const NAME_MIN_WIDTH = 13;
const PERIOD_WIDTH = 11;

const RANGE_OPTIONS = [
  { value: "5Y" as const, label: "5Y" },
  { value: "20Y" as const, label: "20Y" },
  { value: "ALL" as const, label: "All" },
];

type ColumnId = "name" | "latest" | "previous" | "period" | "percentile";
interface Column extends DataTableColumn { id: ColumnId }

/** Category headings are rows, because the table renders a section header in place of the item that declares it. */
type Row =
  | { kind: "header"; id: string; category: StatCategoryId }
  | { kind: "stat"; id: string; view: StatViewModel };

function withCategoryHeaders(views: readonly StatViewModel[]): Row[] {
  const rows: Row[] = [];
  let category: StatCategoryId | null = null;
  for (const view of views) {
    if (view.stat.category !== category) {
      category = view.stat.category;
      rows.push({ kind: "header", id: `header:${category}`, category });
    }
    rows.push({ kind: "stat", id: view.stat.id, view });
  }
  return rows;
}

function matchesQuery(view: StatViewModel, query: string, chinese: boolean): boolean {
  if (!query) return true;
  const haystack = [
    view.stat.label,
    view.stat.shortLabel,
    view.stat.seriesId,
    categoryLabel(view.stat.category),
    view.stat.note,
    ...(chinese ? [statName(view.stat, "short"), statName(view.stat, "name"), statText(categoryLabel(view.stat.category))] : []),
    ...view.stat.keywords ?? [],
  ].join(" ").toLowerCase();
  return query.split(/\s+/).every((token) => haystack.includes(token));
}

/** The DATE column with room for `stale` after a date, which the name column gives way to first. */
const STALE_PERIOD_WIDTH = PERIOD_WIDTH + 1 + STALE_WORD.length;

function buildColumns(width: number, stacked: boolean, anyStale = false): Column[] {
  const withPercentile = !stacked || width >= 100;
  // The figures are at most six cells (7.523M); with a `stale` date to fit they keep two cells before them, not four.
  const latestWidth = anyStale ? 8 : 10;
  const previousWidth = anyStale ? 8 : 9;
  const trailing = latestWidth + previousWidth + (withPercentile ? 6 : 0);
  // Rows print at different cadences, so each value keeps its own period
  // whenever the name column can spare the room.
  const periodWidth = anyStale ? STALE_PERIOD_WIDTH : PERIOD_WIDTH;
  const withPeriod = width - trailing - 6 - (periodWidth + 1) >= NAME_MIN_WIDTH;
  return [
    { id: "name", label: "INDICATOR", width: NAME_MIN_WIDTH, flexGrow: 1, align: "left" },
    { id: "latest", label: "LATEST", width: latestWidth, align: "right" },
    { id: "previous", label: "PREV", width: previousWidth, align: "right" },
    ...(withPercentile
      ? [{ id: "percentile" as const, label: "%ILE", title: "Percentile of the latest reading in the range", width: 6, align: "right" as const }]
      : []),
    ...(withPeriod
      ? [{ id: "period" as const, label: "DATE", width: periodWidth, align: "right" as const }]
      : []),
  ];
}

/** A link to the pane names the statistic its chart shows, with its latest print. */
function statShareItem(view: StatViewModel) {
  return { title: view.stat.label, excerpt: [statValueText(view.stat)(view.latest.value), view.period].filter(Boolean).join(" · ") };
}

/**
 * The previous print rather than the difference. For a statistic that is already a
 * change, like payrolls, a delta would be a second derivative and mean very little.
 */
function cellsFor(view: StatViewModel): Record<ColumnId, DataTableCell> {
  // A spread in basis points (2s10s +19bp), as the report reads it.
  const format = statValueText(view.stat);
  const period = daysInTextCell(view.period);
  const stale = statText(STALE_WORD);
  return {
    name: { ...displayCell(view.stat.shortLabel, statName(view.stat, "short")), color: colors.textBright },
    latest: {
      text: format(view.latest.value),
      color: changeColor(view.stat.direction, view.changeOnPrevious),
    },
    previous: {
      text: view.previous ? format(view.previous.value) : MISSING_VALUE,
      color: colors.textMuted,
    },
    // A daily or weekly print's day reads day first and exports as its ISO day; a month or quarter stays as named.
    // A row the status line counts stale says so in a word after it, in the warning colour, never by colour alone.
    period: statViewStale(view)
      ? { ...period, text: `${period.text} ${stale}`, keepEnd: ` ${stale}`, reportText: `${period.text} ${STALE_WORD}`, value: period.value ?? `${period.text} ${STALE_WORD}`, color: colors.warning }
      : { ...period, color: colors.textMuted },
    percentile: { text: formatNumber(view.percentile, 0), color: colors.textMuted },
  };
}

// Module-level so the table's memoized rows keep their identity across pane
// renders; an inline arrow would re-render every visible row on each keypress.
const rowKey = (row: Row) => row.id;
const statIdOf = (view: StatViewModel) => view.stat.id;
const isStatRow = (row: Row) => row.kind === "stat";
function renderRowCell(row: Row, column: Column): DataTableCell {
  return row.kind === "stat" ? cellsFor(row.view)[column.id] : { text: "" };
}
function renderRowSectionHeader(row: Row) {
  return row.kind === "header"
    ? displayCell(categoryLabel(row.category), statText(categoryLabel(row.category)))
    : null;
}

export function EconStatisticsPane(props: PaneProps) {
  const [saved, setCountry] = usePaneSettingValue<string>("country", "US");
  const country = countryOptions.find(option => option.value === saved)?.value ?? "US";
  // A country change resets the search and any outstanding load together.
  return <CountryBoard key={country} {...props} country={country} setCountry={setCountry} />;
}

function CountryBoard({ focused, width, height, country, setCountry }: PaneProps & { country: string; setCountry: (country: string) => void }) {
  const language = useAppLanguage();
  const chinese = language === "zh-CN";
  const options = useMemo(() => chinese ? countryOptions.map((option) => ({
    ...option, labelScope: "ecst:", keywords: option.aliases,
    short: statText(option.label, language),
  })) : countryOptions, [chinese, language]);
  const ranges = useMemo(() => chinese
    ? RANGE_OPTIONS.map((option) => ({ ...option, label: statText(option.label) }))
    : RANGE_OPTIONS, [chinese]);
  const filters = [{ id: "country", label: statText("Country"), value: country, options, onChange: setCountry }];
  const us = country === "US";
  const [statId, setStatId] = usePaneSettingValue<string>(us ? "stat" : "countryStat", DEFAULT_STAT_ID);
  const [range, setRange] = usePaneSettingValue<StatRangeId>("range", "20Y");
  const loadBundle = useCallback((force: boolean) => loadStatsBundle(us ? { force } : {
    stats: countryStats(country), loader: loadCountryStat, force,
  }), [country, us]);
  const resource = useAsyncResource(loadBundle, { initialData: () => us ? getCachedStatsBundle() : null });
  const { data: bundle, load: refresh, reload, updatedAt: lastUpdated } = resource;
  useAutoRefresh(lastUpdated, refresh);

  // GDPNow's previous update is its PREV cell, read whether or not it is selected, as `fn ECST` reads it.
  const nowcast = bundle?.builds.find(({ stat }) => stat.id === "gdpnow");
  const loadPrevious = useMemo(() => nowcast ? () => getGdpNowPrevious(nowcast) : null, [nowcast]);
  const { data: previousUpdate } = useAsyncResource(loadPrevious);
  const views = useMemo(() => {
    if (!bundle) return [];
    const builds = nowcast && previousUpdate
      ? bundle.builds.map((build) => build === nowcast ? { ...build, previousUpdate } : build)
      : bundle.builds;
    return selectStatViews(builds, range);
  }, [bundle, nowcast, previousUpdate, range]);
  const matches = useCallback((view: StatViewModel, query: string) => matchesQuery(view, query, chinese), [chinese]);
  const list = useSeriesList({
    focused,
    items: views,
    getId: statIdOf,
    matchesQuery: matches,
    selectedId: statId,
    onSelect: setStatId,
    reload,
    range: { value: range, options: ranges, onChange: setRange, chartRange: true },
    shareItem: statShareItem,
  });
  const { selected, searchFocused } = list;
  const rows = useMemo(() => withCategoryHeaders(list.visible), [list.visible]);
  const anyStale = useMemo(() => list.visible.some(statViewStale), [list.visible]);
  const columns = useCallback((columnWidth: number, stacked: boolean) => {
    const raw = buildColumns(columnWidth, stacked, anyStale);
    if (!chinese) return raw;
    return localizeScopedColumns("ecst:", raw).map((column) =>
      column.id === "name" ? { ...column, width: 14 }
        : column.title ? { ...column, title: statText(column.title) } : column);
  }, [anyStale, chinese]);
  const cell = useCallback((row: Row, column: Column) => renderRowCell(row, column), [language]);
  const section = useCallback((row: Row) => renderRowSectionHeader(row), [language]);

  const error = resource.error ?? (bundle ? unansweredErrors(bundle)[0] : null) ?? null;
  const footerInfo = useMemo<PaneFooterSegment[]>(() => {
    if (!selected) return [];
    // A Treasury yield names when in the day it was taken, as GC does, so it is not read against ^TNX's earlier close.
    const cutoff = selected.stat.cutoff ? ` ${selected.stat.cutoff}` : "";
    // Who published the reading, unless it is Gloom Cloud's own: a footer names no source for that.
    const publisher = paneSourceName(selected.attribution.source);
    const info: PaneFooterSegment[] = [
      ...publisher ? [{ id: "publisher", parts: [{ text: publisher, tone: "muted" as const }] }] : [],
      { id: "as-of", parts: [{ text: `reading for ${formatDaysInText(cutoff ? selected.reading : selected.readingReleased)}${cutoff}`, tone: "muted" }] },
    ];
    // A CPI y/y a month short by design says which month has none, and why, rather than calling its latest stale.
    if (selected.yearGap) {
      const month = selected.yearGap.missingMonth;
      // Short of room, the reading gives up its release day, then its words, and the gap shortens with it
      // (`Sep 2026 · no Oct y/y`) rather than being cut.
      const reading = `${formatDaysInText(selected.reading)}${cutoff}`;
      const asOf = info.find((segment) => segment.id === "as-of")!;
      asOf.variants = [[{ text: `reading for ${reading}`, tone: "muted" }], [{ text: reading, tone: "muted" }]];
      // It says why the latest is a month old, so a narrow row drops the segments around it first.
      info.push({ id: "year-gap", title: `${selected.yearGap.reason}.`, notice: selected.yearGap.reason, holdsPlace: true,
        parts: [{ text: `${month} y/y not published`, tone: "muted" }],
        variants: [
          [{ text: `${month.slice(0, 3)} ${month.slice(-4)} y/y not published`, tone: "muted" }],
          [{ text: `no ${month.slice(0, 3)} y/y`, tone: "muted" }],
        ] });
    }
    const lag = laggingSeriesNote(selected.stat.seriesId);
    if (lag) info.push({ id: "publication-lag", parts: [{ text: lag, tone: "warning" }] });
    // The cached first paint is being replaced; its age only counts once that load fails, and then it is the
    // copy an earlier read saved, which says when that was.
    const seeding = resource.loading && resource.updatedAt === null && !selected.refreshError;
    const savedAt = selected.cacheSource === "stale-fallback" ? selected.fetchedAt : null;
    if (selected.observationStale || (selected.cacheStale && !seeding && savedAt == null)) {
      info.push({ id: "stale", notice: t("The selected statistic is out of date."), parts: [{ text: statText("STALE"), tone: "warning", bold: true }] });
    }
    if (savedAt != null) info.push(savedCopyFooterSegment("saved-copy", savedAt, Date.now(), resource.loading));
    return info;
  }, [language, resource.loading, resource.updatedAt, selected]);

  usePaneStatusFooter({
    registrationId: "econ-statistics",
    loading: resource.loading,
    error: selected ? null : error,
    info: footerInfo,
  });
  // `o` opens the selected statistic's official series page, the link under its chart.
  useExternalLinkFooter({
    registrationId: "econ-statistics:source",
    focused: focused && !searchFocused,
    url: selected && !selected.stat.macro ? fredSeriesUrl(selected.stat.seriesId) : null,
  });
  usePaneNoticeFooter({
    registrationId: "econ-statistics:notices",
    notices: error ? [error] : [],
    focused: focused && !searchFocused,
    enabled: !!selected,
    title: "Economic data",
  });

  if (!selected) {
    return (
      <Box flexDirection="column" width={width} height={height}>
        <QueryBar width={width} filters={filters} />
        <PaneStatusBody
          loading={!bundle && resource.error === null}
          loadingLabel="Loading economic statistics..."
          error={error}
          errorTitle="Economic statistics unavailable."
          empty
          emptyTitle="Economic statistics unavailable."
        />
      </Box>
    );
  }

  return (
    <SeriesListDetail
      list={list}
      filters={filters}
      width={width}
      height={height}
      focused={focused}
      listWidth={LIST_WIDTH}
      searchPlaceholder={statText("filter statistics")}
      columns={columns}
      rows={rows}
      getRowId={rowKey}
      renderCell={cell}
      isNavigable={isStatRow}
      renderSectionHeader={section}
      emptyStateTitle={list.normalizedQuery ? statText("No statistic matches.") : error ?? statText("No statistics.")}
      renderDetail={(size) => <StatDetail view={selected} {...size} />}
    />
  );
}
