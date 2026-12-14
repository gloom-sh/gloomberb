import { apiClient, type CloudEconEventPayload } from "../../../../api-client";
import { fredProvenance, type FredProvenance } from "../../../../sources/gloomberb-cloud/fred-attribution";
import { logFailure } from "../../../../utils/log-failure";
import { parseEconFigure } from "../econ/figures";
import type { DatedObservation, SeriesCacheLoadResult, SeriesCacheMetadata } from "../../shared/series-cache";
import { applyTransform, type StatPoint } from "../../shared/stat-transform";
import { fitTrend, type TrendFit } from "../../shared/trend";
import { statsCache } from "./cache";
import type { StatDef } from "./defs";
import { macroPoints } from "./series";
import { STATS } from "./stats";
import { errorMessage } from "../../../../utils/errors";

export type StatSeriesLoader = (def: StatDef, options?: { force?: boolean }) => Promise<DatedObservation[] | SeriesCacheLoadResult>;

export interface StatBuild {
  attribution?: FredProvenance;
  stat: StatDef;
  points: StatPoint[];
  trend: TrendFit;
  /** The day the latest point's figure was released (`YYYY-MM-DD`), when FRED says. */
  releasedOn?: string;
  firstReleased?: string;
  revisedOn?: string;
  firstReleaseValue?: number;
  previousUpdate?: StatPoint;
  cache?: SeriesCacheMetadata;
}

export interface StatsBundle {
  builds: StatBuild[];
  errors: string[];
  /** Oldest known retrieval among included statistics, not the projection time. */
  fetchedAt: number | null;
  fetchedAtComplete: boolean;
}

export type StatsCloudClient = Pick<typeof apiClient, "getCloudFredSeries">;
type GdpNowCalendar = (from: string) => Promise<readonly CloudEconEventPayload[]>;

export const gdpNowCalendarFrom = (client: Pick<typeof apiClient, "getCloudEconomicCalendarFrom">): GdpNowCalendar =>
  async (from) => (await client.getCloudEconomicCalendarFrom(from, { signal: AbortSignal.timeout(4_000) })).events;

const defaultGdpNowCalendar = gdpNowCalendarFrom(apiClient);

export function createStatSeriesLoader(client: StatsCloudClient): StatSeriesLoader {
  const cloudLoader = async (def: StatDef): Promise<DatedObservation[]> => {
    const data = await client.getCloudFredSeries(def.seriesId, {
      limit: def.limit,
      sortOrder: "desc",
    });
    return data.observations;
  };
  return (def, options) => statsCache.loadEntry(def.seriesId, () => cloudLoader(def), options);
}

export function countryStatLoader(client: Pick<typeof apiClient, "getCloudMacroSeries">): StatSeriesLoader {
  return def => macroPoints(client, def.seriesId.slice("macro:".length), "%");
}

export const defaultStatLoader = createStatSeriesLoader(apiClient);

function build(def: StatDef, result: DatedObservation[] | SeriesCacheLoadResult): StatBuild | null {
  const observations = Array.isArray(result) ? result : result.observations;
  const scale = def.scale ?? 1;
  const scaled = scale === 1
    ? observations
    : observations.map((entry) => ({
      date: entry.date,
      // Rounded off the float's last digits: 2.36 × 100 is 236, not 236.00000000000003.
      value: entry.value == null ? null : Number((entry.value * scale).toPrecision(12)),
    }));
  const points = applyTransform(scaled, def.transform);
  if (points.length === 0) return null;
  const release = observations.find((entry) => entry.date === points.at(-1)!.date && entry.value != null);
  const attribution = def.macro ? { source: def.macro.publisher, publisher: def.macro.publisher } : release ? fredProvenance([release], def.seriesId) : null;
  const releasedOn = def.seriesId === "GDPNOW"
    ? release?.revisedOn ?? release?.releasedOn ?? release?.firstReleased
    : release?.firstReleased ?? release?.releasedOn;
  const cache = Array.isArray(result) ? undefined : {
    fetchedAt: result.fetchedAt,
    stale: result.stale,
    source: result.source,
    ...(result.refreshError ? { refreshError: result.refreshError } : {}),
  };
  // These go negative routinely, so the fit stays linear.
  return { stat: def, points, trend: fitTrend(points, "linear"), ...(releasedOn ? { releasedOn } : {}),
    ...(attribution ? { attribution } : {}),
    ...(release?.firstReleased ? { firstReleased: release.firstReleased } : {}),
    ...(release?.revisedOn ? { revisedOn: release.revisedOn } : {}),
    ...(def.transform === "level" && release?.firstReleaseValue != null ? { firstReleaseValue: release.firstReleaseValue * scale } : {}),
    ...(cache ? { cache } : {}) };
}

