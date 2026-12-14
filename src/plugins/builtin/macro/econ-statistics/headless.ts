import type {
  HeadlessBundleResult,
  HeadlessPaneDefinition,
  HeadlessPaneEntry,
} from "../../../../types/plugin";
import { servedFromSavedCopy } from "../../../../data/saved-copies";
import { FRED_CATALOG_SERIES } from "../econ/fred-catalog";
import { FRED_VINTAGE_NOTE, laggingSeriesNote } from "../../../../cli/commands/fred-series";
import { formatBasisPoints, toBasisPoints } from "../../../../utils/basis-points";
import { MISSING_VALUE, formatNumber } from "../../../../utils/format";
import { formatDaysInText } from "../../../../utils/day-format";
import type { StatDef } from "./defs";
import {
  countryStatLoader,
  createStatSeriesLoader,
  gdpNowCalendarFrom,
  loadStatsBundle,
  unansweredErrors,
  type StatsBundle,
} from "./client";
import { historyStartNotice } from "../../shared/history-span";
import { enumOption } from "../../shared/headless-options";
import { numCol } from "../../shared/headless-columns";
import { formatMoveRank } from "../../shared/move-rank";
import type { StatPoint } from "../../shared/stat-transform";
import { formatSigma } from "../../shared/trend";
import { STAT_CATEGORIES, statValueText } from "./defs";
import { countryOptions, countryStats } from "./countries";
import { DEFAULT_STAT_ID, readStatArg } from "./stats";
import { boardAttribution, selectStatViews, STALE_WORD, statViewStale, type StatRangeId, type StatViewModel } from "./view";

/** How a report reads a statistic: as the pane does, a spread in basis points. */
const reportFormat = statValueText;

function exportUnit(stat: StatDef): string {
  if (stat.basisPoints || stat.id === "mortgage-spread") return "bp";
  if (stat.axisUnit === "%" || ["yoy", "mom", "qoq-annualized"].includes(stat.transform)) return "pct";
  const catalog = FRED_CATALOG_SERIES.find((series) => series.id === `fred:${stat.seriesId}`);
  const unit = catalog?.unit.replace(/^(?:thousand|million|billion) /, "") ?? "index points";
  return stat.category === "housing" && unit === "units" ? "units, annual rate" : unit;
}

/**
 * `cutoffShown`: the status line names when in the day the reading was taken, so the period does not repeat it.
 * `text` is the report's text lines, where Previous says its period beside it; exports give the period a line of its own.
 */
function detailEntries(view: StatViewModel, cutoffShown: boolean, text: boolean): HeadlessPaneEntry[] {
  const format = reportFormat(view.stat);
  // The text reads a reading's day first; JSON and CSV keep it in ISO, as they always wrote it.
  const dayText = (line: string) => text ? formatDaysInText(line) : line;
  return [
    { label: "Latest", value: view.latest.value, formatted: format(view.latest.value) },
    {
      label: "Previous",
      value: view.previous?.value ?? null,
      formatted: view.previous ? `${format(view.previous.value)}${text && view.previousReading ? ` (${formatDaysInText(view.previousReading)})` : ""}` : MISSING_VALUE,
      ...(view.stat.seriesId === "GDPNOW" && view.previous
        ? { period: view.latest.date, released: view.previous.date, asOf: view.previous.date }
        : earlierDating(view, view.previous)),
    },
    ...!text && view.previous && view.stat.seriesId !== "GDPNOW" ? [{ label: "Previous period", value: view.previous.date, formatted: view.previousReading ?? view.previous.date, ...earlierDating(view, view.previous) }] : [],
    {
      label: "1Y ago",
      value: view.yearAgo?.value ?? null,
      formatted: view.yearAgo ? format(view.yearAgo.value) : MISSING_VALUE,
      ...earlierDating(view, view.yearAgo),
    },
    { label: "Mean", value: view.mean, formatted: format(view.mean) },
    {
      label: "Historical percentile",
      value: view.percentile,
      formatted: formatNumber(view.percentile, 0),
    },
    {
      label: "Trend deviation",
      value: view.sigmaVsTrend,
      formatted: formatSigma(view.sigmaVsTrend),
    },
    {
      label: "High",
      value: view.high,
      // The text names the period as the pane does (`Jun 2022`); JSON and CSV keep the reading's ISO day.
      formatted: `${format(view.high.value)} ${text ? view.highPeriod : view.high.date}`,
    },
    {
      label: "Low",
      value: view.low,
      formatted: `${format(view.low.value)} ${text ? view.lowPeriod : view.low.date}`,
    },
    // A daily rate's last moves, in bp, ranked by size against every move since the series began.
    ...view.moves.map((move): HeadlessPaneEntry => ({
      label: `${move.horizon} move`,
      value: {
        date: move.date, from: move.from, change: move.change, changeBasisPoints: toBasisPoints(move.change),
        percentile: move.percentile, observations: move.observations, since: move.since,
      },
      formatted: [formatBasisPoints(move.change), formatMoveRank(move)].filter(Boolean).join(" · "),
    })),
    // FRED dates a monthly reading at the month's first day; the text says which period it is.
    // A Treasury yield adds when in the day it was taken, so it is not read against ^TNX's earlier close.
    // A figure dated by its period also says when it was released: "Sep 2026, released Tue 20 Oct".
    { label: "Period", value: view.latest.date, formatted: dayText(view.stat.cutoff && !cutoffShown ? `${view.reading} ${view.stat.cutoff}` : view.readingReleased) },
    { label: "Source", value: view.attribution.source },
  ];
}

