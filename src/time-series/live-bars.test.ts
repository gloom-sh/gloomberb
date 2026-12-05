import { describe, expect, spyOn, test } from "bun:test";
import type { PricePoint, Quote } from "../types/financials";
import { createIdleEntry } from "../market-data/result-types";
import { createTestDataProvider } from "../test-support/data-provider";
import type { HistorySession } from "../types/price-history";
import { LiveBarAccumulator } from "./live-bars";
import { appendLiveQuotePoint } from "./chart-data";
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

  test("mid-week quote never sets single-day volume on a new weekly bar without daily history, and chart resolution sums the week's daily bars", async () => {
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
    const weeklyHistory = [dated("2026-11-16", 0.28, 0.29, 0.26, 0.27, 500_000), dated("2026-11-23", 0.27, 0.28, 0.25, 0.26, 650_000)];
    // Without prior days of the week, LiveBarAccumulator must not label Friday's 83K as the week's volume.
    const solo = new LiveBarAccumulator().apply(weeklyHistory, fridayQuote, {
      now: Date.parse("2026-12-05T00:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(solo.at(-1)?.date.toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(solo.at(-1)?.volume).toBeUndefined();

    // On Monday (first session of the week), Monday's cumulative session volume is the week's volume so far.
    const mondayQuote: Quote = {
      ...fridayQuote,
      lastUpdated: Date.parse("2026-11-30T21:00:00Z"),
      regularCloseSessionDate: "2026-11-30",
      volume: 159_000,
    };
    const mondaySolo = new LiveBarAccumulator().apply(weeklyHistory, mondayQuote, {
      now: Date.parse("2026-11-30T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(mondaySolo.at(-1)?.volume).toBe(159_000);

    // End-to-end chart resolution fetches the forming week's daily bars and sums all 5 sessions (802,395).
    const weekDaily = [
      dated("2026-11-30", 0.26, 0.275, 0.255, 0.27, 159_000),
      dated("2026-12-01", 0.27, 0.27, 0.25, 0.26, 43_800),
      dated("2026-12-02", 0.26, 0.265, 0.245, 0.25, 168_000),
      dated("2026-12-03", 0.25, 0.26, 0.24, 0.25, 348_443),
      dated("2026-12-04", 0.25, 0.255, 0.245, 0.255, 52_000),
    ];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: fridayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? weeklyHistory : weekDaily,
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? weekDaily : weeklyHistory,
    });
    const priceSource = { kind: "security" as const, instrument: { symbol: "TLT", exchange: "TSXV" }, fieldId: "market.ohlcv" };
    const volSource = { kind: "security" as const, instrument: { symbol: "TLT", exchange: "TSXV" }, fieldId: "market.volume" };
    const weeklySpec: ChartSpec = {
      version: CHART_SPEC_VERSION,
      viewport: { range: "5Y", resolution: "1wk" },
      panels: [{ id: "price", weight: 1 }, { id: "volume", weight: 0.3 }],
      series: [
        { id: "price", source: priceSource, style: "candles", transform: "raw", axis: "left", panelId: "price", interpolation: "none" },
        { id: "vol", source: volSource, style: "bars", transform: "raw", axis: "left", panelId: "volume", interpolation: "none" },
      ],
      studies: [],
    };
    const resolved = await resolveChartSpecData(weeklySpec, {
      dataProvider: provider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), fridayQuote]]),
    }, new ChartResolveCache());
    const volSeries = resolved.series.find((s) => s.id === "vol");
    expect(volSeries?.points.at(-1)).toMatchObject({ date: new Date("2026-11-30T00:00:00.000Z"), value: 802_395 });

    // Partial detail response (only Friday returned) falls back to ranged 1W daily history and still sums all 5 days.
    let rangedFallbackCalls = 0;
    const partialDetailProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: fridayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => {
        if (resolution === "1d") {
          rangedFallbackCalls += 1;
          return weekDaily;
        }
        return weeklyHistory;
      },
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? [weekDaily[4]!] : weeklyHistory,
    });
    const resolvedFallback = await resolveChartSpecData(weeklySpec, {
      dataProvider: partialDetailProvider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), fridayQuote]]),
    }, new ChartResolveCache());
    expect(rangedFallbackCalls).toBe(1);
    expect(resolvedFallback.series.find((s) => s.id === "vol")?.points.at(-1)).toMatchObject({
      date: new Date("2026-11-30T00:00:00.000Z"),
      value: 802_395,
    });

    // When both detail and ranged daily history only return Friday, the forming weekly bar omits volume rather than stamping Friday alone.
    const fridayOnlyProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: fridayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? weeklyHistory : [weekDaily[4]!],
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? [weekDaily[4]!] : weeklyHistory,
    });
    const resolvedIncomplete = await resolveChartSpecData(weeklySpec, {
      dataProvider: fridayOnlyProvider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), fridayQuote]]),
    }, new ChartResolveCache());
    const incompleteVolPoint = resolvedIncomplete.series.find((s) => s.id === "vol")?.points.at(-1);
    expect(incompleteVolPoint?.date.toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(incompleteVolPoint?.value).toBeNull();

    // Warmed accumulator after a session gap (Friday 200K -> no Mon/Tue -> Wednesday 168K) must withhold weekly volume.
    const warmed = new LiveBarAccumulator();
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
    warmed.apply(weeklyHistory, priorFridayQuote, {
      now: Date.parse("2026-11-27T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    const afterGap = warmed.apply(weeklyHistory, wednesdayQuote, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(afterGap.at(-1)?.date.toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(afterGap.at(-1)?.volume).toBeUndefined();

    // Warmed accumulator rolling from Friday (100K) to Monday (159K >= 100K) resets at session open instead of subtracting Friday.
    const mondayAfterLowerFriday = new LiveBarAccumulator();
    mondayAfterLowerFriday.apply(weeklyHistory, { ...priorFridayQuote, volume: 100_000 }, {
      now: Date.parse("2026-11-27T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    const mondayHigher = mondayAfterLowerFriday.apply(weeklyHistory, {
      ...mondayQuote,
      changeSessionDate: "2026-11-30",
      volume: 159_000,
    }, {
      now: Date.parse("2026-11-30T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(mondayHigher.at(-1)?.volume).toBe(159_000);

    // Once a forming weekly bar rolls from Monday into a later trading day without daily history, withhold weekly volume.
    const rolledToWed = mondayAfterLowerFriday.apply(weeklyHistory, wednesdayQuote, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(rolledToWed.at(-1)?.date.toISOString()).toBe("2026-11-30T00:00:00.000Z");
    expect(rolledToWed.at(-1)?.volume).toBeUndefined();

    // Warmed accumulator with a volume-less first Monday quote never leaks Friday's count and captures Monday's count once volume arrives.
    const mondayNoVolFirst = new LiveBarAccumulator();
    mondayNoVolFirst.apply(weeklyHistory, priorFridayQuote, {
      now: Date.parse("2026-11-27T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    const mondayWithoutVol = mondayNoVolFirst.apply(weeklyHistory, {
      ...mondayQuote,
      changeSessionDate: "2026-11-30",
      lastUpdated: Date.parse("2026-11-30T15:00:00Z"),
      marketState: "REGULAR",
      volume: undefined,
    }, {
      now: Date.parse("2026-11-30T15:05:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(mondayWithoutVol.at(-1)?.volume).toBeUndefined();
    const mondayLaterVol = mondayNoVolFirst.apply(weeklyHistory, {
      ...mondayQuote,
      changeSessionDate: "2026-11-30",
      lastUpdated: Date.parse("2026-11-30T16:00:00Z"),
      marketState: "REGULAR",
      volume: 250_000,
    }, {
      now: Date.parse("2026-11-30T16:05:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
    });
    expect(mondayLaterVol.at(-1)?.volume).toBe(250_000);

    // Live-updated weekly anchor bar withholds unverified Monday volume when updated on Wednesday after skipping Tuesday,
    // while keeping completed prior history intact and restoring verified volume once coverage is refreshed.
    const anchorHistory = [...weeklyHistory, dated("2026-11-30", 0.26, 0.275, 0.255, 0.27, 159_000)];
    const anchorGap = new LiveBarAccumulator();
    anchorGap.apply(anchorHistory, { ...mondayQuote, changeSessionDate: "2026-11-30", volume: 159_000 }, {
      now: Date.parse("2026-11-30T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
      session: { observedAt: Date.parse("2026-11-30T21:00:00Z") },
    });
    const anchorAfterGap = anchorGap.apply(anchorHistory, { ...wednesdayQuote, volume: 100_000 }, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
      session: { observedAt: Date.parse("2026-11-30T21:00:00Z") },
    });
    expect(anchorAfterGap[1]?.volume).toBe(650_000);
    expect(anchorAfterGap.at(-1)).toMatchObject({
      date: new Date("2026-11-30T00:00:00Z"),
      close: 0.25,
    });
    expect(anchorAfterGap.at(-1)?.volume).toBeUndefined();

    // Cold-start Wednesday quote over a Monday-observed weekly anchor also withholds stale Monday volume.
    const coldAnchorAfterGap = new LiveBarAccumulator().apply(anchorHistory, { ...wednesdayQuote, volume: 100_000 }, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
      session: { observedAt: Date.parse("2026-11-30T21:00:00Z") },
    });
    expect(coldAnchorAfterGap[1]?.volume).toBe(650_000);
    expect(coldAnchorAfterGap.at(-1)?.close).toBe(0.25);
    expect(coldAnchorAfterGap.at(-1)?.volume).toBeUndefined();

    // Once refreshed with verified Wednesday coverage, anchor volume is restored and completed prior weeks remain intact.
    const verifiedWedHistory = [...weeklyHistory, dated("2026-11-30", 0.26, 0.275, 0.245, 0.25, 370_800)];
    const anchorRefreshed = anchorGap.apply(verifiedWedHistory, { ...wednesdayQuote, volume: 105_000, lastUpdated: Date.parse("2026-12-02T21:05:00Z") }, {
      now: Date.parse("2026-12-02T21:30:00Z"),
      resolution: "1wk",
      exchange: "TSXV",
      session: { observedAt: Date.parse("2026-12-02T21:00:00Z") },
    });
    expect(anchorRefreshed.at(-1)?.volume).toBe(375_800);

    // End-to-end chart resolution: when 1wk history already holds Monday's 159K anchor and daily bars miss Tuesday,
    // Wednesday's close is shown with withheld volume rather than pairing Wednesday's price with Monday's 159K.
    const staleAnchorProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: wednesdayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? anchorHistory : [weekDaily[0]!, weekDaily[2]!],
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? [weekDaily[0]!, weekDaily[2]!] : anchorHistory,
    });
    const resolvedStaleAnchor = await resolveChartSpecData(weeklySpec, {
      dataProvider: staleAnchorProvider,
      now: new Date("2026-12-02T21:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), wednesdayQuote]]),
    }, new ChartResolveCache());
    expect(resolvedStaleAnchor.series.find((s) => s.id === "price")?.points.at(-1)?.value).toBe(0.25);
    expect(resolvedStaleAnchor.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBeNull();
    expect(resolvedStaleAnchor.series.find((s) => s.id === "vol")?.points.at(-2)?.value).toBe(650_000);

    // When 1wk history already equals the verified full week total (802,395) and daily coverage confirms all sessions,
    // observedAt is propagated so the verified 802,395 volume stays intact.
    const fullAnchorHistory = [...weeklyHistory, dated("2026-11-30", 0.26, 0.275, 0.24, 0.255, 802_395)];
    const verifiedAnchorProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: fridayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? fullAnchorHistory : weekDaily,
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? weekDaily : fullAnchorHistory,
    });
    const resolvedVerifiedAnchor = await resolveChartSpecData(weeklySpec, {
      dataProvider: verifiedAnchorProvider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), fridayQuote]]),
    }, new ChartResolveCache());
    expect(resolvedVerifiedAnchor.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBe(802_395);

    // Detail daily rows with a missing-volume Wednesday still trigger the ranged fallback to recover full weekly volume.
    const missingWedVolDaily = weekDaily.map((bar, index) =>
      index === 2 ? { date: bar.date, open: bar.open, high: bar.high, low: bar.low, close: bar.close } : bar,
    );
    let missingVolFallbackCalls = 0;
    const missingVolDetailProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: fridayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => {
        if (resolution === "1d") {
          missingVolFallbackCalls += 1;
          return weekDaily;
        }
        return weeklyHistory;
      },
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? missingWedVolDaily : weeklyHistory,
    });
    const resolvedMissingVolFallback = await resolveChartSpecData(weeklySpec, {
      dataProvider: missingVolDetailProvider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), fridayQuote]]),
    }, new ChartResolveCache());
    expect(missingVolFallbackCalls).toBe(1);
    expect(resolvedMissingVolFallback.series.find((s) => s.id === "vol")?.points.at(-1)).toMatchObject({
      date: new Date("2026-11-30T00:00:00.000Z"),
      value: 802_395,
    });

    // When Wednesday still lacks volume across both responses, weekly volume is omitted instead of reporting a subtotal.
    const missingVolBothProvider = createTestDataProvider({
      getTickerFinancials: async () => ({ annualStatements: [], quarterlyStatements: [], priceHistory: [], quote: fridayQuote }),
      getPriceHistoryForResolution: async (_s, _e, _r, resolution) => resolution === "1wk" ? weeklyHistory : missingWedVolDaily,
      getDetailedPriceHistory: async (_s, _e, _start, _end, interval) => interval === "1d" ? missingWedVolDaily : weeklyHistory,
    });
    const resolvedMissingVolBoth = await resolveChartSpecData(weeklySpec, {
      dataProvider: missingVolBothProvider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), fridayQuote]]),
    }, new ChartResolveCache());
    expect(resolvedMissingVolBoth.series.find((s) => s.id === "vol")?.points.at(-1)?.value).toBeNull();

    // A 100x mis-scaled quote does not synthesize an out-of-scale forming weekly candle.
    const misScaledQuote: Quote = {
      ...fridayQuote,
      price: 25.5,
      open: 25.0,
      high: 26.0,
      low: 24.5,
      regularClose: 25.5,
    };
    const resolvedMisScaled = await resolveChartSpecData(weeklySpec, {
      dataProvider: provider,
      now: new Date("2026-12-05T00:30:00Z"),
      loadFredSeries: async () => { throw new Error("unused"); },
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(priceSource), misScaledQuote]]),
    }, new ChartResolveCache());
    const pricePoints = resolvedMisScaled.series.find((s) => s.id === "price")?.points ?? [];
    expect(pricePoints.at(-1)?.date.toISOString()).toBe("2026-11-23T00:00:00.000Z");
    expect(pricePoints.every((point) => (point.value ?? 0) < 1)).toBe(true);
  });
});
