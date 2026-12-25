import { getLanguage, t, tf } from "../../../i18n";
import { zhOnlyTemplate } from "../../../i18n/scoped-display";
import { collectionDisplayNameById } from "../../../i18n/workspace-names";
import type { AppState } from "../../../state/app/context";
import type { TickerRecord, WatchlistFormula } from "../../../types/ticker";
import { splitSymbolArgs, splitSymbolWords, symbolInputKey, uniqueSymbols } from "../../../cli/symbol-args";
import { notASymbolError, protectFigureCommas, restoreFigureCommas } from "../../../cli/symbol-cells";
import { readSymbolList } from "../../../cli/symbol-list";
import { endsInLegalForm, isLegalForm, readTerminalListingCode } from "../../../tickers/terminal-codes";
import { readNameEntryGroups } from "../../../cli/name-entries";
import {
  addSymbols,
  NO_MATCH,
  reason,
  summarizeSymbolRows,
  typedSymbolChoice,
  type SymbolRow,
} from "../../../cli/symbol-rows";
import type { DataProvider } from "../../../types/data-provider";
import type { AppConfig } from "../../../types/config";
import { formulaAdder, keepingFormulas } from "../../../portfolio/formula-rows/add";
import { addWatchlistFormulas, formulaRefusal, watchlistFormulas } from "../../../portfolio/watchlist-formulas";
import { applyConfig } from "../../../state/app/apply-config";
import { AmbiguousContractError, AmbiguousTickerError } from "../../../tickers/search";
import {
  getCollectionTargetOptions,
  resolvePreferredCollectionTarget,
  resolveSoleCollectionTarget,
  type CollectionKind,
  type SharedWorkflowDeps,
} from "../workflow/ops";
import { resolveCollectionTicker } from "../workflow/collection-ticker";
import { withCollectionMembership } from "../workflow/tickers";
import type { CommandBarRoute } from "../workflow/types";
import type { CollectionCommandId } from "../helpers";
import { logFailure } from "../../../utils/log-failure";

type Notify = (body: string, options?: { type?: "info" | "success" | "error"; duration?: number }) => void;

/** Lists longer than this say the add has started, as a lookup of this many symbols takes a moment. */
const SLOW_LIST = 10;
/** Symbols each group of a list add's report names, the rest counted. */
const REPORT_NAMES = 12;
/** Reasons a list add's report gives, one a line, the rest counted. */
const REPORT_REASONS = 8;
/** How long the report of an add that left symbols out stays up, to be read and copied from. */
const SKIPPED_REPORT_MS = 12_000;

export interface PastedSymbolList {
  /** The symbols, as typed, without repeats. */
  symbols: string[];
  /** Repeats dropped from the text. */
  repeated: number;
  /** Whether the text separates its symbols with commas, semicolons, tabs or lines, rather than spaces alone. */
  separated: boolean;
}

/** A symbol as one word, in capitals: NFE, BRK.B, 0700, VOD:LSE. */
const CAPITAL_SYMBOL = /^\$?[A-Z0-9][A-Z0-9.\-]{0,11}(?::[A-Z0-9]{1,8})?$/;

/**
 * A ticker among words split by spaces alone: up to five letters, with a share class (BRK.B) or a
 * venue (VOD:LSE, VOD.L), or a code with digits (0700, 0017.HK, 005930.KS, D05.SI).
 */
const SPACED_TICKER = /^\$?(?:[A-Z]{1,5}(?:[.\-][A-Z]{1,2})?|\d{4,6}(?:\.[A-Z]{1,2})?|(?=[A-Z]*\d)[A-Z\d]{2,6}\.[A-Z]{1,2})(?::[A-Z]{1,8})?$/;

/** Words that join a name's other words (BANK OF AMERICA, PROCTER & GAMBLE), never a symbol of a list. */
const JOINING_WORDS: ReadonlySet<string> = new Set(["OF", "AND", "&", "THE", "FOR", "DE", "DU", "DES", "DEL", "LA", "LE"]);

/** A terminal code with spaces (`NFE US Equity`, `VOD LN`), never a name before its legal form (`SAP SE`). */
function isSpacedCode(entry: string): boolean {
  return entry.includes(" ") && !endsInLegalForm(entry) && readTerminalListingCode(entry) != null;
}

