import { logFailure } from "../../../utils/log-failure";
import { normalizeTickerSymbol } from "../../../tickers/search/ranking";
import type { CliCommandDef } from "../../../types/plugin";
import type { QuoteBatchResult } from "../../../types/data-provider";
import type { Quote } from "../../../types/financials";
import { takeOption } from "../command-utils";
import { cliStyles } from "../../../utils/cli-output";
import type { FuturesContractTermsPayload } from "../../../api-client/futures-curve";
import { currencyCodeLabel } from "../../../utils/currency-units";
import type { UsdPerMmbtu } from "../../../market-data/futures-contract";
import type { CliResultColumn } from "../../result";
import { settleWithin } from "../../../utils/async-deadline";
import type { FxInterventionsPayload } from "../../../api-client/fx-interventions";
import { type FxInterventionPair, loadFxInterventions } from "../../../market-data/fx-interventions";
import { type PriceWindow, readPriceWindow } from "../../../utils/price-window";
import { catalogSeriesId } from "../../history-catalog-series";
import { isTitleCaseWord, type ListingIdentity, movedSymbolLine, type CliListing, ListingArgError } from "../../listing-arg";
import type { NoQuoteLastTrade } from "../../../tickers/listing-fate";
import type { ListingSuggestion } from "../../listing-suggestion";
import { splitSymbolArgs, uniqueSecuritySymbols, sameListingKey, securityInputKey, symbolInputKey } from "../../symbol-args";
import { isCompanyNameInput } from "../../../tickers/company-name-listing";
import { readNameEntries, readNameEntryGroups } from "../../name-entries";
import { type TypedForm, readSymbolList, SymbolListError } from "../../symbol-list";
import { notASymbolError } from "../../symbol-cells";
import type { PerpetualContractPayload } from "../../perpetual-contract";
import { canonicalExchange } from "../../../utils/exchanges";
import { type TickerChange, type FormerIssuer, movedAwayChange, tickerChangeLine } from "../../../tickers/ticker-changes";
import type { MarketContext } from "../../types";
import { notUsTickerSentence, errorMessage } from "../../quote-answer";

/** `08:00`: an instant's UTC clock. */
export const utcClock = (time: number) => new Date(time).toISOString().slice(11, 16);

export type QuoteCliRecord = Omit<QuoteBatchResult, "error"> & {
  error: string | null;
  /** The listing the row is, named from its saved ticker when the quote names nothing. */
  listing?: { name: string | null };
  listingEnd?: "DELISTED" | "INACTIVE";
  /** A futures row's contract, terms and latest confirmed settlement, as `ticker` reads them. */
  futuresContract?: FuturesContractTermsPayload;
  priceUnit?: string;
  /** The quote of the root's front contract, for a futures row that prices another one (NGF27, NG2). */
  futuresFront?: Quote;
  /**
   * A per-MWh gas price (Dutch TTF) in dollars per MMBtu, the unit Henry Hub
   * trades in, converted at the day's rate: one unit of the quote's currency in dollars.
   */
  usdPerMmbtu?: UsdPerMmbtu;
  /** A perpetual row's market, funding per eight hours and open interest. */
  perpetualContract?: PerpetualContractPayload;
  /** The symbol changed: its issuer moved to another symbol, or its holder had another before. */
  tickerChange?: TickerChange;
  /** The company that last held the symbol merged into another, which trades under its own symbol now (GOGL, CMBT). */
  formerIssuer?: FormerIssuer;
  /** A bare symbol read on a listing abroad that is one slip from a US ticker: the US ticker it was most likely typed for. */
  usSuggestion?: ListingSuggestion;
  /** A list's entry the row is for, as typed (`USDJPY Curncy`, `ＵＳＤＪＰＹ`). */
  input?: string;
  /** The entry of an earlier row of the list that is the same listing, which this row repeats. */
  duplicateOf?: string;
};

/**
 * The entries of a command's arguments (`splitSymbolArgs`), each once however
 * its case or share class was written: `AAPL aapl BRK.B BRK-B` is AAPL and
 * BRK.B. An entry with a space, from a comma list or pasted lines, keeps its
 * case: it may be a company's name, which `readSymbols` says.
 */
