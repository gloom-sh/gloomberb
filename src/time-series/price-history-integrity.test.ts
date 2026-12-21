import { expect, setSystemTime, test } from "bun:test";
import { getLanguage, setLanguage } from "../i18n";
import { historyDisplayDate, historyGapLabels, historyIntegrityLabel, historyText, historyVolumeLabel } from "../plugins/builtin/equities/ticker-detail/data-panes/history-display";
import type { PricePoint } from "../types/financials";
import type { HeadlessPaneContext } from "../types/headless";
import { createTestDataProvider, createTestQuote } from "../test-support/data-provider";
import { createTestCliContext } from "../test-support/cli-context";
import { closeOnlyCount, missingVolumeBars, missingVolumeNotice, priceHistoryRescaleNotice, pricePointIntegrity, pricePointValues, rescaledBarCount } from "../utils/price-history-integrity";
import { historicalPricesHeadless, returnsHeadless } from "../plugins/builtin/equities/ticker-detail/headless";
import { loadChartPaneModel } from "../plugins/builtin/equities/chart-composer/headless";
import { extractPriceSeries } from "./market";
import { appendLiveQuotePoint } from "./chart-data";
import { LiveBarAccumulator } from "./live-bars";
import { seedChartResolutionResult } from "./chart-seed";
import { chartQuoteOverrideKeyForSource } from "./live-quotes";
import { resolveStudies } from "./studies/resolve";
import { buildPriceReturnFields } from "../market-data/performance";
import { pricePointsToResolvedSeries } from "../components/chart/composite/price-series";
import { applyCompositeChartCursor, buildCompositeChartScene } from "../components/chart/composite/scene";
import { CHART_SPEC_VERSION, type ChartSpec, type ResolvedSeries, type SeriesPeriod, type SeriesTransform } from "./types";
import { historyChangeBaseNote, historyMissingPeriodsNote, historyContractDrawdown, historyMissingVolumeNote, historyRolls, historyRows } from "../cli/history-rows";
import { exportRowsTable, renderReportCsv } from "../cli/report-tables";
import { withShotPriceHistory } from "../cli/pane-functions/data";
import { marketDataCliCommands } from "../cli/commands/market";
import type { MarketContext } from "../cli/types";
import { createProviderMiss, PERPETUAL_HISTORY_LOCKED } from "../sources/provider-errors";

// A SPY row from the September 10 Gloom history cache, its close moved over
// the reported high as well as its open: a later close does not tell us which
// field is wrong. An open alone over the high is withheld, the rest kept.
const reported: PricePoint = {
  date: new Date("2026-09-10T13:30:00.000Z"),
  open: 764.0800170898438, high: 758.5549926757812, low: 757.5700073242188,
  close: 759.1500244140625, volume: 3461376,
};
const history: PricePoint[] = [
  { date: new Date("2026-09-09T13:30:00Z"), close: 757 }, reported,
  { date: new Date("2026-09-11T13:30:00Z"), close: 760 },
  { date: new Date("2026-09-14T13:30:00Z"), close: 761 },
];
const source = { kind: "security" as const, instrument: { symbol: "SPY", exchange: "ARCX" }, fieldId: "market.ohlcv" };

test("Chinese HP dates distinguish trading days from reader-local times and mark partial bars", () => {
  const language = getLanguage();
  try {
    setLanguage("zh-CN");
    expect(historyText("OPEN")).toBe("开盘价");
    const row = { timed: true, date: "16 Dec 2026 04:55", exportDate: "2026-12-15 20:55", partial: false };
    expect(historyDisplayDate(row, "5m")).toBe("2026-12-16 04:55");
    const daily = { ...row, timed: false, exportDate: "2026-12-15", date: "15 Dec 2026" };
    expect(historyDisplayDate(daily, "1d")).toBe("2026-12-15");
    expect(historyDisplayDate({ ...daily, partial: true }, "1mo")).toBe("2026-12 至今");
  } finally {
    setLanguage(language);
  }
});

