import { beforeEach, describe, expect, test } from "bun:test";
import type { CloudQuotePayload } from "../../api-client/types";
import { europeanLine } from "./europe-listings";
import { europeanMinutes, europeanOverviewQuote, europeanSession, europeanTarget } from "./europe-minute";
import type { Quote } from "../../types/financials";
import { quoteServedFromSavedCopy } from "../../data/saved-copies";
import { awaitingFirstDelayedPrint, couldQuoteHavePrintedSince, indexSessionToVerifiedClose, isQuoteBeforeLatestSession, isQuoteStaleForCurrentSession,
  isQuoteStaleForDisplay, noPrintsTodayText, withVerifiedIndexClose } from "./freshness";
import { quoteFeedDelayMinutes } from "../market/freshness";
import { quoteDotMarketState, quoteSessionLabel } from "../market/status";
import { venueSessionNow } from "../market/venue-session";
import { createDailyNavQuote } from "../../test-support/daily-nav";
import { setReaderClockZone } from "../../utils/utc-time";
import { getLanguage, setLanguage } from "../../i18n";
import { isHiloSavedCopyCurrent, scannerFeedIdentity } from "../../plugins/builtin/markets/scanner/feed";
import { hiloEmptyState } from "../../plugins/builtin/markets/scanner/hilo-model";
import { usScannerSessionState } from "../../plugins/builtin/markets/scanner/us-session";

// The expected times are UTC's: every test reads them there, whatever the host's zone.
beforeEach(() => setReaderClockZone("UTC"));

function quote(overrides: Partial<Quote>): Quote {
  return {
    symbol: "2337",
    price: 168,
    currency: "TWD",
    change: 0,
    changePercent: 0,
    lastUpdated: Date.parse("2026-05-08T06:00:00Z"),
    listingExchangeName: "TWSE",
    exchangeName: "TWSE",
    marketState: "CLOSED",
    dataSource: "delayed",
    ...overrides,
  };
}

describe("European minute prices on a delayed home listing", () => {
  const end = Date.parse("2026-12-18T15:00:00Z");
  const home = quote({ symbol: "SAP", price: 180, currency: "EUR", listingExchangeName: "XETRA", providerId: "gloomberb-cloud",
    exchangeName: "XETRA", marketState: "REGULAR", lastUpdated: end - 900_000 });
  const line = europeanTarget("SAP:XETR", "XETRA", home)!;
  const bar: CloudQuotePayload = { ...home, symbol: "SAPD", price: 181, listingExchangeName: "CBOE",
    exchangeName: "CBOE", lastUpdated: end - 60_000, dataSource: "live", providerId: "gloomberb-cloud" };

  test("requires a matching listing, currency and class, and keeps direct prices", () => {
    expect(line).toEqual({ symbol: "SAPD", currency: "EUR", venue: "XETRA" });
    expect(europeanLine("SAN:XMAD", "MCE", "EUR")?.symbol).toBe("SANE");
    expect(europeanLine("SAN:XPAR", "EPA", "EUR")?.symbol).toBe("SANP");
    expect(europeanLine("SAN:XMAD", "EPA", "EUR")).toBeNull();
    expect(europeanLine("NOVO-B", "CPH", "DKK")?.symbol).toBe("NOVOBC");
    expect(europeanLine("HSBA", "LSE", "GBX")).toBeNull();
    expect(europeanLine("UNKNOWN", "XETRA", "EUR")).toBeNull();
    for (const change of [{ providerId: "broker" }, { symbol: "SIE" }, { listingExchangeName: "NYSE" }, { currency: "USD" },
      { stale: true }, { marketState: "CLOSED" }, { dataSource: "live" }] as const) {
      expect(europeanTarget("SAP", "XETRA", { ...home, ...change })).toBeNull();
    }
  });

  test("the minute move uses the listing's adjusted close for this session only", () => {
    const minute = { price: 181, end };
    const delayed = { ...home, previousClose: 182, change: -2, changePercent: -1.1, bid: 179.99 };
    const shown = europeanOverviewQuote(delayed, minute);
    expect(shown).toMatchObject({ price: 181, change: -1, lastUpdated: end, previousClose: 182 });
    expect(shown.changePercent).toBeCloseTo(-100 / 182);
    expect(shown.bid).toBeUndefined();
    expect(delayed.price).toBe(180);
    for (const update of [{ changeSessionDate: "2026-12-17" }, { previousClose: undefined },
      { previousClose: 0 }, { changeBasis: "none" }] as const) {
      expect(europeanOverviewQuote({ ...delayed, ...update }, minute)).toMatchObject({ price: 181, changeBasis: "none" });
    }
  });

  test("timestamps the completed minute, ignores old snapshots, and expires a silent stream", () => {
    const prices = europeanMinutes(line);
    for (const change of [{ price: NaN }, { stale: true }, { currency: "USD" }, { symbol: "SAP" },
      { listingExchangeName: "NYSE" }, { dataSource: "delayed" }, { marketState: "CLOSED" },
      { lastUpdated: end }, { lastUpdated: end - 1 }] as const) {
      prices.add({ ...bar, ...change }, end + 10_000, home.price);
      expect(prices.current(end + 10_000, home.lastUpdated)).toBeNull();
    }
    prices.add(bar, end + 10_000, home.price);
    prices.add({ ...bar, price: 179, lastUpdated: end - 120_000 }, end + 11_000, home.price);
    expect(prices.current(end + 11_000, home.lastUpdated)).toEqual({ end, price: 181 });
    expect(prices.current(end + 11_000, end)).toBeNull();
    expect(prices.current(end + 85_000, home.lastUpdated)).toBeNull();
    expect(europeanSession(line.venue, Date.parse("2026-12-18T16:30:00Z"))).toBe(false);
    expect(europeanSession(line.venue, Date.parse("2026-12-19T13:00:00Z"))).toBe(false);
  });

  test("isolated spikes disappear until a return or a second minute confirms the move", () => {
    const prices = europeanMinutes(line);
    const read = (offset: number, price: number) => {
      const now = end + offset * 60_000 + 10_000;
      prices.add({ ...bar, price, lastUpdated: bar.lastUpdated + offset * 60_000 }, now, home.price);
      return prices.current(now, home.lastUpdated)?.price;
    };
    expect(read(0, 181)).toBe(181);
    expect(read(1, 176)).toBeUndefined();
    expect(read(2, 181)).toBe(181);
    expect(read(3, 184)).toBeUndefined();
    expect(read(4, 184.5)).toBe(184.5);
  });
});

test.each(["OTC", "OQX", "OTC MARKETS OTCQX", "OTCQB", "PINK", "OTC MARKETS OTCID", "PINX", "OTHER OTC"])(
  "%s respects the US full closure without clearing an explicit stale flag", (venue) => {
    const at = Date.parse("2026-11-26T19:24:00Z");
    const close = (time: string, stale = false) => quote({ listingExchangeName: venue, lastUpdated: Date.parse(time), stale });
    expect(isQuoteStaleForCurrentSession(close("2026-11-25T21:00:00Z"), at)).toBe(false);
    expect(isQuoteStaleForCurrentSession(close("2026-11-24T21:00:00Z"), at)).toBe(true);
    expect(isQuoteStaleForCurrentSession(close("2026-11-25T21:00:00Z", true), at)).toBe(true);
    expect(isQuoteStaleForCurrentSession(close("2026-11-24T21:00:00Z"), Date.parse("2026-11-25T20:30:00Z"))).toBe(true);
    expect(isQuoteStaleForCurrentSession(close("2026-11-25T21:00:00Z"), Date.parse("2026-11-25T22:00:00Z"))).toBe(false);
  },
);

describe("Nasdaq holiday quote freshness", () => {
  const lastTradeTime = Date.parse("2026-11-26T00:59:59.082Z");
  const nvda = quote({ symbol: "NVDA", currency: "USD", listingExchangeName: "NASDAQ", exchangeName: "NASDAQ",
    stale: false, lastUpdated: lastTradeTime, lastTradeTime, lastTradePrice: 168 });

  test.each([
    "2026-11-26T11:28:00Z", "2026-11-26T15:00:00Z", "2026-11-26T19:00:00Z", "2026-11-27T02:00:00Z",
  ])("uses Wednesday's last price through Thanksgiving at %s", (time) => {
    const now = Date.parse(time);
    for (const current of [nvda, { ...nvda, postMarketPrice: nvda.price },
      { ...nvda, lastUpdated: Date.parse("2026-11-25T21:00:00Z"), lastTradeTime: Date.parse("2026-11-25T21:00:00Z") }]) {
      expect(isQuoteStaleForCurrentSession(current, now)).toBe(false);
      expect(isQuoteBeforeLatestSession(current, now)).toBe(false);
    }
    const olderTime = Date.parse("2026-11-25T00:59:59.082Z");
    const older = { ...nvda, lastUpdated: olderTime, lastTradeTime: olderTime };
    expect(isQuoteStaleForCurrentSession(older, now)).toBe(true);
    expect(isQuoteBeforeLatestSession(older, now)).toBe(true);
    expect(isQuoteStaleForCurrentSession({ ...nvda, stale: true }, now)).toBe(true);
  });

  test("keeps the Christmas Eve half-day close current on Christmas Day", () => {
    const close = Date.parse("2026-12-24T18:00:00Z");
    const now = Date.parse("2026-12-25T21:30:00Z");
    expect(isQuoteStaleForCurrentSession({ ...nvda, lastUpdated: close, lastTradeTime: close }, now)).toBe(false);
    expect(isQuoteStaleForCurrentSession({ ...nvda, lastUpdated: Date.parse("2026-12-23T21:00:00Z") }, now)).toBe(true);
  });

  test("the Friday pre-market needs a new price or a source that has observed that session", () => {
    const now = Date.parse("2026-11-27T12:00:00Z");
    expect(isQuoteStaleForCurrentSession(nvda, now)).toBe(true);
    expect(isQuoteStaleForCurrentSession({ ...nvda, marketState: "PRE" }, now)).toBe(false);
  });
});

