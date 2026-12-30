import { describe, expect, test } from "bun:test";
import type { TimeSeriesPoint } from "../../../time-series/types";
import {
  allocateCompositePanelHeights,
  applyCompositeChartCursor,
  buildCompositeChartScene,
  heikinAshiPoints,
  projectCompositeValue,
  resizeCompositePanel,
  resolveCompositeCursorDate,
  unprojectCompositeValue,
} from "./scene";
import { buildCompositeColumnLayout } from "./column-layout";
import { createTabCursorLink } from "../../../state/app/tab-cursor";
import {
  compositeAxisTicks,
  compositeGridRatios,
  fitCompositeAxisLabel,
  formatCompositeAxisValue,
  formatCompositeCursorValue,
  formatCompositePinnedStamp,
  formatCompositeSeriesValue,
} from "./format";
import { compositeAxisLabelWidth } from "./panel-labels";
import { renderCompositeAxisText } from "./text-renderer";
import { COMPOSITE_RIGHT_OFFSET_RATIO } from "./time-scale";
import { getLanguage, setLanguage } from "../../../i18n";
import { buildCompositeTimeAxisLayout, buildCompositeViewportTimeAxisLayout } from "./time-axis";
import { createTestResolvedSeries as series, createTestSeriesPoint as point } from "../../../test-support/time-series";
import { MAX_CHART_SERIES } from "../../../time-series/spec";
import { displayWidth } from "../../../utils/format";
import { fitLegendLine } from "./chart-layout";
import { assignSeriesLineCues } from "./series-cues";

test("narrow time axes position ticks in display cells across New Year", () => {
  const language = getLanguage();
  const viewport = { start: new Date("2026-12-29T00:00Z"), end: new Date("2027-01-03T00:00Z") };
  try {
    for (const locale of ["zh-CN", "zh-TW", "en"] as const) {
      setLanguage(locale);
      const axis = buildCompositeViewportTimeAxisLayout(viewport, 38);
      expect(displayWidth(axis.text)).toBe(38);
      expect(axis.ticks.length).toBeGreaterThanOrEqual(2);
      for (const tick of axis.ticks) expect(tick.end - tick.start + 1).toBe(displayWidth(tick.label));
    }
  } finally {
    setLanguage(language);
  }
});

test("a constrained percentage axis keeps a nonzero signed value and its unit", () => {
  expect(fitCompositeAxisLabel("0.04000001%", 5)).toBe("0.04%");
  expect(fitCompositeAxisLabel("-0.04000001%", 6)).toBe("-0.04%");
  expect(fitCompositeAxisLabel("-0.00000042%", 6)).toBe("-4e-7%");
  expect(fitCompositeAxisLabel("$1,234.56", 6)).toBe("…");
});

/** Ratio the newest observation lands on once the right offset is reserved. */
const NEWEST_X_RATIO = 1 / (1 + COMPOSITE_RIGHT_OFFSET_RATIO);

