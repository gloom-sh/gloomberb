import type { MetricTreemapItem } from "./layout";

/**
 * A heat map tile says as much as its size allows and no more: a big tile its
 * ticker over the move, a small one the ticker, a tiny one only its colour.
 */
type HeatTileLabelTier = "full" | "ticker" | "none";

interface HeatTileLabel {
  tier: HeatTileLabelTier;
  /** Font sizes in px, for the desktop and the web. */
  tickerPx: number;
  valuePx: number;
  /** The label runs up the tile: it fits only along a tall tile's length. */
  vertical: boolean;
}

/** Advance of one monospace glyph, in em. */
const MONO_CHAR_EM = 0.62;
/** The margin either side of the text while it has room to grow. */
const TILE_PAD_X_PX = 3;
/** The margin it gives way to rather than drop below its smallest size. */
const MIN_TILE_PAD_X_PX = 1;
const TILE_PAD_Y_PX = 2;
const MAX_TICKER_PX = 26;
const MIN_TICKER_PX = 9;
/** Below this the move under the ticker is too small to read at a glance. */
const MIN_FULL_TICKER_PX = 11;
const MIN_VALUE_PX = 9;
const VALUE_SCALE = 0.7;
const LINE_HEIGHT = 1.12;
/** Text grows with the tile's area, not just its width, so a long thin tile stays calm. */
const AREA_FONT_DIVISOR = 4.4;

const NO_LABEL: HeatTileLabel = { tier: "none", tickerPx: 0, valuePx: 0, vertical: false };

/** The largest font size at which text `ems` glyph advances long crosses `width` with the full margin. */
function sizeAcross(width: number, ems: number, floor: number): number {
  const size = (width - TILE_PAD_X_PX * 2) / ems;
  if (size >= floor) return size;
  return (width - MIN_TILE_PAD_X_PX * 2) / ems >= floor ? floor : size;
}

/** The label laid across a `width` by `height` box. */
function fitLabel(width: number, height: number, ticker: string, value: string | null): HeatTileLabel {
  const roomWidth = width - MIN_TILE_PAD_X_PX * 2;
  const innerHeight = height - TILE_PAD_Y_PX * 2;
  if (roomWidth <= 0 || innerHeight <= 0 || ticker.length === 0) return NO_LABEL;
  // Area caps big tiles only; a small one may still use the smallest readable size.
  const byArea = Math.max(MIN_FULL_TICKER_PX, Math.sqrt(width * height) / AREA_FONT_DIVISOR);
  const lines = innerHeight / LINE_HEIGHT;

  if (value) {
    const tickerPx = Math.min(
      MAX_TICKER_PX,
      byArea,
      sizeAcross(width, ticker.length * MONO_CHAR_EM, MIN_FULL_TICKER_PX),
      sizeAcross(width, value.length * MONO_CHAR_EM * VALUE_SCALE, MIN_FULL_TICKER_PX),
      // Both lines stacked, with the move at its own floor when the ticker is small.
      lines / (1 + VALUE_SCALE),
      lines - MIN_VALUE_PX,
    );
    const valuePx = Math.max(MIN_VALUE_PX, tickerPx * VALUE_SCALE);
    if (tickerPx >= MIN_FULL_TICKER_PX && value.length * MONO_CHAR_EM * valuePx <= roomWidth) {
      return { tier: "full", tickerPx, valuePx, vertical: false };
    }
  }

  const tickerPx = Math.min(MAX_TICKER_PX, byArea, sizeAcross(width, ticker.length * MONO_CHAR_EM, MIN_TICKER_PX), lines);
  if (tickerPx >= MIN_TICKER_PX) return { tier: "ticker", tickerPx, valuePx: 0, vertical: false };
  return NO_LABEL;
}

/**
 * The label is laid across the tile where it fits that way, and otherwise up a tall tile, so a tile
 * the layout stood on end is labelled as it would be lying down: a tall tile narrower than its ticker
 * still carries it, and a tall tile that can fit the full numeric move rotated never drops to an arrow.
 */