describe("quote freshness", () => {
  test("keeps the previous daily NAV until the next session has twelve hours to publish", () => {
    const nav = createDailyNavQuote();
    for (const time of ["2026-10-07T15:00:00Z", "2026-10-07T09:00:00Z", "2026-10-07T20:30:00Z", "2026-10-08T07:59:59.999Z"]) {
      expect(isQuoteStaleForCurrentSession(nav, Date.parse(time)), time).toBe(false);
    }
    expect(isQuoteStaleForCurrentSession(nav, Date.parse("2026-10-08T08:00:00Z"))).toBe(true);
  });

  test.each([
    ["2026-07-02", "2026-07-03T15:00:00Z", false],
    ["2026-07-02", "2026-07-05T21:00:00Z", false],
    ["2026-07-02", "2026-07-07T07:59:59.999Z", false],
    ["2026-07-02", "2026-07-07T08:00:00Z", true],
    ["2026-11-25", "2026-11-28T05:59:59.999Z", false],
    ["2026-11-25", "2026-11-28T06:00:00Z", true],
    ["2026-11-27", "2026-11-29T21:00:00Z", false],
    ["2026-11-27", "2026-12-01T08:59:59.999Z", false],
    ["2026-11-27", "2026-12-01T09:00:00Z", true],
    ["2026-03-06", "2026-03-10T07:59:59.999Z", false],
    ["2026-03-06", "2026-03-10T08:00:00Z", true],
    ["2026-10-30", "2026-11-03T08:59:59.999Z", false],
    ["2026-10-30", "2026-11-03T09:00:00Z", true],
    ["2026-10-02", "2026-10-06T07:59:59.999Z", false],
    ["2026-10-02", "2026-10-06T08:00:00Z", true],
    ["2026-10-05", "2026-10-07T07:59:59.999Z", false],
    ["2026-10-05", "2026-10-07T08:00:00Z", true],
    ["2025-01-08", "2025-01-09T22:00:00Z", false],
  ] as const)("dates NAV %s against the next session publication deadline at %s", (date, time, stale) => {
    const nav = createDailyNavQuote({ changeSessionDate: date, lastUpdated: Date.parse(`${date}T12:00:00Z`) });
    for (const listingExchangeName of ["NASDAQ", "NasdaqGM", "NYSE"]) {
      expect(isQuoteStaleForCurrentSession({ ...nav, listingExchangeName }, Date.parse(time))).toBe(stale);
    }
  });

  test("daily NAV validation cannot bypass stale, malformed dates, unknown calendars or price domains", () => {
    const now = Date.parse("2026-10-07T15:00:00Z");
    const invalid: Partial<Quote>[] = [
      { stale: true }, { priceObservation: undefined }, { instrumentType: undefined },
      ...["EQUITY", "ETF", "CLOSEDENDFUND", "MONEYMARKET"].map(instrumentType => ({ instrumentType })),
      { priceBasis: "percent-of-par" }, { priceBasis: "points" },
      ...[0, -1, NaN, Infinity].map(price => ({ price })),
      ...[0, NaN, Infinity, now + 1, Date.parse("2026-10-05T04:00:00Z")].map(lastUpdated => ({ lastUpdated })),
      ...[undefined, "", "2026-10-6", "2026-02-30", "2026-10-04", "2026-10-08", "2026-09-07", "2029-10-05"].map(changeSessionDate => ({ changeSessionDate })),
      { listingExchangeName: "UNKNOWN", exchangeName: "UNKNOWN" },
      { listingExchangeName: "LSE", exchangeName: "LSE" },
      { listingExchangeName: undefined, exchangeName: undefined },
    ];
    for (const fields of invalid) {
      expect(isQuoteStaleForCurrentSession(createDailyNavQuote(fields), now), JSON.stringify(fields)).toBe(true);
    }
    const malformed = { ...createDailyNavQuote(), priceObservation: "intraday" } as unknown as Quote;
    expect(isQuoteStaleForCurrentSession(malformed, now)).toBe(true);
    const uncovered = createDailyNavQuote({ changeSessionDate: "2028-12-29", lastUpdated: Date.parse("2028-12-29T05:00:00Z") });
    // The source date is covered, but its next session's close is unknown.
    expect(isQuoteStaleForCurrentSession(uncovered, Date.parse("2028-12-30T15:00:00Z"))).toBe(true);
    expect(isQuoteStaleForCurrentSession(uncovered, Date.parse("2029-01-01T15:00:00Z"))).toBe(true);
    const firstCoveredDay = createDailyNavQuote({ changeSessionDate: "2025-01-02", lastUpdated: Date.parse("2025-01-02T05:00:00Z") });
    // Only the source, current and next session dates need coverage.
    expect(isQuoteStaleForCurrentSession(firstCoveredDay, Date.parse("2025-01-02T15:00:00Z"))).toBe(false);
  });

  test.each([
    ["PRE", "2026-09-11T07:59:59Z", false],
    ["PRE", "2026-09-11T08:00:00Z", true],
    ["PRE", "2026-09-11T13:29:59Z", true],
    ["PRE", "2026-09-11T13:30:00Z", false],
    ["POST", "2026-09-11T19:59:59Z", false],
    // The 15:59:59 print is today's regular close, which is the price until an after-hours trade.
    ["POST", "2026-09-11T20:00:00Z", false],
    ["POST", "2026-09-11T23:59:59Z", true],
    ["POST", "2026-09-12T00:00:00Z", false],
    ["PRE", "2026-09-12T12:00:00Z", false],
    ["POST", "2026-09-13T21:00:00Z", false],
    ["PREPRE", "2026-09-11T07:00:00Z", false],
    ["POSTPOST", "2026-09-12T02:00:00Z", false],
    ["PRE", "2026-01-06T08:59:59Z", false],
    ["PRE", "2026-01-06T09:00:00Z", true],
    ["POST", "2026-01-07T00:59:59Z", true],
    ["POST", "2026-01-07T01:00:00Z", false],
  ] as const)("requires a missing %s price only in its current active session at %s", (marketState, timestamp, expected) => {
    const now = Date.parse(timestamp);
    const input = quote({ currency: "USD", listingExchangeName: "NASDAQ", exchangeName: "NMS", marketState, lastUpdated: now - 1_000 });
    expect(isQuoteStaleForCurrentSession(input, now)).toBe(expected);
    expect(isQuoteStaleForCurrentSession({ ...input, preMarketPrice: 168, postMarketPrice: 168 }, now)).toBe(false);
    expect(isQuoteStaleForCurrentSession({ ...input, stale: true }, now)).toBe(true);
  });

  // Fri 2026-10-09 is on daylight time (UTC-4): 16:00 New York is 20:00Z.
  const regularClosePrint = "2026-10-09T19:51:00Z";
  type CloseRow = [what: string, now: string, fields: Partial<Quote>, stale: boolean];
  const closeRows: CloseRow[] = [
    ["15:51 print at 16:06", "2026-10-09T20:06:00Z", {}, false],
    ["15:51 print at 19:30", "2026-10-09T23:30:00Z", {}, false],
    ["15:51 print at 19:59", "2026-10-09T23:59:00Z", {}, false],
    ["15:51 print once the day is over", "2026-10-10T00:00:00Z", {}, false],
    ["print at the regular open", "2026-10-09T20:06:00Z", { lastUpdated: Date.parse("2026-10-09T13:30:00Z") }, false],
    ["print at the regular close", "2026-10-09T20:06:00Z", { lastUpdated: Date.parse("2026-10-09T20:00:00Z") }, false],
    ["print after the regular close", "2026-10-09T20:06:00Z", { lastUpdated: Date.parse("2026-10-09T20:00:00.001Z") }, true],
    ["print from this morning's pre-market", "2026-10-09T20:06:00Z", { lastUpdated: Date.parse("2026-10-09T12:00:00Z") }, true],
    ["print just before the regular open", "2026-10-09T20:06:00Z", { lastUpdated: Date.parse("2026-10-09T13:29:59Z") }, true],
    ["print from yesterday's regular session", "2026-10-09T20:06:00Z", { lastUpdated: Date.parse("2026-10-08T19:51:00Z") }, true],
    ["print from yesterday's after-hours", "2026-10-09T20:06:00Z", { lastUpdated: Date.parse("2026-10-08T21:00:00Z") }, true],
    ["CLOSED label", "2026-10-09T20:06:00Z", { marketState: "CLOSED" }, false],
    ["CLOSED label with an after-hours price", "2026-10-09T20:06:00Z", { marketState: "CLOSED", postMarketPrice: 168 }, true],
    ["REGULAR label", "2026-10-09T20:06:00Z", { marketState: "REGULAR" }, true],
    ["PRE label", "2026-10-09T20:06:00Z", { marketState: "PRE" }, true],
    ["POSTPOST label", "2026-10-09T20:06:00Z", { marketState: "POSTPOST" }, true],
    ["no label", "2026-10-09T20:06:00Z", { marketState: undefined }, true],
    ["the server flagged it stale", "2026-10-09T20:06:00Z", { stale: true }, true],
    ["a price from yesterday's after-hours", "2026-10-09T20:06:00Z", { postMarketPrice: 168, lastUpdated: Date.parse("2026-10-08T21:00:00Z") }, true],
    // A thin listing's after-hours price derived from today's close: its age is the provider bound's call.
    ["an after-hours price derived from today's close", "2026-10-09T23:30:00Z", { postMarketPrice: 168, sessionConfidence: "derived" }, false],
    // Early close: Friday 2026-11-27 closes at 13:00 New York (18:00Z, UTC-5).
    ["early close, 12:55 print at 13:20", "2026-11-27T18:20:00Z", { lastUpdated: Date.parse("2026-11-27T17:55:00Z") }, false],
    ["early close, 12:55 print at 16:20", "2026-11-27T21:20:00Z", { lastUpdated: Date.parse("2026-11-27T17:55:00Z") }, false],
    ["early close, print after the close at 16:20", "2026-11-27T21:20:00Z", { lastUpdated: Date.parse("2026-11-27T18:05:00Z") }, true],
    ["holiday, Friday's close", "2026-09-07T20:30:00Z", { lastUpdated: Date.parse("2026-09-04T19:51:00Z") }, false],
    ["Saturday, Friday's close", "2026-10-10T18:00:00Z", {}, false],
  ];

  test.each(closeRows)("reads a US quote with no after-hours price in the after-hours session: %s", (_what, now, fields, stale) => {
    for (const listingExchangeName of ["NASDAQ", "NYSE", "ARCA"]) {
      const input = quote({ symbol: "SPY", currency: "USD", listingExchangeName, exchangeName: listingExchangeName,
        marketState: "POST", lastUpdated: Date.parse(regularClosePrint), ...fields });
      expect(isQuoteStaleForCurrentSession(input, Date.parse(now)), listingExchangeName).toBe(stale);
    }
  });

  // Fri 2026-11-27: the cash session closed at 13:00 New York (18:00Z) and the late sessions at 17:00 (22:00Z).
  // The fields are Gloom Cloud's COHR quote read at 19:24 New York that evening.
  test("after an early close the late session ends at 17:00 where the listing's tape documents it, and only a print from it stands", () => {
    const at = (stamp: string) => Date.parse(stamp);
    const printed = at("2026-11-27T21:59:58.499Z");
    const evening = at("2026-11-28T00:24:00Z");
    // CTA's abbreviated-day schedule covers NYSE, Arca and Cboe listings; UTP2026-34 covers Nasdaq's on this day.
    for (const listingExchangeName of ["NYSE", "NASDAQ", "ARCA", "BATS"]) {
      const cohr = quote({ symbol: "COHR", currency: "USD", listingExchangeName, exchangeName: listingExchangeName, price: 225.25,
        regularClose: 223.79, lastTradePrice: 225.25, lastTradeTime: printed, lastUpdated: printed, marketState: "POSTPOST",
        regularCloseSessionDate: "2026-11-27", changeSessionDate: "2026-11-27", stale: false });
      const stale = (fields: Partial<Quote>, now: number) => isQuoteStaleForCurrentSession({ ...cohr, ...fields }, now);
      expect(stale({}, evening), listingExchangeName).toBe(false);
      expect(stale({}, at("2026-11-27T22:00:00Z")), listingExchangeName).toBe(false);
      // Before 17:00 the late session still trades: a POSTPOST label is behind it, a POST one with its print is current.
      expect(stale({}, at("2026-11-27T21:59:59Z")), listingExchangeName).toBe(true);
      expect(stale({ marketState: "POST", postMarketPrice: 225.25 }, at("2026-11-27T21:59:59Z")), listingExchangeName).toBe(false);
      // Wednesday's close is a session behind Friday's, and a server flag or an unusable stamp is never cleared.
      expect(stale({ lastUpdated: at("2026-11-25T21:00:00Z"), lastTradeTime: undefined }, evening), listingExchangeName).toBe(true);
      expect(stale({ stale: true }, evening), listingExchangeName).toBe(true);
      expect(stale({ lastUpdated: Number.NaN }, evening), listingExchangeName).toBe(true);
      // On Thanksgiving, Wednesday's late print is the price; Tuesday's is not.
      expect(stale({ lastUpdated: at("2026-11-26T00:59:00Z") }, at("2026-11-27T00:24:00Z")), listingExchangeName).toBe(false);
      expect(stale({ lastUpdated: at("2026-11-25T00:59:00Z") }, at("2026-11-27T00:24:00Z")), listingExchangeName).toBe(true);
      // A full day's late session still runs to 20:00 (Wednesday, 19:24): a POSTPOST label then is behind it.
      expect(stale({ lastUpdated: at("2026-11-25T21:59:00Z") }, at("2026-11-26T00:24:00Z")), listingExchangeName).toBe(true);
      expect(venueSessionNow(listingExchangeName, at("2026-11-27T21:59:59Z"))?.phase).toBe("after-hours");
      expect(venueSessionNow(listingExchangeName, at("2026-11-27T22:00:00Z"))?.phase).toBe("closed");
      expect(venueSessionNow(listingExchangeName, at("2026-11-26T00:24:00Z"))?.phase).toBe("after-hours");
      // A feed that stopped after 17:00 has missed nothing; one that stopped at 16:30 has.
      expect(couldQuoteHavePrintedSince({ ...cohr, dataSource: "live" }, at("2026-11-27T22:30:00Z"), evening)).toBe(false);
      expect(couldQuoteHavePrintedSince({ ...cohr, dataSource: "live" }, at("2026-11-27T21:30:00Z"), evening)).toBe(true);
    }
    // Where no tape documents a shortened late session, it is expected to run to 20:00 as before: Nasdaq listings on
    // Christmas Eve 2026 (no UTP notice) and NYSE listings on 28 Nov 2025 (before CTA's abbreviated-day schedule).
    // CTA's schedule does cover the NYSE listing on Christmas Eve 2026.
    for (const [listingExchangeName, day, shortened] of [["NASDAQ", "2026-12-24", false], ["NYSE", "2025-11-28", false], ["NYSE", "2026-12-24", true]] as const) {
      const late = quote({ symbol: "LATE", currency: "USD", listingExchangeName, exchangeName: listingExchangeName, price: 101,
        regularClose: 100, lastTradePrice: 101, lastTradeTime: at(`${day}T21:59:00Z`), lastUpdated: at(`${day}T21:59:00Z`), marketState: "POSTPOST",
        regularCloseSessionDate: day, changeSessionDate: day, stale: false });
      const label = `${listingExchangeName} ${day}`;
      expect(isQuoteStaleForCurrentSession(late, at(`${day}T23:00:00Z`)), label).toBe(!shortened);
      expect(venueSessionNow(listingExchangeName, at(`${day}T22:30:00Z`))?.phase, label).toBe(shortened ? "closed" : "after-hours");
      expect(couldQuoteHavePrintedSince({ ...late, dataSource: "live" }, at(`${day}T22:30:00Z`), at(`${day}T23:00:00Z`)), label).toBe(!shortened);
    }
  });

  // Held at 19:24 New York on Fri 2026-11-27, after the 17:00 late close: a quote whose last print is that morning's
  // 08:00 pre-market trade has nothing from the cash or late session since, though its date is the day's. That holds
  // until the next session opens, across midnight and the weekend.
  test("after the late close a print from the morning's pre-market is no price for the day until the next session; the cash and late sessions' prints are", () => {
    const at = (stamp: string) => Date.parse(stamp);
    const evening = at("2026-11-28T00:24:00Z");
    for (const listingExchangeName of ["NYSE", "NASDAQ"]) {
      const held = (printed: string, fields: Partial<Quote> = {}) => quote({ symbol: "COHR", currency: "USD", listingExchangeName,
        exchangeName: listingExchangeName, price: 205, lastUpdated: at(printed), marketState: "POSTPOST", stale: false, ...fields });
      const stale = (printed: string, fields: Partial<Quote> = {}, now = evening) => isQuoteStaleForCurrentSession(held(printed, fields), now);
      expect(stale("2026-11-27T13:00:00Z", { preMarketPrice: 205, regularClose: 196.18, regularCloseSessionDate: "2026-11-25" }), listingExchangeName).toBe(true);
      // The cash session's last print (12:59, no late trade), its open, and a late print (16:59) are the day's price.
      expect(stale("2026-11-27T17:59:00Z", { regularClose: 223.79, regularCloseSessionDate: "2026-11-27" }), listingExchangeName).toBe(false);
      expect(stale("2026-11-27T14:30:00Z", { regularClose: 223.79, regularCloseSessionDate: "2026-11-27" }), listingExchangeName).toBe(false);
      expect(stale("2026-11-27T21:59:58Z", { regularClose: 223.79, regularCloseSessionDate: "2026-11-27", postMarketPrice: 225.25 }), listingExchangeName).toBe(false);
      // That morning the same print is the pre-market's price.
      expect(stale("2026-11-27T13:00:00Z", { marketState: "PRE", preMarketPrice: 205 }, at("2026-11-27T14:00:00Z")), listingExchangeName).toBe(false);
      // A full day, after its 20:00 late close (Wed 25 Nov, 20:30): its 08:00 print is no price either, its 15:59 close is.
      expect(stale("2026-11-25T13:00:00Z", {}, at("2026-11-26T01:30:00Z")), listingExchangeName).toBe(true);
      expect(stale("2026-11-25T20:59:00Z", { regularClose: 196.18, regularCloseSessionDate: "2026-11-25" }, at("2026-11-26T01:30:00Z")), listingExchangeName).toBe(false);
      // No session opens again until Monday: past midnight (Sat 00:01), over the weekend and before Monday's pre-market
      // (03:00), labelled as the evening left it or as closed, Friday's 08:00 print stays no price and its cash and late
      // prints stay the price.
      for (const now of ["2026-11-28T05:01:00Z", "2026-11-29T17:00:00Z", "2026-11-30T08:00:00Z"]) {
        for (const marketState of ["POSTPOST", "CLOSED"] as const) {
          const label = `${listingExchangeName} ${now} ${marketState}`;
          expect(stale("2026-11-27T13:00:00Z", { marketState, preMarketPrice: 205, regularClose: 196.18, regularCloseSessionDate: "2026-11-25" }, at(now)), label).toBe(true);
          expect(stale("2026-11-27T17:59:00Z", { marketState, regularClose: 223.79, regularCloseSessionDate: "2026-11-27" }, at(now)), label).toBe(false);
          expect(stale("2026-11-27T14:30:00Z", { marketState, regularClose: 223.79, regularCloseSessionDate: "2026-11-27" }, at(now)), label).toBe(false);
          expect(stale("2026-11-27T21:59:58Z", { marketState, regularClose: 223.79, regularCloseSessionDate: "2026-11-27", postMarketPrice: 225.25 }, at(now)), label).toBe(false);
        }
      }
      // Monday's pre-market (07:00): Friday's close is its price before a trade, Monday's own pre-market print is, and
      // Friday's pre-market print is not.
      const monday = at("2026-11-30T12:00:00Z");
      expect(stale("2026-11-27T17:59:00Z", { marketState: "PRE", regularClose: 223.79, regularCloseSessionDate: "2026-11-27" }, monday), listingExchangeName).toBe(false);
      expect(stale("2026-11-30T11:30:00Z", { marketState: "PRE", preMarketPrice: 226, regularClose: 223.79, regularCloseSessionDate: "2026-11-27" }, monday), listingExchangeName).toBe(false);
      expect(stale("2026-11-27T13:00:00Z", { marketState: "PRE", preMarketPrice: 205 }, monday), listingExchangeName).toBe(true);
      // Thanksgiving (Thu 26 Nov, 12:00) opens no session: Wednesday's 08:00 print is still no price, its close still is.
      expect(stale("2026-11-25T13:00:00Z", { marketState: "CLOSED" }, at("2026-11-26T17:00:00Z")), listingExchangeName).toBe(true);
      expect(stale("2026-11-25T20:59:00Z", { marketState: "CLOSED", regularClose: 196.18, regularCloseSessionDate: "2026-11-25" }, at("2026-11-26T17:00:00Z")), listingExchangeName).toBe(false);
    }
  });

  test("recorded NasdaqGM alias preserves active-session and old-date guards", () => {
    const active = Date.parse("2026-09-11T22:00:00Z");
    for (const listingExchangeName of ["NGM", "NasdaqGM", "NASDAQGM"]) {
      const input = quote({ listingExchangeName, exchangeName: "NGM", currency: "USD", marketState: "POST", lastUpdated: active - 1_000 });
      expect(isQuoteStaleForCurrentSession(input, active)).toBe(true);
      expect(isQuoteStaleForCurrentSession(input, Date.parse("2026-09-12T03:00:00Z"))).toBe(false);
      expect(isQuoteStaleForCurrentSession(input, Date.parse("2026-09-14T14:00:00Z"))).toBe(true);
    }
  });

  test("retained or unknown provider states cannot establish a price for the current extended session", () => {
    const postNow = Date.parse("2026-09-14T22:00:00Z");
    const retained = quote({ currency: "USD", listingExchangeName: "NASDAQ", marketState: "PRE", lastUpdated: Date.parse("2026-09-14T09:00:00Z") });
    expect(isQuoteStaleForCurrentSession(retained, postNow)).toBe(true);
    expect(isQuoteStaleForCurrentSession({ ...retained, preMarketPrice: 168 }, postNow)).toBe(true);
    expect(isQuoteStaleForCurrentSession({ ...retained, marketState: "POST", preMarketPrice: 168 }, postNow)).toBe(true);
    expect(isQuoteStaleForCurrentSession({ ...retained, marketState: "POST", postMarketPrice: 168, lastUpdated: postNow }, postNow)).toBe(false);
    for (const marketState of ["REGULAR", "POSTPOST", "CLOSED", undefined] as const) {
      expect(isQuoteStaleForCurrentSession({ ...retained, marketState, postMarketPrice: 168 }, postNow)).toBe(true);
    }
    const preNow = Date.parse("2026-09-14T09:00:00Z");
    expect(isQuoteStaleForCurrentSession({ ...retained, marketState: "POST", postMarketPrice: 168 }, preNow)).toBe(true);
    expect(isQuoteStaleForCurrentSession({ ...retained, postMarketPrice: 168 }, preNow)).toBe(true);
    expect(isQuoteStaleForCurrentSession({ ...retained, preMarketPrice: 168 }, preNow)).toBe(false);
    expect(isQuoteStaleForCurrentSession({ ...retained, marketState: undefined, preMarketPrice: 168 }, preNow)).toBe(true);
    // After the late close an unknown state is not stale by itself: the day's cash print stands, its 05:00 pre-market one does not.
    expect(isQuoteStaleForCurrentSession({ ...retained, marketState: undefined, lastUpdated: Date.parse("2026-09-14T19:00:00Z") }, Date.parse("2026-09-15T03:00:00Z"))).toBe(false);
    expect(isQuoteStaleForCurrentSession({ ...retained, marketState: undefined }, Date.parse("2026-09-15T03:00:00Z"))).toBe(true);
  });

  test("overnight labels cannot bypass explicit stale or the existing prior-session date check", () => {
    const input = quote({ listingExchangeName: "ARCA", currency: "USD", marketState: "POSTPOST", lastUpdated: Date.parse("2026-09-11T23:59:52Z") });
    expect(isQuoteStaleForCurrentSession(input, Date.parse("2026-09-12T03:00:00Z"))).toBe(false);
    expect(isQuoteStaleForCurrentSession(input, Date.parse("2026-09-14T14:00:00Z"))).toBe(true);
    expect(isQuoteStaleForCurrentSession(input, Date.parse("2026-09-15T02:00:00Z"))).toBe(true);
    expect(isQuoteStaleForCurrentSession(input, Date.parse("2026-09-14T07:59:59Z"))).toBe(false);
    expect(isQuoteStaleForCurrentSession({ ...input, stale: true }, Date.parse("2026-09-12T03:00:00Z"))).toBe(true);
    expect(isQuoteStaleForCurrentSession({ ...input, marketState: "REGULAR", lastUpdated: Date.parse("2026-09-14T14:00:00Z") }, Date.parse("2026-09-14T14:01:00Z"))).toBe(false);
  });

  test("treats multi-business-day-old non-US closed quotes as stale", () => {
    expect(
      isQuoteStaleForCurrentSession(
        quote({}),
        Date.parse("2026-05-13T21:00:00Z"),
      ),
    ).toBe(true);
  });

  test("treats stale Paris and Toronto quotes as refreshable", () => {
    const now = Date.parse("2026-05-13T21:00:00Z");

    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "ALRIB",
          currency: "EUR",
          lastUpdated: Date.parse("2026-05-08T15:30:00Z"),
          listingExchangeName: "PAR",
          exchangeName: "PAR",
        }),
        now,
      ),
    ).toBe(true);

    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "HPS-A.TO",
          currency: "CAD",
          lastUpdated: Date.parse("2026-05-08T20:00:00Z"),
          listingExchangeName: "TOR",
          exchangeName: "TOR",
        }),
        now,
      ),
    ).toBe(true);
  });

  test("treats same-day crypto quotes older than two hours as stale", () => {
    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "BTC-USD",
          currency: "USD",
          lastUpdated: Date.parse("2026-05-13T12:00:00Z"),
          listingExchangeName: "CCC",
          exchangeName: "CCC",
          marketState: "REGULAR",
        }),
        Date.parse("2026-05-13T21:00:00Z"),
      ),
    ).toBe(true);
  });

  test("treats old crypto quotes as stale on the 24/7 venue", () => {
    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "BTC-USD",
          currency: "USD",
          lastUpdated: Date.parse("2026-05-09T15:29:00Z"),
          listingExchangeName: "CCC",
          exchangeName: "CCC",
          marketState: "REGULAR",
        }),
        Date.parse("2026-05-13T21:00:00Z"),
      ),
    ).toBe(true);
  });

  test("allows the previous local business day before the market reopens", () => {
    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "1211",
          currency: "HKD",
          lastUpdated: Date.parse("2026-05-13T08:00:00Z"),
          listingExchangeName: "SEHK",
          exchangeName: "SEHK",
        }),
        Date.parse("2026-05-13T21:00:00Z"),
      ),
    ).toBe(false);
  });

  test("rejects previous-day weekday quotes that are older than a normal overnight close", () => {
    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "285A.T",
          currency: "JPY",
          lastUpdated: Date.parse("2026-05-12T21:00:00Z"),
          listingExchangeName: "JPX",
          exchangeName: "JPX",
        }),
        Date.parse("2026-05-13T21:00:00Z"),
      ),
    ).toBe(true);

    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "285A.T",
          currency: "JPY",
          lastUpdated: Date.parse("2026-05-13T06:24:00Z"),
          listingExchangeName: "JPX",
          exchangeName: "JPX",
        }),
        Date.parse("2026-05-13T21:00:00Z"),
      ),
    ).toBe(false);
  });

  test("keeps Thursday's TWSE close current through the typhoon closure on Friday 23 Oct 2026 and Monday's holiday", () => {
    const close = quote({ symbol: "2330", lastUpdated: Date.parse("2026-10-22T05:30:09Z") });
    // 02:20 UTC is mid-session on a trading day; TWSE did not trade.
    for (const time of ["2026-10-23T02:20:00Z", "2026-10-23T14:30:00Z", "2026-10-26T03:00:00Z"]) {
      expect(isQuoteStaleForCurrentSession(close, Date.parse(time)), time).toBe(false);
    }
    expect(isQuoteStaleForCurrentSession({ ...close, marketState: "REGULAR" }, Date.parse("2026-10-27T03:00:00Z"))).toBe(true);
  });

  test("keeps the last close current through the closures around New Year and Lunar New Year 2027, until a session is missed", () => {
    // Mainland: 31 Dec 2026 trades, 1 Jan is shut, 4 Jan trades; 4 Feb trades, 5 to 12 Feb are shut, 15 Feb
    // trades. TWSE: 1 Feb trades, 2 to 10 Feb are shut (2 and 3 Feb clear but do not trade), 11 Feb trades.
    const mainland = [
      { last: "2026-12-31T07:00:00Z", current: ["2027-01-01T02:00:00Z", "2027-01-04T01:00:00Z"], missed: "2027-01-05T02:00:00Z" },
      { last: "2027-02-04T07:00:00Z", current: ["2027-02-05T02:00:00Z", "2027-02-12T02:00:00Z", "2027-02-15T01:00:00Z"], missed: "2027-02-16T02:00:00Z" },
    ];
    const cases = [
      ...["SSE", "SZSE"].flatMap((venue) => mainland.map((days) => ({ venue, ...days }))),
      { venue: "TWSE", last: "2027-02-01T05:30:00Z", current: ["2027-02-02T02:00:00Z", "2027-02-10T02:00:00Z"], missed: "2027-02-12T02:00:00Z" },
    ];
    for (const { venue, last, current, missed } of cases) {
      const close = quote({ listingExchangeName: venue, exchangeName: venue, lastUpdated: Date.parse(last) });
      for (const time of current) {
        // Also under a label the source left on an open market.
        for (const marketState of ["CLOSED", "REGULAR"] as const) {
          expect(isQuoteStaleForCurrentSession({ ...close, marketState }, Date.parse(time)), `${venue} ${time}`).toBe(false);
        }
      }
      expect(isQuoteStaleForCurrentSession(close, Date.parse(missed)), `${venue} ${missed}`).toBe(true);
    }
  });

  test("a stale quote in an open session with nothing printed in it says since when, in the ticket's age wording", () => {
    // Thursday 8 Oct 2026, 11:00 in Taipei: Wednesday's close is all the feed has.
    const quiet = quote({ symbol: "2330", marketState: "REGULAR", lastUpdated: Date.parse("2026-10-07T05:30:09Z") });
    const now = Date.parse("2026-10-08T03:00:00Z");
    expect(noPrintsTodayText(quiet, now)).toBe("no prints today since Wed 7 Oct 05:30 UTC (21h 29m old)");
    // A feed that stopped mid-morning printed today: it is only stale.
    expect(noPrintsTodayText({ ...quiet, lastUpdated: Date.parse("2026-10-08T02:00:00Z") }, now)).toBeNull();
    // After the close, and on the typhoon day the calendar lists, the last close is the price.
    expect(noPrintsTodayText(quiet, Date.parse("2026-10-08T07:00:00Z"))).toBeNull();
    expect(noPrintsTodayText({ ...quiet, lastUpdated: Date.parse("2026-10-22T05:30:09Z") }, Date.parse("2026-10-23T02:20:00Z"))).toBeNull();
  });

  test("allows Friday closes before Monday reopen", () => {
    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "285A.T",
          currency: "JPY",
          lastUpdated: Date.parse("2026-05-08T06:24:00Z"),
          listingExchangeName: "JPX",
          exchangeName: "JPX",
        }),
        Date.parse("2026-05-10T21:00:00Z"),
      ),
    ).toBe(false);
  });

  test("allows prior-day regular-session quotes before the local exchange reopens", () => {
    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "NEO.TO",
          currency: "CAD",
          lastUpdated: Date.parse("2026-07-06T20:00:00Z"),
          listingExchangeName: "TOR",
          exchangeName: "TOR",
          marketState: "REGULAR",
        }),
        Date.parse("2026-07-07T12:10:00Z"),
      ),
    ).toBe(false);
  });

  test("allows non-US premarket labels without active-session prices", () => {
    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "NEO.TO",
          currency: "CAD",
          lastUpdated: Date.parse("2026-07-07T12:10:00Z"),
          listingExchangeName: "TOR",
          exchangeName: "TOR",
          marketState: "PRE",
        }),
        Date.parse("2026-07-07T12:10:30Z"),
      ),
    ).toBe(false);
  });

  test("rejects US premarket labels without active-session prices", () => {
    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "ALAB",
          currency: "USD",
          lastUpdated: Date.parse("2026-07-07T12:10:00Z"),
          listingExchangeName: "NASDAQ",
          exchangeName: "NASDAQ",
          marketState: "PRE",
        }),
        Date.parse("2026-07-07T12:10:30Z"),
      ),
    ).toBe(true);
  });

  test("treats prior-date regular-session quotes as stale after the local exchange reopens", () => {
    expect(
      isQuoteStaleForCurrentSession(
        quote({
          symbol: "HY9H",
          currency: "EUR",
          lastUpdated: Date.parse("2026-04-07T19:55:00Z"),
          listingExchangeName: "FWB2",
          exchangeName: "FWB2",
          marketState: "REGULAR",
        }),
        Date.parse("2026-04-08T10:49:00Z"),
      ),
    ).toBe(true);
  });
});

