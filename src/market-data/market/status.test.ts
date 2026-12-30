import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { getLanguage, setLanguage } from "../../i18n";
import type { PricePoint, Quote } from "../../types/financials";
import type { DataProvider } from "../../types/data-provider";
import { sessionQuotes } from "../../test-support/test-fixture-session-quotes";
import {
  extendedPrintSession,
  extendedPrintTime,
  extendedSessionLineLabel,
  getActiveQuoteDisplay,
  getCompletedRegularSessionDisplay,
  getExtendedSessionDisplay,
  getLatestPrintDisplay,
  getRegularSessionDisplay,
  getSessionMoveDisplay,
  getTradedSessionMoveDisplay,
  quoteDotMarketState,
  quoteHeadlineTime,
  quoteMarketStateLabel,
  quoteSessionColor,
  quoteSessionLabel,
  quoteSessionStateLabel,
  regularSessionMove,
} from "./status";
import { parseListingDelisting } from "../quotes/delisting";
import { formatExtendedPrintAsOf, formatQuoteSessionAsOf, quoteBookTimeParts } from "../quotes/time";
import { indexLevelMarketState } from "./index-level";
import { mergeQuoteContribution, normalizeQuoteContribution } from "../quotes/contributions";
import { resolveCanonicalQuote, upsertQuoteContributionMap } from "../quotes/resolution";
import { PreviousCloseDates } from "./dated-previous-close";
import { changeBasisLabel, quoteChangeBasis } from "./change-basis";
import { colors } from "../../theme/colors";
import { combinePaneFooterRegistrations, PANE_WARNINGS_ID } from "../../components/layout/pane/footer/model";
import { quoteServedFromSavedCopy } from "../../data/saved-copies";
import { overlayStreamQuote, quoteBoardFooterInfo, quoteBoardStatus, renderQuoteBoardCell, type BoardQuoteMap, type BoardQuoteState } from "../../plugins/builtin/shared/use-quote-board";
import { worldIndicesHeadless } from "../../plugins/builtin/markets/world-indices/headless";
import { WORLD_INDICES, getIndicesByRegion } from "../../plugins/builtin/markets/world-indices/indices";
import { createWorldIndexColumns, renderWorldIndexCell, usesSessionText, worldIndexExportIdentity, type WorldIndexColumn } from "../../plugins/builtin/markets/world-indices/table";
import { createDataTableCsv } from "../../components/data-table/export";
import { futuresSettlementTime } from "./session-close-note";
import { buildFlatRows, worldIndexDisplayQuotes, type WorldIndexTableRow } from "../../plugins/builtin/markets/world-indices/model";
import { filterHalts, parseEtDateTime, resolveHaltStatus, type HaltRecord } from "../../plugins/builtin/markets/market-halts/model";
import { flattenMoverQuote, formatMoverPrice, moverRegularSession } from "../../plugins/builtin/markets/market-movers/model";
import { resolveMarketSummaryFit } from "../../components/layout/market-summary";
import { resolveHeaderPromptGeometry } from "../../components/layout/shell/chrome";
import { setReaderClockZone } from "../../utils/utc-time";

// The expected times are UTC's: every test reads them there, whatever the host's zone.
beforeEach(() => setReaderClockZone("UTC"));

test("an exchange deletion stays terminal even if the feed has elapsed resume timestamps", () => {
  const haltedAt = parseEtDateTime("11/30/2026", "19:50:00")!;
  const placeholder = parseEtDateTime("12/02/2026", "00:00:00")!;
  const record: HaltRecord = { id: "deleted", symbol: "ABC", company: "ABC", market: "NASDAQ",
    reasonCode: "D", reason: "Security deleted", haltedAt, quoteResumeAt: placeholder, tradeResumeAt: placeholder };
  const now = placeholder + 3_600_000;
  expect(resolveHaltStatus(record, now)).toBe("deleted");
  expect(filterHalts([record], "resumed", now)).toEqual([]);
  expect(filterHalts([record], "all", now)).toEqual([record]);
});

test("active after-hours price keeps daily change against previous close, including a regular-only primary quote", () => {
  const quote = { symbol: "NVDA", currency: "USD", price: 218.36, change: -5.31, changePercent: -2.374,
    previousClose: 223.67, marketState: "POST" as const, postMarketPrice: 218.47,
    postMarketChange: 0.11, postMarketChangePercent: 0.0503755266532, lastUpdated: 1789072245412 };
  const active = getActiveQuoteDisplay(quote)!;
  expect(active.price).toBe(218.47);
  expect(active.change).toBeCloseTo(-5.2, 8);
  expect(active.changePercent).toBeCloseTo(-2.324853578933245, 8);
  for (const previousClose of [undefined, 0, Number.NaN]) {
    expect(getActiveQuoteDisplay({ ...quote, previousClose })).toEqual({ price: 218.47, change: undefined, changePercent: undefined });
  }
});

test("a mover crossing a listing tick boundary keeps the finer price", () => {
  expect(formatMoverPrice(0.995, "SGD", 1, "SGX")).toBe("SGD0.995");
  expect(formatMoverPrice(1, "SGD", 0.995, "SGX")).toBe("SGD1.000");
  expect(formatMoverPrice(1.12, "SGD", 1.1, "SGX")).toBe("SGD1.12");
});