test("HP gap notices keep the comparison base and the report's original dates", () => {
  const language = getLanguage();
  const times = ["2026-01-01", "2026-04-01"].map(Date.parse);
  try {
    setLanguage("zh-CN");
    const [gap, change, roll] = historyGapLabels(times, "1mo", ["2026-04-01 (GCJ26)"]);
    expect(gap).toContain("2026-02 至 2026-03（2 个月）");
    expect(change).toContain("2026-04 相对 2026-01");
    expect(roll).toContain("2026-04-01 (GCJ26)");
    expect(historyMissingPeriodsNote(times, "1mo")).toBe("No bars for 2026-02 to 2026-03 (2 months)");
    expect(historyChangeBaseNote(times, "1mo")).toBe("CHG marked * spans the missing bars: 2026-04 is from 2026-01");
    expect(historyIntegrityLabel([{ flag: "high<close", close: 90 }])).toContain("最高价低于开盘价或收盘价");

    // Weekly and daily gaps share the CLI's holeRange boundaries across languages.
    const weeklyTimes = ["2026-01-05", "2026-01-19"].map(Date.parse);
    expect(historyMissingPeriodsNote(weeklyTimes, "1wk")).toBe("No bar for the week of 2026-01-12");
    expect(historyGapLabels(weeklyTimes, "1wk", [])[0]).toContain("2026-01-12");
    const dailyTimes = ["2026-01-02", "2026-01-26"].map(Date.parse);
    expect(historyMissingPeriodsNote(dailyTimes, "1d")).toBe("No bars for 2026-01-03 to 2026-01-25 (3 weeks)");
    expect(historyGapLabels(dailyTimes, "1d", [])[0]).toContain("2026-01-03 至 2026-01-25（3 周）");

    // Shared rescale counter matches the CLI rescale notice and ignores invalid or unit factors.
    const rescaledPoints = [{ rescaled: 10 }, { rescaled: 1 }, { rescaled: 0 }, { rescaled: Number.NaN }, { rescaled: 100 }];
    expect(rescaledBarCount(rescaledPoints)).toBe(2);
    expect(priceHistoryRescaleNotice(rescaledPoints)).toContain("2 bars");

    // English helpers stay free of Chinese punctuation and keep sentence spacing.
    setLanguage("en");
    expect(historyGapLabels(times, "1mo", ["2026-04-01 (GCJ26)"])[0]).not.toContain("、");
    expect(historyIntegrityLabel([{ flag: "high<close", close: 90 }, { flag: "low>high", close: null }])).not.toContain("、");
    expect(historyVolumeLabel(5, 10, 2)).toContain("(—). 2 of these");
  } finally {
    setLanguage(language);
  }
});

test("HP keeps history's trading dates, contract runs and last-trade flags at the same range", async () => {
  const points: PricePoint[] = [
    { date: new Date("2026-11-23"), close: 100, contract: "GCZ26" },
    { date: new Date("2026-11-24"), close: 98, contract: "GCZ26" },
    { date: new Date("2026-11-25"), close: 99, contract: "GCZ26" },
    { date: new Date("2026-11-27"), close: 77.4, contract: "GCG27", unsettled: true },
  ];
  const history = { points, resolution: "1d" as const };
  const args = { symbols: ["GC=F"], options: { range: "1M" }, argument: "GC=F", rawArgument: "GC=F" };
  const ctx = {
    apiClient: { getCloudFuturesContract: async () => { throw new Error("Unavailable in fixture"); } },
    marketData: createTestDataProvider({
      getPriceHistoryWithMetadata: async (_symbol, _exchange, range) => {
        expect(range).toBe("1M");
        return history;
      },
      getDetailedPriceHistoryWithMetadata: async () => ({ ...history, points: points.slice(0, 3) }),
      getQuote: async () => createTestQuote({ symbol: "GC=F", instrumentType: "FUTURE", listingExchangeName: "CMX",
        price: 78, lastUpdated: Date.parse("2026-11-27T19:44:59Z"), futuresPriceKind: "last-trade" }),
    }),
  } as unknown as HeadlessPaneContext;
  setSystemTime(new Date("2026-11-29T06:04:00Z"));
  try {
    const hp = await historicalPricesHeadless.load(args, ctx);
    const expected = historyRows(points, "1d");
    expect(hp.rows).toEqual(expected);
    expect(hp.metadata?.maxDrawdown).toEqual({ ...historyContractDrawdown(expected)?.drawdown, contract: "GCZ26" });
    expect(hp.textNotices?.join(" ")).toContain("Max drawdown -2.0% (daily closes, GCZ26)");
    expect(hp.textColumns?.find(({ key }) => key === "flag")?.format?.(hp.rows[3]?.flag, hp.rows[3]!)).toContain("unsettled roll to GCG27");
    const csv = renderReportCsv({ tables: [exportRowsTable("HP", hp.columns!, hp.rows)], footer: [] });
    expect(csv).toContain("Contract,Unsettled,Roll");
    expect(csv).toMatch(/2026-11-27,.*77\.4.*GCG27.*true/);
    const dated = await historicalPricesHeadless.load({ ...args, options: { from: "2026-11-23", to: "2026-11-25" } }, ctx);
    expect(dated.rows).toEqual(historyRows(points.slice(0, 3), "1d"));
    expect(dated.metadata?.maxDrawdown).toEqual(historyContractDrawdown(expected.slice(0, 3))?.drawdown);
  } finally {
    setSystemTime();
  }
});

