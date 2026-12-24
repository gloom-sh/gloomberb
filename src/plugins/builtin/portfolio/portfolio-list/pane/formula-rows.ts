import { useEffect, useMemo, useRef, useState } from "react";
import { getSharedMarketDataCoordinator } from "../../../../../market-data/coordinator";
import { loadFuturesPriceUnit } from "../../../../../market-data/futures-contract";
import { useChartQueries } from "../../../../../market-data/hooks";
import { instrumentFromTicker, type ChartRequest } from "../../../../../market-data/request-types";
import { buildChartKey, buildSnapshotKey, resolveEntryData } from "../../../../../market-data/selectors";
import { formulaLegData, formulaLegRecords } from "../../../../../portfolio/formula-rows/legs";
import { formulaRowFinancials, formulaRowKey, formulaRowOf, formulaRowRecord, listedRowSymbol, type FormulaRow } from "../../../../../portfolio/formula-rows/row";
import { formulaChartSpec, legKey } from "../../../../../portfolio/formula-rows/spec";
import { formulaHistory, formulaRowValue, legsNeedingCloses } from "../../../../../portfolio/formula-rows/value";
import { isFuturesTicker } from "../../../../../portfolio/futures-positions";
import { watchlistFormulas } from "../../../../../portfolio/watchlist-formulas";
import { orderWatchlistItems } from "../../../../../portfolio/watchlist-order";
import type { ChartSpec } from "../../../../../time-series/types";
import type { PricePoint, TickerFinancials } from "../../../../../types/financials";
import type { TickerRecord, Watchlist, WatchlistFormula } from "../../../../../types/ticker";
import { logFailure } from "../../../../../utils/log-failure";
import type { VisibleWarmupRequirements } from "./data";

/** A formula row of the open list. */
export interface ListedFormula {
  key: string;
  formula: WatchlistFormula;
  /** The chart it opens, each series on the listing the row was added on; null when this build cannot read it. */
  spec: ChartSpec | null;
}

export interface FormulaRecords {
  /** The formulas by the key of their row in the table. */
  formulas: ReadonlyMap<string, ListedFormula>;
  /** The list's tickers and its formulas, in the order an unsorted list has. */
  rows: TickerRecord[];
  /** The record each leg is quoted by. */
  legs: ReadonlyMap<string, TickerRecord>;
  /** What the list quotes: its tickers, and the legs that are no row of it. */
  quoted: TickerRecord[];
}

/** The open watchlist's formulas beside its tickers; a list without any is its tickers as they came. */
export function useFormulaRecords(
  watchlist: Watchlist | null,
  saved: ReadonlyMap<string, TickerRecord>,
  tickers: TickerRecord[],
): FormulaRecords {
  const formulas = useMemo(() => new Map(Object.entries(watchlistFormulas(watchlist)).map(([key, formula]): [string, ListedFormula] => (
    [formulaRowKey(key), { key, formula, spec: formulaChartSpec(formula) }]
  ))), [watchlist]);
  // The rows keep their records while the list does: a new record redraws its row.
  const formulaRecords = useMemo(() => [...formulas.values()].map(({ key, formula }) => formulaRowRecord(key, formula)), [formulas]);
  return useMemo(() => {
    if (formulas.size === 0) return { formulas, rows: tickers, legs: new Map(), quoted: tickers };
    const legs = formulaLegRecords([...formulas.values()].map(({ formula }) => formula), saved);
    const quoted = new Map(tickers.map((ticker) => [ticker.metadata.ticker, ticker]));
    for (const ticker of legs.values()) if (!quoted.has(ticker.metadata.ticker)) quoted.set(ticker.metadata.ticker, ticker);
    return {
      formulas,
      legs,
      rows: orderWatchlistItems(
        watchlist, [...tickers, ...formulaRecords].sort((left, right) => listedRowSymbol(left).localeCompare(listedRowSymbol(right))), listedRowSymbol,
      ),
      quoted: [...quoted.values()],
    };
  }, [formulaRecords, formulas, saved, tickers, watchlist]);
}