/**
 * A company's name as a list holds one: up to five words, the first and each but a joining word
 * capitalized (`Apple Inc`, `Bank of America`, `NEW FORTRESS ENERGY INC`).
 */
function isShortName(entry: string): boolean {
  const words = entry.split(/\s+/);
  return words.length <= 5 && !/[?!]/.test(entry) && /^\p{Lu}/u.test(words[0]!)
    && words.every((word) => /^[\p{Lu}\d&]/u.test(word) || JOINING_WORDS.has(word.toUpperCase()));
}

/** A pasted list's symbols, and the sheet's cells it left out (`N/A`, `--`, `#REF!`, `1.234,50`, `Subtotal`). */
export interface PastedRootList {
  symbols: string[];
  skipped: string[];
}

/**
 * Tickers and codes in capitals that make a paste split by spaces plainly a list, so its tickers typed
 * in lower or mixed case (`gt`, `oPtU`, `bklN`) are tickers too: a sentence holds a few in capitals at most.
 */
const LONG_PASTED_LIST = 10;

/** A summary row's label a sheet's column of symbols ends in: `Subtotal`, `Total`. */
const SHEET_TOTAL = /^(?:sub)?totals?$/i;

/**
 * A cell of a pasted sheet that is no symbol and says nothing of the list: what `watchlist add`
 * refuses before any lookup (`N/A`, `--`, `#REF!`, a price such as `1.234,50`), and a summary row's label.
 */
function isSheetNoise(cell: string): boolean {
  const text = restoreFigureCommas(cell).trim();
  return !!notASymbolError(text) || SHEET_TOTAL.test(text);
}

/**
 * The entries of a list split by commas, semicolons, tabs or lines, when every one is a symbol, a
 * terminal code or a short name, a sheet's noise left out, and two or more hold a symbol or there are three or more: `NFE, RAD`, `Apple, Microsoft, Nvidia`.
 */
function separatedList(query: string): PastedRootList | null {
  const cells = uniqueSymbols(splitSymbolArgs([query])).symbols;
  const skipped = cells.filter(isSheetNoise);
  const entries = cells.filter((cell) => !isSheetNoise(cell));
  if (entries.length < 2) return null;
  let symbols = 0;
  for (const entry of entries) {
    const symbol = isSpacedCode(entry) || (CAPITAL_SYMBOL.test(entry) && !JOINING_WORDS.has(entry));
    if (!symbol && !isShortName(entry)) return null;
    if (symbol) symbols += 1;
  }
  return symbols >= 1 || entries.length >= 3 ? { symbols: entries, skipped } : null;
}

/**
 * The symbols of a list pasted into the bare command bar, which flattens its lines into spaces:
 * entries split by commas, semicolons, tabs or lines (`separatedList`), or by spaces alone three or more tickers in capitals, where Bloomberg's cells keep their words (`NFE US Equity RAD US Equity`).
 */
export function pastedRootList(query: string): PastedRootList | null {
  const text = protectFigureCommas(query.trim());
  if (/[,;\t\r\n]/.test(text)) return separatedList(query);
  const words = text.split(/\s+/).filter(Boolean);
  const entries: string[] = [];
  const skipped: string[] = [];
  let codes = 0;
  let tickers = 0;
  let cased = 0;
  for (let index = 0; index < words.length;) {
    // A terminal code's words read as one: `NFE US Equity`, `1128 HK Equity`, `VOD LN`.
    const code = [3, 2].map((size) => words.slice(index, index + size).join(" "))
      .find((candidate) => candidate.split(" ").length > 1 && isSpacedCode(candidate));
    if (code) {
      entries.push(code);
      index += code.split(" ").length;
      codes += 1;
      continue;
    }
    const word = words[index]!;
    index += 1;
    if (isSheetNoise(word)) {
      skipped.push(restoreFigureCommas(word));
      continue;
    }
    // A ticker in lower or mixed case (`gt`, `oPtU`) is a sentence's word unless the paste is plainly a list.
    const upper = word.toUpperCase();
    if (!SPACED_TICKER.test(upper) || JOINING_WORDS.has(upper) || isLegalForm(upper)) return null;
    if (word !== upper) cased += 1;
    else tickers += 1;
    entries.push(word.replace(/^\$/, ""));
  }
  if (cased > 0 && tickers + codes < LONG_PASTED_LIST) return null;
  const unique = [...new Set(entries)];
  return unique.length >= 3 || (codes > 0 && unique.length >= 2) ? { symbols: unique, skipped: [...new Set(skipped)] } : null;
}

