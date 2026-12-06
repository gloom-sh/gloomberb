import { describe, expect, test } from "bun:test";
import { resetServerClockForTests, setForwardedServerClockOffset } from "../market-data/quotes/clock";
import { appendLiveQuotePoint, keepsMultiSessionVolume, startsCalendarPeriod } from "./chart-data";
import type { PricePoint, Quote } from "../types/financials";

function quoteFixture(overrides: Partial<Quote> = {}): Quote {
  return {
    symbol: "INTC",
    price: 129,
    currency: "USD",
    change: 0,
    changePercent: 0,
    lastUpdated: Date.parse("2026-05-15T19:30:00Z"),
    listingExchangeName: "NASDAQ",
    marketState: "REGULAR",
    ...overrides,
  };
}

describe("appendLiveQuotePoint", () => {
  test("follows quotes from a server clock measured more than five minutes ahead", () => {
    const now = Date.parse("2026-05-15T19:30:00Z");
    const history: PricePoint[] = [
      { date: new Date("2026-05-15T19:34:00Z"), close: 128 },
      { date: new Date("2026-05-15T19:35:00Z"), close: 128.5 },
    ];
    const quote = quoteFixture({ lastUpdated: Date.parse("2026-05-15T19:36:00Z") });
    try {
      expect(appendLiveQuotePoint(history, quote, { now })).toBe(history);
      setForwardedServerClockOffset(6 * 60_000);
      expect(appendLiveQuotePoint(history, quote, { now }).at(-1)).toEqual({ date: new Date("2026-05-15T19:36:00Z"), close: 129, quoteOnly: true });
    } finally {
      resetServerClockForTests();
    }
  });

  // GC=F's 5-minute chart ended on a 21:55 bar whose low and close were the 3783.30 settlement, set at 13:30 New York
  // and stamped 22:00: no trade printed it. A settlement is no intraday point; a last trade still is.
  test("a future's settlement is never appended to its intraday bars", () => {
    const now = Date.parse("2026-12-05T01:00:00Z");
    const history: PricePoint[] = [
      { date: new Date("2026-12-04T21:50:00Z"), open: 3815.8, high: 3820.9, low: 3815.7, close: 3820.4 },
      { date: new Date("2026-12-04T21:55:00Z"), open: 3819.6, high: 3821.8, low: 3819.0, close: 3820.0 },
    ];
    const settled = quoteFixture({ symbol: "GC=F", price: 3783.3, instrumentType: "FUTURE", listingExchangeName: "CMX", exchangeName: "CMX",
      marketState: "CLOSED", futuresPriceKind: "settlement", changeSessionDate: "2026-12-04", lastUpdated: Date.parse("2026-12-04T22:00:00Z") });
    for (const mode of ["ohlc", undefined] as const) {
      expect(appendLiveQuotePoint(history, settled, { now, mode, resolution: "5m" }), String(mode)).toBe(history);
    }
    const traded = { ...settled, futuresPriceKind: "last-trade" as const, price: 3819.9, lastUpdated: Date.parse("2026-12-04T21:59:00Z") };
    expect(appendLiveQuotePoint(history, traded, { now }).at(-1)?.close).toBe(3819.9);
  });

  test("merges daily quote updates by session for date labels and opening timestamps", () => {
    const now = Date.parse("2026-09-10T18:44:00Z");
    const quote = quoteFixture({ price: 39.75, lastUpdated: now });
    for (const date of ["2026-09-10T00:00:00Z", "2026-09-10T13:30:00Z"]) {
      const history = [{ date: new Date(date), open: 40, high: 41, low: 39, close: 39.77, volume: 1000 }];
      const updated = appendLiveQuotePoint(history, quote, { now, mode: "ohlc", resolution: "1d" });
      expect(updated).toHaveLength(1);
      expect(updated[0]).toMatchObject({ close: 39.75, open: 40, high: 41, low: 39, volume: 1000 });
      expect(history[0]?.close).toBe(39.77);
    }
  });

  test("a pre-market print neither moves yesterday's daily bar nor opens today's", () => {
    const now = Date.parse("2026-09-11T12:00:00Z");
    const history = [{ date: new Date("2026-09-10T13:30:00Z"), close: 100 }];
    const preMarket = quoteFixture({ price: 100, preMarketPrice: 105, marketState: "PRE", lastUpdated: now });
    expect(appendLiveQuotePoint(history, preMarket, { now, mode: "ohlc", resolution: "1d" })).toBe(history);
    // Nor does the last session's close the quote carries: that bar is the history's.
    const withClose = { ...preMarket, regularClose: 101, regularCloseSessionDate: "2026-09-10", regularChange: 1,
      changeSessionDate: "2026-09-11" };
    expect(appendLiveQuotePoint(history, withClose, { now, mode: "ohlc", resolution: "1d" })).toBe(history);
  });

  test("keeps an after-hours quote in its exchange session across UTC midnight, at the regular close", () => {
    const now = Date.parse("2026-09-11T00:01:00Z");
    const updated = appendLiveQuotePoint([{ date: new Date("2026-09-10T00:00:00Z"), close: 100 }],
      quoteFixture({ price: 101, postMarketPrice: 105, marketState: "POST", lastUpdated: now - 60_000 }),
      { now, mode: "ohlc", resolution: "1d" });
    expect(updated).toHaveLength(1);
    expect(updated[0]?.close).toBe(101);
  });

  test("a closed market's daily bar is its regular close, while intraday points keep the after-hours print", () => {
    // CRWV after Thursday's after-hours session: closed at 69.69, last printed 68.10 after hours.
    const now = Date.parse("2026-10-16T03:45:00Z");
    const closed = quoteFixture({
      symbol: "CRWV", price: 68.1, previousClose: 65.78, marketState: "POSTPOST", changeSessionDate: "2026-10-15",
      regularClose: 69.69, regularCloseSessionDate: "2026-10-15", regularChange: 3.91, regularChangePercent: 5.944,
      lastUpdated: Date.parse("2026-10-15T23:59:59Z"),
    });
    const daily: PricePoint[] = [
      { date: new Date("2026-10-14T00:00:00Z"), open: 71.74, high: 72.52, low: 64.41, close: 65.78 },
      { date: new Date("2026-10-15T00:00:00Z"), open: 61.43, high: 69.76, low: 59.51, close: 69.69 },
    ];
    for (const resolution of ["1d", "1wk"] as const) {
      expect(appendLiveQuotePoint(daily, closed, { now, mode: "ohlc", resolution }).at(-1)).toMatchObject({ close: 69.69, low: 59.51 });
    }
    expect(appendLiveQuotePoint(daily.map(({ date, close }) => ({ date, close })), closed, { now }).at(-1)?.close).toBe(69.69);
    const intraday: PricePoint[] = [
      { date: new Date("2026-10-15T23:57:00Z"), close: 68.2 },
      { date: new Date("2026-10-15T23:58:00Z"), close: 68.15 },
    ];
    expect(appendLiveQuotePoint(intraday, closed, { now: Date.parse("2026-10-16T00:00:30Z") }).at(-1)?.close).toBe(68.1);
    // While the session trades, the daily bar follows the live price.
    const open = { ...closed, price: 68.5, marketState: "REGULAR" as const, lastUpdated: Date.parse("2026-10-15T19:30:00Z") };
    expect(appendLiveQuotePoint(daily, open, { now: Date.parse("2026-10-15T19:31:00Z"), mode: "ohlc", resolution: "1d" }).at(-1)?.close).toBe(68.5);
  });

  test("a daily bar formed from the quote takes the session's open, high and low; intraday bars still open at the print", () => {
    const history: PricePoint[] = [{ date: new Date("2026-10-15T00:00:00Z"), open: 346.95, high: 347.85, low: 341.6, close: 342, volume: 39_678_300 }];
    const session = { open: 346.085, high: 347.82, low: 340.46, volume: 60_000_000 };
    // Mid-session, then inside the settle window after the close with an after-hours print under the day's low.
    const trading = quoteFixture({ symbol: "AAPL", price: 345, ...session, lastUpdated: Date.parse("2026-10-16T17:00:00Z") });
    expect(appendLiveQuotePoint(history, trading, { now: trading.lastUpdated, mode: "ohlc", resolution: "1d", exchange: "NASDAQ" }).at(-1))
      .toEqual({ date: new Date(trading.lastUpdated), open: 346.085, high: 347.82, low: 340.46, close: 345 });
    const closed = quoteFixture({
      symbol: "AAPL", price: 340, ...session, marketState: "POST", postMarketPrice: 340, changeSessionDate: "2026-10-16",
      regularClose: 343.46, regularCloseSessionDate: "2026-10-16", regularChange: 1.46, lastUpdated: Date.parse("2026-10-16T20:10:00Z"),
    });
    expect(appendLiveQuotePoint(history, closed, { now: closed.lastUpdated, mode: "ohlc", resolution: "1d", exchange: "NASDAQ" }).at(-1))
      .toMatchObject({ open: 346.085, high: 347.82, low: 340.46, close: 343.46 });
    // Without the session's range the bar opens at the print, as before.
    const bare = { ...trading, open: undefined, high: undefined, low: undefined };
    expect(appendLiveQuotePoint(history, bare, { now: trading.lastUpdated, mode: "ohlc", resolution: "1d", exchange: "NASDAQ" }).at(-1))
      .toMatchObject({ open: 345, high: 345, low: 345, close: 345 });
    // A five-minute bar is the print's.
    const minutes: PricePoint[] = [{ date: new Date("2026-10-16T16:50:00Z"), open: 344, high: 345, low: 343.5, close: 344.5 }];
    expect(appendLiveQuotePoint(minutes, { ...trading, lastUpdated: Date.parse("2026-10-16T16:56:00Z") },
      { now: Date.parse("2026-10-16T16:56:30Z"), mode: "ohlc", resolution: "5m", exchange: "NASDAQ" }).at(-1))
      .toMatchObject({ open: 345, high: 345, low: 345, close: 345 });
  });

  test("a weekly bar already holding days of its week keeps its open, widens to the session's range, and gates volume on explicit coverage", () => {
    const weekly: PricePoint[] = [
      { date: new Date("2026-10-05T00:00:00Z"), open: 335, high: 342, low: 333, close: 340, volume: 650_000 },
      { date: new Date("2026-10-12T00:00:00Z"), open: 340, high: 348, low: 338, close: 342, volume: 159_000 },
    ];
    const mondayQuote = quoteFixture({ symbol: "AAPL", price: 345, open: 340, high: 346, low: 339, lastUpdated: Date.parse("2026-10-12T17:00:00Z") });
    const wedQuote = quoteFixture({ symbol: "AAPL", price: 347, open: 344, high: 348, low: 343, lastUpdated: Date.parse("2026-10-14T17:00:00Z") });
    const friQuote = quoteFixture({ symbol: "AAPL", price: 349, open: 345, high: 350, low: 344, lastUpdated: Date.parse("2026-10-16T17:00:00Z") });

    // Monday is the first trading session of the week, so no earlier session can be missing.
    expect(keepsMultiSessionVolume(mondayQuote, mondayQuote.lastUpdated, "1wk", "NASDAQ", undefined, "2026-10-12")).toBe(true);
    expect(appendLiveQuotePoint(weekly, mondayQuote, { now: mondayQuote.lastUpdated, mode: "ohlc", resolution: "1wk", exchange: "NASDAQ" }).at(-1)?.volume)
      .toBe(159_000);

    // Mid-week without explicit coverage (or with stale Monday coverage) withholds volume while completed history stays intact.
    expect(keepsMultiSessionVolume(wedQuote, wedQuote.lastUpdated, "1wk", "NASDAQ", undefined, "2026-10-12")).toBe(false);
    expect(keepsMultiSessionVolume(wedQuote, wedQuote.lastUpdated, "1wk", "NASDAQ", {
      periodStart: "2026-10-12", coveredThrough: "2026-10-12", priorSessionsVolume: 0, includedSessionVolume: 159_000,
    }, "2026-10-12")).toBe(false);
    const unverified = appendLiveQuotePoint(weekly, friQuote, { now: friQuote.lastUpdated, mode: "ohlc", resolution: "1wk", exchange: "NASDAQ" });
    expect(unverified[0]?.volume).toBe(650_000);
    expect(unverified.at(-1)).toMatchObject({ open: 340, high: 350, low: 338, close: 349 });
    expect(unverified.at(-1)?.volume).toBeUndefined();

    // Explicit daily coverage through the quote's session keeps multi-session volume (weekly and monthly).
    const verifiedCoverage = { periodStart: "2026-10-12", coveredThrough: "2026-10-16", priorSessionsVolume: 120_000, includedSessionVolume: 39_000 };
    expect(keepsMultiSessionVolume(friQuote, friQuote.lastUpdated, "1wk", "NASDAQ", verifiedCoverage, "2026-10-12")).toBe(true);
    const verified = appendLiveQuotePoint(weekly, friQuote, {
      now: friQuote.lastUpdated, mode: "ohlc", resolution: "1wk", exchange: "NASDAQ", volumeCoverage: verifiedCoverage,
    });
    expect(verified.at(-1)?.volume).toBe(159_000);

    // Monthly mid-period follows the same rule, while daily and intraday always keep volume.
    expect(keepsMultiSessionVolume(wedQuote, wedQuote.lastUpdated, "1mo", "NASDAQ", undefined, "2026-10-01")).toBe(false);
    expect(keepsMultiSessionVolume(wedQuote, wedQuote.lastUpdated, "1mo", "NASDAQ", {
      periodStart: "2026-10-01", coveredThrough: "2026-10-14", priorSessionsVolume: 120_000, includedSessionVolume: 39_000,
    }, "2026-10-01")).toBe(true);
    // Closed days (weekend or exchange holiday) never start a calendar period or pass multi-session volume checks.
    const satAug1 = quoteFixture({
      symbol: "AAPL", price: 350, volume: 50_000, marketState: undefined,
      lastUpdated: Date.parse("2026-08-01T16:00:00Z"),
    });
    expect(startsCalendarPeriod("2026-08-01", "1mo", "NASDAQ", "AAPL")).toBe(false);
    expect(startsCalendarPeriod("2026-08-03", "1mo", "NASDAQ", "AAPL")).toBe(true);
    expect(keepsMultiSessionVolume(satAug1, satAug1.lastUpdated, "1mo", "NASDAQ", undefined, "2026-08-01")).toBe(false);
    expect(startsCalendarPeriod("2026-01-19", "1wk", "NASDAQ", "AAPL")).toBe(false);
    expect(startsCalendarPeriod("2026-01-20", "1wk", "NASDAQ", "AAPL")).toBe(true);
  });

  test("merges a quote into a London-dated FX bar that opened at 23:00 UTC", () => {
    const now = Date.parse("2026-09-17T23:30:00Z");
    const quote = quoteFixture({
      symbol: "EURUSD=X", price: 1.149, lastUpdated: now - 60_000,
      listingExchangeName: "CCY", exchangeName: "CCY",
    });
    const history: PricePoint[] = [
      { date: new Date("2026-09-17T00:00:00Z"), open: 1.146, high: 1.148, low: 1.145, close: 1.1476 },
      { date: new Date("2026-09-18T00:00:00Z"), open: 1.1476, high: 1.1482, low: 1.1471, close: 1.148 },
    ];
    for (const resolution of ["1d", "1wk"] as const) {
      const updated = appendLiveQuotePoint(history, quote, { now, mode: "ohlc", resolution });
      expect(updated).toHaveLength(2);
      expect(updated[1]).toMatchObject({ open: 1.1476, high: 1.149, low: 1.1471, close: 1.149 });
    }
    const scalar = appendLiveQuotePoint(history.map(({ date, close }) => ({ date, close })), quote, { now });
    expect(scalar.map((point) => point.close)).toEqual([1.1476, 1.149]);
    // Intraday bars never start in the future; an older quote stays out.
    expect(appendLiveQuotePoint(history, quote, { now, mode: "ohlc", resolution: "1h" })).toBe(history);
    expect(appendLiveQuotePoint(history, quote, { now: Date.parse("2026-09-18T00:30:00Z"), mode: "ohlc", resolution: "1d" }))
      .toBe(history);
  });

  test("extends coarse chart histories with a fresh quote tail", () => {
    const history: PricePoint[] = [
      { date: new Date("2026-05-04T00:00:00Z"), close: 56 },
      { date: new Date("2026-05-11T00:00:00Z"), close: 68 },
    ];

    const extended = appendLiveQuotePoint(
      history,
      quoteFixture(),
      { now: Date.parse("2026-05-15T19:45:00Z") },
    );

    expect(extended).toHaveLength(3);
    expect(extended.at(-1)).toEqual({
      date: new Date("2026-05-15T19:30:00Z"),
      close: 129,
    });
  });

  test("merges a quote into the active OHLC bucket", () => {
    const history: PricePoint[] = [
      {
        date: new Date("2026-05-15T19:25:00Z"),
        open: 124,
        high: 130,
        low: 122,
        close: 126,
        volume: 1_000,
      },
    ];

    const extended = appendLiveQuotePoint(
      history,
      quoteFixture({ lastUpdated: Date.parse("2026-05-15T19:29:00Z") }),
      {
        now: Date.parse("2026-05-15T19:30:00Z"),
        mode: "ohlc",
        resolution: "5m",
      },
    );

    expect(extended).toHaveLength(1);
    expect(extended[0]).toEqual({
      date: new Date("2026-05-15T19:25:00Z"),
      open: 124,
      high: 130,
      low: 122,
      close: 129,
      volume: 1_000,
    });
  });

  test("seeds a new OHLC bucket from the live price instead of prior-bar extremes", () => {
    const history: PricePoint[] = [
      {
        date: new Date("2026-05-15T19:25:00Z"),
        open: 124,
        high: 180,
        low: 80,
        close: 126,
        volume: 1_000,
      },
    ];

    const extended = appendLiveQuotePoint(
      history,
      quoteFixture({ lastUpdated: Date.parse("2026-05-15T19:30:00Z") }),
      {
        now: Date.parse("2026-05-15T19:31:00Z"),
        mode: "ohlc",
        resolution: "5m",
      },
    );

    expect(extended).toHaveLength(2);
    expect(extended[1]).toEqual({
      date: new Date("2026-05-15T19:30:00Z"),
      open: 129,
      high: 129,
      low: 129,
      close: 129,
      quoteOnly: true,
    });
  });

  test("treats calendar-month bars as variable-length buckets", () => {
    const history: PricePoint[] = [{
      date: new Date("2026-01-01T00:00:00Z"),
      open: 120,
      high: 140,
      low: 110,
      close: 125,
    }];

    const endOfJanuary = appendLiveQuotePoint(
      history,
      quoteFixture({ lastUpdated: Date.parse("2026-01-30T20:30:00Z") }),
      {
        now: Date.parse("2026-01-30T20:31:00Z"),
        mode: "ohlc",
        resolution: "1mo",
      },
    );
    const startOfFebruary = appendLiveQuotePoint(
      history,
      quoteFixture({ lastUpdated: Date.parse("2026-02-02T20:30:00Z") }),
      {
        now: Date.parse("2026-02-02T20:31:00Z"),
        mode: "ohlc",
        resolution: "1mo",
      },
    );

    expect(endOfJanuary).toHaveLength(1);
    expect(endOfJanuary[0]?.close).toBe(129);
    expect(startOfFebruary).toHaveLength(2);
    expect(startOfFebruary[1]).toMatchObject({
      open: 129,
      high: 129,
      low: 129,
      close: 129,
    });
  });

  test("uses the active extended-hours price for the live tail", () => {
    const history: PricePoint[] = [
      { date: new Date("2026-05-15T19:30:00Z"), close: 128 },
    ];

    const extended = appendLiveQuotePoint(
      history,
      quoteFixture({
        marketState: "POST",
        postMarketPrice: 131,
        lastUpdated: Date.parse("2026-05-15T21:10:00Z"),
      }),
      { now: Date.parse("2026-05-15T21:15:00Z") },
    );

    expect(extended.at(-1)?.close).toBe(131);
  });

  test("ends intraday bars that lag on their own day at the regular-session quote, not an earlier day's", () => {
    // Minute bars once came through 12:12 New York while the stock traded at 84.53 at 12:18: dropping the quote
    // left the 12:12 close as the price.
    const history: PricePoint[] = [
      { date: new Date("2026-11-20T17:11:00Z"), open: 85.3, high: 85.4, low: 85.2, close: 85.2666 },
      { date: new Date("2026-11-20T17:12:00Z"), open: 85.27, high: 85.3, low: 84.9, close: 85.02 },
    ];
    const quote = quoteFixture({ symbol: "ANT", price: 84.53, lastUpdated: Date.parse("2026-11-20T17:18:20Z") });
    const now = Date.parse("2026-11-20T17:18:21Z");

    expect(appendLiveQuotePoint(history, quote, { now, mode: "ohlc", resolution: "1m", exchange: "NASDAQ" }).at(-1))
      .toEqual({ date: new Date("2026-11-20T17:18:20Z"), open: 84.53, high: 84.53, low: 84.53, close: 84.53, quoteOnly: true });
    expect(appendLiveQuotePoint(history, quote, { now }).at(-1)).toEqual({ date: new Date("2026-11-20T17:18:20Z"), close: 84.53, quoteOnly: true });

    // Bars that stopped on an earlier day are a session the history has not reached: no one point bridges it.
    const earlier = history.map((point) => ({ ...point, date: new Date(point.date.getTime() - 24 * 60 * 60_000) }));
    expect(appendLiveQuotePoint(earlier, quote, { now })).toBe(earlier);
  });

  test("does not append a live quote tail with a likely unit mismatch", () => {
    const history: PricePoint[] = [
      { date: new Date("2026-05-18T00:00:00Z"), close: 405 },
      { date: new Date("2026-05-22T00:00:00Z"), close: 379 },
    ];

    const extended = appendLiveQuotePoint(
      history,
      quoteFixture({
        symbol: "FTC",
        currency: "GBP",
        price: 3.79,
        lastUpdated: Date.parse("2026-05-22T16:39:00Z"),
      }),
      { now: Date.parse("2026-05-22T16:45:00Z") },
    );

    expect(extended).toBe(history);
  });

  test("does not append stale quotes from an older active session", () => {
    const history: PricePoint[] = [
      { date: new Date("2026-05-11T00:00:00Z"), close: 68 },
    ];

    const extended = appendLiveQuotePoint(
      history,
      quoteFixture({
        lastUpdated: Date.parse("2026-05-08T20:00:00Z"),
      }),
      { now: Date.parse("2026-05-15T15:00:00Z") },
    );

    expect(extended).toBe(history);
  });

  test("a price nothing traded at ends a daily or weekly chart on its session's close, though its last trade is weeks old", () => {
    // 9046:HKEX: nothing traded since Fri 13 Nov, and Mon 30 Nov's nominal close is $0.4979; DES ended on 23 Nov's week.
    const now = Date.parse("2026-12-01T10:00:00Z");
    const nominal = quoteFixture({
      symbol: "9046", price: 0.4979, listingExchangeName: "HKEX", marketState: "CLOSED", stale: true,
      lastUpdated: Date.parse("2026-11-13T08:08:00Z"), nominalPrice: { session: "2026-11-30", lastTraded: "2026-11-13" },
    });
    const weekly: PricePoint[] = [{ date: new Date("2026-11-16T00:00:00Z"), close: 0.53 }, { date: new Date("2026-11-23T00:00:00Z"), close: 0.516 }];
    expect(appendLiveQuotePoint(weekly, nominal, { now }).at(-1)).toEqual({ date: new Date("2026-11-30T08:10:00Z"), close: 0.4979, sessionClose: true });
    // A bar of that session already holds its close; the same quote with a trade of its own would be stale, and adds nothing.
    const daily: PricePoint[] = [{ date: new Date("2026-11-27T00:00:00Z"), close: 0.516 }, { date: new Date("2026-11-30T00:00:00Z"), close: 0.4979 }];
    expect(appendLiveQuotePoint(daily, nominal, { now })).toBe(daily);
    expect(appendLiveQuotePoint(weekly, { ...nominal, nominalPrice: undefined }, { now })).toBe(weekly);
  });
});
