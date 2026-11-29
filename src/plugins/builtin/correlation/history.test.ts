import { afterEach, expect, test, setSystemTime } from "bun:test";
import type { PricePoint, Quote } from "../../../types/financials";
import type { HeadlessPaneContext } from "../../../types/headless";
import { createTestDataProvider } from "../../../test-support/data-provider";
import { correlateDailyCloses, dailyCloses } from "./compute";
import { correlationHeadless, relationshipHeadless } from "./headless";
import { correlationBarFreshness } from "./history";
import { buildRelationshipAnalysis } from "./relationship/model";

const day = "2026-11-27";
const bell = Date.parse(`${day}T18:00:00Z`);
const quote = (symbol: string, price: number, lastUpdated: number, extra: Partial<Quote> = {}): Quote => ({
  symbol, price, lastUpdated, currency: "USD", change: 0, changePercent: 0, ...extra,
});
const cashLeg = (symbol: string, close: number, latest: Quote) => ({
  exchange: "NYSE", points: [{ date: new Date(day), close, partial: true }], quote: latest,
});
const hci = cashLeg("HCI", 185.13, quote("HCI", 185.13, bell, { marketState: "REGULAR" }));
const cb = cashLeg("CB", 381.02, quote("CB", 382.77, Date.parse(`${day}T21:50:00Z`), {
  marketState: "POST", postMarketPrice: 382.77, regularClose: 381.02, regularCloseSessionDate: day,
}));
const leg = (symbol: string, exchange: string, date: string, time: number, extra: Partial<PricePoint> = { partial: true }) => ({
  symbol, exchange, points: [{ date: new Date(date), close: 100, ...extra }], quote: quote(symbol, 100, time, { listingExchangeName: exchange }),
});

afterEach(() => setSystemTime());

test("the verified early close dates the cash prices used without changing the ratio or claiming full bars", () => {
  const now = Date.parse("2026-11-28T15:20:00Z");
  expect(buildRelationshipAnalysis(hci.points, cb.points, 120).latestRatio).toBeCloseTo(0.4859, 4);
  expect(correlationBarFreshness([hci, cb], day, now)).toEqual({
    asOf: "2026-11-27T18:00:00.000Z", basis: "daily bars", note: "regular-session close price verified (not full daily bars)",
  });
  const unconfirmed = { ...cb, quote: { ...cb.quote, regularClose: 380 } };
  expect(correlationBarFreshness([hci, unconfirmed], day, now)).toMatchObject({ note: expect.stringContaining("cash close unconfirmed") });
  expect(correlationBarFreshness([hci, unconfirmed], day, now)?.asOf).toBeUndefined();
  expect(correlationBarFreshness([], day, now)).toBeNull();
});

test("a coin, pair or future still trading keeps its day so far alongside a closed US cash leg", () => {
  const tuesday = "2026-11-24";
  const now = Date.parse(`${tuesday}T21:30:00Z`);
  const close = Date.parse(`${tuesday}T21:00:00Z`);
  const cash = { exchange: "NYSE", points: [{ date: new Date(tuesday), close: 50, partial: true }], quote: quote("SPY", 50.2, close, {
    marketState: "POST", postMarketPrice: 50.2, regularClose: 50, regularCloseSessionDate: tuesday,
  }) };
  const time = Date.parse(`${tuesday}T21:20:00Z`);
  for (const forming of [leg("BTC-USD", "CCC", tuesday, time), leg("ES=F", "CME", tuesday, time)]) {
    expect(correlationBarFreshness([cash, forming], tuesday, now)).toMatchObject({
      asOf: "2026-11-24T21:20:00.000Z", note: expect.stringContaining("today so far"),
    });
  }
  const pair = leg("USDJPY=X", "CCY", tuesday, Date.parse(`${tuesday}T14:50:00Z`));
  expect(correlationBarFreshness([pair], tuesday, Date.parse(`${tuesday}T15:00:00Z`))?.note).toBe("the newest bar is today so far");
  const future = { exchange: "CME", points: [{ date: new Date(day), close: 100, unsettled: true }] };
  expect(correlationBarFreshness([cb, future], day, now)).toMatchObject({ note: expect.stringContaining("not yet settled") });
  expect(correlationBarFreshness([cb, future], day, now)?.asOf).toBeUndefined();
});

test("a Friday coin, pair or future bar still flagged partial on Saturday is not final, not today so far", () => {
  const saturday = Date.parse("2026-11-28T19:24:00Z");
  const fx = leg("USDJPY=X", "CCY", day, Date.parse(`${day}T21:59:00Z`));
  for (const closed of [leg("BTC-USD", "CCC", day, Date.parse(`${day}T23:59:00Z`)), fx, leg("ES=F", "CME", day, Date.parse(`${day}T18:10:00Z`))]) {
    expect(correlationBarFreshness([closed], day, saturday)).toEqual({ basis: "daily bars", note: "the newest bar is not final" });
  }
  // SPY's verified 18:00 close beside the pair's: no 21:59 time from the pair, and no day so far.
  const spy = cashLeg("SPY", 600, quote("SPY", 600, bell + 3_600_000, { marketState: "CLOSED", regularClose: 600, regularCloseSessionDate: day }));
  expect(correlationBarFreshness([spy, fx], day, saturday)).toEqual({
    basis: "daily bars", note: "the newest bar is not final; regular-session close price verified (not full daily bars)",
  });
});

