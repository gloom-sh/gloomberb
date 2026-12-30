import { describe, expect, test } from "bun:test";
import type { PricePoint, Quote } from "../types/financials";
import { aggregatePriceBars, formingBarWindow, hasFormingPeriodDailyCoverage, withFormingCalendarPeriodBar } from "./bar-aggregation";
import { adjacentChartBarSize, CHART_BAR_SIZE_PRESETS, chartBarSizeSource, parseChartBarSize } from "./resolution";
import { DEFAULT_CHART_SPEC, normalizeChartSpec, validateChartSpec } from "./spec";

const HOUR = 3_600_000;
const iso = (point: PricePoint) => point.date.toISOString();

/** Hourly bars from `start` (UTC), one per entry: [open, high, low, close, volume]. */
function hourly(start: string, rows: Array<[number, number, number, number, number]>, stepMs = HOUR): PricePoint[] {
  const first = Date.parse(start);
  return rows.map(([open, high, low, close, volume], index) => ({ date: new Date(first + index * stepMs), open, high, low, close, volume }));
}

function daily(dates: string[], close = (index: number) => 100 + index): PricePoint[] {
  return dates.map((date, index) => ({ date: new Date(`${date}T00:00:00Z`), open: close(index) - 0.5, high: close(index) + 1, low: close(index) - 1, close: close(index), volume: 10 }));
}

describe("formingBarWindow", () => {
  const formingBarClose = (...args: Parameters<typeof formingBarWindow>) => formingBarWindow(...args)?.closesAt ?? null;
  const stock = { symbol: "AAPL", exchange: "NASDAQ" };
  const coin = { symbol: "BTC-USD", exchange: "CCC" };

  test("counts from the drawn bar's open at each cadence, including custom minutes and hours", () => {
    const start = Date.parse("2026-10-17T00:00Z");
    for (const [size, minutes] of Object.entries({
      "1m": 1, "5m": 5, "15m": 15, "30m": 30, "45m": 45, "1h": 60, "7m": 7, "90m": 90, "4h": 240, "24h": 1440,
    })) {
      const bar = parseChartBarSize(size)!;
      const end = start + minutes * 60_000;
      expect(formingBarClose(start, bar, coin, start - 1)).toBeNull();
      expect(formingBarClose(start, bar, coin, start)).toBe(end);
      expect(formingBarClose(start, bar, coin, end - 1)).toBe(end);
      expect(formingBarClose(start, bar, coin, end)).toBeNull();
    }
    expect(formingBarClose(start + 21 * HOUR, "7h", coin, start + 23 * HOUR)).toBe(start + 24 * HOUR);
    for (const size of ["1d", "2d", "1wk", "1mo"] as const) expect(formingBarClose(start, size, coin, start)).toBeNull();
  });

  test("a delayed candle expires at its own bell, including on a short trading day", () => {
    const start = Date.parse("2026-10-16T17:30Z");
    const close = Date.parse("2026-10-16T20:00Z");
    expect(formingBarClose(start, "4h", stock, start + HOUR)).toBe(close);
    expect(formingBarClose(start, "4h", stock, close)).toBeNull();
    expect(formingBarClose(close, "1h", stock, close)).toBeNull();
    const early = Date.parse("2026-11-27T18:00Z");
    expect(formingBarClose(early - HOUR / 2, "1h", stock, early - 1)).toBe(early);
    expect(formingBarClose(early - HOUR / 2, "1h", stock, early)).toBeNull();
    const late = early + 3 * HOUR; // 16:00 New York on the 04:00, 10:00, 16:00 grid.
    expect(formingBarClose(late, "6h", { ...stock, extendedHours: true }, late)).toBe(early + 4 * HOUR);
    const holiday = Date.parse("2026-11-26T15:00Z");
    expect(formingBarClose(holiday, "1h", stock, holiday)).toBeNull();
  });

  test("the morning ends at lunch and the afternoon has its own bars", () => {
    const hk = { symbol: "0700", exchange: "HKEX" };
    const lunch = Date.parse("2026-10-16T04:00Z");
    expect(formingBarClose(lunch - HOUR / 2, "1h", hk, lunch - 1)).toBe(lunch);
    expect(formingBarClose(lunch - HOUR / 2, "1h", hk, lunch)).toBeNull();
    expect(formingBarClose(lunch, "1h", hk, lunch)).toBeNull();
    expect(formingBarClose(lunch + HOUR, "1h", hk, lunch + HOUR)).toBe(lunch + 2 * HOUR);
    // The 09:30 to 13:30 aggregate resumes at 13:00. The 3h grid starts its second bar during lunch.
    const open = lunch - 2.5 * HOUR;
    expect(formingBarWindow(open, "4h", hk, lunch - 1)).toMatchObject({
      closesAt: open + 4 * HOUR, pause: { start: lunch, end: lunch + HOUR },
    });
    expect(formingBarClose(open, "4h", hk, lunch + HOUR - 1)).toBeNull();
    expect(formingBarClose(open, "4h", hk, lunch + HOUR)).toBe(open + 4 * HOUR);
    expect(formingBarClose(open + 3 * HOUR, "3h", hk, lunch + HOUR)).toBe(open + 6 * HOUR);
  });

  test("futures pause at the daily break or an earlier product break", () => {
    const es = { symbol: "ES=F", exchange: "CME" };
    const stop = Date.parse("2026-10-15T21:00Z");
    expect(formingBarClose(stop - 3 * HOUR, "4h", es, stop - 1)).toBe(stop);
    expect(formingBarClose(stop - 3 * HOUR, "4h", es, stop)).toBeNull();
    expect(formingBarClose(stop, "1h", es, stop)).toBeNull();
    expect(formingBarClose(stop + HOUR, "4h", es, stop + HOUR)).toBe(stop + 5 * HOUR);
    const corn = { symbol: "ZC=F", exchange: "CBT" };
    const pause = Date.parse("2026-10-15T12:45Z");
    expect(formingBarClose(pause - 45 * 60_000, "1h", corn, pause - 1)).toBe(pause);
    expect(formingBarClose(pause, "1h", corn, pause)).toBeNull();
  });
});