/**
 * The entries of text typed or pasted after `AW`, split as `gloom quote` splits its arguments
 * (`splitSymbolArgs`): on commas, semicolons, tabs and lines when it has them, where an entry with spaces may be a company's name or several symbols, else on spaces.
 */
export function pastedSymbolList(raw: string | undefined): PastedSymbolList | null {
  if (!raw || splitSymbolWords([raw]).length < 2) return null;
  return { ...uniqueSymbols(splitSymbolArgs([raw])), separated: /[,;\t\r\n]/.test(protectFigureCommas(raw)) };
}

/**
 * Whether the words are one company's name (`palo alto`, for Palo Alto Networks) rather than symbols:
 * some listing's name has every one of them.
 */
async function namesOneCompany(words: readonly string[], dataProvider: DataProvider): Promise<boolean> {
  const wanted = words.map((word) => word.toLowerCase());
  try {
    const results = await dataProvider.search(wanted.join(" "), { interactive: true });
    return results.some((result) => {
      const named = new Set((result.name ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u));
      return wanted.every((word) => named.has(word));
    });
  } catch (error) {
    return logFailure("command-bar.collection-list", "Check pasted words for a company name failed", false)(error);
  }
}

/** An ambiguous symbol asks which listing is meant; a list has no room for the choice, so it is left for the single add. */
function ambiguityFailure(error: Error): Error {
  if (error instanceof AmbiguousContractError) return error;
  if (error instanceof AmbiguousTickerError) return new Error(tf("{symbol}: several listings, add it on its own to choose one.", { symbol: error.query }));
  return error;
}

/** A line for a symbol that was not added and says why, or a coin ticker read as something else; null when the summary names it already. */
function reasonLine(row: SymbolRow): string | null {
  const typed = symbolInputKey(row.input);
  if (row.hint && row.status === "added") return row.hint;
  // Another company had the symbol: say which, beside the listing added.
  if (row.changeNote && row.status === "added") return row.changeNote;
  // Listed only abroad: the venue and currency it was added on.
  if (row.abroad && row.status === "added") return row.abroad;
  if (row.readAs && (row.status === "added" || row.status === "already_listed")) return row.readAs;
  // Why the match was left out, and the symbol it trades as now when there is one.
  if (row.status === "needs_choice") return row.message ?? typed;
  // Not a symbol, or not looked up: the summary names them, and the notice says what to do about the second.
  if (row.status !== "failed" && !(row.status === "not_found" && row.message && !NO_MATCH.test(row.message))) return null;
  const text = reason(row.message ?? "", typed);
  return text.includes(typed) ? text : `${typed}: ${text}`;
}

/** Where a row's reason goes in a report: a symbol left for a choice, one that failed, a note on an added one, a reading. */
function reasonRank(row: SymbolRow): number {
  if (row.status === "needs_choice") return 0;
  if (row.status !== "added" && row.status !== "already_listed") return 1;
  return row.hint || row.changeNote || row.abroad ? 2 : 3;
}

/** Rows that did not join the watchlist and say why, which keep the report up longer. */
const UNRESOLVED = new Set<SymbolRow["status"]>(["not_found", "needs_choice", "failed", "not_a_symbol", "not_looked_up"]);

/**
 * What a list add says, in the words the CLI's summary uses: the counts, the
 * symbols that found nothing or were not added, and under it the reason for
 * each that has one, what the reader left out (the prices beside the
 * symbols, in one line), and one line for the symbols Gloom Cloud did not
 * answer for. Skipped symbols keep the report up longer.
 */