function heatTileLabelPx(width: number, height: number, ticker: string, value: string | null): HeatTileLabel {
  const across = fitLabel(width, height, ticker, value);
  if (across.tier === "full" || height <= width) return across;
  const along = fitLabel(height, width, ticker, value);
  if (along.tier === "full") return { ...along, vertical: true };
  if (across.tier !== "none") return across;
  return along.tier === "none" ? NO_LABEL : { ...along, vertical: true };
}

/**
 * The move with its qualifier (an after-hours move's AH) where that still fits at the size the move
 * alone was given, else the move alone.
 */
export function heatTileValueWithSuffix(
  value: string | null,
  suffix: string | null | undefined,
  room: { width: number; valuePx?: number },
): string | null {
  if (!value || !suffix) return value;
  const withSuffix = `${value} ${suffix}`;
  const width = room.valuePx == null
    ? withSuffix.length
    : withSuffix.length * MONO_CHAR_EM * room.valuePx + TILE_PAD_X_PX * 2;
  return width <= room.width ? withSuffix : value;
}

const MIN_MARK_PX = 7;

interface DomHeatTileLayout {
  tier: "full" | "ticker" | "ticker-mark" | "mark" | "none";
  ticker: string;
  tickerPx: number;
  valuePx: number;
  mark: string;
  markPx: number;
  vertical: boolean;
}

/**
 * Fits stacked `ticker` + `mark` across a `width` by `height` box when inline
 * `ticker+mark` is too wide (e.g. a 26x26 px desktop tile where `NVDA` fits
 * horizontally but `NVDA▲` does not).
 */
function fitStackedMark(width: number, height: number, ticker: string, mark: string): { tickerPx: number; markPx: number } | null {
  const roomWidth = width - MIN_TILE_PAD_X_PX * 2;
  const innerHeight = height - TILE_PAD_Y_PX * 2;
  if (roomWidth <= 0 || innerHeight <= 0 || !ticker || !mark) return null;
  const lines = innerHeight / LINE_HEIGHT;
  if (lines < MIN_TICKER_PX + MIN_MARK_PX) return null;
  const byArea = Math.max(MIN_FULL_TICKER_PX, Math.sqrt(width * height) / AREA_FONT_DIVISOR);
  const tickerPx = Math.min(
    MAX_TICKER_PX,
    byArea,
    sizeAcross(width, ticker.length * MONO_CHAR_EM, MIN_TICKER_PX),
    lines - MIN_MARK_PX,
  );
  if (tickerPx < MIN_TICKER_PX) return null;
  const markPx = Math.min(
    tickerPx * 0.85,
    sizeAcross(width, mark.length * MONO_CHAR_EM, MIN_MARK_PX),
    lines - tickerPx,
  );
  if (markPx < MIN_MARK_PX) return null;
  return { tickerPx, markPx };
}

/**
 * Desktop/web heat tile label layout guaranteeing non-colour direction cues
 * whenever a tile carries a nonzero move:
 * - full: ticker over signed % move;
 * - ticker: ticker+mark inline when it fits (or bare ticker when flat);
 * - ticker-mark: ticker over a second-line direction arrow (`▲`/`▼`) when inline is too wide (e.g. 26x26 px);
 * - mark: standalone direction arrow when the tile is too small for both ticker and arrow, where `loneMarks`
 *   asks for one: a theme whose gain and loss are told apart by hue needs it (themeKeysDirection), and in any
 *   other a board of tiny arrows only covers the colours that already say it.
 */
