import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createTestDataProvider } from "../test-support/data-provider";
import type { CorporateActionsData, PricePoint, Quote } from "../types/financials";
import { chartQuoteOverrideKeyForSource } from "./live-quotes";
import { comparisonLegCurrencies, comparisonNoticeWarns, resolvePriceComparison } from "./price-comparison";
import { resolveChartSpecData } from "./resolve";
import { ChartResolveCache } from "./resolve-context";
import { seedChartResolutionResult } from "./chart-seed";
import { summarizeResolvedSeries } from "./reporting";
import { CHART_SPEC_VERSION, type ChartSpec } from "./types";
import { buildCompositeChartScene } from "../components/chart/composite/scene";
import { setReaderClockZone } from "../utils/utc-time";

// The expected times are UTC's: every test reads them there, whatever the host's zone.
beforeEach(() => setReaderClockZone("UTC"));

const date = (day: string) => new Date(day);
const rows = (values: [string, number][]): PricePoint[] => values.map(([day, close]) => ({ date: date(day), close }));
const spec = (resolution: "1d" | "1wk" = "1d"): ChartSpec => ({
  version: CHART_SPEC_VERSION,
  viewport: { range: "5Y", resolution, dateWindow: { start: "2021-01-01", end: "2026-09-10" } },
  panels: [{ id: "main" }], studies: [],
  series: ["OLDER", "NEWER"].map((symbol) => ({
    id: symbol, source: { kind: "security", instrument: { symbol, exchange: "NASDAQ" }, fieldId: "market.close" },
    style: "line", transform: "percent", axis: "left", panelId: "main", interpolation: "none",
  })),
});
const histories = {
  OLDER: rows([["2021-01-04", 100], ["2022-05-02", 80], ["2022-05-09", 90], ["2026-09-07", 180], ["2026-09-10", 200]]),
  NEWER: rows([["2022-05-02", 50], ["2022-05-09", 55], ["2026-09-07", 60]]),
};
function sources(history: Record<string, PricePoint[]> = histories) {
  const getHistory = async (symbol: string) => history[symbol] ?? [];
  return {
    now: date("2026-09-10T18:00:00Z"),
    dataProvider: createTestDataProvider({
      getQuote: async (symbol) => ({ symbol, currency: "USD", instrumentType: "ETF", price: 999, change: 0, changePercent: 50, lastUpdated: Date.parse("2026-09-10T18:00:00Z") }),
      getTickerFinancials: async (symbol) => ({ annualStatements: [], quarterlyStatements: [], priceHistory: history[symbol] ?? [] }),
      getDetailedPriceHistory: getHistory,
      getPriceHistory: getHistory,
      getPriceHistoryForResolution: getHistory,
    }),
    loadFredSeries: async () => ({ data: { observations: [], info: null }, fetchedAt: 0, stale: false, source: "network" as const }),
  };
}

test("weekend 1D comparison fits only the plotted span in seed, resolution, and projection", async () => {
  const now = date("2026-11-28T11:00:00Z");
  for (const [symbol, exchange, start, end] of [
    ["AAPL", "NASDAQ", "2026-11-27T14:30:00Z", "2026-11-27T17:59:00Z"],
    ["0700", "HKEX", "2026-11-27T01:30:00Z", "2026-11-27T07:59:00Z"],
  ] as const) {
    const coinTail = "2026-11-28T10:59:00Z";
    const history = { [symbol]: rows([[start, 100], [end, 101]]), "BTC-USD": rows([[start, 200], [end, 190], [coinTail, 220]]) };
    const input: ChartSpec = { ...spec(), viewport: { range: "1D", resolution: "1m" },
      series: [[symbol, exchange], ["BTC-USD", "CCC"]].map(([symbol, exchange], index) => ({ ...spec().series[index]!,
        id: symbol!, source: { kind: "security", instrument: { symbol: symbol!, exchange }, fieldId: "market.close" } })) };
    const market = { ...sources(history), now };
    market.dataProvider.getQuote = async (symbol) => ({ symbol, currency: "USD", instrumentType: symbol === "BTC-USD" ? "Cryptocurrency" : "Common Stock",
      price: 999, change: 0, changePercent: 0, lastUpdated: +now });
    const cache = new Map(input.series.map((entry) => [chartQuoteOverrideKeyForSource(entry.source), history[entry.id]!]));
    const viewport = { start: date(start), end: date(end) };
    const loaded = await resolveChartSpecData(input, market);
    const seed = seedChartResolutionResult(input, cache, now)!;
    for (const result of [loaded, seed]) {
      expect(result.viewport).toEqual(viewport);
      const scene = buildCompositeChartScene(result.series, input.panels, { width: 100, height: 20, viewport: result.viewport })!;
      expect(scene.startTime).toBe(+viewport.start);
      expect(scene.panels[0]?.series.map((leg) => leg.points.at(-1)?.timestamp)).toEqual([+viewport.end, +viewport.end]);
      expect(scene.panels[0]?.series[0]?.points.at(-1)?.xRatio).toBeGreaterThan(0.85);
    }
    const panned = { start: date(start), end: date(coinTail) };
    expect((await resolveChartSpecData(input, market, new ChartResolveCache(), { requestViewport: panned })).viewport).toEqual(panned);
    expect(seedChartResolutionResult(input, cache, now, { requestViewport: panned })?.viewport).toEqual(panned);
    const raw = { ...input, series: input.series.map((entry) => ({ ...entry, transform: "raw" as const })) };
    expect((await resolveChartSpecData(raw, market)).viewport?.end).toEqual(date(coinTail));
  }
});