export function describeListAdd(
  rows: readonly SymbolRow[],
  collection: { kind: CollectionKind; name: string },
  repeated: number,
  notes: readonly string[] = [],
): { body: string; type: "success" | "info" | "error"; duration?: number } {
  const summary = collection.kind === "watchlist"
    ? tf('Watchlist "{name}": {summary}', {
      name: collection.name, summary: summarizeSymbolRows(rows, "add", repeated, { names: REPORT_NAMES, format: tf }),
    })
    : zhOnlyTemplate('Portfolio "{name}": {summary}', {
      name: collection.name,
      summary: summarizeSymbolRows(rows, "add", repeated, { names: REPORT_NAMES, format: tf }),
    }, getLanguage());
  // Why a symbol was left out comes before what an added one says, and how a code was read comes last.
  const every = rows.map((row) => [reasonLine(row), reasonRank(row)] as const)
    .filter((entry): entry is readonly [string, number] => !!entry[0])
    .sort((a, b) => a[1] - b[1])
    .map(([line]) => line);
  // A notice grows up from the foot of the window: a line for each of 60 rows left out ran its summary off the top.
  const reasons = every.length > REPORT_REASONS
    ? [...every.slice(0, REPORT_REASONS), tf("{count} more reasons not shown.", { count: every.length - REPORT_REASONS })]
    : every;
  const unanswered = rows.filter((row) => row.status === "not_looked_up").length;
  const added = rows.some((row) => row.status === "added");
  const unresolved = rows.some((row) => UNRESOLVED.has(row.status));
  return {
    body: [
      summary,
      ...reasons,
      ...notes,
      ...unanswered > 0 ? [tf(unanswered === 1
        ? "Gloom Cloud did not answer for one symbol; add it again in a minute."
        : "Gloom Cloud did not answer for {count} symbols; add them again in a minute.", { count: unanswered })] : [],
    ].join("\n"),
    type: added && !unresolved ? "success" : unresolved && !added ? "error" : "info",
    duration: unresolved ? SKIPPED_REPORT_MS : undefined,
  };
}

/** A pasted list as `gloom watchlist add` reads it (`readSymbolList`): its entries, the repeats dropped and what it left out. */
export interface PastedListRead {
  symbols: string[];
  repeated: number;
  /** What the reader left out and why: the prices beside the symbols, a header row. */
  notes: string[];
}

/**
 * Reads a pasted list as `watchlist add` reads a list: an entry with spaces is a company's name search finds, or the
 * symbols it holds, a spreadsheet's noise (`N/A`, `--`, `#REF!`) stays to be named as no symbol, and a price beside
 * a symbol (`ED 2.582,52`) is left out and named.
 */
export function readPastedList(rawInput: string, dataProvider: DataProvider): Promise<PastedListRead> {
  return readSymbolList({ args: [rawInput], stdinPiped: false, readEntries: keepingFormulas((entries) => readNameEntryGroups(entries, dataProvider)) });
}

/**
 * The app's records with those a list add wrote: one update for the whole list. An update per record redrew a list
 * pane open on the list once for each of 224 rows, and React stopped the pane as an update loop.
 */
export function withSavedTickers(tickers: ReadonlyMap<string, TickerRecord>, saved: readonly TickerRecord[]): Map<string, TickerRecord> {
  const next = new Map(tickers);
  for (const ticker of saved) next.set(ticker.metadata.ticker, ticker);
  return next;
}

/**
 * Adds a pasted list to one watchlist or portfolio as `gloom watchlist add` adds it (`addSymbols`): each symbol
 * looked up the same way, in batches, and one the CLI leaves for a choice (its company moved or merged away, its line
 * stopped trading, the match is abroad while the symbol names a US listing) left out here too, never stored bare. A
 * symbol several listings carry is left out and named, for the single add to ask which. With `dryRun`, nothing is
 * saved: the rows say what the add would do. `onSaved` gets each record written, as written, once the add ends,
 * however it ends, for the caller to put into the app's state in one update (`withSavedTickers`): an add that fails
 * partway has still saved the records before it. With them come the ratios and spreads found, which are the caller's to
 * save in the watchlist (`addWatchlistFormulas`); they are part of the config, not records.
 */
