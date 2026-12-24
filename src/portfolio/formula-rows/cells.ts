import { formatCompositeSeriesValue, unitCurrencyCode } from "../../components/chart/composite/format";
import { PRICE_SPARKLINE_COLUMN_ID } from "../../components/price-sparkline/view";
import { resolveSparklineHistory, sparklineValues } from "../../components/price-sparkline/model";
import { marketChangeColor, marketPriceColor, marketStateDot, quoteDotMarketState } from "../../market-data/market/status";
import { quoteExportIdentityCells, type BrokerNameOf } from "../../market-data/quotes/export-identity";
import { colors } from "../../theme/colors";
import type { ColumnConfig } from "../../types/config";
import type { TickerFinancials } from "../../types/financials";
import type { TickerRecord } from "../../types/ticker";
import { t } from "../../i18n";
import { formatPercentRaw, MISSING_VALUE } from "../../utils/format";
import { getColumnValue, getSortValue, type ColumnContext } from "../column-values";
import { formulaName } from "./add";
import type { FormulaRow } from "./row";
import type { FormulaRowValue } from "./value";

/** The unit the studies give a value whose inputs count they do not know what (an ADR over an ordinary share). */
const UNKNOWN_UNIT = "unknown";

/** The digits of a value as the chart prints it, without the unit beside them: a list's LAST names none. */
function digits(value: number, text: string): string {
  const figure = text.match(/\d[\d.,]*/)?.[0] ?? text;
  return value < 0 && /[1-9]/.test(figure) ? `-${figure}` : figure;
}

/** The value as a list's LAST prints it, without its unit: `0.2942`, `-518.38`. */
export function formulaDigits(value: FormulaRowValue): string {
  return value.value == null ? MISSING_VALUE : digits(value.value, formulaValueText(value));
}

/** The value as the formula's chart prints it, unit included: `0.2942x`, `-$518.38`; a unit the chart does not know is left out. */
export function formulaValueText({ value, series }: FormulaRowValue): string {
  if (value == null || !series) return MISSING_VALUE;
  const text = formatCompositeSeriesValue(value, series, value);
  return series.unit === UNKNOWN_UNIT ? text.replace(` ${UNKNOWN_UNIT}`, "") : text;
}

/** The move to the value's own decimals, signed: `+4.20` beside `518.38`, `-0.0002` beside `0.2942`. */
export function formulaChangeText({ value, change, series }: FormulaRowValue): string {
  if (value == null || change == null || !series) return MISSING_VALUE;
  const decimals = digits(value, formatCompositeSeriesValue(value, series, value)).split(".")[1]?.length ?? 0;
  const text = Math.abs(change).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return /[1-9]/.test(text) ? `${change > 0 ? "+" : "-"}${text}` : text;
}

/** The currency the value is in; null for a ratio, or a unit that is no one currency (JPY/USD). */
export function formulaCurrency({ series }: FormulaRowValue): string | null {
  return series?.unitGroup.startsWith("price:") ? unitCurrencyCode(series.unit) : null;
}

type FormulaCell = { text: string; color?: string; value?: number | string | null };

/** The stale and closed marks a listing's own age and time cells carry, for the leg the row is dated by. */
const DATED_COLUMNS: ReadonlySet<string> = new Set(["latency", "as_of"]);

const datedFinancials = ({ dated }: FormulaRowValue) => (dated ? { quote: dated, priceHistory: [] } as unknown as TickerFinancials : undefined);

/** One cell of a formula's row. A column that says nothing of a formula (its market cap, its earnings) is blank. */
export function formulaCell(column: ColumnConfig, record: TickerRecord, { key, formula, value }: FormulaRow, ctx: ColumnContext): FormulaCell {
  const state = value.dated?.marketState;
  switch (column.id) {
    case "ticker":
      return { text: `${marketStateDot(quoteDotMarketState(value.dated, ctx.now))} ${formula.expression}`, value: key };
    case "name":
      return { text: t(formulaName(formula)), value: formulaName(formula) };
    case "currency":
      return { text: formulaCurrency(value) ?? "" };
    case "price":
      if (value.value == null) return { text: MISSING_VALUE };
      return {
        text: formulaDigits(value), value: value.value,
        // A price whose listings do not trade together is not live, whichever of them does.
        color: value.apart ? colors.textDim : marketPriceColor(value.change ?? undefined, state),
      };
    case "change":
      return value.change == null ? { text: value.value == null ? MISSING_VALUE : "" }
        : { text: formulaChangeText(value), value: value.change, color: value.apart ? colors.textDim : marketChangeColor(value.change, state) };
    case "change_pct":
      return value.changePercent == null ? { text: value.value == null ? MISSING_VALUE : "" }
        : {
          text: formatPercentRaw(value.changePercent), value: Math.round(value.changePercent * 100) / 100,
          color: value.apart ? colors.textDim : marketChangeColor(value.changePercent, state),
        };
    default:
      return DATED_COLUMNS.has(column.id) && value.dated ? getColumnValue(column, record, datedFinancials(value), ctx) : { text: "" };
  }
}

/** What a formula's row sorts by; null, which sorts last, in a column it has nothing in. */
export function formulaSortValue(column: ColumnConfig, record: TickerRecord, { formula, value, history }: FormulaRow, ctx: ColumnContext): number | string | null {
  switch (column.id) {
    case "ticker": return formula.expression;
    case "name": return t(formulaName(formula));
    case "currency": return formulaCurrency(value);
    case "price": return value.value;
    case "change": return value.change;
    case "change_pct": return value.changePercent;
    case PRICE_SPARKLINE_COLUMN_ID: {
      const values = sparklineValues(resolveSparklineHistory(history));
      const first = values[0];
      return first ? ((values.at(-1)! - first) / Math.abs(first)) * 100 : null;
    }
    default: return DATED_COLUMNS.has(column.id) && value.dated ? getSortValue(column, record, datedFinancials(value), ctx) : null;
  }
}

/** A formula row's cells under `QUOTE_EXPORT_IDENTITY_HEADERS`: the key for its listing, the chart's unit, and dated by the leg the row is dated by. */
export function formulaExportIdentityCells({ key, value }: FormulaRow, brokerName?: BrokerNameOf): string[] {
  const asOf = value.asOf == null ? null : new Date(value.asOf).toISOString();
  const [session = "", feed = "", noQuote = "", listing = "", , interval = "", source = "", dated = ""] = quoteExportIdentityCells(key, value.dated, Date.now(), brokerName, asOf);
  const unit = value.series?.unit === UNKNOWN_UNIT ? "" : value.series?.unit ?? "";
  return [session, feed, value.value == null ? value.note ?? noQuote : "", listing, unit, interval, source, dated];
}
