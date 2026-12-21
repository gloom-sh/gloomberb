import { getCompletedRegularSessionDisplay } from "../../../../market-data/market/status";
import { regularSessionValuationTime } from "../../../../market-data/quotes/regular-session-valuation";
import type { HeadlessPaneDefinition } from "../../../../types/plugin";
import { MISSING_VALUE, chineseFinancialLocale, formatCompactCurrency, formatLevelPercentTo } from "../../../../utils/format";
import { getLanguage } from "../../../../i18n";
import { resolveHeadlessInstrument } from "../../shared/headless-market-data";
import { loadReverseDcfInputs, reverseDcfSources } from "./client";
import { describeFcfMargin, DISCOUNT_RATES, missingInputsNote, parseDiscountRatePercent, pastGrowthBasis, projectReverseDcf, TERMINAL_GROWTH, TERMINAL_GROWTHS, ttmBaseNote,
  type ImpliedGrowth, type MissingInput } from "./model";

const percent = (value: unknown) => typeof value === "number" ? formatLevelPercentTo(value, 1) : MISSING_VALUE;
/** An assumption as it is set: 9%, 2.5%. */
const rate = (value: number) => `${Number((value * 100).toFixed(2))}%`;
const implied = (value: ImpliedGrowth | null) => !value ? null : value.kind === "rate" ? value.value : value.kind;
/** What a row says of an input the data does not give: "needs total debt on the Jun 30, 2026 balance sheet". */
const needs = (missing: MissingInput[], input: MissingInput["input"]) => {
  const found = missing.find((item) => item.input === input);
  return found ? `needs ${found.needs}` : null;
};