describe("regular and extended session displays", () => {
  // SPCX on 2026-10-08 at 22:22Z: the quote's price and change are the after-hours print against the day before's close.
  const afterHours: Quote = {
    symbol: "SPCX", currency: "USD", price: 165.14, change: -2.46, changePercent: -1.4678,
    previousClose: 167.6, regularClose: 160.57, regularCloseSessionDate: "2026-10-08", changeSessionDate: "2026-10-08",
    marketState: "POST", postMarketPrice: 165.14, postMarketChange: 4.57, postMarketChangePercent: 2.846,
    listingExchangeName: "NASDAQ", lastUpdated: Date.parse("2026-10-08T22:22:00Z"),
  };
  // After 20:00 New York the after-hours fields are gone; the last print and the regular close stay.
  const overnight: Quote = {
    ...afterHours, marketState: "POSTPOST", price: 164.35, change: -3.25, changePercent: -1.939,
    postMarketPrice: undefined, postMarketChange: undefined, postMarketChangePercent: undefined,
    lastUpdated: Date.parse("2026-10-08T23:59:55Z"),
  };

  test("after the close the headline is the regular session and the extended line is the print against its close", () => {
    const regular = getRegularSessionDisplay(afterHours)!;
    expect(regular.price).toBe(160.57);
    expect(regular.change).toBeCloseTo(-7.03, 8);
    expect(regular.changePercent).toBeCloseTo(-4.1945, 3);
    const extended = getExtendedSessionDisplay(afterHours)!;
    expect(extended.session).toBe("POST");
    expect(extended.price).toBe(165.14);
    expect(extended.change).toBeCloseTo(4.57, 8);
    expect(extended.changePercent).toBeCloseTo(2.846, 3);
    expect(getSessionMoveDisplay(afterHours)).toEqual(extended);

    for (const state of ["POSTPOST", "PREPRE", "CLOSED"] as const) {
      const quote = { ...overnight, marketState: state };
      expect(getRegularSessionDisplay(quote)!.price).toBe(160.57);
      expect(getRegularSessionDisplay(quote)!.changePercent).toBeCloseTo(-4.1945, 3);
      expect(getExtendedSessionDisplay(quote)).toMatchObject({ session: "POST", price: 164.35 });
      expect(getExtendedSessionDisplay(quote)!.change).toBeCloseTo(3.78, 8);
      // Outside an open extended session a board colors by the regular session.
      expect(getSessionMoveDisplay(quote)!.price).toBe(160.57);
    }
    // Nothing traded after the close: no extended line once the session is over.
    expect(getExtendedSessionDisplay({ ...overnight, price: 160.57 })).toBeNull();
  });

  test("a close from another session, or none, leaves the live quote as the headline", () => {
    const olderClose = { ...overnight, regularCloseSessionDate: "2026-10-07" };
    expect(getRegularSessionDisplay(olderClose)).toEqual({ price: 164.35, change: -3.25, changePercent: -1.939 });
    expect(getExtendedSessionDisplay(olderClose)).toBeNull();

    // A non-US close carries no regular close.
    const closed: Quote = { symbol: "7203.T", currency: "JPY", price: 2800, change: 12, changePercent: 0.43,
      previousClose: 2788, marketState: "CLOSED", listingExchangeName: "JPX", lastUpdated: Date.parse("2026-10-08T06:30:00Z") };
    expect(getRegularSessionDisplay(closed)).toEqual({ price: 2800, change: 12, changePercent: 0.43 });
    expect(getExtendedSessionDisplay(closed)).toBeNull();
    // `fn PF`'s Regular % keeps that close's move, as `portfolio show` printed it; a US print after hours without a
    // reported close cannot say the regular session's.
    expect(regularSessionMove(closed, closed.changePercent)).toBe(0.43);
    expect(regularSessionMove({ ...closed, listingExchangeName: "LSE", marketState: "PREPRE" }, 1.26)).toBe(1.26);
    const { regularClose: _close, regularCloseSessionDate: _date, ...unclosed } = overnight;
    expect(regularSessionMove(unclosed, unclosed.changePercent)).toBeNull();
    expect(regularSessionMove(overnight, -4.2)).toBe(-4.2);
  });

  test("after hours without a reported close takes it from the after-hours move", () => {
    // A primary quote that stops at the regular close and reports the after-hours print beside it.
    const derived = { ...afterHours, regularClose: undefined, regularCloseSessionDate: undefined,
      price: 218.36, change: -5.31, changePercent: -2.374, previousClose: 223.67,
      postMarketPrice: 218.47, postMarketChange: 0.11, postMarketChangePercent: 0.0504 };
    expect(getRegularSessionDisplay(derived)!.price).toBeCloseTo(218.36, 8);
    expect(getRegularSessionDisplay(derived)!.change).toBeCloseTo(-5.31, 8);
    expect(getExtendedSessionDisplay(derived)!.change).toBeCloseTo(0.11, 8);

    // Without either, the headline stays the live quote and the after-hours line shows what the source sent.
    const bare = { ...derived, price: 218.47, change: -5.2, changePercent: -2.325, postMarketChange: undefined, postMarketChangePercent: undefined };
    expect(getRegularSessionDisplay(bare)).toEqual({ price: 218.47, change: -5.2, changePercent: -2.325 });
    expect(getExtendedSessionDisplay(bare)).toEqual({ session: "POST", price: 218.47, change: undefined, changePercent: undefined });
  });

  test("in the pre-market with the last session's close and move, the headline holds them and only the pre-market line moves", () => {
    // SPCX on 2026-10-09 at 12:01Z: the quote's own change is the pre-market print against Thursday's close.
    const pre: Quote = { symbol: "SPCX", currency: "USD", price: 166.95, change: 6.38, changePercent: 3.9733,
      previousClose: 160.57, regularClose: 160.57, regularCloseSessionDate: "2026-10-08",
      regularChange: -7.03, regularChangePercent: -4.1945, changeSessionDate: "2026-10-09", marketState: "PRE",
      preMarketPrice: 166.95, preMarketChange: 6.38, preMarketChangePercent: 3.9733,
      listingExchangeName: "NASDAQ", lastUpdated: Date.parse("2026-10-09T12:01:00Z") };
    const headline = { price: 160.57, change: -7.03, changePercent: -4.1945 };
    expect(getRegularSessionDisplay(pre)).toEqual(headline);
    expect(getCompletedRegularSessionDisplay(pre)).toEqual(headline);
    expect(getExtendedSessionDisplay(pre)).toMatchObject({ session: "PRE", price: 166.95 });
    expect(getExtendedSessionDisplay(pre)!.change).toBeCloseTo(6.38, 8);
    expect(getExtendedSessionDisplay(pre)!.changePercent).toBeCloseTo(3.9733, 3);

    // The next pre-market print moves the pre-market line, measured from the same close, and nothing else.
    const later = { ...pre, price: 158, change: -2.57, changePercent: -1.6, preMarketPrice: 158, preMarketChange: undefined, preMarketChangePercent: undefined };
    expect(getRegularSessionDisplay(later)).toEqual(headline);
    expect(getExtendedSessionDisplay(later)!.change).toBeCloseTo(-2.57, 8);
    expect(getExtendedSessionDisplay(later)!.changePercent).toBeCloseTo(-1.6006, 3);
    // A board colors a name that has printed by that print, and one that has not by the last session.
    expect(getSessionMoveDisplay(pre)).toMatchObject({ session: "PRE", price: 166.95 });
    const noTrade = { ...pre, price: 160.57, change: 0, changePercent: 0, preMarketPrice: undefined, preMarketChange: undefined, preMarketChangePercent: undefined };
    expect(getSessionMoveDisplay(noTrade)).toEqual(headline);

    // Without the move, from an older server, or with a close that is not an earlier session, nothing changes.
    const live = { price: 166.95, change: 6.38, changePercent: 3.9733 };
    for (const quote of [
      { ...pre, regularChange: undefined, regularChangePercent: undefined },
      { ...pre, regularClose: undefined, regularCloseSessionDate: undefined },
      { ...pre, regularCloseSessionDate: undefined },
      { ...pre, regularCloseSessionDate: "2026-10-09" },
    ]) {
      expect(getRegularSessionDisplay(quote)).toEqual(live);
      expect(getCompletedRegularSessionDisplay(quote)).toBeNull();
      expect(getExtendedSessionDisplay(quote)).toEqual({ session: "PRE", ...live });
    }
  });

  test("a reported move for the completed session is the headline's move in every state, the percent following the change when absent", () => {
    const reported = { ...afterHours, previousClose: 150, regularChange: -7.03, regularChangePercent: -4.1945 };
    expect(getRegularSessionDisplay(reported)).toEqual({ price: 160.57, change: -7.03, changePercent: -4.1945 });
    expect(getRegularSessionDisplay({ ...reported, regularChangePercent: undefined })!.changePercent).toBeCloseTo(-4.1945, 3);
    expect(getRegularSessionDisplay({ ...overnight, regularChange: -7.03, regularChangePercent: -4.1945 })!.change).toBe(-7.03);
  });

  test("in the pre-market the headline and the pre-market line share the previous close", () => {
    const pre: Quote = { symbol: "SPCX", currency: "USD", price: 162, change: 1.43, changePercent: 0.8906,
      previousClose: 160.57, changeSessionDate: "2026-10-09", marketState: "PRE",
      preMarketPrice: 162, preMarketChange: 1.43, preMarketChangePercent: 0.8906,
      listingExchangeName: "NASDAQ", lastUpdated: Date.parse("2026-10-09T11:00:00Z") };
    expect(getRegularSessionDisplay(pre)).toEqual({ price: 162, change: 1.43, changePercent: 0.8906 });
    expect(getExtendedSessionDisplay(pre)).toEqual({ session: "PRE", price: 162, change: 1.43, changePercent: 0.8906 });
    // Before the first pre-market trade there is no pre-market move to color a board by.
    const noTrade = { ...pre, preMarketPrice: undefined, preMarketChange: undefined, preMarketChangePercent: undefined };
    expect(getExtendedSessionDisplay(noTrade)).toBeNull();
    expect(getSessionMoveDisplay(noTrade)).toEqual({ price: 162, change: 1.43, changePercent: 0.8906 });
  });

  test("a print stamped Sat 04:58 UTC, after midnight New York, never headlines over Friday's close", () => {
    // SPY as Gloom Cloud served it on Sun 1 Nov 2026: the print, above the ask, dated to the Saturday it printed
    // on and measured from Friday's close, beside Friday's close and its move from Thursday.
    const saturday: Quote = {
      symbol: "SPY", currency: "USD", instrumentType: "ETF", listingExchangeName: "ARCA", exchangeName: "ARCA",
      price: 762.8, change: 7.08, changePercent: 0.9369, previousClose: 755.72, bid: 755.57, ask: 760.87,
      regularClose: 755.72, regularCloseSessionDate: "2026-10-30", regularChange: -13.64, regularChangePercent: -1.7729,
      changeSessionDate: "2026-10-31", sessionConfidence: "derived", marketState: "CLOSED",
      lastUpdated: Date.parse("2026-10-31T04:58:28Z"),
    };
    const sunday = Date.parse("2026-11-01T18:00:00Z");
    expect(getRegularSessionDisplay(saturday)).toEqual({ price: 755.72, change: -13.64, changePercent: -1.7729 });
    const extended = getExtendedSessionDisplay(saturday)!;
    expect(extended).toMatchObject({ session: "POST", price: 762.8 });
    expect(extended.change).toBeCloseTo(7.08, 8);
    // The headline's move is Friday's, so its basis is Thursday's close.
    const basis = quoteChangeBasis(saturday)!;
    expect(basis).toMatchObject({ kind: "close", date: "2026-10-29" });
    expect(changeBasisLabel(basis, sunday)).toBe("vs Thu 29 Oct close");
    // Dated to Friday's session as the service now dates it, it reads the same.
    const friday = { ...saturday, changeSessionDate: "2026-10-30", previousClose: 769.36, change: -6.56, changePercent: -0.8527 };
    expect(getRegularSessionDisplay(friday)).toEqual(getRegularSessionDisplay(saturday));
    expect(getExtendedSessionDisplay(friday)).toEqual(extended);
    // A Monday print is a new session's: the live price headlines it.
    const monday = { ...saturday, changeSessionDate: "2026-11-02", lastUpdated: Date.parse("2026-11-02T15:00:00Z") };
    expect(getRegularSessionDisplay(monday)).toEqual({ price: 762.8, change: 7.08, changePercent: 0.9369 });
  });
});

describe("the overnight session", () => {
  const { overnight, overnightMark, weekend } = sessionQuotes();

  test("is its own extended line from Friday's close, while the headline stays the regular session", () => {
    expect(getRegularSessionDisplay(overnight)).toEqual(getRegularSessionDisplay(weekend));
    const extended = getExtendedSessionDisplay(overnight)!;
    expect(extended).toMatchObject({ session: "OVERNIGHT", price: 198.95 });
    expect(extended.change).toBeCloseTo(0.17, 8);
    expect(extended.changePercent).toBeCloseTo((0.17 / 198.78) * 100, 8);
    expect(extended.mark).toBeUndefined();
    expect(extendedSessionLineLabel(extended)).toBe("Overnight");
    // A position is worth the overnight price, from the daily reference.
    expect(getActiveQuoteDisplay(overnight)).toEqual({ price: 198.95, change: 1.17, changePercent: 0.5916 });
    expect(getSessionMoveDisplay(overnight)?.session).toBe("OVERNIGHT");
    // Sunday evening in New York, as the overnight quote is.
    const sunday = Date.parse("2026-10-12T00:35:00Z");
    expect(quoteSessionLabel(overnight, sunday)).toBe("OVERNIGHT");
    expect(quoteSessionLabel(weekend, sunday)).toBe("CLOSED");
  });

  test("says a bid and ask midpoint is one, and a board of moves leaves it out", () => {
    const extended = getExtendedSessionDisplay(overnightMark)!;
    expect(extended).toMatchObject({ session: "OVERNIGHT", price: 198.95, mark: true });
    expect(extendedSessionLineLabel(extended)).toBe("Overnight mid");
    expect(getTradedSessionMoveDisplay(overnightMark)).toEqual(getRegularSessionDisplay(overnightMark));
    expect(getTradedSessionMoveDisplay(overnight)?.session).toBe("OVERNIGHT");
  });

  test("is no session of the exchange's own", () => {
    for (const marketState of ["PRE", "REGULAR", "POST"] as const) {
      const quote = { ...overnight, marketState };
      expect(getExtendedSessionDisplay(quote)?.session).not.toBe("OVERNIGHT");
      expect(quoteSessionLabel(quote)).not.toBe("OVERNIGHT");
    }
  });
});

