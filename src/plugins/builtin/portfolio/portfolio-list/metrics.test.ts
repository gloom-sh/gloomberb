import { collectionNames, nameDirectories, savedListingConfirmed } from "../../../../tickers/collection-names";
import { getCollectionTickersFromConfig, sortTickers } from "./pane/data";
import { sectionWatchlistItems, watchlistGroups } from "../../../../portfolio/watchlist-groups";
import counterPairs from "../../../../tickers/search/hk-counter-pairs.json";
import { getRowAsOfIso } from "../../../../portfolio/column-values";
import { portfolioQuote } from "../../../../portfolio/valuation-quote";
import { buildPortfolioAllocation } from "../../../../portfolio/allocation";
import { hydrateTickerMetadata } from "../../../../tickers/metadata";
import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { CollectionSortPreference } from "../../../../state/app/context";
import { createDefaultConfig, type ColumnConfig } from "../../../../types/config";
import type { Quote, TickerFinancials } from "../../../../types/financials";
import type { HeadlessPaneContext } from "../../../../types/plugin";
import type { TickerRecord } from "../../../../types/ticker";
import { blendHex, colors } from "../../../../theme/colors";
import { formatPercentRaw } from "../../../../utils/format";
import { parseWithholding } from "./income";
import { fitPortfolioColumns } from "./table";
import { resolvePortfolioNetLiquidation } from "./account-metrics";
import { allocationSummaryRows } from "./allocation-rows";
import { buildPortfolioFxFooterSegment, buildPortfolioSummaryNotices, buildPortfolioSummarySegments, resolvePortfolioAccountState, summaryRowCells } from "./summary";
import { collectionHoldingsHeadless } from "./headless";
import { adoptHeldPortfolioCurrencies } from "../../../../portfolio/mutations";
import {
  calculatePortfolioSummaryTotals,
  getColumnValue,
  getSortValue,
  resolveCollectionSortPreference,
  resolvePortfolioPriceValue,
  resolvePortfolioTotalsCurrency,
  type ColumnContext,
} from "./metrics";
import { createTestTicker } from "../../../../test-support/ticker";
import { heatmapMove, sizeWeightedMove, summarizeHeatmapGroups } from "../../markets/market-heatmap/model";
import { buildPortfolioHeatmapAssets, portfolioHeatmapQuoteEntries } from "../../markets/market-heatmap/portfolio";
import { overlayScreenerQuoteEntries, type ScreenerQuoteOverlayOptions } from "../../../../market-data/quotes/screener-live-quotes";
import { buildPortfolioFinancialsMap } from "../../../../market-data/portfolio-financials";
import { buildQuoteKey } from "../../../../market-data/selectors";
import type { QueryEntry } from "../../../../market-data/result-types";
import { createTestDataProvider, createTestFinancials, createTestQuote } from "../../../../test-support/data-provider";
import { listOnboardingPositions } from "../../../../components/onboarding/wizard-model";
import { positionsImportCost } from "../../../../portfolio/positions-import/describe";
import { ticketMoney, ticketOrderTotal, ticketPreviewCurrency } from "../../broker/broker-trading/ticket-parts";
import { setReaderClockZone } from "../../../../utils/utc-time";
import { withBaseCurrency } from "../../../../utils/base-currency";
import {
  costBasisFxLabel,
  costBasisFxNotes,
  costFxColumns,
  directFxFields,
  valuePortfolioPositions,
} from "./cli/valuation";

// The expected times are UTC's: every test reads them there, whatever the host's zone.
beforeEach(() => setReaderClockZone("UTC"));

const createTicker = (overrides: Partial<TickerRecord["metadata"]> = {}) => createTestTicker("AAPL", "Apple Inc.", overrides);

function createFinancials(
  overrides: Omit<Partial<TickerFinancials>, "quote"> & { quote?: Partial<Quote> } = {},
): TickerFinancials {
  const { quote: quoteOverrides, ...financialOverrides } = overrides;
  return createTestFinancials({
    ...financialOverrides,
    quote: createTestQuote({
      price: 120, change: 5, changePercent: 4.35, previousClose: 115, lastUpdated: 1_700_000_000_000, ...quoteOverrides,
    }),
  });
}

const defaultColumnContext: ColumnContext = {
  activeTab: "main",
  baseCurrency: "USD",
  exchangeRates: new Map([["USD", 1]]),
  now: 1_700_000_010_000,
};

test("the Name column and sort share read-only, listing-bound translations", async () => {
  const hk = createTestTicker("0700.HK", "Tencent", {
    exchange: "SMART", currency: "HKD", portfolios: ["main"], watchlists: ["watchlist"],
    positions: [{ portfolio: "main", broker: "manual", shares: 5, avgCost: 35, currency: "USD", costFxRate: 7.013, costFxCurrency: "CNY" }],
  });
  const bank = createTestTicker("3988:XHKG", "Z Bank", { exchange: "HKEX", currency: "HKD" });
  const original = structuredClone(hk);
  const column: ColumnConfig = { id: "name", label: "Name", width: 32, align: "left" };
  expect(nameDirectories([createTestTicker("AAPL")])).toEqual({ shares: false, exchange: false });
  expect(nameDirectories([hk, bank])).toEqual({ shares: false, exchange: true });
  expect(nameDirectories([createTestTicker("600519.SS", "Moutai", { exchange: "" })])).toEqual({ shares: true, exchange: false });
  for (const [language, name, first] of [
    ["en", "Tencent", hk], ["zh-CN", "腾讯控股", bank], ["zh-TW", "騰訊控股", bank], ["en", "Tencent", hk],
  ] as const) {
    const collectionName = await collectionNames(language, false, true);
    for (const activeTab of ["main", undefined]) {
      const ctx = { ...defaultColumnContext, activeTab, collectionName };
      expect(getColumnValue(column, hk, undefined, ctx).text).toBe(name);
      expect(getSortValue(column, hk, undefined, ctx)).toBe(name);
      const sorted = sortTickers([hk, bank], new Map(), { columnId: "name", direction: "asc" }, ctx, [column]);
      expect(sorted.tickers[0]).toBe(first);
    }
  }
  expect(hk).toEqual(original);
});

test("Chinese names distinguish counters, markets, types and known listing conflicts", async () => {
  const resolve = (await collectionNames("zh-CN", true, true))!;
  const listing = (symbol: string, exchange: string, currency = "CNY", assetCategory?: string) =>
    createTestTicker(symbol, "Saved", { exchange, currency, assetCategory });
  for (const [hkd, rmb, isin] of counterPairs.pairs) {
    const left = listing(hkd!, "HKEX", "HKD");
    left.metadata.isin = isin;
    expect(resolve(left)).toBeTruthy();
    expect(resolve(listing(rmb!, "XHKG"))).toBeTruthy();
    expect(resolve(listing(rmb!, "HKEX", "HKD"))).toBeUndefined();
    expect(resolve(listing(hkd!, "HKEX"))).toBeUndefined();
  }
  expect(resolve(listing("00700", "HKEX", ""))).toBe("腾讯控股");
  expect(resolve(listing("80700", "HKEX"))).toBe("腾讯控股-R");
  expect(resolve(listing("0700", "SMART", "HKD"))).toBeUndefined();
  expect(resolve(listing("0700.HK", "NYSE", "HKD"))).toBeUndefined();
  expect(resolve(listing("0700", "HKEX", "HKD", "OPTION"))).toBeUndefined();
  expect(resolve(listing("000001", "SZSE"))).toBe("平安银行");
  expect(resolve(listing("000001", "SSE", "CNY", "INDEX"))).toBeUndefined();
  expect(resolve(listing("159919:XSHE", "SZSE", "CNY", "ETF"))).toBe("沪深300ETF嘉实");
  expect(resolve(listing("600519", "XSHG"))).toBe("贵州茅台");
  const fund = listing("159919", "SZSE", "CNY", "ETF");
  const quote = createTestQuote({ symbol: "159919", exchangeName: "SZSE", currency: "CNY", instrumentType: "EQUITY" });
  expect(resolve(fund, quote)).toBe("沪深300ETF嘉实");
  expect(resolve(fund, { ...quote, currency: "HKD" })).toBeUndefined();
  expect(resolve(fund, { ...quote, instrumentType: "INDEX" })).toBeUndefined();
  expect(resolve(listing("159919", "SZSE"), quote)).toBeUndefined();
  const tencent = listing("0700", "HKEX", "HKD");
  expect(resolve(tencent, createTestQuote({ symbol: "80700", exchangeName: "HKEX", currency: "CNY" }))).toBeUndefined();
  tencent.metadata.isin = "other";
  expect(resolve(tencent)).toBeUndefined();
});

test("a bare code takes its saved row's Chinese name only once a quote confirms that listing", () => {
  const moutai = createTestTicker("600519", "Saved", { exchange: "SSE", currency: "CNY" });
  const quoted = (symbol: string, exchangeName: string) => createTestQuote({ symbol, exchangeName, currency: "CNY" });
  expect([savedListingConfirmed("600519:SSE", moutai), savedListingConfirmed("600519", moutai, quoted("600519", "SSE"))]).toEqual([true, true]);
  expect(savedListingConfirmed("0700", createTestTicker("0700", "Saved", { exchange: "HKEX" }), quoted("0700", "XHKG"))).toBe(true);
  // No quote yet, one of another venue or none named, another code, or a key that names another venue.
  expect([savedListingConfirmed("600519", moutai), savedListingConfirmed("600519", moutai, quoted("600519", "SZSE")),
    savedListingConfirmed("600519", moutai, quoted("600519", "")), savedListingConfirmed("600519", moutai, quoted("600518", "SSE")),
    savedListingConfirmed("600518", moutai, quoted("600519", "SSE")), savedListingConfirmed("600519:SZSE", moutai, quoted("600519", "SSE")),
  ]).toEqual(Array(6).fill(false));
});