export function domHeatTileLayout(
  width: number,
  height: number,
  label: string,
  value: string | null,
  colorValue: number | null | undefined,
  loneMarks: boolean,
): DomHeatTileLayout {
  const mark = heatTileDirectionMark(colorValue);
  const text = heatTileLabelPx(width, height, label, value);
  if (text.tier === "full" && value) {
    return { tier: "full", ticker: label, tickerPx: text.tickerPx, valuePx: text.valuePx, mark: "", markPx: 0, vertical: text.vertical };
  }
  if (!mark) {
    return text.tier === "ticker"
      ? { tier: "ticker", ticker: label, tickerPx: text.tickerPx, valuePx: 0, mark: "", markPx: 0, vertical: text.vertical }
      : { tier: "none", ticker: "", tickerPx: 0, valuePx: 0, mark: "", markPx: 0, vertical: false };
  }
  if (text.tier === "ticker") {
    const inline = heatTileLabelPx(width, height, `${label}${mark}`, null);
    // An upright ▲/▼ inside a vertical-rl label occupies ~1em along the tile's height (wider than 0.62em).
    const verticalMarkFits = !inline.vertical
      || (label.length * MONO_CHAR_EM + 1.0) * inline.tickerPx <= height - MIN_TILE_PAD_X_PX * 2;
    if (inline.tier !== "none" && verticalMarkFits) {
      return {
        tier: "ticker",
        ticker: `${label}${mark}`,
        tickerPx: inline.tickerPx,
        valuePx: 0,
        mark: "",
        markPx: 0,
        vertical: inline.vertical,
      };
    }
    const across = fitStackedMark(width, height, label, mark);
    if (across) {
      return {
        tier: "ticker-mark",
        ticker: label,
        tickerPx: across.tickerPx,
        valuePx: 0,
        mark,
        markPx: across.markPx,
        vertical: false,
      };
    }
    if (height > width) {
      const along = fitStackedMark(height, width, label, mark);
      if (along) {
        return {
          tier: "ticker-mark",
          ticker: label,
          tickerPx: along.tickerPx,
          valuePx: 0,
          mark,
          markPx: along.markPx,
          vertical: true,
        };
      }
    }
  }
  // A name too tight for its arrow still beats no name.
  if (!loneMarks && text.tier === "ticker") {
    return { tier: "ticker", ticker: label, tickerPx: text.tickerPx, valuePx: 0, mark: "", markPx: 0, vertical: text.vertical };
  }
  if (loneMarks && width >= 9 && height >= 9) {
    return {
      tier: "mark",
      ticker: "",
      tickerPx: 0,
      valuePx: 0,
      mark,
      markPx: Math.min(11, Math.max(8, Math.floor(Math.min(width, height) * 0.65))),
      vertical: false,
    };
  }
  return { tier: "none", ticker: "", tickerPx: 0, valuePx: 0, mark: "", markPx: 0, vertical: false };
}

/** Single-glyph direction cue for tiles that cannot fit their full signed percent move. */
function heatTileDirectionMark(colorValue: number | null | undefined): string {
  if (colorValue == null || !Number.isFinite(colorValue)) return "";
  const rounded = Number(colorValue.toFixed(1));
  if (rounded > 0) return "\u25b2";
  if (rounded < 0) return "\u25bc";
  return "";
}

/**
 * Fit quality rank of a candidate tile label (full or short) when rendered with
 * its move/direction cue:
 * 3 = label + signed move, 2 = label + direction arrow, 1 = bare label (flat/neutral only),
 * 0 = arrow alone or empty.
 */
export type HeatTileLabelFitRank = 0 | 1 | 2 | 3;

interface TerminalHeatTileLayout {
  lines: string[];
  rank: HeatTileLabelFitRank;
}

/**
 * Single fitting function for terminal heat tiles, shared by label ranking and
 * cell rendering so direction and numeric moves are never dropped while any
 * form with them fits:
 * - Stacked ticker + suffixed move, then ticker + bare numeric move (2+ rows);
 * - Inline "TICKER +1.2% AH", then "TICKER +1.2%" on a single wide row;
 * - Ticker + direction arrow ("▲"/"▼") on a second line or beside the ticker;
 * - Bare ticker when no direction mark applies (flat or neutral/delayed);
 * - Single direction arrow on tiny unlabelled tiles where `loneMarks` asks for one (as domHeatTileLayout).
 */