test("a venue open by its calendar before its delayed feed's first print reads open, its last price the previous close, until that print is due", () => {
  // Vodafone at 08:09 London on Fri 6 Nov: the feed, 15 minutes behind, still carries Thursday's close and says CLOSED.
  const vod = quote({ symbol: "VOD", currency: "GBP", listingExchangeName: "LSE", exchangeName: "LSE", price: 1.194,
    lastUpdated: Date.parse("2026-11-05T16:35:00Z"), marketState: "CLOSED" });
  const at = Date.parse("2026-11-06T08:09:00Z");
  expect(awaitingFirstDelayedPrint(vod, at)).toEqual({ open: Date.parse("2026-11-06T08:00:00Z"), expected: Date.parse("2026-11-06T08:15:00Z") });
  expect(quoteSessionLabel(vod, at)).toBe("OPEN");
  // Before the open, once the first print is long overdue, and once it has printed, the feed's own state stands.
  expect(awaitingFirstDelayedPrint(vod, Date.parse("2026-11-06T07:55:00Z"))).toBeNull();
  expect(awaitingFirstDelayedPrint(vod, Date.parse("2026-11-06T09:00:00Z"))).toBeNull();
  expect(awaitingFirstDelayedPrint({ ...vod, lastUpdated: Date.parse("2026-11-06T08:01:00Z") }, at)).toBeNull();
});