describe("composite chart scene", () => {
  test("profiles only the bars in view and reads the point of control in the legend", () => {
    const bar = (date: string, high: number, low: number, volume: number): TimeSeriesPoint => ({
      ...point(date, low), high, low, close: low, volume,
    });
    const bars = [bar("2026-01-02", 200, 190, 1_000), bar("2026-01-05", 101, 100, 10), bar("2026-01-06", 102, 101, 30)];
    const price = series({ id: "price", points: bars });
    const profile = series({ id: "profile", points: bars, profile: { rows: 2 } });
    const scene = buildCompositeChartScene([price, profile], [{ id: "main" }], {
      width: 100, height: 20, viewport: { start: new Date("2026-01-05"), end: new Date("2026-01-06") },
    })!;
    const panel = scene.panels[0]!;
    // The January 2 bar is out of view, so the profile spans 100 to 102 only.
    expect(panel.volumeProfile?.rows.map((row) => row.volume)).toEqual([10, 30]);
    expect(panel.volumeProfile?.poc).toBe(101.5);
    expect(panel.series.find((entry) => entry.source.id === "profile")?.points).toEqual([]);
    expect(scene.cursorValues.find((entry) => entry.seriesId === "profile")?.value).toBe(101.5);
  });

  test("default legend stays inside the viewport when the right buffer contains a newer observation", () => {
    const margin = series({ id: "margin", unit: "%", unitGroup: "percent", points: [
      point("2024-06-30", 44.64), point("2025-06-30", 45.62), point("2026-06-30", 46.78),
    ] });
    const options = { width: 100, height: 20, viewport: {
      start: new Date("2016-01-01"), end: new Date("2025-12-31T23:59:59.999Z"),
    } };
    const scene = buildCompositeChartScene([margin], [{ id: "main" }], options)!;
    // The navigation buffer remains available to draw and inspect explicitly.
    expect(scene.panels[0]?.series[0]?.points.at(-1)?.value).toBe(46.78);
    expect(scene.cursorValues[0]?.value).toBe(45.62);
    const hovered = applyCompositeChartCursor(scene, new Date("2024-06-30"));
    expect(hovered.cursorValues[0]?.value).toBe(44.64);
    const cleared = applyCompositeChartCursor(hovered, null);
    expect(cleared.cursorValues[0]?.value).toBe(45.62);
    expect(cleared.panels).toBe(scene.panels);
    const navigated = buildCompositeChartScene([margin], [{ id: "main" }], {
      ...options, viewport: { start: new Date("2025-01-01"), end: new Date("2026-12-31") },
    })!;
    expect(navigated.cursorValues[0]?.value).toBe(46.78);
    expect(margin.points).toHaveLength(3);
  });

  test("an empty default window cannot borrow a value from either side of its bounds", () => {
    const options = { width: 100, height: 20, viewport: {
      start: new Date("2016-01-01"), end: new Date("2025-12-31T23:59:59.999Z"),
    } };
    for (const date of ["2015-12-31", "2026-06-30"]) {
      const scene = buildCompositeChartScene([series({ id: "outside", points: [point(date, 99)] })], [{ id: "main" }], options)!;
      expect(scene.cursorValues.every((entry) => entry.value === null)).toBe(true);
      const hovered = applyCompositeChartCursor(scene, new Date("2020-01-01"));
      expect(applyCompositeChartCursor(hovered, null).cursorValues.every((entry) => entry.value === null)).toBe(true);
    }
  });

  test("explicit research windows bound marks and hover while keeping source data available for navigation", () => {
    const margin = series({ id: "margin", style: "columns", points: [
      point("2025-06-30", 45.62), point("2026-06-30", 46.78),
    ] });
    const options = { width: 100, height: 20, clipToViewport: true, viewport: {
      start: new Date("2016-01-01"), end: new Date("2025-12-31T23:59:59.999Z"),
    } };
    const scene = buildCompositeChartScene([margin], [{ id: "main" }], options)!;
    expect(scene.panels[0]?.series[0]?.points.map((entry) => entry.value)).toEqual([45.62]);
    expect(scene.dates.every((date) => date <= options.viewport.end)).toBe(true);
    expect(applyCompositeChartCursor(scene, new Date("2026-06-30")).cursorValues[0]?.value).toBe(45.62);
    const navigated = buildCompositeChartScene([margin], [{ id: "main" }], {
      ...options, viewport: { start: new Date("2025-01-01"), end: new Date("2026-12-31") },
    })!;
    expect(navigated.panels[0]?.series[0]?.points.map((entry) => entry.value)).toEqual([45.62, 46.78]);
    expect(margin.points).toHaveLength(2);
    // Ordinary market charts retain their right offset and newest observation.
    const ordinary = buildCompositeChartScene([margin], [{ id: "main" }], { width: 100, height: 20 })!;
    expect(ordinary.panels[0]?.series[0]?.points.at(-1)?.value).toBe(46.78);
    expect(ordinary.panels[0]?.series[0]?.points.at(-1)?.xRatio).toBeCloseTo(NEWEST_X_RATIO);
  });

  test("keeps a panel and its height while its series has no observations in view", () => {
    const price = series({
      id: "price",
      points: [point("2025-01-01", 90), point("2025-01-02", 95), point("2025-01-03", 110)],
    });
    const volume = series({
      id: "volume",
      panelId: "volume",
      style: "columns",
      unit: "shares",
      unitGroup: "volume",
      points: [point("2025-01-01", 1_000), point("2025-01-02", 1_200), point("2025-01-03", 1_400)],
    });
    const panels = [{ id: "main" }, { id: "volume", height: 0.25 }];
    const options = { width: 10, height: 8 };

    const loaded = buildCompositeChartScene([price, volume], panels, {
      ...options,
      viewport: { start: new Date("2025-01-01T00:00:00.000Z"), end: new Date("2025-01-03T00:00:00.000Z") },
    });
    // The same window, with the lower panel's data not yet loaded.
    const loading = buildCompositeChartScene([price, { ...volume, points: [] }], panels, {
      ...options,
      viewport: { start: new Date("2025-01-01T00:00:00.000Z"), end: new Date("2025-01-03T00:00:00.000Z") },
    });
    // A window the upper panel covers and the lower panel has no bars in.
    const partial = buildCompositeChartScene([price, {
      ...volume,
      points: [point("2025-01-01", 1_000)],
    }], panels, {
      ...options,
      viewport: { start: new Date("2025-01-02T00:00:00.000Z"), end: new Date("2025-01-03T00:00:00.000Z") },
    });

    const layout = (scene: typeof loaded) => scene?.panels.map((panel) => [panel.id, panel.height]);
    expect(layout(loaded)).toEqual([["main", 6], ["volume", 2]]);
    expect(layout(loading)).toEqual(layout(loaded));
    expect(layout(partial)).toEqual(layout(loaded));
    expect(loading?.panels[1]?.series).toEqual([]);
    // The axis still reads the loaded history, so the gutter does not jump either.
    expect(partial?.panels[1]?.axes.left?.max).toBeGreaterThan(0);
  });

  test("keeps panels synchronized while preserving independent dual-axis domains", () => {
    const price = series({
      id: "price",
      points: [point("2025-01-01", 90), point("2025-01-03", 110)],
    });
    const revenue = series({
      id: "revenue",
      axis: "right",
      style: "step",
      interpolation: "step-after",
      points: [point("2024-12-31", 1_000_000), point("2025-01-03", 1_500_000)],
    });
    const macro = series({
      id: "macro",
      panelId: "macro",
      unit: "%",
      unitGroup: "percent",
      points: [point("2025-01-02", 3.5), point("2025-01-04", 4.1)],
    });

    const scene = buildCompositeChartScene(
      [price, revenue, macro],
      [{ id: "main", height: 2 }, { id: "macro", height: 1 }],
      { width: 81, height: 18, cursorDate: new Date("2025-01-02T12:00:00.000Z") },
    );

    expect(scene).not.toBeNull();
    expect(scene!.panels.map((panel) => panel.height)).toEqual([12, 6]);
    expect(scene!.startTime).toBe(new Date("2024-12-31T00:00:00.000Z").getTime());
    expect(scene!.endTime).toBe(new Date("2025-01-04T00:00:00.000Z").getTime());

    const main = scene!.panels[0]!;
    expect(main.axes.left!.seriesIds).toEqual(["price"]);
    expect(main.axes.right!.seriesIds).toEqual(["revenue"]);
    expect(main.axes.left!.max).toBeLessThan(1_000);
    expect(main.axes.right!.min).toBeGreaterThan(900_000);
    expect(main.series[0]!.points.at(-1)!.xRatio).toBeLessThan(1);

    expect(scene!.cursorDate?.toISOString()).toBe("2025-01-02T00:00:00.000Z");
    expect(scene!.cursorValues.find((value) => value.seriesId === "price")?.value).toBe(90);
    expect(scene!.cursorValues.find((value) => value.seriesId === "revenue")?.value).toBe(1_000_000);
    expect(scene!.cursorValues.find((value) => value.seriesId === "macro")?.value).toBe(3.5);
  });

  test("projects logarithmic axes safely and snaps pointers to the shared date set", () => {
    const logarithmic = series({
      id: "log",
      points: [point("2025-01-01", -2), point("2025-01-02", 10), point("2025-01-05", 1_000)],
    });
    const scene = buildCompositeChartScene(
      [logarithmic],
      [{ id: "main", scale: "log" }],
      { width: 101, height: 10 },
    );

    expect(scene).not.toBeNull();
    const domain = scene!.panels[0]!.axes.left!;
    expect(domain.scale).toBe("log");
    expect(projectCompositeValue(0, domain)).toBeNull();
    expect(scene!.panels[0]!.series[0]!.points).toHaveLength(2);
    expect(resolveCompositeCursorDate(scene!, 70)?.toISOString()).toBe("2025-01-05T00:00:00.000Z");
  });

  test("inverts one crosshair level through linear and logarithmic axis domains", () => {
    const linear = {
      side: "left" as const,
      min: 0,
      max: 200,
      scale: "linear" as const,
      unit: "USD",
      unitGroup: "currency",
      seriesIds: ["price"],
    };
    const logarithmic = {
      ...linear,
      min: 1,
      max: 100,
      scale: "log" as const,
    };

    expect(unprojectCompositeValue(0.25, linear)).toBe(150);
    expect(unprojectCompositeValue(0.5, logarithmic)).toBeCloseTo(10);
    expect(unprojectCompositeValue(projectCompositeValue(25, linear)!, linear)).toBeCloseTo(25);
    expect(unprojectCompositeValue(Number.NaN, linear)).toBeNull();
  });

  test("starts a new rendered segment after null and logarithmically hidden observations", () => {
    const withNull = series({
      id: "null-gap",
      points: [
        point("2025-01-01", 1),
        { ...point("2025-01-02", 2), value: null },
        point("2025-01-03", 3),
      ],
    });
    const linearScene = buildCompositeChartScene([withNull], [{ id: "main" }], { width: 40, height: 8 });
    expect(linearScene?.panels[0]?.series[0]?.points.map((entry) => entry.breakBefore)).toEqual([true, true]);

    const withHiddenLogValue = series({
      id: "log-gap",
      points: [point("2025-01-01", 10), point("2025-01-02", -1), point("2025-01-03", 1_000)],
    });
    const logScene = buildCompositeChartScene(
      [withHiddenLogValue],
      [{ id: "main", scale: "log" }],
      { width: 40, height: 8 },
    );
    expect(logScene?.panels[0]?.series[0]?.points.map((entry) => entry.breakBefore)).toEqual([true, true]);
  });

  test.each(["line", "area"] as const)("%s bars preserve both sides of a long history gap", (style) => {
    const prices = series({ id: "price", dataShape: "ohlcv", style, points: [
      point("1994-06-01", 1), point("1994-07-01", 1.1),
      point("2003-12-01", 1.2), point("2004-01-01", 1.3), point("2004-02-01", 1.4),
    ] });
    const viewport = { start: new Date("1994-06-01"), end: new Date("2004-02-01") };
    const scene = buildCompositeChartScene([prices], [{ id: "main" }], { width: 80, height: 10, viewport });
    expect(scene?.panels[0]?.series[0]?.points.map((entry) => entry.breakBefore)).toEqual([true, false, true, false, false]);
  });

  test("allocates every available row without starving a panel", () => {
    expect(allocateCompositePanelHeights(
      [{ id: "one", height: 3 }, { id: "two", height: 1 }, { id: "three", height: 1 }],
      4,
    )).toEqual(new Map([["one", 2], ["two", 1], ["three", 1]]));
    expect(allocateCompositePanelHeights(
      [{ id: "primary", height: 2 }, { id: "secondary", height: 1 }],
      4,
    )).toEqual(new Map([["primary", 3], ["secondary", 1]]));
  });

  test("uses one last-write-wins policy for duplicate timestamps", () => {
    const duplicate = series({
      id: "duplicate",
      points: [
        point("2025-01-01", 10),
        { ...point("2025-01-01", 10), value: null, close: null },
      ],
    });

    expect(buildCompositeChartScene(
      [duplicate],
      [{ id: "main" }],
      { width: 40, height: 8 },
    )).toBeNull();
  });

  test("preserves explicit viewport bounds when observations are sparse", () => {
    const sparse = series({
      id: "sparse",
      points: [point("2025-03-01", 10), point("2025-09-01", 12)],
    });
    const scene = buildCompositeChartScene(
      [sparse],
      [{ id: "main" }],
      {
        width: 101,
        height: 10,
        viewport: {
          start: new Date("2025-01-01T00:00:00.000Z"),
          end: new Date("2025-12-31T23:59:59.999Z"),
        },
      },
    );

    expect(scene?.startTime).toBe(new Date("2025-01-01T00:00:00.000Z").getTime());
    expect(scene?.endTime).toBe(new Date("2025-12-31T23:59:59.999Z").getTime());
    expect(scene?.panels[0]?.series[0]?.points[0]?.xRatio).toBeGreaterThan(0);
    expect(scene?.panels[0]?.series[0]?.points.at(-1)?.xRatio).toBeLessThan(1);
  });

  test("keeps positive column axes anchored at zero without negative padding", () => {
    const columns = series({
      id: "revenue",
      style: "columns",
      points: [point("2025-01-01", 100), point("2025-04-01", 140)],
    });
    const scene = buildCompositeChartScene(
      [columns],
      [{ id: "main" }],
      { width: 40, height: 8 },
    );

    expect(scene?.panels[0]?.axes.left?.min).toBe(0);
    expect(scene?.panels[0]?.axes.left?.max).toBeGreaterThan(140);
  });

  // Regression: 6% headroom under an $11 low on a $237 range put the NVDA axis
  // at $-2.73, and a session with no reported volume spanned -1..1.
  test("never pads one-signed values across zero and labels every gridline with a round value", () => {
    const price = series({
      id: "price",
      unitGroup: "price:USD",
      points: [point("2022-10-13", 11), point("2025-06-30", 237)],
    });
    const volume = series({ id: "volume", style: "columns", unit: "shares", unitGroup: "volume", panelId: "volume", points: [
      point("2025-06-27", 0), point("2025-06-30", 0),
    ] });
    const scene = buildCompositeChartScene([price, volume], [{ id: "main", height: 3 }, { id: "volume", height: 1 }], { width: 40, height: 40 })!;
    const [main, lower] = scene.panels;

    expect(main!.axes.left!.min).toBe(0);
    expect(lower!.axes.left).toMatchObject({ min: 0, max: 1 });
    const ticks = compositeAxisTicks(main!.axes.left!);
    expect(ticks.map((tick) => tick.label)).toEqual(["$250", "$200", "$150", "$100", "$50", "$0"]);
    expect(compositeGridRatios(main!)).toEqual(ticks.map((tick) => tick.ratio).filter((ratio) => ratio > 0.01 && ratio < 0.99));
    const basis = { ...main!.axes.left!, unit: "bp", unitGroup: "series:bp" };
    expect(compositeAxisTicks(basis).every(({ label }) => label.endsWith(" bp"))).toBe(true);
    expect(formatCompositeAxisValue(-4, { ...main!.axes.left!, min: -5, max: 5 })).toBe("-$4");
  });

  // Regression: a 3-row volume panel took 30M/20M/10M/0, two ticks shared a
  // row, and the surviving "10M" sat on the row worth 17M.
  test("gives every terminal axis label its own row, at the value that row shows", () => {
    const volume = (max: number) => series({ id: "volume", style: "columns", unit: "shares", unitGroup: "volume", points: [
      point("2025-06-27", max / 3), point("2025-06-30", max),
    ] });
    for (const rows of [2, 3, 4, 5, 6, 9, 16]) {
      for (const max of [32e6, 7_700, 18.6, 1.23e9]) {
        const panel = buildCompositeChartScene([volume(max)], [{ id: "main" }], { width: 40, height: rows })!.panels[0]!;
        const domain = panel.axes.left!;
        const ticks = compositeAxisTicks(domain);
        const labeledRows = renderCompositeAxisText(domain, rows, 8, "left").filter((row) => row.trim()).length;
        expect(labeledRows).toBe(ticks.length);
        for (const tick of ticks) {
          const row = Math.round(tick.ratio * (rows - 1));
          const rowValue = domain.max - (domain.max - domain.min) * (row / (rows - 1));
          expect(Math.abs(rowValue - tick.value)).toBeLessThanOrEqual((domain.max - domain.min) * 0.04 + 1e-9);
        }
      }
    }
    const short = buildCompositeChartScene([volume(32e6)], [{ id: "main" }], { width: 40, height: 3 })!.panels[0]!;
    expect(compositeAxisTicks(short.axes.left!).map((tick) => tick.label)).toEqual(["34M", "17M", "0"]);
    // Labels placed at their exact heights keep round values, only as many as
    // the panel holds a line apart: four on three rows drew over each other.
    const exact = resizeCompositePanel(short, 3, false).axes.left!;
    expect(compositeAxisTicks(exact).map((tick) => tick.label)).toEqual(["20M", "0"]);
  });

  test("extends a prior step anchor across an otherwise empty viewport", () => {
    const step = series({
      id: "step",
      style: "step",
      interpolation: "step-after",
      points: [point("2024-12-15", 90)],
    });
    const scene = buildCompositeChartScene(
      [step],
      [{ id: "main" }],
      {
        width: 101,
        height: 10,
        viewport: {
          start: new Date("2025-01-01T00:00:00.000Z"),
          end: new Date("2025-01-31T23:59:59.999Z"),
        },
      },
    );

    expect(scene).not.toBeNull();
    const stepPoints = scene?.panels[0]?.series[0]?.points ?? [];
    expect(stepPoints).toHaveLength(2);
    expect(stepPoints[0]?.xRatio).toBe(0);
    // The level runs to the viewport end and stops: the reserved right offset
    // never carries a projected value.
    expect(stepPoints[1]?.xRatio).toBeCloseTo(NEWEST_X_RATIO, 10);
    expect(scene?.cursorValues[0]?.value).toBe(90);
  });

  test("reserves empty space after the newest observation on both time scales", () => {
    const calendar = series({
      id: "calendar",
      points: [point("2025-01-01", 10), point("2025-01-11", 20), point("2025-01-21", 30)],
    });
    const market = series({
      ...calendar,
      id: "market",
      timeBasis: { kind: "market", timeZone: "America/New_York" },
    });

    for (const entry of [calendar, market]) {
      const scene = buildCompositeChartScene([entry], [{ id: "main" }], { width: 101, height: 10 })!;
      const points = scene.panels[0]!.series[0]!.points;

      expect(points.at(-1)?.xRatio).toBeCloseTo(NEWEST_X_RATIO, 10);
      // The empty tail is the plot's, not the viewport's: navigation still ends
      // on the newest observation.
      expect(scene.endTime).toBe(new Date("2025-01-21T00:00:00.000Z").getTime());
      // A pointer over the reserved space still reads the newest bar.
      expect(resolveCompositeCursorDate(scene, 100)?.toISOString())
        .toBe("2025-01-21T00:00:00.000Z");
    }
  });

  test("marks the newest close of the primary price series, skipping studies and volume", () => {
    const timeBasis = { kind: "market", timeZone: "America/New_York" } as const;
    const price = series({
      id: "price",
      unitGroup: "price:USD",
      dataShape: "ohlcv",
      style: "candles",
      timeBasis,
      points: ["2025-01-02", "2025-01-03"].map((date, index) => ({
        ...point(date, 100 + index),
        open: 90 + index,
        high: 110 + index,
        low: 80 + index,
        close: 101 + index,
      })),
    });
    const average = series({
      id: "sma",
      unitGroup: "price:USD",
      timeBasis,
      points: [point("2025-01-02", 40), point("2025-01-03", 41)],
    });
    const volume = series({
      id: "volume",
      unitGroup: "volume",
      style: "columns",
      panelId: "volume",
      timeBasis,
      points: [point("2025-01-02", 5_000), point("2025-01-03", 6_000)],
    });
    const scene = buildCompositeChartScene(
      [price, average, volume],
      [{ id: "main" }, { id: "volume" }],
      { width: 101, height: 12 },
    )!;
    const [main, volumePanel] = scene.panels;

    expect(main?.lastPrice?.seriesId).toBe("price");
    expect(main?.lastPrice?.value).toBe(102);
    expect(main?.lastPrice?.color).toBe(price.color);
    expect(main?.lastPrice?.yRatio)
      .toBe(projectCompositeValue(102, main!.axes.left!));
    expect(volumePanel?.lastPrice).toBeUndefined();
  });

  test("a coin needs no exchange clock and a pan cannot put its timer on an older bar", () => {
    const start = Date.parse("2026-10-17T00:15Z");
    const candleCountdown = { seriesId: "coin", start, closesAt: start + 300_000 };
    const coin = series({
      id: "coin", observationKind: "market", historyResolution: "5m",
      points: [3, 2, 1, 0].map((i) => point(new Date(start - i * 300_000), 10 + i)),
    });
    const options = { width: 100, height: 15 };
    const build = (extra = {}) => buildCompositeChartScene([coin], [{ id: "main" }], { ...options, ...extra })!.panels[0]!;
    expect(build().lastPrice).toBeUndefined();
    expect(build({ candleCountdown }).lastPrice?.countdown).toEqual(candleCountdown);
    expect(build({ candleCountdown, clipToViewport: true,
      viewport: { start: coin.points[0]!.date, end: coin.points[1]!.date } }).lastPrice?.countdown).toBeUndefined();
  });

  test("a listing that trades on a finer tick than its currency's keeps it in the legend, the cursor and the last-price tag", () => {
    // 3046:HKEX trades in steps of HK$0.002 under HK$10, as its quote prints it: HK$3.978, never HK$3.98.
    const hkFund = (priceListingTickTable?: "hkex-reduced") => series({
      id: "price",
      unit: "HKD",
      unitGroup: "currency",
      dataShape: "ohlcv",
      observationKind: "market",
      ...(priceListingTickTable ? { priceListingTickTable } : {}),
      points: [point("2026-11-27", 3.892), point("2026-11-30", 3.978)],
    });
    const axis = (price: ReturnType<typeof hkFund>) => buildCompositeChartScene([price], [{ id: "main" }], { width: 80, height: 12 })!.panels[0]!.axes.left!;
    const ticked = hkFund("hkex-reduced");
    expect(formatCompositeSeriesValue(3.978, ticked)).toBe("HK$3.978");
    expect(formatCompositeCursorValue(3.978, axis(ticked))).toBe("HK$3.978");
    const sgStock = series({
      id: "price", unit: "SGD", unitGroup: "currency", dataShape: "ohlcv", observationKind: "market",
      priceListingTickTable: "sgx", points: [point("2026-11-27", 1), point("2026-11-30", 0.995)],
    });
    expect(formatCompositeSeriesValue(0.995, sgStock)).toBe("SGD0.995");
    expect(formatCompositeCursorValue(0.995, axis(sgStock))).toBe("SGD0.995");
    // A line on its currency's cents alone keeps two decimals.
    const cents = hkFund();
    expect(formatCompositeSeriesValue(3.978, cents)).toBe("HK$3.98");
    expect(formatCompositeCursorValue(3.978, axis(cents))).toBe("HK$3.98");
  });

  test("a series of counts reads a whole count under a thousand whole, and an average of them with its decimals", () => {
    // CHOKE's legend read Suez 41.0, Hormuz 3.00 and Bosphorus 1.00 for 41, 3 and 1 vessels.
    const vessels = (wholeValues?: true) => series({ id: "suez", unit: "vessels", unitGroup: "geo:vessels",
      ...(wholeValues ? { wholeValues } : {}), points: [point("2026-11-28", 44), point("2026-11-29", 41)] });
    const counts = vessels(true);
    expect([41, 3, 1, 0, 204, 42.14, 2_345_678].map((value) => formatCompositeSeriesValue(value, counts)))
      .toEqual(["41", "3", "1", "0", "204", "42.1", "2.3M"]);
    // A measure that is not a count keeps compact formatting's three figures.
    expect(formatCompositeSeriesValue(41, vessels())).toBe("41.0");
  });

  test("uses as-of values across mixed-frequency dates without looking ahead", () => {
    const daily = series({
      id: "daily",
      points: [point("2025-01-02", 20), point("2025-01-04", 40)],
    });
    const quarterly = series({
      id: "quarterly",
      style: "step",
      interpolation: "step-after",
      points: [point("2025-01-01", 100), point("2025-04-01", 140)],
    });

    const beforeDaily = buildCompositeChartScene(
      [daily, quarterly],
      [{ id: "main" }],
      { width: 80, height: 10, cursorDate: new Date("2025-01-01T00:00:00.000Z") },
    );
    expect(beforeDaily?.cursorValues.find((entry) => entry.seriesId === "daily")?.value).toBeNull();

    const betweenDaily = buildCompositeChartScene(
      [daily, quarterly],
      [{ id: "main" }],
      { width: 80, height: 10, cursorDate: new Date("2025-01-03T00:00:00.000Z") },
    );
    expect(betweenDaily?.cursorDate?.toISOString()).toBe("2025-01-02T00:00:00.000Z");
    expect(betweenDaily?.cursorValues.find((entry) => entry.seriesId === "daily")?.value).toBe(20);
    expect(betweenDaily?.cursorValues.find((entry) => entry.seriesId === "quarterly")?.value).toBe(100);
  });

  for (const style of ["line", "step"] as const) {
    test(`${style} cursor stops at an explicit gap until a finite observation recovers`, () => {
      const known = point("2026-09-01", 0.45);
      const gap = { ...point("2026-09-02", 0), value: null, provenance: { quality: "derived" as const } };
      const recovery = point("2026-09-04", 0);
      const interrupted = series({
        id: "interrupted", style, points: [known, gap, recovery],
      });
      const sparse = series({ id: "sparse", style, points: [known, recovery] });
      const clock = series({
        id: "clock", points: [1, 2, 3, 4, 5].map((day) => point(`2026-09-0${day}`, 100)),
      });
      const options = { width: 80, height: 10 };
      const base = buildCompositeChartScene([interrupted, sparse, clock], [{ id: "main" }], options)!;
      for (const [day, expected, expectedPoint] of [
        [1, 0.45, known], [2, null, gap], [3, null, gap], [4, 0, recovery], [5, 0, recovery],
      ] as const) {
        const cursorDate = new Date(`2026-09-0${day}`);
        const moved = applyCompositeChartCursor(base, cursorDate);
        const rebuilt = buildCompositeChartScene([interrupted, sparse, clock], [{ id: "main" }], {
          ...options, cursorDate,
        })!;
        for (const scene of [moved, rebuilt]) {
          const inspected = scene.cursorValues.find((entry) => entry.seriesId === "interrupted");
          expect(inspected?.value).toBe(expected);
          expect(inspected?.point).toBe(expectedPoint);
          expect(scene.cursorValues.find((entry) => entry.seriesId === "sparse")?.value).toBe(day < 4 ? 0.45 : 0);
        }
        expect(moved.panels).toBe(base.panels);
      }
    });
  }

  test("the idle and released cursor retain an explicit latest gap and its source date", () => {
    const known = point("2026-09-01", 0.45);
    const gap = { ...point("2026-09-02", 0), value: null };
    const interrupted = series({ id: "ratio", style: "step", points: [known, gap] });
    const clock = series({ id: "clock", points: [point("2026-09-01", 100), point("2026-09-03", 102)] });
    const idle = buildCompositeChartScene([interrupted, clock], [{ id: "main" }], { width: 80, height: 10 })!;
    expect(idle.cursorValues[0]?.value).toBeNull();
    expect(idle.cursorValues[0]?.point).toBe(gap);
    const inspected = applyCompositeChartCursor(idle, new Date("2026-09-03"));
    expect(inspected.cursorValues[0]?.value).toBeNull();
    expect(inspected.cursorValues[0]?.point).toBe(gap);
    const released = applyCompositeChartCursor(inspected, null);
    expect(released.cursorValues).toEqual(idle.cursorValues);
  });

  test("a missing latest market bar withholds the price marker until a finite close returns", () => {
    const known = point("2026-09-01", 100);
    const gap = { ...point("2026-09-02", 0), value: null };
    const market = series({ id: "price", unitGroup: "price:USD", timeBasis: { kind: "market", timeZone: "America/New_York" }, points: [known, gap] });
    const missing = buildCompositeChartScene([market], [{ id: "main" }], { width: 80, height: 10 })!;
    expect(missing.panels[0]!.lastPrice).toBeUndefined();
    expect(missing.cursorValues[0]!.value).toBeNull();
    expect(missing.dates.map(date => date.toISOString().slice(0, 10))).toContain("2026-09-02");
    const recovered = buildCompositeChartScene([{ ...market, points: [known, gap, point("2026-09-03", 0)] }], [{ id: "main" }], { width: 80, height: 10 })!;
    expect(recovered.panels[0]!.lastPrice?.value).toBe(0);
    expect(recovered.cursorValues[0]!.value).toBe(0);
  });

  test("a publication gap blocks a market cursor only once the missing observation is available", () => {
    const known = { ...point("2024-09-30", 500), availableAt: new Date("2024-10-15") };
    const gap = { ...point("2024-12-31", 0), value: null, availableAt: new Date("2025-01-06") };
    const filing = series({ id: "filing", style: "step", points: [known, gap] });
    const price = series({
      id: "price", timeBasis: { kind: "market", timeZone: "UTC", cadenceMs: 24 * 60 * 60 * 1_000 },
      points: [point("2025-01-03", 100), point("2025-01-06", 102), point("2025-01-07", 103)],
    });
    const scene = buildCompositeChartScene([price, filing], [{ id: "main" }], {
      width: 80, height: 10, viewport: { start: new Date("2025-01-03"), end: new Date("2025-01-07") },
    })!;
    for (const [date, value, sourcePoint] of [
      ["2025-01-03", 500, known], ["2025-01-06", null, gap], ["2025-01-07", null, gap],
    ] as const) {
      const inspected = applyCompositeChartCursor(scene, new Date(date)).cursorValues.find((entry) => entry.seriesId === "filing");
      expect(inspected?.value).toBe(value);
      expect(inspected?.point).toBe(sourcePoint);
    }
  });

  test("places a filing on its first eligible market slot without changing source timestamps", () => {
    const price = series({
      id: "price",
      dataShape: "ohlcv",
      timeBasis: {
        kind: "market",
        timeZone: "America/New_York",
        cadenceMs: 60 * 60 * 1_000,
      },
      points: [
        point("2025-01-03", 100),
        { ...point("2025-01-03", 101), date: new Date("2025-01-03T16:00:00.000Z"), observedAt: new Date("2025-01-03T16:00:00.000Z") },
        { ...point("2025-01-06", 102), date: new Date("2025-01-06T14:00:00.000Z"), observedAt: new Date("2025-01-06T14:00:00.000Z") },
        { ...point("2025-01-06", 103), date: new Date("2025-01-06T15:00:00.000Z"), observedAt: new Date("2025-01-06T15:00:00.000Z") },
      ],
    });
    const observedAt = new Date("2024-12-31T00:00:00.000Z");
    const availableAt = new Date("2025-01-04T12:05:00.000Z");
    const filingPoint: TimeSeriesPoint = {
      date: observedAt,
      observedAt,
      availableAt,
      value: 500,
      periodLabel: "2024 Q4",
    };
    const filing = series({
      id: "filing",
      style: "columns",
      nativeFrequency: "quarterly",
      timestampMode: "period-end",
      points: [filingPoint],
    });
    const viewport = {
      start: new Date("2025-01-03T00:00:00.000Z"),
      end: new Date("2025-01-06T15:00:00.000Z"),
    };
    const friday = buildCompositeChartScene(
      [price, filing],
      [{ id: "main" }],
      { width: 101, height: 10, viewport, cursorDate: new Date("2025-01-03T16:00:00.000Z") },
    )!;

    const pricePoints = friday.panels[0]!.series.find((entry) => entry.source.id === "price")!.points;
    const filingProjected = friday.panels[0]!.series.find((entry) => entry.source.id === "filing")!.points[0]!;
    const mondayPrice = pricePoints.find((entry) => entry.timestamp === Date.parse("2025-01-06T14:00:00.000Z"))!;
    expect(filingProjected.xRatio).toBe(mondayPrice.xRatio);
    expect(filingProjected.xSlot).toBe(mondayPrice.xSlot);
    expect(filingProjected.point.date).toBe(observedAt);
    expect(filingProjected.point.observedAt).toBe(observedAt);
    expect(filingProjected.point.availableAt).toBe(availableAt);
    expect(friday.cursorValues.find((entry) => entry.seriesId === "filing")?.value).toBeNull();

    const monday = applyCompositeChartCursor(friday, new Date("2025-01-06T14:00:00.000Z"));
    expect(monday.cursorValues.find((entry) => entry.seriesId === "filing")?.value).toBe(500);
    expect(monday.dates.map((date) => date.getUTCDay())).not.toContain(6);
  });

  test("does not expose a filing whose availability is after the market viewport", () => {
    const price = series({
      id: "price",
      timeBasis: {
        kind: "market",
        timeZone: "America/New_York",
        cadenceMs: 24 * 60 * 60 * 1_000,
      },
      points: [point("2025-01-03", 100), point("2025-01-06", 102)],
    });
    const filing = series({
      id: "filing",
      style: "columns",
      points: [{
        ...point("2025-01-03", 500),
        availableAt: new Date("2025-01-07T12:00:00.000Z"),
      }],
    });
    const scene = buildCompositeChartScene(
      [price, filing],
      [{ id: "main" }],
      {
        width: 80,
        height: 10,
        viewport: {
          start: new Date("2025-01-03T00:00:00.000Z"),
          end: new Date("2025-01-06T23:59:59.999Z"),
        },
      },
    );

    expect(scene?.panels[0]?.series.some((entry) => entry.source.id === "filing")).toBe(false);
  });

  test("groups publications that snap to the same market slot into adjacent lanes", () => {
    const price = series({
      id: "price",
      timeBasis: {
        kind: "market",
        timeZone: "America/New_York",
        cadenceMs: 24 * 60 * 60 * 1_000,
      },
      points: [point("2025-01-03", 100), point("2025-01-06", 102), point("2025-01-07", 104)],
    });
    const filing = (id: string, availableAt: string) => series({
      id,
      style: "columns",
      nativeFrequency: "quarterly",
      timestampMode: "period-end",
      unitGroup: "currency-total",
      points: [{
        ...point("2024-12-31", id === "revenue" ? 500 : 100),
        availableAt: new Date(availableAt),
        periodLabel: "2024 Q4",
      }],
    });
    const scene = buildCompositeChartScene(
      [price, filing("revenue", "2025-01-04T12:00:00.000Z"), filing("income", "2025-01-05T12:00:00.000Z")],
      [{ id: "main" }],
      { width: 80, height: 10 },
    )!;
    const panel = scene.panels[0]!;
    const columns = panel.series.filter((entry) => entry.source.style === "columns");
    const first = columns[0]!.points[0]!;
    const second = columns[1]!.points[0]!;
    const layout = buildCompositeColumnLayout(panel);

    expect(first.xSlot).toBe(second.xSlot);
    expect(layout.groupByPoint.get(first)).toMatchObject({ index: 0, count: 2 });
    expect(layout.groupByPoint.get(second)).toMatchObject({ index: 1, count: 2 });
  });

  test("uses plotted market data when the legend timeline is empty", () => {
    const timestamps = [
      "2025-01-03T15:00:00.000Z",
      "2025-01-03T16:00:00.000Z",
      "2025-01-06T14:00:00.000Z",
    ];
    const price = series({
      id: "price",
      timeBasis: {
        kind: "market",
        timeZone: "America/New_York",
        cadenceMs: 60 * 60 * 1_000,
      },
      points: timestamps.map((timestamp, index) => {
        const date = new Date(timestamp);
        return { date, observedAt: date, value: 100 + index };
      }),
    });
    const scene = buildCompositeChartScene(
      [price],
      [{ id: "main" }],
      {
        width: 80,
        height: 10,
        viewport: {
          start: new Date(timestamps[0]!),
          end: new Date(timestamps.at(-1)!),
        },
        timelineSeries: [],
      },
    );

    expect(scene?.timeScale).toMatchObject({ kind: "market", anchorSeriesId: "price" });
    const ratios = scene?.panels[0]?.series[0]?.points.map(({ xRatio }) => xRatio) ?? [];
    expect(ratios).toHaveLength(3);
    expect(ratios[0]).toBe(0);
    expect(ratios[1]).toBeCloseTo(0.5 * NEWEST_X_RATIO, 10);
    expect(ratios[2]).toBeCloseTo(NEWEST_X_RATIO, 10);
  });

  test("retains the authored primary market scale when its plotted series is hidden", () => {
    const anchor = series({
      id: "primary-price",
      timeBasis: {
        kind: "market",
        timeZone: "America/New_York",
        cadenceMs: 60 * 60 * 1_000,
      },
      points: [
        { ...point("2025-01-03", 100), date: new Date("2025-01-03T16:00:00.000Z") },
        { ...point("2025-01-06", 101), date: new Date("2025-01-06T14:00:00.000Z") },
      ],
    });
    const filing = series({
      id: "filing",
      style: "columns",
      points: [{
        ...point("2024-12-31", 500),
        availableAt: new Date("2025-01-04T12:00:00.000Z"),
      }],
    });
    const scene = buildCompositeChartScene(
      [filing],
      [{ id: "main" }],
      {
        width: 80,
        height: 10,
        viewport: {
          start: new Date("2025-01-03T00:00:00.000Z"),
          end: new Date("2025-01-06T23:59:59.999Z"),
        },
        timelineSeries: [anchor, filing],
      },
    );

    expect(scene?.timeScale).toMatchObject({
      kind: "market",
      anchorSeriesId: "primary-price",
    });
    expect(scene?.panels[0]?.series[0]?.points[0]?.xSlot).toBe(1);
  });

  test("hydrates cursor values without rebuilding projected panels", () => {
    const base = buildCompositeChartScene(
      [series({
        id: "price",
        points: [point("2025-01-01", 10), point("2025-01-02", 12)],
      })],
      [{ id: "main" }],
      { width: 80, height: 10 },
    )!;

    const withCursor = applyCompositeChartCursor(
      base,
      new Date("2025-01-01T12:00:00.000Z"),
    );

    expect(withCursor).not.toBe(base);
    expect(withCursor.panels).toBe(base.panels);
    expect(withCursor.panels[0]?.series).toBe(base.panels[0]?.series);
    expect(withCursor.cursorDate?.toISOString()).toBe("2025-01-01T00:00:00.000Z");
    expect(withCursor.cursorValues[0]?.value).toBe(10);
    expect(applyCompositeChartCursor(withCursor, new Date("2025-01-01T00:00:00.000Z"))).toBe(withCursor);
  });
});