/** What each futures leg's price counts (`USD / barrel`), as the chart asks for it, by the leg. */
function useLegPriceUnits(legs: ReadonlyMap<string, TickerRecord>): ReadonlyMap<string, string | null> {
  const [units, setUnits] = useState<ReadonlyMap<string, string | null>>(() => new Map());
  const futures = [...legs].flatMap(([key, ticker]) => (isFuturesTicker(ticker) ? [`${key}\t${ticker.metadata.ticker}`] : [])).join("\n");
  useEffect(() => {
    if (!futures) return;
    let active = true;
    Promise.all(futures.split("\n").map(async (line) => {
      const [key = "", symbol = ""] = line.split("\t");
      return [key, await loadFuturesPriceUnit(symbol)] as const;
    })).then((loaded) => {
      if (active) setUnits(new Map(loaded));
    }).catch(logFailure("portfolio-list.formula-rows", "Load a formula leg's price unit failed"));
    return () => { active = false; };
  }, [futures]);
  return units;
}

interface ValuedRow {
  inputs: readonly unknown[];
  financials: TickerFinancials;
}

const NO_UNITS: ReadonlyMap<string, string | null> = new Map();

const sameInputs = (left: readonly unknown[], right: readonly unknown[]) => left.length === right.length && left.every((input, index) => input === right[index]);

export interface FormulaRows {
  /** The rows' financials: a listing's as they were, and for a formula what the table reads its row by. */
  financialsMap: Map<string, TickerFinancials>;
  values: ReadonlyMap<string, FormulaRow>;
}

const NO_CLOSES: ReadonlyMap<string, readonly PricePoint[]> = new Map();

/** The daily bars of the legs whose formula is valued at an earlier session than their quote's, by the record's symbol. */
function useNeededCloses({ formulas, legs }: FormulaRecords, financialsMap: Map<string, TickerFinancials>): ReadonlyMap<string, readonly PricePoint[]> {
  const needed = useMemo(() => {
    const symbols = new Set<string>();
    for (const { formula } of formulas.values()) {
      for (const index of legsNeedingCloses(formulaLegData(formula.legs, legs, financialsMap, NO_UNITS))) {
        const ticker = legs.get(legKey(formula.legs[index]!));
        if (ticker) symbols.add(ticker.metadata.ticker);
      }
    }
    return [...symbols].sort().join("\n");
  }, [financialsMap, formulas, legs]);
  const requests = useMemo(() => {
    const symbols = new Set(needed.split("\n"));
    const records = new Map([...legs.values()].map((ticker) => [ticker.metadata.ticker, ticker]));
    return [...records].flatMap(([symbol, ticker]) => {
      const instrument = symbols.has(symbol) ? instrumentFromTicker(ticker, symbol) : null;
      return instrument ? [{ symbol, request: { instrument, bufferRange: "1M", granularity: "resolution", resolution: "1d" } satisfies ChartRequest }] : [];
    });
  }, [legs, needed]);
  const entries = useChartQueries(useMemo(() => requests.map(({ request }) => request), [requests]));
  return useMemo(() => (requests.length === 0 ? NO_CLOSES : new Map(requests.map(({ symbol, request }) => (
    [symbol, resolveEntryData(entries.get(buildChartKey(request))) ?? []] as const)))), [entries, requests]);
}