export function normalizeSymbols(args: string[]): string[] {
  return uniqueEntries(splitSymbolArgs(args));
}

/**
 * Each entry once, a symbol upper-cased and a company's name in its typed case, a word written as a name
 * (`Aeon`) too: it may be a company's name as much as a ticker (`titleCaseCompanyName`).
 */
export function uniqueEntries(entries: readonly string[]): string[] {
  // A catalog series' id keeps the case its source names it in (CAP:bond-yield:jp-10y).
  return uniqueSecuritySymbols(entries.map((entry) => catalogSeriesId(entry)
    ?? (isCompanyNameInput(entry) || isTitleCaseWord(entry) ? entry : entry.toUpperCase())));
}

/**
 * The symbols to resolve: each entry with a space read as a company's name
 * when search finds one, else as its words when they are symbols
 * (`readNameEntries`), with the repeats that leaves dropped. A name stays whole.
 */
export async function readSymbols(symbols: readonly string[], dataProvider: Parameters<typeof readNameEntries>[1]): Promise<string[]> {
  return uniqueEntries(await readNameEntries(symbols, dataProvider));
}

/**
 * The symbols typed, of `--file <path>` and of standard input (`-`), read by
 * the reader `watchlist add` uses, and its notes on what it left out (a
 * stray separator, the prices beside the symbols, in one line). Standard
 * input is read only when asked for, so a script that pipes in nothing never
 * waits on it.
 */
export async function readListedSymbols(
  args: readonly string[],
  file: string | undefined,
  market: MarketContext,
  ctx: Parameters<CliCommandDef["execute"]>[1],
  usage: string,
): Promise<{ symbols: string[]; notes: string[]; typedForms: TypedForm[]; byLine: boolean }> {
  try {
    const typedForms: TypedForm[] = [];
    const list = await readSymbolList({
      args, file, stdinPiped: false, readEntryGroups: (entries) => readNameEntryGroups(entries, market.dataProvider), typedForms,
    });
    // Only numbers, or nothing: the message says what was left out (`Ignored 1.899, a number, not a symbol.`).
    if (list.symbols.length === 0) {
      const where = file && file !== "-" ? file : args.includes("-") ? "standard input" : "what was given";
      ctx.fail([`No symbols in ${where}.`, ...list.notes].join(" "), usage);
    }
    // A list of one entry a line from a file or standard input has a row for each of its lines (`listRows`), however
    // many entries they read as: AAPL, a blank line and AAPL again are three rows. Typed arguments, a comma list and a
    // table with a header keep a row per entry.
    const byLine = typedForms.filter((form) => form.ownRow).length > 1;
    return { symbols: uniqueEntries(list.symbols), notes: list.notes, typedForms, byLine };
  } catch (error) {
    if (error instanceof SymbolListError) ctx.fail(error.message, usage);
    throw error;
  }
}

/** `--file` of quote and compare, as `watchlist add` takes it. */
export const LIST_FILE_OPTION = {
  flags: "--file <path>",
  description: "Read the symbols from a CSV or text file, as watchlist add does (- reads standard input)",
};

/** What JSON metadata says about the listing a command resolved. */
export function listingMetadata(identity: ListingIdentity) {
  return { symbol: identity.symbol, exchange: identity.exchange || null, name: identity.name };
}

/** The quote's currency code, US cents as US¢; an export keeps the code (USX). */
export function currencyCell(value: unknown): string {
  return currencyCodeLabel(typeof value === "string" ? value : "");
}

/**
 * A list's export names each row's entry as typed, so a row finds its line of the sheet again when several lines
 * read as one listing (`USDJPY Curncy`, `ＵＳＤＪＰＹ`, `usdjpy`, `USD/JPY` are all USDJPY=X), and marks a row
 * that repeats an earlier row's listing with that row's entry. After the columns an export already had.
 */
export const LIST_INPUT_EXPORT_COLUMNS: CliResultColumn<Record<string, unknown>>[] = [
  { key: "input", header: "input", value: (row) => row.input || null },
  { key: "duplicateOf", header: "duplicate_of", value: (row) => row.duplicateOf || null },
];

