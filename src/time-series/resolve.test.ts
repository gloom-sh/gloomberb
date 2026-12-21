import type { BrokerContractRef } from "../types/instrument";
import { FINANCIAL_VINTAGE_NOTICE } from "../utils/financial-statements";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { apiClient } from "../api-client";
import { ApiRequestError } from "../api-client/errors";
import { markSavedCopy } from "../data/saved-copies";
import type { CloudHistoryParams } from "../api-client/paths";
import { AssetDataRouter } from "../sources/provider-router";
import { GloomberbCloudProvider } from "../sources/gloomberb-cloud";
import { chartSeriesSourceKey } from "../capabilities";
import type { FredSeriesData, FredSeriesLoadResult } from "../sources/gloomberb-cloud/fred-series";
import { buildCustomChartPreset, buildPriceChartPreset } from "../plugins/builtin/equities/chart-composer/presets";
import { createTestDataProvider, createTestFinancials } from "../test-support/data-provider";
import type { TickerFinancials } from "../types/financials";
import { chartQuoteOverrideKeyForSource } from "./live-quotes";
import { resolveChartSpecData } from "./resolve";
import { ChartResolveCache } from "./resolve-context";
import { FormingPeriodCache } from "./forming-period-cache";
import { seedChartResolutionResult } from "./chart-seed";
import { INTRADAY_FALLBACK_MAX_AGE_MS, mergePriceHistoryWindows, priceHistoryWindowsAgree } from "./history-acquisition";
import { CHART_SPEC_VERSION, type ChartSeriesSpec, type ChartSpec } from "./types";
import type { TimeRange } from "./range";
import firstSessionBars from "./fixtures/first-session-bars.json";

function chartSeries(input: Pick<ChartSeriesSpec, "source"> & Partial<ChartSeriesSpec>): ChartSeriesSpec {
  return { id: "price", style: "line", transform: "raw", axis: "left", panelId: "main", interpolation: "none", ...input };
}

function chartSpec(input: Pick<ChartSpec, "viewport" | "series"> & Partial<ChartSpec>): ChartSpec {
  return { version: CHART_SPEC_VERSION, panels: [{ id: "main" }], studies: [], ...input };
}

const emptyFinancials = (): TickerFinancials => createTestFinancials();

const fredLoad = (
  data: FredSeriesData = { observations: [], info: null },
  overrides: Partial<FredSeriesLoadResult> = {},
): FredSeriesLoadResult => ({
  data,
  fetchedAt: Date.parse("2026-03-01T00:00:00Z"),
  stale: false,
  source: "network",
  ...overrides,
});