describe("portfolio-metrics", () => {
  // HM > My Lists labelled BAE Systems' London line "BA", Boeing's ticker, only the footer's pound sign telling them apart.
  test("a list's heat map names each tile as the list does, a listing abroad with its venue", () => {
    const tickers = [createTestTicker("BA", "BAE Systems", { exchange: "LSE", currency: "GBP" }), createTestTicker("LMT", "Lockheed Martin", { exchange: "NYSE" }),
      createTestTicker("^TNX", "CBOE Interest Rate 10 Year T Note", { assetCategory: "INDEX" })];
    // Its footer read "^TNX -5.4bp $5.02 Vol 0": a yield is no dollar price, and an index's 0 is no volume.
    const financials = new Map([["^TNX", createFinancials({ quote: { symbol: "^TNX", price: 5.022, change: -0.054, changePercent: -1.0638,
      previousClose: 5.076, volume: 0, instrumentType: "INDEX", currency: "USD", marketState: "CLOSED" } })]]);
    const { assets } = buildPortfolioHeatmapAssets({ tickers, financials, collectionId: "shock", kind: "watchlist", currency: "USD", exchangeRates: new Map() });
    const bySymbol = new Map(assets.map((asset) => [asset.symbol, asset]));
    expect(bySymbol.get("BA")?.label).toBe("BA:LSE");
    expect(bySymbol.get("LMT")?.label).toBeUndefined();
    expect(bySymbol.get("^TNX")).toMatchObject({ yieldIndex: true, indexLevel: true, volume: null, change: -0.054, hasChange: true });
    // A yield's tile reads its point move in bp: a move the quote does not give stays missing, never a 0.0bp it did not
    // make, while a real zero is kept.
    const tnxMove = (quote: Partial<Quote>) => buildPortfolioHeatmapAssets({ tickers: [tickers[2]!], kind: "watchlist", collectionId: "shock",
      currency: "USD", exchangeRates: new Map(), financials: new Map([["^TNX", createFinancials({ quote: { symbol: "^TNX", price: 5.022,
        instrumentType: "INDEX", currency: "USD", marketState: "CLOSED", ...quote } })]]) }).assets[0]!;
    expect(tnxMove({ change: undefined, changePercent: -1.0638, previousClose: undefined })).toMatchObject({ change: null, changePercent: -1.0638, hasChange: true });
    expect(tnxMove({ change: 0, changePercent: 0, previousClose: 5.022 })).toMatchObject({ change: 0, hasChange: true });
    // A streamed quote keeps it so, as on every screener board.
    const tnx = bySymbol.get("^TNX")!;
    const streamed = createTestQuote({ symbol: "^TNX", price: 5.03, volume: 0, instrumentType: "INDEX", lastUpdated: Date.now() });
    const entries = new Map<string, QueryEntry<Quote>>([[buildQuoteKey(tnx), { phase: "ready", data: streamed, lastGoodData: streamed,
      source: "test", fetchedAt: Date.now(), staleAt: null, error: null, attempts: [] }]]);
    expect(overlayScreenerQuoteEntries([tnx], entries)[0]).toMatchObject({ price: 5.03, volume: null });
  });

  test("portfolio panels exclude a rejected price from cached and live data without losing historical bars", () => {
    const symbol = "80700.HK";
    const ticker = createTestTicker(symbol, "RMB counter", { exchange: "SMART", currency: "CNY" });
    const data = createFinancials({ quote: { symbol: "0700.HK", currency: "HKD" }, priceHistory: [{ date: new Date(), close: 390 }] });
    const source = new Map([[symbol, data]]);
    for (const live of [new Map<string, TickerFinancials>(), source]) {
      const row = buildPortfolioFinancialsMap([ticker], source, live, { portfolioId: "main" }).get(symbol);
      expect(row?.quote).toBeUndefined();
      expect(row?.priceHistory).toBe(data.priceHistory);
      expect(buildPortfolioFinancialsMap([ticker], source, live).get(symbol)?.quote).toBe(data.quote);
    }
  });

  test("a portfolio tile can use a broker value without displaying another counter's quote", () => {
    const quote = createTestQuote({ symbol: "0700.HK", exchangeName: "HKEX", currency: "HKD", price: 420,
      change: 20, changePercent: 5, volume: 300, name: "HKD counter", marketState: "REGULAR" });
    const symbol = "80700.HK";
    const financials = new Map([[symbol, createTestFinancials({ quote })]]);
    for (const marketValue of [undefined, 800]) {
      const ticker = createTestTicker(symbol, "RMB counter", { exchange: "SMART", currency: "CNY",
        positions: [{ portfolio: "main", shares: 2, broker: "ibkr", currency: "CNY", marketValue }] });
      const inputs = { tickers: [ticker], financials, collectionId: "main", currency: "CNY", exchangeRates: new Map([["HKD", 0.125], ["CNY", 0.14]]) };
      const tile = buildPortfolioHeatmapAssets({ ...inputs, kind: "portfolio" }).assets[0]!;
      expect(tile).toMatchObject({ name: "RMB counter", currency: "CNY", size: marketValue ?? null,
        price: 0, change: null, hasChange: false, volume: null, marketState: null });
      expect(heatmapMove(tile)).toBeNull();
      const stream = (data: Quote, options?: ScreenerQuoteOverlayOptions) => {
        const entries = new Map<string, QueryEntry<Quote>>([[buildQuoteKey(tile), { phase: "ready", data, lastGoodData: data,
          source: "test", fetchedAt: Date.now(), staleAt: null, error: null, attempts: [] }]]);
        return overlayScreenerQuoteEntries([tile], portfolioHeatmapQuoteEntries([ticker], "main", entries), options)[0]!;
      };
      expect(stream(quote)).toBe(tile);
      const accepted = { ...quote, symbol, currency: "CNY", price: 390 };
      expect(stream(accepted).price).toBe(390);
      expect(heatmapMove(stream(accepted, { regularSession: true }))).toBe(5);
      expect(heatmapMove(stream(accepted, { extendedSessions: true }))).toBe(5);
      expect(heatmapMove(stream({ ...accepted, changePercent: 0 }))).toBe(0);
      expect(heatmapMove(stream({ ...accepted, changePercent: Number.NaN }))).toBeNull();
      expect(heatmapMove(tile)).toBeNull();
      expect(buildPortfolioHeatmapAssets({ ...inputs, kind: "watchlist" }).assets[0]).toMatchObject({
        currency: "HKD", price: 420, change: 20, hasChange: true,
      });
    }
  });

  // The watchlist showed ^TNX at -1.06% where `quote` said -5.4bp, and its CSV wrote AGE as "◷1d" beside an ISO as_of.
  test("a yield moves in basis points, and AGE exports the seconds since the price the row's as_of dates", () => {
    const now = Date.parse("2026-12-06T00:13:00Z");
    const context = { ...defaultColumnContext, now };
    const change: ColumnConfig = { id: "change_pct", label: "CHG%", width: 8, align: "right" };
    const tnx = createTestTicker("^TNX", "CBOE Interest Rate 10 Year T Note", { assetCategory: "INDEX" });
    const yieldFinancials = createFinancials({ quote: { symbol: "^TNX", price: 5.022, change: -0.054, changePercent: -1.0638,
      previousClose: 5.076, marketState: "CLOSED", lastUpdated: Date.parse("2026-12-04T19:59:00Z") } });
    expect(getColumnValue(change, tnx, yieldFinancials, context)).toMatchObject({ text: "-5.4bp", value: -1.06 });
    expect(getColumnValue(change, createTicker(), createFinancials(), context).text).toBe("+4.35%");
    const age: ColumnConfig = { id: "latency", label: "AGE", width: 6, align: "right" };
    const cell = getColumnValue(age, tnx, yieldFinancials, context);
    expect(cell).toMatchObject({ value: (now - Date.parse("2026-12-04T19:59:00Z")) / 1000, valueUnit: "s" });
    // A future's price after its session is the settlement, dated at its minute and said to be one.
    const crude = createTestTicker("CL=F", "Crude Oil Jan 27", { exchange: "NYMEX", currency: "USD" });
    const settled = createFinancials({ quote: { symbol: "CL=F", price: 83.15, change: -1.21, changePercent: -1.43, previousClose: 84.36,
      futuresPriceKind: "settlement", changeSessionDate: "2026-12-04", marketState: "CLOSED", lastUpdated: Date.parse("2026-12-04T21:59:00Z") } });
    const asOf: ColumnConfig = { id: "as_of", label: "AS OF UTC", width: 16, align: "right" };
    expect(getColumnValue(asOf, crude, settled, context)).toMatchObject({ text: "Fri 19:30 settle", value: "2026-12-04T19:30:00.000Z" });
  });

  test("a CFD's price and average cost keep the decimals it is dealt at, and a share's its cents", () => {
    const last: ColumnConfig = { id: "price", label: "LAST", width: 10, align: "right" };
    const cost: ColumnConfig = { id: "avg_cost", label: "AVG COST", width: 10, align: "right" };
    for (const [assetCategory, avgCost, bid, ask, text] of [
      ["CFD", 2.8475, 2.945, 2.948, ["2.945", "2.8475"]], // natural gas
      ["CFD", 2_588.355, 2_611.405, 2_611.855, ["2,611.405", "2,588.355"]], // gold
      ["CFD", 195.1, 195.13, 195.14, ["195.13", "195.10"]], // a share's CFD
      ["STK", 195.1234, 195.13, 195.14, ["195.13", "195.12"]],
    ] as const) {
      const ticker = createTestTicker("HELD", "Held", { exchange: "DEMO", currency: "USD", assetCategory, portfolios: ["main"],
        positions: [{ portfolio: "main", broker: "demo", shares: 100, avgCost, currency: "USD" }] });
      const financials = createFinancials({ quote: { symbol: "HELD", currency: "USD", price: bid, bid, ask, change: 0, changePercent: 0, lastUpdated: Date.now() } });
      expect([last, cost].map((column) => getColumnValue(column, ticker, financials, defaultColumnContext).text)).toEqual([...text]);
    }
  });

  test("withholds future holding age without changing the source date or same-day holdings", () => {
    const context = { ...defaultColumnContext, now: Date.UTC(2026, 8, 12, 12) };
    const column: ColumnConfig = { id: "held", label: "HELD", width: 8, align: "right" };
    for (const [dateAcquired, text, sort] of [
      ["2026-09-20", "—", null],
      ["2026-09-13T01:00:00+02:00", "0d", 0],
      ["2026-09-12T23:59:59Z", "0d", 0],
      ["2026-09-11", "1d", 1],
      ["not-a-date", "—", null],
    ] as const) {
      const ticker = createTicker({ positions: [
        { portfolio: "main", shares: 10, avgCost: 100, broker: "manual", dateAcquired },
        { portfolio: "other", shares: 1, avgCost: 1, broker: "manual", dateAcquired: "2020-01-02" },
      ] });
      expect(getColumnValue(column, ticker, undefined, context).text).toBe(text);
      expect(getSortValue(column, ticker, undefined, context)).toBe(sort);
      expect(ticker.metadata.positions[0]!.dateAcquired).toBe(dateAcquired);
    }
  });

  test("withholds mixed-currency totals until FX is known, then restores complete values", () => {
    const us = createTicker({ positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual" }] });
    const eur = createTicker({ ticker: "SAP", currency: "EUR", positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual", currency: "EUR" }] });
    const financials = new Map([
      ["AAPL", createFinancials()],
      ["SAP", createFinancials({ quote: { symbol: "SAP", currency: "EUR" } })],
    ]);
    const unavailable = calculatePortfolioSummaryTotals([us, eur], financials, "USD", new Map(), true, "main");
    expect(unavailable.totalMktValue).toBeNaN();
    expect(unavailable.unrealizedPnl).toBeNaN();
    expect(unavailable.unavailableConversions).toEqual(["EUR/USD"]);
    const segments = buildPortfolioSummarySegments({ totals: unavailable, accountState: null });
    const rendered = segments.flatMap((segment) => segment.parts.map((part) => part.text)).join(" ");
    expect(buildPortfolioSummaryNotices({ totals: unavailable, accountState: null, baseCurrency: "USD" }))
      .toEqual(["FX unavailable: EUR/USD", "Market value unavailable: SAP"]);
    expect(rendered).toContain("Val —");
    expect(rendered).toContain("Priced net 1,200");
    const allocation = buildPortfolioAllocation({ holdings: unavailable.allocationHoldings! });
    const subtotal = allocationSummaryRows(allocation, { currency: "USD", totals: unavailable }).find((row) => row.id === "total");
    expect(subtotal?.cells.ticker?.text).toBe("SUBTOTAL");
    expect(rendered).not.toContain("NaN");
    expect(rendered).not.toContain("2.4k");

    const restored = calculatePortfolioSummaryTotals([us, eur], financials, "USD", new Map([["EUR", 1.2]]), true, "main");
    expect(restored.totalMktValue).toBe(2640);
    expect(restored.unrealizedPnl).toBe(440);
    expect(restored.unavailableConversions).toBeUndefined();
  });

  test("totals a manual portfolio in the currency its holdings gave it, whatever it holds later", () => {
    const bhp = createTestTicker("BHP", "BHP Group", { currency: "AUD", positions: [
      { portfolio: "asx", shares: 1000, avgCost: 40, broker: "manual", currency: "AUD" },
    ] });
    const aapl = createTicker({ positions: [{ portfolio: "asx", shares: 10, avgCost: 100, broker: "manual", currency: "USD" }] });
    const financials = new Map([
      ["BHP", createFinancials({ quote: { symbol: "BHP", currency: "AUD", price: 60, change: 1, changePercent: 1.69, previousClose: 59 } })],
      ["AAPL", createFinancials()],
    ]);
    const summary = (totals: ReturnType<typeof calculatePortfolioSummaryTotals>, currency: string, baseCurrency = "USD") =>
      buildPortfolioSummarySegments({ totals, accountState: null, currency, baseCurrency })
        .flatMap((segment) => segment.parts.map((part) => part.text)).join(" ");
    // A manual portfolio is created in the base currency; the AUD lives only in its positions.
    const defaults = createDefaultConfig("/tmp/gloomberb-portfolio-currency");
    const config = { ...defaults, portfolios: [...defaults.portfolios, { id: "asx", name: "ASX", currency: "USD" }] };

    const adopted = adoptHeldPortfolioCurrencies(config, [bhp]);
    const portfolio = adopted.portfolios.find((entry) => entry.id === "asx")!;
    expect(portfolio.currency).toBe("AUD");
    const aud = resolvePortfolioTotalsCurrency(portfolio, adopted.baseCurrency);
    expect(aud).toBe("AUD");
    const audTotals = calculatePortfolioSummaryTotals([bhp], financials, aud, new Map(), true, "asx");
    expect(audTotals).toMatchObject({ totalMktValue: 60_000, totalCostBasis: 40_000, unrealizedPnl: 20_000, dailyPnl: 1000 });
    expect(audTotals.unavailableConversions).toBeUndefined();
    expect(summary(audTotals, aud)).toBe("Val A$60,000 Day +A$1,000 (+1.69%) vs prev close P&L +A$20,000 (+50.00%)");
    const audContext = { ...defaultColumnContext, activeTab: "asx", baseCurrency: aud, exchangeRates: new Map() };
    const mktValue: ColumnConfig = { id: "mkt_value", label: "MKT VAL", width: 10, align: "right" };
    expect(getColumnValue(mktValue, bhp, financials.get("BHP"), audContext).text).toBe("60.0k");

    // A USD holding added later converts into AUD; the totals stay in AUD and name the pair when the rate is missing.
    const withUsd = calculatePortfolioSummaryTotals([bhp, aapl], financials, aud, new Map([["AUD", 0.65]]), true, "asx");
    expect(withUsd.totalMktValue).toBeCloseTo(60_000 + 1200 / 0.65);
    const missing = calculatePortfolioSummaryTotals([bhp, aapl], financials, aud, new Map(), true, "asx");
    expect(missing.unavailableConversions).toEqual(["USD/AUD"]);
    expect(buildPortfolioSummaryNotices({ totals: missing, accountState: null, baseCurrency: aud })[0]).toBe("FX unavailable: USD/AUD");

    // It runs once: holdings that change afterwards never move a portfolio's currency.
    expect(adoptHeldPortfolioCurrencies(adopted, [aapl])).toBe(adopted);
    const later = { ...config, portfolioCurrenciesAdopted: true };
    expect(adoptHeldPortfolioCurrencies(later, [bhp])).toBe(later);
    // Mixed holdings, or a portfolio already in another currency, keep what they have.
    expect(adoptHeldPortfolioCurrencies(config, [bhp, aapl]).portfolios.find((entry) => entry.id === "asx")!.currency).toBe("USD");
    const usdPortfolio = { id: "asx", name: "ASX", currency: "USD" };
    expect(summary(calculatePortfolioSummaryTotals([aapl], financials, "USD", new Map(), true, "asx"), resolvePortfolioTotalsCurrency(usdPortfolio, "USD")))
      .toBe("Val 1,200 Day +50.00 (+4.35%) vs prev close P&L +200.00 (+20.00%)");

    // A broker portfolio stays in its account currency; a watchlist uses the base currency.
    expect(resolvePortfolioTotalsCurrency({ ...usdPortfolio, brokerId: "ibkr", brokerInstanceId: "ibkr-live" }, "USD")).toBe("USD");
    expect(resolvePortfolioTotalsCurrency(null, "EUR")).toBe("EUR");
  });

  test("totals manual portfolios in a chosen base currency and marks USD totals beside it", () => {
    const eurConfig = { ...createDefaultConfig("/tmp/gloomberb-portfolio-currency"), baseCurrency: "EUR" };
    const aapl = createTicker({ positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual", currency: "USD" }] });
    const sap = createTestTicker("SAP", "SAP SE", { currency: "EUR", positions: [
      { portfolio: "main", shares: 10, avgCost: 150, broker: "manual", currency: "EUR" },
    ] });
    // Main Portfolio is seeded in USD; a base the user chose is what it totals in, whatever it holds.
    const main = adoptHeldPortfolioCurrencies(eurConfig, [aapl]).portfolios[0]!;
    expect(main.currency).toBe("USD");
    expect(resolvePortfolioTotalsCurrency(main, eurConfig.baseCurrency)).toBe("EUR");
    expect(resolvePortfolioTotalsCurrency(adoptHeldPortfolioCurrencies(eurConfig, [aapl, sap]).portfolios[0], "EUR")).toBe("EUR");
    expect(resolvePortfolioTotalsCurrency({ id: "uk", name: "UK", currency: "GBP" }, "EUR")).toBe("EUR");

    const financials = new Map([
      ["AAPL", createFinancials()],
      ["SAP", createFinancials({ quote: { symbol: "SAP", currency: "EUR", price: 200, change: 2, changePercent: 1.01, previousClose: 198 } })],
    ]);
    const totals = calculatePortfolioSummaryTotals([aapl, sap], financials, "EUR", new Map([["EUR", 1.1]]), true, "main");
    const text = (currency: string, value: typeof totals) =>
      buildPortfolioSummarySegments({ totals: value, accountState: null, currency, baseCurrency: "EUR" })
        .flatMap((segment) => segment.parts.map((part) => part.text)).join(" ");
    expect(text("EUR", totals)).toStartWith("Val €3,091");
    // A USD broker account in a EUR app shows its symbol, so it never reads as euros.
    const usdBroker = { id: "broker:ibkr", name: "IBKR", currency: "USD", brokerId: "ibkr", brokerInstanceId: "ibkr-live" };
    expect(resolvePortfolioTotalsCurrency(usdBroker, "EUR")).toBe("USD");
    const usdTotals = calculatePortfolioSummaryTotals([aapl], financials, "USD", new Map(), true, "main");
    expect(text("USD", usdTotals)).toBe("Val $1,200 Day +$50.00 (+4.35%) vs prev close P&L +$200.00 (+20.00%)");
  });

  test("a base currency set in the app totals manual portfolios in it at once, and what is no currency code changes nothing", () => {
    const usdConfig = createDefaultConfig("/tmp/gloomberb-base-currency-setting");
    const aapl = createTicker({ positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual", currency: "USD" }] });
    const financials = new Map([["AAPL", createFinancials()]]);
    const main = usdConfig.portfolios[0]!;
    const thb = { id: "baht", name: "Baht", currency: "THB", fixedCurrency: true };
    const valueIn = (baseCurrency: string) => {
      const currency = resolvePortfolioTotalsCurrency(main, baseCurrency);
      const totals = calculatePortfolioSummaryTotals([aapl], financials, currency, new Map([["EUR", 1.25]]), true, "main");
      return buildPortfolioSummarySegments({ totals, accountState: null, currency, baseCurrency })[0]!.parts.map((part) => part.text).join(" ");
    };
    // Nothing set, as every USD user has it: dollars, unmarked.
    expect(valueIn(usdConfig.baseCurrency)).toBe("Val 1,200");

    // Base Currency EUR, typed in any case or picked: the same holdings total in euros, without a restart.
    const set = withBaseCurrency(usdConfig, "eur");
    if ("error" in set) throw new Error(set.error);
    expect(set.code).toBe("EUR");
    expect(set.config.baseCurrency).toBe("EUR");
    expect(usdConfig.baseCurrency).toBe("USD");
    expect(valueIn(set.config.baseCurrency)).toBe("Val €960.00");
    // A portfolio made in its own currency keeps it.
    expect(resolvePortfolioTotalsCurrency(thb, set.config.baseCurrency)).toBe("THB");
    // Setting it again is no change; back to USD is dollars again.
    const again = withBaseCurrency(set.config, "EUR");
    expect("config" in again && again.config).toBe(set.config);
    const back = withBaseCurrency(set.config, "usd");
    expect("config" in back && valueIn(back.config.baseCurrency)).toBe("Val 1,200");

    // A name, a metal, a typo or nothing is refused with why, the code it may mean named.
    expect(withBaseCurrency(usdConfig, "euro")).toEqual({ error: "\"euro\" is not a currency code. Did you mean EUR?" });
    expect(withBaseCurrency(usdConfig, "XAU")).toEqual({ error: "XAU is a metal, drawing-right or test code, not a currency." });
    expect(withBaseCurrency(usdConfig, "EURO")).toHaveProperty("error");
    expect(withBaseCurrency(usdConfig, "QQQ")).toEqual({ error: "\"QQQ\" is not an ISO 4217 currency code." });
    expect(withBaseCurrency(usdConfig, " ")).toHaveProperty("error");
  });

  test("leaves watchlists unsorted by default and respects persisted overrides", () => {
    expect(resolveCollectionSortPreference("watchlist", false, {})).toEqual({
      columnId: null,
      direction: "asc",
    } satisfies CollectionSortPreference);
    expect(resolveCollectionSortPreference("main", true, {
      main: { columnId: "pnl", direction: "asc" },
    })).toEqual({
      columnId: "pnl",
      direction: "asc",
    } satisfies CollectionSortPreference);
  });

  test("a watchlist put in order shows that order inside each group, and a column sort leaves it as it was", () => {
    const list = { id: "list", name: "List", order: ["TSLA", "RSP/SPY", "MSFT", "AAPL"], groups: [{ name: "Big", symbols: ["AAPL", "MSFT"] }] };
    const config = { ...createDefaultConfig("/tmp/gloomberb-order"), watchlists: [list] };
    const rows = new Map(["AAPL", "AMD", "MSFT", "TSLA", "ZM"].map((symbol, index) => [
      symbol, createTestTicker(symbol, `${9 - index} ${symbol}`, { watchlists: ["list"] }),
    ]));
    const shown = (sort: CollectionSortPreference) => {
      const { tickers } = sortTickers(getCollectionTickersFromConfig(config, rows, "list"), new Map(), sort, {} as ColumnContext,
        [{ id: "name", label: "NAME", width: 10, align: "left" }]);
      return sectionWatchlistItems(watchlistGroups(list), tickers, (ticker) => ticker.metadata.ticker)!
        .map(({ name, items }) => [name, items.map((ticker) => ticker.metadata.ticker)]);
    };
    // The tickers the order does not name follow it by symbol; its key with no row keeps its place and shows nowhere.
    const ordered = [["Big", ["MSFT", "AAPL"]], [null, ["TSLA", "AMD", "ZM"]]];
    expect(shown({ columnId: null, direction: "asc" })).toEqual(ordered);
    expect(shown({ columnId: "name", direction: "asc" })).toEqual([["Big", ["MSFT", "AAPL"]], [null, ["ZM", "TSLA", "AMD"]]]);
    expect(shown({ columnId: null, direction: "asc" })).toEqual(ordered);
    expect(config.watchlists[0]!.order).toEqual(["TSLA", "RSP/SPY", "MSFT", "AAPL"]);
  });

  test("shows broker mark price when no live quote is available", () => {
    expect(resolvePortfolioPriceValue(null, 382.5)).toEqual({
      text: "382.5",
    });
  });

  test("mutes completed-session prices and changes without discarding their direction", () => {
    const ticker = createTicker({
      positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual" }],
    });
    const priceColumn: ColumnConfig = { id: "price", label: "LAST", width: 10, align: "right" };
    const changeColumn: ColumnConfig = { id: "change", label: "CHG", width: 8, align: "right" };
    const changePctColumn: ColumnConfig = { id: "change_pct", label: "CHG%", width: 8, align: "right" };
    const financials = createFinancials({ quote: { marketState: "CLOSED" } });
    const mutedPositive = blendHex(colors.positive, colors.textDim, 0.55);

    expect(getColumnValue(priceColumn, ticker, financials, defaultColumnContext)).toEqual({
      text: "120.00",
      color: colors.textDim,
    });
    expect(getColumnValue(changeColumn, ticker, financials, defaultColumnContext)).toEqual({
      text: "+5.00",
      color: mutedPositive,
    });
    expect(getColumnValue(changePctColumn, ticker, financials, defaultColumnContext)).toEqual({
      text: "+4.35%",
      color: mutedPositive,
      value: 4.35,
    });
    const unchanged = createFinancials({ quote: { change: 0, changePercent: 0, previousClose: 120, marketState: "CLOSED" } });
    expect(getColumnValue(changePctColumn, ticker, unchanged, defaultColumnContext)).toEqual({
      text: "0.00%",
      color: colors.neutral,
      value: 0,
    });

    const open = createFinancials({ quote: { marketState: "REGULAR" } });
    expect(getColumnValue(priceColumn, ticker, open, defaultColumnContext).color).toBe(colors.positive);
    expect(getColumnValue(changePctColumn, ticker, open, defaultColumnContext).color).toBe(colors.positive);
  });

  test("calculates portfolio totals from live quotes", () => {
    const ticker = createTicker({
      positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual" }],
    });
    const financialsMap = new Map([["AAPL", createFinancials()]]);

    expect(calculatePortfolioSummaryTotals(
      [ticker],
      financialsMap,
      "USD",
      new Map([["USD", 1]]),
      true,
      "main",
    )).toMatchObject({
      totalMktValue: 1200,
      totalCostBasis: 1000,
      dailyPnl: 50,
      unrealizedPnl: 200,
      hasPositions: true,
    });
  });

  test("falls back to broker values when no quote is available", () => {
    const ticker = createTicker({
      positions: [{
        portfolio: "main",
        shares: 10,
        avgCost: 100,
        broker: "ibkr",
        marketValue: 1250,
        unrealizedPnl: 250,
      }],
    });
    const financialsMap = new Map<string, TickerFinancials>();

    expect(calculatePortfolioSummaryTotals(
      [ticker],
      financialsMap,
      "USD",
      new Map([["USD", 1]]),
      true,
      "main",
    )).toMatchObject({
      totalMktValue: 1250,
      totalCostBasis: 1000,
      dailyPnl: Number.NaN,
      unrealizedPnl: 250,
      hasPositions: true,
    });
  });

  test("does not double-apply IBKR option multipliers when avgCost is already contract-scaled", () => {
    const ticker = createTicker({
      ticker: "AMD   270917C00230000",
      assetCategory: "OPT",
      positions: [{
        portfolio: "main",
        shares: 10,
        avgCost: 5095.07295,
        broker: "ibkr",
        currency: "USD",
        marketValue: 58803.06,
        unrealizedPnl: 7852.33,
        multiplier: 100,
        markPrice: 58.8030586,
      }],
    });
    const financialsMap = new Map<string, TickerFinancials>();

    const totals = calculatePortfolioSummaryTotals(
      [ticker],
      financialsMap,
      "USD",
      new Map([["USD", 1]]),
      true,
      "main",
    );

    expect(totals.totalMktValue).toBeCloseTo(58803.06, 2);
    expect(totals.totalCostBasis).toBeCloseTo(50950.7295, 4);
    expect(totals.unrealizedPnl).toBeCloseTo(7852.33, 4);
    expect(totals.hasPositions).toBe(true);
  });

  test("keeps option avg cost display contract-scaled while using the correct cost basis", () => {
    const ticker = createTicker({
      ticker: "AMD   270917C00230000",
      assetCategory: "OPT",
      positions: [{
        portfolio: "main",
        shares: 10,
        avgCost: 5095.07295,
        broker: "ibkr",
        currency: "USD",
        marketValue: 58803.06,
        unrealizedPnl: 7852.33,
        multiplier: 100,
        markPrice: 58.8030586,
      }],
    });
    const financials = createFinancials({
      quote: {
        symbol: "AMD   270917C00230000",
        price: 58.8030586,
        currency: "USD",
        change: 0,
        changePercent: 0,
        previousClose: 58.8030586,
      },
    });
    const avgCostColumn: ColumnConfig = { id: "avg_cost", label: "AVG COST", width: 10, align: "right", format: "currency" };
    const pnlColumn: ColumnConfig = { id: "pnl", label: "P&L", width: 10, align: "right", format: "compact" };

    expect(getColumnValue(avgCostColumn, ticker, financials, defaultColumnContext)).toEqual({
      text: "5,095.073",
    });
    expect(getColumnValue(pnlColumn, ticker, financials, defaultColumnContext)).toEqual({
      pnlBasis: "quote-and-cost",
      text: "+7.9k",
      value: getSortValue(pnlColumn, ticker, financials, defaultColumnContext),
      color: expect.any(String),
    });
  });

  test("values listed options at the two-sided mark while LAST shows the print", () => {
    const option = (assetCategory: string) => createTicker({
      ticker: "SPY  260619C00500000",
      assetCategory,
      positions: [{ portfolio: "main", shares: 2, avgCost: 4.25, broker: "ibkr", currency: "USD", multiplier: 100 }],
    });
    let ticker = option("OPT");
    const column = (id: string): ColumnConfig => ({ id, label: id, width: 10, align: "right" });
    const valueAt = (quote: Partial<Quote>) => {
      const financials = createFinancials({
        quote: { symbol: ticker.metadata.ticker, price: 5, change: 0.5, changePercent: 11.11, previousClose: 4.5, ...quote },
      });
      const read = (id: string) => Math.round(Number(getSortValue(column(id), ticker, financials, defaultColumnContext)) * 100) / 100;
      return { last: read("price"), value: read("mkt_value"), day: read("day_pnl") };
    };

    // A print inside the market, or one older than the quote, yields to the midpoint.
    expect(valueAt({ bid: 4.9, ask: 5.3 })).toEqual({ last: 5, value: 1_020, day: 120 });
    expect(valueAt({ bid: 1, ask: 1.2, lastTradeTime: 1_699_999_000_000 })).toEqual({ last: 5, value: 220, day: -680 });
    // Without a timestamp, a print outside the market may be the fresher side.
    expect(valueAt({ bid: 1, ask: 1.2 })).toEqual({ last: 5, value: 1_000, day: 100 });
    expect(valueAt({ bid: undefined, ask: 1.2 })).toEqual({ last: 5, value: 1_000, day: 100 });
    // Options on futures are marked the same way.
    ticker = option("FOP");
    expect(valueAt({ bid: 4.9, ask: 5.3 })).toEqual({ last: 5, value: 1_020, day: 120 });
  });

  test("formats equity average cost with tighter precision than quote prices", () => {
    const ticker = createTicker({
      assetCategory: "STK",
      positions: [{ portfolio: "main", shares: 10, avgCost: 119.3687, broker: "manual", currency: "HKD" }],
    });
    const avgCostColumn: ColumnConfig = { id: "avg_cost", label: "AVG COST", width: 10, align: "right", format: "currency" };

    expect(getColumnValue(avgCostColumn, ticker, undefined, defaultColumnContext)).toEqual({
      text: "119.37",
    });
  });

  test("formats portfolio-only column values and sort keys consistently", () => {
    const ticker = createTicker({
      positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual" }],
    });
    const financials = createFinancials();
    const dayPnlColumn: ColumnConfig = { id: "day_pnl", label: "DAY", width: 10, align: "right", format: "compact" };
    const pnlColumn: ColumnConfig = { id: "pnl", label: "P&L", width: 10, align: "right", format: "compact" };
    const latencyColumn: ColumnConfig = { id: "latency", label: "AGE", width: 6, align: "right" };

    expect(getColumnValue(dayPnlColumn, ticker, financials, defaultColumnContext)).toEqual({
      text: "+50.00",
      value: 50,
      color: expect.any(String),
    });
    expect(getSortValue(dayPnlColumn, ticker, financials, defaultColumnContext)).toBe(50);
    expect(getColumnValue(pnlColumn, ticker, financials, defaultColumnContext)).toEqual({
      pnlBasis: "quote-and-cost",
      text: "+200.00",
      value: 200,
      color: expect.any(String),
    });
    expect(getSortValue(pnlColumn, ticker, financials, defaultColumnContext)).toBe(200);
    expect(getColumnValue(latencyColumn, ticker, financials, defaultColumnContext)).toEqual({
      text: "10s",
      value: 10,
      valueUnit: "s",
    });
  });

  test("signs short unrealized P&L from a live quote", () => {
    const ticker = createTicker({
      positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "ibkr", side: "short" }],
    });
    const financials = createFinancials({
      quote: { price: 80, change: -20, changePercent: -20, previousClose: 100 },
    });
    const dayPnlColumn: ColumnConfig = { id: "day_pnl", label: "DAY", width: 10, align: "right", format: "compact" };
    const pnlColumn: ColumnConfig = { id: "pnl", label: "P&L", width: 10, align: "right", format: "compact" };

    expect(getSortValue(dayPnlColumn, ticker, financials, defaultColumnContext)).toBe(200);
    expect(getSortValue(pnlColumn, ticker, financials, defaultColumnContext)).toBe(200);
    expect(getColumnValue(pnlColumn, ticker, financials, defaultColumnContext)).toEqual({
      pnlBasis: "quote-and-cost",
      text: "+200.00",
      value: 200,
      color: expect.any(String),
    });
    expect(calculatePortfolioSummaryTotals(
      [ticker],
      new Map([["AAPL", financials]]),
      "USD",
      new Map([["USD", 1]]),
      true,
      "main",
    )).toMatchObject({
      totalMktValue: 800,
      dailyPnl: 200,
      unrealizedPnl: 200,
    });
  });

  test("formats derived quote and position columns", () => {
    const ticker = createTicker({
      sector: "Technology",
      industry: "Consumer Electronics",
      assetCategory: "STK",
      tags: ["core", "mega"],
      positions: [{
        portfolio: "main",
        shares: 10,
        avgCost: 100,
        broker: "manual",
        currency: "USD",
        dateAcquired: "2024-01-01",
        markPrice: 121.2,
      }],
    });
    const financials = createFinancials({
      quote: {
        symbol: "AAPL",
        price: 120,
        currency: "USD",
        change: 5,
        changePercent: 4.35,
        previousClose: 115,
        bid: 119.5,
        ask: 120.5,
        bidSize: 100,
        askSize: 150,
        high52w: 160,
        low52w: 80,
        volume: 12_500_000,
      },
    });
    const context: ColumnContext = {
      ...defaultColumnContext,
      portfolioWeightBase: 2_400,
      now: Date.UTC(2026, 0, 1),
    };

    expect(getColumnValue({ id: "weight", label: "WEIGHT", width: 8, align: "right" }, ticker, financials, context).text).toBe("50.0%");
    expect(getSortValue({ id: "weight", label: "WEIGHT", width: 8, align: "right" }, ticker, financials, context)).toBe(50);
    expect(getColumnValue({ id: "range_52w", label: "52W%", width: 7, align: "right" }, ticker, financials, context)).toEqual({ text: "+50.00%" });
    // A range the service read from the stored daily bars says so, dim, as the ticker pane's 52W row does.
    const rebuilt = createFinancials({ quote: { ...financials.quote!, yearRangeBasis: "daily-bars" } });
    expect(getColumnValue({ id: "range_52w", label: "52W%", width: 7, align: "right" }, ticker, rebuilt, context))
      .toEqual({ text: "+50.00%", note: "bars" });
    expect(getColumnValue({ id: "dollar_volume", label: "$VOL", width: 9, align: "right" }, ticker, financials, context).text).toBe("1.50B");
    // A coin's volume is already the dollars it traded: never priced again (64,700 x $44B).
    const coinTicker = createTestTicker("BTC-USD", "Bitcoin USD", { exchange: "CCC" });
    const coin = createFinancials({ quote: { symbol: "BTC-USD", exchangeName: "CCC", price: 64_700, currency: "USD", volume: 44_019_244_180 } });
    const dollarVolume = { id: "dollar_volume", label: "$VOL", width: 9, align: "right" } as const;
    expect(getColumnValue(dollarVolume, coinTicker, coin, context).text).toBe("44.02B");
    expect(getSortValue(dollarVolume, coinTicker, coin, context)).toBe(44_019_244_180);
    expect(getColumnValue({ id: "spread_pct", label: "SPR%", width: 7, align: "right" }, ticker, financials, context).text).toBe("+0.83%");
    expect(getColumnValue({ id: "bid_ask_size", label: "B/A SZ", width: 9, align: "right" }, ticker, financials, context).text).toBe("100/150");
    expect(getColumnValue({ id: "mark_delta", label: "MARK%", width: 8, align: "right" }, ticker, financials, context).text).toBe("+1.00%");
    expect(getColumnValue({ id: "held", label: "HELD", width: 6, align: "right" }, ticker, financials, context).text).toBe("2.0y");
    expect(getColumnValue({ id: "tags", label: "TAGS", width: 14, align: "left" }, ticker, financials, context).text).toBe("core,mega");
  });

  test("formats supplemental analyst and corporate action columns", () => {
    const ticker = createTicker();
    const financials = createFinancials();
    const context: ColumnContext = {
      ...defaultColumnContext,
      analystResearch: new Map([["AAPL", {
        symbol: "AAPL",
        currency: "USD",
        priceTarget: { average: 150, current: 120, currency: "USD" },
        recommendationRating: 8.4,
        recommendations: [],
        ratings: [],
        earningsEstimates: [],
        revenueEstimates: [],
      }]]),
      corporateActions: new Map([["AAPL", {
        symbol: "AAPL",
        dividends: [{ exDate: "2026-02-15", amount: 0.25 }],
        splits: [],
        earnings: [{ date: "2026-01-30", epsEstimate: 1.2 }],
      }]]),
      earningsEvents: new Map([["AAPL", {
        symbol: "AAPL",
        name: "Apple Inc.",
        earningsDate: new Date(Date.UTC(2026, 0, 29)),
        earningsCallDate: null,
        epsEstimate: 1.2,
        epsActual: null,
        revenueEstimate: null,
        revenueActual: null,
        surprise: null,
        timing: "AMC",
      }]]),
    };

    expect(getColumnValue({ id: "target", label: "TARGET", width: 10, align: "right" }, ticker, financials, context).text).toBe("$150");
    expect(getColumnValue({ id: "target_pct", label: "TARGET%", width: 8, align: "right" }, ticker, financials, context).text).toBe("+25.00%");
    expect(getColumnValue({ id: "rating", label: "RATING", width: 7, align: "right" }, ticker, financials, context).text).toBe("8.4");
    // A day reads "15 Feb" and exports as ISO, never as the text read back ("15 Feb" turned "Feb 15" by a spreadsheet).
    expect(getColumnValue({ id: "ex_div", label: "EX-DIV", width: 7, align: "right" }, ticker, financials, context))
      .toMatchObject({ text: "15 Feb", value: "2026-02-15" });
    expect(getColumnValue({ id: "next_earn", label: "ERN", width: 7, align: "right" }, ticker, financials, context))
      .toMatchObject({ text: "29 Jan", value: "2026-01-29" });
    expect(getSortValue({ id: "target_pct", label: "TARGET%", width: 8, align: "right" }, ticker, financials, context)).toBe(25);
  });

  test("a target in pounds under a quote in pence reads in pounds", () => {
    const ticker = createTestTicker("VOD.L", "Vodafone", { exchange: "LSE", currency: "GBp" });
    const financials = createFinancials({ quote: { symbol: "VOD.L", currency: "GBp", price: 120.6, previousClose: 120 } });
    const target = (research: { currency?: string; priceTarget: Record<string, number | string> }) => getColumnValue(
      { id: "target", label: "TARGET", width: 10, align: "right" }, ticker, financials,
      { ...defaultColumnContext, analystResearch: new Map([["VOD.L", {
        symbol: "VOD.L", recommendations: [], ratings: [], earningsEstimates: [], revenueEstimates: [], ...research,
      }]]) },
    ).text;
    expect(target({ priceTarget: { average: 1.2145, current: 1.206, currency: "GBP" } })).toBe("£1.21");
    expect(target({ currency: "GBP", priceTarget: { average: 1.2145, current: 1.206, currency: "" } })).toBe("£1.21");
    // A target naming no currency is the quote's, in pounds when it reads a hundred times under the pence price.
    expect(target({ priceTarget: { average: 1.2145, current: 1.206 } })).toBe("£1.21");
    expect(target({ priceTarget: { average: 121.45, current: 120.6 } })).toBe("121.45p");
  });
});


describe("position aggregation across sides, currencies and broker coverage", () => {
  const column = (id: string): ColumnConfig => ({ id, label: id, width: 12, align: "right" });
  test("offsetting long/short lots net to zero in cells and sorts, with gross, long and short in the summary", () => {
    const ticker = createTicker({ positions: [
      { portfolio: "main", shares: 100, avgCost: 100, broker: "manual", side: "long" },
      { portfolio: "main", shares: 100, avgCost: 110, broker: "manual", side: "short" },
    ] });
    const financials = createFinancials();
    const totals = calculatePortfolioSummaryTotals([ticker], new Map([["AAPL", financials]]), "USD", new Map(), true, "main");
    expect(totals).toMatchObject({ hasPositions: true, hasShorts: true, totalMktValue: 24000, netMktValue: 0, totalCostBasis: 21000, unrealizedPnl: 1000, dailyPnl: 0 });
    expect(getSortValue(column("mkt_value"), ticker, financials, defaultColumnContext)).toBe(0);
    // Signed cost: 10,000 paid for the long, 11,000 received for the short.
    expect(getSortValue(column("cost_basis"), ticker, financials, defaultColumnContext)).toBe(-1000);
    expect(getSortValue(column("pnl"), ticker, financials, defaultColumnContext)).toBe(1000);
    expect(getSortValue(column("pnl_pct"), ticker, financials, defaultColumnContext)).toBeCloseTo(1000 / 21000 * 100);
    expect(getColumnValue(column("shares"), ticker, financials, defaultColumnContext).text).toBe("0");
    expect(getColumnValue(column("pnl"), ticker, financials, defaultColumnContext).text).toBe("+1.0k");
    const header = buildPortfolioSummarySegments({ totals, accountState: null }).map(segment => segment.parts.map(part => part.text).join(" ")).join(" ");
    expect(header).toContain("Gross 24,000 Net 0.00");
    expect(header).toContain("Long 12,000 Short -12,000");
  });

  test("converts each cost basis before summing and withholds averages across native currencies", () => {
    const ticker = createTicker({ positions: [
      { portfolio: "main", shares: 10, avgCost: 100, currency: "USD", broker: "manual" },
      { portfolio: "main", shares: 10, avgCost: 80, currency: "EUR", broker: "manual" },
    ] });
    const financials = createFinancials();
    const context = { ...defaultColumnContext, exchangeRates: new Map([["USD", 1], ["EUR", 1.25]]) };
    const totals = calculatePortfolioSummaryTotals([ticker], new Map([["AAPL", financials]]), "USD", context.exchangeRates, true, "main");
    expect(totals.totalCostBasis).toBe(2000);
    expect(totals.unrealizedPnl).toBe(400);
    expect(getSortValue(column("cost_basis"), ticker, financials, context)).toBe(2000);
    expect(getSortValue(column("pnl"), ticker, financials, context)).toBe(400);
    expect(getColumnValue(column("avg_cost"), ticker, financials, context).text).toBe("—");
    const unavailable = calculatePortfolioSummaryTotals([ticker], new Map([["AAPL", financials]]), "USD", new Map(), true, "main");
    expect(unavailable.unrealizedPnl).toBeNaN();
    expect(unavailable.unavailableConversions).toEqual(["EUR/USD"]);
  });

  test("reconciles signed short broker values and contract-scaled costs without inventing daily P&L", () => {
    const ticker = createTicker({ positions: [{ portfolio: "main", shares: -10, avgCost: 500, multiplier: 100, currency: "USD", broker: "ibkr", marketValue: -4000, unrealizedPnl: 1000 }] });
    const totals = calculatePortfolioSummaryTotals([ticker], new Map(), "USD", new Map(), true, "main");
    expect(totals).toMatchObject({ totalMktValue: 4000, netMktValue: -4000, totalCostBasis: 5000, unrealizedPnl: 1000 });
    expect(totals.dailyPnl).toBeNaN();
    expect(getColumnValue(column("side"), ticker, undefined, defaultColumnContext).text).toBe("SHORT");
    ticker.metadata.positions[0]!.marketValue = undefined;
    const fromPnl = calculatePortfolioSummaryTotals([createTicker({ positions: [{ portfolio: "main", shares: -10, avgCost: 100, broker: "ibkr", unrealizedPnl: 100 }] })], new Map(), "USD", new Map(), true, "main");
    expect(fromPnl).toMatchObject({ totalMktValue: 900, netMktValue: -900, unrealizedPnl: 100 });
  });

  test("does not pass off one broker lot or one ticker as a complete portfolio valuation", () => {
    const ticker = createTicker({ positions: [
      { portfolio: "main", shares: 10, avgCost: 100, broker: "ibkr", marketValue: 1200, unrealizedPnl: 200 },
      { portfolio: "main", shares: 10, avgCost: 110, broker: "manual" },
    ] });
    const totals = calculatePortfolioSummaryTotals([ticker], new Map(), "USD", new Map(), true, "main");
    expect(totals.hasPositions).toBe(true);
    expect(totals.totalCostBasis).toBe(2100);
    expect(totals.totalMktValue).toBeNaN();
    expect(totals.unrealizedPnl).toBeNaN();
    expect(totals.unavailableSymbols).toEqual(["AAPL"]);
    expect(getSortValue(column("mkt_value"), ticker, undefined, defaultColumnContext)).toBeNull();
    expect(getSortValue(column("pnl"), ticker, undefined, defaultColumnContext)).toBeNull();
  });
});


test("portfolio daily P&L and extended-hours returns use distinct reference closes", () => {
  const ticker = createTicker({ positions: [{ portfolio: "main", shares: 10, avgCost: 200, broker: "manual" }] });
  const financials = createFinancials({ quote: { price: 218.36, previousClose: 223.67,
    change: -5.31, changePercent: -2.374, marketState: "POST", postMarketPrice: 218.47,
    postMarketChange: 0.11, postMarketChangePercent: 0.0503755266532 } });
  const column = (id: string): ColumnConfig => ({ id, label: id, width: 15, align: "right" });
  expect(getSortValue(column("day_pnl"), ticker, financials, defaultColumnContext)).toBeCloseTo(-52, 8);
  // CHG% is the regular session (close taken from the after-hours move here); EXT% is the print against that close.
  expect(getColumnValue(column("change_pct"), ticker, financials, defaultColumnContext).text).toBe("-2.37%");
  expect(getColumnValue(column("ext_hours"), ticker, financials, defaultColumnContext).text).toBe("+0.05%");
  expect(calculatePortfolioSummaryTotals([ticker], new Map([["AAPL", financials]]), "USD", new Map([["USD", 1]]), true, "main").dailyPnl).toBeCloseTo(-52, 8);
  delete financials.quote!.previousClose;
  expect(getColumnValue(column("day_pnl"), ticker, financials, defaultColumnContext).text).toBe("—");
  expect(getSortValue(column("day_pnl"), ticker, financials, defaultColumnContext)).toBeNull();
  expect(calculatePortfolioSummaryTotals([ticker], new Map([["AAPL", financials]]), "USD", new Map([["USD", 1]]), true, "main").dailyPnl).toBeNaN();
  // The after-hours move alone still gives its percent; without it there is no close to measure from.
  delete financials.quote!.postMarketChangePercent;
  expect(getColumnValue(column("ext_hours"), ticker, financials, defaultColumnContext).text).toBe("+0.05%");
  delete financials.quote!.postMarketChange;
  expect(getColumnValue(column("ext_hours"), ticker, financials, defaultColumnContext).text).toBe("—");
  expect(getSortValue(column("ext_hours"), ticker, financials, defaultColumnContext)).toBeNull();
});

describe("watchlist and portfolio LAST, CHG and CHG% around the close", () => {
  const column = (id: string): ColumnConfig => ({ id, label: id, width: 10, align: "right" });
  const ticker = createTicker({ positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual" }] });
  const shown = (financials: TickerFinancials, ...ids: string[]) =>
    ids.map((id) => getColumnValue(column(id), ticker, financials, defaultColumnContext).text);
  const sorted = (financials: TickerFinancials, ...ids: string[]) =>
    ids.map((id) => getSortValue(column(id), ticker, financials, defaultColumnContext));
  // SPCX after the 2026-10-08 close: the quote's price and change are the after-hours print against the day before's close.
  const afterHours = {
    price: 165.39, change: -2.21, changePercent: -1.3186, previousClose: 167.6, regularClose: 160.57,
    regularCloseSessionDate: "2026-10-08", marketState: "POST" as const, postMarketPrice: 165.39,
    postMarketChange: 4.82, postMarketChangePercent: 3.0017, listingExchangeName: "NASDAQ",
    lastUpdated: Date.parse("2026-10-08T22:22:00Z"),
  };

  test("after the close the row holds the regular close and its move while EXT% follows the extended print", () => {
    const posted = createFinancials({ quote: afterHours });
    expect(shown(posted, "price", "change", "change_pct", "ext_hours")).toEqual(["160.57", "-7.03", "-4.19%", "+3.00%"]);
    const [price, change, changePercent, extended] = sorted(posted, "price", "change", "change_pct", "ext_hours");
    expect(price).toBe(160.57);
    expect(change).toBeCloseTo(-7.03, 8);
    expect(changePercent).toBeCloseTo(-4.1945, 3);
    expect(extended).toBeCloseTo(3.0017, 3);
    // Holdings stay valued on the live print against the previous close.
    expect(sorted(posted, "day_pnl")[0]).toBeCloseTo(-22.1, 8);
    expect(sorted(posted, "mkt_value")[0]).toBeCloseTo(1653.9, 8);

    // The extended print moves; the headline does not.
    const ticked = createFinancials({ quote: { ...afterHours, price: 167, postMarketPrice: 167, postMarketChange: 6.43, postMarketChangePercent: 4.0044 } });
    expect(shown(ticked, "price", "change_pct", "ext_hours")).toEqual(["160.57", "-4.19%", "+4.00%"]);

    // Overnight and over a weekend the quote keeps that day's close and the last extended print.
    for (const marketState of ["POSTPOST", "CLOSED"] as const) {
      const overnight = createFinancials({ quote: { ...afterHours, marketState, price: 164.35, change: -3.25, changePercent: -1.939,
        postMarketPrice: undefined, postMarketChange: undefined, postMarketChangePercent: undefined } });
      expect(shown(overnight, "price", "change_pct", "ext_hours")).toEqual(["160.57", "-4.19%", "+2.35%"]);
      expect(sorted(overnight, "price", "ext_hours")).toEqual([160.57, expect.closeTo(2.3541, 3)]);
    }
  });

  test("without a reported close the row falls back as the headline does, the pre-market holds the last session only when the quote reports it, and closed venues are unchanged", () => {
    // No reported close and no after-hours move: nothing to take the close from, so the live print stays.
    const unknownClose = createFinancials({ quote: { ...afterHours, regularClose: undefined, regularCloseSessionDate: undefined,
      postMarketChange: undefined, postMarketChangePercent: undefined } });
    expect(shown(unknownClose, "price", "change", "change_pct", "ext_hours")).toEqual(["165.39", "-2.21", "-1.32%", "—"]);
    expect(sorted(unknownClose, "price", "change_pct")[0]).toBe(165.39);

    // A pre-market quote that does not carry the last session's close and move: LAST is the pre-market print against the previous close, as EXT% is.
    const pre = createFinancials({ quote: { price: 160.57, change: 0, changePercent: 0, previousClose: 160.57, marketState: "PRE",
      preMarketPrice: 162, preMarketChange: 1.43, preMarketChangePercent: 0.8906, listingExchangeName: "NASDAQ" } });
    expect(shown(pre, "price", "change", "change_pct", "ext_hours")).toEqual(["162.00", "+1.43", "+0.89%", "+0.89%"]);
    expect(sorted(pre, "price", "change_pct")).toEqual([162, 0.8906]);

    // With them the row holds the last session as after the close, and EXT% is the only pre-market figure; holdings stay live.
    const reported = createFinancials({ quote: { ...pre.quote!, price: 166.95, change: 6.38, changePercent: 3.9733, previousClose: 160.57,
      regularClose: 160.57, regularCloseSessionDate: "2026-10-08", regularChange: -7.03, regularChangePercent: -4.1945,
      changeSessionDate: "2026-10-09", preMarketPrice: 166.95, preMarketChange: 6.38, preMarketChangePercent: 3.9733 } });
    expect(shown(reported, "price", "change", "change_pct", "ext_hours")).toEqual(["160.57", "-7.03", "-4.19%", "+3.97%"]);
    expect(sorted(reported, "price", "change_pct")).toEqual([160.57, -4.1945]);
    expect(sorted(reported, "day_pnl")[0]).toBeCloseTo(63.8, 8);

    // A venue without extended hours reports no close beside its move.
    const closed = createFinancials({ quote: { symbol: "7203.T", currency: "JPY", price: 2800, change: 12, changePercent: 0.43,
      previousClose: 2788, marketState: "CLOSED", listingExchangeName: "JPX", lastUpdated: Date.parse("2026-10-08T06:30:00Z") } });
    expect(shown(closed, "price", "change", "change_pct", "ext_hours")).toEqual(["2,800", "+12", "+0.43%", "—"]);
    expect(sorted(closed, "price", "change_pct")).toEqual([2800, 0.43]);
  });

  test("valued at the regular close, MKT VAL, P&L, DAY and the totals follow LAST, and AS OF UTC dates each row by the price it uses", () => {
    const posted = createFinancials({ quote: afterHours });
    const latest: ColumnContext = { ...defaultColumnContext, now: Date.parse("2026-10-09T01:00:00Z"), valuationBasis: "latest-print" };
    const atClose: ColumnContext = { ...latest, valuationBasis: "regular-close" };
    const value = (context: ColumnContext, id: string) => getSortValue(column(id), ticker, posted, context);
    const text = (context: ColumnContext, id: string) => getColumnValue(column(id), ticker, posted, context).text;
    expect(value(latest, "mkt_value")).toBeCloseTo(1653.9, 8);
    expect(text(latest, "as_of")).toBe("Thu 22:22");
    // A watchlist values nothing: its LAST is the close, so AS OF is the close's, never the after-hours print's.
    const watchlist: ColumnContext = { ...latest, valuationBasis: undefined };
    expect([text(watchlist, "price"), text(watchlist, "as_of")]).toEqual(["160.57", "Thu 20:00 close"]);
    // At the close: LAST times the shares, the session's move, and the venue's close (16:00 New York).
    expect(value(atClose, "mkt_value")).toBe(10 * 160.57);
    expect(value(atClose, "pnl")).toBeCloseTo(605.7, 8);
    expect(value(atClose, "day_pnl")).toBeCloseTo(-70.3, 8);
    expect(text(atClose, "as_of")).toBe("Thu 20:00");
    expect(value(atClose, "as_of")).toBe(Date.parse("2026-10-08T20:00:00Z"));
    // A print of today names its day too: a bare 00:47 beside Fri 21:00 read as the same evening.
    expect(text({ ...latest, now: Date.parse("2026-10-08T23:00:00Z") }, "as_of")).toBe("Thu 22:22");
    const totals = calculatePortfolioSummaryTotals([ticker], new Map([["AAPL", posted]]), "USD", new Map([["USD", 1]]), true, "main", "regular-close");
    expect(totals.totalMktValue).toBe(10 * 160.57);
    expect(totals.dailyPnl).toBeCloseTo(-70.3, 8);
  });

  test("BOOK UTC shortens the book's time and keeps the instant whole for an export and the sort, and an undated book has neither", () => {
    const duringAfterHours: ColumnContext = { ...defaultColumnContext, now: Date.parse("2026-10-08T23:55:00Z") };
    const afterClose: ColumnContext = { ...defaultColumnContext, now: Date.parse("2026-10-09T01:00:00Z") };
    const bookAt = Date.parse("2026-10-08T23:40:10.250Z");
    const dated = createFinancials({ quote: { ...afterHours, bid: 165.3, ask: 165.5, bidAskTime: bookAt, dataSource: "delayed" } });
    expect(getColumnValue(column("book_time"), ticker, dated, duringAfterHours)).toEqual({ text: "◷AH 08 Oct 23:40", value: "2026-10-08T23:40:10.250Z" });
    expect(getColumnValue(column("book_time"), ticker, dated, afterClose)).toEqual({ text: "◷closed 08 Oct 23:40", value: "2026-10-08T23:40:10.250Z" });
    expect(getSortValue(column("book_time"), ticker, dated, afterClose)).toBe(bookAt);
    const undated = createFinancials({ quote: { ...afterHours, bid: 165.3, ask: 165.5, dataSource: "delayed" } });
    expect(getColumnValue(column("book_time"), ticker, undated, duringAfterHours)).toEqual({ text: "◷AH not dated", color: colors.textDim });
    expect(getColumnValue(column("book_time"), ticker, undated, afterClose)).toEqual({ text: "◷closed not dated", color: colors.textDim });
    expect(getSortValue(column("book_time"), ticker, undated, afterClose)).toBeNull();
    expect(getColumnValue(column("book_time"), ticker, createFinancials({ quote: afterHours }), afterClose).text).toBe("—");
  });

  test("valued at the latest print, LAST is that print marked by its session, so LAST, CHG, MKT VAL and DAY agree and the header names the print", () => {
    // NVDA on Wed 11 Nov 2026 after 20:00 New York: up 2.87% to a 173.73 close, then 158.78 after hours.
    const nvda = createFinancials({ quote: { symbol: "NVDA", price: 158.78, change: -10.11, changePercent: -5.9862,
      previousClose: 168.89, previousCloseDate: "2026-11-10", regularClose: 173.73, regularCloseSessionDate: "2026-11-11",
      changeSessionDate: "2026-11-11", marketState: "POSTPOST", listingExchangeName: "NASDAQ",
      lastUpdated: Date.parse("2026-11-12T00:59:59Z") } });
    const held = createTicker({ positions: [{ portfolio: "main", shares: 10, avgCost: 150, broker: "manual" }] });
    const now = Date.parse("2026-11-12T08:00:00Z");
    const latest: ColumnContext = { ...defaultColumnContext, now, valuationBasis: "latest-print" };
    const atClose: ColumnContext = { ...latest, valuationBasis: "regular-close" };
    const row = (context: ColumnContext, ...ids: string[]) => ids.map((id) => getColumnValue(column(id), held, nvda, context).text);
    const value = (context: ColumnContext, id: string) => getSortValue(column(id), held, nvda, context);

    expect(row(latest, "price", "change", "change_pct", "ext_hours")).toEqual(["AH 158.78", "-10.11", "-5.99%", "-8.61%"]);
    expect(value(latest, "price")).toBe(158.78);
    expect(value(latest, "change_pct")).toBeCloseTo(-5.9862, 3);
    expect(value(latest, "mkt_value")).toBeCloseTo(10 * 158.78, 8);
    expect(value(latest, "day_pnl")).toBeCloseTo(10 * -10.11, 8);
    // At the regular close, and in a watchlist, LAST is the close `quote` heads, and the print is EXT%.
    for (const context of [atClose, { ...defaultColumnContext, now }]) {
      expect(row(context, "price", "change", "change_pct", "ext_hours")).toEqual(["173.73", "+4.84", "+2.87%", "-8.61%"]);
    }
    expect(value(atClose, "mkt_value")).toBeCloseTo(10 * 173.73, 8);

    setSystemTime(new Date(now));
    try {
      const header = (basis: "latest-print" | "regular-close") => {
        const totals = calculatePortfolioSummaryTotals([held], new Map([["AAPL", nvda]]), "USD", new Map([["USD", 1]]), true, "main", basis);
        return buildPortfolioSummarySegments({ totals, accountState: null, valuationBasis: basis })
          .map((segment) => segment.parts.map((part) => part.text).join(" ")).join("  ");
      };
      // The print's session goes with the close the move is from; Val leaves its "(latest print)" to it.
      expect(header("latest-print")).toBe("Val 1,588  Day -101.10 (-5.99%) AH vs Tue 10 Nov close  P&L +87.80 (+5.85%)");
      expect(header("regular-close")).toStartWith("Val 1,737 (regular close)  Day +48.40 (+2.87%) vs Tue 10 Nov close");
    } finally {
      setSystemTime();
    }
  });

  test("the watchlist Avg Day is the mean of the CHG% column after the close, while portfolio DAY stays live", () => {
    const watchContext: ColumnContext = { ...defaultColumnContext, activeTab: "watch" };
    const rows = [
      { ticker: createTestTicker("SPCX"), quote: afterHours },
      // Up 2% in the session, then down after hours.
      { ticker: createTestTicker("RISE"), quote: { ...afterHours, price: 99.5, change: -0.5, changePercent: -0.5, previousClose: 100,
        regularClose: 102, postMarketPrice: 99.5, postMarketChange: -2.5, postMarketChangePercent: -2.451 } },
      { ticker: createTestTicker("7203.T"), quote: { symbol: "7203.T", currency: "JPY", price: 2800, change: 12, changePercent: 0.43,
        previousClose: 2788, marketState: "CLOSED" as const, listingExchangeName: "JPX", lastUpdated: Date.parse("2026-10-08T06:30:00Z") } },
    ].map(({ ticker, quote }) => ({ ticker, financials: createFinancials({ quote: { symbol: ticker.metadata.ticker, ...quote } }) }));
    const financialsMap = new Map(rows.map(({ ticker, financials }) => [ticker.metadata.ticker, financials]));
    const watchlist = calculatePortfolioSummaryTotals(rows.map(({ ticker }) => ticker), financialsMap, "USD", new Map([["USD", 1]]), false, "watch");

    const column = rows.map(({ ticker, financials }) => getSortValue({ id: "change_pct", label: "CHG%", width: 10, align: "right" }, ticker, financials, watchContext) as number);
    expect(column[0]).toBeCloseTo(-4.1945, 3);
    expect(column[1]).toBeCloseTo(2, 8);
    expect(watchlist.watchlistCount).toBe(3);
    expect(watchlist.avgWatchlistChange).toBeCloseTo(column.reduce((sum, value) => sum + value, 0) / column.length, 8);
    expect(watchlist.avgWatchlistChange).toBeCloseTo((-4.1945 + 2 + 0.43) / 3, 3);

    // One cell too narrow, the row read "Avg Day -0.51%vs Tue 1 Dec close": the blank before the basis sat inside the
    // part that gives way and went first. Every blank is a cell of its own that keeps its width; only the basis gives.
    const cells = summaryRowCells(buildPortfolioSummarySegments({ totals: watchlist, accountState: null, isPortfolioTab: false }));
    const texts = cells.flatMap((cell) => cell.kind === "text" ? [cell] : []);
    expect(texts.map((cell) => cell.part.text).join("|")).toMatch(/^Avg Day\|-0\.59%\|vs /);
    expect(texts.map((cell) => cell.gives)).toEqual(texts.map((cell) => cell.part.tone === "muted"));
    expect(texts.some((cell) => cell.gives)).toBe(true);
    expect(texts.filter((cell) => cell.part.text !== cell.part.text.trim())).toEqual([]);
    expect(cells.map((cell) => cell.kind === "gap" ? cell.width : "text")).toEqual(["text", 1, "text", 1, "text"]);

    // Portfolio DAY keeps the live print against the previous close.
    const held = createTicker({ positions: [{ portfolio: "main", shares: 10, avgCost: 100, broker: "manual" }] });
    const portfolio = calculatePortfolioSummaryTotals([held], new Map([["AAPL", createFinancials({ quote: afterHours })]]), "USD", new Map([["USD", 1]]), true, "main");
    expect(portfolio.dailyPnl).toBeCloseTo(-22.1, 8);
  });
});

describe("a hedge in the PF pane: long shares and short gold futures", () => {
  const column = (id: string): ColumnConfig => ({ id, label: id, width: 9, align: "right" });
  const spy = createTestTicker("SPY", "SPDR S&P 500", { assetCategory: "ETF", portfolios: ["main"],
    positions: [{ portfolio: "main", shares: 600, avgCost: 660, currency: "USD", broker: "manual" }] });
  const gold = createTestTicker("GC=F", "Gold Dec 26", { exchange: "CMX", assetCategory: "FUTURE", portfolios: ["main"],
    positions: [{ portfolio: "main", shares: -10, avgCost: 4216.30, currency: "USD", broker: "manual", multiplier: 100 }] });
  const financials = new Map([
    ["SPY", createFinancials({ quote: { symbol: "SPY", price: 700, change: 7, changePercent: 1, previousClose: 693 } })],
    ["GC=F", createFinancials({ quote: { symbol: "GC=F", price: 4198, change: 16.9, changePercent: 0.4, previousClose: 4181.10 } })],
  ]);
  const futuresTerms = new Map([["GC=F", {
    size: { multiplier: 100, size: "100 oz" },
    settlement: { price: 4181.10, date: "2026-10-16", previous: 4170.10 },
  }]]);
  const context: ColumnContext = { ...defaultColumnContext, futuresTerms, futuresTermsVersion: 1 };

  test("rows count contracts at their size with signed value and cost, and the header splits long and short", () => {
    expect(getColumnValue(column("shares"), gold, financials.get("GC=F"), context).text).toBe("-10 × 100 oz");
    expect(getSortValue(column("mkt_value"), gold, financials.get("GC=F"), context)).toBe(-4_198_000);
    expect(getSortValue(column("cost_basis"), gold, financials.get("GC=F"), context)).toBe(-4_216_300);
    expect(getSortValue(column("pnl"), gold, financials.get("GC=F"), context)).toBeCloseTo(18_300, 6);
    expect(getColumnValue(column("mkt_value"), spy, financials.get("SPY"), context).text).toBe("420.0k");

    const totals = calculatePortfolioSummaryTotals([spy, gold], financials, "USD", new Map(), true, "main", "latest-print", futuresTerms);
    expect(totals).toMatchObject({ totalMktValue: 4_618_000, netMktValue: -3_778_000, longMktValue: 420_000, shortMktValue: -4_198_000, hasFutures: true });
    const header = buildPortfolioSummarySegments({ totals, accountState: null }).map(segment => segment.parts.map(part => part.text).join(" ")).join("  ");
    expect(header).toContain("Gross 4,618,000  Net -3,778,000");
    expect(header).toContain("Long 420,000  Short -4,198,000");
  });

  test("at the close a future's LAST, value, day and as-of are its settlement, and a future without a size says so", () => {
    const close: ColumnContext = { ...context, valuationBasis: "regular-close" };
    expect(getSortValue(column("price"), gold, financials.get("GC=F"), close)).toBe(4181.10);
    expect(getSortValue(column("change"), gold, financials.get("GC=F"), close)).toBeCloseTo(11, 6);
    expect(getSortValue(column("mkt_value"), gold, financials.get("GC=F"), close)).toBeCloseTo(-4_181_100, 6);
    expect(getSortValue(column("day_pnl"), gold, financials.get("GC=F"), close)).toBeCloseTo(-11_000, 6);
    expect(getSortValue(column("as_of"), gold, financials.get("GC=F"), close)).toBe(Date.UTC(2026, 9, 16));
    const totals = calculatePortfolioSummaryTotals([spy, gold], financials, "USD", new Map(), true, "main", "regular-close", futuresTerms);
    expect(buildPortfolioSummarySegments({ totals, accountState: null, valuationBasis: "regular-close" })[0]!.parts.map((part) => part.text))
      .toContain("(regular close, futures settle)");

    // Without a contract size the row is not valued at one unit a contract, and the notice names it once.
    const unsized = { ...gold, metadata: { ...gold.metadata, positions: [{ ...gold.metadata.positions[0]!, multiplier: undefined }] } };
    expect(getSortValue(column("mkt_value"), unsized, financials.get("GC=F"), defaultColumnContext)).toBeNull();
    const gap = calculatePortfolioSummaryTotals([spy, unsized], financials, "USD", new Map(), true, "main");
    expect(buildPortfolioSummaryNotices({ totals: gap, accountState: null, baseCurrency: "USD" })).toEqual(["No contract size, so not valued: GC=F"]);
    // Only the future is left out: the rest of the book still totals, as `portfolio show` totals it.
    expect(gap).toMatchObject({ totalMktValue: 420_000, netMktValue: 420_000, totalCostBasis: 396_000, unrealizedPnl: 24_000, dailyPnl: 4_200,
      unknownContractSizeSymbols: ["GC=F"] });
    expect(gap.unavailableSymbols).toBeUndefined();
    expect(gap.livePriced).toBe(false);

    const skipped = calculatePortfolioSummaryTotals([unsized], financials, "USD", new Map(), true, "main");
    expect(skipped.livePriced).toBe(false);
    expect(skipped.totalCostBasis).toBeNaN();
    const header = buildPortfolioSummarySegments({ totals: skipped, accountState: null })
      .map((segment) => segment.parts.map((part) => part.text).join(" ")).join(" ");
    expect(header).toContain("Gross —");
    expect(header).toContain("Day —");
    expect(header).toContain("P&L —");
    const rows = allocationSummaryRows(buildPortfolioAllocation({ holdings: skipped.allocationHoldings! }), { currency: "USD", totals: skipped });
    const cells = rows.find((row) => row.id === "total")!.cells;
    expect(cells.ticker?.text).toBe("SUBTOTAL");
    expect(cells.mkt_value).toBeUndefined();
    expect(cells.day_pnl).toBeUndefined();
    const accountState = { sourceLabel: "Broker", account: { accountId: "main", name: "Main", grossPositionValue: 3250 } };
    const broker = buildPortfolioSummarySegments({ totals: skipped, accountState });
    expect(broker.find((segment) => segment.id === "val")?.parts.map((part) => part.text)).toEqual(["Gross", "3,250"]);
  });

  test("a future's move is measured as FUT and quote measure it: again from the session before's settlement of the same contract only", () => {
    // Mon 19 Oct 2026 in the day session, the source measuring gold's move from Friday's last trade, 4,178, not its 4,181.10 settlement.
    setSystemTime(new Date("2026-10-19T15:00:00Z"));
    try {
      const quote = { symbol: "GC=F", name: "Gold Dec 26", instrumentType: "FUTURE", listingExchangeName: "COMEX", exchangeName: "COMEX", marketState: "REGULAR" as const,
        price: 4198, change: 20, changePercent: 0.48, previousClose: 4178, changeSessionDate: "2026-10-19", lastUpdated: Date.parse("2026-10-19T14:59:00Z") };
      const moved = new Map([...financials, ["GC=F", createFinancials({ quote })]]);
      const terms = (deliveryMonth: string) => new Map([["GC=F", { ...futuresTerms.get("GC=F")!, spec: { tick: 0.1 }, deliveryMonth }]]);
      const read = (deliveryMonth: string) => {
        const ctx: ColumnContext = { ...context, futuresTerms: terms(deliveryMonth) };
        const totals = calculatePortfolioSummaryTotals([spy, gold], moved, "USD", new Map(), true, "main", "latest-print", terms(deliveryMonth));
        return { change: getSortValue(column("change"), gold, moved.get("GC=F"), ctx), dayPnl: getSortValue(column("day_pnl"), gold, moved.get("GC=F"), ctx), totals };
      };
      // December's settlement: the move is +16.90 from it, -$16,900 for the short, in the row and the header alike.
      const december = read("2026-12");
      expect(december.change as number).toBeCloseTo(16.9, 6);
      expect(december.dayPnl as number).toBeCloseTo(-16_900, 6);
      expect(december.totals.dailyPnl).toBeCloseTo(4_200 - 16_900, 6);
      expect(december.totals.dayChangeBasis).toBe("vs mixed closes");
      // Terms still naming February's contract: the source's +20 stands, two sessions never read as one.
      const february = read("2027-02");
      expect(february.change).toBe(20);
      expect(february.totals.dailyPnl).toBeCloseTo(4_200 - 20_000, 6);
    } finally {
      setSystemTime();
    }
  });

  test("a grain future quoting in US cents is valued in dollars, in its row and in the header", () => {
    const corn = createTestTicker("ZC=F", "Corn Dec 26", { exchange: "CBT", assetCategory: "FUTURE", portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 2, avgCost: 430, currency: "USX", broker: "manual", multiplier: 5000 }] });
    const quote = createFinancials({ quote: { symbol: "ZC=F", price: 473.25, currency: "USX", change: -1, changePercent: -0.21, previousClose: 474.25 } });
    // Two contracts of 5,000 bushels at 473.25 cents: $47,325, bought at 430 cents for $43,000.
    expect(getSortValue(column("mkt_value"), corn, quote, defaultColumnContext)).toBeCloseTo(47_325, 6);
    expect(getSortValue(column("cost_basis"), corn, quote, defaultColumnContext)).toBeCloseTo(43_000, 6);
    expect(getSortValue(column("pnl"), corn, quote, defaultColumnContext)).toBeCloseTo(4_325, 6);
    const totals = calculatePortfolioSummaryTotals([corn], new Map([["ZC=F", quote]]), "USD", new Map(), true, "main");
    expect(totals.totalMktValue).toBeCloseTo(47_325, 6);
    // A cent down on 10,000 bushels is $100.
    expect(totals.dailyPnl).toBeCloseTo(-100, 6);
    expect(totals.unavailableConversions).toBeUndefined();
  });
});

// A lira book mostly in dollar names: the live day's move left out the dollar's own move against the lira.
test("a lira book's day move holds the dollar's move on the day for a dollar holding, as `portfolio show` counts it", () => {
  const ticker = createTestTicker("NTR", "Nutrien", {
    portfolios: ["tarim"], positions: [{ portfolio: "tarim", shares: 100, avgCost: 60, currency: "USD", broker: "manual" }],
  });
  // Flat in dollars, and the dollar up 0.1% against the lira: 50 lira per dollar now, 50/1.001 at the close before.
  const financials = new Map([["NTR", createFinancials({ quote: { symbol: "NTR", currency: "USD", price: 72, change: 0, changePercent: 0, previousClose: 72 } })]]);
  const rates = new Map([["USD", 1], ["TRY", 1 / 50]]);
  const totals = (moves?: ReadonlyMap<string, number>) => calculatePortfolioSummaryTotals([ticker], financials, "TRY", rates, true, "tarim", "latest-print", undefined, moves);
  expect(totals().dailyPnl).toBeCloseTo(0, 8);
  const moved = totals(new Map([["USD", 1.001]]));
  expect(moved.totalMktValue).toBeCloseTo(7200 * 50, 6);
  expect(moved.dailyPnl).toBeCloseTo(7200 * 50 - 7200 * 50 / 1.001, 6);
  expect(moved.dailyPnlPct).toBeCloseTo(0.1, 8);
  // Another currency's move leaves a dollar holding's day alone.
  expect(totals(new Map([["EUR", 1.5]])).dailyPnl).toBeCloseTo(0, 8);
  // DAY on the row is the summary's.
  const context: ColumnContext = { ...defaultColumnContext, activeTab: "tarim", baseCurrency: "TRY", exchangeRates: rates, fxDayMoves: new Map([["USD", 1.001]]) };
  expect(getSortValue({ id: "day_pnl", label: "DAY", width: 10, align: "right" }, ticker, financials.get("NTR"), context)).toBeCloseTo(moved.dailyPnl, 6);

  expect(getSortValue({ id: "day_pnl_pct", label: "DAY %", width: 10, align: "right" }, ticker, financials.get("NTR"), context)).toBeCloseTo(moved.dailyPnlPct, 6);

  // One ES contract (50 x the index), up 10 points: its contract value is no money held, so the dollar's move is not on it.
  const es = createTestTicker("ES=F", "E-mini S&P 500", { exchange: "CME", assetCategory: "FUTURE", portfolios: ["tarim"],
    positions: [{ portfolio: "tarim", shares: 1, avgCost: 6700, currency: "USD", broker: "manual", multiplier: 50 }] });
  financials.set("ES=F", createFinancials({ quote: { symbol: "ES=F", currency: "USD", price: 6810, change: 10, changePercent: 0.147, previousClose: 6800 } }));
  const terms = new Map([["ES=F", { size: { multiplier: 50, size: "$50 x index" }, settlement: null }]]);
  const book = calculatePortfolioSummaryTotals([ticker, es], financials, "TRY", rates, true, "tarim", "latest-print", terms, new Map([["USD", 1.001]]));
  expect(book.dailyPnl).toBeCloseTo(moved.dailyPnl + 50 * 10 * 50, 6);
  expect(getSortValue({ id: "day_pnl", label: "DAY", width: 10, align: "right" }, es, financials.get("ES=F"),
    { ...context, futuresTerms: terms, futuresTermsVersion: 1 })).toBeCloseTo(50 * 10 * 50, 6);
});

// A dollar account at a margin broker: equity moved by the notional's translation, and not at all with USD/JPY.
test("an account's equity moves by the P&L of its currency pairs and CFDs, and by the value of its shares", () => {
  const held = (symbol: string, assetCategory: string, currency: string, shares: number, avgCost: number, exchange = "CCY") => createTestTicker(symbol, symbol, {
    exchange, assetCategory, currency, portfolios: ["fx"],
    positions: [{ portfolio: "fx", shares: Math.abs(shares), side: shares < 0 ? "short" : "long", avgCost, currency, broker: "demo" }],
  });
  const pairs = [held("USDJPY=X", "CASH", "JPY", -25_000, 150), held("EURGBP=X", "CASH", "GBP", 8_000, 0.86), held("UK100_GBP", "CFD", "GBP", 4, 8_200, "DEMO")];
  const share = held("VOD.L", "STK", "GBP", 1_000, 0.9, "LSE");
  const totals = (tickers: TickerRecord[], prices: Record<string, number>, rates: Record<string, number>, moves?: ReadonlyMap<string, number>) => calculatePortfolioSummaryTotals(
    tickers, new Map(tickers.map(({ metadata: { ticker, currency } }) => [ticker, createFinancials({ quote: {
      symbol: ticker, currency, price: prices[ticker]!, change: 0, changePercent: 0, previousClose: prices[ticker]!, lastUpdated: Date.now(),
    } })])), "USD", new Map([["USD", 1], ...Object.entries(rates)]), true, "fx", "latest-print", undefined, moves,
  );
  const before = { "USDJPY=X": 148, "EURGBP=X": 0.862, UK100_GBP: 8_240, "VOD.L": 1 }, beforeRates = { JPY: 1 / 148, GBP: 1.29 };
  const after = { "USDJPY=X": 151, "EURGBP=X": 0.862, UK100_GBP: 8_230, "VOD.L": 1 }, afterRates = { JPY: 1 / 151, GBP: 1.31 };
  const pnl = (prices: typeof before, rates: typeof beforeRates) => -25_000 * (prices["USDJPY=X"] - 150) * rates.JPY
    + (8_000 * (prices["EURGBP=X"] - 0.86) + 4 * (prices.UK100_GBP - 8_200)) * rates.GBP;

  const account = { accountId: "fx", name: "FX", currency: "USD", netLiquidation: 25_000 + pnl(before, beforeRates) };
  expect(resolvePortfolioNetLiquidation(totals(pairs, before, beforeRates), account)).toBeCloseTo(account.netLiquidation, 6);
  expect(resolvePortfolioNetLiquidation(totals(pairs, after, afterRates), account)).toBeCloseTo(25_000 + pnl(after, afterRates), 6);

  // A share is money held: the pound's move on it is the account's.
  const shares = { accountId: "shares", name: "Shares", currency: "USD", netLiquidation: 1_290 };
  resolvePortfolioNetLiquidation(totals([share], before, beforeRates), shares);
  expect(resolvePortfolioNetLiquidation(totals([share], after, afterRates), shares)).toBeCloseTo(1_310, 6);

  // The day's currency move is on the share's value too, and not on a notional.
  const pound = new Map([["GBP", 1.02], ["JPY", 0.98]]);
  expect(totals(pairs, before, beforeRates, pound).dailyPnl).toBeCloseTo(0, 8);
  expect(totals([share], before, beforeRates, pound).dailyPnl).toBeCloseTo(1_290 - 1_290 / 1.02, 6);
  // Typed in by hand, a pair can be the currency itself.
  const euros = held("EURGBP=X", "CASH", "GBP", 1_000, 0.86);
  euros.metadata.positions[0]!.broker = "manual";
  expect(totals([euros], before, beforeRates, pound).dailyPnl).toBeCloseTo(862 * 1.29 * (1 - 1 / 1.02), 6);
});

test("an account a broker lists as it was imported moves from the import's prices, not from the first quote on screen", () => {
  const syncedAt = Date.now();
  const imported = { accountId: "a", name: "A", currency: "USD", netLiquidation: 10_000, updatedAt: syncedAt - 1 };
  const portfolio = { id: "broker:demo:a", name: "A", currency: "USD", brokerId: "demo", brokerInstanceId: "demo-1", brokerAccountId: "a", lastSyncedAt: syncedAt };
  const instance = { id: "demo-1", brokerType: "demo", label: "Demo", config: {}, enabled: true };
  const listed = (account: typeof imported) => resolvePortfolioAccountState(portfolio,
    { config: { ...createDefaultConfig("/tmp/equity-basis"), portfolios: [portfolio], brokerInstances: [instance] }, brokerAccounts: { "demo-1": [imported] } },
    { status: { state: "connected", updatedAt: syncedAt }, accounts: [account] })!;
  const share = createTestTicker("ACME", "Acme", { exchange: "NYSE", currency: "USD", portfolios: [portfolio.id],
    positions: [{ portfolio: portfolio.id, broker: "demo", shares: 100, avgCost: 40, currency: "USD", markPrice: 52, marketValue: 5_200 }] });
  const equity = (state: ReturnType<typeof listed>, price: number) => resolvePortfolioNetLiquidation(calculatePortfolioSummaryTotals(
    [share], new Map([["ACME", createFinancials({ quote: { symbol: "ACME", currency: "USD", price, change: 0, changePercent: 0, previousClose: price, lastUpdated: Date.now() } })]]),
    "USD", new Map([["USD", 1]]), true, portfolio.id,
  ), state.account, (value) => value, state.snapshotBasis);

  // The app opens on a saved quote of 50 while the broker's equity is already priced at 52.
  const again = listed({ ...imported });
  expect([equity(again, 50), equity(again, 52), equity(again, 53)]).toEqual([9_800, 10_000, 10_100]);
  // Read after the import, it was priced at a moment no mark is from: the first quote then stands for it.
  const later = listed({ ...imported, updatedAt: syncedAt + 60_000 });
  expect([equity(later, 53), equity(later, 54)]).toEqual([10_000, 10_100]);
});

test("cost FX stays in lot units and only current conversions inherit the spot timestamp", async () => {
  const rate = 0.8547137087238649;
  const observed = Date.UTC(2026, 11, 17, 12, 32);
  const marks = [{ currency: "HKD", baseCurrency: "CNY", rate, asOf: observed, stale: true }];
  const ticker = createTestTicker("0700", "Tencent", {
    exchange: "HKEX", currency: "HKD", portfolios: ["main"], positions: [
      { portfolio: "main", broker: "manual", shares: 10, currency: "HKD", avgCost: 300 },
      { portfolio: "main", broker: "manual", shares: 2, currency: "USD", avgCost: 40,
        costFxRate: 7.1, costFxCurrency: "CNY", costFxSource: "manual" },
      { portfolio: "main", broker: "manual", shares: 3, currency: "HKD", avgCost: 290, dateAcquired: "2026-12-12",
        costFxRate: 0.85, costFxCurrency: "CNY", costFxSource: "close", costFxDate: "2026-12-11" },
      { portfolio: "main", broker: "manual", shares: 4, currency: "HKD" },
    ],
  });
  const value = (spot: number) => valuePortfolioPositions({
    tickers: [ticker], portfolioId: "main", currency: "CNY", baseCurrency: "CNY",
    quotes: new Map([["0700", createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "HKD", price: 342 })]]),
    toBase: async (v, c) => v * (c === "HKD" ? spot : 7.2),
  });
  const { positions } = await value(rate);
  const fields = positions.map((entry) => costFxColumns(entry, "CNY", marks));
  expect(fields[3]).toMatchObject({ costFxSource: "unavailable", costFxAppliedRateExact: null });
  expect(fields[0]).toMatchObject({
    costFxRate: null, costFxSource: "current", costFxAsOf: "2026-12-17T12:32:00.000Z", costFxStale: true,
    costFxAppliedRateExact: String(rate), costFxFromCurrency: "HKD", costFxToCurrency: "CNY",
  });
  expect(fields[1]).toMatchObject({ costFxSource: "manual", costFxDate: null, costFxFromCurrency: "USD", costFxAppliedRate: 7.1 });
  expect(fields[2]).toMatchObject({ costFxSource: "close", costFxDate: "2026-12-11", costFxAppliedRate: 0.85 });
  expect(fields[2]).not.toHaveProperty("costFxAsOf");
  expect(costBasisFxLabel(positions[2]!)).toContain("11 Dec 2026 close");
  expect(directFxFields(rate)).toEqual({ directRate: rate, directRateExact: String(rate) });
  const missing = await value(Number.NaN);
  expect(costFxColumns(missing.positions[0]!, "CNY", [])).toMatchObject({ costFxSource: "unavailable", costFxAppliedRate: null });
  expect(missing.positions[2]!.row.costBasis).toBe(739.5);
});

test("multi-currency CHF portfolio footer surfaces active FX rate and date, and cost-basis FX notes reflect actual close provenance and observation date", async () => {
  const asOf = Date.UTC(2026, 11, 4, 21, 59, 0);
  const now = Date.UTC(2026, 11, 6, 6, 0, 0);
  const segment = buildPortfolioFxFooterSegment({
    conversionCurrencies: ["CHF", "USD"],
    baseCurrency: "CHF",
    exchangeRates: new Map([["USD", 1], ["CHF", 1 / 0.85266]]),
    readEntry: (currency) => currency === "CHF"
      ? { data: 1 / 0.85266, asOf, fetchedAt: asOf, phase: "ready", staleAt: now + 60_000 } as QueryEntry<number>
      : undefined,
    now,
  });
  expect(segment?.id).toBe("fx-rates");
  expect(segment?.parts[0]?.text).toContain("FX USD/CHF 0.85266");
  expect(segment?.parts[0]?.text).toContain("Fri 4 Dec");
  expect(segment?.variants?.[0]?.[0]?.text).toContain("FX USD/CHF 0.85266");

  // Single-currency book emits no FX footer segment.
  expect(buildPortfolioFxFooterSegment({
    conversionCurrencies: ["CHF"],
    baseCurrency: "CHF",
    exchangeRates: new Map([["CHF", 1 / 0.85266]]),
    readEntry: () => undefined,
    now,
  })).toBeNull();

  // Value a weekend-dated lot (uses Friday 12 Jun close), a weekday-dated lot (15 Jun close),
  // an explicit --cost-fx dated lot (must NOT claim "close"), and a same-currency CHF lot.
  const mlys = createTestTicker("MLYS", "Mineralys", {
    exchange: "NASDAQ",
    currency: "USD",
    positions: [{ portfolio: "chf", shares: 20_000, avgCost: 18.5, currency: "USD", broker: "manual", dateAcquired: "2026-06-15" }],
  });
  const xbi = createTestTicker("XBI", "SPDR Biotech", {
    exchange: "ARCA",
    currency: "USD",
    positions: [{ portfolio: "chf", shares: 3_000, avgCost: 140, currency: "USD", broker: "manual", dateAcquired: "2026-06-14" }],
  });
  const cogt = createTestTicker("COGT", "Cogent", {
    exchange: "NASDAQ",
    currency: "USD",
    positions: [{ portfolio: "chf", shares: 5_000, avgCost: 12, currency: "USD", broker: "manual", dateAcquired: "2026-06-15", costFxRate: 0.8, costFxCurrency: "CHF" }],
  });
  const rop = createTestTicker("ROP", "Roche", {
    exchange: "SWX",
    currency: "CHF",
    positions: [{ portfolio: "chf", shares: 1_000, avgCost: 350, currency: "CHF", broker: "manual", dateAcquired: "2026-06-15" }],
  });
  const valuation = await valuePortfolioPositions({
    tickers: [mlys, xbi, cogt, rop],
    quotes: new Map([
      ["MLYS", createTestQuote({ symbol: "MLYS", price: 22, currency: "USD" })],
      ["XBI", createTestQuote({ symbol: "XBI", price: 150, currency: "USD" })],
      ["COGT", createTestQuote({ symbol: "COGT", price: 14, currency: "USD" })],
      ["ROP", createTestQuote({ symbol: "ROP", price: 360, currency: "CHF" })],
    ]),
    portfolioId: "chf",
    currency: "CHF",
    baseCurrency: "CHF",
    toBase: async (value, from) => from === "CHF" ? value : value * 0.85266,
    purchaseDateFx: new Map([
      ["USD|2026-06-15", { rate: 0.79474, date: "2026-06-15" }],
      // Sunday 2026-06-14 resolves to Friday 2026-06-12's close.
      ["USD|2026-06-14", { rate: 0.7912, date: "2026-06-12" }],
    ]),
  });
  const bySymbol = new Map(valuation.positions.map((entry) => [entry.ticker.metadata.ticker, entry]));
  const cost = 370_000 * 0.79474 + 420_000 * 0.7912 + 60_000 * 0.8 + 350_000;
  const market = (440_000 + 450_000 + 70_000) * 0.85266 + 360_000;
  expect(valuation.exposure.net).toBeCloseTo(market, 6);
  expect(valuation.totalPnl).toBeCloseTo(market - cost, 6);
  expect(bySymbol.get("COGT")!.row).toMatchObject({ shares: 5000, avgCost: 12, positionCurrency: "USD", costBasis: 48000 });
  expect(costBasisFxLabel(bySymbol.get("MLYS")!)).toBe("USD/CHF 0.79474 · 15 Jun 2026 close");
  expect(costBasisFxLabel(bySymbol.get("XBI")!)).toBe("USD/CHF 0.7912 · 12 Jun 2026 close");
  expect(costBasisFxLabel(bySymbol.get("COGT")!)).toBe("USD/CHF 0.8 (recorded)");
  expect(costBasisFxLabel(bySymbol.get("ROP")!)).toBeNull();
  expect(costFxColumns(bySymbol.get("XBI")!, "CHF", [])).toMatchObject({
    costFxSource: "close", costFxDate: "2026-06-12", costFxFromCurrency: "USD", costFxToCurrency: "CHF",
    costFxAppliedRate: 0.7912, costFxAppliedRateExact: "0.7912",
  });
  expect(costFxColumns(bySymbol.get("COGT")!, "CHF", [])).toMatchObject({ costFxSource: "saved", costFxDate: null });
  expect(costFxColumns(bySymbol.get("ROP")!, "CHF", [])).toEqual({});
  expect(costBasisFxNotes(valuation, (symbols) => [...symbols].join(", "))).toEqual([
    "Cost-basis FX: USD/CHF 0.79474 · 15 Jun 2026 close (MLYS)",
    "Cost-basis FX: USD/CHF 0.7912 · 12 Jun 2026 close (XBI)",
    "Cost-basis FX: USD/CHF 0.8 (recorded) (COGT)",
  ]);
});

test("allocationSummaryRows populates TOTAL row matching each column's basis (signed cost and period P&L)", () => {
  const baseAllocation = {
    rows: [],
    cash: null,
    total: 12_500,
    weightBasis: "total" as const,
    targetSum: 100,
  };
  const longOnlyTotals = {
    hasPositions: true,
    totalCostBasis: 10_000,
    signedCostBasis: 10_000,
    totalMktValue: 12_500,
    netMktValue: 12_500,
    dailyPnl: 250,
    unrealizedPnl: 2_500,
    unrealizedPnlPct: 25,
  };
  const rows = allocationSummaryRows(baseAllocation, { currency: "USD", totals: longOnlyTotals });
  const total = rows.find((row) => row.id === "total")!;
  expect(total.cells.ticker?.text).toBe("TOTAL");
  expect(total.cells.cost_basis).toMatchObject({ text: "10k", value: 10_000 });
  expect(total.cells.mkt_value).toMatchObject({ text: "12.5k", value: 12_500 });
  expect(total.cells.day_pnl).toMatchObject({ text: "+250.00", value: 250 });
  expect(total.cells.pnl).toMatchObject({ text: "+2.5k", value: 2_500 });
  expect(total.cells.pnl_pct).toMatchObject({ text: "+25.00%", value: 25 });
  expect(total.cells.weight).toMatchObject({ text: "100.0%", value: 100 });

  // Signed COST BASIS on a dollar-neutral book ($100 long + $100 short): prints 0, not gross 200.
  const longTicker = createTestTicker("AAA", "Long Corp", {
    portfolios: ["ls"],
    positions: [{ portfolio: "ls", shares: 10, avgCost: 10, currency: "USD", broker: "manual" }],
  });
  const shortTicker = createTestTicker("BBB", "Short Corp", {
    portfolios: ["ls"],
    positions: [{ portfolio: "ls", shares: -10, avgCost: 10, currency: "USD", broker: "manual" }],
  });
  const lsFinancials = new Map([
    ["AAA", createFinancials({ quote: { symbol: "AAA", price: 11, currency: "USD", change: 1, changePercent: 10, previousClose: 10 } })],
    ["BBB", createFinancials({ quote: { symbol: "BBB", price: 9, currency: "USD", change: -1, changePercent: -10, previousClose: 10 } })],
  ]);
  const lsTotals = calculatePortfolioSummaryTotals([longTicker, shortTicker], lsFinancials, "USD", new Map(), true, "ls");
  expect(lsTotals.totalCostBasis).toBe(200);
  expect(lsTotals.signedCostBasis).toBe(0);
  const lsRows = allocationSummaryRows(
    { rows: [], cash: null, total: null, weightBasis: "gross", targetSum: null },
    { currency: "USD", totals: lsTotals },
  );
  const lsTotal = lsRows.find((row) => row.id === "total")!;
  expect(lsTotal.cells.cost_basis).toMatchObject({ text: "0", value: 0 });
  expect(lsTotal.cells.mkt_value).toMatchObject({ text: "20.00", value: 20 });
  expect(lsTotal.cells.pnl).toMatchObject({ text: "+20.00", value: 20 });
  expect(lsTotal.cells.pnl_pct).toMatchObject({ text: "+10.00%", value: 10 });

  // When P&L From is active, pnl and pnl_pct (CONTRIB) show the period totals rather than since-cost P&L,
  // and stay blank while period closes are unavailable or loading.
  const periodLoaded = allocationSummaryRows(baseAllocation, {
    currency: "USD",
    totals: longOnlyTotals,
    period: { total: 350, contribution: 3.5 },
  }).find((row) => row.id === "total")!;
  expect(periodLoaded.cells.pnl).toMatchObject({ text: "+350.00", value: 350 });
  expect(periodLoaded.cells.pnl_pct).toMatchObject({ text: "+3.50%", value: 3.5 });
  expect(periodLoaded.cells.cost_basis).toMatchObject({ text: "10k", value: 10_000 });

  const periodPending = allocationSummaryRows(baseAllocation, {
    currency: "USD",
    totals: longOnlyTotals,
    period: { total: null, contribution: null },
  }).find((row) => row.id === "total")!;
  expect(periodPending.cells.pnl).toBeUndefined();
  expect(periodPending.cells.pnl_pct).toBeUndefined();
});

test("minor-unit costs (GBp, ZAc, ILA) keep their unit in PF, onboarding setup, import preview, and trade ticket", () => {
  const avgCostColumn: ColumnConfig = { id: "avg_cost", label: "AVG COST", width: 10, align: "right", format: "currency" };
  const cases = [
    { symbol: "VOD:LSE", exchange: "LSE", costCcy: "GBp", quoteCcy: "GBP", expectedCell: "75.50p", expectedMajor: "GBP" },
    { symbol: "NPN:JSE", exchange: "JSE", costCcy: "ZAc", quoteCcy: "ZAR", expectedCell: "75.50c", expectedMajor: "ZAR" },
    { symbol: "TEVA:TASE", exchange: "TASE", costCcy: "ILA", quoteCcy: "ILS", expectedCell: "ILA75.50", expectedMajor: "ILS" },
  ] as const;

  for (const item of cases) {
    const ticker = createTestTicker(item.symbol, item.symbol, {
      exchange: item.exchange,
      currency: item.quoteCcy,
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 10_000, avgCost: 75.5, currency: item.costCcy, broker: "manual" }],
    });
    const financials = createFinancials({
      quote: { symbol: item.symbol, price: 1.0845, currency: item.quoteCcy, change: 0.02, changePercent: 2.1, previousClose: 1.0645 },
    });
    expect(getColumnValue(avgCostColumn, ticker, financials, defaultColumnContext).text).toBe(item.expectedCell);

    // Onboarding setup before a quote arrives: value divides by 100 into major currency (10,000 * 75.5 / 100 = 7,550).
    const rows = listOnboardingPositions([ticker], "main", () => undefined);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      currency: item.expectedMajor,
      costCurrency: item.costCcy,
      avgCost: 75.5,
      value: 7_550,
    });

    // Positions import preview and broker ticket preserve the minor unit instead of formatting as major currency.
    expect(positionsImportCost({
      ticker,
      shares: 10_000,
      avgCost: 75.5,
      currency: item.costCcy,
      keptCost: false,
      heldShares: null,
      heldLots: 0,
      heldAvgCost: null,
      heldDate: null,
      dateAcquired: null,
    } as Parameters<typeof positionsImportCost>[0])).toBe(item.expectedCell);
    expect(ticketMoney(75.5, item.costCcy)).toBe(item.expectedCell);
  }

  // Broker ticket: GBp contract (10,000 sh @ 75.5 GBp) with a 7,550 GBP broker preview.
  // Edit estimate, confirmation, and receipt must all agree on £7,550.00 with no double division.
  const gbpDraft = {
    action: "BUY" as const,
    orderType: "LMT" as const,
    quantity: 10_000,
    limitPrice: 75.5,
    contract: { brokerId: "sim", symbol: "VOD", exchange: "LSE", secType: "STK" as const, currency: "GBp" },
  };
  const gbpPreview = {
    currency: "GBP",
    estimatedCost: 7_550,
    fees: 5,
    commission: 1,
    commissionCurrency: "GBP",
  };
  expect(ticketPreviewCurrency(gbpPreview, "GBp")).toBe("GBP");
  expect(ticketPreviewCurrency({ estimatedCost: 7_550 }, "GBp")).toBe("GBP");
  expect(ticketPreviewCurrency({ currency: "GBp", estimatedCost: 755_000 }, "GBp")).toBe("GBp");
  const editTotal = ticketOrderTotal({ draft: gbpDraft, phase: "editing" }, "GBp");
  const reviewTotal = ticketOrderTotal({ draft: gbpDraft, preview: gbpPreview, phase: "review" }, "GBp");
  const receiptTotal = ticketOrderTotal({ draft: gbpDraft, preview: gbpPreview, phase: "result" }, "GBp");
  expect(editTotal).toEqual({ amount: 7_550, currency: "GBP", formatted: "£7,550.00" });
  expect(reviewTotal).toEqual({ amount: 7_550, currency: "GBP", formatted: "£7,550.00" });
  expect(receiptTotal).toEqual({ amount: 7_550, currency: "GBP", formatted: "£7,550.00" });
  // Explicit GBp preview unit is honored as stated without dividing.
  expect(ticketOrderTotal({ draft: gbpDraft, preview: { currency: "GBp", estimatedCost: 755_000 }, phase: "review" }, "GBp")).toEqual({
    amount: 755_000,
    currency: "GBp",
    formatted: "755,000.00p",
  });
});

