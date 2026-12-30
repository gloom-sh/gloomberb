import { describe, expect, test } from "bun:test";
import { closingPriceTime, hasPublishedSessionCalendar, isRegularSessionTime, isVenueTradingDay, latestRegularSessionClose, middayBreakOn, nextRegularSessionOpen } from "./freshness";
import { futuresSessionOpenMinute, latestSessionStart, latestTradingSessionOpen, priorSessionClose } from "./trading-sessions";
import { barPeriodToDate } from "./bar-period";
import { venueSessionNow } from "./venue-session";
import { getPublishedUsEquityCalendarDay, getPublishedUsEquitySession, isPublishedUsEquityEarlyClose } from "../published-us-sessions";
import { isPublishedApacClosure } from "../published-apac-sessions";

const open = (symbol: string, exchange: string, iso: string) => {
  const value = latestTradingSessionOpen(symbol, exchange, Date.parse(iso));
  return value === null ? null : new Date(value).toISOString();
};

test("CME Globex days open at 17:00 Central the evening before, Sunday for Monday", () => {
  // Monday 10:00 Central belongs to the session that opened Sunday evening.
  expect(open("ES=F", "CME", "2026-09-28T15:00:00Z")).toBe("2026-09-27T22:00:00.000Z");
  expect(open("ES=F", "CME", "2026-09-28T22:30:00Z")).toBe("2026-09-28T22:00:00.000Z");
  // Friday's session opened Thursday evening; the weekend opens nothing.
  expect(open("CLZ26.NYM", "", "2026-10-03T12:00:00Z")).toBe("2026-10-01T22:00:00.000Z");
  // Grains reopen at 19:00, inside the same trading day.
  expect(open("ZC=F", "CBT", "2026-09-29T00:30:00Z")).toBe("2026-09-28T22:00:00.000Z");
  // Standard time moves the open an hour later in UTC.
  expect(open("GC=F", "COMEX", "2026-12-01T15:00:00Z")).toBe("2026-11-30T23:00:00.000Z");
});

test("ICE U.S. contracts open at their published New York times", () => {
  expect(open("KC=F", "NYB", "2026-09-29T15:00:00Z")).toBe("2026-09-29T08:15:00.000Z");
  expect(open("SBH27.NYB", "", "2026-09-29T15:00:00Z")).toBe("2026-09-29T07:30:00.000Z");
  // Cotton opens at 21:00. Dollar index futures open at 20:00 and at 18:00 on Sundays.
  expect(open("CT=F", "ICE FUTURES", "2026-09-29T15:00:00Z")).toBe("2026-09-29T01:00:00.000Z");
  expect(open("DX=F", "NYB", "2026-09-29T15:00:00Z")).toBe("2026-09-29T00:00:00.000Z");
  expect(open("DX=F", "NYB", "2026-09-28T15:00:00Z")).toBe("2026-09-27T22:00:00.000Z");
});

test("cash dollar index charts start at the index feed's session boundary", () => {
  const indexOpen = (time: string) => open("DX-Y.NYB", "NYB", time);
  // A print at 19:46 belongs to the new session in both daylight and standard time.
  expect(indexOpen("2026-09-28T23:46:00Z")).toBe("2026-09-28T23:45:00.000Z");
  expect(indexOpen("2026-12-30T00:46:00Z")).toBe("2026-12-30T00:45:00.000Z");
  expect(indexOpen("2026-09-28T15:00:00Z")).toBe("2026-09-27T22:00:00.000Z");
  expect(indexOpen("2026-11-27T15:00:00Z")).toBe("2026-11-27T14:30:00.000Z");
  // Christmas Eve's daytime prints still belong to the session started the evening before.
  expect(indexOpen("2026-12-24T15:00:00Z")).toBe("2026-12-24T00:45:00.000Z");
  expect(futuresSessionOpenMinute("DX-Y.NYB", "NYB")).toBe(15);
  expect(futuresSessionOpenMinute("DX=F", "NYB")).toBe(120);
});