describe("resolveChartSpecData", () => {
  test("daily rows evict with their retry budget, without displacing an in-flight load", async () => {
    const cache = new FormingPeriodCache(2);
    const calls: string[] = [];
    let now = 0;
    const load = (key: string, wait?: Promise<void>) => cache.load(key, true, () => now, () => false, async () => {
      calls.push(key);
      await wait;
      return [];
    }, async () => []);
    for (let attempt = 0; attempt < 5; attempt++) {
      await load("old");
      now += 600_000;
    }
    expect(calls).toEqual(["old", "old", "old", "old"]);
    const gate = Promise.withResolvers<void>();
    const first = load("first", gate.promise);
    const second = load("second", gate.promise);
    await load("overflow");
    const joined = load("first");
    gate.resolve();
    await Promise.all([first, second, joined]);
    await load("old");
    expect(calls.slice(4)).toEqual(["first", "second", "old"]);
  });

  test("a caller without quote volume can join a prior-session load and shares its backoff", async () => {
    const cache = new FormingPeriodCache(1);
    const gate = Promise.withResolvers<void>();
    const prior = [{ date: new Date("2026-11-30"), close: 1, volume: 100 }];
    let details = 0;
    let ranges = 0;
    const load = (needToday: boolean) => cache.load("period", needToday, () => 0,
      (rows, full) => rows.length === (full ? 2 : 1),
      async () => { details++; await gate.promise; return prior; }, async () => { ranges++; return []; });
    const first = load(false);
    const second = load(true);
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual([prior, prior]);
    await load(false);
    await load(true);
    expect([details, ranges]).toEqual([1, 1]);
  });

  test("successful daily refreshes do not spend the gap retry budget", async () => {
    const cache = new FormingPeriodCache(1);
    let now = 0;
    let calls = 0;
    const prior = [{ date: new Date("2026-11-30"), close: 1, volume: 100 }];
    const load = (needToday: boolean) => cache.load("period", needToday, () => now,
      (rows, full) => rows.length >= (full ? 2 : 1), async () => { calls++; return prior; }, async () => []);
    for (let refresh = 0; refresh < 6; refresh++) {
      now += 300_000;
      await Promise.all([load(false), load(false)]);
    }
    expect(calls).toBe(6);
    await load(true);
    expect(calls).toBe(7);
    for (let retry = 0; retry < 5; retry++) {
      now += 300_000;
      await Promise.all([load(false), load(true)]);
    }
    expect(calls).toBe(10);
  });

  test("credit stress windows disclose source coverage without clipping buffers, the spread in bp and the effective yield in percent", async () => {
    const spec = buildCustomChartPreset("FRED:BAMLC0A0CM,FRED:BAMLC0A0CMEY");
    const requests: string[] = [];
    const sources = {
      now: new Date("2026-09-11"),
      loadFredSeries: async (request: { seriesId: string; startDate?: string }) => {
        requests.push(request.startDate!);
        const yieldSeries = request.seriesId.endsWith("EY");
        return fredLoad({
          observations: [
            { date: "2023-09-12", value: yieldSeries ? 5.82 : 1.23 },
            { date: "2025-04-09", value: yieldSeries ? 5.5 : 1.21 },
            { date: "2026-09-10", value: yieldSeries ? 5.68 : 0.8 },
          ],
          info: { id: request.seriesId, title: yieldSeries ? "IG effective yield" : "IG OAS", units: "Percent",
            frequency: "Daily, Close", seasonalAdjustment: "Not Seasonally Adjusted", source: "FRED", notes: "",
            observationStart: "2023-09-12", observationEnd: "2026-09-10" },
        });
      },
    };
    const fiveYear = await resolveChartSpecData(spec, sources);
    expect(fiveYear.warnings.filter((warning) => warning.includes("FRED coverage"))).toHaveLength(2);
    expect(fiveYear.warnings.some((warning) => warning.includes("vintage dates"))).toBe(true);
    // FRED serves the OAS in percentage points; it reads in bp, on CDX IG's axis, and the yield stays in percent.
    expect(fiveYear.series.map((series) => series.points.at(-1)?.value)).toEqual([80, 5.68]);
    expect(fiveYear.series.map((series) => [series.unit, series.unitGroup])).toEqual([["bp", "series:bp"], ["%", "percent"]]);
    const recent = await resolveChartSpecData({ ...spec, viewport: { ...spec.viewport, range: "1Y" } }, sources);
    expect(requests.at(-1)! < "2023-09-12").toBe(true); // Calculation buffer predates the visible window.
    expect(recent.warnings.some((warning) => warning.includes("FRED coverage"))).toBe(false);
    const old = await resolveChartSpecData({ ...spec, viewport: { ...spec.viewport,
      dateWindow: { start: "2020-01-01", end: "2020-06-30" } } }, sources);
    expect(old.series.every((series) => series.points.length === 0)).toBe(true);
    expect(old.warnings.filter((warning) => warning.includes("Earlier dates are unavailable"))).toHaveLength(2);
    expect(old.viewport.start?.toISOString().slice(0, 10)).toBe("2020-01-01");
  });

  test("credit history keeps newer observations when source coverage metadata lags", async () => {
    const spec = buildCustomChartPreset("FRED:BAMLC0A0CM");
    spec.viewport.dateWindow = { start: "2021-09-16", end: "2026-09-16" };
    const data: FredSeriesData = {
      observations: [{ date: "2023-09-18", value: 1.22 }, { date: "2026-09-14", value: 0.8 }],
      info: { id: "BAMLC0A0CM", title: "IG OAS", units: "Percent", frequency: "Daily, Close",
        seasonalAdjustment: "Not Seasonally Adjusted", source: "FRED", notes: "",
        observationStart: "2023-09-12", observationEnd: "2026-09-10" },
    };
    const sources = { loadFredSeries: async () => fredLoad(data) };
    const before = await resolveChartSpecData(spec, sources);
    expect(before.series[0]?.points.at(-1)?.value).toBe(80);
    expect(before.series[0]?.points.at(-1)?.date.toISOString()).toBe("2026-09-14T00:00:00.000Z");
    expect(before.warnings.some((warning) => warning.includes("exact coverage dates are unavailable"))).toBe(true);
    expect(before.warnings.some((warning) => warning.includes("2026-09-10"))).toBe(false);
    data.info = { ...data.info!, observationStart: "2023-09-18", observationEnd: "2026-09-14" };
    const recovered = await resolveChartSpecData(spec, sources);
    expect(recovered.series[0]?.points).toEqual(before.series[0]?.points);
    expect(recovered.warnings.some((warning) => warning.includes("2023-09-18 to 2026-09-14"))).toBe(true);
    expect(recovered.warnings.some((warning) => warning.includes("exact coverage dates are unavailable"))).toBe(false);
  });

  test("economic series state their unit and decimals, and warn of missing vintage dates only when none are served", async () => {
    const spec = buildCustomChartPreset("FRED:DPSSCBW027SBOG,FRED:DGS10,FRED:PAYEMS,FRED:DCOILWTICO,FRED:ICSA,FRED:GDPC1,FRED:DEXBZUS");
    const rows: Record<string, { units: string; observations: FredSeriesData["observations"] }> = {
      // Weekly deposits as served: each value dated by the revision it was last published in.
      DPSSCBW027SBOG: { units: "Billions of U.S. Dollars", observations: [
        { date: "2026-12-02", value: 5711.0823, availableOn: "2026-12-18" },
        { date: "2026-12-09", value: 5723.7547, availableOn: "2026-12-18" },
      ] },
      // A daily rate has no release history: its rows carry a null.
      DGS10: { units: "Percent", observations: [
        { date: "2026-12-17", value: 4.1, availableOn: null }, { date: "2026-12-18", value: 4, availableOn: null },
      ] },
      PAYEMS: { units: "Thousands of Persons", observations: [{ date: "2026-10-01", value: 159104 }, { date: "2026-11-01", value: 159209 }] },
      DCOILWTICO: { units: "Dollars per Barrel", observations: [{ date: "2026-12-14", value: 78.1 }, { date: "2026-12-15", value: 77.73 }] },
      ICSA: { units: "Number", observations: [{ date: "2026-12-05", value: 184000 }, { date: "2026-12-12", value: 181000 }] },
      GDPC1: { units: "Billions of Chained 2017 Dollars", observations: [{ date: "2026-04-01", value: 24500.1 }, { date: "2026-07-01", value: 24665.2 }] },
      DEXBZUS: { units: "Brazilian Reals to One U.S. Dollar", observations: [{ date: "2026-12-10", value: 5.7443 }, { date: "2026-12-11", value: 5.7299 }] },
    };
    const result = await resolveChartSpecData(spec, {
      now: new Date("2026-12-21T00:00:00Z"),
      loadFredSeries: async (request: { seriesId: string }) => fredLoad({
        observations: rows[request.seriesId]!.observations,
        info: { id: request.seriesId, title: request.seriesId, units: rows[request.seriesId]!.units, frequency: "",
          seasonalAdjustment: "", source: "FRED", notes: "" },
      }),
    });
    expect(result.errors).toEqual([]);
    expect(result.series.map((series) => [series.unit, series.unitGroup, series.statedUnit, series.figureDecimals])).toEqual([
      // Four decimals as published read to two at this size; the unit is stated beside the value, never dropped.
      ["billion USD", "economic:billion usd", "billion USD", 2],
      // A rate published as 4.1 and 4 keeps one decimal, and its percent sign says its unit.
      ["%", "percent", undefined, 1],
      ["thousand people", "economic:thousand people", "thousand people", 0],
      // A price says what its currency buys, as a futures price does.
      ["USD/barrel", "economic:usd/barrel", "USD/barrel", 2],
      // A plain count has no unit to state.
      ["Number", "economic:number", undefined, 0],
      // Any scale of a thing reads in the catalog's words, short enough to sit beside a name.
      ["billion chained 2017 USD", "economic:billion chained 2017 usd", "billion chained 2017 USD", 1],
      // An exchange rate's title names its pair: stating it again would crowd the name out of a narrow legend.
      ["Brazilian Reals to One U.S. Dollar", "economic:brazilian reals to one u.s. dollar", undefined, 4],
    ]);
    const deposits = result.series[0]!;
    // The revision date dates the value; the point stays on its period.
    expect(deposits.points.map((point) => [point.date.toISOString().slice(0, 10), point.availableOn, point.availableAt]))
      .toEqual([["2026-12-02", "2026-12-18", undefined], ["2026-12-09", "2026-12-18", undefined]]);
    const vintageWarnings = result.warnings.filter((warning) => warning.includes("FRED vintage dates are unavailable"));
    expect(vintageWarnings.map((warning) => warning.split(":")[0])).toEqual(["DGS10", "PAYEMS", "DCOILWTICO", "ICSA", "GDPC1", "DEXBZUS"]);
  });

  test("qualified price charts retain quote metadata without injecting the fetched snapshot into history", async () => {
    let quoteCalls = 0;
    let financialCalls = 0;
    const history = [{ date: new Date("2026-01-15"), close: 77.53, volume: 1234 }];
    const provider = createTestDataProvider({
      getQuote: async () => { quoteCalls++; return { symbol: "NESN", listingExchangeName: "SWX", currency: "CHF", instrumentType: "EQUITY", price: 999, change: 0, changePercent: 0, lastUpdated: Date.parse("2026-01-16") }; },
      getTickerFinancials: async () => { financialCalls++; return emptyFinancials(); },
      getPriceHistory: async () => history,
      getPriceHistoryForResolution: async () => history,
    });
    const spec = chartSpec({ viewport: { range: "1M", resolution: "1d" }, series: [chartSeries({ source: { kind: "security", instrument: { symbol: "NESN", exchange: "SWX" }, fieldId: "market.close" } })] });
    const cache = new ChartResolveCache();
    const sources = { dataProvider: provider, loadFredSeries: async () => fredLoad(), now: new Date("2026-01-16") };
    const result = await resolveChartSpecData(spec, sources, cache);
    expect(result.series[0]).toMatchObject({ unit: "CHF/share", unitGroup: "price:CHF", volumeUnit: "shares" });
    expect(result.series[0]?.points.map((point) => point.value)).toEqual([77.53]);
    await resolveChartSpecData(spec, sources, cache);
    expect(quoteCalls).toBe(1);
    expect(financialCalls).toBe(0);

    const unavailable = createTestDataProvider({
      // Optional metadata can also fail synchronously in a provider adapter.
      getQuote: () => { throw new Error("Quote temporarily unavailable"); },
      getPriceHistory: async () => history,
      getPriceHistoryForResolution: async () => history,
    });
    const withoutMetadata = await resolveChartSpecData(spec, { ...sources, dataProvider: unavailable });
    expect(withoutMetadata.errors).toEqual([]);
    expect(withoutMetadata.series[0]?.points.map((point) => point.value)).toEqual([77.53]);
    expect(withoutMetadata.series[0]?.unit).toBe("currency");
  });

  test("price history keeps its saved timestamp through chart normalization until a refresh succeeds", async () => {
    const savedAt = Date.parse("2026-01-15T21:01:00Z");
    const history = { points: [{ date: new Date("2026-01-15"), close: 77.53 }], resolution: "1d" as const };
    let offline = true;
    const requests: Array<string | undefined> = [];
    const provider = createTestDataProvider({ getPriceHistoryForResolutionWithMetadata: async (_symbol, _exchange, _range, _resolution, context) => {
      requests.push(context?.cacheMode);
      return offline ? markSavedCopy(history, savedAt, true) : { ...history, points: [{ ...history.points[0]!, close: 78 }] };
    } });
    const spec = chartSpec({ viewport: { range: "1M", resolution: "1d" }, series: [chartSeries({ source: { kind: "security",
      instrument: { symbol: "GLD", exchange: "ARCA" }, fieldId: "market.close" } })] });
    const sources = { dataProvider: provider, loadFredSeries: async () => fredLoad(), now: new Date("2026-01-16") };
    const held = await resolveChartSpecData(spec, sources, new ChartResolveCache(), { refreshHistory: true });
    expect(held.savedAt).toBe(savedAt);
    expect(held.series[0]?.points[0]?.value).toBe(77.53);
    offline = false;
    const recovered = await resolveChartSpecData(spec, sources, new ChartResolveCache(), { refreshHistory: true });
    expect(recovered.savedAt).toBeUndefined();
    expect(recovered.series[0]?.points[0]?.value).toBe(78);
    expect(requests).toEqual(["refresh", "refresh"]);
  });

  test("a series drawn in a ticker's price shares that price's axis instead of taking a scale of its own", async () => {
    const history = [
      { date: new Date("2026-01-14"), close: 75, volume: 10 },
      { date: new Date("2026-01-15"), close: 77.53, volume: 12 },
    ];
    const provider = createTestDataProvider({
      getQuote: async () => ({ symbol: "NESN", listingExchangeName: "SWX", currency: "CHF", instrumentType: "EQUITY", price: 77.53, change: 0, changePercent: 0, lastUpdated: Date.parse("2026-01-16") }),
      getTickerFinancials: async () => emptyFinancials(),
      getPriceHistory: async () => history,
      getPriceHistoryForResolution: async () => history,
    });
    const line = (id: string, priceOf?: string) => async () => ({
      id, label: id, color: "#fff", unit: "currency", unitGroup: "series:currency", ...(priceOf ? { priceOf } : {}),
      nativeFrequency: "daily" as const, dataShape: "scalar" as const, style: "line" as const, transform: "raw" as const,
      axis: "left" as const, panelId: "main", interpolation: "none" as const,
      points: [{ date: new Date("2026-01-15"), observedAt: new Date("2026-01-15"), value: 76 }],
    });
    const spec = chartSpec({
      viewport: { range: "1M", resolution: "1d" },
      series: [
        chartSeries({ id: "price", source: { kind: "security", instrument: { symbol: "NESN", exchange: "SWX" }, fieldId: "market.close" } }),
        chartSeries({ id: "average", source: { kind: "capability", capabilityId: "lab", seriesId: "avg/NESN%3ASWX" }, axis: "auto" }),
      ],
    });
    const sources = { dataProvider: provider, loadFredSeries: async () => fredLoad(), now: new Date("2026-01-16") };
    const over = await resolveChartSpecData(spec, { ...sources, resolveCapabilitySeries: line("avg", "NESN:SWX") });
    expect(over.series.map((entry) => [entry.id, entry.unitGroup, entry.axis])).toEqual([
      ["price", "price:CHF", "left"],
      ["average", "price:CHF", "left"],
    ]);
    expect(over.warnings.filter((warning) => warning.includes("axis"))).toEqual([]);
    // Without priceOf, a series in an unknown currency keeps its own scale on the other axis.
    const apart = await resolveChartSpecData(spec, { ...sources, resolveCapabilitySeries: line("avg") });
    expect(apart.series[1]).toMatchObject({ unitGroup: "series:currency", axis: "right" });
  });

  test("seeds study series so their panels survive the wait for real data", async () => {
    const date = new Date("2026-01-05T00:00:00.000Z");
    const seeded = seedChartResolutionResult(
      chartSpec({
        viewport: { range: "1M", resolution: "auto" },
        panels: [{ id: "main" }, { id: "volume" }],
        series: [chartSeries({
          source: {
            kind: "security",
            instrument: { symbol: "TEST", exchange: "NASDAQ" },
            fieldId: "market.ohlcv",
          },
          style: "candles",
        })],
        studies: [{
          id: "volume",
          kind: "volume",
          inputSeriesIds: ["price"],
          parameters: {},
          panelId: "volume",
          axis: "left",
        }],
      }),
      new Map([[
        chartQuoteOverrideKeyForSource({
          kind: "security",
          instrument: { symbol: "TEST", exchange: "NASDAQ" },
          fieldId: "market.ohlcv",
        }),
        [{ date, open: 10, high: 12, low: 9, close: 11, volume: 5_000 }],
      ]]),
    );

    const volume = seeded?.series.find((entry) => entry.panelId === "volume");
    expect(volume?.points.map((point) => point.value)).toEqual([5_000]);
    expect(seeded?.bufferedSeries?.find((entry) => entry.panelId === "volume")?.points).toHaveLength(1);
  });

  test("a currency-only live quote still loads security type without replacing its price", async () => {
    let quoteCalls = 0;
    let financialCalls = 0;
    const source = { kind: "security" as const, instrument: { symbol: "NVDA", exchange: "XNAS" }, fieldId: "market.close" };
    const history = [{ date: new Date("2026-01-15T14:30:00Z"), close: 77.53, volume: 1234 }];
    const provider = createTestDataProvider({
      getQuote: async () => { quoteCalls++; return { symbol: "NVDA", listingExchangeName: "NASDAQ", currency: "USD", instrumentType: "Common Stock", price: 999, change: 0, changePercent: 0, lastUpdated: Date.parse("2026-01-16T16:00:00Z") }; },
      getTickerFinancials: async () => { financialCalls++; return emptyFinancials(); },
      getPriceHistory: async () => history,
      getPriceHistoryForResolution: async () => history,
    });
    const spec = chartSpec({ viewport: { range: "1M", resolution: "1d" }, series: [chartSeries({ source })],
      studies: [{ id: "volume", kind: "volume", inputSeriesIds: ["price"], parameters: {}, panelId: "main", axis: "left" }] });
    const sources = { dataProvider: provider, loadFredSeries: async () => fredLoad(), now: new Date("2026-01-16T16:00:00Z"),
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source), { symbol: "NVDA", currency: "USD", price: 78, change: 0, changePercent: 0, lastUpdated: Date.parse("2026-01-16T16:00:00Z") }]]) };
    const cache = new ChartResolveCache();
    const result = await resolveChartSpecData(spec, sources, cache);
    expect(result.series[0]).toMatchObject({ unit: "USD/share", volumeUnit: "shares" });
    expect(result.series.find((series) => series.id === "volume")?.unit).toBe("shares");
    expect(result.series[0]?.points.map((point) => point.value)).toEqual([77.53, 78]);
    expect(result.warnings.some((warning) => warning.includes("Volume unit unknown"))).toBe(false);
    await resolveChartSpecData(spec, sources, cache);
    expect(quoteCalls).toBe(1);
    expect(financialCalls).toBe(0);
  });

  test("direct volume fields and volume studies retain established units without labeling crypto volume as shares", async () => {
    for (const [instrumentType, expectedUnit] of [["EQUITY", "shares"], ["Common Stock", "shares"], ["FUTURE", "contracts"], ["CRYPTOCURRENCY", ""], [undefined, ""]] as const) {
      const history = [{ date: new Date("2026-01-15"), close: 1, volume: 1234 }];
      const financials = { ...emptyFinancials(), quote: { symbol: "TEST", currency: "USD", price: 1, change: 0, changePercent: 0, lastUpdated: Date.parse("2026-01-15"), instrumentType }, priceHistory: history };
      const provider = createTestDataProvider({
        getQuote: async () => financials.quote,
        getTickerFinancials: async () => financials,
        getPriceHistory: async () => history,
        getPriceHistoryForResolution: async () => history,
      });
      const result = await resolveChartSpecData(chartSpec({
        viewport: { range: "1M", resolution: "1d" },
        series: [chartSeries({ id: "direct", source: { kind: "security", instrument: { symbol: "TEST" }, fieldId: "market.volume" } }), chartSeries({ id: "price", source: { kind: "security", instrument: { symbol: "TEST" }, fieldId: "market.close" } })],
        studies: [{ id: "volume", kind: "volume", inputSeriesIds: ["price"], parameters: {}, panelId: "main", axis: "left" }],
      }), { dataProvider: provider, loadFredSeries: async () => fredLoad(), now: new Date("2026-01-16") });
      for (const id of ["direct", "volume"]) {
        expect(result.series.find((entry) => entry.id === id)?.unit).toBe(expectedUnit);
        expect(result.series.find((entry) => entry.id === id)?.points.map((point) => point.value)).toEqual([1234]);
      }
      expect(result.warnings.some((warning) => warning.includes("Volume unit unknown"))).toBe(!expectedUnit);
    }
  });

  test("an index's volume keeps its bars as its members' volume without a unit warning, and other types warn only where the unit is unknown", async () => {
    const volumeOf = async (symbol: string, instrumentType: string | undefined, volume = 1234, exchange?: string) => {
      const history = [{ date: new Date("2026-01-14"), close: 1, volume }, { date: new Date("2026-01-15"), close: 1, volume }];
      const quote = { symbol, currency: "USD", price: 1, change: 0, changePercent: 0, lastUpdated: Date.parse("2026-01-15"), instrumentType };
      const financials = { ...emptyFinancials(), quote, priceHistory: history };
      const provider = createTestDataProvider({
        getQuote: async () => quote,
        getTickerFinancials: async () => financials,
        getPriceHistory: async () => history,
        getPriceHistoryForResolution: async () => history,
      });
      const instrument = { symbol, ...(exchange ? { exchange } : {}) };
      const sources = { dataProvider: provider, loadFredSeries: async () => fredLoad(), now: new Date("2026-01-16") };
      const viewport = { range: "1M" as const, resolution: "1d" as const };
      // The chart's own volume panel, and a volume series added by hand.
      const charted = await resolveChartSpecData(chartSpec({
        viewport,
        series: [chartSeries({ id: "price", source: { kind: "security", instrument, fieldId: "market.close" } })],
        studies: [{ id: "volume", kind: "volume", inputSeriesIds: ["price"], parameters: {}, panelId: "main", axis: "left" }],
      }), sources);
      const added = await resolveChartSpecData(chartSpec({
        viewport,
        series: [chartSeries({ id: "direct", source: { kind: "security", instrument, fieldId: "market.volume" } })],
      }), sources);
      const warned = (result: { warnings: string[] }) => result.warnings.some((warning) => warning.includes("Volume unit unknown"));
      return {
        direct: added.series.find((entry) => entry.id === "direct"),
        study: charted.series.find((entry) => entry.id === "volume"),
        warned: warned(charted) || warned(added),
      };
    };

    // A quote typed INDEX, and a listing named like one before any type is known.
    for (const [instrumentType, exchange] of [["INDEX", "HKSE"], ["IND", undefined], [undefined, "HKSE"]] as const) {
      const index = await volumeOf("^HSI", instrumentType, 1234, exchange);
      expect(index.study).toMatchObject({ label: "Members' volume", unit: "" });
      expect(index.study?.points.map((point) => point.value)).toEqual([1234, 1234]);
      expect(index.direct).toMatchObject({ unit: "", warning: undefined });
      expect(index.direct?.label).toMatch(/^\^HSI(:HKSE)? Members' volume$/);
      expect(index.warned).toBe(false);
    }

    // Types the display table misses still name shares or contracts.
    for (const [symbol, instrumentType, unit] of [["O", "REIT", "shares"], ["PDI", "CLOSEDEND", "shares"], ["ES", "CONTFUT", "contracts"], ["GC=F", undefined, "contracts"]] as const) {
      const known = await volumeOf(symbol, instrumentType);
      expect([known.study?.unit, known.direct?.unit, known.warned]).toEqual([unit, unit, false]);
    }

    // The unit is unknown for a coin, a bond or an untyped listing, and says so.
    for (const [symbol, instrumentType] of [["BTC-USD", "CRYPTOCURRENCY"], ["US912828", "BOND"], ["FOO", undefined]] as const) {
      const unknown = await volumeOf(symbol, instrumentType);
      expect(unknown.study).toMatchObject({ label: "Volume", unit: "" });
      expect(unknown.direct?.warning).toBe("Volume unit unknown.");
      expect(unknown.warned).toBe(true);
    }

    // A coin's bars from Gloom Cloud say what their volume counts: the value traded in the price's currency, said as
    // its unit and never warned about ("Volume unit unknown: USDT-USD:CCC Price." read over the crypto board).
    {
      const history = [{ date: new Date("2026-01-14"), close: 1, volume: 5e9, volumeBasis: "aggregate" },
        { date: new Date("2026-01-15"), close: 1, volume: 6e9, volumeBasis: "aggregate" }];
      const quote = { symbol: "USDT-USD", currency: "USD", price: 1, change: 0, changePercent: 0, lastUpdated: Date.parse("2026-01-15"), instrumentType: "CRYPTOCURRENCY" };
      const provider = createTestDataProvider({
        getQuote: async () => quote,
        getTickerFinancials: async () => ({ ...emptyFinancials(), quote, priceHistory: history }),
        getPriceHistory: async () => history,
        getPriceHistoryForResolution: async () => history,
      });
      const result = await resolveChartSpecData(chartSpec({
        viewport: { range: "1M", resolution: "1d" },
        series: [chartSeries({ id: "price", source: { kind: "security", instrument: { symbol: "USDT-USD" }, fieldId: "market.ohlcv" } })],
        studies: [{ id: "volume", kind: "volume", inputSeriesIds: ["price"], parameters: {}, panelId: "main", axis: "left" }],
      }), { dataProvider: provider, loadFredSeries: async () => fredLoad(), now: new Date("2026-01-16") });
      expect(result.series.find((entry) => entry.id === "volume")?.unit).toBe("USD");
      expect(result.warnings.filter((warning) => warning.includes("Volume unit"))).toEqual([]);
    }

    // A series with no volume to read (spot FX counts none) has no unit to warn about.
    const flat = await volumeOf("EURUSD=X", "CURRENCY", 0);
    expect(flat.direct?.warning).toBeUndefined();
    expect(flat.warned).toBe(false);
  });

  test("cached history honors the visible date range before the network resolves", () => {
    const source = { kind: "security" as const, instrument: { symbol: "TEST", exchange: "NASDAQ" }, fieldId: "market.close" };
    const history = ["2021-01-01", "2026-08-01", "2026-08-15", "2026-09-10"].map((day, i) => ({
      date: new Date(`${day}T00:00:00Z`), close: 100 + i, volume: 1_000 + i,
    }));
    const seeded = seedChartResolutionResult(chartSpec({
      viewport: { range: "1M", resolution: "auto" },
      series: [chartSeries({ source, transform: "percent" })],
    }), new Map([[chartQuoteOverrideKeyForSource(source), history]]));
    expect(seeded?.viewport?.start.toISOString()).toBe("2026-08-10T00:00:00.000Z");
    expect(seeded?.viewport?.end.toISOString()).toBe("2026-09-10T00:00:00.000Z");
    expect(seeded?.series[0]?.points.map((p) => p.date.toISOString().slice(0, 10))).toEqual(["2026-08-15", "2026-09-10"]);
    expect(seeded?.series[0]?.points[0]?.value).toBe(0);
    expect(seeded?.bufferedSeries?.[0]?.points).toHaveLength(4);
  });

  test("a point-limited seed exposes a viewport only for an explicit date window", () => {
    const source = { kind: "security" as const, instrument: { symbol: "TEST", exchange: "NASDAQ" }, fieldId: "market.close" };
    const history = ["2026-08-01", "2026-08-15", "2026-09-10"].map((day, index) => ({
      date: new Date(`${day}T00:00:00Z`), close: 100 + index,
    }));
    const cached = new Map([[chartQuoteOverrideKeyForSource(source), history]]);
    const spec = chartSpec({ viewport: { range: "1Y", resolution: "auto", maxPoints: 2 }, series: [chartSeries({ source })] });
    const seed = seedChartResolutionResult(spec, cached);
    expect(seed?.series[0]?.points).toHaveLength(2);
    expect(seed?.viewport).toBeUndefined();
    expect(seed?.bufferedSeries).toBeUndefined();
    const explicit = seedChartResolutionResult({ ...spec, viewport: {
      ...spec.viewport, dateWindow: { start: "2026-08-01", end: "2026-09-10" },
    } }, cached);
    expect(explicit?.viewport?.start.toISOString()).toBe("2026-08-01T00:00:00.000Z");
    expect(explicit?.viewport?.end.toISOString()).toBe("2026-09-10T23:59:59.999Z");
  });

  test("stale cached observations cannot move a current preset window into the past", () => {
    const source = { kind: "security" as const, instrument: { symbol: "TEST" }, fieldId: "market.close" };
    const cached = new Map([[chartQuoteOverrideKeyForSource(source), [{ date: new Date("2026-08-31T00:00:00Z"), close: 100 }]]]);
    const result = seedChartResolutionResult(chartSpec({ viewport: { range: "1M", resolution: "auto" },
      series: [chartSeries({ source })] }), cached, new Date("2026-09-10T18:00:00Z"));
    expect(result?.viewport).toEqual({ start: new Date("2026-08-10T18:00:00Z"), end: new Date("2026-09-10T18:00:00Z") });
  });

  test("keeps study output over the whole buffered history its base series carries", async () => {
    const history = Array.from({ length: 900 }, (_, day) => {
      const date = new Date(Date.UTC(2024, 0, 1) + day * 86_400_000);
      return date.getUTCDay() === 0 || date.getUTCDay() === 6
        ? null
        : { date, open: 100, high: 101, low: 99, close: 100 + (day % 7), volume: 1_000 + day };
    }).filter((point): point is NonNullable<typeof point> => point !== null);
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [{ resolution: "1d", maxRange: "ALL" }],
      getPriceHistoryForResolution: async () => history,
      getDetailedPriceHistory: async () => history,
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1Y", resolution: "1d" },
      panels: [{ id: "main" }, { id: "volume", label: "Volume", height: 0.24 }],
      series: [chartSeries({
        source: {
          kind: "security",
          instrument: { symbol: "TEST", exchange: "NASDAQ" },
          fieldId: "market.close",
        },
      })],
      studies: [{
        id: "volume",
        kind: "volume",
        inputSeriesIds: ["price"],
        parameters: {},
        panelId: "volume",
        axis: "left",
      }],
    });
    const sources = {
      dataProvider: provider,
      now: new Date("2026-06-15T00:00:00.000Z"),
      loadFredSeries: async () => fredLoad(),
    };
    const cache = new ChartResolveCache();

    await resolveChartSpecData(spec, sources, cache);
    // Panning back accumulates older bars into the buffer. The study has to
    // follow, or it empties out wherever the base series has already been.
    const panned = await resolveChartSpecData(spec, sources, cache, {
      requestViewport: {
        start: new Date("2024-02-01T00:00:00.000Z"),
        end: new Date("2024-08-01T00:00:00.000Z"),
      },
    });

    const span = (id: string) => {
      const entry = panned.bufferedSeries?.find((candidate) => candidate.id === id);
      return entry && entry.points.length > 0
        ? {
            first: entry.points[0]!.date.toISOString(),
            last: entry.points.at(-1)!.date.toISOString(),
          }
        : null;
    };
    expect(span("volume")).toEqual(span("price"));
  });

  test("routes futures and Treasury aliases through the existing market and FRED pipelines", async () => {
    const marketRequests: string[] = [];
    const fredRequests: string[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getPriceHistoryForResolution: async (symbol) => {
        marketRequests.push(symbol);
        return [{ date: new Date("2026-02-01T00:00:00Z"), close: 6_100 }];
      },
    });

    const result = await resolveChartSpecData(
      buildCustomChartPreset("FUT:ES, UST:10Y"),
      {
        dataProvider: provider,
        now: new Date("2026-03-01T00:00:00Z"),
        loadFredSeries: async ({ seriesId }) => {
          fredRequests.push(seriesId);
          return fredLoad({
            observations: [{ date: "2026-02-01", value: 4.25 }],
            info: null,
          });
        },
      },
    );

    expect(result.errors).toEqual([]);
    expect(marketRequests).toEqual(["ES=F"]);
    expect(fredRequests).toEqual(["DGS10"]);
    expect(result.series.map((series) => series.points[0]?.value ?? series.points[0]?.close))
      .toEqual([6_100, 4.25]);
  });

  test("keeps missing capability series visible with a useful error and resolves them through the injected boundary", async () => {
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1M", resolution: "auto" },
      series: [chartSeries({
        id: "plugin-series",
        source: { kind: "capability", capabilityId: "charts.test", seriesId: "one" },
        style: "area",
        axis: "auto",
      })],
    });
    const sources = { dataProvider: null, loadFredSeries: async () => fredLoad(), now: new Date("2026-02-01") };
    const missing = await resolveChartSpecData(spec, sources);
    expect(missing.series).toHaveLength(1);
    expect(missing.series[0]?.points).toEqual([]);
    expect(missing.errors[0]).toContain('CAP:charts.test:one is not covered: no chart series is called "charts.test:one".');

    const resolved = await resolveChartSpecData(spec, {
      ...sources,
      resolveCapabilitySeries: async () => ({
        id: "provider-id",
        label: "Provider Label",
        color: "#fff",
        unit: "value",
        unitGroup: "value",
        nativeFrequency: "daily",
        dataShape: "scalar",
        style: "line",
        transform: "raw",
        axis: "left",
        panelId: "provider",
        interpolation: "none",
        points: [{ date: new Date("2026-01-15"), observedAt: new Date("2026-01-15"), value: 42 }],
      }),
    });
    expect(resolved.errors).toEqual([]);
    expect(resolved.series[0]).toMatchObject({ id: "plugin-series", style: "area", panelId: "main" });
    expect(resolved.series[0]?.points[0]?.value).toBe(42);
  });

  test("a log scale that hides values names the series, never the panel's id", async () => {
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1M", resolution: "auto" },
      panels: [{ id: "main", scale: "log" }],
      series: [chartSeries({ id: "plugin-series", source: { kind: "capability", capabilityId: "charts.test", seriesId: "one" } })],
    });
    const result = await resolveChartSpecData(spec, {
      dataProvider: null,
      loadFredSeries: async () => fredLoad(),
      now: new Date("2026-02-01"),
      resolveCapabilitySeries: async () => ({
        id: "provider-id", label: "Provider Label", color: "#fff", unit: "value", unitGroup: "value", nativeFrequency: "daily",
        dataShape: "scalar", style: "line", transform: "raw", axis: "left", panelId: "main", interpolation: "none",
        points: [0, 5].map((value, day) => ({ date: new Date(Date.UTC(2026, 0, 10 + day)), observedAt: new Date(Date.UTC(2026, 0, 10 + day)), value })),
      }),
    });
    expect(result.warnings).toContain("Provider Label: 1 non-positive observation is hidden on the logarithmic scale.");
  });

  test("keeps a panned dataset loaded to its newest observation, so the view can go back to it", async () => {
    // A daily series published days late, served only for the dates asked, as the map's series route does.
    const newest = Date.parse("2026-02-26T00:00:00.000Z");
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1M", resolution: "auto" },
      series: [chartSeries({
        id: "plugin-series",
        source: { kind: "capability", capabilityId: "charts.test", seriesId: "provider/series" },
      })],
    });
    const requested: ChartSpec["viewport"][] = [];
    const cache = new ChartResolveCache();
    const sources = {
      dataProvider: null,
      loadFredSeries: async () => fredLoad(),
      now: new Date("2026-03-01T00:00:00.000Z"),
      resolveCapabilitySeries: async (_source: any, viewport: ChartSpec["viewport"]) => {
        requested.push(viewport);
        const from = Date.parse(viewport.dateWindow!.start.slice(0, 10));
        const to = Math.min(Date.parse(viewport.dateWindow!.end.slice(0, 10)), newest);
        const points = [];
        for (let time = from; time <= to; time += 86_400_000) points.push({ date: new Date(time), observedAt: new Date(time), value: 1 });
        return {
          id: "provider",
          label: "Provider",
          color: "#ffffff",
          unit: "value",
          unitGroup: "value",
          nativeFrequency: "daily" as const,
          dataShape: "scalar" as const,
          style: "line" as const,
          transform: "raw" as const,
          axis: "left" as const,
          panelId: "main",
          interpolation: "none" as const,
          points,
        };
      },
    };
    const rangeWindow = { start: "2026-02-01T00:00:00.000Z", end: "2026-03-01T00:00:00.000Z" };
    const olderViewport = { start: new Date("2026-01-01T00:00:00.000Z"), end: new Date("2026-01-08T12:00:00.000Z") };
    const zoomedViewport = { start: new Date("2026-02-03T00:00:00.000Z"), end: new Date("2026-02-10T12:00:00.000Z") };

    const panned = await resolveChartSpecData(spec, sources, cache, { requestViewport: olderViewport });
    const zoomed = await resolveChartSpecData(spec, sources, cache, { requestViewport: zoomedViewport });
    await resolveChartSpecData(spec, sources, cache, { requestViewport: olderViewport });

    // The view stays where the user put it; the series runs on to the newest observation.
    expect(panned.viewport).toEqual(olderViewport);
    expect(panned.series[0]?.points.at(-1)?.date.toISOString()).toBe("2026-01-08T00:00:00.000Z");
    expect(panned.bufferedSeries?.[0]?.points.at(-1)?.date.getTime()).toBe(newest);
    expect(zoomed.viewport).toEqual(zoomedViewport);
    expect(zoomed.bufferedSeries?.[0]?.points.at(-1)?.date.getTime()).toBe(newest);
    expect(requested.map((viewport) => viewport.dateWindow)).toEqual([
      { start: olderViewport.start.toISOString(), end: rangeWindow.end },
      rangeWindow,
    ]);
    expect(chartSeriesSourceKey({ kind: "capability", capabilityId: "a", seriesId: "b:c" }))
      .not.toBe(chartSeriesSourceKey({ kind: "capability", capabilityId: "a-b", seriesId: "c" }));
  });

  test("derives Auto fetch resolution from the finest explicit market period", async () => {
    const cases = [
      { range: "ALL" as const, periods: ["daily", "monthly"] as const, expected: "1d" },
      { range: "ALL" as const, periods: ["weekly", "monthly"] as const, expected: "1wk" },
      { range: "1Y" as const, periods: ["monthly"] as const, expected: "1d" },
    ];

    for (const scenario of cases) {
      const requestedResolutions: string[] = [];
      const provider = createTestDataProvider({
        getTickerFinancials: async () => emptyFinancials(),
        getPriceHistoryForResolution: async (_symbol, _exchange, _range, resolution) => {
          requestedResolutions.push(resolution);
          return [{ date: new Date("2025-01-07T16:00:00Z"), close: 100 }];
        },
      });
      const spec: ChartSpec = chartSpec({
        viewport: { range: scenario.range, resolution: "auto" },
        series: scenario.periods.map((period, index) => (chartSeries({
          id: `price-${index}`,
          source: {
            kind: "security" as const,
            instrument: { symbol: `TEST${index}` },
            fieldId: "market.close",
            period,
          },
          style: "line" as const,
          transform: "raw" as const,
          axis: "left" as const,
          interpolation: "none" as const,
        }))),
      });

      const result = await resolveChartSpecData(spec, {
        dataProvider: provider,
        now: new Date("2025-01-08T00:00:00Z"),
        loadFredSeries: async () => fredLoad(),
      });

      expect(result.errors).toEqual([]);
      expect(new Set(requestedResolutions)).toEqual(new Set([scenario.expected]));
    }
  });

  test("skips financials and broker resolution support for ohlcv charts with an exchange", async () => {
    let financialCalls = 0;
    let resolveSupport: (() => void) | null = null;
    const supportGate = new Promise<void>((resolve) => {
      resolveSupport = resolve;
    });
    const provider = createTestDataProvider({
      getTickerFinancials: async () => {
        financialCalls += 1;
        return emptyFinancials();
      },
      getChartResolutionSupport: async () => {
        await supportGate;
        return [{ resolution: "1d" as const, maxRange: "5Y" as const }];
      },
      getPriceHistoryForResolution: async () => [
        { date: new Date("2025-01-07T16:00:00Z"), close: 100 },
      ],
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "5Y", resolution: "auto" },
      series: [chartSeries({
        source: {
          kind: "security",
          instrument: { symbol: "TEST", exchange: "NASDAQ" },
          fieldId: "market.ohlcv",
        },
        style: "candles",
      })],
    });

    const result = await Promise.race([
      resolveChartSpecData(spec, {
        dataProvider: provider,
        now: new Date("2025-01-08T00:00:00Z"),
        loadFredSeries: async () => fredLoad(),
      }),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("hung waiting for broker resolution support")), 200);
      }),
    ]);

    expect(financialCalls).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.series[0]?.points).toHaveLength(1);
    resolveSupport?.();
  });

  test("does not relabel provider-default history as a manually requested resolution", async () => {
    let genericHistoryCalls = 0;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getPriceHistoryForResolution: async () => [],
      getPriceHistory: async () => {
        genericHistoryCalls += 1;
        return [{ date: new Date("2025-01-07T16:00:00Z"), close: 100 }];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1W", resolution: "5m" },
      series: [chartSeries({
        source: { kind: "security", instrument: { symbol: "TEST" }, fieldId: "market.close" },
      })],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2025-01-08T00:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    expect(genericHistoryCalls).toBe(0);
    // The series keeps its legend slot with no observations so the chart and the
    // series editor agree on what the user added.
    expect(result.series.map((entry) => [entry.id, entry.points.length])).toEqual([["price", 0]]);
    expect(result.errors).toEqual([
      "TEST: Requested 5m price history is unavailable for TEST.",
    ]);
  });

  test("Auto tries supported coarser intervals in order when the requested bars are behind", async () => {
    const asked: string[] = [];
    const provider = createTestDataProvider({
      getChartResolutionSupport: () => [
        { resolution: "1d", maxRange: "ALL" }, { resolution: "1h", maxRange: "3M" },
        { resolution: "30m", maxRange: "1M" }, { resolution: "15m", maxRange: "1M" },
      ],
      getPriceHistoryForResolution: async (_symbol, _exchange, _range, resolution) => {
        asked.push(resolution);
        if (resolution === "15m") throw new Error("Latest history for TEST is behind");
        if (resolution === "30m") return [];
        return [{ date: new Date("2026-07-30T15:00:00Z"), close: 100 }];
      },
    });
    const result = await resolveChartSpecData(buildPriceChartPreset("TEST:NASDAQ", "1M"), {
      dataProvider: provider, now: new Date("2026-07-30T16:00:00Z"), loadFredSeries: async () => fredLoad(),
    }, undefined, { awaitResolutionSupport: true });
    expect(asked.slice(0, 3)).toEqual(["15m", "30m", "1h"]);
    expect(asked).not.toContain("1d");
    expect(result.errors).toEqual([]);
    expect(result.resolution).toBe("1h");
  });

  test("falls back from an unsupported manual interval while exposing source capabilities", async () => {
    const requestedResolutions: string[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [
        { resolution: "15m", maxRange: "1M" },
        { resolution: "1h", maxRange: "3M" },
      ],
      getPriceHistoryForResolution: async (_symbol, _exchange, _range, resolution) => {
        requestedResolutions.push(resolution);
        return [{ date: new Date("2026-07-30T15:00:00Z"), close: 100 }];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1M", resolution: "45m" },
      series: [chartSeries({
        source: {
          kind: "security",
          instrument: { symbol: "TEST", exchange: "NASDAQ" },
          fieldId: "market.close",
        },
      })],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2026-07-30T16:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    expect(requestedResolutions).toEqual(["15m"]);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toContain(
      "45M data is unavailable for this range. Auto resolution was used instead.",
    );
    expect(result.resolutionSupport).toEqual([
      { resolution: "15m", maxRange: "1M" },
      { resolution: "1h", maxRange: "3M" },
    ]);
  });

  test("a 4h chart asks its source for hourly bars and draws them four at a time from the open", async () => {
    const requestedResolutions: string[] = [];
    const session = (day: string) => Array.from({ length: 7 }, (_, index) => ({
      date: new Date(Date.parse(`${day}T13:30:00Z`) + index * 3_600_000),
      open: 100 + index, high: 101 + index, low: 99 + index, close: 100.5 + index, volume: 10,
    }));
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [{ resolution: "1h", maxRange: "1Y" }, { resolution: "1d", maxRange: "5Y" }],
      getPriceHistoryForResolution: async (_symbol, _exchange, _range, resolution) => {
        requestedResolutions.push(resolution);
        return [...session("2026-10-15"), ...session("2026-10-16")];
      },
    });
    const spec = (resolution: ChartSpec["viewport"]["resolution"]): ChartSpec => chartSpec({
      viewport: { range: "1W", resolution },
      series: [chartSeries({ source: { kind: "security", instrument: { symbol: "AAPL", exchange: "NASDAQ" }, fieldId: "market.close" } })],
    });
    const sources = { dataProvider: provider, now: new Date("2026-10-16T21:00:00Z"), loadFredSeries: async () => fredLoad() };

    const result = await resolveChartSpecData(spec("4h"), sources);
    expect(requestedResolutions).toEqual(["1h"]);
    expect(result.barSize).toBe("4h");
    const [price] = result.series;
    expect(price?.barSize).toBe("4h");
    expect(price?.timeBasis?.cadenceMs).toBe(4 * 3_600_000);
    expect(price?.points.map((point) => [point.date.toISOString(), point.value])).toEqual([
      ["2026-10-15T13:30:00.000Z", 103.5], ["2026-10-15T17:30:00.000Z", 106.5],
      ["2026-10-16T13:30:00.000Z", 103.5], ["2026-10-16T17:30:00.000Z", 106.5],
    ]);

    // A source without hourly bars cannot build them: the chart says so and draws Auto.
    const daily = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [{ resolution: "1d", maxRange: "5Y" }],
      getPriceHistoryForResolution: async () => session("2026-10-16").slice(0, 1),
    });
    const fallback = await resolveChartSpecData(spec("4h"), { ...sources, dataProvider: daily });
    expect(fallback.barSize).toBeUndefined();
    expect(fallback.warnings).toContain("4H data is unavailable for this range. Auto resolution was used instead.");
  });

  test("a plugin series on a 4h chart is asked for the hourly bars the chart builds from, the 4h size and the chart's session", async () => {
    const asked: Array<{ viewport: ChartSpec["viewport"]; barSize?: string }> = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [{ resolution: "1h", maxRange: "1Y" }, { resolution: "1d", maxRange: "5Y" }],
      getPriceHistoryForResolution: async () => Array.from({ length: 7 }, (_, index) => ({
        date: new Date(Date.parse("2026-10-16T13:30:00Z") + index * 3_600_000), open: 100, high: 101, low: 99, close: 100.5, volume: 10,
      })),
    });
    const result = await resolveChartSpecData(chartSpec({
      viewport: { range: "1W", resolution: "4h", extendedHours: true, totalReturn: true },
      series: [
        chartSeries({ source: { kind: "security", instrument: { symbol: "AAPL", exchange: "NASDAQ" }, fieldId: "market.close" } }),
        chartSeries({ id: "plugin", source: { kind: "capability", capabilityId: "charts.test", seriesId: "close/AAPL" } }),
      ],
    }), {
      dataProvider: provider, now: new Date("2026-10-16T21:00:00Z"), loadFredSeries: async () => fredLoad(),
      resolveCapabilitySeries: async (_source, viewport, _spec, barSize) => {
        asked.push({ viewport, ...(barSize ? { barSize } : {}) });
        return { id: "plugin", label: "Plugin", color: "#fff", unit: "value", unitGroup: "value", nativeFrequency: "auto", dataShape: "scalar",
          style: "line", transform: "raw", axis: "left", panelId: "main", interpolation: "none", points: [] };
      },
    });
    expect(result.errors).toEqual([]);
    expect(result.barSize).toBe("4h");
    // Only what a chart-series request carries: a total return is the chart's securities' own.
    expect(asked).toEqual([{
      viewport: { range: "1W", resolution: "1h", dateWindow: expect.objectContaining({ start: expect.any(String) }), extendedHours: true },
      barSize: "4h",
    }]);
  });

  test("picks a supported interval when the range preset is unsupported", async () => {
    const requestedResolutions: string[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [
        { resolution: "5m", maxRange: "1W" },
        { resolution: "15m", maxRange: "1M" },
        { resolution: "1h", maxRange: "3M" },
      ],
      getPriceHistoryForResolution: async (_symbol, _exchange, _range, resolution) => {
        requestedResolutions.push(resolution);
        if (resolution === "1m") throw new Error("1m unsupported");
        return [{ date: new Date("2026-07-30T15:00:00Z"), close: 100 }];
      },
    });
    const series = chartSeries({
      source: {
        kind: "security",
        instrument: { symbol: "NVDA", exchange: "XNAS" },
        fieldId: "market.ohlcv",
      },
      style: "candles",
    });
    const sources = {
      dataProvider: provider,
      now: new Date("2026-07-30T16:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    };
    const cache = new ChartResolveCache();

    // GIP opens on a hard 1m interval; the provider only serves 5m and coarser.
    const manual = await resolveChartSpecData(
      chartSpec({ viewport: { range: "1D", resolution: "1m" }, series: [series] }),
      sources,
      cache,
    );
    expect(manual.errors).toEqual([]);
    expect(manual.warnings).toContain(
      "1M data is unavailable for this range. Auto resolution was used instead.",
    );

    // The pane then flips the spec to Auto, reusing the same cache.
    const auto = await resolveChartSpecData(
      chartSpec({ viewport: { range: "1D", resolution: "auto" }, series: [series] }),
      sources,
      cache,
    );
    expect(auto.errors).toEqual([]);
    expect(auto.resolution).toBe("5m");
    expect(new Set(requestedResolutions)).toEqual(new Set(["5m"]));
  });

  test("price-only charts paint with a placeholder list, then adopt the source's real intervals", async () => {
    let resolveSupport: ((value: Array<{ resolution: "1m" | "5m" | "30m" | "1d"; maxRange: "1W" | "1M" | "6M" | "5Y" }>) => void) | null = null;
    const supportGate = new Promise<Array<{ resolution: "1m" | "5m" | "30m" | "1d"; maxRange: "1W" | "1M" | "6M" | "5Y" }>>((resolve) => {
      resolveSupport = resolve;
    });
    const requestedResolutions: string[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => supportGate,
      getPriceHistoryForResolution: async (_symbol, _exchange, _range, resolution) => {
        requestedResolutions.push(resolution);
        return [{ date: new Date("2026-07-30T15:00:00Z"), close: 100 }];
      },
    });
    const spec = chartSpec({
      viewport: { range: "1D", resolution: "auto" },
      series: [chartSeries({
        source: { kind: "security", instrument: { symbol: "NVDA", exchange: "XNAS" }, fieldId: "market.ohlcv" },
        style: "candles",
      })],
    });
    const sources = {
      dataProvider: provider,
      now: new Date("2026-07-30T16:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    };
    const cache = new ChartResolveCache();
    let settledNotifications = 0;

    const first = await resolveChartSpecData(spec, sources, cache, {
      onResolutionSupportSettled: () => { settledNotifications += 1; },
    });
    // The placeholder omits 1m, but it must not talk Auto out of the 1D preset.
    expect(first.errors).toEqual([]);
    expect(first.resolution).toBe("1m");
    expect(first.resolutionSupport?.map((entry) => entry.resolution)).toEqual(["5m", "15m", "1h", "1d", "1wk", "1mo"]);
    expect(settledNotifications).toBe(0);

    resolveSupport!([
      { resolution: "1m", maxRange: "1W" },
      { resolution: "5m", maxRange: "1M" },
      { resolution: "30m", maxRange: "6M" },
      { resolution: "1d", maxRange: "5Y" },
    ]);
    await supportGate;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settledNotifications).toBe(1);

    const second = await resolveChartSpecData(spec, sources, cache, {
      onResolutionSupportSettled: () => { settledNotifications += 1; },
    });
    expect(second.resolution).toBe("1m");
    expect(second.resolutionSupport?.map((entry) => entry.resolution)).toEqual(["1m", "5m", "30m", "1d"]);
    expect(settledNotifications).toBe(1);
    expect(new Set(requestedResolutions)).toEqual(new Set(["1m"]));
  });

  test("one-shot loaders wait for the real interval list", async () => {
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: async () => [
        { resolution: "5m" as const, maxRange: "1W" as const },
        { resolution: "1d" as const, maxRange: "5Y" as const },
      ],
      getPriceHistoryForResolution: async () => [{ date: new Date("2026-07-30T15:00:00Z"), close: 100 }],
    });
    const spec = chartSpec({
      viewport: { range: "1D", resolution: "auto" },
      series: [chartSeries({
        source: { kind: "security", instrument: { symbol: "NVDA", exchange: "XNAS" }, fieldId: "market.ohlcv" },
        style: "candles",
      })],
    });
    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2026-07-30T16:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    }, undefined, { awaitResolutionSupport: true });
    expect(result.resolution).toBe("5m");
    expect(result.resolutionSupport?.map((entry) => entry.resolution)).toEqual(["5m", "1d"]);
  });

  test("a failed manual interval request does not poison the Auto retry", async () => {
    let calls = 0;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getPriceHistoryForResolution: async () => {
        calls += 1;
        throw new Error("resolution api unsupported");
      },
      getPriceHistory: async () => [{ date: new Date("2026-07-30T15:00:00Z"), close: 100 }],
    });
    const series = chartSeries({
      source: { kind: "security", instrument: { symbol: "TEST", exchange: "NASDAQ" }, fieldId: "market.close" },
    });
    const sources = {
      dataProvider: provider,
      now: new Date("2026-07-30T16:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    };
    const cache = new ChartResolveCache();

    const manual = await resolveChartSpecData(
      chartSpec({ viewport: { range: "1D", resolution: "1m" }, series: [series] }),
      sources,
      cache,
    );
    expect(manual.errors).toEqual([
      "TEST:NASDAQ: Requested 1m price history is unavailable for TEST:NASDAQ.",
    ]);

    const auto = await resolveChartSpecData(
      chartSpec({ viewport: { range: "1D", resolution: "auto" }, series: [series] }),
      sources,
      cache,
    );
    expect(auto.errors).toEqual([]);
    expect(auto.series[0]?.points).toHaveLength(1);
    expect(calls).toBe(2);
  });

  test.each([
    { selected: "1wk", maxRange: "ALL", range: "ALL", expected: "1wk" },
    { selected: "1mo", maxRange: "ALL", range: "ALL", expected: "1mo" },
    { selected: "1wk", maxRange: "5Y", range: "ALL", expected: "1mo" },
    { selected: "5m", maxRange: "1W", range: "ALL", expected: "1mo" },
    { selected: "1wk", maxRange: "5Y", range: "1Y", expected: "1wk" },
  ] as const)("honors $selected/$range only within the provider's $maxRange limit", async ({ selected, maxRange, range, expected }) => {
    const requests: string[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [
        { resolution: selected, maxRange },
        { resolution: "1mo", maxRange: "ALL" },
      ],
      getPriceHistoryForResolution: async (_symbol, _exchange, _range, resolution) => {
        requests.push(resolution);
        return [{ date: new Date("2026-08-03"), close: resolution === "1wk" ? 35 : 33 }];
      },
    });
    const spec = chartSpec({
      viewport: { range, resolution: selected },
      series: [chartSeries({ source: {
        kind: "security", instrument: { symbol: "TEST", exchange: "LSE" }, fieldId: "market.close",
      } })],
    });
    const result = await resolveChartSpecData(spec, {
      dataProvider: provider, now: new Date("2026-09-11"), loadFredSeries: async () => fredLoad(),
    });

    expect(requests).toEqual([expected]);
    expect(result.resolution).toBe(expected);
    expect(result.series[0]?.points.at(-1)?.value).toBe(expected === "1wk" ? 35 : 33);
    expect(result.errors).toEqual([]);
    expect(result.warnings.some((warning) => warning.includes("Auto resolution was used instead")))
      .toBe(expected !== selected);
  });

  test.each(["ALL", "5Y"] as const)("checks explicit long date windows against the %s manual limit", async (maxRange) => {
    const requests: string[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [
        { resolution: "1wk", maxRange },
        { resolution: "1mo", maxRange: "ALL" },
      ],
      getDetailedPriceHistory: async (_symbol, _exchange, _start, _end, resolution) => {
        requests.push(resolution);
        return [{ date: new Date("1997-07-01"), close: 10 }];
      },
    });
    const spec = chartSpec({
      viewport: { range: "ALL", resolution: "1wk", dateWindow: { start: "1997-01-01", end: "2026-09-11" } },
      series: [chartSeries({ source: {
        kind: "security", instrument: { symbol: "TEST", exchange: "LSE" }, fieldId: "market.close",
      } })],
    });
    const result = await resolveChartSpecData(spec, {
      dataProvider: provider, now: new Date("2026-09-11"), loadFredSeries: async () => fredLoad(),
    });
    expect(requests).toEqual([maxRange === "ALL" ? "1wk" : "1mo"]);
    expect(result.errors).toEqual([]);
  });

  test("requires every comparison source to support the manual ALL interval", async () => {
    const requests: string[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: (symbol) => [
        { resolution: "1wk", maxRange: symbol === "UNLIMITED" ? "ALL" : "5Y" },
        { resolution: "1mo", maxRange: "ALL" },
      ],
      getPriceHistoryForResolution: async (symbol, _exchange, _range, resolution) => {
        requests.push(`${symbol}:${resolution}`);
        return [{ date: new Date("2026-08-03"), close: 33 }];
      },
    });
    const spec = chartSpec({
      viewport: { range: "ALL", resolution: "1wk" },
      series: ["UNLIMITED", "LIMITED"].map((symbol) => chartSeries({ id: symbol, source: {
        kind: "security", instrument: { symbol, exchange: "LSE" }, fieldId: "market.close",
      } })),
    });
    const result = await resolveChartSpecData(spec, {
      dataProvider: provider, now: new Date("2026-09-11"), loadFredSeries: async () => fredLoad(),
    });
    expect(requests.sort()).toEqual(["LIMITED:1mo", "UNLIMITED:1mo"]);
    expect(result.resolution).toBe("1mo");
    expect(result.resolutionSupport).toContainEqual({ resolution: "1wk", maxRange: "5Y" });
    expect(result.warnings).toContain("1WK data is unavailable for this range. Auto resolution was used instead.");
  });

  test("a routing exchange such as SMART takes its session clock from the quote's listing", async () => {
    const source = {
      kind: "security" as const,
      instrument: { symbol: "NVDA", exchange: "SMART" },
      fieldId: "market.ohlcv",
    };
    const provider = createTestDataProvider({
      getPriceHistoryForResolution: async () => [
        { date: new Date("2026-10-15T19:45:00Z"), open: 215, high: 216, low: 214, close: 215 },
        { date: new Date("2026-10-16T13:30:00Z"), open: 214, high: 215, low: 213, close: 214 },
      ],
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1W", resolution: "15m" },
      series: [{ id: "price", source, style: "candles", transform: "raw", axis: "left", panelId: "main", interpolation: "none" }],
    });
    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2026-10-16T20:00:00Z"),
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source), {
        symbol: "NVDA", price: 214, currency: "USD", change: 1, changePercent: 0.5, lastUpdated: Date.parse("2026-10-16T19:55:00Z"), exchangeName: "NASDAQ",
      }]]),
      loadFredSeries: async () => fredLoad(),
    });
    expect(result.series[0]?.timeBasis).toMatchObject({ kind: "market", timeZone: "America/New_York", exchange: "NASDAQ" });
    // Without a quote naming the venue, a SMART-routed dollar listing still trades on the US session.
    const unquoted = await resolveChartSpecData(spec, { dataProvider: provider, now: new Date("2026-10-16T20:00:00Z"), loadFredSeries: async () => fredLoad() });
    expect(unquoted.series[0]?.timeBasis).toMatchObject({ kind: "market", timeZone: "America/New_York" });
    // Its sessions are the venue's too, so the day view and VWAP know when the day opened.
    expect(result.series[0]?.listing).toEqual({ symbol: "NVDA", exchange: "NASDAQ" });
    expect(unquoted.series[0]?.listing).toEqual({ symbol: "NVDA", exchange: "NYSE" });
    // A dollar option names no venue; it trades on the US session too.
    const optionSource = { kind: "security" as const, fieldId: "market.ohlcv", instrument: { symbol: "NVDA261218C00200000", exchange: "",
      instrument: { brokerId: "aries", symbol: "NVDA", localSymbol: "NVDA261218C00200000", secType: "OPT", currency: "USD", right: "C" as const, strike: 200, lastTradeDateOrContractMonth: "20261218", multiplier: "100" } } };
    const option = await resolveChartSpecData({ ...spec, series: [{ ...spec.series[0]!, source: optionSource }] }, { dataProvider: provider, now: new Date("2026-10-16T20:00:00Z"), loadFredSeries: async () => fredLoad() });
    expect(option.series[0]?.timeBasis).toMatchObject({ kind: "market", timeZone: "America/New_York" });
    expect(option.series[0]?.listing).toEqual({ symbol: "NVDA261218C00200000", exchange: "NYSE" });
  });

  test("keeps the snapshot exchange when a newer quote omits it", async () => {
    const historyExchanges: string[] = [];
    const source = {
      kind: "security" as const,
      instrument: { symbol: "SNDK" },
      fieldId: "market.ohlcv",
    };
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({
        ...emptyFinancials(),
        quote: {
          symbol: "SNDK",
          price: 1_240,
          currency: "USD",
          change: 20,
          changePercent: 1.64,
          lastUpdated: Date.parse("2026-07-30T15:25:00Z"),
          listingExchangeName: "XNAS",
        },
      }),
      getPriceHistoryForResolution: async (_symbol, exchange) => {
        historyExchanges.push(exchange);
        return [{
          date: new Date("2026-07-30T15:20:00Z"),
          open: 1_235,
          high: 1_242,
          low: 1_233,
          close: 1_240,
        }];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1D", resolution: "5m" },
      series: [{
        id: "price",
        source,
        style: "candles",
        transform: "raw",
        axis: "left",
        panelId: "main",
        interpolation: "none",
      }],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2026-07-30T15:30:00Z"),
      quoteOverrides: new Map([[
        chartQuoteOverrideKeyForSource(source),
        {
          symbol: "SNDK",
          price: 1_245,
          currency: "USD",
          change: 25,
          changePercent: 2.05,
          lastUpdated: Date.parse("2026-07-30T15:26:00Z"),
        },
      ]]),
      loadFredSeries: async () => fredLoad(),
    });

    expect(result.errors).toEqual([]);
    expect(historyExchanges).toEqual(["XNAS"]);
    // A formed bar is stamped at its opening, like the provider's bars.
    expect(result.series[0]?.points.at(-1)?.date.toISOString())
      .toBe("2026-07-30T15:25:00.000Z");
    expect(result.series[0]?.timeBasis).toMatchObject({
      kind: "market",
      timeZone: "America/New_York",
      cadenceMs: 5 * 60_000,
    });
  });

  test("resolves the exchange before selecting an adaptive Auto resolution", async () => {
    const supportExchanges: string[] = [];
    const historyRequests: Array<{ exchange: string; resolution: string }> = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({
        ...emptyFinancials(),
        quote: {
          symbol: "SNDK",
          price: 1_240,
          currency: "USD",
          change: 20,
          changePercent: 1.64,
          lastUpdated: Date.parse("2026-07-30T15:25:00Z"),
          listingExchangeName: "XNAS",
        },
      }),
      getChartResolutionSupport: (_symbol, exchange) => {
        supportExchanges.push(exchange);
        return exchange === "XNAS"
          ? [{ resolution: "5m", maxRange: "1W" }]
          : [{ resolution: "1d", maxRange: "5Y" }];
      },
      getDetailedPriceHistory: async (_symbol, exchange, _start, _end, resolution) => {
        historyRequests.push({ exchange, resolution });
        return [{ date: new Date("2026-07-30T15:20:00Z"), close: 1_240 }];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1D", resolution: "auto" },
      series: [chartSeries({
        source: {
          kind: "security",
          instrument: { symbol: "SNDK" },
          fieldId: "market.close",
        },
      })],
    });

    const result = await resolveChartSpecData(
      spec,
      {
        dataProvider: provider,
        now: new Date("2026-07-30T15:30:00Z"),
        loadFredSeries: async () => fredLoad(),
      },
      new ChartResolveCache(),
      {
        autoViewport: {
          start: new Date("2026-07-30T09:30:00Z"),
          end: new Date("2026-07-30T15:30:00Z"),
        },
        targetPointCount: 100,
      },
    );

    expect(result.errors).toEqual([]);
    expect(supportExchanges).toEqual(["XNAS"]);
    expect(historyRequests).toEqual([{ exchange: "XNAS", resolution: "5m" }]);
  });

  test("uses provider-default history as a valid fallback for Auto resolution", async () => {
    let genericHistoryCalls = 0;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getPriceHistoryForResolution: async () => {
        throw new Error("5m is unavailable");
      },
      getPriceHistory: async () => {
        genericHistoryCalls += 1;
        return [{ date: new Date("2025-01-07T16:00:00Z"), close: 100 }];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1W", resolution: "auto" },
      series: [chartSeries({
        source: { kind: "security", instrument: { symbol: "TEST" }, fieldId: "market.close" },
      })],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2025-01-08T00:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    expect(genericHistoryCalls).toBe(1);
    expect(result.errors).toEqual([]);
    expect(result.series[0]?.points.map((point) => point.value)).toEqual([100]);
  });

  test("clamps preload history to the provider limit without coarsening the visible interval", async () => {
    const requests: Array<{ range: string; resolution: string }> = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [{ resolution: "5m", maxRange: "1W" }],
      getPriceHistoryForResolution: async (_symbol, _exchange, range, resolution) => {
        requests.push({ range, resolution });
        return [{ date: new Date("2025-01-07T16:00:00Z"), close: 100 }];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1W", resolution: "auto" },
      series: [chartSeries({
        source: { kind: "security", instrument: { symbol: "TEST" }, fieldId: "market.close" },
      })],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2025-01-08T00:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    expect(result.errors).toEqual([]);
    expect(requests).toEqual([{ range: "1W", resolution: "5m" }]);
  });

  test("keeps Auto zoom selection while loading a separately panned history window", async () => {
    const detailedRequests: Array<{
      start: string;
      end: string;
      resolution: string;
    }> = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [
        { resolution: "15m", maxRange: "1M" },
        { resolution: "1h", maxRange: "6M" },
        { resolution: "1d", maxRange: "5Y" },
      ],
      getDetailedPriceHistory: async (_symbol, _exchange, start, end, resolution) => {
        detailedRequests.push({
          start: start.toISOString(),
          end: end.toISOString(),
          resolution,
        });
        return [{ date: new Date("2025-01-15T16:00:00.000Z"), close: 100 }];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "3M", resolution: "auto" },
      series: [chartSeries({
        source: {
          kind: "security",
          instrument: { symbol: "TEST", exchange: "NASDAQ" },
          fieldId: "market.close",
        },
      })],
    });

    const result = await resolveChartSpecData(
      spec,
      {
        dataProvider: provider,
        now: new Date("2025-04-01T00:00:00.000Z"),
        loadFredSeries: async () => fredLoad(),
      },
      new ChartResolveCache(),
      {
        autoViewport: {
          start: new Date("2025-03-10T00:00:00.000Z"),
          end: new Date("2025-03-17T00:00:00.000Z"),
        },
        requestViewport: {
          start: new Date("2025-01-10T00:00:00.000Z"),
          end: new Date("2025-01-17T00:00:00.000Z"),
        },
        targetPointCount: 100,
      },
    );

    expect(spec.viewport.resolution).toBe("auto");
    expect(detailedRequests).toHaveLength(1);
    expect(detailedRequests[0]?.resolution).toBe("15m");
    // Half a view past the view's end: what a pan forward reaches first.
    expect(detailedRequests[0]?.end).toBe("2025-01-20T12:00:00.001Z");
    expect(result.viewport?.start.toISOString()).toBe("2025-01-10T00:00:00.000Z");
    expect(result.viewport?.end.toISOString()).toBe("2025-01-17T00:00:00.000Z");
    expect(result.series[0]?.timeBasis).toMatchObject({
      kind: "market",
      timeZone: "America/New_York",
      cadenceMs: 15 * 60 * 1_000,
    });
  });

  test("a panned view whose bars ahead reach the present loads its history once across live passes", async () => {
    // Each live quote resolves again with a later clock. Naming the window by
    // the clock fetched and kept another full copy of the history every pass.
    const requests: string[] = [];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [{ resolution: "15m", maxRange: "1M" }, { resolution: "1d", maxRange: "5Y" }],
      getDetailedPriceHistory: async (_symbol, _exchange, start, end) => {
        requests.push(`${start.toISOString()}/${end.toISOString()}`);
        return [{ date: new Date("2026-10-26T15:00:00.000Z"), close: 100 }];
      },
    });
    const spec = chartSpec({
      viewport: { range: "3M", resolution: "auto" },
      series: [chartSeries({ source: { kind: "security", instrument: { symbol: "TEST", exchange: "NASDAQ" }, fieldId: "market.close" } })],
    });
    const now = Date.parse("2026-10-27T15:30:00.000Z");
    // Two hours short of the present: well inside half a four-day view.
    const view = { start: new Date(now - 4 * 86_400_000), end: new Date(now - 2 * 3_600_000) };
    const cache = new ChartResolveCache();
    for (let pass = 0; pass < 4; pass += 1) {
      const result = await resolveChartSpecData(spec, {
        dataProvider: provider, now: new Date(now + pass * 700), loadFredSeries: async () => fredLoad(),
      }, cache, { requestViewport: view, autoViewport: view, targetPointCount: 200 });
      expect(result.errors).toEqual([]);
    }

    expect(requests).toEqual(["2026-09-27T15:30:00.000Z/2026-10-27T15:30:00.001Z"]);
    expect(cache.priceHistoryByRequest.size).toBe(1);
  });

  test("asks for the older part of a panned window a capped source answered short, and stops where the source has nothing older", async () => {
    // Thirty-minute bars on weekdays from FIRST; one answer holds the newest 1,000 of a window.
    const FIRST = Date.parse("2025-03-03T14:30:00.000Z");
    const bars = Array.from({ length: 570 }, (_, day) => FIRST + day * 86_400_000)
      .filter((day) => new Date(day).getUTCDay() % 6 !== 0)
      .flatMap((day) => Array.from({ length: 13 }, (_, slot) => day + slot * 1_800_000))
      .map((time) => ({ date: new Date(time), open: 10, high: 11, low: 9, close: 10, volume: 1 }));
    const requests: Array<[number, number]> = [];
    const answer = (start: Date, end: Date) => bars.filter(({ date }) => date >= start && date < end).slice(-1_000);
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [{ resolution: "30m", maxRange: "6M" }, { resolution: "1d", maxRange: "ALL" }],
      getPriceHistoryForResolutionWithMetadata: async () => ({ points: bars.slice(-1_000), resolution: "30m" }),
      getDetailedPriceHistoryWithMetadata: async (_symbol, _exchange, start, end) => {
        requests.push([start.getTime(), end.getTime()]);
        return { points: answer(start, end), resolution: "30m" };
      },
    });
    const spec = chartSpec({
      viewport: { range: "3M", resolution: "30m" },
      series: [chartSeries({ source: { kind: "security", instrument: { symbol: "TEST", exchange: "NASDAQ" }, fieldId: "market.ohlcv" }, style: "candles" })],
    });
    const sources = { dataProvider: provider, now: new Date("2026-10-01T00:00:00.000Z"), loadFredSeries: async () => fredLoad() };
    const cache = new ChartResolveCache();
    await resolveChartSpecData(spec, sources, cache);

    // A view back in May asks for six months to its end and gets the newest
    // 1,000 bars, from mid-February; the months before are asked for next.
    const may = await resolveChartSpecData(spec, sources, cache, {
      requestViewport: { start: new Date("2026-03-01T00:00:00.000Z"), end: new Date("2026-06-01T00:00:00.000Z") },
    });
    const [window, older] = requests;
    expect(requests).toHaveLength(2);
    expect(older![0]).toBe(window![0]);
    expect(older![1]).toBe(answer(new Date(window![0]), new Date(window![1]))[0]!.date.getTime());
    const firstLoaded = may.bufferedSeries?.[0]?.points[0]?.date.getTime() ?? 0;
    expect(firstLoaded - window![0]).toBeLessThan(4 * 86_400_000);
    expect(may.bufferedSeries?.[0]?.historyStart).toBeUndefined();

    // A view at the first bar gets an answer that starts late without being
    // cut short: the history starts there, and the chart says so.
    const edge = await resolveChartSpecData(spec, sources, cache, {
      requestViewport: { start: new Date("2025-02-01T00:00:00.000Z"), end: new Date("2025-05-01T00:00:00.000Z") },
    });
    expect(requests).toHaveLength(3);
    expect(edge.bufferedSeries?.[0]?.historyStart?.getTime()).toBe(FIRST);
    expect(edge.warnings).toContain("30m history starts 3 Mar 2025.");
  });

  test("accumulates historical windows without replacing the current tail", async () => {
    const detailedRequests: Array<{ start: string; end: string }> = [];
    const currentHistory = [
      { date: "2026-01-02T16:00:00.000Z" as unknown as Date, close: 110 },
      { date: new Date("2026-07-30T16:00:00.000Z"), close: 120 },
    ];
    const historicalHistory = [
      { date: new Date("2024-08-01T16:00:00.000Z"), close: 90 },
      { date: new Date("2025-07-29T16:00:00.000Z"), close: 100 },
    ];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [
        { resolution: "1h", maxRange: "1Y" },
        { resolution: "1d", maxRange: "ALL" },
      ],
      getPriceHistoryForResolution: async () => currentHistory,
      getDetailedPriceHistory: async (_symbol, _exchange, start, end) => {
        detailedRequests.push({
          start: start.toISOString(),
          end: end.toISOString(),
        });
        return historicalHistory;
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1Y", resolution: "1h" },
      series: [chartSeries({
        source: {
          kind: "security",
          instrument: { symbol: "TEST", exchange: "NASDAQ" },
          fieldId: "market.close",
        },
      })],
    });
    const sources = {
      dataProvider: provider,
      now: new Date("2026-07-30T16:00:00.000Z"),
      loadFredSeries: async () => fredLoad(),
    };
    const cache = new ChartResolveCache();

    const current = await resolveChartSpecData(spec, sources, cache);
    const historical = await resolveChartSpecData(spec, sources, cache, {
      requestViewport: {
        start: new Date("2024-07-30T16:00:00.000Z"),
        end: new Date("2025-07-30T16:00:00.000Z"),
      },
    });
    const revisitedCurrent = await resolveChartSpecData(spec, sources, cache);
    const bufferedDates = (result: typeof current) => (
      result.bufferedSeries?.[0]?.points.map((point) => point.date.toISOString())
    );

    expect(detailedRequests).toEqual([{
      start: "2024-07-30T16:00:00.000Z",
      end: "2025-07-30T16:00:00.001Z",
    }]);
    expect(current.resolutionSupport).toEqual([
      { resolution: "1h", maxRange: "1Y" },
      { resolution: "1d", maxRange: "ALL" },
    ]);
    expect(bufferedDates(historical)).toEqual([
      "2024-08-01T16:00:00.000Z",
      "2025-07-29T16:00:00.000Z",
      "2026-01-02T16:00:00.000Z",
      "2026-07-30T16:00:00.000Z",
    ]);
    expect(bufferedDates(revisitedCurrent)).toEqual(bufferedDates(historical));
    expect(revisitedCurrent.bufferedSeries?.[0]?.points.at(-1)?.value).toBe(120);
  });

  test("keeps one daily bar per session when windows come from sources that stamp bars differently", async () => {
    // The trailing window is stamped at the opening bell, the panned window at
    // local midnight, so the same sessions arrive with timestamps hours apart.
    const currentHistory = [
      { date: new Date("2026-07-28T13:30:00.000Z"), close: 110 },
      { date: new Date("2026-07-29T13:30:00.000Z"), close: 115 },
      { date: new Date("2026-07-30T13:30:00.000Z"), close: 120 },
    ];
    const historicalHistory = [
      { date: new Date("2026-07-23T22:00:00.000Z"), close: 100 },
      { date: new Date("2026-07-27T22:00:00.000Z"), close: 111 },
      { date: new Date("2026-07-28T22:00:00.000Z"), close: 116 },
      { date: new Date("2026-07-29T22:00:00.000Z"), close: 121 },
    ];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [{ resolution: "1d", maxRange: "ALL" }],
      getPriceHistoryForResolution: async () => currentHistory,
      getDetailedPriceHistory: async () => historicalHistory,
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1Y", resolution: "1d" },
      series: [chartSeries({
        source: {
          kind: "security",
          instrument: { symbol: "TEST", exchange: "NASDAQ" },
          fieldId: "market.close",
        },
      })],
    });
    const sources = {
      dataProvider: provider,
      now: new Date("2026-07-30T16:00:00.000Z"),
      loadFredSeries: async () => fredLoad(),
    };
    const cache = new ChartResolveCache();

    await resolveChartSpecData(spec, sources, cache);
    const panned = await resolveChartSpecData(spec, sources, cache, {
      requestViewport: {
        start: new Date("2026-07-20T00:00:00.000Z"),
        end: new Date("2026-07-30T16:00:00.000Z"),
      },
    });

    const points = panned.bufferedSeries?.[0]?.points ?? [];
    expect(points.map((point) => point.date.toISOString())).toEqual([
      "2026-07-23T22:00:00.000Z",
      "2026-07-28T13:30:00.000Z",
      "2026-07-29T13:30:00.000Z",
      "2026-07-30T13:30:00.000Z",
    ]);
    expect(points.map((point) => point.value)).toEqual([100, 110, 115, 120]);
  });

  test("keeps percent transforms and studies defined in a panned history window", async () => {
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getDetailedPriceHistory: async () => [
        { date: new Date("2024-10-15T16:00:00.000Z"), close: 100 },
        { date: new Date("2024-10-16T16:00:00.000Z"), close: 110 },
      ],
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "3M", resolution: "1d" },
      series: [chartSeries({
        source: {
          kind: "security",
          instrument: { symbol: "TEST", exchange: "NASDAQ" },
          fieldId: "market.close",
        },
        transform: "percent",
      })],
      studies: [{
        id: "sma",
        kind: "sma",
        inputSeriesIds: ["price"],
        parameters: { period: 2 },
        panelId: "main",
        axis: "left",
      }],
    });

    const result = await resolveChartSpecData(
      spec,
      {
        dataProvider: provider,
        now: new Date("2025-04-01T00:00:00.000Z"),
        loadFredSeries: async () => fredLoad(),
      },
      new ChartResolveCache(),
      {
        requestViewport: {
          start: new Date("2024-10-10T00:00:00.000Z"),
          end: new Date("2024-10-17T00:00:00.000Z"),
        },
      },
    );

    expect(result.errors).toEqual([]);
    expect(result.bufferedSeries?.find((series) => series.id === "price")?.points.map((point) => point.value))
      .toEqual([0, 10]);
    expect(result.bufferedSeries?.find((series) => series.id === "sma")?.points.map((point) => point.value))
      .toEqual([5]);
  });

  test("resolves unrelated price, filed fundamental, and economic series on one chart", async () => {
    const provider = createTestDataProvider({
      getTickerFinancials: async (symbol) => symbol === "MSFT"
        ? {
          ...emptyFinancials(),
          annualStatements: [{
            date: "2025-12-31",
            availableAt: "2026-02-15",
            fieldAvailability: { totalRevenue: "2026-02-15" },
            totalRevenue: 250,
          }],
        }
        : emptyFinancials(),
      getPriceHistoryForResolution: async (symbol, _exchange, _range, resolution) => {
        expect(symbol).toBe("AAPL");
        expect(resolution).toBe("1d");
        return [
          { date: new Date("2024-12-31T00:00:00Z"), close: 80 },
          { date: new Date("2025-04-01T00:00:00Z"), close: 100 },
          { date: new Date("2026-03-01T00:00:00Z"), close: 125 },
        ];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1Y", resolution: "1d" },
      panels: [{ id: "main" }, { id: "macro", height: 0.4 }],
      series: [
        chartSeries({
          id: "aapl-price",
          source: { kind: "security", instrument: { symbol: "AAPL" }, fieldId: "market.close" },
          transform: "percent",
          axis: "auto",
        }),
        chartSeries({
          id: "msft-revenue",
          source: {
            kind: "security",
            instrument: { symbol: "MSFT" },
            fieldId: "fundamental.totalRevenue",
            period: "annual",
            timestampMode: "available-at",
          },
          style: "columns",
          axis: "auto",
          interpolation: "step-after",
        }),
        chartSeries({
          id: "cpi",
          source: { kind: "economic", provider: "fred", seriesId: "CPIAUCSL" },
          style: "step",
          axis: "auto",
          panelId: "macro",
          interpolation: "step-after",
        }),
      ],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2026-03-31T00:00:00Z"),
      loadFredSeries: async () => fredLoad({
        observations: [
          { date: "2025-03-01", value: 310 },
          { date: "2026-03-01", value: 320 },
        ],
        info: {
          id: "CPIAUCSL",
          title: "Consumer Price Index",
          units: "Index 1982-1984=100",
          frequency: "Monthly",
          seasonalAdjustment: "Seasonally Adjusted",
          source: "FRED",
          notes: "",
        },
      }, {
        fetchedAt: Date.parse("2026-03-15T00:00:00Z"),
        stale: true,
        source: "stale-fallback",
        refreshError: "network unavailable",
      }),
    });

    expect(result.errors).toEqual([]);
    expect(result.series).toHaveLength(3);
    const price = result.series.find((entry) => entry.id === "aapl-price")!;
    expect(price.legendContext).toBe("Close");
    expect(price.points.map((point) => point.value)).toEqual([0, 25]);
    expect(price.axis).toBe("left");
    const bufferedPrice = result.bufferedSeries?.find((entry) => entry.id === "aapl-price");
    expect(bufferedPrice?.points.map((point) => point.value)).toEqual([-20, 0, 25]);
    const revenue = result.series.find((entry) => entry.id === "msft-revenue")!;
    expect(revenue.legendContext).toBe("Revenue");
    expect(revenue.points[0]?.date.toISOString().slice(0, 10)).toBe("2026-02-15");
    expect(revenue.axis).toBe("right");
    expect(result.series.find((entry) => entry.id === "cpi")?.panelId).toBe("macro");
    // The saved copy a failed refresh left answering is dated in the chart's footer, not noted on the plot.
    expect(result.savedAt).toBe(Date.parse("2026-03-15T00:00:00Z"));
    expect(result.warnings.some((warning) => warning.includes("refresh failed"))).toBe(false);
    expect(result.warnings.some((warning) => warning.includes("FRED vintage dates"))).toBe(true);
    expect(result.viewport).toEqual({
      start: new Date("2025-03-31T00:00:00.000Z"),
      end: new Date("2026-03-31T00:00:00.000Z"),
    });
  });

  test("uses an exact custom window, derives its auto resolution, and warms studies before clipping", async () => {
    let detailRequest: {
      start: Date;
      end: Date;
      barSize: string;
    } | null = null;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getDetailedPriceHistory: async (_symbol, _exchange, start, end, barSize) => {
        detailRequest = { start, end, barSize };
        return [
          { date: new Date("2024-12-30T16:00:00Z"), close: 10 },
          { date: new Date("2024-12-31T16:00:00Z"), close: 20 },
          { date: new Date("2025-01-01T16:00:00Z"), close: 30 },
          { date: new Date("2025-01-31T16:00:00Z"), close: 40 },
        ];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: {
        range: "1Y",
        resolution: "auto",
        dateWindow: { start: "2025-01-01", end: "2025-01-31" },
      },
      series: [chartSeries({
        source: { kind: "security", instrument: { symbol: "TEST" }, fieldId: "market.close" },
      })],
      studies: [{
        id: "sma",
        kind: "sma",
        inputSeriesIds: ["price"],
        parameters: { period: 3 },
        panelId: "main",
        axis: "left",
      }],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2026-03-01T00:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    expect(detailRequest).not.toBeNull();
    expect(detailRequest!.barSize).toBe("15m");
    expect(detailRequest!.start.getTime()).toBeLessThan(new Date("2025-01-01T00:00:00Z").getTime());
    expect(detailRequest!.end.toISOString()).toBe("2025-02-01T00:00:00.000Z");
    expect(result.series.find((entry) => entry.id === "price")?.points.map((point) => point.date.toISOString())).toEqual([
      "2025-01-01T16:00:00.000Z",
      "2025-01-31T16:00:00.000Z",
    ]);
    expect(result.series.find((entry) => entry.id === "sma")?.points.map((point) => point.value)).toEqual([20, 30]);
    expect(result.viewport).toEqual({
      start: new Date("2025-01-01T00:00:00.000Z"),
      end: new Date("2025-01-31T23:59:59.999Z"),
    });
  });

  test("falls back to a trailing range that reaches a historical custom window", async () => {
    let detailAttempted = false;
    let requestedRange = "";
    let requestedResolution = "";
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getDetailedPriceHistory: async () => {
        detailAttempted = true;
        return [];
      },
      getPriceHistoryForResolution: async (_symbol, _exchange, range, resolution) => {
        requestedRange = range;
        requestedResolution = resolution;
        return [{ date: new Date("2025-01-31T16:00:00Z"), close: 40 }];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: {
        range: "1D",
        resolution: "auto",
        dateWindow: { start: "2025-01-01", end: "2025-01-31" },
      },
      series: [chartSeries({
        source: { kind: "security", instrument: { symbol: "TEST" }, fieldId: "market.close" },
      })],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2026-03-01T00:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    expect(detailAttempted).toBe(true);
    expect(requestedRange).toBe("5Y");
    expect(requestedResolution).toBe("15m");
    expect(result.series[0]?.points).toHaveLength(1);
  });

  test("retains the prior step observation as the custom window's left-edge anchor", async () => {
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({
        ...emptyFinancials(),
        annualStatements: [{
          date: "2024-09-30",
          availableAt: "2024-12-15",
          fieldAvailability: { totalRevenue: "2024-12-15" },
          totalRevenue: 90,
        }],
      }),
    });
    const spec: ChartSpec = chartSpec({
      viewport: {
        range: "1M",
        resolution: "auto",
        dateWindow: { start: "2025-01-01", end: "2025-01-31" },
      },
      series: [chartSeries({
        id: "revenue",
        source: {
          kind: "security",
          instrument: { symbol: "TEST" },
          fieldId: "fundamental.totalRevenue",
          period: "annual",
          timestampMode: "available-at",
        },
        style: "step",
        interpolation: "step-after",
      })],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2025-02-01T00:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    const anchor = result.series[0]?.points[0];
    expect(result.series[0]?.points).toHaveLength(1);
    expect(anchor?.date.toISOString()).toBe("2024-12-15T00:00:00.000Z");
    expect(anchor?.value).toBe(90);
  });

  test("retains an as-of anchor for ratio and spread formulas across a custom window", async () => {
    const provider = createTestDataProvider({
      getTickerFinancials: async (symbol) => ({
        ...emptyFinancials(),
        financialCurrency: "USD",
        quarterlyStatements: symbol === "LEFT"
          ? [
            {
              date: "2024-12-31",
              availableAt: "2025-02-10",
              fieldAvailability: { totalRevenue: "2025-02-10" },
              totalRevenue: 100,
            },
            {
              date: "2025-03-31",
              availableAt: "2025-05-10",
              fieldAvailability: { totalRevenue: "2025-05-10" },
              totalRevenue: 120,
            },
          ]
          : [
            {
              date: "2024-12-31",
              availableAt: "2025-02-20",
              fieldAvailability: { totalRevenue: "2025-02-20" },
              totalRevenue: 50,
            },
            {
              date: "2025-03-31",
              availableAt: "2025-06-10",
              fieldAvailability: { totalRevenue: "2025-06-10" },
              totalRevenue: 40,
            },
          ],
      }),
    });
    const fundamental = (id: string, symbol: string): ChartSpec["series"][number] => (chartSeries({
      id,
      source: {
        kind: "security",
        instrument: { symbol },
        fieldId: "fundamental.totalRevenue",
        period: "quarterly",
        timestampMode: "available-at",
      },
      // The built-in fundamental comparison preset uses columns without
      // display interpolation; formula calculation still uses as-of values.
      style: "columns",
    }));
    const spec: ChartSpec = chartSpec({
      viewport: {
        range: "1Y",
        resolution: "auto",
        dateWindow: { start: "2025-04-01", end: "2025-07-31" },
      },
      panels: [{ id: "main" }, { id: "formula" }],
      series: [fundamental("left", "LEFT"), fundamental("right", "RIGHT")],
      studies: [
        {
          id: "ratio",
          kind: "ratio",
          inputSeriesIds: ["left", "right"],
          parameters: {},
          panelId: "formula",
          axis: "left",
        },
        {
          id: "spread",
          kind: "spread",
          inputSeriesIds: ["left", "right"],
          parameters: {},
          panelId: "formula",
          axis: "left",
        },
      ],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2025-08-01T00:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    expect(result.errors).toEqual([]);
    expect(result.series.find(({ id }) => id === "ratio")).toMatchObject({
      style: "step",
      interpolation: "step-after",
    });
    expect(result.series.find(({ id }) => id === "ratio")?.points.map((point) => ({
      date: point.date.toISOString().slice(0, 10),
      value: point.value,
    }))).toEqual([
      { date: "2025-02-20", value: 2 },
      { date: "2025-05-10", value: 2.4 },
      { date: "2025-06-10", value: 3 },
    ]);
    expect(result.series.find(({ id }) => id === "spread")?.points[0]).toMatchObject({
      date: new Date("2025-02-20T00:00:00Z"),
      value: 50,
    });
  });

  test("converts each fundamental series before tabulation and keeps its native amount and fiscal end", async () => {
    const provider = createTestDataProvider({
      getTickerFinancials: async (symbol) => {
        const usa = symbol === "LMT";
        return { ...emptyFinancials(), quarterlyStatements: [{ date: usa ? "2026-09-27" : "2026-09-30", currency: usa ? "USD" : "EUR", totalRevenue: 100e6 }] };
      },
    });
    const spec = chartSpec({ viewport: { range: "ALL", resolution: "auto", currency: "SGD" }, series: ["LMT", "RHM"].map((symbol) => chartSeries({
      id: symbol, source: { kind: "security", instrument: { symbol }, fieldId: "fundamental.totalRevenue", period: "quarterly" },
    })) });
    const rateNotice = "Statements in SGD at USD/SGD 1.25 and EUR/SGD 1.5";
    const result = await resolveChartSpecData(spec, {
      dataProvider: provider, loadFredSeries: async () => fredLoad(), now: new Date("2026-11-18T00:00:00Z"),
      loadStatementCurrency: async () => ({ rates: new Map([["USD", 1.25], ["EUR", 1.5]]), note: rateNotice, failures: [] }),
    });
    expect(result.coverageNotices).toContain(rateNotice);
    expect(result.series.map((series) => ({ group: series.unitGroup, point: series.points.at(-1) }))).toMatchObject([
      { group: "currency-total:SGD", point: { value: 125e6, observedAt: new Date("2026-09-27"), nativeAmount: { value: 100e6, currency: "USD" } } },
      { group: "currency-total:SGD", point: { value: 150e6, observedAt: new Date("2026-09-30"), nativeAmount: { value: 100e6, currency: "EUR" } } },
    ]);
  });

  test("keeps an explicit viewport when a latest-observation cap is also set", async () => {
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({
        ...emptyFinancials(),
        annualStatements: [
          {
            date: "2023-12-31",
            availableAt: "2025-01-10",
            fieldAvailability: { totalRevenue: "2025-01-10" },
            totalRevenue: 100,
          },
          {
            date: "2024-12-31",
            availableAt: "2025-02-10",
            fieldAvailability: { totalRevenue: "2025-02-10" },
            totalRevenue: 120,
          },
        ],
      }),
    });
    const spec: ChartSpec = chartSpec({
      viewport: {
        range: "ALL",
        resolution: "auto",
        dateWindow: { start: "2025-01-01", end: "2025-02-28" },
        maxPoints: 1,
      },
      series: [chartSeries({
        id: "revenue",
        source: {
          kind: "security",
          instrument: { symbol: "TEST" },
          fieldId: "fundamental.totalRevenue",
          period: "annual",
          timestampMode: "available-at",
        },
        style: "step",
        interpolation: "step-after",
      })],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2025-03-01T00:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    expect(result.series[0]?.points.map((point) => point.value)).toEqual([120]);
    expect(result.viewport).toEqual({
      start: new Date("2025-01-01T00:00:00.000Z"),
      end: new Date("2025-02-28T23:59:59.999Z"),
    });
  });

  test("keeps hidden base series available to visible studies without rendering the base", async () => {
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getPriceHistoryForResolution: async () => [
        { date: new Date("2025-01-01T16:00:00Z"), close: 10 },
        { date: new Date("2025-01-02T16:00:00Z"), close: 20 },
        { date: new Date("2025-01-03T16:00:00Z"), close: 30 },
      ],
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1Y", resolution: "1d" },
      series: [chartSeries({
        source: {
          kind: "security",
          instrument: { symbol: "TEST", exchange: "NASDAQ" },
          fieldId: "market.close",
        },
        visible: false,
      })],
      studies: [{
        id: "sma",
        kind: "sma",
        inputSeriesIds: ["price"],
        parameters: { period: 2 },
        panelId: "main",
        axis: "left",
      }],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2025-01-04T00:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    expect(result.errors).toEqual([]);
    expect(result.series.map((series) => series.id)).toEqual(["sma"]);
    expect(result.legendSeries?.map((series) => series.id)).toEqual(["price", "sma"]);
    expect(result.series[0]?.points.map((point) => point.value)).toEqual([15, 25]);
    expect(result.legendSeries?.find((series) => series.id === "price")?.timeBasis)
      .toMatchObject({ kind: "market", timeZone: "America/New_York" });
    expect(result.timelineSeries?.map((series) => series.id)).toEqual(["price"]);
    expect(result.series[0]?.timeBasis)
      .toMatchObject({ kind: "market", timeZone: "America/New_York" });
  });

  test("applies a streamed quote override before recomputing transforms and studies", async () => {
    const now = Date.now();
    const source = {
      kind: "security" as const,
      instrument: { symbol: "LIVE" },
      fieldId: "market.close",
    };
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({
        ...emptyFinancials(),
        quote: {
          symbol: "LIVE",
          price: 115,
          currency: "USD",
          change: 5,
          changePercent: 4.5,
          lastUpdated: now - 500,
        },
      }),
      getPriceHistoryForResolution: async () => [
        { date: new Date(now - 2 * 86_400_000), close: 100 },
        { date: new Date(now - 86_400_000), close: 110 },
      ],
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1Y", resolution: "1d" },
      series: [{
        id: "price",
        source,
        style: "line",
        transform: "percent",
        axis: "left",
        panelId: "main",
        interpolation: "none",
      }],
      studies: [{
        id: "sma",
        kind: "sma",
        inputSeriesIds: ["price"],
        parameters: { period: 2 },
        panelId: "main",
        axis: "left",
      }],
    });
    const quoteOverrides = new Map([[
      chartQuoteOverrideKeyForSource(source),
      {
        symbol: "LIVE",
        price: 121,
        currency: "USD",
        change: 11,
        changePercent: 10,
        lastUpdated: now,
      },
    ]]);

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date(now),
      quoteOverrides,
      loadFredSeries: async () => fredLoad(),
    });

    expect(result.errors).toEqual([]);
    const price = result.series.find((entry) => entry.id === "price")!;
    expect(price.points).toHaveLength(3);
    expect(price.points.at(-1)?.date.getTime()).toBe(now);
    expect(price.points.at(-1)?.value).toBeCloseTo(21);
    const sma = result.series.find((entry) => entry.id === "sma")!;
    expect(sma.points).toHaveLength(2);
    expect(sma.points.at(-1)?.date.getTime()).toBe(now);
    expect(sma.points.at(-1)?.value).toBeCloseTo(15.5);
  });

  test.each([0, 60_000])("validates a quote received after resolution starts against %i ms elapsed", async (elapsed) => {
    const now = Date.parse("2026-08-05T22:00:00Z");
    const quoteTime = now + 60_000;
    const clock = spyOn(Date, "now").mockReturnValue(now);
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({
        ...emptyFinancials(),
        quote: {
          symbol: "FRESH",
          price: 130,
          currency: "USD",
          change: 30,
          changePercent: 30,
          lastUpdated: quoteTime,
          listingExchangeName: "XNAS",
          marketState: "POST",
          postMarketPrice: 129,
          postMarketChange: -1,
          postMarketChangePercent: -0.77,
        },
      }),
      getPriceHistoryForResolution: async () => {
        clock.mockReturnValue(now + elapsed);
        return [
          { date: new Date(now - 2 * 86_400_000), open: 99, high: 102, low: 98, close: 100 },
          { date: new Date(now - 86_400_000), open: 100, high: 101, low: 99, close: 100 },
        ];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "6M", resolution: "1d" },
      series: [chartSeries({
        source: {
          kind: "security",
          instrument: { symbol: "FRESH", exchange: "XNAS" },
          fieldId: "market.ohlcv",
        },
        style: "candles",
      })],
      studies: [{
        id: "sma",
        kind: "sma",
        inputSeriesIds: ["price"],
        parameters: { period: 2 },
        panelId: "main",
        axis: "left",
      }],
    });

    try {
      const result = await resolveChartSpecData(spec, {
        dataProvider: provider,
        now: new Date(now),
        quoteOverrides: new Map([[
          chartQuoteOverrideKeyForSource({
            kind: "security",
            instrument: { symbol: "FRESH", exchange: "XNAS" },
            fieldId: "market.ohlcv",
          }),
          {
            symbol: "FRESH",
            price: 130,
            currency: "USD",
            change: 30,
            changePercent: 30,
            lastUpdated: quoteTime,
            listingExchangeName: "XNAS",
            marketState: "POST",
            postMarketPrice: 129,
            postMarketChange: -1,
            postMarketChangePercent: -0.77,
          },
        ]]),
        loadFredSeries: async () => fredLoad(),
      });

      expect(result.errors).toEqual([]);
      // Without the quote the chart ends at its newest bar, not at the reference time after it.
      expect(result.viewport?.end.getTime()).toBe(elapsed ? quoteTime : now - 86_400_000);
      const price = result.series.find((entry) => entry.id === "price");
      const sma = result.series.find((entry) => entry.id === "sma");
      expect(price?.points.at(-1)?.date.getTime()).toBe(elapsed ? quoteTime : now - 86_400_000);
      // After the close the daily bar takes the regular close (130), not the 129 after-hours print.
      expect(price?.points.at(-1)?.close).toBe(elapsed ? 130 : 100);
      if (elapsed) expect(price?.latestChangePercent).toBeCloseTo(30, 8);
      else expect(price?.latestChangePercent).toBeUndefined();
      expect(sma?.points.at(-1)?.date.getTime()).toBe(elapsed ? quoteTime : now - 86_400_000);
    } finally { clock.mockRestore(); }
  });

  test.each(["line", "candles"] as const)("keeps one daily bar when a live quote updates a %s chart", async (style) => {
    const now = Date.parse("2026-09-10T18:44:00Z");
    const source = { kind: "security" as const, instrument: { symbol: "SQQQ", exchange: "NASDAQ" }, fieldId: "market.close" };
    const provider = createTestDataProvider({
      getPriceHistoryForResolution: async () => [{
        date: new Date("2026-09-10T13:30:00Z"), open: 40, high: 41, low: 39, close: 39.77, volume: 1000,
      }],
    });
    const result = await resolveChartSpecData(chartSpec({
      viewport: { range: "1M", resolution: "1d" },
      series: [{ id: "price", source, style, transform: "raw", axis: "left", panelId: "main", interpolation: "none" }],
    }), {
      dataProvider: provider,
      now: new Date(now),
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source), {
        symbol: "SQQQ", price: 39.75, currency: "USD", change: 0, changePercent: 0,
        lastUpdated: now, listingExchangeName: "NASDAQ", marketState: "REGULAR",
      }]]),
    });
    expect(result.errors).toEqual([]);
    expect(result.series[0]?.points).toHaveLength(1);
    expect(result.series[0]?.points[0]).toMatchObject({ value: 39.75, open: 40, high: 41, low: 39, volume: 1000 });
  });

  test("retains the known listing session when the quote omits exchange metadata", async () => {
    const now = Date.parse("2026-09-11T00:01:00Z");
    const source = { kind: "security" as const, instrument: { symbol: "SQQQ", exchange: "NASDAQ" }, fieldId: "market.close" };
    const result = await resolveChartSpecData(chartSpec({
      viewport: { range: "1M", resolution: "1d" },
      series: [{ id: "price", source, style: "line", transform: "raw", axis: "left", panelId: "main", interpolation: "none" }],
    }), {
      dataProvider: createTestDataProvider({ getPriceHistoryForResolution: async () => [
        { date: new Date("2026-09-10T00:00:00Z"), close: 100 },
      ] }),
      now: new Date(now),
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source), {
        symbol: "SQQQ", price: 101, postMarketPrice: 105, currency: "USD", change: 0, changePercent: 0,
        lastUpdated: now - 60_000, marketState: "POST",
      }]]),
    });
    expect(result.errors).toEqual([]);
    expect(result.series[0]?.points).toHaveLength(1);
    // The after-hours quote reaches the day's bar at the regular close, not its extended print.
    expect(result.series[0]?.points[0]?.value).toBe(101);
  });

  test("a closed market's last daily candle is its regular close, as history serves it", async () => {
    // CRWV after Thursday's after-hours session: Gloom Cloud's price is the 68.10 print, its close 69.69 beside it.
    const now = Date.parse("2026-10-16T03:45:00Z");
    const source = { kind: "security" as const, instrument: { symbol: "CRWV", exchange: "NASDAQ" }, fieldId: "market.ohlcv" };
    const history = [
      { date: new Date("2026-10-14T00:00:00Z"), open: 71.74, high: 72.52, low: 64.41, close: 65.78, volume: 111_214_200 },
      { date: new Date("2026-10-15T00:00:00Z"), open: 61.43, high: 69.76, low: 59.51, close: 69.69, volume: 130_000_400 },
    ];
    const result = await resolveChartSpecData(chartSpec({
      viewport: { range: "1M", resolution: "1d" },
      series: [chartSeries({ source, style: "candles" })],
    }), {
      dataProvider: createTestDataProvider({ getPriceHistoryForResolution: async () => history }),
      now: new Date(now),
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source), {
        symbol: "CRWV", price: 68.1, currency: "USD", change: 2.32, changePercent: 3.53, previousClose: 65.78,
        listingExchangeName: "NASDAQ", marketState: "POSTPOST", changeSessionDate: "2026-10-15",
        regularClose: 69.69, regularCloseSessionDate: "2026-10-15", regularChange: 3.91, regularChangePercent: 5.944,
        lastUpdated: Date.parse("2026-10-15T23:59:59Z"),
      }]]),
    });
    expect(result.errors).toEqual([]);
    expect(result.series[0]?.points.map((point) => point.value)).toEqual([65.78, 69.69]);
    expect(result.series[0]?.points.at(-1)).toMatchObject({ open: 61.43, high: 69.76, low: 59.51 });
  });

  test("a session closed the same UTC day keeps its bar's open, high, low and volume, at the regular close", async () => {
    // AAPL on Friday 16 Oct at 22:12Z: closed at 343.46, last printed 342.88 after hours. Gloom Cloud reads a
    // date-only end as exclusive, so a window ending on today's date has no bar of today.
    const now = Date.parse("2026-10-16T22:12:00Z");
    const bars = [
      { date: "2026-10-15T00:00:00.000Z", open: 346.95, high: 347.85, low: 341.6, close: 342, volume: 39_678_300 },
      { date: "2026-10-16T00:00:00.000Z", open: 346.085, high: 347.82, low: 340.46, close: 343.46, volume: 60_122_725 },
    ];
    const asked: Array<string | undefined> = [];
    const original = apiClient.getCloudHistory;
    apiClient.getCloudHistory = async (_symbol, _exchange, params = {}) => {
      asked.push(params.endDate);
      return { status: "success", data: bars.filter((bar) => bar.date.slice(0, 10) < params.endDate!) };
    };
    setSystemTime(now);
    try {
      const cloud = new GloomberbCloudProvider();
      const source = { kind: "security" as const, instrument: { symbol: "AAPL", exchange: "NASDAQ" }, fieldId: "market.ohlcv" };
      const resolve = (quote: Record<string, unknown>, at = now) => resolveChartSpecData(chartSpec({
        viewport: { range: "1M", resolution: "1d" },
        series: [chartSeries({ source, style: "candles" })],
      }), {
        dataProvider: createTestDataProvider({
          getPriceHistoryForResolutionWithMetadata: (...args) => cloud.getPriceHistoryForResolutionWithMetadata(...args),
        }),
        now: new Date(at),
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source), {
          symbol: "AAPL", currency: "USD", change: 1.46, changePercent: 0.43, previousClose: 342, listingExchangeName: "NASDAQ",
          lastUpdated: Date.parse("2026-10-16T22:10:00Z"), ...quote,
        } as never]]),
      });
      const result = await resolve({
        price: 342.88, marketState: "POST", postMarketPrice: 342.88, changeSessionDate: "2026-10-16",
        regularClose: 343.46, regularCloseSessionDate: "2026-10-16", regularChange: 1.46, regularChangePercent: 0.427,
      });
      expect(result.errors).toEqual([]);
      expect(result.series[0]?.points.at(-1)).toMatchObject({
        date: new Date("2026-10-16T00:00:00Z"), open: 346.085, high: 347.82, low: 340.46, value: 343.46, volume: 60_122_725,
      });
      expect(asked.at(-1)).toBe("2026-10-17");
      // While the session trades the window still ends today: the day's bar is the live quote's.
      const midday = Date.parse("2026-10-16T15:00:00Z");
      setSystemTime(midday);
      await resolve({ price: 345, marketState: "REGULAR", lastUpdated: midday - 60_000 }, midday);
      expect(asked.at(-1)).toBe("2026-10-16");
    } finally {
      apiClient.getCloudHistory = original;
      setSystemTime();
    }
  });

  test("a fresh chart of a day the history lacks opens its candle with the session's range, mid-session and just after the close", async () => {
    // Friday 16 Oct: the history ends on Thursday, so Friday's candle is the quote's.
    const source = { kind: "security" as const, instrument: { symbol: "AAPL", exchange: "NASDAQ" }, fieldId: "market.ohlcv" };
    const history = [{ date: new Date("2026-10-15T00:00:00Z"), open: 346.95, high: 347.85, low: 341.6, close: 342, volume: 39_678_300 }];
    const session = { open: 346.085, high: 347.82, low: 340.46, volume: 60_000_000 };
    const resolveAt = async (time: string, quote: Record<string, unknown>) => {
      const now = Date.parse(time);
      const result = await resolveChartSpecData(chartSpec({
        viewport: { range: "1M", resolution: "1d" },
        series: [chartSeries({ source, style: "candles" })],
      }), {
        dataProvider: createTestDataProvider({ getPriceHistoryForResolution: async () => history }),
        now: new Date(now),
        quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source), {
          symbol: "AAPL", currency: "USD", change: 1.46, changePercent: 0.43, previousClose: 342, listingExchangeName: "NASDAQ",
          lastUpdated: now - 60_000, ...session, ...quote,
        } as never]]),
      });
      expect(result.errors).toEqual([]);
      return result.series[0]?.points.at(-1);
    };
    expect(await resolveAt("2026-10-16T17:00:00Z", { price: 345, marketState: "REGULAR" }))
      .toMatchObject({ date: new Date("2026-10-16T00:00:00Z"), open: 346.085, high: 347.82, low: 340.46, value: 345, volume: 60_000_000 });
    // After-hours print under the day's low: the close is the regular close, the low the session's.
    expect(await resolveAt("2026-10-16T20:10:00Z", {
      price: 340, marketState: "POST", postMarketPrice: 340, changeSessionDate: "2026-10-16",
      regularClose: 343.46, regularCloseSessionDate: "2026-10-16", regularChange: 1.46, regularChangePercent: 0.427,
    })).toMatchObject({ open: 346.085, high: 347.82, low: 340.46, value: 343.46 });
  });

  test("reuses raw source loads while live quotes recompute the chart tail", async () => {
    const now = Date.parse("2026-05-15T20:30:00Z");
    const source = {
      kind: "security" as const,
      instrument: { symbol: "LIVE" },
      fieldId: "market.close",
    };
    let financialCalls = 0;
    let historyCalls = 0;
    let fredCalls = 0;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => {
        financialCalls += 1;
        return emptyFinancials();
      },
      getPriceHistoryForResolution: async () => {
        historyCalls += 1;
        return [{ date: new Date(now - 86_400_000), close: 100 }];
      },
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1Y", resolution: "1d" },
      series: [{
        id: "price",
        source,
        style: "line",
        transform: "raw",
        axis: "left",
        panelId: "main",
        interpolation: "none",
      }, chartSeries({
        id: "cpi",
        source: { kind: "economic", provider: "fred", seriesId: "CPIAUCSL" },
        axis: "right",
      })],
    });
    const loadFredSeries = async () => {
      fredCalls += 1;
      return fredLoad({
        observations: [{ date: "2026-05-01", value: 320 }],
        info: null,
      });
    };
    const cache = new ChartResolveCache();

    await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date(now),
      loadFredSeries,
    }, cache);
    const live = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date(now + 1_000),
      loadFredSeries,
      quoteOverrides: new Map([[
        chartQuoteOverrideKeyForSource(source),
        {
          symbol: "LIVE",
          price: 105,
          currency: "USD",
          change: 5,
          changePercent: 5,
          lastUpdated: now,
        },
      ]]),
    }, cache);

    expect(financialCalls).toBe(1);
    expect(historyCalls).toBe(1);
    expect(fredCalls).toBe(1);
    expect(live.errors).toEqual([]);
    expect(live.series.find((entry) => entry.id === "price")?.points.at(-1)?.value).toBe(105);
  });

  test("derives current trailing multiples from the live quote and latest public TTM inputs", async () => {
    const quoteTime = Date.parse("2025-05-01T16:00:00Z");
    const statements = [
      {
        date: "2024-03-31",
        availableAt: "2024-05-01",
        totalRevenue: 100,
        ebitda: 20,
        freeCashFlow: 10,
        eps: 1,
        basicShares: 10,
        totalDebt: 50,
        cashAndCashEquivalents: 20,
      },
      {
        date: "2024-06-30",
        availableAt: "2024-08-01",
        totalRevenue: 110,
        ebitda: 22,
        freeCashFlow: 11,
        eps: 1.1,
        basicShares: 10,
        totalDebt: 50,
        cashAndCashEquivalents: 20,
      },
      {
        date: "2024-09-30",
        availableAt: "2024-11-01",
        totalRevenue: 120,
        ebitda: 24,
        freeCashFlow: 12,
        eps: 1.2,
        basicShares: 10,
        totalDebt: 50,
        cashAndCashEquivalents: 20,
      },
      {
        date: "2024-12-31",
        availableAt: "2025-02-15",
        totalRevenue: 130,
        ebitda: 26,
        freeCashFlow: 13,
        eps: 1.3,
        basicShares: 10,
        totalDebt: 50,
        cashAndCashEquivalents: 20,
      },
      {
        date: "2025-03-31",
        // This newer TTM window is not public at the quote timestamp.
        availableAt: "2025-05-15",
        totalRevenue: 1_000,
        ebitda: 500,
        freeCashFlow: 400,
        eps: 20,
        basicShares: 20,
        totalDebt: 100,
        cashAndCashEquivalents: 5,
      },
    ];
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({
        ...emptyFinancials(),
        quarterlyStatements: statements,
        financialCurrency: "USD",
        quote: {
          symbol: "LIVE",
          price: 50,
          currency: "USD",
          change: 0,
          changePercent: 0,
          lastUpdated: quoteTime - 1_000,
        },
      }),
      getPriceHistoryForResolution: async () => [
        { date: new Date("2024-04-30T16:00:00Z"), close: 40 },
        { date: new Date("2024-07-31T16:00:00Z"), close: 45 },
        { date: new Date("2024-10-31T16:00:00Z"), close: 48 },
        { date: new Date("2025-02-14T16:00:00Z"), close: 50 },
      ],
    });
    const valuationFields = [
      "trailingPE",
      "priceSales",
      "evSales",
      "evEbitda",
      "priceFcf",
    ] as const;
    const makeSeries = (metric: typeof valuationFields[number]): ChartSpec["series"][number] => (chartSeries({
      id: metric,
      source: {
        kind: "security",
        instrument: { symbol: "LIVE" },
        fieldId: `valuation.${metric}`,
        period: "quarterly",
        timestampMode: "available-at",
      },
      style: "step",
      interpolation: "step-after",
    }));
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1Y", resolution: "1d" },
      series: valuationFields.map(makeSeries),
    });
    const firstSource = spec.series[0]!.source;
    if (firstSource.kind !== "security") throw new Error("expected security source");
    const quoteOverrides = new Map([[
      chartQuoteOverrideKeyForSource(firstSource),
      {
        symbol: "LIVE",
        price: 60,
        currency: "USD",
        change: 10,
        changePercent: 20,
        lastUpdated: quoteTime,
      },
    ]]);

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date(quoteTime),
      quoteOverrides,
      loadFredSeries: async () => fredLoad(),
    });

    expect(result.errors).toEqual([]);
    const currentValue = (id: string) => {
      const point = result.series.find((series) => series.id === id)?.points.at(-1);
      expect(point).toMatchObject({
        date: new Date(quoteTime),
        periodLabel: "Current",
        provenance: { quality: "derived" },
      });
      return point?.value;
    };
    expect(currentValue("trailingPE")).toBeCloseTo(60 / 4.6, 10);
    expect(currentValue("priceSales")).toBeCloseTo(600 / 460, 10);
    expect(currentValue("evSales")).toBeCloseTo(630 / 460, 10);
    expect(currentValue("evEbitda")).toBeCloseTo(630 / 92, 10);
    expect(currentValue("priceFcf")).toBeCloseTo(600 / 46, 10);
  });

  test("does not re-timestamp provider forward PE or PEG on quote overrides", async () => {
    const snapshotTime = Date.parse("2025-04-30T16:00:00Z");
    const overrideTime = Date.parse("2025-05-01T16:00:00Z");
    let historyCalls = 0;
    const provider = createTestDataProvider({
      getTickerFinancials: async () => ({
        ...emptyFinancials(),
        fundamentals: { forwardPE: 15, pegRatio: 1.5 },
        quote: {
          symbol: "STATIC",
          price: 50,
          currency: "USD",
          change: 0,
          changePercent: 0,
          lastUpdated: snapshotTime,
        },
      }),
      getPriceHistoryForResolution: async () => {
        historyCalls += 1;
        return [];
      },
    });
    const makeSeries = (metric: "forwardPE" | "pegRatio"): ChartSpec["series"][number] => (chartSeries({
      id: metric,
      source: {
        kind: "security",
        instrument: { symbol: "STATIC" },
        fieldId: `valuation.${metric}`,
        timestampMode: "available-at",
      },
      style: "step",
      interpolation: "step-after",
    }));
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1Y", resolution: "1d" },
      series: [makeSeries("forwardPE"), makeSeries("pegRatio")],
    });
    const firstSource = spec.series[0]!.source;
    if (firstSource.kind !== "security") throw new Error("expected security source");
    const quoteOverrides = new Map([[
      chartQuoteOverrideKeyForSource(firstSource),
      {
        symbol: "STATIC",
        price: 60,
        currency: "USD",
        change: 10,
        changePercent: 20,
        lastUpdated: overrideTime,
      },
    ]]);

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date(overrideTime),
      quoteOverrides,
      loadFredSeries: async () => fredLoad(),
    });

    expect(result.errors).toEqual([]);
    expect(historyCalls).toBe(0);
    expect(result.series.find(({ id }) => id === "forwardPE")?.points).toEqual([
      expect.objectContaining({ date: new Date(snapshotTime), value: 15 }),
    ]);
    expect(result.series.find(({ id }) => id === "pegRatio")?.points).toEqual([
      expect.objectContaining({ date: new Date(snapshotTime), value: 1.5 }),
    ]);
  });

  test("merges streamed quotes into the active OHLC resolution bucket", async () => {
    const now = Date.now();
    const source = {
      kind: "security" as const,
      instrument: { symbol: "LIVE" },
      fieldId: "market.ohlcv",
    };
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getPriceHistoryForResolution: async () => [
        {
          date: new Date(now - 10 * 60_000),
          open: 100,
          high: 110,
          low: 99,
          close: 108,
          volume: 1_000,
        },
        {
          date: new Date(now - 4 * 60_000),
          open: 108,
          high: 120,
          low: 105,
          close: 115,
          volume: 800,
        },
      ],
    });
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1D", resolution: "5m" },
      series: [{
        id: "price",
        source,
        style: "candles",
        transform: "raw",
        axis: "left",
        panelId: "main",
        interpolation: "none",
      }],
    });
    const quoteOverrides = new Map([[
      chartQuoteOverrideKeyForSource(source),
      {
        symbol: "LIVE",
        price: 121,
        currency: "USD",
        change: 6,
        changePercent: 5.2,
        lastUpdated: now,
      },
    ]]);

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date(now),
      quoteOverrides,
      loadFredSeries: async () => fredLoad(),
    });

    expect(result.errors).toEqual([]);
    const price = result.series.find((entry) => entry.id === "price")!;
    expect(price.points).toHaveLength(2);
    expect(price.points.at(-1)).toMatchObject({
      date: new Date(now - 4 * 60_000),
      value: 121,
      open: 108,
      high: 121,
      low: 105,
      close: 121,
      volume: 800,
    });
  });

  test("calculates formulas and volume from raw inputs before display transforms", async () => {
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getPriceHistoryForResolution: async (symbol) => symbol === "LEFT"
        ? [
          { date: new Date("2025-01-01T00:00:00Z"), close: 100, volume: 1_000 },
          { date: new Date("2025-01-02T00:00:00Z"), close: 120, volume: 1_200 },
        ]
        : [
          { date: new Date("2025-01-01T00:00:00Z"), close: 200, volume: 2_000 },
          { date: new Date("2025-01-02T00:00:00Z"), close: 240, volume: 2_400 },
        ],
    });
    const makeSeries = (id: string, symbol: string): ChartSpec["series"][number] => (chartSeries({
      id,
      source: { kind: "security", instrument: { symbol }, fieldId: "market.ohlcv" },
      transform: "percent",
    }));
    const spec: ChartSpec = chartSpec({
      viewport: { range: "1Y", resolution: "1d" },
      panels: [{ id: "main" }, { id: "formula" }, { id: "volume" }],
      series: [makeSeries("left", "LEFT"), makeSeries("right", "RIGHT")],
      studies: [
        {
          id: "ratio",
          kind: "ratio",
          inputSeriesIds: ["left", "right"],
          parameters: {},
          panelId: "formula",
          axis: "left",
        },
        {
          id: "volume",
          kind: "volume",
          inputSeriesIds: ["left"],
          parameters: {},
          panelId: "volume",
          axis: "left",
        },
        {
          id: "sma",
          kind: "sma",
          inputSeriesIds: ["left"],
          parameters: { period: 2 },
          panelId: "main",
          axis: "left",
        },
      ],
    });

    const result = await resolveChartSpecData(spec, {
      dataProvider: provider,
      now: new Date("2025-01-02T00:00:00Z"),
      loadFredSeries: async () => fredLoad(),
    });

    expect(result.errors).toEqual([]);
    expect(result.series.find((series) => series.id === "ratio")?.points.map((point) => point.value))
      .toEqual([0.5, 0.5]);
    expect(result.series.find((series) => series.id === "volume")?.points.map((point) => point.value))
      .toEqual([1_000, 1_200]);
    expect(result.series.find((series) => series.id === "sma")).toMatchObject({
      transform: "percent",
      unit: "%",
    });
    expect(result.series.find((series) => series.id === "sma")?.points.map((point) => point.value))
      .toEqual([10]);
  });
});