test("every line of a full chart has a dash, a weight, a mark and a legend sample no other line has", () => {
  // `CMP MSFT,BRK.B,0700:HKEX,MC:EPA,SPY,ACWI`: with five cues the sixth line came back to the first's solid line.
  const lines = Array.from({ length: MAX_CHART_SERIES }, (_, index) => series({ id: `leg-${index}`, points: [] }));
  const cues = [...assignSeriesLineCues(lines).values()];
  expect(cues.slice(0, 5).map((cue) => cue.id)).toEqual(["solid", "dashed", "dotted", "dash-dot", "heavy"]);
  for (const mark of [
    (cue: (typeof cues)[number]) => cue.id,
    (cue: (typeof cues)[number]) => `${cue.dash.join(" ")} at ${cue.thickness}`,
    (cue: (typeof cues)[number]) => cue.glyph,
    (cue: (typeof cues)[number]) => cue.sample,
  ]) expect(new Set(cues.map(mark)).size).toBe(MAX_CHART_SERIES);
  // One cell for the mark, two for the sample, in every terminal font: the legend's columns are counted in them.
  expect(cues.filter((cue) => displayWidth(cue.glyph) !== 1 || displayWidth(cue.sample) !== 2)).toEqual([]);
  // Hiding a line restyles none of the others.
  expect([...assignSeriesLineCues(lines.map((line, index) => ({ ...line, hidden: index === 2 }))).values()]).toEqual(cues);
});

