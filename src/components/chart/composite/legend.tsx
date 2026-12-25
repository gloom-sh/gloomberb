import { memo, useEffect, useRef } from "react";
import { Box, ScrollBox, Span, Text, useShortcutLabel, useUiCapabilities, type ScrollBoxRenderable } from "../../../ui";
import { colors as themeColors, hoverBg } from "../../../theme/colors";
import { CANONICAL_EXCHANGE_ALIASES } from "../../../utils/exchanges";
import { MISSING_VALUE, displayWidth, formatPercentRaw, formatCompact } from "../../../utils/format";
import type { AppLanguage } from "../../../i18n";
import { useAppLanguage } from "../../../i18n/react";
import { formatBasisPoints } from "../../../utils/basis-points";
import type { ResolvedSeries } from "../../../time-series/types";
import { consumeChartMouseEvent, type ChartMouseEvent } from "../core/pointer";
import {
  formatCompositeCarriedStamp,
  formatCompositeDatasetDate,
  formatCompositePinnedStamp,
  formatCompositePointDetails,
  formatCompositeSeriesValue,
  seriesPriceReference,
} from "./format";
import type { CompositeChartProps, CompositeChartScene } from "./types";
import { DIRECTION_MARKER, seriesColorsDirection, seriesCueCssBackground, type SeriesLineCue } from "./series-cues";
import { DisclosureMarker as KitDisclosureMarker } from "../../ui/disclosure-marker";
import { usePaneCapture } from "../../layout/pane/capture-status";
import { fitLegendLine } from "./chart-layout";
import { timeSeriesFieldTextDisplay } from "../../../time-series/field-display";
import { chartUiTemplate, chartUiText } from "./display";

const LEGEND_WHEEL_DELTA_PER_CELL = 8;
const NO_LINE_CUES: ReadonlyMap<string, SeriesLineCue> = new Map();
/** The dot every legend entry had before lines carried cues, and still has where they do not. */
const DOT_MARKER = "● ";
/** What a series read against the right axis says after its value, where others in its panel read against the left. */
const RIGHT_AXIS_NOTE = " (right axis)";
/** Cells the desktop and web marker takes: an 8px dot, or a 16px line sample, plus its margin. */
const DOM_DOT_CELLS = 2;
const DOM_LINE_CELLS = 3;

/** A series' value as the legend prints it, in the series' own unit. */
function formatLegendSeriesValue(
  series: ResolvedSeries,
  value: number | null,
  formatValue: CompositeChartProps["formatValue"],
  scene: CompositeChartScene | null,
): string {
  if (value === null) return MISSING_VALUE;
  return formatValue ? formatValue(value, series) : formatCompositeSeriesValue(value, series, axisPriceReference(scene, series));
}

/** The reference the axis holding a series keeps for its asset, so an average
 * of the price shows the price's decimals rather than its own float tail. A
 * series far from that price (another coin on a shared axis) keeps its own. */
function axisPriceReference(scene: CompositeChartScene | null, series: ResolvedSeries): number | undefined {
  const own = seriesPriceReference(series);
  for (const panel of scene?.panels ?? []) {
    for (const domain of [panel.axes.left, panel.axes.right]) {
      if (!domain?.seriesIds.includes(series.id)) continue;
      const shared = domain.priceReferences?.[series.priceAssetCategory ?? ""];
      if (shared === undefined || own === undefined) return own ?? shared;
      const ratio = Math.abs(own / shared);
      return ratio > 0.1 && ratio < 10 ? shared : own;
    }
  }
  return own;
}

/** A dataset's values arrive days late, so the legend dates them. */
function legendValueDates(
  series: readonly ResolvedSeries[],
  scene: CompositeChartScene | null,
  cursorValueById: ReadonlyMap<string, CompositeChartScene["cursorValues"][number]>,
): { lead: string | null; own: ReadonlyMap<string, string> } {
  const dates = new Map<string, Date>();
  let valued = 0;
  for (const entry of series) {
    const cursorValue = cursorValueById.get(entry.id);
    if (cursorValue?.value == null) continue;
    valued += 1;
    if (entry.observationKind === "dataset" && cursorValue.point) dates.set(entry.id, cursorValue.point.date);
  }
  const text = new Map([...dates].map(([id, date]) => [id, formatCompositeDatasetDate(date, scene?.endTime)] as const));
  const cursorDate = scene?.cursorDate;
  if (cursorDate) {
    const cursorDay = cursorDate.toISOString().slice(0, 10);
    const own = new Map([...text].filter(([id]) => dates.get(id)!.toISOString().slice(0, 10) !== cursorDay));
    // Any other value carried from before the cursor says when it is from:
    // another venue's last bar, a coarser series, the last print before a halt.
    for (const entry of series) {
      const cursorValue = cursorValueById.get(entry.id);
      if (dates.has(entry.id) || !cursorValue?.carried || cursorValue.value == null || !cursorValue.point) continue;
      own.set(entry.id, formatCompositeCarriedStamp(cursorValue.point.date, cursorDate, scene?.timeZone));
    }
    return { lead: null, own };
  }
  const shared = new Set(text.values());
  return text.size > 0 && text.size === valued && shared.size === 1
    ? { lead: [...shared][0]!, own: new Map() }
    : { lead: null, own: text };
}

const LISTED_TICKER_PATTERN = /(^|[\s(])([A-Z0-9^][A-Z0-9.^=/-]*):([A-Z0-9]{2,})(?=$|[\s),])/g;

/** `Volume AAPL:XNAS Price` → `Volume AAPL Price`, for a legend name that must shorten. */
function withoutListingExchange(label: string): string {
  return label.replace(LISTED_TICKER_PATTERN, (match, lead: string, symbol: string, exchange: string) => (
    CANONICAL_EXCHANGE_ALIASES[exchange] ? `${lead}${symbol}` : match
  ));
}

