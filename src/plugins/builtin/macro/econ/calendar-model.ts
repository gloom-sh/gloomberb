import { createPluginCache } from "../../../../data/plugin-cache";
import type { DataTableCell, DataTableColumn } from "../../../../components";
import { narrowColumnsForName } from "../../../../components/ui/table-layout";
import { colors } from "../../../../theme/colors";
import { displayWidth, MISSING_VALUE } from "../../../../utils/format";
import { fetchEconCalendar, fetchEconCalendarFrom, type EconCalendarFrom } from "./calendar-source";
import { dateOptionError, dateOptionFormatsOr, dateOptionHint, isMonthName, readCalendarDate } from "../../../../utils/calendar-date";
import { FED_RATE_DECISION_NAMES, figureWithCurrency, parseEconFigure, priorWithPeriod } from "./figures";
import { resolveFredMapping } from "./fred-series-map";
import { STATS } from "../econ-statistics/stats";
import { cpiCalendarYearGapReason } from "../../shared/cpi-year-gap";
import { hasNoReleaseTime, isAllDayEvent, type EconEvent, type EconImpact } from "./types";

const CACHE_KIND = "calendar";
const CACHE_KEY = "global";
const CACHE_SOURCE = "gloomberb-cloud";
const CACHE_SCHEMA_VERSION = 1;
const CACHE_POLICY = {
  staleMs: 15 * 60 * 1000,
  expireMs: 2 * 24 * 60 * 60 * 1000,
} as const;

export type ImpactFilter = "high" | "medium" | "low" | "all";
/** Region preset or comma-separated ISO country codes (`MX,BR,ZA`). */
export type CountryFilter = "all" | "US" | "G7" | "EU" | (string & {});

export const FILTER_CYCLE: ImpactFilter[] = ["all", "high", "medium", "low"];
/** Default filter for an unfiltered calendar (user-selected filters persist on the pane). */
export const DEFAULT_IMPACT_FILTER: ImpactFilter = "high";
export const COUNTRY_CYCLE: CountryFilter[] = ["all", "US", "G7", "EU"];

const G7_COUNTRIES = new Set(["US", "GB", "FR", "DE", "IT", "JP", "CA", "EU"]);

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export type DisplayRow =
  | { kind: "separator"; key: string; label: string }
  | { kind: "now"; key: string }
  | { kind: "event"; key: string; event: EconEvent; eventIdx: number };

type EconCalendarColumnId =
  | "time"
  | "readerTime"
  | "impact"
  | "country"
  | "event"
  | "release"
  | "actual"
  | "forecast"
  | "prior";
export type EconCalendarColumn = DataTableColumn & { id: EconCalendarColumnId };

type PersistedEconEvent = Omit<EconEvent, "date"> & { date: string };
export type EconCalendarCacheEntry = { data: EconEvent[]; fetchedAt: number; stale: boolean; fromEarlierRun?: true };

const cache = createPluginCache<EconEvent[], PersistedEconEvent[]>({
  kind: CACHE_KIND, source: CACHE_SOURCE, schemaVersion: CACHE_SCHEMA_VERSION, policy: CACHE_POLICY,
  encode: serializeEvents, decode: deserializeEvents,
});
export const attachEconCalendarPersistence = cache.attach;
export const resetEconCalendarPersistence = cache.reset;

/** Words rather than dots: a three-wide column has no room for a legend. */
export function impactIndicator(impact: EconImpact): { text: string; color: string } {
  switch (impact) {
    case "high":
      return { text: "HIGH", color: colors.negative };
    case "medium":
      return { text: "MED", color: colors.warning };
    case "low":
      return { text: "LOW", color: colors.textDim };
  }
}

