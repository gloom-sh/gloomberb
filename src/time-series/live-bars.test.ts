import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { AppPersistence } from "../data/app-persistence";
import { AssetDataRouter } from "../sources/provider-router";
import type { DataProvider } from "../types/data-provider";
import type { PricePoint, Quote } from "../types/financials";
import { isPublishedEquityHoliday, isTimestampStaleForExchangeSession } from "../market-data/market/freshness";
import { createIdleEntry } from "../market-data/result-types";
import { createTestDataProvider } from "../test-support/data-provider";
import type { HistorySession } from "../types/price-history";
import { LiveBarAccumulator, type LiveBarOptions } from "./live-bars";
import { appendLiveQuotePoint, keepsMultiSessionVolume } from "./chart-data";
import { aggregatePriceBars, withFormingCalendarPeriodBar } from "./bar-aggregation";
import { emptyFinancials, mergeHistory } from "./base-series";
import { chartBellPairOf, chartQuoteOverrideKeyForSource, observeLiveChartQuotes } from "./live-quotes";
import { resolveChartSpecData } from "./resolve";
import { ChartResolveCache, type ChartResolveSources } from "./resolve-context";
import { reconcileChartTail } from "./tail-reconcile";
import { mergePriceHistoryWindows } from "./history-acquisition";
import { CHART_SPEC_VERSION, type ChartSpec } from "./types";

const at = (time: string) => Date.parse(`2026-09-22T${time}Z`);

function quote(time: string, price: number, volume?: number, overrides: Partial<Quote> = {}): Quote {
  return {
    symbol: "LIVE", price, currency: "USD", change: 0, changePercent: 0,
    lastUpdated: at(time), listingExchangeName: "NASDAQ", marketState: "REGULAR",
    ...(volume === undefined ? {} : { volume }),
    ...overrides,
  };
}

function bar(time: string, open: number, high: number, low: number, close: number, volume: number): PricePoint {
  return { date: new Date(at(time)), open, high, low, close, volume };
}

function dated(date: string, open: number, high: number, low: number, close: number, volume: number): PricePoint {
  return { date: new Date(`${date}T00:00:00Z`), open, high, low, close, volume };
}

