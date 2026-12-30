import { WEB_CELL_HEIGHT, WEB_CELL_WIDTH } from "../../../theme/font-scale";

/** Where a dragging pointer is on the screen, in cells. */
interface PointerPlace {
  x: number;
  y: number;
  /** It has stopped: later frames have it here too, until it moves again. */
  still: boolean;
}

/** The pointer of one drag, for what is drawn under it frame by frame. */
export interface DragPointer {
  /** Where the system draws the pointer when the frame that began at `frameTime` shows. */
  at(frameTime: number): PointerPlace;
}

interface PointerReport {
  t: number;
  /** When the first of the reports it stands for came. */
  since: number;
  x: number;
  y: number;
}

/** A press or move, as the browser or React hands it over. */
interface PointerInput {
  clientX: number;
  clientY: number;
  timeStamp: number;
  getCoalescedEvents?(): PointerInput[];
}

/** A report's place on one axis from the newest one's: `t` is at most 0. */
interface Offset {
  t: number;
  d: number;
}

/** How far back the pointer's speed and its change are read, ms, with at least this many reports. */
const CURVE_WINDOW_MS = 48;
const CURVE_MIN_REPORTS = 5;
/** Fewer reports than that (a pointer reported 60 times a second): the speed alone, over less time. */
const LINE_WINDOW_MS = 24;
/** Of the speed's change, how much is carried forward: all of it follows a turn closer and shakes more. */
const CURVE_SHARE = 0.5;
/** Never drawn further ahead than this, ms. */
const MAX_AHEAD_MS = 30;
/**
 * Reports held up somewhere arrive together, stamped alike: many px in no time, which reads as any speed
 * at all. Those this close, ms, count as one, no speed is read over less than the second, and none
 * carries the pointer further than this many times its average would.
 */
const MIN_SPACING_MS = 4;
const MIN_SPEED_SPAN_MS = 12;
const MAX_SPEED_GAIN = 2;
/** With no report for this long, ms, the pointer is slowing to a stop, and in twice the time it has stopped. */
const QUIET_MS = 14;
const QUIET_FEW_REPORTS_MS = 20;
/**
 * The system draws its pointer later than it reports it, but sooner than a page's frame shows: by this
 * share of a frame. Read off the screen in Chrome and WebKit, at 60 and 120 Hz.
 */
const FRAME_LEAD = 0.6;
/**
 * Report times that are off by this share of the time between two still give a speed. By the second they
 * give none (a shared screen, a host that stamps on arrival), and the last report is the better guess.
 */
const EVEN_SHARE = 0.2;
const UNEVEN_SHARE = 0.4;
/** Slower than this, px per ms, whole pixels say little about when a report was due. */
const MIN_TIMED_SPEED = 0.3;

/** The display's frame interval, ms: the middle one of the last few, kept from one drag to the next. */
const intervals: number[] = [];
let frameInterval = 1_000 / 60;

function noteFrameInterval(interval: number): void {
  if (interval < 3 || interval > 40) return;
  intervals.push(interval);
  if (intervals.length > 9) intervals.shift();
  frameInterval = [...intervals].sort((a, b) => a - b)[intervals.length >> 1]!;
}

/** How far off the report times lately were, as a share of the time between two. Kept like the interval. */
let unevenness = 0;

/** Each report against the straight way between the ones around it: where it is on that says when it was due. */
function noteUnevenness(reports: readonly PointerReport[]): void {
  let total = 0;
  let count = 0;
  for (let index = 1; index < reports.length - 1; index += 1) {
    const before = reports[index - 1]!;
    const report = reports[index]!;
    const after = reports[index + 1]!;
    const dx = after.x - before.x;
    const dy = after.y - before.y;
    const span = after.t - before.t;
    const squared = dx * dx + dy * dy;
    if (Math.sqrt(squared) < span * MIN_TIMED_SPEED) continue;
    const along = ((report.x - before.x) * dx + (report.y - before.y) * dy) / squared;
    total += Math.abs(along - (report.t - before.t) / span) * 2;
    count += 1;
  }
  if (count > 0) unevenness += (total / count - unevenness) * 0.1;
}

