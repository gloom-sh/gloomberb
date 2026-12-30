import { expect, setSystemTime, test } from "bun:test";
import { DOLLAR_INDEX_SYMBOL } from "../../../../market-data/market/dollar-index-sessions";
import type { Quote } from "../../../../types/financials";
import { quoteBoardStatus, type BoardQuoteMap } from "../../shared/use-quote-board";
import { dollarIndexQuoteStatus } from "./dollar-index";
import { worldIndicesHeadless } from "./headless";
import { worldIndexDisplayQuotes } from "./model";

const delayedQuote = (stamp: string): Quote => ({
  symbol: DOLLAR_INDEX_SYMBOL, price: 106.772, currency: "USD", change: NaN, changePercent: NaN, changeBasis: "none",
  dataSource: "delayed", providerId: "gloomberb-cloud", exchangeName: "ICE FUTURES", lastUpdated: Date.parse(stamp),
});

test.each([
  ["2026-12-29", "-05:00"],
  ["2026-07-14", "-04:00"],
])("the dollar index stops aging at the last print and waits at the close on %s", (day, offset) => {
  const stamp = (time: string) => `${day}T${time}${offset}`;
  const close = delayedQuote(stamp("18:04:59"));
  const statusAt = (time: string, quote = close) => dollarIndexQuoteStatus(quote.symbol, quote, Date.parse(stamp(time)));

  expect(statusAt("18:04:00")).toEqual({ marketState: "REGULAR", stale: true }); // The close is still in the future.
  expect(statusAt("18:04:59")).toEqual({ marketState: "REGULAR", stale: false });
  for (const time of ["18:31:00", "19:16:00", "19:35:00", "19:46:00", "20:09:59"]) {
    expect(statusAt(time)).toEqual({ marketState: "CLOSED", stale: false });
  }
  expect(statusAt("20:06:00", delayedQuote(stamp("19:46:00")))).toEqual({ marketState: "REGULAR", stale: false });
  expect(statusAt("20:10:00", delayedQuote(stamp("19:46:00")))).toEqual({ marketState: "REGULAR", stale: false });
  expect(statusAt("20:10:00")).toEqual({ marketState: "REGULAR", stale: true });
  expect(statusAt("15:00:00", delayedQuote(stamp("14:00:00")))).toEqual({ marketState: "REGULAR", stale: true });
  expect(statusAt("18:40:00", delayedQuote(stamp("17:00:00")))).toEqual({ marketState: "CLOSED", stale: true });
  expect(statusAt("19:35:00", { ...close, stale: true })).toEqual({ marketState: "CLOSED", stale: true });
});

test.each([
  ["Friday evening", "2026-12-18T20:00:00-05:00", "2026-12-18T16:59:59-05:00", "CLOSED", false],
  ["Saturday", "2026-12-19T12:00:00-05:00", "2026-12-18T16:59:59-05:00", "CLOSED", false],
  ["Sunday waiting", "2026-12-20T19:20:00-05:00", "2026-12-18T16:59:59-05:00", "CLOSED", false],
  ["Sunday early print", "2026-12-20T18:23:00-05:00", "2026-12-20T18:02:00-05:00", "REGULAR", false],
  ["Sunday overdue", "2026-12-20T19:25:00-05:00", "2026-12-18T16:59:59-05:00", "REGULAR", true],
  ["Thanksgiving", "2026-11-26T16:00:00-05:00", "2026-11-25T23:59:00-05:00", "CLOSED", false],
  ["Black Friday", "2026-11-27T16:00:00-05:00", "2026-11-27T13:00:00-05:00", "CLOSED", false],
  ["Christmas Eve pause", "2026-12-24T08:00:00-05:00", "2026-12-23T23:58:00-05:00", "CLOSED", false],
  ["Christmas Eve noon stall", "2026-12-24T12:00:00-05:00", "2026-12-24T10:00:00-05:00", "REGULAR", true],
  ["Christmas Eve close", "2026-12-24T15:00:00-05:00", "2026-12-24T13:00:00-05:00", "CLOSED", false],
  ["Christmas Day", "2026-12-25T12:00:00-05:00", "2026-12-24T13:00:00-05:00", "CLOSED", false],
  ["New Year's Eve session starts", "2026-12-30T19:46:00-05:00", "2026-12-30T18:04:59-05:00", null, false],
  ["New Year's Eve current", "2026-12-31T12:00:00-05:00", "2026-12-31T11:40:00-05:00", null, false],
  ["New Year's Eve old", "2026-12-31T15:00:00-05:00", "2026-12-31T13:00:00-05:00", null, true],
  ["New Year's Day", "2027-01-01T12:00:00-05:00", "2026-12-31T18:04:59-05:00", null, true],
] as const)("the dollar index handles %s", (_label, now, observed, marketState, stale) => {
  expect(dollarIndexQuoteStatus(DOLLAR_INDEX_SYMBOL, delayedQuote(observed), Date.parse(now))).toEqual({ marketState, stale });
});

test("WEI reports the dollar index observation and the board footer warns only once it is overdue", async () => {
  const quote: Quote = {
    ...delayedQuote("2026-12-29T18:04:59-05:00"),
    marketState: "REGULAR",
    indexSession: {
      timeZone: "America/New_York",
      current: { start: Date.parse("2026-12-29T00:00:00Z"), end: Date.parse("2026-12-29T23:59:00Z") },
      regular: [],
    },
  };
  const board: BoardQuoteMap = new Map([[quote.symbol, { quote, stale: false, error: null, loading: false }]]);
  const marketData = {
    getQuotesBatch: async (targets: Array<{ symbol: string }>) =>
      targets.map((target) => ({ target, quote: target.symbol === quote.symbol ? quote : null })),
  };
  for (const [now, marketState, stale] of [
    ["2026-12-29T19:46:00-05:00", "CLOSED", false],
    ["2026-12-29T20:10:00-05:00", "REGULAR", true],
  ] as const) {
    setSystemTime(new Date(now));
    try {
      const status = quoteBoardStatus(worldIndexDisplayQuotes(board));
      expect(status.stale).toBe(stale ? 1 : 0);
      expect(status.staleSymbol).toBe(stale ? quote.symbol : null);
      const report = await worldIndicesHeadless.load({} as never, { marketData } as never);
      const row = report.sections!.flatMap((section) => section.rows).find((entry) => entry?.symbol === quote.symbol);
      expect(row).toMatchObject({
        price: quote.price, lastUpdated: quote.lastUpdated, change: null, changePercent: null, delayMinutes: 20, marketState, stale,
      });
      expect(row?.sessionCalendar).toBeUndefined();
    } finally {
      setSystemTime();
    }
  }
});