test("narrow books retain cash and totals, then the price timestamp", () => {
  const columns = ["ticker", "price", "currency", "change_pct", "as_of", "shares", "avg_cost", "mkt_value", "day_pnl", "pnl", "pnl_pct"]
    .map((id): ColumnConfig => ({ id, label: id, width: id === "as_of" ? 16 : 10, align: "right" }));
  const shown = (width: number) => fitPortfolioColumns(columns, width).map(({ id }) => id);
  for (const width of [44, 50, 70]) expect(shown(width)).toEqual(expect.arrayContaining(["ticker", "mkt_value", "pnl"]));
  expect(shown(70)).toContain("as_of");
});

test("extended print and regular close rows use the same day basis as their totals", async () => {
  const ticker = createTicker({ positions: [{ portfolio: "main", shares: 10, avgCost: 150, broker: "manual" }] });
  const quote = createTestQuote({ price: 158.78, change: -10.11, changePercent: -5.9862,
    previousClose: 168.89, previousCloseDate: "2026-11-10", regularClose: 173.73, regularCloseSessionDate: "2026-11-11",
    changeSessionDate: "2026-11-11", marketState: "POSTPOST", listingExchangeName: "NASDAQ", lastUpdated: Date.parse("2026-11-12T00:59:59Z") });
  for (const basis of ["latest-print", "regular-close"] as const) {
    const valuation = await valuePortfolioPositions({ tickers: [ticker], quotes: new Map([["AAPL", quote]]), portfolioId: "main",
      currency: "USD", baseCurrency: "USD", basis, toBase: async (value) => value });
    expect(valuation.positions[0]?.row.dayChangePercent).toBeCloseTo(basis === "latest-print" ? -5.986 : 2.866, 2);
  }
});