test("a legend line with more entries than it holds ends on a whole entry and counts the rest", () => {
  // CMP's third legend line at 100 columns, 41 cells: 0700, MC, SPY and ACWI. It read `× 0700 -44.08% in HKD o MC -37.84 6 series`.
  expect(fitLegendLine([21, 19, 19, 20], 41)).toEqual({ shown: 1, width: 21, more: 3, countWidth: 3 });
  expect(fitLegendLine([21, 19, 19, 20], 44)).toEqual({ shown: 2, width: 41, more: 2, countWidth: 3 });
  expect(fitLegendLine([21, 19, 19, 20], 82)).toBeNull();
  expect(fitLegendLine([21], 10)).toBeNull();
  // Not even the first fits whole: it is the one entry cut, and the rest are counted.
  expect(fitLegendLine([21, 19], 12)).toEqual({ shown: 0, width: 9, more: 1, countWidth: 3 });
  // Ten or more past the edge take a wider count out of the line.
  expect(fitLegendLine(Array(12).fill(10), 24)).toEqual({ shown: 1, width: 10, more: 11, countWidth: 4 });
});

test("a window to the end of its last day names that day once, under its observation", () => {
  // `CMP BTC-USD,... --from 2026-11-23 --to 2026-11-29`: BTC-USD's UTC daily closes, the window to 29 Nov 23:59:59.
  const closes = [61161.91, 61210.984, 59747.766, 60378.2, 60494.71, 59866.37, 59321.42, 59959.484];
  const btc = series({ id: "btc", points: closes.map((close, day) => point(`2026-11-${22 + day}`, close)) });
  const scene = buildCompositeChartScene([btc], [{ id: "main" }], {
    width: 160, height: 20, clipToViewport: true,
    viewport: { start: new Date("2026-11-22"), end: new Date("2026-11-29T23:59:59.999Z") },
  })!;
  const axis = buildCompositeTimeAxisLayout(scene, 160);
  // Before, `28 29 29 Nov 2026`, the second over the empty margin after the last close.
  expect(axis.ticks.map((tick) => tick.label)).toEqual(["22 Nov 2026", "23", "24", "25", "26", "27", "28", "29 Nov 2026"]);
  const end = axis.ticks.at(-1)!;
  const lastX = scene.panels[0]!.series[0]!.points.at(-1)!.xRatio * 159;
  expect(end.start).toBeLessThanOrEqual(lastX);
  expect(end.end).toBeGreaterThanOrEqual(lastX);
});

