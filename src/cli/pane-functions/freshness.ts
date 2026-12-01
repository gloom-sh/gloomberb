import type {
  HeadlessBundleResult,
  HeadlessFreshnessStatus,
  HeadlessPaneDefinition,
  HeadlessPaneFreshness,
  HeadlessPaneResult,
  HeadlessPaneRow,
  HeadlessSeriesResult,
  HeadlessSnapshotResult,
} from "../../types/plugin";
import { joinEnglishList as listText } from "../../utils/format";
import { formatUtcTime, localTimeSuffix, parseReportTime, type ReportTime } from "../../utils/utc-time";
import { timeZoneLabel, zonedDateKey, zonedDateTimeParts } from "../../utils/zoned-date-time";
import { isRecord } from "../../utils/guards";
import { latestRegularSessionClose, readIndexSession, regularSessionCloseOn, sessionCalendarTimeZone } from "../../market-data/market/freshness";
import {
  reportMarketSession,
  shownSessionList,
  reportVenueMarkets,
  reportVenueSessionDates,
  type ReportMarket,
  type SessionObservation,
  type VenueMarket,
  type VenueSessionDate,
} from "./market-session";
import { savedCopyShownAt, servedCopiesAt } from "../../data/saved-copies";
import { releasedText } from "../../utils/release-date";

/**
 * The four states of docs/usage.md#how-current-a-report-is, plus `unreported`
 * for a report that cannot tell: a rendered view whose footer names no state,
 * or a plugin that declares nothing and carries no feed signal.
 */
type ReportFreshnessStatus = HeadlessFreshnessStatus;

/** What every `fn` report cites about its data, in its JSON and its last text line. */
export interface ReportFreshness {
  /** Who the data is cited to; blank when it has no name to give (a quote from a provider with no name), never a default. */
  source: string;
  /**
   * Newest observation: an ISO instant in UTC, or an ISO date. For a figure
   * dated by the period it covers whose release is known (`referencePeriod`),
   * the day or time it was released. Null when nothing in the data is dated.
   */
  asOf: string | null;
  /**
   * The newest observation's own date when `asOf` is its release: the first
   * day of its period with `periodicity` (`2026-09-01` is Sep 2026), else the
   * day it is dated by (a weekly figure's week end). The status line then
   * reads `Sep 2026, released Tue 20 Oct`.
   */
  referencePeriod?: string;
  /** Oldest observation, when it is more than a day older than `asOf`, or from an earlier day with a declared `oldestAnyDay`. */
  oldest?: string;
  /**
   * How often the oldest observation publishes, when its rows say and it is
   * not `periodicity` (a quarterly figure beside a monthly one); null for a day.
   */
  oldestPeriodicity?: ReportFreshness["periodicity"] | null;
  /** With a declared `citeOldest`: the oldest observation whenever it is older than `asOf`. Exports cite it. */
  oldestObservation?: string;
  status: ReportFreshnessStatus;
  /** How far the data is held back; the most of its rows when they differ... */
  delayMinutes?: number;
  /** ...and the least, only when it is less. */
  minDelayMinutes?: number;
  /** How old the stale data is: the newest observation, or the oldest stale row when only some are. */
  ageMinutes?: number;
  /** When only some rows are stale: how many, of the rows that say whether they are... */
  staleCount?: number;
  staleSymbol?: string;
  observationCount?: number;
  /**
   * How many of those rows are at a nominal price, nothing having traded
   * (`nominal`): the venue's price for its latest session, counted apart
   * from stale rows. The status line reads `1 of 3 nominal`, or `nominal`
   * when every row is.
   */
  nominalCount?: number;
  /** ...and what the rest are. */
  feed?: "live" | "delayed";
  /**
   * Delayed rows sit beside live ones (an ETF 15 minutes behind beside a coin streamed live), so the line says
   * both, `live and 15 min delayed`, never the delay alone as if it held for every row.
   */
  liveToo?: true;
  basis?: string;
  /** Set when the dates are the start of a period: the status line then reads `Sep 2026 (monthly)`. */
  periodicity?: "monthly" | "quarterly" | "semiannual" | "annual";
  /**
   * The newest bar's week or month had not ended, and the last day it covers
   * so far (`asOf`, when known): the status line reads `month to date, through
   * Thu 15 Oct 2026`.
   */
  periodToDate?: { period: "week" | "month"; through?: string };
  /** The local date of the session close `asOf` is, when the newest observation is its venue's latest close. */
  asOfClose?: string;
  asOfTradeDate?: string;
  /** A session list of a part of `asOfClose`'s session (declared `sessionList.part`), named in its place: `pre-market`. */
  asOfSessionPart?: "pre-market" | "after-hours";
  /**
   * `asOf` is the last print of a session that has closed since, taken
   * before its close (a feed that stopped early): `last print 12:14 UTC`,
   * never that session's close.
   */
  asOfLastPrint?: true;
  /**
   * Whose trading day the dated as-of (`asOfClose`, or a date-only `asOf`) is,
   * when one market's calendar dates it: `US`, or a venue code such as `ASX`.
   */
  tradingDayMarket?: string;
  /** Where the venues of a quote report stand now, from their session calendars. */
  market?: ReportMarket;
  /**
   * With a declared `datesEachVenue`, when the rows trade on two or three
   * markets that do not all stand alike: where each stands and when it opens,
   * which the status line gives in place of `market` (`LSE opens 08:00 UTC ·
   * US 13:30 UTC`).
   */
  markets?: VenueMarket[];
  /**
   * With a declared `datesEachVenue`, when the rows trade on more than one
   * market: each market's session date, which the status line gives in place
   * of the newest row's alone.
   */
  venueSessions?: VenueSessionDate[];
  /**
   * For a dataset (declared `dataset`, with no quote among its rows): whole UTC
   * days from the last day its newest observation covers to when this report
   * was built. A capture's status line then reads `observed Sun 4 Oct · lag 6d`.
   */
  lagDays?: number;
  /** Elapsed age of a timestamped dataset observation, independent of UTC day changes. */
  observationAgeMinutes?: number;
  /**
   * What the newest observation is, for a dataset that names it (`last
   * trade`): every line then reads `Source: DTCC · last trade 2026-10-09 · lag 2 days`.
   */
  observation?: string;
  /**
   * Each source's own newest observation, in the order declared, when the data
   * comes from several sources polled apart: `asOf` is the newest of them.
   */
  sources?: ReportSourceAsOf[];
  /**
   * Whole minutes from the oldest of `sources` (or, declared `oldestAge` or
   * `ageOnly`, the oldest observation) to when this report was built: `oldest 9 min`.
   */
  oldestAgeMinutes?: number;
  /** The data states no feed (`status` is `unreported`) and its line says only its time and age (`ageOnly`). */
  ageOnly?: true;
  /** What the newest observation is, said before its time: `newest story Tue 29 Sep 2026 20:17 UTC`. */
  asOfLabel?: string;
  /** The newest observation is a bar of this many minutes opening at `asOf`: the line names its span (`last bar 15:00–16:00 UTC`). */
  barMinutes?: number;
  barCloseBoundary?: { at: string; session: "regular" | "extended" | "unreported" };
  /**
   * The newest row is a regular-session bar stamped at or after its session's
   * regular close, this instant: no bar opens there, so `asOf` is when the row
   * was observed and the line names that time alone, with no span (`last bar
   * stamped 18:00 UTC (regular close 18:00 UTC)`). `barMinutes` is then absent.
   */
  barStampedAfterClose?: string;
  /** The line says when the report was retrieved after the newest observation's date (`retrieved Wed 28 Oct 2026 19:07 UTC`). */
  retrievedToo?: true;
  /** What the figures are, said after the status: `funding = current estimate, pays 08:00 UTC`. */
  note?: string;
  /** Shorter forms of `note`, in the order a capture's line too long for it tries them. */
  noteVariants?: string[];
  /** When the figures reach readers and when the next are due, said right after the as-of date. */
  schedule?: string;
  /** Shorter forms of `schedule`, in the order a status line too long for it tries them. */
  scheduleVariants?: string[];
  /** Who published the figures, when the data names them. */
  publisher?: string;
  /** When the publisher released the data, an ISO instant in UTC or an ISO date, when the data states it. */
  publishedAt?: string | null;
  fredUpdatedAt?: string;
  /** When this report was built. */
  retrievedAt: string;
  /**
   * Refreshing the data failed and a copy saved earlier answered: when that
   * copy was saved, an ISO instant in UTC. The status line then says
   * `couldn't refresh; saved copy from 21:49 UTC` in place of how current the data is.
   */
  savedAt?: string;
  /**
   * Nothing was served: the data service could not be reached and no saved
   * copy answered. The line then names no time, since nothing was retrieved.
   */
  unreached?: true;
}

/**
 * The freshness a command prints, saying when what it shows (`shown`: its
 * rows, or the data its line is drawn from) came from a copy saved earlier
 * because refreshing it failed (`collectSavedCopies`): its status line then
 * reads `couldn't refresh; saved copy from 21:49 UTC` instead of live or delayed.
 */
export function withSavedCopy<F extends ReportFreshness | undefined>(freshness: F, shown: unknown): F {
  if (!freshness || freshness.savedAt) return withServedCopies(freshness);
  const savedAt = savedCopyShownAt(shown);
  return withServedCopies(savedAt == null ? freshness : { ...freshness, savedAt: new Date(savedAt).toISOString() });
}

/**
 * The freshness of a report built while the command was served copies of
 * datasets read earlier (`servedCopiesAt`): retrieved when the oldest of them
 * was read, not when the report was built, and a saved copy when a failed
 * refresh fell back to one. A report whose rows were rebuilt from such a read
 * (INS's trades from a filing list) carries no mark of it, so it is dated so.
 */
function withServedCopies<F extends ReportFreshness | undefined>(freshness: F): F {
  if (!freshness || freshness.unreached) return freshness;
  const { retrievedAt, savedAt } = servedCopiesAt();
  if (retrievedAt == null) return freshness;
  const built = Date.parse(freshness.retrievedAt);
  return {
    ...freshness,
    ...(Number.isFinite(built) && retrievedAt < built ? { retrievedAt: new Date(retrievedAt).toISOString() } : {}),
    ...(savedAt != null && !freshness.savedAt ? { savedAt: new Date(savedAt).toISOString() } : {}),
  };
}

/** One source's newest observation: an ISO instant in UTC. */
interface ReportSourceAsOf {
  source: string;
  asOf: string;
}

const DEFAULT_REPORT_SOURCE = "Gloom Cloud";

/** Top-level row and metadata keys that say when a value was observed. */
const OBSERVATION_KEYS = [
  "asOf", "asOfDate", "observedAt", "quoteTime",
  "quoteAsOf", "priceAsOf", "sourceAsOf", "lastTradeTime", "timestamp",
];
// Updates can be refresh stamps; use them only when there is no explicit observation.
const UPDATE_KEYS = ["lastUpdated", "updatedAt"];
// A stamp a little ahead of this clock is skew; further ahead it is a schedule, not an observation.
const FUTURE_TOLERANCE_MS = 10 * 60_000;
const OLDEST_GAP_MS = 24 * 60 * 60_000;
// A scheduled release can slip by hours; a day past it, the data has missed it.
const RELEASE_GRACE_MS = 24 * 60 * 60_000;

