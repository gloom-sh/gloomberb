import { expect, test } from "bun:test";
import type { PricePoint, Quote } from "../types/financials";
import { intradayQuoteMembership } from "./chart-data";
import { finalDailyBars, withSessionBar } from "./session-bar";

const day = new Date("2026-11-27");
const friday = Date.parse("2026-11-27T21:59:00Z");
const saturday = Date.parse("2026-11-28T06:00:00Z");
const apple: Quote = {
  symbol: "AAPL", instrumentType: "Common Stock", listingExchangeName: "NASDAQ", currency: "USD",
  price: 359.25, lastUpdated: friday, change: 3.67, changePercent: 1.03, marketState: "CLOSED",
  regularClose: 358.54, regularCloseSessionDate: "2026-11-27", open: 358.21, high: 359.5, low: 355.64, volume: 22_825_593,
};
const options = { now: saturday, barSize: "1d" as const };

test("history and completed-close consumers require positive regular-session finality provenance and post-reconcile OHLC validity before keeping OHLCV", () => {
  const prior = { date: new Date("2026-11-25"), open: 353.48, high: 356.75, low: 345.13, close: 355.58, volume: 54_285_300 };
  for (const { quote, row } of [
    { quote: apple, row: { date: day, open: 358.21, high: 359.5, low: 355.64, close: 359.25, volume: 22_825_593 } },
    { quote: { ...apple, symbol: "SPY", listingExchangeName: "ARCA", instrumentType: "ETF", price: 731.3, regularClose: 728.32 },
      row: { date: day, open: 725.86, high: 731.3, low: 719.61, close: 731.3, volume: 40_502_032 } },
  ]) {
    const stripped = [prior, { date: day, close: quote.regularClose }];
    // Unflagged same-close contaminated extended-hours row (missing regularSessionFinal, extended-hours H/L/V
    // whose close traded back to regularClose), mismatched close, partial/unsettled rows, or bad OHLC all strip to close only.
    for (const latest of [
      row,
      { ...row, close: quote.regularClose!, high: row.high + 4.5, low: row.low - 3.2, volume: row.volume + 8_000_000 },
      { ...row, partial: true, regularSessionFinal: true },
      { ...row, unsettled: true, close: quote.regularClose!, regularSessionFinal: true },
      { date: day, close: quote.regularClose!, partial: true },
      { ...row, high: quote.regularClose! - 5, close: quote.regularClose!, regularSessionFinal: true },
    ]) {
      expect(withSessionBar([prior, latest], quote, options)).toEqual(stripped);
      expect(finalDailyBars([prior, latest], options, quote)).toEqual(stripped);
    }
    // Tolerance-boundary integrity: substituting the verified close must never leave close > high or close < low.
    const aboveHigh: PricePoint = {
      ...row, high: quote.regularClose! - 0.0002, close: quote.regularClose! - 0.0002, regularSessionFinal: true,
    };
    const belowLow: PricePoint = {
      ...row, low: quote.regularClose! + 0.0002, close: quote.regularClose! + 0.0002, regularSessionFinal: true,
    };
    expect(withSessionBar([prior, aboveHigh], quote, options)).toEqual(stripped);
    expect(withSessionBar([prior, belowLow], quote, options)).toEqual(stripped);

    // Positively flagged regular-session final bar matching regularClose (exact or valid in-range tolerance) keeps full OHLCV.
    const finalized: PricePoint = { ...row, close: quote.regularClose!, regularSessionFinal: true };
    expect(withSessionBar([prior, finalized], quote, options)).toEqual([prior, finalized]);
    expect(finalDailyBars([prior, finalized], options, quote)).toEqual([prior, finalized]);
    const withinTol: PricePoint = { ...row, close: quote.regularClose! - 0.0001, regularSessionFinal: true };
    expect(withSessionBar([prior, withinTol], quote, options)).toEqual([prior, finalized]);
  }
});