test("an unattributed drawdown belongs to continuous history, not the next known contract", () => {
  const rows = historyRows([
    { date: new Date("2012-07-01"), close: 806.5 },
    { date: new Date("2016-08-01"), close: 301.5 },
    { date: new Date("2026-11-01"), close: 443, contract: "ZCZ26" },
    { date: new Date("2026-12-01"), close: 463, contract: "ZCH27" },
  ], "1mo");
  expect(historyContractDrawdown(rows)).toMatchObject({ contract: null, drawdown: {
    peak: { date: "2012-07-01" }, trough: { date: "2016-08-01" }, recovered: null,
  } });
  expect(historyRolls(rows)).toEqual([{ date: "2026-12-01", from: "ZCZ26", to: "ZCH27" }]);
});

test("large market moves without split evidence keep their drawdown in history, HP and RETURN", async () => {
  const points: PricePoint[] = [
    { date: new Date("2020-12-01"), close: 10, volume: 100 },
    { date: new Date("2021-01-01"), close: 80, volume: 400 },
    { date: new Date("2021-02-01"), close: 10, volume: 200 },
  ];
  const load = async () => ({ points, resolution: "1mo" as const });
  const dataProvider = createTestDataProvider({
    getPriceHistory: async () => points,
    getPriceHistoryWithMetadata: load,
    getDetailedPriceHistoryWithMetadata: load,
    getQuote: async () => createTestQuote({ symbol: "GME", listingExchangeName: "NYSE", instrumentType: "EQUITY",
      price: 10, lastUpdated: Date.parse("2021-02-26T21:00:00Z"), marketState: "CLOSED" }),
  });
  const args = { symbols: ["GME:NYSE"], options: { range: "ALL" }, argument: "GME:NYSE", rawArgument: "GME:NYSE" };
  const context = { marketData: dataProvider } as HeadlessPaneContext;
  const cli = createTestCliContext({ dataProvider });
  await marketDataCliCommands.find((command) => command.name === "history")!.execute(["GME:NYSE", "--range", "ALL"], cli.context);
  const [hp, returns] = await Promise.all([historicalPricesHeadless.load(args, context), returnsHeadless.load(args, context)]);
  for (const result of [cli.printed[0]!.result, hp, returns]) {
    expect(result.metadata?.maxDrawdown).toMatchObject({ peak: { close: 80 }, trough: { close: 10 }, drawdown: -0.875 });
  }
});

test("RETURN uses history's roll, does not bridge it, and exports its contract and flags", async () => {
  const points: PricePoint[] = [
    { date: new Date("2026-11-20"), close: 449, contract: "ZCZ26" },
    { date: new Date("2026-11-25"), close: 439.75, contract: "ZCZ26" },
    { date: new Date("2026-11-27"), close: 463, contract: "ZCH27" },
    { date: new Date("2026-11-30"), close: 460, contract: "ZCH27" },
    { date: new Date("2026-12-01"), close: 470 },
    { date: new Date("2026-12-02"), close: 482, contract: "ZCH27" },
    { date: new Date("2026-12-03"), close: 481, contract: "ZCH27" },
  ];
  const args = { symbols: ["ZC=F"], options: { range: "1M" }, argument: "ZC=F", rawArgument: "ZC=F" };
  const context = {
    apiClient: { getCloudFuturesContract: async () => { throw new Error("Unavailable in fixture"); } },
    marketData: createTestDataProvider({
      getDetailedPriceHistoryWithMetadata: async () => ({ points, resolution: "1d" }),
      getQuote: async () => createTestQuote({ symbol: "ZC=F", instrumentType: "FUTURE", listingExchangeName: "CBT" }),
    }),
  } as unknown as HeadlessPaneContext;
  setSystemTime(new Date("2026-12-04T16:00:00Z"));
  try {
    const report = await returnsHeadless.load(args, context);
    const [roll] = historyRolls(historyRows(points, "1d"));
    expect(report.rows[2]).toMatchObject({ time: roll!.date, contract: roll!.to, roll: true, rollFrom: roll!.from,
      intervalChange: null, intervalReturnPct: null, totalChange: null, totalReturnPct: null });
    expect(report.rows[3]).toMatchObject({ intervalChange: -3, totalChange: -3 });
    expect(report.rows[4]).toMatchObject({ intervalChange: null, totalChange: null });
    expect(report.rows[5]).toMatchObject({ contract: "ZCH27", intervalChange: null, intervalReturnPct: null, totalChange: null, totalReturnPct: null });
    expect(report.rows[6]).toMatchObject({ intervalChange: -1, totalChange: -1 });
    expect(report.metadata?.maxDrawdown).toMatchObject({ contract: "ZCZ26", recovered: null });
    expect(report.textNotices?.join(" ")).toContain("rolled from ZCZ26 to ZCH27 on 2026-11-27");
    const csv = renderReportCsv({ tables: [exportRowsTable("RETURN", report.columns!, report.rows)], footer: [] });
    expect(csv).toContain("2026-11-27,463,,,,,ZCH27,true,ZCZ26");
  } finally {
    setSystemTime();
  }
});