interface FeedSignals {
  live: boolean;
  delayed: boolean;
  delayMinutes?: number;
  minDelayMinutes?: number;
  /** A record-wide stale flag (metadata), read only when no row says whether it is stale. */
  stale: boolean;
  /** Rows and series that carry a `stale` flag, and the times of those that are stale... */
  flagged: number;
  staleTimes: Array<ReportTime | null>;
  staleSymbol?: string;
  /** ...and how many of them are at a nominal price instead (`nominal`). */
  nominal: number;
  /** Rows that name the venue whose sessions they follow (`sessionExchange`), with their time. */
  sessions: SessionObservation[];
}

interface Observations {
  /** One time per row, item or series: what `oldest` compares. */
  units: ReportTime[];
  /** Metadata and snapshot stamps: candidates for `asOf` only. */
  extra: ReportTime[];
  /** A unit dated by the period it covers whose row says when it was released (`releasedOn`), and how often. */
  releases?: Map<ReportTime, UnitRelease>;
}

interface UnitRelease {
  released: ReportTime | null;
  periodicity?: NonNullable<HeadlessPaneFreshness["periodicity"]>;
}

const PERIODICITIES = new Set<unknown>(["monthly", "quarterly", "semiannual", "annual"]);

/** What a dated row says of its release: `releasedOn` and its `periodicity`, when it names either. */
function readUnitRelease(record: Record<string, unknown>, time: ReportTime, now: number, observations: Observations): void {
  const hasPeriodicity = PERIODICITIES.has(record.periodicity);
  if (!time.dateOnly || (record.releasedOn == null && !hasPeriodicity)) return;
  (observations.releases ??= new Map()).set(time, {
    released: releaseTime(record.releasedOn as HeadlessPaneFreshness["releasedOn"], time, now),
    ...(hasPeriodicity ? { periodicity: record.periodicity as UnitRelease["periodicity"] } : {}),
  });
}

/**
 * The release and periodicity of the newest observation when the rows dated
 * `asOf` all say the same one; nothing when any of them names none, or they
 * disagree (a monthly and a weekly figure dated the same day).
 */
function newestUnitRelease(observations: Observations, asOf: ReportTime): UnitRelease | null {
  if (observations.extra.some((time) => time.time > asOf.time)) return null;
  const newest = observations.units.filter((time) => time.time === asOf.time);
  const releases = newest.map((time) => observations.releases?.get(time) ?? null);
  const [first] = releases;
  if (!first || releases.some((release) => !release
    || release.released?.time !== first.released?.time || release.periodicity !== first.periodicity)) return null;
  return first;
}

function emptySignals(): FeedSignals {
  return { live: false, delayed: false, stale: false, flagged: 0, staleTimes: [], nominal: 0, sessions: [] };
}

function readFeedSignals(record: Record<string, unknown>, signals: FeedSignals): void {
  if (record.dataSource === "live") signals.live = true;
  if (record.dataSource === "delayed") signals.delayed = true;
  const delay = record.delayMinutes;
  if (typeof delay === "number" && Number.isFinite(delay) && delay > 0) {
    signals.delayed = true;
    signals.delayMinutes = Math.max(signals.delayMinutes ?? 0, delay);
    signals.minDelayMinutes = Math.min(signals.minDelayMinutes ?? delay, delay);
  }
}

/** A quote row's venue and reported session, so the report can say whether its market is open. */
function readSession(record: Record<string, unknown>, time: ReportTime | null, signals: FeedSignals): void {
  const exchange = record.sessionExchange;
  if (typeof exchange !== "string" || !exchange.trim()) return;
  const calendar = readIndexSession(record.sessionCalendar);
  signals.sessions.push({
    exchange,
    ...(typeof record.marketState === "string" ? { marketState: record.marketState } : {}),
    time,
    ...(calendar ? { calendar } : {}),
    // A row at its venue's nominal price is that session's price, however old its last trade.
    ...(record.nominal === true ? { nominal: true as const } : {}),
    ...(record.futuresPriceKind === "settlement" ? { settlement: true as const } : {}),
  });
}

/**
 * A row's or series' own stale flag; worst of across them, counted so a partly
 * stale board says how much. A row at a nominal price (`nominal`: an untraded
 * counter's, whose last trade is old) is its venue's latest price, counted as
 * nominal rather than stale.
 */
function readUnitStale(record: Record<string, unknown>, time: ReportTime | null, signals: FeedSignals): void {
  if (typeof record.stale !== "boolean") return;
  signals.flagged += 1;
  if (record.nominal === true) signals.nominal += 1;
  else if (record.stale) {
    signals.staleTimes.push(time);
    signals.staleSymbol = signals.staleTimes.length === 1 && typeof record.quoteSymbol === "string" ? record.quoteSymbol : undefined;
  }
}

function observedTime(record: Record<string, unknown>, now: number, keys: readonly string[] = OBSERVATION_KEYS): ReportTime | null {
  let newest: ReportTime | null = null;
  for (const key of keys) {
    const time = parseReportTime(record[key]);
    if (time && time.time <= now + FUTURE_TOLERANCE_MS && (!newest || time.time > newest.time)) newest = time;
  }
  return newest;
}

function resultRecords(definition: Pick<HeadlessPaneDefinition, "shape">, result: HeadlessPaneResult): HeadlessPaneRow[] {
  switch (definition.shape) {
    case "rows":
      return (result as { rows: HeadlessPaneRow[] }).rows;
    case "bundle":
      return (result as HeadlessBundleResult).sections.flatMap((section) => (
        "rows" in section && section.rows ? section.rows : []
      ));
    case "snapshot":
      return (result as HeadlessSnapshotResult).items;
    case "series":
      return [];
    default: {
      const _exhaustive: never = definition.shape;
      return _exhaustive;
    }
  }
}

function seriesNewestTime(series: HeadlessSeriesResult["series"][number], now: number): ReportTime | null {
  for (let index = series.points.length - 1; index >= 0; index -= 1) {
    const point = series.points[index]!;
    if (point.value == null && point.close == null) continue;
    const time = parseReportTime(point.date);
    if (time && time.time <= now + FUTURE_TOLERANCE_MS) return time;
  }
  return null;
}

function collect(
  definition: Pick<HeadlessPaneDefinition, "shape">,
  result: HeadlessPaneResult,
  now: number,
  { observedKey, ignoreStaleFlags, observations: declaredObservations }: Pick<HeadlessPaneFreshness, "observedKey" | "ignoreStaleFlags" | "observations">,
): { signals: FeedSignals; observations: Observations } {
  const signals = emptySignals();
  const observations: Observations = { units: [], extra: [] };
  const rowKeys = observedKey ? [observedKey] : OBSERVATION_KEYS;
  for (const row of declaredObservations ?? resultRecords(definition, result)) {
    if (!isRecord(row)) continue;
    readFeedSignals(row, signals);
    const time = observedTime(row, now, rowKeys)
      ?? (observedKey ? null : observedTime(row, now, UPDATE_KEYS));
    if (!ignoreStaleFlags) readUnitStale(row, time, signals);
    readSession(row, time, signals);
    if (time) {
      observations.units.push(time);
      readUnitRelease(row, time, now, observations);
    }
  }
  if (definition.shape === "series" && !declaredObservations) {
    for (const series of (result as HeadlessSeriesResult).series) {
      const record = series as unknown as Record<string, unknown>;
      readFeedSignals(record, signals);
      const time = seriesNewestTime(series, now);
      if (!ignoreStaleFlags) readUnitStale(record, time, signals);
      if (time) observations.units.push(time);
    }
  }
  if (isRecord(result.metadata)) {
    readFeedSignals(result.metadata, signals);
    if (result.metadata.stale === true && !ignoreStaleFlags) signals.stale = true;
    // An explicit summary as-of can be a real observation (CRYP's newest quote).
    // A summary update stamp must not supersede dated rows.
    const time = observedKey ? null : observedTime(result.metadata, now)
      ?? (observations.units.length ? null : observedTime(result.metadata, now, UPDATE_KEYS));
    if (time) observations.extra.push(time);
    // A board whose figures follow one venue's sessions (HM's) names it as a quote row does.
    readSession(result.metadata, time, signals);
  }
  if (definition.shape === "snapshot" && !observedKey) {
    const time = parseReportTime((result as HeadlessSnapshotResult).asOf);
    if (time && time.time <= now + FUTURE_TOLERANCE_MS) observations.extra.push(time);
  }
  return { signals, observations };
}

/** Rows that are quotes: a feed (live or delayed) or a venue's session dates them. */
function rowsAreQuotes(signals: FeedSignals): boolean {
  return signals.live || signals.delayed || signals.sessions.length > 0;
}

function isoTime(time: ReportTime): string {
  return time.dateOnly ? new Date(time.time).toISOString().slice(0, 10) : new Date(time.time).toISOString();
}

function newest(times: ReportTime[]): ReportTime | null {
  return times.reduce<ReportTime | null>((best, time) => (!best || time.time > best.time ? time : best), null);
}

function oldest(times: ReportTime[]): ReportTime | null {
  return times.reduce<ReportTime | null>((best, time) => (!best || time.time < best.time ? time : best), null);
}

/** The declaration with the result's own fields winning over the definition's. */
function mergeDeclarations(...declarations: Array<HeadlessPaneFreshness | undefined>): HeadlessPaneFreshness {
  const merged: HeadlessPaneFreshness = {};
  for (const declaration of declarations) {
    if (!declaration) continue;
    for (const [key, value] of Object.entries(declaration)) {
      if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
    }
  }
  return merged;
}

const FEED_RANK: Record<"live" | "delayed" | "stale", number> = { live: 0, delayed: 1, stale: 2 };

function worstFeedStatus(statuses: Array<"live" | "delayed" | "stale">): "live" | "delayed" | "stale" | null {
  return statuses.reduce<"live" | "delayed" | "stale" | null>((worst, status) => (
    !worst || FEED_RANK[status] > FEED_RANK[worst] ? status : worst
  ), null);
}

/**
 * Completed sessions after the day of `newest`, counted back from `now`, up to
 * `limit`: the US's, or `exchange`'s when the app knows its sessions.
 */
function sessionsAfter(newest: ReportTime, now: number, limit: number, exchange?: string): number {
  const newestDate = new Date(newest.time).toISOString().slice(0, 10);
  const venue = exchange && latestRegularSessionClose(exchange, now) ? exchange : "NYSE";
  let count = 0;
  let cursor = now;
  while (count < limit) {
    const close = latestRegularSessionClose(venue, cursor);
    if (!close || close.date <= newestDate) break;
    count += 1;
    cursor = close.close - 1;
  }
  return count;
}

/** What the data's declared schedule says about its age, whatever kind of data it is. */
function overdue(declared: HeadlessPaneFreshness, asOf: ReportTime | null, now: number): boolean {
  const nextExpected = declared.nextExpectedAt != null ? parseReportTime(declared.nextExpectedAt) : null;
  if (nextExpected != null && now > nextExpected.time + RELEASE_GRACE_MS) return true;
  if (!asOf) return false;
  if (declared.maxAgeMinutes != null && now - asOf.time > declared.maxAgeMinutes * 60_000) return true;
  return declared.cadence === "daily" && sessionsAfter(asOf, now, 2, declared.cadenceExchange) > 1;
}

