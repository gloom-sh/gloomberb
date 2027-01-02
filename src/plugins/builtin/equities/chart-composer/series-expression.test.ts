import { gpListingKey } from "./chart-title";
import { describe, expect, test } from "bun:test";
import {
  formatSeriesExpression,
  GEO_SERIES_CAPABILITY_ID,
  parseChartExpression,
  parseSeriesExpression,
  resolveChartFieldAlias,
} from "./series-expression";
import { bindResearchChartInstrument, buildSeriesSpec, rebindResearchChartSpec } from "./chart-spec-edit";
import { appendCatalogSuggestion, buildCustomChartPreset, buildEmptyChartPreset, buildIntradayPriceChartPreset, buildPriceChartPreset } from "./presets";
import { buildSeriesCatalogSuggestions } from "./series-catalog";
import { getSelectedPairStudies } from "./studies";
import { chartComposerModule } from "./index";
import { buildResearchChartTabSpec } from "./pane";
import { resolveInstrumentForPane, resolveListingForPane, tickerForInstrument } from "../../../../core/state/app/instrument";
import { createTestDataProvider } from "../../../../test-support/data-provider";
import { hydrateChartSpecInstruments } from "../../../../time-series/hooks";
import { resolveChartSpecData } from "../../../../time-series/resolve";
import type { ManualChartResolution } from "../../../../time-series/resolution";
import type { MarketDataRequestContext } from "../../../../types/data-provider";
import type { BrokerContractRef } from "../../../../types/instrument";
import type { TickerRecord } from "../../../../types/ticker";
import { CHART_SPEC_SETTING_KEY } from "./chart-spec";
import type { ChartSpec, ResolvedSeries } from "../../../../time-series/types";
import { getLanguage, setLanguage } from "../../../../i18n";
import { createTestTicker } from "../../../../test-support/ticker";
import { resolveVolume } from "../../../../time-series/studies/indicators";
import { volumeLegend } from "./volume-legend";
import { catalogRowsForResolvedInstruments, catalogRowsFromEntries, rankCatalogMatches } from "./catalog-inventory";

test("an exact named series precedes fields synthesized for the same ticker", () => {
  const rows = catalogRowsFromEntries([
    { id: "close", pluginId: "charts", name: "Close", group: "Securities", unit: "price", frequency: "daily", expression: "{ticker}", input: "ticker" },
    { id: "rate:sora", pluginId: "rates", name: "SORA (Singapore overnight rate average)", group: "Rates", unit: "%", frequency: "daily", expression: "RATE:SORA" },
  ]);
  const synthesized = catalogRowsForResolvedInstruments(rows, [{ symbol: "SORA", name: "AsiaStrategy", assetCategory: "EQUITY" }]);
  expect(synthesized).toHaveLength(1);
  expect(rankCatalogMatches([...synthesized, rows[1]!], "SORA").map(({ id }) => id)).toEqual(["rate:sora", "close@SORA"]);
});

