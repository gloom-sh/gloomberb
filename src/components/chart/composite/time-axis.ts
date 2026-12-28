import type { CompositeViewportRange } from "./interactions";
import { projectCompositeTimestamp } from "./time-scale";
import type { CompositeChartScene } from "./types";
import { getLanguage } from "../../../i18n";
import { formatShortDate } from "../../../utils/datetime-format";
import { clipToDisplayWidth, displayWidth } from "../../../utils/format";
import { clamp } from "../../../utils/math";
import { timeZoneLabel, zonedWallClockMs, zonedWallClockToUtcMs } from "../../../utils/zoned-date-time";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const MONTH_MS = 30.4375 * DAY_MS;
const YEAR_MS = 365.25 * DAY_MS;
const MONDAY_ANCHOR_MS = Date.UTC(1970, 0, 5);

type CompositeTimeAxisUnit =
  | "millisecond"
  | "second"
  | "minute"
  | "hour"
  | "day"
  | "week"
  | "month"
  | "year";

interface CompositeTimeAxisInterval {
  unit: CompositeTimeAxisUnit;
  step: number;
  approximateMs: number;
}

interface CompositeTimeAxisSample {
  timestamp: number;
  ratio: number;
}

interface CompositeTimeAxisCandidate extends CompositeTimeAxisSample {
  boundary: boolean;
}

interface CompositeTimeAxisTick extends CompositeTimeAxisSample {
  label: string;
  start: number;
  end: number;
}

export interface CompositeTimeAxisLayout {
  text: string;
  ticks: CompositeTimeAxisTick[];
}

/**
 * The clock the axis reads: wall-clock readings are timestamps whose UTC
 * fields show the local date and time, so calendar steps and labels work the
 * same in any zone.
 */
interface AxisClock {
  wall(timestamp: number): number;
  instant(wall: number): number;
  /** The zone's short name at an instant ("CET" in winter, "CEST" in summer). */
  label(instant: number): string;
}

const UTC_CLOCK: AxisClock = { wall: (timestamp) => timestamp, instant: (wall) => wall, label: () => "UTC" };
const axisClocks = new Map<string, AxisClock>();

function axisClock(timeZone: string | undefined): AxisClock {
  if (!timeZone || timeZone === "UTC") return UTC_CLOCK;
  let clock = axisClocks.get(timeZone);
  if (!clock) {
    try {
      zonedWallClockMs(0, timeZone);
    } catch {
      return UTC_CLOCK;
    }
    clock = {
      wall: (timestamp) => zonedWallClockMs(timestamp, timeZone),
      instant: (wall) => {
        const date = new Date(wall);
        return zonedWallClockToUtcMs(timeZone, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(),
          date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds());
      },
      label: (instant) => timeZoneLabel(timeZone, instant),
    };
    axisClocks.set(timeZone, clock);
  }
  return clock;
}

const TIME_AXIS_INTERVALS: readonly CompositeTimeAxisInterval[] = [
  { unit: "millisecond", step: 1, approximateMs: 1 },
  { unit: "millisecond", step: 5, approximateMs: 5 },
  { unit: "millisecond", step: 10, approximateMs: 10 },
  { unit: "millisecond", step: 50, approximateMs: 50 },
  { unit: "millisecond", step: 100, approximateMs: 100 },
  { unit: "millisecond", step: 250, approximateMs: 250 },
  { unit: "millisecond", step: 500, approximateMs: 500 },
  { unit: "second", step: 1, approximateMs: SECOND_MS },
  { unit: "second", step: 5, approximateMs: 5 * SECOND_MS },
  { unit: "second", step: 15, approximateMs: 15 * SECOND_MS },
  { unit: "second", step: 30, approximateMs: 30 * SECOND_MS },
  { unit: "minute", step: 1, approximateMs: MINUTE_MS },
  { unit: "minute", step: 5, approximateMs: 5 * MINUTE_MS },
  { unit: "minute", step: 15, approximateMs: 15 * MINUTE_MS },
  { unit: "minute", step: 30, approximateMs: 30 * MINUTE_MS },
  { unit: "hour", step: 1, approximateMs: HOUR_MS },
  { unit: "hour", step: 2, approximateMs: 2 * HOUR_MS },
  { unit: "hour", step: 4, approximateMs: 4 * HOUR_MS },
  { unit: "hour", step: 6, approximateMs: 6 * HOUR_MS },
  { unit: "hour", step: 12, approximateMs: 12 * HOUR_MS },
  { unit: "day", step: 1, approximateMs: DAY_MS },
  { unit: "day", step: 2, approximateMs: 2 * DAY_MS },
  { unit: "week", step: 1, approximateMs: WEEK_MS },
  { unit: "week", step: 2, approximateMs: 2 * WEEK_MS },
  { unit: "month", step: 1, approximateMs: MONTH_MS },
  { unit: "month", step: 2, approximateMs: 2 * MONTH_MS },
  { unit: "month", step: 3, approximateMs: 3 * MONTH_MS },
  { unit: "month", step: 6, approximateMs: 6 * MONTH_MS },
  { unit: "year", step: 1, approximateMs: YEAR_MS },
  { unit: "year", step: 2, approximateMs: 2 * YEAR_MS },
  { unit: "year", step: 5, approximateMs: 5 * YEAR_MS },
  { unit: "year", step: 10, approximateMs: 10 * YEAR_MS },
  { unit: "year", step: 20, approximateMs: 20 * YEAR_MS },
  { unit: "year", step: 50, approximateMs: 50 * YEAR_MS },
] as const;

