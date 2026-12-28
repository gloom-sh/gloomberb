import type { ResolvedSeries, SeriesStyle } from "../../../time-series/types";

/** What tells one line from another besides its colour, so a chart still reads in greyscale and for colour-blind eyes. */
export interface SeriesLineCue {
  /** The dash pattern, `heavy` before it at the wider stroke: `solid`, `heavy`, `dashed`, `heavy-dashed`. */
  id: string;
  /** On and off lengths along the line in bitmap pixels; empty is a solid line. */
  dash: readonly number[];
  /** Stroke width in bitmap pixels. */
  thickness: number;
  /** The mark the cell renderer draws the line with. */
  glyph: string;
  /** Two terminal cells of the line, for the legend beside a bitmap plot. */
  sample: string;
}

/** The plain line every single-line chart keeps. */
const SOLID_LINE_THICKNESS = 1.5;
/** The wider stroke: a second weight of each pattern, which a dash at the plain weight cannot be taken for. */
const HEAVY_LINE_THICKNESS = 3;

/**
 * One cue for every base series a chart can hold (MAX_CHART_SERIES), each its own dash and weight on
 * the bitmap, its own mark in cells and its own legend sample, so no two lines of a comparison are told apart by colour alone: with five, the sixth line of `CMP MSFT,BRK.B,0700:HKEX,MC:EPA,SPY,ACWI` came back to the first's solid line, in a colour-blind theme too.
 */
const LINE_CUES: readonly SeriesLineCue[] = [
  { id: "solid", dash: [], thickness: SOLID_LINE_THICKNESS, glyph: "•", sample: "──" },
  { id: "dashed", dash: [7, 6], thickness: SOLID_LINE_THICKNESS, glyph: "+", sample: "╌╌" },
  { id: "dotted", dash: [1, 4.5], thickness: 2, glyph: "×", sample: "┈┈" },
  { id: "dash-dot", dash: [9, 4.5, 1, 4.5], thickness: SOLID_LINE_THICKNESS, glyph: "o", sample: "─·" },
  { id: "heavy", dash: [], thickness: HEAVY_LINE_THICKNESS, glyph: "*", sample: "━━" },
  { id: "long-short", dash: [14, 5, 4, 5], thickness: SOLID_LINE_THICKNESS, glyph: "#", sample: "─╌" },
  { id: "dash-dot-dot", dash: [9, 4.5, 1, 4.5, 1, 4.5], thickness: SOLID_LINE_THICKNESS, glyph: "=", sample: "─┈" },
  { id: "heavy-dashed", dash: [8, 8], thickness: HEAVY_LINE_THICKNESS, glyph: "~", sample: "╍╍" },
  { id: "loose-dotted", dash: [1, 9.5], thickness: 2, glyph: "^", sample: "··" },
  { id: "long-dash", dash: [16, 6], thickness: SOLID_LINE_THICKNESS, glyph: "%", sample: "--" },
  { id: "heavy-dotted", dash: [1, 7.5], thickness: HEAVY_LINE_THICKNESS, glyph: "@", sample: "┉┉" },
  { id: "heavy-dash-dot", dash: [10, 7, 1, 7], thickness: HEAVY_LINE_THICKNESS, glyph: "&", sample: "━·" },
  { id: "short-dash", dash: [3.5, 4.5], thickness: SOLID_LINE_THICKNESS, glyph: "§", sample: "┄┄" },
  { id: "dash-dash-dot", dash: [7, 4.5, 7, 4.5, 1, 4.5], thickness: SOLID_LINE_THICKNESS, glyph: "±", sample: "╌·" },
  { id: "heavy-long-short", dash: [15, 7, 5, 7], thickness: HEAVY_LINE_THICKNESS, glyph: "÷", sample: "━╍" },
  { id: "heavy-dash-dot-dot", dash: [10, 7, 1, 7, 1, 7], thickness: HEAVY_LINE_THICKNESS, glyph: "¤", sample: "━┉" },
  { id: "heavy-loose-dotted", dash: [1, 12], thickness: HEAVY_LINE_THICKNESS, glyph: ":", sample: "••" },
  { id: "heavy-long-dash", dash: [17, 8], thickness: HEAVY_LINE_THICKNESS, glyph: "!", sample: "==" },
  { id: "heavy-short-dash", dash: [4, 7], thickness: HEAVY_LINE_THICKNESS, glyph: "<", sample: "┅┅" },
  { id: "heavy-dash-dash-dot", dash: [8, 7, 8, 7, 1, 7], thickness: HEAVY_LINE_THICKNESS, glyph: ">", sample: "╍·" },
];