/**
 * The line `quote` prints beside a symbol that changed, as `history` and
 * `ticker` word it: a company that moved, with nothing new listed there,
 * names the quote of its new symbol ("HFC became DINO on 2022-03-15:
 * `gloom quote DINO`"); its old line's last price stays in the row.
 */
export function quoteChangeLine(change: TickerChange | null | undefined, formerIssuer?: FormerIssuer | null): string | null {
  const moved = movedAwayChange(change);
  // One line per symbol: a company that left it, else the company that merged away from it (GOGL).
  return (moved ? movedSymbolLine(moved, `gloom quote ${moved.tradesAs}`) : tickerChangeLine(change)) ?? formerIssuer?.note ?? null;
}

/**
 * Why a list's line names no listing, before any lookup: "blank line", or what it is
 * (`N/A` is "not a symbol", `1.899` "a number, not a symbol").
 */
export function unlistedLineStatus(typed: string): string {
  return typed.trim() ? notASymbolError(typed)?.reason ?? "not a symbol" : "blank line";
}

/**
 * The entries read as a listing an earlier entry was read as (D05.SI after D05:SGX), each with the first one's
 * entry: asked once, quoted once.
 */
export function listingRepeats<Entry extends { symbol: string; listing?: CliListing }>(
  entries: readonly Entry[],
): Map<Entry, { symbol: string; listing: CliListing }> {
  const first = new Map<string, { symbol: string; listing: CliListing }>();
  const repeats = new Map<Entry, { symbol: string; listing: CliListing }>();
  for (const entry of entries) {
    if (!entry.listing) continue;
    const key = sameListingKey(entry.listing.request.symbol, entry.listing.request.exchange || entry.listing.exchange);
    const earlier = first.get(key);
    if (!earlier) first.set(key, { symbol: entry.symbol, listing: entry.listing });
    else repeats.set(entry, earlier);
  }
  return repeats;
}

/**
 * The typed entries a symbol list read once as an earlier one (`uniqueEntries`): the same spelling again (`AAPL aapl`)
 * or a share class written another way (BRK-B for BRK.B), each with the entry kept.
 */
export function typedRepeats(typed: readonly string[], kept: readonly string[]): Array<{ input: string; of: string }> {
  const seen = new Set<string>();
  return typed.flatMap((input) => {
    const of = kept.find((entry) => securityInputKey(entry) === securityInputKey(input));
    if (!of) return [];
    const key = securityInputKey(input);
    if (!seen.has(key) && symbolInputKey(of) === symbolInputKey(input)) {
      seen.add(key);
      return [];
    }
    seen.add(key);
    return [{ input: input.trim(), of }];
  });
}

/** The one line a quote prints for the entries it quoted once: `D05.SI is D05:SGX, BRK-B is BRK.B: each quoted once.` */
export function repeatsLine(repeats: ReadonlyArray<{ input: string; of: string }>): string {
  const named = repeats.map(({ input, of }) => symbolInputKey(input) === symbolInputKey(of) ? `${of} twice` : `${input} is ${of}`);
  return `${named.join(", ")}: ${repeats.length === 1 ? "quoted once" : "each quoted once"}.`;
}

export type ListRow = Pick<QuoteCliRecord, "input" | "duplicateOf" | "quote"> & { listing: { symbol: string; exchange: string | null } };

/**
 * A list's rows, one for each line of its text as typed where several were read as one entry (`ＵＳＤＪＰＹ` and
 * `usdjpy` are both USDJPY, BRK.B and BRK-B one share class), in the order of the lines, else of the entries; a row
 * that is the same listing as an earlier row names that row's entry in `duplicateOf`. In a list of one entry a line,
 * a line no entry was read from (a blank line, `N/A`, a number) has its row too, from `unlisted`, so the rows line
 * up with the sheet's lines.
 */