test("heatmap sectors use market capitalization independently of tile area", () => {
  const assets = [90, 10].map((size, index) => ({ symbol: String(index), sector: "Tech", industry: "Software",
    size, weight: 100 - size, hasChange: true, changePercent: index ? -5 : 1 }));
  expect(sizeWeightedMove(assets)).toBeCloseTo(0.4);
  expect(summarizeHeatmapGroups(assets, "sector").groups[0]?.move).toBeCloseTo(0.4);
});

test("portfolio percentages accept decimal commas and small contributions round to unsigned zero", () => {
  expect(parseWithholding("27,5%")).toBe(27.5);
  expect(formatPercentRaw(-0.004)).toBe("0.00%");
  expect(formatPercentRaw(-0.006)).toBe("-0.01%");
});

test("watchlists keep quote activity and Avg Day without a currency", () => {
  const ticker = { metadata: hydrateTickerMetadata({ ticker: "ABC", watchlists: ["list"] }) };
  const ctx = { ...defaultColumnContext, activeTab: undefined };
  const financials = createFinancials({ quote: { symbol: "ABC", currency: "", volume: 420, marketState: "REGULAR" } });
  const col = (id: string): ColumnConfig => ({ id, label: id, width: 16, align: "right" });
  const sort = (id: string) => getSortValue(col(id), ticker, financials, ctx);
  expect(sort("currency")).toBeNull();
  expect(sort("volume")).toBe(420);
  expect(sort("dollar_volume")).toBeNull();
  expect(getColumnValue(col("volume"), ticker, financials, ctx).text).toContain("420");
  expect(sort("change_pct")).toBeCloseTo(4.35);
  expect(getColumnValue(col("change_pct"), ticker, financials, ctx).text).toBe("+4.35%");
  expect(sort("as_of")).toBe(1_700_000_000_000);
  expect(getRowAsOfIso(ticker, financials, ctx)).toBe(new Date(1_700_000_000_000).toISOString());
  const bySymbol = new Map([["ABC", financials]]);
  const tiles = buildPortfolioHeatmapAssets({ tickers: [ticker], financials: bySymbol, collectionId: "list",
    kind: "watchlist", currency: "USD", exchangeRates: new Map(), sizeBy: "day-move" });
  expect(tiles.assets[0]).toMatchObject({ currency: "", volume: 420, changePercent: 4.35 });
  const totals = calculatePortfolioSummaryTotals([ticker], bySymbol, "USD", new Map(), false, "list");
  expect(totals).toMatchObject({ watchlistCount: 1, avgWatchlistChange: 4.35 });
});