/** The words of a legend name, split at spaces: "Bab el-Mandeb" is two. */
function nameWords(label: string): string[] {
  return label.split(" ").filter(Boolean);
}

function sharedLegendContext(series: readonly ResolvedSeries[], language: AppLanguage): string | null {
  const context = series[0]?.legendContext;
  if (!context || series.length <= 1) return null;
  const shown = timeSeriesFieldTextDisplay(context, language);
  return series.every((entry) => {
    if (entry.legendContext !== context) return false;
    const head = entry.label.split(" · ")[0]!;
    return head.endsWith(` ${context}`) || head.endsWith(` ${shown}`);
  }) ? context : null;
}

/** The shortest a legend name reads on one line: its first word whole, with one `…` for the rest ("Bab…"). */
function shortestLegendName(label: string): string {
  const words = nameWords(label);
  return words.length > 1 ? `${words[0]}…` : label;
}

/**
 * A legend name cut to whole words within `width` cells, one `…` standing for
 * the words left out, never a word cut through ("Malacc"): its first words,
 * or its first and last ones where those tell it from the other names
 * (`US…corporate OAS` beside `US high yield OAS`), or, where only a word in
 * the middle does, the words around it (`…10Y par yield`, `…10Y…` beside `US
 * Treasury 2Y par yield`, never `US…par yield` for both). At the least its
 * first word, whatever `width` is. A name that fits is whole.
 */
function wholeWordsCut(label: string, width: number, others: readonly string[] = []): string {
  if (displayWidth(label) <= width) return label;
  const { cuts, shown, tellsApart } = nameCuts(label, others);
  const fitting = cuts.filter((cut) => displayWidth(shown(cut)) <= width);
  const cut = fitting.find(tellsApart) ?? fitting[0];
  return cut ? shown(cut) : shortestLegendName(label);
}

/**
 * The shortest a legend name reads and is still told from the other names:
 * beside "IV 90d", "IV 30d" cut to "IV…" would read as either, so it stays
 * whole, and "IV 30d quote" reads "IV…quote". A name no other one shares its
 * first word with reads as `shortestLegendName` has it.
 */
function shortestLegendNameAmong(label: string, others: readonly string[]): string {
  const { cuts, shown, tellsApart } = nameCuts(label, others);
  const apart = cuts.filter(tellsApart).map(shown);
  return apart.length ? apart.reduce((shortest, text) => displayWidth(text) < displayWidth(shortest) ? text : shortest) : label;
}

/**
 * A whole-word cut of a name: its first `head` and last `tail` words around one `…`, or (`window`) the words from
 * `head` up to `tail`, with a `…` for those left out on either side.
 */
type NameCut = readonly [head: number, tail: number, window?: true];

/** Every whole-word cut of a name, longest first, and whether a cut still tells it from `others`. */
function nameCuts(label: string, others: readonly string[]) {
  const words = nameWords(label);
  const rivals = others.filter((other) => other !== label).map(nameWords);
  const shown = ([head, tail, window]: NameCut) => window
    ? `${head > 0 ? "…" : ""}${words.slice(head, tail).join(" ")}${tail < words.length ? "…" : ""}`
    : `${words.slice(0, head).join(" ")}…${words.slice(words.length - tail).join(" ")}`;
  // Another name with the same first and last words would read the same: "US high…" beside "US high yield OAS - …".
  // A run of words from the middle reads the same where another name has that run too.
  const tellsApart = ([head, tail, window]: NameCut) => window
    ? !rivals.some((other) => containsRun(other, words.slice(head, tail)))
    : !rivals.some((other) => other.length >= head + tail
      && words.slice(0, head).every((word, index) => other[index] === word)
      && words.slice(words.length - tail).every((word, index) => other[other.length - tail + index] === word));
  const cuts: NameCut[] = [];
  for (let kept = words.length - 1; kept >= 1; kept -= 1) {
    for (let tail = 0; tail < kept; tail += 1) cuts.push([kept - tail, tail]);
  }
  // Then the runs that leave out the first word, for names told apart only past it: longest first, earliest first.
  for (let kept = words.length - 1; kept >= 1; kept -= 1) {
    for (let start = 1; start + kept <= words.length; start += 1) cuts.push([start, start + kept, true]);
  }
  return { cuts, shown, tellsApart };
}

/** Whether `words` holds `run` as consecutive words. */
function containsRun(words: readonly string[], run: readonly string[]): boolean {
  for (let start = 0; start + run.length <= words.length; start += 1) {
    if (run.every((word, index) => words[start + index] === word)) return true;
  }
  return false;
}

/**
 * Entries laid left to right into lines of `available` cells, one cell apart,
 * a new line when the next does not fit. With `maxLines`, what does not fit in
 * the last line stays on it (that line scrolls).
 */
function packLegendLines(widths: readonly number[], available: number, maxLines = Infinity): number[][] {
  const lines: number[][] = [];
  let used = 0;
  widths.forEach((width, index) => {
    const line = lines.at(-1);
    if (line && (used + 1 + width <= available || lines.length >= maxLines)) {
      line.push(index);
      used += 1 + width;
    } else {
      lines.push([index]);
      used = width;
    }
  });
  return lines;
}

/** A triangle pointing up or down, as the desktop legend keys a bar's direction. */
const DIRECTION_TRIANGLES = {
  up: "polygon(50% 0, 100% 100%, 0 100%)",
  down: "polygon(0 0, 100% 0, 50% 100%)",
} as const;

// The legend renders with the crosshair, its values the series' at the
// cursor; its markers and chevron hold still, so they render only when they change.
const DisclosureMarker = memo(KitDisclosureMarker);

