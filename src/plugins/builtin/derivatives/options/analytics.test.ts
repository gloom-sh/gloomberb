import { expect, setSystemTime, test } from "bun:test";
import type { OptionContract, OptionsChain, PricePoint } from "../../../../types/financials";
import { valueOption } from "../../shared/volatility";
import { getExtendedSessionDisplay } from "../../../../market-data/market/status";
import { createTestQuote } from "../../../../test-support/data-provider";
import { draftFromParams } from "../options-calculator/model";
import { optionsCalculatorHeadless } from "../options-calculator/headless";
import { loadCalculatorSurfaceVol } from "../options-calculator/surface";
import { formatOptionCellText } from "./table";
import { optionsHeadless } from "./headless";
import { volSurfaceHeadless } from "../vol-surface/headless";
import { loadVolatilitySurface } from "../vol-surface/client";
import { valueChainAtModelSpot } from "../../../../cli/commands/options-chain";
import { screenHv } from "../iv-history/client";
import { projectRichCheap } from "../iv-history/model";
import { reportFailure } from "../../../../cli/pane-functions";
import { deriveHeadlessFreshness, formatFreshnessLine } from "../../../../cli/pane-functions/freshness";
import { headlessReportTables, renderHeadlessPaneText, serializeHeadlessPaneResult } from "../../../../cli/pane-functions/headless";
import { exportEntriesTable, renderReportCsv } from "../../../../cli/report-tables";
import { isUsOptionsSessionOpen } from "../../shared/volatility/live-session";
import { createTestDataProvider } from "../../../../test-support/data-provider";
import { createDefaultConfig } from "../../../../types/config";
import type { HeadlessPaneContext, HeadlessPaneLoadArgs } from "../../../../types/headless";
import { titleCase } from "../../../../components/ui/header-case";
import { buildChainCalcParams } from "./calc-seed";
import { latestOptionSpot, modelSpotExtendedPrint, modelSpotStamp, optionChainValuationTime, optionHeaderSpot, optionModelSpot, vixOptionModelSpot } from "./model-spot";
import { isStaleOptionLast } from "./market-reference";
import { optionsStatBand, optionsSummaryItems } from "./summary-band";
import { statDetailFits } from "../../../../components/ui/stat-grid";
import {
  calculateOptionGreeks,
  calculateOptionsSummary,
  historicalVolatility30d,
  ivSolvedNote,
  IV_UNSOLVED_NOTE,
  solveChainVolatilities,
  type ChainVolatilities,
} from "./analytics";

const NO_VOLS: ChainVolatilities = { valuationTime: 0, byStrike: new Map(), filled: new Set(), forwards: new Map() };

test("options share the after-hours print during the closed span before pre-market", () => {
  const quote = createTestQuote({ symbol: "ETHA", exchangeName: "NASDAQ", marketState: "PREPRE",
    regularClose: 36.45, regularCloseSessionDate: "2026-12-03", price: 36.39,
    lastUpdated: Date.parse("2026-12-04T00:58:00Z") });
  expect(getExtendedSessionDisplay(quote)).toMatchObject({ session: "POST", price: 36.39 });
  expect(latestOptionSpot(quote)).toEqual({ session: "after hours", price: 36.39 });
  expect(latestOptionSpot({ ...quote, marketState: "REGULAR" }).session).toBeNull();
});

test("the VIX closing print is not an after-hours spot", () => {
  const closeAt = Date.parse("2026-12-10T21:15:00Z");
  const now = Date.parse("2026-12-11T00:22:00Z");
  const current = { start: Date.parse("2026-12-10T08:00:00Z"), end: closeAt };
  const indexSession = { timeZone: "America/Chicago", current, regular: [current],
    closedQuote: { asOf: closeAt + 1_000, fetchedAt: now - 60_000 } };
  const quote = createTestQuote({ symbol: "^VIX", instrumentType: "INDEX", exchangeName: "CBOE INDICES",
    marketState: "POST", sessionConfidence: "derived", changeSessionDate: "2026-12-10", price: 26.23,
    postMarketPrice: 26.23, lastUpdated: closeAt + 1_000, indexSession });
  expect(latestOptionSpot(quote)).toEqual({ price: 26.23, session: null });
  const cash = optionHeaderSpot(quote, { basis: "future", price: 24.7949, observedAt: closeAt, valuationTime: closeAt, session: null }, now)!;
  expect(cash).toMatchObject({ price: 26.23, observedAt: closeAt, basis: "close", session: null });
  expect(modelSpotStamp(cash)).toBe("close Thu 10 Dec 2026");
  expect(optionHeaderSpot({ ...quote, marketState: "CLOSED", sessionConfidence: "explicit" }, null, now)).toEqual(cash);
  expect(modelSpotExtendedPrint({ ...quote, postMarketPrice: 26.30 }, cash)).toBeNull();
  expect(optionHeaderSpot({ ...quote, indexSession: { ...indexSession, current: { ...current, end: now + 60_000 } } }, null, now)).toBeNull();
  expect(optionHeaderSpot({ ...quote, indexSession: undefined }, null, now)).toBeNull();
  expect(latestOptionSpot({ ...quote, marketState: "PRE", preMarketPrice: 25.90 })).toEqual({ price: 25.90, session: "pre-market" });

  const spxSession = { start: Date.parse("2026-12-10T14:30:00Z"), end: Date.parse("2026-12-10T21:00:00Z") };
  const spxIndexSession = { timeZone: "America/New_York", current: spxSession, regular: [spxSession],
    closedQuote: { asOf: spxSession.end, fetchedAt: now - 60_000 } };
  const spx = createTestQuote({ symbol: "^GSPC", instrumentType: "INDEX", exchangeName: "SNP", price: 6846.51,
    marketState: "CLOSED", sessionConfidence: "explicit", lastUpdated: spxSession.end, indexSession: spxIndexSession });
  expect(optionHeaderSpot(spx, null, now)).toMatchObject({ price: 6846.51, basis: "close", observedAt: spxSession.end });
});

test("a zero-volume Last well outside either side of the book is stale", () => {
  expect(isStaleOptionLast({ lastPrice: 0.68, volume: 0, bid: 10.25, ask: 11.6 })).toBe(true);
  expect(isStaleOptionLast({ lastPrice: 5.12, volume: 0, bid: 1.49, ask: 2.7 })).toBe(true);
});

test("a Last in or near the book is not stale", () => {
  const tightBook = { volume: 0, bid: 1, ask: 1.02 };
  expect(isStaleOptionLast({ ...tightBook, lastPrice: 1.01 })).toBe(false);
  expect(isStaleOptionLast({ ...tightBook, lastPrice: 1.03 })).toBe(false);
  expect(isStaleOptionLast({ ...tightBook, ask: 1, lastPrice: 0.99 })).toBe(false);
  expect(isStaleOptionLast({ lastPrice: 10, volume: 0, bid: 10.25, ask: 11.6 })).toBe(false);
});

test("a stale Last requires zero session volume and a bid", () => {
  const book = { lastPrice: 5.12, volume: 0, bid: 1.49, ask: 2.7 };
  expect(isStaleOptionLast({ ...book, volume: 1 })).toBe(false);
  expect(isStaleOptionLast({ ...book, bid: 0, ask: 2 })).toBe(false);
});

function contract(
  strike: number,
  impliedVolatility: number,
  volume: number,
  openInterest: number,
): OptionContract {
  return {
    contractSymbol: String(strike),
    strike,
    currency: "USD",
    lastPrice: 1,
    change: 0,
    percentChange: 0,
    volume,
    openInterest,
    bid: 0.95,
    ask: 1.05,
    impliedVolatility,
    inTheMoney: false,
    expiration: Date.UTC(2027, 0, 15) / 1000,
    lastTradeDate: 0,
  };
}

/** Exchange sessions: weekdays from Thursday 1 January 2026, so HV30 annualizes at 252. */
const sessionDate = (index: number) => new Date(Date.UTC(2026, 0, 1 + index + 2 * Math.floor((index + 3) / 5)));

function priceHistory(): PricePoint[] {
  const points: PricePoint[] = [{ date: sessionDate(0), close: 100 }];
  for (let index = 0; index < 30; index += 1) {
    points.push({
      date: sessionDate(index + 1),
      close: points.at(-1)!.close * Math.exp(index % 2 === 0 ? 0.01 : -0.01),
    });
  }
  return points;
}

test("annualizes the latest 30 daily log returns, including persisted dates", () => {
  const expected = Math.sqrt((30 * 0.01 ** 2 / 29) * 252);
  expect(historicalVolatility30d(priceHistory())).toBeCloseTo(expected, 10);
  expect(historicalVolatility30d(priceHistory().map((point) => ({
    ...point,
    date: point.date.toISOString() as unknown as Date,
  })))).toBeCloseTo(expected, 10);
  expect(historicalVolatility30d(priceHistory().slice(1))).toBeNull();
});

test("summarizes the selected expiration without presenting it as whole-chain volume", () => {
  const chain: OptionsChain = {
    underlyingSymbol: "AAPL",
    expirationDates: [Date.UTC(2027, 0, 15) / 1000],
    calls: [contract(100, 0.2, 100, 200), contract(105, 0.3, 200, 400)],
    puts: [contract(100, 0.22, 150, 180), contract(105, 0.4, 300, 420)],
  };
  const summary = calculateOptionsSummary(chain, 101, priceHistory(), { valuationTime: 0, byStrike: new Map([[100, 0.21], [105, 0.3]]), filled: new Set(), forwards: new Map() });

  expect(summary.atmImpliedVolatility).toBeCloseTo(0.21, 10);
  expect(summary.expirationVolume).toBe(750);
  expect(summary.putCallVolumeRatio).toBe(1.5);
  expect(summary.putCallOpenInterestRatio).toBe(1);
  expect(summary.impliedHistoricalRatio).toBeCloseTo(
    summary.atmImpliedVolatility! / summary.historicalVolatility30d!,
    10,
  );
});