describe("the latest print, named by its session", () => {
  // NVDA on Wed 11 Nov 2026 after 20:00 New York: up 2.87% to a 173.73 close, then 158.78 after hours, 5.99% under Tuesday's close.
  const nvda: Quote = {
    symbol: "NVDA", currency: "USD", price: 158.78, change: -10.11, changePercent: -5.9862,
    previousClose: 168.89, regularClose: 173.73, regularCloseSessionDate: "2026-11-11", changeSessionDate: "2026-11-11",
    marketState: "POSTPOST", listingExchangeName: "NASDAQ", lastUpdated: Date.parse("2026-11-12T00:59:59Z"),
  };
  const { overnightMark } = sessionQuotes();

  test("is the after-hours print `quote` shows beside Last, moving from the close Last's move is from", () => {
    expect(getRegularSessionDisplay(nvda)!.price).toBe(173.73);
    expect(getExtendedSessionDisplay(nvda)).toMatchObject({ session: "POST", price: 158.78 });
    const latest = getLatestPrintDisplay(nvda)!;
    expect(latest).toMatchObject({ price: 158.78, session: "POST" });
    expect(latest.change).toBeCloseTo(-10.11, 8);
    expect(latest.changePercent).toBeCloseTo(-5.9862, 3);
    expect(extendedPrintSession(nvda, 158.78)).toBe("POST");
    // The regular close, an option's mark or a future's settlement is no print of the session.
    expect(extendedPrintSession(nvda, 173.73)).toBeNull();
    expect(extendedPrintSession(nvda, null)).toBeNull();
    expect(getLatestPrintDisplay(overnightMark)).toMatchObject({ session: "OVERNIGHT", mark: true });
  });

  test("names no session for the regular session's price, or for a close nothing has traded after", () => {
    const open = { ...nvda, price: 173.73, change: 4.84, changePercent: 2.8658, marketState: "REGULAR" as const,
      regularClose: undefined, regularCloseSessionDate: undefined, lastUpdated: Date.parse("2026-11-11T20:59:00Z") };
    expect(getLatestPrintDisplay(open)).toEqual({ price: 173.73, change: 4.84, changePercent: 2.8658 });
    expect(extendedPrintSession(open, 173.73)).toBeNull();
    // Nothing traded after the close.
    expect(getLatestPrintDisplay({ ...nvda, price: 173.73 })?.session).toBeUndefined();
    // A pre-market that has not traded yet carries the close; the source says so.
    const waiting = { ...nvda, marketState: "PRE" as const, extendedSessionPrint: false };
    expect(getLatestPrintDisplay(waiting)?.session).toBeUndefined();
    expect(getLatestPrintDisplay(null)).toBeNull();
  });
});

describe("a quote older than its venue's latest completed session", () => {
  // Thursday 15 Oct 2026: 08:00 New York time is the pre-market, 10:00 the regular session.
  const preMarket = Date.parse("2026-10-15T12:00:00Z");
  const regular = Date.parse("2026-10-15T14:00:00Z");
  const nyse = (marketState: Quote["marketState"], lastUpdated: string): Quote => ({
    symbol: "XYZ", price: 10, change: 0, changePercent: 0, currency: "USD", listingExchangeName: "NYSE",
    marketState, lastUpdated: Date.parse(lastUpdated),
  });

  test("reads STALE, never the session its source states, once a whole session traded after its print", () => {
    // Last printed Tuesday; Wednesday's session has completed since.
    const behind = nyse("REGULAR", "2026-10-13T20:00:00Z");
    expect(quoteSessionLabel(behind, regular)).toBe("STALE");
    expect(quoteMarketStateLabel(behind, regular)).toBe("STALE");
    expect(quoteSessionColor(behind, colors, regular)).toBe(colors.warning);
    expect(quoteDotMarketState(behind, regular)).toBeUndefined();
    // A delisted line years old, with no venue named, is stale whatever its source says.
    const delisted = { ...behind, listingExchangeName: undefined, lastUpdated: Date.parse("2022-03-14T23:00:00Z"), stale: true };
    expect(quoteSessionLabel({ ...delisted, marketState: "POST" }, regular)).toBe("STALE");
  });

  test("a listing Gloom Cloud says no longer trades reads as delisted, dated by its last session, wherever its status shows", () => {
    // TWTR's last quote says REGULAR; NYSE removed it the day after its last session.
    const twitter: Quote = { ...nyse("REGULAR", "2022-10-27T23:59:59Z"), symbol: "TWTR", stale: true,
      delisting: { status: "delisted", lastTradeDate: "2022-10-27", historyStart: "2016-01-04" } };
    expect(quoteSessionLabel(twitter, regular)).toBe("Delisted 27 Oct 2022");
    expect(quoteMarketStateLabel(twitter, regular)).toBe("Delisted 27 Oct 2022");
    expect(quoteSessionStateLabel(twitter, regular)).toBe("DELISTED");
    expect(quoteSessionColor(twitter, colors, regular)).toBe(colors.warning);
    expect(quoteDotMarketState(twitter, regular)).toBeUndefined();
    // Only its last trade known (First Republic, a bank, files no exchange removal with SEC).
    const firstRepublic = { ...twitter, symbol: "FRC", delisting: { status: "inactive" as const, lastTradeDate: "2023-04-28", historyStart: "2016-01-04" } };
    expect(quoteSessionLabel(firstRepublic, regular)).toBe("Last traded 28 Apr 2023");
    expect(quoteSessionStateLabel(firstRepublic, regular)).toBe("INACTIVE");
    // Its last close, which moves no more, and no extended print, whatever an old quote carries.
    const lateQuote = { ...twitter, change: 0.51, changePercent: 0.96, marketState: "POST" as const, postMarketPrice: 53.9,
      postMarketChange: 0.04, postMarketChangePercent: 0.07 };
    expect(getRegularSessionDisplay(lateQuote)).toEqual({ price: twitter.price });
    expect(getExtendedSessionDisplay(lateQuote)).toBeNull();
  });

  test("a delisting the service sends malformed marks nothing", () => {
    expect(parseListingDelisting({ status: "delisted", lastTradeDate: "2022-10-27", historyStart: "2016-01-04", removal: {} }))
      .toEqual({ status: "delisted", lastTradeDate: "2022-10-27", historyStart: "2016-01-04" });
    for (const value of [null, "delisted", { status: "halted", lastTradeDate: "2022-10-27", historyStart: "2016-01-04" },
      { status: "delisted", lastTradeDate: "Oct 27, 2022", historyStart: "2016-01-04" },
      { status: "delisted", lastTradeDate: "2022-10-27", historyStart: "2023-01-03" }]) {
      expect(parseListingDelisting(value)).toBeUndefined();
    }
  });

  test("the last session's close or after-hours print keeps its state before the open and through the next session", () => {
    const close = nyse("PRE", "2026-10-14T20:00:00Z");
    expect(quoteSessionLabel(close, preMarket)).toBe("PRE-MKT");
    expect(quoteSessionLabel(nyse("PRE", "2026-10-14T23:30:00Z"), preMarket)).toBe("PRE-MKT");
    // No trade yet in Thursday's session: Wednesday's close is the latest completed one.
    expect(quoteSessionLabel({ ...close, marketState: "REGULAR" }, regular)).toBe("OPEN");
    expect(quoteDotMarketState({ ...close, marketState: "REGULAR" }, regular)).toBe("REGULAR");
  });

  test("a futures contract reads closed over the weekend, not the OPEN its last Friday tick stamped", () => {
    // CL=F as the Futures board holds it: the last tick Friday at the 21:00 UTC close, still reading REGULAR.
    const crude: Quote = { ...nyse("REGULAR", "2026-10-23T21:00:00Z"), symbol: "CL=F", listingExchangeName: "NY MERCANTILE", stale: true };
    const sunday = Date.parse("2026-10-25T05:35:00Z");
    expect(quoteSessionLabel(crude, sunday)).toBe("CLOSED");
    expect(quoteMarketStateLabel(crude, sunday)).toBe("CLOSED");
    const vx: Quote = { ...crude, symbol: "VX1", listingExchangeName: "CFE", instrumentType: "FUTURE",
      marketState: undefined, priceBasis: "points", futuresPriceKind: "settlement" };
    expect(quoteSessionStateLabel(vx, sunday)).toBe("CLOSED");
    expect(quoteSessionStateLabel(crude, sunday)).toBe("CLOSED");
    expect(quoteSessionColor(crude, colors, sunday)).toBe(colors.textDim);
    expect(quoteDotMarketState(crude, sunday)).toBe("CLOSED");
    // After the Sunday 22:00 UTC open the source's state stands again, and so does a quote that never said.
    const reopened = Date.parse("2026-10-25T22:05:00Z");
    expect(quoteSessionLabel(crude, reopened)).toBe("OPEN");
    expect(quoteDotMarketState(crude, reopened)).toBe("REGULAR");
    expect(quoteSessionLabel({ ...crude, marketState: undefined }, sunday)).toBeNull();
  });

  test("an FX pair or a coin keeps its state: neither has a session to fall behind", () => {
    const fx: Quote = { ...nyse("REGULAR", "2026-10-12T14:00:00Z"), symbol: "EURUSD=X", listingExchangeName: "CCY", stale: true };
    expect(quoteSessionLabel(fx, regular)).toBe("OPEN");
    expect(quoteSessionLabel({ ...fx, symbol: "BTC-USD", listingExchangeName: "CCC" }, regular)).toBe("OPEN");
  });
});