/** A statistic answered from the copy saved by an earlier read, its refresh having failed, says so in its row. */
function savedCopyRow<T extends object>(view: StatViewModel, row: T): T {
  return view.cacheSource === "stale-fallback" && view.fetchedAt != null ? servedFromSavedCopy(row, view.fetchedAt) : row;
}

/** The window the %ile column counts over, in words. */
const PERCENTILE_WINDOW: Record<StatRangeId, string> = {
  "5Y": "the last 5 years",
  "20Y": "the last 20 years",
  ALL: "the full history",
};

/**
 * An earlier reading's own dating (previous, a year ago): its period, no release (the server dates only the
 * latest print's), and its own day for as-of when the series is observed daily or weekly. A reading there is
 * none of is of no period, never the latest's.
 */
function earlierDating(view: StatViewModel, point: StatPoint | null): Pick<HeadlessPaneEntry, "period" | "released" | "asOf"> {
  return { period: point?.date ?? null, released: null, asOf: point && !view.periodicity ? point.date : null };
}

/** The period a statistic's lines cover and the day they were released, for the `period` and `released` of each exported line. */
function exportDating(view: StatViewModel): { period: string; released?: string; asOf: string | null } {
  return { period: view.latest.date, ...(view.releasedOn ? { released: view.releasedOn } : {}), asOf: exportAsOf(view) };
}

/**
 * What an exported row is as of: the revision or first release day, else its own
 * day when it is observed daily or weekly (a Treasury yield), and nothing when
 * the date only starts the period it covers.
 */
function exportAsOf(view: StatViewModel): string | null {
  return view.revisedOn ?? view.releasedOn ?? (view.periodicity ? null : view.latest.date);
}

