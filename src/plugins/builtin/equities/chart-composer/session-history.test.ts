import { beforeEach, expect, setSystemTime, test } from "bun:test";
import { buildFunctionReport } from "../../../../cli/pane-functions/report";
import { parsePaneFunctionArgs } from "../../../../cli/pane-functions/options";
import { resolvePaneFunction } from "../../../../cli/pane-functions/resolver";
import { loadResolvedHeadlessPaneModel } from "../../../../cli/pane-functions/headless";
import { renderReportCsv } from "../../../../cli/report-tables";
import type { MarketContext } from "../../../../cli/types";
import { createTestDataProvider, createTestQuote } from "../../../../test-support/data-provider";
import { createTestResolvedSeries } from "../../../../test-support/time-series";
import { createDefaultConfig } from "../../../../types/config";
import type { PricePoint } from "../../../../types/financials";
import { mapPricePoint } from "../../../../sources/gloomberb-cloud/normalizers";
import { extractPriceSeries } from "../../../../time-series/market";
import { chartComposerModule } from ".";
import { buildChartComposerPaneSettingsDef, CHART_CANDLE_COUNTDOWN_SETTING_KEY } from "./settings";
import { chartBarStatuses, chartCandleCountdown } from "./bar-status";
import type { ChartPaneModel } from "./headless";
import { buildIntradayPriceChartPreset, buildPriceChartPreset } from "./presets";
import { parseChartInteractionViewport, parseChartSpec } from "./chart-spec";
import { sessionRangeReport } from "./session-range";
import { setReaderClockZone } from "../../../../utils/utc-time";
import { resolveKeybindings } from "../../../../app/keybindings";
import type { KeyEventLike } from "../../../../react/input";
import {
  adjacentChartRange,
  chartRangeChoices,
  openingSessionViewport,
  readableCandleCount,
  sessionBarTimes,
  withChartRange,
} from "./chart-range";
import { resolveChartComposerShortcut } from "./shortcuts";
import { chartAuthoredViewportKey, runtimeViewportFromSetting } from "./viewport-key";

// The expected times are UTC's: every test reads them there, whatever the host's zone.
beforeEach(() => setReaderClockZone("UTC"));

const day = "2026-10-30";
const point = (time: string, close: number, fields?: Partial<PricePoint>): PricePoint => ({ date: new Date(`${day}T${time}:00Z`), close, ...fields });
const prior = point("19:37", 12.27, { open: 12.26, high: 12.28, low: 12.26, volume: 710 });
const last = point("19:38", 12.31, { open: 12.27, high: 12.31, low: 12.27, volume: 811 });
const bell = point("20:00", 12.19, { sessionClose: true });
const later = point("20:04", 12.23, { open: 12.22, high: 12.23, low: 12.20, volume: 30 });
const catalog = {
  panes: new Map((chartComposerModule.panes ?? []).map((entry) => [entry.id, entry])),
  paneTemplates: new Map((chartComposerModule.paneTemplates ?? []).map((entry) => [entry.id, entry])),
  destroy: () => {},
};

test("the candle countdown starts off and stays on across chart edits when enabled", async () => {
  const key = CHART_CANDLE_COUNTDOWN_SETTING_KEY;
  const settings = buildChartComposerPaneSettingsDef({}, "AAPL");
  expect(settings.values?.[key]).toBe(false);
  const toggle = settings.fields.find((field) => field.key === key)!;
  expect(toggle.type).toBe("toggle");
  const context = { activeTicker: "AAPL" } as never;
  const enabled = await settings.applyValue!({}, toggle, true, context);
  const range = settings.fields.find((field) => field.key === "chartRange")!;
  const edited = await settings.applyValue!(enabled, range, "1M", context);
  expect(buildChartComposerPaneSettingsDef(edited).values?.[key]).toBe(true);
});