describe("a pre-market nothing has traded in yet", () => {
  // PLTR at Fri 16 Oct 2026 08:14 UTC: the US pre-market opened at 08:00, nothing has printed in it. The price is
  // Thursday's last after-hours print at 23:59 UTC; the quote carries Thursday's 20:00 UTC close and its move.
  const thursdayClose = Date.parse("2026-10-15T20:00:00Z");
  const waiting: Quote = {
    symbol: "PLTR", currency: "USD", price: 200.66, change: 0.16, changePercent: 0.0798, previousClose: 200.5,
    regularClose: 200.5, regularCloseSessionDate: "2026-10-15", regularChange: -0.47, regularChangePercent: -0.2339,
    changeSessionDate: "2026-10-16", marketState: "PRE", extendedSessionPrint: false, listingExchangeName: "NASDAQ",
    lastUpdated: Date.parse("2026-10-15T23:59:00Z"),
  };
  const now = Date.parse("2026-10-16T08:14:00Z");

  test("reads as the regular close it stands at, by that close's weekday and time, not the pre-market or the after-hours print", () => {
    expect(getRegularSessionDisplay(waiting)).toEqual({ price: 200.5, change: -0.47, changePercent: -0.2339 });
    expect(quoteSessionLabel(waiting, now)).toBe("Thu close");
    expect(quoteMarketStateLabel(waiting, now)).toBe("Thu close");
    expect(quoteSessionColor(waiting, colors, now)).toBe(colors.textDim);
    expect(quoteHeadlineTime(waiting)).toBe(thursdayClose);
    // A source that projects the carried price into the pre-market fields, saying nothing traded, shows no pre-market print.
    const projected = { ...waiting, preMarketPrice: 200.66, preMarketChange: 0.16, preMarketChangePercent: 0.0798 };
    expect(getExtendedSessionDisplay(projected)).toBeNull();
    expect(quoteSessionLabel(projected, now)).toBe("Thu close");
    expect(getSessionMoveDisplay(projected)).toEqual(getRegularSessionDisplay(waiting));
    // So does one that sends no pre-market price, or 0, or the close, and does not say, its last update from before 08:00 UTC.
    for (const preMarketPrice of [undefined, 0, 200.5]) {
      const silent = { ...waiting, extendedSessionPrint: undefined, preMarketPrice };
      expect(quoteSessionLabel(silent, now)).toBe("Thu close");
      expect(getExtendedSessionDisplay(silent)).toBeNull();
    }
  });

  test("a quote that may hold a pre-market trade is never read as the close", () => {
    const sinceOpen = Date.parse("2026-10-16T08:03:45Z");
    const cases: Array<[string, Quote]> = [
      // The source says a trade printed, though it sent no pre-market price.
      ["print flagged, no price", { ...waiting, extendedSessionPrint: true }],
      // The source does not say, and the quote was updated after the pre-market opened at 08:00 UTC.
      ["unflagged, updated since the open", { ...waiting, extendedSessionPrint: undefined, lastUpdated: sinceOpen }],
      // The source does not say, and sends a pre-market price that is not the close.
      ["unflagged, a pre-market price", { ...waiting, extendedSessionPrint: undefined, preMarketPrice: 200.66 }],
      // Fields from two sources: one says nothing traded, the other carries a pre-market trade.
      ["mixed sources", { ...waiting, preMarketPrice: 201.29, preMarketChange: 0.79, preMarketChangePercent: 0.394 }],
      ["mixed sources, its price", { ...waiting, price: 201.29, preMarketPrice: 201.29, lastUpdated: sinceOpen }],
    ];
    for (const [name, quote] of cases) {
      expect(quoteSessionLabel(quote, now), name).toBe("PRE-MKT");
      // Its headline is still Thursday's close and its move, dated at that close; a pre-market print beside it has its own time.
      expect(getRegularSessionDisplay(quote)?.price, name).toBe(200.5);
      expect(quoteHeadlineTime(quote), name).toBe(thursdayClose);
      // An update from the pre-market dates its print; Thursday's 23:59 UTC, from before it opened, is no pre-market print's time.
      if (getExtendedSessionDisplay(quote)) expect(extendedPrintTime(quote), name).toBe(quote.lastUpdated === sinceOpen ? sinceOpen : null);
    }
    expect(getExtendedSessionDisplay(cases.find(([name]) => name === "mixed sources")![1])).toMatchObject({ session: "PRE", price: 201.29 });
    // A pre-market price of 0 is no print: no $0 pre-market figure, and no $0 position.
    const zero = { ...waiting, extendedSessionPrint: undefined, preMarketPrice: 0, preMarketChange: -200.66, lastUpdated: sinceOpen };
    expect(quoteSessionLabel(zero, now)).toBe("PRE-MKT");
    expect(getExtendedSessionDisplay(zero)).toBeNull();
    expect(getActiveQuoteDisplay(zero)?.price).toBe(200.66);
    // Another venue's pre-market hours are not known: a quote that does not say stays the pre-market's.
    expect(quoteSessionLabel({ ...waiting, extendedSessionPrint: undefined, listingExchangeName: "LSE" }, now)).toBe("PRE-MKT");
  });

  test("a pre-market trade is the pre-market again, at that trade's time, beside the close at its own", () => {
    const printed = { ...waiting, price: 201.29, preMarketPrice: 201.29, preMarketChange: 0.79, preMarketChangePercent: 0.394,
      extendedSessionPrint: true, lastUpdated: Date.parse("2026-10-16T08:03:45Z") };
    expect(quoteSessionLabel(printed, now)).toBe("PRE-MKT");
    expect(getExtendedSessionDisplay(printed)).toMatchObject({ session: "PRE", price: 201.29 });
    expect(extendedPrintTime(printed)).toBe(printed.lastUpdated);
    // The headline is still Thursday's close, so it is dated at that close, not at the pre-market trade.
    expect(getRegularSessionDisplay(printed)?.price).toBe(200.5);
    expect(quoteHeadlineTime(printed)).toBe(thursdayClose);
    // Without the close and its move the quote cannot say which close it is: it stays the pre-market's.
    const unanchored = { ...waiting, regularClose: undefined, regularCloseSessionDate: undefined };
    expect(quoteSessionLabel(unanchored, now)).toBe("PRE-MKT");
    expect(quoteHeadlineTime(unanchored)).toBe(waiting.lastUpdated);
  });

  test("the regular session keeps its time; once it closes the close is dated at the close and each extended print at its own", () => {
    const { regular, afterHours, weekend, overnight, preMarket } = sessionQuotes();
    const fridayClose = Date.parse("2026-10-09T20:00:00Z");
    expect(quoteSessionLabel(regular, regular.lastUpdated)).toBe("OPEN");
    expect(quoteHeadlineTime(regular)).toBe(regular.lastUpdated);
    expect(extendedPrintTime(regular)).toBeNull();
    expect(quoteSessionLabel(afterHours, afterHours.lastUpdated)).toBe("AFTER-HRS");
    // After hours, a closed market holding the last after-hours print, the overnight session and a pre-market trade before
    // Monday's open: the headline is Friday's 198.78 close, at 20:00 UTC, and the print beside it is dated by its own update.
    for (const [name, quote] of Object.entries({ afterHours, weekend, overnight, preMarket })) {
      expect(getRegularSessionDisplay(quote)?.price, name).toBe(198.78);
      expect(quoteHeadlineTime(quote), name).toBe(fridayClose);
      expect(extendedPrintTime(quote), name).toBe(quote.lastUpdated);
    }
  });

  test("an extended print is dated by its own time only: never a day's midnight or an update from before its session", () => {
    // A most-active row at Thu 3 Dec 2026 11:22 UTC, read from Wednesday's stored figures: stamped with that day alone,
    // which `movers` printed as `$148.10 -2.39% Wed 00:00 UTC` beside `quote`'s 09:07 UTC for the same print.
    const row = {
      symbol: "NVDA", name: "Nvidia Corp.", price: 151.72, change: null, changePercent: -3.16, volume: 207_623_069, avgVolume: null,
      volumeRatio: null, marketCap: undefined, currency: "USD", fiftyTwoWeekHigh: undefined, fiftyTwoWeekLow: undefined, dayHigh: undefined,
      dayLow: undefined, exchange: "NASDAQ", lastUpdated: Date.parse("2026-12-02T00:00:00Z"),
      sessions: { marketState: "PRE" as const, changeSessionDate: "2026-12-03", regularClose: 151.72, regularCloseSessionDate: "2026-12-02",
        regularChange: -4.95, regularChangePercent: -3.16, preMarketPrice: 148.1, preMarketChange: -3.62, preMarketChangePercent: -2.39 },
    };
    expect(flattenMoverQuote(moverRegularSession(row))).toMatchObject({ extendedSession: "PRE", extendedPrice: 148.1, extendedUpdatedAt: null });
    // The pre-market opened at 09:00 UTC: a row updated in it dates its print by that update.
    const printed = Date.parse("2026-12-03T09:07:00Z");
    expect(flattenMoverQuote(moverRegularSession({ ...row, lastUpdated: printed })).extendedUpdatedAt).toBe(printed);
    // Wednesday evening's update is not Thursday's pre-market print either.
    expect(flattenMoverQuote(moverRegularSession({ ...row, lastUpdated: Date.parse("2026-12-02T23:35:45Z") })).extendedUpdatedAt).toBeNull();
    // After hours and overnight: an update from before the close the print is measured from is not the print's.
    const { afterHours, overnight } = sessionQuotes();
    for (const quote of [afterHours, overnight]) {
      expect(getExtendedSessionDisplay(quote)).not.toBeNull();
      expect(extendedPrintTime({ ...quote, lastUpdated: Date.parse("2026-10-09T00:00:00Z") })).toBeNull();
    }
    // A close the quote cannot date leaves no session to hold the time against: only a date with no time is refused.
    const undated: Quote = { symbol: "XYZ", currency: "USD", price: 70.6, change: 0.94, changePercent: 1.35, marketState: "POST",
      postMarketPrice: 70.6, postMarketChange: 0.94, postMarketChangePercent: 1.35, lastUpdated: Date.parse("2026-10-10T00:34:00Z") };
    expect(extendedPrintTime(undated)).toBe(undated.lastUpdated);
    expect(extendedPrintTime({ ...undated, lastUpdated: Date.parse("2026-10-10T00:00:00Z") })).toBeNull();
  });

  test("after a weekend or a holiday the close is the last session's: Friday's, and its early close", () => {
    // Monday 12 Oct 05:00 New York: Friday 9 Oct closed at 20:00 UTC.
    const { weekend } = sessionQuotes();
    const monday = { ...weekend, marketState: "PRE" as const, changeSessionDate: "2026-10-12", extendedSessionPrint: false };
    expect(quoteSessionLabel(monday, Date.parse("2026-10-12T09:00:00Z"))).toBe("Fri close");
    expect(quoteHeadlineTime(monday)).toBe(Date.parse("2026-10-09T20:00:00Z"));
    // Monday 30 Nov: the day after Thanksgiving closed early, at 13:00 New York.
    const afterThanksgiving = { ...monday, regularCloseSessionDate: "2026-11-27", changeSessionDate: "2026-11-30",
      lastUpdated: Date.parse("2026-11-28T00:59:00Z") };
    expect(quoteSessionLabel(afterThanksgiving, Date.parse("2026-11-30T10:00:00Z"))).toBe("Fri close");
    expect(quoteHeadlineTime(afterThanksgiving)).toBe(Date.parse("2026-11-27T18:00:00Z"));
  });
});

