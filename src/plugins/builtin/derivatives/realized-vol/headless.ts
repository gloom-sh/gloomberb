import { MISSING_VALUE } from "../../../../utils/format";
import { barsPerYearLabel, currencyPairInstrument } from "../../../../market-data/bars-per-year";
import type { HeadlessPaneDefinition } from "../../../../types/plugin";
import { createSurfaceDependencies } from "../vol-surface/client";
import { closeSurfaceTag, formatCloseSurfaceAtmIv } from "../vol-surface/stored";
import { resolveHeadlessInstrument } from "../../shared/headless-market-data";
import { createRealizedVolatilityDependencies, loadCurrentAtmIv, loadRealizedVolatilityHistory } from "./client";
import { atmIvObservedLabel, projectRealizedVolatility, type CurrentAtmIvSnapshot, type RealizedVolatilityModel } from "./model";
import { ESTIMATOR_OPTIONS, selectedWindows } from "./settings";
import { DAILY_CLOSES } from "../../shared/report-freshness";
import { currentIvCoverageNote, fxVolatilityPair } from "../../../../market-data/options-alternatives";
import {
  fxProxyChain, fxProxyChainLabel, fxProxyChainText, fxProxyIvLessRv, fxProxyLabel, fxProxyNote, fxProxySpreadLabel, loadFxVolProxy, type FxProxyReading, type FxVolProxy,
} from "./fx-proxy";
import type { HeadlessBundleSection } from "../../../../types/headless";
import type { Quote } from "../../../../types/financials";
import { logFailure } from "../../../../utils/log-failure";
import { isFormingBar } from "../../shared/forming-bars";
import { errorMessage } from "../../../../utils/errors";

const percent = (value: number | null | undefined) => value == null ? MISSING_VALUE : `${(value * 100).toFixed(2)}%`;

/**
 * An FX pair's IV section: the fund whose options stand in, its IV30 and the
 * close it is from, how many of its expiries price (and, outside the options
 * session with none, when options reopen), and IV30 less the pair's HV20
 * on that close. There is no ATM IV of the pair's own to show.
 */
function fxProxySection(proxy: FxVolProxy, reading: FxProxyReading, symbol: string): HeadlessBundleSection {
  const { hv20, spread, stale, hvBasis } = reading;
  const now = Date.now();
  const chain = fxProxyChain(proxy, now);
  const hvLabel = hvBasis === "roll-adjusted" ? `${symbol} HV20 (roll-adj)`
    : hvBasis === "unadjusted" ? `${symbol} HV20 (as traded)`
      : "Pair HV20";
  const fromCloseSurface = proxy.iv30?.method === "close-surface";
  const closeDetail = [
    ...(chain?.closed ? ["last session"] : []),
    ...(proxy.iv30?.method === "quote-mid" ? ["quote mid"] : []),
  ].join(", ");
  const closeFormatted = !proxy.iv30 ? MISSING_VALUE
    : fromCloseSurface
      ? `${closeSurfaceTag(proxy.iv30.date, "iso")}${stale ? ", stale" : ""}`
      : `${proxy.iv30.date}${closeDetail ? ` (${closeDetail})` : ""}${stale ? ", stale" : ""}`;
  return { title: "FX vol proxy", entries: [
    { label: "Proxy", value: proxy.fund, formatted: fxProxyNote(proxy) },
    { label: fxProxyLabel(proxy), value: proxy.iv30?.value ?? null,
      formatted: proxy.iv30 && fromCloseSurface ? formatCloseSurfaceAtmIv({ value: proxy.iv30.value, sessionDate: proxy.iv30.date }, percent) : percent(proxy.iv30?.value) },
    { label: "Close", value: proxy.iv30?.date ?? null, formatted: closeFormatted },
    { label: fxProxyChainLabel(proxy), value: chain?.closed ? null : (proxy.expiries?.usable ?? null), formatted: fxProxyChainText(proxy, now) },
    { label: hvLabel, value: hv20, formatted: percent(hv20) },
    // In points of volatility, which the label names, so an export writes the bare number.
    { label: `${fxProxySpreadLabel(proxy)} (pts)`, value: spread, formatted: spread == null ? MISSING_VALUE : `${spread >= 0 ? "+" : ""}${(spread * 100).toFixed(2)}` },
  ] };
}

