import { MISSING_VALUE, formatSignificant } from "../../../../utils/format";
import type { HeadlessBundleResult, HeadlessPaneContext, HeadlessPaneDefinition, HeadlessPaneLoadArgs } from "../../../../types/plugin";
import { createVolatilityDependencies, loadVolatilityData, type VolatilityLoadResult } from "./client";
import { termStateLabel, type VolatilityData } from "./model";
import { newestReportTime, oldestReportTime } from "../../../../utils/utc-time";
import { servedFromSavedCopy } from "../../../../data/saved-copies";

function formattedValue(value: unknown): string { return typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : MISSING_VALUE; }
function formattedPercentile(value: unknown): string { return typeof value === "number" && Number.isFinite(value) ? value.toFixed(0) : MISSING_VALUE; }
/** The full ratio history stays in the JSON metadata. */
const RECENT_RATIO_SESSIONS = 20;
function projectVolatilityHeadless(data: VolatilityData): HeadlessBundleResult {
  const state = termStateLabel(data.curve.termState);
  const recent = data.term.ratioHistory.slice(-RECENT_RATIO_SESSIONS);
  // Who published each close is said once, unless FRED filled a date among the recent ones.
  const mixed = new Set(recent.map((point) => point.publisher)).size > 1;
  return { sections: [
    { title: "Cash VIX tenor curve", entries: [
      { label: "As of", value: data.curve.date },
      { label: "State", value: state, formatted: state ?? MISSING_VALUE }, { label: "3M / 30D", value: data.curve.ratio, formatted: formatSignificant(data.curve.ratio ?? undefined) },
      { label: "3M / 30D 1Y percentile", value: data.curve.ratioPercentile1y, formatted: formattedPercentile(data.curve.ratioPercentile1y) }, { label: "3M / 30D 1Y sample", value: data.curve.ratioSampleSize },
      { label: "3M spread (points)", value: data.curve.slope, formatted: formattedValue(data.curve.slope) },
    ] },
    { title: "Aligned curve observations", columns: [
      { key: "label", header: "Index" }, { key: "tenor", header: "Tenor" },
      { key: "value", header: "Level", align: "right", format: formattedValue },
      { key: "sourceId", header: "Series" },
    ], rows: data.curve.points.map((point) => ({ ...point, date: data.curve.date })) },
    { title: "3M / 30D history", entries: [
      { label: "As of", value: data.term.termDate }, { label: "Source", value: data.term.publisher, formatted: data.term.publisher ?? MISSING_VALUE },
      { label: "3M / 30D", value: data.term.ratio, formatted: formatSignificant(data.term.ratio ?? undefined) },
      { label: "3M spread (points)", value: data.term.slope, formatted: formattedValue(data.term.slope) },
    ] },
    { title: "3M / 30D ratio, recent sessions", columns: [{ key: "date", header: "Date" }, { key: "value", header: "3M / 30D", textFormat: (value) => formatSignificant(typeof value === "number" ? value : undefined) },
      ...(mixed ? [{ key: "publisher", header: "Source" }] : [])],
    rows: recent.map((point) => ({ ...point })) },
    { title: "Cross-asset volatility", columns: [
      { key: "label", header: "Index" }, { key: "symbol", header: "Symbol" },
      { key: "value", header: "Level", align: "right", format: formattedValue },
      { key: "date", header: "As of", omitWhenSame: true },
      { key: "change1d", header: "1D points", align: "right", format: formattedValue },
      { key: "change1dPercent", header: "1D %", align: "right", format: formattedValue },
      { key: "percentile1y", header: "1Y percentile", align: "right", format: formattedPercentile },
      { key: "sampleSize", header: "Samples", align: "right" },
    ], rows: data.board.filter((row) => row.value != null).map((row) => ({ ...row })) },
  ] };
}
interface VolatilityHeadlessDependencies {
  load(args: HeadlessPaneLoadArgs, context: HeadlessPaneContext): Promise<VolatilityLoadResult>;
}
const defaultDependencies: VolatilityHeadlessDependencies = {
  load: (_args, context) => loadVolatilityData(context.refresh === true, createVolatilityDependencies(context.marketData, context.apiClient),
    { signal: context.signal }),
};
function createVolatilityHeadless(dependencies: VolatilityHeadlessDependencies = defaultDependencies): HeadlessPaneDefinition<"bundle"> {
  return { shape: "bundle", argument: { kind: "none" }, options: [], describe: "VIX curve and volatility board",
    discovery: { screenshotReadiness: "live-dom", limitations: [
      "Daily histories may contain isolated index observations; sparse coverage has no daily change or annual percentile.",
      "Thin histories do not support daily changes or one-year percentiles.",
    ] },
    async load(args, context) {
      const result = await dependencies.load(args, context);
      context.signal.throwIfAborted();
      // A saved copy answering a failed refresh ends the report with when it was saved.
      const savedCopy = <T>(value: T) => result.savedAt != null ? servedFromSavedCopy(value, result.savedAt) : value;
      // Daily index closes, dated by the newest index on the board (Hong Kong's closes a session ahead of New York's);
      // a sparse index shows as the oldest. Each row carries its own date.
      const boardDates = result.data.board.filter((row) => row.value != null).map((row) => row.date);
      const freshness = { source: "Cboe, ICE Data Indices, Hang Seng Indexes and FRED", publisher: "Cboe, ICE Data Indices, Hang Seng Indexes and FRED",
        status: "not-a-feed" as const, basis: "daily index closes", cadence: "daily" as const,
        asOf: newestReportTime([...boardDates, result.data.curve.date]), oldest: oldestReportTime(boardDates) };
      return { ...projectVolatilityHeadless(result.data), freshness, errors: result.errors,
        complete: result.phase === "ready" && !result.stale && result.data.warnings.length === 0,
        unavailableSymbols: result.data.board.filter((row) => row.value == null).map((row) => row.symbol),
        metadata: savedCopy({ stale: result.stale, phase: result.phase, loaded: result.loaded, total: result.total,
          data: result.data, unit: "index points", observations: "daily history or isolated index observation",
          percentile: "Midrank within last calendar year; at least 200 observations spanning 300 days",
          vixFuturesAvailable: false, methodology: "docs/research-data.md#vix-curve-and-cross-asset-volatility-board" }),
      };
    },
  };
}
export const volatilityHeadless = createVolatilityHeadless();