function validTimestamp(value: number): boolean {
  return Number.isFinite(value);
}

function axisLabelWidth(interval: CompositeTimeAxisInterval, startTime: number, endTime: number, clock: AxisClock): number {
  const start = new Date(clock.wall(startTime));
  const end = new Date(clock.wall(endTime));
  const spansDays = start.getUTCFullYear() !== end.getUTCFullYear()
    || start.getUTCMonth() !== end.getUTCMonth()
    || start.getUTCDate() !== end.getUTCDate();
  const spansYears = start.getUTCFullYear() !== end.getUTCFullYear();

  switch (interval.unit) {
    case "millisecond":
      return spansDays ? 20 : 12;
    case "second":
      return spansDays ? 16 : 8;
    case "minute":
    case "hour":
      return spansDays ? 13 : 5;
    case "day":
    case "week":
      return spansYears ? 11 : 6;
    case "month":
      return 8;
    case "year":
      return 4;
  }
}

function resolveTimeAxisInterval(
  startTime: number,
  endTime: number,
  width: number,
  clock: AxisClock,
): CompositeTimeAxisInterval {
  const span = Math.max(endTime - startTime, 1);
  for (const interval of TIME_AXIS_INTERVALS) {
    const labelWidth = axisLabelWidth(interval, startTime, endTime, clock);
    const maximumLabels = Math.max(2, Math.floor(width / (labelWidth + 2)));
    const estimatedLabels = Math.floor(span / interval.approximateMs) + 1;
    if (estimatedLabels <= maximumLabels) return interval;
  }
  return TIME_AXIS_INTERVALS.at(-1)!;
}

function nextFixedBoundary(
  startTime: number,
  intervalMs: number,
  anchorTime = 0,
): number {
  const steps = Math.floor((startTime - anchorTime) / intervalMs) + 1;
  return anchorTime + steps * intervalMs;
}

function nextMonthBoundary(startTime: number, step: number): number {
  const start = new Date(startTime);
  const monthIndex = start.getUTCFullYear() * 12 + start.getUTCMonth();
  let alignedIndex = Math.floor(monthIndex / step) * step;
  let boundary = Date.UTC(
    Math.floor(alignedIndex / 12),
    alignedIndex % 12,
    1,
  );
  if (boundary <= startTime) {
    alignedIndex += step;
    boundary = Date.UTC(
      Math.floor(alignedIndex / 12),
      alignedIndex % 12,
      1,
    );
  }
  return boundary;
}

function nextYearBoundary(startTime: number, step: number): number {
  const startYear = new Date(startTime).getUTCFullYear();
  let year = Math.floor(startYear / step) * step;
  let boundary = Date.UTC(year, 0, 1);
  if (boundary <= startTime) {
    year += step;
    boundary = Date.UTC(year, 0, 1);
  }
  return boundary;
}

/** Calendar steps between two instants, taken on the axis clock. */
function calendarBoundaries(
  startTime: number,
  endTime: number,
  interval: CompositeTimeAxisInterval,
  clock: AxisClock,
): number[] {
  const instants: number[] = [];
  for (const wall of wallBoundaries(clock.wall(startTime), clock.wall(endTime), interval)) {
    const instant = clock.instant(wall);
    // A wall time skipped or repeated by a clock change lands on a neighbour.
    if (instant > startTime && instant < endTime && instant > (instants.at(-1) ?? Number.NEGATIVE_INFINITY)) {
      instants.push(instant);
    }
  }
  return instants;
}