function projectStatsHeadlessBundle(
  bundle: StatsBundle,
  range: StatRangeId,
  selectedId: string,
): HeadlessBundleResult {
  const views = selectStatViews(bundle.builds, range);
  const selected = views.find((view) => view.stat.id === selectedId) ?? views[0] ?? null;
  const sections = STAT_CATEGORIES.flatMap((category) => {
    const categoryViews = views.filter((view) => view.stat.category === category.id);
    if (categoryViews.length === 0) return [];
    const hasPublication = categoryViews.some((view) => view.attribution.publishedAt);
    // The text table keeps the columns a terminal has room for; exports add what each figure is of.
    const columns = (text: boolean) => [
      { key: "indicator", header: "Indicator" },
      numCol("latest", "Latest", (_value, row) => String(row.formattedLatest)),
      numCol("previous", "Previous", (_value, row) => String(row.formattedPrevious)),
      // Which period Previous is: exports carry it beside the figure, the text table has its Period column for the latest.
      ...text ? [] : [{ key: "previousPeriod", header: "Previous period" }],
      ...(!text && views.some((view) => view.stat.seriesId === "GDPNOW") ? [{ key: "previousReleased", header: "previous_released", literalHeader: true }] : []),
      numCol("percentile", "%ile", (value) => formatNumber(Number(value), 0)),
      // `period` and `released` are the names every dated export gives these (`econ`, `fred`).
      // A row the status line counts stale says so beside its period, as the pane's DATE does.
      { key: "asOf", header: "period", literalHeader: true, textHeader: "Period",
        format: (_value: unknown, row: Record<string, unknown>) => text
          ? `${formatDaysInText(String(row.reading))}${row.stale ? ` ${STALE_WORD}` : ""}` : String(row.reading) },
      { key: "releasedOn", header: "released", literalHeader: true, textHeader: "Released",
        format: (_value: unknown, row: Record<string, unknown>) => typeof row.released === "string" ? row.released.replace(/^released /, "") : "" },
      ...text ? [] : [
        { key: "firstReleased", header: "first_released", literalHeader: true },
        { key: "revisedOn", header: "revised_on", literalHeader: true },
        { key: "firstReleaseValue", header: "first_release_value", literalHeader: true,
          format: (_value: unknown, row: Record<string, unknown>) => typeof row.formattedFirstRelease === "string" ? row.formattedFirstRelease : "" },
        ...(hasPublication ? [{ key: "publishedAt", header: "published_at", literalHeader: true }] : []),
      ],
    ];
    return [{
      title: category.label,
      columns: columns(false),
      textColumns: columns(true),
      // `as_of` is the revision or release; without either, only daily or weekly figures use their observation day.
      rowAsOfKey: "exportAsOf",
      rowSymbolKey: "seriesId",
      rowUnitKey: "unit",
      rowIntervalKey: "interval",
      rowSourceKey: "source",
      appendedColumns: hasPublication ? 4 : 3,
      rows: categoryViews.map((view) => savedCopyRow(view, {
        id: view.stat.id,
        indicator: view.stat.shortLabel,
        seriesId: view.stat.seriesId,
        unit: exportUnit(view.stat),
        interval: FRED_CATALOG_SERIES.find((series) => series.id === `fred:${view.stat.seriesId}`)?.frequency ?? (view.periodicity ?? "daily"),
        ...view.attribution,
        latest: view.latest.value,
        formattedLatest: reportFormat(view.stat)(view.latest.value),
        previous: view.previous?.value ?? null,
        formattedPrevious: view.previous ? reportFormat(view.stat)(view.previous.value) : MISSING_VALUE,
        previousPeriod: view.previous ? view.stat.seriesId === "GDPNOW" ? view.latest.date : view.previous.date : null,
        previousReleased: view.stat.seriesId === "GDPNOW" ? view.previous?.date ?? null : null,
        // A spread's values stay in percentage points; these carry the figures its text shows.
        ...(view.stat.basisPoints ? {
          latestBasisPoints: toBasisPoints(view.latest.value),
          previousBasisPoints: view.previous ? toBasisPoints(view.previous.value) : null,
        } : {}),
        percentile: view.percentile,
        // The period the figure covers; `releasedOn` is when it was published, which the report is as of.
        asOf: view.latest.date,
        releasedOn: view.releasedOn,
        firstReleased: view.firstReleased,
        revisedOn: view.revisedOn,
        firstReleaseValue: view.firstReleaseValue,
        formattedFirstRelease: view.firstReleaseValue == null ? null : reportFormat(view.stat)(view.firstReleaseValue),
        exportAsOf: exportAsOf(view),
        ...(view.periodicity ? { periodicity: view.periodicity } : {}),
        reading: view.reading,
        released: view.released,
        stale: statViewStale(view),
        fetchedAt: view.fetchedAt,
        cacheStale: view.cacheStale,
        cacheSource: view.cacheSource,
        refreshError: view.refreshError,
      })),
    }];
  });

  const notice = selected ? historyStartNotice(selected.stat.label, range, selected.span) : null;
  const cpiGap = cpiYearGapNote(views);
  // Treasury yields alone (fn ECST 10Y) name when in the day they are taken, as GC does; a mixed table cannot.
  const cutoffs = new Set(views.map((view) => view.stat.cutoff));
  const cutoff = cutoffs.size === 1 ? [...cutoffs][0] : undefined;
  return {
    // The board's rows come from many publishers, each named in its row's export: the status line says so,
    // never the selected statistic's one publisher for all 37.
    freshness: { ...ECST_FRESHNESS, ...(cutoff ? { schedule: cutoff } : {}),
      ...boardAttribution(views) },
    sections: [
      ...sections,
      ...(selected ? [{
        title: selected.stat.label,
        symbol: selected.stat.seriesId,
        unit: exportUnit(selected.stat),
        interval: FRED_CATALOG_SERIES.find((series) => series.id === `fred:${selected.stat.seriesId}`)?.frequency ?? (selected.periodicity ?? "daily"),
        source: selected.attribution.source,
        entries: detailEntries(selected, cutoff != null, false),
        textEntries: detailEntries(selected, cutoff != null, true),
        ...exportDating(selected),
      }] : []),
    ],
    // A statistic answered from its saved copy says so in the source line, not as an error.
    errors: unansweredErrors(bundle),
    notes: [
      `%ile is the share of past readings at or below the latest one, over ${PERCENTILE_WINDOW[range]}.`
      + (range === "ALL" ? "" : " Full history: --range ALL."),
      ...(selected?.moves.length
        ? ["A move's pctl is the share of all 1D (or 1W) moves since that year that were smaller, ties counted half; --range does not change it."]
        : []),
      ...(cpiGap ? [cpiGap] : []),
      ...(views.some((view) => !view.stat.macro && view.releasedOn) ? [FRED_VINTAGE_NOTE] : []),
      ...views.flatMap((view) => laggingSeriesNote(view.stat.seriesId) ?? []),
    ],
    metadata: {
      fetchedAt: bundle.fetchedAt,
      fetchedAtComplete: bundle.fetchedAtComplete,
      range,
      selected: selected?.stat.id ?? null,
      // The dates the selected statistic's chart covers; its row's figures count over them.
      span: selected?.span ?? null,
      ...(notice ? { notices: [notice] } : {}),
    },
  };
}

