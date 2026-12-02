import { readFile } from "fs/promises";
import { fstatSync } from "fs";
import { splitSymbolArgLines, splitSymbolWords, stripStrayEdges, symbolInputKey, uniqueSymbols } from "./symbol-args";
import { foldTypedText } from "../utils/typed-text";
import { hasDecimalCommas, isFigure, isJunkCell, isNumberCell, isSheetErrorCell, protectFigureCommas, restoreFigureCommas } from "./symbol-cells";
import { endsInLegalForm, readTerminalListingCode, unknownBloombergMarket, unreadBloombergCode } from "../tickers/terminal-codes";

/** Header cells that name a spreadsheet's symbol column, compared without case, spaces or punctuation. */
const SYMBOL_HEADERS = new Set(["symbol", "symbols", "ticker", "tickers", "code", "stockcode", "securitycode", "instrument"]);
/** A header naming a column of company names, read when no column names the symbols. */
const NAME_HEADERS = new Set(["name", "names", "company", "companies", "companyname", "security", "securityname", "issuer", "issuername"]);

/** One symbol as it can be typed: AAPL, $nvda, TTF.AS, SAN:EPA, BRK-B, 7203.T, ^GSPC, ES=F. */
const SYMBOL_TOKEN = /^\$?[\p{L}\p{N}^][\p{L}\p{N}.:\-^=/&]{0,23}$/u;

function headerKey(cell: string): string {
  return cell.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** A line starting with # or //, except a sheet's error value (`#REF!`), which is a cell named as not a symbol. */
function isComment(cell: string): boolean {
  return (cell.startsWith("#") && !isSheetErrorCell(cell)) || cell.startsWith("//");
}

/** Whether a quote mark at `index` closes a quoted cell: it is followed by a separator, a line end or the end. */
function closesCell(text: string, index: number): boolean {
  return /^[^\S\n]*(?:[\t,;\n]|$)/.test(text.slice(index + 1, index + 40));
}

/** Where the quoted cell opened at `index` ends, or -1 when no quote mark closes it, so the mark is only a stray. */
function closingQuote(text: string, index: number): number {
  for (let at = text.indexOf("\"", index + 1); at >= 0; at = text.indexOf("\"", at + 1)) {
    if (text[at + 1] === "\"") {
      at += 1;
      continue;
    }
    if (closesCell(text, at)) return at;
  }
  return -1;
}

/**
 * The records of a text: its lines, except that a quoted cell (RFC 4180)
 * may hold a line break. A quote mark opens a cell only at the start of
 * one and when a mark closes it, so a stray one never swallows the lines after it.
 */
function splitRecords(text: string): string[] {
  const records: string[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\"" && /(?:^|[\t,;])[^\S\n]*$/.test(text.slice(start, index))) {
      const end = closingQuote(text, index);
      if (end >= 0) index = end;
    } else if (char === "\n") {
      records.push(text.slice(start, index));
      start = index + 1;
    }
  }
  records.push(text.slice(start));
  return records;
}

/**
 * The separator of one line: a tab, else a semicolon, else a comma that
 * splits cells, not one inside a figure (`ED 2.582,52` is split by its space,
 * `CNX;1.899,21` by its semicolon). Null for a line split by spaces. A
 * separator at either end is a stray (`UPST;`), named when the cell is read.
 * `decimalCommas` says whether a comma between plain digits is a decimal one.
 */
function lineDelimiter(record: string, decimalCommas: boolean): string | null {
  const bare = protectFigureCommas(record, decimalCommas).replace(/^[\s,;]+|[\s,;]+$/g, "").replace(/"(?:[^"]|"")*"/g, "");
  return ["\t", ";", ","].find((delimiter) => bare.includes(delimiter)) ?? null;
}

/** The cells of a line split by `delimiter`; a quoted cell may hold the delimiter and doubled quotes. */
function splitCells(record: string, delimiter: string, decimalCommas: boolean): string[] {
  const text = protectFigureCommas(record, decimalCommas);
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === "\"" && text[index + 1] === "\"") {
        cell += "\"";
        index += 1;
      } else if (char === "\"") {
        quoted = false;
      } else {
        cell += char;
      }
      continue;
    }
    if (char === "\"" && !cell.trim() && closingQuote(text, index) >= 0) {
      quoted = true;
      cell = "";
    } else if (char === delimiter) {
      cells.push(cell);
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell);
  return cells.map((value) => restoreFigureCommas(value).trim());
}