test("stocks keep their regular open, now known for venues that only had a close", () => {
  expect(open("NVDA", "NASDAQ", "2026-09-29T15:00:00Z")).toBe("2026-09-29T13:30:00.000Z");
  // 10:00 Sydney.
  expect(open("BHP", "ASX", "2026-09-29T02:00:00Z")).toBe("2026-09-29T00:00:00.000Z");
  expect(open("BTC-USD", "CCC", "2026-09-29T02:00:00Z")).toBeNull();
});

test.each(["SSE", "SZSE"])("%s ends the regular session when the closing auction sets the price", (exchange) => {
  const close = Date.parse("2026-09-30T15:00:00+08:00");
  const postOpen = close + 5 * 60_000;
  const postClose = close + 30 * 60_000;
  expect(venueSessionNow(exchange, close - 1, true)).toMatchObject({ phase: "open", closesAt: close });
  expect(venueSessionNow(exchange, close, true)).toMatchObject({ phase: "closed", fixedPriceOpens: true, opensAt: postOpen });
  expect(venueSessionNow(exchange, postOpen - 1, true)?.phase).toBe("closed");
  expect(venueSessionNow(exchange, postOpen, true)).toMatchObject({ phase: "after-hours", closesAt: postClose });
  expect(venueSessionNow(exchange, postOpen)?.phase).toBe("closed");
  expect(venueSessionNow(exchange, postClose, true)?.phase).toBe("closed");
  expect(venueSessionNow(exchange, Date.parse("2026-10-05T15:15:00+08:00"), true)?.phase).toBe("holiday");
  expect(venueSessionNow(exchange, Date.parse("2026-07-03T15:15:00+08:00"), true)?.phase).toBe("closed");
  const last = latestRegularSessionClose(exchange, close);
  expect(last).toMatchObject({ date: "2026-09-30", close });
  expect(closingPriceTime(exchange, last!.close)).toBe(close);
  const bars = [{ time: close - 60_000, close: 49 }, { time: close, close: 50 }, { time: close + 60_000, close: 51 }];
  const nextOpen = Date.parse("2026-10-08T09:30:00+08:00");
  expect(priorSessionClose(bars, nextOpen, undefined, exchange)).toBe(50);
});