test("GIP's delayed CSV dates its series no earlier than the newest exported bar", async () => {
  const raw = "VEEV:NYSE";
  const date = "2026-12-04";
  const bars = ["15:21", "15:22"].map((time, index) => ({ date: new Date(`${date}T${time}:00Z`), open: 271, high: 273, low: 270, close: 271 + index, volume: 100 }));
  const provider = createTestDataProvider({
    getQuote: async () => createTestQuote({ symbol: "VEEV", listingExchangeName: "NYSE", marketState: "REGULAR",
      lastUpdated: Date.parse(`${date}T15:19:15Z`), dataSource: "delayed" }),
    getPriceHistoryForResolutionWithMetadata: async () => ({ resolution: "1m", sourceKey: "test", points: bars }),
  });
  const market = { config: createDefaultConfig("."), dataProvider: provider, store: { loadTicker: async () => null } } as unknown as MarketContext;
  setSystemTime(new Date(`${date}T15:38:00Z`));
  try {
    const resolved = await resolvePaneFunction(catalog, market, parsePaneFunctionArgs(["GIP", raw, "--chart-resolution", "1m", "--tail", "2"]), { command: "fn", rowWindow: true });
    const report = await buildFunctionReport(resolved, market, raw, catalog);
    const csv = renderReportCsv(report.tables!, report.data.freshness);
    const lines = csv.split("\n");
    const priceHeader = lines.findIndex((line) => line.startsWith("Time,Open,"));
    const asOf = lines[priceHeader]?.split(",").indexOf("as_of") ?? -1;
    expect(asOf, report.text).toBeGreaterThanOrEqual(0);
    const records = lines.slice(priceHeader + 1, priceHeader + 3);
    expect(Date.parse(records[1]!.split(",")[0]!)).toBe(bars.at(-1)!.date.getTime());
    for (const record of records.slice(0, 2)) {
      expect(Date.parse(record!.split(",")[asOf]!)).toBeGreaterThanOrEqual(bars.at(-1)!.date.getTime());
    }
  } finally {
    setSystemTime();
  }
});

test.each([
  ["--to", ["CMP", "VEEV:NYSE,CRM:NYSE", "--axis-mode", "price", "--from", "2026-10-29", "--to", day]],
  ["--session", ["GIP", "VEEV:NYSE", "--session", day, "--chart-resolution", "1m"]],
] as const)("historical intraday bars in a %s window carry their last timestamp in CSV and JSON", async (window, args) => {
  const bars = [prior, last];
  const read = async () => ({ resolution: "1m" as const, points: bars });
  const provider = createTestDataProvider({
    getQuote: async (symbol) => createTestQuote({ symbol, listingExchangeName: "NYSE", marketState: "REGULAR",
      lastUpdated: Date.parse("2026-11-03T17:00:00Z"), dataSource: "delayed" }),
    getPriceHistoryForResolutionWithMetadata: read,
    getDetailedPriceHistoryWithMetadata: read,
  });
  const market = { config: createDefaultConfig("."), dataProvider: provider, store: { loadTicker: async () => null } } as unknown as MarketContext;
  setSystemTime(new Date("2026-11-03T17:15:00Z"));
  try {
    const resolved = await resolvePaneFunction(catalog, market, parsePaneFunctionArgs([...args]), { command: "fn" });
    if (window === "--to") {
      const settings = resolved.instance.settings!;
      const spec = parseChartSpec(settings.chartSpec)!;
      expect(spec.viewport.dateWindow?.end).toBe(day);
      settings.chartSpec = { ...spec, viewport: { ...spec.viewport, resolution: "1m" } };
    }
    const report = await buildFunctionReport(resolved, market, args[1], catalog);
    const json = JSON.parse(JSON.stringify(report.data));
    const asOf = last.date.toISOString();
    expect(json.series[0]?.points.at(-1)?.date).toBe(asOf);
    expect(json.freshness.asOf).toBe(asOf);
    const csv = renderReportCsv(report.tables!, report.data.freshness);
    const lines = csv.split("\n");
    const header = lines.find((line) => line.startsWith("Time,"))!.split(",");
    const asOfColumn = header.indexOf("as_of");
    expect(asOfColumn).toBeGreaterThan(0);
    const lastRow = lines.find((line) => Date.parse(line.split(",")[0] ?? "") === Date.parse(asOf));
    expect(Date.parse(lastRow?.split(",")[asOfColumn] ?? "")).toBe(Date.parse(asOf));
  } finally {
    setSystemTime();
  }
});

