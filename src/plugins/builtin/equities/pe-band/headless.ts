import { formatFixed, formatLevelPercentTo, MISSING_VALUE } from "../../../../utils/format";
import { MarketDataCoordinator } from "../../../../market-data/coordinator";
import type { HeadlessPaneDefinition } from "../../../../types/plugin";
import { resolveHeadlessInstrument } from "../../shared/headless-market-data";
import { loadPeBandInputs } from "./client";
import { formatEpsFx, formatPerShare, projectPeBand } from "./model";
import { DAILY_CLOSES } from "../../shared/report-freshness";
import { regularSessionValuationPrice, regularSessionValuationStamp, valuationPriceFooter } from "../../../../market-data/quotes/regular-session-valuation";
import { statementTradingBasisNote } from "../../../../market-data/statement-split-basis";
import { ESTIMATED_PER_SHARE_NOTE, withEstimateMark } from "../../../../utils/estimated-per-share";

const multiple = (value: unknown) => typeof value === "number" ? `${formatFixed(value, 1)}x` : MISSING_VALUE;
const amount = (value: unknown) => typeof value === "number" ? formatPerShare(value) : MISSING_VALUE;
const percent = (value: unknown) => typeof value === "number" ? formatLevelPercentTo(value, 1) : MISSING_VALUE;
/** A table column's text led by ≈ on a row resting on an estimated EPS; exports keep the bare number. */
const marked = (format: (value: unknown) => string) => ({ format, textFormat: (value: unknown, row: Record<string, unknown>) => withEstimateMark(format(value), row.estimated === true) });

