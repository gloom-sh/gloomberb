import { readFile } from "fs/promises";
import { fstatSync } from "fs";
import { splitSymbolArgLines, splitSymbolWords, stripStrayEdges, symbolInputKey, uniqueSymbols } from "./symbol-args";
import { foldTypedText } from "../utils/typed-text";
import { hasDecimalCommas, isDateCell, isFigure, isJunkCell, isNumberCell, isSheetErrorCell, protectFigureCommas, restoreFigureCommas } from "./symbol-cells";
import { endsInLegalForm, readNearMissListing, readTerminalListingCode, unknownBloombergMarket, unreadBloombergCode } from "../tickers/terminal-codes";
import { errorMessage } from "../utils/errors";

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

/** Splits text into RFC-4180-like records while ignoring unclosed stray quotes. */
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

/** Detects per-line delimiter (`\t` > `;` > `,`), ignoring commas inside numbers and edge strays. */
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

/** Parses records line-by-line, handling mixed delimiters and decimal commas. */
function readRecords(text: string): { records: string[][]; delimited: boolean } {
  const kept = splitRecords(text).filter((record) => record.replace(/[\s,;"']/g, ""));
  const sheetDecimals = headerSplitsOnTabsOrSemicolons(kept[0]);
  const lines = kept.map((record) => {
    const decimalCommas = sheetDecimals || hasDecimalCommas(record);
    const delimiter = lineDelimiter(record, decimalCommas);
    return delimiter
      ? { cells: splitCells(record, delimiter, decimalCommas), delimited: true }
      : isTerminalCodeCell(record.trim())
        ? { cells: [record.trim()], delimited: false }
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

/** True for multi-word terminal codes (`CZR US Equity`, `VOD LN`, `vow3 de`), excluding legal-form names (`SAP SE`). */
function isTerminalCodeCell(cell: string): boolean {
  return /\s/.test(cell.trim()) && !endsInLegalForm(cell)
    && (readTerminalListingCode(cell) != null || unknownBloombergMarket(cell) != null || unreadBloombergCode(cell) != null || readNearMissListing(cell) != null);
}

const NUMERIC_CODE = /^\d{4,6}$/;
const VALUE_WORD = /^(?:buy|sell|hold|long|short|neutral|overweight|underweight|outperform|underperform|yes|no|true|false|none|total)$/i;

function isGridSymbol(cell: string): boolean {
  return looksLikeSymbol(cell) && !VALUE_WORD.test(cell.trim());
}

/** Non-first column indices containing ticker/terminal-code cells and no value/figure cells. */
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

/** Multi-word cell where every token carries listing syntax (`.`, `^`, `=`, `:`, or digits). */
function isSymbolWords(cell: string): boolean {
  const words = cell.trim().split(/\s+/);
  return words.length > 1 && words.every((word) => isGridSymbol(word) && /[.^=:\d]/.test(word));
}

function numericCodeGrid(rows: readonly string[][]): boolean {
  return rows.some((cells) => cells.filter(Boolean).length > 1)
    && rows.every((cells) => cells.every((cell) => !cell || NUMERIC_CODE.test(cell.trim())));
}

const NUMERIC_LISTING = /^\d{4,6}(?:[.:][A-Za-z]{1,6})?$/;

/** True when all cells on a line are symbols/codes (numeric codes beside tickers allowed only if `codes`). */
function isSymbolsLine(cells: readonly string[], codes: boolean): boolean {
  const code = (cell: string) => NUMERIC_CODE.test(cell.trim());
  if (!codes && cells.some(code) && cells.some((cell) => !code(cell) && !isJunkCell(cell))) return false;
  return cells.every((cell) => isJunkCell(cell) || isTerminalCodeCell(cell) || isSymbolWords(cell)
    || (isGridSymbol(cell) && (!isFigure(cell) || code(cell))));
}

/** True for mixed single-entry lines (e.g. company names) alongside multi-symbol lines. */
function isRaggedList(rows: readonly string[][]): boolean {
  const lines = rows.map((cells) => cells.filter(Boolean));
  const codes = lines.some((cells) => cells.length === 1 && NUMERIC_LISTING.test(cells[0]!.trim()));
  return lines.some((cells) => cells.length > 1) && lines.every((cells) => cells.length <= 1 || isSymbolsLine(cells, codes));
}

const LIST_LINES_PER_STRAY_FIGURE = 10;

/** Strips rare stray figures (<= 1 per 10 symbol lines) so pasted lists are not misclassified as tables. */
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

const IGNORED_PREVIEW = 8;

interface SymbolText {
  symbols: string[];
  ignored: string[];
  /** Entries may contain multi-word company names or space-separated symbols. */
  entries?: true;
  /** Every populated cell is a list entry, rather than a column in a table. */
  tokens?: true;
  /** Unrecognized non-English header row that was skipped. */
  header?: string[];
  /** Each entry came from a full line (one entry per line). */
  lines?: true;
}

const MISSING_WORD = /^(?:na|nan|none|null|nil)$/i;

/** Detects an unrecognized header row whose non-first columns are all-word headers above all-numeric data. */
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
 * Extracts symbols/entries from pasted text, CSV/TSV tables (by Symbol/Name header, inferred header,
 * or first column), symbol grids, or ragged lists; strips BOM/comments and records ignored table cells.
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

function listCells(cells: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const cell of cells) counts.set(cell, (counts.get(cell) ?? 0) + 1);
  const distinct = [...counts];
  const named = distinct.slice(0, IGNORED_PREVIEW).map(([cell, count]) => count > 1 ? `${cell} (${count} times)` : cell);
  const more = distinct.length - IGNORED_PREVIEW;
  return `${named.join(distinct.some(([cell]) => cell.includes(",")) ? "; " : ", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

function cellsNoun(cells: readonly string[]): string {
  const kind = cells.every(isFigure) ? "number cell" : "cell";
  return cells.length === 1 ? `the ${kind}` : `the ${cells.length} ${kind}s`;
}

function ignoredCellsNote(ignored: readonly string[]): string | null {
  if (ignored.length === 0) return null;
  return `Read the first column as symbols; ignored ${cellsNoun(ignored)} beside it: ${listCells(ignored)}.`;
}

function ignoredNumbersNote(numbers: readonly string[]): string | null {
  if (numbers.length === 0) return null;
  const dates = numbers.filter(isDateCell).length;
  return numbers.length === 1
    ? `Ignored ${numbers[0]}, a ${dates ? "date" : "number"}, not a symbol.`
    : `Ignored ${numbers.length} ${dates === numbers.length ? "dates" : dates ? "numbers and dates" : "numbers"}, not symbols: ${listCells(numbers)}.`;
}

/** Moves trailing numeric figures beside a symbol into `beside` (keeps numeric codes like `2222` among symbols). */
function withoutFigures(words: readonly string[], beside: string[]): string[] {
  const symbolAt = words.findIndex((word) => !isFigure(word) && !isJunkCell(word));
  if (symbolAt < 0) return [...words];
  const row = symbolAt === 0 && words.length > 1 && words.slice(1).every(isFigure);
  const value = (word: string, index: number) => index !== symbolAt && (isNumberCell(word) || (row && isFigure(word)));
  beside.push(...words.filter(value));
  return words.filter((word, index) => !value(word, index));
}

function typedEntries(args: readonly string[], beside: string[]): string[] {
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
  args: readonly string[];
  file?: string;
  readStdin?: () => Promise<string>;
  stdinPiped?: boolean;
  readEntries?: (entries: string[]) => Promise<string[]>;
  readEntryGroups?: (entries: string[]) => Promise<string[][]>;
  typedForms?: TypedForm[];
}

export class SymbolListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SymbolListError";
  }
}

/** Reads deduplicated symbols from CLI args, `--file`, and stdin (`-` or piped), returning notes for stripped/ignored cells. */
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
      throw new SymbolListError(code === "ENOENT" ? `No file at ${source.file}.` : `Could not read ${source.file}: ${errorMessage(error)}`);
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

/** Original input line/cell before folding, paired with its normalized `symbolInputKey`. */
export interface TypedForm {
  typed: string;
  key: string;
  /** Keeps its own output row (even if blank, `N/A`, or numeric) to stay aligned with 1-per-line sheets. */
  ownRow?: true;
}

/** Collects original typed lines (excluding `#`/`//` comments) so outputs can preserve input ordering and blanks. */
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
