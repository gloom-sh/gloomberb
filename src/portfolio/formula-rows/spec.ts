import { slashSpellsListing } from "../../plugins/builtin/app/alerts/command";
import { buildCustomChartPreset } from "../../plugins/builtin/equities/chart-composer/presets";
import { CHART_FIELD_IDS, chartSeriesLabel, formatSeriesExpression } from "../../plugins/builtin/equities/chart-composer/series-expression";
import type { ChartSpec, ChartStudySpec } from "../../time-series/types";
import type { WatchlistFormula, WatchlistFormulaLeg } from "../../types/ticker";
import { errorMessage } from "../../utils/errors";
import { isSpotCommodityOrCurrencyPair } from "../../utils/crypto-pair";
import { canonicalTickerKey, displayTickerKey, isUsListingExchange, parsePublicTickerKey } from "../../utils/exchanges";

/** Longer than any formula of a chart's eight series needs. */
const MAX_EXPRESSION_LENGTH = 240;

const listingKey = (symbol: string, exchange?: string) => displayTickerKey(canonicalTickerKey(symbol, exchange || undefined));

type FormulaKind = "ratio" | "spread" | "formula";

/** What was typed, read as the chart composer reads it: a formula whose every series is a listing's price. */
export interface TypedFormula {
  /** The expression with its case and spacing settled: `RSP/SPY`, `CL=F - BZ=F`. */
  expression: string;
  /** Its listings as typed, in the order of the chart's series: `RSP`, `SAN:EPA`. */
  legs: string[];
  /** One listing may be written so (`BAC/PL`, a preferred share): it is the formula only when no such listing is found. */
  listingFirst: boolean;
}

export type FormulaReading =
  | { kind: "formula"; formula: TypedFormula }
  /** Written as a formula, and why no watchlist row can be made of it. */
  | { kind: "refused"; message: string };

/** The one study a formula's chart draws from its series. */
function formulaStudy(spec: ChartSpec): (ChartStudySpec & { kind: FormulaKind }) | null {
  const [study, ...others] = spec.studies;
  return study && others.length === 0 && (study.kind === "ratio" || study.kind === "spread" || study.kind === "formula")
    ? study as ChartStudySpec & { kind: FormulaKind } : null;
}

const PRICE_FIELDS: ReadonlySet<string> = new Set([CHART_FIELD_IDS.price, CHART_FIELD_IDS.close]);

/** The series that is no listing's price, as the refusal names it; null when every one is. */
function unquotedSeries(spec: ChartSpec): string | null {
  const series = spec.series.find(({ source }) => source.kind !== "security" || !PRICE_FIELDS.has(source.fieldId));
  if (!series) return null;
  return series.source.kind === "security" ? chartSeriesLabel(series) : formatSeriesExpression(series);
}

/** Two things with an operator between them that no listing or company name has. */
const FORMULA_OPERATOR = /\S\s*[*×+]\s*\S/;
const TIGHT_SLASH = /^[^/\s]+\/[^/\s]+$/;
const SPACED_OPERATOR = /\S\s+[/-]\s+\S/;

const sameChart = (a: ChartSpec, b: ChartSpec) => JSON.stringify([a.series, a.studies]) === JSON.stringify([b.series, b.studies]);

/** The expression in capitals with even spacing, wherever that charts the same thing. */
function tidyExpression(typed: string, spec: ChartSpec, kind: FormulaKind): string {
  const spaced = typed.trim().toUpperCase().replace(/×/g, "*").replace(/\s+/g, " ");
  // `EUR / USD` is one listing over another, `EUR/USD` a currency pair: a ratio is closed up only where it stays one.
  const tidy = kind === "ratio" ? spaced.replace(/ \/ /, "/") : spaced.replace(/ ?([*()/]) ?/g, "$1").replace(/ ?\+ ?/g, " + ").replace(/ - ?/g, " - ").replace(/\)- ?/g, ") - ");
  for (const candidate of [tidy, spaced]) {
    try {
      if (sameChart(buildCustomChartPreset(candidate), spec)) return candidate;
    } catch {
      // Intentional ignore: a spelling the parser refuses is not used.
    }
  }
  return typed.trim();
}

/**
 * Text typed where a watchlist takes a symbol, when it is a formula: the chart composer's own parser reads it, so a row
 * takes what G takes. Null for anything one listing or a company's name may be (BTC-USD, BRK/B, EUR/USD, Coca-Cola).
 */