export async function getGdpNowPrevious(build: StatBuild, calendar = defaultGdpNowCalendar): Promise<StatPoint | null> {
  const latest = build.points.at(-1)!;
  const quarter = `${latest.date.slice(0, 4)} Q${Math.ceil(Number(latest.date.slice(5, 7)) / 3)}`;
  const from = build.releasedOn ?? latest.date;
  const events = await calendar(from).catch(logFailure("econ-statistics.gdpnow", "Read previous GDPNow update failed", []));
  const update = events.find((event) => event.id.startsWith("atlanta-fed-gdpnow-")
    && event.referencePeriod === quarter && event.date.slice(0, 10) === from
    && Math.abs((parseEconFigure(event.actual)?.value ?? Infinity) - latest.value) < 0.00005);
  const prior = parseEconFigure(update?.prior);
  return update?.priorAsOf && prior ? { date: update.priorAsOf, value: prior.value } : null;
}

/**
 * FRED can post a spread before its legs (T10Y2Y for a day DGS10 and DGS2 do
 * not have yet), which printed a 2s10s that disagreed with the 2Y and 10Y rows.
 * A derived stat is cut back to the newest date every loaded leg has.
 */
function alignDerivedBuilds(builds: StatBuild[]): StatBuild[] {
  const byId = new Map(builds.map((entry) => [entry.stat.id, entry]));
  return builds.map((entry) => {
    const legs = entry.stat.derivedFrom?.map((id) => byId.get(id)?.points.at(-1)?.date);
    if (!legs || legs.length === 0 || legs.some((date) => date == null)) return entry;
    const cap = (legs as string[]).reduce((oldest, date) => date < oldest ? date : oldest);
    if ((entry.points.at(-1)?.date ?? "") <= cap) return entry;
    const points = entry.points.filter((point) => point.date <= cap);
    if (points.length === 0) return entry;
    const { attribution: _cutAttribution, releasedOn: _cutRelease, firstReleased: _cutFirst, revisedOn: _cutRevision, firstReleaseValue: _cutValue, ...rest } = entry;
    return { ...rest, points, trend: fitTrend(points, "linear") };
  });
}

function bundleFrom(unaligned: StatBuild[], errors: string[]): StatsBundle {
  const builds = alignDerivedBuilds(unaligned);
  const knownTimes = builds.flatMap(({ cache }) =>
    typeof cache?.fetchedAt === "number" && Number.isFinite(cache.fetchedAt) ? [cache.fetchedAt] : []);
  return {
    builds,
    errors,
    fetchedAt: knownTimes.length > 0 ? Math.min(...knownTimes) : null,
    fetchedAtComplete: knownTimes.length === builds.length,
  };
}

/**
 * The bundle's errors less the refresh failures of statistics the copy an
 * earlier read saved answered for: those say when that copy is from instead.
 */
export function unansweredErrors(bundle: StatsBundle): string[] {
  const answered = new Set(bundle.builds.flatMap(({ stat, cache }) => (
    cache?.source === "stale-fallback" && cache.refreshError ? [`${stat.seriesId}: ${cache.refreshError}`] : []
  )));
  return bundle.errors.filter((error) => !answered.has(error));
}

/** Builds whatever the on-disk cache can already answer, for an instant first paint. */
export function getCachedStatsBundle(stats: readonly StatDef[] = STATS): StatsBundle | null {
  const builds: StatBuild[] = [];
  const errors: string[] = [];
  for (const def of stats) {
    const cached = statsCache.get(def.seriesId, { allowExpired: true });
    if (!cached) continue;
    const entry = build(def, cached);
    if (entry) {
      builds.push(entry);
      if (cached.refreshError) errors.push(`${def.seriesId}: ${cached.refreshError}`);
    }
  }
  return builds.length > 0 ? bundleFrom(builds, errors) : null;
}

export async function loadStatsBundle(options?: {
  loader?: StatSeriesLoader;
  gdpNowCalendar?: GdpNowCalendar;
  stats?: readonly StatDef[];
  force?: boolean;
}): Promise<StatsBundle> {
  const loader = options?.loader ?? defaultStatLoader;
  const stats = options?.stats ?? STATS;
  const errors: string[] = [];

  const settled = await Promise.all(stats.map(async (def) => {
    try {
      return { def, result: await loader(def, { force: options?.force ?? false }) };
    } catch (error) {
      errors.push(`${def.seriesId}: ${errorMessage(error)}`);
      return null;
    }
  }));

  const builds: StatBuild[] = [];
  for (const entry of settled) {
    if (!entry) continue;
    if (!Array.isArray(entry.result) && entry.result.refreshError) {
      errors.push(`${entry.def.seriesId}: ${entry.result.refreshError}`);
    }
    const made = build(entry.def, entry.result);
    if (made) builds.push(made);
    else errors.push(`${entry.def.seriesId}: no observations after transform`);
  }

  if (builds.length === 0) {
    throw new Error(errors[0] ?? "Economic statistics unavailable");
  }
  const calendar = options?.gdpNowCalendar;
  if (calendar) {
    const nowcast = builds.find((made) => made.stat.seriesId === "GDPNOW");
    if (nowcast) {
      const previous = await getGdpNowPrevious(nowcast, calendar);
      if (previous) nowcast.previousUpdate = previous;
    }
  }
  return bundleFrom(builds, errors);
}
