import { expect, test } from "bun:test";
import {
  buyAndHoldReturns,
  concentration,
  historicalTail,
  pairedReturns,
  regressReturns,
  rollingBasketRisk,
  rollingBeta,
  sinceBasketRisk,
  subtractReturns,
} from "./risk-math";
import type { DatedReturn } from "../../../../portfolio/return-metrics";
import { fetchPortfolioRiskMarket, RISK_FACTOR_INSTRUMENTS } from "./risk-client";
import { isVenueTradingDay } from "../../../../market-data/market/freshness";
import { accountFxPair, riskConversion } from "./risk-fx";
import { buildPortfolioRisk, portfolioRiskRequests, riskCoverageLine, riskCoverageNotices } from "./risk-model";
import { loadPortfolioOptionBook, portfolioOptionGreeks } from "./risk-options";
import { comparePortfolioSectors } from "./risk-sectors";
import type { ScenarioLoaderDependencies } from "../../derivatives/options-scenario/client";
import type { TickerFinancials } from "../../../../types/financials";
import type { Portfolio, TickerRecord } from "../../../../types/ticker";

test("a majority-unclassified benchmark cannot imply active sector weights", () => {
  const positions = [{ symbol: "CRM", marketValue: 100 }];
  const sectors = new Map([["CRM", "Information Technology"]]);
  const benchmark = (classified: number) => ({ members: [
    { weight: classified, sector: "Information Technology" }, { weight: 1 - classified, sector: null },
  ] } as Parameters<typeof comparePortfolioSectors>[2]);
  expect(comparePortfolioSectors(positions, 100, benchmark(0.01), sectors)).toMatchObject({
    mostlyUnclassified: true, rows: expect.arrayContaining([expect.objectContaining({ benchmarkWeightPercent: null, activeWeightPp: null })]),
  });
  expect(comparePortfolioSectors(positions, 100, benchmark(0.9), sectors).mostlyUnclassified).toBe(false);
});
function returns(length = 140): DatedReturn[] {
  const start = Date.parse("2025-01-01");
  return Array.from({ length }, (_, index) => ({
    startDateKey: new Date(start + index * 86_400_000)
      .toISOString()
      .slice(0, 10),
    dateKey: new Date(start + (index + 1) * 86_400_000)
      .toISOString()
      .slice(0, 10),
    value: Math.sin(index) / 100,
  }));
}
test("historical VaR uses the declared tail and expected shortfall retains tail losses", () => {
  const tail = historicalTail([...Array(57).fill(0.01), -0.03, -0.02, -0.01])!;
  expect(tail.var).toBe(0.01);
  expect(tail.expectedShortfall).toBeCloseTo(0.02, 12);
  expect(historicalTail(Array(59).fill(0))).toBeNull();
  expect(historicalTail(Array(60).fill(0.01))).toEqual({
    var: 0,
    expectedShortfall: 0,
  });
});
test("beta matches both interval endpoints and refuses a constant explanatory series", () => {
  const factor = returns(),
    asset = factor.map((row) => ({ ...row, value: 0.001 + 2 * row.value }));
  const result = regressReturns(asset, factor)!;
  expect(result.beta).toBeCloseTo(2, 12);
  expect(result.intercept).toBeCloseTo(0.001, 12);
  expect(result.rSquared).toBeCloseTo(1, 12);
  expect(
    regressReturns(
      asset,
      factor.map((row) => ({ ...row, value: 0 })),
    ),
  ).toBeNull();
  const wrong = factor.map((row) => ({ ...row, startDateKey: "2024-01-01" }));
  expect(pairedReturns(asset, wrong)).toEqual([]);
  expect(regressReturns(asset, wrong)).toBeNull();
  expect(subtractReturns(asset, factor)[0]!.value).toBeCloseTo(
    0.001 + factor[0]!.value,
    12,
  );
});
test("rolling risk preserves missing intervals and computes same-horizon historical percentiles", () => {
  const asset = returns(),
    sample = pairedReturns(asset, asset);
  const result = rollingBasketRisk(sample);
  expect(result.find((row) => row.id === "active")!.value).toBe(0);
  expect(result.find((row) => row.id === "active")!.rank.percentile).toBe(50);
  expect(result.find((row) => row.id === "tracking")!.value).toBe(0);
  expect(
    result.every(
      (row) =>
        row.samples === 60 && row.startDate === sample.at(-60)!.startDateKey,
    ),
  ).toBe(true);
  const missing = sample.filter((_, index) => index !== 100);
  expect(rollingBasketRisk(missing).every((row) => row.value === null)).toBe(
    true,
  );
  expect(rollingBeta(asset, asset, "Market", "market").value).toBeCloseTo(
    1,
    12,
  );
  expect(rollingBeta(asset, asset, "Market", "market").rank.percentile).toBe(
    50,
  );
});
test("risk since a filing date runs from the last close on or before it, over the trailing unbroken sessions", () => {
  // Weekday sessions only: 2025-05-10 is a Saturday, so the window starts at Friday's close.
  const sessions = returns(200).filter((row) => ![0, 6].includes(new Date(row.dateKey).getUTCDay()));
  const sample = pairedReturns(
    sessions.map((row, index) => ({ ...row, startDateKey: sessions[index - 1]?.dateKey ?? row.startDateKey })),
    sessions.map((row, index) => ({ ...row, startDateKey: sessions[index - 1]?.dateKey ?? row.startDateKey, value: 0.001 })),
  );
  const rows = sinceBasketRisk(sample, "2025-05-10");
  const window = sample.filter((row) => row.dateKey > "2025-05-10");
  const value = (id: string) => rows.find((row) => row.id === id)!;
  expect(window[0]!.startDateKey).toBe("2025-05-09");
  expect(value("return")).toMatchObject({ label: "Basket return since 2025-05-09", startDate: "2025-05-09", samples: window.length });
  expect(value("return").value).toBeCloseTo(100 * (window.reduce((wealth, row) => wealth * (1 + row.value), 1) - 1), 10);
  expect(value("benchmark").label).toBe("Benchmark return (SPY) since 2025-05-09");
  expect(value("return").rank.percentile).toBeNull();
  expect(value("return").history.at(-1)!.value).toBe(value("return").value);
  // Fewer than 60 sessions: no tail estimate.
  expect(window.length).toBeLessThan(60);
  expect(value("var")).toMatchObject({ label: "1D VaR 95% (since 2025-05-09)", value: null });
  // A missing session after the filing restarts the window after the gap.
  const gapped = sample.filter((row) => row.dateKey !== window[3]!.dateKey);
  expect(sinceBasketRisk(gapped, "2025-05-10")[0]!.startDate).toBe(window[4]!.startDateKey);
});
test("a held basket starts at the close on or before the filing, holds a halted holding flat until its return lands, and names what ends it", () => {
  const point = (startDateKey: string, dateKey: string, value: number) => ({ startDateKey, dateKey, value });
  // Filed on Saturday 15 Aug: bought at Friday's close, valued on the benchmark's sessions.
  const calendar = [point("2026-08-13", "2026-08-14", 0), point("2026-08-14", "2026-08-17", 0), point("2026-08-17", "2026-08-18", 0), point("2026-08-18", "2026-08-19", 0), point("2026-08-19", "2026-08-20", 0)];
  const a = [point("2026-08-13", "2026-08-14", 0.5), point("2026-08-14", "2026-08-17", 0.1), point("2026-08-17", "2026-08-18", 0), point("2026-08-18", "2026-08-19", 0.2), point("2026-08-19", "2026-08-20", 0)];
  // B is halted on 19 Aug: no close that day, then one return over both days.
  const b = [point("2026-08-13", "2026-08-14", -0.5), point("2026-08-14", "2026-08-17", -0.1), point("2026-08-17", "2026-08-18", 0.1), point("2026-08-18", "2026-08-20", 0.1)];
  const held = buyAndHoldReturns([{ weight: 0.5, returns: a }, { weight: 0.5, returns: b }], "2026-08-15", calendar);
  expect(held.returns.map((row) => `${row.startDateKey}/${row.dateKey}`)).toEqual(["2026-08-14/2026-08-17", "2026-08-17/2026-08-18", "2026-08-18/2026-08-19", "2026-08-19/2026-08-20"]);
  // 1.1 and 0.9 after the first session; B's 10% lands on its 0.495 share on the 20th, flat the day before.
  expect(held.returns.map((row) => row.value)).toEqual([0, 0.045, 1.155 / 1.045 - 1, 1.2045 / 1.155 - 1].map((value) => expect.closeTo(value, 12) as unknown as number));
  // Over the run, the basket is worth each holding's weight times its own price move: 0.5 x 1.32 + 0.5 x 1.089.
  expect(held.returns.reduce((wealth, row) => wealth * (1 + row.value), 1)).toBeCloseTo(1.2045, 12);
  expect(held).toMatchObject({ cutShort: null, unpriced: [] });

  // C's closes stop on the 18th, so the basket stops there and says so; D has no close by the filing and is left out.
  const c = a.slice(0, 3);
  const d = [point("2026-08-17", "2026-08-18", 0.3)];
  const short = buyAndHoldReturns([{ weight: 0.5, returns: a }, { weight: 0.3, returns: c }, { weight: 0.2, returns: d }], "2026-08-15", calendar);
  expect(short.returns.at(-1)!.dateKey).toBe("2026-08-18");
  expect(short).toMatchObject({ cutShort: { holding: 1, date: "2026-08-18" }, unpriced: [2] });
});