describe("normalized market price comparison", () => {
  test("generated YTD includes December 31's close, while an authored start measures from the prior close", async () => {
    const raw = spec();
    const generated: ChartSpec = { ...raw, viewport: { ...raw.viewport, range: "1Y",
      dateWindow: { start: "2025-12-31", end: "2026-11-26", endAtLatestObservation: true, returnPeriod: "YTD" } } };
    const history = {
      OLDER: rows([["2025-12-30", 265.91], ["2025-12-31", 264.91], ["2026-11-25", 197.21]]),
      NEWER: rows([["2025-12-30", 154.24], ["2025-12-31", 153.19], ["2026-11-25", 92.16]]),
    };
    const market = { ...sources(history), now: date("2026-11-26T00:22:00Z") };
    const result = await resolveChartSpecData(generated, market);
    expect(Object.values(result.priceComparison?.legs ?? {}).map((leg) => [leg.baseDay, leg.endDay]))
      .toEqual([["2025-12-31", "2026-11-25"], ["2025-12-31", "2026-11-25"]]);
    expect(result.series.map((series) => series.points.at(-1)?.value?.toFixed(2))).toEqual(["-25.56", "-39.84"]);
    const authored = await resolveChartSpecData({ ...generated, viewport: { ...generated.viewport,
      dateWindow: { start: "2025-12-31", end: "2026-11-26" } } }, market);
    expect(Object.values(authored.priceComparison?.legs ?? {}).map((leg) => leg.baseDay)).toEqual(["2025-12-30", "2025-12-30"]);
    const seeded = seedChartResolutionResult(generated, new Map(generated.series.map((series) =>
      [chartQuoteOverrideKeyForSource(series.source), history[series.id as keyof typeof history]])), market.now);
    expect(seeded?.priceComparison?.legs).toEqual(result.priceComparison?.legs);
  });

  for (const resolution of ["1d", "1wk"] as const) {
    test(`${resolution} uses shared inception and endpoint in chart, buffered rendering and raw report`, async () => {
      const result = await resolveChartSpecData(spec(resolution), sources());
      expect(result.priceComparison).toMatchObject({ start: Date.parse("2022-05-02"), end: Date.parse("2026-09-07") });
      for (const collection of [result.series, result.bufferedSeries!, result.legendSeries!]) {
        expect(collection.map((s) => s.points[0]?.value)).toEqual([0, 0]);
        expect(collection.map((s) => s.points.at(-1)?.value)).toEqual([125, 20]);
        expect(collection.map((s) => s.latestChangePercent)).toEqual([undefined, undefined]);
      }
      expect(summarizeResolvedSeries(result.series[0]!)).toMatchObject({
        startDate: "2022-05-02T00:00:00.000Z", endDate: "2026-09-07T00:00:00.000Z", startValue: 80, endValue: 180, return: 1.25,
      });
      expect(histories.OLDER[0]?.close).toBe(100);
      const seeded = seedChartResolutionResult(spec(resolution), new Map(spec().series.map((s) => [chartQuoteOverrideKeyForSource(s.source), histories[s.id as keyof typeof histories]])));
      expect(seeded?.series.map((s) => s.points.at(-1)?.value)).toEqual([125, 20]);
      expect(seeded?.priceComparison?.start).toBe(result.priceComparison?.start);
    });
  }

  test("a split inside a leg's window is named, with the returns said to be split-adjusted; one on its base day, after its end or a spinoff's adjustment is not", async () => {
    const splits: Record<string, CorporateActionsData["splits"]> = {
      OLDER: [
        { date: "2022-05-02", fromFactor: 1, toFactor: 2 },
        { date: "2023-06-01", ratio: 0.05, fromFactor: 20, toFactor: 1, description: "1:20" },
        { date: "2024-01-02", ratio: 1.0526, fromFactor: 1, toFactor: 1.0526 },
        { date: "2026-09-08", fromFactor: 1, toFactor: 3 },
      ],
      NEWER: [{ date: "2024-03-01", ratio: 4, fromFactor: 1, toFactor: 4, description: "4:1" }],
    };
    const base = sources();
    const getCorporateActions = async (symbol: string): Promise<CorporateActionsData> => ({ symbol, dividends: [], splits: splits[symbol] ?? [], earnings: [] });
    const withSplits = { ...base, dataProvider: new Proxy(base.dataProvider, { get: (target, property, receiver) => (
      property === "getCorporateActions" ? getCorporateActions : Reflect.get(target, property, receiver)
    ) }) };
    const result = await resolveChartSpecData(spec("1d"), withSplits);
    const notice = "Splits in range: OLDER 1-for-20 reverse on Thu 1 Jun 2023; NEWER 4-for-1 on Fri 1 Mar 2024; returns are split-adjusted.";
    expect(result.splitNotice).toBe(notice);
    expect(result.warnings).toContain(notice);
    // A window that ends before the splits names none.
    const before = { ...spec("1d"), viewport: { ...spec("1d").viewport, dateWindow: { start: "2021-01-01", end: "2022-05-09" } } };
    expect((await resolveChartSpecData(before, withSplits)).splitNotice).toBeUndefined();
  });

  /** SOXS's closes fell 18.4x on Tue 26 May 2026, a day with no split, under a note that called them split-adjusted. */
  test("a close over 5x the one before or under its fifth is named, a split's day or not, and the returns are not called split-adjusted", async () => {
    const jumped = {
      OLDER: rows([["2021-01-04", 100], ["2022-05-02", 1500], ["2022-05-09", 81], ["2026-09-07", 90]]),
      NEWER: rows([["2022-05-02", 50], ["2023-06-01", 50], ["2023-06-02", 1000], ["2026-09-07", 1200]]),
    };
    const splits: Record<string, CorporateActionsData["splits"]> = {
      NEWER: [{ date: "2023-06-02", ratio: 0.05, fromFactor: 20, toFactor: 1, description: "1:20" }],
    };
    const resolve = async (history: Record<string, PricePoint[]>) => {
      const base = sources(history);
      const getCorporateActions = async (symbol: string): Promise<CorporateActionsData> => ({ symbol, dividends: [], splits: splits[symbol] ?? [], earnings: [] });
      return resolveChartSpecData(spec("1d"), { ...base, dataProvider: new Proxy(base.dataProvider, { get: (target, property, receiver) => (
        property === "getCorporateActions" ? getCorporateActions : Reflect.get(target, property, receiver)
      ) }) });
    };
    const both = await resolve(jumped);
    expect(both.series.map((entry) => entry.points.length)).toEqual([0, 0]);
    expect(both.splitNotice).toContain("NEWER: close rises 20× on Fri 2 Jun 2023 near the Fri 2 Jun 2023 split.");
    const one = await resolve({ ...jumped, NEWER: histories.NEWER });
    expect(one.series[0]?.points).toEqual([]);
    expect(one.bufferedSeries?.[0]?.points).toEqual([]);
    expect(one.series[1]?.points.length).toBeGreaterThan(0);
    expect(one.splitNotice).toContain("OLDER: close falls 18.5× on Mon 9 May 2022 with no split recorded nearby. A consistent price basis cannot be verified; returns withheld.");
  });

  test("a monthly split-basis break is not a daily move; later windows still show returns", async () => {
    const data = {
      OLDER: rows([["2023-07-01", 10], ["2023-08-01", 10], ["2023-09-01", 11], ["2023-10-01", 11], ["2023-11-01", 12]]),
      NEWER: rows([["2023-07-01", 1.55], ["2023-08-01", 1.417], ["2023-09-01", 11.898], ["2023-10-01", 11.77], ["2023-11-01", 12.38]]),
    };
    const chart = (start: string): ChartSpec => ({ ...spec(), viewport: { range: "ALL", resolution: "1mo",
      dateWindow: { start, end: "2023-11-30" }, totalReturn: true } });
    const base = sources(data);
    const actions = async (symbol: string): Promise<CorporateActionsData> => ({ symbol, currency: "USD", coverage: { dividends: "available" },
      dividends: [], earnings: [], splits: symbol === "NEWER" ? [{ date: "2023-08-31", fromFactor: 10, toFactor: 1, ratio: 0.1 }] : [] });
    const dataProvider = new Proxy(base.dataProvider, { get: (target, property, receiver) =>
      property === "getCorporateActions" ? actions : Reflect.get(target, property, receiver) });
    const mixed = await resolveChartSpecData(chart("2023-07-01"), { ...base, dataProvider });
    expect(mixed.splitNotice).toContain("close rises 8.4× in the monthly bar dated Fri 1 Sep 2023 near the Thu 31 Aug 2023 split");
    expect(mixed.series.map((entry) => entry.points.length)).toEqual([5, 0]);
    const history = new Map(chart("2023-07-01").series.map((entry) => [chartQuoteOverrideKeyForSource(entry.source), data[entry.id as keyof typeof data]]));
    expect(seedChartResolutionResult(chart("2023-07-01"), history, base.now)).toBeNull();
    const later = await resolveChartSpecData(chart("2023-10-01"), { ...base, dataProvider });
    expect(later.splitNotice).toBeUndefined();
    expect(later.series.map((entry) => entry.points.length)).toEqual([2, 2]);
  });

  test("a mixed monthly base bar is checked even when the next close is on the same basis", async () => {
    const data = {
      OLDER: rows([["2023-08-01", 100], ["2023-09-01", 105], ["2023-10-01", 110]]),
      NEWER: [{ date: date("2023-08-01"), open: 1.4, low: 1.4, high: 14, close: 12 },
        ...rows([["2023-09-01", 13], ["2023-10-01", 14]])],
    };
    const chart = (start: string): ChartSpec => ({ ...spec(), viewport: { range: "ALL", resolution: "1mo",
      dateWindow: { start, end: "2023-10-31" } } });
    const inputs = sources(data);
    inputs.dataProvider.getCorporateActions = async (symbol) => ({ symbol, dividends: [], earnings: [],
      splits: symbol === "NEWER" ? [{ date: "2023-08-31", fromFactor: 10, toFactor: 1, ratio: 0.1 }] : [] });
    const result = await resolveChartSpecData(chart("2023-08-01"), inputs);
    expect(result.priceComparison?.legs?.NEWER?.baseDay).toBe("2023-08-31");
    expect(result.splitNotice).toContain("NEWER: high/low range is 10× in the monthly bar dated Tue 1 Aug 2023 near the Thu 31 Aug 2023 split");
    expect(result.series.map((entry) => entry.points.length)).toEqual([3, 0]);
    const history = new Map(chart("2023-08-01").series.map((entry) => [chartQuoteOverrideKeyForSource(entry.source), data[entry.id as keyof typeof data]]));
    expect(seedChartResolutionResult(chart("2023-08-01"), history, inputs.now)).toBeNull();
    const later = await resolveChartSpecData(chart("2023-09-01"), inputs);
    expect(later.splitNotice).toBeUndefined();
    expect(later.series.map((entry) => entry.points.at(-1)?.rawValue)).toEqual([110, 14]);
    expect(seedChartResolutionResult(chart("2023-09-01"), history, inputs.now)?.series[1]?.points).toHaveLength(2);

    inputs.dataProvider.getCorporateActions = async (symbol) => ({ symbol, dividends: [], earnings: [], splits: [],
      coverage: { splits: "unavailable" } });
    const unavailable = await resolveChartSpecData(chart("2023-08-01"), inputs);
    expect(unavailable.series.map((entry) => entry.points.length)).toEqual([3, 0]);
    expect(unavailable.splitNotice).toContain("with split history unavailable");
  });

  test("intraday integrity includes the selected endpoint but neither neighbor outside the window", async () => {
    const hours = ["13:30", "14:30", "15:30", "16:30", "17:30"].map((hour) => `2025-07-01T${hour}:00Z`);
    const data = {
      OLDER: rows(hours.map((hour, index) => [hour, 100 + index])),
      NEWER: rows(hours.map((hour, index) => [hour, [1, 10, 11, 110, 1100][index]!])),
    };
    const chart = (end: string): ChartSpec => ({ ...spec(), viewport: { range: "1D", resolution: "1h",
      dateWindow: { start: hours[1]!, end } } });
    const clean = await resolveChartSpecData(chart(hours[2]!), sources(data));
    expect(clean.splitNotice).toBeUndefined();
    expect(clean.series.map((entry) => entry.points.map((point) => point.rawValue))).toEqual([[101, 102], [10, 11]]);
    const broken = await resolveChartSpecData(chart(hours[3]!), sources(data));
    expect(broken.splitNotice?.match(/close rises/g)).toHaveLength(1);
    expect(broken.splitNotice).toContain("NEWER: close rises 10×");
    expect(broken.series.map((entry) => entry.points.length)).toEqual([3, 0]);
  });

  test("cash reinvestment cannot mask a break in the selected native bars", async () => {
    const chart = { ...spec(), viewport: { ...spec().viewport, totalReturn: true } };
    const inputs = sources({
      OLDER: rows([["2023-08-30", 100], ["2023-08-31", 10]]),
      NEWER: rows([["2023-08-30", 50], ["2023-08-31", 55]]),
    });
    inputs.dataProvider.getCorporateActions = async (symbol) => ({ symbol, currency: "USD", coverage: { dividends: "available" },
      splits: [], earnings: [], dividends: symbol === "OLDER" ? [{ exDate: "2023-08-31", amount: 15 }] : [] });
    inputs.dataProvider.getQuoteMetadata = async (symbol) => ({ symbol, currency: "USD", instrumentType: "EQUITY", listingExchangeName: "NASDAQ", source: {} });
    const rawAxis = { ...chart, series: chart.series.map((entry) => ({ ...entry, transform: "raw" as const })) };
    const reinvested = await resolveChartSpecData(rawAxis, inputs);
    expect(reinvested.series[0]?.points.map((point) => point.value)).toEqual([100, 25]);
    const compared = await resolveChartSpecData(chart, inputs);
    expect(compared.splitNotice).toContain("OLDER: close falls 10×");
    expect(compared.series.map((entry) => entry.points.at(-1)?.value)).toEqual([undefined, 10]);
  });

  test("total return reinvests each leg's cash at its ex-date close, names its basis, and leaves a leg without a history on price", async () => {
    const chart = { ...spec(), viewport: { ...spec().viewport, totalReturn: true } };
    const data = {
      OLDER: rows([["2022-05-02", 100], ["2022-05-09", 100], ["2022-05-16", 95], ["2022-05-23", 95]]),
      NEWER: rows([["2022-05-02", 50], ["2022-05-09", 50], ["2022-05-16", 50], ["2022-05-23", 55]]),
    };
    const actions = (symbol: string): CorporateActionsData => ({
      symbol, currency: "USD", coverage: { dividends: "available" }, splits: [], earnings: [],
      dividends: symbol === "OLDER" ? [{ exDate: "2022-05-16", amount: 5 }] : [],
    });
    const withActions = (getCorporateActions: (symbol: string) => Promise<CorporateActionsData>) => {
      const base = sources(data);
      // The price currency is the listing's, from its quote metadata.
      const getQuoteMetadata = async (symbol: string) => ({ symbol, currency: "USD", instrumentType: "EQUITY", listingExchangeName: "NASDAQ", source: {} });
      return { ...base, dataProvider: new Proxy(base.dataProvider, { get: (target, property, receiver) => (
        property === "getCorporateActions" ? getCorporateActions
          : property === "getQuoteMetadata" ? getQuoteMetadata : Reflect.get(target, property, receiver)
      ) }) };
    };

    const result = await resolveChartSpecData(chart, withActions(async (symbol) => actions(symbol)));
    // OLDER paid 5 on a 95 close: 95 + 5 over 100 is flat, so it holds at 0%; NEWER paid nothing and is its price.
    expect(result.series.map((entry) => entry.points.at(-1)?.value)).toEqual([0, 10]);
    expect(result.series.map((entry) => [entry.returnBasis, entry.label])).toEqual([
      ["total", "OLDER:NASDAQ Total return"], ["total", "NEWER:NASDAQ Total return"]]);
    expect(result.priceComparison?.notice).toStartWith("Total returns in each listing's currency; cash distributions reinvested at the ex-date close");
    expect(result.warnings.join(" ")).not.toContain("distribution history unavailable");

    // One listing whose history cannot be read stays a price return, says so, and the other still reinvests.
    const partial = await resolveChartSpecData(chart, withActions(async (symbol) => {
      if (symbol === "NEWER") throw new Error("no history");
      return actions(symbol);
    }));
    expect(partial.series.map((entry) => entry.returnBasis)).toEqual(["total", "price"]);
    expect(partial.series.map((entry) => entry.points.at(-1)?.value)).toEqual([0, 10]);
    expect(partial.priceComparison?.notice).toContain("Price return for NEWER: distribution history unavailable.");
    expect(comparisonNoticeWarns(partial.priceComparison!)).toBe(true);
    expect(partial.warnings).toContain("NEWER:NASDAQ: distribution history unavailable; showing the price return.");

    // On the raw price axis it is no comparison, and the levels still say they include reinvested cash.
    const rawAxis = { ...chart, series: chart.series.map((entry) => ({ ...entry, transform: "raw" as const })) };
    const levels = await resolveChartSpecData(rawAxis, withActions(async (symbol) => actions(symbol)));
    expect(levels.priceComparison).toBeUndefined();
    expect(levels.returnBasisNotice).toStartWith("Total return levels in each listing's currency: prices include cash distributions reinvested at the ex-date close");
    expect(levels.warnings).toContain(levels.returnBasisNotice!);
    expect(levels.series[0]!.points.at(-1)!.value).toBeCloseTo(100, 6);

    // The default comparison stays a price return: each listing's actions are read once, for its splits, and no cash is reinvested.
    let asked = 0;
    const price = await resolveChartSpecData(spec(), withActions(async (symbol) => { asked += 1; return actions(symbol); }));
    expect(asked).toBe(2);
    expect(price.series.every((entry) => entry.returnBasis === undefined)).toBe(true);
    expect(price.priceComparison?.notice).toStartWith("Price returns in each listing's currency");
    expect(price.returnBasisNotice).toBeUndefined();
  });

  test("a panned comparison keeps loaded bars past both edges of the view to pan into, and only shared dates inside it", async () => {
    const days = (from: string, count: number, skip: string[] = []) => Array.from({ length: count }, (_, index) => (
      new Date(Date.parse(from) + index * 86_400_000).toISOString().slice(0, 10)
    )).filter((day) => !skip.includes(day));
    // The second listing has no bar on the view's last day.
    const data = {
      OLDER: rows(days("2026-07-01", 70).map((day, index) => [day, 100 + index])),
      NEWER: rows(days("2026-07-01", 70, ["2026-08-28"]).map((day, index) => [day, 50 + index])),
    };
    const view = { start: date("2026-08-17"), end: date("2026-08-28T23:59:59.999Z") };
    const result = await resolveChartSpecData(spec(), sources(data), new ChartResolveCache(), { requestViewport: view });
    const span = (points: { date: Date }[]) => [points[0]?.date.toISOString().slice(0, 10), points.at(-1)?.date.toISOString().slice(0, 10)];
    expect(result.series.map((entry) => span(entry.points))).toEqual([["2026-08-17", "2026-08-27"], ["2026-08-17", "2026-08-27"]]);
    for (const [index, buffered] of result.bufferedSeries!.entries()) {
      expect(buffered.points[0]!.date.getTime()).toBeLessThan(view.start.getTime());
      expect(buffered.points.at(-1)!.date.getTime()).toBeGreaterThan(view.end.getTime());
      const inView = buffered.points.filter((point) => point.date >= view.start && point.date <= view.end);
      expect(inView).toEqual(result.series[index]!.points);
    }
  });

  test("a weekly comparison's notice dates its shared bars by their last sessions, a daily one by their dates", async () => {
    // Thu 10 Sep 2026 18:00 UTC, as the sources read it: New York is trading, so the week of Mon 7 Sep runs through today.
    setSystemTime(date("2026-09-10T18:00:00Z"));
    try {
      expect((await resolveChartSpecData(spec("1d"), sources())).priceComparison?.notice)
        .toContain("From Mon 2 May 2022 close to Mon 7 Sep close;");
      // The week of Mon 2 May 2022 closed on Fri 6 May; this week runs through today's session.
      expect((await resolveChartSpecData(spec("1wk"), sources())).priceComparison?.notice)
        .toContain("From Fri 6 May 2022 close to Thu 10 Sep, latest, intraday;");
    } finally {
      setSystemTime();
    }
  });

  test("missing holiday dates use an exact overlap without carrying or rounding observations", async () => {
    const result = await resolveChartSpecData(spec(), sources({
      OLDER: rows([["2026-09-04", 10], ["2026-09-07", 15], ["2026-09-08", 20], ["2026-09-09", 30], ["2026-09-10", 40]]),
      NEWER: rows([["2026-09-08", 100], ["2026-09-10", 300]]),
    }));
    expect(result.priceComparison).toMatchObject({ start: Date.parse("2026-09-08"), end: Date.parse("2026-09-10") });
    expect(result.series.map((s) => s.points.at(-1)?.value)).toEqual([100, 200]);
    expect(result.series.map((s) => s.points.length)).toEqual([3, 2]);
    const shifted = result.series.map((s, index) => ({ ...s, points: s.points.map((p) => ({ ...p, date: new Date(p.date.getTime() + index * 1_000) })) }));
    expect(resolvePriceComparison(spec(), shifted, { start: null, end: null }, "1m")?.start).toBeNull();
  });

  test("daily comparisons align market dates while preserving exact source timestamps and endpoints", async () => {
    const chart = spec();
    chart.series[0]!.source = { kind: "security", instrument: { symbol: "OLDER", exchange: "CCC" }, fieldId: "market.close" };
    const data = {
      OLDER: rows([["2026-09-07", 80], ["2026-09-08", 100], ["2026-09-09", 110], ["2026-09-10", 200]]),
      NEWER: rows([["2026-09-08T13:30:00Z", 50], ["2026-09-09T13:30:00Z", 60]]),
    };
    const result = await resolveChartSpecData(chart, sources(data));
    expect(result.priceComparison).toMatchObject({ alignment: "session-date", sourceBounds: {
      OLDER: { start: Date.parse("2026-09-08"), end: Date.parse("2026-09-09") },
      NEWER: { start: Date.parse("2026-09-08T13:30:00Z"), end: Date.parse("2026-09-09T13:30:00Z") },
    } });
    for (const collection of [result.series, result.bufferedSeries!, result.legendSeries!]) {
      expect(collection.map((entry) => entry.points.map((point) => point.value))).toEqual([[0, 10], [0, 20]]);
      expect(collection[0]!.points.at(-1)!.date.toISOString()).toBe("2026-09-09T00:00:00.000Z");
      expect(collection[1]!.points[0]!.date.toISOString()).toBe("2026-09-08T13:30:00.000Z");
    }
    expect(summarizeResolvedSeries(result.series[1]!)).toMatchObject({ startValue: 50, endValue: 60, return: 0.2 });
    const seeded = seedChartResolutionResult(chart, new Map(chart.series.map((entry) => [chartQuoteOverrideKeyForSource(entry.source), data[entry.id as keyof typeof data]])));
    expect(seeded?.series.map((entry) => entry.points.at(-1)?.value)).toEqual([10, 20]);
    expect(data.OLDER.at(-1)?.close).toBe(200);
  });

  test("session dates handle venues opening on the preceding UTC day", async () => {
    const chart = spec();
    chart.series[1]!.source = { kind: "security", instrument: { symbol: "NEWER", exchange: "ASX" }, fieldId: "market.close" };
    const result = await resolveChartSpecData(chart, sources({
      OLDER: rows([["2026-01-08T14:30:00Z", 10], ["2026-01-09T14:30:00Z", 12]]),
      NEWER: rows([["2026-01-07T23:00:00Z", 20], ["2026-01-08T23:00:00Z", 30]]),
    }));
    expect(result.series.map((entry) => entry.points.at(-1)?.value)).toEqual([20, 50]);
    // In summer Sydney's opening bar starts on the previous UTC date.
    expect(result.priceComparison?.sourceBounds?.NEWER.start).toBe(Date.parse("2026-01-07T23:00:00Z"));
  });

  test("Auto cached and network comparisons use the same effective calendar resolution", async () => {
    const chart = spec();
    chart.viewport = { range: "1Y", resolution: "auto" };
    chart.series[0]!.source = { kind: "security", instrument: { symbol: "OLDER", exchange: "CCC" }, fieldId: "market.close" };
    const data = {
      OLDER: rows([["2026-09-08", 100], ["2026-09-09", 110]]),
      NEWER: rows([["2026-09-08T13:30:00Z", 50], ["2026-09-09T13:30:00Z", 60]]),
    };
    const seeded = seedChartResolutionResult(chart, new Map(chart.series.map((entry) => [chartQuoteOverrideKeyForSource(entry.source), data[entry.id as keyof typeof data]])), sources(data).now);
    const network = await resolveChartSpecData(chart, sources(data));
    expect(seeded?.resolution).toBe("1d");
    expect(seeded?.resolution).toBe(network.resolution);
    expect(seeded?.priceComparison).toEqual(network.priceComparison);
    expect(seeded?.series.map((entry) => entry.points.map((point) => point.value))).toEqual([[0, 10], [0, 20]]);
  });

  test("date-only windows include prior-UTC sessions but timestamp navigation remains exact", async () => {
    const chart = spec();
    chart.viewport.dateWindow = { start: "2026-01-08", end: "2026-01-09" };
    chart.series[0]!.source = { kind: "security", instrument: { symbol: "OLDER", exchange: "ASX" }, fieldId: "market.close" };
    const data = {
      OLDER: rows([["2026-01-06T23:00:00Z", 90], ["2026-01-07T23:00:00Z", 100], ["2026-01-08T23:00:00Z", 110], ["2026-01-09T23:00:00Z", 150]]),
      NEWER: rows([["2026-01-07T14:30:00Z", 30], ["2026-01-08T14:30:00Z", 50], ["2026-01-09T14:30:00Z", 60], ["2026-01-10T14:30:00Z", 90]]),
    };
    chart.studies = [{ id: "sma", kind: "sma", inputSeriesIds: ["OLDER"], parameters: { period: 2 }, panelId: "main", axis: "left" }];
    const network = await resolveChartSpecData(chart, sources(data));
    const seeded = seedChartResolutionResult(chart, new Map(chart.series.map((entry) => [chartQuoteOverrideKeyForSource(entry.source), data[entry.id as keyof typeof data]])));
    for (const result of [network, seeded!]) {
      // Measured from the close before the window, 7 Jan's on both venues (Sydney's opens on 6 Jan UTC).
      expect(result.series.slice(0, 2).map((entry) => entry.points.map((point) => point.value))).toEqual([[0, 11.11111111111111, 22.22222222222222], [0, 66.66666666666666, 100]]);
      expect(result.viewport?.start.toISOString()).toBe("2026-01-06T23:00:00.000Z");
      expect(result.viewport?.end.toISOString()).toBe("2026-01-09T23:59:59.999Z");
      expect(result.series.find((entry) => entry.id === "sma")?.points.map((point) => [point.rawValue, point.value])).toEqual([[95, 5.555555555555555], [105, 16.666666666666664]]);
    }
    expect(chart.viewport.dateWindow).toEqual({ start: "2026-01-08", end: "2026-01-09" });
    const requestViewport = { start: date("2026-01-08"), end: date("2026-01-09T23:59:59.999Z") };
    const panned = await resolveChartSpecData(chart, sources(data), new ChartResolveCache(), { requestViewport });
    expect(panned.priceComparison?.start).toBeNull();
    expect(panned.viewport).toEqual(requestViewport);
    chart.viewport.dateWindow = { start: requestViewport.start.toISOString(), end: requestViewport.end.toISOString() };
    const timestamped = await resolveChartSpecData(chart, sources(data));
    expect(timestamped.priceComparison?.start).toBeNull();
  });

  test("price overlays normalize against their own compared input rather than the global timestamp envelope", async () => {
    const chart = spec();
    chart.viewport.dateWindow = { start: "2026-01-08", end: "2026-01-09" };
    chart.series[0]!.source = { kind: "security", instrument: { symbol: "OLDER", exchange: "NZX" }, fieldId: "market.close" };
    chart.studies = [{ id: "sma", kind: "sma", inputSeriesIds: ["NEWER"], parameters: { period: 2 }, panelId: "main", axis: "left" }];
    const result = await resolveChartSpecData(chart, sources({
      OLDER: rows([["2026-01-07T21:00:00Z", 100], ["2026-01-08T21:00:00Z", 110]]),
      NEWER: rows([["2026-01-07T21:00:00Z", 30], ["2026-01-08T21:00:00Z", 50], ["2026-01-09T21:00:00Z", 60]]),
    }));
    expect(result.series.find((entry) => entry.id === "sma")?.points.map((point) => [point.rawValue, point.value])).toEqual([[40, -20], [55, 10]]);
    expect(result.series[1]!.points.map((point) => point.value)).toEqual([0, 20]);
  });

  test("one-leg streamed and snapshot quotes cannot rewrite a shared weekly source bar", async () => {
    const compared = spec("1wk");
    const inputs = sources();
    const quote: Quote = { symbol: "NEWER", currency: "USD", price: 900, change: 0, changePercent: 99, lastUpdated: inputs.now.getTime(), marketState: "REGULAR" };
    inputs.dataProvider.getTickerFinancials = async (symbol) => ({ annualStatements: [], quarterlyStatements: [], priceHistory: histories[symbol as keyof typeof histories], quote });
    // Bare listings also load financials with a snapshot quote.
    for (const s of compared.series) if (s.source.kind === "security") delete s.source.instrument.exchange;
    const result = await resolveChartSpecData(compared, { ...inputs, quoteOverrides: new Map([[chartQuoteOverrideKeyForSource(compared.series[1]!.source), quote]]) });
    expect(result.series.map((s) => s.points.at(-1)?.value)).toEqual([125, 20]);
    expect(result.series.map((s) => s.points.at(-1)?.rawValue)).toEqual([180, 60]);
  });

  test("a daily preset ends every line and return on the latest shared date, including a forming bar only when all have it", async () => {
    const weekdays = (to: string) => {
      const out: [string, number][] = [];
      for (let time = Date.parse("2026-07-01"); time <= Date.parse(to); time += 86_400_000) {
        if (![0, 6].includes(new Date(time).getUTCDay())) out.push([new Date(time).toISOString().slice(0, 10), 100 + out.length]);
      }
      return out;
    };
    const data = { OLDER: weekdays("2026-10-20"), NEWER: weekdays("2026-10-19") };
    const chart: ChartSpec = { ...spec(), viewport: { range: "1M", resolution: "1d" } };
    for (const state of ["missing", "forming", "mixed"] as const) {
      const intraday = state === "forming";
      const endDay = intraday ? "2026-10-20" : "2026-10-19";
      const older = rows(data.OLDER);
      if (state === "mixed") older.at(-1)!.partial = true;
      const legs = { OLDER: older, NEWER: rows(state === "missing" ? data.NEWER : data.OLDER) };
      const now = date(state === "mixed" ? "2026-10-20T21:00:00Z" : "2026-10-20T18:00:00Z");
      const result = await resolveChartSpecData(chart, { ...sources(legs), now });
      const expected = { baseDay: "2026-09-18", endDay, intraday };
      expect(result.priceComparison?.legs).toEqual({ OLDER: expected, NEWER: expected });
      // The window ends where the lines do, in a preset and in dates left open, never on the day one leg alone has,
      // and from the bars kept from the last load as from a fresh one; a set end date keeps the day asked for.
      const windowEnd = async (dateWindow: NonNullable<ChartSpec["viewport"]["dateWindow"]>) => (await resolveChartSpecData(
        { ...chart, viewport: { ...chart.viewport, range: "1Y", dateWindow } }, { ...sources(legs), now },
      )).viewport?.end.toISOString().slice(0, 10);
      expect(result.viewport?.end.toISOString()).toBe(`${endDay}T00:00:00.000Z`);
      expect(seedChartResolutionResult(chart, new Map(chart.series.map((entry) =>
        [chartQuoteOverrideKeyForSource(entry.source), legs[entry.id as keyof typeof legs]])), now)?.viewport).toEqual(result.viewport);
      if (state === "missing") {
        expect(await windowEnd({ start: "2026-07-01", end: "2026-10-20", endAtLatestObservation: true })).toBe("2026-10-19");
        expect(await windowEnd({ start: "2026-07-01", end: "2026-10-20" })).toBe("2026-10-20");
      }
      expect(result.priceComparison?.notice).toContain(intraday
        ? "From Fri 18 Sep close to Tue 20 Oct, latest, intraday;"
        : "From Fri 18 Sep close to Mon 19 Oct close;");
      const close = (day: string) => data.OLDER.find(([key]) => key === day)![1];
      for (const collection of [result.series, result.legendSeries!]) {
        for (const line of collection) {
          expect(line.points.at(-1)?.date.toISOString()).toBe(`${endDay}T00:00:00.000Z`);
          expect(line.points.at(-1)!.value!).toBeCloseTo((close(endDay) / close("2026-09-18") - 1) * 100, 10);
        }
      }
    }
  });

  test("a leg that is not a ticker is left out, named as asked and pointed at its index, not by its id", async () => {
    const chart = spec();
    chart.series[1] = { ...chart.series[1]!, id: "vix-market-close-3", source: { kind: "security", instrument: { symbol: "VIX" }, fieldId: "market.close" } };
    const inputs = sources();
    const fail = async (symbol: string) => {
      if (symbol === "VIX") throw new Error("Not a ticker: VIX.");
      return histories.OLDER;
    };
    Object.assign(inputs.dataProvider, { getPriceHistory: fail, getPriceHistoryForResolution: fail, getDetailedPriceHistory: fail,
      getTickerFinancials: async (symbol: string) => ({ annualStatements: [], quarterlyStatements: [], priceHistory: await fail(symbol) }) });
    const result = await resolveChartSpecData(chart, inputs);
    expect(result.errors).toEqual(["VIX: Not a ticker: VIX. Did you mean ^VIX (Cboe Volatility Index)?"]);
    expect(result.priceComparison?.dropped?.map((entry) => entry.label)).toEqual(["VIX"]);
    expect(result.priceComparison?.notice).toEndWith("Left out: VIX.");
    expect(comparisonNoticeWarns(result.priceComparison!)).toBe(true);
    // OLDER compares on its own, from its first close in the window (100 to 200).
    expect(result.series[0]?.points.at(-1)?.value).toBe(100);
  });

  test("disjoint and single-overlap history leave comparison unavailable, then recover from the source", async () => {
    for (const newer of [rows([["2026-09-10", 60]]), rows([["2025-01-02", 60], ["2025-01-03", 65]])]) {
      const result = await resolveChartSpecData(spec(), sources({ ...histories, NEWER: newer }));
      expect(result.priceComparison).toMatchObject({ start: null, end: null });
      expect(result.series.every((s) => s.points.length === 0)).toBe(true);
      expect(result.bufferedSeries?.every((s) => s.points.length === 0)).toBe(true);
    }
    const partialSeed = seedChartResolutionResult(spec(), new Map([[chartQuoteOverrideKeyForSource(spec().series[0]!.source), histories.OLDER]]));
    expect(partialSeed?.series[0]?.points).toEqual([]);
    const recovered = await resolveChartSpecData(spec(), sources());
    expect(recovered.series[0]?.points.at(-1)?.value).toBe(125);
  });

  test("a legitimate zero endpoint is -100%; a zero baseline is never divided", async () => {
    const result = await resolveChartSpecData(spec(), sources({
      OLDER: rows([["2026-09-07", 0], ["2026-09-08", 10], ["2026-09-10", 0]]),
      NEWER: rows([["2026-09-07", 50], ["2026-09-08", 100], ["2026-09-10", 200]]),
    }));
    expect(result.priceComparison?.start).toBe(Date.parse("2026-09-08"));
    expect(result.series.map((s) => s.points.at(-1)?.value)).toEqual([-100, 100]);
  });

  test("index100 shares dates while price studies still calculate from raw buffered observations", async () => {
    const indexed = spec();
    indexed.series.forEach((s) => { s.transform = "index100"; });
    indexed.studies = [
      { id: "sma", kind: "sma", inputSeriesIds: ["OLDER"], parameters: { period: 2 }, panelId: "main", axis: "left" },
      { id: "ratio", kind: "ratio", inputSeriesIds: ["OLDER", "NEWER"], parameters: {}, panelId: "ratio", axis: "left" },
    ];
    const result = await resolveChartSpecData(indexed, sources());
    expect(result.series.slice(0, 2).map((s) => s.points.at(-1)?.value)).toEqual([225, 120]);
    const sma = result.series.find((s) => s.id === "sma")!;
    const firstCommon = sma.points.find((p) => p.date.getTime() === Date.parse("2022-05-02"))!;
    expect(firstCommon.rawValue).toBe(90);
    expect(firstCommon.value).toBe(112.5);
    expect(result.series.find((s) => s.id === "ratio")?.points.at(-1)).toMatchObject({ date: date("2026-09-07"), value: 180 / 60 });
  });

  test("explicit/panned windows recompute shared baselines while raw, mixed and period-limited charts retain their meaning", async () => {
    const selected = spec();
    selected.viewport.dateWindow!.start = "2022-05-09";
    const cache = new ChartResolveCache();
    const result = await resolveChartSpecData(selected, sources(), cache);
    // Authored dates measure from the close the legs share before the first date, as RETURN does: 2 May's.
    expect(result.series.map((s) => s.points.at(-1)?.value)).toEqual([125, 20]);
    expect(result.priceComparison?.notice).toContain("From Mon 2 May 2022 close");
    const panned = await resolveChartSpecData(selected, sources(), cache, { requestViewport: { start: date("2026-09-07"), end: date("2026-09-10") } });
    expect(panned.priceComparison?.start).toBeNull();
    const raw = spec();
    raw.series.forEach((s) => { s.transform = "raw"; });
    const rawResult = await resolveChartSpecData(raw, sources());
    expect(rawResult.priceComparison).toBeUndefined();
    expect(rawResult.series.map((s) => s.points[0]?.value)).toEqual([100, 50]);
    expect(rawResult.series.map((s) => s.points.at(-1)?.value)).toEqual([200, 60]);
    const mixed = spec();
    mixed.series[1]!.source = { kind: "economic", provider: "fred", seriesId: "GDP" };
    expect(resolvePriceComparison(mixed, rawResult.series, { start: null, end: null })).toBeNull();
    const limited = spec(); limited.viewport.maxPoints = 2;
    expect(resolvePriceComparison(limited, rawResult.series, { start: null, end: null })).toBeNull();
  });

  test("a window in monthly bars is measured from the close of the month it starts in, as --from 2019-12-31 asks", async () => {
    // `fn CMP IAG:LSE LHA:XETRA --from 2019-12-31` comes back in monthly bars, dated by each month's 1st: the
    // December bar's close is 31 Dec 2019's, and the comparison is measured from it, not from January's.
    const monthly = (closes: number[]) => rows(closes.map((close, index) => [`20${19 + Math.floor((index + 11) / 12)}-${String((index + 11) % 12 + 1).padStart(2, "0")}-01`, close]));
    const window = spec("1d");
    window.viewport = { range: "ALL", resolution: "1mo", dateWindow: { start: "2019-12-31", end: "2020-03-31" } };
    const result = await resolveChartSpecData(window, sources({ OLDER: monthly([100, 80, 50, 40]), NEWER: monthly([10, 9, 6, 5]) }));
    expect(result.priceComparison?.notice).toContain("From Tue 31 Dec 2019 close");
    expect(result.series.map((s) => s.points.at(-1)?.value)).toEqual([-60, -50]);
  });
});