/**
 * Whole UTC days from the last day an observation covers to `now`: its own
 * day, or the last day of the month, quarter or year a periodic date starts.
 * September's figure read on 10 Oct lags 10 days, not 39.
 */
function datasetLagDays(observed: ReportTime, periodicity: ReportFreshness["periodicity"], now: number): number {
  const day = new Date(observed.time);
  const year = day.getUTCFullYear();
  const month = day.getUTCMonth();
  const through = !periodicity ? Date.UTC(year, month, day.getUTCDate())
    // Day 0 of the month after the period is its last day.
    : periodicity === "monthly" || periodicity === "semiannual" ? Date.UTC(year, month + 1, 0)
      : periodicity === "quarterly" ? Date.UTC(year, month - (month % 3) + 3, 0)
        : Date.UTC(year, 12, 0);
  const today = new Date(now);
  const todayStart = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.max(0, Math.round((todayStart - through) / DAY_MS));
}

interface FreshnessInputs {
  declared: HeadlessPaneFreshness;
  signals: FeedSignals;
  observations: Observations;
  now: number;
}

/** The declared sources that name themselves and carry a time, in the order declared. */
function declaredSources(declared: HeadlessPaneFreshness, now: number): Array<{ source: string; time: ReportTime }> {
  return (declared.sources ?? []).flatMap(({ source, asOf }) => {
    const name = source.trim();
    const time = observedTime({ asOf }, now, ["asOf"]);
    return name && time && !time.dateOnly ? [{ source: name, time }] : [];
  });
}

/**
 * A declared release of the newest observation, when it is after the
 * observation's day (or a time on it) and not in the future; null for anything
 * else, a figure released the day it is dated by among them.
 */
function releaseTime(declared: HeadlessPaneFreshness["releasedOn"], observed: ReportTime, now: number): ReportTime | null {
  const released = parseReportTime(declared);
  if (!released || released.time < observed.time || released.time > now + FUTURE_TOLERANCE_MS) return null;
  return released.dateOnly && released.time === observed.time ? null : released;
}

/** A declared bar period still forming, its last day read as a date; null for anything else. */
function readPeriodToDate(declared: HeadlessPaneFreshness["periodToDate"], now: number): { period: "week" | "month"; through: ReportTime | null } | null {
  if (declared?.period !== "week" && declared?.period !== "month") return null;
  const through = declared.through ? parseReportTime(declared.through) : null;
  return { period: declared.period, through: through?.dateOnly && through.time <= now + FUTURE_TOLERANCE_MS ? through : null };
}

/** A report's freshness, dated by the dataset copies the command was served where it read them (`withServedCopies`). */
function resolveFreshness(inputs: FreshnessInputs): ReportFreshness {
  return withServedCopies(resolveReadFreshness(inputs));
}

function resolveReadFreshness({ declared, signals, observations, now }: FreshnessInputs): ReportFreshness {
  const sources = declaredSources(declared, now);
  // Sources date the data by their own observations, as a declared as-of does.
  const declaredAsOf = observedTime({ asOf: declared.asOf }, now, ["asOf"]) ?? newest(sources.map(({ time }) => time));
  // A bar still forming covers its period through a later day than the one it is dated by.
  const periodToDate = readPeriodToDate(declared.periodToDate, now);
  const asOf = declaredAsOf ?? periodToDate?.through ?? newest([...observations.units, ...observations.extra]);
  // The oldest source, not the newest, says how far behind the view can be. A line that is dated by its age says how
  // old its oldest observation is, even beside each source's newest: a source can stream some rows and not others.
  const oldestSource = oldest(sources.map(({ time }) => time));
  const agedFrom = declared.ageOnly ? oldest(observations.units) ?? oldestSource ?? asOf
    : oldestSource ?? (declared.oldestAge ? oldest(observations.units) ?? asOf : null);
  const oldestAgeMinutes = agedFrom && !agedFrom.dateOnly ? Math.max(0, Math.floor((now - agedFrom.time) / 60_000)) : null;
  // A loader that dates its data itself also says how old the oldest part is, or nothing;
  // `oldest: null` says the rows are a history, whose first entry is not stale data.
  const oldestTime = declared.oldest != null ? parseReportTime(declared.oldest)
    : declaredAsOf || declared.oldest === null ? null : oldest(observations.units);
  const oldestUnit = declared.citeOldest ? oldest(observations.units) : null;
  const late = overdue(declared, asOf, now);

  let status: ReportFreshnessStatus;
  let delayMinutes: number | undefined;
  let minDelayMinutes: number | undefined;
  let staleAt: ReportTime | null = null;
  let partial: { staleCount: number; observationCount: number; feed?: "live" | "delayed" } | null = null;
  const notAFeed = declared.status === "not-a-feed";
  const feed = declared.status === "not-a-feed" || declared.status === "unreported" ? null : worstFeedStatus([
    ...(declared.status ? [declared.status] : []),
    ...(signals.live ? ["live" as const] : []),
    ...(signals.delayed ? ["delayed" as const] : []),
  ]);
  const staleRows = signals.staleTimes.length;
  // Rows that say whether they are stale outrank a summary flag beside them.
  const allStale = feed === "stale" || late
    || (signals.flagged > 0 ? staleRows === signals.flagged : signals.stale);
  if (allStale) {
    status = "stale";
    staleAt = asOf;
  } else if (staleRows > 0) {
    status = "stale";
    partial = {
      staleCount: staleRows,
      observationCount: signals.flagged,
      ...(!notAFeed && (feed === "live" || feed === "delayed") ? { feed } : {}),
    };
    staleAt = oldest(signals.staleTimes.filter((time): time is ReportTime => time != null));
  } else {
    status = notAFeed ? "not-a-feed" : feed ?? "unreported";
  }
  // A board whose rows are some live, some delayed is mixed, which the delay alone would not say.
  const liveToo = !notAFeed && signals.live && signals.delayed && (status === "delayed" || partial?.feed === "delayed");
  // A partly stale board still says how far its fresh rows are held back.
  if (!notAFeed && (status === "delayed" || partial?.feed === "delayed")) {
    delayMinutes = declared.delayMinutes ?? signals.delayMinutes;
    if (declared.delayMinutes == null && signals.minDelayMinutes != null && delayMinutes != null && signals.minDelayMinutes < delayMinutes) {
      minDelayMinutes = signals.minDelayMinutes;
    }
  }
  const rowsSession = reportMarketSession(signals.sessions, now);
  // A list of one market taken once its session closed names that session, and where the market stands now.
  const listed = declared.sessionList && asOf && !asOf.dateOnly ? shownSessionList(declared.sessionList, asOf.time, now) : null;
  const { closeDate, closeMarket } = listed ?? rowsSession;
  const market = listed?.market ?? rowsSession.market;
  const lastPrint = !listed && rowsSession.lastPrint;
  const venueSessions = declared.datesEachVenue && !declaredAsOf ? reportVenueSessionDates(signals.sessions, now) : [];
  // Each market's own state and open, when they are not all one: `LSE opens 08:00 UTC · US 13:30 UTC`.
  const venueMarkets = declared.datesEachVenue ? reportVenueMarkets(signals.sessions, now) : [];
  const markets = venueMarkets.length > 0 && !sameMarketText(venueMarkets, now) ? venueMarkets : [];
  // The close wording dates the newest observation, so only when that is what `asOf` is.
  const asOfClose = closeDate && asOf && (!declaredAsOf || listed) ? closeDate : null;
  const asOfLastPrint = lastPrint && asOf && !asOf.dateOnly && !declaredAsOf;
  const tradingDayMarket = asOfClose ? closeMarket
    : asOf?.dateOnly ? declared.tradingDayMarket?.trim() || null : null;
  // Rows dated by the period they cover can say how often they publish and when the newest was released.
  const unitRelease = asOf && !declaredAsOf && !periodToDate ? newestUnitRelease(observations, asOf) : null;
  const periodicity = (declared.periodicity ?? unitRelease?.periodicity) && asOf?.dateOnly
    ? declared.periodicity ?? unitRelease?.periodicity : undefined;
  // Rows that are quotes (a feed, a venue's session) keep the market line, even on a dataset's pane.
  const quoted = rowsAreQuotes(signals);
  // A dataset disseminated with a delay (DTCC's swap tape) lags its newest observation all the same.
  const datasetTime = declared.dataset && !quoted && (status === "not-a-feed" || status === "stale" || status === "delayed") ? asOf : null;
  const lagDays = datasetTime?.dateOnly ? datasetLagDays(datasetTime, periodicity, now) : null;
  const observationAgeMinutes = datasetTime && !datasetTime.dateOnly ? Math.max(0, Math.floor((now - datasetTime.time) / 60_000)) : null;
  const observation = datasetTime ? declared.observation?.trim() : undefined;

  const note = declared.note?.trim();
  const noteVariants = note ? (declared.noteVariants ?? []).map((variant) => variant.trim()).filter((variant) => variant && variant !== note) : [];
  const asOfLabel = asOf ? declared.asOfLabel?.trim() : undefined;
  const barSize = asOf && !asOf.dateOnly && !declaredAsOf && declared.barMinutes != null && declared.barMinutes > 0 ? declared.barMinutes : undefined;
  const barVenue = declared.barSessionVenue ?? declared.cadenceExchange;
  const barStampedAfterClose = asOf && barSize && declared.barSession === "regular" ? regularCloseAtOrBefore(asOf.time, barVenue) : null;
  const barMinutes = barStampedAfterClose ? undefined : barSize;
  const barCloseBoundary = asOf && barMinutes && declared.barSession
    ? barBoundary(asOf.time, barMinutes, barVenue, declared.barSession) : null;
  const schedule = declared.schedule?.trim();
  const scheduleVariants = schedule ? (declared.scheduleVariants ?? []).map((variant) => variant.trim()).filter((variant) => variant && variant !== schedule) : [];
  const publisher = declared.publisher?.trim();
  const publishedAt = parseReportTime(declared.publishedAt);
  const fredUpdatedAt = parseReportTime(declared.fredUpdatedAt);
  // A figure dated by the period it covers is as of its release: September's permits
  // are dated 1 Sep and were released 20 Oct. Age, staleness and the oldest stay the observation's.
  const released = asOf?.dateOnly && !declared.dataset && !periodToDate
    ? releaseTime(declared.releasedOn, asOf, now) ?? unitRelease?.released ?? null : null;
  // The oldest row's own period, when the rows name theirs (a quarterly figure among daily ones).
  const oldestRelease = !declared.periodicity && oldestTime ? observations.releases?.get(oldestTime) : undefined;
  const oldestPeriodicity = declared.oldestPeriodicity !== undefined ? declared.oldestPeriodicity
    : oldestRelease ? oldestRelease.periodicity ?? null : unitRelease?.periodicity ? null : undefined;
  // Series that each end on their own day name the oldest one's day even a day apart (`oldestAnyDay`).
  const namesOldest = !listed && !!asOf && !!oldestTime && (asOf.time - oldestTime.time > OLDEST_GAP_MS
    || (declared.oldestAnyDay === true && declared.oldest != null && isoTime(oldestTime).slice(0, 10) < isoTime(asOf).slice(0, 10)));
  return {
    // A declared null source says the data has no name to give, which is left out rather than called Gloom Cloud.
    source: declared.source === null ? ""
      : declared.source?.trim() || (sources.length ? [...new Set(sources.map(({ source }) => source))].join(", ") : DEFAULT_REPORT_SOURCE),
    asOf: released ? isoTime(released) : asOf ? isoTime(asOf) : null,
    ...(released && asOf ? { referencePeriod: isoTime(asOf) } : {}),
    ...(namesOldest ? {
      oldest: isoTime(oldestTime!),
      ...(oldestPeriodicity !== undefined && (oldestPeriodicity ?? undefined) !== periodicity ? { oldestPeriodicity } : {}),
    } : {}),
    ...(asOf && oldestUnit && oldestUnit.time < asOf.time ? { oldestObservation: isoTime(oldestUnit) } : {}),
    status,
    ...(delayMinutes != null && delayMinutes > 0 ? { delayMinutes } : {}),
    ...(minDelayMinutes != null && minDelayMinutes > 0 ? { minDelayMinutes } : {}),
    ...(liveToo ? { liveToo: true as const } : {}),
    ...(status === "stale" && staleAt ? { ageMinutes: Math.max(0, Math.floor((now - staleAt.time) / 60_000)) } : {}),
    ...(partial ?? {}),
    ...(partial && signals.staleSymbol ? { staleSymbol: signals.staleSymbol } : {}),
    ...(signals.nominal > 0 ? { nominalCount: signals.nominal, observationCount: signals.flagged } : {}),
    ...(status === "not-a-feed" && declared.basis ? { basis: declared.basis } : {}),
    ...(periodicity ? { periodicity } : {}),
    ...(periodToDate && !declaredAsOf ? { periodToDate: { period: periodToDate.period, ...(periodToDate.through ? { through: isoTime(periodToDate.through) } : {}) } } : {}),
    ...(asOfClose ? { asOfClose } : {}),
    ...(!declaredAsOf && !listed && rowsSession.tradeDate && asOf?.time === rowsSession.tradeDate.time
      ? { asOfTradeDate: rowsSession.tradeDate.date } : {}),
    ...(asOfClose && listed?.part ? { asOfSessionPart: listed.part } : {}),
    ...(asOfLastPrint ? { asOfLastPrint: true as const } : {}),
    ...(tradingDayMarket ? { tradingDayMarket } : {}),
    ...(market ? { market } : {}),
    ...(markets.length > 0 ? { markets } : {}),
    ...(venueSessions.length > 0 ? { venueSessions } : {}),
    ...(lagDays != null ? { lagDays } : {}),
    ...(observationAgeMinutes != null ? { observationAgeMinutes } : {}),
    ...(observation ? { observation } : {}),
    ...(sources.length ? { sources: sources.map(({ source, time }) => ({ source, asOf: isoTime(time) })) } : {}),
    ...(oldestAgeMinutes != null ? { oldestAgeMinutes } : {}),
    ...(status === "unreported" && declared.ageOnly ? { ageOnly: true as const } : {}),
    ...(asOfLabel ? { asOfLabel } : {}),
    ...(barMinutes ? { barMinutes } : {}),
    ...(barCloseBoundary ? { barCloseBoundary } : {}),
    ...(barStampedAfterClose ? { barStampedAfterClose } : {}),
    ...(asOf && declared.retrievedToo ? { retrievedToo: true as const } : {}),
    ...(note ? { note } : {}),
    ...(noteVariants.length > 0 ? { noteVariants } : {}),
    ...(schedule ? { schedule } : {}),
    ...(scheduleVariants.length > 0 ? { scheduleVariants } : {}),
    ...(publisher ? { publisher } : {}),
    ...(publishedAt ? { publishedAt: isoTime(publishedAt) } : declared.publishedAt === null ? { publishedAt: null } : {}),
    ...(fredUpdatedAt ? { fredUpdatedAt: isoTime(fredUpdatedAt) } : {}),
    retrievedAt: declaredRetrieval(declared.retrievedAt, now) ?? new Date(now).toISOString(),
  };
}