describe("mergePriceHistoryWindows", () => {
  const legacyMerge = (
    current: TickerFinancials["priceHistory"],
    incoming: TickerFinancials["priceHistory"],
    resolution: "1h" | "1d",
  ) => {
    const byTimestamp = new Map<number, TickerFinancials["priceHistory"][number]>();
    for (const point of [...current, ...incoming]) {
      const timestamp = point.date.getTime();
      if (Number.isFinite(timestamp)) byTimestamp.set(timestamp, point);
    }
    const sorted = [...byTimestamp.values()].sort((left, right) => left.date.getTime() - right.date.getTime());
    if (resolution === "1h") return sorted;
    const plotted = new Set(current.map((point) => point.date.getTime()));
    const merged: TickerFinancials["priceHistory"] = [];
    for (const point of sorted) {
      const previous = merged.at(-1);
      if (!previous || point.date.getTime() - previous.date.getTime() >= 86_400_000 * 0.8) {
        merged.push(point);
      } else if (!plotted.has(previous.date.getTime()) && plotted.has(point.date.getTime())) {
        merged[merged.length - 1] = point;
      }
    }
    return merged;
  };

  test("linear merge matches the prior merge for overlaps, duplicates, and unsorted fallback", () => {
    const point = (date: string, close: number) => ({ date: new Date(date), close });
    const sortedCurrent = [
      point("2026-07-28T13:30:00Z", 110),
      point("2026-07-29T13:30:00Z", 115),
      point("2026-07-29T13:30:00Z", 116),
      point("2026-07-30T13:30:00Z", 120),
    ];
    const incoming = [
      point("2026-07-27T22:00:00Z", 111),
      // A revision of the session, not a close on another split basis (priceHistoryWindowsAgree).
      point("2026-07-29T13:30:00Z", 117),
      point("2026-07-29T22:00:00Z", 121),
    ];

    for (const current of [sortedCurrent, [...sortedCurrent].reverse()]) {
      for (const resolution of ["1h", "1d"] as const) {
        expect(mergePriceHistoryWindows(current, incoming, resolution)).toEqual(
          legacyMerge(current, incoming, resolution),
        );
      }
    }
  });

  test("a window on another split basis is dropped, not merged into the new one", () => {
    // NRDY around its 1-for-15 reverse split of 19 Aug 2026: a window acquired the evening
    // before, and the next day's tail with the same session on the new basis.
    const point = (date: string, close: number) => ({ date: new Date(date), close });
    const before = [point("2026-08-14T00:00:00Z", 0.7071), point("2026-08-17T00:00:00Z", 0.6855), point("2026-08-18T00:00:00Z", 0.6539)];
    const after = [point("2026-08-18T04:00:00Z", 9.809), point("2026-08-19T04:00:00Z", 10.1)];
    expect(priceHistoryWindowsAgree(before, after, "1d")).toBe(false);
    expect(mergePriceHistoryWindows(before, after, "1d").map((bar) => bar.close)).toEqual([9.809, 10.1]);
    // A revised close, or windows that share no session, merge as before.
    const revised = [point("2026-08-18T00:00:00Z", 0.66), point("2026-08-19T00:00:00Z", 0.67)];
    expect(mergePriceHistoryWindows(before, revised, "1d").map((bar) => bar.close)).toEqual([0.7071, 0.6855, 0.66, 0.67]);
    expect(priceHistoryWindowsAgree(before, [point("2026-08-20T00:00:00Z", 9.94)], "1d")).toBe(true);
  });
});