test("the delayed NSE open excuses the previous close for display, not for quote resolution", () => {
  const nifty = quote({ symbol: "^NSEI", currency: "INR", listingExchangeName: "NSE", exchangeName: "NSE",
    lastUpdated: Date.parse("2026-12-03T10:00:00Z"), marketState: "REGULAR" });
  const waiting = Date.parse("2026-12-04T03:55:00Z");
  const overdue = Date.parse("2026-12-04T04:25:00Z");
  expect(isQuoteStaleForCurrentSession(nifty, waiting)).toBe(true);
  expect(isQuoteStaleForDisplay(nifty, waiting)).toBe(false);
  expect(isQuoteStaleForDisplay({ ...nifty, stale: true }, waiting)).toBe(false);
  expect(isQuoteStaleForDisplay(nifty, overdue)).toBe(true);
  expect(isQuoteStaleForDisplay({ ...nifty, marketState: "CLOSED" }, overdue)).toBe(true);
  expect(isQuoteStaleForDisplay({ ...nifty, lastUpdated: Date.parse("2026-12-04T03:46:00Z") }, overdue)).toBe(false);
  expect(isQuoteStaleForDisplay({ ...nifty, dataSource: "live" }, waiting)).toBe(true);
  expect(isQuoteStaleForDisplay({ ...nifty, lastUpdated: Date.parse("2026-12-02T10:00:00Z") }, waiting)).toBe(true);
  expect(isQuoteStaleForDisplay(quoteServedFromSavedCopy(nifty, nifty.lastUpdated), waiting)).toBe(true);
});