describe("a one-day chart's session", () => {
  const start = (symbol: string, exchange: string, latest: string, extendedHours = false) => {
    const value = latestSessionStart(symbol, exchange, Date.parse(latest), { extendedHours });
    return value === null ? null : new Date(value).toISOString();
  };

  test("index feeds use their regular session even with extended hours enabled", () => {
    expect(start("^IXIC", "NASDAQ GIDS", "2026-11-19T19:02:00Z")).toBe("2026-11-19T14:30:00.000Z");
    expect(start("^IXIC", "NASDAQ GIDS", "2026-11-19T13:20:00Z", true)).toBe("2026-11-18T14:30:00.000Z");
    expect(start("^GSPC", "SNP", "2026-11-21T19:00:00Z")).toBe("2026-11-20T14:30:00.000Z");
  });

  test("is the latest session of the venue, also when the market is closed", () => {
    expect(start("AAPL", "NASDAQ", "2026-10-02T18:30:00Z")).toBe("2026-10-02T13:30:00.000Z");
    // Over the weekend the last bar is Friday's, so the chart shows Friday.
    expect(start("AAPL", "NASDAQ", "2026-10-02T19:59:00Z")).toBe("2026-10-02T13:30:00.000Z");
    // On Thanksgiving the last bar is Wednesday's, so the chart shows Wednesday.
    expect(start("AAPL", "NASDAQ", "2026-11-25T20:59:00Z")).toBe("2026-11-25T14:30:00.000Z");
    expect(start("7203.T", "JPX", "2026-10-02T06:24:00Z")).toBe("2026-10-02T00:00:00.000Z");
    // Tel Aviv's Friday session opened at 09:59 local, before its early close.
    expect(start("LUMI", "TASE", "2026-10-09T10:29:00Z")).toBe("2026-10-09T06:59:00.000Z");
    // CME's day opened at 17:00 Central the evening before, across the change to standard time.
    expect(start("ES=F", "CME", "2026-10-02T18:35:00Z")).toBe("2026-10-01T22:00:00.000Z");
    expect(start("ES=F", "CME", "2026-11-02T15:00:00Z")).toBe("2026-11-01T23:00:00.000Z");
  });

  test("keeps a rolling day for round-the-clock markets and venues without known hours", () => {
    expect(start("BTC-USD", "CCC", "2026-10-02T18:30:00Z")).toBeNull();
    expect(start("EURUSD=X", "CCY", "2026-10-02T18:30:00Z")).toBeNull();
    expect(start("SAN", "MCE", "2026-10-01T12:00:00Z")).toBeNull();
  });

  test("starts at 04:00 New York with extended hours, a pre-market bar opening the new day", () => {
    expect(start("AAPL", "NASDAQ", "2026-10-02T23:59:00Z", true)).toBe("2026-10-02T08:00:00.000Z");
    expect(start("AAPL", "NASDAQ", "2026-10-05T11:00:00Z", true)).toBe("2026-10-05T08:00:00.000Z");
    expect(start("AAPL", "NASDAQ", "2026-12-01T12:00:00Z", true)).toBe("2026-12-01T09:00:00.000Z");
    // Other venues have no extended session to show.
    expect(start("7203.T", "JPX", "2026-10-02T06:24:00Z", true)).toBe("2026-10-02T00:00:00.000Z");
  });

  test("measures from the previous session's last regular bar, past its after-hours", () => {
    const bars = [
      { time: Date.parse("2026-10-01T19:59:00Z"), close: 330.31 },
      { time: Date.parse("2026-10-01T23:59:00Z"), close: 330.9 },
      { time: Date.parse("2026-10-02T08:00:00Z"), close: 331.2 },
      { time: Date.parse("2026-10-02T13:30:00Z"), close: 332 },
    ];
    expect(priorSessionClose(bars, Date.parse("2026-10-02T08:00:00Z"), "AAPL", "NASDAQ")).toBe(330.31);
    // Futures take the last bar before their open, whatever its hour.
    expect(priorSessionClose(bars, Date.parse("2026-10-01T22:00:00Z"), "ES=F", "CME")).toBe(330.31);
    expect(priorSessionClose(bars, Date.parse("2026-10-01T12:00:00Z"), "AAPL", "NASDAQ")).toBeNull();
  });
});