/** A declared retrieval (`retrievedAt`): when the source last read the data, not in the future. */
function declaredRetrieval(value: string | undefined, now: number): string | null {
  const time = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(time) && time <= now + FUTURE_TOLERANCE_MS ? new Date(time).toISOString() : null;
}

/**
 * Source, as-of and status for a headless report: what the loader declared
 * (the result's `freshness` over the definition's), the rest read from the
 * standard signals in the result. Never live unless the data says so.
 */
export function deriveHeadlessFreshness(
  definition: Pick<HeadlessPaneDefinition, "shape" | "freshness">,
  result: HeadlessPaneResult,
  now = Date.now(),
): ReportFreshness {
  return deriveCaptureReport(definition, result, now).freshness;
}

/** A pane's report as a capture of the pane reads it. */
export interface CaptureReport {
  /** What `fn` says about the data. */
  freshness: ReportFreshness;
  /**
   * The report says what its data is (a declared status) and its rows are
   * neither quotes (a feed, a venue's session) nor a listing's prices: EE's
   * estimates, MDAY's study, COT's weekly report. A capture then ends as `fn`
   * does, not with the quotes the page loaded beside them.
   */
  declaresData: boolean;
}

/** `deriveHeadlessFreshness`, and whether that line is the report's own word on its data. */
export function deriveCaptureReport(
  definition: Pick<HeadlessPaneDefinition, "shape" | "freshness">,
  result: HeadlessPaneResult,
  now = Date.now(),
): CaptureReport {
  const declared = mergeDeclarations(definition.freshness, result.freshness);
  const { signals, observations } = collect(definition, result, now, declared);
  return {
    freshness: resolveFreshness({ declared, signals, observations, now }),
    declaresData: !!declared.status && declared.prices !== true && !rowsAreQuotes(signals),
  };
}

/**
 * A rendered view has no structured data: the source is the pane's
 * declaration, the times are the cells that carry an instant, and the state
 * is what the pane's own footer says, or not reported. A pane that dates its
 * figures itself publishes `observed` records, read as a headless report's
 * rows are: quote or rate times, feed, delay, stale flags and venue sessions.
 */
export function deriveRenderedFreshness(
  declared: HeadlessPaneFreshness | undefined,
  input: { footerText: string; cellTimes: unknown[]; observed?: readonly Record<string, unknown>[] },
  now = Date.now(),
): ReportFreshness {
  const merged = mergeDeclarations(declared);
  const observed = input.observed?.length
    ? collect({ shape: "rows" }, { rows: input.observed as HeadlessPaneRow[] }, now, merged)
    : null;
  const signals = observed?.signals ?? emptySignals();
  const footer = input.footerText;
  const delayed = /\b(\d+)\s*(?:m|min|minutes?)\s+delayed\b/i.exec(footer);
  if (delayed) {
    signals.delayed = true;
    signals.delayMinutes = Number(delayed[1]);
  } else if (/\bdelayed\b/i.test(footer)) {
    signals.delayed = true;
  }
  if (/\bstale\b/i.test(footer)) signals.stale = true;
  if (/\breal-time\b/i.test(footer)) signals.live = true;
  const units = input.cellTimes
    .map((value) => parseReportTime(value))
    .filter((time): time is ReportTime => time != null && time.time <= now + FUTURE_TOLERANCE_MS);
  return resolveFreshness({
    declared: merged,
    signals,
    // Rendered rows are often a history (a news list, a filing feed), so only the newest is cited.
    observations: {
      units: observed?.observations.units ?? [],
      extra: [...(observed?.observations.extra ?? []), ...units],
      ...(observed?.observations.releases ? { releases: observed.observations.releases } : {}),
    },
    now,
  });
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const MINUTES_PER_DAY = 24 * 60;
const DAY_MS = 24 * 60 * 60_000;
/** A reopen further ahead than this reads with its date, not just its weekday. */
const WEEKDAY_ONLY_MS = 6 * DAY_MS;

/**
 * `Fri 9 Oct 2026` for a `YYYY-MM-DD` date. Always with its year: a report
 * read later, or pasted somewhere, still says which day it means.
 */
function dayText(date: string): string {
  const day = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(day.getTime())) return date;
  return `${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]} ${day.getUTCFullYear()}`;
}

/**
 * `US trading day Fri 9 Oct 2026`: a date names whose day it is when one
 * market's calendar dates it, so a reader a day ahead of New York does not take
 * the US Friday for their own. Never shifted to the reader's zone.
 */
function tradingDayText(date: string, market: string | undefined): string {
  return market ? `${market} trading day ${dayText(date)}` : dayText(date);
}

/** `Sep 2026`, `Q2 2026` or `2026` for the period a date starts; a semiannual estimate's month. */
function periodText(date: string, periodicity: NonNullable<ReportFreshness["periodicity"]>): string {
  const day = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(day.getTime())) return date;
  const year = day.getUTCFullYear();
  const month = day.getUTCMonth();
  return periodicity === "monthly" || periodicity === "semiannual" ? `${MONTHS[month]} ${year}`
    : periodicity === "quarterly" ? `Q${Math.floor(month / 3) + 1} ${year}`
      : `${year}`;
}

/**
 * A bar still forming: `month to date, through Thu 15 Oct 2026`, or with no
 * day to name, the period from its start, `Oct 2026 to date` or `week of Mon
 * 12 Oct 2026 to date`.
 */
export function periodToDateText({ period, through }: NonNullable<ReportFreshness["periodToDate"]>, asOf: string): string {
  if (through) return `${period} to date, through ${dayText(through)}`;
  return period === "month" ? `${periodText(asOf, "monthly")} to date` : `week of ${dayText(asOf)} to date`;
}

/** The period a FRED series frequency ("Monthly", "Quarterly") publishes in; null for daily and weekly series, whose dates are days. */
export function periodicityOf(frequency: string | null | undefined): ReportFreshness["periodicity"] | null {
  const word = frequency?.trim().toLowerCase() ?? "";
  return word.startsWith("monthly") ? "monthly" : word.startsWith("quarterly") ? "quarterly" : word.startsWith("annual") ? "annual" : null;
}

/**
 * `Fri 9 Oct 2026 23:59 UTC`, or `Fri 9 Oct 2026` for a date. With `local`, the
 * reader's own time follows when they set a zone: `(Sat 10 Oct 08:59 Asia/Tokyo)`.
 */
function timeText(value: string, local: boolean): string {
  const time = parseReportTime(value);
  if (!time) return value;
  const iso = new Date(time.time).toISOString();
  if (time.dateOnly) return dayText(iso);
  return `${dayText(iso)} ${iso.slice(11, 16)} UTC${local ? localTimeSuffix(time.time) : ""}`;
}

/**
 * How long a delay is, in the unit it is stated in: `15 min`, `12 h`, `3 days`.
 * A delay under two hours that is not a whole hour stays in minutes.
 */
function delayLength(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes));
  if (whole >= 2 * MINUTES_PER_DAY && whole % MINUTES_PER_DAY === 0) return `${whole / MINUTES_PER_DAY} days`;
  if (whole >= 60 && whole % 60 === 0) return `${whole / 60} h`;
  if (whole < 120) return `${whole} min`;
  return `${Math.round(whole / 60)} h`;
}

/**
 * `15 min delayed`, `15-20 min delayed` across venues, or `delayed` when the feed does not say; `live and 15 min
 * delayed` when live rows sit beside the delayed ones.
 */
function delayedText(freshness: Pick<ReportFreshness, "delayMinutes" | "minDelayMinutes" | "liveToo">): string {
  return freshness.liveToo ? `live and ${delayLengthText(freshness)}` : delayLengthText(freshness);
}