test("delayed pre-lunch prints wait through the midday break and afternoon reopen lag before turning stale", () => {
  // Mon 7 Dec 2026: Tokyo (JPX) breaks 11:30-12:30 JST (02:30-03:30Z), lag 15m + 5m grace -> due by 12:50 JST (03:50Z).
  const tokyoMorning = Date.parse("2026-12-07T02:30:00Z"); // 11:30 JST
  const tokyoLunch = Date.parse("2026-12-07T03:00:00Z"); // 12:00 JST
  const tokyoReopen = Date.parse("2026-12-07T03:34:00Z"); // 12:34 JST
  const tokyoOverdue = Date.parse("2026-12-07T04:10:00Z"); // 13:10 JST
  const tokyoAfterClose = Date.parse("2026-12-07T06:35:00Z"); // 15:35 JST
  for (const tokyo of [
    quote({ symbol: "^N225", currency: "JPY", listingExchangeName: "OSAKA", exchangeName: "OSAKA",
      lastUpdated: tokyoMorning, marketState: "REGULAR" }),
    quote({ symbol: "7203.T", currency: "JPY", listingExchangeName: "JPX", exchangeName: "JPX",
      lastUpdated: tokyoMorning, marketState: "CLOSED" }),
  ]) {
    // During the lunch break: not stale (even if flagged), session reads LUNCH, not awaiting reopen yet.
    expect(isQuoteStaleForDisplay(tokyo, tokyoLunch), tokyo.symbol).toBe(false);
    expect(isQuoteStaleForDisplay({ ...tokyo, stale: true }, tokyoLunch), tokyo.symbol).toBe(false);
    expect(awaitingFirstDelayedPrint(tokyo, tokyoLunch), tokyo.symbol).toBeNull();
    expect(quoteSessionLabel(tokyo, tokyoLunch), tokyo.symbol).toBe("LUNCH");
    expect(quoteDotMarketState(tokyo, tokyoLunch), tokyo.symbol).toBe("LUNCH");

    // 12:34 JST (4m after reopen): waiting for the first delayed afternoon print, not stale, session reads OPEN.
    expect(isQuoteStaleForDisplay(tokyo, tokyoReopen), tokyo.symbol).toBe(false);
    expect(isQuoteStaleForDisplay({ ...tokyo, stale: true }, tokyoReopen), tokyo.symbol).toBe(false);
    expect(awaitingFirstDelayedPrint(tokyo, tokyoReopen), tokyo.symbol).toEqual({
      open: Date.parse("2026-12-07T03:30:00Z"),
      expected: Date.parse("2026-12-07T03:45:00Z"),
      afterBreak: true,
    });
    expect(quoteSessionLabel(tokyo, tokyoReopen), tokyo.symbol).toBe("OPEN");

    // 13:10 JST: past lag + grace with the 11:30 print -> stale; a post-lunch print clears it.
    expect(isQuoteStaleForDisplay(tokyo, tokyoOverdue), tokyo.symbol).toBe(true);
    expect(isQuoteStaleForDisplay({ ...tokyo, stale: true }, tokyoOverdue), tokyo.symbol).toBe(true);
    expect(awaitingFirstDelayedPrint(tokyo, tokyoOverdue), tokyo.symbol).toBeNull();
    expect(isQuoteStaleForDisplay({ ...tokyo, lastUpdated: Date.parse("2026-12-07T03:35:00Z") }, tokyoOverdue), tokyo.symbol).toBe(false);

    // Guards: live feed, offline saved copy, and prior-session print stay stale; post-close thin print is not forced stale.
    expect(isQuoteStaleForDisplay({ ...tokyo, dataSource: "live", stale: true }, tokyoReopen), tokyo.symbol).toBe(true);
    expect(isQuoteStaleForDisplay(quoteServedFromSavedCopy({ ...tokyo, stale: true }, tokyoMorning), tokyoReopen), tokyo.symbol).toBe(true);
    expect(isQuoteStaleForDisplay({ ...tokyo, lastUpdated: Date.parse("2026-12-04T06:30:00Z") }, tokyoReopen), tokyo.symbol).toBe(true);
    expect(isQuoteStaleForDisplay({ ...tokyo, marketState: "CLOSED" }, tokyoAfterClose), tokyo.symbol).toBe(false);
  }

  // Hong Kong (HKEX / HKSE): break 12:00-13:00 HKT (04:00-05:00Z), lag 15m + 5m grace -> due by 13:20 HKT (05:20Z).
  const hsi = quote({ symbol: "^HSI", currency: "HKD", listingExchangeName: "HKSE", exchangeName: "HKSE",
    lastUpdated: Date.parse("2026-12-07T04:00:00Z"), marketState: "REGULAR", stale: true });
  expect(isQuoteStaleForDisplay(hsi, Date.parse("2026-12-07T04:15:00Z"))).toBe(false);
  expect(quoteSessionLabel(hsi, Date.parse("2026-12-07T04:15:00Z"))).toBe("LUNCH");
  expect(isQuoteStaleForDisplay(hsi, Date.parse("2026-12-07T05:05:00Z"))).toBe(false);
  expect(quoteSessionLabel(hsi, Date.parse("2026-12-07T05:05:00Z"))).toBe("OPEN");
  expect(isQuoteStaleForDisplay(hsi, Date.parse("2026-12-07T05:25:00Z"))).toBe(true);
  // Half-day (Christmas Eve closes 12:10 HKT) has no lunch break.
  expect(quoteSessionLabel({ ...hsi, marketState: "CLOSED", lastUpdated: Date.parse("2026-12-24T04:08:00Z"), stale: false },
    Date.parse("2026-12-24T04:15:00Z"))).toBe("CLOSED");

  // Shanghai (SSE / SHH): break 11:30-13:00 CST (03:30-05:00Z), lag 15m + 5m grace -> due by 13:20 CST (05:20Z).
  const shcomp = quote({ symbol: "000001.SS", currency: "CNY", listingExchangeName: "SHH", exchangeName: "SHH",
    lastUpdated: Date.parse("2026-12-07T03:30:00Z"), marketState: "REGULAR", stale: true });
  // 11:34 Shanghai time: inside the break, not stale, and status is LUNCH rather than OPEN.
  expect(isQuoteStaleForDisplay(shcomp, Date.parse("2026-12-07T03:34:00Z"))).toBe(false);
  expect(quoteSessionLabel(shcomp, Date.parse("2026-12-07T03:34:00Z"))).toBe("LUNCH");
  expect(quoteDotMarketState(shcomp, Date.parse("2026-12-07T03:34:00Z"))).toBe("LUNCH");
  expect(isQuoteStaleForDisplay(shcomp, Date.parse("2026-12-07T05:05:00Z"))).toBe(false);
  expect(quoteSessionLabel(shcomp, Date.parse("2026-12-07T05:05:00Z"))).toBe("OPEN");
  expect(isQuoteStaleForDisplay(shcomp, Date.parse("2026-12-07T05:25:00Z"))).toBe(true);
  // Published holiday (Oct 1 National Day) is CLOSED, never LUNCH.
  expect(quoteSessionLabel({ ...shcomp, marketState: "CLOSED", lastUpdated: Date.parse("2026-09-30T07:04:00Z"), stale: false },
    Date.parse("2026-10-01T04:00:00Z"))).toBe("CLOSED");

  // Singapore (SGX, 20m lag) and Bursa Malaysia (midday break without listed open/close hours).
  const sti = quote({ symbol: "^STI", currency: "SGD", listingExchangeName: "SGX", exchangeName: "SGX",
    lastUpdated: Date.parse("2026-12-07T04:00:00Z"), marketState: "REGULAR", stale: true });
  expect(isQuoteStaleForDisplay(sti, Date.parse("2026-12-07T05:22:00Z"))).toBe(false);
  expect(isQuoteStaleForDisplay(sti, Date.parse("2026-12-07T05:30:00Z"))).toBe(true);
  const maybank = quote({ symbol: "1155.KL", currency: "MYR", listingExchangeName: "BURSAMY", exchangeName: "BURSAMY",
    lastUpdated: Date.parse("2026-12-07T04:29:00Z"), marketState: "REGULAR", stale: true });
  expect(isQuoteStaleForDisplay(maybank, Date.parse("2026-12-07T05:00:00Z"))).toBe(false);
  expect(isQuoteStaleForDisplay(maybank, Date.parse("2026-12-07T06:35:00Z"))).toBe(false);
  expect(isQuoteStaleForDisplay(maybank, Date.parse("2026-12-07T07:10:00Z"))).toBe(true);
});