// GGAL.BA's 4,857.50 close of Tue 17 Nov 2026 read 20:59 UTC in `quote` and 20:10 in `fn ADR` and `fx`, which date a
// closed session's price at its close on the venue's calendar: the headline is dated so everywhere.
test("a closed market's close stamped after the venue closed is dated at that close, as every route dates it", () => {
  const close = {
    symbol: "GGAL", price: 4857.5, currency: "ARS", change: 115, changePercent: 2.42, previousClose: 4742.5,
    changeSessionDate: "2026-11-17", marketState: "CLOSED", lastUpdated: Date.parse("2026-11-17T20:59:00Z"),
    listingExchangeName: "BYMA", exchangeName: "BYMA",
  } as Quote;
  expect(new Date(quoteHeadlineTime(close)).toISOString()).toBe("2026-11-17T20:10:00.000Z");
  // One stamped inside the session keeps its own time; so does an open market's, and an after-hours print's.
  const intraday = Date.parse("2026-11-17T18:30:00Z");
  expect(quoteHeadlineTime({ ...close, lastUpdated: intraday })).toBe(intraday);
  expect(quoteHeadlineTime({ ...close, marketState: "REGULAR" })).toBe(close.lastUpdated);
  expect(quoteHeadlineTime({ ...close, marketState: "POST" })).toBe(close.lastUpdated);
});

// CL=F's and GC=F's settles were exported as "vs Thu 3 Dec close" with as_of 22:00 UTC, the time the feed stamped them,
// hours after the exchange set them (14:30 and 13:30 New York).
test("a future's settlement is dated at its settlement minute and moves from the settle before it", () => {
  const settled = {
    symbol: "CL=F", price: 83.15, currency: "USD", change: -1.21, changePercent: -1.43, previousClose: 84.36, instrumentType: "FUTURE",
    futuresPriceKind: "settlement", changeSessionDate: "2026-12-04", marketState: "CLOSED", exchangeName: "NYM", listingExchangeName: "NYM",
    lastUpdated: Date.parse("2026-12-04T22:00:00Z"),
  } as Quote;
  expect(new Date(quoteHeadlineTime(settled)).toISOString()).toBe("2026-12-04T19:30:00.000Z");
  expect(new Date(futuresSettlementTime("GC=F", "CMX", "2026-12-04")!).toISOString()).toBe("2026-12-04T18:30:00.000Z");
  // New York's clock, not UTC's: in July the same settlement is an hour earlier in UTC.
  expect(new Date(futuresSettlementTime("CL=F", "NYM", "2026-07-02")!).toISOString()).toBe("2026-07-02T18:30:00.000Z");
  expect(futuresSettlementTime("AAPL", "NASDAQ", "2026-12-04")).toBeNull();
  const basis = quoteChangeBasis(settled)!;
  expect(basis).toMatchObject({ kind: "settle", date: "2026-12-03" });
  expect(changeBasisLabel(basis, Date.parse("2026-12-06T00:00:00Z"))).toBe("vs Thu 3 Dec settle");
  // A last trade keeps its own time and reads as a close; a stamp before the settlement minute is the quote's own.
  const traded = { ...settled, futuresPriceKind: "last-trade" } as Quote;
  expect(quoteHeadlineTime(traded)).toBe(traded.lastUpdated);
  expect(quoteChangeBasis(traded)).toMatchObject({ kind: "close", date: "2026-12-03" });
  const early = { ...settled, lastUpdated: Date.parse("2026-12-04T19:00:00Z") };
  expect(quoteHeadlineTime(early)).toBe(early.lastUpdated);
});

// KOSPI's close of Mon 30 Nov 2026 read 11:05 UTC in `fn WEI` and 07:00 in the WEI pane's TIME column.
test("fn WEI dates each index row as the WEI pane's TIME column does", async () => {
  const kospi = {
    symbol: "^KS11", price: 5221.17, currency: "KRW", change: 305.49, changePercent: 6.21, previousClose: 4915.68,
    changeSessionDate: "2026-11-30", marketState: "CLOSED", lastUpdated: Date.parse("2026-11-30T11:05:00Z"),
    exchangeName: "KSC", listingExchangeName: "KSC",
  } as Quote;
  const marketData = { getQuotesBatch: async (targets: Array<{ symbol: string }>) => targets.map((target) => ({ target, quote: target.symbol === kospi.symbol ? kospi : null })) };
  const report = await worldIndicesHeadless.load({} as never, { marketData } as never);
  const row = report.sections!.flatMap((section) => section.rows).find((entry) => entry.symbol === kospi.symbol)!;
  const time = renderQuoteBoardCell("time", { quote: kospi, loading: false } as BoardQuoteState, { formatPrice: String, formatChange: String });
  expect(row.lastUpdated).toBe(quoteHeadlineTime(kospi));
  expect(time.value).toEqual(new Date(quoteHeadlineTime(kospi)));
  // The pane's Export CSV keeps the board's columns in their order and its rows in the board's sort, then says which
  // index each row is and when its price is from. It had one as_of for the board and a blank heading over the session dot.
  const hsi = { ...kospi, symbol: "^HSI", price: 22_272.52, change: -264.1, changePercent: -1.17, previousClose: 22_536.62,
    changeSessionDate: "2026-12-04", lastUpdated: Date.parse("2026-12-04T08:08:00Z"), exchangeName: "HKSE", listingExchangeName: "HKSE" } as Quote;
  const board = new Map([kospi, hsi].map((quote) => [quote.symbol, { quote, loading: false, error: null }])) as unknown as BoardQuoteMap;
  const csvOf = (width: number, direction: "asc" | "desc") => createDataTableCsv<WorldIndexTableRow, WorldIndexColumn>({
    columns: createWorldIndexColumns(width),
    items: buildFlatRows(getIndicesByRegion(WORLD_INDICES), { columnId: "changePercent", direction }, board),
    renderCell: (item, column) => renderWorldIndexCell(item, column, board, { sessionText: usesSessionText(width) }),
    renderSectionHeader: (item) => item.type === "header" ? { text: item.region } : null,
    exportIdentity: worldIndexExportIdentity(board),
  }).replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean).map((line) => line.split(","));
  const [header, ...lines] = csvOf(120, "desc");
  const language = getLanguage();
  try {
    setLanguage("zh-CN");
    const [translatedHeader, ...translatedLines] = csvOf(120, "desc");
    expect(translatedHeader).toEqual(header);
    expect(translatedLines).toEqual(lines);
  } finally {
    setLanguage(language);
  }
  const identity = ["Feed", "status", "symbol_or_series", "currency_or_unit", "interval", "source", "as_of"];
  expect(header).toEqual([...createWorldIndexColumns(120).map((column) => column.label), ...identity]);
  expect(header!.slice(0, 3)).toEqual(["SESSION", "INDEX", "NAME"]);
  expect(header).toEqual(expect.arrayContaining(["LAST", "CHG%", "TIME UTC"]));
  const at = (rows: string[][], symbol: string) => rows.findIndex((line) => line[header!.indexOf("symbol_or_series")] === symbol);
  expect(at(lines, kospi.symbol)).toBeLessThan(at(lines, hsi.symbol));
  const [, ...ascending] = csvOf(120, "asc");
  expect(at(ascending, hsi.symbol)).toBeLessThan(at(ascending, kospi.symbol));
  for (const quote of [kospi, hsi]) {
    const line = lines[at(lines, quote.symbol)]!;
    expect(line[header!.indexOf("as_of")]).toBe(new Date(quoteHeadlineTime(quote)).toISOString());
    expect(line[header!.indexOf("currency_or_unit")]).toBe("index points");
  }
  // A pane too narrow to spell the session out still names its column.
  expect(csvOf(60, "desc")[0]![0]).toBe("Session");
  expect(createWorldIndexColumns(40).map(({ id }) => id)).toEqual(["status", "symbol", "name", "price", "changePercent"]);
  // The starter workspace's 54 cells drew a 9-cell name ("Nasdaq Co…", "Hang Seng…") beside a 12-cell point change.
  // The time, then the point change, leave before a name is cut, and come back where whole names leave them room.
  const fitted = (width: number) => createWorldIndexColumns(width);
  const nameWidth = (width: number) => fitted(width).find((column) => column.id === "name")!.width;
  const longest = Math.max(...WORLD_INDICES.filter((entry) => entry.shortName !== "DJIA").map((entry) => entry.name.length));
  expect(fitted(54).map(({ id }) => id)).toEqual(["status", "symbol", "name", "price", "changePercent"]);
  expect(nameWidth(54)).toBeGreaterThanOrEqual(longest - 1);
  expect(fitted(65).map(({ id }) => id)).not.toContain("change");
  for (const width of [66, 68, 72, 79, 81, 96, 120]) {
    expect(fitted(width).map(({ id }) => id)).toContain("change");
    expect(nameWidth(width)).toBeGreaterThanOrEqual(longest);
  }
  // A column that showed beside cut names still shows, beside whole ones: the figures give up their spare cells first.
  const every = ["status", "symbol", "name", "price", "change", "changePercent", "time"];
  expect(fitted(78).map(({ id }) => id)).not.toContain("time");
  for (const width of [79, 80, 83, 87, 96]) expect(fitted(width).map(({ id }) => id)).toEqual(every);
  // The session word takes eight more cells from 84, so the time waits for 87.
  expect(fitted(86).map(({ id }) => id)).not.toContain("time");
  expect(csvOf(54, "desc")[0]).toEqual(expect.arrayContaining(["LAST", "CHG", "CHG%", "TIME UTC"]));
  expect(csvOf(40, "desc")[0]).toEqual(expect.arrayContaining(["LAST", "CHG", "CHG%", "TIME UTC"]));
});

