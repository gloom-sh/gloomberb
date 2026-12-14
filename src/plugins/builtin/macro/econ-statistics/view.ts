import { historySpan, type HistorySpan } from "../../shared/history-span";
import { latestMoveRank, MOVE_HORIZONS, type MoveRank } from "../../shared/move-rank";
import { periodsPerYear, type StatPoint } from "../../shared/stat-transform";
import { sigmaVsTrend } from "../../shared/trend";
import { periodReleasedText, periodStartPeriodicity, releasedText } from "../../../../utils/release-date";
import { formatDay } from "../../../../utils/day-format";
import { joinEnglishList } from "../../../../utils/format";
import type { FredProvenance } from "../../../../sources/gloomberb-cloud/fred-attribution";
import { fredCitation, fredPublisher } from "../../../../sources/gloomberb-cloud/fred-publisher";
import type { StatBuild } from "./client";
import type { StatDef } from "./defs";
import { cpiNextYearGap } from "../../shared/cpi-year-gap";

export type StatRangeId = "5Y" | "20Y" | "ALL";

const MS_PER_YEAR = 365.25 * 24 * 60 * 60 * 1000;

const STAT_RANGE_WINDOWS_MS: { readonly [K in StatRangeId]: number | null } = {
  "5Y": 5 * MS_PER_YEAR,
  "20Y": 20 * MS_PER_YEAR,
  ALL: null,
};

export interface StatViewModel {
  stat: StatDef;
  range: StatRangeId;
  latest: StatPoint;
  attribution: FredProvenance;
  /** The latest print's period at the series' own cadence: "Sep 21", "Aug", "Q2". */
  period: string;
  /** What the latest print is a reading of, in full: "Aug 2026", "Q2 2026", "week ending 2026-10-03", "2026-10-09". */
  reading: string;
  /** The day the latest print was released (`YYYY-MM-DD`), when FRED says; null for a daily rate. */
  releasedOn: string | null;
  firstReleased: string | null;
  revisedOn: string | null;
  firstReleaseValue: number | null;
  /** `released Tue 20 Oct`, or null when the release is not known. */
  released: string | null;
  /** The reading and its release, as every macro pane says it: "Sep 2026, released Tue 20 Oct". */
  readingReleased: string;
  /** How often a print dated by its period's first day publishes; null for weekly and daily prints. */
  periodicity: "monthly" | "quarterly" | "annual" | null;
  /** The print before this one, for the direction of the last move. */
  previous: StatPoint | null;
  /** What that print is a reading of, as `reading` says the latest's: "Aug 2026"; null with no previous print. */
  previousReading: string | null;
  yearAgo: StatPoint | null;
  changeOnPrevious: number | null;
  /** Where the current reading sits within the selected range. */
  percentile: number;
  sigmaVsTrend: number;
  mean: number;
  high: StatPoint;
  low: StatPoint;
  /** The period the high and the low are readings of, as `period` names the latest's: "Jun 2022", "21 Nov 2026". */
  highPeriod: string;
  lowPeriod: string;
  visible: StatPoint[];
  /** The dates the chart shows: the whole history when the range reaches past its start. */
  span: HistorySpan | null;
  /** A daily rate's 1D and 1W moves into its latest reading, each ranked against the whole loaded history whatever the range. */
  moves: MoveRank[];
  observationStale: boolean;
  /**
   * A CPI change over twelve months whose next month has none, as BLS published no index a year before it: why,
   * and the months. Its latest stays current until the month after the missing one is due.
   */
  yearGap: { reason: string; latestMonth: string; missingMonth: string } | null;
  fetchedAt: number | null;
  cacheStale: boolean | null;
  cacheSource: NonNullable<StatBuild["cache"]>["source"] | null;
  refreshError: string | null;
}

/** The CPI indexes the changes over twelve months are read from: all items and core, not seasonally adjusted. */
const CPI_INDEXES: ReadonlySet<string> = new Set(["CPIAUCNS", "CPILFENS"]);
const MONTH_MS = 31 * 24 * 60 * 60 * 1000;

