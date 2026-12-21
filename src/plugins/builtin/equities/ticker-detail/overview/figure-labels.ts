import { formatTemplate, t, tc, tf } from "../../../../../i18n";
import type { TickerInstrumentKind } from "../../../../../types/instrument";
import { displayWidth } from "../../../../../utils/format";
import type { StatField } from "./types";

/** The words a figure's short label stands for, shown where the column has room for them. */
const LABELS: Record<string, string> = {
  "Market Cap": "Market cap", "Income to Common Shareholders": "Common net income", "Net Income": "Net income",
  FCF: "Free cash flow", "Op Margin": "Operating margin", "Profit Marg": "Net margin",
  "Shares Out": "Shares outstanding", "Inst Own": "Institutions", "Insider Own": "Insiders", "Short Float": "Short % of float",
  "Fwd Div Yld": "Fwd div yield", "TTM Div Yld": "TTM div yield", "Div Yield": "Div yield",
};

/** Counts that are a fund's units, all of them or those that trade, rather than a company's shares. */
const FUND_UNITS = new Set(["Shares Out", "Shares outstanding", "Shares out", "Float"]);

/**
 * Overview wording that other panes word otherwise: a figure group's Valuation, a signal's Evidence. Languages
 * without the overview's own words read their plain dictionary.
 */
export function overviewText(text: string): string {
  return tc("overview:", text);
}

/**
 * A figure's label in the app's language, for a listing of `kind`: a fund's units are not a company's shares,
 * and a forward P/E keeps its fiscal year (`Fwd P/E FY27`) after its translated words.
 */
export function figureLabel(label: string, kind: TickerInstrumentKind): string {
  const year = /^Fwd P\/E (.+)$/.exec(label)?.[1];
  if (year) return tf("Fwd P/E {year}", { year });
  return kind === "fund" && FUND_UNITS.has(label) ? tc("overview fund:", label) : overviewText(label);
}

/**
 * A whole shorter form of a figure's label for a cell too narrow for it, where the language words one: Chinese
 * reads a forward P/E's year in the twelve cells English's `Fwd P/E FY27` takes. Elsewhere none, and the cell cuts it.
 */
export function figureShortLabel(label: string): string | undefined {
  const year = /^Fwd P\/E (.+)$/.exec(label)?.[1];
  const key = "Fwd P/E {year}, short";
  const short = year ? t(key) : key;
  return short === key ? undefined : formatTemplate(short, { year: year! });
}

/**
 * The label a figure shows in a column `width` wide: its words where they fit beside the value, else its short
 * label. Presentation only: the value's ×, the period the heading already states left out, nothing else.
 */
export function presentedFigure(field: StatField, width: number, kind: TickerInstrumentKind, date?: string): StatField {
  const { label, value, detail } = field;
  // Only fold a period repeated verbatim in the heading. A filed FCF may end on another day.
  const sameDate = date && Array.isArray(detail) && detail[0] === date.replace(" · ", " to ");
  const full = LABELS[label] ?? label;
  const note = typeof detail === "string" ? detail : detail?.[0];
  const fits = displayWidth(figureLabel(full, kind)) + displayWidth(value) + 2 + (note && !sameDate ? displayWidth(note) + 1 : 0) <= width;
  const shown = label === "Shares Out" && !fits ? "Shares out" : fits ? full : label;
  return {
    ...field, label: shown,
    value: /^(Fwd )?P\/E/.test(label) && /^\d[\d,.]*$/.test(value) ? value + "×" : value,
    detail: sameDate ? undefined : detail,
  };
}