/** The legend's marker for a series on the desktop: its line as the plot strokes it, its up and down colors, or a dot. */
const CompositeSeriesSwatch = memo(function CompositeSeriesSwatch({ series, cue, downColor = null, filled = true }: {
  series: ResolvedSeries;
  cue: SeriesLineCue | null;
  /** The down color, for a series keyed by direction: an up triangle in its color, then a down one in this. */
  downColor?: string | null;
  filled?: boolean;
}) {
  if (downColor) {
    return (
      <Box
        flexShrink={0}
        flexDirection="row"
        style={{ gap: 2, marginInlineEnd: 6, opacity: filled ? 1 : 0.35 }}
        data-gloom-role="composite-chart-legend-marker"
        data-gloom-cue="direction"
      >
        {([["up", series.color], ["down", downColor]] as const).map(([direction, color]) => (
          <Box key={direction} flexShrink={0} style={{ width: 7, height: 7, backgroundColor: color, clipPath: DIRECTION_TRIANGLES[direction] }} />
        ))}
      </Box>
    );
  }
  return cue ? (
    // The line as the plot strokes it: solid, dashed, dotted or heavy.
    <Box
      flexShrink={0}
      style={{
        width: 16,
        height: Math.max(2, Math.round(cue.thickness)),
        marginInlineEnd: 6,
        background: seriesCueCssBackground(cue, series.color),
        opacity: filled ? 1 : 0.35,
      }}
      data-gloom-role="composite-chart-legend-marker"
      data-gloom-cue={cue.id}
    />
  ) : (
    <Box
      flexShrink={0}
      style={{
        width: 8,
        height: 8,
        marginInlineEnd: 6,
        borderRadius: "var(--gloom-radius-full)",
        border: `1px solid ${series.color}`,
        backgroundColor: filled ? series.color : "transparent",
      }}
      data-gloom-role="composite-chart-legend-marker"
    />
  );
});