test("financial charts disclose snapshot vintages once without changing period or availability timestamps", async () => {
  const dataProvider = createTestDataProvider({ getTickerFinancials: async () => createTestFinancials({
    annualStatements: [{ date: "2017-06-30", totalRevenue: 96_571_000_000, netIncome: 25_489_000_000, fieldAvailability: { totalRevenue: "2018-08-03", netIncome: "2018-08-03" } }],
  }) });
  for (const timestampMode of ["period-end", "available-at"] as const) {
    const result = await resolveChartSpecData(chartSpec({ viewport: { range: "ALL", resolution: "auto" },
      series: ["totalRevenue", "netIncome"].map((field) => chartSeries({ id: field, style: "columns",
        source: { kind: "security", instrument: { symbol: "MSFT", exchange: "NASDAQ" }, fieldId: `fundamental.${field}`, period: "annual", timestampMode },
      })),
    }), { dataProvider });
    expect(result.warnings.filter((warning) => warning === FINANCIAL_VINTAGE_NOTICE)).toHaveLength(1);
    expect(result.series[0]?.points[0]).toMatchObject({ value: 96_571_000_000, observedAt: new Date("2017-06-30T00:00:00Z"), availableAt: new Date("2018-08-03T00:00:00Z"), date: new Date(timestampMode === "period-end" ? "2017-06-30T00:00:00Z" : "2018-08-03T00:00:00Z") });
  }
});