// A same-day expiry priced on calendar time, as OVDV and the pricer value it.
// The vendor IVs (trading-time basis, and a 1e-5 placeholder) must not leak in.
test("solves one calendar-time IV per strike from midpoints and ignores vendor IVs", () => {
  const expiration = Date.UTC(2026, 8, 23) / 1000;
  const now = Date.UTC(2026, 8, 23, 16, 0); // 12:00 ET, four hours to the close
  const days = 4 / 24;
  const spot = 769;
  const price = (side: "call" | "put", strike: number) => valueOption({ side, spot, strike,
    daysToExpiry: days, rate: 0.04, volatility: 0.14, dividendYield: 0.04 }).price;
  const quoted = (side: "call" | "put", strike: number, vendorIv: number): OptionContract => {
    const mid = price(side, strike);
    return { ...contract(strike, vendorIv, 10, 10), expiration, bid: mid - 0.005, ask: mid + 0.005 };
  };
  const strikes = [760, 767, 768, 769, 770, 771, 772];
  const chain: OptionsChain = { underlyingSymbol: "SPY", expirationDates: [expiration], asOf: new Date(now).toISOString(),
    calls: strikes.map((strike) => quoted("call", strike, 0.06)),
    puts: [...strikes.map((strike) => quoted("put", strike, strike === 772 ? 1e-5 : 0.06)),
      // Deep in the money, quoted under intrinsic, with no bid on the call: no time value left.
      { ...contract(785, 1e-5, 10, 10), expiration, bid: 15.9, ask: 15.95 }],
  };
  chain.calls.push({ ...contract(785, 0, 10, 10), expiration, bid: 0, ask: 0.01 });

  const volatilities = solveChainVolatilities(chain, spot, 0, now);
  for (const strike of strikes.slice(1)) expect(volatilities.byStrike.get(strike)!).toBeCloseTo(0.14, 2);
  // Out-of-the-money quotes inside the tick: the wing reads off its solved neighbour,
  // not a zero volatility forced by the in-the-money spread.
  expect(volatilities.byStrike.get(760)).toBe(volatilities.byStrike.get(767));
  expect(volatilities.byStrike.get(785)).toBe(volatilities.byStrike.get(772));
  // Those two are read off a neighbour, not solved from a quote, and the solved strikes are not marked.
  expect([...volatilities.filled].sort()).toEqual([760, 785]);
  expect(calculateOptionsSummary(chain, spot, [], volatilities).atmImpliedVolatility).toBeCloseTo(0.14, 2);

  // Parity: equal gamma, and put delta = call delta - 1 at the same strike.
  const greeks = (strike: number, side: "call" | "put") => calculateOptionGreeks(
    (side === "call" ? chain.calls : chain.puts).find((c) => c.strike === strike), side, spot, 0, volatilities);
  const [call772, put772] = [greeks(772, "call")!, greeks(772, "put")!];
  expect(put772.gamma).toBeCloseTo(call772.gamma, 10);
  expect(put772.delta).toBeCloseTo(call772.delta - 1, 10);
  expect(put772.delta).toBeGreaterThan(-0.95);
  // The two-sided put keeps its Greeks; the call nobody bids shows none.
  expect(greeks(785, "put")!.delta).toBeLessThan(greeks(772, "put")!.delta);
  expect(greeks(785, "put")!.delta).toBeCloseTo(-1, 4);
  expect(greeks(785, "call")).toBeUndefined();
});

// SPY 749 on 2026-09-23: a two-sided call next to a 0/0.01 put read delta 1.000 and
// gamma .000 between 748 (.994) and 750 (.993), whose puts bid a cent.
test("a strike without an out-of-the-money bid keeps delta monotonic across the chain", () => {
  const expiration = Date.UTC(2026, 8, 25) / 1000;
  const now = Date.UTC(2026, 8, 23, 16, 0);
  const spot = 767;
  const price = (side: "call" | "put", strike: number) => valueOption({ side, spot, strike,
    daysToExpiry: 2.2, rate: 0.04, volatility: 0.22, dividendYield: 0.04 }).price;
  const quoted = (side: "call" | "put", strike: number): OptionContract => {
    const mid = price(side, strike);
    const bid = Math.max(0, Math.round((mid - 0.07) * 100) / 100);
    return { ...contract(strike, 0, 10, 10), expiration, bid, ask: Math.round((mid + 0.07) * 100) / 100 };
  };
  const strikes = [746, 747, 748, 749, 750, 765, 766, 767, 768, 769];
  const chain: OptionsChain = { underlyingSymbol: "SPY", expirationDates: [expiration], asOf: new Date(now).toISOString(),
    calls: strikes.map((strike) => quoted("call", strike)),
    puts: strikes.map((strike) => strike === 749 ? { ...quoted("put", strike), bid: 0, ask: 0.01 } : quoted("put", strike)) };
  const volatilities = solveChainVolatilities(chain, spot, 0, now);
  const deltas = strikes.map((strike) => calculateOptionGreeks(chain.calls.find((c) => c.strike === strike),
    "call", spot, 0, volatilities)!.delta);
  for (let index = 1; index < deltas.length; index += 1) expect(deltas[index]!).toBeLessThan(deltas[index - 1]!);
  expect(deltas[3]!).toBeLessThan(1);
  expect(calculateOptionGreeks(chain.puts.find((p) => p.strike === 749), "put", spot, 0, volatilities)).toBeUndefined();
});

// SHY 81.53 on 2026-11-30, 18 days out: every out-of-the-money contract is offered 0.00/0.10, and the in-the-money
// quotes' spreads (82P 0.65/2.20) are wider than any time value a 1-3 year Treasury fund's option carries.
test("a chain whose out-of-the-money side nobody bids solves no IV from in-the-money spread noise, and says why", () => {
  const expiration = Date.UTC(2026, 11, 18) / 1000;
  const now = Date.UTC(2026, 10, 30, 21, 0);
  const spot = 81.53;
  const quoted = (strike: number, bid: number, ask: number): OptionContract => ({ ...contract(strike, 0, 0, 10), expiration, bid, ask });
  const chain: OptionsChain = { underlyingSymbol: "SHY", expirationDates: [expiration], asOf: new Date(now).toISOString(),
    calls: [quoted(80, 1.4, 1.65), quoted(81, 0.35, 0.65), quoted(82, 0, 0.1), quoted(83, 0, 0.1)],
    puts: [quoted(80, 0, 0.1), quoted(81, 0, 0.1), quoted(82, 0.65, 2.2), quoted(83, 0.65, 1.9)] };
  const volatilities = solveChainVolatilities(chain, spot, 0.0375, now);
  expect(volatilities.byStrike.size).toBe(0);
  expect(calculateOptionGreeks(chain.puts.find((put) => put.strike === 82), "put", spot, 0.0375, volatilities)).toBeUndefined();
  expect([ivSolvedNote(false, false), ivSolvedNote(false)]).toEqual([IV_UNSOLVED_NOTE, "IV solved from quote mids"]);
});

test("activity totals require each reported contract's input without discarding independent metrics", () => {
  const chain: OptionsChain = {
    underlyingSymbol: "AAPL", expirationDates: [],
    calls: [contract(100, .25, 10, 20)], puts: [contract(100, .25, 0, 0)],
  };
  for (const invalid of [undefined, Number.NaN, Infinity, -1]) {
    const partial = { ...chain, calls: [{ ...chain.calls[0]!, openInterest: invalid }] };
    const summary = calculateOptionsSummary(partial, 100, [], { valuationTime: 0, byStrike: new Map([[100, .25]]), filled: new Set(), forwards: new Map() });
    expect(summary.expirationVolume).toBe(10);
    expect(summary.putCallVolumeRatio).toBe(0);
    expect(summary.putCallOpenInterestRatio).toBeNull();
    // The blank ratio counts what left it blank, so the pane can say so rather than show a bare dash.
    expect(summary.uncounted).toEqual({ volume: 0, openInterest: 1 });
    expect(summary.atmImpliedVolatility).toBe(.25);
  }
  const missingVolume = calculateOptionsSummary({ ...chain, puts: [{ ...chain.puts[0]!, volume: undefined }] }, 100, [], NO_VOLS);
  expect(missingVolume.expirationVolume).toBeNull();
  expect(missingVolume.putCallVolumeRatio).toBeNull();
  expect(missingVolume.putCallOpenInterestRatio).toBe(0);
  expect(missingVolume.uncounted).toEqual({ volume: 1, openInterest: 0 });
  const zero = calculateOptionsSummary({ ...chain, calls: [{ ...chain.calls[0]!, volume: 0, openInterest: 0 }] }, 100, [], NO_VOLS);
  expect(zero.expirationVolume).toBe(0);
  expect(zero.putCallVolumeRatio).toBeNull();
  expect(zero.putCallOpenInterestRatio).toBeNull();
  // Zero calls blank the ratios with every contract counted.
  expect(zero.uncounted).toEqual({ volume: 0, openInterest: 0 });
});


test("rejects bad observations inside the selected HV window instead of bridging them", () => {
  const good = priceHistory();
  const extended = [{ date: new Date(Date.UTC(2025, 11, 31)), close: 100 }, ...good];
  for (const bad of [{ high: 90, low: 110 }, { high: 99 }, { close: 0 }, { close: Number.NaN }]) {
    const points = extended.map((point, i) => i === 15 ? { ...point, ...bad } : point);
    expect(historicalVolatility30d(points)).toBeNull();
    const summary = calculateOptionsSummary({ underlyingSymbol: "AAPL", expirationDates: [], calls: [contract(100, .2, 100, 200)], puts: [] }, 100, points, { valuationTime: 0, byStrike: new Map([[100, .2]]), filled: new Set(), forwards: new Map() });
    expect(summary.historicalVolatilityUnavailableReason).toBeTruthy();
    expect(summary.impliedHistoricalRatio).toBeNull();
    expect(summary.atmImpliedVolatility).toBe(.2);
  }
  // An excluded earlier bad bar cannot contaminate a complete later window.
  expect(historicalVolatility30d([{ ...extended[0]!, high: 90, low: 110 }, ...good])).toBeCloseTo(historicalVolatility30d(good)!, 12);
});

test("deduplicates corrections before selecting 31 observations and retains immutable rejected source data", () => {
  const good = priceHistory();
  expect(historicalVolatility30d(good.slice(1).flatMap((point) => [point, point]))).toBeNull();
  const broken = { ...good[15]!, high: 90, low: 110 };
  const corrected = [...good.slice(0, 15), broken, ...good.slice(16), good[15]!];
  expect(historicalVolatility30d(corrected)).toBeCloseTo(historicalVolatility30d(good)!, 12);
  const chain = { underlyingSymbol: "AAPL", expirationDates: [], calls: [], puts: [] };
  const summary = calculateOptionsSummary(chain, 100, [...good, broken], NO_VOLS);
  expect(summary.historicalVolatility30d).toBeNull();
  const diagnostic = summary.historicalVolatilityIntegrity!;
  expect(diagnostic.sourcePoints).toHaveLength(1);
  expect(diagnostic.sourcePoints[0]!.date).toBe(good[15]!.date.toISOString());
  broken.high = 120;
  expect(diagnostic.sourcePoints[0]!.high).toBe(90);
  expect(Object.isFrozen(diagnostic.sourcePoints)).toBe(true);
  expect(Object.isFrozen(diagnostic.sourcePoints[0])).toBe(true);
});

test("validates chronology without requiring full OHLC and handles finite extreme prices", () => {
  const good = priceHistory();
  expect(historicalVolatility30d([...good].reverse())).toBeCloseTo(historicalVolatility30d(good)!, 12);
  expect(historicalVolatility30d([...good, { date: new Date(Number.NaN), close: 100 }])).toBeNull();
  expect(historicalVolatility30d(good.map((point, i) => ({ ...point, close: i % 2 ? 1e300 : 1e-300 })))).toBeFinite();
  expect(historicalVolatility30d(good.map((point) => ({ ...point, close: 100 })))).toBe(0);
});