describe("LiveBarAccumulator", () => {
  test.each([
    { day: "2026-09-22", hour: 20, declared: { marketState: "REGULAR" } },
    { day: "2026-11-27", hour: 18, declared: { marketState: "POST", regularClose: 33.86, regularCloseSessionDate: "2026-11-27", extendedSessionPrint: false } },
  ] as const)("$day closing print stays in the cash bar and rejected quotes cannot freeze its volume", ({ day, hour, declared }) => {
    const bell = Date.parse(`${day}T${hour}:00:00Z`);
    const cash = { date: new Date(bell - 300_000), open: 33.77, high: 33.83, low: 33.73, close: 33.82, volume: 823_316 };
    const history = [cash];
    const atBell = quote("00:00:00", 33.86, 1_060, { symbol: "IBIT", instrumentType: "ETF", lastUpdated: bell, ...declared });
    const post = { ...atBell, marketState: "POST" as const, postMarketPrice: 33.85, extendedSessionPrint: true, volume: 90_000 };
    const options = { now: bell, mode: "ohlc" as const, resolution: "5m" as const, exchange: "NASDAQ", liveSince: +cash.date };
    for (const extendedHours of [false, true]) {
      expect(appendLiveQuotePoint(history, atBell, { ...options, extendedHours })).toEqual([{ ...cash, close: 33.86, high: 33.86 }]);
    }
    const earlier = { ...cash, date: new Date(bell - 600_000) };
    expect(appendLiveQuotePoint([earlier], atBell, options)).toEqual([earlier, { date: new Date(bell), close: 33.86, sessionClose: true }]);
    expect(appendLiveQuotePoint(history, { ...atBell, marketState: "CLOSED", regularCloseSessionDate: "2026-09-21" }, options)).toBe(history);
    expect(appendLiveQuotePoint(history, post, options)).toBe(history);
    const accumulator = new LiveBarAccumulator();
    const apply = (next: Quote, now = next.lastUpdated) => accumulator.apply(history, next, { ...options, now });
    const regular = (minutes: number, price: number, volume: number) => ({ ...atBell, marketState: "REGULAR" as const, lastUpdated: bell - minutes * 60_000, price, volume });
    expect(apply(regular(3, 33.82, 1_000))).toEqual(history);
    expect(apply(regular(2, 33.83, 1_020))).toEqual([{ ...cash, close: 33.83, volume: 823_336 }]);
    expect(apply({ ...post, lastUpdated: bell - 150_000 }, bell - 120_000)).toEqual([{ ...cash, close: 33.83, volume: 823_336 }]);
    expect(apply(regular(1, 33.84, 1_040))).toEqual([{ ...cash, close: 33.84, high: 33.84, volume: 823_356 }]);
    expect(apply(post)).toEqual([{ ...cash, close: 33.84, high: 33.84, volume: 823_356 }]);
    expect(apply(atBell)).toEqual([{ ...cash, close: 33.86, high: 33.86, volume: 823_376 }]);
    expect(apply({ ...post, lastUpdated: bell + 60_000 })).toEqual([{ ...cash, close: 33.86, high: 33.86, volume: 823_376 }]);
  });

  test.each([
    { stamp: "2026-09-22T20:00:00Z", resolution: "5m", cashMinutes: 5 },
    { stamp: "2026-11-27T18:00:00Z", resolution: "5m", cashMinutes: 5 },
    { stamp: "2026-09-22T20:00:00Z", resolution: "1h", cashMinutes: 30 },
    { stamp: "2026-11-27T18:00:00Z", resolution: "1h", cashMinutes: 30 },
  ] as const)("cash and extended $resolution bars at $stamp stay separate in either order", ({ stamp, resolution, cashMinutes }) => {
    const bell = Date.parse(stamp);
    const cash = { date: new Date(bell - cashMinutes * 60_000), open: 33.77, high: 33.83, low: 33.73, close: 33.82, volume: 1_000 };
    const auction = quote("00:00:00", 33.86, 1_060, { instrumentType: "ETF", lastUpdated: bell, extendedSessionPrint: false });
    const extended = { ...auction, marketState: "POST" as const, postMarketPrice: 33.85, extendedSessionPrint: true, volume: 1_070 };
    const updatedCash = { ...cash, high: 33.86, close: 33.86, volume: 1_060 };
    const postBar = { date: new Date(bell), open: 33.85, high: 33.85, low: 33.85, close: 33.85, volume: 10 };
    for (const [first, second] of [[auction, extended], [extended, auction]] as const) {
      const accumulator = new LiveBarAccumulator();
      const apply = (next: Quote, now = next.lastUpdated) => accumulator.apply([cash], next, {
        resolution, exchange: "NASDAQ", extendedHours: true, liveSince: +cash.date, now,
      });
      const beforeBell = { ...auction, lastUpdated: bell - 60_000, price: 33.82, volume: 1_000 };
      apply(beforeBell);
      apply(first);
      expect(apply(second)).toEqual([updatedCash, postBar]);
      const nextExtended = { ...extended, postMarketPrice: 33.88, volume: 1_090, lastUpdated: bell + 60_000 };
      const updatedExtended = { ...postBar, high: 33.88, close: 33.88, volume: 30 };
      expect(apply(nextExtended)).toEqual([updatedCash, updatedExtended]);
      expect(apply({ ...auction, price: 33.70, volume: 1_065 }, nextExtended.lastUpdated))
        .toEqual([updatedCash, updatedExtended]);
      const refreshedCash = { ...updatedCash, volume: 1_064 };
      expect(accumulator.apply([refreshedCash], null, { resolution, exchange: "NASDAQ", extendedHours: true, now: nextExtended.lastUpdated }))
        .toEqual([refreshedCash, updatedExtended]);
    }
  });

  test.each(["2026-09-22T20:00:00Z", "2026-11-27T18:00:00Z"])("a POST price needs no optional trade flag to start its own hourly bar at %s", (stamp) => {
    const bell = Date.parse(stamp);
    const cash = { date: new Date(bell - 30 * 60_000), open: 33.77, high: 33.86, low: 33.73, close: 33.86, volume: 1_060 };
    const history = [cash];
    const regular = quote("00:00:00", cash.close, cash.volume, { instrumentType: "ETF", lastUpdated: bell - 1 });
    const post = { ...regular, marketState: "POST" as const, lastUpdated: bell + 1_000, postMarketPrice: 33.55, volume: 1_070 };
    const options = { now: post.lastUpdated, resolution: "1h" as const, exchange: "NASDAQ", extendedHours: true };
    for (const extendedSessionPrint of [undefined, true]) {
      const bars = new LiveBarAccumulator();
      expect(bars.apply(history, regular, { ...options, now: regular.lastUpdated })).toEqual(history);
      expect(bars.apply(history, { ...post, extendedSessionPrint: false }, options)).toEqual(history);
      const trade = { ...post, extendedSessionPrint };
      const extended = { date: new Date(bell), open: 33.55, high: 33.55, low: 33.55, close: 33.55 };
      expect(bars.apply(history, trade, options)).toEqual([cash, { ...extended, volume: 10 }]);
      expect(appendLiveQuotePoint(history, trade, { ...options, mode: "ohlc" })).toEqual([
        cash, { ...extended, date: new Date(post.lastUpdated), quoteOnly: true },
      ]);
    }

    const ambiguous = { ...post, marketState: "CLOSED" as const, postMarketPrice: undefined, price: 33.55 };
    const later = { ...options, now: bell + 4 * 60 * 60_000 };
    expect(new LiveBarAccumulator().apply(history, ambiguous, later)).toEqual(history);
    expect(appendLiveQuotePoint(history, ambiguous, { ...later, mode: "ohlc" })).toBe(history);
  });

  test("an hourly history can keep a source bar starting at the bell beside its shortened cash bar", () => {
    const history = [bar("18:30:00", 100, 101, 99, 100, 5_000), bar("19:30:00", 100, 101, 99.5, 101, 800),
      bar("20:00:00", 97, 98, 96, 97.5, 30)];
    const bars = new LiveBarAccumulator();
    const options = { now: at("20:10:00"), resolution: "1h" as const, exchange: "NASDAQ", extendedHours: true };
    expect(bars.apply(history, null, options)).toEqual(history);
    const quiet = quote("20:10:00", 101, 1_050, { marketState: "POST", postMarketPrice: 97.5, extendedSessionPrint: true });
    expect(bars.apply(history, quiet, options)).toEqual(history);
    const changed = { ...quiet, postMarketPrice: 96.5, volume: 1_060, lastUpdated: at("20:11:00") };
    expect(bars.apply(history, changed, { ...options, now: changed.lastUpdated })).toEqual([
      ...history.slice(0, -1), { ...history.at(-1)!, close: 96.5, volume: 40 },
    ]);
  });

  test("an early-close ETF's late print cannot extend regular history, even when labelled CLOSED", () => {
    const date = (time: string) => new Date(`2026-11-27T${time}Z`);
    const cash = { date: date("17:55:00"), open: 33.765, high: 33.87, low: 33.735, close: 33.86, volume: 823_316 };
    const extended = { date: date("21:55:00"), open: 33.78, high: 33.85, low: 33.78, close: 33.85, volume: 871 };
    const latest = quote("21:55:00", 33.85, 90_000_000, { symbol: "IBIT", instrumentType: "ETF", marketState: "CLOSED",
      regularClose: 33.86, regularCloseSessionDate: "2026-11-27", lastUpdated: +extended.date });
    const accumulator = new LiveBarAccumulator();
    const apply = [appendLiveQuotePoint, accumulator.apply.bind(accumulator)];
    for (const project of apply) {
      const options = { now: +date("22:00:00"), mode: "ohlc" as const, resolution: "5m" as const, exchange: "NASDAQ", liveSince: +cash.date };
      expect(project([cash], latest, options)).toEqual([cash]);
      expect(project([cash, extended], { ...latest }, { ...options, extendedHours: true }).at(-1)).toEqual(extended);
      const nonEquity = { ...latest, symbol: "BTC-USD", instrumentType: "CRYPTOCURRENCY", listingExchangeName: "CCC",
        price: 33.90, lastUpdated: +date("21:58:00") };
      expect(project([extended], nonEquity, { ...options, exchange: "CCC" }).at(-1)?.close).toBe(33.90);
    }
  });

  test("a daily partial observation does not gain an unreported open from its close", () => {
    const now = Date.parse("2026-11-27T22:00:00Z");
    const prices = [{ date: new Date("2026-11-27"), close: 33.86, high: 34.72, low: 33.21, partial: true }];
    const latest = quote("22:00:00", 33.85, 90_000_000, { symbol: "IBIT", instrumentType: "ETF", marketState: "CLOSED",
      regularClose: 33.86, regularCloseSessionDate: "2026-11-27", lastUpdated: now });
    const options = { now, mode: "ohlc" as const, resolution: "1d" as const, exchange: "NASDAQ" };
    expect(appendLiveQuotePoint(prices, latest, options)).toEqual(prices);
    expect(new LiveBarAccumulator().apply(prices, latest, options)).toEqual(prices);
  });

  test("folds every quote into the forming bar and opens a new bar at each boundary", () => {
    const history = [bar("14:00:00", 100, 101, 99, 100, 5_000), bar("14:01:00", 100, 100.5, 99.5, 100, 800)];
    const bars = new LiveBarAccumulator();
    const apply = (next: Quote) => bars.apply(history, next,
      { now: next.lastUpdated + 100, resolution: "1m", exchange: "NASDAQ", liveSince: at("14:01:10") });

    apply(quote("14:01:20", 101, 90_000));
    apply(quote("14:01:40", 102.5, 90_100));
    let points = apply(quote("14:01:50", 100.5, 90_150));
    // The loaded bar keeps its open and gains the watched extremes and trades.
    expect(points).toHaveLength(2);
    expect(points[1]).toMatchObject({ open: 100, high: 102.5, low: 99.5, close: 100.5, volume: 950 });
    expect(history[1]).toMatchObject({ high: 100.5, close: 100, volume: 800 });

    points = apply(quote("14:02:05", 101, 90_200));
    expect(points).toHaveLength(3);
    expect(points[2]).toMatchObject({ date: new Date(at("14:02:00")), open: 101, high: 101, low: 101, close: 101, volume: 50 });

    apply(quote("14:02:30", 103, 90_260));
    points = apply(quote("14:03:10", 99, 90_300));
    expect(points.map((point) => point.date.getTime())).toEqual(
      ["14:00:00", "14:01:00", "14:02:00", "14:03:00"].map(at));
    // A closed bar's volume stops at the trade count when the next bar opened.
    expect(points[1]?.volume).toBe(950);
    expect(points[2]).toMatchObject({ open: 101, high: 103, low: 101, close: 103, volume: 110 });
    expect(points[3]).toMatchObject({ open: 99, close: 99, volume: 40 });

    // A quiet stretch while watching is not missing history.
    points = apply(quote("14:09:30", 98, 90_310));
    expect(points.at(-1)).toMatchObject({ date: new Date(at("14:09:00")), close: 98, volume: 10 });
    expect(bars.takeReconcileRequest()).toBe(false);
  });

  test("prices a gap it did not watch with the quote's own bar and asks for the bars it lacks", () => {
    // Minute bars once came through 12:12 New York while the stock traded at 12:18: dropping the quote left the
    // 12:12 close as the chart's price.
    const history = [bar("17:11:00", 85.3, 85.4, 85.2, 85.27, 900), bar("17:12:00", 85.27, 85.3, 84.9, 85.02, 800)];
    const bars = new LiveBarAccumulator();
    const next = quote("17:18:20", 84.53, 120_000);
    const points = bars.apply(history, next, { now: next.lastUpdated, resolution: "1m", exchange: "NASDAQ", liveSince: at("17:18:00") });
    expect(points.slice(0, 2)).toEqual(history);
    expect(points.slice(2)).toEqual([{ date: new Date(at("17:18:00")), open: 84.53, high: 84.53, low: 84.53, close: 84.53 }]);
    expect(bars.takeReconcileRequest()).toBe(true);
    expect(bars.takeReconcileRequest()).toBe(false);

    // Bars of an earlier day are a session the history has not reached: the quote waits for it.
    const nextDay = new LiveBarAccumulator();
    const tomorrow = quote("17:18:20", 84.53, 120_000, { lastUpdated: at("17:18:20") + 24 * 60 * 60_000 });
    expect(nextDay.apply(history, tomorrow, { now: tomorrow.lastUpdated, resolution: "1m", exchange: "NASDAQ" })).toBe(history);
    expect(nextDay.takeReconcileRequest()).toBe(true);
  });

  test("extended-hours prints never form intraday bars the regular-session history cannot confirm", () => {
    const history = [bar("19:58:00", 100, 101, 99, 100, 5_000), bar("19:59:00", 100, 100.5, 99.5, 100.2, 800)];
    const bars = new LiveBarAccumulator();
    const post = quote("20:01:00", 100.4, 90_000, { marketState: "POST", postMarketPrice: 99 });
    expect(bars.apply(history, post, { now: post.lastUpdated, resolution: "1m", exchange: "NASDAQ", liveSince: at("19:00:00") }))
      .toBe(history);
  });

  test("a history with extended hours forms after-hours bars at the after-hours price, not past their close", () => {
    const history = [bar("19:58:00", 100, 101, 99, 100, 5_000), bar("19:59:00", 100, 100.5, 99.5, 100.2, 800)];
    const bars = new LiveBarAccumulator();
    const options = (next: Quote) => ({ now: next.lastUpdated, resolution: "1m" as const, exchange: "NASDAQ", liveSince: at("19:00:00"), extendedHours: true });
    const post = quote("20:01:00", 100.4, 90_000, { marketState: "POST", postMarketPrice: 99 });
    expect(bars.apply(history, post, options(post)).at(-1)).toMatchObject({ date: new Date(at("20:01:00")), close: 99 });
    // Past the after-hours close, quotes form nothing.
    const overnight = quote("23:59:30", 98.5, 90_000, { marketState: "POSTPOST", postMarketPrice: 98.5 });
    expect(bars.apply(history, overnight, options(overnight)).at(-1)).toMatchObject({ date: new Date(at("20:01:00")), close: 99 });
  });

  test("updates today's daily candle and starts the next session's candle on its date label", () => {
    const history = [bar("00:00:00", 100, 104, 98, 103, 40_000_000)];
    const bars = new LiveBarAccumulator();
    const options = (next: Quote) => ({ now: next.lastUpdated, resolution: "1d" as const, exchange: "NASDAQ" });
    let next = quote("15:00:00", 105, 41_000_000);
    bars.apply(history, next, options(next));
    next = quote("15:30:00", 97, 41_500_000);
    let points = bars.apply(history, next, options(next));
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ open: 100, high: 105, low: 97, close: 97, volume: 40_500_000 });

    // The next session's count starts from zero and all of it is today's,
    // even when the first quote seen arrives mid-morning. Nothing is taken
    // back from yesterday.
    next = { ...quote("15:00:00", 99, 2_000_000), lastUpdated: Date.parse("2026-09-23T15:00:00Z") };
    bars.apply(history, next, options(next));
    next = { ...quote("15:00:00", 101, 2_600_000), lastUpdated: Date.parse("2026-09-23T15:10:00Z") };
    points = bars.apply(history, next, options(next));
    expect(points).toHaveLength(2);
    expect(points[0]?.volume).toBe(40_500_000);
    expect(points[1]).toMatchObject({ date: new Date("2026-09-23T00:00:00Z"), open: 99, high: 101, low: 99, close: 101, volume: 2_600_000 });
  });

  describe("a calendar bar formed from the quote takes the session's own range", () => {
    // Tuesday 22 Sep 2026: the history ends on Monday's candle, as a fresh process reads it.
    const history = [dated("2026-09-21", 100, 104, 98, 103, 40_000_000)];
    const options = (next: Quote) => ({ now: next.lastUpdated, resolution: "1d" as const, exchange: "NASDAQ" });
    const session = { open: 101, high: 106, low: 100.5 };

    test("mid-session: open, high and low from the quote, widened by later prints", () => {
      const bars = new LiveBarAccumulator();
      let next = quote("15:00:00", 105, 12_000_000, session);
      expect(bars.apply(history, next, options(next)).at(-1)).toEqual({
        date: new Date("2026-09-22T00:00:00Z"), open: 101, high: 106, low: 100.5, close: 105, volume: 12_000_000,
      });
      next = quote("15:30:00", 107, 13_000_000, { ...session, high: 107.2 });
      expect(bars.apply(history, next, options(next)).at(-1)).toMatchObject({ open: 101, high: 107.2, low: 100.5, close: 107, volume: 13_000_000 });
      // A quote without the session's range falls back to the prints alone.
      next = quote("16:00:00", 99, 14_000_000);
      expect(bars.apply(history, next, options(next)).at(-1)).toMatchObject({ open: 101, high: 107.2, low: 99, close: 99 });
      expect(new LiveBarAccumulator().apply(history, next, options(next)).at(-1)).toMatchObject({ open: 99, high: 99, low: 99, close: 99 });
    });

    test("inside the settle window after the close: the session's range, closing at the regular close", () => {
      const closed = (time: string, print: number): Quote => quote(time, print, 40_000_000, {
        ...session, marketState: "POST", postMarketPrice: print, changeSessionDate: "2026-09-22", regularClose: 103.5,
        regularCloseSessionDate: "2026-09-22", regularChange: 0.5, regularChangePercent: 0.48,
      });
      const bars = new LiveBarAccumulator();
      let next = closed("20:10:00", 102.5);
      expect(bars.apply(history, next, options(next)).at(-1)).toMatchObject({
        date: new Date("2026-09-22T00:00:00Z"), open: 101, high: 106, low: 100.5, close: 103.5, volume: 40_000_000,
      });
      // An after-hours print below the day's low is not part of the session.
      next = closed("20:20:00", 95);
      expect(bars.apply(history, next, options(next)).at(-1)).toMatchObject({ open: 101, high: 106, low: 100.5, close: 103.5 });
    });

    test("a range that belongs to another session, or to other units, is not taken", () => {
      let next = quote("15:00:00", 105, 12_000_000, { ...session, changeSessionDate: "2026-09-21" });
      expect(new LiveBarAccumulator().apply(history, next, options(next)).at(-1)).toMatchObject({ open: 105, high: 105, low: 105 });
      next = quote("15:00:00", 105, 12_000_000, { open: 10_100, high: 10_600, low: 10_050 });
      expect(new LiveBarAccumulator().apply(history, next, options(next)).at(-1)).toMatchObject({ open: 105, high: 105, low: 105 });
    });
  });

  describe("a weekly or monthly bar keeps the open of its period", () => {
    const options = (next: Quote, resolution: "1wk" | "1mo") => ({ now: next.lastUpdated, resolution, exchange: "NASDAQ" });
    const day = (date: string, time: string, price: number, overrides: Partial<Quote>): Quote =>
      ({ ...quote("00:00:00", price, 30_000_000, overrides), lastUpdated: Date.parse(`${date}T${time}Z`) });

    test("observed prices keep their extremes without acting as session volume evidence", () => {
      const history = [dated("2026-09-14", 98, 101, 96, 99, 150_000_000)];
      const watched = new LiveBarAccumulator();
      const monday = day("2026-09-21", "15:00:00", 105, { open: 100, high: 107, low: 98 });
      const wed = day("2026-09-23", "15:00:00", 103, {});
      watched.apply(history, monday, options(monday, "1wk"));
      const latest = watched.apply(history, wed, options(wed, "1wk")).at(-1);
      expect(latest).toMatchObject({ open: 100, high: 107, low: 98, close: 103 });
      expect(latest?.volume).toBeUndefined();
    });

    test("history holding earlier days of the period: the open stays, the range widens", () => {
      // Thursday's session over the week's bar from Monday.
      const history = [dated("2026-09-14", 98, 101, 96, 99, 150_000_000), dated("2026-09-21", 100, 104, 98, 103, 90_000_000)];
      const next = day("2026-09-24", "15:00:00", 107, { open: 103.5, high: 108, low: 102 });
      expect(new LiveBarAccumulator().apply(history, next, options(next, "1wk")).at(-1)).toMatchObject({
        date: new Date("2026-09-21T00:00:00Z"), open: 100, high: 108, low: 98, close: 107,
      });
      const monthly = [dated("2026-08-01", 90, 99, 88, 97, 2_000_000_000), dated("2026-09-01", 97, 104, 94, 103, 1_000_000_000)];
      expect(new LiveBarAccumulator().apply(monthly, next, options(next, "1mo")).at(-1)).toMatchObject({
        date: new Date("2026-09-01T00:00:00Z"), open: 97, high: 108, low: 94, close: 107,
      });
    });

    test("a period's first session opens its bar with its own open; a later one cannot name the period's", () => {
      const weekly = [dated("2026-09-14", 98, 101, 96, 99, 150_000_000)];
      // Monday 21 Sep opens the week.
      let next = day("2026-09-21", "15:00:00", 105, { open: 101, high: 106, low: 100.5 });
      expect(new LiveBarAccumulator().apply(weekly, next, options(next, "1wk")).at(-1)).toMatchObject({
        date: new Date("2026-09-21T00:00:00Z"), open: 101, high: 106, low: 100.5, close: 105,
      });
      // Tuesday's session is the week's second: its open is not the week's.
      next = day("2026-09-22", "15:00:00", 105, { open: 101, high: 106, low: 100.5 });
      expect(new LiveBarAccumulator().apply(weekly, next, options(next, "1wk")).at(-1)).toMatchObject({
        date: new Date("2026-09-21T00:00:00Z"), open: 105, high: 106, low: 100.5, close: 105,
      });
      // Thursday 1 Oct opens October; Friday 2 Oct is its second session.
      const monthly = [dated("2026-09-01", 97, 104, 94, 103, 1_000_000_000)];
      next = day("2026-10-01", "15:00:00", 105, { open: 101, high: 106, low: 100.5 });
      expect(new LiveBarAccumulator().apply(monthly, next, options(next, "1mo")).at(-1)).toMatchObject({
        date: new Date("2026-10-01T00:00:00Z"), open: 101, high: 106, low: 100.5,
      });
      next = day("2026-10-02", "15:00:00", 105, { open: 101, high: 106, low: 100.5 });
      expect(new LiveBarAccumulator().apply(monthly, next, options(next, "1mo")).at(-1)).toMatchObject({
        date: new Date("2026-10-01T00:00:00Z"), open: 105, high: 106, low: 100.5,
      });
    });
  });

  test("an overnight price moves no daily candle: no history covers that session", () => {
    const history = [bar("00:00:00", 100, 104, 98, 103, 40_000_000)];
    const options = (next: Quote) => ({ now: next.lastUpdated, resolution: "1d" as const, exchange: "NASDAQ" });
    // Tuesday 22:30 New York, after the after-hours session.
    const evening = { ...quote("00:00:00", 104.2, 40_000_000, { marketState: "POSTPOST", changeSessionDate: "2026-09-22" }),
      lastUpdated: Date.parse("2026-09-23T02:30:00Z") };
    expect(new LiveBarAccumulator().apply(history, evening, options(evening)).at(-1)).toMatchObject({ close: 104.2 });
    const overnight: Quote = { ...evening, overnightPrice: 104.2, overnightPriceKind: "trade" };
    expect(new LiveBarAccumulator().apply(history, overnight, options(overnight))).toEqual(history);
  });

  test("a pre-market print opens no daily candle; the regular session opens it with its own count", () => {
    const history = [bar("00:00:00", 100, 104, 98, 103, 40_000_000)];
    const bars = new LiveBarAccumulator();
    const options = (next: Quote) => ({ now: next.lastUpdated, resolution: "1d" as const, exchange: "NASDAQ" });
    // Still carrying yesterday's count.
    let next: Quote = { ...quote("00:00:00", 103, 40_000_000, { marketState: "PRE", preMarketPrice: 104 }),
      lastUpdated: Date.parse("2026-09-23T12:00:00Z") };
    expect(bars.apply(history, next, options(next))).toBe(history);
    // The regular session's count starts on the same date, here first seen mid-morning.
    next = { ...quote("00:00:00", 105, 25_000_000), lastUpdated: Date.parse("2026-09-23T15:00:00Z") };
    const points = bars.apply(history, next, options(next));
    expect(points[0]?.volume).toBe(40_000_000);
    expect(points[1]).toMatchObject({ date: new Date("2026-09-23T00:00:00Z"), close: 105, volume: 25_000_000 });
  });

  test("after the close the daily candle holds at the regular close while after-hours prints arrive", () => {
    const history = [bar("00:00:00", 100, 104, 98, 103, 40_000_000)];
    const bars = new LiveBarAccumulator();
    const options = (next: Quote) => ({ now: next.lastUpdated, resolution: "1d" as const, exchange: "NASDAQ" });
    // As Gloom Cloud sends it in the after-hours session: the close, the session's print beside it.
    const closed = (time: string, print: number): Quote => quote(time, 103.5, 40_000_000, {
      marketState: "POST", postMarketPrice: print, changeSessionDate: "2026-09-22", regularClose: 103.5,
      regularCloseSessionDate: "2026-09-22", regularChange: 1.5, regularChangePercent: 1.47,
    });
    bars.apply(history, closed("20:30:00", 99), options(closed("20:30:00", 99)));
    let points = bars.apply(history, closed("23:30:00", 97), options(closed("23:30:00", 97)));
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ high: 104, low: 98, close: 103.5 });
    // Past the after-hours session the price is the last print, and the close still stands.
    const evening: Quote = { ...closed("00:00:00", 96.5), price: 96.5, marketState: "POSTPOST", lastUpdated: Date.parse("2026-09-23T00:30:00Z") };
    points = bars.apply(history, evening, options(evening));
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({ low: 98, close: 103.5 });
  });

  test("regular bars keep extended-hours prints out, including a bar still open after the close", () => {
    const history = [bar("18:30:00", 100, 101, 99, 100, 5_000), bar("19:30:00", 100, 100.5, 99.5, 100.2, 800)];
    const bars = new LiveBarAccumulator();
    const post = quote("20:10:00", 100.2, 90_000, { marketState: "POST", postMarketPrice: 97 });
    const points = bars.apply(history, post, { now: post.lastUpdated, resolution: "1h", exchange: "NASDAQ", liveSince: at("19:00:00") });
    expect(points.at(-1)).toMatchObject({ low: 99.5, close: 100.2 });
  });

  describe("a history ending in a trade-time observation", () => {
    // 5m bars, then the latest trade stamped at 14:23.
    const history = [
      bar("14:15:00", 100, 101, 99.5, 100.5, 4_000),
      bar("14:20:00", 100.5, 101, 100, 100.8, 3_000),
      bar("14:23:00", 100.9, 101.4, 100.9, 101.4, 200),
    ];
    const session: Pick<HistorySession, "timestampConvention" | "observedAt"> = {
      timestampConvention: "bar-open-with-final-observation", observedAt: at("14:23:05"),
    };

    for (const [label, declared] of [["declared by its source", session], ["undeclared", undefined]] as const) {
      test(`folds it into its bar and forms later bars on the source's grid (${label})`, () => {
        const bars = new LiveBarAccumulator();
        const apply = (next: Quote) => bars.apply(history, next,
          { now: next.lastUpdated + 100, resolution: "5m", exchange: "NASDAQ", liveSince: at("14:23:30"), session: declared });
        apply(quote("14:24:00", 101.6));
        apply(quote("14:26:00", 101.2));
        apply(quote("14:29:00", 101.0));
        const points = apply(quote("14:31:00", 100.7));
        expect(points.map((point) => point.date.toISOString().slice(11, 16))).toEqual(["14:15", "14:20", "14:25", "14:30"]);
        expect(points[1]).toMatchObject({ open: 100.5, high: 101.6, low: 100, close: 101.6, volume: 3_200 });
        expect(points[2]).toMatchObject({ open: 101.2, high: 101.2, low: 101.0, close: 101.0 });
        expect(points[3]).toMatchObject({ open: 100.7, close: 100.7 });
      });
    }

    test("a declared closing print ends the last bar instead of opening one", () => {
      const close = [bar("19:50:00", 100, 101, 99.5, 100.5, 4_000), bar("19:55:00", 100.5, 101, 100, 100.8, 3_000),
        bar("20:00:00", 100.7, 100.7, 100.7, 100.7, 0)];
      const points = new LiveBarAccumulator().apply(close, null, {
        now: at("20:05:00"), resolution: "5m", session, exchange: "NASDAQ", extendedHours: true,
      });
      expect(points).toHaveLength(2);
      expect(points[1]).toMatchObject({ date: new Date(at("19:55:00")), close: 100.7, volume: 3_000 });
    });

    test("a partial opening bar followed by clock-aligned bars is not an observation", () => {
      const opening = [bar("19:00:00", 100, 101, 99, 100, 5_000), bar("13:30:00", 100, 101, 99, 100.5, 900),
        bar("14:00:00", 100.5, 101.5, 100, 101, 700)];
      opening[0] = { ...opening[0]!, date: new Date(Date.parse("2026-09-21T19:00:00Z")) };
      const points = new LiveBarAccumulator().apply(opening, null, { now: at("14:10:00"), resolution: "1h" });
      expect(points).toBe(opening);
    });

    test("a later window supersedes the earlier observation inside one of its bars", () => {
      const window = [bar("14:20:00", 100.5, 101.4, 100, 101.2, 3_600), bar("14:25:00", 101.2, 101.6, 101, 101.3, 900)];
      expect(mergePriceHistoryWindows(history, window, "5m").map((point) => point.date.toISOString().slice(11, 16)))
        .toEqual(["14:15", "14:20", "14:25"]);
      // An observation after the window's last bar is newer than it and stays.
      expect(mergePriceHistoryWindows(history, window.slice(0, 1), "5m")).toHaveLength(3);
    });
  });
});