/**
 * The cells of each line, each line split by its own separator
 * (`lineDelimiter`), as a list pasted from several sheets mixes them. A line
 * with no separator in a list whose other lines have one is one cell (a
 * company's name), unless a figure follows its first word (`ED 2.582,52`).
 * A comma between plain digits is a decimal comma on a line with another
 * separator, or under a header split by tabs or semicolons; otherwise it
 * splits the line (`0700,25` is a code and a weight). `delimited` says
 * whether any line had a separator.
 */
function readRecords(text: string): { records: string[][]; delimited: boolean } {
  const kept = splitRecords(text).filter((record) => record.replace(/[\s,;"']/g, ""));
  const sheetDecimals = headerSplitsOnTabsOrSemicolons(kept[0]);
  const lines = kept.map((record) => {
    const decimalCommas = sheetDecimals || hasDecimalCommas(record);
    const delimiter = lineDelimiter(record, decimalCommas);
    return delimiter
      ? { cells: splitCells(record, delimiter, decimalCommas), delimited: true }
      : { cells: record.trim().split(/\s+/), delimited: false };
  });
  const delimited = lines.some((line) => line.delimited);
  const records = lines.map(({ cells, delimited: own }) => (
    own || !delimited || cells.slice(1).some(isFigure) ? cells : [cells.join(" ")]
  ));
  return { records: records.filter((cells) => cells.some(Boolean) && !isComment(cells[0] ?? "")), delimited };
}

/** Whether a header line (one with a Symbol, Ticker, Code or Name cell) splits its cells on tabs or semicolons. */
function headerSplitsOnTabsOrSemicolons(record: string | undefined): boolean {
  if (!record) return false;
  const delimiter = lineDelimiter(record, false);
  if (delimiter !== "\t" && delimiter !== ";") return false;
  return splitCells(record, delimiter, false).map(headerKey)
    .some((key) => SYMBOL_HEADERS.has(key) || NAME_HEADERS.has(key) || key.includes("symbol") || key.includes("ticker"));
}

function looksLikeSymbol(cell: string): boolean {
  return SYMBOL_TOKEN.test(cell) && !isNumberCell(cell);
}

/**
 * A cell that is a terminal's code for one listing, spaces and all: `CZR US
 * Equity`, `1128 HK Equity`, `VOD LN`. A company's name before its legal form
 * (`SAP SE`, `SIEMENS AG`) is a name, though SE and AG are market codes too.
 */
function isTerminalCodeCell(cell: string): boolean {
  return /\s/.test(cell.trim()) && !endsInLegalForm(cell)
    && (readTerminalListingCode(cell) != null || unknownBloombergMarket(cell) != null || unreadBloombergCode(cell) != null);
}

/** A numeric exchange code as a grid holds one (`2007`, `0700`, `600519`): Hong Kong, Tokyo, Shanghai. Shorter is a quantity. */
const NUMERIC_CODE = /^\d{4,6}$/;

/** What a sheet holds beside its symbols that reads like one: a rating, a side, a flag. */
const VALUE_WORD = /^(?:buy|sell|hold|long|short|neutral|overweight|underweight|outperform|underperform|yes|no|true|false|none|total)$/i;

/** A cell a grid of symbols can hold: a symbol, never a rating or a side (`HOLD`, `BUY`). */
function isGridSymbol(cell: string): boolean {
  return looksLikeSymbol(cell) && !VALUE_WORD.test(cell.trim());
}

/**
 * The columns after the first that hold a symbol with a letter in it (or a
 * terminal's code), and nothing that is a value: a whole number there is a
 * numeric exchange code among tickers (`2007` beside `AAL`), not a value
 * beside its symbol, whose column holds numbers alone (`ED 2582`) or values
 * (`HOLD`, `100`).
 */
function symbolColumns(rows: readonly string[][]): Set<number> {
  const columns = new Set<number>();
  const values = new Set<number>();
  for (const cells of rows) {
    cells.forEach((cell, index) => {
      if (index === 0 || !cell) return;
      if (VALUE_WORD.test(cell.trim()) || (isFigure(cell) && !NUMERIC_CODE.test(cell.trim()))) values.add(index);
      else if (isTerminalCodeCell(cell) || (looksLikeSymbol(cell) && /\p{L}/u.test(cell))) columns.add(index);
    });
  }
  for (const index of values) columns.delete(index);
  return columns;
}

/**
 * A cell of symbols split by spaces in a list split by commas (`0700.hk
 * 9988.HK`, `USDJPY=X USDCHF=X`): every word carries a listing's mark (a dot,
 * a caret, `=`, `:` or a digit), which a company's name (`Apple Inc`) does not.
 */
function isSymbolWords(cell: string): boolean {
  const words = cell.trim().split(/\s+/);
  return words.length > 1 && words.every((word) => isGridSymbol(word) && /[.^=:\d]/.test(word));
}

/** A grid of numeric exchange codes alone, two or more to a row (`0700  9988`): every cell is a listing. */
function numericCodeGrid(rows: readonly string[][]): boolean {
  return rows.some((cells) => cells.filter(Boolean).length > 1)
    && rows.every((cells) => cells.every((cell) => !cell || NUMERIC_CODE.test(cell.trim())));
}

/** A numeric exchange code on a line of its own, bare or with its market: `8058`, `8058:TSE`, `7203.T`, `0700.HK`. */
const NUMERIC_LISTING = /^\d{4,6}(?:[.:][A-Za-z]{1,6})?$/;

/**
 * A line of a list that holds several entries, each a symbol: `8001.t, 8002:TSE, 8053`. Numeric codes side by side
 * are listings (`0700, 9988`), but a whole number beside a symbol is a listing only when the list's own lines are
 * numeric codes (`codes`: `8058` or `8058:TSE` on a line of its own); elsewhere it is that symbol's value, a quantity
 * or a price (`ED, 2582`, `AAPL, 1500, USD`). A shorter number, a figure, a rating or a name anywhere on the line is a
 * value too.
 */
function isSymbolsLine(cells: readonly string[], codes: boolean): boolean {
  const code = (cell: string) => NUMERIC_CODE.test(cell.trim());
  if (!codes && cells.some(code) && cells.some((cell) => !code(cell) && !isJunkCell(cell))) return false;
  return cells.every((cell) => isJunkCell(cell) || isTerminalCodeCell(cell) || isSymbolWords(cell)
    || (isGridSymbol(cell) && (!isFigure(cell) || code(cell))));
}

/**
 * A list pasted from several places, ragged as such a list is: lines of symbols split by commas (`8001.t, 8002:TSE`)
 * beside lines of one entry each, a company's name among them (`"Mitsubishi Corp"`). Every line is one entry or a
 * line of symbols (`isSymbolsLine`), and some line is several, so no line holds a name, a price or a rating beside a
 * symbol, as a table's rows do.
 */
function isRaggedList(rows: readonly string[][]): boolean {
  const lines = rows.map((cells) => cells.filter(Boolean));
  const codes = lines.some((cells) => cells.length === 1 && NUMERIC_LISTING.test(cells[0]!.trim()));
  return lines.some((cells) => cells.length > 1) && lines.every((cells) => cells.length <= 1 || isSymbolsLine(cells, codes));
}

/** A list's lines of several cells per line with a stray figure among its symbols (`withoutStrayFigures`), at most. */
const LIST_LINES_PER_STRAY_FIGURE = 10;

/**
 * A list with a stray figure on a few of its lines (`--, BADTICKER999, 1,234.50` closing a pasted list of symbols), as
 * the list it is without those figures: each such line, its figures left out, is a line of symbols, and there is at most
 * one such line to every LIST_LINES_PER_STRAY_FIGURE other lines of several cells. A table, a price or a quantity
 * beside each symbol, has no lines of symbols for the figures to stray among. Null when no line has a stray figure, or
 * too many do. The figures stay in the list, where a number is named as no symbol (`readSymbolList`).
 */
function withoutStrayFigures(rows: readonly string[][]): string[][] | null {
  const codes = rows.some((cells) => cells.filter(Boolean).length === 1 && NUMERIC_LISTING.test(cells.find(Boolean)!.trim()));
  const figure = (cell: string) => isFigure(cell) && !(codes && NUMERIC_CODE.test(cell.trim()));
  let strays = 0, lists = 0;
  const kept = rows.map((cells) => {
    const filled = cells.filter(Boolean);
    if (filled.length < 2) return cells;
    const symbols = filled.filter((cell) => !figure(cell));
    if (symbols.length === filled.length) {
      lists += 1;
      return cells;
    }
    if (symbols.length === 0 || !isSymbolsLine(symbols, codes)) return null;
    strays += 1;
    return symbols;
  });
  if (strays === 0 || kept.some((cells) => cells === null) || strays * LIST_LINES_PER_STRAY_FIGURE > lists) return null;
  return kept as string[][];
}

/** How many cells a table's ignored-cells note names before it counts the rest. */
const IGNORED_PREVIEW = 8;

/** What a file or piped text holds: its symbols in order, and the cells of a table read by one column that were left out. */
interface SymbolText {
  symbols: string[];
  /** Cells beside the symbol column of a table with no header, in reading order; empty for a list or a CSV with a header. */
  ignored: string[];
  /**
   * The symbols are a list's entries, each a line or a cell of a list split
   * by semicolons or commas, and are read as typed entries are
   * (`readNameEntries`): one with spaces is a company's name (`Altria
   * Group`), or symbols written on one line (`AAPL MSFT`).
   */
  entries?: true;
  /** Every populated cell is a list entry, rather than a column in a table. */
  tokens?: true;
  /** A first row read as a header in words no header list knows (`Hisse,Adet,Maliyet`), skipped and named. */
  header?: string[];
  /** Each symbol is a line of the text, whole: a list of one entry a line, as a sheet's column pastes. */
  lines?: true;
}

/** Words a sheet writes where a value is missing, beside the marks isJunkCell knows (`N/A`, `-`, `—`). */
const MISSING_WORD = /^(?:na|nan|none|null|nil)$/i;

/**
 * Whether the first row of a delimited table is a header in any language:
 * every cell of it a word, none a figure, over columns that turn from a word
 * there to a number on every later row that fills them (`Hisse,Adet,Maliyet`
 * over `THYAO,100,280`): two such columns, or one with no column of words
 * beside it. A row of symbols with a rating or a name beside it (`AAPL,BUY`),
 * or a grid with a numeric code in it (`AAL,czr us equity,UAL` over
 * `DAL,2007,ULCC`), is no header. A mark for a missing value (`n/a`, `-`,
 * `—`, `NA`) is a data row's, never a column's name: a first row with one is
 * no header, and one on a later row leaves its column's numbers numbers.
 */
function isWordHeader(records: readonly string[][]): boolean {
  const [first, ...rest] = records;
  if (!first || first.length < 2 || rest.length === 0) return false;
  const missing = (cell: string) => isJunkCell(cell) || MISSING_WORD.test(cell.trim());
  const word = (cell: string | undefined) =>
    !!cell && !missing(cell) && /\p{L}/u.test(cell) && !isFigure(cell) && !isNumberCell(cell);
  if (!first.every((cell) => !cell || word(cell)) || !word(first[0])) return false;
  const width = Math.max(...records.map((cells) => cells.length));
  let numbers = 0, words = 0;
  for (let index = 1; index < width; index++) {
    const below = rest.map((cells) => cells[index]).filter((cell): cell is string => !!cell && !missing(cell));
    if (!below.length) continue;
    if (word(first[index]) && below.every(isFigure)) numbers += 1;
    else if (!below.every(isFigure)) words += 1;
  }
  return numbers >= 2 || (numbers === 1 && words === 0);
}

/**
 * The symbols in a file or piped text, in order. Each line is split by its
 * own separator (`readRecords`): a tab, a semicolon, a comma that is not a
 * decimal comma, or spaces. A figure (`2.582,52`, `1,899.21`, `12%`) is never
 * a symbol, and a bare whole number beside a symbol is a value: such a cell
 * makes the list a table. A spreadsheet export reads from the column its
 * header names (Symbol, Ticker, Code), else from its Name or Company column,
 * as `entries`. Without a header, every cell is a symbol unless some column
 * after the first holds a name, a price or a weight: that table is read by
 * its first column, and the cells beside it are returned as `ignored` so the
 * command can name them. A list split by commas, spaces or newlines gives
 * every entry, even when a line of it is ragged or carries a stray separator
 * (`"BIMAS ,"`); a cell that names nothing (`N/A`, `$$$`) does not make it a
 * table, and is refused by the lookup, nor does a stray figure on a line or
 * two of a long list (`withoutStrayFigures`). So does a ragged list pasted from
 * several places: lines of symbols split by commas beside lines of one entry,
 * a company's name among them (`isRaggedList`). A list of lines gives each line whole,
 * and a list of names split by semicolons or commas (one line, or one name a
 * line) each cell, as `entries`: a line with spaces is a company's name
 * (`Altria Group`) or symbols on one line, which reading the entries tells
 * apart. Names beside other text (`Apple Inc,Technology`) are a table read by
 * its first column, its names as `entries`. A byte order mark, Windows line
 * ends, blank lines and lines starting with # or // are ignored.
 */
export function parseSymbolText(text: string): SymbolText {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const { records, delimited } = readRecords(normalized);
  if (records.length === 0) return { symbols: [], ignored: [] };
  const header = records[0]!.map(headerKey);
  const exact = header.findIndex((cell) => SYMBOL_HEADERS.has(cell));
  const column = exact >= 0 ? exact : header.findIndex((cell) => cell.includes("symbol") || cell.includes("ticker"));
  if (column >= 0) return { symbols: records.slice(1).map((cells) => cells[column] ?? "").filter(Boolean), ignored: [] };
  // Without one, a delimited export's Name or Company column holds the companies, read as typed names are.
  const nameColumn = delimited ? header.findIndex((cell) => NAME_HEADERS.has(cell)) : -1;
  if (nameColumn >= 0) return { symbols: records.slice(1).map((cells) => cells[nameColumn] ?? "").filter(Boolean), ignored: [], entries: true };
  // A header in words no list here knows (Turkish `Hisse,Adet,Maliyet`) is skipped, and the table below it read as one.
  if (delimited && isWordHeader(records)) {
    const below = records.slice(1).map((cells) => cells.join("\t")).join("\n");
    return { ...parseSymbolText(below), header: records[0]!.filter(Boolean) };
  }
  // A separator or quote mark stuck to a cell is dropped (and named) when it is read, so it does not make the list a table.
  const cleaned = records.map((cells) => cells.map((cell) => stripStrayEdges(cell).text));
  const figures = cleaned.some((cells) => cells.some((cell, index) => index > 0 && isFigure(cell)));
  // Lines split by spaces alone are entries, unless figures sit beside the symbols.
  if (!delimited && !figures) return { symbols: records.map((cells) => cells.join(" ")), ignored: [], entries: true, lines: true };
  // A grid of symbols: a terminal's code is one cell (`CZR US Equity`), and so is a numeric code among tickers (`2007`).
  const isGrid = (rows: readonly string[][]) => {
    const codes = symbolColumns(rows);
    return numericCodeGrid(rows) || rows.every((cells) => cells.every((cell, index) => (
      !cell || isJunkCell(cell) || isTerminalCodeCell(cell) || isSymbolWords(cell)
      || (isGridSymbol(cell) && (index === 0 || !isFigure(cell) || (NUMERIC_CODE.test(cell) && codes.has(index))))
    )));
  };
  // A file of lines split by commas or spaces reads as the same list typed would (`lmt, NOC ,` then `^HSI, 0700.hk 9988.HK`):
  // a cell of words is read as a typed entry is, so its symbols split.
  const spaced = cleaned.some((cells) => cells.some((cell) => !isTerminalCodeCell(cell) && isSymbolWords(cell)));
  const asGrid = { symbols: records.flat().filter(Boolean), ignored: [], tokens: true as const, ...spaced ? { entries: true as const } : {} };
  // A ragged list (lines of symbols beside a line holding a company's name) is a list, read as typed entries are.
  const asRagged = { symbols: records.flat().filter(Boolean), ignored: [], entries: true as const, tokens: true as const };
  if (isGrid(cleaned)) return asGrid;
  if (isRaggedList(cleaned)) return asRagged;
  // A stray figure on a line of a long list (a price pasted beside the last symbols) is a cell named as no symbol, not a
  // table's column: read by its first column, the list would lose every symbol beside it.
  const unstrayed = withoutStrayFigures(cleaned);
  if (unstrayed && isGrid(unstrayed)) return asGrid;
  if (unstrayed && isRaggedList(unstrayed)) return asRagged;
  // Names split by semicolons or commas, with no figures: one pasted line, or one name a line with a separator left
  // on it, is a list. A name beside a sector or any other text is a table, read by its first column below.
  const names = cleaned.some((cells) => /\s/.test(cells[0] ?? ""));
  if (!figures && (records.length === 1 || (names && cleaned.every((cells) => cells.filter(Boolean).length <= 1)))) {
    return { symbols: records.flat().filter(Boolean), ignored: [], entries: true, tokens: true };
  }
  return {
    symbols: records.map((cells) => cells[0] ?? "").filter(Boolean),
    ignored: records.flatMap((cells) => cells.slice(1)).filter(Boolean),
    // A first column of names (Apple Inc) is read as typed names are.
    ...names ? { entries: true as const } : {},
  };
}

/**
 * Cells named in a note, once each in the order first read, a repeated one
 * with its count (`2.582,52 (3 times)`), the rest counted. Split by semicolons
 * when one of them has a comma of its own (`2.582,52; 1.899,21`).
 */
function listCells(cells: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const cell of cells) counts.set(cell, (counts.get(cell) ?? 0) + 1);
  const distinct = [...counts];
  const named = distinct.slice(0, IGNORED_PREVIEW).map(([cell, count]) => count > 1 ? `${cell} (${count} times)` : cell);
  const more = distinct.length - IGNORED_PREVIEW;
  return `${named.join(distinct.some(([cell]) => cell.includes(",")) ? "; " : ", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** "the cell", "the 3 number cells": number when every one is a figure. */
function cellsNoun(cells: readonly string[]): string {
  const kind = cells.every(isFigure) ? "number cell" : "cell";
  return cells.length === 1 ? `the ${kind}` : `the ${cells.length} ${kind}s`;
}

/**
 * The note a table read by its first column gets, naming what was left out:
 * `Read the first column as symbols; ignored the 4 cells beside it: Apple
 * Inc., 336.64, Microsoft, 535.07.` Long tables name the first few and count
 * the rest. Null when nothing was ignored.
 */
function ignoredCellsNote(ignored: readonly string[]): string | null {
  if (ignored.length === 0) return null;
  return `Read the first column as symbols; ignored ${cellsNoun(ignored)} beside it: ${listCells(ignored)}.`;
}

/**
 * The one note for the numbers read where a symbol goes, typed beside a
 * symbol (`ED 2.582,52`) or on a line of their own: `Ignored 3 numbers, not
 * symbols: 2.582,52; 1.899,21; 3.594,10.`
 */
function ignoredNumbersNote(numbers: readonly string[]): string | null {
  if (numbers.length === 0) return null;
  return numbers.length === 1
    ? `Ignored ${numbers[0]}, a number, not a symbol.`
    : `Ignored ${numbers.length} numbers, not symbols: ${listCells(numbers)}.`;
}

/**
 * The entries of one line of what was typed, with the figures beside its
 * symbols moved to `beside`: a number (`2.582,52`) on a line that has a
 * symbol, and a bare whole number after a symbol when only figures follow it
 * (`ED 2582`, `AAPL 150`). A bare whole number among symbols, or alone, is a
 * code (`amd 2222 pltr`, `7203`).
 */
function withoutFigures(words: readonly string[], beside: string[]): string[] {
  const symbolAt = words.findIndex((word) => !isFigure(word) && !isJunkCell(word));
  if (symbolAt < 0) return [...words];
  const row = symbolAt === 0 && words.length > 1 && words.slice(1).every(isFigure);
  const value = (word: string, index: number) => index !== symbolAt && (isNumberCell(word) || (row && isFigure(word)));
  beside.push(...words.filter(value));
  return words.filter((word, index) => !value(word, index));
}

/**
 * The entries of typed arguments (`splitSymbolArgs`), without the figures
 * beside their symbols (`withoutFigures`), which go to `beside`. An entry with
 * spaces (`ED 2.582,52` between semicolons) loses its figures the same way.
 */
function typedEntries(args: readonly string[], beside: string[]): string[] {
  // An argument of words is one entry, read as a list's line is: `"Beyond Meat"` is a company, `"GME AMC"` two symbols.
  return args.flatMap((arg) => splitSymbolArgLines(arg, { phrases: true }).flatMap((line) => withoutFigures(line, beside)
    .map((entry) => withoutFigures(entry.split(" "), beside).join(" "))
    .filter(Boolean)));
}

/** Whether standard input is a pipe or a file rather than a terminal, so a command may read its list from it. */
function stdinIsPiped(): boolean {
  try {
    const stats = fstatSync(0);
    return stats.isFIFO() || stats.isFile();
  } catch {
    // Intentional ignore: An unavailable standard input cannot supply an optional symbol list.
    return false;
  }
}

export interface SymbolListSource {
  /** The arguments after the list name, symbols and `-` for standard input. */
  args: readonly string[];
  /** `--file <path>`. */
  file?: string;
  /** Reads standard input; injected so tests never block on it. */
  readStdin?: () => Promise<string>;
  /** Whether standard input was piped in, so a command given no symbols reads it. */
  stdinPiped?: boolean;
  /**
   * Reads the typed entries (`splitSymbolArgs`) as symbols, such as
   * `readNameEntries`, which keeps a company's name whole, and then the
   * entries of each list a file or standard input holds. Called first for
   * what was typed, even when that is nothing. Without it every entry is its
   * words, each a symbol.
   */
  readEntries?: (entries: string[]) => Promise<string[]>;
  /** Like `readEntries`, keeping the resolver's reading of each entry for occurrence-preserving output. */
  readEntryGroups?: (entries: string[]) => Promise<string[][]>;
  /** Given, gets each line of the file and standard input as typed (`TypedForm`), for a command whose rows name them. */
  typedForms?: TypedForm[];
}

export class SymbolListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SymbolListError";
  }
}

/**
 * The symbols a command was given: as arguments, from `--file`, and from
 * standard input when an argument is `-` or nothing else was given and input
 * is piped in. This is the one reader of `watchlist add`, `portfolio add`,
 * `quote`, `compare` and the command bar's pasted list. Repeats are dropped. A
 * separator stuck to a symbol in a file, or left on the end of what was typed
 * (`UPST;`), is dropped with the quote marks around it, and the cells beside
 * the symbols of a table read by its first column, or the figures typed beside
 * a symbol, are left out; `notes` names each so the command can say so, the
 * numbers in one line: a number (`2.582,52`, `1,899.21`, `12%`) is never a
 * symbol, beside one or on its own. An entry that names nothing (`N/A`, `$$$`,
 * `--`) stays in `symbols`, for the lookup to refuse without asking anything
 * (`notASymbolError`) and the command to name.
 */
export async function readSymbolList(source: SymbolListSource): Promise<{ symbols: string[]; repeated: number; notes: string[] }> {
  const readStdin = source.readStdin ?? (() => Bun.stdin.text());
  const wantsStdin = source.args.includes("-") || source.file === "-";
  const typedArgs = source.args.filter((arg) => arg !== "-");
  const figures: string[] = [];
  const entries = typedEntries(typedArgs, figures);
  const readGroups = source.readEntryGroups;
  const readEntries = async (read: string[]) => readGroups ? (await readGroups(read)).flat()
    : source.readEntries ? source.readEntries(read) : splitSymbolWords(read);
  const typed = await readEntries(entries);
  const collected = [...typed];
  // A separator left on the end of what was typed: `UPST;`, or a list that ends in a comma.
  const strays = new Set<string>(stripStrayEdges(typedArgs.join(" ")).notes);
  const ignored: string[] = [];
  const headers: string[] = [];
  const typedForms = source.typedForms ?? [];
  const lineEntry = (line: string) => stripStrayEdges(foldTypedText(line)).text.replace(/\s+/g, " ");
  const addCells = async ({ symbols, ignored: beside, entries: whole, header, lines }: SymbolText) => {
    if (header) headers.push(`Skipped the first row as a header: ${listCells(header)}.`);
    const cells = symbols.map((cell) => {
      const cleaned = stripStrayEdges(cell);
      cleaned.notes.forEach((note) => strays.add(note));
      return cleaned.text;
    }).filter(Boolean);
    // A list's lines and names are read as typed entries are: `Altria Group` stays one company.
    const groups = whole && lines && readGroups ? await readGroups(cells) : null;
    collected.push(...groups ? groups.flat() : whole ? await readEntries(cells) : cells);
    ignored.push(...beside);
    return groups && new Map(cells.map((cell, index) => [lineEntry(cell), groups[index]]));
  };
  const addText = async (text: string) => {
    const folded = foldTypedText(text);
    const parsed = parseSymbolText(folded);
    const before = collected.length;
    const readings = await addCells(parsed);
    if (!parsed.tokens) {
      for (const form of typedLines(text, !!parsed.lines)) {
        const entries = readings?.get(lineEntry(form.typed));
        if (!entries || entries.length < 2) {
          typedForms.push(form);
          continue;
        }
        const words = splitSymbolWords([form.typed]);
        entries.forEach((entry, index) => typedForms.push({
          typed: words.length === entries.length ? words[index]! : entry,
          key: symbolInputKey(entry), ownRow: true,
        }));
      }
      return;
    }
    const raw = text === folded ? parsed : parseSymbolText(text);
    const typed = raw.tokens && raw.symbols.length === parsed.symbols.length ? raw.symbols : parsed.symbols;
    const keys = new Set(collected.slice(before).map(symbolInputKey));
    for (const cell of typed) {
      const input = stripStrayEdges(cell).text;
      const key = symbolInputKey(foldTypedText(input).replace(/\s+/g, " "));
      const words = input.split(/\s+/);
      if (!keys.has(key) && words.length > 1 && words.every((word) => keys.has(symbolInputKey(foldTypedText(word))))) {
        for (const word of words) typedForms.push({ typed: word, key: symbolInputKey(foldTypedText(word)), ownRow: true });
      } else if (input) {
        typedForms.push({ typed: input, key, ownRow: true });
      }
    }
  };
  if (source.file != null && source.file !== "-") {
    if (!source.file.trim() || source.file.startsWith("--")) throw new SymbolListError("--file needs a path, such as --file symbols.csv.");
    let text: string;
    try {
      text = await readFile(source.file, "utf-8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      throw new SymbolListError(code === "ENOENT" ? `No file at ${source.file}.` : `Could not read ${source.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
    await addText(text);
  }
  if (wantsStdin || (typed.length === 0 && source.file == null && (source.stdinPiped ?? stdinIsPiped()))) {
    await addText(await readStdin());
  }
  // A number where a symbol goes (a line of prices, a typed 1.899) is left out with those typed beside a symbol.
  const numbers = [...figures, ...collected.filter(isNumberCell)];
  const notes = [ignoredCellsNote(ignored), ignoredNumbersNote(numbers)].filter((note): note is string => !!note);
  return { ...uniqueSymbols(collected.filter((symbol) => !isNumberCell(symbol))), notes: [...headers, ...strays, ...notes] };
}

/** A line of a list as typed, before full-width letters and case were folded, and the entry it reads as. */
export interface TypedForm {
  typed: string;
  /** The entry the line reads as, its repeats' key (`symbolInputKey`): `ＵＳＤＪＰＹ` and `usdjpy` are both `USDJPY`'s. */
  key: string;
  /**
   * A line of a list of one entry a line, which has a row whatever it reads as, so the rows line up with the
   * sheet's: a blank one (`typed` empty), or one no entry was read from (`N/A`, a number).
   */
  ownRow?: true;
}

/**
 * Each line of a list's text that is one entry, as typed and in order, an exact repeat too, with the key of the entry
 * it reads as: so a command can give every line its row and say which line of a sheet each row is, where several
 * were read as one entry. In a list of one entry a line (`everyLine`), every line up to the last that holds
 * anything is one, a blank line too; a comment (`# held since 2019`) is none.
 */
function typedLines(text: string, everyLine: boolean): TypedForm[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map((line) => line.trim());
  const last = lines.findLastIndex(Boolean);
  return lines.slice(0, last + 1).flatMap((typed) => {
    // The list reads a line's words with one space between them (`MC  FP Equity` is MC FP Equity), so its key does too.
    const key = symbolInputKey(stripStrayEdges(foldTypedText(typed)).text.replace(/\s+/g, " "));
    if (everyLine && !isComment(typed)) return [{ typed, key, ownRow: true as const }];
    if (!typed || !key) return [];
    return [{ typed, key }];
  });
}
