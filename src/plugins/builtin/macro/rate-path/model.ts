import { formatDay, formatDayTime } from "../../../../utils/day-format";
import { formatMonthYear } from "../../../../utils/datetime-format";
import { MISSING_VALUE } from "../../../../utils/format";
import type { RateMeeting, RatePathPayload } from "../../../../api-client/rates";
import type { CurveSeries } from "../../../../components/chart/curve/model";
import { parseInstant, readerZoneLabel } from "../../../../utils/utc-time";

/** A day as its date, an instant on the reader's clock, its zone named. */
const formatStamp = (value: string) => value.includes("T") ? `${formatDayTime(value)} ${readerZoneLabel(parseInstant(value))}` : formatDay(value);

/** Newest and oldest observation timestamps across priced meetings and available futures contracts. */
export function ratePathDateRange(data: Pick<RatePathPayload, "asOf" | "meetings" | "fedFunds" | "sofr">): {
  newest: string | null;
  oldest: string | null;
  mixed: boolean;
} {
  const stamps: string[] = [];
  for (const contract of [...data.fedFunds, ...data.sofr]) {
    if (contract.status !== "unavailable" && contract.asOf) stamps.push(contract.asOf);
  }
  for (const meeting of data.meetings) {
    if (meeting.impliedRate != null && meeting.asOf) stamps.push(meeting.asOf);
  }
  if (stamps.length === 0) {
    return { newest: data.asOf ?? null, oldest: data.asOf ?? null, mixed: false };
  }
  const sorted = [...stamps].sort((a, b) => a.localeCompare(b));
  const oldest = sorted[0]!;
  const newest = sorted.at(-1)!;
  const days = new Set(sorted.map((stamp) => stamp.slice(0, 10)));
  return { newest, oldest, mixed: days.size > 1 };
}

/** Notice explaining mixed observation dates across meetings/contracts; null when all share one day. */
export function ratePathMixedDatesNotice(data: Pick<RatePathPayload, "asOf" | "meetings" | "fedFunds" | "sofr">): string | null {
  const { newest, oldest, mixed } = ratePathDateRange(data);
  if (!mixed || !newest || !oldest) return null;
  const newestStamp = formatStamp(newest);
  const ordered = [...data.meetings].sort((a, b) => a.date.localeCompare(b.date));
  const laggingMeetings = ordered.filter(
    (meeting) => meeting.impliedRate != null && meeting.asOf && formatStamp(meeting.asOf) !== newestStamp,
  );
  const laggingContracts = [...data.fedFunds, ...data.sofr].filter(
    (contract) => contract.status !== "unavailable" && contract.asOf && formatStamp(contract.asOf) !== newestStamp,
  );
  if (laggingMeetings.length === 1 && laggingContracts.length === 0) {
    const meeting = laggingMeetings[0]!;
    return `Mixed estimate dates: ${formatDay(meeting.date)} meeting implied rate is as of ${formatStamp(meeting.asOf!)}; rest as of ${newestStamp}.`;
  }
  return `Mixed estimate dates: estimates span ${formatStamp(oldest)} to ${newestStamp}.`;
}

export function rateText(value: number | null): string {
  return value == null || !Number.isFinite(value) ? MISSING_VALUE : `${value.toFixed(2)}%`;
}

export function percentileText(value: number | null): string {
  return value == null || !Number.isFinite(value) ? `pctl ${MISSING_VALUE}` : `${value.toFixed(0)} pctl 1Y`;
}

/**
 * Whether the path's slope has a figure to show. A slope the server could not
 * price (no settlement both legs share) is left out of the header, not shown
 * as "--  pctl --".
 */
export function slopeShown(slope: RatePathPayload["slope"] | null | undefined): slope is RatePathPayload["slope"] & { valueBps: number } {
  return slope?.valueBps != null && Number.isFinite(slope.valueBps);
}

/**
 * Ghosts drawn on the path chart. A path priced a year ago sits in a different
 * regime and drags the axis away from the current curve, the target band and
 * the near ghosts; its context survives in the 1Y percentiles and the slope
 * readout instead.
 */
const CHART_GHOST_LABELS: ReadonlySet<string> = new Set(["1W", "1M"]);

/** Colours by role, so the target band never shares the implied path's colour. Ghosts are keyed by look-back. */
export interface RatePathPalette { path: string; ghosts: Readonly<Record<string, string>>; band: string; projection: string }

/** A meeting as the axis and the readout name it: "Oct '26", so the year never reads as a day. */
export function meetingLabel(date: string): string {
  return formatMonthYear(date, date);
}

/** 25bp moves priced by a meeting: its VS NOW change in steps, `+0.62` for most of one hike. */
export function movesPriced(meeting: RateMeeting): number | null {
  return meeting.changeBps == null || !Number.isFinite(meeting.changeBps) ? null : meeting.changeBps / 25;
}