test.each([-9, 0, 12])("forward P/E chart handles reported multiple %s without inventing comparable points", async (forwardPE) => {
  const now = new Date("2026-06-01T16:00:00Z");
  const financials = { ...emptyFinancials(), fundamentals: { forwardPE },
    quote: { symbol: "TEST", price: 20, currency: "USD", change: 0, changePercent: 0, lastUpdated: now.getTime() } };
  const provider = createTestDataProvider({ getTickerFinancials: async () => financials });
  const spec = chartSpec({ viewport: { range: "1Y", resolution: "auto" }, series: [chartSeries({
    source: { kind: "security", instrument: { symbol: "TEST" }, fieldId: "valuation.forwardPE" },
  })] });
  const result = await resolveChartSpecData(spec, { dataProvider: provider, now, loadFredSeries: async () => fredLoad() });
  expect(result.errors).toEqual([]);
  if (forwardPE > 0) {
    expect(result.series[0]?.points.map((point) => point.value)).toEqual([12]);
    expect(result.series[0]?.warning).toBeUndefined();
  } else {
    expect(result.series[0]?.points).toEqual([]);
    expect(result.series[0]?.warning).toContain("not meaningful");
  }
  expect(financials.fundamentals.forwardPE).toBe(forwardPE);
});

describe("one-day charts show the latest session", () => {
  const hourlyBars = (from: string, to: string, close: number) => {
    const bars = [];
    for (let time = Date.parse(from); time <= Date.parse(to); time += 60 * 60_000) {
      bars.push({ date: new Date(time), open: close, high: close, low: close, close });
    }
    return bars;
  };
  const resolveDay = async (symbol: string, exchange: string, bars: ReturnType<typeof hourlyBars>,
    quote?: { previousClose: number; lastUpdated: number }) => {
    const provider = createTestDataProvider({ getPriceHistoryForResolution: async () => bars });
    const source = { kind: "security" as const, instrument: { symbol, exchange }, fieldId: "market.ohlcv" };
    return resolveChartSpecData(chartSpec({ viewport: { range: "1D", resolution: "1h" }, series: [chartSeries({ style: "candles", source })] }), {
      dataProvider: provider, now: new Date("2026-10-03T12:00:00Z"), loadFredSeries: async () => fredLoad(),
      ...(quote ? { quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source),
        { symbol, price: 1, currency: "USD", change: 0, changePercent: 0, ...quote }]]) } : {}),
    });
  };

  test("opens at the venue's open on a weekend and measures from the close before it", async () => {
    const bars = [...hourlyBars("2026-10-01T13:30:00Z", "2026-10-01T19:30:00Z", 330), ...hourlyBars("2026-10-02T13:30:00Z", "2026-10-02T19:30:00Z", 333)];
    const fromBars = await resolveDay("AAPL", "NASDAQ", bars);
    expect(fromBars.viewport).toEqual({ start: new Date("2026-10-02T13:30:00Z"), end: new Date("2026-10-02T19:30:00Z") });
    expect(fromBars.series[0]?.priorClose).toBe(330);
    // The quote's own reference wins when it describes the session shown, as the legend's change does.
    const fromQuote = await resolveDay("AAPL", "NASDAQ", bars, { previousClose: 330.31, lastUpdated: Date.parse("2026-10-02T17:00:00Z") });
    expect(fromQuote.series[0]?.priorClose).toBe(330.31);
    const newerQuote = await resolveDay("AAPL", "NASDAQ", bars, { previousClose: 333, lastUpdated: Date.parse("2026-10-05T13:35:00Z") });
    expect(newerQuote.series[0]?.priorClose).toBe(330);
  });

  test("asks US listings for extended hours and falls back to the regular session when they are not served", async () => {
    const requests: Array<string | undefined> = [];
    const bars = [...hourlyBars("2026-10-01T13:30:00Z", "2026-10-01T19:30:00Z", 330), ...hourlyBars("2026-10-02T08:00:00Z", "2026-10-02T23:00:00Z", 333)];
    const resolveExtended = (symbol: string, exchange: string, served: boolean, contract?: BrokerContractRef) => resolveChartSpecData(chartSpec({
      viewport: { range: "1D", resolution: "1h", extendedHours: true },
      series: [chartSeries({ style: "candles", source: { kind: "security", instrument: { symbol, exchange, ...(contract ? { instrument: contract } : {}) }, fieldId: "market.ohlcv" } })],
    }), {
      dataProvider: createTestDataProvider({
        getPriceHistoryForResolutionWithMetadata: async (_symbol, _exchange, _range, resolution, context) => {
          requests.push(context?.historySession);
          const extended = served && context?.historySession === "extended";
          return { points: extended ? bars : bars.filter((bar) => bar.date.getUTCHours() >= 13 && bar.date.getUTCHours() < 20), resolution,
            ...(extended ? { extendedHours: true } : {}) };
        },
      }),
      now: new Date("2026-10-03T12:00:00Z"), loadFredSeries: async () => fredLoad(),
    });

    const served = await resolveExtended("AAPL", "NASDAQ", true);
    // The day opens with the 04:00 New York pre-market and runs through the after-hours.
    expect(served.viewport).toEqual({ start: new Date("2026-10-02T08:00:00Z"), end: new Date("2026-10-02T23:00:00Z") });
    expect(served.warnings).toEqual([]);
    const unserved = await resolveExtended("AAPL", "NASDAQ", false);
    expect(unserved.viewport?.start).toEqual(new Date("2026-10-02T14:00:00Z"));
    expect(unserved.warnings).toContain("AAPL:NASDAQ: pre-market and after-hours bars are unavailable; the chart shows the regular session.");
    await resolveExtended("7203.T", "JPX", true);
    expect(requests).toEqual(["extended", "extended", undefined]);
    // A broker's dollar contract routed through SMART asks too; its options do not.
    requests.length = 0;
    const routed = { brokerId: "aries", brokerInstanceId: "sim", symbol: "AAPL", secType: "STK", exchange: "SMART", currency: "USD" };
    expect((await resolveExtended("AAPL", "SMART", true, routed)).viewport?.start).toEqual(new Date("2026-10-02T08:00:00Z"));
    await resolveExtended("AAPL261218C00300000", "", true, { ...routed, localSymbol: "AAPL261218C00300000", secType: "OPT", right: "C", strike: 300, lastTradeDateOrContractMonth: "20261218", multiplier: "100" });
    expect(requests).toEqual(["extended", undefined]);
  });

  test("4h bars with extended hours start at the 04:00 pre-market open, on first paint as once the chart lands", async () => {
    const bars = hourlyBars("2026-10-02T08:00:00Z", "2026-10-02T23:00:00Z", 333);
    const spec = chartSpec({
      viewport: { range: "1W", resolution: "4h", extendedHours: true },
      series: [chartSeries({ style: "candles", source: { kind: "security", instrument: { symbol: "AAPL", exchange: "NASDAQ" }, fieldId: "market.ohlcv" } })],
    });
    const settled = await resolveChartSpecData(spec, {
      dataProvider: createTestDataProvider({
        getChartResolutionSupport: () => [{ resolution: "1h", maxRange: "1Y" }],
        getPriceHistoryForResolutionWithMetadata: async (_symbol, _exchange, _range, resolution) => ({ points: bars, resolution, extendedHours: true }),
      }),
      now: new Date("2026-10-03T12:00:00Z"), loadFredSeries: async () => fredLoad(),
    });
    const times = (result: { series: Array<{ points: Array<{ date: Date }> }> } | null) => result?.series[0]?.points.map((point) => point.date.toISOString());
    const anchored = ["2026-10-02T08:00:00.000Z", "2026-10-02T12:00:00.000Z", "2026-10-02T16:00:00.000Z", "2026-10-02T20:00:00.000Z"];
    expect(times(settled)).toEqual(anchored);
    const seeded = seedChartResolutionResult(spec, new Map([[chartQuoteOverrideKeyForSource(spec.series[0]!.source), bars]]), new Date("2026-10-03T12:00:00Z"));
    expect(times(seeded)).toEqual(anchored);
  });

  /** GP QQQ 1D extended printed $654.41 -0.28%: the last bar's price beside a quote's move read a moment apart, -0.39% from the 656.95 close. */
  test("the legend moves with the regular session on its bars, and with the latest print on bars that run into extended hours, each its last bar's move", async () => {
    const bars = [...hourlyBars("2026-10-01T13:30:00Z", "2026-10-01T19:30:00Z", 330), ...hourlyBars("2026-10-02T08:00:00Z", "2026-10-02T12:00:00Z", 333),
      ...hourlyBars("2026-10-02T13:30:00Z", "2026-10-02T19:30:00Z", 336.6), ...hourlyBars("2026-10-02T20:00:00Z", "2026-10-02T23:00:00Z", 326.7)];
    const source = { kind: "security" as const, instrument: { symbol: "AAPL", exchange: "NASDAQ" }, fieldId: "market.ohlcv" };
    // After Friday's session: up 2% to a 336.60 close, then 326.70 after hours, 1% under Thursday's 330 close.
    let quote = { symbol: "AAPL", currency: "USD", price: 326.7, change: -3.3, changePercent: -1, previousClose: 330,
      regularClose: 336.6, regularCloseSessionDate: "2026-10-02", changeSessionDate: "2026-10-02", marketState: "POSTPOST" as const,
      listingExchangeName: "NASDAQ", lastUpdated: Date.parse("2026-10-02T23:59:00Z") };
    const legend = async (extendedHours: boolean) => (await resolveChartSpecData(chartSpec({
      viewport: { range: "1D", resolution: "1h", ...(extendedHours ? { extendedHours: true } : {}) },
      series: [chartSeries({ style: "candles", source })],
    }), {
      dataProvider: createTestDataProvider({
        getPriceHistoryForResolutionWithMetadata: async (_symbol, _exchange, _range, resolution, context) => {
          const extended = context?.historySession === "extended";
          return { points: extended ? bars : bars.filter((bar) => bar.date.getUTCHours() >= 13 && bar.date.getUTCHours() < 20), resolution,
            ...(extended ? { extendedHours: true } : {}) };
        },
      }),
      now: new Date("2026-10-03T12:00:00Z"), loadFredSeries: async () => fredLoad(),
      quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(source), quote]]),
    })).series[0]?.latestChangePercent;
    // As `quote` heads Last: the session's +2%, the after-hours print beside it.
    expect(await legend(false)).toBeCloseTo(2, 8);
    expect(await legend(true)).toBeCloseTo(-1, 8);
    // A quote that has moved on from the last bar (324.06, -1.8%), or whose change lags its price, still prints the
    // last bar's move from the prior close the chart draws: -1%.
    quote = { ...quote, price: 324.06, change: -5.94, changePercent: -1.8 };
    expect(await legend(true)).toBeCloseTo(-1, 8);
    quote = { ...quote, price: 327.45, change: -3.3, changePercent: -1 };
    expect(await legend(true)).toBeCloseTo(-1, 8);
  });

  test("keeps a rolling day for crypto", async () => {
    const result = await resolveDay("BTC-USD", "CCC", hourlyBars("2026-10-02T00:00:00Z", "2026-10-03T11:00:00Z", 84_000));
    expect(result.viewport).toEqual({ start: new Date("2026-10-02T12:00:00Z"), end: new Date("2026-10-03T12:00:00Z") });
    expect(result.series[0]?.priorClose).toBeUndefined();
  });

  test("a closed FX weekend fits the observed day without changing an open or explicit view", async () => {
    const start = new Date("2026-11-26T22:29:00Z");
    const end = new Date("2026-11-27T21:59:00Z");
    const history = [start, new Date("2026-11-27T17:59:00Z"), end].map((date, index) => ({ date, close: 1358 - index }));
    const source = { kind: "security" as const, instrument: { symbol: "USDNGN=X", exchange: "CCY" }, fieldId: "market.close" };
    const spec = chartSpec({ viewport: { range: "1D", resolution: "1m" }, series: [chartSeries({ source })] });
    const now = new Date("2026-11-28T11:00:00Z");
    const market = { dataProvider: createTestDataProvider({ getPriceHistoryForResolution: async () => history }), now };
    for (const result of [await resolveChartSpecData(spec, market),
      seedChartResolutionResult(spec, new Map([[chartQuoteOverrideKeyForSource(source), history]]), now)]) {
      expect(result?.viewport).toEqual({ start, end });
      expect(result?.series[0]?.points.map((point) => point.date)).toEqual(history.map((point) => point.date));
    }
    const reopened = new Date("2026-11-29T22:15:00Z");
    expect((await resolveChartSpecData(spec, { ...market, now: reopened })).viewport?.end).toEqual(reopened);
    const explicit = { ...spec, viewport: { ...spec.viewport, dateWindow: { start: start.toISOString(), end: now.toISOString() } } };
    expect((await resolveChartSpecData(explicit, market)).viewport).toEqual({ start, end: now });
  });
});

