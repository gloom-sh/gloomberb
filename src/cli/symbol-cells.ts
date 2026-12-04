/**
 * What one cell of a pasted list or a typed argument is before anything is looked up: a symbol, a
 * figure (a price, a weight, a share count) or junk a sheet leaves where a value is missing (`N/A`, `--`, `$$$`).
 */

/** A sign before a figure: plus, hyphen-minus or the minus sign. */
const SIGN = "[+\\-\u2212]";
/** The currency marks a sheet writes beside an amount. */
const CURRENCY = "[$\u20ac\u00a3\u00a5\u20b9\u20a9\u20bd\u20ba\u20aa\u0e3f\u20ab\u00a2]";
const AMOUNT_SUFFIX = `(?:%|\u2030|${CURRENCY}|[pP](?![\\p{L}\\p{N}:]))`;
const DATE_CELL = /^(?:\d{4}-\d{2}-\d{2}|\d{1,2}([./-])\d{1,2}\1\d{4})$/;
/** Thousands written with an apostrophe (1'234.50) or a no-break or thin space (1 234,50). */
const GROUP_MARK = "['\u2019\u00a0\u202f\u2009]";
const FIGURE_BODY = [
  // 1,899.21 and 1,899: commas between thousands.
  "\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?",
  // 2.582,52, 1.899 and 1.234.567: dots between thousands, a decimal comma.
  "\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?",
  `\\d{1,3}(?:${GROUP_MARK}\\d{3})+(?:[.,]\\d+)?`,
  // 2,5 and 12,345, and 1234,56: a decimal comma.
  "\\d{1,3},\\d+",
  "\\d+,\\d{1,2}",
  "\\d*\\.\\d+",
  "\\d+",
].join("|");
const FIGURE = new RegExp(
  `^(?:${SIGN}?${CURRENCY}?${SIGN}?(?:${FIGURE_BODY})${AMOUNT_SUFFIX}?|\\(${CURRENCY}?(?:${FIGURE_BODY})${AMOUNT_SUFFIX}?\\))$`,
  "u",
);
/** A run of digits and the marks between them, where a comma may be a decimal comma rather than a list's separator. */
const FIGURE_RUN = new RegExp(`(?<![\\p{L}\\p{N}.])(?:${SIGN}|${CURRENCY})*\\d[\\d.,'\u2019\u00a0\u202f\u2009]*${AMOUNT_SUFFIX}?`, "gu");
/** Placeholders a sheet writes for a missing value, and its error values: N/A, n.a., #N/A, #VALUE!. */
const PLACEHOLDER = /^(?:#?n\/a|n\.a\.?|#(?:value!|ref!|div\/0!|name\?|num!|null!|spill!|calc!|getting_data))$/i;
/** Stands in for a comma inside a figure while a line is split on its separators. */
const FIGURE_COMMA = "\u0000";
/** Plain digits split by commas (`7203,10`, `5,700`): a decimal comma, or the line's separator between two codes. */
const PLAIN_COMMA_RUN = /^\d+(?:,\d+)+$/;

/**
 * A figure as a sheet or a keyboard writes it, a bare whole number (7203)
 * included: `2.582,52`, `1,899.21`, `-3.2%`, `€1.234,56`, `(1,234.56)`.
 */
export function isFigure(cell: string): boolean {
  const text = cell.trim();
  return FIGURE.test(text) || isDateCell(text);
}

export function isDateCell(cell: string): boolean {
  return DATE_CELL.test(cell.trim());
}

/**
 * A figure that is never a symbol: one with a decimal or thousands mark, a sign, a percent or a
 * currency mark (`1.899`, `2,5`, `+4`, `12%`, `$12`).
 */
export function isNumberCell(cell: string): boolean {
  const text = cell.trim();
  return isFigure(text) && !/^\d+$/.test(text);
}

/** A spreadsheet's error value (`#REF!`, `#N/A`, `#DIV/0!`): a cell the sheet could not fill, never a comment. */
export function isSheetErrorCell(cell: string): boolean {
  const text = cell.trim();
  return text.startsWith("#") && PLACEHOLDER.test(text);
}

/** A cell that names nothing: no letter or digit (`$$$`, `--`, `-`, `…`), or a placeholder for a missing value (`N/A`, `#N/A`). */
export function isJunkCell(cell: string): boolean {
  const text = cell.trim();
  return !/[\p{L}\p{N}]/u.test(text) || PLACEHOLDER.test(text);
}

/** Why a cell is not a symbol, as a lookup refuses it without asking anything; null for one that may be. */
function notASymbolReason(cell: string): string | null {
  if (isJunkCell(cell)) return "not a symbol";
  if (isDateCell(cell)) return "a date, not a symbol";
  if (isNumberCell(cell)) return "a number, not a symbol";
  return null;
}

/** An entry of a list that cannot be a symbol, refused before any lookup and never looked up again. */
export class NotASymbolError extends Error {
  constructor(readonly input: string, readonly reason: string) {
    super(`${input.trim()} is ${reason}.`);
    this.name = "NotASymbolError";
  }
}

/** `NotASymbolError` for a cell that is not a symbol, else null. */
export function notASymbolError(cell: string): NotASymbolError | null {
  const reason = notASymbolReason(cell);
  return reason ? new NotASymbolError(cell, reason) : null;
}

/**
 * Whether a comma between plain digits on a line is a decimal comma (`ED
 * 2,5`, `CNX;1899,21`): the line has another separator, a tab, a semicolon or
 * spaces between its cells. Otherwise the comma is the line's only separator
 * and splits the digits into cells, as a sheet of codes exports them
 * (`0700,25`, `7203,10`). Quoted cells and separators at the ends are not
 * counted.
 */
export function hasDecimalCommas(line: string): boolean {
  const bare = line.replace(/"(?:[^"]|"")*"/g, "\"\"").replace(/^[\s,;]+|[\s,;]+$/g, "");
  return /[\t;]/.test(bare) || /[^\s,;]\s+[^\s,;]/.test(bare);
}

/**
 * The text with each comma inside a figure swapped for a stand-in, so
 * splitting on commas leaves the figure whole; `restoreFigureCommas` puts
 * them back. A figure only a number can be (`2.582,52`, `1,899.21`, `2,5%`)
 * keeps its comma. One of plain digits (`7203,10`) keeps it only where its
 * comma is a decimal comma: `decimalCommas`, else `hasDecimalCommas` of each
 * line. A run that is no figure keeps its commas as separators.
 */
export function protectFigureCommas(text: string, decimalCommas?: boolean): string {
  if (decimalCommas == null) {
    return text.split(/(\r\n?|\n)/).map((part, index) => index % 2 === 1 ? part : protectFigureCommas(part, hasDecimalCommas(part))).join("");
  }
  return text.replace(FIGURE_RUN, (run) => {
    const body = run.replace(/[.,'\u2019]+$/, "");
    const tail = run.slice(body.length);
    const figure = body.includes(",") && isFigure(body) && (decimalCommas || !PLAIN_COMMA_RUN.test(body));
    return figure ? `${body.replaceAll(",", FIGURE_COMMA)}${tail}` : run;
  });
}

export function restoreFigureCommas(text: string): string {
  return text.replaceAll(FIGURE_COMMA, ",");
}