/** Sessions of the history the text report prints; exports write every session of the lookback. */
const HISTORY_TEXT_SESSIONS = 10;

/**
 * Each session's estimate for the windows shown, newest first, as HIVG's daily
 * history is: the series the graph draws, which exports write as numbers in
 * percent under one column per window (HV20 (%)). The text report prints the
 * latest sessions.
 */
function historySection(model: RealizedVolatilityModel): HeadlessBundleSection {
  const rows = model.series.map((point) => ({
    date: point.date.toISOString().slice(0, 10),
    ...Object.fromEntries(model.windows.map((window) => [`hv${window}`, point.values[window] ?? null])),
  })).reverse();
  return {
    title: "History",
    columns: [{ key: "date", header: "Date" }, ...model.windows.map((window) => ({ key: `hv${window}`, header: `HV${window}`,
      format: (value: unknown) => typeof value === "number" ? `${(value * 100).toFixed(2)}%` : MISSING_VALUE }))],
    rows,
    textPreview: { title: `History, latest ${Math.min(HISTORY_TEXT_SESSIONS, rows.length)} sessions`, limit: HISTORY_TEXT_SESSIONS },
  };
}

export function realizedVolHeadless(initialView: "graph" | "cone"): HeadlessPaneDefinition<"bundle"> {
  return {
    shape: "bundle", argument: { kind: "ticker", description: "Underlying ticker" }, currencyPairs: true,
    freshness: { ...DAILY_CLOSES, observedKey: "date", oldest: null },
    describe: (args) => `${initialView === "graph" ? "HVG" : "HVT"} ${args.symbols[0] ?? ""}`,
    discovery: { screenshotReadiness: "live-dom", limitations: ["IV is a dated current observation; HIVG has the stored IV history."] },
    options: [
      { key: "tab", type: "enum", values: [{ value: "graph", label: "History" }, { value: "cone" }], defaultValue: initialView,
        description: "Initial view", pluginState: { pluginId: "ticker-research", key: "activeTabId" } },
      { key: "estimator", type: "enum", values: ESTIMATOR_OPTIONS.map(({ value }) => ({ value })), defaultValue: "close-to-close", description: "Realized volatility estimator" },
      { key: "windows", type: "string", defaultValue: "",
        description: "Comma-separated bar windows from 10,20,30,60,90,180,260: the cone rows and graph lines shown (every row, and the 10,30,90 lines, when left out)" },
      { key: "lookbackYears", type: "integer", minimum: 1, maximum: 2, defaultValue: 1, description: "Historical lookback in calendar years" },
      { key: "showIv", type: "boolean", defaultValue: true, description: "Include a dated current ATM IV observation" },
    ],
    async load(args, ctx) {
      // Windows asked for are the cone's rows and the graph's lines; none asked for, every row and the graph's default lines.
      const asked = String(args.options.windows ?? "").trim();
      const windows = selectedWindows(asked);
      if (asked && (!windows.length || asked.split(",").some((value) => !windows.includes(Number(value))))) {
        throw new Error("Choose bar windows from 10,20,30,60,90,180,260");
      }
      const instrument = await resolveHeadlessInstrument(ctx, args.symbols[0]!);
      // Options are US listings'; SAN:EPA has none, and bare SAN's chain is another company's.
      const ivCoverage = currentIvCoverageNote(args.symbols[0]!, instrument.exchange);
      // An FX pair or currency future has no chain of its own: a currency fund's options stand in, labelled so.
      const fx = fxVolatilityPair(instrument.symbol, instrument.exchange) != null;
      // The listing's quote, read once: the IV's spot, and what places a bar flagged partial on its venue's clock.
      let quoteRead: Promise<Quote> | undefined;
      const listingQuote = () => quoteRead ??= ctx.marketData.getQuote(instrument.symbol, instrument.exchange);
      const currentIv = async (): Promise<CurrentAtmIvSnapshot | null> => {
        if (!args.options.showIv || fx) return null;
        if (ivCoverage) return { reference: null, error: null, warnings: [], noOptionChain: true };
        try {
          const quote = await listingQuote();
          if (quote.stale || !(quote.price > 0) || !Number.isFinite(quote.price)) throw new Error("Underlying quote is missing or stale");
          return await loadCurrentAtmIv({ instrument, quote, spot: quote.price, spotAsOf: quote.lastUpdated, signal: ctx.signal, ivApi: ctx.apiClient },
            createSurfaceDependencies(ctx.marketData, ctx.apiClient));
        } catch (error) {
          ctx.signal.throwIfAborted();
          return { reference: null, warnings: [], error: `Current ATM IV: ${errorMessage(error)}` };
        }
      };
      const fxProxy = async (): Promise<FxVolProxy | null> => !args.options.showIv || !fx ? null
        : loadFxVolProxy({ symbol: instrument.symbol, exchange: instrument.exchange, signal: ctx.signal, preloadCatalogue: true },
          { iv: ctx.apiClient, surface: createSurfaceDependencies(ctx.marketData, ctx.apiClient) });
      const [history, iv, proxy] = await Promise.all([
        loadRealizedVolatilityHistory({ instrument, signal: ctx.signal }, createRealizedVolatilityDependencies(ctx.marketData)), currentIv(),
        fxProxy(),
      ]);
      ctx.signal.throwIfAborted();
      // Only a bar flagged unfinished needs the quote: whether its session still trades, or its US cash close is verified.
      const quote = history.history.some(isFormingBar)
        ? await listingQuote().catch(logFailure("realized-vol.headless", "Read listing quote failed", null)) : null;
      const model = projectRealizedVolatility(history.history, { symbol: instrument.symbol, exchange: instrument.exchange, quote,
        estimator: ESTIMATOR_OPTIONS.find(({ value }) => value === args.options.estimator)?.value,
        // The windows asked for are the whole report: its rows, whether it is complete, and what it warns of.
        windows, ...(asked ? { coneWindows: windows } : {}), lookbackYears: Number(args.options.lookbackYears) === 2 ? 2 : 1 });
      const errors = [history.error, iv?.error].filter((value): value is string => !!value);
      // Use the same forming-bar-filtered, roll-adjusted series as the cone above so continuous futures never distort HV20 across rolls.
      const proxyReading = proxy ? fxProxyIvLessRv(
        proxy,
        model.returnHistory,
        currencyPairInstrument(instrument.symbol, instrument.exchange),
        { symbol: model.symbol, adjustedFrom: model.rollAdjustedFrom },
      ) : null;
      // The cone rows are as of the last daily bar, not of when the report ran.
      const lastBar = model.asOf && Number.isFinite(model.asOf.getTime()) ? model.asOf.toISOString().slice(0, 10) : null;
      return {
        // A verified US cash close the estimates end on is a close alone, said as GR and CORR say it.
        freshness: { asOf: lastBar, ...(model.closeNote ? { note: model.closeNote } : {}) },
        // A session not final is left out of every estimate, and said, as BT says it.
        ...(model.formingNote ? { warnings: [`${model.formingNote}.`] } : {}),
        sections: [
          { title: "Volatility cone", columns: [
            { key: "window", header: "Bars" },
            ...["current", "min", "max", "mean", "median"].map((key) => ({ key, header: key,
              format: (value: unknown) => typeof value === "number" ? `${(value * 100).toFixed(2)}%` : MISSING_VALUE })),
            { key: "percentile", header: "Percentile", format: (value) => typeof value === "number" ? `${value.toFixed(1)}%` : MISSING_VALUE },
            { key: "sampleSize", header: "Samples" },
          ], rows: model.cone.map((row) => ({ ...row })) },
          ...model.series.length > 0 ? [historySection(model)] : [],
          ...proxy && proxyReading ? [fxProxySection(proxy, proxyReading, model.symbol)] : fx || !args.options.showIv ? [] : [{ title: "Current IV", entries: iv?.reference?.basis === "close-surface" && iv.reference.closeDate ? [
            { label: "ATM IV", value: iv.reference.value, formatted: formatCloseSurfaceAtmIv({ value: iv.reference.value, sessionDate: iv.reference.closeDate }, percent) },
            { label: "Close", value: iv.reference.closeDate, formatted: iv.reference.closeDate },
            { label: "Expiry", value: iv.reference.expiration > 0 ? iv.reference.expiration : null,
              formatted: iv.reference.expiration > 0 ? new Date(iv.reference.expiration * 1000).toISOString().slice(0, 10) : MISSING_VALUE },
            { label: "Basis", value: "close-surface", formatted: `Stored ${closeSurfaceTag(iv.reference.closeDate, "iso")} (live option quotes had no clean ATM IV)` },
          ] : iv?.reference?.basis === "stored-close" ? [
            { label: "IV30 (stored close)", value: iv.reference.value, formatted: `${(iv.reference.value * 100).toFixed(2)}%` },
            { label: "Close", value: iv.reference.closeDate ?? null,
              formatted: iv.reference.closeDate ? `${iv.reference.closeDate}${iv.reference.method === "quote-mid" ? " (quote mid)" : ""}` : MISSING_VALUE },
            { label: "Basis", value: "stored-close", formatted: "Stored close IV30 (live option quotes had no clean ATM IV)" },
          ] : [
            { label: "ATM IV", value: iv?.reference?.value ?? null, formatted: iv?.reference ? `${(iv.reference.value * 100).toFixed(2)}%` : MISSING_VALUE },
            { label: "Expiry", value: iv?.reference?.expiration ?? null,
              formatted: iv?.reference ? new Date(iv.reference.expiration * 1000).toISOString().slice(0, 10) : MISSING_VALUE },
            { label: "Days", value: iv?.reference?.daysToExpiry ?? null,
              formatted: iv?.reference ? String(Math.round(iv.reference.daysToExpiry)) : MISSING_VALUE },
            // To the minute, as the pane reads it; the JSON keeps the chain's read time whole.
            { label: "Observed", value: iv?.reference?.date.toISOString() ?? null,
              formatted: iv?.reference ? atmIvObservedLabel(iv.reference.date) : MISSING_VALUE },
          ] }],
        ],
        // A short history is whole: the windows it is too short for have no estimate yet, and the note says when it starts.
        complete: model.cone.every((row) => row.current != null || model.shortWindows.includes(row.window))
          && model.warnings.length === 0 && !history.stale && errors.length === 0
          && (!args.options.showIv || fx || iv?.reference != null || iv?.noOptionChain === true)
          // A proxy IV30 over 5 sessions old is no current IV for the pair.
          && !proxyReading?.stale,
        unavailableSymbols: model.history.length ? [] : [instrument.symbol], errors,
        // A proxy that could not be read leaves the pair's own volatility whole: said, not failed.
        notes: [barsPerYearLabel(model.barsPerYear), ...model.rollNote ? [model.rollNote] : [], ...model.historyNote ? [model.historyNote] : [],
          ...iv?.reference?.basis === "stored-close" || iv?.reference?.basis === "close-surface" ? iv.warnings : [],
          ...proxy?.error ? [proxy.error] : [],
          ...proxyReading?.note ? [proxyReading.note] : []],
        metadata: { unit: "decimal annualized volatility", annualization: model.barsPerYear, model, currentIv: iv,
          ...proxy ? { fxVolProxy: { ...proxy, ...proxyReading } } : {},
          ...(ivCoverage && args.options.showIv ? { notices: [ivCoverage] } : {}),
          source: history.source, stale: history.stale, fetchedAt: history.fetchedAt,
          methodology: "docs/research-data.md#shared-volatility-calculations" },
      };
    },
  };
}
