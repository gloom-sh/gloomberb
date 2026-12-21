import type { TimeSeriesPoint } from "./types";
import type { CloudFredSeriesInfoPayload, CloudFredSeriesPayload } from "../api-client";
import { ICE_CREDIT_SERIES_IDS, ICE_HISTORY_LIMIT_NOTICE } from "./ice-credit";

function sourceDate(value: string | undefined): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : null;
}

const THREE_YEAR_RETENTION = /Starting in April 2026, this series will only include 3 years of observations\./;

/**
 * The publisher's cap on how far back an ICE credit series goes, from the
 * series' own notes, so it lapses if FRED lifts it. Null for any other series.
 */
export function fredHistoryLimitNotice(
  seriesId: string,
  info: Pick<CloudFredSeriesInfoPayload, "id" | "notes"> | null | undefined,
): string | null {
  const id = seriesId.trim().toUpperCase();
  if (!ICE_CREDIT_SERIES_IDS.has(id) || info?.id.trim().toUpperCase() !== id) return null;
  return THREE_YEAR_RETENTION.test(info.notes) ? ICE_HISTORY_LIMIT_NOTICE : null;
}

/** Source coverage is separate from query limits and calculation buffers. */
export function fredCreditCoverageNotice(
  seriesId: string,
  info: CloudFredSeriesInfoPayload | null,
  visibleStart: number | null,
  observations: CloudFredSeriesPayload["observations"] = [],
): string | null {
  const id = seriesId.trim().toUpperCase();
  if (!ICE_CREDIT_SERIES_IDS.has(id) || info?.id.trim().toUpperCase() !== id) return null;
  const start = sourceDate(info.observationStart);
  const end = sourceDate(info.observationEnd);
  if (start === null || end === null || start > end) return null;
  if (visibleStart !== null && visibleStart >= start) return null;
  const limit = fredHistoryLimitNotice(id, info);
  const retention = limit ? ` ${limit}` : "";
  // Series metadata and observations can refresh independently. An observation
  // outside the declared span disproves that span; the query's first/last row
  // cannot establish replacement source coverage either.
  const contradictory = observations.some((observation) => {
    const date = sourceDate(observation.date);
    return date !== null && observation.value !== null && Number.isFinite(observation.value)
      && (date < start || date > end);
  });
  if (contradictory) {
    return `FRED coverage metadata does not match the returned observations; exact coverage dates are unavailable.${retention}`;
  }
  return `FRED coverage: ${info.observationStart} to ${info.observationEnd}. Earlier dates are unavailable from this source.${retention}`;
}

export interface FredObservationLike {
  date: string;
  value: string | number | null;
  realtime_start?: string;
  realtimeStart?: string;
  /** The day the value was released, which Gloom Cloud sets on a series' newest observation. */
  releasedOn?: string;
  /** The day the value as served became available: its release, or its latest revision. */
  availableOn?: string | null;
}

export interface FredExtractionOptions {
  timestampMode?: "available-at" | "period-end";
  providerId?: string;
}

function parsedDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** Converts FRED observations or vintage observations without coupling to a network client. */
export function extractFredSeries(
  observations: readonly FredObservationLike[],
  options: FredExtractionOptions = {},
): TimeSeriesPoint[] {
  const points: TimeSeriesPoint[] = [];
  for (const observation of observations) {
    const observedAt = parsedDate(observation.date);
    const numericValue = typeof observation.value === "number"
      ? observation.value
      : typeof observation.value === "string" && observation.value.trim() !== ""
        ? Number(observation.value)
        : Number.NaN;
    if (!observedAt || !Number.isFinite(numericValue)) continue;
    const availableAt = parsedDate(observation.realtime_start ?? observation.realtimeStart);
    // One observation's release is not a vintage: the series stays drawn by period, and the line says when it was released.
    const releasedOn = parsedDate(observation.releasedOn)?.toISOString().slice(0, 10);
    // The revision a value was last served in is not when its period was first known: it dates the value and places nothing.
    const availableOn = parsedDate(observation.availableOn)?.toISOString().slice(0, 10);
    points.push({
      date: options.timestampMode !== "period-end" && availableAt ? availableAt : observedAt,
      observedAt,
      availableAt: availableAt ?? undefined,
      ...(releasedOn ? { releasedOn } : {}),
      ...(availableOn ? { availableOn } : {}),
      value: numericValue,
      periodLabel: observation.date,
      provenance: {
        providerId: options.providerId ?? "fred",
        quality: "reported",
      },
    });
  }
  return points.sort((left, right) => left.date.getTime() - right.date.getTime());
}

/** Whether any observation says when its value became available: a vintage date, or the day its served version came out. */
export function hasAvailabilityDates(points: readonly Pick<TimeSeriesPoint, "availableAt" | "availableOn">[]): boolean {
  return points.some((point) => point.availableAt !== undefined || point.availableOn !== undefined);
}

const FIGURE_DECIMALS_MAX = 4;

/** The decimals a figure is written in, up to four: 5723.7547 has four, 4.1 one, 159209 none. */
function writtenDecimals(value: number): number {
  for (let digits = 0; digits < FIGURE_DECIMALS_MAX; digits += 1) {
    const scaled = Math.abs(value) * 10 ** digits;
    if (Math.abs(scaled - Math.round(scaled)) <= 1e-9 * Math.max(1, scaled)) return digits;
  }
  return FIGURE_DECIMALS_MAX;
}

/**
 * The decimals an economic series' figures print at: the most its publisher writes, and no more than a
 * figure the size of its latest needs: two from a thousand, three from a hundred, four below. Deposits of
 * 5723.7547 billion read 5,723.75, a CPI of 337.196 keeps its three, an unemployment rate of 4.1 its one,
 * and a payroll count of 159209 none. One count for the whole series, read from its latest figure as a
 * price's is, so a value does not change width as the cursor moves.
 */
export function economicFigureDecimals(points: readonly Pick<TimeSeriesPoint, "value">[]): number {
  let written = 0;
  let latest = 0;
  for (const { value } of points) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    latest = Math.abs(value);
    if (written < FIGURE_DECIMALS_MAX) written = Math.max(written, writtenDecimals(value));
  }
  return Math.min(written, latest >= 1_000 ? 2 : latest >= 100 ? 3 : FIGURE_DECIMALS_MAX);
}
