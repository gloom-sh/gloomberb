import { savedListingName } from "../../cli/listing-arg";
import type { TickerSource } from "../../cli/staged-tickers";
import { splitSymbolWords } from "../../cli/symbol-args";
import { addSymbol, failedReason, failedRow, type SymbolRow, type SymbolStatus } from "../../cli/symbol-rows";
import { loadFuturesPriceUnit } from "../../market-data/futures-contract";
import { kindFromListingSyntax } from "../../tickers/instrument-kind";
import type { DataProvider } from "../../types/data-provider";
import type { TickerRecord, WatchlistFormula } from "../../types/ticker";
import { settleWithin } from "../../utils/async-deadline";
import { logFailure } from "../../utils/log-failure";
import { canonicalExchange, isUsListingExchange, parsePublicTickerKey } from "../../utils/exchanges";
import { isFuturesTicker } from "../futures-positions";
import { formulaKey, formulaKind, readFormula, type TypedFormula } from "./spec";
import { formulaRowValue, formulaUnitError, type FormulaRowValue } from "./value";

/** How long a future's price unit has to answer; the units of its formula are then checked by currency alone. */
const PRICE_UNIT_WAIT_MS = 1_500;

export interface FoundFormula {
  kind: "formula";
  key: string;
  formula: WatchlistFormula;
  notes: string[];
  /** The formula at the quotes its listings were settled by. */
  value: FormulaRowValue;
}

type FormulaAdd =
  | FoundFormula
  /** A formula no row can be made of, and why; `not_looked_up` when a listing got no answer and it can be tried again. */
  | { kind: "refused"; status: Extract<SymbolStatus, "failed" | "not_looked_up">; message: string };

interface FormulaLookup {
  store: TickerSource;
  dataProvider: DataProvider;
  /** `--exchange`: the venue of the listings typed without one. */
  exchange?: string;
}

/** The expression with the venue of a listing abroad typed bare (`GARAN/THYAO` is `GARAN:BIST/THYAO:BIST`), as a row of its own names it. */
function withVenues(typed: TypedFormula, legs: readonly TickerRecord[]): string {
  const separator = typed.legs.length === 2 && ["/", " - "].find((mark) => typed.expression === typed.legs.join(mark));
  if (!separator) return typed.expression;
  const named = typed.legs.map((leg, index) => {
    const { key, exchange } = savedListingName(legs[index]!);
    // A coin, a future, an index or a suffixed symbol is one listing however it is typed.
    const named = parsePublicTickerKey(leg).exchange || !exchange || isUsListingExchange(exchange) || kindFromListingSyntax(leg, exchange) || leg.includes(".");
    return named ? leg : key;
  }).join(separator);
  const reading = readFormula(named);
  return reading?.kind === "formula" ? reading.formula.expression : typed.expression;
}

/**
 * Text typed where a watchlist takes a symbol, as the formula row it adds: each of its listings is looked up and settled as
 * that symbol added alone is, and kept with its venue. Null when it is no formula, for the caller to add it as a symbol.
 * Nothing is saved.
 */
