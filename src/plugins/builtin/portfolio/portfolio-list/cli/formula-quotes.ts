import { loadFuturesPriceUnit } from "../../../../../market-data/futures-contract";
import { quoteHeadlineTime } from "../../../../../market-data/market/status";
import { formulaName } from "../../../../../portfolio/formula-rows/add";
import { formulaChangeText, formulaCurrency, formulaValueText } from "../../../../../portfolio/formula-rows/cells";
import { formulaLegData, formulaLegRecords } from "../../../../../portfolio/formula-rows/legs";
import { legKey } from "../../../../../portfolio/formula-rows/spec";
import { formulaRowValue, legsNeedingCloses, type FormulaRowValue } from "../../../../../portfolio/formula-rows/value";
import { watchlistFormulas } from "../../../../../portfolio/watchlist-formulas";
import { orderWatchlistItems } from "../../../../../portfolio/watchlist-order";
import type { DataProvider } from "../../../../../types/data-provider";
import type { PricePoint } from "../../../../../types/financials";
import type { TickerRecord, Watchlist, WatchlistFormula } from "../../../../../types/ticker";
import { settleWithin } from "../../../../../utils/async-deadline";
import { formatPercentRaw } from "../../../../../utils/format";
import { logFailure } from "../../../../../utils/log-failure";
import { isFuturesTicker } from "../../../../../portfolio/futures-positions";
import { quoteFreshnessFields } from "../../../shared/report-freshness";
import { lastTradeDate } from "../../../../../tickers/listing-fate";
import { changeBasisText, extendedQuoteFields, extendedTimeField, type CollectionQuote } from "./collection-quotes";

/** A list's formula rows and the record each of their listings is quoted by. */
export interface FormulaLegs {
  formulas: Record<string, WatchlistFormula>;
  records: Map<string, TickerRecord>;
  /** The records that are no row of the list, to quote beside its own. */
  extra: TickerRecord[];
}

export function listFormulaLegs(watchlist: Watchlist | undefined, saved: readonly TickerRecord[], rows: readonly TickerRecord[]): FormulaLegs {
  const formulas = watchlistFormulas(watchlist);
  const records = formulaLegRecords(Object.values(formulas), new Map(saved.map((ticker) => [ticker.metadata.ticker, ticker])));
  const listed = new Set(rows.map((ticker) => ticker.metadata.ticker));
  return { formulas, records, extra: [...new Map([...records.values()].map((ticker) => [ticker.metadata.ticker, ticker])).values()].filter((ticker) => !listed.has(ticker.metadata.ticker)) };
}

/** A list's rows, its tickers' and its formulas' (no ticker), as PF shows them unsorted: in the user's own order, else by key. */
export function listedWatchlistRows(watchlist: Watchlist | undefined, tickers: readonly TickerRecord[]): Array<{ key: string; ticker: TickerRecord | null }> {
  const rows: Array<{ key: string; ticker: TickerRecord | null }> = tickers.map((ticker) => ({ key: ticker.metadata.ticker, ticker }));
  const formulas = Object.keys(watchlistFormulas(watchlist));
  if (formulas.length > 0) {
    rows.push(...formulas.map((key) => ({ key, ticker: null })));
    rows.sort((left, right) => left.key.localeCompare(right.key));
  }
  return orderWatchlistItems(watchlist, rows, ({ key }) => key);
}

export interface ValuedFormula {
  key: string;
  formula: WatchlistFormula;
  value: FormulaRowValue;
}

const PRICE_UNIT_WAIT_MS = 1_500;

/** The list's formula rows at the quotes its listings gave; the daily closes are read only for listings of different sessions. */
export async function valueFormulas(
  { formulas, records }: FormulaLegs,
  quotes: ReadonlyMap<string, CollectionQuote>,
  dataProvider: Pick<DataProvider, "getPriceHistory">,
): Promise<ValuedFormula[]> {
  const priceUnits = new Map(await Promise.all([...records].filter(([, ticker]) => isFuturesTicker(ticker)).map(async ([key, ticker]) => (
    [key, await settleWithin(loadFuturesPriceUnit(ticker.metadata.ticker), PRICE_UNIT_WAIT_MS)] as const))));
  const histories = new Map<string, Promise<PricePoint[]>>();
  const history = (ticker: TickerRecord) => {
    const { ticker: symbol, exchange } = ticker.metadata;
    const read = histories.get(symbol) ?? dataProvider.getPriceHistory(symbol, exchange, "1M")
      .catch(logFailure("portfolio-list.cli.formula-quotes", "Load a formula listing's closes failed", [] as PricePoint[]));
    histories.set(symbol, read);
    return read;
  };
  const legData = (formula: WatchlistFormula, closes?: ReadonlyMap<string, PricePoint[]>) => formulaLegData(formula.legs, records, {
    get: (symbol) => ({ quote: quotes.get(symbol), priceHistory: [], annualStatements: [], quarterlyStatements: [] }),
  }, priceUnits, closes);
  return Promise.all(Object.entries(formulas).map(async ([key, formula]) => {
    const tickers = legsNeedingCloses(legData(formula)).flatMap((index) => records.get(legKey(formula.legs[index]!)) ?? []);
    const closes = new Map(await Promise.all(tickers.map(async (ticker) => [ticker.metadata.ticker, await history(ticker)] as const)));
    return { key, formula, value: formulaRowValue(formula, legData(formula, closes)) };
  }));
}

/** The Chg cell of a formula's row: its percent, or the move itself where the previous value was zero or below. */
export function formulaChangeCell(value: FormulaRowValue): string {
  return value.changePercent != null ? formatPercentRaw(value.changePercent) : formulaChangeText(value);
}

export { formulaValueText };

/** The `--json` and `--csv` row of a formula, in a listing's fields: `listing` is its key, with each venue, and what says nothing of it is null. */
export function formulaExportRow({ key, formula, value }: ValuedFormula) {
  return {
    symbol: formula.expression,
    listing: key,
    name: formulaName(formula),
    exchange: null,
    kind: formulaName(formula).toLowerCase(),
    currency: formulaCurrency(value),
    price: value.value,
    change: value.change,
    changePercent: value.changePercent,
    changeBasis: value.change == null ? null : changeBasisText(value.dated ?? undefined),
    // A listing's own columns, null here, in their places.
    ...extendedQuoteFields(null),
    volume: null,
    marketCap: null,
    marketCapCurrency: null,
    quoteAsOf: value.asOf ?? (value.dated ? quoteHeadlineTime(value.dated) : null),
    stale: quoteFreshnessFields(value.dated).stale === true,
    lastTradeDate: value.dated ? lastTradeDate(value.dated) : null,
    ...value.note ? { note: value.note } : {},
    ...extendedTimeField(null, undefined),
  };
}