function delayLengthText(freshness: Pick<ReportFreshness, "delayMinutes" | "minDelayMinutes">): string {
  const most = freshness.delayMinutes;
  if (!most) return "delayed";
  const least = freshness.minDelayMinutes;
  if (least && least < most) {
    const [low, lowUnit] = delayLength(least).split(" ");
    const [high, highUnit] = delayLength(most).split(" ");
    return lowUnit === highUnit ? `${low}-${high} ${highUnit} delayed` : `up to ${delayLength(most)} delayed`;
  }
  return `${delayLength(most)} delayed`;
}

function ageText(minutes: number): string {
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.floor(hours / 24)} days`;
}

/**
 * How many rows are stale when only some are: `2 of 16 stale`, or `2 stale`
 * when `short`. Null when the report does not count them. One wording for a
 * report's status line, a capture's and the status a capture prints.
 */
export function staleRowsText(freshness: Pick<ReportFreshness, "staleCount" | "staleSymbol" | "observationCount">, short = false): string | null {
  if (freshness.staleCount == null || freshness.observationCount == null) return null;
  if (freshness.staleCount === 1 && freshness.staleSymbol) return `${freshness.staleSymbol} stale`;
  return `${short ? freshness.staleCount : `${freshness.staleCount} of ${freshness.observationCount}`} stale`;
}

/**
 * How many rows are at a nominal price: `nominal` when all are, `1 of 3
 * nominal` (`1 nominal` when `short`) when some are. Null when none is.
 */
function nominalRowsText(freshness: Pick<ReportFreshness, "nominalCount" | "observationCount">, short = false): string | null {
  const { nominalCount: count, observationCount: total } = freshness;
  if (!count || total == null) return null;
  if (count >= total) return "nominal";
  return `${short ? count : `${count} of ${total}`} nominal`;
}

/** `short` counts stale and nominal rows without their total (`2 stale`), for a narrow capture. */
function statusText(freshness: ReportFreshness, short = false): string {
  const nominal = nominalRowsText(freshness, short);
  const feed = feedStatusText(freshness, short);
  return nominal ? [feed, nominal].filter(Boolean).join(", ") : feed;
}

function feedStatusText(freshness: ReportFreshness, short: boolean): string {
  switch (freshness.status) {
    case "live":
      return "live";
    case "delayed":
      return delayedText(freshness);
    case "stale": {
      const stale = staleRowsText(freshness, short);
      if (stale) {
        const rest = freshness.feed === "live" ? "live" : freshness.feed === "delayed" ? delayedText(freshness) : null;
        return `${rest ? `${rest}, ` : ""}${stale}`;
      }
      // A line that says how old its oldest observation is does not say it twice.
      return freshness.ageMinutes != null && freshness.ageMinutes > 0 && freshness.oldestAgeMinutes == null ? `stale (${ageText(freshness.ageMinutes)} old)` : "stale";
    }
    case "not-a-feed":
      return freshness.basis ? `not a live feed (${freshness.basis})` : "not a live feed";
    case "unreported":
      // Keep any date or age, without inventing a feed status or announcing its absence.
      return "";
    default: {
      const _exhaustive: never = freshness.status;
      return _exhaustive;
    }
  }
}

/** Whether an ISO instant falls on the UTC day the report was built. */
function onRetrievalDay(iso: string, retrievedAt: string): boolean {
  return iso.slice(0, 10) === retrievedAt.slice(0, 10);
}

/**
 * What a report answered from a saved copy says in place of how current its
 * data is: `couldn't refresh; saved copy from 21:49 UTC`, with the day when the copy was
 * saved on another day than the report was built.
 */
function savedCopyText(savedAt: string, retrievedAt: string, local: boolean): string {
  const at = Date.parse(savedAt);
  if (!Number.isFinite(at)) return "couldn't refresh";
  const iso = new Date(at).toISOString();
  const time = onRetrievalDay(iso, retrievedAt) ? `${iso.slice(11, 16)} UTC${local ? localTimeSuffix(at) : ""}` : timeText(iso, local);
  return `couldn't refresh; saved copy from ${time}`;
}

/** `US and XETRA`, `US, XETRA and EPA`. */

/**
 * Each market's session date, markets on the same day and state said once:
 * `US, XETRA and EPA Tue 13 Oct 2026 close`, or `US Tue 13 Oct 2026 close,
 * XETRA Wed 14 Oct 2026 session` while Xetra trades.
 */
function venueSessionsText(sessions: readonly VenueSessionDate[]): string {
  const groups: Array<{ markets: string[]; date: string; close: boolean }> = [];
  for (const { market, date, close } of sessions) {
    const group = groups.find((entry) => entry.date === date && entry.close === close);
    if (group) group.markets.push(market);
    else groups.push({ markets: [market], date, close });
  }
  return groups.map(({ markets, date, close }) => `${listText(markets)} ${dayText(date)} ${close ? "close" : "session"}`).join(", ");
}

/**
 * The sessions' dates without the markets, for a line too narrow for them: `Mon 30 Nov 2026` where every market's is
 * that day, `Mon 30 Nov 2026 close` where every one has closed on it, else each day once with what its markets did
 * (`Fri 27 Nov 2026 close, Mon 30 Nov 2026 session`). `day` writes a date.
 */
function venueSessionDatesText(sessions: readonly VenueSessionDate[], day: (date: string) => string): string {
  const dates = [...new Set(sessions.map(({ date }) => date))].sort();
  return dates.map((date) => {
    const on = sessions.filter((session) => session.date === date);
    const state = on.every(({ close }) => close) ? " close" : on.every(({ close }) => !close) && dates.length > 1 ? " session" : "";
    return `${day(date)}${state}`;
  }).join(", ");
}

/** `30 Nov 2026`: a date without its weekday, for the narrowest lines. */
function bareDayText(date: string): string {
  return dayText(date).replace(/^[A-Z][a-z]{2} /, "");
}

/**
 * An as-of the feed stamped at exactly 00:00:00.000 UTC reads as the day it
 * names, as a date-only value does: a daily close, a filing's date or a
 * published report's has no time of day, so `Mon 26 Oct 2026 00:00 UTC` would
 * claim one. Quotes keep their time, as does anything a feed or a venue's
 * sessions date, and bars of a size under a day, whose midnight bar opens then.
 */
function asOfAsDay(freshness: ReportFreshness, time: ReportTime | null): ReportTime | null {
  if (!time || time.dateOnly || time.time % DAY_MS !== 0) return time;
  const feed = freshness.status === "live" || freshness.status === "delayed" || freshness.feed != null;
  const intradayBars = freshness.basis === "intraday bars";
  return feed || intradayBars || freshness.market || freshness.sources?.length || freshness.oldestAgeMinutes != null
    ? time : { ...time, dateOnly: true };
}

/**
 * The dated as-of: a session close, a UTC time, a date, or when the report was
 * retrieved; with the oldest observation unless `short`, or when the line says
 * how old the oldest is instead. `undated` leaves the day off a time of the
 * day the report was built, as a pane footer reads today.
 */
function asOfText(freshness: ReportFreshness, short: boolean, local: boolean, undated = false, compact?: "compact" | "tight"): string {
  // A compact line keeps the date and leaves out what names it (`HKEX trading day`, the markets of each session, the
  // time a list was read); a tight one the weekday too: `Mon 30 Nov 2026 close`, `30 Nov 2026 close`.
  const day = compact === "tight" ? bareDayText : dayText;
  if (!freshness.asOf) return `retrieved ${compact ? day(freshness.retrievedAt) : timeText(freshness.retrievedAt, local)}`;
  if (freshness.venueSessions?.length) {
    return compact ? venueSessionDatesText(freshness.venueSessions, day) : venueSessionsText(freshness.venueSessions);
  }
  const market = freshness.tradingDayMarket;
  const sessionDay = (date: string) => compact ? day(date) : tradingDayText(date, market);
  const instant = (value: string) => compact === "tight" ? timeText(value, local).replace(/^[A-Z][a-z]{2} /, "") : timeText(value, local);
  const period = freshness.periodicity;
  const time = asOfAsDay(freshness, parseReportTime(freshness.asOf));
  const reference = freshness.referencePeriod;
  // `Sep 2026, released Tue 20 Oct`: the period the figure covers, then when it was released.
  const released = reference ? releasedText(freshness.asOf, reference) : null;
  const asOf = released && reference ? `${period ? periodText(reference, period) : dayText(reference)}, ${released}`
    : freshness.periodToDate ? periodToDateText(freshness.periodToDate, freshness.asOf)
    : period ? `${periodText(freshness.asOf, period)} (${period})`
    : freshness.asOfClose
      ? `${sessionDay(freshness.asOfClose)} ${freshness.asOfSessionPart ?? "close"}`
      : freshness.asOfLastPrint && time && !time.dateOnly
        ? `last print ${undated && onRetrievalDay(new Date(time.time).toISOString(), freshness.retrievedAt)
          ? `${new Date(time.time).toISOString().slice(11, 16)} UTC` : instant(freshness.asOf)}`
      : freshness.barStampedAfterClose && time && !time.dateOnly
        ? barStampText(time.time, freshness.barStampedAfterClose, undated && onRetrievalDay(new Date(time.time).toISOString(), freshness.retrievedAt))
      : freshness.barMinutes && time && !time.dateOnly
        ? barSpanText(time.time, freshness.barMinutes, undated && onRetrievalDay(new Date(time.time).toISOString(), freshness.retrievedAt), freshness.barCloseBoundary)
      : time?.dateOnly ? sessionDay(freshness.asOf)
        : undated && time && onRetrievalDay(new Date(time.time).toISOString(), freshness.retrievedAt)
          ? `${new Date(time.time).toISOString().slice(11, 16)} UTC` : instant(freshness.asOf);
  const oldestPeriod = freshness.oldestPeriodicity !== undefined ? freshness.oldestPeriodicity : period;
  const oldest = freshness.oldest && (oldestPeriod ? periodText(freshness.oldest, oldestPeriod) : dayText(freshness.oldest));
  // A list dated by its newest entry names it, so the time is not read as when the list was read.
  const observed = freshness.asOfLabel ? `${freshness.asOfLabel} ${asOf}` : asOf;
  const dated = freshness.asOfTradeDate ? `${observed} · ${dayText(freshness.asOfTradeDate)} trade date` : observed;
  return oldest && !short && freshness.oldestAgeMinutes == null ? `${dated} (oldest ${oldest})` : dated;
}

function barBoundary(open: number, minutes: number, venue: string | undefined, session: NonNullable<HeadlessPaneFreshness["barSession"]>): ReportFreshness["barCloseBoundary"] {
  const zone = sessionCalendarTimeZone(venue);
  const close = zone ? regularSessionCloseOn(venue, zonedDateKey(open, zone)) : null;
  const end = open + minutes * 60_000;
  if (close == null || close <= open || close > end) return;
  return { at: new Date(close).toISOString(), session: close === end ? "regular" : session };
}

/**
 * The regular close of the session on the day `stamp` falls on at `venue`,
 * as an ISO instant, when the stamp is at or after it: a regular-session bar
 * opens before its close, so a row stamped then was observed then (the S&P
 * 500's last hourly row on Fri 27 Nov 2026, stamped at the 18:00 UTC early
 * close with prices from 17:30). Null before the close, on a day without a
 * session, and at a venue whose hours are unknown.
 */