describe("weekend weekly and monthly bar finality (barPeriodToDate)", () => {
  test("FX (CCY) weekly bar is forming before Friday 17:00 NY close and complete over the weekend", () => {
    // Week Mon 30 Nov - Sun 6 Dec 2026 (EST = UTC-5, so 17:00 NY = 22:00 UTC).
    expect(barPeriodToDate("2026-11-30", "week", "CCY", Date.parse("2026-12-04T21:55:00Z"))).toEqual({ period: "week", through: "2026-12-04" });
    expect(barPeriodToDate("2026-11-30", "week", "CCY", Date.parse("2026-12-04T22:05:00Z"))).toBeNull();
    expect(barPeriodToDate("2026-11-30", "week", "CCY", Date.parse("2026-12-05T12:00:00Z"))).toBeNull();
    expect(barPeriodToDate("2026-11-30", "week", "CCY", Date.parse("2026-12-06T15:00:00Z"))).toBeNull();
    // Sunday evening reopen starts the next trading week; the finished Nov 30-Dec 4 week stays complete.
    expect(barPeriodToDate("2026-11-30", "week", "CCY", Date.parse("2026-12-06T22:30:00Z"))).toBeNull();
  });

  test("CME futures weekly bar completes after Friday close and stays complete through Sunday", () => {
    expect(barPeriodToDate("2026-11-30", "week", "CME", Date.parse("2026-12-04T21:55:00Z"))).toEqual({ period: "week", through: "2026-12-04" });
    expect(barPeriodToDate("2026-11-30", "week", "CME", Date.parse("2026-12-04T22:05:00Z"))).toBeNull();
    expect(barPeriodToDate("2026-11-30", "week", "CME", Date.parse("2026-12-06T15:00:00Z"))).toBeNull();
    expect(barPeriodToDate("2026-11-30", "week", "CME", Date.parse("2026-12-06T23:05:00Z"))).toBeNull();
    expect(barPeriodToDate("2026-12-07", "week", "CME", Date.parse("2026-12-07T15:00:00Z"))).toEqual({ period: "week", through: "2026-12-07" });
  });

  test("Monday month-end completes at session close and stays complete after reopen for CME and FX", () => {
    // Nov 2026 ends Monday 30 Nov (CST = UTC-6, EST = UTC-5 -> close 22:00 UTC, CME reopen 23:00 UTC).
    // CME: before 16:00 CT close -> forming; after 16:00 CT close -> complete; after 17:00 CT reopen (Dec trading) -> complete.
    expect(barPeriodToDate("2026-11-01", "month", "CME", Date.parse("2026-11-29T23:05:00Z"))).toEqual({ period: "month", through: "2026-11-30" });
    expect(barPeriodToDate("2026-11-01", "month", "CME", Date.parse("2026-11-30T21:55:00Z"))).toEqual({ period: "month", through: "2026-11-30" });
    expect(barPeriodToDate("2026-11-01", "month", "CME", Date.parse("2026-11-30T22:05:00Z"))).toBeNull();
    expect(barPeriodToDate("2026-11-01", "month", "CME", Date.parse("2026-11-30T23:05:00Z"))).toBeNull();
    // FX (CCY): before 17:00 NY close -> forming; at/after 17:00 NY close and after Dec trading starts -> complete.
    expect(barPeriodToDate("2026-11-01", "month", "CCY", Date.parse("2026-11-30T21:55:00Z"))).toEqual({ period: "month", through: "2026-11-30" });
    expect(barPeriodToDate("2026-11-01", "month", "CCY", Date.parse("2026-11-30T22:00:00Z"))).toBeNull();
    expect(barPeriodToDate("2026-11-01", "month", "CCY", Date.parse("2026-11-30T22:05:00Z"))).toBeNull();
    expect(barPeriodToDate("2026-11-01", "month", "CCY", Date.parse("2026-11-30T23:05:00Z"))).toBeNull();
  });

  test("monthly bars complete on weekend month-ends after Friday close, but mid-month weekends stay forming", () => {
    // Oct 2026 ends Saturday 31 Oct -> last weekday is Friday 30 Oct (EDT = UTC-4, 17:00 NY = 21:00 UTC).
    expect(barPeriodToDate("2026-10-01", "month", "CCY", Date.parse("2026-10-30T20:30:00Z"))).toEqual({ period: "month", through: "2026-10-30" });
    expect(barPeriodToDate("2026-10-01", "month", "CCY", Date.parse("2026-10-30T21:05:00Z"))).toBeNull();
    expect(barPeriodToDate("2026-10-01", "month", "CME", Date.parse("2026-10-31T15:00:00Z"))).toBeNull();
    expect(barPeriodToDate("2026-10-01", "month", "UNKNOWN_EXCH", Date.parse("2026-10-31T15:00:00Z"))).toBeNull();
    // Nov 2026 ends Monday 30 Nov -> Saturday 28 Nov still has Monday left to trade.
    expect(barPeriodToDate("2026-11-01", "month", "CCY", Date.parse("2026-11-28T15:00:00Z"))).toEqual({ period: "month", through: "2026-11-27" });
    expect(barPeriodToDate("2026-11-01", "month", "CME", Date.parse("2026-11-28T15:00:00Z"))).toEqual({ period: "month", through: "2026-11-27" });
  });

  test("24/7 crypto venues remain week-to-date through Sunday", () => {
    expect(barPeriodToDate("2026-11-30", "week", "CCC", Date.parse("2026-12-06T15:00:00Z"))).toEqual({ period: "week", through: "2026-12-06" });
    expect(barPeriodToDate("2026-11-30", "week", "HYPERLIQUID", Date.parse("2026-12-06T15:00:00Z"))).toEqual({ period: "week", through: "2026-12-06" });
  });

  test("segment MICs inherit parent exchange holidays and early closes", () => {
    const xnasEarly = getPublishedUsEquitySession("XNAS", "2026-12-24");
    expect(xnasEarly).toEqual({ kind: "session", open: Date.parse("2026-12-24T14:30:00Z"), close: Date.parse("2026-12-24T18:00:00Z") });
    for (const mic of ["XNAS", "XNGS", "XNMS", "XNCM", "IEXG"]) {
      expect(getPublishedUsEquityCalendarDay(mic, "2026-12-25"), mic).toBe("closed");
      expect(isPublishedUsEquityEarlyClose(mic, "2026-12-24"), mic).toBe(true);
      expect(getPublishedUsEquitySession(mic, "2026-12-24"), mic).toEqual(xnasEarly);
    }
    expect(isPublishedApacClosure("CXAC", "2026-01-01")).toBe(true);
    expect(isPublishedApacClosure("XKOS", "2026-01-01")).toBe(true);
    expect(isPublishedApacClosure("XKON", "2026-01-01")).toBe(true);
  });
});