const DAY_MS = 86_400_000;
const dates = (from: string, to: string, keep: (weekday: number) => boolean) => {
  const out: string[] = [];
  for (let time = Date.parse(`${from}T00:00:00Z`); time <= Date.parse(`${to}T00:00:00Z`); time += DAY_MS) {
    if (keep(new Date(time).getUTCDay())) out.push(new Date(time).toISOString().slice(0, 10));
  }
  return out;
};
const history = (keys: string[], seed: number, partialLast: boolean): PricePoint[] => keys.map((key, index) => ({
  date: new Date(`${key}T00:00:00Z`), close: 100 + 5 * Math.sin(index * seed) + index * 0.05,
  ...(partialLast && index === keys.length - 1 ? { partial: true } : {}),
}));
const weekdays = (weekday: number) => weekday > 0 && weekday < 6;
const spyBars = history(dates("2026-08-03", day, weekdays), 1.3, true);
const coinBars = (seed: number) => history(dates("2026-08-01", "2026-11-28", () => true), seed, true);
const saturdayRead = Date.parse("2026-11-28T19:24:00Z");
const listings: Record<string, { bars: PricePoint[]; quote: Quote }> = {
  SPY: { bars: spyBars, quote: quote("SPY", spyBars.at(-1)!.close, bell + 3_600_000, {
    listingExchangeName: "NYSE", marketState: "CLOSED", regularClose: spyBars.at(-1)!.close, regularCloseSessionDate: day,
  }) },
  "BTC-USD": { bars: coinBars(0.7), quote: quote("BTC-USD", coinBars(0.7).at(-1)!.close, saturdayRead - 60_000, { listingExchangeName: "CCC" }) },
  "ETH-USD": { bars: coinBars(2.1), quote: quote("ETH-USD", coinBars(2.1).at(-1)!.close, saturdayRead - 60_000, { listingExchangeName: "CCC" }) },
  // A series with weekend bars only shares no date with SPY.
  WKND: { bars: history(dates("2026-08-01", "2026-11-22", (weekday) => weekday % 6 === 0), 1.9, false), quote: quote("WKND", 1, saturdayRead) },
};
const fxBars = history(dates("2026-08-03", day, weekdays), 0.4, true);
listings["USDJPY=X"] = { bars: fxBars, quote: quote("USDJPY=X", fxBars.at(-1)!.close, Date.parse(`${day}T21:59:00Z`), { listingExchangeName: "CCY", currency: "JPY" }) };
const context = () => ({
  signal: new AbortController().signal,
  config: {} as HeadlessPaneContext["config"],
  apiClient: {} as HeadlessPaneContext["apiClient"],
  marketData: createTestDataProvider({
    getPriceHistory: async (symbol) => listings[symbol]!.bars,
    getQuote: async (symbol) => listings[symbol]!.quote,
  }),
}) satisfies HeadlessPaneContext;
const args = (symbols: string[], options: Record<string, string> = {}) => ({ rawArgument: "", argument: null, symbols, options });

test("CORR is dated by the newest return its pairs use, and only those pairs' listings say what that day's bars are", async () => {
  setSystemTime(new Date(saturdayRead));
  // SPY through Friday and a coin's Saturday bar still forming: the pair ends Friday, at SPY's verified close.
  const mixed = await correlationHeadless.load(args(["SPY", "BTC-USD"]), context());
  expect(mixed.freshness).toEqual({ asOf: day, basis: "daily bars", note: "regular-session close price verified (not full daily bars)" });
  const direct = correlateDailyCloses(dailyCloses(spyBars), dailyCloses(listings["BTC-USD"]!.bars));
  expect(mixed.rows).toEqual([{ left: "SPY", right: "BTC-USD", correlation: direct.correlation, sampleSize: direct.sampleSize }]);
  // Two coins share Saturday: that pair's forming day dates the matrix, whatever SPY's day says.
  const three = await correlationHeadless.load(args(["SPY", "BTC-USD", "ETH-USD"]), context());
  expect(three.freshness).toMatchObject({ asOf: "2026-11-28T19:23:00.000Z", note: "the newest bar is today so far" });
  // No shared return: nothing to date, and no bar to describe.
  expect((await correlationHeadless.load(args(["SPY", "WKND"]), context())).freshness).toEqual({ asOf: null });
});

test("GR on Saturday dates SPY's cash close with a pair's Friday bar as not final, never by the pair's 21:59 quote", async () => {
  setSystemTime(new Date(saturdayRead));
  const report = await relationshipHeadless.load(args(["SPY", "USDJPY=X"], { range: "1Y" }), context());
  expect(report.freshness).toEqual({ basis: "daily bars", note: "the newest bar is not final; regular-session close price verified (not full daily bars)" });
  const stats = report.stats as Array<{ key: string; value: number }>;
  expect(stats.find(({ key }) => key === "latestRatio")?.value).toBeCloseTo(spyBars.at(-1)!.close / fxBars.at(-1)!.close, 10);
});
