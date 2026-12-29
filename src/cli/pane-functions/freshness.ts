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
import { formatReaderClock, formatReaderClockLabel, formatReaderTime, parseInstant, parseReportTime, readerColumnZoneLabel, readerDate, readerZoneLabel, type ReportTime } from "../../utils/utc-time";
import { timeZoneLabel, zonedDateKey, zonedDateTimeParts } from "../../utils/zoned-date-time";
import { isRecord } from "../../utils/guards";
import { saysStale } from "../../utils/stale-words";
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

/** Freshness state (`docs/usage.md#how-current-a-report-is`) plus `unreported` when unknown. */
type ReportFreshnessStatus = HeadlessFreshnessStatus;

/** Freshness metadata cited in `fn` JSON output and its trailing status line. */
export interface ReportFreshness {
  /** Data source attribution; empty string when unnamed (never falls back to a default). */
  source: string;
  /** Newest observation (UTC ISO instant/date), or release time when `referencePeriod` is set; null if undated. */
  asOf: string | null;
  /** Observation period/date when `asOf` holds its release timestamp (`Sep 2026, released Tue 20 Oct`). */
  referencePeriod?: string;
  /** Oldest observation when >1 day older than `asOf` (or earlier day with `oldestAnyDay`). */
  oldest?: string;
  /** Periodicity of `oldest` when it differs from `periodicity`; null for daily. */
  oldestPeriodicity?: ReportFreshness["periodicity"] | null;
  /** Oldest observation whenever older than `asOf` (with declared `citeOldest`, for exports). */
  oldestObservation?: string;
  status: ReportFreshnessStatus;
  /** Maximum delay in minutes across rows. */
  delayMinutes?: number;
  /** Minimum delay in minutes when rows differ and min < max. */
  minDelayMinutes?: number;
  /** Age of stale data (newest observation, or oldest stale row when partially stale). */
  ageMinutes?: number;
  staleCount?: number;
  staleSymbol?: string;
  observationCount?: number;
  /** Rows at a nominal (untraded) price, counted separately from stale rows. */
  nominalCount?: number;
  /** Feed state of non-stale rows when partially stale. */
  feed?: "live" | "delayed";
  /** True when live and delayed rows are mixed (`live and 15 min delayed`). */
  liveToo?: true;
  basis?: string;
  /** Period cadence when dates represent period starts (`Sep 2026 (monthly)`). */
  periodicity?: "monthly" | "quarterly" | "semiannual" | "annual";
  /** Incomplete week/month bar still forming (`month to date, through Thu 15 Oct 2026`). */
  periodToDate?: { period: "week" | "month"; through?: string };
  /** Local session close date when `asOf` is the venue's latest close. */
  asOfClose?: string;
  asOfTradeDate?: string;
  /** Extended-session sub-part of `asOfClose` (`pre-market` / `after-hours`). */
  asOfSessionPart?: "pre-market" | "after-hours";
  /** True when `asOf` is a pre-close last print from a session that has since closed. */
  asOfLastPrint?: true;
  /** Market/venue owning the dated `asOf` trading day (e.g. `US`, `ASX`). */
  tradingDayMarket?: string;
  /** Current market session state from venue calendars. */
  market?: ReportMarket;
  /** Per-market session states when `datesEachVenue` is set and markets differ. */
  markets?: VenueMarket[];
  /** Per-market session dates when `datesEachVenue` spans multiple markets. */
  venueSessions?: VenueSessionDate[];
  /** Whole UTC days between a non-quote dataset's newest observation and retrieval. */
  lagDays?: number;
  /** Elapsed age (minutes) of a timestamped dataset observation. */
  observationAgeMinutes?: number;
  /** Label for a dataset's newest observation (e.g. `last trade`). */
  observation?: string;
  /** Per-source newest observations in declared order for multi-source views. */
  sources?: ReportSourceAsOf[];
  /** Whole minutes from the oldest source/observation to retrieval (`oldest 9 min`). */
  oldestAgeMinutes?: number;
  /** Unreported feed whose status line prints only time and age. */
  ageOnly?: true;
  /** Prefix printed before the as-of timestamp (`newest story ...`). */
  asOfLabel?: string;
  /** Bar length in minutes when `asOf` is the bar open (`last bar 15:00–16:00 SGT`, on the reader's clock). */
  barMinutes?: number;
  barCloseBoundary?: { at: string; session: "regular" | "extended" | "unreported" };
  /** Regular close ISO instant when a regular-session bar is stamped at/after close (`barMinutes` omitted). */
  barStampedAfterClose?: string;
  /** Append retrieval timestamp after `asOf` (`retrieved Wed 28 Oct 2026 19:07 SGT`). */
  retrievedToo?: true;
  /** Contextual note appended after status (e.g. `funding = current estimate, pays 08:00 UTC`). */
  note?: string;
  noteVariants?: string[];
  /** Publication cadence and next release time, placed after `asOf`. */
  schedule?: string;
  scheduleVariants?: string[];
  publisher?: string;
  publishedAt?: string | null;
  fredUpdatedAt?: string;
  retrievedAt: string;
  /** ISO instant of an offline/fallback cached copy shown in place of live freshness. */
  savedAt?: string;
  /** True when the service was unreachable and no saved copy existed (no retrieval time shown). */
  unreached?: true;
}