test("hourly RETURN measures unattributed futures bars within a session, not across the venue open", async () => {
  const points: PricePoint[] = [
    { date: new Date("2026-11-30T19:00Z"), close: 60 },
    { date: new Date("2026-11-30T20:00Z"), close: 61 },
    { date: new Date("2026-11-30T21:00Z"), close: 63 },
    { date: new Date("2026-11-30T23:00Z"), close: 75 },
    { date: new Date("2026-12-01T00:00Z"), close: 76 },
    { date: new Date("2026-12-01T01:00Z"), close: 74 },
  ];
  const context = { marketData: createTestDataProvider({
    getDetailedPriceHistoryWithMetadata: async () => ({ points, resolution: "1h" }),
  }) } as HeadlessPaneContext;
  setSystemTime(new Date("2026-12-01T01:30Z"));
  try {
    const report = await returnsHeadless.load({ symbols: ["CL=F:NYM"], options: { range: "6H" }, argument: "CL=F:NYM", rawArgument: "CL=F:NYM" }, context);
    expect(report.interval).toBe("1h");
    expect(report.rows.map(({ time, intervalChange, totalChange }) => [time, intervalChange, totalChange])).toEqual([
      ["2026-11-30T20:00:00.000Z", 1, 1],
      ["2026-11-30T21:00:00.000Z", 2, 3],
      ["2026-11-30T23:00:00.000Z", null, null],
      ["2026-12-01T00:00:00.000Z", 1, 1],
      ["2026-12-01T01:00:00.000Z", -2, -1],
    ]);
    expect(report.textNotices?.join(" ")).toContain("intraday returns stay within one trading session");
  } finally {
    setSystemTime();
  }
});

// `history MSFT --range 1Y --tail 5` after the bell: the newest day had its close and nothing else, four blank cells,
// and the warning named the volume alone.
test("a bar with its close alone is said to be one, by history and by HP's count alike", () => {
  const traded = (day: string, close: number): PricePoint => ({ date: new Date(`${day}T14:30:00Z`), open: close + 1, high: close + 2, low: close - 2, close, volume: 30_000_000 });
  const points: PricePoint[] = [traded("2026-11-30", 487.2), traded("2026-12-01", 475.46), { date: new Date("2026-12-02T14:30:00Z"), close: 476.54 }];
  const closeOnly = "1 of 3 bars has a close only: no reported open, high, low or volume (\u2014)";
  expect(historyMissingVolumeNote(historyRows(points, "1d"))).toBe(closeOnly);
  const bars = points.map((point) => ({ ...point, volume: point.volume ?? null }));
  expect(missingVolumeNotice(missingVolumeBars(bars).length, bars.length, closeOnlyCount(missingVolumeBars(bars)))).toBe(closeOnly);
  // A bar that traded with no volume reported keeps its wording, and the close-only ones among several are counted.
  const unreported: PricePoint = { date: new Date("2026-12-03T14:30:00Z"), open: 470, high: 472, low: 466, close: 468 };
  expect(historyMissingVolumeNote(historyRows([...points.slice(0, 2), unreported], "1d"))).toBe("1 of 3 bars has no reported volume (\u2014)");
  expect(historyMissingVolumeNote(historyRows([...points, unreported], "1d")))
    .toBe("2 of 4 bars have no reported volume (\u2014); 1 of them has no reported open, high or low either");
  // A contract's bar with its close alone is its settlement, which its own flag says.
  const settled = historyRows([...points.slice(0, 2).map((point) => ({ ...point, contract: "GCZ26" })), { ...points[2]!, contract: "GCZ26" }], "1d");
  expect(historyMissingVolumeNote(settled)).toBe("1 of 3 bars has no reported volume (\u2014)");
});