export async function addSymbolList({
  list,
  collection,
  config,
  dataProvider,
  tickerRepository,
  getTickers,
  onRetry,
  onProgress,
  onSaved,
  dryRun = false,
}: {
  list: PastedListRead;
  collection: { kind: CollectionKind; id: string };
  config: AppConfig;
  dataProvider: DataProvider;
  tickerRepository: Pick<SharedWorkflowDeps["tickerRepository"], "loadTicker" | "loadAllTickers" | "saveTicker">;
  /** The records the app holds now, for a holding's alias to resolve to the holding's own record. */
  getTickers: () => ReadonlyMap<string, TickerRecord>;
  onRetry?: (count: number, waitMs: number) => void;
  onProgress?: (looked: number, total: number) => void;
  onSaved?: (saved: readonly TickerRecord[], formulas: Readonly<Record<string, WatchlistFormula>>) => void;
  dryRun?: boolean;
}): Promise<{ rows: SymbolRow[] }> {
  const { kind, id } = collection;
  const saved: TickerRecord[] = [];
  // The command's changes are written once at the end, each as the single add writes it.
  const store = {
    loadTicker: (symbol: string) => tickerRepository.loadTicker(symbol),
    loadAllTickers: () => tickerRepository.loadAllTickers(),
    saveTicker: async (ticker: TickerRecord) => {
      await tickerRepository.saveTicker(ticker);
      saved.push(ticker);
    },
  };
  const formulas = formulaAdder({ store: tickerRepository, dataProvider },
    watchlistFormulas(config.watchlists.find((entry) => entry.id === id)), formulaRefusal(config, collection));
  try {
    const rows = await addSymbols({
      symbols: list.symbols,
      other: formulas.add,
      exchange: undefined,
      store,
      dataProvider,
      askWhenAmbiguous: true,
      failure: ambiguityFailure,
      onRetry,
      onProgress,
      dryRun,
      // A saved alias of a holding is the holding's own record, as for the single add.
      add: (ticker) => withCollectionMembership(resolveCollectionTicker(ticker, getTickers(), kind, id), kind, "add", id),
      member: (ticker) => (kind === "watchlist" ? ticker.metadata.watchlists : ticker.metadata.portfolios).includes(id),
    });
    return { rows };
  } finally {
    if (saved.length > 0 || Object.keys(formulas.rows).length > 0) onSaved?.(saved, formulas.rows);
  }
}

/**
 * A symbol typed to add on its own that a pasted list would leave for a
 * choice (`typedSymbolChoice`: its company moved or merged away, the match is
 * abroad while the symbol names a US listing, or it stopped trading) is not
 * added either. The notice says why, and what to add instead or to keep the
 * match; `refused` says it did. One listed only abroad is added, and `abroad`
 * is the line naming its venue and currency, for the add to say.
 */
export async function refuseTypedChoice(rawInput: string, deps: Pick<SharedWorkflowDeps, "tickerRepository" | "dataProvider">, notify: Notify): Promise<{ refused: boolean; abroad: string | null }> {
  const row = await typedSymbolChoice(rawInput, deps.tickerRepository, deps.dataProvider);
  if (row?.status !== "needs_choice") return { refused: false, abroad: row?.abroad ?? null };
  const message = row.message ?? symbolInputKey(row.input);
  const offers = [
    ...row.tradesAs ? [zhOnlyTemplate("{symbol} for what it trades as now", { symbol: row.tradesAs }, getLanguage())] : [],
    ...row.listing ? [zhOnlyTemplate("{symbol} to keep the match", { symbol: row.listing }, getLanguage())] : [],
  ];
  notify([/[.!?]$/.test(message) ? message : `${message}.`, ...offers.length > 0 ? [
    zhOnlyTemplate("Add {offers}.", { offers: offers.join(getLanguage() === "zh-CN" ? " 或 " : ", or ") }, getLanguage()),
  ] : []].join("\n"),
    { type: "error", duration: SKIPPED_REPORT_MS });
  return { refused: true, abroad: null };
}