test("US portfolio exports preserve provider names, separate lots and original dollar totals", async () => {
  const portfolio = { id: "main", name: "Main", currency: "USD" };
  const config = { ...createDefaultConfig("/unused-book"), portfolios: [portfolio] };
  const ticker = createTestTicker("AAPL", "Old Name", {
    portfolios: ["main"], custom: { collectionDisplayName: { key: "AAPL:NASDAQ", name: "Core" } },
    positions: [2, 3].map((shares) => ({ portfolio: "main", shares, avgCost: 100, currency: "USD", broker: "manual" })),
  });
  const result = await collectionHoldingsHeadless.load({ rawArgument: "main", argument: "main", symbols: [], options: {} }, {
    config, signal: new AbortController().signal, apiClient: {} as HeadlessPaneContext["apiClient"],
    resolvePortfolio: async () => ({ portfolio, tickers: [ticker] }),
    marketData: createTestDataProvider({ getQuote: async () => createTestQuote({ symbol: "AAPL", name: "Apple", price: 150 }) }),
  });
  expect(result.metadata?.totals).toMatchObject({ costBasis: 500, marketValue: 750, unrealizedPnl: 250, total: 750 });
  expect(result.rows).toHaveLength(2);
  for (const row of result.rows) {
    expect(row).toMatchObject({ symbol: "AAPL", name: "Apple", avgCost: 100, positionCurrency: "USD", priceCurrency: "USD" });
    expect(row).not.toHaveProperty("costFxRate");
  }
});