export function CompositeLegend({
  scene,
  series: allSeries,
  visibleSeriesIds,
  lineCues = NO_LINE_CUES,
  cellPlot = false,
  directionDownColor = null,
  width,
  accessory: liveAccessory,
  accessoryWidth,
  formatValue,
  showLatestChangePercent,
  onActivate,
  onToggleSeries,
  isSeriesToggleable,
  keyboardIndex,
  rows = 1,
  onWantedRowsChange,
  collapsed = false,
  onToggleCollapsed,
  pinnedCursor = false,
  intradayBars = false,
}: {
  scene: CompositeChartScene | null;
  series: ResolvedSeries[];
  visibleSeriesIds: ReadonlySet<string>;
  /** Each line's cue on a chart that draws several; a chart with one keeps its dot. */
  lineCues?: ReadonlyMap<string, SeriesLineCue>;
  /** The plot is cell text, so a line's cue is its mark rather than its dash. */
  cellPlot?: boolean;
  /**
   * The color bars that closed down are drawn in, where the theme's up and
   * down are not the familiar green and red: a candle series' marker then keys
   * both (`▲▼`). Null keeps its dot.
   */
  directionDownColor?: string | null;
  width: number;
  accessory: CompositeChartProps["legendAccessory"];
  accessoryWidth: CompositeChartProps["legendAccessoryWidth"];
  formatValue: CompositeChartProps["formatValue"];
  showLatestChangePercent: CompositeChartProps["showLatestChangePercent"];
  onActivate: CompositeChartProps["onActivate"];
  onToggleSeries: CompositeChartProps["onToggleSeries"];
  isSeriesToggleable: CompositeChartProps["isSeriesToggleable"];
  keyboardIndex?: number | null;
  /** Lines the chart gives the legend; more than one lets entries that cannot share a line wrap. */
  rows?: number;
  /** The lines the legend needs to show every entry whole, told while no cursor moves the values. */
  onWantedRowsChange?: (rows: number) => void;
  /** Folded to its first series and a count of the rest, which a press opens. */
  collapsed?: boolean;
  /** Folds or opens the legend: a chevron in its inset, shown under the pointer while it is open. */
  onToggleCollapsed?: () => void;
  /**
   * The crosshair is the tab's pinned moment, which stays after the pointer
   * leaves and shows on charts opened since: the legend leads with its date,
   * so its values never read as the latest.
   */
  pinnedCursor?: boolean;
  /** Bars shorter than a day, whose pinned moment also says its time of day. */
  intradayBars?: boolean;
}) {
  const accessory = usePaneCapture() ? null : liveAccessory;
  const language = useAppLanguage();
  const rightAxisNote = chartUiText(RIGHT_AXIS_NOTE, language);
  const isDesktopWeb = useUiCapabilities().nativePaneChrome === true;
  const foldKey = useShortcutLabel()("Shift+L");
  // Folded, the legend keeps its first series; the rest wait behind a count.
  const foldedCount = collapsed ? Math.max(0, allSeries.length - 1) : 0;
  const series = foldedCount > 0 ? allSeries.slice(0, 1) : allSeries;
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const cursorValueById = new Map(
    scene?.cursorValues.map((entry) => [entry.seriesId, entry] as const) ?? [],
  );
  const valueDates = legendValueDates(series, scene, cursorValueById);
  const lead = pinnedCursor && scene?.cursorDate
    ? formatCompositePinnedStamp(scene.cursorDate, scene.endTime, scene.timeZone, intradayBars)
    : valueDates.lead;
  // A series read against the right axis while others in its panel read against the left says which is its scale.
  const leftPanels = new Set(allSeries.filter((entry) => entry.axis === "left" && !entry.hidden).map((entry) => entry.panelId));
  let context: string | null = null;
  const buildEntries = (withFiscalPeriods: boolean, withAxisNotes = true, withChange = true) => series.map((entry) => {
    const cue = lineCues.get(entry.id) ?? null;
    const downColor = !cue && directionDownColor && seriesColorsDirection(entry) ? directionDownColor : null;
    const marker = cue ? `${cellPlot ? cue.glyph : cue.sample} ` : downColor ? DIRECTION_MARKER.text : DOT_MARKER;
    const markerWidth = isDesktopWeb ? cue || downColor ? DOM_LINE_CELLS : DOM_DOT_CELLS : displayWidth(marker);
    const toggleable = !!onToggleSeries && (isSeriesToggleable?.(entry) ?? true);
    const cursorValue = cursorValueById.get(entry.id);
    // A stacked layer reads its own amount, not the top of the stack it is drawn to.
    const legendValue = entry.stacked ? cursorValue?.point?.rawValue ?? null : cursorValue?.value ?? null;
    const latestChange = !showLatestChangePercent || scene?.cursorDate ? ""
      : entry.latestChangeBasisPoints !== undefined ? ` ${formatBasisPoints(entry.latestChangeBasisPoints / 100, 1)}`
      : typeof entry.latestChangePercent === "number" && Number.isFinite(entry.latestChangePercent)
        ? ` ${formatPercentRaw(entry.latestChangePercent)}` : "";
    const changeText = withChange ? latestChange : "";
    const ownDate = valueDates.own.get(entry.id);
    // Carried from an earlier observation: another venue's closed session, a coarser series.
    const carried = !!scene?.cursorDate && !!cursorValue?.carried && cursorValue.value != null;
    // What a futures price counts, beside its number as FUT prints it.
    const statedUnit = entry.points.length > 0 && !formatValue && entry.statedUnit ? ` ${entry.statedUnit}` : "";
    // A statement value names the fiscal period it reports, as FA's columns do.
    const native = cursorValue?.point?.nativeAmount;
    const statementEnd = native ? cursorValue?.point?.observedAt.toISOString().slice(0, 10) : undefined;
    const fiscalPeriod = withFiscalPeriods && cursorValue?.value != null ? cursorValue.point?.fiscalPeriod : undefined;
    const readDate = statementEnd ?? ownDate;
    const valueTail = `${readDate ? ` ${readDate}` : ""}${fiscalPeriod && !statementEnd ? ` ${fiscalPeriod}` : ""}${native && withFiscalPeriods ? ` (${formatCompact(native.value, { locale: language })} ${native.currency})` : ""}${changeText}`;
    const readsRight = entry.points.length > 0 && entry.axis === "right" && leftPanels.has(entry.panelId);
    const axisNote = readsRight && withAxisNotes ? rightAxisNote : "";
    const valueText = entry.points.length === 0
      ? entry.hidden ? "" : chartUiText("no data", language)
      : `${formatLegendSeriesValue(
        entry,
        legendValue,
        formatValue,
        scene,
      )}${statedUnit}${valueTail}${axisNote}`;
    // The tooltip reads a change the row left out, and the axis a series reads against.
    const fullText = [entry.label, valueText].filter(Boolean).join(" ")
      + (entry.points.length > 0 && !changeText ? latestChange : "") + (readsRight && !axisNote ? rightAxisNote : "");
    const details = formatCompositePointDetails(cursorValue?.point);
    const exactTotal = entry.unitGroup.split(":")[0] === "currency-total"
      && cursorValue?.value != null && Number.isFinite(cursorValue.value)
      ? chartUiTemplate("Value {value} {unit}", { value: cursorValue.value, unit: entry.unit }, language) : "";
    const tooltip = [fullText, exactTotal, details].filter(Boolean).join(" · ");
    const shortLabel = withoutListingExchange(entry.compactLabel ?? entry.label);
    const contextText = context ? timeSeriesFieldTextDisplay(context, language) : null;
    const labelHead = entry.label.split(" · ")[0]!;
    const entryContextText = entry.legendContext ? timeSeriesFieldTextDisplay(entry.legendContext, language) : null;
    const metric = entry.legendContext && entryContextText
      && (labelHead.endsWith(` ${entry.legendContext}`) || labelHead.endsWith(` ${entryContextText}`))
      ? entryContextText : null;
    const compact = !context && metric && !shortLabel.endsWith(` ${metric}`) ? `${shortLabel} ${metric}` : shortLabel;
    let compactLabel = compact;
    if (context) {
      for (const suffix of new Set([context, contextText].filter((value): value is string => !!value))) {
        if (compactLabel.endsWith(` ${suffix}`)) {
          compactLabel = compactLabel.slice(0, -suffix.length - 1);
          break;
        }
      }
    }
    const label = context ? compactLabel : entry.label;
    const labelWidth = displayWidth(label);
    const text = [label, valueText].filter(Boolean).join(" ");
    return {
      entry,
      cue,
      downColor,
      marker,
      markerWidth,
      label,
      compactLabel,
      metric,
      text,
      width: Math.max(1, displayWidth(text)) + markerWidth,
      labelWidth,
      valueText,
      statedUnit,
      valueTail,
      axisNote,
      fiscalPeriod,
      changeText,
      toggleable,
      tooltip,
      carried,
    };
  });
  let entries = buildEntries(true);
  type LegendEntry = (typeof entries)[number];
  const otherNames = (target: LegendEntry) => entries.filter((other) => other !== target).map((other) => other.compactLabel);
  const labelParts = (target: LegendEntry, label: string) => {
    const suffix = !context && target.metric && label.endsWith(` ${target.metric}`) ? ` ${target.metric}` : "";
    return { name: suffix ? label.slice(0, -suffix.length) : label, suffix };
  };
  const cutEntryLabel = (target: LegendEntry, label: string, budget: number) => {
    const { name, suffix } = labelParts(target, label);
    return wholeWordsCut(name, budget - displayWidth(suffix), otherNames(target)) + suffix;
  };
  const setEntryLabel = (target: LegendEntry, label: string, labelWidth: number) => {
    target.label = label;
    const shown = cutEntryLabel(target, label, labelWidth);
    target.labelWidth = displayWidth(shown);
    target.text = [shown, target.valueText].filter(Boolean).join(" ");
    target.width = Math.max(1, displayWidth(target.text)) + target.markerWidth;
  };
  const measureSeriesWidth = () => entries.reduce(
    (total, entry, index) => total + entry.width + (index > 0 ? 1 : 0),
    0,
  );
  // One cell in from the pane border, so the first marker and the legend text
  // line up with the query bar and tables above and below the chart.
  const inset = width > 1 ? 1 : 0;
  const leadWidth = lead ? displayWidth(lead) + 1 : 0;
  if (measureSeriesWidth() > width - inset - leadWidth - (accessory ? accessoryWidth ?? 14 : 0)) {
    context = sharedLegendContext(series, language);
    if (context) entries = buildEntries(true);
  }
  const contextLabel = context ? timeSeriesFieldTextDisplay(context, language) : null;
  const contextWidth = contextLabel ? displayWidth(contextLabel) + 1 : 0;
  const innerWidth = Math.max(0, width - inset - leadWidth - contextWidth);
  const resolvedAccessoryWidth = accessory
    ? Math.max(1, Math.min(innerWidth, Math.floor(accessoryWidth ?? 14)))
    : 0;
  const reservedAccessoryGap = accessory && innerWidth > resolvedAccessoryWidth ? 1 : 0;
  const foldedText = foldedCount > 0 ? `+${foldedCount}` : null;
  const foldedWidth = foldedText ? displayWidth(foldedText) + 1 : 0;
  // The cursor date lives on the time axis, where the crosshair points at it.
  const widthBeforeAccessory = Math.max(0, innerWidth - resolvedAccessoryWidth - reservedAccessoryGap - foldedWidth);
  // Names get the room the row has. When it overflows, every name drops its
  // listing exchange (and a company's field, compactLabel) together, so the
  // row reads in one form; then the widest name loses its last words first,
  // never a word cut through: one word stays whole, and "Bab el-Mandeb" reads "Bab…".
  // The value (including its sign/unit) always stays intact. A name is cut no
  // shorter than tells it from the others ("IV…" beside "IV 90d" would not)
  // while the row fits so; if it does not, the row wraps where the chart gives
  // it rows. With one row, names go to their first word before a value goes,
  // and past that the row keeps the old 30-cell entries and scrolls.
  // Worked out once per entry and name: the shrink loops below ask on every
  // step, and the legend lays out again on every cursor move.
  const shortestNames = new WeakMap<LegendEntry, Map<string, string>>();
  const shortestName = (entry: LegendEntry, apart: boolean, label = entry.label) => {
    let known = shortestNames.get(entry);
    if (!known) shortestNames.set(entry, known = new Map());
    const key = `${apart ? "apart" : "first"}:${label}`;
    let name = known.get(key);
    if (name === undefined) {
      const parts = labelParts(entry, label);
      name = (apart ? shortestLegendNameAmong(parts.name, otherNames(entry)) : shortestLegendName(parts.name)) + parts.suffix;
      known.set(key, name);
    }
    return name;
  };
  const minimumWidthOf = (list: LegendEntry[], apart = false) => list.reduce((total, entry, index) => {
    const name = shortestName(entry, apart, entry.compactLabel);
    const text = [name, entry.valueText].filter(Boolean).join(" ");
    return total + Math.max(1, displayWidth(text)) + entry.markerWidth + (index > 0 ? 1 : 0);
  }, 0);
  // A fiscal period is context beside a value. Where it would push the row past
  // what fits with every name at a fragment, the row reads as it did without
  // them (the tooltip keeps the period's dates) and does not scroll a value away.
  let withPeriods = true;
  if (entries.some(({ fiscalPeriod }) => fiscalPeriod) && minimumWidthOf(entries) > widthBeforeAccessory) {
    withPeriods = false;
    entries = buildEntries(false);
  }
  // The latest change goes the same way, whole: names lose words before it does, entries take the lines the chart
  // gives the legend, and past that it stays in the tooltip rather than read cut (`$312.34 +3.82` beside a price
  // reads as a price move, not a percent). The least an entry takes is its name with a compact form at its first
  // word whole, as the rows below cut it, and any other at its shortest fragment.
  const leastWidth = (entry: LegendEntry) => {
    const { name, suffix } = labelParts(entry, entry.compactLabel);
    const least = entry.entry.compactLabel ? (nameWords(name)[0] ?? name) + suffix : shortestName(entry, false, entry.compactLabel);
    return Math.max(1, displayWidth([least, entry.valueText].filter(Boolean).join(" "))) + entry.markerWidth;
  };
  const fitsGivenLines = (list: LegendEntry[]) => {
    const widths = list.map(leastWidth);
    return widths.every((entryWidth) => entryWidth <= widthBeforeAccessory)
      && packLegendLines(widths, widthBeforeAccessory).length <= Math.max(1, rows);
  };
  let withChange = true;
  if (entries.some(({ changeText }) => changeText) && !fitsGivenLines(entries)) {
    withChange = false;
    entries = buildEntries(withPeriods, true, false);
  }
  // Which axis a series reads against is what tells two scales apart: names lose words before it goes, and past what
  // fits with every name at its first word it stays in the tooltip.
  if (entries.some(({ axisNote }) => axisNote) && minimumWidthOf(entries) > widthBeforeAccessory) {
    entries = buildEntries(withPeriods, false, withChange);
  }
  if (entries.some((entry) => entry.entry.compactLabel) && measureSeriesWidth() > widthBeforeAccessory) {
    for (const entry of entries) setEntryLabel(entry, entry.compactLabel, displayWidth(entry.compactLabel));
    if (measureSeriesWidth() > widthBeforeAccessory) {
      for (const entry of entries) {
        if (!entry.entry.compactLabel) continue;
        const { name, suffix } = labelParts(entry, entry.compactLabel);
        entry.compactLabel = (nameWords(name)[0] ?? name) + suffix;
        setEntryLabel(entry, entry.compactLabel, displayWidth(entry.compactLabel));
      }
    }
  }
  const fitsOneLine = minimumWidthOf(entries, true) <= widthBeforeAccessory;
  // Entries that cannot share a line even with names cut to fragments wrap onto
  // more lines when the chart gives them room, each whole, its name only cut
  // past a line's width; with one line they keep the old 30-cell entries and scroll.
  // Either way a name loses whole words, as on one line.
  let lines: number[][] | null = null;
  let wantedRows = 1;
  if (!fitsOneLine) {
    const wrappedLabelWidth = (entry: LegendEntry) => Math.min(
      displayWidth(entry.compactLabel),
      Math.max(1, widthBeforeAccessory - entry.markerWidth - (entry.valueText ? displayWidth(entry.valueText) + 1 : 0)),
    );
    const wrappedWidths = entries.map((entry) => entry.markerWidth + Math.max(1, displayWidth(
      [cutEntryLabel(entry, entry.compactLabel, wrappedLabelWidth(entry)), entry.valueText].filter(Boolean).join(" "),
    )));
    wantedRows = packLegendLines(wrappedWidths, widthBeforeAccessory).length;
    if (rows > 1) {
      for (const entry of entries) setEntryLabel(entry, entry.compactLabel, wrappedLabelWidth(entry));
      lines = packLegendLines(wrappedWidths, widthBeforeAccessory, rows);
      // More entries than the lines hold: they share the lines as they do with every name cut to the
      // widest that fits them all, then each line's names lose words, widest first, until the line
      // fits, before any value or unit leaves the view. A line that has no room even with every name
      // at its first word keeps its names and scrolls.
      if (wantedRows > rows) {
        const widest = Math.max(...entries.map((entry) => entry.labelWidth));
        for (let cap = widest - 1; cap >= 1; cap -= 1) {
          const packed = packLegendLines(entries.map((entry) => entry.markerWidth + Math.max(1, displayWidth(
            [cutEntryLabel(entry, entry.compactLabel, Math.min(cap, wrappedLabelWidth(entry))), entry.valueText].filter(Boolean).join(" "),
          ))), widthBeforeAccessory);
          if (packed.length <= rows) {
            lines = packed;
            break;
          }
        }
      }
      for (const line of lines) {
        const lineEntries = line.map((index) => entries[index]!);
        if (minimumWidthOf(lineEntries) > widthBeforeAccessory) continue;
        const apart = minimumWidthOf(lineEntries, true) <= widthBeforeAccessory;
        while (line.reduce((total, index, position) => total + entries[index]!.width + (position > 0 ? 1 : 0), 0) > widthBeforeAccessory) {
          const shrinkable = lineEntries
            .filter((entry) => entry.labelWidth > displayWidth(shortestName(entry, apart)))
            .sort((left, right) => right.labelWidth - left.labelWidth)[0];
          if (!shrinkable) break;
          setEntryLabel(shrinkable, shrinkable.label, shrinkable.labelWidth - 1);
        }
      }
    }
  }
  const idle = !scene?.cursorDate;
  useEffect(() => {
    if (idle) onWantedRowsChange?.(wantedRows);
  }, [idle, onWantedRowsChange, wantedRows]);
  if (fitsOneLine || (!lines && minimumWidthOf(entries) <= widthBeforeAccessory)) {
    while (measureSeriesWidth() > widthBeforeAccessory) {
      const shrinkable = entries
        .filter((entry) => entry.label !== entry.compactLabel || entry.labelWidth > displayWidth(shortestName(entry, fitsOneLine)))
        .sort((left, right) => right.labelWidth - left.labelWidth)[0];
      if (!shrinkable) break;
      if (shrinkable.label !== shrinkable.compactLabel) {
        // One form across the row: every name takes its compact form together, never one beside the others' full ones.
        for (const entry of entries) {
          if (entry.label !== entry.compactLabel) {
            setEntryLabel(entry, entry.compactLabel, Math.min(entry.labelWidth, displayWidth(entry.compactLabel)));
          }
        }
      } else {
        setEntryLabel(shrinkable, shrinkable.label, shrinkable.labelWidth - 1);
      }
    }
  } else if (!lines) {
    for (const entry of entries) {
      const budget = Math.max(0, 30 - (entry.valueText ? displayWidth(entry.valueText) + 1 : 0));
      if (entry.labelWidth > budget) setEntryLabel(entry, entry.compactLabel, budget);
    }
  }
  const lineWidth = (line: readonly number[]) => line.reduce(
    (total, index, position) => total + entries[index]!.width + (position > 0 ? 1 : 0),
    0,
  );
  const desiredSeriesWidth = lines ? lineWidth(lines.at(-1)!) : measureSeriesWidth();
  const seriesWidth = lines ? widthBeforeAccessory : Math.min(desiredSeriesWidth, widthBeforeAccessory);
  const accessorySpacerWidth = accessory
    ? Math.max(reservedAccessoryGap, innerWidth - seriesWidth - foldedWidth - resolvedAccessoryWidth)
    : 0;
  // The line that scrolls is the one line, or a wrapped legend's last: the series keys bring an entry past its
  // edge into view, and an entry on a line above brings it back to its start.
  const scrollingLine = lines ? lines.at(-1)! : entries.map((_, index) => index);
  const keyboardPosition = keyboardIndex === null || keyboardIndex === undefined ? -1 : scrollingLine.indexOf(keyboardIndex);
  const keyboardEntryStart = keyboardIndex === null || keyboardIndex === undefined || !entries[keyboardIndex]
    ? null
    : keyboardPosition < 0 ? 0 : lineWidth(scrollingLine.slice(0, keyboardPosition)) + (keyboardPosition > 0 ? 1 : 0);
  const keyboardEntryEnd = keyboardEntryStart === null
    ? null
    : keyboardEntryStart + (keyboardPosition < 0 ? 0 : entries[keyboardIndex!]!.width);

  useEffect(() => {
    if (keyboardEntryStart === null || keyboardEntryEnd === null) return;
    const scrollBox = scrollRef.current;
    const viewportWidth = scrollBox?.viewport?.width || scrollBox?.width || seriesWidth;
    if (!scrollBox || viewportWidth <= 0) return;
    const currentLeft = scrollBox.scrollLeft ?? 0;
    const nextLeft = keyboardEntryStart < currentLeft
      ? keyboardEntryStart
      : keyboardEntryEnd > currentLeft + viewportWidth
        ? keyboardEntryEnd - viewportWidth
        : currentLeft;
    if (nextLeft === currentLeft) return;
    scrollBox.scrollLeft = nextLeft;
    scrollBox.scrollTo({ x: nextLeft, y: scrollBox.scrollTop });
  }, [keyboardEntryEnd, keyboardEntryStart, seriesWidth]);
  const handleMouseScroll = (event?: {
    preventDefault?: () => void;
    stopPropagation?: () => void;
    scroll?: { direction?: string; delta?: number };
  }) => {
    const direction = event?.scroll?.direction;
    const scrollBox = scrollRef.current;
    const viewportWidth = scrollBox?.viewport?.width || scrollBox?.width || 0;
    const contentWidth = Math.max(desiredSeriesWidth, scrollBox?.scrollWidth ?? 0);
    if (!direction || !scrollBox || viewportWidth <= 0 || contentWidth <= viewportWidth) return;

    event.preventDefault?.();
    event.stopPropagation?.();
    const rawDelta = Math.abs(event.scroll?.delta ?? 1);
    const deltaCells = Math.max(1, Math.round(rawDelta / LEGEND_WHEEL_DELTA_PER_CELL));
    const directionSign = direction === "right" || direction === "down" ? 1 : -1;
    const nextLeft = Math.max(
      0,
      Math.min(
        contentWidth - viewportWidth,
        (scrollBox.scrollLeft ?? 0) + directionSign * deltaCells,
      ),
    );
    scrollBox.scrollLeft = nextLeft;
    scrollBox.scrollTo({ x: nextLeft, y: scrollBox.scrollTop });
  };
  const renderEntry = (
    { entry, cue, downColor, marker, text, statedUnit, valueTail, axisNote, toggleable, tooltip, carried, width: entryWidth }: LegendEntry,
    index: number,
  ) => {
    const entryVisible = visibleSeriesIds.has(entry.id);
    // The axis note ends the text whenever it is there, after the value's own tail: both dim, as the unit is.
    const noteAt = axisNote && text.endsWith(axisNote) ? text.length - axisNote.length : text.length;
    const unitAt = statedUnit ? noteAt - statedUnit.length - valueTail.length : -1;
    return (
      <Box
        key={entry.id}
        flexDirection="row"
        alignItems="center"
        width={entryWidth}
        height={1}
        flexShrink={0}
        overflow="hidden"
        backgroundColor={keyboardIndex === index ? themeColors.selected : undefined}
        hoverBackgroundColor={toggleable ? hoverBg() : undefined}
        onMouseDown={toggleable ? (event: ChartMouseEvent) => {
          onActivate?.();
          consumeChartMouseEvent(event);
          onToggleSeries?.(entry.id);
        } : undefined}
        cursor={toggleable ? "pointer" : undefined}
        data-gloom-interactive={toggleable ? "true" : undefined}
        data-gloom-role="composite-chart-legend-series"
        data-gloom-label={`${toggleable
          ? `${chartUiText(entryVisible ? "Hide" : "Show", language)} `
          : ""}${tooltip}`}
        data-visible={entryVisible ? "true" : "false"}
        data-carried={carried ? "true" : undefined}
        title={isDesktopWeb ? tooltip : undefined}
      >
        {isDesktopWeb ? (
          <CompositeSeriesSwatch series={entry} cue={cue} downColor={downColor} filled={entryVisible} />
        ) : downColor && entryVisible ? (
          <Text>
            <Span fg={entry.color}>{DIRECTION_MARKER.up}</Span>
            <Span fg={downColor}>{DIRECTION_MARKER.down}</Span>
            {" "}
          </Text>
        ) : (
          <Text fg={entryVisible ? entry.color : themeColors.textMuted}>{marker}</Text>
        )}
        {/* The filled/hollow marker already says whether a series is
            shown; the word only repeated it in every legend slot. */}
        <Text fg={entryVisible && !carried ? themeColors.text : themeColors.textDim}>
          {unitAt >= 0 ? (
            <>
              {text.slice(0, unitAt)}
              <Span fg={themeColors.textDim}>{statedUnit}</Span>
              {valueTail}
              {noteAt < text.length ? <Span fg={themeColors.textDim}>{text.slice(noteAt)}</Span> : null}
            </>
          ) : noteAt < text.length ? (
            <>
              {text.slice(0, noteAt)}
              <Span fg={themeColors.textDim}>{text.slice(noteAt)}</Span>
            </>
          ) : text}
        </Text>
      </Box>
    );
  };
  const scrollLine = (line: number[] | null, key: string | number, ref: typeof scrollRef | undefined) => {
    const lineEntries = line ? line.map((index) => entries[index]!) : entries;
    const contentWidth = line ? lineWidth(line) : desiredSeriesWidth;
    // More entries than the line holds: it ends on a whole one and counts the ones past it, which the wheel and the
    // series keys bring into view.
    const fit = ref && !collapsed ? fitLegendLine(lineEntries.map((entry) => entry.width), seriesWidth) : null;
    const count = fit ? `+${fit.more}` : "";
    return (
      <Box key={key} flexDirection="row" width={seriesWidth} height={1} flexShrink={0}>
        <ScrollBox
          ref={ref}
          width={fit ? fit.width : seriesWidth}
          height={1}
          flexShrink={0}
          scrollX
          focusable={false}
          horizontalScrollbarOptions={{ visible: false }}
          onMouseScroll={ref ? handleMouseScroll : undefined}
          data-gloom-role="composite-chart-legend-scroll"
        >
          <Box flexDirection="row" width={contentWidth} height={1} gap={1}>
            {line ? line.map((index) => renderEntry(entries[index]!, index)) : entries.map(renderEntry)}
          </Box>
        </ScrollBox>
        {fit ? (
          <Box width={fit.countWidth} height={1} flexShrink={0} paddingLeft={fit.countWidth > displayWidth(count) ? 1 : 0}
            data-gloom-role="composite-chart-legend-count" title={lineEntries.slice(fit.shown).map(({ entry }) => entry.label).join(" · ")}>
            <Text fg={themeColors.textDim}>{count}</Text>
          </Box>
        ) : null}
      </Box>
    );
  };
  const lineCount = lines?.length ?? 1;
  const foldLabel = foldedCount > 0
    ? chartUiTemplate("Show {count} more series ({key})", { count: foldedCount, key: foldKey }, language)
    : chartUiTemplate("Collapse the legend to its first series ({key})", { key: foldKey }, language);
  const pressFold = (event: ChartMouseEvent) => {
    consumeChartMouseEvent(event);
    onToggleCollapsed?.();
  };
  return (
    <Box
      flexDirection="row"
      alignItems={lines ? "flex-start" : "flex-end"}
      width={width}
      height={lineCount}
      paddingLeft={inset}
      position="relative"
      overflow="visible"
      // Accessory dropdowns must escape above the sibling drawing toolbar.
      zIndex={accessory ? 40 : 20}
      data-gloom-role="composite-chart-legend"
      data-gloom-reveal-scope="true"
      data-collapsed={foldedCount > 0 ? "true" : undefined}
    >
      {/* The chevron sits in the inset, so it moves nothing: folded it always
          shows, open it shows under the pointer (the terminal has Shift+L). */}
      {onToggleCollapsed && inset > 0 && (foldedCount > 0 || isDesktopWeb) ? (
        <Box
          position="absolute"
          left={0}
          top={0}
          width={inset}
          height={1}
          zIndex={22}
          alignItems="center"
          justifyContent="center"
          hoverBackgroundColor={hoverBg()}
          onMouseDown={pressFold}
          cursor="pointer"
          data-gloom-interactive="true"
          data-gloom-role="composite-chart-legend-toggle"
          data-gloom-label={foldLabel}
          data-gloom-reveal={foldedCount > 0 ? undefined : "hover"}
          title={isDesktopWeb ? foldLabel : undefined}
          role={isDesktopWeb ? "button" : undefined}
          aria-label={isDesktopWeb ? foldLabel : undefined}
          aria-expanded={isDesktopWeb ? foldedCount === 0 : undefined}
        >
          <DisclosureMarker expanded={foldedCount === 0} color={themeColors.textDim} />
        </Box>
      ) : null}
      {lead ? (
        <Box width={leadWidth} height={1} flexShrink={0} data-gloom-role="composite-chart-legend-date">
          <Text fg={themeColors.textMuted}>{lead}</Text>
        </Box>
      ) : null}
      {contextLabel ? (
        <Box width={contextWidth} height={1} flexShrink={0} data-gloom-role="composite-chart-legend-context">
          <Text fg={themeColors.textMuted}>{contextLabel}</Text>
        </Box>
      ) : null}
      {seriesWidth > 0 && lines ? (
        <Box flexDirection="column" width={seriesWidth} height={lineCount} flexShrink={0}>
          {lines.map((line, index) => scrollLine(line, index, index === lines!.length - 1 ? scrollRef : undefined))}
        </Box>
      ) : seriesWidth > 0 ? scrollLine(null, "line", scrollRef) : null}
      {foldedText ? (
        <Box
          flexDirection="row"
          width={foldedWidth}
          height={1}
          flexShrink={0}
          paddingLeft={1}
          data-gloom-role="composite-chart-legend-more"
        >
          <Box
            height={1}
            flexShrink={0}
            hoverBackgroundColor={onToggleCollapsed ? hoverBg() : undefined}
            onMouseDown={onToggleCollapsed ? pressFold : undefined}
            cursor={onToggleCollapsed ? "pointer" : undefined}
            data-gloom-interactive={onToggleCollapsed ? "true" : undefined}
            data-gloom-label={foldLabel}
            title={isDesktopWeb ? foldLabel : undefined}
          >
            <Text fg={themeColors.textDim}>{foldedText}</Text>
          </Box>
        </Box>
      ) : null}
      {accessorySpacerWidth > 0 ? (
        <Box width={accessorySpacerWidth} flexShrink={0} />
      ) : null}
      {accessory ? (
        <Box
          position="relative"
          width={resolvedAccessoryWidth}
          flexShrink={0}
          height={1}
          overflow="visible"
          zIndex={21}
        >
          {accessory}
        </Box>
      ) : null}
    </Box>
  );
}