test("retains rejected-source diagnostics before enough history exists for HV30", () => {
  const chain = { underlyingSymbol: "AAPL", expirationDates: [], calls: [], puts: [] };
  const bad = { date: new Date("2026-09-22"), close: 100, high: 90, low: 110 };
  const summary = calculateOptionsSummary(chain, 100, [bad], NO_VOLS);
  expect(summary.historicalVolatility30d).toBeNull();
  expect(summary.historicalVolatilityIntegrity!.sourcePoints).toHaveLength(1);
  expect(summary.historicalVolatilityUnavailableReason).toContain("contradictory prices");
  bad.high = 120;
  expect(summary.historicalVolatilityIntegrity!.sourcePoints[0]!.high).toBe(90);
  const missing = calculateOptionsSummary(chain, 100, [{ date: bad.date, close: 0 }], NO_VOLS);
  expect(missing.historicalVolatilityUnavailableReason).toContain("nonpositive close");
});

// Range-only history requests can return weekly observations even for a daily metric.
test("HV30 rejects weekly and intraday bars instead of applying daily annualization", () => {
  const daily = priceHistory();
  for (const step of [7 * 86_400_000, 3_600_000]) {
    const points = daily.map((point, index) => ({ ...point, date: new Date(Date.UTC(2026, 0, 1) + index * step) }));
    const summary = calculateOptionsSummary({ underlyingSymbol: "TEST", expirationDates: [], calls: [], puts: [] }, 100, points, NO_VOLS);
    expect(summary.historicalVolatility30d).toBeNull();
    expect(summary.impliedHistoricalRatio).toBeNull();
    expect(summary.historicalVolatilityUnavailableReason).toContain(step > 86_400_000 ? "weekly" : "intraday");
  }
});

test("OMON ^VIX values off expiry-matched VX future only with verified expiry and matching non-future timestamp", () => {
  const base = { price: 21.67, observedAt: Date.parse("2026-12-04T21:15:00Z"), valuationTime: Date.parse("2026-12-04T21:14:58Z"), basis: "close" as const, session: null };
  const vxCurve = {
    asOf: "2026-12-05T02:10:00Z",
    settlementDate: "2026-12-04",
    contracts: [
      { symbol: "VX/Z6", expiration: "2026-12-16", lastTrade: "2026-12-15", price: 21.80, settlement: 21.21, asOf: "2026-12-05T02:10:00Z" } as never,
      { symbol: "VX/F7", expiration: "", lastTrade: "2027-01-20", price: 21.9, settlement: 21.85, asOf: "2026-12-04T21:10:00Z" } as never,
    ],
  };
  const dec16 = Date.parse("2026-12-16T00:00:00Z") / 1000;
  const dec15 = Date.parse("2026-12-15T00:00:00Z") / 1000;
  const dec09 = Date.parse("2026-12-09T00:00:00Z") / 1000;
  const jan20 = Date.parse("2027-01-20T00:00:00Z") / 1000;

  // Chosen settlement dates from settlementDate (EST 16:00 -> 21:00Z), not the later overnight trade asOf.
  const matchedClose = vixOptionModelSpot(base, dec16, vxCurve, base.valuationTime);
  expect(matchedClose).toMatchObject({
    price: 21.21,
    basis: "future",
    futureSymbol: "VX/Z6",
    futureExpiry: "2026-12-16",
    observedAt: Date.parse("2026-12-04T21:00:00Z"),
  });

  // Never value an earlier chain (21:14:58Z) with a later VX trade (02:10Z next day):
  // with a valid earlier settlement, falls back to the settlement; without settlement, falls back to spot.
  const liveBase = { ...base, basis: "last" as const };
  expect(vixOptionModelSpot(liveBase, dec16, vxCurve, liveBase.valuationTime)).toMatchObject({
    price: 21.21,
    basis: "future",
    futureSymbol: "VX/Z6",
    observedAt: Date.parse("2026-12-04T21:00:00Z"),
  });
  expect(vixOptionModelSpot(liveBase, dec16, {
    ...vxCurve,
    settlementDate: null,
    contracts: [{ symbol: "VX/Z6", expiration: "2026-12-16", lastTrade: "2026-12-15", price: 21.80, settlement: null, asOf: "2026-12-05T02:10:00Z" } as never],
  }, liveBase.valuationTime)).toMatchObject({
    price: 21.67,
    basis: "last",
    vixSpotFallback: true,
    futureExpiry: "2026-12-16",
  });

  // A trade at or before the chain's valuationTime is accepted and dated from its own matched.asOf.
  const sameSessionTrade = vixOptionModelSpot(liveBase, dec16, {
    asOf: "2026-12-05T02:10:00Z",
    settlementDate: "2026-12-04",
    contracts: [{ symbol: "VX/Z6", expiration: "2026-12-16", lastTrade: "2026-12-15", price: 21.55, settlement: 21.21, asOf: "2026-12-04T21:14:00Z" } as never],
  }, liveBase.valuationTime);
  expect(sameSessionTrade).toMatchObject({
    price: 21.55,
    basis: "future",
    futureSymbol: "VX/Z6",
    observedAt: Date.parse("2026-12-04T21:14:00Z"),
  });

  // Never value a midday chain (14:00 ET / 19:00Z) with a later 16:00 ET settlement.
  const middayBase = { ...base, basis: "last" as const, observedAt: Date.parse("2026-12-04T19:00:00Z"), valuationTime: Date.parse("2026-12-04T19:00:00Z") };
  expect(vixOptionModelSpot(middayBase, dec16, {
    asOf: "2026-12-04T21:10:00Z",
    settlementDate: "2026-12-04",
    contracts: [{ symbol: "VX/Z6", expiration: "2026-12-16", lastTrade: "2026-12-15", price: null, settlement: 21.21, asOf: null } as never],
  }, middayBase.valuationTime)).toMatchObject({
    price: 21.67,
    vixSpotFallback: true,
    futureExpiry: "2026-12-16",
  });

  // Never date a trade from vxCurve.asOf, settlementDate, base.observedAt, or Date.now() when matched.asOf is missing.
  expect(vixOptionModelSpot(liveBase, dec16, {
    asOf: "2026-12-04T21:10:00Z",
    settlementDate: "2026-12-04",
    contracts: [{ symbol: "VX/Z6", expiration: "2026-12-16", lastTrade: "2026-12-15", price: 21.55, settlement: null, asOf: null } as never],
  }, liveBase.valuationTime)).toMatchObject({
    price: 21.67,
    vixSpotFallback: true,
    futureExpiry: "2026-12-16",
  });

  // Never date a settlement from matched.asOf, vxCurve.asOf, base.observedAt, or Date.now() when settlementDate is missing.
  expect(vixOptionModelSpot(base, dec16, {
    asOf: "2026-12-04T21:10:00Z",
    settlementDate: null,
    contracts: [{ symbol: "VX/Z6", expiration: "2026-12-16", lastTrade: "2026-12-15", price: null, settlement: 21.21, asOf: "2026-12-04T21:10:00Z" } as never],
  }, base.valuationTime)).toMatchObject({
    price: 21.67,
    vixSpotFallback: true,
    futureExpiry: "2026-12-16",
  });

  // Explicit expiration disagreeing with targetExpiry must not match through lastTrade.
  expect(vixOptionModelSpot(base, dec15, vxCurve, base.valuationTime)).toMatchObject({
    price: 21.67,
    basis: "close",
    vixSpotFallback: true,
    futureExpiry: "2026-12-15",
  });

  // Without a verified explicit expiration, lastTrade alone must not match.
  expect(vixOptionModelSpot(base, jan20, vxCurve, base.valuationTime)).toMatchObject({
    price: 21.67,
    basis: "close",
    vixSpotFallback: true,
    futureExpiry: "2027-01-20",
  });

  // Unmatched weekly expiry falls back to spot with vixSpotFallback.
  expect(vixOptionModelSpot(base, dec09, vxCurve, base.valuationTime)).toMatchObject({
    price: 21.67,
    basis: "close",
    vixSpotFallback: true,
    futureExpiry: "2026-12-09",
  });

  // Daylight-saving date-only settlement uses the 16:00 EDT close (20:00Z), not fixed 21:00Z.
  const dstValuationTime = Date.parse("2026-07-15T20:14:00Z");
  const dstMatched = vixOptionModelSpot(
    { ...base, observedAt: Date.parse("2026-07-15T20:15:00Z"), valuationTime: dstValuationTime },
    Date.parse("2026-08-19T00:00:00Z") / 1000,
    {
      asOf: "2026-07-15T22:00:00Z",
      settlementDate: "2026-07-15",
      contracts: [{ symbol: "VX/Q6", expiration: "2026-08-19", lastTrade: "2026-08-19", price: 18.4, settlement: 18.1, asOf: "2026-07-15T22:00:00Z" } as never],
    },
    dstValuationTime,
  );
  expect(dstMatched?.observedAt).toBe(Date.parse("2026-07-15T20:00:00Z"));

  // Null/stale cash VIX quote with a valid Friday close chain: pass the chain valuation time
  // independently so a later overnight VX trade is rejected, an earlier VX settle is used,
  // and missing chain valuation time rejects all VX candidates.
  const saturdayNow = Date.parse("2026-12-05T16:00:00Z");
  const fridayVixChain = { underlyingSymbol: "^VIX", asOf: "2026-12-04T21:14:58.000Z" };
  const vixInstrument = { symbol: "^VIX", exchange: "CBOE", instrumentType: "INDEX" };
  const nullCashBase = optionModelSpot(null, fridayVixChain, saturdayNow, "CBOE", vixInstrument);
  expect(nullCashBase).toBeNull();
  const independentChainTime = optionChainValuationTime(fridayVixChain, saturdayNow, "CBOE", vixInstrument);
  expect(independentChainTime).toBe(Date.parse("2026-12-04T21:14:58.000Z"));

  // Later VX trade only (no valid earlier settle) with null cash quote must be rejected.
  expect(vixOptionModelSpot(nullCashBase, dec16, {
    asOf: "2026-12-05T02:10:00Z",
    settlementDate: null,
    contracts: [{ symbol: "VX/Z6", expiration: "2026-12-16", lastTrade: "2026-12-15", price: 21.80, settlement: null, asOf: "2026-12-05T02:10:00Z" } as never],
  }, independentChainTime)).toBeNull();

  // Later VX trade alongside an earlier Friday VX settle with null cash quote: rejects the
  // later trade and uses the preceding settle, preserving the chain's valuationTime.
  expect(vixOptionModelSpot(nullCashBase, dec16, vxCurve, independentChainTime)).toMatchObject({
    price: 21.21,
    basis: "future",
    futureSymbol: "VX/Z6",
    futureExpiry: "2026-12-16",
    observedAt: Date.parse("2026-12-04T21:00:00Z"),
    valuationTime: Date.parse("2026-12-04T21:14:58.000Z"),
  });

  // Without any chain valuation timestamp (null base + missing chain asOf), reject VX candidates.
  expect(optionChainValuationTime({ underlyingSymbol: "^VIX" }, saturdayNow, "CBOE", vixInstrument)).toBeNull();
  expect(vixOptionModelSpot(null, dec16, vxCurve, null)).toBeNull();

  // Valid cash VIX quote with missing or invalid chain asOf: optionModelSpot falls back to the cash
  // close (or now), while optionChainValuationTime returns null. vixOptionModelSpot must NOT fall back
  // to base.valuationTime and must select cash spot rather than any VX trade or settlement.
  const validCashQuote = createTestQuote({
    symbol: "^VIX",
    price: 21.67,
    regularClose: 21.67,
    regularCloseSessionDate: "2026-12-04",
    lastUpdated: Date.parse("2026-12-04T21:15:00Z"),
    listingExchangeName: "CBOE INDICES",
    instrumentType: "INDEX",
    marketState: "CLOSED",
  });
  const undatedChain = { underlyingSymbol: "^VIX" };
  const closedCashBase = optionModelSpot(validCashQuote, undatedChain, saturdayNow, "CBOE", vixInstrument);
  expect(closedCashBase).toMatchObject({ price: 21.67, basis: "close", valuationTime: Date.parse("2026-12-04T21:00:00Z") });
  const missingClosedChainTime = optionChainValuationTime(undatedChain, saturdayNow, "CBOE", vixInstrument);
  expect(missingClosedChainTime).toBeNull();
  expect(vixOptionModelSpot(closedCashBase, dec16, {
    asOf: "2026-12-04T21:00:00Z",
    settlementDate: "2026-12-04",
    contracts: [{ symbol: "VX/Z6", expiration: "2026-12-16", lastTrade: "2026-12-15", price: 21.55, settlement: 21.21, asOf: "2026-12-04T20:55:00Z" } as never],
  }, missingClosedChainTime)).toMatchObject({
    price: 21.67,
    basis: "close",
    vixSpotFallback: true,
    futureExpiry: "2026-12-16",
  });

  // Same in an open session when optionModelSpot supplies `now` for an undated/invalid-asOf chain.
  const fridayMidday = Date.parse("2026-12-04T19:00:00Z");
  const invalidAsOfChain = { underlyingSymbol: "^VIX", asOf: "not-a-timestamp" };
  const openCashBase = optionModelSpot(validCashQuote, invalidAsOfChain, fridayMidday, "CBOE", vixInstrument);
  expect(openCashBase).toMatchObject({ price: 21.67, basis: "last", valuationTime: fridayMidday });
  const missingOpenChainTime = optionChainValuationTime(invalidAsOfChain, fridayMidday, "CBOE", vixInstrument);
  expect(missingOpenChainTime).toBeNull();
  expect(vixOptionModelSpot(openCashBase, dec16, {
    asOf: "2026-12-04T18:55:00Z",
    settlementDate: "2026-12-03",
    contracts: [{ symbol: "VX/Z6", expiration: "2026-12-16", lastTrade: "2026-12-15", price: 21.40, settlement: 21.10, asOf: "2026-12-04T18:55:00Z" } as never],
  }, missingOpenChainTime)).toMatchObject({
    price: 21.67,
    basis: "last",
    vixSpotFallback: true,
    futureExpiry: "2026-12-16",
  });
});