function wallBoundaries(
  startTime: number,
  endTime: number,
  interval: CompositeTimeAxisInterval,
): number[] {
  let boundary: number;
  let advance: (timestamp: number) => number;

  switch (interval.unit) {
    case "millisecond":
      boundary = nextFixedBoundary(startTime, interval.step);
      advance = (timestamp) => timestamp + interval.step;
      break;
    case "second":
      boundary = nextFixedBoundary(startTime, interval.step * SECOND_MS);
      advance = (timestamp) => timestamp + interval.step * SECOND_MS;
      break;
    case "minute":
      boundary = nextFixedBoundary(startTime, interval.step * MINUTE_MS);
      advance = (timestamp) => timestamp + interval.step * MINUTE_MS;
      break;
    case "hour":
      boundary = nextFixedBoundary(startTime, interval.step * HOUR_MS);
      advance = (timestamp) => timestamp + interval.step * HOUR_MS;
      break;
    case "day":
      boundary = nextFixedBoundary(startTime, interval.step * DAY_MS);
      advance = (timestamp) => timestamp + interval.step * DAY_MS;
      break;
    case "week":
      boundary = nextFixedBoundary(
        startTime,
        interval.step * WEEK_MS,
        MONDAY_ANCHOR_MS,
      );
      advance = (timestamp) => timestamp + interval.step * WEEK_MS;
      break;
    case "month":
      boundary = nextMonthBoundary(startTime, interval.step);
      advance = (timestamp) => {
        const date = new Date(timestamp);
        return Date.UTC(
          date.getUTCFullYear(),
          date.getUTCMonth() + interval.step,
          1,
        );
      };
      break;
    case "year":
      boundary = nextYearBoundary(startTime, interval.step);
      advance = (timestamp) => (
        Date.UTC(new Date(timestamp).getUTCFullYear() + interval.step, 0, 1)
      );
      break;
  }

  const boundaries: number[] = [];
  while (boundary < endTime && boundaries.length < 1_000) {
    boundaries.push(boundary);
    const next = advance(boundary);
    if (!validTimestamp(next) || next <= boundary) break;
    boundary = next;
  }
  return boundaries;
}

function intervalBucketKey(
  instant: number,
  interval: CompositeTimeAxisInterval,
  clock: AxisClock,
): number {
  const timestamp = clock.wall(instant);
  switch (interval.unit) {
    case "millisecond":
      return Math.floor(timestamp / interval.step);
    case "second":
      return Math.floor(timestamp / (interval.step * SECOND_MS));
    case "minute":
      return Math.floor(timestamp / (interval.step * MINUTE_MS));
    case "hour":
      return Math.floor(timestamp / (interval.step * HOUR_MS));
    case "day":
      return Math.floor(timestamp / (interval.step * DAY_MS));
    case "week":
      return Math.floor((timestamp - MONDAY_ANCHOR_MS) / (interval.step * WEEK_MS));
    case "month": {
      const date = new Date(timestamp);
      const monthIndex = date.getUTCFullYear() * 12 + date.getUTCMonth();
      return Math.floor(monthIndex / interval.step);
    }
    case "year":
      return Math.floor(new Date(timestamp).getUTCFullYear() / interval.step);
  }
}