test("the settled daily range does not invent an intraday timestamp for a missing high", () => {
  const first = point("00:05", 4840, { high: 4843, low: 4824 });
  const last = point("06:25", 4746);
  const quote = { dayRangeBasis: "daily-bar" as const, changeSessionDate: day, low: 4746, high: 4870 };
  const window = { symbol: "9999", exchange: "JPX", sessionDates: [day], points: [first, last], quote };
  expect(sessionRangeReport([window]).ranges[0]).toMatchObject({ high: 4870, highAt: null, low: 4746, lowAt: last.date.toISOString() });
  expect(sessionRangeReport([{ ...window, quote: { ...quote, dayRangeSessionDate: "2026-10-29" } }]).ranges[0])
    .toMatchObject({ high: 4843, highAt: first.date.toISOString() });
});

test("GIP futures report the observed overnight bars and keep the latest observation under --limit", async () => {
  const session = "2026-11-27";
  const points = [
    { date: new Date(`${session}T07:12:00Z`), close: 83.50 },
    { date: new Date(`${session}T14:37:00Z`), close: 84.00, high: 84.18, low: 83.80 },
    { date: new Date(`${session}T18:00:00Z`), close: 82.85 },
  ];
  const asked: string[] = [];
  const market = { config: createDefaultConfig("."), store: { loadTicker: async () => null }, dataProvider: createTestDataProvider({
    getQuote: async () => createTestQuote({ symbol: "CL=F", instrumentType: "FUTURE", listingExchangeName: "NYM", marketState: "CLOSED",
      price: 83.08, dayRangeBasis: "daily-bar", dayRangeSessionDate: session, high: 85, low: 80,
      lastUpdated: Date.parse(`${session}T19:44:59Z`) }),
    getDetailedPriceHistoryWithMetadata: async (_symbol, _exchange, _start, _end, interval) => {
      asked.push(interval);
      return { resolution: "1m", points };
    },
  }) } as unknown as MarketContext;
  setSystemTime(new Date("2026-11-29T06:04:00Z"));
  try {
    const raw = "CL=F";
    const resolved = await resolvePaneFunction(catalog, market, parsePaneFunctionArgs(["GIP", raw, "--session", session, "--limit", "1"]),
      { command: "fn", rowWindow: true });
    const report = await buildFunctionReport(resolved, market, raw, catalog);
    const json = JSON.parse(JSON.stringify(report.data));
    expect(json.series[0]).toMatchObject({ points: [expect.objectContaining({ close: 83.5 })],
      latest: { close: 82.85, date: `${session}T18:00:00.000Z` } });
    expect(json.metadata.sessionRanges[0]).toMatchObject({ basis: "observed-bars", high: 84.18, highAt: `${session}T14:37:00.000Z`,
      lastBarAt: `${session}T18:00:00.000Z`, firstBarAt: `${session}T07:12:00.000Z` });
    expect(report.text).toContain("not a full-session range");
    expect(report.text).toMatch(/18:00 UTC\s+82\.85/);
    expect(report.text).not.toContain("session high");
    const csv = renderReportCsv(report.tables, report.data.freshness);
    expect(csv).toContain("latest observation time,2026-11-27T18:00:00.000Z");
    expect(csv).toContain("observed high");
    expect(asked).not.toContain("1d");
  } finally {
    setSystemTime();
  }
});

