import type { ChartSurfaceProps } from "../../../ui";
import { getLanguage } from "../../../i18n";
import type { NativeChartBitmap } from "../native/chart-rasterizer";
import {
  axisResultCache,
  compositeAxisTagFormatter,
  compositeAxisTicks,
  formatCompositeAxisValue,
  isCurrencyTotal,
  type CompositeAxisValueFormatter,
} from "./format";
import { projectCompositeValue, unprojectCompositeValue } from "./scene";
import type { CompositeAxisDomain, CompositeChartScene, CompositePanelScene } from "./types";
import { isOhlcSeriesStyle } from "../../../time-series/spec";

/**
 * The crosshair, and a marker where it crosses each line: hollow where the line has no observation at
 * the cursor's time and carries its last one.
 */
export function resolvePanelCrosshair(
  panel: CompositePanelScene,
  bitmap: NativeChartBitmap | null,
  scene: Pick<CompositeChartScene, "cursorXRatio" | "cursorValues">,
  cursorYRatio: number | null,
  color: string,
): ChartSurfaceProps["crosshair"] {
  const cursorXRatio = scene.cursorXRatio;
  if (!bitmap || cursorXRatio === null) return null;
  const values = new Map(scene.cursorValues.map((entry) => [entry.seriesId, entry] as const));
  const markers = panel.series.flatMap((series) => {
    const cursor = values.get(series.source.id);
    const domain = panel.axes[series.source.axis];
    if (!cursor || cursor.value === null || !domain || series.source.style === "columns" || series.source.profile) return [];
    const yRatio = projectCompositeValue(cursor.value, domain);
    if (yRatio === null || yRatio < 0 || yRatio > 1) return [];
    return [{
      pixelY: yRatio * Math.max(bitmap.height - 1, 0),
      color: series.source.color,
      ...(cursor.carried ? { hollow: true } : {}),
    }];
  });
  return {
    pixelX: cursorXRatio * Math.max(bitmap.width - 1, 0),
    pixelY: cursorYRatio === null ? null : cursorYRatio * Math.max(bitmap.height - 1, 0),
    color,
    markers,
  };
}

export interface SeriesAxisTag {
  seriesId: string;
  seriesLabel: string;
  side: "left" | "right";
  value: number;
  label: string;
  color: string;
  yRatio: number;
  carried: boolean;
}

/** Each observation belongs to its own axis, never to the pointer's height. */
export function resolveSeriesAxisTags(
  panel: CompositePanelScene,
  scene: Pick<CompositeChartScene, "cursorXRatio" | "cursorValues">,
  format?: CompositeAxisValueFormatter,
): SeriesAxisTag[] {
  if (scene.cursorXRatio === null) return [];
  const values = new Map(scene.cursorValues.map((entry) => [entry.seriesId, entry]));
  return panel.series.flatMap(({ source }) => {
    const cursor = values.get(source.id);
    const domain = panel.axes[source.axis];
    if (source.hidden || !domain || cursor?.value == null) return [];
    const yRatio = projectCompositeValue(cursor.value, domain);
    // An axis scaled by hand tags only the values it shows.
    if (yRatio === null || (domain.manual && (yRatio < 0 || yRatio > 1))) return [];
    return [{
      seriesId: source.id,
      seriesLabel: source.label,
      side: source.axis,
      value: cursor.value,
      label: compositeAxisTagFormatter(format)(cursor.value, domain),
      // A column below zero is drawn in its negative colour, and so is its tag.
      color: cursor.value < 0 && source.negativeColor ? source.negativeColor : source.color,
      yRatio,
      carried: !!cursor.carried,
    }];
  });
}

export function axisLabelRows(lines: string[]): ReadonlyMap<number, string> {
  return new Map(lines.flatMap((line, row) => {
    const label = line.trim();
    return label ? [[row, label] as const] : [];
  }));
}

export function cursorAxisLabel(
  panel: CompositePanelScene,
  side: "left" | "right",
  cursorYRatio: number | null,
  format?: CompositeAxisValueFormatter,
): string | null {
  const domain = panel.axes[side];
  if (!domain || cursorYRatio === null) return null;
  const value = unprojectCompositeValue(cursorYRatio, domain);
  if (value === null) return null;
  return compositeAxisTagFormatter(format)(value, domain);
}