test("OMON ^VIX forward-mode IV, Greeks, and calculator handoff carry the matched VX forward and non-default chain rate consistently (q = r)", () => {
  const expiration = Date.UTC(2027, 2, 17) / 1000;
  const now = Date.UTC(2026, 11, 4, 21, 0);
  const days = (Date.UTC(2027, 2, 17, 20, 0) - now) / 86_400_000;
  const rate = 0.085; // deliberately non-default discount rate
  const vxForward = 21.2;
  const parityForward = 24.5; // deliberately different put-call parity forward embedded in option quotes
  const trueVolAtParity = 0.72;
  const quoteAt = (side: "call" | "put", strike: number): OptionContract => {
    const mid = valueOption({ side, spot: parityForward, strike, daysToExpiry: days, rate, volatility: trueVolAtParity, dividendYield: rate }).price;
    return { ...contract(strike, 0, 100, 500), expiration, bid: Math.max(0.05, mid - 0.05), ask: mid + 0.05, lastPrice: mid };
  };
  const strikes = [18, 20, 21, 22, 24, 26];
  const chain: OptionsChain = {
    underlyingSymbol: "^VIX",
    expirationDates: [expiration],
    asOf: new Date(now).toISOString(),
    rate,
    calls: strikes.map((strike) => quoteAt("call", strike)),
    puts: strikes.map((strike) => quoteAt("put", strike)),
  };

  // Without useSpotAsForward, parity forward (~24.5) dominates; with useSpotAsForward, the matched VX forward (21.2) is used.
  const parityVols = solveChainVolatilities(chain, vxForward, rate, now);
  expect(parityVols.forwards.get(expiration)?.parity).toBe(true);
  expect(parityVols.forwards.get(expiration)!.forward).toBeCloseTo(parityForward, 1);

  const vxVols = solveChainVolatilities(chain, vxForward, rate, now, { useSpotAsForward: true });
  expect(vxVols.rate).toBe(rate);
  expect(vxVols.spotIsForward).toBe(true);
  expect(vxVols.forwards.get(expiration)).toEqual({ forward: vxForward, parity: false });

  // Solved OTM call IV at strike 24 must reprice the 24 call mid at (F = vxForward, r = 0.085, q = 0.085),
  // not at the parity forward (where IV was 0.72).
  const iv24 = vxVols.byStrike.get(24)!;
  expect(Math.abs(iv24 - trueVolAtParity)).toBeGreaterThan(0.05);
  const call24 = chain.calls.find((c) => c.strike === 24)!;
  const put24 = chain.puts.find((p) => p.strike === 24)!;
  const call24Greeks = calculateOptionGreeks(call24, "call", vxForward, rate, vxVols)!;
  const put24Greeks = calculateOptionGreeks(put24, "put", vxForward, rate, vxVols)!;
  expect(call24Greeks.price).toBeCloseTo((call24.bid + call24.ask) / 2, 4);

  // Black-76 futures put-call delta parity at the non-default chain rate: delta_call - delta_put = exp(-r * T).
  const expectedDiscount = Math.exp(-rate * (days / 365));
  expect(call24Greeks.delta - put24Greeks.delta).toBeCloseTo(expectedDiscount, 6);
  // Distinct from default 4% discount rate so a hardcoded default rate fails this check.
  expect(Math.abs((call24Greeks.delta - put24Greeks.delta) - Math.exp(-0.04 * (days / 365)))).toBeGreaterThan(0.005);

  // Calculator handoff carries BOTH rate and dividendYield (q = r) at the non-default chain rate, never falling back to 4%.
  const row24 = {
    strike: 24,
    call: call24,
    put: put24,
    impliedVolatility: iv24,
    impliedVolatilityFilled: false,
    isPositionStrike: false,
  };
  const spotLabel = modelSpotStamp({ basis: "future", session: null, observedAt: now, futureSymbol: "VX/H7" });
  const valuation = { time: vxVols.valuationTime, spotLabel, forward: vxVols.forwards.get(expiration) ?? null };
  const callCalcParams = buildChainCalcParams({
    symbol: "^VIX", row: row24, side: "call", spot: vxForward, rate: vxVols.rate, dividendYield: vxVols.rate, valuation,
  })!;
  const putCalcParams = buildChainCalcParams({
    symbol: "^VIX", row: row24, side: "put", spot: vxForward, rate: vxVols.rate, dividendYield: vxVols.rate, valuation,
  })!;
  expect(callCalcParams.rate).toBe(String(rate));
  expect(callCalcParams.dividendYield).toBe(String(rate));
  const callDraft = draftFromParams(callCalcParams);
  const putDraft = draftFromParams(putCalcParams);
  expect(callDraft.rate).toBe(rate);
  expect(callDraft.dividendYield).toBe(rate);
  const calcCallVal = valueOption(callDraft);
  const calcPutVal = valueOption(putDraft);
  expect(calcCallVal.price).toBeCloseTo(call24Greeks.price, 6);
  expect(calcCallVal.delta).toBeCloseTo(call24Greeks.delta, 6);
  expect(calcCallVal.delta - calcPutVal.delta).toBeCloseTo(expectedDiscount, 6);

  // Zero discount rate (e.g. Deribit) also carries through rather than defaulting to 4%.
  const zeroParams = buildChainCalcParams({
    symbol: "BTC-USD", row: row24, side: "call", spot: vxForward, rate: 0, dividendYield: 0, valuation,
  })!;
  expect(draftFromParams(zeroParams)).toMatchObject({ rate: 0, dividendYield: 0 });
});

test("calculateOptionsSummary exposes atmStrike/atmStrikes and represents equally-near ATM ties accurately", async () => {
  const expiration = Date.UTC(2027, 0, 15) / 1000;
  const now = Date.UTC(2026, 11, 4, 21, 0);
  const spot = 57.06;
  const chain: OptionsChain = {
    underlyingSymbol: "FXY",
    expirationDates: [expiration],
    asOf: new Date(now).toISOString(),
    calls: [
      { ...contract(57, 0.084, 50, 200), expiration, bid: 0.40, ask: 0.95, lastPrice: 0.80 },
      { ...contract(58, 0.097, 80, 400), expiration, bid: 0.40, ask: 0.45, lastPrice: 0.46 },
    ],
    puts: [
      { ...contract(57, 0.084, 5, 100), expiration, bid: 0.40, ask: 0.70, lastPrice: 0.50 },
      { ...contract(58, 0.097, 5, 200), expiration, bid: 1.00, ask: 1.30, lastPrice: 1.10 },
    ],
  };
  const vols = solveChainVolatilities(chain, spot, 0, now);
  const summary = calculateOptionsSummary(chain, spot, [], vols);
  expect(summary.atmStrike).toBe(57);
  expect(summary.atmStrikes).toEqual([57]);
  expect(summary.atmImpliedVolatility).toBeGreaterThan(0);

  // When spot sits midway between two equally-near strikes (57 and 58), atmStrike is null and atmStrikes holds both.
  const tiedSpot = 57.5;
  const tiedChain: OptionsChain = {
    underlyingSymbol: "FXY",
    expirationDates: [expiration],
    asOf: new Date(now).toISOString(),
    calls: [
      { ...contract(57, 0.10, 50, 500), expiration, bid: 1.10, ask: 1.20, lastPrice: 1.15 },
      { ...contract(58, 0.12, 50, 500), expiration, bid: 0.60, ask: 0.70, lastPrice: 0.65 },
    ],
    puts: [
      { ...contract(57, 0.10, 50, 500), expiration, bid: 0.55, ask: 0.65, lastPrice: 0.60 },
      { ...contract(58, 0.12, 50, 500), expiration, bid: 1.05, ask: 1.15, lastPrice: 1.10 },
    ],
  };
  const tiedVols = solveChainVolatilities(tiedChain, tiedSpot, 0, now);
  const tiedSummary = calculateOptionsSummary(tiedChain, tiedSpot, [], tiedVols);
  expect(tiedSummary.atmStrike).toBeNull();
  expect(tiedSummary.atmStrikes).toEqual([57, 58]);
  expect(tiedSummary.atmImpliedVolatility).toBeCloseTo((tiedVols.byStrike.get(57)! + tiedVols.byStrike.get(58)!) / 2, 10);

  // Even when the straddle picks the first of the two tied strikes (57), OMON keeps K 57 visible in text and JSON.
  const quote = createTestQuote({ symbol: "FXY", price: tiedSpot, regularClose: tiedSpot, marketState: "CLOSED", lastUpdated: now });
  const args: HeadlessPaneLoadArgs = { rawArgument: "FXY", argument: "FXY", symbols: ["FXY"], options: { expiration: "2027-01-15" } };
  const ctx: HeadlessPaneContext = {
    marketData: createTestDataProvider({
      getQuote: async () => quote,
      getTickerFinancials: async () => ({ quote, annualStatements: [], quarterlyStatements: [], priceHistory: [] }),
      getOptionsChain: async () => tiedChain,
      getPriceHistoryForResolution: async () => [],
      getCorporateActions: async () => ({ symbol: "FXY", dividends: [], splits: [], earnings: [], coverage: { dividends: "available", splits: "available" } }),
    }),
    apiClient: {
      getCloudYieldCurve: async () => [{ maturity: "1M", maturityYears: 1 / 12, yield: 4, asOf: "2026-12-04" }],
      impliedVolatility: async () => { throw new Error("not needed"); },
      optionsPositioning: async () => { throw new Error("not needed"); },
    } as unknown as HeadlessPaneContext["apiClient"],
    config: createDefaultConfig("."),
    signal: new AbortController().signal,
  };
  const report = await optionsHeadless.load(args, ctx);
  const summarySection = report.sections.find((s) => s.title === "Summary");
  const straddleEntry = summarySection && "entries" in summarySection
    ? summarySection.entries?.find((entry) => entry.key === "straddle") : null;
  expect(report.metadata?.atmStrike).toBeNull();
  expect(report.metadata?.atmStrikes).toEqual([57, 58]);
  expect(report.metadata?.straddleStrike).toBe(57);
  expect(straddleEntry?.formatted).toContain("K 57");
});