test("a delayed quote states its venue's own lag: CME Group futures ten minutes, ICE Futures U.S. twenty, stocks fifteen", () => {
  const cloud = (venue: string) => quote({ providerId: "gloomberb-cloud", listingExchangeName: venue, exchangeName: venue });
  expect(["CBOT", "CME", "NY MERCANTILE", "COMEX"].map((venue) => quoteFeedDelayMinutes(cloud(venue)))).toEqual([10, 10, 10, 10]);
  expect(quoteFeedDelayMinutes(cloud("NYBOT"))).toBe(20);
  // Cotton trades on ICE Futures U.S. and arrives twenty minutes late, though its quote names NYMEX; crude there is ten.
  expect(["CT=F", "CTZ26", "CL=F"].map((symbol) => quoteFeedDelayMinutes({ ...cloud("NY MERCANTILE"), symbol }))).toEqual([20, 20, 10]);
  expect(quoteFeedDelayMinutes(cloud("NYSE"))).toBe(15);
  expect(quoteFeedDelayMinutes({ ...cloud("CBOT"), dataSource: "live" })).toBeNull();
});

describe("whether a quote's market could have printed while its stream was down", () => {
  // Wed 11 Nov 2026: the quote stream dropped at 07:15 UTC, signed out on the delayed feed.
  const nvda = quote({ symbol: "NVDA", currency: "USD", price: 170.48, listingExchangeName: "NASDAQ", exchangeName: "NASDAQ",
    marketState: "PREPRE", lastUpdated: Date.parse("2026-11-11T00:59:59Z") });
  const spx = quote({ symbol: "^GSPC", currency: "USD", price: 7520.93, listingExchangeName: "SNP", exchangeName: "SNP",
    instrumentType: "INDEX", lastUpdated: Date.parse("2026-11-10T22:00:31Z"), indexSession: {
      timeZone: "America/New_York",
      current: { start: Date.parse("2026-11-11T14:30:00Z"), end: Date.parse("2026-11-11T21:00:00Z") },
      regular: [{ start: Date.parse("2026-11-10T14:30:00Z"), end: Date.parse("2026-11-10T21:00:00Z") }],
    } });
  const ftse = quote({ symbol: "^FTSE", currency: "GBP", listingExchangeName: "FTSE INDEX", exchangeName: "FTSE INDEX",
    instrumentType: "INDEX", marketState: "PRE", lastUpdated: Date.parse("2026-11-10T16:35:30Z") });
  const hsi = quote({ symbol: "^HSI", currency: "HKD", listingExchangeName: "HKSE", exchangeName: "HKSE",
    instrumentType: "INDEX", marketState: "REGULAR", lastUpdated: Date.parse("2026-11-11T07:00:00Z") });
  const down = Date.parse("2026-11-11T07:15:00Z");

  test("US closed overnight, Europe before its open: nothing could print, so the last price is current", () => {
    const at = Date.parse("2026-11-11T07:16:00Z");
    expect(couldQuoteHavePrintedSince(nvda, down, at)).toBe(false);
    expect(couldQuoteHavePrintedSince(spx, down, at)).toBe(false);
    expect(couldQuoteHavePrintedSince(ftse, down, at)).toBe(false);
    // Hong Kong trades until 08:10 UTC, and a coin never stops.
    expect(couldQuoteHavePrintedSince(hsi, down, at)).toBe(true);
    expect(couldQuoteHavePrintedSince(quote({ symbol: "BTC-USD", listingExchangeName: "CCC", exchangeName: "CCC" }), down, at)).toBe(true);
  });

  test("the US pre-market counts once the delayed feed has reached it, the regular session and a close the outage spanned too", () => {
    // 04:05 New York: the feed, 15 minutes behind, has not reached 04:00 yet.
    expect(couldQuoteHavePrintedSince(nvda, Date.parse("2026-11-11T09:00:00Z"), Date.parse("2026-11-11T09:05:00Z"))).toBe(false);
    expect(couldQuoteHavePrintedSince(nvda, Date.parse("2026-11-11T09:00:00Z"), Date.parse("2026-11-11T09:20:00Z"))).toBe(true);
    // The index has no pre-market: it trades from its own open.
    expect(couldQuoteHavePrintedSince(spx, Date.parse("2026-11-11T09:00:00Z"), Date.parse("2026-11-11T14:40:00Z"))).toBe(false);
    expect(couldQuoteHavePrintedSince(spx, Date.parse("2026-11-11T09:00:00Z"), Date.parse("2026-11-11T15:00:00Z"))).toBe(true);
    // Down from 15:50 New York to after the close: the session's last minutes were missed.
    expect(couldQuoteHavePrintedSince(spx, Date.parse("2026-11-10T20:50:00Z"), Date.parse("2026-11-10T23:00:00Z"))).toBe(true);
    expect(couldQuoteHavePrintedSince(ftse, Date.parse("2026-11-11T08:00:00Z"), Date.parse("2026-11-11T08:20:00Z"))).toBe(true);
  });
});