test("mainland sessions skip the 2027 New Year and Lunar New Year closures", () => {
  for (const venue of ["SSE", "SZSE"]) {
    expect(["2026-12-31", "2027-01-01", "2027-01-04"].map((date) => isVenueTradingDay(venue, date))).toEqual([true, false, true]);
    expect(nextRegularSessionOpen(venue, Date.parse("2026-12-31T15:00:00+08:00"))?.open).toBe(Date.parse("2027-01-04T09:30:00+08:00"));
    expect(nextRegularSessionOpen(venue, Date.parse("2027-02-04T15:00:00+08:00"))?.date).toBe("2027-02-15");
    expect(latestRegularSessionClose(venue, Date.parse("2027-02-12T16:00:00+08:00"))?.date).toBe("2027-02-04");
    expect(venueSessionNow(venue, Date.parse("2027-02-05T10:00:00+08:00"))?.phase).toBe("holiday");
  }
});

test("mainland calendars stop at the published year without losing the final session", () => {
  for (const venue of ["SSE", "SZSE"]) {
    let year = 2026;
    while (hasPublishedSessionCalendar(venue, (year + 1) + "-01-01")) year++;
    const end = Date.parse(year + "-12-31T17:00:00+08:00");
    expect(nextRegularSessionOpen(venue, end)).toBeNull();
    expect(venueSessionNow(venue, end)?.opensAt).toBeUndefined();
    const at = (time: string) => Date.parse(`${year}-12-31T${time}+08:00`);
    expect(venueSessionNow(venue, at("14:59"), true)?.phase).toBe("open");
    expect(venueSessionNow(venue, at("15:05"), true)?.phase).toBe("after-hours");
    expect(venueSessionNow(venue, at("15:30"), true)?.phase).toBe("closed");
    const unknown = Date.parse("2099-01-05T12:00:00+08:00");
    expect(isRegularSessionTime(venue, unknown)).toBeNull();
    expect(middayBreakOn(venue, unknown)).toBeNull();
    expect(venueSessionNow(venue, unknown)).toBeNull();
  }
});