test("option reports keep strike fills out of the ATM summary and follow the options session", async () => {
  const now = new Date("2026-12-09T13:00:00Z");
  const close = new Date("2026-12-08T21:15:00Z");
  const expiration = Date.UTC(2026, 11, 18) / 1000;
  const instrument = { symbol: "FXE", exchange: "ARCA", instrumentType: "ETF" };
  const quote = createTestQuote({ ...instrument, exchangeName: instrument.exchange, price: 100.2, regularClose: 100,
    regularCloseSessionDate: "2026-12-08", marketState: "PRE", lastUpdated: now.getTime() });
  const chain: OptionsChain = { underlyingSymbol: instrument.symbol, expirationDates: [expiration],
    dataSource: "delayed", delayMinutes: 15, asOf: close.toISOString(), openInterestAsOf: "2026-12-08",
    calls: [100, 102].map((strike) => ({ ...contract(strike, 0, 0, 0), expiration, bid: strike === 102 ? 0.15 : 0.05, ask: 0.25 })),
    puts: [100, 102].map((strike) => ({ ...contract(strike, 0, 0, 0), expiration, bid: 0, ask: 0.25 })),
  };
  const args: HeadlessPaneLoadArgs = { rawArgument: "FXE", argument: "FXE", symbols: ["FXE"], options: { expiration: "2026-12-18" } };
  const ctx: HeadlessPaneContext = {
    marketData: createTestDataProvider({
      getQuote: async () => quote,
      getTickerFinancials: async () => ({ quote, annualStatements: [], quarterlyStatements: [], priceHistory: [] }),
      getOptionsChain: async () => chain,
      getPriceHistoryForResolution: async () => priceHistory(),
    }),
    apiClient: {
      getCloudYieldCurve: async () => [{ maturity: "1M", maturityYears: 1 / 12, yield: 4, asOf: "2026-12-08" }],
      impliedVolatility: async (path: string) => path.startsWith("history?")
        ? { stats: { iv30: { rank: 42, percentile: 50, date: "2026-12-08" } } } : { dates: [] },
    } as unknown as HeadlessPaneContext["apiClient"],
    resolveInstrument: async () => instrument,
    config: createDefaultConfig("."),
    signal: new AbortController().signal,
  };

  setSystemTime(now);
  try {
    const vols = solveChainVolatilities(chain, 100, 0, close.getTime());
    expect(vols.filled.has(100)).toBe(true);
    expect(vols.byStrike.get(100)).toBe(vols.byStrike.get(102));
    expect(calculateOptionsSummary(chain, 101, priceHistory(), vols)).toMatchObject({ atmImpliedVolatility: null, atmStrikes: [] });
    expect(calculateOptionsSummary(chain, 102, priceHistory(), vols).atmImpliedVolatility).toBeGreaterThan(0);
    const wingOnly = { ...vols, byStrike: new Map([[102, vols.byStrike.get(102)!]]), filled: new Set<number>() };
    expect(calculateOptionsSummary(chain, 100, priceHistory(), wingOnly).atmImpliedVolatility).toBeNull();

    const report = await optionsHeadless.load(args, ctx);
    const summary = report.sections[0]!;
    if (!("entries" in summary) || !summary.entries) throw new Error("Missing summary");
    const entries = summary.entries;
    expect(entries.find((entry) => entry.key === "hv30")?.value).toBeGreaterThan(0);
    expect(entries.find((entry) => entry.key === "ivr")).toMatchObject({ label: "IV30 Rank", value: 42 });
    const json = serializeHeadlessPaneResult(optionsHeadless, report);
    expect(json.sections).toContainEqual(expect.objectContaining({ title: "Summary", entries: expect.arrayContaining([
      expect.objectContaining({ key: "atmIv", value: null }), expect.objectContaining({ key: "ivHv", value: null }),
      expect.objectContaining({ key: "straddle", value: null }), expect.objectContaining({ key: "sigma", value: null }),
    ]) }));
    expect(renderReportCsv({ tables: [exportEntriesTable("Summary", entries)], footer: [] })).toMatch(/^ATM IV,\r?\n.*\r?\nIV\/HV,$/m);
    const text = renderHeadlessPaneText(optionsHeadless, report, args, "OMON");
    expect(text).toMatch(/^ATM IV +—$/m);
    expect(text).toContain("~ IV filled");

    const skew = await volSurfaceHeadless.load({ ...args, options: { tab: "skew" } }, ctx);
    for (const [definition, result] of [[optionsHeadless, report], [volSurfaceHeadless, skew]] as const) {
      const freshness = deriveHeadlessFreshness(definition, result);
      expect(freshness).toMatchObject({ asOf: close.toISOString(), market: { state: "closed", reopensAt: "2026-12-09T14:30:00.000Z" } });
      expect(formatFreshnessLine(freshness)).toContain("markets closed");
      for (const time of ["14:30", "21:05", "21:15"]) {
        const instant = Date.parse(`2026-12-09T${time}:00Z`);
        const state = isUsOptionsSessionOpen(instant, instrument) ? "open" : "closed";
        expect(deriveHeadlessFreshness(definition, result, instant).market?.state).toBe(state);
      }
    }
  } finally {
    setSystemTime();
  }
});

test("titleCase preserves author-written casing inside parenthetical qualifiers", () => {
  expect(titleCase("Price Return (continuous futures; includes rolls)")).toBe("Price Return (continuous futures; includes rolls)");
  expect(titleCase("price return (continuous futures)")).toBe("Price Return (continuous futures)");
});

test("HV30 and VCA skip only pending tail placeholders after reconciliation, reject interior gaps, and never pair mismatched IV/HV dates", () => {
  const closes: PricePoint[] = Array.from({ length: 35 }, (_, index) => {
    const date = new Date(Date.UTC(2026, 9, 25 + index));
    const close = 150 + Math.sin(index * 0.6) * 4 + (index === 34 ? -6 : 0);
    return { date, open: Number.NaN, high: Number.NaN, low: Number.NaN, close, volume: Number.NaN };
  });
  const pendingTail: PricePoint = {
    date: new Date("2026-12-11T00:00:00.000Z"), open: Number.NaN, high: Number.NaN, low: Number.NaN, close: 0, volume: Number.NaN, partial: true,
  };
  const withPartialTail: PricePoint[] = [...closes, pendingTail];
  const expectedHv = historicalVolatility30d(closes)!;
  expect(historicalVolatility30d(withPartialTail)).toBeCloseTo(expectedHv, 12);
  // Reversed input reconciles chronologically before skipping the pending tail.
  expect(historicalVolatility30d([...withPartialTail].reverse())).toBeCloseTo(expectedHv, 12);
  // A priced correction on the same date replaces an earlier partial placeholder instead of being skipped.
  const withCorrectedTail: PricePoint[] = [
    ...closes,
    pendingTail,
    { date: pendingTail.date, open: 154.5, high: 154.75, low: 152.26, close: 152.54, volume: 18_735_580 },
  ];
  expect(screenHv(withCorrectedTail, 20).date).toBe("2026-12-11");

  // VCA screenHv skips the pending tail and computes HV20 strictly through the newest positive close.
  const screen = screenHv(withPartialTail, 20);
  expect(screen.value).toBeGreaterThan(0);
  expect(screen.date).toBe(closes.at(-1)!.date.toISOString().slice(0, 10));

  // An unpriced partial placeholder in the interior (between priced sessions) must NOT be filtered out:
  // both HV30 and VCA HV20 must reject the window instead of bridging a two-session return.
  const withInteriorGap: PricePoint[] = closes.map((point, index) => (
    index === 25 ? { ...point, close: 0, partial: true } : point
  ));
  const emptyChain = { underlyingSymbol: "XOM", expirationDates: [], calls: [], puts: [] };
  const gapSummary = calculateOptionsSummary(emptyChain, 152.54, withInteriorGap, NO_VOLS);
  expect(gapSummary.historicalVolatility30d).toBeNull();
  expect(gapSummary.historicalVolatilityUnavailableReason).toContain("missing or nonpositive close");
  const gapScreen = screenHv(withInteriorGap, 20);
  expect(gapScreen.value).toBeNull();

  // VCA ivHv must never divide Dec 11 IV30 by Dec 10 HV20 under "IV30 over the HV20 of the same date".
  const screenRow = {
    symbol: "XOM",
    status: "ready",
    iv30: { value: 0.265, date: "2026-12-11", method: "trade-close", rank: 50, percentile: 50, low: 0.2, high: 0.35, spot: 152.54 },
  } as never;
  const [mismatch] = projectRichCheap([screenRow], new Map([["XOM", { value: 0.221, date: "2026-12-10", series: [["2026-12-10", 0.221]] }]]));
  expect(mismatch!.hv).toBeCloseTo(0.221, 6);
  expect(mismatch!.hvDate).toBe("2026-12-10");
  expect(mismatch!.ivHv).toBeNull();

  const [sameDate] = projectRichCheap([screenRow], new Map([["XOM", { value: 0.276, date: "2026-12-11", series: [["2026-12-10", 0.221], ["2026-12-11", 0.276]] }]]));
  expect(sameDate!.hv).toBeCloseTo(0.276, 6);
  expect(sameDate!.ivHv).toBeCloseTo(0.265 / 0.276, 4);
});