// `quote ^VIX` on Sat 28 Nov 2026: 23.81 at 18:15 UTC was Cboe's 12:15 Chicago early close, but the source kept Friday's
// session to its full-day 15:15 end, and listed Thanksgiving too, so the service served Friday's close stale.
describe("an index's verified close", () => {
  const window = (day: string, start = "08:00", end = "21:15") => ({ start: Date.parse(`${day}T${start}:00Z`), end: Date.parse(`${day}T${end}:00Z`) });
  const friday = window("2026-11-27");
  const vix = (overrides: Partial<Quote> = {}, closed: { fetchedAt?: string; asOf?: number } | null = {}) => {
    const lastUpdated = overrides.lastUpdated ?? Date.parse("2026-11-27T18:15:00Z");
    return quote({
      symbol: "^VIX", price: 23.81, currency: "USD", change: -4.48, changePercent: -15.84, previousClose: 28.29, changeSessionDate: "2026-11-27",
      listingExchangeName: "CBOE INDICES", exchangeName: "CBOE INDICES", instrumentType: "INDEX", marketState: "CLOSED", sessionConfidence: "explicit",
      stale: true, lastUpdated,
      indexSession: {
        timeZone: "America/Chicago", current: friday,
        regular: ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26"].map((day) => window(day)).concat(friday),
        ...closed ? { closedQuote: { fetchedAt: Date.parse(closed.fetchedAt ?? "2026-11-28T19:17:00Z"), asOf: closed.asOf ?? lastUpdated } } : {},
      } as Quote["indexSession"],
      ...overrides,
    });
  };
  const saturday = Date.parse("2026-11-28T19:17:15Z");
  const verified = (value: Quote, now = saturday) => withVerifiedIndexClose(value, now).stale !== true;

  test("the close of the latest session its calendar required, at the index's own close, confirmed CLOSED, is not stale", () => {
    const close = withVerifiedIndexClose(vix(), saturday);
    expect(close.stale).toBeUndefined();
    expect(isQuoteStaleForCurrentSession(close, saturday)).toBe(false);
    // Its move, previous close and session are as served: from Wednesday, Thanksgiving closed.
    expect([close.price, close.previousClose, close.changeSessionDate]).toEqual([23.81, 28.29, "2026-11-27"]);
    // A report reads Friday's sessions to that close, so the print is the close, not a feed that stopped early.
    const sessions = indexSessionToVerifiedClose(close, saturday)!;
    expect([sessions.current.end, sessions.regular.at(-1)!.end]).toEqual([Date.parse("2026-11-27T18:15:00Z"), Date.parse("2026-11-27T18:15:00Z")]);
    expect(sessions.regular[0]).toEqual(window("2026-11-26"));
    expect(indexSessionToVerifiedClose(vix({ lastUpdated: Date.parse("2026-11-27T18:05:00Z") }), saturday)!.current).toEqual(friday);
    // A full session's close is 15:15 Chicago, 15 minutes past the bell.
    const wednesday = vix({ lastUpdated: Date.parse("2026-11-25T21:15:00Z"), changeSessionDate: "2026-11-25" }, { fetchedAt: "2026-11-25T23:00:00Z" });
    expect(verified({ ...wednesday, indexSession: { ...wednesday.indexSession!, current: window("2026-11-25"), regular: [window("2026-11-24"), window("2026-11-25")] } },
      Date.parse("2026-11-25T23:05:00Z"))).toBe(true);
  });

  test("a full-day boundary on a short day cannot verify a stale close", () => {
    for (const time of ["21:00", "21:15"]) {
      expect(verified(vix({ lastUpdated: Date.parse(`2026-11-27T${time}:00Z`) }))).toBe(false);
    }
    const dow = (time: string) => vix({
      symbol: "^DJI", listingExchangeName: "DJI", exchangeName: "DJI",
      lastUpdated: Date.parse(`2026-11-27T${time}Z`),
    });
    expect(verified(dow("21:00:00"))).toBe(false);
    expect(verified(dow("18:50:51"))).toBe(true);
  });

  test("a print before the index's close, an unconfirmed or old CLOSED answer, a session since and other quotes stay stale", () => {
    // After the bell but before ^VIX's own close: a stalled feed, not the close.
    expect(verified(vix({ lastUpdated: Date.parse("2026-11-27T18:05:00Z") }))).toBe(false);
    expect(verified(vix({ lastUpdated: Date.parse("2026-11-27T17:00:00Z") }))).toBe(false);
    // No CLOSED answer, one for another print, or one read before the index closed confirms nothing.
    expect(verified(vix({}, null))).toBe(false);
    expect(verified(vix({}, { asOf: Date.parse("2026-11-27T18:14:00Z") }))).toBe(false);
    expect(verified(vix({}, { fetchedAt: "2026-11-27T18:14:00Z" }))).toBe(false);
    // One read the night before still stands: no session has run since.
    expect(verified(vix({}, { fetchedAt: "2026-11-28T04:30:00Z" }))).toBe(true);
    // A US index's quote with no sessions has no CLOSED answer of the source's.
    expect(verified(vix({ indexSession: undefined }))).toBe(false);
    expect(verified(vix({ marketState: "REGULAR" }))).toBe(false);
    expect(verified(vix({ sessionConfidence: "derived" }))).toBe(false);
    // Monday: once its sessions run again, by the calendar or the ones the quote carries (overnight hours), Friday's close is old.
    const monday = (at: string) => vix({}, { fetchedAt: at });
    expect(verified(monday("2026-11-30T15:00:00Z"), Date.parse("2026-11-30T15:00:00Z"))).toBe(false);
    const overnight = monday("2026-11-30T09:00:00Z");
    expect(verified({ ...overnight, indexSession: { ...overnight.indexSession!, current: window("2026-11-30") } }, Date.parse("2026-11-30T09:00:00Z"))).toBe(false);
    // A yield index keeps the bond market's days, and a share is no index.
    expect(verified(vix({ symbol: "^TNX" }))).toBe(false);
    expect(verified(vix({ symbol: "AAPL", instrumentType: "EQUITY", listingExchangeName: "NASDAQ", exchangeName: "NASDAQ" }))).toBe(false);
  });

  // `quote HSTECH` and `quote ^IXIC` on Sat 5 Dec 2026 19:00 UTC: Friday's closes, served stale.
  const weekend = Date.parse("2026-12-05T19:00:00Z");
  const hstech = (overrides: Partial<Quote> = {}) => quote({
    symbol: "HSTECH", price: 3469.14, currency: "", change: -48.67, previousClose: 3517.81, changeSessionDate: "2026-12-04",
    listingExchangeName: "HKEX", exchangeName: "HKEX", instrumentType: "INDEX", marketState: "CLOSED", sessionConfidence: "explicit",
    stale: true, lastUpdated: Date.parse("2026-12-04T08:08:00Z"), ...overrides,
  });
  const nasdaqDay = (day: string) => ({ start: Date.parse(`${day}T14:30:00Z`), end: Date.parse(`${day}T21:00:00Z`) });
  const ixic = (closed: { fetchedAt: string } | null = { fetchedAt: "2026-12-05T04:32:00Z" }, overrides: Partial<Quote> = {}) => {
    const lastUpdated = overrides.lastUpdated ?? Date.parse("2026-12-04T22:16:00Z");
    return quote({
      symbol: "^IXIC", price: 24186.78, currency: "USD", change: -586.22, previousClose: 24773, changeSessionDate: "2026-12-04",
      listingExchangeName: "NASDAQ GIDS", exchangeName: "NASDAQ GIDS", instrumentType: "INDEX", marketState: "CLOSED", sessionConfidence: "explicit",
      stale: true, lastUpdated,
      indexSession: {
        timeZone: "America/New_York", current: nasdaqDay("2026-12-04"), regular: ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04"].map(nasdaqDay),
        ...closed ? { closedQuote: { fetchedAt: Date.parse(closed.fetchedAt), asOf: lastUpdated } } : {},
      } as Quote["indexSession"],
      ...overrides,
    });
  };

  test("a weekend's official closes read closed, not stale: HSTECH's at its own hours, ^IXIC's confirmed CLOSED overnight", () => {
    for (const close of [hstech(), ixic()]) {
      const placed = withVerifiedIndexClose(close, weekend);
      expect([placed.stale, isQuoteStaleForCurrentSession(placed, weekend), isQuoteStaleForDisplay(placed, weekend), quoteSessionLabel(placed, weekend)])
        .toEqual([undefined, false, false, "CLOSED"]);
      expect([placed.price, placed.previousClose]).toEqual([close.price, close.previousClose!]);
    }
    // Monday's session in Hong Kong (01:30 UTC) and in New York (14:30 UTC) makes them Friday's again.
    expect(verified(hstech(), Date.parse("2026-12-07T02:00:00Z"))).toBe(false);
    expect(verified(ixic(), Date.parse("2026-12-07T15:00:00Z"))).toBe(false);
  });

  test("a print before the close, a session it carries without a CLOSED answer, or a venue of unknown hours stays stale", () => {
    // Stopped at 11:00 Hong Kong on Friday: a stalled feed, not the close.
    expect(verified(hstech({ lastUpdated: Date.parse("2026-12-04T03:00:00Z") }), weekend)).toBe(false);
    // Thursday's close is a session behind.
    expect(verified(hstech({ lastUpdated: Date.parse("2026-12-03T08:08:00Z") }), weekend)).toBe(false);
    expect(verified(hstech({ marketState: "REGULAR" }), weekend)).toBe(false);
    expect(verified(hstech({ sessionConfidence: "derived" }), weekend)).toBe(false);
    expect(verified(hstech({ listingExchangeName: "ZSE", exchangeName: "ZSE" }), weekend)).toBe(false);
    expect(verified(ixic(null), weekend)).toBe(false);
    expect(verified(ixic({ fetchedAt: "2026-12-04T20:00:00Z" }), weekend)).toBe(false);
    expect(verified(ixic(undefined, { lastUpdated: Date.parse("2026-12-04T18:00:00Z") }), weekend)).toBe(false);
  });
});

test("a share's latest close on a venue the service states no session for reads CLOSED, while a print before the close or a session since stays stale", () => {
  // `quote DANGCEM:NGX` at 02:43 Lagos on Wed 2 Dec 2026: Tuesday's 14:30 close, served stale with no market state.
  const { marketState: _state, ...served } = quote({
    symbol: "DANGCEM", price: 1323, currency: "NGN", listingExchangeName: "NGX", exchangeName: "NGX", instrumentType: "EQUITY",
    changeSessionDate: "2026-12-01", lastUpdated: Date.parse("2026-12-01T13:30:00Z"), stale: true,
  });
  const night = Date.parse("2026-12-02T01:43:00Z");
  const placed = withVerifiedIndexClose(served, night);
  expect([placed.stale, placed.marketState, isQuoteStaleForCurrentSession(placed, night), quoteSessionLabel(placed, night)])
    .toEqual([undefined, "CLOSED", false, "CLOSED"]);
  const stale = (value: Quote, now = night) => withVerifiedIndexClose(value, now).stale === true;
  // A feed that stopped at noon, Wednesday's session running or closed since, a venue of unknown hours, a stated state.
  expect(stale({ ...served, lastUpdated: Date.parse("2026-12-01T11:00:00Z") })).toBe(true);
  expect(stale(served, Date.parse("2026-12-02T10:00:00Z"))).toBe(true);
  expect(stale(served, Date.parse("2026-12-03T01:00:00Z"))).toBe(true);
  expect(stale({ ...served, listingExchangeName: "ZSE", exchangeName: "ZSE" })).toBe(true);
  expect(stale({ ...served, marketState: "REGULAR" })).toBe(true);
});