test("a research chart capture preserves a reported history gate, not a genuine empty answer", async () => {
  const data = { annualStatements: [], quarterlyStatements: [], priceHistory: [] };
  const locked = () => Promise.reject(createProviderMiss(PERPETUAL_HISTORY_LOCKED, PERPETUAL_HISTORY_LOCKED));
  const context = (getPriceHistoryForResolution: () => Promise<PricePoint[]>) => ({
    dataProvider: createTestDataProvider({ getPriceHistoryForResolution }),
  } as MarketContext);
  await expect(withShotPriceHistory(context(locked), "BZUSDT:BINANCE", null, data, true)).rejects.toThrow(PERPETUAL_HISTORY_LOCKED);
  await expect(withShotPriceHistory(context(async () => []), "BZUSDT:BINANCE", null, data, true)).resolves.toEqual(data);
});
function spec(transform: SeriesTransform = "raw"): ChartSpec {
  return {
    version: CHART_SPEC_VERSION,
    viewport: { range: "1M", resolution: "1d", dateWindow: { start: "2026-09-08", end: "2026-09-15" } },
    panels: [{ id: "main" }], studies: [],
    series: [{ id: "price", source, style: "candles", transform, axis: "left", panelId: "main", interpolation: "none" }],
  };
}
function resolved(points: PricePoint[] = history): ResolvedSeries {
  return {
    ...spec().series[0]!, id: "price", label: "SPY", color: "#ffffff", unit: "USD/share", unitGroup: "price:USD",
    nativeFrequency: "daily", dataShape: "ohlcv", axis: "left", timeBasis: { kind: "market", timeZone: "America/New_York" }, points: extractPriceSeries(points, source),
  };
}

test("the invariant detects contradictions without inventing missing OHLC or losing tiny and negative valid prices", () => {
  for (const point of [reported, { ...reported, open: undefined, high: 1, low: 2 }, { ...reported, open: undefined, high: 800, low: 759.5 }]) {
    const checked = pricePointValues(point);
    expect(checked).toMatchObject({ open: null, high: null, low: null, close: point.close, volume: point.volume });
    expect(checked.integrity?.reason).toBe("inconsistent-ohlc");
    expect(checked.integrity?.sourcePoints[0]).toEqual({ ...point, date: point.date.toISOString() });
    expect(Object.isFrozen(checked.integrity?.sourcePoints[0])).toBe(true);
  }
  for (const point of [
    { date: reported.date, close: 758 },
    { date: reported.date, open: -2, high: 0, low: -3, close: -1 },
    { date: reported.date, open: 0.00000002, high: 0.00000003, low: 0.00000001, close: 0.000000025 },
    { date: reported.date, high: 0.3, close: 0.1 + 0.2 },
  ]) expect(pricePointIntegrity(point)).toBeUndefined();
  expect(pricePointIntegrity({ date: reported.date, high: 0.00000001, close: 0.00000002 })).toBeDefined();
  const copy = { ...reported };
  const diagnostic = pricePointIntegrity(copy)!;
  copy.open = 1;
  expect(diagnostic.sourcePoints[0]!.open).toBe(reported.open);
  const withSource: PricePoint = { ...reported, historySource: { provider: "gloom", symbol: "ACME", exchange: "LSE", currency: "GBP" } };
  const sourceDiagnostic = pricePointIntegrity(withSource)!;
  withSource.historySource!.provider = "other";
  expect(sourceDiagnostic.sourcePoints[0]!.historySource?.provider).toBe("gloom");
  expect(Object.isFrozen(sourceDiagnostic.sourcePoints[0]!.historySource)).toBe(true);
});

test("every price field and aggregated window keep closes and volume, with diagnostics on the withheld range", () => {
  for (const period of ["auto", "daily", "weekly", "monthly", "quarterly", "annual"] as SeriesPeriod[]) {
    for (const field of ["ohlcv", "open", "high", "low", "close", "volume"]) {
      const points = extractPriceSeries(history, { ...source, fieldId: `market.${field}`, period });
      const gap = points.find((point) => point.provenance?.priceHistoryIntegrity)!;
      expect(gap).toMatchObject({ open: null, high: null, low: null, volume: reported.volume });
      expect(gap.value).toBe(field === "volume" ? gap.volume! : field === "close" || field === "ohlcv" ? gap.close! : null);
      expect(gap.provenance!.priceHistoryIntegrity!.sourcePoints).toEqual([{ ...reported, date: reported.date.toISOString() }]);
    }
  }
  const nonFiniteClose = extractPriceSeries([{ ...reported, close: NaN }], source);
  expect(nonFiniteClose).toHaveLength(1);
  expect(nonFiniteClose[0]!.value).toBeNull();
  const merged = extractPriceSeries([reported, { ...reported, date: new Date("2026-09-11") }], { ...source, period: "weekly" })[0]!.provenance!.priceHistoryIntegrity!;
  expect(merged.sourcePoints).toHaveLength(2);
  expect(Object.isFrozen(merged)).toBe(true);
  expect(Object.isFrozen(merged.sourcePoints)).toBe(true);
});

