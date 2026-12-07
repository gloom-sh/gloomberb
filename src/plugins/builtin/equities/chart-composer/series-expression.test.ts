import { describe, expect, test } from "bun:test";
import {
  formatSeriesExpression,
  GEO_SERIES_CAPABILITY_ID,
  parseChartExpression,
  parseSeriesExpression,
  resolveChartFieldAlias,
} from "./series-expression";
import { bindResearchChartInstrument, buildSeriesSpec, rebindResearchChartSpec } from "./chart-spec-edit";
import { appendCatalogSuggestion, buildCustomChartPreset, buildIntradayPriceChartPreset, buildPriceChartPreset } from "./presets";
import { buildSeriesCatalogSuggestions } from "./series-catalog";
import { getSelectedPairStudies } from "./studies";
import { chartComposerModule } from "./index";
import { hydrateChartSpecInstruments } from "../../../../time-series/hooks";
import type { BrokerContractRef } from "../../../../types/instrument";
import type { TickerRecord } from "../../../../types/ticker";
import { CHART_SPEC_SETTING_KEY } from "./chart-spec";
import type { ChartSpec } from "../../../../time-series/types";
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

  test("charts, rebinds, hydrates, and adds broker-only spaced symbols like FDXS 20261218 M on EUREX", async () => {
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

    // Hydrating a saved broker-contract ticker attaches conId/broker metadata when exchange matches.
    const tickers = new Map<string, TickerRecord>([
      ["FDXS 20261218 M", {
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
      }],
    ]);
    const hydrated = hydrateChartSpecInstruments(preset, tickers);
    expect(hydrated.series[0]?.source).toMatchObject({
      kind: "security",
      instrument: {
        symbol: "FDXS 20261218 M",
        exchange: "EUREX",
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-1",
        instrument: fdxsContract,
      },
    });
    // Explicitly public series (instrument: null) are not overwritten by saved broker contracts.
    const explicitPublic: ChartSpec = {
      ...preset,
      series: [{
        ...preset.series[0]!,
        source: {
          ...preset.series[0]!.source as Extract<ChartSpec["series"][number]["source"], { kind: "security" }>,
          instrument: { symbol: "FDXS 20261218 M", exchange: "EUREX", instrument: null },
        },
      }],
    };
    expect(hydrateChartSpecInstruments(explicitPublic, tickers)).toBe(explicitPublic);

    // Manual add via series catalog preserves brokerContract on the appended series.
    const suggestions = buildSeriesCatalogSuggestions(
      "fdxs",
      { symbol: "AAPL", exchange: "NASDAQ" },
      [{ symbol: "FDXS 20261218 M", exchange: "EUREX", name: "Micro-DAX Futures (Dec 2026)", assetCategory: "FUT", brokerContract: fdxsContract }],
    );
    const added = appendCatalogSuggestion(buildPriceChartPreset("AAPL:NASDAQ"), suggestions[0]!);
    expect(added.series.source).toMatchObject({
      kind: "security",
      instrument: {
        symbol: "FDXS 20261218 M",
        exchange: "EUREX",
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-1",
        instrument: fdxsContract,
      },
    });

    // GP and G templates do not split a spaced active futures symbol on whitespace.
    const gpTemplate = chartComposerModule.paneTemplates?.find((template) => template.id === "graph-price-pane");
    const customTemplate = chartComposerModule.paneTemplates?.find((template) => template.id === "chart-composer-pane");
    const templateContext = {
      activeTicker: "FDXS 20261218 M",
      activeInstrument: fdxsContract,
      activeListing: { name: "Micro-DAX Futures (Dec 2026)", exchange: "EUREX", currency: "EUR", type: "FUT" },
    } as any;
    const gpInstance = await gpTemplate?.createInstance?.(templateContext);
    const gInstance = await customTemplate?.createInstance?.(templateContext);
    const gpSpec = gpInstance?.settings?.[CHART_SPEC_SETTING_KEY] as ChartSpec | undefined;
    const gSpec = gInstance?.settings?.[CHART_SPEC_SETTING_KEY] as ChartSpec | undefined;
    expect(gpSpec?.series[0]?.source).toMatchObject({
      kind: "security",
      instrument: { symbol: "FDXS 20261218 M", exchange: "EUREX", brokerId: "ibkr", brokerInstanceId: "ibkr-1", instrument: fdxsContract },
    });
    expect(gSpec?.series[0]?.source).toMatchObject({
      kind: "security",
      instrument: { symbol: "FDXS 20261218 M", exchange: "EUREX", brokerId: "ibkr", brokerInstanceId: "ibkr-1", instrument: fdxsContract },
    });
  });
});