const LINE_STYLES = new Set<SeriesStyle>(["line", "step", "area", "band"]);

function isLineCueStyle(style: SeriesStyle): boolean {
  return LINE_STYLES.has(style);
}

/**
 * A cue for each line of a chart that draws two or more, or one beside bars (candles, OHLC): its
 * legend entry then shows a line, not the dot the bars' entry has. A line alone in its panel, as a
 * price under its volatilities, has none beside it to be told from, so it stays solid. Two lines of one
 * name and colour draw one thing, as a target range's floor and ceiling do, so they share a cue.
 */
export function assignSeriesLineCues(series: readonly ResolvedSeries[]): ReadonlyMap<string, SeriesLineCue> {
  const lines = series.filter((entry) => isLineCueStyle(entry.style) && !entry.profile);
  const cues = new Map<string, SeriesLineCue>();
  if (lines.length < 2 && !(lines.length === 1 && series.some(seriesColorsDirection))) return cues;
  const inPanel = new Map<string, number>();
  for (const { panelId } of lines) inPanel.set(panelId, (inPanel.get(panelId) ?? 0) + 1);
  let next = 0;
  const named = new Map<string, SeriesLineCue>();
  for (const entry of lines) {
    if (cues.has(entry.id)) continue;
    const alone = inPanel.get(entry.panelId) === 1 && inPanel.size > 1;
    const name = entry.label && entry.color ? `${entry.panelId}\u0000${entry.label}\u0000${entry.color}` : null;
    const cue = (name && named.get(name)) || LINE_CUES[alone ? 0 : next++ % LINE_CUES.length]!;
    if (name) named.set(name, cue);
    cues.set(entry.id, cue);
  }
  return cues;
}

/** A repeating CSS gradient that draws the cue's dashes, for the desktop and web legend. */
export function seriesCueCssBackground(cue: SeriesLineCue, color: string): string {
  if (cue.dash.length === 0) return color;
  // Half the bitmap lengths: the legend sample is drawn in CSS pixels at its own size.
  // A heavy line's dot is as wide as its stroke, as its round ends draw it on the plot.
  const least = cue.thickness >= HEAVY_LINE_THICKNESS ? 2 : 1;
  const stops: string[] = [];
  let at = 0;
  cue.dash.forEach((length, index) => {
    const end = at + Math.max(least, length / 2 + (index % 2 === 0 ? 0.5 : -0.5));
    stops.push(`${index % 2 === 0 ? color : "transparent"} ${at}px ${end}px`);
    at = end;
  });
  return `repeating-linear-gradient(to right, ${stops.join(", ")})`;
}

/** The OHLC family: one series drawn in the up color for a bar that closed up and the down color for one that closed down. */
const DIRECTION_STYLES = new Set<SeriesStyle>(["candles", "ohlc", "hlc"]);

/**
 * Whether a series colors each bar by its direction, so its legend entry can
 * key the two colors (`▲▼`) where the theme's are not the familiar green and red.
 */
export function seriesColorsDirection(series: Pick<ResolvedSeries, "style">): boolean {
  return DIRECTION_STYLES.has(series.style);
}

/** The legend marker that keys up and down: the up color's triangle, then the down color's. */
export const DIRECTION_MARKER = { up: "▲", down: "▼", text: "▲▼ " } as const;