// Ranking reads the whole history; a range change keeps the same points, so it does not rank again.
const rankedMoves = new WeakMap<readonly StatPoint[], MoveRank[]>();

function statMoves(points: readonly StatPoint[]): MoveRank[] {
  let moves = rankedMoves.get(points);
  if (!moves) {
    moves = MOVE_HORIZONS.flatMap((horizon) => latestMoveRank(points, horizon) ?? []);
    rankedMoves.set(points, moves);
  }
  return moves;
}

function sliceByRange(
  points: readonly StatPoint[],
  range: StatRangeId,
): StatPoint[] {
  const window = STAT_RANGE_WINDOWS_MS[range];
  if (window == null || points.length === 0) return [...points];
  const cutoff = Date.parse(points.at(-1)!.date) - window;
  const sliced = points.filter((point) => Date.parse(point.date) >= cutoff);
  return sliced.length >= 2 ? sliced : [...points];
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Rows mix daily, weekly, monthly and quarterly prints, so each names its own period. */
function formatStatPeriod(date: string, perYear: number): string {
  const month = Number(date.slice(5, 7));
  const name = MONTHS[month - 1];
  if (!name) return date;
  if (perYear <= 4) return `Q${Math.ceil(month / 3)} ${date.slice(0, 4)}`;
  if (perYear <= 12) return `${name} ${date.slice(0, 4)}`;
  return formatDay(date);
}

/**
 * What the latest reading is a reading of. FRED dates a monthly or quarterly print at the start of
 * its period, so 2026-08-01 is August 2026, not the first of the month; a weekly print is dated by
 * the week's last day, a daily one by its day.
 */
function formatStatReading(date: string, perYear: number): string {
  const month = Number(date.slice(5, 7));
  const name = MONTHS[month - 1];
  if (!name) return date;
  if (perYear <= 4) return `Q${Math.ceil(month / 3)} ${date.slice(0, 4)}`;
  if (perYear <= 12) return `${name} ${date.slice(0, 4)}`;
  return perYear <= 52 ? `week ending ${date}` : date;
}

function extreme(points: readonly StatPoint[], pick: "high" | "low"): StatPoint {
  let best = points[0]!;
  for (const point of points) {
    if (pick === "high" ? point.value > best.value : point.value < best.value) best = point;
  }
  return best;
}

function projectStat(
  build: StatBuild,
  range: StatRangeId,
  opts: { nowMs?: number } = {},
): StatViewModel {
  const { stat, points, trend } = build;
  const latest = points[points.length - 1]!;
  const nowMs = opts.nowMs ?? Date.now();
  const nowcast = stat.seriesId === "GDPNOW";
  const perYear = nowcast ? 4 : periodsPerYear(points.map((point) => ({ date: point.date, value: point.value })));
  const yearEarlier = new Date(latest.date);
  const year = yearEarlier.getUTCFullYear() - 1;
  const month = yearEarlier.getUTCMonth();
  const day = Math.min(yearEarlier.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  yearEarlier.setTime(Date.UTC(year, month, day));
  const target = yearEarlier.toISOString().slice(0, 10);
  // Monthly/quarterly releases are calendar periods. Daily series can use the
  // nearest preceding business day, but never an arbitrary row count.
  const yearAgo = perYear <= 12
    ? points.find((point) => point.date.slice(0, 7) === target.slice(0, 7)) ?? null
    : [...points].reverse().find((point) => point.date <= target &&
      Date.parse(target) - Date.parse(point.date) <= (perYear === 52 ? 7 : 4) * 86_400_000) ?? null;
  const previous = nowcast ? build.previousUpdate ?? null : points[points.length - 2] ?? null;
  // High, low, mean and percentile describe the selected window, like the chart.
  const visible = sliceByRange(points, range);
  const atOrBelow = visible.filter((point) => point.value <= latest.value).length;
  const reading = formatStatReading(latest.date, perYear);
  const high = extreme(visible, "high");
  const low = extreme(visible, "low");
  const releasedOn = build.releasedOn ?? null;
  const yearGap = CPI_INDEXES.has(stat.seriesId) && stat.transform === "yoy" ? cpiNextYearGap(latest.date) : null;

  return {
    stat,
    range,
    latest,
    attribution: build.attribution ?? { source: fredCitation(stat.seriesId), publisher: fredPublisher(stat.seriesId) ?? undefined },
    period: formatStatPeriod(latest.date, perYear),
    reading,
    releasedOn,
    firstReleased: build.firstReleased ?? null,
    revisedOn: build.revisedOn ?? null,
    firstReleaseValue: build.firstReleaseValue ?? null,
    released: releasedText(releasedOn, latest.date),
    readingReleased: periodReleasedText(reading, releasedOn, latest.date),
    periodicity: periodStartPeriodicity(latest.date, perYear),
    previous,
    previousReading: previous ? nowcast ? previous.date : formatStatReading(previous.date, perYear) : null,
    yearAgo,
    changeOnPrevious: previous ? latest.value - previous.value : null,
    percentile: visible.length === 0 ? 0 : (100 * atOrBelow) / visible.length,
    sigmaVsTrend: sigmaVsTrend(trend, latest.value, latest.date),
    mean: visible.reduce((total, point) => total + point.value, 0) / visible.length,
    high,
    low,
    highPeriod: formatStatPeriod(high.date, perYear),
    lowPeriod: formatStatPeriod(low.date, perYear),
    visible,
    span: historySpan(points[0]!.date, visible, STAT_RANGE_WINDOWS_MS[range]),
    moves: stat.rankMoves ? statMoves(points) : [],
    // A month short by design is not late: the month it skips gives it one month more.
    observationStale: nowMs - Date.parse(latest.date) > stat.staleAfterMs + (yearGap ? MONTH_MS : 0),
    yearGap,
    fetchedAt: build.cache?.fetchedAt ?? null,
    cacheStale: build.cache?.stale ?? null,
    cacheSource: build.cache?.source ?? null,
    refreshError: build.cache?.refreshError ?? null,
  };
}

/** The word a row too old to be current says beside its date, in the pane and in the report. */
export const STALE_WORD = "stale";

/** Whether a row is stale, as the status line counts it: its newest print too old, or the copy it came from. */
export function statViewStale(view: Pick<StatViewModel, "observationStale" | "cacheStale">): boolean {
  return view.observationStale || view.cacheStale === true;
}

/**
 * Where a board of statistics comes from, for its status line: one publisher's
 * attribution when every row is theirs (`fn ECST CPI`), else how many publish
 * them and through whom, each row naming its own: "13 publishers via FRED and
 * U.S. Treasury" where Treasury yields came from Treasury ahead of FRED.
 */
export function boardAttribution(views: readonly StatViewModel[]): FredProvenance | null {
  const sources = new Set(views.map((view) => view.attribution.source));
  if (sources.size <= 1) return views[0]?.attribution ?? null;
  if (views.every(view => view.stat.macro)) return { source: joinEnglishList([...sources]) };
  const viaFred = (view: StatViewModel) => view.attribution.source.endsWith(" via FRED");
  const names = (view: StatViewModel) => (view.attribution.publisher ?? view.attribution.source.replace(/ via FRED$/, ""))
    .split(" and ").map((name) => name.trim()).filter(Boolean);
  const publishers = new Set(views.flatMap(names));
  // The publishers read directly, not through FRED: named while few, else counted.
  const direct = [...new Set(views.filter((view) => !viaFred(view)).flatMap(names))];
  const channels = [
    ...views.some(viaFred) ? ["FRED"] : [],
    ...direct.length <= 2 ? direct : [`${direct.length} publishers directly`],
  ];
  return { source: `${publishers.size} publishers via ${joinEnglishList(channels)}` };
}

export function selectStatViews(
  builds: readonly StatBuild[],
  range: StatRangeId,
): StatViewModel[] {
  return builds.map((build) => projectStat(build, range));
}