describe("a fund compared with a coin", () => {
  const HOUR = 60 * 60_000;
  // Every calendar day from Wed 30 Sep to Fri 23 Oct 2026; IBIT closes on weekdays at 20:00 UTC, BTC-USD every UTC day.
  const days = Array.from({ length: 24 }, (_, index) => new Date(Date.UTC(2026, 8, 30 + index)).toISOString().slice(0, 10));
  const weekdays = days.filter((day) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay()));
  const fund = rows(weekdays.map((day, index) => [day, 50 + index]));
  // A coin's UTC-day close, and its price at 20:00 UTC (the US close, and its clock on a weekend): far apart, to tell.
  const utcClose = (day: string) => 100_000 + days.indexOf(day) * 1_000;
  const atUsClose = (day: string) => 90_000 + days.indexOf(day) * 100;
  const coinDaily = rows(days.map((day) => [day, utcClose(day)]));
  // Hourly coin bars by open time: the one opening 19:00 UTC closes at the US close; `forming` bars are still open.
  const coinHourly = (forming: readonly string[] = []) => (from: string, to: string): PricePoint[] => {
    const points: PricePoint[] = [];
    for (let time = Date.parse(from); time < Date.parse(to); time += HOUR) {
      const day = new Date(time).toISOString().slice(0, 10);
      const close = new Date(time).getUTCHours() === 19 && days.includes(day) ? atUsClose(day) : 95_000;
      points.push({ date: new Date(time), close, ...(forming.includes(new Date(time).toISOString()) ? { partial: true } : {}) });
    }
    return points;
  };
  function chart(window: { start: string; end: string }, resolution: "1d" | "1h" = "1d"): ChartSpec {
    return {
      version: CHART_SPEC_VERSION,
      viewport: { range: "1M", resolution, dateWindow: window },
      panels: [{ id: "main" }], studies: [],
      series: [["IBIT", "NASDAQ"], ["BTC-USD", "CCC"]].map(([symbol, exchange]) => ({
        id: symbol!, source: { kind: "security", instrument: { symbol: symbol!, exchange: exchange! }, fieldId: "market.close" },
        style: "line", transform: "percent", axis: "left", panelId: "main", interpolation: "none",
      })),
    };
  }
  function coinSources(hourly: (from: string, to: string) => PricePoint[] = coinHourly(), intraday?: Record<string, PricePoint[]>) {
    const daily: Record<string, PricePoint[]> = { IBIT: fund, "BTC-USD": coinDaily };
    const history = async (symbol: string) => (intraday ?? daily)[symbol] ?? [];
    return {
      now: date("2026-10-30T22:00:00Z"),
      dataProvider: createTestDataProvider({
        getQuote: async (symbol) => ({ symbol, currency: "USD", price: 1, change: 0, changePercent: 0, lastUpdated: Date.parse("2026-10-30T22:00:00Z") }),
        getTickerFinancials: async (symbol) => ({ annualStatements: [], quarterlyStatements: [], priceHistory: daily[symbol] ?? [] }),
        getPriceHistory: history,
        getPriceHistoryForResolution: history,
        getDetailedPriceHistoryWithMetadata: async (symbol, _exchange, start, end) => ({
          points: intraday?.[symbol] ?? (symbol === "BTC-USD" ? hourly(start.toISOString(), end.toISOString()) : []), resolution: "1h" as const,
        }),
      }),
      loadFredSeries: async () => ({ data: { observations: [], info: null }, fetchedAt: 0, stale: false, source: "network" as const }),
    };
  }
  const coinCloses = (result: Awaited<ReturnType<typeof resolveChartSpecData>>) => result.series[1]!.points.map((point) => point.rawValue);
  const span = (from: string, to: string) => days.filter((day) => day >= from && day <= to);

  async function earlyCashCoinComparison({ missingHour, forming = false, currency, loadFxCloses }: {
    missingHour?: "friday" | "historical";
    forming?: boolean;
    currency?: string;
    loadFxCloses?: Parameters<typeof resolveChartSpecData>[1]["loadFxCloses"];
  } = {}) {
    const earlyChart = chart({ start: "2026-11-25", end: "2026-11-27" });
    earlyChart.viewport.currency = currency;
    earlyChart.series[0] = { ...earlyChart.series[0]!, id: "AAPL", source: { kind: "security",
      instrument: { symbol: "AAPL", exchange: "NASDAQ" }, fieldId: "market.close" } };
    const equity = rows([["2026-11-24", 351.44], ["2026-11-25", 355.58], ["2026-11-27", 359.25]]);
    const coin = rows([["2026-11-24", 59_510], ["2026-11-25", 60_010], ["2026-11-26", 60_020], ["2026-11-27", 60_030]]);
    coin.at(-1)!.partial = true;
    if (forming) equity.at(-1)!.partial = true;
    const hourly = rows([["2026-11-24T20:00:00Z", 59_500], ["2026-11-25T20:00:00Z", 60_000],
      ["2026-11-26T20:00:00Z", 60_100], ["2026-11-27T17:00:00Z", 59_800]]);
    const now = date(forming ? "2026-11-27T17:50:00Z" : "2026-11-27T22:05:00Z");
    const inputs = coinSources(() => [], { AAPL: equity, "BTC-USD": coin });
    inputs.dataProvider.getQuote = async (symbol) => ({ symbol, currency: "USD", price: symbol === "AAPL" ? 359.25 : 60_030,
      change: 0, changePercent: 0, lastUpdated: Date.parse(forming ? "2026-11-27T17:49:00Z" : "2026-11-27T21:59:00Z"),
      ...(symbol === "AAPL" ? { marketState: forming ? "REGULAR" as const : "CLOSED" as const, instrumentType: "Common Stock",
        ...(forming ? {} : { regularClose: 358.54, regularCloseSessionDate: "2026-11-27" }) } : { instrumentType: "Cryptocurrency" }) });
    inputs.dataProvider.getDetailedPriceHistoryWithMetadata = async (symbol, _exchange, start, end, interval) => ({
      points: interval === "1d" ? symbol === "AAPL" ? equity : coin
        : hourly.filter((point, index) => point.date >= start && point.date <= end
          && !(missingHour === "friday" && index === 3) && !(missingHour === "historical" && index === 1)),
      resolution: interval === "1d" ? "1d" : "1h",
    });
    const quoteOverrides = new Map(await Promise.all(earlyChart.series.map(async (entry) => [
      chartQuoteOverrideKeyForSource(entry.source), await inputs.dataProvider.getQuote(entry.id, entry.id === "AAPL" ? "NASDAQ" : "CCC"),
    ] as const)));
    return resolveChartSpecData(earlyChart, { ...inputs, now, quoteOverrides, loadFxCloses });
  }

  test("a forming coin day requires its own hourly close even when the earlier comparison is fully sampled", async () => {
    for (const hasHour of [true, false]) {
      const result = await earlyCashCoinComparison({ missingHour: hasHour ? undefined : "friday" });
      const endDay = hasHour ? "2026-11-27" : "2026-11-25";
      expect(result.priceComparison?.legs).toEqual({
        AAPL: { baseDay: "2026-11-24", endDay, intraday: false },
        "BTC-USD": { baseDay: "2026-11-24", endDay, intraday: false },
      });
      expect(result.priceComparison?.notice).toContain(`to ${hasHour ? "Fri 27" : "Wed 25"} Nov close; BTC-USD at the US close.`);
      if (hasHour) {
        expect(result.series.map((entry) => entry.points.at(-1)?.rawValue)).toEqual([358.54, 59_800]);
        expect(coinCloses(result)).toEqual([59_500, 60_000, 60_100, 59_800]);
        expect(result.priceComparison?.incompleteSessions).toBeUndefined();
      } else {
        expect(coinCloses(result)).toEqual([59_500, 60_000]);
        expect(result.priceComparison?.incompleteSessions).toContain("AAPL 2026-11-27 18:00 UTC: daily comparison unavailable");
      }
    }
  });

  test.each([true, false])("both forming legs keep their intraday marks (historical hourly coverage: %s)", async (hasHours) => {
    const result = await earlyCashCoinComparison({ forming: true, missingHour: hasHours ? undefined : "historical" });
    expect(result.priceComparison?.legs).toEqual({
      AAPL: { baseDay: "2026-11-24", endDay: "2026-11-27", intraday: true },
      "BTC-USD": { baseDay: "2026-11-24", endDay: "2026-11-27", intraday: true },
    });
    expect(result.series.map((entry) => entry.points.at(-1)?.rawValue)).toEqual([359.25, 60_030]);
    expect(coinCloses(result)).toEqual(hasHours ? [59_500, 60_000, 60_100, 60_030] : [59_510, 60_010, 60_020, 60_030]);
    expect(result.priceComparison?.notice).toContain(`to Fri 27 Nov, latest, intraday; BTC-USD historical marks at ${hasHours ? "the US close" : "00:00 UTC"}.`);
  });

  test("hourly coin marks use each day's FX rate at the base, on the line and at the early close", async () => {
    const result = await earlyCashCoinComparison({ currency: "EUR", loadFxCloses: async (currency) => ({
      currency, first: "2026-11-24", asOf: "2026-11-27",
      closes: new Map([["2026-11-24", 1.25], ["2026-11-25", 1], ["2026-11-27", 1.20]]),
    }) });
    const coin = result.series[1]!;
    const expected = [59_500 / 1.25, 60_000, 60_100, 59_800 / 1.20];
    coin.points.forEach((point, index) => {
      expect(point.rawValue).toBeCloseTo(expected[index]!, 8);
      const change = (expected[index]! / expected[0]! - 1) * 100;
      expect(point.value).toBeCloseTo(change, 8);
      expect(point.close).toBeCloseTo(change, 8);
    });
    expect(coin.points).toHaveLength(expected.length);
    const summary = summarizeResolvedSeries(coin);
    expect(summary).toMatchObject({ startValue: expected[0], unit: "EUR/unit" });
    expect(summary.endValue).toBeCloseTo(expected[3]!, 8);
    expect(summary.return).toBeCloseTo(expected[3]! / expected[0]! - 1, 8);
    expect(result.priceComparison?.notice).toContain("Price returns in EUR, AAPL and BTC-USD from USD at each day's FX close");
    // Its basis and dates say how to read the chart; nothing is missing.
    expect(comparisonNoticeWarns(result.priceComparison!)).toBe(false);
    expect(result.priceComparison?.notice).toContain("to Fri 27 Nov close; BTC-USD at the US close.");
  });

  test("missing FX history leaves sampled prices in their actual currency", async () => {
    const result = await earlyCashCoinComparison({ currency: "EUR" });
    expect(coinCloses(result)).toEqual([59_500, 60_000, 60_100, 59_800]);
    expect(summarizeResolvedSeries(result.series[1]!).unit).toBe("USD/unit");
    expect(result.priceComparison?.notice).toContain("Price returns in each listing's currency;");
    expect(result.priceComparison?.notice).toContain("AAPL and BTC-USD not converted to EUR.");
    expect(comparisonNoticeWarns(result.priceComparison!)).toBe(true);
  });

  test("an authored early-close comparison distinguishes missing, closed incomplete, forming and final daily marks", async () => {
    const window = { start: "2026-11-23", end: "2026-11-27" };
    const equity = rows([["2026-11-20", 33.02], ["2026-11-23", 34.62], ["2026-11-24", 33.76], ["2026-11-25", 34.07], ["2026-11-27", 33.86]]);
    const coin = rows([["2026-11-20", 58_345], ["2026-11-23", 61_210.98], ["2026-11-24", 59_747.77], ["2026-11-25", 60_378.2], ["2026-11-27", 59_858.49]]);
    for (const state of ["missing", "incomplete", "forming", "final"] as const) {
      const history = (symbol: string) => {
        const points = (symbol === "IBIT" ? equity : coin).map((point) => ({ ...point }));
        if (symbol === "IBIT" && state === "missing") points.pop();
        if (state === "forming" || (state === "incomplete" && symbol === "IBIT")) Object.assign(points.at(-1)!, { partial: true });
        return points;
      };
      const inputs = coinSources(() => []);
      inputs.dataProvider.getPriceHistoryForResolution = async (symbol) => history(symbol);
      inputs.dataProvider.getDetailedPriceHistoryWithMetadata = async (symbol, _exchange, _start, _end, interval) => ({
        points: interval === "1d" ? history(symbol) : [], resolution: interval === "1d" ? "1d" : "1h",
      });
      const now = date(state === "forming" ? "2026-11-27T17:50:00Z" : "2026-11-28T06:05:00Z");
      const result = await resolveChartSpecData(chart(window), { ...inputs, now });
      const useFriday = state === "forming" || state === "final";
      expect(result.priceComparison?.legs?.IBIT).toEqual({ baseDay: "2026-11-20", endDay: useFriday ? "2026-11-27" : "2026-11-25", intraday: state === "forming" });
      if (useFriday) expect(result.priceComparison?.incompleteSessions).toBeUndefined();
      else expect(result.priceComparison?.incompleteSessions).toContain(`IBIT 2026-11-27 18:00 UTC: daily close ${state === "missing" ? "unavailable" : "incomplete"}. Try 1h bars`);
      expect(result.priceComparison?.notice).toContain(state === "forming" ? "BTC-USD historical marks at 00:00 UTC" : "BTC-USD to 00:00 UTC");
    }
  });

  test("closed partial cash rows cannot set a baseline, enter the plotted line, or hide an empty requested leg", async () => {
    const labels = ["2026-11-19", "2026-11-20", "2026-11-23", "2026-11-24", "2026-11-25", "2026-11-27"];
    const coin = labels.map((day, index) => ({ date: date(day), close: 100 + index }));
    const equity = labels.map((day, index) => ({ date: date(day), close: 33 + index / 10,
      partial: [1, 2, 4].includes(index) }));
    const now = date("2026-11-28T06:05:00Z");
    const inputs = (cash: PricePoint[]) => {
      const input = coinSources(() => [], { IBIT: cash, "BTC-USD": coin });
      input.dataProvider.getDetailedPriceHistoryWithMetadata = async (symbol, _exchange, _start, _end, interval) => ({
        points: interval === "1d" ? symbol === "IBIT" ? cash : coin : [], resolution: interval === "1d" ? "1d" : "1h",
      });
      return { ...input, now };
    };
    const window = { start: "2026-11-23", end: "2026-11-27" };
    const authored = await resolveChartSpecData(chart(window), inputs(equity));
    expect(authored.priceComparison?.legs?.IBIT).toEqual({ baseDay: labels[0]!, endDay: labels[5]!, intraday: false });
    expect(authored.series[0]?.points.map((point) => point.date.toISOString().slice(0, 10))).toEqual([labels[0], labels[3], labels[5]]);
    expect(authored.bufferedSeries?.[0]?.points.some((point) => point.partial)).toBe(false);
    expect(authored.series[0]?.points.at(-1)?.value).toBeCloseTo((33.5 / 33 - 1) * 100, 8);

    const noAuthoredBase = await resolveChartSpecData(chart(window), inputs(equity.slice(1)));
    expect(noAuthoredBase.priceComparison?.legs?.IBIT?.baseDay).toBe(labels[3]!);
    expect(noAuthoredBase.series[0]?.points.map((point) => point.date.toISOString().slice(0, 10))).toEqual([labels[3], labels[5]]);

    for (const cash of [equity.slice(0, 2), []]) {
      const missing = await resolveChartSpecData(chart(window), inputs(cash));
      expect(missing.priceComparison?.incompleteSessions).toContain("IBIT 2026-11-27 18:00 UTC: daily close unavailable. Try 1h bars");
      expect(missing.series[0]?.points).toEqual([]);
    }
  });

  test("total return cannot reinvest a cash distribution at an ineligible interior ex-date close", async () => {
    const window = { start: "2026-11-23", end: "2026-11-27" };
    const exDate = "2026-11-24";
    const equity = rows([["2026-11-20", 100], ["2026-11-23", 100], [exDate, 95], ["2026-11-25", 98], ["2026-11-27", 100]]);
    const coin = equity.map(({ date }, index) => ({ date, close: 100 + index }));
    const base = chart(window);
    const total = { ...base, viewport: { ...base.viewport, totalReturn: true } };
    const resolve = (partial: boolean) => {
      const cash = equity.map((point) => ({ ...point, partial: partial && +point.date === +date(exDate) }));
      const input = coinSources(() => [], { IBIT: cash, "BTC-USD": coin });
      input.dataProvider.getDetailedPriceHistoryWithMetadata = async (symbol, _exchange, _start, _end, interval) => ({
        points: interval === "1d" ? symbol === "IBIT" ? cash : coin : [], resolution: interval === "1d" ? "1d" : "1h",
      });
      input.dataProvider.getCorporateActions = async (symbol) => ({ symbol, currency: "USD", coverage: { dividends: "available" },
        splits: [], earnings: [], dividends: symbol === "IBIT" ? [{ exDate, amount: 5 }] : [] });
      input.dataProvider.getQuoteMetadata = async (symbol) => ({ symbol, currency: "USD", source: {},
        instrumentType: symbol === "IBIT" ? "ETF" : "CRYPTOCURRENCY", listingExchangeName: symbol === "IBIT" ? "NASDAQ" : "CCC" });
      return resolveChartSpecData(total, { ...input, now: date("2026-11-28T06:05:00Z") });
    };
    const incomplete = await resolve(true);
    const complete = await resolve(false);
    expect(incomplete.series.map((leg) => leg.returnBasis)).toEqual(["price", "total"]);
    expect(incomplete.priceComparison?.notice).toContain("Price return for IBIT: ex-date close unavailable (2026-11-24).");
    expect(comparisonNoticeWarns(incomplete.priceComparison!)).toBe(true);
    expect(incomplete.series[0]?.points.map((point) => point.date.toISOString().slice(0, 10)))
      .toEqual(["2026-11-20", "2026-11-23", "2026-11-25", "2026-11-27"]);
    expect(incomplete.series[0]?.points.at(-1)?.value).toBe(0);
    expect(complete.series[0]?.returnBasis).toBe("total");
    expect(complete.series[0]?.points.at(-1)?.value).toBeCloseTo(100 * 5 / 95, 9);
    expect(incomplete.series[1]?.points).toEqual(complete.series[1]?.points);
  });

  test("the hourly alternative reaches the early bell on both legs without applying daily partial rules", async () => {
    const window = { start: "2026-11-23", end: "2026-11-27" };
    const fundHours = rows([["2026-11-20T20:30:00Z", 33.02], ["2026-11-27T16:30:00Z", 33.70], ["2026-11-27T17:30:00Z", 33.86]]);
    const coinHours = rows([["2026-11-20T20:00:00Z", 58_345], ["2026-11-27T16:00:00Z", 60_000], ["2026-11-27T17:00:00Z", 59_867.8]]);
    const inputs = coinSources(coinHourly(), { IBIT: fundHours, "BTC-USD": coinHours });
    const now = date("2026-11-28T06:05:00Z");
    inputs.dataProvider.getDetailedPriceHistoryWithMetadata = async (symbol) => ({
      resolution: "1h", points: symbol === "IBIT" ? fundHours : coinHours,
      ...(symbol === "IBIT" ? { session: { version: 1, kind: "regular", calendar: "us-equity", timeZone: "America/New_York",
        symbol, exchange: "NASDAQ", interval: "1h", source: "gloom", timestampConvention: "bar-open", barAlignment: "session-open", observedAt: +now } } : {}),
    });
    const result = await resolveChartSpecData(chart(window, "1h"), { ...inputs, now });
    expect(result.priceComparison?.incompleteSessions).toBeUndefined();
    expect(result.series.map((leg) => leg.points.at(-1)?.availableAt?.toISOString())).toEqual(["2026-11-27T18:00:00.000Z", "2026-11-27T18:00:00.000Z"]);
    expect(result.series.map((leg) => leg.points.at(-1)?.value?.toFixed(2))).toEqual(["2.54", "2.61"]);
  });

  test("the coin is measured at the fund's close on every day of the line, a weekend at that clock, and the notice says so", async () => {
    const result = await resolveChartSpecData(chart({ start: "2026-10-19", end: "2026-10-23" }), coinSources());
    expect(result.priceComparison?.notice).toContain("BTC-USD at the US close");
    // From Fri 16 Oct to Fri 23 Oct at 20:00 UTC, the weekend between included: none of them a UTC-day close.
    expect(coinCloses(result)).toEqual(span("2026-10-16", "2026-10-23").map(atUsClose));
    expect(result.series[1]!.points.at(-1)?.value).toBeCloseTo((atUsClose("2026-10-23") / atUsClose("2026-10-16") - 1) * 100, 9);
  });

  test("a window past 16 days is re-timed on every day when the hourly bars cover them, and on none when one hour is missing", async () => {
    const window = { start: "2026-10-01", end: "2026-10-23" };
    const covered = await resolveChartSpecData(chart(window), coinSources());
    expect(covered.priceComparison?.notice).toContain("From Wed 30 Sep close to Fri 23 Oct close; BTC-USD at the US close.");
    expect(coinCloses(covered)).toEqual(span("2026-09-30", "2026-10-23").map(atUsClose));
    // A bar still forming has no close yet: one day short, the line keeps its UTC closes throughout, and says so.
    const short = await resolveChartSpecData(chart(window), coinSources(coinHourly(["2026-10-10T19:00:00.000Z"])));
    expect(short.priceComparison?.notice).toContain("BTC-USD to 00:00 UTC, 4 h after the US close");
    expect(coinCloses(short)).toEqual(span("2026-09-30", "2026-10-23").map(utcClose));
  });

  test("without hourly bars the coin keeps its UTC close, and the notice names both close times", async () => {
    const result = await resolveChartSpecData(chart({ start: "2026-10-19", end: "2026-10-23" }), coinSources(() => []));
    expect(result.priceComparison?.notice).toContain("BTC-USD to 00:00 UTC, 4 h after the US close");
    expect(coinCloses(result)).toEqual(span("2026-10-16", "2026-10-23").map(utcClose));
  });

  test("an explicit --from is measured from the close before that date, as RETURN is", async () => {
    const result = await resolveChartSpecData(chart({ start: "2026-10-19", end: "2026-10-23" }), coinSources(() => []));
    expect(result.priceComparison?.notice).toContain("From Fri 16 Oct close");
    expect(result.series[0]!.points[0]).toMatchObject({ value: 0, rawValue: 50 + weekdays.indexOf("2026-10-16") });
  });

  test("hourly legs stamped at different minutes are matched by the hour; legs that never share one name the bar that compares them", async () => {
    // IBIT's hourly bars open on the half hour, BTC-USD's on the hour.
    const fundHours = rows([["2026-10-29T13:30:00Z", 50], ["2026-10-29T14:30:00Z", 51], ["2026-10-29T15:30:00Z", 55]]);
    const coinHours = rows([["2026-10-29T13:00:00Z", 100], ["2026-10-29T14:00:00Z", 104], ["2026-10-29T15:00:00Z", 110]]);
    const window = { start: "2026-10-29", end: "2026-10-29" };
    const matched = await resolveChartSpecData(chart(window, "1h"), coinSources(coinHourly(), { IBIT: fundHours, "BTC-USD": coinHours }));
    expect(matched.series.map((entry) => entry.points.at(-1)?.value)).toEqual([10, 10]);
    const apart = await resolveChartSpecData(chart(window, "1h"), coinSources(coinHourly(), {
      IBIT: fundHours, "BTC-USD": rows([["2026-10-29T03:00:00Z", 100], ["2026-10-29T04:00:00Z", 104]]),
    }));
    expect(apart.priceComparison?.notice).toContain("IBIT and BTC-USD share no 1H bar times in this range; daily bars (1D) compare them.");
  });
});

