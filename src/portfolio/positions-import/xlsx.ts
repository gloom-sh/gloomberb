/**
 * The first (or recognised holdings) sheet of an Excel workbook (.xlsx) as rows of cell text, for the
 * brokers whose positions page downloads only a workbook. Text cells read as
 * written, numbers in plain decimal notation (12.5, never 1.25E1), and a
 * number formatted as a date as its YYYY-MM-DD day. Formulas read as the value
 * Excel saved with them. Nothing else of the workbook is read.
 */
import { unzipSync } from "fflate";

/** The most a workbook unpacks to: a positions sheet is kilobytes, so past this it is not one. */
const MAX_UNPACKED_BYTES = 40 * 1024 * 1024;
/** Rows and columns read of the sheet: far past any positions export. */
const MAX_ROWS = 20_000;
const MAX_COLUMNS = 200;

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'" };

function decodeXml(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{2,4});/gi, (whole, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[entity] ?? whole;
  });
}

/** The longest start tag read: a cell's or a row's attributes are a few dozen characters. */
const MAX_TAG = 2048;

interface XmlElement {
  /** The start tag's attributes, as written. */
  attributes: string;
  /** What is between the start and end tags; null for a self-closing element. */
  body: string | null;
}

/**
 * The `name` elements of `xml` in order, found with indexOf so any input is
 * read in one pass: an element left unclosed ends the scan, a start tag
 * longer than any real one is passed over, and `<row/>` is an empty row that
 * takes nothing after it. Elements of the same name are not nested in the
 * parts read (rows, cells, strings, runs).
 */
function* xmlElements(xml: string, name: string): Generator<XmlElement> {
  const open = `<${name}`;
  const close = `</${name}>`;
  let at = 0;
  while (at < xml.length) {
    const start = xml.indexOf(open, at);
    if (start < 0) return;
    const next = xml.charCodeAt(start + open.length);
    // <row, not <rowBreaks: the name ends at a space, a slash or the tag's end.
    if (next !== 62 && next !== 47 && next !== 32 && next !== 9 && next !== 10 && next !== 13) {
      at = start + open.length;
      continue;
    }
    const tagEnd = xml.indexOf(">", start + open.length);
    if (tagEnd < 0) return;
    const selfClosing = xml.charCodeAt(tagEnd - 1) === 47;
    const attributes = tagEnd - start > MAX_TAG ? "" : xml.slice(start + open.length, selfClosing ? tagEnd - 1 : tagEnd);
    if (selfClosing) {
      yield { attributes, body: null };
      at = tagEnd + 1;
      continue;
    }
    const end = xml.indexOf(close, tagEnd + 1);
    if (end < 0) return;
    yield { attributes, body: xml.slice(tagEnd + 1, end) };
    at = end + close.length;
  }
}

function firstElement(xml: string, name: string): XmlElement | null {
  for (const element of xmlElements(xml, name)) return element;
  return null;
}

/** `xml` less its phonetic runs (`<rPh>`, the reading Excel keeps beside Japanese text), which are not the cell's text. */
function withoutPhonetics(xml: string): string {
  let kept = "";
  let at = 0;
  for (;;) {
    const start = xml.indexOf("<rPh", at);
    if (start < 0) return kept + xml.slice(at);
    kept += xml.slice(at, start);
    const tagEnd = xml.indexOf(">", start);
    if (tagEnd < 0) return kept;
    if (xml.charCodeAt(tagEnd - 1) === 47) {
      at = tagEnd + 1;
      continue;
    }
    const end = xml.indexOf("</rPh>", tagEnd);
    if (end < 0) return kept;
    at = end + "</rPh>".length;
  }
}

/** The text of an element's `<t>` runs: a shared string or an inline string, rich text joined, phonetic readings left out. */
function runText(xml: string): string {
  let text = "";
  for (const run of xmlElements(withoutPhonetics(xml), "t")) text += decodeXml(run.body ?? "");
  return text;
}

function attribute(attributes: string, name: string): string | null {
  const key = ` ${name}="`;
  // Attributes are separated by any whitespace; a tab or line break before the name reads as a space.
  const spaced = ` ${attributes.replace(/\s/g, " ")}`;
  const start = spaced.indexOf(key);
  if (start < 0) return null;
  const end = spaced.indexOf("\"", start + key.length);
  return end < 0 ? null : decodeXml(spaced.slice(start + key.length, end));
}

/** A1 → 0, AB7 → 27: the column of a cell reference. */
function columnIndex(reference: string): number | null {
  const letters = /^([A-Z]{1,3})\d*$/.exec(reference)?.[1];
  if (!letters) return null;
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

/** Built-in number formats that show a date (14 to 22; 45 to 47 are times without one). */
const DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22]);

/** Whether a custom number format shows a date: a day or year part outside quotes, escapes and brackets. */
function isDateFormatCode(code: string): boolean {
  return /[dy]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\.|_./g, ""));
}

/** The style indexes (`s` on a cell) whose number format is a date. */
function dateStyles(stylesXml: string | null): Set<number> {
  const styles = new Set<number>();
  if (!stylesXml) return styles;
  const customDates = new Set<number>();
  for (const format of xmlElements(stylesXml, "numFmt")) {
    const id = Number(attribute(format.attributes, "numFmtId"));
    const code = attribute(format.attributes, "formatCode") ?? "";
    if (Number.isFinite(id) && isDateFormatCode(code)) customDates.add(id);
  }
  const cellXfs = firstElement(stylesXml, "cellXfs")?.body ?? "";
  let index = 0;
  for (const xf of xmlElements(cellXfs, "xf")) {
    const id = Number(attribute(xf.attributes, "numFmtId") ?? "0");
    if (DATE_FORMAT_IDS.has(id) || customDates.has(id)) styles.add(index);
    index += 1;
  }
  return styles;
}