export function listRows<Row extends ListRow>(
  rows: readonly Row[],
  entries: readonly string[],
  forms: readonly TypedForm[],
  unlisted: (typed: string) => Row,
): Row[] {
  // The entry each line reads as: its own, else the entry that is the same security spelled another way (BRK-B, BRK/B
  // for BRK.B), which the list read once.
  const keys = new Set(entries.map(symbolInputKey));
  const bySecurity = new Map<string, string>();
  for (const key of keys) if (!bySecurity.has(securityInputKey(key))) bySecurity.set(securityInputKey(key), key);
  const lineKey = (form: TypedForm) => keys.has(form.key) ? form.key : bySecurity.get(securityInputKey(form.key)) ?? form.key;
  // An entry read from no line of its own (a name read as its words) goes after the line before it.
  let last = -1;
  const entryAt = new Map(entries.map((entry, index) => {
    const at = forms.findIndex((form) => lineKey(form) === symbolInputKey(entry));
    if (at >= 0) last = at;
    return [entry, { at: at >= 0 ? at : last + 0.5, index }] as const;
  }));
  const used = new Set<number>();
  const placed = rows.flatMap((row, index) => {
    const typed = forms.flatMap((form, at) => lineKey(form) === symbolInputKey(row.input ?? "") ? [{ form, at }] : []);
    typed.forEach(({ at }) => used.add(at));
    const place = entryAt.get(row.input ?? "") ?? { at: forms.length, index: entries.length + index };
    return typed.length > 1 || (typed.length === 1 && typed[0]!.form.typed !== row.input)
      ? typed.map(({ form, at }) => ({ row: { ...row, input: form.typed }, at, index: place.index }))
      : [{ row, ...place }];
  });
  // A line of words read as several symbols (`AAPL MSFT`) has their rows.
  const readAsWords = (form: TypedForm) => !!form.typed && form.key.split(/\s+/).every((word) => keys.has(word) || bySecurity.has(securityInputKey(word)));
  const lines = forms.flatMap((form, at) => form.ownRow && !used.has(at) && !readAsWords(form)
    ? [{ row: unlisted(form.typed), at, index: -1 }] : []);
  const first = new Map<string, string>();
  return [...placed, ...lines].sort((a, b) => a.at - b.at || a.index - b.index).map(({ row }) => {
    // A line that names no listing is no other line's repeat.
    if (!row.input?.trim() || notASymbolError(row.input)) return row;
    const key = sameListingKey(row.quote?.symbol || row.listing.symbol,
      canonicalExchange(row.quote?.listingExchangeName || row.quote?.exchangeName) || row.listing.exchange);
    const earlier = first.get(key);
    if (earlier === undefined) first.set(key, row.input ?? "");
    return earlier === undefined ? row : { ...row, duplicateOf: earlier };
  });
}

/** The entries refused before any lookup, named as written: `$$$, N/A`, split by semicolons when one has a comma. */
export function refusedList(refused: ReadonlyArray<{ input: string }>): string {
  const inputs = refused.map((error) => error.input.trim());
  return inputs.join(inputs.some((input) => input.includes(",")) ? "; " : ", ");
}

/** The one line a quote prints for what it did not look up: `Not a symbol, not quoted: $$$, N/A.` */
export function refusedLine(refused: ReadonlyArray<{ input: string }>): string {
  return `Not ${refused.length === 1 ? "a symbol" : "symbols"}, not quoted: ${refusedList(refused)}.`;
}

/**
 * A symbol of a list that names no listing: `Not quoted: EQT:NYSE:US (Unknown exchange US for EQT:NYSE).`, or
 * after it a reason of several sentences: `Not quoted: iron ore. Iron ore: no live price (...). ...`.
 */
export function unreadLine({ symbol, error }: { symbol: string; error: ListingArgError }): string {
  // A reason that names the line itself ("GTJPY10Y Govt is Bloomberg's code for a government bond...") says it once.
  if (error.message.startsWith(`${symbol} `) || error.message.startsWith(`${symbol}:`)) return error.message;
  const reason = error.message.replace(/\.$/, "");
  return reason.includes(". ") ? `Not quoted: ${symbol}. ${reason}.` : `Not quoted: ${symbol} (${reason}).`;
}

/**
 * "APPL is not a US ticker: it is Aptus Pharma Limited on BSE (INR). Did you
 * mean AAPL (Apple Inc.)?" in the warning colour, for a row that has one.
 */