function regularCloseAtOrBefore(stamp: number, venue: string | undefined): string | null {
  const zone = sessionCalendarTimeZone(venue);
  const close = zone ? regularSessionCloseOn(venue, zonedDateKey(stamp, zone)) : null;
  return close != null && close <= stamp ? new Date(close).toISOString() : null;
}

/** `Fri 27 Nov 2026, last bar stamped 18:00 UTC (regular close 18:00 UTC)`: a row observed at or after the close, no span; `undated` leaves the day off. */
function barStampText(stamp: number, close: string, undated: boolean): string {
  const at = new Date(stamp).toISOString();
  const span = `last bar stamped ${at.slice(11, 16)} UTC (regular close ${close.slice(11, 16)} UTC)`;
  return undated ? span : `${dayText(at)}, ${span}`;
}

/** `Fri 30 Oct 2026, last bar 15:00–16:00 UTC`: the newest bar's span; `undated` leaves the day off. */
function barSpanText(open: number, minutes: number, undated: boolean, boundary?: ReportFreshness["barCloseBoundary"]): string {
  const start = new Date(open).toISOString();
  const end = boundary?.session === "regular" ? boundary.at : new Date(open + minutes * 60_000).toISOString();
  const range = `${start.slice(11, 16)}–${end.slice(11, 16)} UTC`;
  const span = boundary?.session === "unreported" ? `last bar starts ${start.slice(11, 16)} UTC (regular close ${boundary.at.slice(11, 16)} UTC; bar session not reported)`
    : `last bar ${range}${boundary?.session === "regular" ? " (ends at regular close)" : boundary ? " (includes after-hours)" : ""}`;
  return undated ? span : `${dayText(start)}, ${span}`;
}

/**
 * Each source's own as-of, the zone named once at the end:
 * `Sun 11 Oct 2026 · Binance 02:15 · Bybit 02:24 UTC`. The day leads, the newest source's,
 * and a source observed on another day carries its own (`Binance Sat 10 Oct
 * 23:58`). `undated` leaves the leading day off when it is the day the report
 * was built.
 */
function sourcesAsOfParts(freshness: ReportFreshness, sources: readonly ReportSourceAsOf[], undated: boolean): string[] {
  const times = sources.map(({ source, asOf }) => ({ source, iso: new Date(Date.parse(asOf)).toISOString() }));
  const day = times.reduce((latest, { iso }) => (iso > latest ? iso : latest), "").slice(0, 10);
  const parts = times.map(({ source, iso }) => {
    const date = iso.slice(0, 10) === day ? "" : `${dayText(iso).replace(/ \d{4}$/, "")} `;
    return `${source} ${date}${iso.slice(11, 16)}`;
  });
  parts[parts.length - 1] += " UTC";
  return undated && onRetrievalDay(day, freshness.retrievedAt) ? parts : [dayText(day), ...parts];
}

const twoDigits = (value: number) => String(value).padStart(2, "0");

/**
 * When the first venue opens again, on the UTC clock and on the venue's own:
 * `Wed 01:00 UTC, 09:00 SGT`. The UTC time carries its weekday unless it is
 * later the same UTC day, and its date when it is over a week out; the
 * venue's carries its weekday where its date is not the UTC one (`23:00 UTC,
 * Wed 10:00 AET`). `short` and a venue with no known zone leave its clock out;
 * the reader's own time, when they set a zone, follows both.
 */
function reopenText(market: ReportMarket, now: number, local: boolean, short: boolean): string | null {
  if (!market.reopensAt || !market.reopensOn) return null;
  const at = Date.parse(market.reopensAt);
  if (!Number.isFinite(at)) return null;
  const iso = new Date(at).toISOString();
  const day = iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? ""
    : at - now > WEEKDAY_ONLY_MS ? `${dayText(iso)} ` : `${WEEKDAYS[new Date(at).getUTCDay()]} `;
  const utc = `${day}${iso.slice(11, 16)} UTC`;
  const reader = local ? localTimeSuffix(at) : "";
  const zone = market.reopensTimeZone;
  const label = zone ? timeZoneLabel(zone, at) : null;
  if (short || !zone || label === "UTC") return `${utc}${reader}`;
  const venue = zonedDateTimeParts(at, zone);
  const venueDay = `${venue.year}-${twoDigits(venue.month)}-${twoDigits(venue.day)}`;
  const weekday = venueDay === iso.slice(0, 10) ? "" : `${WEEKDAYS[new Date(`${venueDay}T00:00:00Z`).getUTCDay()]} `;
  return `${utc}, ${weekday}${twoDigits(venue.hour)}:${twoDigits(venue.minute)} ${label}${reader}`;
}

/**
 * `markets closed · regular session opens Wed 01:00 UTC, 09:00 SGT`; `short` is
 * the compact form a narrow capture falls back to (`regular opens Wed 01:00
 * UTC`). The time is the regular session's open, and says so
 * (`pre-market open · regular session opens 13:30 UTC, 09:30 ET`), so it is
 * never read as when the pre-market opens, nor a US market as closed until
 * then while its pre-market trades first. A futures venue's Sunday open is no
 * regular session's, so it reads `markets closed · reopens 22:00 UTC, 17:00 CT`.
 */
function marketText(market: ReportMarket, now: number, short: boolean, local: boolean): string {
  const reopen = reopenText(market, now, local, short);
  switch (market.state) {
    case "open":
      return short ? "open" : "markets open";
    case "after-hours":
      return "after hours";
    case "pre-market":
      if (!reopen) return "pre-market open";
      return short ? `pre-market · regular opens ${reopen}` : `pre-market open · regular session opens ${reopen}`;
    case "closed":
      if (!reopen) return short ? "closed" : "markets closed";
      // A futures venue's Sunday open is its first trade of the week, which no regular session is.
      if (market.firstTrade) return short ? `reopens ${reopen}` : `markets closed · reopens ${reopen}`;
      return short ? `regular opens ${reopen}` : `markets closed · regular session opens ${reopen}`;
    default: {
      const _exhaustive: never = market.state;
      return _exhaustive;
    }
  }
}

/**
 * Where one venue's market stands now and the status line's words for it (`markets closed · regular session opens
 * Mon 13:30 UTC, 09:30 ET`), for a pane with no dated rows to read that from, such as a scanner, with the open alone
 * (`Mon 13:30 UTC, 09:30 ET`) for a sentence of its own, and on the UTC clock alone (`Mon 13:30 UTC`) for a cell.
 * Null when no calendar places the venue.
 */
export function venueMarketLine(exchange: string, now: number): {
  state: ReportMarket["state"]; text: string; reopens: string | null; reopensShort: string | null;
} | null {
  const { market } = reportMarketSession([{ exchange, time: null }], now);
  return market ? { state: market.state, text: marketText(market, now, false, false), reopens: reopenText(market, now, false, false),
    reopensShort: reopenText(market, now, false, true) } : null;
}

/** Whether every market of a mixed report reads the same (`markets closed · regular session opens …`): one line then says it for all. */
function sameMarketText(markets: readonly VenueMarket[], now: number): boolean {
  return new Set(markets.map((market) => marketText(market, now, false, false))).size === 1;
}

/**
 * Where each market of a report that mixes them stands, one after another:
 * the open ones first, then those in an extended session, then the closed ones
 * by when they open. `markets closed · LSE opens 08:00 UTC · US 13:30 UTC`
 * while all are closed, else each its own (`LSE open · US pre-market, opens
 * 13:30 UTC`). A time is the regular session's open, as `marketText` says it;
 * `short` leaves out `markets closed`.
 */
function marketsText(markets: readonly VenueMarket[], now: number, short: boolean, local: boolean): string {
  const opensAt = (market: VenueMarket) => market.reopensAt ? Date.parse(market.reopensAt) : Number.POSITIVE_INFINITY;
  const rank = (market: VenueMarket) => market.state === "open" ? 0 : market.state === "closed" ? 2 : 1;
  const ordered = [...markets].sort((left, right) => rank(left) - rank(right) || opensAt(left) - opensAt(right));
  // `LSE opens 08:00 UTC, 08:00 GMT · US 13:30 UTC, 09:30 ET`: a verb is said once for the opens that follow
  // each other with it; a week's first trade after a session's open says its own (`reopens 22:00 UTC`).
  let previousVerb: string | null = null;
  const parts = ordered.map((market) => {
    const reopen = reopenText(market, now, local, short);
    const verb = market.state === "closed" && reopen ? market.firstTrade ? "reopens" : "opens" : null;
    const said = (() => {
      switch (market.state) {
        case "open":
          return `${market.market} open`;
        case "after-hours":
          return `${market.market} after hours`;
        case "pre-market":
          return reopen ? `${market.market} pre-market, opens ${reopen}` : `${market.market} pre-market`;
        case "closed":
          if (!reopen) return `${market.market} closed`;
          return `${market.market} ${verb === previousVerb ? "" : `${verb} `}${reopen}`;
        default: {
          const _exhaustive: never = market.state;
          return _exhaustive;
        }
      }
    })();
    previousVerb = verb;
    return said;
  });
  return ordered.every((market) => market.state === "closed") && !short ? ["markets closed", ...parts].join(" · ") : parts.join(" · ");
}

interface StatusLineDetail {
  /**
   * Leave out the oldest observation; `compact` also what names the date (`HKEX trading day`, each session's
   * markets, the time a list was read), `tight` its weekday too.
   */
  asOf?: "short" | "compact" | "tight";
  /** Count stale rows without their total. */
  status?: "short";
  /** `regular opens Mon 13:30 UTC` for `markets closed · regular session opens Mon 13:30 UTC, 09:30 ET`; `none` leaves the market out. */
  market?: "short" | "none";
  /** Leave out the reader's local time beside UTC times. */
  local?: "none";
  /** Leave the day off a time of the day the report was built. */
  date?: "none";
  /** Leave out what the figures are (`funding = current estimate`), or say the shorter form at this index of `noteVariants`. */
  note?: "none" | number;
  /** Leave out when the figures are published and the next are due, or say the shorter form at this index of `scheduleVariants`. */
  schedule?: "none" | number;
  /** Leave out what not-a-feed data is (`not a live feed` for `not a live feed (weekly report)`). */
  basis?: "none";
  /** Leave out how current a feed is (`15 min delayed`, `live`, `not a live feed`), which the pane shows another way; stale stays. */
  feed?: "none";
  /** Leave out when a list dated by its newest entry was read (`retrieved Wed 18 Nov 2026 00:22 UTC`). */
  retrieved?: "none";
}

/**
 * The parts of a report's status line: the dated as-of (each source's, when
 * it names several), how old the oldest observation is when it says, how
 * current the data is (`15 min delayed`, `live`), where its markets stand,
 * and what the figures are, when known.
 */