test("history, HP and G retain the close and volume on every cadence without repairing a contradictory range", async () => {
  const context = {
    marketData: createTestDataProvider({ getPriceHistory: async () => history, getPriceHistoryForResolution: async () => history }),
  } as HeadlessPaneContext;
  const hp = await historicalPricesHeadless.load({ symbols: ["SPY:ARCX"], options: { range: "ALL" }, argument: ["SPY:ARCX"], rawArgument: "SPY:ARCX" }, context);
  const kept = { close: reported.close, volume: reported.volume, open: null, high: null, low: null };
  expect(hp.rows[1]).toMatchObject({ date: reported.date.toISOString(), ...kept, close: 759.15, integrity: pricePointIntegrity(reported) });
  for (const interval of ["1d", "1wk", "1mo"] as const) expect(historyRows(history, interval)[1]).toMatchObject({
    ...kept, close: 759.15, flag: "high<open,high<close",
  });
  expect(hp.metadata!.notices).toContain("1 of 4 bars has high below open or close in the source data; it keeps its close; open, high and low are blank");
  expect(hp.complete).toBe(false);
  const seeded = seedChartResolutionResult(spec(), new Map([[chartQuoteOverrideKeyForSource(source), history]]))!;
  expect(seeded.warnings.join(" ")).toContain("contradictory prices");
  const model = await loadChartPaneModel(spec(), context);
  expect(model.chart.errors).toEqual([]);
  expect(model.complete).toBe(false);
  const flagged = model.series[0]!.points.find((point) => point.provenance?.priceHistoryIntegrity);
  expect(flagged).toMatchObject({ value: reported.close, ...kept });
  expect(flagged?.provenance?.priceHistoryIntegrity?.sourcePoints[0]?.open).toBe(reported.open);
  expect(model.chart.warnings.join(" ")).toContain("close and volume kept");
});

test("a fresh quote cannot silently repair an inconsistent reported bar", () => {
  const now = Date.parse("2026-09-10T15:00:00Z");
  const result = appendLiveQuotePoint([reported], {
    symbol: "SPY", currency: "USD", price: 766, change: 8, changePercent: 1, lastUpdated: now, marketState: "REGULAR",
  }, { now, mode: "ohlc", resolution: "1d", exchange: "ARCX" });
  expect(result[0]).toEqual(reported);
  expect(extractPriceSeries(result, source)[0]).toMatchObject({ value: reported.close, high: null });
});

test("a quote that names the bar's whole closed session replaces an inconsistent daily bar, in a single merge and a live one", () => {
  // GOGL's 2026-10-30 bar as served for BATS: a high under its open. `history` and the quote after the close
  // have the session as 15.63 / 15.63 / 14.88 / 15.19 on 55,310 shares.
  const bars: PricePoint[] = [
    { date: new Date("2026-10-29T00:00:00Z"), open: 16.38, high: 16.38, low: 15.24, close: 15.5, volume: 678_900 },
    { date: new Date("2026-10-30T00:00:00Z"), open: 15.63, high: 15.465, low: 14.88, close: 15.19, volume: 55_260 },
  ];
  const now = Date.parse("2026-10-31T00:35:00Z");
  const quote = {
    symbol: "GOGL", currency: "USD", price: 15.19, change: -0.31, changePercent: -2, open: 15.63, high: 15.63, low: 14.88,
    volume: 55_310, previousClose: 15.5, lastUpdated: Date.parse("2026-10-30T20:29:00Z"), marketState: "POST" as const,
    postMarketPrice: 15.44, listingExchangeName: "BATS", instrumentType: "ETF",
  };
  const session = { open: 15.63, high: 15.63, low: 14.88, close: 15.19 };
  const single = appendLiveQuotePoint(bars, quote, { now, mode: "ohlc", resolution: "1d", exchange: "BATS" }).at(-1)!;
  expect(single).toMatchObject(session);
  expect(pricePointIntegrity(single)).toBeUndefined();
  const live = new LiveBarAccumulator().apply(bars, quote, { now, resolution: "1d", exchange: "BATS" }).at(-1)!;
  expect(live).toMatchObject({ ...session, volume: 55_310 });
  expect(extractPriceSeries([bars[0]!, live], source).at(-1)!.value).toBe(15.19);
  // A quote with a price alone still cannot say which field was wrong.
  const bare = { ...quote, open: undefined, high: undefined, low: undefined };
  expect(appendLiveQuotePoint(bars, bare, { now, mode: "ohlc", resolution: "1d", exchange: "BATS" }).at(-1)).toEqual(bars[1]!);
  expect(new LiveBarAccumulator().apply(bars, bare, { now, resolution: "1d", exchange: "BATS" }).at(-1)).toEqual(bars[1]!);
});