/**
 * Adds every symbol of a pasted list to a watchlist in one step. Each symbol
 * resolves as `gloom watchlist add` resolves it (Gloom Cloud search and
 * quote, the venue its own quote is on), except that a symbol several listings
 * carry is never given the first: it is left out and named, for the single add
 * to ask which. One that is unknown or already listed does not stop the rest.
 * Resolves false when a list split by spaces alone may be a company's name
 * (`palo alto`) rather than symbols, and goes to search instead.
 */
export async function addPastedListToWatchlist(options: {
  commandId: CollectionCommandId;
  rawInput: string;
  list: PastedSymbolList;
  explicitTargetId?: string | null;
  activeCollectionId: string | null;
  getState: () => AppState;
  buildWorkflowDeps: () => SharedWorkflowDeps;
  pushRoute: (route: CommandBarRoute) => void;
  notify: Notify;
  closeAll: (options?: { revertThemePreview?: boolean }) => void;
}): Promise<boolean> {
  const { list, notify } = options;
  const deps = options.buildWorkflowDeps();
  // Spaces alone also separate the words of a name, which belongs to search.
  if (!list.separated && await namesOneCompany(list.symbols, deps.dataProvider)) return false;
  const read = await readPastedList(options.rawInput, deps.dataProvider);
  const symbols = read.symbols;
  const repeated = read.repeated;
  const state = options.getState();
  const known = options.explicitTargetId && state.config.watchlists.some((entry) => entry.id === options.explicitTargetId)
    ? options.explicitTargetId
    : null;
  const targetId = known
    ?? resolvePreferredCollectionTarget(state, "watchlist", options.activeCollectionId, "add", null)
    ?? resolveSoleCollectionTarget(state, "watchlist", "add", null);
  if (!targetId) {
    const targets = getCollectionTargetOptions(state, "watchlist", "add", null);
    if (targets.length === 0) {
      notify(t("No watchlists are available."), { type: "info" });
      return true;
    }
    options.pushRoute({
      kind: "picker",
      pickerId: "collection-target",
      title: tf("Add {count} tickers to Watchlist", { count: symbols.length }),
      query: "",
      selectedIdx: 0,
      hoveredIdx: null,
      options: targets.map((option) => ({
        id: option.id,
        label: option.label,
        detail: option.description,
        description: option.description,
      })),
      // The list rides along as typed, and is split again once a watchlist is chosen.
      payload: { commandId: options.commandId, kind: "watchlist", action: "add", symbol: options.rawInput },
    });
    return true;
  }

  const watchlistName = collectionDisplayNameById(state.config, targetId) ?? targetId;
  if (symbols.length > SLOW_LIST) notify(tf('Adding {count} tickers to "{name}"...', { count: symbols.length, name: watchlistName }), { type: "info" });

  const before = new Map(deps.getState().tickers);
  const { rows } = await addSymbolList({
    list: read,
    collection: { kind: "watchlist", id: targetId },
    config: state.config,
    dataProvider: deps.dataProvider,
    tickerRepository: deps.tickerRepository,
    getTickers: () => deps.getState().tickers,
    onRetry: (count, waitMs) => notify(
      zhOnlyTemplate(count === 1
        ? "Gloom Cloud refused some requests; looking {count} symbol up again in {wait} s."
        : "Gloom Cloud refused some requests; looking {count} symbols up again in {wait} s.", {
        count,
        wait: Math.round(waitMs / 1000),
      }, getLanguage()),
      { type: "info" },
    ),
    onSaved: (saved, formulas) => {
      deps.dispatch({ type: "SET_TICKERS", tickers: withSavedTickers(deps.getState().tickers, saved) });
      for (const ticker of saved) {
        const previous = before.get(ticker.metadata.ticker);
        if (!previous) deps.pluginRegistry.events.emit("ticker:added", { symbol: ticker.metadata.ticker, ticker });
      }
      const current = deps.getState();
      applyConfig(current, deps.dispatch, addWatchlistFormulas(current.config, targetId, formulas, current.tickers.values()));
    },
  });

  const report = describeListAdd(rows, { kind: "watchlist", name: watchlistName }, repeated, read.notes);
  notify(report.body, { type: report.type, duration: report.duration });
  options.closeAll({ revertThemePreview: false });
  return true;
}