export const MINIMUM_AXIS_LABEL_WIDTH = 3;

/** Reserve cursor precision even when the tick values are round numbers. */
export function compositeAxisLabelWidth(
  domain: CompositeAxisDomain | undefined,
  format: CompositeAxisValueFormatter | undefined,
  includeCursor: boolean,
): number {
  if (!domain) return 0;
  // With no formatter of its own the cursor reads in cursor precision, so
  // the default formatter is not the same as no formatter.
  const key = `${includeCursor ? "cursor" : ""}:${format ? "" : "default"}:${getLanguage()}`;
  return cachedLabelWidths(domain, format ?? formatCompositeAxisValue, key, () => axisLabelWidth(domain, format, includeCursor));
}

const cachedLabelWidths = axisResultCache<number>();

function axisLabelWidth(
  domain: CompositeAxisDomain,
  format: CompositeAxisValueFormatter | undefined,
  includeCursor: boolean,
): number {
  const ticks = compositeAxisTicks(domain, format);
  const labels = ticks.map((tick) => tick.label);
  if (includeCursor) {
    const cursorFormat = compositeAxisTagFormatter(format);
    // The ends of the axis can be longer than any tick on it: -172k below ticks of 0 and 200k.
    labels.push(cursorFormat(domain.min, domain), cursorFormat(domain.max, domain));
    for (const { value } of ticks) {
      labels.push(cursorFormat(value, domain));
      // Totals use two decimals at their compact scale; prices can use four
      // below one currency unit. Probe those digits without changing the data.
      const scale = isCurrencyTotal(domain.unit, domain.unitGroup)
        ? 10 ** Math.max(0, Math.min(12, Math.floor(Math.log10(Math.abs(value) || 1) / 3) * 3))
        : Math.abs(value) > 0 && Math.abs(value) < 0.01
          ? 10 ** Math.floor(Math.log10(Math.abs(value))) : 1;
      const precisionValue = (value < 0 ? -1 : 1) * (Math.floor(Math.abs(value) / scale) + 0.1234) * scale;
      labels.push(cursorFormat(precisionValue, domain));
    }
  }
  return labels.reduce((widest, label) => Math.max(widest, [...label].length), 0);
}


export function resolveSeriesCursorYRatio(
  panel: CompositePanelScene,
  scene: CompositeChartScene,
): number | null {
  for (const series of panel.series) {
    const value = scene.cursorValues.find(
      (entry) => entry.seriesId === series.source.id,
    )?.value ?? null;
    const domain = panel.axes[series.source.axis];
    if (value === null || !domain) continue;
    const yRatio = projectCompositeValue(value, domain);
    if (yRatio !== null) return yRatio;
  }
  return null;
}

/** The one colour a line is drawn in; null for one drawn in two (candles, volume by its bar's direction, a histogram with its own colour below zero). */
function singleColor(series: CompositePanelScene["series"][number]): string | null {
  const { style, color, negativeColor, unitGroup } = series.source;
  return isOhlcSeriesStyle(style) || unitGroup === "volume" || (negativeColor && negativeColor !== color) ? null : color;
}

/**
 * The colour an axis's labels are drawn in. The chart's first axis (its top
 * panel's left, or its right where it has no left) is `neutral`; any other,
 * a second scale beside it or a lower panel's, takes its lines' colour where
 * they are drawn in one, so each line is read against the axis in its colour,
 * as its cursor tag is. An axis lines of several colours share stays
 * `neutral`: the legend tells them apart.
 */
export function compositeAxisLabelColor(
  scene: Pick<CompositeChartScene, "panels">,
  panel: CompositePanelScene,
  side: "left" | "right",
  neutral: string,
): string {
  const domain = panel.axes[side];
  const first = scene.panels[0];
  if (!domain || !first || (panel.id === first.id && side === (first.axes.left ? "left" : "right"))) return neutral;
  const colors = new Set(panel.series.filter((series) => domain.seriesIds.includes(series.source.id)).map(singleColor));
  const [color] = colors;
  return colors.size === 1 && color ? color : neutral;
}