test("a volume legend follows its input ID, preserving a custom name and the raw unit", () => {
  const lang = getLanguage();
  const price = buildPriceChartPreset("510300:SSE");
  const source = price.series[0]!;
  const input: ResolvedSeries = {
    id: source.id, label: "Close", color: "#fff", unit: "CNY/share", unitGroup: "price:CNY",
    nativeFrequency: "daily", dataShape: "scalar", style: "line", transform: "raw", axis: "left",
    panelId: "main", interpolation: "none", points: [], priceAssetCategory: "ETF", volumeUnit: "shares",
  };
  const other = { ...input, id: "other", priceAssetCategory: "EQUITY" };
  const study = price.studies.find((item) => item.kind === "volume")!;
  const entry = resolveVolume(study, input, input.color, true)[0]!;
  const tickers = new Map<string, TickerRecord>();
  const label = () => volumeLegend(entry, [{ ...source, label: "Close" }], [study], [other, input], tickers, new Map());
  try {
    setLanguage("zh-CN");
    expect(label()).toMatchObject({ label: "Close 成交量", legendVolumeUnit: "fund", unit: "shares" });
    expect(entry.label).toBe("Volume Close");
    expect(volumeLegend(entry, price.series, [], [input], tickers, new Map())).toBeUndefined();
    tickers.set("510300:SSE", createTestTicker("510300:SSE", "Settings", { exchange: "SSE", assetCategory: "EQUITY" }));
    expect(label()?.legendVolumeUnit).toBe("fund");
    // Each type a listing can carry: its quote's, the saved one and its broker contract's.
    const unit = (quoted?: string, savedType?: string, secType?: string) => {
      const typed = { ...input, priceAssetCategory: quoted };
      const contract = secType === undefined ? undefined : { brokerId: "test", symbol: "510300", secType };
      const spec = { ...source, source: { ...source.source, instrument: { symbol: "510300:SSE", exchange: "SSE", instrument: contract } } };
      return volumeLegend(entry, [spec as typeof source], [study], [typed],
        new Map([["510300:SSE", createTestTicker("510300:SSE", "Settings", { exchange: "SSE", assetCategory: savedType })]]), new Map())?.legendVolumeUnit;
    };
    for (const type of ["ETF", "ETN", "ETP", "Closed-end Fund", "MUTUALFUND", "Mutual Fund", "Money Market"]) {
      expect([type, unit(type, type), unit(type), unit(type, " ")]).toEqual([type, "fund", "fund", "fund"]);
    }
    expect([unit("Common Stock", "STK"), unit("REIT", ""), unit("ETF", "ETF", "STK")]).toEqual(["equity", "equity", "fund"]);
    // As in DES, a saved stock or unknown type gives way to the quote's fund.
    expect([unit("ETF", "STK"), unit("ETN", "STK", "STK"), unit("Closed-end Fund", "Common Stock"), unit("ETF", "Structured Product")])
      .toEqual(Array(4).fill("fund"));
    // A missing or unknown type, or any other two that disagree, keeps the unit as it was.
    expect([unit(), unit("Structured Product"), unit("Structured Product", "STK"), unit("Common Stock", "Structured Product"), unit("Common Stock", "ETF"),
      unit("Common Stock", "STK", "ETF"), unit("ETF", "OPT"), unit("ETF", "ETF", "OPT")]).toEqual(Array(8).fill(undefined));
    // A bare symbol has no venue of its own: the listing its quote was read on is the one drawn, saved or not.
    const bare = (listing: ResolvedSeries["listing"], quoted?: string, row?: TickerRecord) => volumeLegend(entry,
      [{ ...source, source: { ...source.source, instrument: { symbol: "PDI" } } } as typeof source], [study], [{ ...input, listing, priceAssetCategory: quoted }],
      new Map(row ? [["PDI", row]] : []), new Map([[source.id, "Closed-end Fund"]]))?.legendVolumeUnit;
    const nyse = { symbol: "PDI", exchange: "NYSE" };
    expect([bare(nyse, "Closed-end Fund"), bare(nyse), bare(nyse, undefined, createTestTicker("PDI", "Fund", { exchange: "NYSE", assetCategory: "STK" }))])
      .toEqual(["fund", "fund", "fund"]);
    expect([bare({ symbol: "PDO", exchange: "NYSE" }), bare(nyse, "Common Stock")]).toEqual([undefined, undefined]);
    // Another listing saved under the same code says nothing of this one.
    expect(bare(nyse, undefined, createTestTicker("PDI", "Other", { exchange: "LSE", assetCategory: "OPT" }))).toBe("fund");
    setLanguage("en");
    expect(label()).toBeUndefined();
  } finally {
    setLanguage(lang);
  }
});