test("a fresh Monday quote reconciles Friday's close and appends Monday's forming bar", () => {
  const prior = { date: new Date("2026-11-25"), close: 355.58 };
  const points = [prior, { date: day, open: 358.21, high: 359.50, low: 355.64, close: 359.25, volume: 22_825_593 }];
  const monday = Date.parse("2026-11-30T16:00:00Z");
  const quote: Quote = { ...apple, lastUpdated: monday - 60_000, marketState: "REGULAR",
    open: 359.10, high: 362.00, low: 358.90, price: 361.50, volume: 9_000_000 };
  const mondayOptions = { ...options, now: monday };
  const completed = [prior, { date: day, close: 358.54 }];
  expect(withSessionBar(points, quote, mondayOptions)).toEqual([
    ...completed, { date: new Date("2026-11-30"), open: 359.10, high: 362.00, low: 358.90, close: 361.50, volume: 9_000_000, partial: true },
  ]);
  expect(finalDailyBars(points, mondayOptions, quote)).toEqual(completed);
  expect(withSessionBar(points, { ...apple, marketState: "REGULAR" }, mondayOptions)).toEqual(completed);
});

test("a close from another date or a stale regular label cannot finalize a US partial row", () => {
  const points: PricePoint[] = [{ date: day, close: 359.25, partial: true }];
  for (const quote of [
    { ...apple, regularCloseSessionDate: "2026-11-25" },
    { ...apple, marketState: "REGULAR" as const, regularClose: undefined },
    { ...apple, marketState: "CLOSED" as const, regularCloseSessionDate: undefined },
  ]) {
    expect(withSessionBar(points, quote, options)).toBe(points);
    expect(finalDailyBars(points, options, quote)).toEqual([]);
  }
  const consistent = [{ date: day, close: 358.54, sessionClose: true }];
  expect(withSessionBar(consistent, apple, options)).toBe(consistent);
});

test("real cash instrument spellings follow the early and ordinary bell without imposing US hours on other assets", () => {
  for (const bell of ["2026-11-27T18:00:00Z", "2026-11-25T21:00:00Z"]) {
    const lastUpdated = Date.parse(bell);
    for (const instrumentType of ["Common Stock", "Exchange Traded Fund", "ETF", "STK"]) {
      const cash = { ...apple, instrumentType, lastUpdated, marketState: "REGULAR" as const, regularClose: undefined };
      expect(intradayQuoteMembership(cash, "NASDAQ", false)).toEqual({ time: lastUpdated - 1 });
      expect(intradayQuoteMembership({ ...cash, lastUpdated: lastUpdated + 60_000 }, "NASDAQ", false)).toBeNull();
    }
    for (const instrumentType of ["Index", "Currency", "Future", "Cryptocurrency"]) {
      expect(intradayQuoteMembership({ ...apple, instrumentType, lastUpdated }, "NASDAQ", false)).toEqual({ time: lastUpdated });
    }
  }
  const hk = { ...apple, symbol: "0700", listingExchangeName: "HKEX", price: 430, regularClose: undefined,
    lastUpdated: Date.parse("2026-11-27T08:00:00Z") };
  expect(finalDailyBars([{ date: day, close: 427, partial: true }], options, hk).at(-1)?.close).toBe(430);
});

test("closed post-close KRX quotes do not synthesize phantom post-close intraday bars while open KRX and US bars remain intact", () => {
  const krxClosedPostBell = {
    ...apple,
    symbol: "005930",
    listingExchangeName: "KRX",
    exchangeName: "KRX",
    instrumentType: "EQUITY",
    currency: "KRW",
    price: 178100,
    marketState: "CLOSED" as const,
    regularClose: undefined,
    // 15:30:26 KST (14:30:26 HKT): 26 seconds after KRX regular close at 15:30 KST.
    lastUpdated: Date.parse("2026-12-18T06:30:26.000Z"),
  };
  expect(intradayQuoteMembership(krxClosedPostBell, "KRX", false)).toBeNull();
  // Exactly at 15:30:00 KST while CLOSED is also post-close and creates no 15:30 bar.
  expect(intradayQuoteMembership({ ...krxClosedPostBell, lastUpdated: Date.parse("2026-12-18T06:30:00.000Z") }, "KRX", false)).toBeNull();
  // Active regular-session KRX print (14:45 KST) and CSAT-shifted active print remain included.
  const krxRegular = {
    ...krxClosedPostBell,
    marketState: "REGULAR" as const,
    lastUpdated: Date.parse("2026-12-18T05:45:00.000Z"),
  };
  expect(intradayQuoteMembership(krxRegular, "KRX", false)).toEqual({ time: krxRegular.lastUpdated });
  const krxCsatOpen = {
    ...krxClosedPostBell,
    marketState: "REGULAR" as const,
    lastUpdated: Date.parse("2026-11-19T06:45:00.000Z"),
  };
  expect(intradayQuoteMembership(krxCsatOpen, "KRX", false)).toEqual({ time: krxCsatOpen.lastUpdated });
});