/**
 * The 25bp moves priced at each meeting on its own, by date: the step in the
 * implied target midpoint since the meeting before, and since today's target
 * range for the next one. P(move) reads a step of 0.62 as 62% odds of a hike
 * at that meeting. Target odds combine the moves through that date. A meeting
 * immediately after an unpriced one has no step of its own.
 */
export function meetingMoves(meetings: readonly RateMeeting[]): Map<string, number | null> {
  const moves = new Map<string, number | null>();
  let previous: number | null = 0;
  for (const meeting of [...meetings].sort((a, b) => a.date.localeCompare(b.date))) {
    const priced = movesPriced(meeting);
    moves.set(meeting.date, priced == null || previous == null ? null : priced - previous);
    previous = priced;
  }
  return moves;
}

/** Moves priced, signed to two places: `+0.62`, `-1.20`. */
export function movesText(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  const text = value.toFixed(2);
  return /[1-9]/.test(text) ? `${value > 0 ? "+" : ""}${text}` : "0.00";
}

/** A meeting's odds of a move, `62% hike`; capped at 100% when more than one 25bp move is priced. */
export function moveOddsText(step: number | null): string {
  if (step == null || !Number.isFinite(step)) return MISSING_VALUE;
  const percent = Math.min(100, Math.round(Math.abs(step) * 100));
  return percent === 0 ? "0%" : `${percent}% ${step > 0 ? "hike" : "cut"}`;
}

/** A move in the implied rate, in basis points like the VS NOW column. */
export function rateChangeText(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  const text = (value * 100).toFixed(1);
  return /[1-9]/.test(text) ? `${value > 0 ? "+" : ""}${text}bp` : "0.0bp";
}

/**
 * The implied path, then what it is read against: the target range drawn as
 * one reference band, the SEP medians as points, then the look-backs. The
 * legend names them in this order and drops from the end when narrow; the
 * readout still names the look-backs. Paths are steps: the policy rate holds
 * from one meeting to the next.
 */
export function ratePathCurves(data: RatePathPayload, palette?: RatePathPalette): CurveSeries[] {
  const points = data.meetings.map((meeting) => ({
    id: meeting.date, label: meetingLabel(meeting.date), x: Date.parse(meeting.date),
    value: meeting.impliedRate, asOf: meeting.asOf,
  }));
  const series: CurveSeries[] = [{ id: "implied", label: "Implied meeting rate", role: "primary", style: "step", asOf: data.asOf, color: palette?.path, points }];
  for (const key of ["targetLower", "targetUpper"] as const) {
    const metric = data.current[key];
    if (metric.value == null) continue;
    series.push({ id: key, label: "Target range", role: "reference", asOf: metric.asOf, color: palette?.band,
      points: points.map((point) => ({ ...point, value: metric.value, asOf: metric.asOf })) });
  }
  const first = points[0]?.x, last = points.at(-1)?.x;
  const projections = data.dotPlot.points.flatMap((point) => {
    if (typeof point.year !== "number") return [];
    const x = Date.parse(`${point.year}-12-31`);
    return first != null && last != null && x >= first && x <= last
      ? [{ id: `sep-${point.year}`, label: `SEP ${point.year}`, x, value: point.rate, asOf: data.dotPlot.asOf }]
      : [];
  });
  if (projections.length) series.push({ id: "sep", label: "SEP median", role: "marker", asOf: data.dotPlot.asOf, color: palette?.projection, points: projections });
  for (const ghost of data.ghosts) {
    if (CHART_GHOST_LABELS.has(ghost.label) && ghost.points.some((point) => point.impliedRate != null)) series.push({
      id: ghost.label, label: ghost.label, role: "ghost", style: "step", asOf: ghost.asOf, color: palette?.ghosts[ghost.label],
      points: ghost.points.map((point) => ({
        id: point.date, label: meetingLabel(point.date), x: Date.parse(point.date),
        value: point.impliedRate, asOf: ghost.asOf,
      })),
    });
  }
  return series;
}

/** Unknown outcomes remain empty; a missing model never becomes a zero probability. */
export function meetingProbability(meeting: RateMeeting, target: number): number | null {
  if (meeting.impliedRate == null || meeting.probabilities.length === 0) return null;
  const outcome = meeting.probabilities.find((entry) => Math.abs(entry.targetMidpoint - target) < 1e-8);
  if (!outcome) return 0;
  return Number.isFinite(outcome.probability) && outcome.probability >= 0 && outcome.probability <= 1
    ? outcome.probability : null;
}

/** Keep very small odds distinct from zero and near-certainties distinct from 100%. */
export function probabilityText(probability: number, digits: number): string {
  const text = (probability * 100).toFixed(digits);
  const unit = 10 ** -digits;
  if (probability > 0 && Number(text) === 0) return `<${unit}%`;
  if (probability < 1 && Number(text) === 100) return `>${100 - unit}%`;
  return `${text}%`;
}

export function probabilityTargets(meetings: readonly RateMeeting[]): number[] {
  return [...new Set(meetings.flatMap((meeting) => meeting.probabilities.map((point) => point.targetMidpoint)))]
    .filter(Number.isFinite).sort((a, b) => a - b);
}