export function dateKey(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** UTC `HH:MM` time so grouping stays consistent across local timezones. */
export function timeLabel(d: Date): string {
  return d.toISOString().slice(11, 16);
}

export const CALENDAR_TIME_ZONE_LABEL = "UTC";

export function shortDayLabel(d: Date): string {
  return `${DAY_NAMES[d.getUTCDay()]!} ${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]!}`;
}

export function dayLabel(d: Date, today: Date): string {
  const dk = dateKey(d);
  const todayKey = dateKey(today);
  const dayMs = 24 * 60 * 60 * 1000;
  const yesterday = dateKey(new Date(today.getTime() - dayMs));
  const tomorrow = dateKey(new Date(today.getTime() + dayMs));

  const suffix = shortDayLabel(d);

  if (dk === todayKey) return `TODAY · ${suffix}`;
  if (dk === tomorrow) return `TOMORROW · ${suffix}`;
  if (dk === yesterday) return `YESTERDAY · ${suffix}`;
  return suffix;
}

/** Listings stopping sooner than 7 days ahead trigger a short-listing note. */
const MIN_DAYS_LISTED_AHEAD = 7;

/** Last UTC day (`YYYY-MM-DD`) covered by the calendar listing (`served` > `listedThrough` > latest event). */
export function listingEnd(
  events: readonly Pick<EconEvent, "date" | "listedThrough">[],
  served?: string | null,
): string | null {
  const said = served ?? events.find((event) => event.listedThrough)?.listedThrough;
  if (said && /^\d{4}-\d{2}-\d{2}$/.test(said)) return said;
  let last: Date | null = null;
  for (const event of events) {
    if (!last || event.date.getTime() > last.getTime()) last = event.date;
  }
  return last ? dateKey(last) : null;
}

/** Returns `listingEnd` if the feed stops within `MIN_DAYS_LISTED_AHEAD` of `windowStart`, else null. */
export function shortCalendarEnd(
  events: readonly Pick<EconEvent, "date" | "listedThrough">[],
  windowStart: number,
  served?: string | null,
): string | null {
  const end = listingEnd(events, served);
  return end && Date.parse(`${end}T00:00:00Z`) + 86_400_000 <= windowStart + MIN_DAYS_LISTED_AHEAD * 86_400_000 ? end : null;
}

function pastReleaseListing(event: Pick<EconEvent, "pastListing">): boolean {
  return event.pastListing === true;
}

/** Describes scheduled rows beyond the listing horizon (central bank decisions and/or CPI releases). */
export function pastListingRows(events: readonly Pick<EconEvent, "pastListing" | "kind">[], short = false): string | null {
  const past = events.filter(pastReleaseListing);
  const decisions = past.some((event) => event.kind !== "statistics-release");
  const releases = past.some((event) => event.kind === "statistics-release");
  const decision = short ? "each bank's next decision" : "each central bank's next decision";
  const release = short ? "each country's next CPI" : "each country's next CPI release, as its statistics office schedules it";
  return decisions && releases ? `${decision} and ${release}` : decisions ? decision : releases ? release : null;
}

/** Groups time-sorted events under UTC day separators and inserts a `NOW` marker before the next upcoming event. */
export function calendarDisplayRows(sorted: readonly EconEvent[], now: number, formatDay = dayLabel): DisplayRow[] {
  const today = new Date(now);
  const todayKey = dateKey(today);
  const hasPast = sorted.some((event) => event.date.getTime() <= now);
  let nowPending = hasPast && sorted.some((event) => event.date.getTime() > now);
  const rows: DisplayRow[] = [];
  let lastDateKey = "";
  sorted.forEach((event, eventIdx) => {
    const key = dateKey(event.date);
    const upcoming = nowPending && event.date.getTime() > now;
    if (upcoming && key !== todayKey) {
      rows.push({ kind: "now", key: "now" });
      nowPending = false;
    }
    if (key !== lastDateKey) {
      lastDateKey = key;
      rows.push({ kind: "separator", key: `separator-${key}`, label: formatDay(event.date, today) });
    }
    if (upcoming && nowPending) {
      rows.push({ kind: "now", key: "now" });
      nowPending = false;
    }
    rows.push({ kind: "event", key: `event-${event.id}-${eventIdx}`, event, eventIdx });
  });
  return rows;
}

/** Publisher IANA timezones by country code. */
const RELEASE_CLOCKS: Readonly<Record<string, string>> = {
  US: "America/New_York", CA: "America/Toronto", MX: "America/Mexico_City", BR: "America/Sao_Paulo",
  GB: "Europe/London", EU: "Europe/Berlin", DE: "Europe/Berlin", FR: "Europe/Paris", IT: "Europe/Rome",
  ES: "Europe/Madrid", NL: "Europe/Amsterdam", CH: "Europe/Zurich", SE: "Europe/Stockholm", NO: "Europe/Oslo",
  DK: "Europe/Copenhagen", PL: "Europe/Warsaw", TR: "Europe/Istanbul", RU: "Europe/Moscow",
  ZA: "Africa/Johannesburg", EG: "Africa/Cairo", NG: "Africa/Lagos", JP: "Asia/Tokyo", CN: "Asia/Shanghai", HK: "Asia/Hong_Kong",
  SG: "Asia/Singapore", IN: "Asia/Kolkata", ID: "Asia/Jakarta", KR: "Asia/Seoul", AU: "Australia/Sydney",
  NZ: "Pacific/Auckland",
};

const releaseClockFormatters = new Map<string, Intl.DateTimeFormat>();

/** Release time in the publisher's local timezone (explicit on event or via `RELEASE_CLOCKS`), or null if untimed. */
export function releaseClock(event: Pick<EconEvent, "date" | "time" | "timeNote" | "country" | "localTime" | "timeZone">): { localTime: string; timeZone: string } | null {
  if (event.localTime && event.timeZone) return { localTime: event.localTime, timeZone: event.timeZone };
  const zone = RELEASE_CLOCKS[event.country];
  const time = event.date.getTime();
  if (!zone || hasNoReleaseTime(event) || !Number.isFinite(time)) return null;
  let formatter = releaseClockFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    releaseClockFormatters.set(zone, formatter);
  }
  const parts = formatter.formatToParts(time);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "00";
  return { localTime: `${part("hour")}:${part("minute")}`, timeZone: zone };
}

/** Exact impact match (cumulative filtering would make `"low"` identical to `"all"`). */
export function matchesImpact(event: EconEvent, filter: ImpactFilter): boolean {
  return filter === "all" || event.impact === filter;
}

/** Count of non-high events hidden by the default `high` impact filter for the active country filter. */
export function lowerImpactHidden(events: readonly EconEvent[], impact: ImpactFilter, country: CountryFilter): number {
  if (impact !== "high") return 0;
  return events.filter((event) => event.impact !== "high" && matchesCountry(event, country)).length;
}

const IMPACT_WORDS: Record<Exclude<ImpactFilter, "all">, string> = {
  high: "high-impact",
  medium: "medium-impact",
  low: "low-impact",
};

export function filteredEmptyTitle(impact: ImpactFilter, country: CountryFilter): string | null {
  if (impact === "all" && country === "all") return null;
  const words = [impact === "all" ? null : IMPACT_WORDS[impact], country === "all" ? null : country.split(",").join(", ")];
  return `No ${words.filter(Boolean).join(" ")} events listed`;
}

function matchesOneCountry(country: string, filter: string): boolean {
  if (filter === "all") return true;
  if (filter === "G7") return G7_COUNTRIES.has(country);
  return country === filter;
}

/** Maps leading demonym on `EU`-coded national releases (e.g. "German Ifo") to its ISO member code. */
const EURO_AREA_MEMBERS: Readonly<Record<string, string>> = {
  Austrian: "AT", Belgian: "BE", Croatian: "HR", Cypriot: "CY", Dutch: "NL", Estonian: "EE", Finnish: "FI",
  French: "FR", German: "DE", Greek: "GR", Irish: "IE", Italian: "IT", Latvian: "LV", Lithuanian: "LT",
  Luxembourgish: "LU", Maltese: "MT", Portuguese: "PT", Slovak: "SK", Slovenian: "SI", Spanish: "ES",
};

