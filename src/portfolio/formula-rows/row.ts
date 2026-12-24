import type { PricePoint, TickerFinancials } from "../../types/financials";
import type { TickerRecord, WatchlistFormula } from "../../types/ticker";
import type { FormulaRowValue } from "./value";

/** A formula row as a list shows it. */
export interface FormulaRow {
  key: string;
  formula: WatchlistFormula;
  value: FormulaRowValue;
  /** What its sparkline draws. */
  history: PricePoint[];
}

/** Before a formula's key in the key its row has in a ticker table: no listing has one, so none is ever asked for. */
const FORMULA_ROW_PREFIX = "\u0000formula:";

/** What the cursor reads on a formula's row. */
export const formulaRowKey = (key: string): string => `${FORMULA_ROW_PREFIX}${key}`;

/** The stored key of the formula whose row this is, or null for any other row. */
export function formulaKeyOfRow(rowKey: string | null | undefined): string | null {
  return rowKey?.startsWith(FORMULA_ROW_PREFIX) ? rowKey.slice(FORMULA_ROW_PREFIX.length) : null;
}

/** The record a formula's row stands in a ticker table's items as. It is never saved, quoted, or handed to a plugin. */
export function formulaRowRecord(key: string, formula: WatchlistFormula): TickerRecord {
  return { metadata: {
    ticker: formulaRowKey(key), exchange: "", currency: "", name: formula.expression, portfolios: [], watchlists: [], positions: [], broker_contracts: [], custom: {}, tags: [],
  } };
}

/** What a list stores a row under, and what its groups name it by: a listing's symbol, or a formula's key. */
export const listedRowSymbol = ({ metadata }: TickerRecord): string => formulaKeyOfRow(metadata.ticker) ?? metadata.ticker;

/** What a row is called in a menu or a message: a listing's symbol, or a formula as written. */
export const listedRowLabel = ({ metadata }: TickerRecord): string => (formulaKeyOfRow(metadata.ticker) == null ? metadata.ticker : metadata.name);

const rowOfFinancials = new WeakMap<TickerFinancials, FormulaRow>();

/** What a ticker table reads a formula's row by, in the place of a listing's financials: its sparkline, and the row itself. */
export function formulaRowFinancials(row: FormulaRow): TickerFinancials {
  const financials: TickerFinancials = { annualStatements: [], quarterlyStatements: [], priceHistory: row.history };
  rowOfFinancials.set(financials, row);
  return financials;
}

/** The formula's row these financials stand for, or null for a listing's. */
export const formulaRowOf = (financials: TickerFinancials | null | undefined): FormulaRow | null => (financials ? rowOfFinancials.get(financials) ?? null : null);