test("OVME surface vol prices exact and near tenors on closed-session valuation clock and fails cleanly without echoing 25%", async () => {
  const now = Date.parse("2026-12-14T11:00:00Z"); // Mon 06:00 ET pre-market
  const asOf = "2026-12-11T20:59:59.997Z"; // Fri close -3ms
  const exp7 = Date.UTC(2026, 11, 18) / 1000;
  const exp28 = Date.UTC(2027, 0, 8) / 1000;
  const exp35 = Date.UTC(2027, 0, 15) / 1000;
  const expirations = [exp7, exp28, exp35];
  const closeSpot = 152.54;
  const preMarketSpot = 154.03;
  const quote = createTestQuote({
    symbol: "XOM",
    exchangeName: "NYSE",
    listingExchangeName: "NYSE",
    price: preMarketSpot,
    regularClose: closeSpot,
    regularCloseSessionDate: "2026-12-11",
    marketState: "PRE",
    preMarketPrice: preMarketSpot,
    lastUpdated: now,
  });
  const makeChain = (expiration: number, iv: number): OptionsChain => {
    const years = (expiration * 1000 + 21 * 3600_000 - Date.parse(asOf)) / (365 * 86_400_000);
    const strikes = [135, 140, 145, 150, 152.5, 155, 160, 165, 170];
    const build = (side: "call" | "put"): OptionContract[] => strikes.map((strike) => {
      const price = valueOption({ spot: closeSpot, strike, daysToExpiry: years * 365, rate: 0.04, dividendYield: 0.0281, volatility: iv, side }).price;
      const spread = Math.max(0.02, price * 0.02);
      return {
        ...contract(strike, 0, 100, 1000),
        contractSymbol: `XOM${expiration}${side[0]}${strike}`,
        expiration,
        bid: Math.max(0.05, Number((price - spread / 2).toFixed(2))),
        ask: Number((price + spread / 2).toFixed(2)),
        lastPrice: Number(price.toFixed(2)),
        lastTradeDate: Math.floor(Date.parse(asOf) / 1000),
      };
    });
    return {
      underlyingSymbol: "XOM",
      expirationDates: expirations,
      asOf,
      calls: build("call"),
      puts: build("put"),
    };
  };
  const chains = new Map<number, OptionsChain>([
    [exp7, makeChain(exp7, 0.29)],
    [exp28, makeChain(exp28, 0.27)],
    [exp35, makeChain(exp35, 0.26)],
  ]);
  const ready = <T,>(data: T) => ({
    phase: "ready" as const,
    data,
    lastGoodData: data,
    source: "network" as const,
    fetchedAt: now,
    staleAt: now + 60_000,
    error: null,
    attempts: [],
  });
  const deps = {
    now: () => now,
    loadQuote: async () => ready(quote),
    loadOptions: async (req: { expirationDate?: number }) => ready(chains.get(req.expirationDate ?? exp7)!),
    loadYieldCurve: async () => [
      { maturity: "1M", maturityYears: 1 / 12, yield: 4, asOf: "2026-12-11" },
      { maturity: "3M", maturityYears: 3 / 12, yield: 4, asOf: "2026-12-11" },
    ],
  };

  // Exact listed tenors (7d and 35d at Fri close) and near tenor (34d) all price off the fit using Fri close spot (152.54).
  for (const [daysToExpiry, expectedIv] of [[7, 0.29], [35, 0.26], [34, 0.2614]] as const) {
    const surface = await loadCalculatorSurfaceVol({ symbol: "XOM", spot: closeSpot, strike: 160, daysToExpiry }, deps);
    expect(surface.error, `days=${daysToExpiry}`).toBeNull();
    expect(surface.sourceSpot).toBeCloseTo(closeSpot, 2);
    expect(surface.volatility).toBeCloseTo(expectedIv, 2);
  }

  // Out-of-range tenor (--days 4) fails cleanly: no 25% volatility echo, failed: true, and reportFailure returns error (ok: false, exit 1).
  setSystemTime(new Date(now));
  try {
    const ctx: HeadlessPaneContext = {
      marketData: createTestDataProvider({
        getQuote: async () => quote,
        getOptionsChain: async (_sym, _exchange, exp) => chains.get(exp ?? exp7)!,
      }),
      apiClient: {
        getCloudYieldCurve: deps.loadYieldCurve,
      } as unknown as HeadlessPaneContext["apiClient"],
      resolveInstrument: async () => ({ symbol: "XOM", exchange: "NYSE" }),
      config: createDefaultConfig("."),
      signal: new AbortController().signal,
    };
    const failedResult = await optionsCalculatorHeadless.load({
      rawArgument: "",
      argument: null,
      symbols: [],
      options: { model: "american", side: "call", symbol: "XOM", spot: "152.54", strike: "160", days: "4", rate: "4", dividendYield: "2.81", volSource: "surface" },
    }, ctx);
    expect(failedResult.failed).toBe(true);
    expect(failedResult.complete).toBe(false);
    expect(failedResult.symbols).toEqual(["XOM"]);
    expect((failedResult.metadata as { valuation: unknown; inputs: { volatility: unknown } }).valuation).toBeNull();
    expect((failedResult.metadata as { inputs: { volatility: unknown } }).inputs.volatility).toBeNull();
    const volEntry = failedResult.sections[0] && "entries" in failedResult.sections[0]
      ? failedResult.sections[0].entries?.find((entry) => entry.label === "Volatility") : undefined;
    expect(volEntry).toMatchObject({ value: null, formatted: "—" });
    const failure = reportFailure({
      empty: false,
      rowCount: 11,
      symbols: failedResult.symbols ?? [],
      unavailableSymbols: failedResult.unavailableSymbols ?? [],
      errors: failedResult.errors,
      failed: failedResult.failed,
    }, "fn OVME");
    expect(failure?.code).toBe("no_data");
    expect(failure?.message).toContain("extrapolation is unavailable");
  } finally {
    setSystemTime();
  }
});