describe("Auto charts a young listing over the range it has traded", () => {
  const NOW = new Date("2026-10-02T22:00:00Z");
  const DAY = 86_400_000;
  const support = [
    { resolution: "1m", maxRange: "1W" }, { resolution: "5m", maxRange: "1M" }, { resolution: "15m", maxRange: "3M" },
    { resolution: "30m", maxRange: "6M" }, { resolution: "1h", maxRange: "1Y" }, { resolution: "1d", maxRange: "5Y" },
    { resolution: "1wk", maxRange: "5Y" }, { resolution: "1mo", maxRange: "ALL" },
  ] as const;
  const minutes: Record<string, number> = { "1m": 1, "5m": 5, "15m": 15, "30m": 30, "1h": 60 };
  // What a source serves at each interval for a US listing that traded on these days.
  const listingBars = (sessions: string[], resolution: string) => {
    const bar = (time: number) => ({ date: new Date(time), open: 17, high: 18, low: 16, close: 17, volume: 1000 });
    const step = minutes[resolution];
    if (step) return sessions.flatMap((day) => Array.from({ length: Math.ceil(390 / step) },
      (_, index) => bar(Date.parse(`${day}T13:30:00Z`) + index * step * 60_000)));
    const period = (day: string) => {
      const time = Date.parse(day);
      if (resolution === "1wk") return time - ((new Date(time).getUTCDay() + 6) % 7) * DAY;
      return resolution === "1mo" ? Date.parse(`${day.slice(0, 7)}-01`) : time;
    };
    return [...new Set(sessions.map(period))].map(bar);
  };
  const resolveListing = async (sessions: string[], range: "5Y" | "ALL") => {
    const requested = new Set<string>();
    const provider = createTestDataProvider({
      getTickerFinancials: async () => emptyFinancials(),
      getChartResolutionSupport: () => [...support],
      getPriceHistoryForResolution: async (_symbol, _exchange, _range, resolution) => {
        requested.add(resolution);
        return listingBars(sessions, resolution);
      },
    });
    const result = await resolveChartSpecData(chartSpec({
      viewport: { range, resolution: "auto" },
      series: [chartSeries({ source: { kind: "security", instrument: { symbol: "ACCV", exchange: "NASDAQ" }, fieldId: "market.close" } })],
    }), { dataProvider: provider, now: NOW, loadFredSeries: async () => fredLoad() }, undefined, { awaitResolutionSupport: true });
    return { result, requested };
  };

  test("two or three daily bars chart their days at five-minute bars on 5Y and ALL", async () => {
    for (const sessions of [["2026-09-30", "2026-10-01", "2026-10-02"], ["2026-10-01", "2026-10-02"]]) {
      for (const range of ["5Y", "ALL"] as const) {
        const { result } = await resolveListing(sessions, range);
        expect(result.errors).toEqual([]);
        expect(result.resolution).toBe("5m");
        expect(result.series[0]?.points).toHaveLength(sessions.length * 78);
        expect(result.viewport).toEqual({ start: new Date(`${sessions[0]}T13:30:00Z`), end: new Date(`${sessions.at(-1)}T19:55:00Z`) });
      }
    }
  });

  test("a listing with enough bars keeps its range and interval", async () => {
    const sessions: string[] = [];
    for (let time = Date.parse("2021-01-04"); time <= Date.parse("2026-10-02"); time += DAY) {
      if (new Date(time).getUTCDay() % 6) sessions.push(new Date(time).toISOString().slice(0, 10));
    }
    const fiveYear = await resolveListing(sessions, "5Y");
    expect(fiveYear.result.resolution).toBe("1wk");
    expect([...fiveYear.requested]).toEqual(["1wk"]);
    const all = await resolveListing(sessions, "ALL");
    expect(all.result.resolution).toBe("1mo");
    expect(all.result.viewport).toBeUndefined();
    expect([...all.requested]).toEqual(["1mo"]);
  });
});