test("only a visible price and its actual latest interval can own the timer", () => {
  const spec = buildIntradayPriceChartPreset("BTC-USD");
  const { id, source } = spec.series[0]!;
  if (source.kind !== "security") throw new Error("Expected a price series");
  const price = createTestResolvedSeries({
    id, listing: { symbol: "BTC-USD", exchange: "CCC" }, historyResolution: "1m",
    points: extractPriceSeries([{ ...last, priceDelayMinutes: 15 }], source, "1m"),
  });
  const start = +last.date;
  const now = start + 15 * 60_000;
  expect(chartCandleCountdown(spec, [price], now)).toBeUndefined();
  const built = { ...price, barSize: "30m" as const };
  expect(chartCandleCountdown(spec, [built], now)).toEqual({ seriesId: id, start, closesAt: start + 30 * 60_000 });
  expect(chartCandleCountdown(spec, [{ ...built, hidden: true }], now)).toBeUndefined();
  const volume = { ...spec.series[0]!, source: { ...source, fieldId: "market.volume" } };
  expect(chartCandleCountdown({ ...spec, series: [volume] }, [built], now)).toBeUndefined();
});

test("the newest source candle supplies chart freshness even with a newer quote-only mark", () => {
  const spec = buildIntradayPriceChartPreset("BTC-USD");
  const { id, source } = spec.series[0]!;
  if (source.kind !== "security") throw new Error("Expected a price series");
  const date = prior.date.toISOString();
  const asOf = last.date.toISOString();
  const mark = { ...last, quoteDerived: true as const };
  const chartStatus = (bar: PricePoint) => chartBarStatuses(spec, [{ id, points: extractPriceSeries([bar, mark], source, "1m") }]);
  expect(chartStatus(mapPricePoint({ date, close: 12.27, priceVenue: "Coinbase", priceAsOf: asOf }))[0]?.venue)
    .toEqual({ venue: "Coinbase", asOf: +last.date });
  expect(chartStatus(mapPricePoint({ date, close: 12.27, priceDelayMinutes: 15 }))[0]?.delay).toBe(15);
  expect(chartStatus(prior)).toEqual([]);
});

test.each([
  { name: "declared close", points: [prior, last, bell, { ...bell, close: 12.20, sessionClose: undefined }, later], count: 4, close: true },
  { name: "unmarked bell print and adjusted daily close", points: [prior, last, { ...bell, close: 12.21, sessionClose: undefined }, later], count: 4, close: false },
  { name: "sparse session and unverifiable daily close", points: [prior, last], count: 2, close: false },
  { name: "no intraday data", points: [], count: 0, close: false },
])("dated GIP CLI and CSV preserve source observations: $name", async ({ points, count, close, name }) => {
  const requested: string[] = [];
  const buffered = points.length ? [{ ...prior, date: new Date("2026-10-29T19:37:00Z") }, ...points] : [];
  const provider = createTestDataProvider({
    getQuote: async () => createTestQuote({ symbol: "BDRY", instrumentType: "ETF", listingExchangeName: "ARCA", regularClose: 12.84,
      regularCloseSessionDate: "2026-11-27", lastUpdated: Date.parse("2026-11-27T18:00:00Z") }),
    getDetailedPriceHistoryWithMetadata: async (_symbol, _exchange, _start, _end, interval) => {
      requested.push(interval);
      return { resolution: interval === "1d" ? "1d" : "1m", sourceKey: "test", points: interval === "1d"
        ? [{ date: new Date(day), close: 12.19, low: 12.05, high: 12.42, ...(name.includes("adjusted") ? { rescaled: 2 } : {}) }]
        : buffered };
    },
  });
  const market = { config: createDefaultConfig("."), dataProvider: provider,
    store: { loadTicker: async () => null } } as unknown as MarketContext;
  const raw = "BDRY:ARCA";
  const resolved = await resolvePaneFunction(catalog, market, parsePaneFunctionArgs(["GIP", raw, "--session", day]), { command: "fn" });
  const report = await buildFunctionReport(resolved, market, raw, catalog);
  const model = (await loadResolvedHeadlessPaneModel(resolved, market, raw)).result as ChartPaneModel;
  const history = model.snapshot.intradayHistories[0]!;
  expect(history.points).toHaveLength(count);
  expect(history.bufferedPoints).toHaveLength(count ? count + 1 : 0);
  expect(model.chart.series[0]?.points ?? []).toHaveLength(count);
  expect(requested).not.toContain("1d");
  if (!count) {
    expect(report.data.empty).toBe(true);
    expect(report.data.complete).toBe(false);
    return;
  }
  const csv = renderReportCsv(report.tables!, report.data.freshness);
  expect(csv).toContain("19:38:00");
  expect(csv).toContain("12.31,811");
  if (count === 4) expect(csv).toContain("12.23,30");
  if (close) {
    expect(report.text).toContain("official close 20:00 UTC");
    expect(history.points.filter((entry) => +entry.date === +bell.date)).toEqual([bell]);
    expect(csv.split("\n").filter((line) => line.includes("20:00:00"))).toMatchObject([expect.stringContaining(",,,,12.19,")]);
    expect(model.chart.series[0]?.points.find((entry) => +entry.date === +bell.date)).toMatchObject({
      open: null, high: null, low: null, close: 12.19, volume: null, availableAt: bell.date,
    });
  } else {
    expect(report.text).toContain("last regular print 19:38 UTC; official close unavailable");
    expect(report.data.complete).toBe(false);
    expect(csv).not.toContain(",12.19,");
  }
});