describe("chart composer expressions", () => {
  test("round-trips bounded provider-neutral capability expressions", () => {
    const expression = {
      kind: "capability" as const,
      capabilityId: "prediction-markets.series",
      seriesId: "polymarket/event-1/market-1",
      label: "Will it happen?",
    };
    const series = buildSeriesSpec(expression, 0);
    expect(parseSeriesExpression(formatSeriesExpression(series))).toEqual({
      kind: "capability",
      capabilityId: expression.capabilityId,
      seriesId: expression.seriesId,
    });
    expect(parseSeriesExpression("CAP:provider:series?params=%7B%7D")).toBeNull();
    expect(parseSeriesExpression(`CAP:${"x".repeat(81)}:series`)).toBeNull();
    expect(parseSeriesExpression(`CAP:provider:${"x".repeat(241)}`)).toBeNull();
  });

  test("maps futures and Treasury aliases onto existing core source kinds", () => {
    expect(parseSeriesExpression("fut:es")).toEqual({
      kind: "security",
      symbol: "ES=F",
      fieldId: "market.ohlcv",
      label: "E-Mini S&P 500",
    });
    expect(parseSeriesExpression("ust:10y")).toEqual({
      kind: "economic",
      provider: "fred",
      seriesId: "DGS10",
      label: "10Y Treasury Yield",
    });
    expect(parseSeriesExpression("FUT:UNKNOWN")).toBeNull();
    expect(parseSeriesExpression("UST:4Y")).toBeNull();
  });

  test("accepts catalog aliases and FRED series in one expression", () => {
    expect(parseChartExpression(
      "aapl:price; msft:Free Cash Flow Margin\nFRED:CPIAUCSL",
    )).toEqual([
      { kind: "security", symbol: "AAPL", fieldId: "market.ohlcv" },
      { kind: "security", symbol: "MSFT", fieldId: "fundamental.freeCashFlowMargin" },
      { kind: "economic", provider: "fred", seriesId: "CPIAUCSL" },
    ]);
    expect(resolveChartFieldAlias("EV / EBITDA")).toBe("valuation.evEbitda");
  });

  test("reads map series as GEO legs beside tickers and writes them back the same way", () => {
    const [stock, transits] = parseChartExpression("XOM, geo:HORMUZ");
    expect(stock).toEqual({ kind: "security", symbol: "XOM", fieldId: "market.ohlcv" });
    expect(transits).toEqual({ kind: "capability", capabilityId: GEO_SERIES_CAPABILITY_ID, seriesId: "HORMUZ" });
    expect(formatSeriesExpression(buildSeriesSpec(transits!, 1))).toBe("GEO:HORMUZ");
    expect(parseSeriesExpression("GEO:chokepoints.suez.transits")).toMatchObject({ seriesId: "chokepoints.suez.transits" });
    expect(parseSeriesExpression("GEO:")).toBeNull();
    expect(parseSeriesExpression("GEO:a b")).toBeNull();
  });

  test("rejects an invalid leg instead of silently building a partial chart", () => {
    expect(() => buildCustomChartPreset("AAPL:price, MSFT:revenu"))
      .toThrow('Invalid chart series "MSFT:revenu"');
  });

  // `fn G AAPL MSFT` passes "AAPL MSFT": two series, as `fn G AAPL,MSFT` charts them.
  test("tickers typed with spaces between them are a list; a Bloomberg code, a currency pair and a field with spaces are not, and say what to write", () => {
    const symbols = (value: string) => parseChartExpression(value).map((leg) => leg.kind === "security" ? leg.symbol : leg.kind);
    expect(symbols("AAPL MSFT")).toEqual(["AAPL", "MSFT"]);
    expect(symbols("AAPL MSFT, FRED:DGS10")).toEqual(["AAPL", "MSFT", "economic"]);
    expect(() => parseChartExpression("AAPL MSFT:revenu")).toThrow('Invalid chart series "AAPL MSFT:revenu". Separate series with commas: AAPL,MSFT:revenu.');
    // Words that are one thing, not tickers side by side, are told what to write instead of charting each.
    const hint = (value: string) => { try { parseChartExpression(value); return null; } catch (error) { return (error as Error).message.split(" Use SYMBOL")[0]; } };
    expect(hint("AAPL US Equity")).toBe('Invalid chart series "AAPL US Equity". That is a Bloomberg code: write it AAPL.');
    expect(hint("SPX Index")).toBe('Invalid chart series "SPX Index". That is a Bloomberg code: write it ^GSPC.');
    expect(hint("US Govt")).toContain("That is a Bloomberg security: write the ticker alone");
    expect(hint("EUR USD")).toBe('Invalid chart series "EUR USD". EUR USD reads as a currency pair: write it EUR/USD, or separate tickers with commas.');
    // A field with spaces in it is no list, and no list of commas is offered for its words.
    expect(parseSeriesExpression("MSFT:net income")).toMatchObject({ symbol: "MSFT", fieldId: "fundamental.netIncome" });
    expect(hint("AAPL MSFT:net income")).toBe('Invalid chart series "AAPL MSFT:net income".');
    // Two tickers that are not currencies, and a list with a field, are still lists.
    expect(symbols("AAPL USD2")).toEqual(["AAPL", "USD2"]);
    expect(parseChartExpression("AAPL:price MSFT").map((leg) => leg.kind === "security" ? `${leg.symbol}:${leg.fieldId}` : leg.kind)).toEqual(["AAPL:market.ohlcv", "MSFT:market.ohlcv"]);
    // A formula keeps its spaces and is no list.
    expect(buildCustomChartPreset("42*HO=F - CL=F").series.length).toBeGreaterThan(0);
  });

  test("a stray separator in a pasted list adds no series: trailing, leading and doubled commas", () => {
    const symbols = (value: string) => parseChartExpression(value).map((leg) => leg.kind === "security" ? leg.symbol : leg.kind);
    for (const value of ["BRK.B,SPY,", ",BRK.B,SPY", "BRK.B,,SPY", " BRK.B , ; SPY ,\n"]) expect(symbols(value), value).toEqual(["BRK.B", "SPY"]);
    // Separators alone are an error, as an empty leg was; no input at all is no chart yet.
    expect(() => parseChartExpression(" , ;")).toThrow('Invalid chart series ", ;": no series between its separators.');
    expect(parseChartExpression("  ")).toEqual([]);
  });

  test("an unspaced slash between two tickers is their ratio, and a real pair stays one series", () => {
    const ratio = buildCustomChartPreset("GAA/VOO");
    expect(ratio.series.map((series) => series.source)).toEqual([
      expect.objectContaining({ kind: "security", instrument: { symbol: "GAA" }, fieldId: "market.ohlcv" }),
      expect.objectContaining({ kind: "security", instrument: { symbol: "VOO" }, fieldId: "market.ohlcv" }),
    ]);
    expect(getSelectedPairStudies(ratio)).toEqual(["ratio"]);
    expect(getSelectedPairStudies(buildCustomChartPreset("MSFT:revenue/AAPL:revenue"))).toEqual(["ratio"]);
    expect(getSelectedPairStudies(buildCustomChartPreset("GAA / VOO"))).toEqual(["ratio"]);
    expect(getSelectedPairStudies(buildCustomChartPreset("CL=F - ES=F"))).toEqual(["spread"]);

    expect(buildCustomChartPreset("EUR/USD").series).toHaveLength(1);
    expect(getSelectedPairStudies(buildCustomChartPreset("EUR/USD"))).toEqual([]);
    expect(buildCustomChartPreset("BTC/USD").series).toHaveLength(1);
    expect(buildCustomChartPreset("CAP:short-volume:ratio/AAPL").series.map((series) => series.source)).toEqual([
      expect.objectContaining({ kind: "capability", capabilityId: "short-volume", seriesId: "ratio/AAPL" }),
    ]);
    expect(buildCustomChartPreset("AAPL:EV/EBITDA").series[0]?.source).toMatchObject({
      kind: "security",
      instrument: { symbol: "AAPL" },
      fieldId: "valuation.evEbitda",
    });
    expect(getSelectedPairStudies(buildCustomChartPreset("AAPL, MSFT"))).toEqual([]);
  });

  test("preserves futures and forex identifiers in direct and custom chart presets", () => {
    for (const symbol of ["ES=F", "6J=F", "JPY=X", "EURUSD=X", "EUR/USD"]) {
      const spec = buildPriceChartPreset(symbol);
      expect(spec.series[0]?.source).toMatchObject({ kind: "security", instrument: { symbol } });
      expect(parseSeriesExpression(formatSeriesExpression(spec.series[0]!)))
        .toMatchObject({ kind: "security", symbol });
      expect(buildCustomChartPreset(`${symbol}:price`).series[0]?.source)
        .toMatchObject({ kind: "security", instrument: { symbol } });
    }
  });

  test("parses exchange-qualified tickers without confusing the exchange for a field", () => {
    const spec = buildCustomChartPreset("3hnx:lse, 3HNX:LSE:revenue");

    expect(spec.series.map((series) => series.source)).toEqual([
      expect.objectContaining({
        kind: "security",
        instrument: { symbol: "3HNX", exchange: "LSE" },
        fieldId: "market.ohlcv",
      }),
      expect.objectContaining({
        kind: "security",
        instrument: { symbol: "3HNX", exchange: "LSE" },
        fieldId: "fundamental.totalRevenue",
      }),
    ]);
  });

  test("charts, rebinds, and routes broker-only spaced symbols like FDXS 20261218 M on EUREX to history with selected conId and broker instance", async () => {
    const fdxsContract: BrokerContractRef = {
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-1",
      conId: 867474049,
      symbol: "DAX",
      localSymbol: "FDXS 20261218 M",
      secType: "FUT",
      exchange: "EUREX",
      currency: "EUR",
      lastTradeDateOrContractMonth: "20261218",
      multiplier: "1",
      tradingClass: "FDXS",
    };
    const otherFdxsContract: BrokerContractRef = {
      ...fdxsContract,
      brokerInstanceId: "ibkr-2",
      conId: 111111111,
    };
    const fdxsListing = {
      name: "Micro-DAX Futures (Dec 2026)",
      exchange: "EUREX",
      currency: "EUR",
      type: "FUT",
    };
    const savedFdxsTicker: TickerRecord = {
      metadata: {
        ticker: "FDXS 20261218 M",
        exchange: "EUREX",
        currency: "EUR",
        name: "Micro-DAX Futures (Dec 2026)",
        assetCategory: "FUT",
        broker_contracts: [otherFdxsContract, fdxsContract],
        portfolios: [],
        watchlists: [],
        positions: [],
        custom: {},
        tags: [],
      },
    };

    const preset = buildPriceChartPreset("FDXS 20261218 M:EUREX");
    expect(preset.series).toHaveLength(1);
    expect(preset.series[0]?.source).toMatchObject({
      kind: "security",
      instrument: { symbol: "FDXS 20261218 M", exchange: "EUREX" },
      fieldId: "market.ohlcv",
    });
    expect(buildIntradayPriceChartPreset("FDXS 20261218 M:EUREX").series[0]?.source).toMatchObject({
      kind: "security",
      instrument: { symbol: "FDXS 20261218 M", exchange: "EUREX" },
    });
    expect(buildPriceChartPreset("SPY   260619C00500000:SMART").series[0]?.source).toMatchObject({
      kind: "security",
      instrument: { symbol: "SPY   260619C00500000", exchange: "SMART" },
    });

    // Exact source editor round-trip accepts spaced broker symbols while multi-ticker lists still split.
    expect(parseSeriesExpression(formatSeriesExpression(preset.series[0]!), { allowSpacedSymbol: true })).toMatchObject({
      kind: "security",
      symbol: "FDXS 20261218 M",
      exchange: "EUREX",
      fieldId: "market.ohlcv",
    });

    // Opening the FDXS Chart tab resolves the selected contract (not broker_contracts[0]), recovers an empty stored spec,
    // and sends the selected conId and brokerInstanceId on the outgoing history request.
    const tickers = new Map<string, TickerRecord>([["FDXS 20261218 M", savedFdxsTicker]]);
    const paneState = {
      config: {
        layout: {
          instances: [{
            instanceId: "research-1",
            paneId: "ticker-detail-pane",
            binding: {
              kind: "fixed" as const,
              symbol: "FDXS 20261218 M",
              instrument: fdxsContract,
              listing: fdxsListing,
            },
          }],
        },
        portfolios: [],
      },
      paneState: {},
      tickers,
    } as unknown as Parameters<typeof resolveInstrumentForPane>[0];
    const resolvedPaneInstrument = resolveInstrumentForPane(paneState, "research-1");
    const scopedTicker = tickerForInstrument(
      savedFdxsTicker,
      resolvedPaneInstrument?.instrument,
      resolveListingForPane(paneState, "research-1"),
    );
    const chartTab = buildResearchChartTabSpec({
      paneSymbol: "FDXS 20261218 M",
      ticker: scopedTicker,
      storedSpec: buildEmptyChartPreset(),
    });
    const hydratedTabSpec = hydrateChartSpecInstruments(chartTab.spec, tickers);

    const historyCalls: Array<{
      symbol: string;
      exchange: string;
      context?: MarketDataRequestContext;
    }> = [];
    const bars = [
      { date: new Date("2026-11-23T00:00:00Z"), open: 24100, high: 24250, low: 24020, close: 24200, volume: 1200 },
      { date: new Date("2026-11-30T00:00:00Z"), open: 24200, high: 24380, low: 24150, close: 24310, volume: 1450 },
    ];
    const dataProvider = createTestDataProvider({
      getPriceHistoryForResolutionWithMetadata: async (symbol, exchange, _range, resolution, context) => {
        historyCalls.push({ symbol, exchange, context });
        return { points: bars, resolution };
      },
      getDetailedPriceHistoryWithMetadata: async (symbol, exchange, _start, _end, interval, context) => {
        historyCalls.push({ symbol, exchange, context });
        return { points: bars, resolution: interval as ManualChartResolution };
      },
    });
    const loadFredSeries = async () => ({
      data: { observations: [], info: null },
      fetchedAt: Date.parse("2026-12-02T00:00:00Z"),
      stale: false,
      source: "network" as const,
    });
    const tabResult = await resolveChartSpecData(hydratedTabSpec, {
      dataProvider,
      loadFredSeries,
      now: new Date("2026-12-02T12:00:00Z"),
    });
    expect(historyCalls.length).toBeGreaterThan(0);
    expect(historyCalls[0]).toMatchObject({
      symbol: "FDXS 20261218 M",
      exchange: "EUREX",
      context: {
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-1",
        instrument: {
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-1",
          conId: 867474049,
        },
      },
    });
    expect(tabResult.series[0]?.points.length).toBe(2);

    // Research tab rebinding moves cleanly to and from spaced contracts.
    const aaplChart = buildPriceChartPreset("AAPL:NASDAQ");
    const movedToFdxs = rebindResearchChartSpec(aaplChart, "AAPL:NASDAQ", "FDXS 20261218 M:EUREX");
    expect(movedToFdxs.series[0]?.source).toMatchObject({
      kind: "security",
      instrument: { symbol: "FDXS 20261218 M", exchange: "EUREX" },
    });
    const boundToFdxs = bindResearchChartInstrument(movedToFdxs, {
      symbol: "FDXS 20261218 M",
      exchange: "EUREX",
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-1",
      instrument: fdxsContract,
    });
    expect(boundToFdxs.series[0]?.source).toMatchObject({
      kind: "security",
      instrument: {
        symbol: "FDXS 20261218 M",
        exchange: "EUREX",
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-1",
        instrument: fdxsContract,
      },
    });
    expect(bindResearchChartInstrument(boundToFdxs, {
      symbol: "FDXS 20261218 M",
      exchange: "EUREX",
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-1",
      instrument: fdxsContract,
    })).toBe(boundToFdxs);

    const movedBackToAapl = bindResearchChartInstrument(
      rebindResearchChartSpec(boundToFdxs, "FDXS 20261218 M:EUREX", "AAPL:NASDAQ"),
      { symbol: "AAPL", exchange: "NASDAQ", instrument: null },
    );
    expect(movedBackToAapl.series[0]?.source).toMatchObject({
      kind: "security",
      instrument: { symbol: "AAPL", exchange: "NASDAQ" },
    });
    expect(movedBackToAapl.series[0]?.source.kind === "security" && movedBackToAapl.series[0]?.source.instrument.instrument).toBeUndefined();

    // Manual add via series catalog preserves brokerContract and routes its conId/instance to history.
    const suggestions = buildSeriesCatalogSuggestions(
      "fdxs",
      { symbol: "AAPL", exchange: "NASDAQ" },
      [{ symbol: "FDXS 20261218 M", exchange: "EUREX", name: "Micro-DAX Futures (Dec 2026)", assetCategory: "FUT", brokerContract: fdxsContract }],
    );
    const added = appendCatalogSuggestion(buildEmptyChartPreset(), suggestions[0]!);
    historyCalls.length = 0;
    await resolveChartSpecData(hydrateChartSpecInstruments(added.spec, tickers), {
      dataProvider,
      loadFredSeries,
      now: new Date("2026-12-02T12:00:00Z"),
    });
    expect(historyCalls[0]).toMatchObject({
      symbol: "FDXS 20261218 M",
      exchange: "EUREX",
      context: {
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-1",
        instrument: {
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-1",
          conId: 867474049,
        },
      },
    });
  });

  test("preserves exchange-qualified listings without attaching saved broker contracts to history", async () => {
    const xetraAaplContract: BrokerContractRef = {
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-eu",
      conId: 999888777,
      symbol: "AAPL",
      localSymbol: "APC",
      secType: "STK",
      exchange: "IBIS",
      currency: "EUR",
    };
    const nasdaqAaplContract: BrokerContractRef = {
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-us",
      conId: 265598,
      symbol: "AAPL",
      localSymbol: "AAPL",
      secType: "STK",
      exchange: "NASDAQ",
      currency: "USD",
    };
    const savedAaplChart = buildPriceChartPreset("AAPL:NASDAQ");

    // Exchange-less saved AAPL record holding a non-NASDAQ broker contract must not hijack AAPL:NASDAQ.
    const exchangeLessTickers = new Map<string, TickerRecord>([
      ["AAPL", {
        metadata: {
          ticker: "AAPL",
          exchange: "",
          currency: "EUR",
          name: "Apple Inc.",
          assetCategory: "STK",
          broker_contracts: [xetraAaplContract],
          portfolios: [],
          watchlists: [],
          positions: [],
          custom: {},
          tags: [],
        },
      }],
    ]);
    const hydrated = hydrateChartSpecInstruments(savedAaplChart, exchangeLessTickers);
    expect(hydrated).toBe(savedAaplChart);

    const historyCalls: Array<{
      symbol: string;
      exchange: string;
      context?: MarketDataRequestContext;
    }> = [];
    const dataProvider = createTestDataProvider({
      getPriceHistoryForResolutionWithMetadata: async (symbol, exchange, _range, resolution, context) => {
        historyCalls.push({ symbol, exchange, context });
        return {
          points: [{ date: new Date("2026-12-01T00:00:00Z"), open: 230, high: 232, low: 229, close: 231, volume: 1000 }],
          resolution,
        };
      },
    });
    await resolveChartSpecData(hydrated, {
      dataProvider,
      loadFredSeries: async () => ({
        data: { observations: [], info: null },
        fetchedAt: Date.parse("2026-12-02T00:00:00Z"),
        stale: false,
        source: "network",
      }),
      now: new Date("2026-12-02T12:00:00Z"),
    });
    expect(historyCalls.length).toBeGreaterThan(0);
    expect(historyCalls[0]?.symbol).toBe("AAPL");
    expect(historyCalls[0]?.exchange).toBe("NASDAQ");
    expect(historyCalls[0]?.context?.brokerId).toBeUndefined();
    expect(historyCalls[0]?.context?.brokerInstanceId).toBeUndefined();
    expect(historyCalls[0]?.context?.instrument).toBeNull();

    // Even when metadata matches NASDAQ, an authored public listing without broker identity stays untouched.
    const nasdaqTickers = new Map<string, TickerRecord>([
      ["AAPL", {
        metadata: {
          ticker: "AAPL",
          exchange: "NASDAQ",
          currency: "USD",
          name: "Apple Inc.",
          assetCategory: "STK",
          broker_contracts: [nasdaqAaplContract],
          portfolios: [],
          watchlists: [],
          positions: [],
          custom: {},
          tags: [],
        },
      }],
    ]);
    expect(hydrateChartSpecInstruments(savedAaplChart, nasdaqTickers)).toBe(savedAaplChart);

    // Research-tab binding also refuses to attach a non-NASDAQ contract onto an AAPL:NASDAQ series.
    expect(bindResearchChartInstrument(savedAaplChart, {
      symbol: "AAPL",
      exchange: "",
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-eu",
      instrument: xetraAaplContract,
    })).toBe(savedAaplChart);
  });

  test("splits raw GP/GIP ticker lists while preserving spaces in resolved symbols", async () => {
    const fdxsContract: BrokerContractRef = {
      brokerId: "ibkr",
      brokerInstanceId: "ibkr-1",
      conId: 867474049,
      symbol: "DAX",
      localSymbol: "FDXS 20261218 M",
      secType: "FUT",
      exchange: "EUREX",
      currency: "EUR",
      lastTradeDateOrContractMonth: "20261218",
      multiplier: "1",
      tradingClass: "FDXS",
    };
    const fdxsListing = {
      name: "Micro-DAX Futures (Dec 2026)",
      exchange: "EUREX",
      currency: "EUR",
      type: "FUT",
    };
    const gpTemplate = chartComposerModule.paneTemplates?.find((template) => template.id === "graph-price-pane");
    const gipTemplate = chartComposerModule.paneTemplates?.find((template) => template.id === "graph-intraday-price-pane");
    const customTemplate = chartComposerModule.paneTemplates?.find((template) => template.id === "chart-composer-pane");
    const emptyContext = {} as any;

    const year = await gpTemplate?.createInstance?.(emptyContext, { symbol: "600519:SSE", values: { range: "1Y" } });
    expect(year?.settings?.[CHART_SPEC_SETTING_KEY]).toMatchObject({ viewport: { range: "1Y" } });
    for (const template of [gpTemplate, gipTemplate]) {
      const fromArg = await template?.createInstance?.(emptyContext, { arg: "AAPL MSFT" });
      const fromArgSpec = fromArg?.settings?.[CHART_SPEC_SETTING_KEY] as ChartSpec | undefined;
      expect(fromArgSpec?.series[0]?.source).toMatchObject({
        kind: "security",
        instrument: { symbol: "AAPL" },
      });

      const fromValues = await template?.createInstance?.(emptyContext, { values: { tickers: "AAPL MSFT" } });
      const fromValuesSpec = fromValues?.settings?.[CHART_SPEC_SETTING_KEY] as ChartSpec | undefined;
      expect(fromValuesSpec?.series[0]?.source).toMatchObject({
        kind: "security",
        instrument: { symbol: "AAPL" },
      });

      const fromResolvedSymbol = await template?.createInstance?.(emptyContext, {
        symbol: "FDXS 20261218 M",
        instrument: fdxsContract,
        listing: fdxsListing,
      });
      const fromResolvedSpec = fromResolvedSymbol?.settings?.[CHART_SPEC_SETTING_KEY] as ChartSpec | undefined;
      expect(fromResolvedSpec?.series[0]?.source).toMatchObject({
        kind: "security",
        instrument: {
          symbol: "FDXS 20261218 M",
          exchange: "EUREX",
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-1",
          instrument: fdxsContract,
        },
      });
    }

    const fromTicker = await gpTemplate?.createInstance?.(emptyContext, {
      ticker: {
        metadata: {
          ticker: "FDXS 20261218 M",
          exchange: "EUREX",
          currency: "EUR",
          name: "Micro-DAX Futures (Dec 2026)",
          assetCategory: "FUT",
          broker_contracts: [fdxsContract],
          portfolios: [],
          watchlists: [],
          positions: [],
          custom: {},
          tags: [],
        },
      },
    });
    const fromTickerSpec = fromTicker?.settings?.[CHART_SPEC_SETTING_KEY] as ChartSpec | undefined;
    expect(fromTickerSpec?.series[0]?.source).toMatchObject({
      kind: "security",
      instrument: { symbol: "FDXS 20261218 M" },
    });

    const activeContext = {
      activeTicker: "FDXS 20261218 M",
      activeInstrument: fdxsContract,
      activeListing: fdxsListing,
    } as any;
    const gpActive = await gpTemplate?.createInstance?.(activeContext);
    const gipActive = await gipTemplate?.createInstance?.(activeContext);
    const gActive = await customTemplate?.createInstance?.(activeContext);
    for (const instance of [gpActive, gipActive, gActive]) {
      const spec = instance?.settings?.[CHART_SPEC_SETTING_KEY] as ChartSpec | undefined;
      expect(spec?.series[0]?.source).toMatchObject({
        kind: "security",
        instrument: {
          symbol: "FDXS 20261218 M",
          exchange: "EUREX",
          brokerId: "ibkr",
          brokerInstanceId: "ibkr-1",
          instrument: fdxsContract,
        },
      });
    }
  });
});

test("a GP name requires the original title and a matching single price listing after retargeting", () => {
  const spec = buildPriceChartPreset("688825:SSE");
  const binding = { kind: "fixed", symbol: "688825:XSHG" } as const;
  for (const title of ["GP 688825:SSE", "GP 688825:XSHG"]) {
    expect(gpListingKey(title, binding, spec)).toBe(binding.symbol);
    expect(gpListingKey(title, { ...binding, symbol: "688825:SZSE" }, spec)).toBeNull();
    expect(gpListingKey(title, binding, { ...spec, series: [...spec.series, ...spec.series] })).toBeNull();
    expect(gpListingKey(title, { kind: "follow", sourceInstanceId: "watch" }, spec)).toBeNull();
  }
  for (const title of ["Settings", "GP 长鑫科技 688825:SSE", "CMP 688825:SSE", "GP 688825:SZSE"]) {
    expect(gpListingKey(title, binding, spec)).toBeNull();
  }
});