test("concentration uses gross signed exposure and never renormalizes an unvalued holding", () => {
  const result = concentration([
    { id: "a", value: 60 },
    { id: "b", value: -40 },
  ])!;
  expect(result.gross).toBe(100);
  expect(result.net).toBe(20);
  expect(result.hhi).toBeCloseTo(0.52, 12);
  expect(result.top).toBe(0.6);
  expect(
    concentration([
      { id: "a", value: 60 },
      { id: "b", value: null },
    ]),
  ).toBeNull();
});

test("each factor proxy's closes are read on the venue its quote names, so a fund that moved venue still has its factor", async () => {
  // IEF had moved from Arca to Nasdaq: asked on Arca its history came back partial, and Rates and Credit were blank on every book.
  const now = new Date("2026-12-02T12:00:00Z");
  const listed: Record<string, string> = { ...Object.fromEntries(RISK_FACTOR_INSTRUMENTS.map((row) => [row.symbol, row.exchange])), HYG: "NASDAQ", AAPL: "NASDAQ" };
  const days: string[] = [];
  for (let time = Date.parse("2025-06-02"); time < Date.parse("2026-12-02"); time += 86_400_000) {
    const day = new Date(time).toISOString().slice(0, 10);
    if (isVenueTradingDay("NYSE", day)) days.push(day);
  }
  const closes = days.map((day, index) => ({ date: `${day}T00:00:00.000Z`, close: 100 + Math.sin(index) }));
  // The service answers a proxy asked by its symbol alone under the symbol, or under the venue it found for it (HYG as
  // NASDAQ). Matched by venue alone, the second dropped every factor quote, and the quote of SPY held on Arca with them.
  for (const answeredAt of ["asked", "listing"] as const) {
    const asked: string[] = [];
    const client = {
      getCloudQuotesBatch: async (targets: ReadonlyArray<{ symbol: string; exchange?: string }>) => ({ data: { items: targets.map((target) => ({
        symbol: target.symbol, exchange: answeredAt === "listing" ? target.exchange || listed[target.symbol] : target.exchange ?? "", status: "success",
        data: { symbol: target.symbol, currency: "USD", price: 100, lastUpdated: now.getTime() - 60_000,
          listingExchangeName: target.exchange || listed[target.symbol] },
      })) } }),
      getCloudHistory: async (symbol: string, exchange: string) => {
        asked.push(`${symbol}:${exchange}`);
        return exchange === listed[symbol]
          ? { status: "success", data: closes }
          : { status: "partial", data: [...closes.slice(0, -1), { date: closes.at(-1)!.date, close: null }] };
      },
      getCloudFredSeries: async () => { throw new Error("not needed"); },
      getCloudExchangeRate: async () => { throw new Error("not needed"); },
    } as unknown as Parameters<typeof fetchPortfolioRiskMarket>[1];
    const book = [{ symbol: "SPY", exchange: "ARCA", quantity: 10 }, { symbol: "AAPL", exchange: "NASDAQ", quantity: 5 }];
    const market = await fetchPortfolioRiskMarket(book, client, now);
    for (const { symbol } of RISK_FACTOR_INSTRUMENTS) {
      const history = market.histories.find((row) => row.instrument.symbol === symbol)!;
      expect([answeredAt, symbol, history.error, history.returns.length > 100]).toEqual([answeredAt, symbol, null, true]);
    }
    // The holdings are marked, SPY's by the quote it shares with its factor.
    for (const symbol of ["SPY", "AAPL"]) {
      expect([answeredAt, symbol, market.histories.find((row) => row.instrument.symbol === symbol)?.quote?.price]).toEqual([answeredAt, symbol, 100]);
    }
    // The table's id stays, which the model finds the proxy by; HYG's closes came from Nasdaq.
    expect(market.histories.find((row) => row.instrument.symbol === "HYG")!.instrument.exchange).toBe("ARCA");
    expect(asked).toContain("HYG:NASDAQ");
  }
});