test("latest completed dated GIP keeps native minute OHLCV when the CLOSED quote has no regular close", async () => {
  const session = "2026-11-27";
  const print = { date: new Date(`${session}T17:59:00Z`), open: 33.82, high: 33.88, low: 33.81, close: 33.86, volume: 710 };
  const points = [{ ...print, date: new Date(`${session}T17:58:00Z`), close: 33.82 }, print];
  const market = { config: createDefaultConfig("."), store: { loadTicker: async () => null }, dataProvider: createTestDataProvider({
    getQuote: async () => createTestQuote({ symbol: "IBIT", instrumentType: "ETF", listingExchangeName: "NASDAQ", marketState: "CLOSED",
      price: 33.85, regularClose: undefined, lastUpdated: Date.parse(`${session}T18:00:00Z`) }),
    getDetailedPriceHistoryWithMetadata: async () => ({ resolution: "1m", points }),
  }) } as unknown as MarketContext;
  const raw = "IBIT:NASDAQ";
  setSystemTime(new Date("2026-11-28T06:05:00Z"));
  try {
    const resolved = await resolvePaneFunction(catalog, market, parsePaneFunctionArgs(["GIP", raw, "--session", session]), { command: "fn" });
    const report = await buildFunctionReport(resolved, market, raw, catalog);
    const model = (await loadResolvedHeadlessPaneModel(resolved, market, raw)).result as ChartPaneModel;
    expect(model.snapshot.intradayHistories[0]).toMatchObject({ points, bufferedPoints: points });
    expect(report.text).toContain("last regular print 17:59 UTC; official close unavailable");
    expect(report.data.complete).toBe(false);
    const csv = renderReportCsv(report.tables!, report.data.freshness);
    expect(csv).toMatch(/17:59:00.*33\.82,33\.88,33\.81,33\.86,710/);
    expect(csv).not.toContain(",33.85,");
    expect(csv).not.toContain("18:00:00");
  } finally {
    setSystemTime();
  }
});