describe("aggregatePriceBars", () => {
  test("4h bars of a US stock start at the 09:30 open, and the session's last one is shorter", () => {
    // 2026-10-16, New York on daylight time: 09:30 is 13:30 UTC, and the last hourly bar opens at 15:30.
    const bars = hourly("2026-10-16T13:30:00Z", [
      [100, 102, 99, 101, 10], [101, 104, 100, 103, 20], [103, 103, 98, 99, 30], [99, 100, 97, 98, 40],
      [98, 99, 96, 97, 50], [97, 101, 97, 100, 60], [100, 100.5, 99.5, 100.2, 70],
    ]);
    const built = aggregatePriceBars(bars, "4h", { symbol: "AAPL", exchange: "NASDAQ" });
    expect(built.map(iso)).toEqual(["2026-10-16T13:30:00.000Z", "2026-10-16T17:30:00.000Z"]);
    expect(built[0]).toMatchObject({ open: 100, high: 104, low: 97, close: 98, volume: 100 });
    expect(built[1]).toMatchObject({ open: 98, high: 101, low: 96, close: 100.2, volume: 180 });
  });

  test("a future's 4h bars follow its 17:00 Chicago session, across the weekend", () => {
    // CME Globex opens 17:00 Central (22:00 UTC in October); hourly bars start on the clock.
    const friday = hourly("2026-10-16T12:00:00Z", Array.from({ length: 9 }, (_, index) => [7800 + index, 7801 + index, 7799 + index, 7800.5 + index, 1000] as [number, number, number, number, number]));
    const sunday = hourly("2026-10-18T22:00:00Z", Array.from({ length: 5 }, (_, index) => [7730 + index, 7731 + index, 7729 + index, 7730.5 + index, 500] as [number, number, number, number, number]));
    const built = aggregatePriceBars([...friday, ...sunday], "4h", { symbol: "ES=F", exchange: "" });
    // Friday's session opened Thursday 22:00 UTC: 22, 02, 06, 10, 14 and 18 UTC. Sunday's opens a new one at 22:00.
    expect(built.map(iso)).toEqual([
      "2026-10-16T10:00:00.000Z", "2026-10-16T14:00:00.000Z", "2026-10-16T18:00:00.000Z",
      "2026-10-18T22:00:00.000Z", "2026-10-19T02:00:00.000Z",
    ]);
    expect(built.map((bar) => bar.volume)).toEqual([2000, 4000, 3000, 2000, 500]);
    expect(built[3]).toMatchObject({ open: 7730, close: 7733.5, high: 7734, low: 7729 });
  });

  test("the forming bar holds the bars so far and stays partial while its last one is", () => {
    const bars = hourly("2026-10-16T13:30:00Z", [[100, 101, 99, 100.5, 10], [100.5, 103, 100, 102, 5]]);
    bars[1] = { ...bars[1]!, partial: true };
    const [forming] = aggregatePriceBars(bars, "4h", { symbol: "AAPL", exchange: "NASDAQ" });
    expect(forming).toMatchObject({ date: new Date("2026-10-16T13:30:00Z"), open: 100, high: 103, low: 99, close: 102, volume: 15, partial: true });
  });

  test("a missing source bar leaves the bar on its place, a missing period leaves no bar, and reported gaps stay gaps", () => {
    const bars = hourly("2026-10-16T13:30:00Z", [[100, 101, 99, 100, 1], [100, 102, 98, 101, 1], [101, 103, 100, 102, 1], [102, 104, 101, 103, 1]]);
    // No 13:30 bar (a halt), and nothing at all in the afternoon bucket.
    const halted = aggregatePriceBars(bars.slice(1), "4h", { symbol: "AAPL", exchange: "NASDAQ" });
    expect(halted.map(iso)).toEqual(["2026-10-16T13:30:00.000Z"]);
    expect(halted[0]).toMatchObject({ open: 100, high: 104, low: 98, close: 103, volume: 3 });
    // The next session's bars do not join the previous session's last bucket.
    const nextDay = hourly("2026-10-19T13:30:00Z", [[103, 104, 102, 103.5, 1]]);
    expect(aggregatePriceBars([...bars, ...nextDay], "2h", { symbol: "AAPL", exchange: "NASDAQ" }).map(iso))
      .toEqual(["2026-10-16T13:30:00.000Z", "2026-10-16T15:30:00.000Z", "2026-10-19T13:30:00.000Z"]);
    const gap = { date: new Date("2026-10-16T17:30:00Z"), close: Number.NaN } as PricePoint;
    const withGap = aggregatePriceBars([...bars, gap], "4h", { symbol: "AAPL", exchange: "NASDAQ" });
    expect(withGap.map(iso)).toEqual(["2026-10-16T13:30:00.000Z", "2026-10-16T17:30:00.000Z"]);
    expect(Number.isNaN(withGap[1]!.close)).toBe(true);
  });

  test("a thinly traded listing's minute bars build bars that start on the open's boundaries, no two of them adjacent", () => {
    // 2026-10-16 New York: trades at 09:37, 09:52, 10:44 and 11:13 only.
    const sparse = ["13:37", "13:52", "14:44", "15:13"].map((time, index) => ({
      date: new Date(`2026-10-16T${time}:00Z`), open: 10 + index, high: 11 + index, low: 9 + index, close: 10.5 + index, volume: 100,
    }));
    const listing = { symbol: "TINY", exchange: "NASDAQ" };
    const fives = ["2026-10-16T13:35:00.000Z", "2026-10-16T13:50:00.000Z", "2026-10-16T14:40:00.000Z", "2026-10-16T15:10:00.000Z"];
    expect(aggregatePriceBars(sparse, "5m", { ...listing, resolution: "1m" }).map(iso)).toEqual(fives);
    // Told nothing, the 15 minutes between its closest trades are no bar's length: the bars still start on the boundaries.
    expect(aggregatePriceBars(sparse, "5m", listing).map(iso)).toEqual(fives);
    const hours = aggregatePriceBars(sparse, "1h", { ...listing, resolution: "1m" });
    expect(hours.map(iso)).toEqual(["2026-10-16T13:30:00.000Z", "2026-10-16T14:30:00.000Z"]);
    expect(hours[1]).toMatchObject({ open: 12, high: 14, low: 11, close: 13.5, volume: 200 });
  });

  test("with extended hours, 4h bars start at the 04:00 pre-market open, and bars built from the regular session alone fall on them", () => {
    // The chart's extended-hours source bars start on the clock: 04:00 to 19:00 New York (08:00 to 23:00 UTC).
    const extended = hourly("2026-10-16T08:00:00Z", Array.from({ length: 16 }, () => [100, 101, 99, 100.5, 10] as [number, number, number, number, number]));
    const chart = aggregatePriceBars(extended, "4h", { symbol: "AAPL", exchange: "NASDAQ", extendedHours: true, resolution: "1h" });
    expect(chart.map(iso)).toEqual(["2026-10-16T08:00:00.000Z", "2026-10-16T12:00:00.000Z", "2026-10-16T16:00:00.000Z", "2026-10-16T20:00:00.000Z"]);
    // A series computed from the regular session's bars (09:30 to 16:00), told the chart's session, lands on the chart's bars.
    const regular = hourly("2026-10-16T13:30:00Z", Array.from({ length: 7 }, () => [100, 101, 99, 100.5, 10] as [number, number, number, number, number]));
    const series = aggregatePriceBars(regular, "4h", { symbol: "AAPL", exchange: "NASDAQ", extendedHours: true, resolution: "1h" });
    expect(series.map(iso)).toEqual(["2026-10-16T12:00:00.000Z", "2026-10-16T16:00:00.000Z"]);
    // Not told, it starts at 09:30 and falls between them.
    expect(aggregatePriceBars(regular, "4h", { symbol: "AAPL", exchange: "NASDAQ", resolution: "1h" }).map(iso))
      .toEqual(["2026-10-16T13:30:00.000Z", "2026-10-16T17:30:00.000Z"]);
  });

  test("10m bars from 5m bars pair up from the open", () => {
    const fives = hourly("2026-10-16T13:30:00Z", [[1, 2, 0.5, 1.5, 1], [1.5, 3, 1, 2, 2], [2, 2.5, 1.8, 2.2, 3]], 5 * 60_000);
    const built = aggregatePriceBars(fives, "10m", { symbol: "AAPL", exchange: "NASDAQ" });
    expect(built.map(iso)).toEqual(["2026-10-16T13:30:00.000Z", "2026-10-16T13:40:00.000Z"]);
    expect(built[0]).toMatchObject({ open: 1, high: 3, low: 0.5, close: 2, volume: 3 });
  });

  test("2D bars count trading days from 1 January, skip holidays and start again each year", () => {
    // NASDAQ: 1 Jan 2026 and 19 Jan (Martin Luther King Jr. Day) are holidays. Counting from 2 Jan:
    // (2, 5), (6, 7), ... (14, 15), then 16 and 20 Jan pair across the holiday.
    const january = ["2026-01-02", "2026-01-05", "2026-01-06", "2026-01-07", "2026-01-14", "2026-01-15", "2026-01-16", "2026-01-20", "2026-01-21"];
    const built = aggregatePriceBars(daily(january), "2d", { symbol: "AAPL", exchange: "NASDAQ" });
    expect(built.map((bar) => bar.date.toISOString().slice(0, 10))).toEqual(["2026-01-02", "2026-01-06", "2026-01-14", "2026-01-16", "2026-01-21"]);
    expect(built[0]).toMatchObject({ open: 99.5, close: 101, high: 102, low: 99, volume: 20 });
    expect(built[3]).toMatchObject({ open: 105.5, close: 107, volume: 20 });
    // 2026 has 251 sessions, so 31 Dec ends the year alone and 4 Jan 2027 starts a new count.
    const yearEnd = ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-04", "2027-01-05"];
    expect(aggregatePriceBars(daily(yearEnd), "2d", { symbol: "AAPL", exchange: "NASDAQ" }).map((bar) => bar.date.toISOString().slice(0, 10)))
      .toEqual(["2026-12-28", "2026-12-29", "2026-12-31", "2027-01-04"]);
  });

  test("a coin's 3D bars count every day, a stock's 3D bars only its trading days", () => {
    const days = ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05", "2026-01-06"];
    expect(aggregatePriceBars(daily(days), "3d", { symbol: "BTC-USD", exchange: "CCC" }).map((bar) => bar.date.toISOString().slice(0, 10)))
      .toEqual(["2026-01-01", "2026-01-04"]);
    const sessions = ["2026-01-02", "2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"];
    expect(aggregatePriceBars(daily(sessions), "3d", { symbol: "ES=F", exchange: "" }).map((bar) => bar.date.toISOString().slice(0, 10)))
      .toEqual(["2026-01-02", "2026-01-07"]);
  });

  test("2W bars count from the year's first Monday and 3mo bars from January", () => {
    const mondays = ["2025-12-29", "2026-01-05", "2026-01-12", "2026-01-19", "2026-01-26"];
    expect(aggregatePriceBars(daily(mondays), "2wk", { symbol: "AAPL", exchange: "NASDAQ" }).map((bar) => bar.date.toISOString().slice(0, 10)))
      .toEqual(["2025-12-29", "2026-01-05", "2026-01-19"]);
    const months = ["2026-01-01", "2026-02-01", "2026-03-01", "2026-04-01", "2026-05-01"];
    const quarters = aggregatePriceBars(daily(months), "3mo", { symbol: "AAPL", exchange: "NASDAQ" });
    expect(quarters.map((bar) => bar.date.toISOString().slice(0, 10))).toEqual(["2026-01-01", "2026-04-01"]);
    expect(quarters[0]).toMatchObject({ open: 99.5, close: 102, high: 103, low: 99, volume: 30 });
  });

  test("a source bar whose prices contradict each other leaves its built bar blank", () => {
    const bars = hourly("2026-10-16T13:30:00Z", [[100, 101, 99, 100, 1], [100, 99, 98, 101, 1]]);
    const [built] = aggregatePriceBars(bars, "2h", { symbol: "AAPL", exchange: "NASDAQ" });
    expect(built?.integrity?.sourcePoints).toHaveLength(1);
  });
});