/** One axis `ahead` ms after the newest report, from every report's offset, oldest first. */
function carryOn(offsets: readonly Offset[], ahead: number): number {
  const span = -offsets[0]!.t;
  if (span < MIN_SPEED_SPAN_MS) return 0;
  const recent = offsets.length >= CURVE_MIN_REPORTS
    ? offsets
    : offsets.slice(Math.min(
        offsets.findIndex(({ t }) => t >= -LINE_WINDOW_MS),
        offsets.findLastIndex(({ t }) => t <= -MIN_SPEED_SPAN_MS),
      ));
  const most = (Math.max(...offsets.map(({ d }) => Math.abs(d))) / span) * MAX_SPEED_GAIN * ahead;
  return Math.max(-most, Math.min(most, extrapolate(recent, ahead)));
}

/** The line through the offsets by least squares, bent to follow a change of speed where there are enough. */
function extrapolate(offsets: readonly Offset[], ahead: number): number {
  const count = offsets.length;
  let meanT = 0;
  let meanD = 0;
  for (const { t, d } of offsets) {
    meanT += t / count;
    meanD += d / count;
  }
  let spread = 0;
  let slope = 0;
  for (const { t, d } of offsets) {
    spread += (t - meanT) ** 2;
    slope += (t - meanT) * (d - meanD);
  }
  slope /= spread;
  if (count < CURVE_MIN_REPORTS) return slope * ahead;
  // What a line leaves, fitted with the square of the time made independent of the line.
  const meanSquare = spread / count;
  let skew = 0;
  for (const { t } of offsets) skew += ((t - meanT) * ((t - meanT) ** 2 - meanSquare)) / spread;
  let bend = 0;
  let bendSpread = 0;
  for (const { t, d } of offsets) {
    const square = (t - meanT) ** 2 - meanSquare - skew * (t - meanT);
    bend += square * (d - meanD);
    bendSpread += square ** 2;
  }
  bend = bendSpread === 0 ? 0 : bend / bendSpread;
  const speed = slope + bend * (-2 * meanT - skew);
  const travel = speed * ahead + CURVE_SHARE * bend * ahead ** 2;
  // Slowing down carries it to a stop, never back.
  return speed * slope <= 0 || travel * speed < 0 ? 0 : travel;
}

/**
 * Follows a drag's pointer from its reports. They come at the mouse's pace, not the display's, and a
 * frame shows after the system has moved its own pointer on, so drawing at the last report trails the
 * pointer and moves unevenly. This reads the path at each frame's own time instead, a few ms ahead.
 */
export function createPointerPath(): DragPointer & { add(event: PointerInput): void } {
  let reports: PointerReport[] = [];
  let lastFrame: number | null = null;

  const add = ({ clientX, clientY, timeStamp }: PointerInput) => {
    const now = performance.now();
    // Some hosts stamp their events on another clock.
    const age = now - timeStamp;
    const t = age >= 0 && age < 100 ? timeStamp : now;
    const last = reports[reports.length - 1];
    const joins = last !== undefined && t - last.since < MIN_SPACING_MS;
    if (joins) reports.pop();
    reports.push({ t, since: joins ? last.since : t, x: clientX, y: clientY });
    reports = reports.filter((report) => report.t >= t - CURVE_WINDOW_MS);
  };

  return {
    add(event) {
      // A browser hands over one move a frame; the reports it stands for are inside.
      for (const report of event.getCoalescedEvents?.() ?? []) add(report);
      add(event);
      noteUnevenness(reports);
    },
    at(frameTime) {
      if (lastFrame !== null && frameTime > lastFrame) noteFrameInterval(frameTime - lastFrame);
      lastFrame = frameTime;
      const newest = reports[reports.length - 1];
      if (!newest) return { x: 0, y: 0, still: true };
      const silence = frameTime - newest.t;
      const quiet = reports.length < CURVE_MIN_REPORTS ? QUIET_FEW_REPORTS_MS : QUIET_MS;
      const still = silence >= quiet * 2;
      let x = newest.x;
      let y = newest.y;
      if (!still && reports.length > 1) {
        const slowing = Math.min(1, 2 - silence / quiet);
        const trust = Math.max(0, Math.min(1, (UNEVEN_SHARE - unevenness) / (UNEVEN_SHARE - EVEN_SHARE)));
        const ahead = slowing * trust * Math.max(0, Math.min(MAX_AHEAD_MS, silence + frameInterval * FRAME_LEAD));
        x += carryOn(reports.map((report) => ({ t: report.t - newest.t, d: report.x - newest.x })), ahead);
        y += carryOn(reports.map((report) => ({ t: report.t - newest.t, d: report.y - newest.y })), ahead);
      }
      return { x: Math.max(0, x / WEB_CELL_WIDTH), y: Math.max(0, y / WEB_CELL_HEIGHT), still };
    },
  };
}