/** Each formula worked out from what its legs already have; a row is new only when one of its legs is. */
export function useFormulaRows(
  records: FormulaRecords,
  financialsMap: Map<string, TickerFinancials>,
  sparkline: boolean,
): FormulaRows {
  const { formulas, legs } = records;
  const priceUnits = useLegPriceUnits(legs);
  const closes = useNeededCloses(records, financialsMap);
  const valuedRef = useRef(new Map<string, ValuedRow>());
  return useMemo(() => {
    const valued = new Map<string, ValuedRow>();
    const values = new Map<string, FormulaRow>();
    if (formulas.size === 0) {
      valuedRef.current = valued;
      return { financialsMap, values };
    }
    const rowFinancials = new Map(financialsMap);
    for (const [rowKey, listed] of formulas) {
      const { key, formula, spec } = listed;
      const data = formulaLegData(formula.legs, legs, financialsMap, priceUnits, closes);
      const inputs = [listed, sparkline, ...data.flatMap((leg) => [leg.financials, leg.priceUnit, leg.closes])];
      const held = valuedRef.current.get(rowKey);
      const entry = held && sameInputs(held.inputs, inputs) ? held : {
        inputs,
        financials: formulaRowFinancials({
          key, formula, value: formulaRowValue(formula, data, { spec }), history: sparkline ? formulaHistory(formula, data, spec) : [],
        }),
      };
      valued.set(rowKey, entry);
      rowFinancials.set(rowKey, entry.financials);
      values.set(rowKey, formulaRowOf(entry.financials)!);
    }
    valuedRef.current = valued;
    return { financialsMap: rowFinancials, values };
  }, [closes, financialsMap, formulas, legs, priceUnits, sparkline]);
}

/**
 * The order quotes stream in, for rows that hold formulas: a formula in view brings its legs into view, each listing once.
 * `window` counts the rows; the one returned counts the tickers.
 */
export function formulaStreamOrder(
  { formulas, legs }: FormulaRecords,
  rows: TickerRecord[],
  window: { start: number; end: number },
): { tickers: TickerRecord[]; window: { start: number; end: number } } {
  if (formulas.size === 0) return { tickers: rows, window };
  const listed = new Map(rows.map((row) => [row.metadata.ticker, row]));
  const quotes = (shown: readonly TickerRecord[]) => shown.flatMap((row) => {
    const formula = formulas.get(row.metadata.ticker)?.formula;
    // A leg that is on the list too is read by that row's own record.
    return formula ? formula.legs.flatMap((leg) => {
      const record = legs.get(legKey(leg));
      return record ? [listed.get(record.metadata.ticker) ?? record] : [];
    }) : [row];
  });
  const seen = new Set<string>();
  const once = (tickers: TickerRecord[]) => tickers.filter(({ metadata }) => !seen.has(metadata.ticker) && !!seen.add(metadata.ticker));
  const inView = once(quotes(rows.slice(window.start, window.end)));
  const before = once(quotes(rows.slice(0, window.start)));
  const after = once(quotes(rows.slice(window.end)));
  return { tickers: [...before, ...inView, ...after], window: { start: before.length, end: before.length + inView.length } };
}

/** What each visible row needs of its snapshot: what the columns show for a ticker on the list, nothing for a leg that is no row. */
export function listedWarmup(
  columns: VisibleWarmupRequirements,
  tickers: readonly TickerRecord[],
): (ticker: TickerRecord) => VisibleWarmupRequirements {
  const listed = new Set(tickers.map((ticker) => ticker.metadata.ticker));
  return ({ metadata }) => (listed.has(metadata.ticker) ? columns : { fundamentals: false, profile: false, priceHistory: false });
}

/**
 * Loads the bars the formulas on screen draw their sparklines from, where the cache the listings' own rows share holds none
 * yet. Each listing once while the pane is open.
 */
export function useFormulaBars({ formulas, legs }: FormulaRecords, rowsInView: readonly TickerRecord[], enabled: boolean): void {
  const askedRef = useRef(new Set<string>());
  const drawn = enabled
    ? rowsInView.flatMap((row) => formulas.get(row.metadata.ticker)?.formula.legs.map(legKey) ?? []).join("\n")
    : "";
  useEffect(() => {
    const coordinator = getSharedMarketDataCoordinator();
    for (const key of coordinator && drawn ? drawn.split("\n") : []) {
      const ticker = legs.get(key);
      const instrument = ticker && instrumentFromTicker(ticker, ticker.metadata.ticker);
      const listing = instrument && buildSnapshotKey(instrument);
      if (!listing || askedRef.current.has(listing)) continue;
      askedRef.current.add(listing);
      coordinator!.warmBaselineBars(instrument);
    }
  }, [drawn, legs]);
}