/**
 * Why the CPI changes over twelve months stop a month short of the latest
 * release, and the latest they have, on one line: "BLS published no October
 * 2025 index, so no October 2026 y/y; CPI y/y 3.7%, Core CPI y/y 2.6% in
 * September 2026." Null when they are not short for that reason.
 */
function cpiYearGapNote(views: readonly StatViewModel[]): string | null {
  const cpi = views.filter((view) => view.yearGap);
  const gap = cpi[0]?.yearGap;
  if (!gap) return null;
  const latest = cpi.filter((view) => view.latest.date === cpi[0]!.latest.date)
    .map((view) => `${view.stat.shortLabel} ${reportFormat(view.stat)(view.latest.value)}`);
  return `${gap.reason}; ${latest.join(", ")} in ${gap.latestMonth}.`;
}

// Each row checks its own release schedule and says when it is stale.
const ECST_FRESHNESS = { source: "FRED", status: "not-a-feed", basis: "published statistics" } as const;

export const econStatisticsHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle",
  freshness: ECST_FRESHNESS,
  exportDated: true,
  argument: {
    kind: "free-text",
    placeholder: "statistic",
    description: "Optional statistic id, name (PCE, GDP), label, FRED series id, or prefix.",
    optional: true,
  },
  options: [
    enumOption("country", countryOptions, { description: "Country or currency area.", defaultValue: "US" }),
    enumOption("range", ["5Y", "20Y", { value: "ALL", aliases: ["all"] }], { description: "History window used by the selected statistic view.", defaultValue: "20Y" }),
  ],
  shotState(args) {
    const country = String(args.options.country ?? "US");
    if (country === "US" || typeof args.argument !== "string") return {};
    const stat = readStatArg(args.argument, countryStats(country))?.stat;
    return stat ? { settings: { countryStat: stat.id } } : {};
  },
  describe: (args) => `Economic Statistics | ${String(args.options.range)}`,
  async load(args, ctx) {
    const country = String(args.options.country ?? "US");
    const stats = countryStats(country);
    const read = typeof args.argument === "string" ? readStatArg(args.argument, stats) : null;
    const requested = read?.stat ?? null;
    if (args.argument && !requested) {
      throw new Error(`Unknown economic statistic "${String(args.argument)}". Use --country ${country} with one of ${stats.map(({ id }) => id).join(", ")}.`);
    }
    const range = args.options.range as StatRangeId;
    const bundle = await loadStatsBundle({
      loader: country === "US" ? createStatSeriesLoader(ctx.apiClient) : countryStatLoader(ctx.apiClient),
      gdpNowCalendar: gdpNowCalendarFrom(ctx.apiClient),
      stats: requested ? [requested] : stats,
    });
    const report = projectStatsHeadlessBundle(bundle, range, requested?.id ?? DEFAULT_STAT_ID);
    return read?.readAs ? { ...report, warnings: [read.readAs] } : report;
  },
};