/** Excel's day number (1900 system) as YYYY-MM-DD. */
function serialDate(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 1 || serial > 2_958_465) return null;
  const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000);
  return date.toISOString().slice(0, 10);
}

/** A number cell's value in plain notation: Excel saves 0.000012 as 1.2E-5. */
function plainNumber(raw: string): string {
  const number = Number(raw);
  if (!Number.isFinite(number)) return raw;
  if (!/e/i.test(raw)) return raw;
  return number.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
}

function sheetPaths(files: Readonly<Record<string, Uint8Array>>, read: (path: string) => string | null): { first: string | null; holdings: string | null } {
  const workbook = read("xl/workbook.xml");
  const rels = read("xl/_rels/workbook.xml.rels");
  const paths = new Map<string, string>();
  if (rels) {
    for (const relation of xmlElements(rels, "Relationship")) {
      const id = attribute(relation.attributes, "Id");
      const target = attribute(relation.attributes, "Target") ?? "";
      const path = target.startsWith("/") ? target.slice(1) : `xl/${target}`;
      if (id && /^xl\/worksheets\/[^/]+\.xml$/.test(path) && files[path]) paths.set(id, path);
    }
  }
  const sheets = [...xmlElements(workbook ?? "", "sheet")];
  const pathOf = (sheet: (typeof sheets)[number] | undefined) => sheet ? paths.get(attribute(sheet.attributes, "r:id") ?? "") : undefined;
  const first = pathOf(sheets[0]) ?? (files["xl/worksheets/sheet1.xml"] ? "xl/worksheets/sheet1.xml"
    : Object.keys(files).find((path) => /^xl\/worksheets\/[^/]+\.xml$/.test(path)) ?? null);
  const holdings = pathOf(sheets.find((sheet) => /^holdings$/i.test(attribute(sheet.attributes, "name")?.trim() ?? ""))) ?? null;
  return { first, holdings };
}

/**
 * The rows of a workbook's recognised holdings sheet or first sheet, each cell as text, its empty cells
 * empty strings. Throws when the bytes are not a workbook.
 */
export function readPositionsWorkbook(bytes: Uint8Array, isHoldingsHeader: (row: readonly string[]) => boolean): string[][] {
  let unpacked = 0;
  const files = unzipSync(bytes, {
    filter: (file) => {
      if (!/^(?:xl\/workbook\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/sharedStrings\.xml|xl\/styles\.xml|xl\/worksheets\/[^/]+\.xml)$/.test(file.name)) return false;
      unpacked += file.originalSize;
      if (unpacked > MAX_UNPACKED_BYTES) throw new Error("the workbook is too large to be a positions export");
      return true;
    },
  });
  const decoder = new TextDecoder("utf-8");
  const read = (path: string) => files[path] ? decoder.decode(files[path]) : null;
  const { first, holdings } = sheetPaths(files, read);
  const sheet = first ? read(first) : null;
  if (!sheet) throw new Error("the workbook has no sheet");
  const shared = [...xmlElements(read("xl/sharedStrings.xml") ?? "", "si")].map((item) => runText(item.body ?? ""));
  const dates = dateStyles(read("xl/styles.xml"));
  if (holdings && holdings !== first) {
    const holdingsRows = readSheetRows(read(holdings) ?? "", shared, dates);
    if (holdingsRows.some(isHoldingsHeader)) return holdingsRows;
  }
  return readSheetRows(sheet, shared, dates);
}

function readSheetRows(sheet: string, shared: readonly string[], dates: ReadonlySet<number>): string[][] {
  const rows: string[][] = [];
  for (const row of xmlElements(sheet, "row")) {
    const number = Number(attribute(row.attributes, "r"));
    // Rows keep their place: an empty row between two is an empty line, as in the CSV the sheet saves as.
    const at = Number.isInteger(number) && number >= 1 ? number - 1 : rows.length;
    if (at >= MAX_ROWS) break;
    while (rows.length < at) rows.push([]);
    const cells: string[] = [];
    for (const cell of xmlElements(row.body ?? "", "c")) {
      const body = cell.body ?? "";
      const column = columnIndex(attribute(cell.attributes, "r") ?? "") ?? cells.length;
      if (column >= MAX_COLUMNS) continue;
      const type = attribute(cell.attributes, "t");
      const value = firstElement(body, "v")?.body ?? undefined;
      let text = "";
      if (type === "s") text = shared[Number(value)] ?? "";
      else if (type === "inlineStr") text = runText(body);
      else if (type === "str" || type === "e") text = decodeXml(value ?? "");
      else if (type === "b") text = value === "1" ? "TRUE" : value === "0" ? "FALSE" : "";
      else if (value !== undefined) {
        const style = Number(attribute(cell.attributes, "s") ?? "0");
        text = dates.has(style) ? serialDate(Number(value)) ?? plainNumber(value) : plainNumber(value);
      }
      while (cells.length < column) cells.push("");
      cells[column] = text;
    }
    rows[at] = cells;
  }
  return rows;
}