function euroAreaMember(event: Pick<EconEvent, "country" | "event">): string | null {
  if (event.country !== "EU") return null;
  const word = /^([A-Z][a-z]+) /.exec(event.event)?.[1];
  return word ? EURO_AREA_MEMBERS[word] ?? null : null;
}

/** Display country code: promotes national euro-area releases from `EU` to their member state. */
export function eventCountry(event: Pick<EconEvent, "country" | "event">): string {
  return euroAreaMember(event) ?? event.country;
}

const COUNTRY_ADJECTIVES: Readonly<Record<string, string>> = {
  ...EURO_AREA_MEMBERS,
  Australian: "AU", Brazilian: "BR", British: "GB", Canadian: "CA", Chinese: "CN", Danish: "DK", Indian: "IN",
  Indonesian: "ID", Japanese: "JP", Mexican: "MX", Norwegian: "NO", Polish: "PL", Russian: "RU", Swedish: "SE",
  Swiss: "CH", Turkish: "TR",
};

/** Strips redundant leading country adjective when the country column is visible (`countryShown`). */
export function listedEventName(event: Pick<EconEvent, "country" | "event" | "actual" | "forecast" | "prior">, countryShown: boolean): string {
  const name = econEventName(event);
  if (!countryShown) return name;
  const adjective = /^([A-Z][a-z]+) (?=\S)/.exec(name);
  return adjective && COUNTRY_ADJECTIVES[adjective[1]!] === eventCountry(event) ? name.slice(adjective[0].length) : name;
}

/** Keep the release, period and adjustment on a short calendar line. Details
 * and exports retain the publisher's name. */
export function compactReleaseName(name: string): string {
  return name
    .replace(/^Tankan Large Manufacturers Index/i, "Tankan large mfrs. index")
    .replace(/^Core Inflation Rate\b/i, "Core CPI")
    .replace(/^Inflation Rate\b/i, "Inflation")
    .replace(/^Industrial Production\b/i, "Industrial output")
    .replace(/^Foreign Direct Investment\b/i, "FDI")
    .replace(/^ZEW Economic Sentiment Index\b/i, "ZEW sentiment")
    .replace(/\(YTD\)/g, "YTD");
}

export function isUpcomingRelease(event: EconEvent, now: number): boolean {
  // A date-only event has no instant to count down to. Keep it through its UTC day.
  return !event.actual && (hasNoReleaseTime(event)
    ? dateKey(event.date) >= dateKey(new Date(now))
    : event.date.getTime() > now);
}

const RANGE_FIGURE = /\d\s*[-\u2013]\s*\d/;
const FED_FUNDS_UPPER_BOUND = "Federal Funds Rate (upper bound)";

/** Display event name: labels single-value Fed funds decisions as `(upper bound)`; alerts/FRED keep raw `event.event`. */
export function econEventName(event: Pick<EconEvent, "country" | "event" | "actual" | "forecast" | "prior">): string {
  if ((event.country !== "US" && event.country !== "USD") || !FED_RATE_DECISION_NAMES.has(event.event.trim().toLowerCase())) return event.event;
  return [event.actual, event.forecast, event.prior].some((figure) => !!figure && RANGE_FIGURE.test(figure)) ? event.event : FED_FUNDS_UPPER_BOUND;
}

/** Letters and digits only, lower case: "Non-Farm" and "nonfarm" read alike. */
const compactName = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Words an initialism leaves out: the U.S. Department of Agriculture is USDA. */
const INITIALISM_SKIPS = new Set(["of", "the", "and", "for", "on", "in"]);

/**
 * The ways a row's publisher is written, compacted: its name, its initials
 * ("usda" for the U.S. Department of Agriculture, "bls" for the Bureau of
 * Labor Statistics) and the name of its site (usda.gov).
 */
function publisherNames(source: EconEvent["source"]): string[] {
  if (!source?.name?.trim()) return [];
  const initials = source.name.split(/[\s.,&/()-]+/).filter((word) => word && !INITIALISM_SKIPS.has(word.toLowerCase()))
    .map((word) => word[0]!).join("");
  let site = "";
  try {
    site = source.url ? new URL(source.url).hostname.replace(/^www\./i, "").split(".")[0] ?? "" : "";
  } catch {
    // Intentional ignore: a publisher's address that does not parse leaves its name and initials.
  }
  return [source.name, initials, site].map(compactName).filter(Boolean);
}

/** ECST's names for each FRED series it charts, compacted: PAYEMS is Nonfarm Payrolls, nfp and the jobs report. */
let statNames: ReadonlyMap<string, readonly string[]> | null = null;

function statNamesOf(seriesId: string): readonly string[] {
  statNames ??= STATS.reduce((names, stat) => names.set(stat.seriesId,
    [...names.get(stat.seriesId) ?? [], ...[stat.label, ...stat.aliases ?? [], ...stat.keywords ?? []].map(compactName).filter(Boolean)]),
  new Map<string, string[]>());
  return statNames.get(seriesId) ?? [];
}

/** The FRED series ECST names by each of its labels and aliases, compacted: `nonfarmpayrolls` is PAYEMS. */
let statSeries: ReadonlyMap<string, string> | null = null;

/** Resolves the FRED series ID for a calendar event via `resolveFredMapping` or US ECST labels/aliases. */
export function eventSeriesId(event: Pick<EconEvent, "country" | "event"> & { indicatorId?: string | null }): string | null {
  const mapped = resolveFredMapping(event.event, event.country, event.indicatorId)?.seriesId;
  if (mapped) return mapped;
  if (eventCountry(event) !== "US") return null;
  statSeries ??= new Map(STATS.flatMap((stat) => [stat.label, ...stat.aliases ?? []].map((name) => [compactName(name), stat.seriesId] as const)));
  return statSeries.get(compactName(event.event)) ?? null;
}