test("a naira holding or account converts through USD/NGN's daily closes", () => {
  // fn PORT read "no daily FX pair for this currency" for DANGCEM:NGX and naira cash, though USDNGN=X has daily closes.
  expect(riskConversion("NGN")?.leg).toEqual({ currency: "NGN", instrument: { symbol: "NGN=X", exchange: "" }, invert: true });
  expect(accountFxPair("NGN")).toBe("USD/NGN");
});

test("a book read before the open is dated by the newest close it is valued at, not by when it loaded", () => {
  // Read at 00:08 UTC on 2 Dec, every mark a 1 Dec close: the concentration rows said 02 Dec, a day no price was from.
  const holding = (symbol: string, exchange: string, shares: number): TickerRecord => ({ metadata: {
    ticker: symbol, exchange, currency: "USD", name: symbol, portfolios: ["main"], watchlists: [], custom: {}, tags: [],
    positions: [{ portfolio: "main", shares, avgCost: 100, currency: "USD", broker: "manual" }],
  } });
  const history = (symbol: string, exchange: string, date: string, price: number) => ({
    instrument: { symbol, exchange }, currency: "USD", quote: null, returns: returns(), asOf: date,
    closeMark: { price, date, currency: "USD" }, error: null,
  });
  const portfolio = { id: "main", name: "Main", currency: "USD" } as Portfolio;
  const model = buildPortfolioRisk(portfolio, [holding("AAPL", "NASDAQ", 10), holding("SHEL", "NYSE", 20)], {
    // SHEL's newest close is the day before, its venue shut on 1 Dec.
    histories: [history("AAPL", "NASDAQ", "2026-12-01", 200), history("SHEL", "NYSE", "2026-11-30", 70)],
    yields: null, volatility: null, fetchedAt: "2026-12-02T00:08:00.000Z", warnings: [],
  });
  const dated = model.rows.holdings.filter((row) => ["top", "top-five", "hhi"].includes(row.id));
  expect(dated.map((row) => [row.id, row.asOf])).toEqual([["top", "2026-12-01"], ["top-five", "2026-12-01"], ["hhi", "2026-12-01"]]);
});

test("CHF portfolio return conversion labels apply to USD holdings and omit native CHF holdings", () => {
  const series = returns();
  const closes: Record<string, number> = {};
  for (const point of series) {
    closes[point.startDateKey] = 1.17;
    closes[point.dateKey] = 1.17;
  }
  const holding = (symbol: string, exchange: string, currency: string, shares: number): TickerRecord => ({ metadata: {
    ticker: symbol, exchange, currency, name: symbol, portfolios: ["chf"], watchlists: [], custom: {}, tags: [],
    positions: [{ portfolio: "chf", shares, avgCost: 100, currency, broker: "manual" }],
  } });
  const portfolio = { id: "chf", name: "Zurich", currency: "CHF" } as Portfolio;
  const model = buildPortfolioRisk(
    portfolio,
    [holding("ROP", "SWX", "CHF", 100), holding("MLYS", "NASDAQ", "USD", 500)],
    {
      histories: [
        {
          instrument: { symbol: "ROP", exchange: "SWX" },
          currency: "USD",
          converted: { currency: "CHF", fxAsOf: "2026-12-04" },
          quote: null,
          returns: series,
          asOf: "2026-12-04",
          closeMark: { price: 480, date: "2026-12-04", currency: "USD" },
          error: null,
        },
        {
          instrument: { symbol: "MLYS", exchange: "NASDAQ" },
          currency: "USD",
          quote: null,
          returns: series,
          asOf: "2026-12-04",
          closeMark: { price: 14.74, date: "2026-12-04", currency: "USD" },
          error: null,
        },
      ],
      accountFx: { currency: "CHF", pair: "USD/CHF", closes, first: series[0]!.startDateKey, asOf: "2026-12-04", error: null },
      fxRates: { CHF: 1 / 0.85266 },
      yields: null,
      volatility: null,
      fetchedAt: "2026-12-06T06:00:00.000Z",
      warnings: [],
    },
  );
  const rop = model.rows.holdings.find((row) => row.label === "ROP");
  const mlys = model.rows.holdings.find((row) => row.label === "MLYS");
  expect(rop?.detail).toContain("Returns to ");
  expect(rop?.detail).not.toContain("at daily USD/CHF closes");
  expect(mlys?.detail).toContain("Returns at daily USD/CHF closes to ");
  expect(model.notes.some((note) => note.startsWith("Non-US holdings are matched to the US close"))).toBe(true);
  expect(model.notes.some((note) => note.startsWith("Converted holdings are matched to the US close"))).toBe(false);
});