test.each([["absent", undefined], ["true", true]] as const)("a verified SPY option close on ARCA stays current during equity post-market (stale %s)", (_flag, stale) => {
  const printed = Date.parse("2026-12-04T21:15:00Z");
  const now = printed + 60_000;
  const option = quote({
    symbol: "SPY261218C00600000", price: 12.5, currency: "USD", instrumentType: "OPTION",
    exchangeName: "ARCA", listingExchangeName: "ARCA", marketState: "CLOSED",
    lastUpdated: printed, bidAskTime: printed, stale,
  });
  expect(isQuoteStaleForCurrentSession(option, now)).toBe(false);
  expect(isQuoteStaleForDisplay(withVerifiedIndexClose(option, now), now)).toBe(false);
  expect(isQuoteStaleForCurrentSession({ ...option, symbol: "SPY", instrumentType: "ETF" }, now)).toBe(true);
});

test.each(["ARCA", "OPR"])("a saved option close on %s stays stale even without a stale flag", exchange => {
  const printed = Date.parse("2026-12-04T21:15:00Z");
  const now = printed + 60_000;
  for (const stale of [true, undefined]) {
    const option = quote({
      symbol: "SPY261218C00600000", price: 12.5, currency: "USD", instrumentType: "OPTION",
      exchangeName: exchange, listingExchangeName: exchange, lastUpdated: printed, bidAskTime: printed, stale,
    });
    const saved = quoteServedFromSavedCopy(option, printed);
    expect(isQuoteStaleForCurrentSession(saved, now)).toBe(true);
    expect(isQuoteStaleForDisplay(withVerifiedIndexClose(saved, now), now)).toBe(true);
    expect(isQuoteStaleForCurrentSession(option, now)).toBe(false);
  }
});

test("a saved ETF close still displays during equity post-market", () => {
  const printed = Date.parse("2026-12-04T21:00:00Z");
  const fund = quote({ symbol: "SPY", currency: "USD", instrumentType: "ETF", listingExchangeName: "ARCA",
    exchangeName: "ARCA", lastUpdated: Date.parse("2026-12-04T20:59:00Z") });
  expect(isQuoteStaleForDisplay(quoteServedFromSavedCopy(fund, printed), printed + 16 * 60_000)).toBe(false);
});

test("a Friday regular-session US option close reads CLOSED, never stale, across the weekend and before Monday open", () => {
  // Fri 4 Dec 2026 regular session is 09:30-16:00 EST (14:30-21:00 UTC). Options traded at 15:57 and 15:09 ET.
  const putClose = quote({
    symbol: "AVGO270319P00290000", price: 22.0, currency: "USD", instrumentType: "OPTION",
    exchangeName: "OPR", listingExchangeName: "OPR", marketState: "CLOSED",
    lastUpdated: Date.parse("2026-12-04T20:57:00Z"), stale: true,
  });
  const callClose = quote({
    symbol: "AVGO270319C00350000", price: 24.62, currency: "USD", instrumentType: "OPTION",
    exchangeName: "OPR", listingExchangeName: "OPR", marketState: "CLOSED",
    lastUpdated: Date.parse("2026-12-04T20:09:00Z"), stale: true,
  });
  for (const nowIso of ["2026-12-04T21:15:00Z", "2026-12-05T15:00:00Z", "2026-12-06T23:00:00Z", "2026-12-07T14:29:00Z"]) {
    const now = Date.parse(nowIso);
    for (const option of [putClose, callClose]) {
      const verified = withVerifiedIndexClose(option, now);
      expect([verified.stale, isQuoteStaleForCurrentSession(verified, now), isQuoteStaleForDisplay(verified, now), quoteSessionLabel(verified, now)], `${option.symbol}@${nowIso}`)
        .toEqual([undefined, false, false, "CLOSED"]);
    }
  }
  // Once Monday's options session opens (09:30 EST = 14:30 UTC), Friday's close is stale again.
  const mondayOpen = Date.parse("2026-12-07T15:00:00Z");
  expect(withVerifiedIndexClose(putClose, mondayOpen).stale).toBe(true);
  expect(isQuoteStaleForCurrentSession(putClose, mondayOpen)).toBe(true);
  // A Thursday trade on Saturday, or an offline saved copy, stays stale.
  const saturday = Date.parse("2026-12-05T15:00:00Z");
  const thursday = { ...putClose, lastUpdated: Date.parse("2026-12-03T20:57:00Z") };
  expect(withVerifiedIndexClose(thursday, saturday).stale).toBe(true);
  const saved = quoteServedFromSavedCopy(putClose, saturday - 60_000);
  expect(isQuoteStaleForCurrentSession(saved, saturday)).toBe(true);
  expect(withVerifiedIndexClose(saved, saturday).stale).toBe(true);
});

test("HILO pauses on US closures, holidays and half-day closes, ignores earlier New York saved copies, and resumes on reopen", () => {
  // Regular weekday (Tue 15 Dec 2026, EST = UTC-5): pre-market 04:00, regular 09:30-16:00, after-hours until 20:00, overnight closed.
  expect(usScannerSessionState(Date.parse("2026-12-15T08:55:00Z"))).toEqual({ closed: true, tradingDay: "2026-12-15" });  // 03:55 EST
  expect(usScannerSessionState(Date.parse("2026-12-15T09:05:00Z"))).toEqual({ closed: false, tradingDay: "2026-12-15" }); // 04:05 EST
  expect(usScannerSessionState(Date.parse("2026-12-15T15:00:00Z"))).toEqual({ closed: false, tradingDay: "2026-12-15" }); // 10:00 EST
  expect(usScannerSessionState(Date.parse("2026-12-16T00:55:00Z"))).toEqual({ closed: false, tradingDay: "2026-12-15" }); // 19:55 EST (past UTC midnight, still Dec 15 NY)
  expect(usScannerSessionState(Date.parse("2026-12-16T01:05:00Z"))).toEqual({ closed: true, tradingDay: "2026-12-15" });  // 20:05 EST

  // Summer DST (Tue 7 Jul 2026, EDT = UTC-4): 19:55 EDT open, 20:05 EDT closed.
  expect(usScannerSessionState(Date.parse("2026-07-07T23:55:00Z"))).toEqual({ closed: false, tradingDay: "2026-07-07" });
  expect(usScannerSessionState(Date.parse("2026-07-08T00:05:00Z"))).toEqual({ closed: true, tradingDay: "2026-07-07" });

  // Weekends and US holidays stay closed all day.
  expect(usScannerSessionState(Date.parse("2026-12-19T16:00:00Z")).closed).toBe(true); // Saturday
  expect(usScannerSessionState(Date.parse("2026-11-26T16:00:00Z")).closed).toBe(true); // Thanksgiving
  expect(usScannerSessionState(Date.parse("2026-12-25T16:00:00Z")).closed).toBe(true); // Christmas

  // US half days (Black Friday 2026-11-27 & Christmas Eve 2026-12-24): regular 09:30-13:00 ET, late 13:00-17:00 ET, closed >= 17:00 ET.
  for (const halfDay of ["2026-11-27", "2026-12-24"]) {
    expect(usScannerSessionState(Date.parse(`${halfDay}T17:30:00Z`)).closed, `${halfDay} 12:30 ET`).toBe(false);
    expect(usScannerSessionState(Date.parse(`${halfDay}T19:00:00Z`)).closed, `${halfDay} 14:00 ET`).toBe(false);
    expect(usScannerSessionState(Date.parse(`${halfDay}T22:05:00Z`)).closed, `${halfDay} 17:05 ET`).toBe(true);
  }

  // Saved HILO copy check uses New York date: same NY day past UTC midnight stays valid; earlier NY day or NaN is ignored.
  const dec15Session = { asOf: Date.parse("2026-12-15T15:00:00Z") };
  expect(isHiloSavedCopyCurrent(dec15Session, usScannerSessionState(Date.parse("2026-12-16T00:55:00Z")).tradingDay)).toBe(true);
  expect(isHiloSavedCopyCurrent(dec15Session, usScannerSessionState(Date.parse("2026-12-16T09:05:00Z")).tradingDay)).toBe(false);
  expect(isHiloSavedCopyCurrent({ asOf: Number.NaN }, "2026-12-15")).toBe(false);

  // Feed identity pauses while closed, resumes when session opens, and resets across a NY date rollover even without seeing closed.
  const scope = '["u1",true,true]';
  const closedId = scannerFeedIdentity("hilo", scope, true, "2026-12-15");
  const dec15Id = scannerFeedIdentity("hilo", scope, false, "2026-12-15");
  const dec16Id = scannerFeedIdentity("hilo", scope, false, "2026-12-16");
  expect(closedId).toBe("closed");
  expect(dec15Id).not.toBe(closedId);
  expect(dec16Id).not.toBe(dec15Id);

  // Closed empty state announces reopen time in both English and zh-CN.
  const previous = getLanguage();
  try {
    const xmasEveClosed = Date.parse("2026-12-24T22:05:00Z"); // Thu 17:05 ET -> reopens Mon 28 Dec 09:30 ET
    setLanguage("en");
    const enClosed = hiloEmptyState({ filtered: false, status: "closed", now: xmasEveClosed });
    expect(enClosed.title).toContain("Mon");
    expect(enClosed.hint).toBe("New highs and lows resume at the open.");
    setLanguage("zh-CN");
    const zhClosed = hiloEmptyState({ filtered: false, status: "closed", now: xmasEveClosed });
    expect(zhClosed.title).toContain("美股休市");
    expect(zhClosed.title).toContain("周一");
    expect(zhClosed.hint).toBe("开盘后恢复新高与新低统计。");
    expect(hiloEmptyState({ filtered: true, status: "live", now: xmasEveClosed }).title).toBe("暂无达到最低股价的股票。");
  } finally {
    setLanguage(previous);
  }
});