/** Compacted searchable names for an event (raw, display, CPI/Inflation synonyms, ECST series, policy rate aliases). */
export function eventSearchNames(event: Pick<EconEvent, "country" | "event" | "actual" | "forecast" | "prior"> & { indicatorId?: string | null }): string[] {
  const series = resolveFredMapping(event.event, event.country, event.indicatorId)?.seriesId;
  const policy = POLICY_DECISION.test(event.event) ? policyRateNames(event.country) : [];
  const names = [event.event, econEventName(event)];
  if (eventCountry(event) === "CN") {
    const alias = /\bratingdog\b/i.test(event.event) ? "Caixin" : /\bcaixin\b/i.test(event.event) ? "RatingDog" : null;
    if (alias) names.push(event.event.replace(/\b(?:ratingdog|caixin)\b/i, alias));
  }
  return [...[...names, ...names.flatMap(inflationRateNames)].map(compactName), ...series ? statNamesOf(series) : [], ...policy];
}

const CPI_CHANGE = /\bCPI\b(?=.*(?:\b[ymq]\/[ymq]\b|\b(?:yoy|mom|qoq)\b))/i;
const INFLATION_RATE = /^(core )?inflation rate\b/i;

/** Cross-maps `CPI y/y` and `Inflation Rate YoY` for search (excludes index-level `CPI`). */
function inflationRateNames(name: string): string[] {
  if (INFLATION_RATE.test(name)) return [name.replace(INFLATION_RATE, (_whole, core: string | undefined) => `${core ?? ""}CPI`)];
  return CPI_CHANGE.test(name) ? [name.replace(/\bCPI\b/i, "Inflation Rate")] : [];
}

const POLICY_DECISION = /interest rate decision|rate decision|loan prime rate|policy rate|cash rate|bank rate|funds rate|deposit facility rate|selic|repo rate|key rate/i;

const POLICY_RATE_NAMES: Readonly<Record<string, readonly string[]>> = {
  US: ["fed funds", "federal funds", "FOMC", "Federal Reserve"],
  EU: ["ECB", "deposit rate", "deposit facility", "refi rate"],
  GB: ["Bank Rate", "BoE", "MPC"],
  JP: ["BoJ", "Bank of Japan"],
  CA: ["BoC", "overnight rate"],
  AU: ["RBA", "cash rate"],
  NZ: ["RBNZ", "OCR", "official cash rate"],
  CH: ["SNB"],
  CN: ["LPR", "loan prime rate", "PBoC"],
  IN: ["RBI", "repo rate"],
  ID: ["BI rate", "Bank Indonesia"],
  KR: ["BoK", "base rate"],
  BR: ["Selic", "Copom", "Banco Central do Brasil", "BCB"],
  MX: ["Banxico", "Banco de Mexico", "tasa objetivo", "target rate"],
  RU: ["key rate", "Bank of Russia", "CBR"],
  TR: ["CBRT", "TCMB", "one-week repo"],
  ZA: ["SARB", "repo rate"],
  NO: ["Norges Bank", "sight deposit rate"],
  SE: ["Riksbank"],
};
const ANY_POLICY_RATE = ["policy rate", "rate decision", "interest rate", "central bank", "monetary policy"];

function policyRateNames(country: string): string[] {
  return [...POLICY_RATE_NAMES[country.toUpperCase()] ?? [], ...ANY_POLICY_RATE].map(compactName);
}

const nameWords = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** Words of many banks' names that name none alone: "bank" is the BoE's, the BoJ's and three more. */
const SHARED_NAME_WORDS = new Set(["bank", "of", "de", "do", "rate", "central"]);

/** Matches specific central-bank policy decisions named by `query` (whole-word/compacted, filtered by `countries`). */
export function policyDecisionsNamed(query: string, countries: CountryFilter = "all"): Array<{ country: string; event: string }> {
  const words = nameWords(query);
  if (words.every((word) => SHARED_NAME_WORDS.has(word))) return [];
  return Object.entries(POLICY_RATE_NAMES).flatMap(([country, names]) => {
    const event = POLICY_DECISION_TITLES[country] ?? "Interest Rate Decision";
    if (!matchesCountry({ country, event }, countries)) return [];
    const named = names.some((name) => {
      const parts = nameWords(name);
      return words.every((word) => parts.includes(word) || word === compactName(name));
    });
    return named ? [{ country, event }] : [];
  });
}

/** How the calendar titles each bank's decision (China's is its LPR fixing). */
const POLICY_DECISION_TITLES: Readonly<Record<string, string>> = {
  US: "Fed Interest Rate Decision", EU: "ECB Interest Rate Decision", GB: "BoE Interest Rate Decision", JP: "BoJ Interest Rate Decision",
  CA: "BoC Interest Rate Decision", AU: "RBA Interest Rate Decision", NZ: "RBNZ Interest Rate Decision", CH: "SNB Interest Rate Decision",
  CN: "1-y Loan Prime Rate", IN: "RBI Interest Rate Decision", ID: "BI Interest Rate Decision", KR: "BoK Interest Rate Decision",
  BR: "Copom Interest Rate Decision", MX: "Banxico Interest Rate Decision", RU: "Bank of Russia Interest Rate Decision",
  TR: "CBRT Interest Rate Decision", ZA: "SARB Interest Rate Decision", NO: "Norges Bank Interest Rate Decision", SE: "Riksbank Interest Rate Decision",
};

/** Matches `query` (supports `OR`) against compacted event names, aliases, and publisher names/initials. */
export function matchesEventSearch(event: Pick<EconEvent, "country" | "event" | "actual" | "forecast" | "prior" | "source">, query: string): boolean {
  const alternatives = query.split(/\s+OR\s+/i);
  if (alternatives.length > 1) return alternatives.some((alternative) => alternative.trim() && matchesEventSearch(event, alternative));
  const words = query.split(/\s+/).map(compactName).filter(Boolean);
  if (words.length === 0) return true;
  const names = eventSearchNames(event);
  const publisher = publisherNames(event.source);
  return names.some((name) => words.every((word) => name.includes(word) || publisher.some((text) => text.includes(word))));
}