test("PORT and MARS price manual OCC option legs via fetchPortfolioRiskMarket without batch quote or explicit multiplier, and compute option Greeks safely", async () => {
  const now = Date.parse("2026-12-05T15:00:00Z"); // Saturday after Fri 4 Dec close
  const fridayClose = Date.parse("2026-12-04T21:00:00Z");
  const expiration = Date.UTC(2027, 2, 19) / 1000;
  const portfolio = { id: "collar", name: "Collar", currency: "USD" } as Portfolio;
  const stock: TickerRecord = { metadata: {
    ticker: "AVGO", exchange: "NASDAQ", currency: "USD", name: "Broadcom", portfolios: ["collar"], watchlists: [], custom: {}, tags: [],
    positions: [{ portfolio: "collar", shares: 10_000, avgCost: 317.18, currency: "USD", broker: "manual" }],
  } };
  // Manual OCC legs with NO explicit multiplier on the position records.
  const put: TickerRecord = { metadata: {
    ticker: "AVGO270319P00290000", exchange: "OPTIONS", currency: "USD", name: "AVGO 290P", portfolios: ["collar"], watchlists: [], custom: {}, tags: [],
    positions: [{ portfolio: "collar", shares: 100, avgCost: 22, currency: "USD", broker: "manual" }],
  } };
  const call: TickerRecord = { metadata: {
    ticker: "AVGO270319C00350000", exchange: "OPTIONS", currency: "USD", name: "AVGO 350C", portfolios: ["collar"], watchlists: [], custom: {}, tags: [],
    positions: [{ portfolio: "collar", shares: -100, avgCost: 24.62, currency: "USD", broker: "manual" }],
  } };

  // 1. Real fetchPortfolioRiskMarket flow (default estimate=false) with NO batch quote for option legs:
  // option legs are priced separately from equity basket eligibility via completed daily close, and valued at 100x.
  const tradingDays: string[] = [];
  for (let time = Date.parse("2025-06-02"); time <= Date.parse("2026-12-04"); time += 86_400_000) {
    const day = new Date(time).toISOString().slice(0, 10);
    if (isVenueTradingDay("NYSE", day)) tradingDays.push(day);
  }
  const equityCloses = tradingDays.map((day, index) => ({
    date: `${day}T00:00:00.000Z`,
    close: day === "2026-12-04" ? 317.18 : 280 + Math.sin(index) * 15,
  }));
  const proxyCloses = tradingDays.map((day, index) => ({
    date: `${day}T00:00:00.000Z`,
    close: 100 + Math.sin(index) * 2,
  }));
  const optionMarks: Record<string, number> = {
    AVGO270319P00290000: 22,
    AVGO270319C00350000: 24.62,
  };
  const askedHistories: string[] = [];
  const client = {
    getCloudQuotesBatch: async (targets: ReadonlyArray<{ symbol: string; exchange?: string }>) => ({
      data: {
        items: targets.map((target) => {
          if (target.symbol in optionMarks) {
            return { symbol: target.symbol, exchange: target.exchange ?? "", status: "error", data: null };
          }
          const price = target.symbol === "AVGO" ? 317.18 : 100;
          return {
            symbol: target.symbol,
            exchange: target.exchange ?? "",
            status: "success",
            data: {
              symbol: target.symbol,
              currency: "USD",
              price,
              lastUpdated: fridayClose,
              listingExchangeName: target.exchange || "NASDAQ",
            },
          };
        }),
      },
    }),
    getCloudHistory: async (symbol: string, exchange: string) => {
      askedHistories.push(symbol);
      if (symbol in optionMarks) {
        // Short option history (3 bars) with no 60-day equity cadence: still yields a verified closeMark.
        return {
          status: "success",
          currency: "USD",
          data: [
            { date: "2026-12-02T00:00:00.000Z", close: optionMarks[symbol]! - 1 },
            { date: "2026-12-03T00:00:00.000Z", close: optionMarks[symbol]! - 0.5 },
            { date: "2026-12-04T00:00:00.000Z", close: optionMarks[symbol]! },
          ],
        };
      }
      return {
        status: "success",
        currency: "USD",
        data: symbol === "AVGO" ? equityCloses : proxyCloses,
      };
    },
    getCloudFredSeries: async () => { throw new Error("not needed"); },
    getCloudExchangeRate: async () => { throw new Error("not needed"); },
  } as unknown as Parameters<typeof fetchPortfolioRiskMarket>[1];

  const requests = portfolioRiskRequests([stock, put, call], portfolio.id);
  expect(requests.find((row) => row.symbol === "AVGO270319P00290000")).toMatchObject({ unsupported: true, option: true });
  const market = await fetchPortfolioRiskMarket(requests, client, new Date(now));
  expect(askedHistories).toContain("AVGO270319P00290000");
  expect(askedHistories).toContain("AVGO270319C00350000");
  const putHistory = market.histories.find((row) => row.instrument.symbol === "AVGO270319P00290000");
  const callHistory = market.histories.find((row) => row.instrument.symbol === "AVGO270319C00350000");
  expect(putHistory?.quote).toBeNull();
  expect(putHistory?.returns).toEqual([]);
  expect(putHistory?.closeMark).toEqual({ price: 22, date: "2026-12-04", currency: "USD" });
  expect(callHistory?.closeMark).toEqual({ price: 24.62, date: "2026-12-04", currency: "USD" });

  const model = buildPortfolioRisk(portfolio, [stock, put, call], market);
  const putRow = model.coverage.leftOut.find((row) => row.symbol === "AVGO270319P00290000");
  const callRow = model.coverage.leftOut.find((row) => row.symbol === "AVGO270319C00350000");
  expect(putRow?.value).toBeCloseTo(220_000, 2);
  expect(callRow?.value).toBeCloseTo(246_200, 2);
  expect(model.coverage.unvalued).toBe(0);
  expect(model.coverage.holdingsValue).toBeCloseTo(3_171_800 + 220_000 + 246_200, 2);

  // 2. loadPortfolioOptionBook discovers manual OCC legs (inferring 100x without explicit multiplier),
  // rejects unmatched broker lots without falling back to OCC parsing, and rejects FOP lots.
  const ready = <T>(data: T) => ({ phase: "ready" as const, data, lastGoodData: data, source: "test", fetchedAt: now, staleAt: null, error: null, attempts: [] });
  const deps: ScenarioLoaderDependencies = {
    loadQuote: async () => ready({
      symbol: "AVGO", price: 312.2, regularClose: 317.18, regularCloseSessionDate: "2026-12-04",
      currency: "USD", change: 0, changePercent: 0, listingExchangeName: "NASDAQ", exchangeName: "NASDAQ",
      instrumentType: "EQUITY", marketState: "CLOSED", lastUpdated: fridayClose,
    }),
    loadSnapshot: async () => ready({ quote: { symbol: "AVGO", price: 312.2, regularClose: 317.18, currency: "USD" }, fundamentals: { dividendRate: 2.6, dividendYield: 2.6 / 312.2 } } as unknown as TickerFinancials),
    loadOptions: async () => ready({
      underlyingSymbol: "AVGO", expirationDates: [expiration], asOf: new Date(fridayClose).toISOString(), dataSource: "delayed" as const,
      calls: [{ contractSymbol: "AVGO270319C00350000", strike: 350, currency: "USD", lastPrice: 24.62, change: 0, percentChange: 0, bid: 24.4, ask: 24.8, impliedVolatility: 0.54, inTheMoney: false, expiration, lastTradeDate: fridayClose / 1000 }],
      puts: [{ contractSymbol: "AVGO270319P00290000", strike: 290, currency: "USD", lastPrice: 22, change: 0, percentChange: 0, bid: 21.8, ask: 22.2, impliedVolatility: 0.55, inTheMoney: false, expiration, lastTradeDate: fridayClose / 1000 }],
    }),
    loadYieldCurve: async () => [{ maturity: "3M", maturityYears: 0.25, yield: 4.35, asOf: "2026-12-04" }, { maturity: "1Y", maturityYears: 1, yield: 4.2, asOf: "2026-12-04" }],
    now: () => now,
  };
  const book = await loadPortfolioOptionBook([stock, put, call], portfolio, deps);
  expect(book.scope).toBe("listed");
  expect(book.complete).toBe(true);
  expect(book.positions).toHaveLength(2);
  const greeks = portfolioOptionGreeks(book, "USD", now);
  expect(greeks.complete).toBe(true);
  expect(greeks.total!.deltaDollars).toBeLessThan(-1_000_000);
  expect(Math.abs(greeks.total!.vega)).toBeGreaterThan(100);

  // Explicit multiplier precedence on a manual OCC leg (10 vs inferred 100).
  const miniPut: TickerRecord = { metadata: {
    ...put.metadata,
    positions: [{ portfolio: "collar", shares: 100, avgCost: 22, currency: "USD", broker: "manual", multiplier: 10 }],
  } };
  const miniBook = await loadPortfolioOptionBook([miniPut], portfolio, deps);
  expect(miniBook.positions[0]?.legs[0]?.multiplier).toBe(10);

  // Unmatched broker lot must NEVER fall back to manual OCC parsing.
  const unmatchedBrokerPut: TickerRecord = { metadata: {
    ...put.metadata,
    positions: [{ portfolio: "collar", shares: 10, avgCost: 22, currency: "USD", broker: "ibkr", brokerContractId: 999 }],
  } };
  const brokerBook = await loadPortfolioOptionBook([unmatchedBrokerPut], portfolio, deps);
  expect(brokerBook.complete).toBe(false);
  expect(brokerBook.positions).toHaveLength(0);
  expect(brokerBook.warnings[0]).toContain("Exact broker contract identity is unavailable");

  // Manual FOP with OCC-shaped symbol must NEVER be priced on equity options chain.
  const manualFop: TickerRecord = { metadata: {
    ...put.metadata,
    assetCategory: "FOP",
    exchange: "CME",
  } };
  const fopBook = await loadPortfolioOptionBook([manualFop], portfolio, deps);
  expect(fopBook.complete).toBe(false);
  expect(fopBook.positions).toHaveLength(0);
  expect(fopBook.warnings[0]).toContain("Only standard listed equity/ETF/index options are supported");
});