/** Attaches `savedAt` when `shown` came from a cached fallback copy, plus served-copy timestamps. */
export function withSavedCopy<F extends ReportFreshness | undefined>(freshness: F, shown: unknown): F {
  if (!freshness || freshness.savedAt) return withServedCopies(freshness);
  const savedAt = savedCopyShownAt(shown);
  return withServedCopies(savedAt == null ? freshness : { ...freshness, savedAt: new Date(savedAt).toISOString() });
}

/** Backdates `retrievedAt` (and sets `savedAt`) from cached dataset copies served during this command. */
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
const UPDATE_KEYS = ["lastUpdated", "updatedAt", "extendedUpdatedAt"];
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

/** Returns release/periodicity when every row at `asOf` agrees; null if any lacks or disagrees. */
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
    ...(record.stale === true ? { stale: true as const } : {}),
    ...(typeof record.marketState === "string" ? { marketState: record.marketState } : {}),
    time,
    ...(calendar ? { calendar } : {}),
    ...(typeof record.optionsCloseOffsetMs === "number" && Number.isFinite(record.optionsCloseOffsetMs)
      ? { optionsCloseOffsetMs: record.optionsCloseOffsetMs } : {}),
    // A row at its venue's nominal price is that session's price, however old its last trade.
    ...(record.nominal === true ? { nominal: true as const } : {}),
    ...(record.futuresPriceKind === "settlement" ? { settlement: true as const } : {}),
    ...(record.cnFixedPriceTrading === true ? { cnFixedPriceTrading: true as const } : {}),
  });
}

/** Records row/series staleness; nominal (untraded) prices count separately from stale rows. */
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

/** Counts completed regular sessions after `newest` (capped at `limit`) on `exchange` or NYSE. */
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

/** Whole UTC days from the end of an observation's period (day/month/quarter/year) to `now`. */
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

/** Parses a declared release time strictly after `observed` (not same-day date-only, not future). */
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
  // Each market's own state and open, when they are not all one: `LSE opens 16:00 SGT · US 22:30 SGT`.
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
  const mixedQuoteTimes = quoted && !declaredAsOf && asOf != null && observations.units.some((time) => time.time !== asOf.time);
  const asOfLabel = asOf ? declared.asOfLabel?.trim() || (mixedQuoteTimes ? "newest observation" : undefined) : undefined;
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

/** Derives source, as-of, and status for a headless report (result declaration wins over definition). */
export function deriveHeadlessFreshness(
  definition: Pick<HeadlessPaneDefinition, "shape" | "freshness">,
  result: HeadlessPaneResult,
  now = Date.now(),
): ReportFreshness {
  return deriveCaptureReport(definition, result, now).freshness;
}

export interface CaptureReport {
  freshness: ReportFreshness;
  /** True when the report declares its own non-quote/non-price dataset status (wins over ambient quotes in captures). */
  declaresData: boolean;
}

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

/** Derives freshness for a rendered view from declared metadata, footer text, cell timestamps, and optional `observed` records. */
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
  if (saysStale(footer)) signals.stale = true;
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

/** Formats `YYYY-MM-DD` as `Fri 9 Oct 2026` (always includes year). */
function dayText(date: string): string {
  const day = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(day.getTime())) return date;
  return `${WEEKDAYS[day.getUTCDay()]} ${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]} ${day.getUTCFullYear()}`;
}

/** Prefixes market calendar name (`US trading day Fri 9 Oct 2026`) without timezone conversion. */
function tradingDayText(date: string, market: string | undefined): string {
  return market ? `${market} trading day ${dayText(date)}` : dayText(date);
}

/** Formats period-start dates as `Sep 2026`, `Q2 2026`, or `2026`. */
function periodText(date: string, periodicity: NonNullable<ReportFreshness["periodicity"]>): string {
  const day = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(day.getTime())) return date;
  const year = day.getUTCFullYear();
  const month = day.getUTCMonth();
  return periodicity === "monthly" || periodicity === "semiannual" ? `${MONTHS[month]} ${year}`
    : periodicity === "quarterly" ? `Q${Math.floor(month / 3) + 1} ${year}`
      : `${year}`;
}

/** Formats a forming week/month bar (`month to date, through Thu 15 Oct 2026` or `Oct 2026 to date`). */
export function periodToDateText({ period, through }: NonNullable<ReportFreshness["periodToDate"]>, asOf: string): string {
  if (through) return `${period} to date, through ${dayText(through)}`;
  return period === "month" ? `${periodText(asOf, "monthly")} to date` : `week of ${dayText(asOf)} to date`;
}

/** Maps FRED frequency strings ("Monthly", "Quarterly", "Annual") to `periodicity`; null for daily/weekly. */
export function periodicityOf(frequency: string | null | undefined): ReportFreshness["periodicity"] | null {
  const word = frequency?.trim().toLowerCase() ?? "";
  return word.startsWith("monthly") ? "monthly" : word.startsWith("quarterly") ? "quarterly" : word.startsWith("annual") ? "annual" : null;
}