export function awaitsConsensus(event: Pick<EconEvent, "actual" | "forecast" | "prior">): boolean {
  return !event.actual?.trim() && !event.forecast?.trim() && !!event.prior?.trim();
}

const AWAITING_FIGURE_MS = 24 * 60 * 60_000;
/** Scheduled releases align on 5-minute marks; off-grid times indicate tentative/unconfirmed schedules. */
const RELEASE_GRID_MS = 5 * 60_000;

function awaitsFigure(
  event: Pick<EconEvent, "actual" | "forecast" | "prior" | "date" | "time" | "timeNote">,
  now: number,
): boolean {
  if (event.actual?.trim() || (!event.forecast?.trim() && !event.prior?.trim()) || hasNoReleaseTime(event)) return false;
  if (event.date.getTime() % RELEASE_GRID_MS !== 0) return false;
  const late = now - event.date.getTime();
  return late >= 0 && late < AWAITING_FIGURE_MS;
}

const FIGURE_WAIT_MS = 2 * 60 * 60_000;
const SIBLING_FIGURE_WAIT_MS = 15 * 60_000;

/**
 * Classifies a missing post-release actual as `"awaiting"` or `"none"` (after 2h, or after 15m
 * once a sibling row from the same timestamp + publisher already printed), or null if not due.
 */
export function figureGap(
  event: Pick<EconEvent, "actual" | "forecast" | "prior" | "date" | "time" | "timeNote" | "country" | "source">,
  now: number,
  calendar: readonly Pick<EconEvent, "actual" | "date" | "country" | "source">[] = [],
): "awaiting" | "none" | null {
  if (!awaitsFigure(event, now)) return null;
  const since = now - event.date.getTime();
  if (since >= FIGURE_WAIT_MS) return "none";
  if (since < SIBLING_FIGURE_WAIT_MS) return "awaiting";
  const publisher = event.source?.name?.trim();
  const releaseIn = !!publisher && calendar.some((row) => row !== event && !!row.actual?.trim()
    && row.date.getTime() === event.date.getTime() && row.country === event.country && row.source?.name?.trim() === publisher);
  return releaseIn ? "none" : "awaiting";
}

function actualMayBeBlank(
  event: Pick<EconEvent, "actual" | "forecast" | "prior" | "date" | "time" | "timeNote">,
  now: number,
): boolean {
  if (event.actual?.trim()) return false;
  if (!event.forecast?.trim() && !event.prior?.trim()) return true;
  return now < event.date.getTime() + (hasNoReleaseTime(event) ? AWAITING_FIGURE_MS : 0);
}

function printsFigureBeside(event: Pick<EconEvent, "actual" | "forecast" | "prior">, field: "forecast" | "prior"): boolean {
  const others = field === "forecast" ? [event.actual, event.prior] : [event.actual, event.forecast];
  return others.some((figure) => !!figure?.trim());
}

/** True when a blank forecast is expected (non-figure event or past-listing schedule row). */
function forecastMayBeBlank(event: Pick<EconEvent, "actual" | "forecast" | "prior" | "pastListing">): boolean {
  if (event.forecast?.trim()) return false;
  return pastReleaseListing(event) || !printsFigureBeside(event, "forecast");
}

/** True when a blank prior is expected (non-figure event with neither actual nor forecast). */
function priorMayBeBlank(event: Pick<EconEvent, "actual" | "forecast" | "prior">): boolean {
  if (event.prior?.trim()) return false;
  return !printsFigureBeside(event, "prior");
}

function awaitingFigureText(event: Pick<EconEvent, "date">): string {
  return `due ${timeLabel(event.date)} ${CALENDAR_TIME_ZONE_LABEL}, awaiting figure`;
}

const NO_FIGURE_TEXT = "no figure from the source";

export function figureGapText(event: Pick<EconEvent, "date">, gap: "awaiting" | "none"): string {
  return gap === "none" ? NO_FIGURE_TEXT : awaitingFigureText(event);
}

const AWAITING_FIGURE_CELL = "awaiting";
const NO_FIGURE_CELL = "no figure";
/** A US CPI y/y BLS could not publish (no index a year before), as `econ` says it under Actual. */
export const NOT_PUBLISHED_CELL = "not published";

/** Max width of `awaiting`/`no figure` placeholder text in ACTUAL so narrow layouts keep it whole. */
export function actualNoteWidth(events: readonly EconEvent[], now: number, calendar: readonly EconEvent[] = []): number {
  let widest = 0;
  for (const event of events) {
    if (cpiCalendarYearGapReason(event)) {
      widest = Math.max(widest, displayWidth(NOT_PUBLISHED_CELL));
      continue;
    }
    const gap = figureGap(event, now, calendar);
    if (gap) widest = Math.max(widest, displayWidth(gap === "none" ? NO_FIGURE_CELL : AWAITING_FIGURE_CELL));
  }
  return widest;
}