export async function resolveFormulaAdd(text: string, { store, dataProvider, exchange }: FormulaLookup): Promise<FormulaAdd | null> {
  const reading = readFormula(text);
  if (!reading) return null;
  if (reading.kind === "refused") return { kind: "refused", status: "failed", message: reading.message };
  const typed = reading.formula;
  const look = (symbol: string, venue: string | undefined) => addSymbol(symbol, {
    exchange: venue, store, dataProvider, dryRun: true, add: (ticker) => ({ changed: false, ticker }),
  });
  const isListing = async () => (await look(text, exchange)).row.status !== "not_found";
  if (typed.listingFirst && await isListing()) return null;
  const looked = await Promise.all(typed.legs.map((leg) => look(leg, parsePublicTickerKey(leg).exchange ? undefined : exchange)));
  const failed = looked.findIndex(({ ticker }) => !ticker);
  if (failed >= 0) {
    const { row } = looked[failed]!;
    const leg = typed.legs[failed]!;
    // `T - Mobile` is a company, not AT&T less a listing called MOBILE.
    if (row.status === "not_found" && /\s-\s/.test(text) && await isListing()) return null;
    return { kind: "refused", status: row.status === "not_looked_up" ? row.status : "failed", message: failedReason(row, leg) };
  }
  const tickers = looked.map(({ ticker }) => ticker!);
  const formula: WatchlistFormula = {
    expression: withVenues(typed, tickers),
    legs: tickers.map((ticker) => {
      const { symbol, exchange: venue } = savedListingName(ticker);
      return { symbol, exchange: canonicalExchange(venue) };
    }),
  };
  const priceUnits = await Promise.all(tickers.map((ticker) => (isFuturesTicker(ticker)
    ? settleWithin(loadFuturesPriceUnit(ticker.metadata.ticker), PRICE_UNIT_WAIT_MS) : null)));
  // A listing's quote names its currency exactly (pence, a future search gives none for); one that says nothing refuses nothing.
  const quotes = await Promise.all(tickers.map(({ metadata }) => dataProvider.getQuote(metadata.ticker, metadata.exchange)
    .catch(logFailure("formula-rows.add", "Read a formula listing's quote failed", null))));
  const units = tickers.map(({ metadata }, index) => ({
    currency: quotes[index]?.currency || metadata.currency, instrumentType: quotes[index]?.instrumentType || metadata.assetCategory, priceUnit: priceUnits[index],
  }));
  const mismatch = units.every(({ currency }) => currency) ? formulaUnitError(formula, units) : null;
  if (mismatch) return { kind: "refused", status: "failed", message: mismatch };
  // What the add of each listing alone says beside it: listed only abroad, or a symbol another company had.
  const notes = looked.flatMap(({ row }) => [row.abroad, row.changeNote, row.hint].filter((note): note is string => !!note));
  const value = formulaRowValue(formula, quotes.map((quote, index) => ({
    financials: quote ? { quote, priceHistory: [], annualStatements: [], quarterlyStatements: [] } : null, priceUnit: priceUnits[index],
  })));
  return { kind: "formula", key: formulaKey(formula), formula, notes, value };
}

type EntryGroups = (entries: string[]) => Promise<string[][]>;

/** Reads a list's entries, by default as the symbols they hold, with its formulas kept whole: the words of `CL=F - BZ=F` are not three symbols. */
export function keepingFormulas(read: EntryGroups = async (entries) => entries.map((entry) => splitSymbolWords([entry]))) {
  return async (entries: string[]): Promise<string[]> => {
    const symbols = entries.filter((entry) => !readFormula(entry));
    const groups = new Map((await read(symbols)).map((group, index) => [symbols[index]!, group] as const));
    return entries.flatMap((entry) => groups.get(entry) ?? [entry]);
  };
}

const KIND_NAMES = { ratio: "Ratio", spread: "Spread", formula: "Formula" } as const;

/** What a formula row's Name column reads. */
export const formulaName = (formula: WatchlistFormula): string => KIND_NAMES[formulaKind(formula)];

/** A formula's line of an add or a remove, as a listing's is (`listingRow`): the key it is stored under stands for the listing. */
export function formulaSymbolRow(input: string, status: SymbolStatus, key: string, formula: WatchlistFormula, notes: readonly string[] = []): SymbolRow {
  return { input, status, listing: key, symbol: formula.expression, exchange: null, name: null, message: null, notes: notes.join("; ") || null, hint: null };
}

/**
 * How a list add takes the formulas among its symbols (`addSymbols`' `other`): each is resolved and kept in `rows`, for the
 * caller to store with the list once the add ends. `refusal` is why the collection takes none (`formulaRefusal`).
 */
export function formulaAdder(lookup: FormulaLookup, held: Readonly<Record<string, WatchlistFormula>>, refusal: ((expression: string) => string) | null) {
  const rows: Record<string, WatchlistFormula> = {};
  /** The keys the entries named, already in the list or not, in their order. */
  const keys: string[] = [];
  const add = async (input: string): Promise<SymbolRow | null> => {
    const found = await resolveFormulaAdd(input, lookup);
    if (!found) return null;
    if (found.kind === "refused") return failedRow(input, new Error(found.message), found.status);
    const { key, formula, notes } = found;
    if (refusal) return failedRow(input, new Error(refusal(formula.expression)), "failed");
    const added = !held[key] && !rows[key];
    if (added) rows[key] = formula;
    keys.push(key);
    return formulaSymbolRow(input, added ? "added" : "already_listed", key, held[key] ?? formula, notes);
  };
  return { add, rows, keys };
}