/** `Fri 9 Oct 2026 08:08 SGT`: an instant on the reader's clock, its zone named; a date is the day it names. */
function timeText(value: string): string {
  const time = parseReportTime(value);
  if (!time) return value;
  if (time.dateOnly) return dayText(new Date(time.time).toISOString());
  return `${dayText(readerDate(time.time))} ${formatReaderClockLabel(time.time)}`;
}

/** Formats delay in minutes, hours, or whole days (keeps non-whole hours under 2h in minutes). */
function delayLength(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes));
  if (whole >= 2 * MINUTES_PER_DAY && whole % MINUTES_PER_DAY === 0) return `${whole / MINUTES_PER_DAY} days`;
  if (whole >= 60 && whole % 60 === 0) return `${whole / 60} h`;
  if (whole < 120) return `${whole} min`;
  return `${Math.round(whole / 60)} h`;
}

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

export function ageText(minutes: number): string {
  if (minutes < 120) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.floor(hours / 24)} days`;
}

/** Formats partial stale count (`2 of 16 stale`, `2 stale` when `short`, or `<SYM> stale` for 1). */
export function staleRowsText(freshness: Pick<ReportFreshness, "staleCount" | "staleSymbol" | "observationCount">, short = false): string | null {
  if (freshness.staleCount == null || freshness.observationCount == null) return null;
  if (freshness.staleCount === 1 && freshness.staleSymbol) return `${freshness.staleSymbol} stale`;
  return `${short ? freshness.staleCount : `${freshness.staleCount} of ${freshness.observationCount}`} stale`;
}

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

/** Whether an instant falls on the reader's day the report was built. */
function onRetrievalDay(time: number, retrievedAt: string): boolean {
  return onRetrievalDate(readerDate(time), retrievedAt);
}

/** Whether a calendar date (`2026-10-09`, a session's) is the reader's day the report was built. */
function onRetrievalDate(date: string, retrievedAt: string): boolean {
  const built = parseInstant(retrievedAt);
  return Number.isFinite(built) && date.slice(0, 10) === readerDate(built);
}

function savedCopyText(savedAt: string, retrievedAt: string): string {
  const at = parseInstant(savedAt);
  if (!Number.isFinite(at)) return "couldn't refresh";
  const time = onRetrievalDay(at, retrievedAt) ? formatReaderClockLabel(at) : timeText(new Date(at).toISOString());
  return `couldn't refresh; saved copy from ${time}`;
}

/** Groups venue session dates sharing date and state (`US, XETRA and EPA Tue 13 Oct 2026 close`). */
function venueSessionsText(sessions: readonly VenueSessionDate[]): string {
  const groups: Array<{ markets: string[]; date: string; close: boolean }> = [];
  for (const { market, date, close } of sessions) {
    const group = groups.find((entry) => entry.date === date && entry.close === close);
    if (group) group.markets.push(market);
    else groups.push({ markets: [market], date, close });
  }
  return groups.map(({ markets, date, close }) => `${listText(markets)} ${dayText(date)} ${close ? "close" : "session"}`).join(", ");
}

/** Compact venue session dates without market names for narrow lines. */
function venueSessionDatesText(sessions: readonly VenueSessionDate[], day: (date: string) => string): string {
  const dates = [...new Set(sessions.map(({ date }) => date))].sort();
  return dates.map((date) => {
    const on = sessions.filter((session) => session.date === date);
    const state = on.every(({ close }) => close) ? " close" : on.every(({ close }) => !close) && dates.length > 1 ? " session" : "";
    return `${day(date)}${state}`;
  }).join(", ");
}

function bareDayText(date: string): string {
  return dayText(date).replace(/^[A-Z][a-z]{2} /, "");
}

/** Treats exact `00:00:00.000Z` timestamps on non-feed/non-intraday reports as date-only. */
function asOfAsDay(freshness: ReportFreshness, time: ReportTime | null): ReportTime | null {
  if (!time || time.dateOnly || time.time % DAY_MS !== 0) return time;
  const feed = freshness.status === "live" || freshness.status === "delayed" || freshness.feed != null;
  const intradayBars = freshness.basis === "intraday bars";
  return feed || intradayBars || freshness.market || freshness.sources?.length || freshness.oldestAgeMinutes != null
    ? time : { ...time, dateOnly: true };
}