/** Formats an ACTUAL, FORECAST, or PRIOR cell with currency suffix and `mayBeBlank` flag. */
export function econFigureCell(
  field: "release" | "actual" | "forecast" | "prior",
  event: EconEvent,
  now: number,
  calendar: readonly EconEvent[] = [],
): DataTableCell {
  if (field === "release") {
    // The same screen can straddle a release. Never present an estimate as a print,
    // or cover the reason a due figure is unavailable.
    const actual = econFigureCell("actual", event, now, calendar);
    if (actual.text !== MISSING_VALUE || !event.forecast || event.date.getTime() <= now) return actual;
    const estimate = econFigureCell("forecast", event, now, calendar);
    return { ...estimate, text: `Est ${estimate.text}`, color: colors.text };
  }
  if (field === "actual") {
    // A US CPI y/y with no index a year before it is never published, and says so, as `econ` does; the footer says why.
    if (cpiCalendarYearGapReason(event)) return { text: NOT_PUBLISHED_CELL, color: colors.textMuted, value: null };
    // A release past its time whose figure is not in yet says so, or that the source has none; the footer says it whole.
    const gap = figureGap(event, now, calendar);
    if (gap) return { text: gap === "none" ? NO_FIGURE_CELL : AWAITING_FIGURE_CELL, color: colors.warning, value: null };
    return {
      text: figureWithCurrency(event.actual, event.currency) ?? MISSING_VALUE,
      color: actualColor(event.actual, event.forecast),
      ...(actualMayBeBlank(event, now) ? { mayBeBlank: true } : {}),
    };
  }
  const mayBeBlank = field === "forecast" ? forecastMayBeBlank(event) : priorMayBeBlank(event);
  const figure = figureWithCurrency(event[field], event.currency);
  // A prior for a period other than the one before the release's (a month never published between them) names it.
  const shown = field === "prior" ? priorWithPeriod({ ...event, prior: figure }) : figure;
  return {
    text: shown ?? MISSING_VALUE,
    color: colors.textDim,
    ...(shown !== figure ? { value: figure } : {}),
    ...(mayBeBlank ? { mayBeBlank: true } : {}),
  };
}

/** What a dash under Forecast means on a row still to come. */
export const NO_CONSENSUS_NOTE = `${MISSING_VALUE} forecast = no consensus yet`;

/** What the dash under Time means on a bank's decision whose calendar gives the day and not the time, from its note. */
export function noTimeNote(timeNote: string): string {
  return `${MISSING_VALUE} time = ${timeNote.charAt(0).toLowerCase()}${timeNote.slice(1).replace(/\.$/, "")}`;
}

/** A national euro-area release matches EU (and G7, as EU) and its own member's code. */
export function matchesCountry(event: Pick<EconEvent, "country" | "event">, filter: CountryFilter): boolean {
  const member = euroAreaMember(event);
  return filter.split(",").some((part) => matchesOneCountry(event.country, part) || (member !== null && member === part));
}

/** What people type for a country whose ISO code is another. */
const COUNTRY_ALIASES: Readonly<Record<string, string>> = { UK: "GB" };

let regionNames: Intl.DisplayNames | null | undefined;

/** An ISO 3166 country (or the EU) the runtime can name; any two letters when it names none. */
function isCountryCode(code: string): boolean {
  if (regionNames === undefined) {
    try {
      regionNames = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
    } catch {
      // Intentional ignore: a runtime without region names accepts any two-letter code instead.
      regionNames = null;
    }
  }
  if (!regionNames) return /^[A-Z]{2}$/.test(code);
  try {
    // ZZ is CLDR's "Unknown Region".
    return code !== "ZZ" && regionNames.of(code) !== undefined;
  } catch {
    // Intentional ignore: a code the runtime's region names reject is no country code.
    return false;
  }
}

export const COUNTRY_FILTER_HINT = `Use ${COUNTRY_CYCLE.join(", ")}, or two-letter country codes such as MX, or several as MX,BR,ZA.`;

/** Parses comma/space-separated region presets and ISO country codes (`UK` -> `GB`). */
export function parseCountryFilter(text: string): { filter: CountryFilter } | { error: string } {
  const parts: string[] = [];
  for (const token of text.split(/[\s,]+/).filter(Boolean)) {
    const region = COUNTRY_CYCLE.find((candidate) => candidate.toLowerCase() === token.toLowerCase());
    const upper = token.toUpperCase();
    const code = region ?? COUNTRY_ALIASES[upper] ?? (/^[A-Z]{2}$/.test(upper) && isCountryCode(upper) ? upper : null);
    if (!code) return { error: `Unknown country "${token}".` };
    if (!parts.includes(code)) parts.push(code);
  }
  if (parts.length === 0) return { error: "No country given." };
  return { filter: parts.includes("all") ? "all" : parts.join(",") };
}

/**
 * The day the calendar lists from, as YYYY-MM-DD, typed in its Date field or after `--from`: any date
 * `readCalendarDate` reads; empty (or "today") for the calendar as it opens, on the present.
 */
export function econCalendarDay(value: string, now = new Date(), option = ""): string {
  const text = value.trim();
  if (!text || text.toLowerCase() === "today") return "";
  const day = readCalendarDate(text);
  if (!day) throw new Error(dateOptionError(text, option, { now, subject: "a day to list from", formats: dateOptionFormatsOr("today") }));
  return day;
}

/**
 * What `ECO` is typed with: countries and regions (`US`, `MX,BR`), a day to list from (`2026-11-10`, `Nov 10
 * 2026`), or both in either order (`ECO US 2026-11-10`). Null for what the argument does not name.
 */
export function parseEcoArgument(text: string, now = new Date()): { country: CountryFilter | null; from: string } | { error: string } {
  const words = text.trim().split(/\s+/).filter(Boolean);
  // Words that name countries or regions (`G7`, `US,G7`) are read as them first, so a region with a digit in
  // its name is never taken for a date; the words left are the day.
  const isCountryWord = (word: string) => !("error" in parseCountryFilter(word));
  const named = words.filter(isCountryWord);
  const dayWords = words.filter((word) => !isCountryWord(word));
  const countries = named.length > 0 ? parseCountryFilter(named.join(" ")) : null;
  const country = countries && "filter" in countries ? countries.filter : null;
  if (dayWords.length === 0) return { country, from: "" };
  const day = readCalendarDate(dayWords.join(" "));
  if (day) return { country, from: day };
  // The longest run of words that is a date (`Nov 10 2026` is three); the words left are the countries.
  for (let length = Math.min(3, dayWords.length); length > 0; length -= 1) {
    for (let start = 0; start + length <= dayWords.length; start += 1) {
      const from = readCalendarDate(dayWords.slice(start, start + length).join(" "));
      if (!from) continue;
      const rest = [...named, ...dayWords.slice(0, start), ...dayWords.slice(start + length)].join(" ");
      const parsed = parseCountryFilter(rest);
      return "error" in parsed ? { error: `${parsed.error} ${COUNTRY_FILTER_HINT}` } : { country: parsed.filter, from };
    }
  }
  // A word with a digit or a month's name was meant as a date: its error is the date's, not an unknown country's.
  const dateWords = dayWords.filter((word) => /\d/.test(word) || isMonthName(word));
  if (dateWords.length > 0 && (dateWords.length === dayWords.length || dateOptionHint(dateWords.join(" "), ""))) {
    try {
      econCalendarDay(dateWords.join(" "), now);
    } catch (error) {
      return { error: (error as Error).message };
    }
  }
  const parsed = parseCountryFilter(words.join(" "));
  return "error" in parsed ? { error: `${parsed.error} ${COUNTRY_FILTER_HINT}` } : { country: parsed.filter, from: "" };
}