function statusLineParts(freshness: ReportFreshness, detail: StatusLineDetail = {}): string[] {
  const now = Date.parse(freshness.retrievedAt);
  const local = detail.local !== "none";
  const undated = detail.date === "none";
  return [
    ...(freshness.sources?.length ? sourcesAsOfParts(freshness, freshness.sources, undated)
      // Undated, a saved copy is not "retrieved" now: its own part says when it was saved.
      : (freshness.unreached || freshness.savedAt) && !freshness.asOf ? []
      : [asOfText(freshness, !!detail.asOf, local, undated, detail.asOf === "compact" || detail.asOf === "tight" ? detail.asOf : undefined)]),
    // A list dated by its newest filing says when it was read as well.
    ...(freshness.retrievedToo && freshness.asOf && !freshness.savedAt && detail.retrieved !== "none" ? [`retrieved ${timeText(freshness.retrievedAt, local)}`] : []),
    ...(freshness.schedule && detail.schedule !== "none"
      ? [typeof detail.schedule === "number" ? freshness.scheduleVariants?.[detail.schedule] ?? freshness.schedule : freshness.schedule] : []),
    ...(freshness.oldestAgeMinutes != null ? [`oldest ${ageText(freshness.oldestAgeMinutes)}`] : []),
    ...(freshness.savedAt ? [savedCopyText(freshness.savedAt, freshness.retrievedAt, local)]
      : detail.feed === "none" && freshness.status !== "stale" ? []
      : [statusText(detail.basis === "none" ? { ...freshness, basis: undefined } : freshness, detail.status === "short")].filter(Boolean)),
    ...(detail.market === "none" ? []
      : freshness.markets?.length ? [marketsText(freshness.markets, now, detail.market === "short", local)]
      : freshness.market ? [marketText(freshness.market, now, detail.market === "short", local)] : []),
    ...(freshness.note && detail.note !== "none" ? [typeof detail.note === "number" ? freshness.noteVariants?.[detail.note] ?? freshness.note : freshness.note] : []),
  ];
}