// The Nikkei's feed, flagged stale, still answered Monday's CLOSED an hour into JPX's Tuesday session, and its row
// read so. A stale row says where its market stands now, by its venue's calendar.
test("fn WEI gives a stale index row its venue's session now, not its last print's", async () => {
  const nikkei = {
    symbol: "^N225", price: 50_123.45, currency: "JPY", change: 210.5, changePercent: 0.42, previousClose: 49_912.95,
    changeSessionDate: "2026-11-30", marketState: "CLOSED", lastUpdated: Date.parse("2026-11-30T06:15:00Z"), stale: true,
    exchangeName: "OSAKA", listingExchangeName: "OSAKA",
  } as Quote;
  const marketData = { getQuotesBatch: async (targets: Array<{ symbol: string }>) => targets.map((target) => ({ target, quote: target.symbol === nikkei.symbol ? nikkei : null })) };
  const session = async (now: string) => {
    setSystemTime(new Date(now));
    try {
      const report = await worldIndicesHeadless.load({} as never, { marketData } as never);
      const section = report.sections!.find((entry) => entry.rows.some((row) => row.symbol === nikkei.symbol))!;
      const row = section.rows.find((entry) => entry.symbol === nikkei.symbol)!;
      const column = section.columns!.find((entry) => entry.key === "marketState")!;
      return [row.stale, row.marketState, column.format!(row.marketState, row)];
    } finally {
      setSystemTime();
    }
  };
  // Tue 1 Dec 2026 at 10:00 and 17:00 Tokyo: JPX open, then closed.
  expect(await session("2026-12-01T01:00:00Z")).toEqual([true, "REGULAR", "OPEN · STALE"]);
  expect(await session("2026-12-01T08:00:00Z")).toEqual([true, "CLOSED", "CLOSED · STALE"]);
});

test("World Indices shows the delayed previous close as open, then warns on the rows and footer when overdue", async () => {
  const board = new Map<string, BoardQuoteState>();
  for (const [symbol, venue, stale] of [["^NSEI", "NSE", false], ["^BSESN", "BSE", true]] as const) {
    const quote: Quote = {
      symbol, price: 25000, currency: "INR", change: 100, changePercent: 0.4, dataSource: "delayed",
      exchangeName: venue, marketState: stale ? "CLOSED" : undefined, lastUpdated: Date.parse("2026-12-03T10:00:00Z"), stale,
    };
    board.set(symbol, { quote, loading: false, error: null, stale });
  }
  const marketData = { getQuotesBatch: async (targets: Array<{ symbol: string }>) => targets.map((target) => ({ target, quote: board.get(target.symbol)?.quote ?? null })) };

  for (const [time, stale] of [["2026-12-04T03:55:00Z", false], ["2026-12-04T04:25:00Z", true]] as const) {
    const now = Date.parse(time);
    setSystemTime(now);
    try {
      const displayed = worldIndexDisplayQuotes(board, now);
      const status = quoteBoardStatus(displayed);
      expect(status.stale).toBe(stale ? 2 : 0);
      expect(quoteBoardFooterInfo(status).find((segment) => segment.id === "stale")?.parts)
        .toEqual(stale ? [{ text: "2 stale", tone: "warning" }] : undefined);
      const report = await worldIndicesHeadless.load({} as never, { marketData } as never);
      const rows = report.sections!.flatMap((section) => section.rows);
      for (const [symbol, state] of displayed) {
        const cell = renderQuoteBoardCell("status", state, { now, formatPrice: String, formatChange: String });
        expect(cell.text).toBe(stale ? "!" : "●");
        if (!stale) expect(cell.value).toBe("OPEN");
        expect(rows.find((row) => row.symbol === symbol)).toMatchObject({ price: state.quote!.price, stale, marketState: "REGULAR" });
      }
    } finally {
      setSystemTime();
    }
  }
  const failed = new Map([["^BSESN", { ...board.get("^BSESN")!, error: "Quote refresh timed out" }]]);
  expect(quoteBoardStatus(worldIndexDisplayQuotes(failed, Date.parse("2026-12-04T03:55:00Z"))).stale).toBe(1);
});

test("a board's footer icon says how many quotes did not load, and calls a saved copy failed only once it is", () => {
  // A session under way: "now" is a stale time for the dollar index through its evening break, weekends and holidays.
  setSystemTime(Date.parse("2026-12-30T15:00:00Z"));
  try {
    const warningsOf = (quotes: BoardQuoteMap) => {
      const { info } = combinePaneFooterRegistrations(new Map([["board", { info: quoteBoardFooterInfo(quoteBoardStatus(worldIndexDisplayQuotes(quotes))) }]]));
      const icon = info.find((segment) => segment.id === PANE_WARNINGS_ID);
      return { notes: icon?.notes, tone: icon?.parts[0]!.tone, row: info.filter((segment) => !segment.icon).map((segment) => segment.id) };
    };
    const quoted = (symbol: string): Quote => ({ symbol, price: 100, currency: "USD", change: 1, changePercent: 1, lastUpdated: Date.now(), marketState: "REGULAR" });
    const unavailable = (count: number) => new Map(WORLD_INDICES.map(({ symbol }, index): [string, BoardQuoteState] => [symbol, index < count
      ? { quote: null, loading: false, error: "Quote unavailable", stale: false } : { quote: quoted(symbol), loading: false, error: null, stale: false }]));
    expect(warningsOf(unavailable(14))).toEqual({ notes: ["14 quotes could not be loaded."], tone: "warning", row: [] });
    expect(warningsOf(unavailable(1))).toEqual({ notes: ["1 quote could not be loaded."], tone: "warning", row: [] });
    expect(warningsOf(unavailable(0))).toEqual({ notes: undefined, tone: undefined, row: [] });

    const saved = quoteServedFromSavedCopy({ ...quoted("^GSPC"), lastUpdated: Date.parse("2026-12-24T18:00:00Z") }, Date.parse("2026-12-24T18:05:00Z"));
    const board = (loading: boolean): BoardQuoteMap => new Map([
      ["^GSPC", { quote: saved, loading, error: null, stale: false }], ["^DJI", { quote: quoted("^DJI"), loading: false, error: null, stale: false }]]);
    const opening = warningsOf(board(true));
    expect(opening).toMatchObject({ tone: "muted", row: ["loading"] });
    expect(opening.notes).toEqual([expect.stringMatching(/^This pane shows a saved copy from .* until it has refreshed\.$/)]);
    const failed = warningsOf(board(false));
    expect(failed).toMatchObject({ tone: "warning", row: [] });
    expect(failed.notes).toEqual([expect.stringMatching(/^This pane could not refresh, so it shows a saved copy from /)]);
    // The feed opens on the same copy: once the board's own load answered, a market that is closed no longer shows one.
    const answered: BoardQuoteState = { quote: { ...quoted("^GSPC"), lastUpdated: saved.lastUpdated }, loading: false, error: null, stale: false, answeredAt: Date.now() };
    expect(overlayStreamQuote(answered, saved)).toBe(answered);
    expect(overlayStreamQuote({ ...answered, answeredAt: undefined }, saved).quote).toBe(saved);
  } finally {
    setSystemTime();
  }
});

