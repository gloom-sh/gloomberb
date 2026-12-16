import { expect, test } from "bun:test";
import type { PricePoint, Quote } from "../types/financials";
import { intradayQuoteMembership } from "./chart-data";
import { dailyHistoryIssue, finalDailyBars, withSessionBar } from "./session-bar";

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

const shenzhen: Quote = {
  symbol: "399001", listingExchangeName: "SZSE", instrumentType: "INDEX", currency: "CNY",
  marketState: "CLOSED", sessionConfidence: "explicit", changeSessionDate: "2026-12-16",
  price: 10806.192, previousClose: 10771.868, change: 34.324, changePercent: 0.32,
  lastUpdated: Date.parse("2026-12-16T15:00:00+08:00"),
};
const settled = { symbol: "399001.SZ", resolution: "1d", now: Date.parse("2026-12-17T00:10:00+08:00") };
const priorClose = { date: new Date("2026-12-15"), close: 10771.87012 };
const morning = { date: new Date("2026-12-16"), open: 10696.06, high: 10737.584, low: 10680.823, close: 10729.8955 };

test("a settled close outside a reported daily range flags the bar without substituting a quote", () => {
  const points = [priorClose, morning];
  const check = (quote = shenzhen, now = settled.now) => dailyHistoryIssue(points, quote, { ...settled, now });
  const boundary = shenzhen.lastUpdated + 30 * 60_000;
  expect(check(shenzhen, boundary - 1)).toBeNull();
  expect(check(shenzhen, boundary)?.message).toContain("outside");
  expect(check()?.params.through).toBe("2026-12-16");
  expect(check({ ...shenzhen, price: 10600 })?.message).toContain("outside");
  expect(check({ ...shenzhen, price: morning.high + 0.001 })).toBeNull();
  expect(check({ ...shenzhen, price: morning.close })).toBeNull();
  expect(morning.close).toBe(10729.8955);
  expect(dailyHistoryIssue([{ ...priorClose, close: 5000 }, morning], shenzhen, settled)).toBeNull();
  for (const flag of [{ partial: true }, { rescaled: 100 }, { filled: true }, { high: 10000 }]) {
    expect(dailyHistoryIssue([priorClose, { ...morning, ...flag }], shenzhen, settled)).toBeNull();
  }
});

test("the last available daily date survives a missing session, including the Hong Kong closing auction", () => {
  const hk = { ...shenzhen, symbol: "^HSI", listingExchangeName: "HKSE", currency: "HKD", volume: 0,
    lastUpdated: Date.parse("2026-12-16T16:08:00+08:00"), previousClose: 22126.36, price: 21956.81 };
  const options = { ...settled, symbol: "^HSI", exchange: "HKEX" };
  const bars = [{ ...priorClose, close: hk.previousClose }];
  expect(dailyHistoryIssue(bars, hk, options)?.params).toMatchObject({ date: "2026-12-16", through: "2026-12-15" });
  expect(dailyHistoryIssue(bars, { ...hk, lastUpdated: hk.lastUpdated - 1 }, options)).toBeNull();
  const stock = { ...shenzhen, symbol: "600519", listingExchangeName: "SSE", instrumentType: "EQUITY",
    price: 1514.02, previousClose: 1525, volume: 2820869 };
  const check = (quote: Quote) => dailyHistoryIssue([{ ...priorClose, close: 1525 }], quote, { ...settled, symbol: "600519:SSE" });
  expect(check(stock)?.message).toContain("missing");
  expect(check({ ...stock, volume: 0 })).toBeNull();
  expect(check({ ...stock, nominalPrice: { session: "2026-12-16", lastTraded: null } })).toBeNull();
});

test("only the same listing and comparable, published, settled daily sessions can contradict history", () => {
  for (const patch of [
    { symbol: "399006" }, { exchange: "SSE" }, { symbol: "399001.SS" }, { resolution: "1wk" },
    { window: { from: "2026-12-01", to: "2026-12-15" } }, { sourceKey: "broker:test" },
    { now: Date.parse("2026-12-17T09:30:00+08:00") },
  ]) expect(dailyHistoryIssue([priorClose], shenzhen, { ...settled, ...patch })).toBeNull();
  for (const patch of [
    { stale: true }, { marketState: "REGULAR" as const }, { sessionConfidence: "derived" as const },
    { previousCloseSource: "history" as const }, { providerPriceDivisor: 100 }, { currency: "HKD" },
    { changeSessionDate: "2026-12-15" }, { priceBasis: "percent-of-par" as const },
    { dailyClose: { session: "2026-12-16" } }, { lastUpdated: shenzhen.lastUpdated - 1 },
  ]) expect(dailyHistoryIssue([priorClose], { ...shenzhen, ...patch }, settled)).toBeNull();
  for (const [date, previous] of [["2026-10-01", "2026-09-30"], ["2099-01-06", "2099-01-05"]] as const) {
    const lastUpdated = Date.parse(`${date}T15:00:00+08:00`);
    expect(dailyHistoryIssue([{ ...priorClose, date: new Date(previous) }],
      { ...shenzhen, changeSessionDate: date, lastUpdated }, { ...settled, now: lastUpdated + 3600000 })).toBeNull();
  }
});