function capitalize(text: string): string {
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

/** `Sun 4 Oct`, with the year only when it is not the year of the capture, which the lag counts from. */
function observedDayText(date: string, retrievedAt: string): string {
  const text = dayText(date);
  return date.slice(0, 4) === retrievedAt.slice(0, 4) ? text.replace(/ \d{4}$/, "") : text;
}

interface DatasetLineDetail {
  /** The source without its `Source:` label, or left out. */
  source?: "bare" | "none";
  /** Leave out how many days the data lags, which a narrow line gives up before its source and date. */
  lag?: "none";
  /** Leave out the oldest observation. */
  oldest?: "none";
  /** Count stale rows without their total. */
  status?: "short";
}

/** `lag 2 days`, `lag 1 day`. */
function lagText(days: number): string {
  return `lag ${days} ${days === 1 ? "day" : "days"}`;
}

/**
 * A dataset's status line: its source, the newest observation's date (the
 * period, for monthly to annual data) and its elapsed age or date lag, then which
 * rows are stale, if any. No market part: a dataset has no session. A
 * dataset that names its observation reads as its rows do, by ISO date:
 * `Source: DTCC · last trade 2026-10-09 · lag 2 days`.
 */
function datasetLineParts(freshness: ReportFreshness & { asOf: string }, detail: DatasetLineDetail = {}): string[] {
  const { asOf, lagDays, observationAgeMinutes } = freshness;
  const source = detail.source === "none" || !freshness.source ? [] : [detail.source === "bare" ? freshness.source : `Source: ${freshness.source}`];
  const lag = observationAgeMinutes != null ? `${ageText(observationAgeMinutes)} old`
    : freshness.observation ? lagText(lagDays!) : `lag ${lagDays}d`;
  const timestamp = observationAgeMinutes != null ? ` ${asOf.slice(11, 16)} UTC` : "";
  if (freshness.observation) {
    return [
      ...source,
      `${freshness.observation} ${asOf.slice(0, 10)}${timestamp}`,
      ...(detail.lag === "none" ? [] : [lag]),
      ...(freshness.savedAt ? [savedCopyText(freshness.savedAt, freshness.retrievedAt, false)]
        : freshness.status === "stale" ? ["stale"] : []),
    ];
  }
  const period = freshness.periodicity;
  const dated = (date: string) => (period ? periodText(date, period) : observedDayText(date, freshness.retrievedAt));
  const oldest = freshness.oldest && detail.oldest !== "none" ? ` (oldest ${dated(freshness.oldest)})` : "";
  const stale = freshness.status !== "stale" ? null : staleRowsText(freshness, detail.status === "short") ?? "stale";
  return [
    ...source,
    `observed ${dated(asOf)}${timestamp}${period ? ` (${period})` : ""}${oldest}`,
    ...(detail.lag === "none" ? [] : [lag]),
    ...(freshness.savedAt ? [savedCopyText(freshness.savedAt, freshness.retrievedAt, false)] : stale ? [stale] : []),
  ];
}

/**
 * A line too narrow for its whole schedule keeps when the figures were
 * published longest: the not-a-feed basis goes first, then the schedule
 * shortens through `scheduleVariants`. Nothing for a line without them.
 */
function shorterSchedules(freshness: ReportFreshness, detail: StatusLineDetail): StatusLineDetail[] {
  if (!freshness.schedule || !freshness.scheduleVariants?.length) return [];
  return [{ ...detail, basis: "none" }, ...freshness.scheduleVariants.map((_, index) => ({ ...detail, basis: "none" as const, schedule: index }))];
}

/** Whether the status line dates the data by its newest observation and lag (a dataset's), not by a market session. */
function datesObservation(freshness: ReportFreshness): freshness is ReportFreshness & { asOf: string } {
  return (freshness.lagDays != null || freshness.observationAgeMinutes != null) && !!freshness.asOf;
}

/**
 * The source a pane's footer names: the report's, without Gloom Cloud. The
 * data a footer shows is Gloom Cloud's unless it says otherwise, so its line
 * names no source then. An outside source or a broker keeps its name, also
 * when it is joined with ours (`SEC EDGAR and Gloom Cloud` is `SEC EDGAR`).
 * Reports, captures, exports and citations keep naming Gloom Cloud for their
 * readers.
 */
export function paneSourceName(source: string): string {
  if (!source.includes(DEFAULT_REPORT_SOURCE)) return source;
  const ours = (name: string) => name === DEFAULT_REPORT_SOURCE || name.startsWith(`${DEFAULT_REPORT_SOURCE} `);
  return listText(source.split(/, | and /).filter((name) => !ours(name)));
}

/** A report's freshness as a pane footer reads it: its source as {@link paneSourceName} names it. */
function paneFooterFreshness(freshness: ReportFreshness): ReportFreshness {
  const source = paneSourceName(freshness.source);
  return source === freshness.source ? freshness : { ...freshness, source };
}

/**
 * How late a pane's data is, for the footer's clock (delayedFooterSegment): in words for its tooltip (`15 min
 * delayed`) and in its fewest cells for the terminal (`15m`, `12h`). Null unless the data, or a part of it, comes
 * late. The footer's line never says a delay ({@link paneFooterLineVariants}); the clock does, on every pane.
 */
export function paneFooterDelay(freshness: ReportFreshness): { detail: string; delay?: string } | null {
  if (freshness.status !== "delayed" && freshness.feed !== "delayed") return null;
  const most = freshness.delayMinutes;
  if (!most) return { detail: delayedText(freshness) };
  return { detail: delayedText(freshness), delay: most >= 60 && most % 60 === 0 ? `${most / 60}h` : `${most}m` };
}

/** The line a pane's footer shows for its data, longest first ({@link paneFooterLineVariants}); empty when it has nothing to say. */
export function paneFooterLine(freshness: ReportFreshness): string {
  return paneFooterLineVariants(freshness)[0] ?? "";
}

/**
 * The line a pane's footer shows for its data, longest first: only what the
 * reader needs there (docs/pane-conventions.md, "What a footer says"). Whose
 * data it is when it is not Gloom Cloud's ({@link paneSourceName}), the data's
 * date when it is not today's, and what is wrong with it (stale rows, nominal
 * prices, a saved copy): `DTCC · Mon 9 Nov`, `Fri 27 Nov close`, `BIS, FRED
 * and central banks · 1 of 22 stale`. It never says how current a feed is
 * (`live`, `15 min delayed`: the delay clock says that), where the market
 * stands (the header does), what kind of data it is, when it is published,
 * how old the oldest row is, or today's date: the line `fn` ends with says
 * all of those. A narrow row gives up the stale total, then the source; the
 * date and the state stay. No line at all for today's Gloom Cloud data.
 */
export function paneFooterLineVariants(freshness: ReportFreshness): string[] {
  const shown = paneFooterFreshness(freshness);
  const source = shown.sources?.length
    ? listText([...new Set(shown.sources.map(({ source: name }) => paneSourceName(name)).filter(Boolean))])
    : shown.source;
  const date = footerDateText(shown);
  const lines = [
    [source, date, ...footerStateParts(shown, !!date, false)],
    [source, date, ...footerStateParts(shown, !!date, true)],
    [date, ...footerStateParts(shown, !!date, true)],
  ].map((parts) => parts.filter(Boolean).join(" · "));
  return [...new Set(lines)].filter(Boolean);
}

/**
 * The status line a pane draws in its body, as `fn` dates the data but
 * without the reader's local time or the day it is read, from longest to
 * shortest for the first that fits: DES's Perpetuals section ends with
 * PERP's (`Binance 06:10 · Bybit 06:12 · Hyperliquid 06:16 UTC · oldest 6
 * min`). The market part shortens, the stale total goes, then what the
 * figures are, then when they are published. A footer says less
 * ({@link paneFooterLineVariants}).
 */
export function paneStatusLineVariants(freshness: ReportFreshness): string[] {
  // A dataset's line has no market or local time to leave out: it reads as its report and capture do.
  if (datesObservation(freshness)) return statusLineVariants(freshness);
  return [...new Set(paneStatusLineDetails(freshness).map((detail) => capitalize(statusLineParts(freshness, detail).join(" · "))))];
}

function paneStatusLineDetails(freshness: ReportFreshness): StatusLineDetail[] {
  const pane: StatusLineDetail = { local: "none", date: "none" };
  const shortest: StatusLineDetail = { ...pane, market: "short", status: "short", note: "none" };
  return [pane, { ...pane, market: "short" }, { ...pane, market: "short", status: "short" }, shortest,
    ...shorterSchedules(freshness, shortest), { ...shortest, schedule: "none" },
    ...(["compact", "tight"] as const).map((asOf) => ({ ...shortest, asOf, schedule: "none" as const, basis: "none" as const }))];
}

/**
 * The data's date as a footer says it, or null when it is today's: `Fri 27 Nov
 * close`, `Fri 27 Nov 21:59 UTC`, `Mon 9 Nov`, `Sep 2026`, with the year only
 * when it is not this year's. A dataset that names its observation reads as
 * its rows do (`last trade 2026-10-09`); a monthly to annual series says its
 * period whatever the day. Rarer dates (a release, a bar, a period to date)
 * read as the report says them.
 */
function footerDateText(freshness: ReportFreshness): string | null {
  const { asOf, retrievedAt } = freshness;
  if (!asOf) return null;
  const period = freshness.periodicity;
  if (period && !freshness.referencePeriod && !freshness.periodToDate) return periodText(asOf, period);
  if (freshness.sources?.length) {
    const day = freshness.sources.reduce((latest, { asOf: at }) => {
      const parsed = Date.parse(at);
      const iso = Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
      return iso > latest ? iso : latest;
    }, "").slice(0, 10);
    return !day || onRetrievalDay(day, retrievedAt) ? null : observedDayText(day, retrievedAt);
  }
  const time = asOfAsDay(freshness, parseReportTime(asOf));
  if (!time) return null;
  const iso = new Date(time.time).toISOString();
  const day = (freshness.asOfClose ?? iso).slice(0, 10);
  if (onRetrievalDay(day, retrievedAt)) return null;
  if (datesObservation(freshness) && freshness.observation) return `${freshness.observation} ${asOf.slice(0, 10)}`;
  const rarer = freshness.venueSessions?.length || freshness.referencePeriod || freshness.periodToDate || freshness.asOfLastPrint
    || freshness.barStampedAfterClose || freshness.barMinutes || freshness.asOfTradeDate;
  if (rarer) return asOfText(freshness, true, false, true);
  const label = freshness.asOfLabel ? `${freshness.asOfLabel} ` : "";
  if (freshness.asOfClose) return `${label}${observedDayText(freshness.asOfClose, retrievedAt)} ${freshness.asOfSessionPart ?? "close"}`;
  if (time.dateOnly) return `${label}${observedDayText(iso, retrievedAt)}`;
  return `${label}${observedDayText(iso, retrievedAt)} ${iso.slice(11, 16)} UTC`;
}

/**
 * What is wrong with a footer's data, if anything: a saved copy shown in
 * place of a refresh, stale rows (`2 of 16 stale`, `2 stale` when `short`), or
 * a stale feed with its age when no date says it, and nominal prices.
 */
function footerStateParts(freshness: ReportFreshness, dated: boolean, short: boolean): string[] {
  if (freshness.savedAt) {
    const at = Date.parse(freshness.savedAt);
    if (!Number.isFinite(at)) return ["saved copy"];
    const iso = new Date(at).toISOString();
    const day = onRetrievalDay(iso, freshness.retrievedAt) ? "" : `${observedDayText(iso, freshness.retrievedAt)} `;
    return [`saved copy from ${day}${iso.slice(11, 16)} UTC`];
  }
  const age = freshness.ageMinutes;
  const stale = freshness.status !== "stale" ? null
    : staleRowsText(freshness, short) ?? (!dated && age != null && age > 0 ? `stale (${ageText(age)} old)` : "stale");
  return [stale, nominalRowsText(freshness, short)].filter((part): part is string => !!part);
}

/**
 * The status line from longest to shortest, for a capture to take the first
 * that fits its width. Quotes and other reports leave out their source: the
 * date and the delay stay to the last; the market part shortens, then the
 * reader's local time, the oldest observation and the stale total go, then
 * the market part. With `source`, the line starts as `fn` ends,
 * `Source: CFTC · Tue 6 Oct 2026 · not a live feed (weekly report)`, shortens
 * the same way and gives up its source last. A dataset reads
 * `Source: Gloom Cloud · observed Sun 4 Oct · lag 6d` and gives up its oldest
 * observation, the stale total, then its lag; its source loses its label
 * (`Gloom Cloud · observed Sun 4 Oct`), and the narrowest line is the date
 * alone (`Observed Sun 4 Oct`): the source goes before the date.
 */
function statusLineVariants(freshness: ReportFreshness, { source = false }: { source?: boolean } = {}): string[] {
  if (datesObservation(freshness)) {
    // The lag, relative to the reading, goes before the source and the date; the source before the date.
    const datasetDetails: DatasetLineDetail[] = [
      {},
      { oldest: "none" },
      { oldest: "none", status: "short" },
      { oldest: "none", status: "short", lag: "none" },
      { oldest: "none", status: "short", lag: "none", source: "bare" },
      { oldest: "none", status: "short", lag: "none", source: "none" },
    ];
    return [...new Set(datasetDetails.map((detail) => capitalize(datasetLineParts(freshness, detail).join(" · "))))];
  }
  const details: StatusLineDetail[] = [
    {},
    { market: "short" },
    { market: "short", local: "none" },
    { asOf: "short", market: "short", local: "none" },
    { asOf: "short", status: "short", market: "short", local: "none" },
    { asOf: "short", status: "short", market: "none", local: "none" },
  ];
  // A line that dates each source keeps every source's time and their age to
  // the last: its day goes first, then what the figures are.
  const shortest = details.at(-1)!;
  // What the figures are goes before when they are published, in its shorter forms first.
  const trailing: StatusLineDetail[] = [
    ...(freshness.noteVariants ?? []).map((_, index) => ({ ...shortest, note: index })),
    ...(freshness.note ? [{ ...shortest, note: "none" as const }] : []),
    ...(freshness.schedule ? [...shorterSchedules(freshness, { ...shortest, note: "none" }), { ...shortest, note: "none" as const, schedule: "none" as const }] : []),
  ];
  // A list dated by its newest entry and by when it was read gives up the reading first, then what its data is,
  // and keeps its label to the last: `Newest filing Fri 6 Nov 2026`, never a bare date that reads as now.
  const unread: StatusLineDetail[] = freshness.retrievedToo
    ? [{ ...shortest, basis: "none" }, { ...shortest, basis: "none", retrieved: "none" }, { ...shortest, feed: "none", retrieved: "none" }]
    : [];
  // Then what names the date goes, and the weekday: the date, the delay and a negation (`not a live feed`) stay to
  // the last (`Mon 30 Nov 2026 close · 15 min delayed`, `Retrieved 30 Nov 2026 · not a live feed`).
  const compact: StatusLineDetail[] = (["compact", "tight"] as const).map((asOf) => ({
    ...shortest, asOf, note: "none", schedule: "none", basis: "none", ...freshness.retrievedToo ? { retrieved: "none" as const } : {},
  }));
  const variants: StatusLineDetail[] = freshness.sources?.length
    ? [{}, ...details.map((detail) => ({ ...detail, date: "none" as const })), { ...shortest, date: "none", note: "none" }]
    : [...details, ...trailing, ...unread, ...compact];
  const lines = [...new Set(variants.map((detail) => capitalize(statusLineParts(freshness, detail).join(" · "))))];
  if (freshness.status === "not-a-feed" && freshness.asOf?.includes("T") && !freshness.sources?.length && !freshness.oldest && !freshness.staleCount) {
    lines.push(narrowestAsOf(freshness, freshness.asOf));
  }
  // A line that dates each source names them already.
  if (!source || freshness.sources?.length || !freshness.source) return lines;
  const sourced = [...new Set(variants.map((detail) => [`Source: ${freshness.source}`, ...statusLineParts(freshness, detail)].join(" · ")))];
  const floor = sourced.at(-1)!.length;
  return [...sourced, ...lines.filter((line) => line.length < floor)];
}

export function statusDateEvidence(freshness: ReportFreshness): string[][] {
  if (!freshness.asOf) return [];
  if (freshness.sources?.length) return [
    sourcesAsOfParts(freshness, freshness.sources, false),
    sourcesAsOfParts(freshness, freshness.sources, true),
  ];
  return [
    [asOfText(freshness, true, false)],
    [asOfText(freshness, true, false, true)],
    // The compact forms a narrow line keeps (`Mon 30 Nov 2026 close`, `30 Nov 2026 close`).
    [asOfText(freshness, true, false, false, "compact")],
    [asOfText(freshness, true, false, false, "tight")],
    [formatUtcTime(freshness.asOf)],
    [narrowestAsOf(freshness, freshness.asOf)],
  ];
}

/**
 * The narrowest status line of data that is no feed: its as-of in UTC, a day
 * alone where `asOfAsDay` reads it as one (a filing's date, not its midnight),
 * named by its label when it has one (`Newest filing 2026-11-06`).
 */
function narrowestAsOf(freshness: ReportFreshness, asOf: string): string {
  const time = asOfAsDay(freshness, parseReportTime(asOf));
  const text = formatUtcTime(time ?? asOf);
  return freshness.asOfLabel ? capitalize(`${freshness.asOfLabel} ${text}`) : text;
}

/** A capture's status line: the facts it states (its `freshness` in JSON) and its text, longest first. */
export interface CaptureStatusLine {
  freshness: ReportFreshness;
  variants: string[];
  /**
   * What the line dates: `data` when it comes from the pane's own report or
   * the view the pane dates itself, so the pane's own `as of` text says it
   * twice; `quotes` for the quotes on screen, which may not be what the pane's
   * `as of` dates; null when it dates nothing it can name.
   */
  dates: "data" | "quotes" | null;
  /** The view dates its data in its own footer (`rendersOwnStatus`), which the capture keeps beside the line. */
  ownStatus?: true;
}

/**
 * What a capture's status line says about its data, from the first that applies:
 * - a dataset's report (CHOKE's transits, HIRE's postings): its source, newest observation and lag;
 * - a pane that dates its own view (PERP's venues, FXC's rates, the news wire's delay): what it publishes;
 * - a report that says what its data is (EE's estimates, MDAY's study): the line `fn` ends with, source first,
 *   whatever quotes the page loaded beside it;
 * - quotes on screen, when neither says what the data is (a quote board, a price chart): their session, delay and market;
 * - the pane's report, when it says how current its data is: the line `fn` ends with;
 * - otherwise what the rendered view carries, which may be nothing.
 */
export function captureStatusLine({ report: loaded, selfDated, quoted, rendered }: {
  /** The pane's own report, loaded for the capture: what `fn` would say. */
  report?: CaptureReport;
  /** Whether the rendered pane published how current its view is. */
  selfDated: boolean;
  /** The quotes the capture shows, read when the pane does not say what its data is. */
  quoted?: ReportFreshness;
  rendered: () => ReportFreshness;
}): CaptureStatusLine {
  const plain = (freshness: ReportFreshness, dates: CaptureStatusLine["dates"]): CaptureStatusLine => ({ freshness, variants: statusLineVariants(freshness), dates });
  const dated = (freshness: ReportFreshness) => (freshness.asOf ? "data" as const : null);
  const sourced = (freshness: ReportFreshness): CaptureStatusLine => ({ freshness, variants: statusLineVariants(freshness, { source: true }), dates: dated(freshness) });
  const report = loaded?.freshness;
  if (report && datesObservation(report)) return plain(report, "data");
  if (selfDated) {
    const view = rendered();
    return plain(view, dated(view));
  }
  if (report && loaded?.declaresData) return sourced(report);
  if (quoted) return plain(quoted, "quotes");
  // A report that names no feed but dates its data by a session's close says so too: a board's figures outside the session.
  if (report && (report.status !== "unreported" || report.ageOnly || report.asOfClose)) return sourced(report);
  return plain(rendered(), null);
}

/**
 * The one line every text report ends with, its source then its status line:
 * `Source: Gloom Cloud · Fri 9 Oct close · 15 min delayed · markets closed · regular session opens Mon 13:30 UTC, 09:30 ET`.
 * Without a dated observation it says when the report was retrieved instead.
 * A line that dates each of its sources names them there, so it is the status
 * line alone: `Sun 11 Oct 2026 · Binance 02:15 · Bybit 02:24 UTC · oldest 9 min · delayed`.
 */
export function formatFreshnessLine(freshness: ReportFreshness): string {
  // A dataset that names its observation ends `fn` as its pane and capture do.
  if (freshness.observation && datesObservation(freshness)) return statusLineVariants(freshness)[0]!;
  const parts = statusLineParts(freshness);
  // Without a source to name, the line starts with its status, as a pane footer's does.
  if (!freshness.source && !freshness.sources?.length) return capitalize(parts.join(" · "));
  return (freshness.sources?.length ? parts : [`Source: ${freshness.source}`, ...parts]).join(" · ");
}