export function notUsTickerLine(row: QuoteCliRecord): string | null {
  const sentence = notUsTickerSentence(row);
  return sentence && cliStyles.warning(sentence);
}

/** How long a yen pair's answer waits for Japan's intervention record, read beside it; the note is left out after. */
const INTERVENTION_NOTE_WAIT_MS = 3_000;

/** Japan's intervention record for a yen pair, read beside its rate or bars; null for any other pair, or none in time. */
export function loadInterventionsFor(pair: FxInterventionPair | null, market: MarketContext): Promise<FxInterventionsPayload | null> {
  return pair ? settleWithin((market.fxInterventions ?? (() => loadFxInterventions()))(), INTERVENTION_NOTE_WAIT_MS) : Promise.resolve(null);
}

/**
 * The dates `--from` and `--to` (or `--start` and `--end`) name, each given
 * once, with the start's option as typed; `usage` is the command's, for the
 * messages.
 */
export function dateWindowOption(args: string[], usage: string, ctx: Parameters<CliCommandDef["execute"]>[1]): { window: PriceWindow; fromFlag: string } | null {
  const bound = (flag: string, alias: string) => {
    const value = takeOption(args, flag);
    const aliased = takeOption(args, alias);
    if (value != null && aliased != null) ctx.fail(`${alias} is ${flag}; give one of them.`, `Usage: gloom ${usage}`);
    return { value: value ?? aliased, flag: aliased != null ? alias : flag };
  };
  const typedFrom = bound("--from", "--start");
  const typedTo = bound("--to", "--end");
  // Every message names the options as typed: an --end alone asks for a --start, not a --from.
  const from = { ...typedFrom, flag: typedFrom.value == null && typedTo.flag === "--end" ? "--start" : typedFrom.flag };
  const to = { ...typedTo, flag: typedTo.value == null && from.flag === "--start" ? "--end" : typedTo.flag };
  let window: PriceWindow | null;
  try {
    window = readPriceWindow(from.value, to.value, new Date(), undefined, { from: from.flag, to: to.flag });
  } catch (error) {
    return ctx.fail(errorMessage(error) ?? `Invalid ${from.flag} or ${to.flag}.`, `Usage: gloom ${usage}`);
  }
  return window ? { window, fromFlag: from.flag } : null;
}

/** A symbol as typed in capitals (`NEE`, `BP:LSE`, `7203.T`), never a word of a company's name. */
const TYPED_SYMBOL = /^[A-Z0-9][A-Z0-9.:^=&-]{0,15}$/;

/**
 * The symbols of a command given several where it takes one: `NEE FSLR` as
 * two words, or as one (`"NEE FSLR"`, `NEE,FSLR`). One word with spaces is
 * a list only when every part is a symbol as typed, so a company's name
 * (`"Bank of America"`) is still searched for. Null for one symbol.
 */
export function comparedSymbols(args: readonly string[]): string[] | null {
  const words = args.flatMap((arg) => arg.split(/[\s,]+/)).filter(Boolean);
  if (words.length < 2) return null;
  if (args.length > 1 || args.some((arg) => arg.includes(","))) return words;
  return words.every((word) => TYPED_SYMBOL.test(word)) ? words : null;
}

/**
 * A bare symbol's own row that search marks as delisted (FRC: inactive, last
 * traded 2023-04-28), the service's record of it, for a symbol whose quote
 * and bars said nothing: "FRC last traded 2023-04-28; no longer listed".
 */
export async function searchedDelisting(listing: CliListing, market: MarketContext): Promise<NoQuoteLastTrade | null> {
  if (listing.exchange || !market.dataProvider.search || !/^[A-Z][A-Z0-9.-]{0,9}$/.test(listing.symbol)) return null;
  const rows = await market.dataProvider.search(listing.symbol).catch(logFailure("cli.market", "Search a delisted symbol failed", []));
  const row = rows.find((result) => result.delisting && normalizeTickerSymbol(result.symbol) === listing.symbol);
  return row?.delisting ? { date: row.delisting.lastTradeDate, recorded: true } : null;
}