test("World Indices keeps post-lunch Tokyo unflagged until overdue and shows Shanghai as LUNCH during its break", async () => {
  const nky: Quote = {
    symbol: "^N225", price: 39_100, currency: "JPY", change: 120, changePercent: 0.31, dataSource: "delayed",
    providerId: "gloomberb-cloud", exchangeName: "OSAKA", listingExchangeName: "OSAKA", instrumentType: "INDEX",
    marketState: "REGULAR", lastUpdated: Date.parse("2026-12-07T02:30:00Z"), stale: true,
  };
  const shcomp: Quote = {
    symbol: "000001.SS", price: 3_400, currency: "CNY", change: -5, changePercent: -0.15, dataSource: "delayed",
    providerId: "gloomberb-cloud", exchangeName: "SSE", listingExchangeName: "SSE", instrumentType: "INDEX",
    marketState: "REGULAR", lastUpdated: Date.parse("2026-12-07T03:30:00Z"), stale: false,
  };
  const board: BoardQuoteMap = new Map([
    [nky.symbol, { quote: nky, loading: false, error: null, stale: true }],
    [shcomp.symbol, { quote: shcomp, loading: false, error: null, stale: false }],
  ]);
  const marketData = { getQuotesBatch: async (targets: Array<{ symbol: string }>) => targets.map((target) => ({ target, quote: board.get(target.symbol)?.quote ?? null })) };

  // 2026-12-07 03:34 UTC = 12:34 JST (Tokyo 4m after lunch reopen) and 11:34 CST (Shanghai inside 11:30-13:00 break).
  const atReopen = Date.parse("2026-12-07T03:34:00Z");
  setSystemTime(atReopen);
  try {
    const displayed = worldIndexDisplayQuotes(board, atReopen);
    const status = quoteBoardStatus(displayed);
    expect(status.stale).toBe(0);
    expect(quoteBoardFooterInfo(status).find((segment) => segment.id === "stale")).toBeUndefined();
    const nkyCell = renderQuoteBoardCell("status", displayed.get(nky.symbol), { now: atReopen, formatPrice: String, formatChange: String });
    expect(nkyCell).toMatchObject({ text: "●", value: "OPEN" });
    const shCell = renderQuoteBoardCell("status", displayed.get(shcomp.symbol), { now: atReopen, formatPrice: String, formatChange: String });
    expect(shCell).toMatchObject({ text: "◐", value: "LUNCH" });
    expect(renderQuoteBoardCell("status", displayed.get(shcomp.symbol), { now: atReopen, sessionText: true, formatPrice: String, formatChange: String }).text).toBe("LUNCH");
    expect(formatQuoteSessionAsOf(nky, atReopen)).not.toBeNull();

    const report = await worldIndicesHeadless.load({} as never, { marketData } as never);
    const rows = report.sections!.flatMap((section) => section.rows);
    expect(rows.find((row) => row.symbol === nky.symbol)).toMatchObject({ stale: false, marketState: "REGULAR" });
    expect(rows.find((row) => row.symbol === shcomp.symbol)).toMatchObject({ stale: false, marketState: "LUNCH" });
  } finally {
    setSystemTime();
  }

  // 2026-12-07 04:10 UTC = 13:10 JST (Tokyo overdue) and 12:10 CST (Shanghai still on break).
  const atOverdue = Date.parse("2026-12-07T04:10:00Z");
  setSystemTime(atOverdue);
  try {
    const displayed = worldIndexDisplayQuotes(board, atOverdue);
    const status = quoteBoardStatus(displayed);
    expect(status.stale).toBe(1);
    expect(quoteBoardFooterInfo(status).find((segment) => segment.id === "stale")?.parts)
      .toEqual([{ text: "^N225 stale", tone: "warning" }]);
    expect(renderQuoteBoardCell("status", displayed.get(nky.symbol), { now: atOverdue, formatPrice: String, formatChange: String }).text).toBe("!");
    expect(renderQuoteBoardCell("status", displayed.get(shcomp.symbol), { now: atOverdue, formatPrice: String, formatChange: String })).toMatchObject({ text: "◐", value: "LUNCH" });
    expect(formatQuoteSessionAsOf(nky, atOverdue)).toBeNull();

    const report = await worldIndicesHeadless.load({} as never, { marketData } as never);
    const rows = report.sections!.flatMap((section) => section.rows);
    expect(rows.find((row) => row.symbol === nky.symbol)).toMatchObject({ stale: true, marketState: "REGULAR" });
    expect(rows.find((row) => row.symbol === shcomp.symbol)).toMatchObject({ stale: false, marketState: "LUNCH" });
  } finally {
    setSystemTime();
  }
});

// At 80 columns the header showed `Hang Seng 22,902 +0.92%` with HKEX shut, a level that read as live.
test("a closed market's header keeps its bare state beside the level before the move, in the terminal only", () => {
  // `closed ` and `Hang Seng 24,533 +0.92% `, the move 7 of its cells.
  const closed = { quoteWidth: 24, quoteMoveWidth: 7, stateWidths: { full: 12, short: 12, bare: 7 }, detailWidth: 0 };
  expect(resolveMarketSummaryFit({ available: 24, ...closed })).toEqual({ showQuote: true, showQuoteMove: true, state: null, showDetail: false });
  expect(resolveMarketSummaryFit({ available: 24, ...closed, stateOverMove: true })).toEqual({ showQuote: true, showQuoteMove: false, state: "bare", showDetail: false });
  // With room for both, the move stays and the state takes its longer form.
  expect(resolveMarketSummaryFit({ available: 36, ...closed, stateOverMove: true })).toEqual({ showQuote: true, showQuoteMove: true, state: "full", showDetail: false });
  // The terminal gives that state its 24 columns at 80; the desktop, whose bold state runs wider than its cells, does not.
  expect(resolveHeaderPromptGeometry({ termWidth: 80 }).marketColumns).toBe(24);
  expect(resolveHeaderPromptGeometry({ termWidth: 80, nativePaneChrome: true }).marketColumns).toBe(21);
  expect(resolveHeaderPromptGeometry({ termWidth: 80, nativePaneChrome: true, allowMarketExpansion: false }).marketColumns).toBe(21);
});

test("only cash indices without pre-market prints read as CLOSED during pre-market", async () => {
  const spx: Quote = {
    symbol: "^GSPC", price: 7405.98, currency: "USD", change: 4.72, changePercent: 0.06, previousClose: 7401.26,
    instrumentType: "INDEX", marketState: "PRE", exchangeName: "SNP", listingExchangeName: "SNP",
    lastUpdated: Date.parse("2026-12-03T21:39:21Z"),
  };
  const now = Date.parse("2026-12-04T11:30:00Z");
  expect(quoteSessionLabel(spx, now)).toBe("CLOSED");
  expect(quoteMarketStateLabel(spx, now)).toBe("CLOSED");
  for (const marketState of ["PRE", "PREPRE"] as const) {
    expect(indexLevelMarketState({ ...spx, marketState })).toBe("CLOSED");
    expect(indexLevelMarketState({ ...spx, marketState, preMarketPrice: 7406 })).toBe(marketState);
    for (const instrumentType of ["EQUITY", "ETF", "FUTURE"]) {
      expect(indexLevelMarketState({ ...spx, marketState, instrumentType })).toBe(marketState);
    }
  }
  const marketData = { getQuotesBatch: async (targets: Array<{ symbol: string }>) => targets.map((target) => ({ target, quote: target.symbol === spx.symbol ? spx : null })) };
  const report = await worldIndicesHeadless.load({} as never, { marketData } as never);
  const spxRow = report.sections!.flatMap((section) => section.rows).find((row) => row.symbol === "^GSPC")!;
  expect(spxRow.marketState).toBe("CLOSED");
});

test("history-repaired closed index moves stay stable over stream", async () => {
  // Real history-repaired closed index quote produced by PreviousCloseDates from daily history bars (never hand-seeded),
  // flowing through normalization, canonical resolution, contribution merge, and quote-board overlay:
  const closedAt = Date.parse("2026-12-04T05:15:00Z");
  const rawUnrepairedAxjo: Quote = {
    symbol: "^AXJO", providerId: "gloomberb-cloud", listingExchangeName: "ASX", exchangeName: "ASX",
    price: 9161.9, currency: "AUD", change: 95.8, changePercent: 1.06,
    previousClose: 9066.1, changeSessionDate: "2026-12-04", instrumentType: "INDEX", marketState: "CLOSED",
    lastUpdated: closedAt,
  };
  const listing = { symbol: "^AXJO", exchange: "ASX" };
  const closeDates = new PreviousCloseDates(async () => [
    { date: new Date("2026-12-03T00:00:00Z"), close: 9121.6 },
    { date: new Date("2026-12-04T00:00:00Z"), close: 9161.9 },
  ]);
  await closeDates.settle([{ quote: rawUnrepairedAxjo, listing }], { waitMs: 1_000 });
  const repaired = closeDates.known(rawUnrepairedAxjo, listing);
  expect(repaired).toMatchObject({ previousClose: 9121.6, previousCloseDate: "2026-12-03", previousCloseSource: "history" });
  expect(repaired.change).toBeCloseTo(40.3, 2);

  const repairedInput = normalizeQuoteContribution(repaired)!;
  const resolved = resolveCanonicalQuote(upsertQuoteContributionMap(undefined, repairedInput), Date.parse("2026-12-04T11:30:00Z")).quote!;
  expect(resolved).toMatchObject({ previousClose: 9121.6, previousCloseDate: "2026-12-03", previousCloseSource: "history" });

  // Same-session, same-print unrepaired stream snapshot must keep the repaired baseline (while preserving stream metadata).
  const sameSessionUnrepaired: Quote = {
    ...rawUnrepairedAxjo,
    receivedAt: Date.parse("2026-12-04T11:34:00Z"),
  };
  const mergedSameSession = mergeQuoteContribution(repairedInput, sameSessionUnrepaired);
  expect(mergedSameSession).toMatchObject({ previousClose: 9121.6, previousCloseDate: "2026-12-03", previousCloseSource: "history" });
  const base: BoardQuoteState = { quote: resolved, loading: false, error: null, stale: false };
  const overlaidSameSession = overlayStreamQuote(base, sameSessionUnrepaired).quote!;
  expect(overlaidSameSession).toMatchObject({
    previousClose: 9121.6, previousCloseDate: "2026-12-03", previousCloseSource: "history",
    receivedAt: Date.parse("2026-12-04T11:34:00Z"),
  });
  expect(overlaidSameSession.change).toBeCloseTo(40.3, 2);

  // Flat session roll: changeSessionDate advances with unchanged price/time and a new previousClose omitting previousCloseSource.
  // Both mergeQuoteContribution and overlayStreamQuote must take the new session's close and clear stale history provenance.
  const flatSessionRoll: Quote = {
    ...rawUnrepairedAxjo, changeSessionDate: "2026-12-05",
    previousClose: 9161.9, change: 0, changePercent: 0,
  };
  const mergedRoll = mergeQuoteContribution(repairedInput, flatSessionRoll);
  expect(mergedRoll).toMatchObject({ changeSessionDate: "2026-12-05", previousClose: 9161.9, change: 0 });
  expect(mergedRoll.previousCloseSource).toBeUndefined();
  expect(mergedRoll.previousCloseDate).toBeUndefined();
  const overlaidRoll = overlayStreamQuote(base, flatSessionRoll).quote!;
  expect(overlaidRoll).toMatchObject({ changeSessionDate: "2026-12-05", previousClose: 9161.9, change: 0 });
  expect(overlaidRoll.previousCloseSource).toBeUndefined();
  const rolledBase = { ...base, quote: { ...flatSessionRoll, previousCloseSource: "history" as const } };
  expect(overlayStreamQuote(rolledBase, sameSessionUnrepaired)).toBe(rolledBase);
  const answeredAt = closedAt + 60_000;
  const staleStream = (quote: Quote): Quote => ({ ...quote, stale: true, receivedAt: closedAt });
  expect(overlayStreamQuote({ ...base, answeredAt }, staleStream(flatSessionRoll)).quote).toMatchObject({
    changeSessionDate: "2026-12-05", previousClose: 9161.9, stale: false,
  });
  const answeredRoll = { ...rolledBase, answeredAt };
  expect(overlayStreamQuote(answeredRoll, staleStream(sameSessionUnrepaired))).toBe(answeredRoll);

  // Same-session newer print whose incoming close changed without the history marker must also clear previousCloseSource.
  const newerChangedClose = mergeQuoteContribution(repairedInput, {
    ...rawUnrepairedAxjo, lastUpdated: closedAt + 60_000, price: 9165.0,
    previousClose: 9125.0,
  });
  expect(newerChangedClose.previousClose).toBe(9125.0);
  expect(newerChangedClose.previousCloseSource).toBeUndefined();
});