export function readFormula(text: string): FormulaReading | null {
  const typed = text.trim();
  if (!typed || typed.length > MAX_EXPRESSION_LENGTH || /[;,\n]/.test(typed)) return null;
  const tight = TIGHT_SLASH.test(typed);
  if (!tight && !FORMULA_OPERATOR.test(typed) && !SPACED_OPERATOR.test(typed)) return null;
  const pair = tight ? typed.split("/") as [string, string] : null;
  // N/A and P/E in a pasted sheet are words, not one-letter tickers over each other.
  if (pair?.every((side) => side.length === 1)) return null;
  const venued = !!pair && pair.some((side) => side.includes(":"));
  if (pair && !venued && (slashSpellsListing(typed) || isSpotCommodityOrCurrencyPair(typed.toUpperCase()))) return null;
  let spec: ChartSpec;
  try {
    spec = buildCustomChartPreset(typed);
  } catch (error) {
    // `Alphabet Inc - Class A` is no formula either: only what no name or symbol has (an operator, `SAN:EPA/`) makes the parser's error the answer.
    return FORMULA_OPERATOR.test(typed) || pair?.[0].includes(":") ? { kind: "refused", message: errorMessage(error) } : null;
  }
  const study = formulaStudy(spec);
  if (!study) return null;
  const other = unquotedSeries(spec);
  if (other) {
    return { kind: "refused", message: `${other} is not a listing's price, so a watchlist cannot quote it. Chart the formula with G instead.` };
  }
  return { kind: "formula", formula: {
    expression: tidyExpression(typed, spec, study.kind),
    legs: spec.series.flatMap(({ source }) => (source.kind === "security" ? [listingKey(source.instrument.symbol, source.instrument.exchange)] : [])),
    // Two letters after the slash may be a share's class, as exchanges print BAC/PL.
    listingFirst: !!pair && !venued && pair[1].length <= 2,
  } };
}

/** The chart of a formula row, each series on the listing the row was added on; null when this build cannot read it. */
export function formulaChartSpec(formula: WatchlistFormula): ChartSpec | null {
  let spec: ChartSpec;
  try {
    spec = buildCustomChartPreset(formula.expression);
  } catch {
    // Intentional ignore: a row a newer build saved with syntax this one lacks shows without a value.
    return null;
  }
  if (!formulaStudy(spec) || unquotedSeries(spec) || spec.series.length !== formula.legs.length) return null;
  return {
    ...spec,
    series: spec.series.map((series, index) => {
      const { symbol, exchange } = formula.legs[index]!;
      return series.source.kind === "security"
        ? { ...series, source: { ...series.source, instrument: { ...series.source.instrument, symbol, ...(exchange ? { exchange } : {}) } } }
        : series;
    }),
  };
}

/** A chart of one listing's price over or less another's, as the text a watchlist adds it by (`RSP/SPY`); null for any other chart. */
export function chartFormulaText(spec: ChartSpec): string | null {
  const study = formulaStudy(spec);
  const separator = study?.kind === "ratio" ? "/" : study?.kind === "spread" && study.parameters.multiplier === 1 ? " - " : null;
  if (!study || !separator || unquotedSeries(spec)) return null;
  const legs = study.inputSeriesIds.map((id) => {
    const source = spec.series.find((series) => series.id === id)?.source;
    if (source?.kind !== "security") return null;
    const { symbol, exchange } = source.instrument;
    return isUsListingExchange(exchange ?? "") ? symbol : listingKey(symbol, exchange);
  });
  const text = legs.join(separator);
  return legs.length === spec.series.length && legs.every(Boolean) && readFormula(text)?.kind === "formula" ? text : null;
}

/** What a formula's chart is: a ratio, a spread, or a longer formula. */
export function formulaKind(formula: WatchlistFormula): FormulaKind {
  const spec = formulaChartSpec(formula);
  return (spec && formulaStudy(spec)?.kind) ?? "formula";
}

/** A leg as every list names a listing, with its venue: `SPY:ARCA`, `SAN:EPA`. */
export const legKey = (leg: WatchlistFormulaLeg): string => listingKey(leg.symbol, leg.exchange);

/**
 * The key a formula is stored under, the same on every device it is added on: a ratio's or a spread's listings with their
 * venues (`RSP:ARCA/SPY:ARCA`), however it was spaced, and a longer formula's text with them after it.
 */
export function formulaKey(formula: WatchlistFormula): string {
  const kind = formulaKind(formula);
  const legs = formula.legs.map(legKey);
  return kind === "ratio" ? legs.join("/") : kind === "spread" ? legs.join(" - ") : `${formula.expression} [${legs.join(", ")}]`;
}

/** What a formula computes whatever its listings: its operators, multipliers and divisors. */
function formulaShape(expression: string): string | null {
  try {
    const study = formulaStudy(buildCustomChartPreset(expression));
    return study && JSON.stringify([study.kind, study.inputSeriesIds.length, study.parameters]);
  } catch {
    // Intentional ignore: a row this build cannot read is matched by its key alone.
    return null;
  }
}

/** The rows of a list a typed formula names: `RSP/SPY` whatever its venues, `RSP:ARCA/SPY` only on that one. */
export function matchingFormulas(rows: Readonly<Record<string, WatchlistFormula>>, typed: string): string[] {
  const text = typed.trim().toUpperCase();
  const exact = Object.keys(rows).filter((key) => key.toUpperCase() === text);
  if (exact.length > 0) return exact;
  const reading = readFormula(typed);
  if (reading?.kind !== "formula") return [];
  const { legs, expression } = reading.formula;
  const shape = formulaShape(expression);
  return Object.entries(rows).flatMap(([key, row]) => {
    const named = row.legs.length === legs.length && legs.every((leg, index) => {
      const stored = legKey(row.legs[index]!);
      return parsePublicTickerKey(leg).exchange ? leg === stored : leg === parsePublicTickerKey(stored).symbol;
    });
    return named && shape === formulaShape(row.expression) ? [key] : [];
  });
}