test.each(["2026-09-22T20:00:00Z", "2026-11-27T18:00:00Z"])("the chart observer delivers both tied bell prints at %s after the next minute", (stamp) => {
  const bell = Date.parse(stamp);
  const source = { kind: "security" as const, instrument: { symbol: "LIVE", exchange: "NASDAQ" }, fieldId: "market.ohlcv" };
  const spec: ChartSpec = {
    version: CHART_SPEC_VERSION, viewport: { range: "1D", resolution: "1h", extendedHours: true },
    panels: [{ id: "main" }], studies: [],
    series: [{ id: "price", source, style: "candles", transform: "raw", axis: "left", panelId: "main", interpolation: "none" }],
  };
  const cash = { ...bar("19:30:00", 100, 101, 99, 100, 1_000), date: new Date(bell - 30 * 60_000) };
  for (const receivedAt of [undefined, bell + 10]) {
    const auction = quote("00:00:00", 102, 1_060, { instrumentType: "ETF", lastUpdated: bell, receivedAt,
      marketState: "POST", regularClose: 102, regularCloseSessionDate: stamp.slice(0, 10), extendedSessionPrint: false });
    const extended = { ...auction, postMarketPrice: 98, volume: 1_070, extendedSessionPrint: true };
    for (const [first, second] of [[auction, extended], [extended, auction]] as const) {
      const initial = { ...auction, price: 100, volume: 1_000, marketState: "REGULAR" as const, lastUpdated: bell - 60_000 };
      let current = initial;
      let notify = () => {};
      const updates: ReadonlyMap<string, Quote>[] = [];
      const nextMinute = bell + 61_000;
      const clock = spyOn(Date, "now").mockReturnValue(nextMinute);
      let stop: (() => void) | undefined;
      try {
        stop = observeLiveChartQuotes({ readSpec: () => spec, store: {
          getQuoteEntry: () => ({ ...createIdleEntry<Quote>(), phase: "ready", data: current }),
          subscribeKeys: (_keys, listener) => { notify = listener; return () => {}; },
        }, onChange: (overrides) => updates.push(overrides) });
        const bars = new LiveBarAccumulator();
        const override = () => updates.at(-1)?.get(chartQuoteOverrideKeyForSource(source));
        const merge = (now = nextMinute, accumulator = bars, fetched?: Quote) => {
          return mergeHistory(fetched ? { ...emptyFinancials(), quote: fetched } : null, [cash], override(), now, "1h", "NASDAQ", true, undefined,
            { bars: accumulator, extendedHours: true, since: +cash.date }).priceHistory;
        };
        const publish = (next: Quote) => { current = next; notify(); };
        expect(bars.apply([cash], initial, {
          now: initial.lastUpdated, resolution: "1h", exchange: "NASDAQ", extendedHours: true,
        })).toEqual([cash]);
        publish(first);
        publish({ ...first, volume: 5_000 });
        publish(second);
        publish({ ...first });
        publish({ ...second });
        publish({ ...initial, price: 94, receivedAt: bell + 50 });
        expect(updates).toHaveLength(3);
        const laterTrade = { ...extended, postMarketPrice: 97, volume: 1_090, lastUpdated: nextMinute, receivedAt: nextMinute };
        if (receivedAt !== undefined) {
          publish({ ...laterTrade, stale: true });
          expect(merge()).toEqual([cash]);
        }
        publish(laterTrade);
        const expected = [{ ...cash, close: 102, high: 102, volume: 1_060 },
          { date: new Date(bell), open: 98, high: 98, low: 97, close: 97, volume: 30 }];
        expect(merge(nextMinute, bars, { ...laterTrade, receivedAt: nextMinute + 1 })).toEqual(expected);
        expect(merge()).toEqual(expected);

        const sessionEnded = bell + 4 * 60 * 60_000;
        expect(merge(sessionEnded, new LiveBarAccumulator()).at(0)).toEqual(cash);
        const nextSession = Date.parse(stamp.includes("11-27") ? "2026-11-30T15:00:00Z" : "2026-09-23T15:00:00Z");
        clock.mockReturnValue(nextSession);
        publish({ ...initial, lastUpdated: nextSession, receivedAt: nextSession });
        expect(chartBellPairOf(override())).toBeUndefined();
        expect(merge(nextSession, new LiveBarAccumulator()).at(0)).toEqual(cash);
      } finally {
        stop?.();
        clock.mockRestore();
      }
    }
  }
});

test.each([
  { extendedFirst: false, withNewerFetch: false },
  { extendedFirst: true, withNewerFetch: false },
  { extendedFirst: false, withNewerFetch: true },
  { extendedFirst: true, withNewerFetch: true },
])("the resolver projects a coalesced bell pair (extended first: $extendedFirst, newer fetch: $withNewerFetch)", async ({ extendedFirst, withNewerFetch }) => {
  const bell = Date.parse("2026-11-27T18:00:00Z");
  const nextMinute = bell + 61_000;
  const source = { kind: "security" as const, instrument: { symbol: "LIVE" }, fieldId: "market.ohlcv" };
  const spec: ChartSpec = {
    version: CHART_SPEC_VERSION, viewport: { range: "1D", resolution: "1h", extendedHours: true },
    panels: [{ id: "main" }], studies: [],
    series: [{ id: "price", source, style: "candles", transform: "raw", axis: "left", panelId: "main", interpolation: "none" }],
  };
  const cash = { date: new Date(bell - 30 * 60_000), open: 100, high: 101, low: 99, close: 100, volume: 1_000 };
  const initial = quote("00:00:00", 100, 1_000, { instrumentType: "ETF", lastUpdated: bell - 60_000 });
  const auction = { ...initial, lastUpdated: bell, price: 102, volume: 1_060 };
  const extended = { ...auction, marketState: "POST" as const, postMarketPrice: 98, volume: 1_070, extendedSessionPrint: true };
  const later = { ...extended, lastUpdated: nextMinute, postMarketPrice: 97, volume: 1_090 };
  let fetched = initial;
  const provider = createTestDataProvider({
    getTickerFinancials: async () => ({ ...emptyFinancials(), quote: fetched }),
    getPriceHistoryForResolutionWithMetadata: async () => ({ points: [cash], resolution: "1h", extendedHours: true }),
  });
  const cache = new ChartResolveCache();
  let current = initial;
  let notify = () => {};
  const updates: ReadonlyMap<string, Quote>[] = [];
  const clock = spyOn(Date, "now").mockReturnValue(initial.lastUpdated);
  let stop: (() => void) | undefined;
  try {
    stop = observeLiveChartQuotes({ readSpec: () => spec, store: {
      getQuoteEntry: () => ({ ...createIdleEntry<Quote>(), phase: "ready", data: current }),
      subscribeKeys: (_keys, listener) => { notify = listener; return () => {}; },
    }, onChange: (overrides) => updates.push(overrides) });
    const publish = (next: Quote) => { current = next; notify(); };
    const resolve = async () => {
      const result = await resolveChartSpecData(spec, {
        now: new Date(Date.now()), dataProvider: provider, liveSince: +cash.date, quoteOverrides: updates.at(-1),
        loadFredSeries: async () => { throw new Error("unused"); },
      }, cache);
      expect(result.errors).toEqual([]);
      return result.series.find(({ id }) => id === "price")?.points
        .map(({ date, open, high, low, close, volume }) => ({ date, open, high, low, close, volume }));
    };
    expect(await resolve()).toEqual([cash]);
    clock.mockReturnValue(nextMinute);
    publish(extendedFirst ? extended : auction);
    publish(extendedFirst ? auction : extended);
    publish(later);
    if (withNewerFetch) {
      fetched = { ...later, lastUpdated: nextMinute + 1, postMarketPrice: 96, volume: 1_100 };
      cache.financialsByInstrument.clear();
      clock.mockReturnValue(fetched.lastUpdated);
    }
    const close = withNewerFetch ? 96 : 97;
    const expected = [{ ...cash, high: 102, close: 102, volume: 1_060 },
      { date: new Date(bell), open: 98, high: 98, low: close, close, volume: withNewerFetch ? 40 : 30 }];
    expect(await resolve()).toEqual(expected);
    publish({ ...later });
    expect(updates).toHaveLength(4);
    expect(await resolve()).toEqual(expected);
  } finally {
    stop?.();
    clock.mockRestore();
  }
});

describe("reconcileChartTail", () => {
  const source = { kind: "security" as const, instrument: { symbol: "LIVE", exchange: "NASDAQ" }, fieldId: "market.ohlcv" };
  const spec: ChartSpec = {
    version: CHART_SPEC_VERSION,
    viewport: { range: "1D", resolution: "1m" },
    panels: [{ id: "main" }],
    series: [{ id: "price", source, style: "candles", transform: "raw", axis: "left", panelId: "main", interpolation: "none" }],
    studies: [],
  };

  test("settles formed bars to the provider's recent window without reloading the whole history", async () => {
    const detailRequests: Array<[Date, Date]> = [];
    let historyCalls = 0;
    let tail: PricePoint[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [] }),
      getPriceHistoryForResolution: async () => {
        historyCalls += 1;
        return [bar("14:00:00", 100, 101, 99, 100, 5_000), bar("14:01:00", 100, 100.5, 99.5, 100, 800)];
      },
      getDetailedPriceHistory: async (_symbol, _exchange, start, end) => {
        detailRequests.push([start, end]);
        return tail;
      },
    });
    const cache = new ChartResolveCache();
    const resolve = (time: string, price: number, volume: number) => {
      const sources: ChartResolveSources = {
        dataProvider: provider,
        now: new Date(at(time) + 100),
        liveSince: at("14:01:10"),
        loadFredSeries: async () => { throw new Error("unused"); },
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source), quote(time, price, volume)]]),
      };
      return resolveChartSpecData(spec, sources, cache);
    };
    const bars = async (result: Promise<Awaited<ReturnType<typeof resolveChartSpecData>>>) =>
      ((await result).bufferedSeries ?? []).find((series) => series.id === "price")!.points
        .map(({ date, open, high, low, close, volume }) => ({ time: date.toISOString().slice(11, 16), open, high, low, close, volume }));

    await resolve("14:01:30", 101, 90_000);
    await resolve("14:02:10", 102, 90_300);
    expect((await bars(resolve("14:02:20", 104, 90_400))).slice(-2)).toEqual([
      { time: "14:01", open: 100, high: 101, low: 99.5, close: 101, volume: 800 },
      { time: "14:02", open: 102, high: 104, low: 102, close: 104, volume: 400 },
    ]);

    // The provider's final 14:01 bar replaces the formed one; its partial
    // 14:02 bar keeps the extremes and latest price watched since.
    tail = [bar("14:01:00", 100, 101.2, 99.4, 101.1, 1_150), bar("14:02:00", 101.1, 103, 101, 102.5, 150)];
    expect(await reconcileChartTail({ dataProvider: provider }, cache, at("14:02:25"))).toBe(true);
    // Whole-bar and whole-minute bounds, so charts asking at once share it.
    expect(detailRequests).toEqual([[new Date(at("14:00:00")), new Date(at("14:03:00"))]]);
    expect((await bars(resolve("14:02:40", 103.5, 90_450))).slice(-3)).toEqual([
      { time: "14:00", open: 100, high: 101, low: 99, close: 100, volume: 5_000 },
      { time: "14:01", open: 100, high: 101.2, low: 99.4, close: 101.1, volume: 1_150 },
      { time: "14:02", open: 101.1, high: 104, low: 101, close: 103.5, volume: 200 },
    ]);
    expect(historyCalls).toBe(1);

    // An unchanged window is not a change.
    expect(await reconcileChartTail({ dataProvider: provider }, cache, at("14:02:50"))).toBe(false);
  });

  test("windows ending in a trade-time observation settle without stray or off-grid candles", async () => {
    const five = { ...spec, viewport: { range: "1D" as const, resolution: "5m" as const } };
    let tail: PricePoint[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [] }),
      getPriceHistoryForResolution: async () => [bar("14:15:00", 100, 101, 99.5, 100.5, 4_000),
        bar("14:20:00", 100.5, 101, 100, 100.8, 3_000), bar("14:23:00", 100.9, 101.4, 100.9, 101.4, 200)],
      getDetailedPriceHistory: async () => tail,
    });
    const cache = new ChartResolveCache();
    const resolve = async (time: string, price: number) => ((await resolveChartSpecData(five, {
      dataProvider: provider, now: new Date(at(time) + 100), liveSince: at("14:23:30"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source), quote(time, price)]]),
    }, cache)).bufferedSeries ?? []).find((series) => series.id === "price")!.points
      .map(({ date, close }) => `${date.toISOString().slice(11, 16)}=${close}`);

    await resolve("14:24:00", 101.6);
    expect(await resolve("14:26:00", 101.2)).toEqual(["14:15=100.5", "14:20=101.6", "14:25=101.2"]);
    tail = [bar("14:20:00", 100.5, 101.6, 100, 101.5, 3_500), bar("14:25:00", 101.5, 101.5, 101.1, 101.2, 600),
      bar("14:26:00", 101.2, 101.2, 101.2, 101.2, 50)];
    expect(await reconcileChartTail({ dataProvider: provider }, cache, at("14:26:10"))).toBe(true);
    expect(await resolve("14:29:00", 101.0)).toEqual(["14:15=100.5", "14:20=101.5", "14:25=101"]);
    expect(await resolve("14:31:00", 100.7)).toEqual(["14:15=100.5", "14:20=101.5", "14:25=101", "14:30=100.7"]);
  });

  test("charts of the same history settling at the same boundary share one request", async () => {
    let detailCalls = 0;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [] }),
      getPriceHistoryForResolution: async () => [bar("14:00:00", 100, 101, 99, 100, 5_000), bar("14:01:00", 100, 100.5, 99.5, 100, 800)],
      getDetailedPriceHistory: async () => {
        detailCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return [bar("14:01:00", 100, 101.2, 99.4, 101.1, 1_150), bar("14:02:00", 101.1, 103, 101, 102.5, 150)];
      },
    });
    const caches = [new ChartResolveCache(), new ChartResolveCache()];
    for (const cache of caches) {
      await resolveChartSpecData(spec, { dataProvider: provider, now: new Date(at("14:01:30")),
        loadFredSeries: async () => { throw new Error("unused"); } }, cache);
    }
    const settled = await Promise.all([
      reconcileChartTail({ dataProvider: provider }, caches[0]!, at("14:02:05")),
      reconcileChartTail({ dataProvider: provider }, caches[1]!, at("14:02:07")),
    ]);
    expect(settled).toEqual([true, true]);
    expect(detailCalls).toBe(1);
  });
});