test("a chart opened after another's crosshair came to rest reads its latest values, and a pinned moment says its date", () => {
  // Home's chart left on 1 Dec 2025 by the arrows, then a DES chart opened in the same tab.
  const rested = Date.UTC(2025, 11, 1);
  const home = createTabCursorLink("rest-test", "home-chart");
  home.publish(rested);
  const des = createTabCursorLink("rest-test", "des-chart");
  expect(des.time()).toBeNull();
  // The next move is shown, and a pin at once on a chart opened under it.
  home.publish(Date.UTC(2025, 11, 2));
  expect(des.time()).toBe(Date.UTC(2025, 11, 2));
  home.pin!(rested);
  expect(createTabCursorLink("rest-test", "later-chart").time()).toBe(rested);
  expect(formatCompositePinnedStamp(new Date(rested), Date.UTC(2026, 10, 30), undefined, false)).toBe("1 Dec 2025");
  expect(formatCompositePinnedStamp(new Date(Date.UTC(2026, 10, 26, 14, 30)), Date.UTC(2026, 10, 30), undefined, true)).toBe("26 Nov 14:30 UTC");
  home.pin!(null);
  home.publish(null);
  // BTC-USD's volume that day, the value traded in dollars, tags at its scale as its legend reads.
  const volume = series({ id: "volume", unit: "USD", unitGroup: "volume", style: "columns", points: [
    point("2025-11-28", 342_118_220_100), point("2025-12-01", 457_343_640_300), point("2025-12-02", 401_904_552_700),
  ] });
  const domain = buildCompositeChartScene([volume], [{ id: "main" }], { width: 80, height: 10 })!.panels[0]!.axes.left!;
  expect(formatCompositeCursorValue(457_343_640_300, domain)).toBe("$457.34B");
  expect(compositeAxisLabelWidth(domain, undefined, true)).toBeLessThanOrEqual("$457.34B".length);
});