test("a watchlist report cut short by its limit still quotes every listing of the ratios it shows, each once", async () => {
  const leg = (symbol: string) => ({ symbol, exchange: "ARCA" });
  const watchlist = { id: "macro", name: "Macro", order: ["SPY", "RSP:ARCA/SPY:ARCA", "RSP", "IWM:ARCA/HYG:ARCA"], formulas: {
    "RSP:ARCA/SPY:ARCA": { expression: "RSP/SPY", legs: [leg("RSP"), leg("SPY")] },
    "IWM:ARCA/HYG:ARCA": { expression: "IWM/HYG", legs: [leg("IWM"), leg("HYG")] },
  } };
  const tickers = ["RSP", "SPY"].map((symbol) => createTestTicker(symbol, symbol, { exchange: "ARCA", watchlists: ["macro"] }));
  const quoted: string[] = [];
  const result = await collectionHoldingsHeadless.load({ rawArgument: "macro", argument: "macro", symbols: [], options: { limit: 2 } }, {
    config: { ...createDefaultConfig("/unused-list"), watchlists: [watchlist] }, signal: new AbortController().signal, apiClient: {} as HeadlessPaneContext["apiClient"],
    resolveWatchlist: async () => tickers,
    marketData: createTestDataProvider({ getQuote: async (symbol) => {
      quoted.push(symbol);
      return createTestQuote({ symbol, price: symbol === "SPY" ? 800 : 200, exchangeName: "ARCA", listingExchangeName: "ARCA" });
    } }),
  });
  expect(result.rows.map(({ symbol, price }) => [symbol, price])).toEqual([["SPY", 800], ["RSP/SPY", 0.25]]);
  expect(quoted.sort()).toEqual(["RSP", "SPY"]);
});