function lowerBoundSample(samples: readonly CompositeTimeAxisSample[], timestamp: number): number {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (samples[middle]!.timestamp < timestamp) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** The newest date the scene plots at or before its end, if any. */
function latestSceneDate(scene: CompositeChartScene): number | undefined {
  let latest: number | undefined;
  for (const date of scene.dates) {
    const time = date.getTime();
    if (validTimestamp(time) && time <= scene.endTime && (latest === undefined || time > latest)) latest = time;
  }
  return latest;
}

function normalizeMarketSamples(scene: CompositeChartScene): CompositeTimeAxisSample[] {
  const samples: CompositeTimeAxisSample[] = [];
  // A scene's dates come in time order, their ratios rising with them.
  let ordered = true;
  scene.dates.forEach((date, index) => {
    const timestamp = date.getTime();
    const ratio = scene.dateRatios[index];
    if (!validTimestamp(timestamp) || typeof ratio !== "number" || !Number.isFinite(ratio)) return;
    const sample = { timestamp, ratio: clamp(ratio, 0, 1) };
    const previous = samples[samples.length - 1];
    if (previous && (previous.timestamp > timestamp || (previous.timestamp === timestamp && previous.ratio > sample.ratio))) {
      ordered = false;
    }
    samples.push(sample);
  });
  if (!ordered) samples.sort((left, right) => left.timestamp - right.timestamp || left.ratio - right.ratio);

  return samples.filter((sample, index) => (
    index === 0
    || sample.timestamp !== samples[index - 1]!.timestamp
    || sample.ratio !== samples[index - 1]!.ratio
  ));
}

function sameWallDay(left: number, right: number): boolean {
  const leftDate = new Date(left);
  const rightDate = new Date(right);
  return leftDate.getUTCFullYear() === rightDate.getUTCFullYear()
    && leftDate.getUTCMonth() === rightDate.getUTCMonth()
    && leftDate.getUTCDate() === rightDate.getUTCDate();
}

function sameWallMonth(left: number, right: number): boolean {
  const leftDate = new Date(left);
  const rightDate = new Date(right);
  return leftDate.getUTCFullYear() === rightDate.getUTCFullYear()
    && leftDate.getUTCMonth() === rightDate.getUTCMonth();
}

function clockLabel(timestamp: number, unit: CompositeTimeAxisUnit): string {
  const date = new Date(timestamp);
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");
  const milliseconds = String(date.getUTCMilliseconds()).padStart(3, "0");
  if (unit === "millisecond") return `${hours}:${minutes}:${seconds}.${milliseconds}`;
  if (unit === "second") return `${hours}:${minutes}:${seconds}`;
  return `${hours}:${minutes}`;
}

function calendarLabel(timestamp: number, includeYear: boolean): string {
  const date = new Date(timestamp);
  if (getLanguage() === "zh-CN" || getLanguage() === "zh-TW") {
    return formatShortDate(date, { year: includeYear ? "numeric" : false, utc: true });
  }
  // Day-first, as every date outside the chart is written: "9 Nov 2026".
  const base = `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
  return includeYear ? `${base} ${date.getUTCFullYear()}` : base;
}

function formatBoundaryLabel(
  instant: number,
  counterpartInstant: number,
  interval: CompositeTimeAxisInterval,
  axis: AxisClock,
  includeTimeZone = true,
  includeBoundaryYear = true,
): string {
  const timestamp = axis.wall(instant);
  const counterpart = axis.wall(counterpartInstant);
  const date = new Date(timestamp);
  switch (interval.unit) {
    case "millisecond":
    case "second":
    case "minute":
    case "hour": {
      const clock = clockLabel(timestamp, interval.unit);
      const suffix = includeTimeZone ? ` ${axis.label(instant)}` : "";
      if (sameWallDay(timestamp, counterpart)) return `${clock}${suffix}`;
      const includeYear = includeBoundaryYear
        && date.getUTCFullYear() !== new Date(counterpart).getUTCFullYear();
      return `${calendarLabel(timestamp, includeYear)} ${clock}${suffix}`;
    }
    case "day":
    case "week":
      return calendarLabel(timestamp, includeBoundaryYear);
    case "month":
      return calendarLabel(timestamp, includeBoundaryYear);
    case "year":
      return `${date.getUTCFullYear()}`;
  }
}

function formatInteriorLabel(
  instant: number,
  previousInstant: number,
  interval: CompositeTimeAxisInterval,
  axis: AxisClock,
): string {
  const timestamp = axis.wall(instant);
  const previousTimestamp = axis.wall(previousInstant);
  const date = new Date(timestamp);
  const previous = new Date(previousTimestamp);
  switch (interval.unit) {
    case "millisecond":
    case "second":
    case "minute":
    case "hour": {
      const clock = clockLabel(timestamp, interval.unit);
      if (sameWallDay(timestamp, previousTimestamp)) return clock;
      return `${calendarLabel(
        timestamp,
        date.getUTCFullYear() !== previous.getUTCFullYear(),
      )} ${clock}`;
    }
    case "day":
    case "week":
      if (sameWallMonth(timestamp, previousTimestamp)) return `${date.getUTCDate()}`;
      return calendarLabel(
        timestamp,
        date.getUTCFullYear() !== previous.getUTCFullYear(),
      );
    case "month":
      if (getLanguage() === "zh-CN" || getLanguage() === "zh-TW") return date.toISOString().slice(0, 7);
      return date.getUTCFullYear() === previous.getUTCFullYear()
        ? MONTHS[date.getUTCMonth()]!
        : `${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
    case "year":
      return `${date.getUTCFullYear()}`;
  }
}

function resolveLabelStart(center: number, label: string, width: number): number {
  return clamp(
    Math.round(center - displayWidth(label) / 2),
    0,
    Math.max(width - displayWidth(label), 0),
  );
}

function writeLabel(axis: string[], start: number, label: string): void {
  // The axis is indexed by terminal cells. A wide date character occupies two.
  let column = start;
  for (const char of label) {
    const width = displayWidth(char);
    if (column + width > axis.length) break;
    axis[column] = char;
    if (width === 2) axis[column + 1] = "";
    column += width;
  }
}

function addCandidate(
  candidates: CompositeTimeAxisCandidate[],
  candidate: CompositeTimeAxisCandidate,
): void {
  const duplicate = candidates.some((existing) => (
    Math.abs(existing.ratio - candidate.ratio) < 1e-9
    || existing.timestamp === candidate.timestamp
  ));
  if (!duplicate) candidates.push(candidate);
}

/**
 * Blank cells a regular tick keeps from the start and end labels: half the
 * room between two ticks, from 3 to 5 cells. Those two are the longest labels
 * on the axis (a date with its year), and a tick closer than that reads as a
 * part of one ("Oct  Oct 29 2026") instead of a mark of its own.
 */
function endpointLabelGap(interval: CompositeTimeAxisInterval, span: number, axisWidth: number): number {
  const tickRoom = (axisWidth * interval.approximateMs) / span;
  return clamp(Math.round(tickRoom / 2), 3, 5);
}

function layoutTimeAxis({
  startTime,
  endTime,
  width,
  samples,
  timeRatio,
  timeZone,
  lastObservation,
}: {
  startTime: number;
  endTime: number;
  width: number;
  /**
   * The newest observation in view. A window that runs to the end of its last
   * day (CMP to 29 Nov: 23:59:59) ends past it; the end label sits under it
   * when both are the same period, as the day the chart ends on.
   */
  lastObservation?: number;
  /** IANA zone the labels read in; UTC when absent. */
  timeZone?: string;
  samples?: readonly CompositeTimeAxisSample[];
  /**
   * Where a timestamp lands across the plot. Defaults to the viewport filling
   * the full width; a scene passes its own scale so labels follow the reserved
   * right offset instead of stretching the viewport to the edge.
   */
  timeRatio?: (timestamp: number) => number;
}): CompositeTimeAxisLayout {
  const axisWidth = Math.max(1, Math.floor(width));
  const axis = Array(axisWidth).fill(" ");
  if (!validTimestamp(startTime) || !validTimestamp(endTime) || endTime < startTime) {
    return { text: axis.join(""), ticks: [] };
  }

  const clock = axisClock(timeZone);
  const interval = resolveTimeAxisInterval(startTime, endTime, axisWidth, clock);
  const span = Math.max(endTime - startTime, 1);
  const ratioAt = (timestamp: number) => {
    const projected = timeRatio?.(timestamp);
    const ratio = projected !== undefined && Number.isFinite(projected)
      ? projected
      : (timestamp - startTime) / span;
    return clamp(ratio, 0, 1);
  };
  const marketSamples = samples?.length ? [...samples] : null;
  const firstTimestamp = startTime;
  const lastTimestamp = endTime;
  const candidates: CompositeTimeAxisCandidate[] = [{
    timestamp: firstTimestamp,
    ratio: 0,
    boundary: true,
  }];
  const firstBucket = intervalBucketKey(firstTimestamp, interval, clock);
  // A date axis's end label names the day the chart ends on, so a boundary on that day would say it twice
  // ("28 29 29 Nov 2026"), and the label goes under the day's observation, not past it where the window ends.
  const dateLabels = interval.unit === "day" || interval.unit === "week" || interval.unit === "month" || interval.unit === "year";
  const dayOf = (instant: number) => Math.floor(clock.wall(instant) / DAY_MS);
  const endDay = dateLabels ? dayOf(lastTimestamp) : null;
  const onEndDay = (instant: number) => endDay !== null && dayOf(instant) === endDay;
  const anchored = lastObservation !== undefined && validTimestamp(lastObservation)
    && lastObservation >= startTime && lastObservation <= endTime && onEndDay(lastObservation);
  const endRatio = ratioAt(anchored ? lastObservation : endTime);

  for (const boundary of calendarBoundaries(startTime, endTime, interval, clock)) {
    if (marketSamples) {
      const sample = marketSamples[lowerBoundSample(marketSamples, boundary)];
      if (
        sample
        && intervalBucketKey(sample.timestamp, interval, clock) !== firstBucket
        && !onEndDay(sample.timestamp)
        && sample.timestamp < lastTimestamp
        && sample.ratio < 1
      ) {
        addCandidate(candidates, { ...sample, boundary: false });
      }
      continue;
    }
    const bucket = intervalBucketKey(boundary, interval, clock);
    if (bucket === firstBucket || onEndDay(boundary)) continue;
    addCandidate(candidates, {
      timestamp: boundary,
      ratio: ratioAt(boundary),
      boundary: false,
    });
  }

  addCandidate(candidates, {
    timestamp: lastTimestamp,
    ratio: endRatio,
    boundary: true,
  });
  candidates.sort((left, right) => left.ratio - right.ratio || left.timestamp - right.timestamp);

  if (candidates.length === 1 || firstTimestamp === lastTimestamp) {
    const label = formatBoundaryLabel(firstTimestamp, lastTimestamp, interval, clock);
    const visibleLabel = clipToDisplayWidth(label, axisWidth);
    const start = Math.max(Math.floor((axisWidth - displayWidth(visibleLabel)) / 2), 0);
    writeLabel(axis, start, visibleLabel);
    return {
      text: axis.join(""),
      ticks: [{
        timestamp: firstTimestamp,
        ratio: 0.5,
        label: visibleLabel,
        start,
        end: start + displayWidth(visibleLabel) - 1,
      }],
    };
  }

  let startLabel = formatBoundaryLabel(firstTimestamp, lastTimestamp, interval, clock);
  let endLabel = formatBoundaryLabel(lastTimestamp, firstTimestamp, interval, clock);
  const endpointsFit = () => displayWidth(startLabel) + displayWidth(endLabel) + 1 <= axisWidth;
  if (!endpointsFit()) {
    startLabel = formatBoundaryLabel(firstTimestamp, lastTimestamp, interval, clock, false);
    endLabel = formatBoundaryLabel(lastTimestamp, firstTimestamp, interval, clock, false);
  }
  if (!endpointsFit()) {
    // A standalone same-year chart still needs its year. Shorten the right
    // endpoint first instead of dropping that context from both boundaries.
    if (new Date(clock.wall(firstTimestamp)).getUTCFullYear() === new Date(clock.wall(lastTimestamp)).getUTCFullYear()) {
      endLabel = formatBoundaryLabel(lastTimestamp, firstTimestamp, interval, clock, false, false);
    }
  }
  if (!endpointsFit()) {
    startLabel = formatBoundaryLabel(firstTimestamp, lastTimestamp, interval, clock, false, false);
    endLabel = formatBoundaryLabel(lastTimestamp, firstTimestamp, interval, clock, false, false);
  }
  if (!endpointsFit()) {
    const visibleLabel = clipToDisplayWidth(startLabel, axisWidth);
    writeLabel(axis, 0, visibleLabel);
    return {
      text: axis.join(""),
      ticks: [{
        timestamp: firstTimestamp,
        ratio: 0,
        label: visibleLabel,
        start: 0,
        end: displayWidth(visibleLabel) - 1,
      }],
    };
  }

  const minimumGap = interval.unit === "month" || interval.unit === "year" ? 2 : 1;
  const endpointGap = endpointLabelGap(interval, span, axisWidth);
  const at = (ratio: number) => ratio * Math.max(axisWidth - 1, 0);
  const startWidth = displayWidth(startLabel);
  const endStartFor = (label: string) => Math.max(
    startWidth + 1,
    Math.min(
      // The endpoint sits under the last observation; with no reserved offset
      // that is the right edge.
      axisWidth - displayWidth(label) - (axisWidth > startWidth + displayWidth(label) + 2 ? 1 : 0),
      resolveLabelStart(at(endRatio), label, axisWidth),
    ),
  );
  const interiors = candidates.filter((entry) => !entry.boundary);
  // A year axis's start label is a bare year too (`2021` for a chart from
  // November 2021), so the first year tick it pushed out read as a year
  // missing: `2021 2023 2024` (review, 12 Nov 2026). There the start label
  // gives way to that tick instead. A month or day axis's start label is a
  // whole date, which reads as the span's start, and keeps its place.
  let showStart = true;
  // The end label is a bare year as well, drawn at the span's end and not where its year begins: `2024 2025      2026`
  // read as a year twice as long. With ticks of its own to read by, the axis keeps to those, evenly spaced.
  const showEnd = interval.unit !== "year" || interiors.length < 2;
  if (interval.unit === "year") {
    const firstTick = interiors.find((entry) => !showEnd || formatInteriorLabel(entry.timestamp, firstTimestamp, interval, clock) !== endLabel);
    if (firstTick) {
      const label = formatInteriorLabel(firstTick.timestamp, firstTimestamp, interval, clock);
      showStart = resolveLabelStart(at(firstTick.ratio), label, axisWidth) > startWidth - 1 + endpointGap;
    }
  }

  // The first year's label, pushed in from the edge, would cost the axis the year after it (`2022 2024 2025`).
  if (!showStart && !showEnd && interiors.length > 2) {
    const [first, second] = interiors.map((entry) => ({ centre: at(entry.ratio), width: displayWidth(formatInteriorLabel(entry.timestamp, firstTimestamp, interval, clock)) }));
    if (first!.centre < first!.width / 2 && second!.centre - second!.width / 2 <= first!.width + minimumGap) interiors.shift();
  }

  const placed: CompositeTimeAxisTick[] = [];
  if (showStart) {
    writeLabel(axis, 0, startLabel);
    placed.push({
      timestamp: firstTimestamp,
      ratio: 0,
      label: startLabel,
      start: 0,
      end: startWidth - 1,
    });
  }

  const endStart = endStartFor(endLabel);
  let previousTimestamp = firstTimestamp;
  let previousEnd = showStart ? startWidth - 1 : -1;
  // The first tick follows the start label, the rest follow a tick.
  let previousGap = showStart ? endpointGap : 0;
  for (const candidate of interiors) {
    const label = showStart || placed.length > 0
      ? formatInteriorLabel(candidate.timestamp, previousTimestamp, interval, clock)
      // With no start label, the first tick says the year.
      : formatInteriorLabel(candidate.timestamp, Date.UTC(1900, 0, 1), interval, clock);
    // A year boundary inside the final year would repeat the right endpoint's year.
    if (showEnd && label === endLabel) continue;
    const start = resolveLabelStart(at(candidate.ratio), label, axisWidth);
    const end = start + displayWidth(label) - 1;
    if (start <= previousEnd + previousGap) continue;
    if (showEnd && end >= endStart - endpointGap) continue;
    writeLabel(axis, start, label);
    placed.push({
      timestamp: candidate.timestamp,
      ratio: candidate.ratio,
      label,
      start,
      end,
    });
    previousTimestamp = candidate.timestamp;
    previousEnd = end;
    previousGap = minimumGap;
  }

  if (showEnd) {
    writeLabel(axis, endStart, endLabel);
    placed.push({
      timestamp: lastTimestamp,
      ratio: endRatio,
      label: endLabel,
      start: endStart,
      end: endStart + displayWidth(endLabel) - 1,
    });
  }

  return {
    text: axis.join(""),
    ticks: placed,
  };
}

export function buildCompositeTimeAxisLayout(
  scene: CompositeChartScene,
  width: number,
): CompositeTimeAxisLayout {
  return layoutTimeAxis({
    startTime: scene.startTime,
    endTime: scene.endTime,
    width,
    samples: scene.timeScale.kind === "market"
      ? normalizeMarketSamples(scene)
      : undefined,
    timeRatio: (timestamp) => projectCompositeTimestamp(scene.timeScale, timestamp)?.ratio ?? Number.NaN,
    timeZone: scene.timeZone,
    lastObservation: latestSceneDate(scene),
  });
}

export function buildCompositeViewportTimeAxisLayout(
  viewport: CompositeViewportRange,
  width: number,
): CompositeTimeAxisLayout {
  return layoutTimeAxis({
    startTime: viewport.start.getTime(),
    endTime: viewport.end.getTime(),
    width,
  });
}