test("a missing step observation before the viewport prevents carrying an older known level into it", () => {
  const step = series({ id: "step", style: "step", interpolation: "step-after", points: [
    point("2026-07-26", 4), { ...point("2026-08-01", 0), value: null }, point("2026-08-20", 5),
  ] });
  const scene = buildCompositeChartScene([step], [{ id: "main" }], {
    width: 100, height: 20, viewport: { start: new Date("2026-08-10"), end: new Date("2026-09-10") },
  });
  const values = scene?.panels[0]?.series[0]?.points ?? [];
  expect(values.length).toBeGreaterThan(0);
  expect(values.every((point) => point.value === 5)).toBe(true);
  expect(values[0]!.timestamp).toBe(new Date("2026-08-20").getTime());
});

test("opening step observations replace the older anchor before scaling and carrying levels", () => {
  for (const value of [4, null]) {
    const step = series({ id: "step", style: "step", interpolation: "step-after", points: [
      point("2026-07-26", 999), { ...point("2026-08-10", 0), value }, point("2026-08-20", 5),
    ] });
    const scene = buildCompositeChartScene([step], [{ id: "main" }], {
      width: 100, height: 20, viewport: { start: new Date("2026-08-10"), end: new Date("2026-09-10") },
    });
    const points = scene?.panels[0]?.series[0]?.points ?? [];
    expect(points.length).toBeGreaterThan(0);
    expect(points.every((point) => point.value !== 999)).toBe(true);
    expect(points[0]!.timestamp).toBe(new Date(value === null ? "2026-08-20" : "2026-08-10").getTime());
  }
});