test("PORT keeps broker option snapshot value when no batch quote arrives and never overrides it with a per-unit fallback close", async () => {
  const now = Date.parse("2026-12-05T15:00:00Z");
  const fridayClose = Date.parse("2026-12-04T21:00:00Z");
  const portfolio = { id: "broker:ibkr", name: "IBKR", currency: "USD", brokerId: "ibkr" } as Portfolio;
  const stock: TickerRecord = { metadata: {
    ticker: "AVGO", exchange: "NASDAQ", currency: "USD", name: "Broadcom", portfolios: ["broker:ibkr"], watchlists: [], custom: {}, tags: [],
    positions: [{ portfolio: "broker:ibkr", shares: 100, avgCost: 300, marketValue: 31_718, currency: "USD", broker: "ibkr" }],
  } };
  // Broker option: 1 contract, no explicit multiplier, broker marketValue $500, daily close $5/unit, no batch quote.
  const brokerPut: TickerRecord = { metadata: {
    ticker: "AVGO270319P00290000", exchange: "OPTIONS", currency: "USD", name: "AVGO 290P", assetCategory: "OPT",
    portfolios: ["broker:ibkr"], watchlists: [], custom: {}, tags: [],
    positions: [{ portfolio: "broker:ibkr", shares: 1, avgCost: 400, marketValue: 500, currency: "USD", broker: "ibkr" }],
  } };
  // Manual adjusted option (unknown multiplier): must also skip fallback close pricing.
  const adjustedPut: TickerRecord = { metadata: {
    ticker: "AVGO1270319P00290000", exchange: "OPTIONS", currency: "USD", name: "AVGO1 290P", assetCategory: "OPT",
    portfolios: ["broker:ibkr"], watchlists: [], custom: {}, tags: [],
    positions: [{ portfolio: "broker:ibkr", shares: 1, avgCost: 5, currency: "USD", broker: "manual" }],
  } };

  const tradingDays: string[] = [];
  for (let time = Date.parse("2025-06-02"); time <= Date.parse("2026-12-04"); time += 86_400_000) {
    const day = new Date(time).toISOString().slice(0, 10);
    if (isVenueTradingDay("NYSE", day)) tradingDays.push(day);
  }
  const equityCloses = tradingDays.map((day, index) => ({
    date: `${day}T00:00:00.000Z`,
    close: day === "2026-12-04" ? 317.18 : 280 + Math.sin(index) * 15,
  }));
  const proxyCloses = tradingDays.map((day, index) => ({
    date: `${day}T00:00:00.000Z`,
    close: 100 + Math.sin(index) * 2,
  }));
  const askedHistories: string[] = [];
  const client = {
    getCloudQuotesBatch: async (targets: ReadonlyArray<{ symbol: string; exchange?: string }>) => ({
      data: {
        items: targets.map((target) => {
          if (target.symbol === "AVGO270319P00290000" || target.symbol === "AVGO1270319P00290000") {
            return { symbol: target.symbol, exchange: target.exchange ?? "", status: "error", data: null };
          }
          const price = target.symbol === "AVGO" ? 317.18 : 100;
          return {
            symbol: target.symbol,
            exchange: target.exchange ?? "",
            status: "success",
            data: { symbol: target.symbol, currency: "USD", price, lastUpdated: fridayClose, listingExchangeName: target.exchange || "NASDAQ" },
          };
        }),
      },
    }),
    getCloudHistory: async (symbol: string) => {
      askedHistories.push(symbol);
      if (symbol === "AVGO270319P00290000" || symbol === "AVGO1270319P00290000") {
        return {
          status: "success",
          currency: "USD",
          data: [{ date: "2026-12-04T00:00:00.000Z", close: 5 }],
        };
      }
      return { status: "success", currency: "USD", data: symbol === "AVGO" ? equityCloses : proxyCloses };
    },
    getCloudFredSeries: async () => { throw new Error("not needed"); },
    getCloudExchangeRate: async () => { throw new Error("not needed"); },
  } as unknown as Parameters<typeof fetchPortfolioRiskMarket>[1];

  const requests = portfolioRiskRequests([stock, brokerPut, adjustedPut], portfolio.id);
  expect(requests.find((row) => row.symbol === "AVGO270319P00290000")?.option).toBeUndefined();
  expect(requests.find((row) => row.symbol === "AVGO1270319P00290000")?.option).toBeUndefined();

  const market = await fetchPortfolioRiskMarket(requests, client, new Date(now));
  expect(askedHistories).not.toContain("AVGO270319P00290000");
  expect(askedHistories).not.toContain("AVGO1270319P00290000");

  const model = buildPortfolioRisk(portfolio, [stock, brokerPut, adjustedPut], market);
  expect(model.coverage.leftOut.find((row) => row.symbol === "AVGO270319P00290000")?.value).toBeCloseTo(500, 6);
  expect(model.coverage.leftOut.find((row) => row.symbol === "AVGO1270319P00290000")?.value).toBeNull();

  // Defense in depth: even if a snapshot carries a per-unit $5 closeMark for the broker lot, broker snapshot $500 stands.
  const withInjectedClose = {
    ...market,
    histories: market.histories.map((entry) =>
      entry.instrument.symbol === "AVGO270319P00290000"
        ? { ...entry, closeMark: { price: 5, date: "2026-12-04", currency: "USD" } }
        : entry,
    ),
  };
  const guarded = buildPortfolioRisk(portfolio, [stock, brokerPut], withInjectedClose);
  expect(guarded.coverage.leftOut.find((row) => row.symbol === "AVGO270319P00290000")?.value).toBeCloseTo(500, 6);

  // Valid $5 OPR quote returned for the OPTIONS batch item: broker lot without an explicit multiplier still keeps $500.
  const oprClient = {
    ...client,
    getCloudQuotesBatch: async (targets: ReadonlyArray<{ symbol: string; exchange?: string }>) => ({
      data: {
        items: targets.map((target) => {
          if (target.symbol === "AVGO1270319P00290000") {
            return { symbol: target.symbol, exchange: target.exchange ?? "", status: "error", data: null };
          }
          if (target.symbol === "AVGO270319P00290000") {
            return {
              symbol: target.symbol,
              exchange: target.exchange ?? "",
              status: "success",
              data: { symbol: target.symbol, currency: "USD", price: 5, lastUpdated: fridayClose, listingExchangeName: "OPR" },
            };
          }
          const price = target.symbol === "AVGO" ? 317.18 : 100;
          return {
            symbol: target.symbol,
            exchange: target.exchange ?? "",
            status: "success",
            data: { symbol: target.symbol, currency: "USD", price, lastUpdated: fridayClose, listingExchangeName: target.exchange || "NASDAQ" },
          };
        }),
      },
    }),
  } as unknown as Parameters<typeof fetchPortfolioRiskMarket>[1];
  const oprMarket = await fetchPortfolioRiskMarket(requests, oprClient, new Date(now));
  expect(oprMarket.histories.find((entry) => entry.instrument.symbol === "AVGO270319P00290000")?.quote?.price).toBe(5);
  const oprModel = buildPortfolioRisk(portfolio, [stock, brokerPut, adjustedPut], oprMarket);
  expect(oprModel.coverage.leftOut.find((row) => row.symbol === "AVGO270319P00290000")?.value).toBeCloseTo(500, 6);
  expect(oprModel.coverage.holdingsValue).toBeCloseTo(31_718 + 500, 6);
});