test("G's summary reads each series' latest observation under --limit and --tail, and a ratio spans its legs' window", async () => {
  // Weekday closes from Thu 20 Nov 2025 through Fri 27 Nov 2026, read on Sun 29 Nov 2026 as a 1Y chart.
  const days: Date[] = [];
  for (let time = Date.parse("2025-11-20T00:00:00Z"); time <= Date.parse("2026-11-27T00:00:00Z"); time += 86_400_000) {
    const date = new Date(time);
    if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) days.push(date);
  }
  const bars = (base: number): PricePoint[] => days.map((date, index) => {
    const close = base + index / 10;
    return { date, open: close, high: close, low: close, close, volume: 1_000 };
  });
  const history = { AAA: bars(100), BBB: bars(400) } as Record<string, PricePoint[]>;
  const provider = createTestDataProvider({
    getQuote: async (symbol) => createTestQuote({ symbol, instrumentType: "EQUITY", listingExchangeName: "NASDAQ", marketState: "CLOSED",
      price: history[symbol]!.at(-1)!.close!, lastUpdated: Date.parse("2026-11-27T21:00:00Z") }),
    getPriceHistory: async (symbol) => history[symbol] ?? [],
    getDetailedPriceHistoryWithMetadata: async (symbol) => ({ resolution: "1d", points: history[symbol] ?? [] }),
    getPriceHistoryForResolutionWithMetadata: async (symbol) => ({ resolution: "1d", points: history[symbol] ?? [] }),
  });
  const market = { config: createDefaultConfig("."), dataProvider: provider, store: { loadTicker: async () => null } } as unknown as MarketContext;
  const raw = "AAA/BBB";
  setSystemTime(new Date("2026-11-29T19:21:00Z"));
  try {
    for (const window of [["--limit", "3"], ["--tail", "3"]]) {
      const resolved = await resolvePaneFunction(catalog, market, parsePaneFunctionArgs(["G", raw, "--rangePreset", "1Y", ...window]),
        { command: "fn", rowWindow: true });
      const text = (await buildFunctionReport(resolved, market, raw, catalog)).text.replace(/\u001b\[[0-9;]*m/g, "");
      const summary = text.split("\n").filter((line) => /^(?:AAA|BBB)\S* /.test(line) && !line.includes("("));
      // Latest is the series' last observation, never the last row the cut printed; Points counts the whole series.
      expect(summary).toHaveLength(3);
      for (const line of summary) expect(line).toContain(" 27 Nov 2026 ");
      const points = summary.map((line) => Number(line.trim().split(/\s+/).at(-1)));
      expect(points[0]).toBeGreaterThan(250);
      expect(new Set(points).size).toBe(1);
      // The ratio's printed rows start where its legs' do: no carried row from before the window.
      const firstRows = text.split("\n\n").filter((block) => /^(?:AAA|BBB).*\(/.test(block)).map((block) => block.split("\n")[2]?.slice(0, 11));
      expect(firstRows).toHaveLength(3);
      expect(new Set(firstRows).size).toBe(1);
    }
  } finally {
    setSystemTime();
  }
});

test("1H and 4H are the hours of the 1D session, on a market series' own prices; a step stops at either end", () => {
  const hours = chartRangeChoices(true);
  expect(hours).toEqual(["1H", "4H", "1D", "1W", "1M", "3M", "6M", "1Y", "5Y", "ALL"]);
  expect(chartRangeChoices(false)).not.toContain("4H");
  expect(adjacentChartRange(hours, "1D", -1)).toBe("4H");
  expect(adjacentChartRange(hours, "4H", -1)).toBe("1H");
  expect(adjacentChartRange(hours, "1H", 1)).toBe("4H");
  expect(adjacentChartRange(hours, "1H", -1)).toBeNull();
  expect(adjacentChartRange(hours, "ALL", 1)).toBeNull();
  expect(adjacentChartRange(chartRangeChoices(false), "1D", -1)).toBeNull();
  // A chart left on 4H whose series no longer has a session steps out to 1D.
  expect(adjacentChartRange(chartRangeChoices(false), "4H", 1)).toBe("1D");
  // The hours load the session's bars; another range drops them, and a range drops a date window or period count.
  const windowed = { range: "1M" as const, resolution: "1m" as const, maxPoints: 20, dateWindow: { start: "2026-10-01", end: "2026-10-20" }, extendedHours: true };
  expect(withChartRange(windowed, "4H")).toEqual({ range: "1D", shortRange: "4H", resolution: "1m", extendedHours: true });
  expect(withChartRange({ range: "1D", shortRange: "1H", resolution: "auto" }, "1W")).toEqual({ range: "1W", resolution: "auto" });
});

test("the view keys step a chart wherever they are bound: { } its bars, ( ) its range; 1-8 still pick 1D to ALL", () => {
  const key = (name: string, extra: Partial<KeyEventLike> = {}): KeyEventLike => ({
    key: name, name, sequence: name, ctrl: false, shift: false, alt: false, meta: false,
    preventDefault: () => {}, stopPropagation: () => {}, ...extra,
  });
  const defaults = resolveKeybindings(undefined);
  const press = (event: KeyEventLike, bindings = defaults) => resolveChartComposerShortcut(event, 8, bindings);
  expect(press(key("{"))).toEqual({ type: "step-bars", direction: -1 });
  expect(press(key("}", { shift: true }))).toEqual({ type: "step-bars", direction: 1 });
  expect(press(key("("))).toEqual({ type: "step-range", direction: -1 });
  expect(press(key(")", { shift: true }))).toEqual({ type: "step-range", direction: 1 });
  expect(press(key("pageup", { alt: true }))).toEqual({ type: "step-range", direction: -1 });
  expect(press(key("pageup", { ctrl: true, alt: true }))).toEqual({ type: "step-bars", direction: -1 });
  expect(press(key("pagedown", { ctrl: true, alt: true }))).toEqual({ type: "step-bars", direction: 1 });
  expect(press(key("down", { alt: true }))).toBeNull();
  expect(press(key("1"))).toEqual({ type: "range", index: 0 });
  expect(press(key("8"))).toEqual({ type: "range", index: 7 });
  expect(press(key("b"))).toBe("resolution");
  // Typing in a field, or a key another handler took, steps nothing.
  expect(press(key("(", { targetEditable: true }))).toBeNull();
  expect(press(key(")", { defaultPrevented: true }))).toBeNull();
  const rebound = resolveKeybindings({ actions: { "navigate-prev-view": "Alt+Left", "navigate-next-view": "Alt+Right" } });
  expect(press(key("left", { alt: true }), rebound)).toEqual({ type: "step-bars", direction: -1 });
  expect(press(key("{"), rebound)).toBeNull();
});

test("an untouched 1D chart opens on candles wide enough to read, and 1H or 4H on the session's newest hours", () => {
  // A New York session of one-minute bars, 09:30 to 15:59.
  const open = Date.parse("2026-12-07T14:30:00Z");
  const times = Array.from({ length: 390 }, (_, index) => open + index * 60_000);
  const session = { start: new Date(times[0]!), end: new Date(times.at(-1)!) };
  const startOf = (viewport: { start: Date } | undefined) => viewport?.start.toISOString();
  // The newest hour is 60 bars from 15:00; four hours from 12:00. The end stays on the newest bar.
  expect(startOf(openingSessionViewport(session, times, "1H", null))).toBe("2026-12-07T20:00:00.000Z");
  expect(startOf(openingSessionViewport(session, times, "4H", null))).toBe("2026-12-07T17:00:00.000Z");
  expect(openingSessionViewport(session, times, "1H", null)?.end).toBe(session.end);
  // A 1440-pixel window cannot draw all 390 at a readable width; a wide one can, and opens on the whole session.
  const laptop = readableCandleCount(180, 8);
  expect(laptop).toBeLessThan(390);
  expect(readableCandleCount(300, 8)).toBeGreaterThanOrEqual(390);
  expect(readableCandleCount(4, 8)).toBe(2);
  const opened = openingSessionViewport(session, times, undefined, laptop)!;
  expect(times.filter((time) => time >= opened.start.getTime())).toHaveLength(laptop);
  expect(opened.end).toBe(session.end);
  expect(openingSessionViewport(session, times, undefined, 400)).toBe(session);
  // A line reads at any density, so only the hours cut it; four hours of candles in a narrow pane cut to fit.
  expect(openingSessionViewport(session, times, undefined, null)).toBe(session);
  const narrow = openingSessionViewport(session, times, "4H", 100)!;
  expect(times.filter((time) => time >= narrow.start.getTime())).toHaveLength(100);
  // Twenty minutes into a session the newest hour is all of it; a chart of daily bars is left alone.
  const early = { start: session.start, end: new Date(times[19]!) };
  expect(openingSessionViewport(early, times.slice(0, 20), "1H", laptop)).toBe(early);
  expect(openingSessionViewport(session, [], "1H", laptop)).toBe(session);
});

test("the bars a 1D chart opens on are its first shown market series' intraday ones", () => {
  const bars = (minutes: number[]) => minutes.map((minute) => {
    const date = new Date(Date.UTC(2026, 11, 7, 15, minute));
    return { date, observedAt: date, value: 1, close: 1 };
  });
  type SessionSeries = Parameters<typeof sessionBarTimes>[0][number];
  const series = (fields: Partial<SessionSeries>): SessionSeries => ({
    observationKind: "market", style: "candles", historyResolution: "1m", points: bars([0, 1, 2]), ...fields,
  });
  expect(sessionBarTimes([series({})])).toEqual({ times: bars([0, 1, 2]).map(({ date }) => date.getTime()), candles: true });
  // A line's bars set the hours but no width; candles beside it set both.
  expect(sessionBarTimes([series({ style: "line" })]).candles).toBe(false);
  expect(sessionBarTimes([series({ style: "line", points: bars([0]) }), series({ points: bars([5, 6]) })]).times).toHaveLength(2);
  // Hidden series, daily bars and series with no bars are not the session's.
  expect(sessionBarTimes([series({ hidden: true })]).times).toEqual([]);
  expect(sessionBarTimes([series({ historyResolution: "1d" })]).times).toEqual([]);
  expect(sessionBarTimes([series({ historyResolution: "1h", barSize: "2h" })]).times).toHaveLength(3);
  expect(sessionBarTimes([series({ observationKind: "dataset" })]).times).toEqual([]);
});

test("a pan saved before the 1H and 4H ranges still restores, and 1H, 4H and 1D each keep their own", () => {
  const gp = buildPriceChartPreset("AAPL");
  // The key builds before 1H and 4H saved for GP AAPL: no shortRange in it.
  const saved = parseChartInteractionViewport({
    authoredViewportKey: '{"range":"5Y","resolution":"auto","dateWindow":null,"maxPoints":null,'
      + '"sources":[["aapl-market-ohlcv-1","security","AAPL","","market.ohlcv","auto",""]]}',
    start: "2024-01-02T00:00:00.000Z",
    end: "2025-06-30T00:00:00.000Z",
    adaptive: false,
  });
  expect(runtimeViewportFromSetting(saved, chartAuthoredViewportKey(gp))?.requestViewport).toEqual({
    start: new Date("2024-01-02T00:00:00.000Z"),
    end: new Date("2025-06-30T00:00:00.000Z"),
  });
  // The hours of a session are charts of their own: a view saved on one comes back on it alone.
  const [day, fourHours, hour] = (["1D", "4H", "1H"] as const)
    .map((range) => chartAuthoredViewportKey({ ...gp, viewport: withChartRange(gp.viewport, range) }));
  expect(new Set([day, fourHours, hour]).size).toBe(3);
  const savedOnFourHours = { ...saved!, authoredViewportKey: fourHours! };
  expect(runtimeViewportFromSetting(savedOnFourHours, fourHours!)).not.toBeNull();
  expect(runtimeViewportFromSetting(savedOnFourHours, hour!)).toBeNull();
  expect(runtimeViewportFromSetting(savedOnFourHours, day!)).toBeNull();
});