// `shot CMP "GUBRF.IS,BAGFS.IS,NTR,CF"` drew TRY and USD returns on one chart with nothing saying so.
test("legs in more than one currency each name theirs, and a chart in one currency names it on the legs it converts", async () => {
  const currencies: Record<string, string> = { OLDER: "TRY", NEWER: "USD" };
  const withCurrencies = () => {
    const base = sources();
    const getQuoteMetadata = async (symbol: string) => ({ symbol, currency: currencies[symbol], instrumentType: "EQUITY", listingExchangeName: "NASDAQ", source: {} });
    const getQuote = async (symbol: string) => ({ symbol, currency: currencies[symbol], instrumentType: "EQUITY", price: 999, change: 0, changePercent: 0,
      lastUpdated: Date.parse("2026-09-10T18:00:00Z") });
    return { ...base, dataProvider: new Proxy(base.dataProvider, { get: (target, property, receiver) => (
      property === "getQuoteMetadata" ? getQuoteMetadata : property === "getQuote" ? getQuote : Reflect.get(target, property, receiver)
    ) }) };
  };
  const mixed = await resolveChartSpecData(spec(), withCurrencies());
  expect(comparisonLegCurrencies(mixed.legendSeries!, mixed.priceComparison?.seriesIds)).toEqual(new Map([["OLDER", "TRY"], ["NEWER", "USD"]]));
  // After a toggle only one leg may have data. Never invent a currency for the missing leg.
  const remaining = [{ id: "RMB", unit: "%", rawUnit: "CNY/share" }, { id: "HKD", unit: "" }];
  expect(comparisonLegCurrencies(remaining, ["HKD", "RMB"], undefined, "always")).toEqual(new Map([["RMB", "CNY"]]));
  expect(comparisonLegCurrencies(remaining, ["HKD", "RMB"]).size).toBe(0);
  // One currency says nothing.
  currencies.OLDER = "USD";
  const same = await resolveChartSpecData(spec(), withCurrencies());
  expect(comparisonLegCurrencies(same.legendSeries!, same.priceComparison?.seriesIds).size).toBe(0);
  // Converted into USD, each leg reads in USD once one of them was converted.
  const converted = [{ id: "OLDER", unit: "%", rawUnit: "USD", convertedFrom: "TRY" }, { id: "NEWER", unit: "%", rawUnit: "USD" }];
  expect(comparisonLegCurrencies(converted, ["OLDER", "NEWER"], "USD")).toEqual(new Map([["OLDER", "USD"], ["NEWER", "USD"]]));
  expect(comparisonLegCurrencies(converted.map(({ convertedFrom: _, ...leg }) => leg), ["OLDER", "NEWER"], "USD").size).toBe(0);
});