export const peBandHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle", argument: { kind: "ticker", description: "Ticker" },
  freshness: { ...DAILY_CLOSES, basis: "daily closes and reported EPS" },
  describe: (args) => `PEB ${args.symbols[0] ?? ""}`,
  discovery: { screenshotReadiness: "live-dom", limitations: [
    "Weekly closes; each EPS figure is priced at the close of the day it became known where daily closes reach. EPS is converted to the listing currency at the period-end FX close.",
  ] },
  options: [
    { key: "lookbackYears", type: "integer", minimum: 0, maximum: 30, defaultValue: 10, description: "Years of history; 0 for all on record" },
  ],
  async load(args, ctx) {
    const instrument = await resolveHeadlessInstrument(ctx, args.symbols[0]!);
    const inputs = await loadPeBandInputs({ instrument, signal: ctx.signal }, ctx.marketData, new MarketDataCoordinator(ctx.marketData), ctx.apiClient);
    ctx.signal.throwIfAborted();
    const lookbackYears = Number(args.options.lookbackYears ?? 10);
    const model = projectPeBand(inputs.financials, inputs.history, { symbol: instrument.symbol, exchange: instrument.exchange, lookbackYears, reports: inputs.reports,
      fx: inputs.fx, fxError: inputs.fxError, daily: inputs.daily });
    const current = model.current;
    const conversion = model.conversion;
    const showFx = !!conversion || model.rows.some((row) => row.fx);
    const pairQuote = (from: string, rate: number) => formatEpsFx(from, model.currency!, rate);
    // Today's P/E is priced at the quote, not at a daily close: when, and on what feed, beside the price.
    const quote = inputs.financials?.quote;
    const stamp = current && regularSessionValuationPrice(quote) === current.price ? regularSessionValuationStamp(quote) : null;
    const priced = stamp ? ` (${stamp.close ? "close " : ""}${stamp.at}${stamp.feed ? `, ${stamp.feed}` : ""})` : "";
    const tradingBasis = inputs.financials
      ? statementTradingBasisNote([...inputs.financials.annualStatements, ...inputs.financials.quarterlyStatements]) : null;
    const reported = current?.step?.eps != null && conversion && current.step.currency === conversion.currency
      ? `, from ${conversion.currency} ${amount(current.step.eps)} at ${pairQuote(conversion.currency, conversion.latest.rate)} (${conversion.latest.date} close)` : "";
    const estimated = model.estimated;
    return {
      sections: [
        { title: "P/E band", columns: [{ key: "label", header: "" }, { key: "value", header: "Value" }], rows: [
          { label: "Trailing P/E", value: withEstimateMark(multiple(current?.pe), estimated.current) },
          { label: "Percentile of own history", value: current?.percentile == null ? MISSING_VALUE : `${current.percentile.toFixed(0)}` },
          { label: "Ranked over", value: model.sample ? `${model.sample.weeks} weeks since ${model.sample.start.toISOString().slice(0, 10)}` : MISSING_VALUE },
          { label: "P/E low, median, high", value: model.range
            ? withEstimateMark(`${multiple(model.range.min)}, ${multiple(model.range.median)}, ${multiple(model.range.max)}`, estimated.range) : MISSING_VALUE },
          { label: "Price", value: `${amount(current?.price)} ${model.currency ?? ""}`.trim() + priced },
          { label: "Trailing EPS", value: current?.step
            ? `${withEstimateMark(amount(current.eps), estimated.current)}${conversion ? ` ${model.currency}` : ""} (${current.step.basis === "annual" ? "FY" : "TTM"} ${current.step.periodEnd})${reported}` : MISSING_VALUE },
        ] },
        { title: "Price at each multiple", columns: [{ key: "multiple", header: "Multiple", format: multiple }, { key: "price", header: "Price", ...marked(amount) }],
          rows: model.multiples.map((value) => ({ multiple: value, price: current?.eps != null && current.eps > 0 ? value * current.eps : null,
            ...(estimated.current ? { estimated: true } : {}) })) },
        { title: "Trailing EPS", columns: [{ key: "periodEnd", header: "Period end" }, { key: "basis", header: "Basis" },
          { key: "knownAt", header: "Known" }, { key: "eps", header: showFx ? "EPS reported" : "EPS", ...marked(amount) },
          ...(showFx ? [{ key: "currency", header: "Currency" }, { key: "fx", header: "FX close" }] : []),
          { key: "yoy", header: "YoY", format: percent }, { key: "price", header: "Price", format: amount }, { key: "pe", header: "P/E", ...marked(multiple) }],
        rows: model.rows.map((row) => ({ periodEnd: row.periodEnd, basis: row.basis === "annual" ? "FY" : "TTM",
          knownAt: row.dated ? row.knownAt.toISOString().slice(0, 10) : "period end", eps: row.eps,
          ...(showFx ? { currency: row.currency, fx: row.fx && row.currency ? `${pairQuote(row.currency, row.fx.rate)} (${row.fx.date})` : MISSING_VALUE } : {}),
          yoy: row.yoy, price: row.price, pe: row.pe, ...(row.estimated ? { estimated: true } : {}) })) },
      ],
      ...stamp ? { freshness: { ...DAILY_CLOSES, basis: `${stamp.close ? "daily" : "past"} closes and reported EPS`, note: valuationPriceFooter(stamp) } } : {},
      ...tradingBasis || estimated.any ? { notes: [tradingBasis, estimated.any ? ESTIMATED_PER_SHARE_NOTE : null].filter((note): note is string => !!note) } : {},
      complete: !inputs.stale && !inputs.error && !inputs.historyError && !model.error,
      ...(current?.pe == null && model.rows.length === 0 && (inputs.error || model.error) ? { failed: true } : {}),
      unavailableSymbols: current?.pe != null ? [] : [instrument.symbol],
      errors: [inputs.error, inputs.historyError, model.error, model.notice].filter((value): value is string => !!value),
      metadata: { currency: model.currency, lookbackYears,
        epsConversion: conversion ? { from: conversion.currency, to: model.currency, rate: conversion.latest.rate, closeDate: conversion.latest.date,
          basis: "daily FX close on or before the EPS period end" } : null,
        estimatedEps: estimated,
        sampleStart: model.sample?.start.toISOString().slice(0, 10) ?? null, sampleWeeks: model.sample?.weeks ?? 0, multiples: model.multiples, undatedEpsPeriods: model.undated, unavailableTtmSums: model.unavailable,
        stale: inputs.stale, fetchedAt: inputs.fetchedAt, methodology: "docs/research-data.md#pe-band" },
    };
  },
};