test("headless net and gross values add fractional longs and shorts in holding order", async () => {
  const portfolio = { id: "main", name: "Main", currency: "USD" };
  const config = { ...createDefaultConfig("/unused-book"), portfolios: [portfolio] };
  // Grouping the longs first changes the net for 0.005 and the gross for 0.004.
  for (const fraction of [0.005, 0.004]) {
    const tickers = ["AAA", "BBB", "CCC"].map((symbol) => createTestTicker(symbol, symbol, {
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: symbol === "BBB" ? -1 : 1, broker: "manual", avgCost: 1, currency: "USD" }],
    }));
    const result = await collectionHoldingsHeadless.load({ rawArgument: "main", argument: "main", symbols: [], options: {} }, {
      config, signal: new AbortController().signal, apiClient: {} as HeadlessPaneContext["apiClient"],
      resolvePortfolio: async () => ({ portfolio, tickers }),
      marketData: createTestDataProvider({ getQuote: async (symbol) => createTestQuote({ symbol, price: symbol === "CCC" ? fraction : 100 }) }),
    });
    expect(result.metadata?.totals).toMatchObject({ marketValue: fraction, grossMarketValue: 200 + fraction, total: fraction });
  }
});

test("routing exchanges leave the listing to the suffix or the portfolio's contract", () => {
  const position = { portfolio: "main", broker: "manual", shares: 1 };
  const routed = (symbol: string, currency: string) => createTestTicker(symbol, symbol, {
    exchange: "SMART", currency, positions: [position],
  });
  const value = (ticker: TickerRecord, symbol: string, currency: string, exchangeName = "SMART") => {
    const quote = createTestQuote({ symbol, exchangeName, currency, price: 42 });
    return calculatePortfolioSummaryTotals([ticker], new Map([[ticker.metadata.ticker, createTestFinancials({ quote })]]),
      currency, new Map(), true, "main").totalMktValue;
  };
  const hkd = routed("0700", "HKD");
  expect(value(hkd, "80700.HK", "CNY")).toBeNaN();
  expect(value(hkd, "80700", "HKD")).toBeNaN();
  expect(value(hkd, "00700.HK", "HKD")).toBe(42);
  const bare = routed("80700", "CNY");
  expect(value(bare, "0700.HK", "HKD", "HKEX")).toBeNaN();
  expect(value(bare, "0700", "CNY")).toBeNaN();
  expect(value(bare, "80700", "HKD")).toBeNaN();
  expect(value(bare, "80700", "CNY")).toBe(42);
  const rmb = routed("80700.HK", "CNY");
  expect(value(rmb, "0700.HK", "HKD", "HKEX")).toBeNaN();
  expect(value(rmb, "80700.HK", "HKD")).toBeNaN();
  expect(value(rmb, "80700.HK", "CNY")).toBe(42);
  const broker = createTestTicker("700", "Tencent", {
    exchange: "SMART", currency: "HKD",
    positions: [{ ...position, broker: "ibkr", brokerContractId: 2 }],
    broker_contracts: [
      { brokerId: "ibkr", symbol: "700", exchange: "SMART", primaryExchange: "NYSE", conId: 1 },
      { brokerId: "ibkr", symbol: "700", exchange: "SMART", primaryExchange: "SEHK", conId: 2 },
    ],
  });
  expect(value(broker, "80700.HK", "CNY")).toBeNaN();
  expect(value(broker, "700", "HKD", "NYSE")).toBeNaN();
  expect(value(broker, "00700.HK", "HKD")).toBe(42);
  expect(value(broker, "0700", "HKD")).toBe(42);
  expect(value(broker, "80700", "HKD")).toBeNaN();
  expect(value(routed("0700:HKEX", "HKD"), "0700.HK", "HKD")).toBe(42);
  expect(value(routed("00700.HK", "HKD"), "700", "HKD", "SEHK")).toBe(42);
  expect(value(routed("600519.SS", "CNY"), "600519:SSE", "CNY")).toBe(42);
  expect(value(routed("000001.SZ", "CNY"), "000001.SS", "CNY")).toBeNaN();
});