describe("forming weekly and monthly bar volume coverage", () => {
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
  const priorFridayQuote: Quote = {
    ...fridayQuote,
    price: 0.26,
    open: 0.255,
    high: 0.27,
    low: 0.25,
    regularClose: 0.26,
    volume: 200_000,
    lastUpdated: Date.parse("2026-11-27T21:00:00Z"),
    regularCloseSessionDate: "2026-11-27",
    changeSessionDate: "2026-11-27",
  };
  const mondayQuote: Quote = {
    ...fridayQuote,
    price: 0.27,
    open: 0.26,
    high: 0.275,
    low: 0.255,
    regularClose: 0.27,
    volume: 159_000,
    lastUpdated: Date.parse("2026-11-30T21:00:00Z"),
    regularCloseSessionDate: "2026-11-30",
    changeSessionDate: "2026-11-30",
  };
  const tuesdayQuote: Quote = {
    ...fridayQuote,
    price: 0.26,
    open: 0.27,
    high: 0.27,
    low: 0.25,
    regularClose: 0.26,
    volume: 43_800,
    lastUpdated: Date.parse("2026-12-01T21:00:00Z"),
    regularCloseSessionDate: "2026-12-01",
    changeSessionDate: "2026-12-01",
  };
  const wednesdayQuote: Quote = {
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
  const weeklyHistory = [
    dated("2026-11-16", 0.28, 0.29, 0.26, 0.27, 500_000),
    dated("2026-11-23", 0.27, 0.28, 0.25, 0.26, 650_000),
  ];
  const monthlyHistory = [
    dated("2026-10-01", 0.29, 0.31, 0.27, 0.28, 1_800_000),
    dated("2026-11-01", 0.28, 0.30, 0.25, 0.27, 2_000_000),
  ];
  const weekDaily = [
    dated("2026-11-30", 0.26, 0.275, 0.255, 0.27, 159_000),
    dated("2026-12-01", 0.27, 0.27, 0.25, 0.26, 43_800),
    dated("2026-12-02", 0.26, 0.265, 0.245, 0.25, 168_000),
    dated("2026-12-03", 0.25, 0.26, 0.24, 0.25, 348_443),
    dated("2026-12-04", 0.25, 0.255, 0.245, 0.255, 52_000),
  ];
  const priceSource = { kind: "security" as const, instrument: { symbol: "TLT", exchange: "TSXV" }, fieldId: "market.ohlcv" };
  const volSource = { kind: "security" as const, instrument: { symbol: "TLT", exchange: "TSXV" }, fieldId: "market.volume" };
  const chartSpec = (resolution: "1wk" | "1mo"): ChartSpec => ({
    version: CHART_SPEC_VERSION,
    viewport: { range: "5Y", resolution },
    panels: [{ id: "price", weight: 1 }, { id: "volume", weight: 0.3 }],
    series: [
      { id: "price", source: priceSource, style: "candles", transform: "raw", axis: "left", panelId: "price", interpolation: "none" },
      { id: "vol", source: volSource, style: "bars", transform: "raw", axis: "left", panelId: "volume", interpolation: "none" },
    ],
    studies: [],
  });

  const paths = ["accumulator", "stateless"] as const;
  function projector(path: typeof paths[number]) {
    const bars = path === "accumulator" ? new LiveBarAccumulator() : undefined;
    return { apply(history: PricePoint[], quote: Quote | undefined, options: Omit<LiveBarOptions, "session"> & { session?: HistorySession }) {
      return mergeHistory(null, history, quote, options.now, options.resolution, options.exchange, true, undefined,
        { bars, volumeCoverage: options.volumeCoverage, session: options.session }).priceHistory;
    } };
  }

  function weeklyProvider(history: PricePoint[], daily: () => PricePoint[], ranged = daily) {
    return createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [] }),
      getPriceHistoryForResolution: async (_symbol, _venue, _range, resolution) => resolution === "1d" ? ranged() : history,
      getDetailedPriceHistory: async (_symbol, _venue, _start, _end, interval) => interval === "1d" ? daily() : history,
    });
  }

  function weeklyVolumeResolver(provider: DataProvider) {
    return async (quote: Quote, cache: ChartResolveCache, elapsed = 0) => {
      const chart = await resolveChartSpecData(chartSpec("1wk"), {
        dataProvider: provider, now: new Date(quote.lastUpdated + elapsed),
        loadFredSeries: async () => { throw new Error("unused"); },
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), quote]]),
      }, cache);
      return chart.series.find(series => series.id === "vol")?.points.at(-1)?.value;
    };
  }

  test.each(["detail", "range"])("first-session resolver reconciles %s daily history even when the quote has volume", async (source) => {
    const coarse = [...weeklyHistory, { ...weekDaily[0]!, volume: 50_000 }];
    const daily = [{ ...weekDaily[0]!, volume: 180_000 }];
    const resolveVolume = weeklyVolumeResolver(weeklyProvider(coarse, () => source === "detail" ? daily : [], () => daily));
    const cache = new ChartResolveCache();
    const quote = { ...mondayQuote, volume: 150_000 };
    expect(await resolveVolume(quote, cache)).toBe(180_000);
    expect(await resolveVolume(quote, cache, 5_000)).toBe(180_000);
  });

  test("warm and cold resolvers reconcile the same revised Wednesday daily count", async () => {
    let dailyCalls = 0;
    let volume = 150_000;
    const resolveVolume = weeklyVolumeResolver(weeklyProvider(weeklyHistory, () => {
      dailyCalls++;
      return [...weekDaily.slice(0, 2), { ...weekDaily[2]!, volume, partial: true }];
    }));
    const cache = new ChartResolveCache();
    expect(await resolveVolume(wednesdayQuote, cache)).toBe(370_800);
    expect(await resolveVolume(wednesdayQuote, cache, 5_000)).toBe(370_800);
    expect(dailyCalls).toBe(1);
    volume = 180_000;
    const later = { ...wednesdayQuote, lastUpdated: wednesdayQuote.lastUpdated + 125_000 };
    expect(await Promise.all([resolveVolume(later, cache), resolveVolume(later, cache)])).toEqual([382_800, 382_800]);
    expect(dailyCalls).toBe(2);
    expect(await resolveVolume(later, new ChartResolveCache())).toBe(382_800);
  });

  const wednesdayMidday = Date.parse("2026-12-02T18:00:00Z");
  const regularQuote = (): Quote => ({ ...wednesdayQuote, marketState: "REGULAR", lastUpdated: Date.now(), regularCloseSessionDate: undefined });

  test.each(["detail", "range"])("paced chart refresh revalidates the router's cached %s daily count once for overlapping resolves", async (source) => {
    const persistence = new AppPersistence(":memory:");
    let volume = 150_000;
    const calls = { detail: 0, range: 0 };
    const rows = () => [...weekDaily.slice(0, 2), { ...weekDaily[2]!, volume, partial: true }];
    const provider = weeklyProvider(weeklyHistory, () => {
      calls.detail++;
      return source === "detail" ? rows() : [weekDaily[0]!, { ...weekDaily[2]!, volume: undefined }];
    }, () => { calls.range++; return rows(); });
    const router = new AssetDataRouter(provider, [], persistence.resources);
    const resolveVolume = weeklyVolumeResolver(router);
    const cache = new ChartResolveCache();
    const rangesPerLoad = source === "range" ? 1 : 0;
    try {
      setSystemTime(new Date(wednesdayMidday));
      expect(await resolveVolume(regularQuote(), cache)).toBe(370_800);
      volume = 180_000;
      setSystemTime(new Date(wednesdayMidday + 60_000));
      expect(await resolveVolume(regularQuote(), cache)).toBe(370_800);

      setSystemTime(new Date(wednesdayMidday + 125_000));
      const cached = source === "range" ? await router.getPriceHistoryForResolution("TLT", "TSXV", "1W", "1d")
        : await router.getDetailedPriceHistory("TLT", "TSXV", new Date("2026-11-30"), new Date("2026-12-02T23:59:59.999Z"), "1d");
      expect(cached.at(-1)?.volume).toBe(150_000);
      expect(calls).toEqual({ detail: 1, range: rangesPerLoad });
      const quote = regularQuote();
      expect(await Promise.all([resolveVolume(quote, cache), resolveVolume(quote, cache)])).toEqual([382_800, 382_800]);
      expect(calls).toEqual({ detail: 2, range: rangesPerLoad * 2 });
      expect(await weeklyVolumeResolver(new AssetDataRouter(provider, []))(quote, new ChartResolveCache())).toBe(382_800);
    } finally {
      setSystemTime();
      persistence.close();
    }
  });

  test("router-backed daily gaps revalidate both history routes with backoff and stop after four attempts", async () => {
    const persistence = new AppPersistence(":memory:");
    const calls = { detail: 0, range: 0 };
    const missingTuesday = [weekDaily[0]!, weekDaily[2]!];
    const router = new AssetDataRouter(weeklyProvider(weeklyHistory,
      () => { calls.detail++; return missingTuesday; }, () => { calls.range++; return missingTuesday; }), [], persistence.resources);
    const resolveVolume = weeklyVolumeResolver(router);
    const cache = new ChartResolveCache();
    try {
      for (const [seconds, attempts] of [[0, 1], [20, 1], [31, 2], [80, 2], [92, 3], [200, 3], [213, 4], [500, 4]] as const) {
        setSystemTime(new Date(wednesdayMidday + seconds * 1000));
        const quote = regularQuote();
        expect(await Promise.all([resolveVolume(quote, cache), resolveVolume({ ...quote, volume: undefined }, cache)])).toEqual([null, null]);
        expect(calls).toEqual({ detail: attempts, range: attempts });
      }
    } finally {
      setSystemTime();
      persistence.close();
    }
  });

  test.each(paths)("%s: Saturday quotes cannot certify an unfinished month or change a completed week", (path) => {
    for (const [resolution, start, saturday, volume] of [
      ["1mo", "2026-12-01", "2026-12-05", 83_152], ["1wk", "2026-07-27", "2026-08-01", 2_500_000],
    ] as const) {
      const bar = dated(start, 205, 212, 204, 210, volume);
      const now = Date.parse(`${saturday}T16:00:00Z`);
      const options = { resolution, exchange: "NASDAQ", now };
      const quote: Quote = { symbol: "AAPL", price: 220, currency: "USD", change: 10, changePercent: 4.76, volume: 50_000, lastUpdated: now };
      const { volume: _volume, ...prices } = bar;
      const expected = [resolution === "1wk" ? bar : prices];
      const warm = projector(path);
      const friday = now - 86_400_000;
      warm.apply([bar], { ...quote, lastUpdated: friday }, { ...options, now: friday });
      for (const chart of [warm, projector(path)]) {
        expect(chart.apply([bar], undefined, options)).toEqual(expected);
        expect(chart.apply([bar], quote, options)).toEqual(expected);
      }
    }
  });

  test.each(paths)("%s: session counts are totals; absent or partial sessions are not evidence", (path) => {
    const project = projector(path);
    const options = { now: mondayQuote.lastUpdated, resolution: "1wk" as const, exchange: "TSXV" };
    const monday = [...weeklyHistory, { ...weekDaily[0]!, volume: 50_000 }];
    expect(project.apply(monday, { ...mondayQuote, volume: 150_000 }, options).at(-1)?.volume).toBe(150_000);
    const wed = { ...options, now: wednesdayQuote.lastUpdated };
    for (const daily of [[weekDaily[0]!], [weekDaily[0]!, { ...weekDaily[1]!, partial: true }],
      [weekDaily[0]!, { ...weekDaily[1]!, volume: undefined }]]) {
      const built = withFormingCalendarPeriodBar(monday, daily, wednesdayQuote, "1wk", wed);
      for (const chart of [project, projector(path)]) {
        expect(chart.apply(built.points, wednesdayQuote, { ...wed, volumeCoverage: built.volumeCoverage }).at(-1)?.volume).toBeUndefined();
      }
    }
    const noCount = { ...wednesdayQuote, volume: undefined };
    const missing = withFormingCalendarPeriodBar(monday, weekDaily.slice(0, 2), noCount, "1wk", wed);
    expect(project.apply(missing.points, noCount, { ...wed, volumeCoverage: missing.volumeCoverage }).at(-1)?.volume).toBeUndefined();
    const wrongUnits = { ...wednesdayQuote, price: 25.50, regularClose: 25.50 };
    const prior = [{ ...weeklyHistory[1]!, close: 0.255 }];
    const guarded = withFormingCalendarPeriodBar(prior, weekDaily, wrongUnits, "1wk", wed);
    expect(project.apply(guarded.points, wrongUnits, wed)).toEqual(prior);
  });

  test.each(paths)("%s: only scheduled sessions can contribute to the daily sum", (path) => {
    const dates = ["2026-06-29", "2026-06-30", "2026-07-01", "2026-07-02", "2026-07-03", "2026-07-04", "2026-07-05"];
    const daily = dates.map(day => dated(day, 10, 11, 9, 10, 100));
    const prior = [dated("2026-06-01", 10, 11, 9, 10, 1000)];
    for (const [exchange, resolution, session, rows, expected] of [
      ["TSXV", "1wk", "2026-07-02", daily, 350],
      ["CSE", "1wk", "2026-07-02", daily.filter(bar => +bar.date !== Date.parse("2026-07-01")), undefined],
      ["TSXV", "1mo", "2026-07-06", daily, 350],
    ] as const) {
      const quote: Quote = { ...mondayQuote, listingExchangeName: exchange, marketState: "REGULAR", price: 10, volume: 150,
        regularClose: undefined, changeSessionDate: session, regularCloseSessionDate: session, lastUpdated: Date.parse(`${session}T16:00:00Z`) };
      const options = { now: quote.lastUpdated, resolution, exchange };
      const built = withFormingCalendarPeriodBar(prior, rows, quote, resolution, options);
      expect(projector(path).apply(built.points, quote, { ...options, volumeCoverage: built.volumeCoverage }).at(-1)?.volume).toBe(expected);
    }
  });

  test.each(paths)("%s: custom buckets preserve single-venue totals but not subtotals across reported gaps", (path) => {
    const weekly = weeklyHistory.map((bar, index) => ({ ...bar, volume: undefined, venueVolume: { venue: "TSXV", volume: (index + 1) * 100 } }));
    const sameBucket = weekly.map((bar, index) => ({ ...bar, date: new Date(index ? "2026-11-30" : "2026-11-23") }));
    const settled = { ...mondayQuote, lastUpdated: Date.parse("2026-12-07T16:00:00Z"), changeSessionDate: "2026-12-07", regularCloseSessionDate: "2026-12-07" };
    const bucket = (rows: PricePoint[]) => aggregatePriceBars(projector(path).apply(rows, settled, {
      now: settled.lastUpdated, exchange: "TSXV", resolution: "1wk",
    }), "2wk", { resolution: "1wk", exchange: "TSXV" })[0];
    expect(bucket(sameBucket)?.venueVolume).toEqual({ venue: "TSXV", volume: 300 });
    const gap = bucket([sameBucket[0]!, { ...sameBucket[1]!, close: NaN }]);
    expect(gap?.close).toBe(sameBucket[0]!.close);
    expect(gap?.volume).toBeUndefined();
    expect(gap?.venueVolume).toBeUndefined();
    const gapInLivePeriod = projector(path).apply([sameBucket[0]!, { ...sameBucket[1]!, close: NaN }], mondayQuote, {
      now: mondayQuote.lastUpdated, exchange: "TSXV", resolution: "1wk",
    });
    const [forming] = aggregatePriceBars(gapInLivePeriod, "2wk", { resolution: "1wk", exchange: "TSXV" });
    expect(forming?.close).toBe(sameBucket[0]!.close);
    expect(forming?.venueVolume).toBeUndefined();
  });

  test("fetch time (session.observedAt) is kept apart from coverage evidence and never verifies mid-period volume", async () => {
    // Anchor holds only Monday's 159K, even though history was fetched on Wednesday.
    const anchorHistory = [...weeklyHistory, dated("2026-11-30", 0.26, 0.275, 0.255, 0.27, 159_000)];
    const wedFetchSession: HistorySession = {
      version: 1,
      kind: "regular",
      calendar: "us-equity",
      timeZone: "America/New_York",
      symbol: "TLT",
      exchange: "NASDAQ",
      interval: "1h",
      source: "gloom",
      timestampConvention: "bar-open",
      barAlignment: "session-open",
      observedAt: Date.parse("2026-12-02T20:00:00Z"),
    };
    const now = Date.parse("2026-12-02T21:30:00Z");

    // Fetch time alone never proves multi-session volume coverage (LiveBarAccumulator and appendLiveQuotePoint via mergeHistory).
    const cold = new LiveBarAccumulator().apply(anchorHistory, wednesdayQuote, {
      now, resolution: "1wk", exchange: "TSXV", session: wedFetchSession,
    });
    expect(cold[1]?.volume).toBe(650_000);
    expect(cold.at(-1)?.close).toBe(0.25);
    expect(cold.at(-1)?.volume).toBeUndefined();

    const viaMergeNoBars = mergeHistory(
      { ...emptyFinancials(), quote: wednesdayQuote }, anchorHistory, undefined, now, "1wk", "TSXV", true, undefined,
      { session: wedFetchSession },
    );
    expect(viaMergeNoBars.priceHistory.at(-1)?.volume).toBeUndefined();
    const historyOnly = mergeHistory(null, anchorHistory, wednesdayQuote, now, "1wk", "TSXV", false);
    expect(historyOnly.priceHistory.at(-1)).toMatchObject({ close: 0.27 });
    expect(historyOnly.priceHistory.at(-1)?.volume).toBeUndefined();

    // Explicit coverage evidence works even when fetch time is from an earlier day (Monday).
    const monFetchSession: HistorySession = { ...wedFetchSession, observedAt: Date.parse("2026-11-30T20:00:00Z") };
    const verifiedHistory = [...weeklyHistory, dated("2026-11-30", 0.26, 0.275, 0.245, 0.25, 370_800)];
    const wedCoverage = { periodStart: "2026-11-30", coveredThrough: "2026-12-02", priorSessionsVolume: 202_800, includedSessionVolume: 168_000 };
    const withCoverage = mergeHistory(
      { ...emptyFinancials(), quote: wednesdayQuote }, verifiedHistory, undefined, now, "1wk", "TSXV", true, undefined,
      { bars: new LiveBarAccumulator(), session: monFetchSession, volumeCoverage: wedCoverage },
    );
    expect(withCoverage.priceHistory.at(-1)?.volume).toBe(370_800);

    // End-to-end: resolving verified forming volume does not fabricate or mutate priceHistorySession.observedAt.
    let capturedSession: HistorySession | undefined;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: fridayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? weeklyHistory : weekDaily,
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? weekDaily : weeklyHistory,
    });
    const resolved = await resolveChartSpecData(chartSpec("1wk"), {
      dataProvider: provider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), fridayQuote]]),
      onSecurityData: (series, data) => {
        if (series.id === "price") capturedSession = data.priceHistorySession;
      },
    }, new ChartResolveCache());
    expect(resolved.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBe(802_395);
    expect(capturedSession).toBeUndefined();
  });

  test("warmed and cold accumulators, cold charts, and keepsMultiSessionVolume all withhold volume after a mid-period gap", async () => {
    // 1. Warmed accumulator forming a new weekly bar on Mon (159K), skipping Tue, then receiving Wed quote.
    const warmedForming = new LiveBarAccumulator();
    expect(warmedForming.apply(weeklyHistory, mondayQuote, {
      now: Date.parse("2026-11-30T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBe(159_000);
    const afterFormingGap = warmedForming.apply(weeklyHistory, wednesdayQuote, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(afterFormingGap[1]?.volume).toBe(650_000);
    expect(afterFormingGap.at(-1)).toMatchObject({ date: new Date("2026-11-30T00:00:00Z"), close: 0.25 });
    expect(afterFormingGap.at(-1)?.volume).toBeUndefined();

    // 2. Warmed accumulator with Monday's anchor (159K), skipping Tue, then receiving Wed quote without Wed coverage.
    const anchorHistory = [...weeklyHistory, dated("2026-11-30", 0.26, 0.275, 0.255, 0.27, 159_000)];
    const warmedAnchor = new LiveBarAccumulator();
    expect(warmedAnchor.apply(anchorHistory, mondayQuote, {
      now: Date.parse("2026-11-30T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBe(159_000);
    const afterAnchorGap = warmedAnchor.apply(anchorHistory, wednesdayQuote, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(afterAnchorGap[1]?.volume).toBe(650_000);
    expect(afterAnchorGap.at(-1)?.close).toBe(0.25);
    expect(afterAnchorGap.at(-1)?.volume).toBeUndefined();

    // 3. Cold accumulator, appendLiveQuotePoint, and keepsMultiSessionVolume all agree.
    expect(new LiveBarAccumulator().apply(anchorHistory, wednesdayQuote, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBeUndefined();
    expect(new LiveBarAccumulator().apply(weeklyHistory, fridayQuote, {
      now: Date.parse("2026-12-05T00:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBeUndefined();
    expect(keepsMultiSessionVolume(wednesdayQuote, wednesdayQuote.lastUpdated, "1wk", "TSXV", undefined, "2026-11-30")).toBe(false);
    expect(appendLiveQuotePoint(anchorHistory, wednesdayQuote, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      mode: "ohlc",
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBeUndefined();

    // 4. Cold chart resolution with missing Tuesday daily bar shows Wed price with null volume.
    const gapProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: wednesdayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? anchorHistory : [weekDaily[0]!, weekDaily[2]!],
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? [weekDaily[0]!, weekDaily[2]!] : anchorHistory,
    });
    const coldResolved = await resolveChartSpecData(chartSpec("1wk"), {
      dataProvider: gapProvider,
      now: new Date("2026-12-02T21:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), wednesdayQuote]]),
    }, new ChartResolveCache());
    expect(coldResolved.series.find((s) => s.id === "price")?.points.at(-1)?.value).toBe(0.25);
    expect(coldResolved.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBeNull();
    expect(coldResolved.series.find((s) => s.id === "vol")?.points.at(-2)?.value).toBe(650_000);
  });

  test.each(paths)("%s: verified anchor arriving with the first Wednesday quote keeps its full volume for both weekly and monthly bars", async (path) => {
    // Weekly: warmed on Monday (159K), skipped Tuesday; verified Wednesday anchor (370,800) arrives with the FIRST Wed quote.
    const weeklyBars = projector(path);
    const mondayAnchor = [...weeklyHistory, dated("2026-11-30", 0.26, 0.275, 0.255, 0.27, 159_000)];
    expect(weeklyBars.apply(mondayAnchor, mondayQuote, {
      now: Date.parse("2026-11-30T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBe(159_000);

    const verifiedWedWeekly = [...weeklyHistory, dated("2026-11-30", 0.26, 0.275, 0.245, 0.25, 370_800)];
    const wedWeeklyCoverage = {
      periodStart: "2026-11-30",
      coveredThrough: "2026-12-02",
      priorSessionsVolume: 202_800,
      includedSessionVolume: 168_000,
    };
    const firstWedWeekly = weeklyBars.apply(verifiedWedWeekly, wednesdayQuote, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
      volumeCoverage: wedWeeklyCoverage,
    });
    expect(firstWedWeekly[1]?.volume).toBe(650_000);
    expect(firstWedWeekly.at(-1)?.volume).toBe(370_800);

    // Subsequent Wednesday quote adds only its incremental volume (no double-counting).
    const laterWedQuote: Quote = { ...wednesdayQuote, volume: 173_000, lastUpdated: Date.parse("2026-12-02T21:05:00Z") };
    expect(weeklyBars.apply(verifiedWedWeekly, laterWedQuote, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
      volumeCoverage: wedWeeklyCoverage,
    }).at(-1)?.volume).toBe(375_800);

    // Monthly: warmed on Tuesday Dec 1 (first trading day of Dec, 43,800); verified Dec anchor (211,800) arrives with the FIRST Wed quote.
    const monthlyBars = projector(path);
    expect(monthlyBars.apply(monthlyHistory, tuesdayQuote, {
      now: Date.parse("2026-12-01T21:30:00Z"),
      resolution: "1mo",
      exchange: "TSXV",
    }).at(-1)?.volume).toBe(43_800);

    const verifiedWedMonthly = [...monthlyHistory, dated("2026-12-01", 0.27, 0.27, 0.245, 0.25, 211_800)];
    const wedMonthlyCoverage = {
      periodStart: "2026-12-01",
      coveredThrough: "2026-12-02",
      priorSessionsVolume: 43_800,
      includedSessionVolume: 168_000,
    };
    const firstWedMonthly = monthlyBars.apply(verifiedWedMonthly, wednesdayQuote, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1mo",
      exchange: "TSXV",
      volumeCoverage: wedMonthlyCoverage,
    });
    expect(firstWedMonthly[1]?.volume).toBe(2_000_000);
    expect(firstWedMonthly.at(-1)?.volume).toBe(211_800);

    // End-to-end resolver for both weekly and monthly on a warmed cache (first resolve Mon/Tue, next resolve Wed).
    const monToWedDaily = weekDaily.slice(0, 3);
    for (const { resolution, baseHistory, warmQuote, warmNow, expectedWedVolume } of [
      { resolution: "1wk" as const, baseHistory: weeklyHistory, warmQuote: mondayQuote, warmNow: "2026-11-30T21:30:00Z", expectedWedVolume: 370_800 },
      { resolution: "1mo" as const, baseHistory: monthlyHistory, warmQuote: tuesdayQuote, warmNow: "2026-12-01T21:30:00Z", expectedWedVolume: 211_800 },
    ]) {
      let currentQuote = warmQuote;
      const provider = createTestDataProvider({
        getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: currentQuote }),
        getPriceHistoryForResolution: async (_s, _e, _r, res) => res === resolution ? baseHistory : monToWedDaily,
        getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? monToWedDaily : baseHistory,
      });
      const cache = new ChartResolveCache();
      await resolveChartSpecData(chartSpec(resolution), {
        dataProvider: provider,
        now: new Date(warmNow),
        loadFredSeries: async () => { throw new Error("unused"); },
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), currentQuote]]),
      }, cache);
      currentQuote = wednesdayQuote;
      const wedResolved = await resolveChartSpecData(chartSpec(resolution), {
        dataProvider: provider,
        now: new Date("2026-12-02T21:30:00Z"),
        loadFredSeries: async () => { throw new Error("unused"); },
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), wednesdayQuote]]),
      }, cache);
      expect(wedResolved.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBe(expectedWedVolume);
    }
  });

  test("incomplete daily results are retried under the per-day key so filling the gap restores volume without reopening the chart", async () => {
    let availableDaily: PricePoint[] = [weekDaily[0]!, weekDaily[2]!]; // Missing Tuesday initially.
    let dailyDetailCalls = 0;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: wednesdayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? weeklyHistory : availableDaily,
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => {
        if (interval === "1d") {
          dailyDetailCalls += 1;
          return availableDaily;
        }
        return weeklyHistory;
      },
    });
    const cache = new ChartResolveCache();
    const resolve = (nowIso: string, q: Quote = wednesdayQuote) => resolveChartSpecData(chartSpec("1wk"), {
      dataProvider: provider,
      now: new Date(nowIso),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), q]]),
    }, cache);

    // Pass 1: incomplete daily response withholds volume and holds off retries during backoff.
    const first = await resolve("2026-12-02T21:30:00Z");
    expect(dailyDetailCalls).toBe(1);
    expect(first.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBeNull();

    // Gap fills later: after the retry window elapses, Pass 2 on the same cache retries and restores verified volume (370,800).
    availableDaily = weekDaily.slice(0, 3);
    const second = await resolve("2026-12-02T21:31:00Z");
    expect(dailyDetailCalls).toBe(2);
    expect(second.series.find((s) => s.id === "vol")?.points.at(-1)).toMatchObject({
      date: new Date("2026-11-30T00:00:00.000Z"),
      value: 370_800,
    });

    // Pass 3 reuses the now-complete cached daily bars with no extra daily fetch.
    const third = await resolve("2026-12-02T21:32:00Z", { ...wednesdayQuote, volume: 175_000, lastUpdated: Date.parse("2026-12-02T21:05:00Z") });
    expect(dailyDetailCalls).toBe(2);
    expect(third.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBe(377_800);
  });

  test("replacing a partial Tuesday daily row with a settled row restores the full weekly total", async () => {
    let availableDaily: PricePoint[] = [
      weekDaily[0]!,
      { ...weekDaily[1]!, volume: 20_000, partial: true },
      weekDaily[2]!,
    ];
    let dailyDetailCalls = 0;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: wednesdayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? weeklyHistory : availableDaily,
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => {
        if (interval === "1d") {
          dailyDetailCalls += 1;
          return availableDaily;
        }
        return weeklyHistory;
      },
    });
    const cache = new ChartResolveCache();
    const resolve = (nowIso: string) => resolveChartSpecData(chartSpec("1wk"), {
      dataProvider: provider,
      now: new Date(nowIso),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), wednesdayQuote]]),
    }, cache);

    // Partial Tuesday snapshot must not verify Wednesday's subtotal or block a retry.
    const whilePartial = await resolve("2026-12-02T21:30:00Z");
    expect(dailyDetailCalls).toBe(1);
    expect(whilePartial.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBeNull();

    // Once Tuesday settles (43,800, partial unset), the next retry restores the full 370,800 total.
    availableDaily = weekDaily.slice(0, 3);
    const afterSettled = await resolve("2026-12-02T21:31:00Z");
    expect(dailyDetailCalls).toBe(2);
    expect(afterSettled.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBe(370_800);
  });

  test.each(paths)("%s: live anchor baseline binds to the count actually used (daily count vs quote count) and never certifies a larger coarse total", (path) => {
    const now = Date.parse("2026-12-02T21:30:00Z");

    // Branch 1 (daily count used): Wed daily 180K > quote 168K -> anchor verifies 382,800 bound to 180K.
    // Reusing that anchor with 173K (or an out-of-order 160K -> 173K) stays at 382,800 until quote exceeds 180K.
    const dailyLarger = [weekDaily[0]!, weekDaily[1]!, { ...weekDaily[2]!, volume: 180_000 }];
    const builtDaily = withFormingCalendarPeriodBar(weeklyHistory, dailyLarger, wednesdayQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now,
    });
    expect(builtDaily.points.at(-1)?.volume).toBe(382_800);
    expect(builtDaily.volumeCoverage?.includedSessionVolume).toBe(180_000);
    const dailyAcc = projector(path);
    expect(dailyAcc.apply(builtDaily.points, wednesdayQuote, {
      now, resolution: "1wk", exchange: "TSXV", volumeCoverage: builtDaily.volumeCoverage,
    }).at(-1)?.volume).toBe(382_800);
    const wed173 = { ...wednesdayQuote, volume: 173_000, lastUpdated: Date.parse("2026-12-02T21:05:00Z") };
    expect(dailyAcc.apply(builtDaily.points, wed173, {
      now, resolution: "1wk", exchange: "TSXV", volumeCoverage: builtDaily.volumeCoverage,
    }).at(-1)?.volume).toBe(382_800);
    const wed160 = { ...wednesdayQuote, volume: 160_000, lastUpdated: Date.parse("2026-12-02T21:06:00Z") };
    expect(dailyAcc.apply(builtDaily.points, wed160, {
      now, resolution: "1wk", exchange: "TSXV", volumeCoverage: builtDaily.volumeCoverage,
    }).at(-1)?.volume).toBe(382_800);
    const wed174 = { ...wednesdayQuote, volume: 174_000, lastUpdated: Date.parse("2026-12-02T21:07:00Z") };
    expect(dailyAcc.apply(builtDaily.points, wed174, {
      now, resolution: "1wk", exchange: "TSXV", volumeCoverage: builtDaily.volumeCoverage,
    }).at(-1)?.volume).toBe(382_800);
    const wed185 = { ...wednesdayQuote, volume: 185_000, lastUpdated: Date.parse("2026-12-02T21:08:00Z") };
    const verifiedOptions = { now, resolution: "1wk" as const, exchange: "TSXV", volumeCoverage: builtDaily.volumeCoverage };
    const increased = dailyAcc.apply(builtDaily.points, wed185, verifiedOptions);
    expect(increased.at(-1)?.volume).toBe(387_800);
    expect(dailyAcc.apply(increased, wed185, verifiedOptions).at(-1)?.volume).toBe(387_800);

    // Branch 2 (quote count used): Wed daily 150K < quote 168K -> anchor verifies 370,800 bound to 168K.
    // Reusing that anchor with 173K adds only the 5,000 above 168K (375,800).
    const dailySmaller = [weekDaily[0]!, weekDaily[1]!, { ...weekDaily[2]!, volume: 150_000 }];
    const builtQuote = withFormingCalendarPeriodBar(weeklyHistory, dailySmaller, wednesdayQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now,
    });
    expect(builtQuote.points.at(-1)?.volume).toBe(370_800);
    expect(builtQuote.volumeCoverage?.includedSessionVolume).toBe(168_000);
    const quoteAcc = projector(path);
    expect(quoteAcc.apply(builtQuote.points, wednesdayQuote, {
      now, resolution: "1wk", exchange: "TSXV", volumeCoverage: builtQuote.volumeCoverage,
    }).at(-1)?.volume).toBe(370_800);
    expect(quoteAcc.apply(builtQuote.points, wed173, {
      now, resolution: "1wk", exchange: "TSXV", volumeCoverage: builtQuote.volumeCoverage,
    }).at(-1)?.volume).toBe(375_800);

    // Coarse weekly bar carrying a larger unverified total (950K) is replaced by verified 382,800, not certified at 950K.
    const inflatedHistory = [...weeklyHistory, dated("2026-11-30", 0.26, 0.275, 0.245, 0.25, 950_000)];
    const builtFromInflated = withFormingCalendarPeriodBar(inflatedHistory, dailyLarger, wednesdayQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now,
    });
    expect(builtFromInflated.points.at(-1)?.volume).toBe(382_800);
    expect(projector(path).apply(builtFromInflated.points, wed173, {
      now, resolution: "1wk", exchange: "TSXV", volumeCoverage: builtFromInflated.volumeCoverage,
    }).at(-1)?.volume).toBe(382_800);
  });

  test("confirmed non-US closure keeps volume while unknown-calendar gaps withhold volume, bound retries, and leave quote freshness unchanged", async () => {
    // 1. TSXV Canada Day (Wed 2026-07-01): Jul 2 quote with Mon Jun 29 + Tue Jun 30 keeps volume (370,800)
    // with 1 detail call and 0 ranged retries, and excludes a stray 2026-07-01 closure row.
    const canadaPrior = [dated("2026-06-22", 0.25, 0.26, 0.24, 0.25, 500_000)];
    const canadaDaily = [
      dated("2026-06-29", 0.25, 0.27, 0.24, 0.26, 159_000),
      dated("2026-06-30", 0.26, 0.27, 0.25, 0.26, 43_800),
      dated("2026-07-01", 0.26, 0.26, 0.26, 0.26, 50_000),
    ];
    const july2Quote: Quote = {
      ...wednesdayQuote,
      price: 0.27,
      regularClose: 0.27,
      volume: 168_000,
      lastUpdated: Date.parse("2026-07-02T19:00:00Z"),
      regularCloseSessionDate: "2026-07-02",
      changeSessionDate: "2026-07-02",
    };
    let canadaDetailCalls = 0;
    let canadaRangedCalls = 0;
    const canadaProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: july2Quote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => {
        if (resolution === "1d") {
          canadaRangedCalls += 1;
          return canadaDaily;
        }
        return canadaPrior;
      },
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => {
        if (interval === "1d") {
          canadaDetailCalls += 1;
          return canadaDaily;
        }
        return canadaPrior;
      },
    });
    const canadaCache = new ChartResolveCache();
    for (const offsetSec of [0, 10, 60]) {
      const resolved = await resolveChartSpecData(chartSpec("1wk"), {
        dataProvider: canadaProvider,
        now: new Date(Date.parse("2026-07-02T19:30:00Z") + offsetSec * 1000),
        loadFredSeries: async () => { throw new Error("unused"); },
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), july2Quote]]),
      }, canadaCache);
      expect(resolved.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBe(370_800);
    }
    expect(canadaDetailCalls).toBe(1);
    expect(canadaRangedCalls).toBe(0);

    // 2. TMX closures stay scoped to chart volume coverage: quote freshness outside charts is unchanged on Canada Day.
    const tueRegularPrint = Date.parse("2026-06-30T19:30:00Z"); // Tue 15:30 EDT
    const canadaDayAfterOpen = Date.parse("2026-07-01T14:30:00Z"); // Wed 10:30 EDT
    expect(isPublishedEquityHoliday("TSXV", canadaDayAfterOpen)).toBe(false);
    expect(isTimestampStaleForExchangeSession(tueRegularPrint, "TSXV", canadaDayAfterOpen, "REGULAR")).toBe(true);

    // 3. Unknown-calendar venue (EPA) with a missing Tuesday withholds volume (never emits 200,000),
    // keeps retries bounded during backoff, and restores 260,000 once Tuesday arrives.
    const epaPriceSource = {
      kind: "security" as const,
      instrument: { symbol: "MC", exchange: "EPA" },
      fieldId: "market.ohlcv",
    };
    const epaSpec: ChartSpec = {
      version: CHART_SPEC_VERSION,
      viewport: { range: "5Y", resolution: "1wk" },
      panels: [{ id: "price", weight: 1 }, { id: "volume", weight: 0.3 }],
      series: [
        { id: "price", source: epaPriceSource, style: "candles", transform: "raw", axis: "left", panelId: "price", interpolation: "none" },
        { id: "vol", source: { ...epaPriceSource, fieldId: "market.volume" }, style: "bars", transform: "raw", axis: "left", panelId: "volume", interpolation: "none" },
      ],
      studies: [],
    };
    const epaPrior = [dated("2026-07-06", 100, 102, 98, 101, 900_000)];
    const epaMon = dated("2026-07-13", 101, 103, 100, 102, 120_000);
    const epaTue = dated("2026-07-14", 102, 103, 101, 102.5, 60_000);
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
    let epaDailyRows = [epaMon];
    let epaDetailCalls = 0;
    let epaRangedCalls = 0;
    const epaProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: epaWedQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => {
        if (resolution === "1d") {
          epaRangedCalls += 1;
          return epaDailyRows;
        }
        return epaPrior;
      },
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => {
        if (interval === "1d") {
          epaDetailCalls += 1;
          return epaDailyRows;
        }
        return epaPrior;
      },
    });
    const epaCache = new ChartResolveCache();
    const epaBaseNow = Date.parse("2026-07-15T15:05:00Z");
    for (const seconds of [0, 10, 20]) {
      const resolved = await resolveChartSpecData(epaSpec, {
        dataProvider: epaProvider,
        now: new Date(epaBaseNow + seconds * 1000),
        loadFredSeries: async () => { throw new Error("unused"); },
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(epaPriceSource), epaWedQuote]]),
      }, epaCache);
      expect(resolved.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBeNull();
    }
    expect(epaDetailCalls).toBe(1);
    expect(epaRangedCalls).toBe(1);
    // Once Tuesday's settled row arrives after backoff, a retry restores the full week total (260,000).
    epaDailyRows = [epaMon, epaTue];
    const epaRestored = await resolveChartSpecData(epaSpec, {
      dataProvider: epaProvider,
      now: new Date(epaBaseNow + 31_000),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(epaPriceSource), epaWedQuote]]),
    }, epaCache);
    expect(epaRestored.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBe(260_000);
    expect(epaDetailCalls).toBe(2);
    expect(epaRangedCalls).toBe(1);

    // 4. Persistent gap across rapid ticks and long-running resolve loop keeps request counts strictly bounded.
    let gapDetailCalls = 0;
    let gapRangedCalls = 0;
    const persistentGapProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: wednesdayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => {
        if (resolution === "1d") {
          gapRangedCalls += 1;
          return [weekDaily[0]!, weekDaily[2]!];
        }
        return weeklyHistory;
      },
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => {
        if (interval === "1d") {
          gapDetailCalls += 1;
          return [weekDaily[0]!, weekDaily[2]!];
        }
        return weeklyHistory;
      },
    });
    const gapCache = new ChartResolveCache();
    const baseNow = Date.parse("2026-12-02T21:30:00Z");
    // Rapid 5-second ticks inside initial backoff must not refetch on every tick.
    for (const seconds of [0, 5, 10, 15, 20, 25]) {
      const resolved = await resolveChartSpecData(chartSpec("1wk"), {
        dataProvider: persistentGapProvider,
        now: new Date(baseNow + seconds * 1000),
        loadFredSeries: async () => { throw new Error("unused"); },
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), wednesdayQuote]]),
      }, gapCache);
      expect(resolved.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBeNull();
    }
    expect(gapDetailCalls).toBe(1);
    expect(gapRangedCalls).toBe(1);

    // Even across many later ticks spanning hours, retries hit the attempt ceiling and stop refetching.
    for (const minutes of [1, 3, 8, 20, 40, 60, 90, 120]) {
      const resolved = await resolveChartSpecData(chartSpec("1wk"), {
        dataProvider: persistentGapProvider,
        now: new Date(baseNow + minutes * 60_000),
        loadFredSeries: async () => { throw new Error("unused"); },
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), wednesdayQuote]]),
      }, gapCache);
      expect(resolved.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBeNull();
    }
    expect(gapDetailCalls).toBeLessThanOrEqual(4);
    expect(gapRangedCalls).toBeLessThanOrEqual(4);
  });

  test("overlapping resolves sharing a cache honor backoff and attempt ceiling on deferred incomplete daily responses", async () => {
    const incompleteDaily = [weekDaily[0]!, weekDaily[2]!];
    const deferredDetailResolvers: Array<() => void> = [];
    const deferredRangedResolvers: Array<() => void> = [];
    let detailCalls = 0;
    let rangedCalls = 0;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: wednesdayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => {
        if (resolution === "1d") {
          rangedCalls += 1;
          await new Promise<void>((resolve) => { deferredRangedResolvers.push(resolve); });
          return incompleteDaily;
        }
        return weeklyHistory;
      },
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => {
        if (interval === "1d") {
          detailCalls += 1;
          await new Promise<void>((resolve) => { deferredDetailResolvers.push(resolve); });
          return incompleteDaily;
        }
        return weeklyHistory;
      },
    });
    const cache = new ChartResolveCache();
    const baseNow = Date.parse("2026-12-02T21:30:00Z");
    const runWave = async (offsetMs: number, count: number) => {
      let settled = false;
      const promises = Promise.all(Array.from({ length: count }, () => resolveChartSpecData(chartSpec("1wk"), {
        dataProvider: provider,
        now: new Date(baseNow + offsetMs),
        loadFredSeries: async () => { throw new Error("unused"); },
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), wednesdayQuote]]),
      }, cache))).finally(() => { settled = true; });
      // Yield a macrotask before each release so every overlapping resolve parks on the shared cache entry first.
      while (!settled) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        if (deferredDetailResolvers.length > 0) {
          while (deferredDetailResolvers.length > 0) deferredDetailResolvers.shift()!();
          continue;
        }
        if (deferredRangedResolvers.length > 0) {
          while (deferredRangedResolvers.length > 0) deferredRangedResolvers.shift()!();
        }
      }
      return promises;
    };

    // Wave 1 (t = 0): 5 overlapping resolves must trigger only 1 detail + 1 ranged fetch and record attempt 1.
    const wave1 = await runWave(0, 5);
    expect(wave1.map((result) => result.series.find((s) => s.id === "vol")?.points.at(-1)?.value)).toEqual([null, null, null, null, null]);
    expect(detailCalls).toBe(1);
    expect(rangedCalls).toBe(1);

    // Wave 2 (t = +10s, inside 30s backoff): 5 overlapping resolves make 0 new requests.
    const wave2 = await runWave(10_000, 5);
    expect(wave2.every((result) => result.series.find((s) => s.id === "vol")?.points.at(-1)?.value === null)).toBe(true);
    expect(detailCalls).toBe(1);
    expect(rangedCalls).toBe(1);

    // Wave 3 (t = +31s, after 30s backoff): 5 overlapping resolves coalesce onto 1 replacement retry (not 5).
    const wave3 = await runWave(31_000, 5);
    expect(wave3.every((result) => result.series.find((s) => s.id === "vol")?.points.at(-1)?.value === null)).toBe(true);
    expect(detailCalls).toBe(2);
    expect(rangedCalls).toBe(2);

    // Waves 4-6 (spanning past remaining backoffs and the 4-attempt ceiling): strictly capped at 4 detail + 4 ranged fetches.
    for (const minutes of [3, 10, 30, 60]) {
      const wave = await runWave(minutes * 60_000, 5);
      expect(wave.every((result) => result.series.find((s) => s.id === "vol")?.points.at(-1)?.value === null)).toBe(true);
    }
    expect(detailCalls).toBe(4);
    expect(rangedCalls).toBe(4);

    // Mixed-quote overlap: a joining caller whose quote supplies quoteDay volume must not clear retry
    // state for volume-less callers that still need quoteDay's daily row, nor may refreshHistory bypass it.
    const priorOnlyDaily = [weekDaily[0]!, weekDaily[1]!];
    const mixedBaseNow = Date.parse("2026-12-02T16:00:00Z");
    const wedRegularAt = (offsetMs: number, volume?: number): Quote => ({
      ...wednesdayQuote,
      marketState: "REGULAR",
      regularClose: undefined,
      regularCloseSessionDate: undefined,
      lastUpdated: mixedBaseNow + offsetMs,
      volume,
    });
    const mixedDetailResolvers: Array<() => void> = [];
    const mixedRangedResolvers: Array<() => void> = [];
    let mixedDetailCalls = 0;
    let mixedRangedCalls = 0;
    const mixedProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: wedRegularAt(0, undefined) }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => {
        if (resolution === "1d") {
          mixedRangedCalls += 1;
          await new Promise<void>((resolve) => { mixedRangedResolvers.push(resolve); });
          return priorOnlyDaily;
        }
        return weeklyHistory;
      },
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => {
        if (interval === "1d") {
          mixedDetailCalls += 1;
          await new Promise<void>((resolve) => { mixedDetailResolvers.push(resolve); });
          return priorOnlyDaily;
        }
        return weeklyHistory;
      },
    });
    const mixedCache = new ChartResolveCache();
    const resolveMixed = (offsetMs: number, quote: Quote, refreshHistory = false) =>
      resolveChartSpecData(chartSpec("1wk"), {
        dataProvider: mixedProvider,
        now: new Date(mixedBaseNow + offsetMs + 2_000),
        loadFredSeries: async () => { throw new Error("unused"); },
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), quote]]),
      }, mixedCache, refreshHistory ? { refreshHistory: true } : {});
    const drainMixed = async <T>(promise: Promise<T>): Promise<T> => {
      let settled = false;
      const tracked = promise.finally(() => { settled = true; });
      while (!settled) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
        if (mixedDetailResolvers.length > 0) {
          while (mixedDetailResolvers.length > 0) mixedDetailResolvers.shift()!();
          continue;
        }
        if (mixedRangedResolvers.length > 0) {
          while (mixedRangedResolvers.length > 0) mixedRangedResolvers.shift()!();
        }
      }
      return tracked;
    };
    const runMixedOverlap = async (offsetMs: number) => {
      // Start volume-less caller first so its deferred fetch is in-flight, then join with quote-volume caller.
      const noVolPromise = resolveMixed(offsetMs, wedRegularAt(offsetMs, undefined));
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      const withVolPromise = resolveMixed(offsetMs + 500, wedRegularAt(offsetMs + 500, 168_000));
      return drainMixed(Promise.all([noVolPromise, withVolPromise]));
    };

    // Wave 1 (t = 0): volume-less caller starts deferred fetch, quote-volume caller joins.
    const mixedWave1 = await runMixedOverlap(0);
    expect(mixedWave1[0].series.find((s) => s.id === "vol")?.points.at(-1)).toMatchObject({
      date: new Date("2026-11-30T00:00:00.000Z"),
      value: null,
    });
    expect(mixedWave1[1].series.find((s) => s.id === "vol")?.points.at(-1)).toMatchObject({
      date: new Date("2026-11-30T00:00:00.000Z"),
      value: 370_800,
    });
    expect(mixedDetailCalls).toBe(1);
    expect(mixedRangedCalls).toBe(1);

    // Inside 30s backoff (t = +5s normal and t = +10s with refreshHistory: true): volume-less caller must NOT refetch.
    const insideBackoff = await drainMixed(resolveMixed(5_000, wedRegularAt(5_000, undefined)));
    expect(insideBackoff.series.find((s) => s.id === "vol")?.points.at(-1)).toMatchObject({
      date: new Date("2026-11-30T00:00:00.000Z"),
      value: null,
    });
    const insideBackoffRefresh = await drainMixed(resolveMixed(10_000, wedRegularAt(10_000, undefined), true));
    expect(insideBackoffRefresh.series.find((s) => s.id === "vol")?.points.at(-1)).toMatchObject({
      date: new Date("2026-11-30T00:00:00.000Z"),
      value: null,
    });
    expect(mixedDetailCalls).toBe(1);
    expect(mixedRangedCalls).toBe(1);

    // Repeating mixed overlap across later windows hits the 4-attempt ceiling and stops refetching.
    for (const offsetMs of [35_000, 3 * 60_000, 10 * 60_000, 30 * 60_000, 60 * 60_000]) {
      const wave = await runMixedOverlap(offsetMs);
      expect(wave[0].series.find((s) => s.id === "vol")?.points.at(-1)).toMatchObject({
        date: new Date("2026-11-30T00:00:00.000Z"),
        value: null,
      });
      expect(wave[1].series.find((s) => s.id === "vol")?.points.at(-1)).toMatchObject({
        date: new Date("2026-11-30T00:00:00.000Z"),
        value: 370_800,
      });
    }
    expect(mixedDetailCalls).toBe(4);
    expect(mixedRangedCalls).toBe(4);
  });

  test.each(paths)("%s: warmed weekly and monthly period rollovers preserve settled completed-period volume while applying forming rules to the new period", (path) => {
    // 1. Weekly rollover: verified Nov 30 anchor on Fri Dec 4 (802,395) -> settled Nov 30 + Mon Dec 7 quote (no coverage).
    const verifiedNov30 = withFormingCalendarPeriodBar(weeklyHistory, weekDaily, fridayQuote, "1wk", {
      symbol: "TLT", exchange: "TSXV", now: Date.parse("2026-12-05T00:30:00Z"),
    });
    expect(verifiedNov30.points.at(-1)?.volume).toBe(802_395);
    const weeklyAcc = projector(path);
    expect(weeklyAcc.apply(verifiedNov30.points, fridayQuote, {
      now: Date.parse("2026-12-05T00:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
      volumeCoverage: verifiedNov30.volumeCoverage,
    }).at(-1)?.volume).toBe(802_395);

    const settledNov30History = [
      ...weeklyHistory,
      dated("2026-11-30", 0.26, 0.275, 0.24, 0.255, 802_395),
    ];
    const monDec7Quote: Quote = {
      ...fridayQuote,
      price: 0.26,
      open: 0.255,
      high: 0.265,
      low: 0.25,
      volume: 120_000,
      marketState: "REGULAR",
      regularClose: undefined,
      regularCloseSessionDate: undefined,
      lastUpdated: Date.parse("2026-12-07T16:00:00Z"),
      changeSessionDate: "2026-12-07",
    };
    const afterMonRollover = weeklyAcc.apply(settledNov30History, monDec7Quote, {
      now: Date.parse("2026-12-07T16:05:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(afterMonRollover).toHaveLength(4);
    expect(afterMonRollover[2]).toMatchObject({ date: new Date("2026-11-30T00:00:00Z"), volume: 802_395 });
    expect(afterMonRollover[3]).toMatchObject({ date: new Date("2026-12-07T00:00:00Z"), volume: 120_000 });

    // Moving into Tue Dec 8 without coverage withholds the new week's volume while completed Nov 30 keeps 802,395.
    const tueDec8Quote: Quote = {
      ...monDec7Quote,
      price: 0.265,
      volume: 50_000,
      lastUpdated: Date.parse("2026-12-08T16:00:00Z"),
      changeSessionDate: "2026-12-08",
    };
    const afterTue = weeklyAcc.apply(settledNov30History, tueDec8Quote, {
      now: Date.parse("2026-12-08T16:05:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(afterTue[2]).toMatchObject({ date: new Date("2026-11-30T00:00:00Z"), volume: 802_395 });
    expect(afterTue[3]?.date).toEqual(new Date("2026-12-07T00:00:00Z"));
    expect(afterTue[3]?.volume).toBeUndefined();

    // Rolling directly from verified Fri Dec 4 to a mid-week Tue Dec 8 quote (skipping Mon) keeps Nov 30 and withholds Dec 7.
    const skipMonAcc = projector(path);
    skipMonAcc.apply(verifiedNov30.points, fridayQuote, {
      now: Date.parse("2026-12-05T00:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
      volumeCoverage: verifiedNov30.volumeCoverage,
    });
    const afterSkipMon = skipMonAcc.apply(settledNov30History, tueDec8Quote, {
      now: Date.parse("2026-12-08T16:05:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(afterSkipMon[2]).toMatchObject({ date: new Date("2026-11-30T00:00:00Z"), volume: 802_395 });
    expect(afterSkipMon[3]?.date).toEqual(new Date("2026-12-07T00:00:00Z"));
    expect(afterSkipMon[3]?.volume).toBeUndefined();

    // An unverified partial Friday snapshot stays withheld on rollover until settled history arrives,
    // both when Nov 30 is still the latest row AND when a newer Dec 7 bar is appended to history.
    const unverifiedPartialNov30 = [
      ...weeklyHistory,
      { ...dated("2026-11-30", 0.25, 0.26, 0.245, 0.255, 83_152), partial: true },
    ];
    const withheldLatestAcc = projector(path);
    expect(withheldLatestAcc.apply(unverifiedPartialNov30, fridayQuote, {
      now: Date.parse("2026-12-05T00:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBeUndefined();
    const stillPartialOnMon = withheldLatestAcc.apply(unverifiedPartialNov30, monDec7Quote, {
      now: Date.parse("2026-12-07T16:05:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(stillPartialOnMon[2]?.volume).toBeUndefined();
    expect(stillPartialOnMon[3]).toMatchObject({ date: new Date("2026-12-07T00:00:00Z"), volume: 120_000 });
    const settledAfterMon = withheldLatestAcc.apply(settledNov30History, monDec7Quote, {
      now: Date.parse("2026-12-07T16:06:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(settledAfterMon[2]).toMatchObject({ date: new Date("2026-11-30T00:00:00Z"), volume: 802_395 });
    expect(settledAfterMon[3]).toMatchObject({ date: new Date("2026-12-07T00:00:00Z"), volume: 120_000 });

    // Newer Dec 7 bar appended in incoming history (provider bar or resolver-synthesized bar) while Nov 30 is still partial:
    // period-scoped withholding keeps Nov 30 stripped until settled Nov 30 replaces it.
    const withheldAppendedAcc = projector(path);
    expect(withheldAppendedAcc.apply(unverifiedPartialNov30, fridayQuote, {
      now: Date.parse("2026-12-05T00:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBeUndefined();
    const dec7ProviderBar = { ...dated("2026-12-07", 0.255, 0.265, 0.25, 0.26, 120_000), partial: true };
    const appendedWhilePartial = withheldAppendedAcc.apply([...unverifiedPartialNov30, dec7ProviderBar], monDec7Quote, {
      now: Date.parse("2026-12-07T16:05:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(projector(path).apply([...unverifiedPartialNov30, dec7ProviderBar], monDec7Quote, {
      now: monDec7Quote.lastUpdated, resolution: "1wk", exchange: "TSXV",
    })[2]?.volume).toBeUndefined();
    expect(appendedWhilePartial).toHaveLength(4);
    expect(appendedWhilePartial[2]?.date).toEqual(new Date("2026-11-30T00:00:00Z"));
    expect(appendedWhilePartial[2]?.volume).toBeUndefined();
    expect(appendedWhilePartial[3]).toMatchObject({ date: new Date("2026-12-07T00:00:00Z"), volume: 120_000 });
    // Also holds when the resolver appends a verified new-period bar with volumeCoverage.
    const tueDec8Coverage = { periodStart: "2026-12-07", coveredThrough: "2026-12-08", priorSessionsVolume: 120_000, includedSessionVolume: 50_000 };
    const verifiedDec7Bar = { ...dated("2026-12-07", 0.255, 0.27, 0.25, 0.265, 170_000), partial: true };
    const appendedVerifiedWhilePartial = withheldAppendedAcc.apply([...unverifiedPartialNov30, verifiedDec7Bar], tueDec8Quote, {
      now: Date.parse("2026-12-08T16:05:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
      volumeCoverage: tueDec8Coverage,
    });
    expect(appendedVerifiedWhilePartial[2]?.volume).toBeUndefined();
    expect(appendedVerifiedWhilePartial[3]).toMatchObject({ date: new Date("2026-12-07T00:00:00Z"), volume: 170_000 });
    // Once settled Nov 30 replaces the partial bar alongside Dec 7, Nov 30 restores 802,395.
    const appendedSettled = withheldAppendedAcc.apply([...settledNov30History, verifiedDec7Bar], tueDec8Quote, {
      now: Date.parse("2026-12-08T16:06:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
      volumeCoverage: tueDec8Coverage,
    });
    expect(appendedSettled[2]).toMatchObject({ date: new Date("2026-11-30T00:00:00Z"), volume: 802_395 });
    expect(appendedSettled[3]).toMatchObject({ date: new Date("2026-12-07T00:00:00Z"), volume: 170_000 });

    // 2. Monthly rollover: verified Nov 1 anchor on Mon Nov 30 (2,000,000) -> settled Nov 1 + Tue Dec 1 quote (no coverage).
    const novVerifiedHistory = [
      monthlyHistory[0]!,
      { ...dated("2026-11-01", 0.28, 0.30, 0.25, 0.27, 2_000_000), partial: true },
    ];
    const settledNovMonthlyHistory = [
      monthlyHistory[0]!,
      dated("2026-11-01", 0.28, 0.30, 0.25, 0.27, 2_000_000),
    ];
    const monthlyAcc = projector(path);
    expect(monthlyAcc.apply(novVerifiedHistory, mondayQuote, {
      now: Date.parse("2026-11-30T21:30:00Z"),
      resolution: "1mo",
      exchange: "TSXV",
      volumeCoverage: { periodStart: "2026-11-01", coveredThrough: "2026-11-30", priorSessionsVolume: 1_841_000, includedSessionVolume: 159_000 },
    }).at(-1)?.volume).toBe(2_000_000);

    const dec1Quote: Quote = {
      ...tuesdayQuote,
      marketState: "REGULAR",
      regularClose: undefined,
      regularCloseSessionDate: undefined,
      lastUpdated: Date.parse("2026-12-01T16:00:00Z"),
      changeSessionDate: "2026-12-01",
    };
    const afterDec1Rollover = monthlyAcc.apply(settledNovMonthlyHistory, dec1Quote, {
      now: Date.parse("2026-12-01T16:05:00Z"),
      resolution: "1mo",
      exchange: "TSXV",
    });
    expect(afterDec1Rollover).toHaveLength(3);
    expect(afterDec1Rollover[1]).toMatchObject({ date: new Date("2026-11-01T00:00:00Z"), volume: 2_000_000 });
    expect(afterDec1Rollover[2]).toMatchObject({ date: new Date("2026-12-01T00:00:00Z"), volume: 43_800 });

    // Moving into Wed Dec 2 without coverage withholds Dec volume while completed Nov keeps 2,000,000.
    const dec2Quote: Quote = {
      ...wednesdayQuote,
      marketState: "REGULAR",
      regularClose: undefined,
      regularCloseSessionDate: undefined,
      lastUpdated: Date.parse("2026-12-02T16:00:00Z"),
      changeSessionDate: "2026-12-02",
    };
    const afterDec2 = monthlyAcc.apply(settledNovMonthlyHistory, dec2Quote, {
      now: Date.parse("2026-12-02T16:05:00Z"),
      resolution: "1mo",
      exchange: "TSXV",
    });
    expect(afterDec2[1]).toMatchObject({ date: new Date("2026-11-01T00:00:00Z"), volume: 2_000_000 });
    expect(afterDec2[2]?.date).toEqual(new Date("2026-12-01T00:00:00Z"));
    expect(afterDec2[2]?.volume).toBeUndefined();

    // Rolling directly from verified Nov 1 (on Nov 30) to mid-month Wed Dec 2 (skipping Dec 1) keeps Nov and withholds Dec.
    const skipDec1Acc = projector(path);
    skipDec1Acc.apply(novVerifiedHistory, mondayQuote, {
      now: Date.parse("2026-11-30T21:30:00Z"),
      resolution: "1mo",
      exchange: "TSXV",
      volumeCoverage: { periodStart: "2026-11-01", coveredThrough: "2026-11-30", priorSessionsVolume: 1_841_000, includedSessionVolume: 159_000 },
    });
    const afterSkipDec1 = skipDec1Acc.apply(settledNovMonthlyHistory, dec2Quote, {
      now: Date.parse("2026-12-02T16:05:00Z"),
      resolution: "1mo",
      exchange: "TSXV",
    });
    expect(afterSkipDec1[1]).toMatchObject({ date: new Date("2026-11-01T00:00:00Z"), volume: 2_000_000 });
    expect(afterSkipDec1[2]?.date).toEqual(new Date("2026-12-01T00:00:00Z"));
    expect(afterSkipDec1[2]?.volume).toBeUndefined();

    // 3. Closed-day Saturday-to-Monday rollover (NASDAQ, Sat Aug 1 -> Mon Aug 3, 2026) for both monthly and weekly:
    // A fresh same-day Nasdaq quote stamped Sat Aug 1 with no session date or marketState must NOT open August
    // or plot bogus volume, and Monday Aug 3 (first real trading session) keeps its full volume.
    const friJul31Nasdaq: Quote = {
      symbol: "AAPL",
      price: 210,
      open: 208,
      high: 212,
      low: 207,
      volume: 500_000,
      currency: "USD",
      change: 2,
      changePercent: 0.96,
      lastUpdated: Date.parse("2026-07-31T20:00:00Z"),
      listingExchangeName: "NASDAQ",
      marketState: "CLOSED",
      regularClose: 210,
      regularCloseSessionDate: "2026-07-31",
      changeSessionDate: "2026-07-31",
    };
    const satAug1BareQuote: Quote = {
      symbol: "AAPL",
      price: 211,
      volume: 50_000,
      currency: "USD",
      change: 1,
      changePercent: 0.48,
      lastUpdated: Date.parse("2026-08-01T16:00:00Z"),
      listingExchangeName: "NASDAQ",
    };
    const monAug3Nasdaq: Quote = {
      symbol: "AAPL",
      price: 213,
      open: 211,
      high: 214,
      low: 210,
      volume: 300_000,
      currency: "USD",
      change: 3,
      changePercent: 1.43,
      lastUpdated: Date.parse("2026-08-03T15:00:00Z"),
      listingExchangeName: "NASDAQ",
      marketState: "REGULAR",
      changeSessionDate: "2026-08-03",
    };

    // Monthly Sat Aug 1 -> Mon Aug 3:
    const julVerifiedMonthly = [
      dated("2026-06-01", 195, 205, 190, 200, 10_000_000),
      { ...dated("2026-07-01", 200, 212, 198, 210, 12_000_000), partial: true },
    ];
    const julSettledMonthly = [
      dated("2026-06-01", 195, 205, 190, 200, 10_000_000),
      dated("2026-07-01", 200, 212, 198, 210, 12_000_000),
    ];
    const satMonthlyAcc = projector(path);
    expect(satMonthlyAcc.apply(julVerifiedMonthly, friJul31Nasdaq, {
      now: Date.parse("2026-07-31T20:30:00Z"),
      resolution: "1mo",
      exchange: "NASDAQ",
      volumeCoverage: { periodStart: "2026-07-01", coveredThrough: "2026-07-31", priorSessionsVolume: 11_500_000, includedSessionVolume: 500_000 },
    }).at(-1)?.volume).toBe(12_000_000);
    const onSatMonthly = satMonthlyAcc.apply(julSettledMonthly, satAug1BareQuote, {
      now: Date.parse("2026-08-01T16:05:00Z"),
      resolution: "1mo",
      exchange: "NASDAQ",
    });
    expect(onSatMonthly).toEqual(julSettledMonthly);
    expect(onSatMonthly[1]).toMatchObject({ date: new Date("2026-07-01T00:00:00Z"), volume: 12_000_000 });
    const onMonMonthly = satMonthlyAcc.apply(julSettledMonthly, monAug3Nasdaq, {
      now: Date.parse("2026-08-03T15:05:00Z"),
      resolution: "1mo",
      exchange: "NASDAQ",
    });
    expect(onMonMonthly).toHaveLength(3);
    expect(onMonMonthly[1]).toMatchObject({ date: new Date("2026-07-01T00:00:00Z"), volume: 12_000_000 });
    expect(onMonMonthly[2]).toMatchObject({ date: new Date("2026-08-01T00:00:00Z"), volume: 300_000 });

    // Weekly Sat Aug 1 -> Mon Aug 3:
    const jul27VerifiedWeekly = [
      dated("2026-07-20", 200, 206, 198, 205, 2_000_000),
      { ...dated("2026-07-27", 205, 212, 204, 210, 2_500_000), partial: true },
    ];
    const jul27SettledWeekly = [
      dated("2026-07-20", 200, 206, 198, 205, 2_000_000),
      dated("2026-07-27", 205, 212, 204, 210, 2_500_000),
    ];
    const satWeeklyAcc = projector(path);
    expect(satWeeklyAcc.apply(jul27VerifiedWeekly, friJul31Nasdaq, {
      now: Date.parse("2026-07-31T20:30:00Z"),
      resolution: "1wk",
      exchange: "NASDAQ",
      volumeCoverage: { periodStart: "2026-07-27", coveredThrough: "2026-07-31", priorSessionsVolume: 2_000_000, includedSessionVolume: 500_000 },
    }).at(-1)?.volume).toBe(2_500_000);
    const onSatWeekly = satWeeklyAcc.apply(jul27SettledWeekly, satAug1BareQuote, {
      now: Date.parse("2026-08-01T16:05:00Z"),
      resolution: "1wk",
      exchange: "NASDAQ",
    });
    expect(onSatWeekly).toEqual(jul27SettledWeekly);
    expect(onSatWeekly[1]).toMatchObject({ date: new Date("2026-07-27T00:00:00Z"), volume: 2_500_000 });
    const onMonWeekly = satWeeklyAcc.apply(jul27SettledWeekly, monAug3Nasdaq, {
      now: Date.parse("2026-08-03T15:05:00Z"),
      resolution: "1wk",
      exchange: "NASDAQ",
    });
    expect(onMonWeekly).toHaveLength(3);
    expect(onMonWeekly[1]).toMatchObject({ date: new Date("2026-07-27T00:00:00Z"), volume: 2_500_000 });
    expect(onMonWeekly[2]).toMatchObject({ date: new Date("2026-08-03T00:00:00Z"), volume: 300_000 });
  });

  test("session rollovers, missing-volume fallbacks, unit-mismatch guard, and daily/intraday volume preservation", async () => {
    // Warmed accumulator rolling from Friday (100K) to Monday (159K >= 100K) resets at session open instead of subtracting Friday.
    const mondayAfterLowerFriday = new LiveBarAccumulator();
    mondayAfterLowerFriday.apply(weeklyHistory, { ...priorFridayQuote, volume: 100_000 }, {
      now: Date.parse("2026-11-27T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(mondayAfterLowerFriday.apply(weeklyHistory, mondayQuote, {
      now: Date.parse("2026-11-30T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBe(159_000);

    // Warmed accumulator with a volume-less first Monday quote never leaks prior Friday's count and captures Monday once volume arrives.
    const mondayNoVolFirst = new LiveBarAccumulator();
    mondayNoVolFirst.apply(weeklyHistory, priorFridayQuote, {
      now: Date.parse("2026-11-27T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(mondayNoVolFirst.apply(weeklyHistory, {
      ...mondayQuote,
      lastUpdated: Date.parse("2026-11-30T15:00:00Z"),
      marketState: "REGULAR",
      volume: undefined,
    }, {
      now: Date.parse("2026-11-30T15:05:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBeUndefined();
    expect(mondayNoVolFirst.apply(weeklyHistory, {
      ...mondayQuote,
      lastUpdated: Date.parse("2026-11-30T16:00:00Z"),
      marketState: "REGULAR",
      volume: 250_000,
    }, {
      now: Date.parse("2026-11-30T16:05:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    }).at(-1)?.volume).toBe(250_000);

    // Daily rollover to a higher-volume next session keeps full daily volume (no subtraction of prior day).
    const dailyBars = new LiveBarAccumulator();
    const dailyHistory = [dated("2026-11-30", 0.26, 0.275, 0.255, 0.27, 159_000)];
    dailyBars.apply(dailyHistory, { ...mondayQuote, volume: 159_000 }, {
      now: Date.parse("2026-11-30T21:30:00Z"),
      resolution: "1d",
      exchange: "TSXV",
    });
    const nextDay = dailyBars.apply(dailyHistory, { ...tuesdayQuote, volume: 220_000 }, {
      now: Date.parse("2026-12-01T21:30:00Z"),
      resolution: "1d",
      exchange: "TSXV",
    });
    expect(nextDay[0]?.volume).toBe(159_000);
    expect(nextDay[1]?.volume).toBe(220_000);

    // Detail daily rows with missing Wednesday volume trigger ranged fallback to recover full weekly total (802,395).
    const missingWedVolDaily = weekDaily.map((bar, index) =>
      index === 2 ? { date: bar.date, open: bar.open, high: bar.high, low: bar.low, close: bar.close } : bar,
    );
    let rangedFallbackCalls = 0;
    const fallbackProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: fridayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => {
        if (resolution === "1d") {
          rangedFallbackCalls += 1;
          return weekDaily;
        }
        return weeklyHistory;
      },
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? missingWedVolDaily : weeklyHistory,
    });
    const resolvedFallback = await resolveChartSpecData(chartSpec("1wk"), {
      dataProvider: fallbackProvider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), fridayQuote]]),
    }, new ChartResolveCache());
    expect(rangedFallbackCalls).toBe(1);
    expect(resolvedFallback.series.find((s) => s.id === "vol")?.points.at(-1)).toMatchObject({
      date: new Date("2026-11-30T00:00:00.000Z"),
      value: 802_395,
    });

    // When both detail and ranged lack Wednesday volume (or Friday lacks volume on both row and quote), volume is omitted.
    const missingBothProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: fridayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? weeklyHistory : missingWedVolDaily,
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? missingWedVolDaily : weeklyHistory,
    });
    expect((await resolveChartSpecData(chartSpec("1wk"), {
      dataProvider: missingBothProvider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), fridayQuote]]),
    }, new ChartResolveCache())).series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBeNull();

    // Unit-mismatch guard runs before synthesis: CAD 0.255 closes against a 25.50 quote produces no out-of-scale candle.
    let misScaledDailyCalls = 0;
    const misScaledProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: fridayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? weeklyHistory : weekDaily,
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => {
        if (interval === "1d") misScaledDailyCalls += 1;
        return interval === "1d" ? weekDaily : weeklyHistory;
      },
    });
    const misScaledQuote: Quote = { ...fridayQuote, price: 25.5, open: 25.0, high: 26.0, low: 24.5, regularClose: 25.5 };
    const resolvedMisScaled = await resolveChartSpecData(chartSpec("1wk"), {
      dataProvider: misScaledProvider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), misScaledQuote]]),
    }, new ChartResolveCache());
    expect(misScaledDailyCalls).toBe(0);
    const pricePoints = resolvedMisScaled.series.find((s) => s.id === "price")?.points ?? [];
    expect(pricePoints.at(-1)?.date.toISOString()).toBe("2026-11-23T00:00:00.000Z");
    expect(pricePoints.every((point) => (point.value ?? 0) < 1)).toBe(true);
  });
});