test("OVDV fails when the requested smile has no fit despite another fitted expiry, and keeps term view with quoted straddles when Treasury fails", async () => {
  const now = Date.parse("2026-12-14T15:30:00Z"); // Mon 10:30 ET regular session
  const asOf = "2026-12-14T15:29:50.000Z";
  const expSparse = Date.UTC(2026, 11, 18) / 1000;
  const expGood = Date.UTC(2027, 0, 15) / 1000;
  const spot = 152.54;
  const quote = createTestQuote({
    symbol: "XOM",
    exchangeName: "NYSE",
    listingExchangeName: "NYSE",
    price: spot,
    regularClose: spot,
    marketState: "REGULAR",
    lastUpdated: now,
  });
  const buildChain = (expiration: number, strikes: number[], iv: number): OptionsChain => {
    const years = (expiration * 1000 + 21 * 3600_000 - Date.parse(asOf)) / (365 * 86_400_000);
    const makeSide = (side: "call" | "put"): OptionContract[] => strikes.map((strike) => {
      const mid = valueOption({ spot, strike, daysToExpiry: years * 365, rate: 0.04, dividendYield: 0.025, volatility: iv, side }).price;
      const spread = Math.max(0.02, mid * 0.02);
      return {
        ...contract(strike, 0, 100, 1000),
        contractSymbol: `XOM${expiration}${side[0]}${strike}`,
        expiration,
        bid: Math.max(0.05, Number((mid - spread / 2).toFixed(2))),
        ask: Number((mid + spread / 2).toFixed(2)),
        lastPrice: Number(mid.toFixed(2)),
        lastTradeDate: Math.floor(Date.parse(asOf) / 1000),
      };
    });
    return { underlyingSymbol: "XOM", expirationDates: [expSparse, expGood], asOf, calls: makeSide("call"), puts: makeSide("put") };
  };
  // Sparse expiry has only 1 paired strike (ATM 152.5 -> fewer than two cleaned OTM strikes, emits warning + no fit).
  const sparseChain = buildChain(expSparse, [152.5], 0.28);
  const goodChain = buildChain(expGood, [135, 140, 145, 150, 152.5, 155, 160, 165, 170], 0.26);
  const chains = new Map<number, OptionsChain>([[expSparse, sparseChain], [expGood, goodChain]]);

  const sectionRowCount = (sections: readonly { rows?: readonly unknown[]; entries?: readonly unknown[] }[]) =>
    sections.reduce((total, section) => total + (section.rows?.length ?? section.entries?.length ?? 0), 0);

  setSystemTime(new Date(now));
  try {
    // Case A: --tab smile --expiration <sparse> fails even though expGood fitted and Warnings has a row.
    const smileCtx: HeadlessPaneContext = {
      marketData: createTestDataProvider({
        getQuote: async () => quote,
        getOptionsChain: async (_sym, _exchange, exp) => chains.get(exp ?? expSparse)!,
      }),
      apiClient: {
        getCloudYieldCurve: async () => [
          { maturity: "1M", maturityYears: 1 / 12, yield: 4, asOf: "2026-12-14" },
          { maturity: "3M", maturityYears: 3 / 12, yield: 4, asOf: "2026-12-14" },
        ],
      } as unknown as HeadlessPaneContext["apiClient"],
      resolveInstrument: async () => ({ symbol: "XOM", exchange: "NYSE" }),
      config: createDefaultConfig("."),
      signal: new AbortController().signal,
    };
    const smileResult = await volSurfaceHeadless.load({
      rawArgument: "XOM",
      argument: "XOM",
      symbols: ["XOM"],
      options: { tab: "smile", ivSource: "recomputed", priceSide: "mid", axis: "spot", tenors: "listed", limit: 18, expiration: expSparse },
    }, smileCtx);
    expect(smileResult.failed).toBe(true);
    expect(smileResult.complete).toBe(false);
    expect(smileResult.unavailableSymbols).toEqual(["XOM"]);
    expect(smileResult.sections.some((section) => section.title === "Warnings")).toBe(true);
    expect(smileResult.errors?.some((error) => error.includes("no clean quoted smile"))).toBe(true);
    const smileFailure = reportFailure({
      empty: false,
      rowCount: sectionRowCount(smileResult.sections),
      symbols: ["XOM"],
      unavailableSymbols: smileResult.unavailableSymbols ?? [],
      errors: smileResult.errors,
      failed: smileResult.failed,
    }, "fn OVDV XOM");
    expect(smileFailure?.code).toBe("no_data");
    expect(smileFailure?.message).toContain("no clean quoted smile");

    // Case B: --tab term keeps real quoted straddles and exits 0 when Treasury fails.
    const termCtx: HeadlessPaneContext = {
      marketData: createTestDataProvider({
        getQuote: async () => quote,
        getOptionsChain: async (_sym, _exchange, exp) => chains.get(exp ?? expGood)!,
      }),
      apiClient: {
        getCloudYieldCurve: async () => { throw new Error("Treasury yield curve unavailable"); },
        getMacroCalendar: async () => ({ events: [] }),
      } as unknown as HeadlessPaneContext["apiClient"],
      resolveInstrument: async () => ({ symbol: "XOM", exchange: "NYSE" }),
      config: createDefaultConfig("."),
      signal: new AbortController().signal,
    };
    const termArgs: HeadlessPaneLoadArgs = {
      rawArgument: "XOM",
      argument: "XOM",
      symbols: ["XOM"],
      options: { tab: "term", ivSource: "recomputed", priceSide: "mid", axis: "spot", tenors: "listed", limit: 18 },
    };
    const termResult = await volSurfaceHeadless.load(termArgs, termCtx);
    expect(termResult.failed).toBeUndefined();
    expect(termResult.unavailableSymbols).toEqual([]);
    const termTables = headlessReportTables(
      volSurfaceHeadless,
      termResult,
      termArgs,
      "OVDV",
      deriveHeadlessFreshness(volSurfaceHeadless, termResult),
      { complete: Boolean(termResult.complete), unavailableSymbols: termResult.unavailableSymbols ?? [] },
    );
    const termExportTable = termTables.tables.find((table) => table.title === "Term structure");
    expect(termExportTable?.rows.length).toBeGreaterThan(0);
    const termTable = termResult.sections.find((section) => section.title === "Term structure");
    const termRows = termTable && "rows" in termTable ? termTable.rows ?? [] : [];
    expect(termRows.length).toBeGreaterThan(0);
    const straddleValue = (termRows[0] as { straddle?: number } | undefined)?.straddle ?? null;
    expect(typeof straddleValue === "number" && straddleValue > 0).toBe(true);
    const termFailure = reportFailure({
      empty: false,
      rowCount: sectionRowCount(termResult.sections),
      symbols: ["XOM"],
      unavailableSymbols: termResult.unavailableSymbols ?? [],
      errors: termResult.errors,
      failed: termResult.failed,
    }, "fn OVDV XOM", { tables: termTables });
    expect(termFailure).toBeNull();

    // Control: --tab surface still fails when Treasury fails because surface has no fitted IVs.
    const surfaceArgs: HeadlessPaneLoadArgs = {
      rawArgument: "XOM",
      argument: "XOM",
      symbols: ["XOM"],
      options: { tab: "surface", ivSource: "recomputed", priceSide: "mid", axis: "spot", tenors: "listed", limit: 18 },
    };
    const surfaceResult = await volSurfaceHeadless.load(surfaceArgs, termCtx);
    expect(surfaceResult.failed).toBe(true);
    const surfaceTables = headlessReportTables(
      volSurfaceHeadless,
      surfaceResult,
      surfaceArgs,
      "OVDV",
      deriveHeadlessFreshness(volSurfaceHeadless, surfaceResult),
      { complete: false, unavailableSymbols: surfaceResult.unavailableSymbols ?? [] },
    );
    const surfaceFailure = reportFailure({
      empty: false,
      rowCount: sectionRowCount(surfaceResult.sections),
      symbols: ["XOM"],
      unavailableSymbols: surfaceResult.unavailableSymbols ?? [],
      errors: surfaceResult.errors,
      failed: surfaceResult.failed,
    }, "fn OVDV XOM", { tables: surfaceTables });
    expect(surfaceFailure?.code).toBe("no_data");

    // Case C: sparse-only expiry with a working Treasury curve (zero load errors):
    // --tab skew (nonzero Days column) and --tab surface (Rate / As of columns) have only warnings
    // and no usable view data, so both must fail even when checked against their real report tables,
    // while --tab term with a real quoted ATM straddle still passes.
    const sparseOnlyChain: OptionsChain = { ...sparseChain, expirationDates: [expSparse] };
    const sparseOnlyCtx: HeadlessPaneContext = {
      ...smileCtx,
      marketData: createTestDataProvider({
        getQuote: async () => quote,
        getOptionsChain: async () => sparseOnlyChain,
      }),
      apiClient: {
        getCloudYieldCurve: async () => [
          { maturity: "1M", maturityYears: 1 / 12, yield: 4, asOf: "2026-12-14" },
          { maturity: "3M", maturityYears: 3 / 12, yield: 4, asOf: "2026-12-14" },
        ],
        getMacroCalendar: async () => ({ events: [] }),
      } as unknown as HeadlessPaneContext["apiClient"],
    };
    const skewArgs: HeadlessPaneLoadArgs = {
      rawArgument: "XOM",
      argument: "XOM",
      symbols: ["XOM"],
      options: { tab: "skew", ivSource: "recomputed", priceSide: "mid", axis: "spot", tenors: "listed", limit: 18 },
    };
    const sparseSkew = await volSurfaceHeadless.load(skewArgs, sparseOnlyCtx);
    expect(sparseSkew.errors).toEqual([]);
    expect(sparseSkew.failed).toBe(true);
    expect(sparseSkew.unavailableSymbols).toEqual(["XOM"]);
    const sparseSkewTables = headlessReportTables(
      volSurfaceHeadless,
      sparseSkew,
      skewArgs,
      "OVDV",
      deriveHeadlessFreshness(volSurfaceHeadless, sparseSkew),
      { complete: false, unavailableSymbols: sparseSkew.unavailableSymbols ?? [] },
    );
    const skewTable = sparseSkewTables.tables.find((table) => table.title === "Skew");
    const daysCol = skewTable?.columns.indexOf("Days") ?? -1;
    expect(daysCol).toBeGreaterThan(0);
    expect(Number(skewTable?.rows[0]?.[daysCol])).toBeGreaterThan(0);
    expect(sparseSkewTables.tables.some((table) => table.title === "Warnings")).toBe(true);
    expect(reportFailure({
      empty: false,
      rowCount: sectionRowCount(sparseSkew.sections),
      symbols: ["XOM"],
      unavailableSymbols: sparseSkew.unavailableSymbols ?? [],
      errors: sparseSkew.errors,
      failed: sparseSkew.failed,
    }, "fn OVDV XOM", { tables: sparseSkewTables })?.code).toBe("no_data");

    const sparseSurface = await volSurfaceHeadless.load(surfaceArgs, sparseOnlyCtx);
    expect(sparseSurface.errors).toEqual([]);
    expect(sparseSurface.failed).toBe(true);
    const sparseSurfaceTables = headlessReportTables(
      volSurfaceHeadless,
      sparseSurface,
      surfaceArgs,
      "OVDV",
      deriveHeadlessFreshness(volSurfaceHeadless, sparseSurface),
      { complete: false, unavailableSymbols: sparseSurface.unavailableSymbols ?? [] },
    );
    const expiriesTable = sparseSurfaceTables.tables.find((table) => table.title === "Expiries");
    const rateCol = expiriesTable?.columns.indexOf("Rate (%)") ?? -1;
    expect(rateCol).toBeGreaterThan(0);
    expect(Number(expiriesTable?.rows[0]?.[rateCol])).toBeGreaterThan(0);
    expect(reportFailure({
      empty: false,
      rowCount: sectionRowCount(sparseSurface.sections),
      symbols: ["XOM"],
      unavailableSymbols: sparseSurface.unavailableSymbols ?? [],
      errors: sparseSurface.errors,
      failed: sparseSurface.failed,
    }, "fn OVDV XOM", { tables: sparseSurfaceTables })?.code).toBe("no_data");

    const sparseTerm = await volSurfaceHeadless.load(termArgs, sparseOnlyCtx);
    expect(sparseTerm.failed).toBeUndefined();
    const sparseTermTables = headlessReportTables(
      volSurfaceHeadless,
      sparseTerm,
      termArgs,
      "OVDV",
      deriveHeadlessFreshness(volSurfaceHeadless, sparseTerm),
      { complete: false, unavailableSymbols: sparseTerm.unavailableSymbols ?? [] },
    );
    expect(reportFailure({
      empty: false,
      rowCount: sectionRowCount(sparseTerm.sections),
      symbols: ["XOM"],
      unavailableSymbols: sparseTerm.unavailableSymbols ?? [],
      errors: sparseTerm.errors,
      failed: sparseTerm.failed,
    }, "fn OVDV XOM", { tables: sparseTermTables })).toBeNull();
  } finally {
    setSystemTime();
  }
});

test("compact put Greeks sign only a nonzero displayed magnitude", () => {
  const put = contract(38000, 0.4, 10, 10);
  const cell = (delta: number) => formatOptionCellText({
    strike: put.strike, put, isPositionStrike: false,
    putGreeks: { delta } as NonNullable<Parameters<typeof formatOptionCellText>[0]["putGreeks"]>,
  }, { field: "delta", side: "put", width: 6 });
  expect(cell(-0.00002)).toBe(".000");
  expect(cell(-0.0006)).toBe("-.001");
  expect(cell(0.00002)).toBe(".000");
});

test("optionModelSpot, options-chain, and vol-surface keep the chain's closing session spot and never apply pre-market prints to closed quotes", async () => {
  const preMarketNow = Date.parse("2026-12-16T11:20:00Z"); // 06:20 ET pre-market
  const tueClose = "2026-12-15T21:14:50.000Z";
  const expiration = Date.UTC(2027, 0, 15) / 1000;
  const instrument = { symbol: "FXE", exchange: "ARCA", instrumentType: "ETF" };
  const tueChain: OptionsChain = {
    underlyingSymbol: "FXE",
    expirationDates: [expiration],
    asOf: tueClose,
    calls: [{ ...contract(99, 0.07, 10, 100), expiration, bid: 1.05, ask: 1.15, lastPrice: 1.1 }],
    puts: [{ ...contract(99, 0.07, 10, 100), expiration, bid: 0.70, ask: 0.80, lastPrice: 0.75 }],
  };

  // Streamed pre-market tick cleared regularClose, leaving previousClose + previousCloseDate for Tue 15 Dec.
  const streamedPreQuote = createTestQuote({
    symbol: "FXE",
    exchangeName: "ARCA",
    instrumentType: "ETF",
    price: 98.86,
    preMarketPrice: 98.86,
    previousClose: 99.35,
    previousCloseDate: "2026-12-15",
    regularClose: undefined,
    regularCloseSessionDate: undefined,
    marketState: "PRE",
    lastUpdated: preMarketNow,
  });
  expect(optionModelSpot(streamedPreQuote, tueChain, preMarketNow, "ARCA", instrument)).toMatchObject({
    price: 99.35,
    basis: "close",
    session: null,
    sessionDate: "2026-12-15",
  });

  // Same recovery when previousCloseDate is absent but changeSessionDate is Wed 16 Dec (previous US session = Tue 15 Dec).
  const changeDateQuote = createTestQuote({
    ...streamedPreQuote,
    previousCloseDate: undefined,
    changeSessionDate: "2026-12-16",
  });
  expect(optionModelSpot(changeDateQuote, tueChain, preMarketNow, "ARCA", instrument)).toMatchObject({
    price: 99.35,
    basis: "close",
    session: null,
    sessionDate: "2026-12-15",
  });

  // Same recovery from settled dailyHistory when both regularClose and previousClose are absent.
  // A non-partial Wed 00:00Z bar (NY date Tue) must never be mistaken for Tuesday's close.
  const preOnlyQuote = createTestQuote({
    symbol: "FXE",
    exchangeName: "ARCA",
    instrumentType: "ETF",
    price: 98.86,
    preMarketPrice: 98.86,
    previousClose: undefined,
    previousCloseDate: undefined,
    regularClose: undefined,
    regularCloseSessionDate: undefined,
    marketState: "PRE",
    lastUpdated: preMarketNow,
  });
  expect(optionModelSpot(preOnlyQuote, tueChain, preMarketNow, "ARCA", instrument, [
    { date: new Date("2026-12-15T00:00:00Z"), close: 99.35 },
    { date: new Date("2026-12-16T00:00:00Z"), close: 98.86 },
  ])).toMatchObject({
    price: 99.35,
    basis: "close",
    session: null,
    sessionDate: "2026-12-15",
  });
  expect(optionModelSpot(preOnlyQuote, tueChain, preMarketNow, "ARCA", instrument, [
    { date: new Date("2026-12-16T00:00:00Z"), close: 98.86 },
  ])).toBeNull();
  // A non-midnight bar stamped at Tuesday's NY close still matches Tue 15 Dec.
  expect(optionModelSpot(preOnlyQuote, tueChain, preMarketNow, "ARCA", instrument, [
    { date: new Date("2026-12-15T21:00:00Z"), close: 99.35 },
  ])).toMatchObject({
    price: 99.35,
    basis: "close",
    session: null,
    sessionDate: "2026-12-15",
  });

  // Without any matching session close, never substitute pre-market 98.86 onto closed quotes.
  expect(optionModelSpot(preOnlyQuote, tueChain, preMarketNow, "ARCA", instrument)).toBeNull();
  const valued = valueChainAtModelSpot(tueChain, { spot: 98.86, quote: preOnlyQuote }, preMarketNow, "ARCA");
  expect(valued.spot).toBeNull();
  expect(valued.chain.calls[0]?.impliedVolatility).toBe(0.07);

  // loadVolatilitySurface also refuses to fit off raw request.spot when quote is pre-market only.
  const surface = await loadVolatilitySurface(
    { instrument: { symbol: "FXE", exchange: "ARCA" }, quote: preOnlyQuote, spot: 98.86 },
    {
      loadOptions: async () => ({
        key: "FXE", phase: "ready", data: tueChain, lastGoodData: null, source: "test", attempts: [], staleAt: null, fetchedAt: preMarketNow, error: null,
      }),
      loadYieldCurve: async () => [{ maturity: "1M", maturityYears: 1 / 12, yield: 4, asOf: "2026-12-15" }],
      now: () => preMarketNow,
    },
  );
  expect(surface.expiries.some((expiry) => expiry.fit)).toBe(false);
  expect(surface.failures.some((failure) => failure.message.includes("extended-hours print not substituted"))).toBe(true);
});