test("Hong Kong and mainland venue aliases agree on either side of a portfolio quote", () => {
  for (const { symbol, currency, venue, aliases } of [
    { symbol: "600519.SS", currency: "CNY", venue: "SSE", aliases: ["SHG", "SS", "SH", "XSHG", "SHH", "SHA"] },
    { symbol: "000001.SZ", currency: "CNY", venue: "SZSE", aliases: ["SHE", "SZ", "XSHE", "SHZ"] },
    { symbol: "0700.HK", currency: "HKD", venue: "HKEX", aliases: ["HKG", "SEHK", "HK", "XHKG"] },
  ]) {
    const holding = (exchange: string) => createTestTicker(symbol, symbol, { exchange, currency });
    const quote = createTestQuote({ symbol, currency, exchangeName: venue });
    for (const alias of aliases) {
      expect(portfolioQuote(holding(alias), quote), alias).toBe(quote);
      const reported = { ...quote, exchangeName: alias, listingExchangeName: alias, tradingExchangeName: alias };
      expect(portfolioQuote(holding(venue), reported), alias).toBe(reported);
      const bare = createTestTicker(symbol.split(".")[0]!, symbol, { exchange: alias, currency });
      expect(portfolioQuote(bare, quote), alias).toBe(quote);
      expect(portfolioQuote(bare, { ...quote, symbol: "999999" }), alias).toBeUndefined();
    }
  }
});

test("a matching listing cannot override a conflicting pricing venue", () => {
  const ticker = createTestTicker("000001.SZ", "Ping An Bank", { exchange: "SMART", currency: "CNY" });
  const quote = createTestQuote({ symbol: "000001", currency: "CNY", listingExchangeName: "SZSE", exchangeName: "SMART" });
  expect(portfolioQuote(ticker, { ...quote, tradingExchangeName: "SSE" }, "main")).toBeUndefined();
  expect(portfolioQuote(ticker, { ...quote, tradingExchangeName: "SHG" }, "main")).toBeUndefined();
  expect(portfolioQuote(ticker, { ...quote, tradingExchangeName: "XSHE" }, "main")).toBeDefined();
  expect(portfolioQuote(ticker, { ...quote, exchangeName: "SSE" }, "main")).toBeUndefined();
});

test("a missing listing currency does not turn a legacy holding into a USD position", async () => {
  const ticker = { metadata: hydrateTickerMetadata({
    ticker: "0700", exchange: "HKEX", portfolios: ["main"],
    positions: [{ portfolio: "main", broker: "manual", shares: 7, avg_cost: 301 }],
  }) };
  const quote = createTestQuote({ symbol: "0700:HKEX", currency: "", price: 342 });
  const quotes = new Map([["0700", quote]]);
  const valuation = await valuePortfolioPositions({
    tickers: [ticker], quotes, portfolioId: "main", currency: "CNY", baseCurrency: "USD",
    toBase: async () => { throw new Error("No conversion without a currency"); },
  });
  expect(valuation.positions[0]?.row).toMatchObject({
    quoteCurrency: null, positionCurrency: null, costBasis: null, marketValue: null, unrealizedPnl: null,
  });
  expect([...valuation.unavailableCost]).toEqual(["0700"]);
  expect([...valuation.unavailableMarketValue]).toEqual(["0700"]);
  const financials = new Map([["0700", createTestFinancials({ quote })]]);
  const totals = calculatePortfolioSummaryTotals([ticker], financials, "CNY", new Map([["CNY", 0.14]]), true, "main");
  expect(totals.netMktValue).toBeNaN();
  expect(totals.unavailableSymbols).toEqual(["0700"]);
  expect(totals.unavailableCostSymbols).toEqual(["0700"]);

  // An identified HKD quote restores a legacy lot without a saved currency.
  const restored = await valuePortfolioPositions({
    tickers: [ticker], quotes: new Map([["0700", { ...quote, currency: "HKD" }]]),
    portfolioId: "main", currency: "HKD", baseCurrency: "USD", toBase: async (value) => value,
  });
  expect(restored.positions[0]?.row).toMatchObject({ costBasis: 2107, marketValue: 2394, unrealizedPnl: 287 });
});

test("the HKD sibling cannot price an RMB holding, and cost survives an unavailable quote", async () => {
  const ticker = createTestTicker("80700", "Tencent", {
    exchange: "HKEX", currency: "CNY", portfolios: ["main"],
    positions: [{ portfolio: "main", broker: "manual", shares: 8, avgCost: 265, currency: "CNY" }],
  });
  const context = { ...defaultColumnContext, baseCurrency: "CNY", exchangeRates: new Map([["HKD", 0.126], ["CNY", 0.14]]) };
  const column = (id: string): ColumnConfig => ({ id, label: id, width: 12, align: "right" });
  const valid = createTestQuote({ symbol: "80700.HK", exchangeName: "HKEX", currency: "CNY", price: 293.8 });
  const price = (quote: Quote) => getSortValue(column("mkt_value"), ticker, createTestFinancials({ quote }), context);
  expect(price(valid)).toBeCloseTo(2350.4);
  expect(price({ ...valid, symbol: "80700:XHKG", currency: "" })).toBeCloseTo(2350.4);
  expect(getSortValue(column("pnl"), ticker, createTestFinancials({ quote: valid }), context)).toBeCloseTo(230.4);
  for (const patch of [{ symbol: "0700", currency: "HKD" }, { symbol: "0700" }, { currency: "HKD" },
    { symbol: "80700:NYSE" }, { exchangeName: "NYSE" }]) {
    const quote = { ...valid, ...patch };
    const financials = createTestFinancials({ quote });
    expect(price(quote)).toBeNull();
    expect(getSortValue(column("cost_basis"), ticker, financials, context)).toBe(2120);
    expect(getSortValue(column("pnl"), ticker, financials, context)).toBeNull();
    const totals = calculatePortfolioSummaryTotals([ticker], new Map([["80700", financials]]), "CNY", context.exchangeRates, true, "main");
    expect(totals.unavailableSymbols).toEqual(["80700"]);
    expect(totals.signedCostBasis).toBe(2120);
    const valuation = await valuePortfolioPositions({
      tickers: [ticker], quotes: new Map([["80700", quote]]), portfolioId: "main", currency: "CNY", baseCurrency: "USD",
      toBase: async (value) => value,
    });
    expect(valuation.positions[0]?.row).toMatchObject({ marketValue: null, costBasis: 2120, unrealizedPnl: null, dayChange: null });
  }
});

test("a missing spot rate leaves separately recorded acquisition FX usable", async () => {
  const ticker = createTestTicker("3988", "BOC", {
    exchange: "HKEX", currency: "HKD", portfolios: ["main"],
    positions: [
      { portfolio: "main", broker: "manual", shares: 100, avgCost: 4, currency: "HKD", costFxRate: 0.85, costFxCurrency: "CNY" },
      { portfolio: "main", broker: "manual", shares: 10, avgCost: 4, currency: "HKD" },
    ],
  });
  const quote = createTestQuote({ symbol: "03988.HK", exchangeName: "HKEX", currency: "HKD", price: 6 });
  const valuation = await valuePortfolioPositions({
    tickers: [ticker], quotes: new Map([["3988", quote]]), portfolioId: "main", currency: "CNY", baseCurrency: "USD",
    toBase: async () => Number.NaN,
  });
  expect(valuation.positions.map(({ row }) => row.costBasis)).toEqual([340, null]);
  expect(valuation.positions.map(({ row }) => row.marketValue)).toEqual([null, null]);
  expect([...valuation.unavailableCost]).toEqual(["3988"]);
  expect(valuation.positions[0]?.row.quotePrice).toBe(6);
});

test("legacy HK stock marks must agree with the published counter independently of lot currency", () => {
  const day = Date.parse(counterPairs.asOf + "T00:00:00+08:00");
  const ticker = createTestTicker("80700.HK", "Custom", {
    currency: "", exchange: "SMART", assetCategory: "STK",
    positions: [{ portfolio: "fx", broker: "manual", shares: 8, avgCost: 35, currency: "USD", costFxRate: 7.013 }],
  });
  const quote = createTestQuote({ symbol: "80700", exchangeName: "SEHK", currency: "CNY" });
  const before = structuredClone(ticker.metadata);
  try {
    setSystemTime(new Date(day));
    const legacy = { metadata: hydrateTickerMetadata({ ticker: "80700", exchange: "HKEX", positions: before.positions }) };
    expect(portfolioQuote(legacy, { ...quote, currency: "HKD" })).toBeUndefined();
    expect(portfolioQuote(legacy, quote)).toBe(quote);
    expect(portfolioQuote(ticker, quote)).toBe(quote);
    for (const patch of [{ currency: "HKD" }, { currency: "" }, { instrumentType: "ETF" }, { symbol: "0700" }]) {
      expect(portfolioQuote(ticker, { ...quote, ...patch })).toBeUndefined();
    }
    expect(ticker.metadata).toEqual(before);
    const hkd = createTestTicker("700:XHKG", "Custom", { exchange: "SEHK", currency: "", assetCategory: "EQUITY" });
    const sibling = { ...quote, symbol: "00700.HK" };
    expect(portfolioQuote(hkd, sibling)).toBeUndefined();
    expect(portfolioQuote(hkd, { ...sibling, currency: "HKD" })).toBeDefined();
    const contract = { brokerId: "ibkr", symbol: "80700", primaryExchange: "SEHK", exchange: "SMART", secType: "STK" };
    for (const patch of [{ symbol: "700" }, { localSymbol: "0700" }, { primaryExchange: "NYSE" }, { secType: "OPT" },
      { currency: "HKD" }, { symbol: "80700:NYSE" }]) {
      ticker.metadata.broker_contracts = [{ ...contract, ...patch }];
      expect(portfolioQuote(ticker, { ...quote, currency: patch.currency ?? "CNY" })).toBeUndefined();
    }
    ticker.metadata.broker_contracts = [{ ...contract, currency: "CNY" }];
    ticker.metadata.currency = "HKD";
    expect(portfolioQuote(ticker, quote)).toBeUndefined();
    ticker.metadata.currency = "";
    ticker.metadata.broker_contracts = [contract];
    expect(portfolioQuote(ticker, quote)).toBe(quote);
    ticker.metadata.isin = "XX0000000000";
    expect(portfolioQuote(ticker, quote)).toBeUndefined();
    delete ticker.metadata.isin;
    setSystemTime(new Date(day + 90 * 86400000 - 1));
    expect(portfolioQuote(ticker, quote)).toBe(quote);
    expect(portfolioQuote(ticker, { ...quote, currency: "HKD" })).toBeUndefined();
    for (const now of [day - 1, day + 90 * 86400000]) {
      setSystemTime(new Date(now));
      ticker.metadata.currency = "";
      expect(portfolioQuote(ticker, quote)).toBe(quote);
      ticker.metadata.currency = "CNY";
      expect(portfolioQuote(ticker, quote)).toBe(quote);
      expect(portfolioQuote(ticker, { ...quote, currency: "HKD" })).toBeUndefined();
    }
  } finally {
    setSystemTime();
  }
});

test("a legacy HK stock without saved currency still values outside the counter directory window", async () => {
  const day = Date.parse(counterPairs.asOf + "T00:00:00+08:00");
  const ticker = createTestTicker("0700", "Tencent", {
    exchange: "HKEX", assetCategory: "STK", currency: "", portfolios: ["main"],
    positions: [{ portfolio: "main", broker: "manual", shares: 7, avgCost: 301 }],
  });
  const quote = createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "HKD", price: 342 });
  try {
    for (const now of [day - 1, day + 90 * 86400000]) {
      setSystemTime(new Date(now));
      const valuation = await valuePortfolioPositions({
        tickers: [ticker], quotes: new Map([["0700", quote]]), portfolioId: "main",
        currency: "HKD", baseCurrency: "HKD", toBase: async (value) => value,
      });
      expect(valuation.positions[0]?.row).toMatchObject({ marketValue: 2394, costBasis: 2107, unrealizedPnl: 287 });
      expect(portfolioQuote(ticker, { ...quote, symbol: "80700" })).toBeUndefined();
    }
  } finally {
    setSystemTime();
  }
});

test("a paired code alone does not establish an HK stock", () => {
  for (const exchange of ["NYSE", "SMART"]) {
    const ticker = createTestTicker("80700", "Other", { exchange, currency: "", assetCategory: "STK" });
    const quote = createTestQuote({ symbol: "80700", exchangeName: exchange, currency: "USD" });
    expect(portfolioQuote(ticker, quote)).toBe(quote);
  }
});

test("summary P&L colours follow the displayed amount precision", () => {
  const totals = {
    totalMktValue: 0,
    dailyPnl: 0.004,
    dailyPnlPct: 0.004,
    totalCostBasis: 100,
    hasPositions: true,
    unrealizedPnl: -0.004,
    unrealizedPnlPct: -0.004,
    avgWatchlistChange: 0,
    watchlistCount: 0,
  };
  const withPeriod = buildPortfolioSummarySegments({
    totals,
    accountState: null,
    currency: "USD",
    period: { label: "1D", total: 0.004, contribution: 0.004 },
  });
  const periodPnl = withPeriod.find((segment) => segment.id === "pnl")!;
  expect(periodPnl.parts[1]).toMatchObject({ text: "0.00", color: colors.neutral });
  expect(periodPnl.parts[2]).toMatchObject({ text: "(0.00%)", color: colors.neutral });

  const summary = buildPortfolioSummarySegments({ totals, accountState: null, currency: "USD" });
  const day = summary.find((segment) => segment.id === "day")!;
  expect(day.parts[1]).toMatchObject({ text: "0.00", color: colors.neutral });
  expect(day.parts[2]).toMatchObject({ text: "(0.00%)", color: colors.neutral });
  const pnl = summary.find((segment) => segment.id === "pnl")!;
  expect(pnl.parts[1]).toMatchObject({ text: "0.00", color: colors.neutral });
  expect(pnl.parts[2]).toMatchObject({ text: "(0.00%)", color: colors.neutral });

  const smallYen = buildPortfolioSummarySegments({
    totals: { ...totals, dailyPnl: 0.4, dailyPnlPct: 0.4, unrealizedPnl: -0.4, unrealizedPnlPct: -0.4 },
    accountState: null,
    currency: "JPY",
    baseCurrency: "JPY",
    otherCurrencies: true,
  });
  expect(smallYen.find((segment) => segment.id === "day")!.parts[1]).toMatchObject({ text: "¥0", color: colors.neutral });
  expect(smallYen.find((segment) => segment.id === "pnl")!.parts[1]).toMatchObject({ text: "¥0", color: colors.neutral });

  const roundedUp = buildPortfolioSummarySegments({
    totals: { ...totals, dailyPnl: 0.005, dailyPnlPct: 0.005, unrealizedPnl: -0.005, unrealizedPnlPct: -0.005 },
    accountState: null,
    currency: "USD",
  });
  expect(roundedUp.find((segment) => segment.id === "day")!.parts[1]?.color).toBe(colors.positive);
  expect(roundedUp.find((segment) => segment.id === "pnl")!.parts[1]?.color).toBe(colors.negative);
});