test("Heikin Ashi chains each open off the bar before, and the last price stays the traded close", () => {
  const bar = (date: string, open: number, high: number, low: number, close: number): TimeSeriesPoint => ({
    ...point(date, close), open, high, low, close,
  });
  const bars = [bar("2026-01-05", 10, 14, 9, 12), bar("2026-01-06", 12, 13, 8, 9)];
  const [first, second] = heikinAshiPoints(bars);
  expect(first).toMatchObject({ open: 11, close: 11.25, high: 14, low: 9 });
  // Open halfway along the first body (11 + 11.25) / 2; the high reaches it, above the bar's own 13.
  expect(second).toMatchObject({ open: 11.125, close: 10.5, high: 13, low: 8 });
  expect(heikinAshiPoints([bar("2026-01-05", 10, 10, 6, 6), bar("2026-01-06", 20, 21, 20, 21)])[1]!.low).toBe(8);
  // A superseded copy of a bar and out-of-order input chain as the drawn bars do.
  const revised = heikinAshiPoints([
    bar("2026-01-06", 12, 13, 8, 9),
    bar("2026-01-05", 100, 100, 100, 100),
    bar("2026-01-05", 10, 14, 9, 12),
  ]);
  expect(revised).toHaveLength(2);
  expect(revised[1]).toMatchObject({ open: 11.125, close: 10.5 });

  const scene = buildCompositeChartScene([series({
    id: "price", style: "heikin-ashi", unitGroup: "price:USD", points: bars,
    timeBasis: { kind: "market", timeZone: "America/New_York" } as const,
  })], [{ id: "main" }], {
    width: 100, height: 20,
  });
  expect(scene?.panels[0]?.lastPrice?.value).toBe(9);
});