test("the overview chart and return fields use the kept close even when a bar's range contradicts it", () => {
  const chart = pricePointsToResolvedSeries(history, { id: "overview", label: "SPY", color: "#fff", unit: "USD" });
  expect(chart.points[1]).toMatchObject({ value: reported.close, open: null, close: reported.close });
  expect(chart.warning).toContain("contradictory prices");
  const fields = buildPriceReturnFields([
    { date: new Date("2025-10-09"), close: 700 }, reported,
    { date: new Date("2026-09-11"), close: 760 }, { date: new Date("2026-10-11"), close: 770 },
  ]);
  expect(fields.find((field) => field.id === "1M")!.value).toBeCloseTo(10 / 760);
  // The bad bar lies between the 1Y return's two closes, which it changes neither of (3698:HKEX's 3Y and 5Y read blank so).
  expect(fields.find((field) => field.id === "1Y")!.value).toBeCloseTo(70 / 700);
  const based = buildPriceReturnFields([
    { date: new Date("2025-09-09T13:30:00Z"), close: 690 }, { ...reported, date: new Date("2025-09-10T13:30:00Z") },
    { date: new Date("2026-03-10T13:30:00Z"), close: 720 }, { date: new Date("2026-06-10T13:30:00Z"), close: 740 },
    { date: new Date("2026-08-10T13:30:00Z"), close: 750 }, { date: new Date("2026-09-10T13:30:00Z"), close: 760 },
  ], "NYSE");
  expect(based.find((field) => field.id === "1M")!.value).toBeCloseTo(10 / 750);
  expect(based.find((field) => field.id === "1Y")?.value).toBeCloseTo((760 - reported.close) / reported.close, 8);
  const ended = buildPriceReturnFields([{ date: new Date("2025-09-09T13:30:00Z"), close: 690 }, reported], "NYSE");
  expect(ended.find((field) => field.id === "1Y")?.value).toBeCloseTo((reported.close - 690) / 690, 8);
  expect(buildPriceReturnFields([reported]).every((field) => field.value === null)).toBe(true);
});

test("chart cursor and latest-price marker read the close even when the range is withheld", () => {
  const latestBad = resolved(history.slice(0, 2));
  const options = { width: 100, height: 20 };
  const scene = buildCompositeChartScene([latestBad], [{ id: "main" }], options)!;
  expect(scene.endTime).toBe(reported.date.getTime());
  expect(scene.panels[0]!.lastPrice?.value).toBe(reported.close);
  expect(scene.cursorValues[0]!.value).toBe(reported.close);
  const hovered = applyCompositeChartCursor(scene, reported.date);
  expect(hovered.cursorValues[0]!.point?.provenance?.priceHistoryIntegrity).toBeDefined();
  expect(hovered.cursorValues[0]!.value).toBe(reported.close);
  expect(applyCompositeChartCursor(scene, history[0]!.date).cursorValues[0]!.value).toBe(757);
  const recovered = buildCompositeChartScene([resolved()], [{ id: "main" }], options)!;
  expect(recovered.cursorValues[0]!.value).toBe(761);
  expect(recovered.panels[0]!.lastPrice?.value).toBe(761);
  expect(applyCompositeChartCursor(recovered, reported.date).cursorValues[0]!.value).toBe(reported.close);
});

test("rolling and recursive studies restart after a corrupt row instead of calculating around it", () => {
  const input = resolved();
  for (const kind of ["sma", "ema", "bollinger", "rsi", "macd"] as const) {
    const result = resolveStudies([input], [{ id: kind, kind, inputSeriesIds: [input.id], parameters: { period: 2, fast: 1, slow: 2, signal: 1 }, panelId: "main", axis: "left" }]);
    for (const output of result.series) {
      expect(output.points.find((point) => point.date.getTime() === reported.date.getTime())?.value).toBeNull();
      expect(output.points.some((point) => point.date.getTime() === history[2]!.date.getTime() && point.value !== null)).toBe(false);
      const warmup = output.points.find((point) => point.date.getTime() === history[2]!.date.getTime());
      expect(warmup?.provenance?.priceHistoryIntegrity?.sourcePoints[0]?.date).toBe(reported.date.toISOString());
    }
    if (kind === "sma" || kind === "ema") expect(result.series[0]!.points.at(-1)?.value).toBe(760.5);
  }
});