export const reverseDcfHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle", argument: { kind: "ticker", description: "Ticker" },
  freshness: { status: "not-a-feed", basis: "price and reported cash flows" },
  describe: (args) => `RDCF ${args.symbols[0] ?? ""}`,
  discovery: { screenshotReadiness: "live-dom", limitations: ["Trailing twelve-month free cash flow against the reported enterprise value."] },
  options: [
    { key: "discountRate", type: "string", placeholder: "percent", defaultValue: 9, example: "--discount-rate 8.5",
      description: "Discount rate in percent, 7 to 12 in half steps (8.5 or 8,5)", normalize: (value) => parseDiscountRatePercent(value) },
    { key: "margin", type: "integer", minimum: 5, maximum: 60,
      description: "Free cash flow margin in percent behind the implied year-10 revenue; the company's own trailing margin when left out" },
  ],
  async load(args, ctx) {
    const instrument = await resolveHeadlessInstrument(ctx, args.symbols[0]!);
    const inputs = await loadReverseDcfInputs({ instrument, signal: ctx.signal }, ctx.marketData, reverseDcfSources(ctx.apiClient));
    ctx.signal.throwIfAborted();
    const discountRate = (Number(args.options.discountRate) || 9) / 100;
    const chosenMargin = Number(args.options.margin);
    const project = (locale: string) => projectReverseDcf(inputs.financials, { locale, symbol: instrument.symbol, discountRate,
      fcfMargin: chosenMargin > 0 ? chosenMargin / 100 : undefined, exchangeResults: inputs.exchangeResults });
    const model = project("en");
    const { fcfMargin, fcfMarginBasis } = model;
    const growth = implied(model.implied);
    const currency = model.currency ?? undefined;
    const quote = inputs.financials?.quote;
    // The enterprise value is measured at the regular session price, so the report is dated by it: after the close, the close.
    // Without an EV nothing is valued at the price, so the report is dated by its price only when it shows one.
    const valuedAt = model.enterpriseValue != null ? regularSessionValuationTime(quote) : null;
    // A missing input names itself and the statement that would show it: a limit of the data, not an error.
    const reportNotes = (source: typeof model, locale: string) => [
      missingInputsNote(source.missing, args.symbols[0]!), source.enterpriseValueNote, source.freeCashFlowBasis?.note, ttmBaseNote(source, locale),
    ].filter((note): note is string => !!note);
    const notes = reportNotes(model, "en");
    const locale = getLanguage();
    const localized = chineseFinancialLocale(locale) !== null;
    // Only the two input notes contain figures formatted while building the model.
    const textNotes = localized && notes.length
      ? reportNotes(model.enterpriseValueNote || model.freeCashFlowBasis ? project(locale) : model, locale)
      : undefined;
    const summary = (locale: string) => {
      const evText = model.enterpriseValue == null ? needs(model.missing, "enterpriseValue") ?? MISSING_VALUE
        : `${formatCompactCurrency(model.enterpriseValue, currency, { locale })}${model.enterpriseValueSheet ? ` from the ${model.enterpriseValueSheet} balance sheet`
          : model.enterpriseValueNote ? " (computed)" : ""}`;
      return [
        { label: "Implied FCF growth, 10 years", value: growth == null ? model.missing.length ? "not computed" : MISSING_VALUE
          : `${typeof growth === "number" ? percent(growth) : growth} at ${rate(discountRate)} discount, ${rate(TERMINAL_GROWTH)} terminal` },
        { label: "Implied revenue, year 10", value: model.impliedRevenue == null ? MISSING_VALUE
          : `${formatCompactCurrency(model.impliedRevenue, currency, { locale })} at ${describeFcfMargin(fcfMargin, fcfMarginBasis)}` },
        { label: "Past FCF growth", value: model.pastGrowth ? `${percent(model.pastGrowth.rate)} ${pastGrowthBasis(model.pastGrowth)}` : MISSING_VALUE },
        { label: "FCF yield", value: percent(model.fcfYield) },
        { label: "Enterprise value", value: evText },
        // A trailing figure built from the year and the half, or a half-yearly reporter's latest year, by its period.
        { label: `Free cash flow, ${model.freeCashFlowBasis?.label ?? "TTM"}`, value: model.freeCashFlow == null ? needs(model.missing, "freeCashFlow") ?? MISSING_VALUE
          : formatCompactCurrency(model.freeCashFlow, currency, { locale }) },
      ];
    };
    return {
      sections: [
        { title: "Reverse DCF", columns: [{ key: "label", header: "" }, { key: "value", header: "Value" }],
          rows: summary("en"), ...(localized ? { textRows: summary(locale) } : {}) },
        // Nothing to vary without the inputs: the rows above say which are missing.
        ...model.missing.length ? [] : [{ title: "Implied growth by discount rate and terminal growth", columns: [{ key: "discountRate", header: "Discount", format: percent },
          ...TERMINAL_GROWTHS.map((terminal, index) => ({ key: `t${index}`, header: `Terminal ${percent(terminal)}`, format: percent }))],
        rows: model.sensitivity.map((row) => ({ discountRate: row.discountRate,
          ...Object.fromEntries(row.implied.map((value, index) => [`t${index}`, implied(value)])) })) }],
      ],
      complete: !inputs.stale && !inputs.error && !model.error && model.missing.length === 0,
      ...(!model.implied && (inputs.error || model.error) ? { failed: true } : {}),
      freshness: {
        asOf: valuedAt ? (valuedAt.dateOnly ? new Date(valuedAt.time).toISOString().slice(0, 10) : valuedAt.time) : null,
        ...(!valuedAt ? { basis: "reported cash flows" } : getCompletedRegularSessionDisplay(quote) ? { basis: "regular close and reported cash flows" } : {}),
        ...(inputs.stale ? { status: "stale" as const } : {}),
      },
      unavailableSymbols: model.implied ? [] : [instrument.symbol],
      errors: [inputs.error, model.error].filter((value): value is string => !!value),
      ...(notes.length ? { notes } : {}),
      ...(textNotes ? { textNotes } : {}),
      metadata: { currency: model.currency, discountRate, terminalGrowth: TERMINAL_GROWTH, discountRates: DISCOUNT_RATES, fcfMargin,
        fcfMarginSource: fcfMarginBasis.source, companyFcfMargin: fcfMarginBasis.company, fcfMarginGap: fcfMarginBasis.gap,
        impliedRevenue: model.impliedRevenue, enterpriseValueSheet: model.enterpriseValueSheet,
        missingInputs: model.missing, stale: inputs.stale, fetchedAt: inputs.fetchedAt, methodology: "docs/research-data.md#reverse-dcf" },
    };
  },
};