/**
 * `fn ECO` run as the `econ` command: the words after it, before the first option or the literal part from
 * `literalAt` (after `--`), are read as the command bar reads `ECO US,G7 2026-11-10` and become `--country`
 * and `--from`; the high-impact releases the pane opens on unless `--impact` is given. The literal part
 * stays last, `literalStart` where it now starts. The argument's error and its hint when it is a country's.
 */
export function ecoFunctionCommand(
  rest: readonly string[],
  literalAt: number,
  now = new Date(),
): { args: string[]; literalStart: number } | { error: string; hint?: string } {
  const optionAt = rest.findIndex((arg, index) => index >= literalAt || arg.startsWith("-"));
  const positional = rest.slice(0, optionAt < 0 ? rest.length : optionAt);
  const typed = positional.length > 0 ? parseEcoArgument(positional.join(" "), now) : null;
  if (typed && "error" in typed) {
    return typed.error.endsWith(COUNTRY_FILTER_HINT)
      ? { error: typed.error.slice(0, -COUNTRY_FILTER_HINT.length).trim(), hint: COUNTRY_FILTER_HINT }
      : { error: typed.error };
  }
  const named = typed ? [...typed.country ? ["--country", typed.country] : [], ...typed.from ? ["--from", typed.from] : []] : [];
  const options = rest.slice(positional.length, Math.max(positional.length, literalAt));
  const impact = options.some((arg) => arg === "--impact" || arg.startsWith("--impact=")) ? [] : ["--impact", "high"];
  const head = ["econ", ...named, ...options, ...impact];
  return { args: [...head, ...rest.slice(Math.max(positional.length, literalAt))], literalStart: head.length };
}

function filterCountries(filter: CountryFilter): string[] {
  return filter.split(",").filter((part) => !(COUNTRY_CYCLE as readonly string[]).includes(part));
}

/** Explicit country codes in `filter` with no matching events in the loaded window. */
export function countriesWithoutEvents(filter: CountryFilter, events: ReadonlyArray<Pick<EconEvent, "country" | "event">>): string[] {
  const listed = new Set(events.flatMap((event) => [event.country, euroAreaMember(event) ?? event.country]));
  return filterCountries(filter).filter((country) => !listed.has(country));
}

const CALENDAR_COUNTRIES: ReadonlySet<string> = new Set([
  "US", "EU", ...Object.values(EURO_AREA_MEMBERS), "GB", "JP", "CN", "CA", "AU", "NZ", "CH",
  "IN", "ID", "KR", "BR", "MX", "RU", "TR", "ZA", "NO", "SE", "HK", "SG", "EG", "NG",
]);

/** Explicit country codes in `filter` not covered by the calendar feed at all. */
export function countriesNotInCalendar(filter: CountryFilter, events: ReadonlyArray<Pick<EconEvent, "country" | "event">>): string[] {
  const listed = new Set(countriesWithoutEvents(filter, events));
  return filterCountries(filter).filter((country) => listed.has(country) && !CALENDAR_COUNTRIES.has(country));
}

export function notInCalendarMessage(countries: readonly string[]): string {
  const named = countries.length > 1 ? `${countries.slice(0, -1).join(", ")} and ${countries.at(-1)}` : countries.join("");
  return `${named} ${countries.length > 1 ? "are" : "is"} not in the calendar.`;
}

export function noScheduledReleasesMessage(countries: readonly string[], listedThrough?: string | null): string {
  const named = countries.length > 1 ? `${countries.slice(0, -1).join(", ")} or ${countries.at(-1)}` : countries.join("");
  return `No scheduled releases for ${named} in this window${listedThrough ? `; releases are listed through ${listedThrough}` : ""}.`;
}

/** Window after scheduled release time during which missing high-impact prints are polled for toasts. */
export const PRINT_PENDING_MS = 20 * 60 * 1000;

/** High-impact timed events due within `PRINT_PENDING_MS` still missing an actual (excludes scheduled/all-day rows). */
export function pendingHighImpactPrints(events: readonly EconEvent[], now: number): EconEvent[] {
  return events.filter((event) => {
    if (event.impact !== "high" || event.actual || event.kind || isAllDayEvent(event)) return false;
    const releasedFor = now - event.date.getTime();
    return releasedFor >= 0 && releasedFor <= PRINT_PENDING_MS;
  });
}

/** High-impact rows that were blank in `previous` and have an actual in `next`. */
export function landedHighImpactPrints(
  previous: ReadonlyMap<string, string | null>,
  next: readonly EconEvent[],
): EconEvent[] {
  return next.filter((event) => {
    if (event.impact !== "high" || !event.actual || !previous.has(event.id)) return false;
    return !previous.get(event.id);
  });
}

function serializeEvents(events: EconEvent[]): PersistedEconEvent[] {
  return events.map((event) => ({
    ...event,
    date: event.date.toISOString(),
  }));
}