test("a study retains integrity attribution while warming up after a gap outside the visible window", async () => {
  const chart = spec();
  chart.viewport.dateWindow = { start: "2026-09-11", end: "2026-09-15" };
  chart.studies = [{ id: "sma", kind: "sma", inputSeriesIds: ["price"], parameters: { period: 2 }, panelId: "main", axis: "left" }];
  const model = await loadChartPaneModel(chart, {
    marketData: createTestDataProvider({ getPriceHistory: async () => history, getPriceHistoryForResolution: async () => history }),
  } as HeadlessPaneContext);
  const study = model.series.find((entry) => entry.id === "sma")!;
  expect(study.points[0]).toMatchObject({ date: history[2]!.date, value: null });
  expect(study.points[0]!.provenance?.priceHistoryIntegrity?.sourcePoints[0]?.date).toBe(reported.date.toISOString());
  expect(study.points[1]).toMatchObject({ value: 760.5 });
  expect(study.points[1]!.provenance?.priceHistoryIntegrity).toBeUndefined();
  expect(model.complete).toBe(false);
  expect(model.chart.warnings.some((warning) => warning.startsWith("SMA") && warning.includes("contradictory prices"))).toBe(true);
  expect(model.chart.priceHistoryIntegrity?.map((entry) => [entry.seriesId, entry.scope])).toEqual([["sma", "visible-calculation"]]);
});

test("a chart of set dates names each company from its quote and takes no price from it", async () => {
  // CMP --range-preset YTD and --from: a listing whose history carries no quote (0700:HKEX, MC:EPA) printed `—` for its name.
  const model = await loadChartPaneModel(spec(), {
    marketData: createTestDataProvider({
      getPriceHistory: async () => history, getPriceHistoryForResolution: async () => history,
      getQuote: async (symbol) => createTestQuote({ symbol, name: " SPDR S&P 500 ETF Trust ", price: 999, lastUpdated: Date.parse("2026-09-15T15:00:00Z") }),
    }),
  } as HeadlessPaneContext);
  expect(model.series[0]!.name).toBe("SPDR S&P 500 ETF Trust");
  // The window ends at its last bar: the quote's 999 is no bar of it.
  expect(model.series[0]!.points.at(-1)).toMatchObject({ date: history[3]!.date, value: 761 });
});

test("pair studies keep the corrupt observation as a gap and retain valid peer levels on recovery", () => {
  const input = resolved();
  const asOfPeer = { ...resolved([{ date: history[0]!.date, close: 10 }]), id: "peer", label: "Peer", timestampMode: "available-at" as const };
  const constantPeer = { ...resolved(history.map((point) => ({ date: point.date, close: 10 }))), id: "peer", label: "Peer" };
  for (const peer of [asOfPeer, constantPeer]) {
    for (const kind of ["ratio", "spread"] as const) {
      const output = resolveStudies([input, peer], [{ id: kind, kind, inputSeriesIds: [input.id, peer.id], parameters: {}, panelId: "main", axis: "left" }]).series[0]!;
      expect(output.points.map((point) => point.value)).toEqual(kind === "ratio" ? [75.7, null, 76, 76.1] : [747, null, 750, 751]);
    }
  }
  const correlation = resolveStudies([input, constantPeer], [{ id: "corr", kind: "correlation", inputSeriesIds: [input.id, constantPeer.id], parameters: { period: 2, returns: 0 }, panelId: "main", axis: "left" }]).series[0]!;
  expect(correlation.points.at(-1)?.value).toBeNull(); // Zero variance after enough valid observations.
  expect(correlation.points.at(-1)?.provenance?.priceHistoryIntegrity).toBeUndefined();
});

test("an open alone outside the range the rest of its bar agrees on is withheld, and the bar stands in every view", () => {
  // MTN on the JSE, 30 Oct 2026, as served: only the open is under the low.
  const mtn: PricePoint = { date: new Date("2026-10-30T00:00:00Z"), open: 193.05, high: 204.65, low: 194.86, close: 198.41, volume: 5_454_179 };
  expect(pricePointIntegrity(mtn)).toBeUndefined();
  expect(pricePointValues(mtn)).toEqual({ open: null, high: 204.65, low: 194.86, close: 198.41, volume: 5_454_179 });
  // A chart draws the bar's close and range; a week it opens takes its close as the open, never the withheld one.
  const days = [{ date: new Date("2026-10-29T00:00:00Z"), open: 194.1, high: 198.06, low: 193.83, close: 196.44 }, mtn];
  expect(extractPriceSeries([mtn], source)[0]).toMatchObject({ value: 198.41, open: null, low: 194.86 });
  expect(extractPriceSeries([mtn, { ...days[0]!, date: new Date("2026-10-27T00:00:00Z") }].reverse(), { ...source, period: "weekly" as SeriesPeriod })
    .at(-1)).toMatchObject({ low: 193.83 });
});