describe("bar sizes", () => {
  test("typed sizes read as the chart stores them", () => {
    expect(["10m", "10 min", "240", "4H", "4 hours", "60m", "2D", "3 days", "2W", "1w", "3mo", "1Y", "1h", "1d"].map(parseChartBarSize))
      .toEqual(["10m", "10m", "4h", "4h", "4h", "1h", "2d", "3d", "2wk", "1wk", "3mo", "12mo", "1h", "1d"]);
    // A capital M alone could be minutes or months; too long or empty bars are not sizes.
    expect(["3M", "25h", "13mo", "0m", "4x", ""].map(parseChartBarSize)).toEqual([null, null, null, null, null, null]);
  });

  test("a built size survives a saved or shared chart, and a stored value that is no size falls back", () => {
    const saved = (resolution: string) => normalizeChartSpec(JSON.parse(JSON.stringify({ ...DEFAULT_CHART_SPEC, viewport: { ...DEFAULT_CHART_SPEC.viewport, resolution } })));
    expect(["4h", "2d", "10m", "3mo"].map((size) => saved(size).viewport.resolution)).toEqual(["4h", "2d", "10m", "3mo"]);
    expect(["240m", "3M", "25h"].map((size) => saved(size).viewport.resolution)).toEqual(Array(3).fill(DEFAULT_CHART_SPEC.viewport.resolution));
  });

  test("a step goes to the next size by length, from any current size, and stops at either end", () => {
    expect(adjacentChartBarSize(CHART_BAR_SIZE_PRESETS, "1m", 1)).toBe("5m");
    expect(adjacentChartBarSize(CHART_BAR_SIZE_PRESETS, "5m", -1)).toBe("1m");
    expect(adjacentChartBarSize(CHART_BAR_SIZE_PRESETS, "1h", 1)).toBe("2h");
    expect(adjacentChartBarSize(CHART_BAR_SIZE_PRESETS, "4h", 1)).toBe("1d");
    // A typed size the list lacks steps to its neighbours.
    expect(adjacentChartBarSize(CHART_BAR_SIZE_PRESETS, "90m", -1)).toBe("1h");
    expect(adjacentChartBarSize(CHART_BAR_SIZE_PRESETS, "90m", 1)).toBe("2h");
    expect(adjacentChartBarSize(CHART_BAR_SIZE_PRESETS, "1m", -1)).toBeNull();
    expect(adjacentChartBarSize(CHART_BAR_SIZE_PRESETS, "1mo", 1)).toBeNull();
    // Only the sizes offered: no 1-minute bars here, so 5m is the finest.
    expect(adjacentChartBarSize(["5m", "15m", "1h"], "15m", -1)).toBe("5m");
    expect(adjacentChartBarSize(["5m", "15m", "1h"], "5m", -1)).toBeNull();
  });

  test("an hour range survives a saved chart only as the hours of a 1D session", () => {
    const saved = (viewport: Record<string, unknown>) => normalizeChartSpec(JSON.parse(JSON.stringify({
      ...DEFAULT_CHART_SPEC, viewport: { ...DEFAULT_CHART_SPEC.viewport, ...viewport },
    }))).viewport;
    expect(saved({ range: "1D", shortRange: "1H" })).toMatchObject({ range: "1D", shortRange: "1H" });
    expect(saved({ range: "1D", shortRange: "4H" }).shortRange).toBe("4H");
    // Another range, a window, a period count or no hour range at all leaves none.
    expect(saved({ range: "1W", shortRange: "1H" }).shortRange).toBeUndefined();
    expect(saved({ range: "1D", shortRange: "2H" }).shortRange).toBeUndefined();
    expect(saved({ range: "1D", shortRange: "1H", maxPoints: 20 }).shortRange).toBeUndefined();
    expect(saved({ range: "1D", shortRange: "1H", dateWindow: { start: "2026-10-01", end: "2026-10-02" } }).shortRange).toBeUndefined();
    expect("shortRange" in saved({ range: "1D" })).toBe(false);
    // A spec edited to another range with its hour range left behind fails validation, so it is read again.
    const stale = { ...DEFAULT_CHART_SPEC, viewport: { ...DEFAULT_CHART_SPEC.viewport, range: "1M" as const, shortRange: "1H" as const } };
    expect(validateChartSpec(stale).errors.map((issue) => issue.path)).toContain("viewport.shortRange");
  });

  test("a size is built from the longest source bars that divide it and that the source serves", () => {
    expect(chartBarSizeSource("4h")).toBe("1h");
    expect(chartBarSizeSource("10m")).toBe("5m");
    expect(chartBarSizeSource("90m")).toBe("45m");
    expect(chartBarSizeSource("90m", [{ resolution: "30m", maxRange: "6M" }, { resolution: "1h", maxRange: "1Y" }])).toBe("30m");
    expect(chartBarSizeSource("3d")).toBe("1d");
    expect(chartBarSizeSource("2wk")).toBe("1wk");
    // A future whose session opens at 04:15 needs bars that start on its open.
    expect(chartBarSizeSource("2h", [], 4 * 60 + 15)).toBe("15m");
  });

  test("forming weekly and monthly bars sum verified sessions, reject gaps/missing volume/unit mismatches, and emit explicit coverage", () => {
    const priorWeek: PricePoint[] = [
      { date: new Date("2026-11-23T00:00:00Z"), open: 0.27, high: 0.28, low: 0.25, close: 0.26, volume: 650_000 },
    ];
    const weekDaily: PricePoint[] = [
      { date: new Date("2026-11-30T00:00:00Z"), open: 0.26, high: 0.275, low: 0.255, close: 0.27, volume: 159_000 },
      { date: new Date("2026-12-01T00:00:00Z"), open: 0.27, high: 0.27, low: 0.25, close: 0.26, volume: 43_800 },
      { date: new Date("2026-12-02T00:00:00Z"), open: 0.26, high: 0.265, low: 0.245, close: 0.25, volume: 168_000 },
      { date: new Date("2026-12-03T00:00:00Z"), open: 0.25, high: 0.26, low: 0.24, close: 0.25, volume: 348_443 },
      { date: new Date("2026-12-04T00:00:00Z"), open: 0.25, high: 0.255, low: 0.245, close: 0.255, volume: 52_000 },
    ];
    const fridayQuote: Quote = {
      symbol: "TLT",
      price: 0.255,
      open: 0.25,
      high: 0.26,
      low: 0.245,
      volume: 83_152,
      currency: "CAD",
      change: 0.005,
      changePercent: 2.0,
      lastUpdated: Date.parse("2026-12-04T21:00:00Z"),
      listingExchangeName: "TSXV",
      marketState: "CLOSED",
      regularClose: 0.255,
      regularCloseSessionDate: "2026-12-04",
    };
    const now = Date.parse("2026-12-05T00:30:00Z");

    const weekly = withFormingCalendarPeriodBar(priorWeek, weekDaily, fridayQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now,
    });
    expect(weekly.points).toHaveLength(2);
    expect(weekly.points[1]).toMatchObject({
      date: new Date("2026-11-30T00:00:00Z"),
      open: 0.26,
      high: 0.275,
      low: 0.24,
      close: 0.255,
      volume: 802_395,
      partial: true,
    });
    expect(weekly.volumeCoverage).toEqual({
      periodStart: "2026-11-30",
      coveredThrough: "2026-12-04",
      priorSessionsVolume: 719_243,
      includedSessionVolume: 83_152,
    });

    // Monthly bucket sums only December days (Dec 1-4), reconciling Friday's quote volume.
    const priorMonth: PricePoint[] = [
      { date: new Date("2026-11-01T00:00:00Z"), open: 0.28, high: 0.30, low: 0.25, close: 0.27, volume: 2_000_000 },
    ];
    const monthly = withFormingCalendarPeriodBar(priorMonth, weekDaily, fridayQuote, "1mo", {
      symbol: "TLT", exchange: "TSXV", now,
    });
    expect(monthly.points).toHaveLength(2);
    expect(monthly.points[1]).toMatchObject({
      date: new Date("2026-12-01T00:00:00Z"),
      open: 0.27,
      high: 0.27,
      low: 0.24,
      close: 0.255,
      volume: 643_395,
      partial: true,
    });
    expect(monthly.volumeCoverage).toEqual({
      periodStart: "2026-12-01",
      coveredThrough: "2026-12-04",
      priorSessionsVolume: 560_243,
      includedSessionVolume: 83_152,
    });

    // Partial daily subsets (Friday only or missing Wednesday) do not emit a subtotal or coverage proof.
    const fridayOnly = withFormingCalendarPeriodBar(priorWeek, [weekDaily[4]!], fridayQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now,
    });
    expect(fridayOnly.points).toEqual(priorWeek);
    expect(fridayOnly.volumeCoverage).toBeUndefined();

    const missingWed = withFormingCalendarPeriodBar(
      priorWeek, [weekDaily[0]!, weekDaily[1]!, weekDaily[3]!, weekDaily[4]!], fridayQuote, "1wk",
      { symbol: "TLT", exchange: "TSXV", now },
    );
    expect(missingWed.points).toEqual(priorWeek);
    expect(missingWed.volumeCoverage).toBeUndefined();

    // Duplicate timestamps for one session reconcile without double-counting.
    const duplicatedDaily: PricePoint[] = [
      ...weekDaily,
      { date: new Date("2026-12-01T20:05:00Z"), open: 0.27, high: 0.272, low: 0.249, close: 0.26, volume: 43_800 },
      { date: new Date("2026-12-04T20:05:00Z"), open: 0.25, high: 0.256, low: 0.245, close: 0.255, volume: 70_000 },
    ];
    const deduped = withFormingCalendarPeriodBar(priorWeek, duplicatedDaily, fridayQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now,
    });
    expect(deduped.points[1]).toMatchObject({ volume: 802_395, partial: true });

    // Daily rows with no volume do not count as covered.
    const missingWedVolume: PricePoint[] = weekDaily.map((bar, index) =>
      index === 2 ? { date: bar.date, open: bar.open, high: bar.high, low: bar.low, close: bar.close } : bar,
    );
    expect(hasFormingPeriodDailyCoverage(missingWedVolume, "2026-11-30", "2026-12-04", {
      symbol: "TLT", exchange: "TSXV",
    })).toBe(false);
    expect(withFormingCalendarPeriodBar(priorWeek, missingWedVolume, fridayQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now,
    })).toEqual({ points: priorWeek });

    // Quotes with no volume (undefined or 0) do not cover the current session when its daily row also lacks volume.
    const missingFriVolume: PricePoint[] = weekDaily.map((bar, index) =>
      index === 4 ? { date: bar.date, open: bar.open, high: bar.high, low: bar.low, close: bar.close } : bar,
    );
    for (const noVolumeQuote of [{ ...fridayQuote, volume: undefined }, { ...fridayQuote, volume: 0 }]) {
      expect(hasFormingPeriodDailyCoverage(missingFriVolume, "2026-11-30", "2026-12-04", {
        symbol: "TLT", exchange: "TSXV",
      }, { quoteHasVolume: false })).toBe(false);
      expect(withFormingCalendarPeriodBar(priorWeek, missingFriVolume, noVolumeQuote, "1wk", {
        symbol: "TLT", exchange: "TSXV", now,
      })).toEqual({ points: priorWeek });
    }

    // Unit-mismatch guard runs before synthesis (CAD 0.255 closes against a 25.50 quote).
    const misScaledQuote: Quote = {
      ...fridayQuote,
      price: 25.5,
      open: 25.0,
      high: 26.0,
      low: 24.5,
      regularClose: 25.5,
    };
    expect(withFormingCalendarPeriodBar(priorWeek, weekDaily, misScaledQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now,
    })).toEqual({ points: priorWeek });

    // When existing weekly history already matches the verified full-week total, explicit coverage is returned so live merges keep it.
    const fullExisting: PricePoint[] = [
      ...priorWeek,
      { date: new Date("2026-11-30T00:00:00Z"), open: 0.26, high: 0.275, low: 0.24, close: 0.255, volume: 802_395 },
    ];
    const verifiedExisting = withFormingCalendarPeriodBar(fullExisting, weekDaily, fridayQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now,
    });
    expect(verifiedExisting.volumeCoverage).toEqual({
      periodStart: "2026-11-30",
      coveredThrough: "2026-12-04",
      priorSessionsVolume: 719_243,
      includedSessionVolume: 83_152,
    });
    expect(verifiedExisting.points.at(-1)?.volume).toBe(802_395);

    // A larger, unverified coarse weekly total is replaced by the verified daily sum rather than certified as-is.
    const inflatedCoarse: PricePoint[] = [
      ...priorWeek,
      { date: new Date("2026-11-30T00:00:00Z"), open: 0.26, high: 0.275, low: 0.24, close: 0.255, volume: 950_000 },
    ];
    const replacedCoarse = withFormingCalendarPeriodBar(inflatedCoarse, weekDaily, fridayQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now,
    });
    expect(replacedCoarse.points.at(-1)?.volume).toBe(802_395);
    expect(replacedCoarse.volumeCoverage).toEqual({
      periodStart: "2026-11-30",
      coveredThrough: "2026-12-04",
      priorSessionsVolume: 719_243,
      includedSessionVolume: 83_152,
    });

    // Prior session marked partial: true is rejected by both coverage check and synthesis; replacing with settled row restores the total.
    const wedQuote: Quote = {
      ...fridayQuote,
      price: 0.25,
      open: 0.255,
      high: 0.26,
      low: 0.245,
      regularClose: 0.25,
      volume: 168_000,
      lastUpdated: Date.parse("2026-12-02T21:00:00Z"),
      regularCloseSessionDate: "2026-12-02",
      changeSessionDate: "2026-12-02",
    };
    const partialTueDaily: PricePoint[] = [
      weekDaily[0]!,
      { ...weekDaily[1]!, volume: 20_000, partial: true },
      weekDaily[2]!,
    ];
    expect(hasFormingPeriodDailyCoverage(partialTueDaily, "2026-11-30", "2026-12-02", {
      symbol: "TLT", exchange: "TSXV",
    })).toBe(false);
    expect(withFormingCalendarPeriodBar(priorWeek, partialTueDaily, wedQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now: Date.parse("2026-12-02T21:30:00Z"),
    })).toEqual({ points: priorWeek });
    const settledTueDaily = weekDaily.slice(0, 3);
    expect(hasFormingPeriodDailyCoverage(settledTueDaily, "2026-11-30", "2026-12-02", {
      symbol: "TLT", exchange: "TSXV",
    })).toBe(true);
    const restoredWed = withFormingCalendarPeriodBar(priorWeek, settledTueDaily, wedQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now: Date.parse("2026-12-02T21:30:00Z"),
    });
    expect(restoredWed.points.at(-1)?.volume).toBe(370_800);
    expect(restoredWed.volumeCoverage).toEqual({
      periodStart: "2026-11-30",
      coveredThrough: "2026-12-02",
      priorSessionsVolume: 202_800,
      includedSessionVolume: 168_000,
    });

    // Coverage binds includedSessionVolume to the count actually used: larger daily row (180K) vs larger quote (168K).
    const dailyLargerWed = [weekDaily[0]!, weekDaily[1]!, { ...weekDaily[2]!, volume: 180_000 }];
    const withDailyCount = withFormingCalendarPeriodBar(priorWeek, dailyLargerWed, wedQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now: Date.parse("2026-12-02T21:30:00Z"),
    });
    expect(withDailyCount.points.at(-1)?.volume).toBe(382_800);
    expect(withDailyCount.volumeCoverage).toEqual({
      periodStart: "2026-11-30",
      coveredThrough: "2026-12-02",
      priorSessionsVolume: 202_800,
      includedSessionVolume: 180_000,
    });
    const dailySmallerWed = [weekDaily[0]!, weekDaily[1]!, { ...weekDaily[2]!, volume: 150_000 }];
    const withQuoteCount = withFormingCalendarPeriodBar(priorWeek, dailySmallerWed, wedQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now: Date.parse("2026-12-02T21:30:00Z"),
    });
    expect(withQuoteCount.points.at(-1)?.volume).toBe(370_800);
    expect(withQuoteCount.volumeCoverage).toEqual({
      periodStart: "2026-11-30",
      coveredThrough: "2026-12-02",
      priorSessionsVolume: 202_800,
      includedSessionVolume: 168_000,
    });

    // Confirmed closures keep volume: TSXV Canada Day (2026-07-01), TSXV Family Day Monday (2026-02-16), and HKEX HKSAR Day (2026-07-01).
    const canadaDayPrior: PricePoint[] = [
      { date: new Date("2026-06-22T00:00:00Z"), open: 0.25, high: 0.26, low: 0.24, close: 0.25, volume: 500_000 },
    ];
    const canadaDayDaily: PricePoint[] = [
      { date: new Date("2026-06-29T00:00:00Z"), open: 0.25, high: 0.27, low: 0.24, close: 0.26, volume: 159_000 },
      { date: new Date("2026-06-30T00:00:00Z"), open: 0.26, high: 0.27, low: 0.25, close: 0.26, volume: 43_800 },
    ];
    const july2Quote: Quote = {
      ...fridayQuote,
      price: 0.27,
      open: 0.26,
      high: 0.275,
      low: 0.255,
      regularClose: 0.27,
      volume: 168_000,
      lastUpdated: Date.parse("2026-07-02T19:00:00Z"),
      regularCloseSessionDate: "2026-07-02",
      changeSessionDate: "2026-07-02",
    };
    expect(hasFormingPeriodDailyCoverage(canadaDayDaily, "2026-06-29", "2026-07-02", {
      symbol: "TLT", exchange: "TSXV",
    })).toBe(true);
    const canadaDayWeek = withFormingCalendarPeriodBar(canadaDayPrior, canadaDayDaily, july2Quote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now: Date.parse("2026-07-02T19:30:00Z"),
    });
    expect(canadaDayWeek.points.at(-1)?.volume).toBe(370_800);
    expect(canadaDayWeek.volumeCoverage).toEqual({
      periodStart: "2026-06-29",
      coveredThrough: "2026-07-02",
      priorSessionsVolume: 202_800,
      includedSessionVolume: 168_000,
    });

    // Daily rows dated on a known closure (Canada Day 2026-07-01) are excluded rather than summed into bySession,
    // and cannot cover a missing trading day (Tue 2026-06-30).
    const strayHolidayRow: PricePoint = {
      date: new Date("2026-07-01T00:00:00Z"), open: 0.26, high: 0.26, low: 0.26, close: 0.26, volume: 50_000,
    };
    const canadaDayWithStrayRow = withFormingCalendarPeriodBar(
      canadaDayPrior,
      [...canadaDayDaily, strayHolidayRow],
      july2Quote,
      "1wk",
      { symbol: "TLT", exchange: "TSXV", now: Date.parse("2026-07-02T19:30:00Z") },
    );
    expect(canadaDayWithStrayRow.points.at(-1)?.volume).toBe(370_800);
    expect(canadaDayWithStrayRow.volumeCoverage).toEqual({
      periodStart: "2026-06-29",
      coveredThrough: "2026-07-02",
      priorSessionsVolume: 202_800,
      includedSessionVolume: 168_000,
    });
    expect(hasFormingPeriodDailyCoverage([canadaDayDaily[0]!, strayHolidayRow], "2026-06-29", "2026-07-02", {
      symbol: "TLT", exchange: "TSXV",
    })).toBe(false);
    expect(withFormingCalendarPeriodBar(
      canadaDayPrior,
      [canadaDayDaily[0]!, strayHolidayRow],
      july2Quote,
      "1wk",
      { symbol: "TLT", exchange: "TSXV", now: Date.parse("2026-07-02T19:30:00Z") },
    )).toEqual({ points: canadaDayPrior });

    // A Tuesday quote after a Monday TMX closure (Family Day 2026-02-16) has no prior trading days and keeps its volume.
    const familyDayPrior: PricePoint[] = [
      { date: new Date("2026-02-09T00:00:00Z"), open: 0.25, high: 0.26, low: 0.24, close: 0.25, volume: 400_000 },
    ];
    const feb17Quote: Quote = {
      ...fridayQuote,
      price: 0.26,
      open: 0.255,
      high: 0.265,
      low: 0.25,
      regularClose: 0.26,
      volume: 90_000,
      lastUpdated: Date.parse("2026-02-17T19:00:00Z"),
      regularCloseSessionDate: "2026-02-17",
      changeSessionDate: "2026-02-17",
    };
    expect(hasFormingPeriodDailyCoverage([], "2026-02-16", "2026-02-17", {
      symbol: "TLT", exchange: "TSXV",
    })).toBe(true);
    const familyDayWeek = withFormingCalendarPeriodBar(familyDayPrior, [], feb17Quote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now: Date.parse("2026-02-17T19:30:00Z"),
    });
    expect(familyDayWeek.points.at(-1)?.volume).toBe(90_000);
    expect(familyDayWeek.volumeCoverage).toEqual({
      periodStart: "2026-02-16",
      coveredThrough: "2026-02-17",
      priorSessionsVolume: 0,
      includedSessionVolume: 90_000,
    });

    // HKEX published closure (HKSAR Day 2026-07-01) keeps weekly volume and excludes a stray 2026-07-01 row.
    const hkPrior: PricePoint[] = [
      { date: new Date("2026-06-22T00:00:00Z"), open: 400, high: 410, low: 395, close: 405, volume: 5_000_000 },
    ];
    const hkDaily: PricePoint[] = [
      { date: new Date("2026-06-29T00:00:00Z"), open: 405, high: 412, low: 402, close: 410, volume: 100_000 },
      { date: new Date("2026-06-30T00:00:00Z"), open: 410, high: 415, low: 408, close: 412, volume: 50_000 },
      { date: new Date("2026-07-01T00:00:00Z"), open: 412, high: 412, low: 412, close: 412, volume: 25_000 },
    ];
    const hkJuly2Quote: Quote = {
      symbol: "0700",
      price: 415,
      open: 412,
      high: 416,
      low: 411,
      volume: 75_000,
      currency: "HKD",
      change: 3,
      changePercent: 0.73,
      lastUpdated: Date.parse("2026-07-02T07:00:00Z"),
      listingExchangeName: "HKEX",
      marketState: "REGULAR",
      changeSessionDate: "2026-07-02",
    };
    const hkWeek = withFormingCalendarPeriodBar(hkPrior, hkDaily, hkJuly2Quote, "1wk", {
      symbol: "0700", exchange: "HKEX", now: Date.parse("2026-07-02T07:05:00Z"),
    });
    expect(hkWeek.points.at(-1)?.volume).toBe(225_000);
    expect(hkWeek.volumeCoverage).toEqual({
      periodStart: "2026-06-29",
      coveredThrough: "2026-07-02",
      priorSessionsVolume: 150_000,
      includedSessionVolume: 75_000,
    });

    // Missing trading day on a venue with no known holiday calendar (EPA) withholds volume instead of assuming Tue was closed.
    const epaPrior: PricePoint[] = [
      { date: new Date("2026-07-06T00:00:00Z"), open: 100, high: 102, low: 98, close: 101, volume: 900_000 },
    ];
    const epaMon: PricePoint = { date: new Date("2026-07-13T00:00:00Z"), open: 101, high: 103, low: 100, close: 102, volume: 120_000 };
    const epaTue: PricePoint = { date: new Date("2026-07-14T00:00:00Z"), open: 102, high: 103, low: 101, close: 102.5, volume: 60_000 };
    const epaWedQuote: Quote = {
      symbol: "MC",
      price: 103,
      open: 102,
      high: 104,
      low: 101.5,
      volume: 80_000,
      currency: "EUR",
      change: 1,
      changePercent: 0.98,
      lastUpdated: Date.parse("2026-07-15T15:00:00Z"),
      listingExchangeName: "EPA",
      marketState: "REGULAR",
      changeSessionDate: "2026-07-15",
    };
    expect(hasFormingPeriodDailyCoverage([epaMon], "2026-07-13", "2026-07-15", {
      symbol: "MC", exchange: "EPA",
    })).toBe(false);
    expect(withFormingCalendarPeriodBar(epaPrior, [epaMon], epaWedQuote, "1wk", {
      symbol: "MC", exchange: "EPA", now: Date.parse("2026-07-15T15:05:00Z"),
    })).toEqual({ points: epaPrior });
    // Once every weekday session is present and settled, EPA emits the full total.
    expect(hasFormingPeriodDailyCoverage([epaMon, epaTue], "2026-07-13", "2026-07-15", {
      symbol: "MC", exchange: "EPA",
    })).toBe(true);
    const epaFullWeek = withFormingCalendarPeriodBar(epaPrior, [epaMon, epaTue], epaWedQuote, "1wk", {
      symbol: "MC", exchange: "EPA", now: Date.parse("2026-07-15T15:05:00Z"),
    });
    expect(epaFullWeek.points.at(-1)?.volume).toBe(260_000);
    expect(epaFullWeek.volumeCoverage).toEqual({
      periodStart: "2026-07-13",
      coveredThrough: "2026-07-15",
      priorSessionsVolume: 180_000,
      includedSessionVolume: 80_000,
    });

    // CSE is not sourced by TMX's holiday table, so an omitted July 1 session withholds volume rather than assuming TMX's closure.
    const cseQuote: Quote = { ...july2Quote, listingExchangeName: "CSE" };
    expect(hasFormingPeriodDailyCoverage(canadaDayDaily, "2026-06-29", "2026-07-02", {
      symbol: "TLT", exchange: "CSE",
    })).toBe(false);
    expect(withFormingCalendarPeriodBar(canadaDayPrior, canadaDayDaily, cseQuote, "1wk", {
      symbol: "TLT", exchange: "CSE", now: Date.parse("2026-07-02T19:30:00Z"),
    })).toEqual({ points: canadaDayPrior });

    // Calendar aggregation into 2wk omits consolidated volume when a constituent week lacks it,
    // while gating single-venue volume separately so complete same-venue series are preserved
    // and incomplete or mismatched single-venue series emit no subtotal.
    const twoWeek = aggregatePriceBars(
      [
        { date: new Date("2026-11-23T00:00:00Z"), open: 0.27, high: 0.28, low: 0.25, close: 0.26, volume: 650_000 },
        { date: new Date("2026-11-30T00:00:00Z"), open: 0.26, high: 0.275, low: 0.245, close: 0.25 },
      ],
      "2wk",
      { symbol: "TLT", exchange: "TSXV", resolution: "1wk" },
    );
    expect(twoWeek).toHaveLength(1);
    expect(twoWeek[0]?.close).toBe(0.25);
    expect(twoWeek[0]?.volume).toBeUndefined();
    expect(twoWeek[0]?.venueVolume).toBeUndefined();

    const completeVenueTwoWeek = aggregatePriceBars(
      [
        { date: new Date("2026-11-23T00:00:00Z"), open: 10, high: 11, low: 9, close: 10.5, venueVolume: { venue: "XNAS", volume: 100 } },
        { date: new Date("2026-11-30T00:00:00Z"), open: 10.5, high: 12, low: 10, close: 11.5, venueVolume: { venue: "XNAS", volume: 200 } },
      ],
      "2wk",
      { symbol: "TEST", exchange: "NASDAQ", resolution: "1wk" },
    );
    expect(completeVenueTwoWeek).toHaveLength(1);
    expect(completeVenueTwoWeek[0]?.volume).toBeUndefined();
    expect(completeVenueTwoWeek[0]?.venueVolume).toEqual({ venue: "XNAS", volume: 300 });

    const incompleteVenueTwoWeek = aggregatePriceBars(
      [
        { date: new Date("2026-11-23T00:00:00Z"), open: 10, high: 11, low: 9, close: 10.5, venueVolume: { venue: "XNAS", volume: 100 } },
        { date: new Date("2026-11-30T00:00:00Z"), open: 10.5, high: 12, low: 10, close: 11.5 },
      ],
      "2wk",
      { symbol: "TEST", exchange: "NASDAQ", resolution: "1wk" },
    );
    expect(incompleteVenueTwoWeek).toHaveLength(1);
    expect(incompleteVenueTwoWeek[0]?.volume).toBeUndefined();
    expect(incompleteVenueTwoWeek[0]?.venueVolume).toBeUndefined();

    const mismatchedVenueTwoWeek = aggregatePriceBars(
      [
        { date: new Date("2026-11-23T00:00:00Z"), open: 10, high: 11, low: 9, close: 10.5, venueVolume: { venue: "XNAS", volume: 100 } },
        { date: new Date("2026-11-30T00:00:00Z"), open: 10.5, high: 12, low: 10, close: 11.5, venueVolume: { venue: "XNYS", volume: 200 } },
      ],
      "2wk",
      { symbol: "TEST", exchange: "NASDAQ", resolution: "1wk" },
    );
    expect(mismatchedVenueTwoWeek).toHaveLength(1);
    expect(mismatchedVenueTwoWeek[0]?.volume).toBeUndefined();
    expect(mismatchedVenueTwoWeek[0]?.venueVolume).toBeUndefined();

    const mixedIncompleteTwoWeek = aggregatePriceBars(
      [
        { date: new Date("2026-11-23T00:00:00Z"), open: 10, high: 11, low: 9, close: 10.5, volume: 650_000 },
        { date: new Date("2026-11-30T00:00:00Z"), open: 10.5, high: 12, low: 10, close: 11.5, venueVolume: { venue: "XNAS", volume: 200 } },
      ],
      "2wk",
      { symbol: "TEST", exchange: "NASDAQ", resolution: "1wk" },
    );
    expect(mixedIncompleteTwoWeek).toHaveLength(1);
    expect(mixedIncompleteTwoWeek[0]?.volume).toBeUndefined();
    expect(mixedIncompleteTwoWeek[0]?.venueVolume).toBeUndefined();

    // Reported constituent gaps (close: NaN) preserve available OHLC but withhold both consolidated and single-venue totals.
    const consolidatedWithGap = aggregatePriceBars(
      [
        { date: new Date("2026-11-23T00:00:00Z"), open: 0.27, high: 0.28, low: 0.25, close: 0.26, volume: 650_000 },
        { date: new Date("2026-11-30T00:00:00Z"), close: Number.NaN },
      ],
      "2wk",
      { symbol: "TLT", exchange: "TSXV", resolution: "1wk" },
    );
    expect(consolidatedWithGap).toHaveLength(1);
    expect(consolidatedWithGap[0]).toMatchObject({ open: 0.27, high: 0.28, low: 0.25, close: 0.26 });
    expect(consolidatedWithGap[0]?.volume).toBeUndefined();
    expect(consolidatedWithGap[0]?.venueVolume).toBeUndefined();

    const venueOnlyWithGap = aggregatePriceBars(
      [
        { date: new Date("2026-11-23T00:00:00Z"), open: 10, high: 11, low: 9, close: 10.5, venueVolume: { venue: "XNAS", volume: 100 } },
        { date: new Date("2026-11-30T00:00:00Z"), close: Number.NaN },
      ],
      "2wk",
      { symbol: "TEST", exchange: "NASDAQ", resolution: "1wk" },
    );
    expect(venueOnlyWithGap).toHaveLength(1);
    expect(venueOnlyWithGap[0]).toMatchObject({ open: 10, high: 11, low: 9, close: 10.5 });
    expect(venueOnlyWithGap[0]?.volume).toBeUndefined();
    expect(venueOnlyWithGap[0]?.venueVolume).toBeUndefined();

    const leadingGapWithVenue = aggregatePriceBars(
      [
        { date: new Date("2026-11-23T00:00:00Z"), close: Number.NaN },
        { date: new Date("2026-11-30T00:00:00Z"), open: 10.5, high: 12, low: 10, close: 11.5, venueVolume: { venue: "XNAS", volume: 200 } },
      ],
      "2wk",
      { symbol: "TEST", exchange: "NASDAQ", resolution: "1wk" },
    );
    expect(leadingGapWithVenue).toHaveLength(1);
    expect(leadingGapWithVenue[0]).toMatchObject({ open: 10.5, high: 12, low: 10, close: 11.5 });
    expect(leadingGapWithVenue[0]?.volume).toBeUndefined();
    expect(leadingGapWithVenue[0]?.venueVolume).toBeUndefined();
  });
});