function deserializeEvents(events: PersistedEconEvent[]): EconEvent[] {
  return events
    .map((event) => ({
      ...event,
      date: new Date(event.date),
    }))
    .filter((event) => !Number.isNaN(event.date.getTime()));
}

export function getCalendarCache(options?: { allowExpired?: boolean }): EconCalendarCacheEntry | null {
  return cache.get(CACHE_KEY, options);
}

export function subscribeCalendar(listener: () => void): () => void {
  return cache.subscribe(CACHE_KEY, listener);
}

export interface EconCalendarLoadResult extends EconCalendarCacheEntry {
  /** `stale-fallback`: the copy an earlier read saved, answering because its refresh failed. */
  source?: "cache" | "network" | "stale-fallback";
  refreshError?: string;
}

export function loadCalendar(
  force = false,
  loader: () => Promise<EconEvent[]> = fetchEconCalendar,
): Promise<EconCalendarLoadResult> {
  return cache.load(CACHE_KEY, loader, { force });
}

/** The calendar from a day before today, as one read of it answered: kept a quarter of an hour, as the current calendar is. */
const storedCalendars = new Map<string, { result: EconCalendarFrom; readAt: number }>();

/**
 * The calendar from a UTC day, with the releases the stored calendar holds since then and their figures: read
 * once, then kept as long as the current calendar is before it is asked again.
 */
export async function loadCalendarFrom(
  day: string,
  loader: (day: string) => Promise<EconCalendarFrom> = fetchEconCalendarFrom,
  now = Date.now(),
): Promise<EconCalendarFrom> {
  const kept = storedCalendars.get(day);
  if (kept && now - kept.readAt < CACHE_POLICY.staleMs) return kept.result;
  const result = await loader(day);
  // A read that failed is asked again next time.
  if (result.events) storedCalendars.set(day, { result, readAt: now });
  return result;
}

const MAX_VALUE_WIDTH = 12;

export function valueColumnWidth(events: readonly EconEvent[], key: "actual" | "forecast" | "prior", base: number): number {
  let width = base;
  for (const event of events) {
    const figure = figureWithCurrency(event[key], event.currency);
    width = Math.max(width, Math.min(MAX_VALUE_WIDTH, displayWidth((key === "prior" ? priorWithPeriod({ ...event, prior: figure }) : figure) ?? "")));
  }
  return width;
}

const READABLE_NAME_CELLS = 20;

/** Drop order for narrow calendars: PRIOR drops first, then FORECAST; ACTUAL always stays. */
const ECON_FIGURE_DROP_ORDER: readonly { id: string; namesUnder: number }[] = [
  { id: "prior", namesUnder: READABLE_NAME_CELLS },
  { id: "forecast", namesUnder: 14 },
];

const PLAIN_FIGURE_WIDTH = 7;

const plainFigureCells = (column: { id: string }, actualNote: number, priorNote = 0) =>
  (column.id === "actual" ? Math.max(PLAIN_FIGURE_WIDTH, actualNote)
    : column.id === "prior" ? Math.max(PLAIN_FIGURE_WIDTH, priorNote) : PLAIN_FIGURE_WIDTH);

/**
 * The widest prior that names its period (`3.7% (Sep)`), which PRIOR keeps whole where it narrows for the names:
 * cut, it read `3.7% (…`. 0 when no prior names one.
 */
export function labelledPriorWidth(events: readonly EconEvent[]): number {
  let width = 0;
  for (const event of events) {
    const figure = figureWithCurrency(event.prior, event.currency);
    const labelled = priorWithPeriod({ ...event, prior: figure });
    if (labelled && labelled !== figure) width = Math.max(width, Math.min(MAX_VALUE_WIDTH, displayWidth(labelled)));
  }
  return width;
}

export function longestEventName(events: readonly Pick<EconEvent, "country" | "event" | "actual" | "forecast" | "prior">[], countryShown = false): number {
  let longest = 0;
  for (const event of events) longest = Math.max(longest, displayWidth(listedEventName(event, countryShown)));
  return longest;
}

/** Selects which figure columns fit alongside readable event names (`ECON_FIGURE_DROP_ORDER`). */
export function keptFigureColumns<C extends { id: string; width: number; label?: string }>(
  figures: readonly C[],
  roomFor: (kept: readonly C[]) => number,
  longestName: number,
  floor: number,
  actualNote = 0,
  priorNote = 0,
): C[] {
  const names = (cells: number) => Math.max(floor, Math.min(cells, longestName));
  const fit = (kept: readonly C[]) => (kept.length < figures.length
    ? narrowColumnsForName(kept, roomFor, names(READABLE_NAME_CELLS), (column) => plainFigureCells(column, actualNote, priorNote))
    : [...kept]);
  let kept = [...figures];
  for (const { id, namesUnder } of ECON_FIGURE_DROP_ORDER) {
    const fitted = fit(kept);
    if (roomFor(fitted) >= names(namesUnder)) return fitted;
    kept = kept.filter((column) => column.id !== id);
  }
  return fit(kept);
}

/** Trims oversized figure columns toward `PLAIN_FIGURE_WIDTH` (keeping `actualNote` whole) to avoid truncating event names. */
export function figuresBesideNames<C extends { id: string; width: number; label?: string }>(
  figures: readonly C[],
  roomFor: (kept: readonly C[]) => number,
  longestName: number,
  floor: number,
  actualNote = 0,
  priorNote = 0,
): C[] {
  return narrowColumnsForName(figures, roomFor, Math.max(floor, longestName), (column) => plainFigureCells(column, actualNote, priorNote));
}

export function actualColor(actual: string | null, forecast: string | null): string {
  const a = parseEconFigure(actual)?.value ?? null;
  const f = parseEconFigure(forecast)?.value ?? null;
  if (a === null || f === null) return colors.text;
  if (a > f) return colors.positive;
  if (a < f) return colors.negative;
  return colors.text;
}