export function terminalHeatTileLayout(
  width: number,
  height: number,
  label: string,
  value: string | null,
  colorValue: number | null | undefined,
  valueSuffix: string | null | undefined,
  loneMarks: boolean,
): TerminalHeatTileLayout {
  if (width < 1 || height < 1) return { lines: [], rank: 0 };
  const mark = heatTileDirectionMark(colorValue);
  const alone = loneMarks && mark ? [mark] : [];
  if (label.length === 0) return { lines: alone, rank: 0 };
  const valueCandidates = value
    ? (valueSuffix ? [`${value} ${valueSuffix}`, value] : [value])
    : [];

  if (width >= label.length) {
    if (height >= 2) {
      for (const candidate of valueCandidates) {
        if (width >= candidate.length) return { lines: [label, candidate], rank: 3 };
      }
    }
    for (const candidate of valueCandidates) {
      if (width >= label.length + 1 + candidate.length) {
        return { lines: [`${label} ${candidate}`], rank: 3 };
      }
    }
    if (mark) {
      if (height >= 2) return { lines: [label, mark], rank: 2 };
      if (width >= label.length + 2) return { lines: [`${label} ${mark}`], rank: 2 };
      if (width >= label.length + 1) return { lines: [`${label}${mark}`], rank: 2 };
      // A 1-row tile the bare label fills: the direction, where the theme needs it said, else the name.
      return loneMarks ? { lines: alone, rank: 0 } : { lines: [label], rank: 1 };
    }
    return { lines: [label], rank: 1 };
  }
  return { lines: alone, rank: 0 };
}

export function domHeatTileLabelFit(
  width: number,
  height: number,
  label: string,
  value: string | null,
  colorValue: number | null | undefined,
  loneMarks: boolean,
): HeatTileLabelFitRank {
  const layout = domHeatTileLayout(width, height, label, value, colorValue, loneMarks);
  if (layout.tier === "full") return 3;
  if (layout.tier === "ticker-mark") return 2;
  if (layout.tier === "ticker") return layout.ticker === label ? 1 : 2;
  return 0;
}

/** "+2.7%": one decimal on the tile; the footer and the tooltip carry two. */
export function formatHeatTileMove(changePercent: number | null | undefined): string | null {
  if (changePercent == null || !Number.isFinite(changePercent)) return null;
  const fixed = Math.abs(changePercent).toFixed(1);
  if (!/[1-9]/.test(fixed)) return `${fixed}%`;
  return `${changePercent > 0 ? "+" : "-"}${fixed}%`;
}

/**
 * Keeps the previous layout input while no weight moved by more than
 * `tolerance` (relative) and the names and groups are the same, so a stream
 * of ticks does not relayout the board. A real change returns `next`.
 */
export function settleTreemapLayoutItems<T>(
  previous: readonly MetricTreemapItem<T>[] | null,
  next: readonly MetricTreemapItem<T>[],
  tolerance: number,
): readonly MetricTreemapItem<T>[] {
  if (!previous || previous.length !== next.length) return next;
  for (let index = 0; index < next.length; index += 1) {
    const before = previous[index]!;
    const after = next[index]!;
    if (before.id !== after.id || before.group !== after.group || before.subgroup !== after.subgroup) return next;
    const left = before.weight ?? 0;
    const right = after.weight ?? 0;
    if (left === right) continue;
    if (!(left > 0) || Math.abs(right - left) / left > tolerance) return next;
  }
  return previous;
}

export interface HeatPulseOptions {
  /** A tile pulses when its move has travelled this many percentage points since its last pulse. */
  threshold: number;
  /** And not again before this long. */
  minIntervalMs: number;
  /** Across the whole board, the largest changes first, so a busy tape or a snapshot refresh never flashes. */
  maxPerSecond: number;
}