test("weekend quote books never read after-hours outside extended hours, and extended print timestamps carry the calendar date", () => {
  const saturday = Date.parse("2026-12-05T16:00:00Z");
  const duringFridayAfterHours = Date.parse("2026-12-05T00:59:30Z");
  const tlt: Quote = {
    symbol: "TLT", currency: "USD", price: 87.90, change: -0.71, changePercent: -0.80,
    previousClose: 88.87, regularClose: 88.16, regularCloseSessionDate: "2026-12-04",
    changeSessionDate: "2026-12-04",
    postMarketPrice: 87.90, postMarketChange: -0.26, postMarketChangePercent: -0.29,
    bid: 87.98, ask: 88.08, bidAskTime: Date.parse("2026-12-05T00:59:00Z"),
    dataSource: "delayed", marketState: "POSTPOST", listingExchangeName: "NASDAQ",
    lastUpdated: Date.parse("2026-12-05T00:48:00Z"),
  };
  const spy: Quote = { ...tlt, symbol: "SPY", listingExchangeName: "ARCA", bidAskTime: Date.parse("2026-12-05T01:00:00Z") };

  // On Saturday afternoon (outside extended hours), both 00:59 UTC (19:59 ET) and 01:00 UTC (20:00 ET) read "last quote", never "after-hours".
  expect(quoteBookTimeParts(tlt, saturday)).toEqual(["Sat 5 Dec 2026 00:59 UTC", "last quote", "delayed"]);
  expect(quoteBookTimeParts(spy, saturday)).toEqual(["Sat 5 Dec 2026 01:00 UTC", "last quote", "delayed"]);
  // During actual Friday after-hours (19:59:30 ET), the 19:59 ET book reads "after-hours".
  expect(quoteBookTimeParts(tlt, duringFridayAfterHours)).toEqual(["Sat 5 Dec 2026 00:59 UTC", "after-hours", "delayed"]);
  // After-hours and closed-session timestamps always carry the calendar date and 4-digit year, even on the same UTC day.
  expect(formatExtendedPrintAsOf(tlt, saturday)).toBe("Sat 5 Dec 2026 00:48 UTC");
  expect(formatQuoteSessionAsOf(tlt, saturday)).toBe("CLOSED · Fri 4 Dec 2026 21:00 UTC");
});

test("getRegularSessionDisplay omits change and percent when changeBasis is none", () => {
  const dormant: Quote = {
    symbol: "TIO=F",
    currency: "USD",
    price: 161.91,
    change: 28.09,
    changePercent: 20.99,
    changeBasis: "none",
    stale: true,
    marketState: "CLOSED",
    lastUpdated: Date.parse("2021-08-26T21:00:00Z"),
  };
  expect(getRegularSessionDisplay(dormant)).toEqual({ price: 161.91 });
});

test("an overnight print leaves every sector fund on the last regular close and its move, however the quote is dated", async () => {
  // Monday 14 Dec 2026's closes, Friday's before them, and what each fund printed since, as read at 22:50 New York.
  const funds = [
    ["XLK", 156.07, 153.19, 154.15, "2026-12-15T03:22:19Z"], ["XLV", 179.46, 178.4, 179.15, "2026-12-15T03:03:23Z"],
    ["XLF", 54.31, 53.66, 54.051, "2026-12-15T03:18:31Z"], ["XLY", 115.27, 115.43, 115.43, "2026-12-14T21:11:59Z"],
    ["XLC", 110.98, 108.85, 109.6, "2026-12-15T03:13:18Z"], ["XLI", 163.53, 162.15, 162.33, "2026-12-14T21:57:59Z"],
    ["XLP", 89.28, 89.05, 89.57, "2026-12-15T03:12:17Z"], ["XLE", 58.82, 58.28, 58.47, "2026-12-15T03:22:35Z"],
    ["XLU", 41.81, 42.15, 42.45, "2026-12-15T03:21:34Z"], ["XLRE", 43.57, 43.54, 43.6, "2026-12-15T00:10:59Z"],
    ["XLB", 49.86, 49.1, 49.15, "2026-12-14T23:57:59Z"],
  ] as const;
  const overnight = (at: string) => Date.parse(at) >= Date.parse("2026-12-15T01:00:00Z");
  // The completed session's dating, and the next session's some copies carried for a print after 20:00 New York.
  const quoteOf = ([symbol, friday, close, print, at]: (typeof funds)[number], nextSession: boolean): Quote => {
    const from = nextSession && overnight(at) ? close : friday;
    return {
      symbol, currency: "USD", instrumentType: "ETF", listingExchangeName: "ARCA", exchangeName: "ARCA", dataSource: "delayed",
      marketState: "POSTPOST", price: print, previousClose: from, change: print - from, changePercent: (print / from - 1) * 100,
      changeSessionDate: nextSession && overnight(at) ? "2026-12-15" : "2026-12-14",
      regularClose: close, regularCloseSessionDate: "2026-12-14", regularChange: close - friday,
      regularChangePercent: (close / friday - 1) * 100, lastUpdated: Date.parse(at),
    } as Quote;
  };
  const history = (friday: number, close: number): PricePoint[] => [
    { date: new Date("2026-12-11T00:00:00Z"), close: friday }, { date: new Date("2026-12-14T00:00:00Z"), close },
  ];
  const { loadSectorRows } = await import("../../plugins/builtin/markets/sectors/client");
  const { getSectorCollection } = await import("../../plugins/builtin/markets/sectors/sector-data");
  const sectors = getSectorCollection("sectors").items;
  // Three reads a minute apart, the same fund dated either way from one read to the next.
  const loads = [(index: number) => index % 2 === 0, () => true, () => false];
  const boards = [];
  for (const nextSession of loads) {
    const quotes = new Map(funds.map((fund, index) => [fund[0], quoteOf(fund, nextSession(index))]));
    const provider = {
      getQuotesBatch: async (targets: Array<{ symbol: string }>) =>
        targets.map((target) => ({ target, quote: quotes.get(target.symbol) ?? null })),
      getQuote: async () => { throw new Error("every fund is in the batch"); },
      getPriceHistory: async (symbol: string) => {
        const fund = funds.find(([etf]) => etf === symbol)!;
        return history(fund[1], fund[2]);
      },
    } as unknown as DataProvider;
    const rows = await loadSectorRows(sectors, provider);
    boards.push(rows.map(({ etf, row }) => ({
      etf, price: row?.price, changePercent: row?.changePercent, quoteIssue: row?.quoteIssue,
      session: row?.quoteSessionDate, extended: row?.extendedSession ?? null, extendedPrice: row?.extendedPrice ?? null,
    })));
  }
  for (const [symbol, friday, close, print] of funds) {
    const row = boards[0]!.find((entry) => entry.etf === symbol)!;
    expect(row).toMatchObject({ price: close, quoteIssue: null, session: "2026-12-14" });
    expect(row.changePercent).toBeCloseTo((close / friday - 1) * 100, 8);
    // The print after the close is in its own column, never under LAST and 1D.
    expect(row).toMatchObject(print === close ? { extended: null } : { extended: "POST", extendedPrice: print });
  }
  expect(boards[1]).toEqual(boards[0]!);
  expect(boards[2]).toEqual(boards[0]!);

  // The same reading on a quote any board shows, and the overnight session's own print in its column.
  const xlk = quoteOf(funds[0], true);
  expect(getRegularSessionDisplay(xlk)).toMatchObject({ price: 153.19, change: 153.19 - 156.07 });
  expect(getExtendedSessionDisplay(xlk)).toMatchObject({ session: "POST", price: 154.15 });
  const { sectorExtendedSessions, sectorExtendedFields, sectorQuoteSessionDate } = await import("../../plugins/builtin/markets/sectors/sector-model");
  expect(sectorQuoteSessionDate(xlk)).toBe("2026-12-14");
  const proOvernight = { ...quoteOf(funds[0], false), overnightPrice: 154.15, overnightPriceKind: "trade" } as Quote;
  expect(getRegularSessionDisplay(proOvernight)).toMatchObject({ price: 153.19 });
  const fields = sectorExtendedFields(proOvernight);
  expect(fields).toMatchObject({ extendedSession: "OVERNIGHT", extendedPrice: 154.15 });
  expect(sectorExtendedSessions([fields])).toEqual(["OVERNIGHT"]);
  // Dated to the next session without the close's move, the close stands with no move from itself.
  const unmoved = { ...xlk, regularChange: undefined, regularChangePercent: undefined } as Quote;
  expect(getRegularSessionDisplay(unmoved)).toEqual({ price: 153.19 });
});