test("volSurfaceHeadless falls back to latest stored close surface when live quotes fail cleaning and succeeds on thin --tab skew", async () => {
  const preMarketNow = Date.parse("2026-12-16T11:20:00Z");
  setSystemTime(new Date(preMarketNow));
  try {
    const exp = Date.UTC(2027, 5, 17) / 1000;
    const quote = createTestQuote({
      symbol: "FXE", exchangeName: "ARCA", instrumentType: "ETF",
      price: 99.35, regularClose: 99.35, regularCloseSessionDate: "2026-12-15", marketState: "PRE", lastUpdated: preMarketNow,
    });
    const uncleanChain: OptionsChain = {
      underlyingSymbol: "FXE", expirationDates: [exp], asOf: "2026-12-15T21:14:00Z",
      calls: [{ ...contract(100, 0, 0, 0), expiration: exp, bid: 0, ask: 1.0, lastPrice: 0.5 }],
      puts: [{ ...contract(100, 0, 0, 0), expiration: exp, bid: 0, ask: 1.0, lastPrice: 0.5 }],
    };
    const storedPayload = {
      version: 1,
      symbol: "FXE",
      sessionDate: "2026-12-15",
      capturedAt: "2026-12-15T21:15:00Z",
      spot: 99.35,
      surface: {
        version: 1,
        symbol: "FXE",
        spot: 99.35,
        spotAsOf: "2026-12-15T21:00:00Z",
        capturedAt: "2026-12-15T21:15:00Z",
        source: "stored close capture",
        failures: [],
        expiries: [{
          expiration: exp,
          years: 184 / 365,
          rate: 0.04,
          rateMethod: "treasury-interpolated",
          rateAsOf: ["2026-12-15"],
          forward: 101.0,
          dividendYield: 0.02,
          atmIV: 0.068,
          termSlope: null,
          skew: { put25: null, call25: null, riskReversal: null, butterfly: null, moneynessSkew: null },
          expectedMove: { strike: 101, straddle: null, straddlePercent: null, sigma: 4.8, sigmaPercent: 4.83 },
          fit: {
            method: "svi",
            years: 184 / 365,
            residual: 0.0005,
            points: [
              { strike: 99, logMoneyness: Math.log(99 / 101), volatility: 0.068, totalVariance: 0.068 * 0.068 * (184 / 365) },
              { strike: 101, logMoneyness: 0, volatility: 0.068, totalVariance: 0.068 * 0.068 * (184 / 365) },
              { strike: 103, logMoneyness: Math.log(103 / 101), volatility: 0.069, totalVariance: 0.069 * 0.069 * (184 / 365) },
            ],
            droppedPoints: 0,
            parameters: { a: 0.0023, b: 0.01, rho: -0.1, m: 0, sigma: 0.1 },
            slopes: [],
            fallbackReason: null,
          },
          filterCounts: { total: 6, accepted: 3, missingQuote: 0, crossedQuote: 0, wideSpread: 0, noOpenInterest: 0, deepItm: 0, solverFailed: 0 },
          warnings: [],
          asOf: "2026-12-15T21:14:00Z",
          points: [
            [99, 0, 0.068, 1.2, 1.15, 1.25, 100, "FXE270617P00099000"],
            [101, 1, 0.068, 2.0, 1.95, 2.05, 100, "FXE270617C00101000"],
            [103, 1, 0.069, 1.1, 1.05, 1.15, 100, "FXE270617C00103000"],
          ],
        }],
      },
    };
    const ctx: HeadlessPaneContext = {
      marketData: createTestDataProvider({
        getQuote: async () => quote,
        getOptionsChain: async () => uncleanChain,
      }),
      apiClient: {
        getCloudYieldCurve: async () => [{ maturity: "1Y", maturityYears: 1, yield: 4, asOf: "2026-12-15" }],
        impliedVolatility: async (path: string) => (path.startsWith("surface-dates")
          ? { version: 1, symbol: "FXE", dates: ["2026-12-15"] }
          : storedPayload),
      } as unknown as HeadlessPaneContext["apiClient"],
      config: createDefaultConfig("."),
      signal: new AbortController().signal,
    };

    const baseOptions = { tab: "surface", ivSource: "recomputed", priceSide: "mid", axis: "spot", tenors: "listed", limit: 18 };
    const surfaceReport = await volSurfaceHeadless.load({ rawArgument: "FXE", argument: "FXE", symbols: ["FXE"], options: baseOptions }, ctx);
    expect(surfaceReport.failed).toBeUndefined();
    expect(surfaceReport.freshness?.asOf).toBe("2026-12-15");
    expect(surfaceReport.notes?.some((note) => note.includes("2026-12-15 stored close surface"))).toBe(true);

    const skewReport = await volSurfaceHeadless.load({ rawArgument: "FXE", argument: "FXE", symbols: ["FXE"], options: { ...baseOptions, tab: "skew" } }, ctx);
    expect(skewReport.failed).toBeUndefined();
    expect(skewReport.freshness?.asOf).toBe("2026-12-15");

    // OMON / DES Options also fall back to the stored close-surface ATM IV with its dated label
    // when the prior-close chain yields no ATM IV.
    const omonCtx: HeadlessPaneContext = {
      ...ctx,
      apiClient: {
        getCloudYieldCurve: async () => [{ maturity: "1Y", maturityYears: 1, yield: 4, asOf: "2026-12-15" }],
        impliedVolatility: async (path: string) => {
          if (path.startsWith("surface-dates")) return { version: 1, symbol: "FXE", dates: ["2026-12-15"] };
          if (path.startsWith("surface?")) return storedPayload;
          return { version: 1, symbol: "FXE", asOf: "2026-12-15", status: "ready", coverage: null, stats: { iv30: null, iv90: null }, latest: null, series: [], warnings: [] };
        },
      } as unknown as HeadlessPaneContext["apiClient"],
    };
    const omonArgs = { rawArgument: "FXE", argument: "FXE", symbols: ["FXE"], options: { strikes: "all", columns: "bid,ask,last,iv,delta,volume,openInterest" } };
    const omonReport = await optionsHeadless.load(omonArgs, omonCtx);
    const omonSummary = omonReport.sections[0]!;
    if (!("entries" in omonSummary) || !omonSummary.entries) throw new Error("Missing summary");
    const atmEntry = omonSummary.entries.find((entry) => entry.key === "atmIv");
    expect(atmEntry?.value).toBeCloseTo(0.068, 4);
    expect(atmEntry?.formatted).toBe("6.8% · close surface 15 Dec");
    expect((omonReport.metadata as { atmIvSource?: unknown }).atmIvSource).toMatchObject({
      basis: "close-surface",
      sessionDate: "2026-12-15",
      matchedExpiry: true,
    });
    const omonText = renderHeadlessPaneText(optionsHeadless, omonReport, omonArgs, "OMON");
    expect(omonText).toContain("6.8% · close surface 15 Dec");

    // The OMON and DES Options pane band says it the same way at every width, never the bare
    // "15 Dec" of a live figure: a cell too narrow for the tag gives the figure two columns or a whole row instead.
    const figures = optionsSummaryItems({
      spot: { id: "spot", label: "Spot", value: "98.52", detail: "-0.83 -0.84%" },
      summary: null,
      closeSurfaceAtm: { value: 0.068, sessionDate: "2026-12-15", capturedAt: "2026-12-15T21:15:00Z", spot: 99.35, expiration: exp, daysToExpiry: 184, matchedExpiry: true },
      enrichment: null,
      currency: "USD",
      ivRank: { stats: null },
    });
    const atmFigure = figures.find((item) => item.id === "atm-iv")!;
    expect([atmFigure.value, atmFigure.detail, atmFigure.detailVariants]).toEqual(["6.8%", "close surface 15 Dec", undefined]);
    const expiryItem = { id: "expiry", label: "Expiry", value: "18 Dec 2026", detail: "(2d)" };
    const placements = [40, 64, 80, 100, 125, 160, 220].map((width) => {
      const statWidth = width - 2;
      const band = optionsStatBand({ figures, expiryItem, width, statWidth });
      const atm = band.items.find((item) => item.id === "atm-iv")!;
      expect(atm.detail).toBe("close surface 15 Dec");
      // A whole row goes after the cells, where the tag has the row's width.
      if (atm.wide) expect(band.items.slice(band.items.indexOf(atm)).every((item) => item.wide)).toBe(true);
      else expect(statDetailFits(band.items, statWidth, band.columns, atm)).toBe(true);
      return atm.wide ? "row" : atm.span === 2 ? "two columns" : "cell";
    });
    // The 1000 px DES tab (125 cells) has four columns, too narrow for the tag in one; 220 cells has room.
    expect(placements[4]).toBe("two columns");
    expect(placements.at(-1)).toBe("cell");
  } finally {
    setSystemTime();
  }
});