const HEAT_PULSE_OPTIONS: HeatPulseOptions = {
  threshold: 0.2,
  minIntervalMs: 4_000,
  maxPerSecond: 6,
};

interface PulseState {
  base: number;
  at: number;
  count: number;
}

/**
 * Decides which tiles pulse as their moves change. `update` returns each
 * tile's pulse count: a tile whose count went up pulses once (the desktop
 * alternates two keyframe names on parity, which restarts the animation). The
 * first value a tile shows is its baseline and never pulses.
 */
export class HeatPulseTracker {
  private readonly states = new Map<string, PulseState>();
  private readonly counts = new Map<string, number>();
  private budget: number;
  private budgetAt: number | null = null;

  constructor(private readonly options: HeatPulseOptions = HEAT_PULSE_OPTIONS) {
    this.budget = options.maxPerSecond;
  }

  update(values: Iterable<readonly [string, number | null]>, now: number): ReadonlyMap<string, number> {
    if (this.budgetAt != null) {
      this.budget = Math.min(this.options.maxPerSecond, this.budget + (now - this.budgetAt) / 1000 * this.options.maxPerSecond);
    }
    this.budgetAt = now;
    const candidates: Array<{ id: string; delta: number; value: number }> = [];
    const seen = new Set<string>();
    for (const [id, value] of values) {
      seen.add(id);
      if (value == null || !Number.isFinite(value)) continue;
      const state = this.states.get(id);
      if (!state) {
        this.states.set(id, { base: value, at: now - this.options.minIntervalMs, count: 0 });
        continue;
      }
      const delta = Math.abs(value - state.base);
      if (delta >= this.options.threshold && now - state.at >= this.options.minIntervalMs) {
        candidates.push({ id, delta, value });
      }
    }
    for (const id of this.states.keys()) {
      if (!seen.has(id)) {
        this.states.delete(id);
        this.counts.delete(id);
      }
    }
    candidates.sort((left, right) => right.delta - left.delta);
    const allowed = Math.floor(this.budget);
    for (const candidate of candidates.slice(0, allowed)) {
      const state = this.states.get(candidate.id)!;
      state.base = candidate.value;
      state.at = now;
      state.count += 1;
      this.counts.set(candidate.id, state.count);
    }
    this.budget -= Math.min(allowed, candidates.length);
    return this.counts;
  }
}

const GLIDE_MS = 500;
const FADE_MS = 450;
const PULSE_MS = 700;

export interface HeatTileMotion {
  /** On the tile, after a relayout: slide from where it was (set `--heat-glide-x/y`). */
  glideAnimation?: string;
  /** On an overlay in the previous colour, fading out over the new one. */
  fadeAnimation?: string;
  /** On a light overlay that brightens the tile once. */
  pulseAnimation?: string;
}

/**
 * How a desktop tile moves. Every animation is a transform or an opacity, so
 * the compositor runs it without a main-thread frame: a relayout slides each
 * tile from its old place (its new size applies at once), a colour change
 * fades the old colour out over the new one, and a jump in the move flashes
 * once. `glideCount` alternates two keyframe names, which restarts the slide.
 * Reduced motion keeps every change instant, and so does a resize: while the
 * box is changing size nothing on the board moves on its own.
 */
export function heatTileMotion({ reducedMotion, resizing, glide, glideCount, pulseCount }: {
  reducedMotion: boolean;
  resizing: boolean;
  glide: boolean;
  glideCount: number;
  pulseCount: number;
}): HeatTileMotion {
  if (reducedMotion || resizing) return {};
  return {
    ...(glide && glideCount > 0
      ? { glideAnimation: `gloom-heat-glide-${glideCount % 2 === 0 ? "b" : "a"} ${GLIDE_MS}ms ease` }
      : {}),
    fadeAnimation: `gloom-heat-fade ${FADE_MS}ms ease forwards`,
    ...(pulseCount > 0 ? { pulseAnimation: `gloom-heat-pulse ${PULSE_MS}ms ease-out forwards` } : {}),
  };
}