/** Formats the dated as-of segment; `undated` omits today's date, `compact`/`tight` drop labels/weekdays. */
function asOfText(freshness: ReportFreshness, short: boolean, undated = false, compact?: "compact" | "tight"): string {
  // A compact line keeps the date and leaves out what names it (`HKEX trading day`, the markets of each session, the
  // time a list was read); a tight one the weekday too: `Mon 30 Nov 2026 close`, `30 Nov 2026 close`.
  const day = compact === "tight" ? bareDayText : dayText;
  if (!freshness.asOf) return `retrieved ${compact ? day(readerDateOf(freshness.retrievedAt)) : timeText(freshness.retrievedAt)}`;
  if (freshness.venueSessions?.length) {
    return compact ? venueSessionDatesText(freshness.venueSessions, day) : venueSessionsText(freshness.venueSessions);
  }
  const market = freshness.tradingDayMarket;
  const sessionDay = (date: string) => compact ? day(date) : tradingDayText(date, market);
  const instant = (value: string) => compact === "tight" ? timeText(value).replace(/^[A-Z][a-z]{2} /, "") : timeText(value);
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
        ? `last print ${undated && onRetrievalDay(time.time, freshness.retrievedAt)
          ? formatReaderClockLabel(time.time) : instant(freshness.asOf)}`
      : freshness.barStampedAfterClose && time && !time.dateOnly
        ? barStampText(time.time, freshness.barStampedAfterClose, undated && onRetrievalDay(time.time, freshness.retrievedAt))
      : freshness.barMinutes && time && !time.dateOnly
        ? barSpanText(time.time, freshness.barMinutes, undated && onRetrievalDay(time.time, freshness.retrievedAt), freshness.barCloseBoundary)
      : time?.dateOnly ? sessionDay(freshness.asOf)
        : undated && time && onRetrievalDay(time.time, freshness.retrievedAt)
          ? formatReaderClockLabel(time.time) : instant(freshness.asOf);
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

/** Returns `venue`'s regular close ISO instant when `stamp` is at or after it (e.g. early-close synthetic bar). */
function regularCloseAtOrBefore(stamp: number, venue: string | undefined): string | null {
  const zone = sessionCalendarTimeZone(venue);
  const close = zone ? regularSessionCloseOn(venue, zonedDateKey(stamp, zone)) : null;
  return close != null && close <= stamp ? new Date(close).toISOString() : null;
}

/** `Fri 27 Nov 2026, last bar stamped 13:00 ET (regular close 13:00 ET)`: a row observed at or after the close, no span; `undated` leaves the day off. */
function barStampText(stamp: number, close: string, undated: boolean): string {
  const span = `last bar stamped ${formatReaderClockLabel(stamp)} (regular close ${formatReaderClockLabel(parseInstant(close))})`;
  return undated ? span : `${dayText(readerDate(stamp))}, ${span}`;
}

/** `Fri 30 Oct 2026, last bar 15:00–16:00 SGT`: the newest bar's span on the reader's clock; `undated` leaves the day off. */
function barSpanText(open: number, minutes: number, undated: boolean, boundary?: ReportFreshness["barCloseBoundary"]): string {
  const end = boundary?.session === "regular" ? parseInstant(boundary.at) : open + minutes * 60_000;
  const openZone = readerZoneLabel(open), endZone = readerZoneLabel(end);
  const range = openZone === endZone
    ? `${formatReaderClock(open)}–${formatReaderClockLabel(end)}`
    : `${formatReaderClock(open)} ${openZone}–${formatReaderClockLabel(end)}`;
  const span = boundary?.session === "unreported"
    ? `last bar starts ${formatReaderClockLabel(open)} (regular close ${formatReaderClockLabel(parseInstant(boundary.at))}; bar session not reported)`
    : `last bar ${range}${boundary?.session === "regular" ? " (ends at regular close)" : boundary ? " (includes after-hours)" : ""}`;
  return undated ? span : `${dayText(readerDate(open))}, ${span}`;
}

/** The reader's day of an ISO instant, `2026-10-11`, or the text as given when it is no time. */
function readerDateOf(value: string): string {
  const at = parseInstant(value);
  return Number.isFinite(at) ? readerDate(at) : value;
}

/** Multi-source times on the reader's clock with one zone at the end (`Sun 11 Oct 2026 · Binance 10:15 · Bybit 10:24 SGT`). */
function sourcesAsOfParts(freshness: ReportFreshness, sources: readonly ReportSourceAsOf[], undated: boolean): string[] {
  const times = sources.map(({ source, asOf }) => ({ source, at: parseInstant(asOf) }));
  const newest = times.reduce((latest, { at }) => (at > latest ? at : latest), Number.NEGATIVE_INFINITY);
  const day = readerDate(newest);
  const zone = readerColumnZoneLabel(times.map(({ at }) => at));
  const parts = times.map(({ source, at }) => {
    const date = readerDate(at) === day ? "" : `${dayText(readerDate(at)).replace(/ \d{4}$/, "")} `;
    return `${source} ${date}${formatReaderClock(at)}${zone.kind === "mixed" ? ` ${readerZoneLabel(at)}` : ""}`;
  });
  if (zone.kind === "single") parts[parts.length - 1] += ` ${zone.label}`;
  return undated && onRetrievalDate(day, freshness.retrievedAt) ? parts : [dayText(day), ...parts];
}

const twoDigits = (value: number) => String(value).padStart(2, "0");

/**
 * The next open on the reader's clock, then on the venue's where that is another (`Mon 22:30 SGT, 09:30 ET`);
 * `short` keeps the reader's alone.
 */
function reopenText(market: ReportMarket, now: number, short: boolean, labelFor = (text: string) => text): string | null {
  if (!market.reopensAt || !market.reopensOn) return null;
  const at = parseInstant(market.reopensAt);
  if (!Number.isFinite(at)) return null;
  const date = readerDate(at);
  const day = date === readerDate(now) ? ""
    : at - now > WEEKDAY_ONLY_MS ? `${dayText(date)} `
      : `${labelFor(dayText(date).slice(0, 3))} `;
  const reader = `${day}${formatReaderClock(at)} ${labelFor(readerZoneLabel(at))}`;
  const zone = market.reopensTimeZone;
  const label = zone ? timeZoneLabel(zone, at) : null;
  if (short || !zone || !label || label === readerZoneLabel(at)) return reader;
  const venue = zonedDateTimeParts(at, zone);
  const venueDay = `${venue.year}-${twoDigits(venue.month)}-${twoDigits(venue.day)}`;
  const weekday = venueDay === date ? "" : `${labelFor(WEEKDAYS[new Date(`${venueDay}T00:00:00Z`).getUTCDay()]!)} `;
  return `${reader}, ${weekday}${twoDigits(venue.hour)}:${twoDigits(venue.minute)} ${labelFor(label)}`;
}

/** Formats market state and regular-session open (or futures `reopens` for Sunday first trade). */
function marketText(market: ReportMarket, now: number, short: boolean): string {
  const reopen = reopenText(market, now, short);
  const owner = market.reopeningMarket ? `${market.reopeningMarket} ` : "";
  switch (market.state) {
    case "lunch":
      return reopen ? `lunch · reopens ${reopen}` : "lunch";
    case "open":
      return short ? "open" : "markets open";
    case "after-hours":
      return market.fixedPrice ? "after-hours fixed-price trading" : "after hours";
    case "pre-market":
      if (!reopen) return "pre-market open";
      if (owner) return `pre-market · ${owner}opens ${reopen}`;
      return short ? `pre-market · regular opens ${reopen}` : `pre-market open · regular session opens ${reopen}`;
    case "closed":
      if (market.fixedPriceOpensAt) {
        const zone = "Asia/Shanghai";
        const starts = reopenText({
          state: "closed",
          reopensAt: market.fixedPriceOpensAt,
          reopensOn: zonedDateKey(parseInstant(market.fixedPriceOpensAt), zone),
          reopensTimeZone: zone,
        }, now, short);
        return `regular session closed · fixed-price trading starts ${starts}`;
      }
      if (!reopen) return short ? "closed" : "markets closed";
      if (owner) return `${short ? "" : "markets closed · "}${owner}${market.firstTrade ? "reopens" : "opens"} ${reopen}`;
      if (market.firstTrade) return short ? `reopens ${reopen}` : `markets closed · reopens ${reopen}`;
      return short ? `regular opens ${reopen}` : `markets closed · regular session opens ${reopen}`;
    default: {
      const _exhaustive: never = market.state;
      return _exhaustive;
    }
  }
}

/** Market state and reopen strings for a single `exchange` when no dated rows are present (e.g. scanners). */
export function venueMarketLine(exchange: string, now: number, labelFor?: (text: string) => string): {
  state: ReportMarket["state"]; text: string; reopens: string | null; reopensShort: string | null;
} | null {
  const { market } = reportMarketSession([{ exchange, time: null }], now);
  return market ? { state: market.state, text: marketText(market, now, false), reopens: reopenText(market, now, false, labelFor),
    reopensShort: reopenText(market, now, true, labelFor) } : null;
}

function sameMarketText(markets: readonly VenueMarket[], now: number): boolean {
  return new Set(markets.map((market) => marketText(market, now, false))).size === 1;
}

/** Formats mixed-market states ordered open -> extended -> closed (earliest reopen first). */
function marketsText(markets: readonly VenueMarket[], now: number, short: boolean): string {
  const opensAt = (market: VenueMarket) => market.reopensAt ? Date.parse(market.reopensAt) : Number.POSITIVE_INFINITY;
  const rank = (market: VenueMarket) => market.state === "open" ? 0 : market.state === "closed" ? 2 : 1;
  const ordered = [...markets].sort((left, right) => rank(left) - rank(right) || opensAt(left) - opensAt(right));
  if (short && ordered.length > 3 && ordered.every((market) => market.state === "closed" && !market.fixedPriceOpensAt)) {
    const earliest = ordered[0]!;
    const reopen = reopenText(earliest, now, short);
    if (reopen) return `${earliest.market} ${earliest.firstTrade ? "reopens" : "opens"} ${reopen}`;
  }
  // `LSE opens 16:00 SGT, 08:00 GMT · US 22:30 SGT, 09:30 ET`: a verb is said once for the opens that follow
  // each other with it; a week's first trade after a session's open says its own (`reopens 06:00 SGT`).
  let previousVerb: string | null = null;
  const parts = ordered.map((market) => {
    const reopen = reopenText(market, now, short);
    const verb = market.state === "closed" && !market.fixedPriceOpensAt && reopen ? market.firstTrade ? "reopens" : "opens" : null;
    const said = (() => {
      switch (market.state) {
        case "open":
          return `${market.market} open`;
        case "lunch":
        case "after-hours":
          return `${market.market} ${marketText(market, now, short)}`;
        case "pre-market":
          return reopen ? `${market.market} pre-market, opens ${reopen}` : `${market.market} pre-market`;
        case "closed":
          if (market.fixedPriceOpensAt) return `${market.market} ${marketText(market, now, short)}`;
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
  asOf?: "short" | "compact" | "tight";
  status?: "short";
  market?: "short" | "none";
  date?: "none";
  note?: "none" | number;
  schedule?: "none" | number;
  basis?: "none";
  feed?: "none";
  retrieved?: "none";
}

function statusLineParts(freshness: ReportFreshness, detail: StatusLineDetail = {}): string[] {
  const now = Date.parse(freshness.retrievedAt);
  const undated = detail.date === "none";
  return [
    ...(freshness.sources?.length ? sourcesAsOfParts(freshness, freshness.sources, undated)
      // Undated, a saved copy is not "retrieved" now: its own part says when it was saved.
      : (freshness.unreached || freshness.savedAt) && !freshness.asOf ? []
      : [asOfText(freshness, !!detail.asOf, undated, detail.asOf === "compact" || detail.asOf === "tight" ? detail.asOf : undefined)]),
    // A list dated by its newest filing says when it was read as well.
    ...(freshness.retrievedToo && freshness.asOf && !freshness.savedAt && detail.retrieved !== "none" ? [`retrieved ${timeText(freshness.retrievedAt)}`] : []),
    ...(freshness.schedule && detail.schedule !== "none"
      ? [typeof detail.schedule === "number" ? freshness.scheduleVariants?.[detail.schedule] ?? freshness.schedule : freshness.schedule] : []),
    ...(freshness.oldestAgeMinutes != null ? [`oldest ${ageText(freshness.oldestAgeMinutes)}`] : []),
    ...(freshness.savedAt ? [savedCopyText(freshness.savedAt, freshness.retrievedAt)]
      : detail.feed === "none" && freshness.status !== "stale" ? []
      : [statusText(detail.basis === "none" ? { ...freshness, basis: undefined } : freshness, detail.status === "short")].filter(Boolean)),
    ...(detail.market === "none" ? []
      : freshness.markets?.length ? [marketsText(freshness.markets, now, detail.market === "short")]
      : freshness.market ? [marketText(freshness.market, now, detail.market === "short")] : []),
    ...(freshness.note && detail.note !== "none" ? [typeof detail.note === "number" ? freshness.noteVariants?.[detail.note] ?? freshness.note : freshness.note] : []),
  ];
}

function capitalize(text: string): string {
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

/** `Sun 4 Oct 2026`, always carrying the 4-digit year so reports and capture footers stay unambiguous. */
function observedDayText(date: string, _retrievedAt: string): string {
  return dayText(date);
}

/** What a footer's plain date states: a calendar day, and the instant only where the data has a time of its own. */
export interface FooterDate {
  /** `2026-12-18`: the day the data names, or the reader's day of `at`. */
  day: string;
  at?: number;
}

/** `Fri 18 Dec 2026`, with ` 20:00 SGT` where the data states a time. */
function footerDayText({ day, at }: FooterDate): string {
  return at === undefined ? dayText(day) : `${dayText(day)} ${formatReaderClockLabel(at)}`;
}

interface DatasetLineDetail {
  source?: "bare" | "none";
  lag?: "none";
  oldest?: "none";
  status?: "short";
}

function lagText(days: number): string {
  return `lag ${days} ${days === 1 ? "day" : "days"}`;
}

/** Status line parts for a non-quote dataset: source, observed date/period, lag/age, and saved/stale state. */
function datasetLineParts(freshness: ReportFreshness & { asOf: string }, detail: DatasetLineDetail = {}): string[] {
  const { asOf, lagDays, observationAgeMinutes } = freshness;
  const source = detail.source === "none" || !freshness.source ? [] : [detail.source === "bare" ? freshness.source : `Source: ${freshness.source}`];
  const lag = observationAgeMinutes != null ? `${ageText(observationAgeMinutes)} old`
    : freshness.observation ? lagText(lagDays!) : `lag ${lagDays}d`;
  // An observation dated to the minute reads on the reader's clock, its day too; a day stays the day it names.
  const at = parseInstant(asOf);
  const timed = observationAgeMinutes != null && Number.isFinite(at);
  const observedOn = timed ? readerDate(at) : asOf.slice(0, 10);
  const timestamp = timed ? ` ${formatReaderClockLabel(at)}` : "";
  if (freshness.observation) {
    return [
      ...source,
      `${freshness.observation} ${observedOn}${timestamp}`,
      ...(detail.lag === "none" ? [] : [lag]),
      ...(freshness.savedAt ? [savedCopyText(freshness.savedAt, freshness.retrievedAt)]
        : freshness.status === "stale" ? ["stale"] : []),
    ];
  }
  const period = freshness.periodicity;
  const dated = (date: string) => (period ? periodText(date, period) : observedDayText(date, freshness.retrievedAt));
  const oldest = freshness.oldest && detail.oldest !== "none" ? ` (oldest ${dated(freshness.oldest)})` : "";
  const stale = freshness.status !== "stale" ? null : staleRowsText(freshness, detail.status === "short") ?? "stale";
  return [
    ...source,
    `observed ${dated(observedOn)}${timestamp}${period ? ` (${period})` : ""}${oldest}`,
    ...(detail.lag === "none" ? [] : [lag]),
    ...(freshness.savedAt ? [savedCopyText(freshness.savedAt, freshness.retrievedAt)] : stale ? [stale] : []),
  ];
}

function shorterSchedules(freshness: ReportFreshness, detail: StatusLineDetail): StatusLineDetail[] {
  if (!freshness.schedule || !freshness.scheduleVariants?.length) return [];
  return [{ ...detail, basis: "none" }, ...freshness.scheduleVariants.map((_, index) => ({ ...detail, basis: "none" as const, schedule: index }))];
}

function datesObservation(freshness: ReportFreshness): freshness is ReportFreshness & { asOf: string } {
  return (freshness.lagDays != null || freshness.observationAgeMinutes != null) && !!freshness.asOf;
}

/** Strips default `Gloom Cloud` attribution for pane footers (external sources and brokers remain). */
export function paneSourceName(source: string): string {
  if (!source.includes(DEFAULT_REPORT_SOURCE)) return source;
  const ours = (name: string) => name === DEFAULT_REPORT_SOURCE || name.startsWith(`${DEFAULT_REPORT_SOURCE} `);
  return listText(source.split(/, | and /).filter((name) => !ours(name)));
}

function paneFooterFreshness(freshness: ReportFreshness): ReportFreshness {
  const source = paneSourceName(freshness.source);
  return source === freshness.source ? freshness : { ...freshness, source };
}

/** Delay tooltip + compact terminal label (`15m`, `12h`) for the footer delay clock; null if not delayed. */
export function paneFooterDelay(freshness: ReportFreshness): { detail: string; delay?: string } | null {
  if (freshness.status !== "delayed" && freshness.feed !== "delayed") return null;
  const most = freshness.delayMinutes;
  if (!most) return { detail: delayedText(freshness) };
  return { detail: delayedText(freshness), delay: most >= 60 && most % 60 === 0 ? `${most / 60}h` : `${most}m` };
}

/**
 * Minimal pane footer variants (longest first): source attribution, non-today date (with 4-digit year),
 * and issues (saved copy, stale/nominal counts). Interactive pane footers strip default `Gloom Cloud`;
 * standalone screenshots pass `includeDefaultSource: true` so every capture cites its source.
 * `dateText` words a plain date another way (a pane in Chinese); which day it is, and whether it has a time, stays footerDate's.
 * `state: false` leaves the issues out, for the row of a footer whose ⚠ says them.
 */
export function paneFooterLineVariants(
  freshness: ReportFreshness,
  { includeDefaultSource = false, dateText = footerDayText, state = true }: {
    includeDefaultSource?: boolean; dateText?: (date: FooterDate) => string; state?: boolean;
  } = {},
): string[] {
  const shown = includeDefaultSource ? freshness : paneFooterFreshness(freshness);
  const source = shown.sources?.length
    ? listText([...new Set(shown.sources.map(({ source: name }) => includeDefaultSource ? name : paneSourceName(name)).filter(Boolean))])
    : shown.source;
  const stated = footerDate(shown, includeDefaultSource);
  const date = stated && typeof stated === "object" ? dateText(stated) : stated;
  const issues = (short: boolean) => (state ? footerStateParts(shown, !!date, short) : []);
  const lines = [
    [source, date, ...issues(false)],
    [source, date, ...issues(true)],
    [date, ...issues(true)],
  ].map((parts) => parts.filter(Boolean).join(" · "));
  return [...new Set(lines)].filter(Boolean);
}

/** In-body pane status line variants (longest first), omitting today's date. */
export function paneStatusLineVariants(freshness: ReportFreshness): string[] {
  if (datesObservation(freshness)) return statusLineVariants(freshness);
  return [...new Set(paneStatusLineDetails(freshness).map((detail) => capitalize(statusLineParts(freshness, detail).join(" · "))))];
}

function paneStatusLineDetails(freshness: ReportFreshness): StatusLineDetail[] {
  const pane: StatusLineDetail = { date: "none" };
  const shortest: StatusLineDetail = { ...pane, market: "short", status: "short", note: "none" };
  return [pane, { ...pane, market: "short" }, { ...pane, market: "short", status: "short" }, shortest,
    ...shorterSchedules(freshness, shortest), { ...shortest, schedule: "none" },
    ...(["compact", "tight"] as const).map((asOf) => ({ ...shortest, asOf, schedule: "none" as const, basis: "none" as const }))];
}

/** The date a pane's footer or a capture's status line gives, in English. */
export function footerDateText(freshness: ReportFreshness, capture = false): string | null {
  const stated = footerDate(freshness, capture);
  return stated && typeof stated === "object" ? footerDayText(stated) : stated;
}

/**
 * The date a footer states: a plain day or instant, or the words of a session's, a period's or a labelled one.
 * Captures keep today's date and time. Interactive footers omit today unless the observation is labelled.
 */
function footerDate(freshness: ReportFreshness, capture: boolean): FooterDate | string | null {
  const { asOf, retrievedAt } = freshness;
  if (!asOf) return null;
  const period = freshness.periodicity;
  if (period && !freshness.referencePeriod && !freshness.periodToDate) return periodText(asOf, period);
  if (freshness.sources?.length) {
    const newest = Math.max(...freshness.sources.map(({ asOf: at }) => parseInstant(at)).filter(Number.isFinite));
    const day = Number.isFinite(newest) ? readerDate(newest) : "";
    return !day || (!capture && onRetrievalDate(day, retrievedAt)) ? null : { day };
  }
  const time = asOfAsDay(freshness, parseReportTime(asOf));
  if (!time) return null;
  const day = freshness.asOfClose ?? (time.dateOnly ? new Date(time.time).toISOString().slice(0, 10) : readerDate(time.time));
  if (!capture && onRetrievalDate(day, retrievedAt)) {
    return freshness.asOfLabel ? `${freshness.asOfLabel} ${formatReaderClockLabel(time.time)}` : null;
  }
  if (datesObservation(freshness) && freshness.observation) return `${freshness.observation} ${asOf.slice(0, 10)}`;
  if (freshness.venueSessions?.length) return freshness.venueSessions.every((session) => session.date === day) ? { day } : null;
  const rarer = freshness.referencePeriod || freshness.periodToDate || freshness.asOfLastPrint
    || freshness.barStampedAfterClose || freshness.barMinutes || freshness.asOfTradeDate;
  if (rarer) return asOfText(freshness, true, true);
  const label = freshness.asOfLabel ? `${freshness.asOfLabel} ` : "";
  if (freshness.asOfClose) return `${label}${dayText(freshness.asOfClose)} ${freshness.asOfSessionPart ?? "close"}`;
  const stated: FooterDate = time.dateOnly ? { day } : { day, at: time.time };
  return label ? `${label}${footerDayText(stated)}` : stated;
}

function footerStateParts(freshness: ReportFreshness, dated: boolean, short: boolean): string[] {
  if (freshness.savedAt) {
    const at = parseInstant(freshness.savedAt);
    if (!Number.isFinite(at)) return ["saved copy"];
    const day = onRetrievalDay(at, freshness.retrievedAt) ? "" : `${observedDayText(readerDate(at), freshness.retrievedAt)} `;
    return [`saved copy from ${day}${formatReaderClockLabel(at)}`];
  }
  const age = freshness.ageMinutes;
  const stale = freshness.status !== "stale" ? null
    : staleRowsText(freshness, short) ?? (!dated && age != null && age > 0 ? `stale (${ageText(age)} old)` : "stale");
  return [stale, nominalRowsText(freshness, short)].filter((part): part is string => !!part);
}

/** Status line variants from longest to shortest, dropping market/oldest/source details progressively. */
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
    { asOf: "short", market: "short" },
    { asOf: "short", status: "short", market: "short" },
    { asOf: "short", status: "short", market: "none" },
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

function narrowestAsOf(freshness: ReportFreshness, asOf: string): string {
  const time = asOfAsDay(freshness, parseReportTime(asOf));
  const text = formatReaderTime(time ?? asOf);
  return freshness.asOfLabel ? capitalize(`${freshness.asOfLabel} ${text}`) : text;
}

export interface CaptureStatusLine {
  freshness: ReportFreshness;
  variants: string[];
  /** Whether the line dates the pane's own `data`, ambient `quotes`, or neither. */
  dates: "data" | "quotes" | null;
  ownStatus?: true;
}

/**
 * Picks the capture status line in priority order: dataset report, self-dated rendered pane,
 * report declaring non-quote data, ambient quotes, dated report, or rendered fallback.
 */
export function captureStatusLine({ report: loaded, selfDated, quoted, rendered }: {
  report?: CaptureReport;
  selfDated: boolean;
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
  if (report && (report.status !== "unreported" || report.ageOnly || report.asOfClose)) return sourced(report);
  return plain(rendered(), null);
}

/** Formats the trailing `Source: ...` freshness line for `fn` text reports. */
export function formatFreshnessLine(freshness: ReportFreshness): string {
  // A dataset that names its observation ends `fn` as its pane and capture do.
  if (freshness.observation && datesObservation(freshness)) return statusLineVariants(freshness)[0]!;
  const parts = statusLineParts(freshness);
  // Without a source to name, the line starts with its status, as a pane footer's does.
  if (!freshness.source && !freshness.sources?.length) return capitalize(parts.join(" · "));
  return (freshness.sources?.length ? parts : [`Source: ${freshness.source}`, ...parts]).join(" · ");
}