describe("Auto charts a listing in its first session from its intraday bars", () => {
  // What Gloom Cloud answered, signed out, for a NASDAQ listing at 20:24 UTC on its first day of trading
  // (19 Nov 2026): bars at every intraday size, and nothing at daily, weekly or monthly size.
  const NOW = Date.parse("2026-11-19T20:24:00Z");
  const served = firstSessionBars as Record<string, Array<[string, number, number, number, number, number]>>;
  const noData = { status: "empty", data: null, reasonCode: "NO_DATA" } as const;
  const resolveFirstSession = async (range: TimeRange, options: { coarse?: () => Promise<unknown>; intraday?: boolean } = {}) => {
    const asked: string[] = [];
    const original = apiClient.getCloudHistory;
    apiClient.getCloudHistory = (async (symbol: string, exchange: string, params: CloudHistoryParams = {}) => {
      const interval = params.interval ?? "";
      asked.push(interval);
      const bars = options.intraday === false ? undefined : served[interval];
      if (!bars) return options.coarse ? options.coarse() : noData;
      return { status: "success", asOf: bars.at(-1)![0],
        data: bars.map(([date, open, high, low, close, volume]) => ({ date, open, high, low, close, volume })),
        historySession: { version: 1, kind: "regular", calendar: "us-equity", timeZone: "America/New_York", symbol, exchange, interval,
          source: "gloom", timestampConvention: "bar-open", barAlignment: "session-open", observedAt: NOW } };
    }) as typeof apiClient.getCloudHistory;
    setSystemTime(NOW);
    try {
      const router = new AssetDataRouter(new GloomberbCloudProvider());
      const result = await resolveChartSpecData(buildPriceChartPreset("NEWCO:NASDAQ", range), {
        dataProvider: createTestDataProvider({
          getChartResolutionSupport: (...args) => router.getChartResolutionSupport(...args),
          getPriceHistoryWithMetadata: (...args) => router.getPriceHistoryWithMetadata(...args),
          getPriceHistoryForResolutionWithMetadata: (...args) => router.getPriceHistoryForResolutionWithMetadata(...args),
        }),
        now: new Date(NOW), loadFredSeries: async () => fredLoad(),
      }, undefined, { awaitResolutionSupport: true });
      return { result, asked };
    } finally {
      apiClient.getCloudHistory = original;
      setSystemTime();
    }
  };

  test("every range charts the session's one-minute bars from the first trade, not an error", async () => {
    for (const range of ["5Y", "ALL", "1Y", "3M", "1M"] as const) {
      const { result } = await resolveFirstSession(range);
      expect(result.errors, range).toEqual([]);
      expect(result.resolution, range).toBe("1m");
      expect(result.series[0]?.points, range).toHaveLength(served["1min"]!.length);
      expect(result.viewport?.start, range).toEqual(new Date("2026-11-19T16:48:00Z"));
    }
  });

  test("a listing with no bars at any size says so, and a failing source still reads as a failure", async () => {
    const none = await resolveFirstSession("5Y", { intraday: false });
    expect(none.result.errors).toEqual(["NEWCO:NASDAQ: No price history for NEWCO:NASDAQ."]);
    const failing = await resolveFirstSession("5Y", { coarse: async () => { throw new ApiRequestError("Service unavailable", 503); } });
    expect(failing.result.errors).toEqual(["NEWCO:NASDAQ: No source could load history for NEWCO just now"]);
    // A failure says nothing about the listing's age: its intraday bars are not asked for in place of the range.
    expect(failing.asked.filter((interval) => served[interval])).toEqual([]);
  });

  test("Auto falls back to daily bars with a short expiry when intraday coverage is unsupported, while US intraday outages preserve the error and recover on the same cache", async () => {
    const now = Date.parse("2026-12-07T15:30:00Z");
    const dailyBars = [
      { date: "2026-11-10", open: 44.0, high: 44.5, low: 43.8, close: 44.2, volume: 1000 },
      { date: "2026-12-03", open: 45.2, high: 45.9, low: 45.0, close: 45.8, volume: 1200 },
      { date: "2026-12-04", open: 45.8, high: 46.4, low: 45.7, close: 46.2, volume: 1400 },
    ];
    const intraday15m = [
      { date: "2026-12-07 14:45:00", open: 229.0, high: 230.0, low: 228.5, close: 229.5, volume: 5000 },
      { date: "2026-12-07 15:00:00", open: 229.5, high: 230.5, low: 229.2, close: 230.2, volume: 6000 },
    ];
    let petrIntradayAvailable = false;
    let aaplOutage = true;
    const asked: Array<{ symbol: string; interval?: string }> = [];
    const original = apiClient.getCloudHistory;
    apiClient.getCloudHistory = (async (symbol: string, _exchange: string, params: CloudHistoryParams = {}) => {
      asked.push({ symbol, interval: params.interval });
      if (symbol === "PETR4") {
        if (params.interval === "15min") {
          return petrIntradayAvailable
            ? { status: "success", asOf: "2026-12-07 15:00:00", data: intraday15m }
            : { status: "empty", data: null, reasonCode: "NO_DATA" };
        }
        if (params.interval === "5min") {
          return { status: "unsupported", data: null, reasonCode: "UNSUPPORTED_RANGE", message: "B3 listings have daily bars only." };
        }
        if (params.interval === "1day") {
          return { status: "success", asOf: "2026-12-04", data: dailyBars };
        }
      }
      if (symbol === "AAPL") {
        if (params.interval === "15min") {
          if (aaplOutage) throw new ApiRequestError("Service unavailable", 503);
          return { status: "success", asOf: "2026-12-07 15:00:00", data: intraday15m };
        }
        if (params.interval === "1day") {
          return { status: "success", asOf: "2026-12-04", data: dailyBars };
        }
      }
      return { status: "empty", data: null, reasonCode: "NO_DATA" };
    }) as typeof apiClient.getCloudHistory;
    setSystemTime(now);
    try {
      const router = new AssetDataRouter(new GloomberbCloudProvider());
      const makeSources = (at: number) => ({
        dataProvider: createTestDataProvider({
          getChartResolutionSupport: (...args) => router.getChartResolutionSupport(...args),
          getPriceHistoryWithMetadata: (...args) => router.getPriceHistoryWithMetadata(...args),
          getPriceHistoryForResolutionWithMetadata: (...args) => router.getPriceHistoryForResolutionWithMetadata(...args),
        }),
        now: new Date(at),
        loadFredSeries: async () => fredLoad(),
      });

      // Unsupported intraday coverage on a Brazilian equity falls back to daily with a notice and a short expiry.
      const petrCache = new ChartResolveCache();
      const oneMonth = await resolveChartSpecData(buildPriceChartPreset("PETR4:B3", "1M"), makeSources(now), petrCache, { awaitResolutionSupport: true });
      expect(oneMonth.errors).toEqual([]);
      expect(oneMonth.resolution).toBe("1d");
      expect(oneMonth.series[0]?.points).toHaveLength(3);
      expect(oneMonth.warnings).toContain("PETR4:B3: intraday price history is unavailable; showing daily bars.");

      const oneDay = await resolveChartSpecData(buildPriceChartPreset("PETR4:B3", "1D"), makeSources(now), undefined, { awaitResolutionSupport: true });
      expect(oneDay.errors).toEqual([]);
      expect(oneDay.resolution).toBe("1d");
      expect(oneDay.series[0]?.points.length).toBeGreaterThanOrEqual(2);
      expect(oneDay.warnings).toContain("PETR4:B3: intraday price history is unavailable; showing daily bars.");

      // After the fallback's short expiry, the same cache re-checks intraday and recovers when bars exist.
      petrIntradayAvailable = true;
      const afterExpiry = now + INTRADAY_FALLBACK_MAX_AGE_MS + 1_000;
      setSystemTime(afterExpiry);
      const petrRecovered = await resolveChartSpecData(buildPriceChartPreset("PETR4:B3", "1M"), makeSources(afterExpiry), petrCache, { awaitResolutionSupport: true });
      expect(petrRecovered.errors).toEqual([]);
      expect(petrRecovered.resolution).toBe("15m");
      expect(petrRecovered.series[0]?.points).toHaveLength(2);
      expect(petrRecovered.warnings).not.toContain("PETR4:B3: intraday price history is unavailable; showing daily bars.");

      // A US listing experiencing a transient intraday outage keeps the outage error (never silently downgrades to daily)
      // and immediately recovers to intraday on the same cache once the outage clears.
      setSystemTime(now);
      const aaplCache = new ChartResolveCache();
      const aaplOutageResult = await resolveChartSpecData(buildPriceChartPreset("AAPL:NASDAQ", "1M"), makeSources(now), aaplCache, { awaitResolutionSupport: true });
      expect(aaplOutageResult.errors).toEqual(["AAPL:NASDAQ: No source could load history for AAPL just now"]);
      expect(asked.filter((call) => call.symbol === "AAPL").map((call) => call.interval)).toEqual(["15min"]);

      aaplOutage = false;
      const aaplRecovered = await resolveChartSpecData(buildPriceChartPreset("AAPL:NASDAQ", "1M"), makeSources(now + 1_000), aaplCache, { awaitResolutionSupport: true });
      expect(aaplRecovered.errors).toEqual([]);
      expect(aaplRecovered.resolution).toBe("15m");
      expect(aaplRecovered.series[0]?.points).toHaveLength(2);

      // Explicit manual intraday resolution still surfaces an error instead of downgrading.
      petrIntradayAvailable = false;
      const manualSpec = buildPriceChartPreset("PETR4:B3", "1M");
      manualSpec.viewport.resolution = "15m";
      const manual = await resolveChartSpecData(manualSpec, makeSources(now), undefined, { awaitResolutionSupport: true });
      expect(manual.errors.length).toBeGreaterThan(0);
    } finally {
      apiClient.getCloudHistory = original;
      setSystemTime();
    }
  });
});