test("PORT with shorts labels gross and net consistently and bases cash share on displayed net book", () => {
  const days = Array.from({ length: 70 }, (_, index) => {
    const date = new Date(Date.UTC(2026, 7, 1 + index));
    return date.toISOString().slice(0, 10);
  });
  const makeReturns = (seed: number): DatedReturn[] =>
    days.slice(1).map((dateKey, index) => ({
      startDateKey: days[index]!,
      dateKey,
      value: ((index % 7) - 3) * 0.006 * seed + 0.001,
    }));
  const makeCloses = (endPrice: number) =>
    days.map((date, index) => ({ date, close: endPrice * (0.95 + (index / days.length) * 0.05) }));

  const portfolio: Portfolio = { id: "test", name: "Test", currency: "HKD", cash: { amount: 1_234_567.89, currency: "HKD" } };
  const longTicker: TickerRecord = {
    metadata: {
      ticker: "0700:HKEX",
      name: "Tencent Holdings Limited",
      exchange: "HKEX",
      currency: "HKD",
      portfolios: ["test"],
      watchlists: [],
      tags: [],
      custom: {},
      positions: [{ portfolio: "test", shares: 40_000, avgCost: 350, currency: "HKD", broker: "manual" }],
    },
  };
  const shortTicker: TickerRecord = {
    metadata: {
      ticker: "2800:HKEX",
      name: "Tracker Fund Of Hong Kong",
      exchange: "HKEX",
      currency: "HKD",
      portfolios: ["test"],
      watchlists: [],
      tags: [],
      custom: {},
      positions: [{ portfolio: "test", shares: -418_500, avgCost: 20, currency: "HKD", side: "short", broker: "manual" }],
    },
  };
  const usdHkdCloses = Object.fromEntries(days.map((date) => [date, 1 / 7.8338]));
  const market = {
    histories: [
      {
        instrument: { symbol: "0700", exchange: "HKEX" },
        quote: { symbol: "0700", currency: "USD", price: 339.2 / 7.8338, lastUpdated: Date.parse("2026-12-07T08:08:00Z") },
        converted: { currency: "HKD", fxBridged: [] },
        returns: makeReturns(1.4),
        closes: makeCloses(339.2 / 7.8338),
        asOf: days.at(-1)!,
        error: null,
      },
      {
        instrument: { symbol: "2800", exchange: "HKEX" },
        quote: { symbol: "2800", currency: "USD", price: 22.5 / 7.8338, lastUpdated: Date.parse("2026-12-07T08:08:00Z") },
        converted: { currency: "HKD", fxBridged: [] },
        returns: makeReturns(0.9),
        closes: makeCloses(22.5 / 7.8338),
        asOf: days.at(-1)!,
        error: null,
      },
      ...RISK_FACTOR_INSTRUMENTS.map((instrument) => ({
        instrument,
        quote: { symbol: instrument.symbol, currency: "USD", price: 100, lastUpdated: Date.parse("2026-12-07T21:00:00Z") },
        returns: makeReturns(1),
        closes: makeCloses(100),
        asOf: days.at(-1)!,
        error: null,
      })),
    ],
    accountFx: {
      currency: "HKD",
      pair: "USD/HKD",
      closes: usdHkdCloses,
      first: days[0]!,
      asOf: days.at(-1)!,
      error: null,
    },
    fxRates: { HKD: 1 / 7.8338 },
    yields: null,
    volatility: null,
    warnings: [],
    fetchedAt: "2026-12-08T00:40:00Z",
  } as unknown as Parameters<typeof buildPortfolioRisk>[2];

  const model = buildPortfolioRisk(portfolio, [longTicker, shortTicker], market);
  // Long 13,568,000 HKD, Short -9,416,250 HKD -> Net holdings 4,151,750 HKD, Gross holdings 22,984,250 HKD, Cash 1,234,567.89 HKD -> Net book 5,386,317.89 HKD.
  const expectedNetBook = 13_568_000 - 9_416_250 + 1_234_567.89;
  const expectedCashShare = 1_234_567.89 / expectedNetBook;
  expect(model.coverage.hasShorts).toBe(true);
  expect(model.coverage.basketBasis).toBe("net");
  expect(model.coverage.shareBasis).toBe("net");
  expect(model.coverage.netCoveredValue).toBeCloseTo(4_151_750, 0);
  expect(model.coverage.netMarketValue).toBeCloseTo(expectedNetBook, 0);
  expect(model.coverage.leftOut.find((row) => row.cash)?.share).toBeCloseTo(expectedCashShare, 4);

  const line = riskCoverageLine(model.coverage)!;
  expect(line).toContain("net basket 4,151,750 HKD (22,984,250 HKD gross)");
  expect(line).toContain("77% of net book; left out: HKD cash 23%");
  const notices = riskCoverageNotices(model.coverage);
  expect(notices[0]).toContain(`${(expectedCashShare * 100).toFixed(1)}% of the net book`);

  // VaR basis uses the same net basket line, and holdings/stress/factors label gross vs net clearly.
  const varRow = model.rows.risk.find((row) => row.id === "var")!;
  expect(varRow.basis).toContain("net basket 4,151,750 HKD (22,984,250 HKD gross) = 77% of net book");
  expect(model.rows.holdings.find((row) => row.id === "top")?.detail).toContain("gross in priced holdings");
  expect(model.rows.holdings.find((row) => row.label === "0700")?.unit).toBe("% gross basket");
  expect(model.rows.stress[0]?.detail).toContain("% of net basket");
  expect(model.rows.factors.find((row) => row.id === "currency")?.detail).toContain("of gross book");

  // Market-neutral book (net < 10% of gross) labels gross basket and gross book consistently.
  const neutralShort: TickerRecord = {
    ...shortTicker,
    metadata: {
      ...shortTicker.metadata,
      positions: [{ portfolio: "test", shares: -600_000, avgCost: 20, currency: "HKD", side: "short", broker: "manual" }],
    },
  };
  const neutral = buildPortfolioRisk(portfolio, [longTicker, neutralShort], market);
  expect(neutral.coverage.basketBasis).toBe("gross");
  expect(neutral.coverage.shareBasis).toBe("gross");
  expect(riskCoverageLine(neutral.coverage)).toContain("gross basket");
  expect(riskCoverageLine(neutral.coverage)).toContain("of gross book");
  expect(riskCoverageNotices(neutral.coverage)[0]).toContain("of the gross book");

  // Negative cash on a net-return basket falls back to gross book shares and explicitly names gross basket on the left of `=`.
  const negativeCashPortfolio: Portfolio = { ...portfolio, cash: { amount: -1_234_567.89, currency: "HKD" } };
  const negativeCash = buildPortfolioRisk(negativeCashPortfolio, [longTicker, shortTicker], market);
  expect(negativeCash.coverage.basketBasis).toBe("net");
  expect(negativeCash.coverage.shareBasis).toBe("gross");
  const negCashLine = riskCoverageLine(negativeCash.coverage)!;
  expect(negCashLine).toContain("gross basket 22,984,250 HKD (4,151,750 HKD net) = 95% of gross book");
  expect(negCashLine).not.toMatch(/^net basket .* of gross book/);
  expect(riskCoverageNotices(negativeCash.coverage)[0]).toContain("of the gross book");

  // Excluded short holding on a net-return basket also falls back to gross book shares and names gross basket on the left of `=`.
  const excludedShort: TickerRecord = {
    metadata: {
      ticker: "UNPRICED:HKEX",
      name: "Unpriced Short",
      exchange: "HKEX",
      currency: "HKD",
      portfolios: ["test"],
      watchlists: [],
      tags: [],
      custom: {},
      positions: [{ portfolio: "test", shares: -10_000, avgCost: 100, currency: "HKD", side: "short", broker: "manual" }],
    },
  };
  const excludedShortMarket = {
    ...market,
    histories: [
      ...market.histories,
      {
        instrument: { symbol: "UNPRICED", exchange: "HKEX" },
        quote: { symbol: "UNPRICED", currency: "USD", price: 100 / 7.8338, lastUpdated: Date.parse("2026-12-07T08:08:00Z") },
        converted: { currency: "HKD", fxBridged: [] },
        returns: [],
        closes: [],
        asOf: null,
        error: "Daily history unavailable",
      },
    ],
  } as unknown as Parameters<typeof buildPortfolioRisk>[2];
  const withExcludedShort = buildPortfolioRisk(portfolio, [longTicker, shortTicker, excludedShort], excludedShortMarket);
  expect(withExcludedShort.coverage.basketBasis).toBe("net");
  expect(withExcludedShort.coverage.shareBasis).toBe("gross");
  const excludedShortLine = riskCoverageLine(withExcludedShort.coverage)!;
  expect(excludedShortLine).toContain("gross basket 22,984,250 HKD (4,151,750 HKD net)");
  expect(excludedShortLine).toContain("of gross book");

  // Long-only control keeps the existing wording unchanged.
  const longOnly = buildPortfolioRisk(portfolio, [longTicker], market);
  expect(longOnly.coverage.hasShorts).toBeUndefined();
  expect(riskCoverageLine(longOnly.coverage)).toMatch(/^basket 13,568,000 HKD = \d+% of book;/);
  expect(riskCoverageNotices(longOnly.coverage)[0]).toContain("of the book");
});
