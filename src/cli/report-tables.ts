/**
 * Reports as flat tables, for `--csv` and `--ndjson`: the columns the text
 * view shows, one row per row it shows, and values a spreadsheet can use.
 * Numbers drop the thousands commas, compact scales and units the text draws
 * (the unit moves into the header, as table CSV exports do), times are ISO,
 * and nothing is a JSON blob. CSV writes a report with several tables as
 * stacked blocks under `# section:` lines and ends with `#` lines for the
 * source, as-of, notes and errors.
 */
import { serializeCsv } from "../utils/csv";
import {
  BLANK_DISPLAY,
  DISPLAY_PLACEHOLDER,
  figureAsDrawn,
  labelWithUnit,
  parseDisplayNumber,
  type DisplayNumber,
} from "../utils/display-number";
import { isEpochMilliseconds, parseReportTime } from "../utils/utc-time";
import { dayFromText, isoFromDayText } from "../utils/day-format";
import type { ReportFreshness } from "./pane-functions/freshness";
import {
  EXPORT_DATING_COLUMNS,
  EXPORT_IDENTITY_COLUMNS,
  EXPORT_RETRIEVAL_COLUMN,
  exportDatingCells,
  exportIdentityCells,
  exportRetrievalCell,
  exportSourceLines,
  rowsDatedApart,
  withRowsDatedApart,
  type ExportIdentity,
} from "./export-source";

type CliReportValue = string | number;

/** One table of a report, as CSV and NDJSON write it. */
export interface CliReportTable {
  /** The section title; CSV names it in a `# section:` line when it writes several tables. */
  title: string;
  /** The column names the text view shows, with the unit the cells dropped. */
  columns: string[];
  /** Numbers, ISO times and text; an empty string for a missing value. */
  rows: CliReportValue[][];
  /** What this table's rows are of, where it differs from the report's: one series of a chart. */
  identity?: ExportIdentity;
  /** What each row is of where it differs from the table's: a table of metrics whose rows have different units. */
  rowIdentities?: readonly (ExportIdentity | undefined)[];
  /** Extra CSV export notes, in row order. */
  rowNotes?: readonly (string | undefined)[];
  /**
   * How many of the last `columns` the export gained after its fixed columns
   * were set (a chart leg's contract, FUT's group): they follow the fixed
   * columns and `retrieved_at`, so no column an earlier export had moves.
   */
  appendedColumns?: number;
}

export interface CliReportTables {
  tables: CliReportTable[];
  /** What CSV writes after the data as `#` lines: source and as-of, completeness, errors, notes. */
  footer: string[];
  /** What the rows are of, for the fixed columns every row ends with (`EXPORT_IDENTITY_COLUMNS`). */
  identity?: ExportIdentity;
  /**
   * The rows are statistics dated by a period and a release: every table also
   * ends with `period`, `released` and `retrieved` (`EXPORT_DATING_COLUMNS`),
   * less any it has by name, with `as_of` the release.
   */
  dated?: boolean;
  asOfScope?: "series";
}

/** A column as a report declares it: the text view draws `format(value, row)`, or the value itself. */
export interface CliReportColumn<Row = Record<string, unknown>> {
  key: string;
  /** The header as the text view prints it. */
  header: string;
  align?: "left" | "right" | "center";
  format?: (value: unknown, row: Row) => string;
  /** The row field naming the unit of a number in this column; the number then exports as it is, with that unit. */
  unitKey?: string;
  /**
   * With `unitKey`: the unit always goes to a `<header> unit` column beside
   * the figures, never into the header, so the header is the same whichever
   * rows loaded (a market cap in one currency for some peers, in another for others). `"last"`: that column
   * closes the row instead, after the fixed columns and every `exportLast` column.
   */
  unitColumn?: boolean | "last";
  /** CSV and NDJSON write the figure to the digits `format` draws (figureAsDrawn); JSON keeps it whole. */
  exportAsShown?: boolean;
  /**
   * A column the export gained after its others were set (RV's `Fwd P/E period`): it closes the row, after the
   * fixed columns and `retrieved_at` (`appendedColumns`), so no column an earlier export had moves.
   */
  exportLast?: boolean;
}

/** A label/value line of a report. `unit` names the unit of a numeric `value` when `formatted` cannot say it. */
export interface CliReportEntry {
  label: string;
  value: unknown;
  formatted?: string;
  key?: string;
  unit?: string;
}

type Cell =
  /** `unit`: what the column draws a number of this row in, so a missing figure still names its unit. */
  | { kind: "blank"; unit?: string }
  | { kind: "text"; text: string; time?: boolean }
  /** `drawn`: the value and the number the text drew for it, whose scale the whole column decides (`columnScale`). */
  | { kind: "number"; value: number; unit: string; drawn?: { value: number; display: DisplayNumber } }
  /** Text that may read as a number, once the whole column is known. */
  | { kind: "textual"; text: string };

type ResolvedCell = Exclude<Cell, { kind: "textual" }>;

interface ResolvedColumn {
  header: string;
  cells: ResolvedCell[];
  /** The unit the column draws its numbers in, for a table with no rows to say it. */
  unit?: string;
  /** The unit always has a column of its own (`unitColumn`). */
  unitColumn?: boolean;
  /** The column closes the row after the fixed columns (`exportLast`). */
  last?: boolean;
  /** Its unit column alone closes the row (`unitColumn: "last"`). */
  unitLast?: boolean;
}

const BLANK = { kind: "blank" } as const;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
// Keys whose epoch-millisecond numbers are times rather than counts or prices.
const TIME_KEY = /(?:At|Time|Timestamp|Updated|AsOf|Date)$|^(?:asOf|date|time|timestamp|updated)$/;
// A value drawn with a change beside it, "416.2 +6.4%" or "1.20 (3%)": the value is the first figure.
const CHANGE_NOTE = /^\(?[+\-\u2212]?[\d.,]+%?\)?$/;
/**
 * How a value relates to the number drawn for it: as is, as a percent of a
 * fraction, or in thousands, millions or billions named by the header.
 */
const DISPLAY_SCALES = [1, 100, 0.01, 1e-3, 1e-6, 1e-9, 1e-12, 1e3, 1e6, 1e4];
/** A figure drawn in thousands, millions, billions or trillions: `1.18M`, `-2.3B`, `$45K`. */
const COMPACT_FIGURE = /^[+\-\u2212]?[$€£¥]?\d[\d,]*(?:\.\d+)?\s?[KMBT]$/i;
// "3M" is as often a tenor as three million.
const BARE_SCALED = /^[+-]?\d+[kKMBT]$/;
// Beside "1Y" or "6W", "3M" is three months.
const TENOR = /^\d+\s*[DWQY]$/i;

/**
 * Some feeds store prices as float32, so 338.93 arrives as 338.929992676. A value
 * that is exactly a float32 reads as the shortest decimal that rounds back to it,
 * which leaves genuine doubles (never exactly float32 unless short) untouched.
 */
export function float32Shortest(value: number): number | null {
  if (Math.fround(value) !== value) return null;
  for (let digits = 1; digits <= 9; digits += 1) {
    const candidate = Number(value.toPrecision(digits));
    if (Math.fround(candidate) === value) return candidate;
  }
  return null;
}

/**
 * A number without binary floating-point noise (47.350000000000364, 0.0615 * 100,
 * a change of -1.8000000000000114), as the text view drops it and every export
 * writes it, JSON included: twelve significant digits, and on figures of ten
 * thousand or more eight decimals (a coin holding to the satoshi) as far as
 * fifteen significant digits, so an amount in the trillions keeps its cents.
 * Sub-penny prices, FX rates and yields keep every digit a source quotes.
 * Whole numbers stay as they are.
 */
export function exportNumber(value: number): number {
  if (!Number.isFinite(value) || Number.isInteger(value)) return Object.is(value, -0) ? 0 : value;
  const magnitude = Math.floor(Math.log10(Math.abs(value)));
  const rounded = float32Shortest(value) ?? (magnitude < 4
    ? Number(value.toPrecision(12))
    : Number(value.toFixed(Math.max(0, Math.min(8, 14 - magnitude)))));
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** `JSON.stringify`'s replacer for what the CLI writes as JSON: every number as `exportNumber` writes it. */
export function exportJsonValue(_key: string, value: unknown): unknown {
  return typeof value === "number" ? exportNumber(value) : value;
}

function isoInstant(time: number): string {
  return new Date(time).toISOString().replace(".000Z", "Z");
}

function text(value: string): Cell {
  return { kind: "text", text: value };
}

function time(value: string): Cell {
  return { kind: "text", text: value, time: true };
}

/** A drawn number read back. Leading zeros make a code ("0700", "000001"), not a number. */
function readDisplay(value: string): DisplayNumber | typeof BLANK_DISPLAY | null {
  const trimmed = value.trim();
  if (/^[+-]?0\d/.test(trimmed)) return null;
  return parseDisplayNumber(trimmed);
}

/**
 * The value in the units the text drew, so a fraction drawn as 6.15% exports
 * 6.15, or null when it is not what was drawn. A column that draws the value
 * with its sign turned (a short position as a negative amount) exports it as
 * drawn, every digit, not the rounded figure read back.
 */
function valueAsDrawn(value: number, drawn: DisplayNumber, scales: readonly number[] = SIGNED_SCALES): number | null {
  const scale = scales.find((entry) => fitsDrawn(value, drawn, entry));
  return scale === undefined ? null : exportNumber(value * scale);
}

/** Each display scale, then each with the sign turned, in the order a value is read by. */
const SIGNED_SCALES = [...DISPLAY_SCALES, ...DISPLAY_SCALES.map((scale) => -scale)];

/** Whether a value times a signed scale is the number drawn, to its last digit. */
function fitsDrawn(value: number, drawn: DisplayNumber, scale: number): boolean {
  return Math.abs(value * scale - Number(drawn.number)) <= drawn.step * (1 + 1e-9) + Number.EPSILON;
}

/**
 * The one scale a column's values are drawn at, decided from all of them,
 * one row's column too: a value near zero fits several (a spread of 0.0013
 * drawn "+0.1" is within a step of itself as of 100 times itself), and read
 * alone it would export at another scale than the rows beside it (0.0013
 * beside 0.8586). Of the scales most values fit, the one whose values come
 * closest to the figures drawn, in steps; the earlier in `SIGNED_SCALES` on a
 * tie. A figure drawn as 0 says nothing of the scale (0.04 drawn "0" is
 * nearer still at a hundredth of itself), so it is left out of the distance.
 * Null for a column with no value drawn as a number.
 */
function columnScale(cells: readonly Cell[]): number | null {
  const drawn = cells.flatMap((cell) => cell.kind === "number" && cell.drawn ? [cell.drawn] : []);
  let best: { scale: number; fits: number; miss: number } | null = null;
  for (const scale of SIGNED_SCALES) {
    const fitting = drawn.filter((entry) => fitsDrawn(entry.value, entry.display, scale));
    if (fitting.length === 0) continue;
    const scaled = fitting.filter(({ display }) => Number(display.number) !== 0);
    const miss = scaled.reduce((total, { value, display }) => total + Math.abs(value * scale - Number(display.number)) / display.step, 0) / Math.max(1, scaled.length);
    if (!best || fitting.length > best.fits || (fitting.length === best.fits && miss < best.miss - 1e-9)) best = { scale, fits: fitting.length, miss };
  }
  return best?.scale ?? null;
}

/** The column's cells, each value drawn as a number exported at the column's one scale where it fits it. */
function atColumnScale(cells: Cell[]): Cell[] {
  const scale = columnScale(cells);
  if (scale == null) return cells;
  return cells.map((cell) => cell.kind === "number" && cell.drawn && fitsDrawn(cell.drawn.value, cell.drawn.display, scale)
    ? { ...cell, value: exportNumber(cell.drawn.value * scale) }
    : cell);
}

function timeCell(instant: number, dateOnly: boolean, shown: string | null, raw?: string): Cell {
  if (!Number.isFinite(instant)) return shown ? { kind: "textual", text: shown } : BLANK;
  // A date the text drew from an instant (a monthly bar) stays the date it shows, day first as tables write it too.
  if (shown != null && DATE_ONLY.test(shown)) return time(shown);
  const day = shown == null ? null : dayFromText(shown);
  if (day) return time(day);
  if (raw != null && shown == null) return time(raw);
  return time(dateOnly ? new Date(instant).toISOString().slice(0, 10) : isoInstant(instant));
}

function numberCell(value: number, shown: string | null, key: string | undefined): Cell {
  if (!Number.isFinite(value)) return shown ? { kind: "textual", text: shown } : BLANK;
  if (key != null && TIME_KEY.test(key) && isEpochMilliseconds(value)) return timeCell(value, false, shown);
  if (shown == null) return { kind: "number", value: exportNumber(value), unit: "" };
  const drawn = readDisplay(shown);
  if (drawn === BLANK_DISPLAY) return BLANK;
  // "3M" drawn from 3 is a tenor or a code, not three million.
  if (drawn && BARE_SCALED.test(shown) && value === Number(shown.replace(/[kKMBT]$/, ""))) return text(shown);
  if (drawn) return { kind: "number", value: valueAsDrawn(value, drawn) ?? Number(drawn.number), unit: drawn.unit, drawn: { value, display: drawn } };
  // A time drawn as a date or a clock.
  if (isEpochMilliseconds(value)) return timeCell(value, false, shown);
  const [first, ...rest] = shown.split(/\s+/);
  const lead = rest.length > 0 && CHANGE_NOTE.test(rest.join(" ")) ? readDisplay(first!) : null;
  const scaled = lead && lead !== BLANK_DISPLAY ? valueAsDrawn(value, lead) : null;
  if (lead && lead !== BLANK_DISPLAY && scaled != null) return { kind: "number", value: scaled, unit: lead.unit, drawn: { value, display: lead } };
  return text(shown);
}

/** Text for a nested value, never JSON: `a, b` for a list, `Key: value` pairs for a record. */
function flattenValue(value: unknown, depth = 0): string {
  if (value == null) return "";
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : isoInstant(value.getTime());
  if (typeof value === "number") return Number.isFinite(value) ? String(exportNumber(value)) : "";
  if (Array.isArray(value)) {
    return value.map((item) => flattenValue(item, depth + 1)).filter(Boolean).join(depth === 0 ? "; " : ", ");
  }
  if (typeof value === "object") {
    return Object.entries(value)
      .map(([key, entry]) => [key, flattenValue(entry, depth + 1)] as const)
      .filter(([, entry]) => entry !== "")
      .map(([key, entry]) => `${key}: ${entry}`)
      .join(", ");
  }
  return String(value);
}

/** JSON text a row or a format handed over, as the flat text of what it holds; null for any other text. */
function flattenJsonText(value: string): string | null {
  if (!/^\s*[{[]/.test(value)) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed != null && typeof parsed === "object" ? flattenValue(parsed) : null;
  } catch {
    // Intentional ignore: Non-JSON display text keeps its original formatting.
    return null;
  }
}

/** A cell from its value and, when the column formats it, the text it draws. */
function exportCell(raw: unknown, display: string | null, key?: string): Cell {
  const shown = display?.trim() ?? null;
  if (shown != null && (shown === "" || DISPLAY_PLACEHOLDER.test(shown))) return BLANK;
  const json = flattenJsonText(shown ?? (typeof raw === "string" ? raw : ""));
  if (json != null) return json ? text(json) : BLANK;
  if (raw instanceof Date) return timeCell(raw.getTime(), false, shown);
  if (typeof raw === "number") return numberCell(raw, shown, key);
  if (typeof raw === "string") {
    const value = raw.trim();
    const reportTime = parseReportTime(value);
    if (reportTime) return timeCell(reportTime.time, reportTime.dateOnly, shown, value);
    const drawn = shown ?? value;
    return drawn === "" || DISPLAY_PLACEHOLDER.test(drawn) ? BLANK : { kind: "textual", text: drawn };
  }
  if (typeof raw === "boolean") return text(shown ?? String(raw));
  if (raw == null) return shown == null ? BLANK : { kind: "textual", text: shown };
  if (shown != null) return { kind: "textual", text: shown };
  const flat = flattenValue(raw);
  return flat ? text(flat) : BLANK;
}

/**
 * Text that reads as a number becomes one; text that does not, such as a
 * range "3.75-4.00%" or "N/M", stays as drawn. A bare scaled count ("-106B")
 * becomes a number only beside other figures, never in a column of tenors
 * ("3M, 6M, 1Y"). Identifier columns keep their text.
 */
function resolveColumn(header: string, column: Cell[], parseText: boolean): ResolvedColumn {
  const cells = atColumnScale(column);
  const textual = cells.flatMap((cell) => cell.kind === "textual" ? [cell] : []);
  const read = parseText ? textual.map((cell) => readDisplay(cell.text)) : [];
  const numeric = read.filter((entry): entry is DisplayNumber => entry != null && entry !== BLANK_DISPLAY);
  const bare = textual.filter((cell, index) => read[index] != null && read[index] !== BLANK_DISPLAY && BARE_SCALED.test(cell.text.trim()));
  const otherFigures = numeric.length > bare.length || cells.some((cell) => cell.kind === "number");
  const convertBare = otherFigures && !textual.some((cell) => TENOR.test(cell.text.trim()));
  let textualIndex = 0;
  return {
    header,
    cells: cells.map((cell): ResolvedCell => {
      if (cell.kind !== "textual") return cell;
      const entry = parseText ? read[textualIndex] : null;
      textualIndex += 1;
      if (entry === BLANK_DISPLAY) return BLANK;
      if (entry == null || (!convertBare && BARE_SCALED.test(cell.text.trim()))) return { kind: "text", text: cell.text };
      return { kind: "number", value: Number(entry.number), unit: entry.unit };
    }),
  };
}

/** The units a column's numbers are in, a missing figure's own among them, so the header does not change with which figures are missing. */
function numberUnits(cells: readonly ResolvedCell[]): Set<string> {
  return new Set(cells.flatMap((cell) => cell.kind === "number" ? [cell.unit] : cell.kind === "blank" && cell.unit != null ? [cell.unit] : []));
}

function cellValue(cell: ResolvedCell): CliReportValue {
  return cell.kind === "blank" ? "" : cell.kind === "number" ? cell.value : cell.text;
}

const RANGE = /^[+-]?\d[\d,]*(?:\.\d+)?\s*[-\u2013]\s*[+-]?\d[\d,]*(?:\.\d+)?$/;

/** A range drawn in the unit the header now names ("3.75-4.00%" under "Rate (%)") drops it too. */
function withoutUnit(cell: ResolvedCell, unit: string): CliReportValue {
  if (!unit || cell.kind !== "text") return cellValue(cell);
  const drawn = cell.text.trim();
  const bare = drawn.endsWith(unit) ? drawn.slice(0, -unit.length).trim()
    : drawn.startsWith(unit) ? drawn.slice(unit.length).trim()
      : null;
  return bare != null && RANGE.test(bare) ? bare.replace(/,/g, "") : cell.text;
}

// The first column of a table of metrics, one per row: `Metric, 2025, 2024` or `Indicator, Latest, Previous`.
const METRIC_LABEL = /^(?:metric|indicator|ratio|measure|statistic|line item)s?$/i;

/**
 * In a table of metrics, the columns that mix units keep one per row, and the
 * row's label names it. A symbol or a date in the first column is not a label.
 */
function rowUnits(columns: readonly ResolvedColumn[], mixed: readonly boolean[], rowCount: number): string[] | null {
  const label = columns[0];
  if (!label || mixed[0] || !METRIC_LABEL.test(label.header.trim())) return null;
  if (!label.cells.some((cell) => cell.kind === "text")) return null;
  if (label.cells.some((cell) => cell.kind === "number" || (cell.kind === "text" && cell.time))) return null;
  const units: string[] = [];
  for (let row = 0; row < rowCount; row += 1) {
    const unitsInRow = numberUnits(columns.flatMap((column, index) => mixed[index] ? [column.cells[row] ?? BLANK] : []));
    if (unitsInRow.size > 1) return null;
    units.push([...unitsInRow][0] ?? "");
  }
  return units;
}

/**
 * Numbers are bare, so their unit goes where a spreadsheet reader looks for
 * it: the header when the column has one unit, the row's label in a table of
 * metrics whose rows each have one, and otherwise a `<header> unit` column
 * beside a column that mixes them (a rate in % and a spread in bp).
 */
function assembleTable(title: string, columns: readonly ResolvedColumn[], rowCount: number, status?: StatusColumn): CliReportTable {
  const units = columns.map((column) => rowCount === 0 && column.unit != null ? new Set([column.unit]) : numberUnits(column.cells));
  const mixed = units.map((columnUnits, index) => columnUnits.size > 1 || columns[index]!.unitColumn === true);
  const byRow = mixed.some(Boolean) ? rowUnits(columns, mixed, rowCount) : null;
  type LayoutColumn = { header: string; value: (row: number) => CliReportValue };
  const columnLayout = (column: ResolvedColumn, index: number): LayoutColumn[] => {
    const columnUnits = units[index]!;
    const cell = (row: number) => cellValue(column.cells[row] ?? BLANK);
    if (index === 0 && byRow) {
      return [{ header: column.header, value: (row: number) => byRow[row] ? labelWithUnit(String(cell(row)), byRow[row]!).trim() : cell(row) }];
    }
    if (!mixed[index]) {
      const unit = [...columnUnits][0] ?? "";
      return [{ header: labelWithUnit(column.header, unit), value: (row: number) => withoutUnit(column.cells[row] ?? BLANK, unit) }];
    }
    if (byRow) return [{ header: column.header, value: cell }];
    return [
      { header: column.header, value: cell },
      {
        header: `${column.header} unit`,
        value: (row: number) => {
          const resolved = column.cells[row];
          return resolved?.kind === "number" ? resolved.unit : "";
        },
      },
    ];
  };
  const layoutOf = new Map<ResolvedColumn, LayoutColumn[]>(columns.map((column, index) => [column, columnLayout(column, index)]));
  const layout = columns.flatMap((column) => layoutOf.get(column)!);
  if (status) layout.push({ header: status.header, value: (row: number) => status.values[row] ?? "" });
  // A column the export gained later (`exportLast`) closes the row, after the status and the fixed columns; a unit
  // column it gained later still (`unitColumn: "last"`) comes after every one of those, so it is always the last one
  // and none of them moves (PF's `Avg Cost unit` after an extended session's `Pre-Market Updated`).
  const appended = [
    ...columns.flatMap((column) => column.last ? layoutOf.get(column) ?? [] : []),
    ...columns.flatMap((column) => !column.last && column.unitLast ? (layoutOf.get(column) ?? []).slice(1) : []),
  ];
  const ordered = [...layout.filter((entry) => !appended.includes(entry)), ...appended];
  return {
    title,
    columns: ordered.map((column) => column.header),
    rows: Array.from({ length: rowCount }, (_, row) => ordered.map((column) => column.value(row))),
    ...appended.length > 0 ? { appendedColumns: appended.length } : {},
  };
}

/** The `status` column a table of rows ends its own columns with: why a figure is missing, by row. */
interface StatusColumn {
  header: string;
  values: string[];
}

/**
 * A number a probe draws through a column's format, to read the unit the
 * column draws numbers in. A figure format rounds it; a format that prints
 * it whole passes values through as text and draws no figures of its own.
 */
const UNIT_PROBE = 0.1234567891;

/**
 * A row with nothing in it that a format can still read through: every
 * field, call and conversion of it is empty. For a format that reads fields of
 * the row beyond its value and would throw on an empty one.
 */
const EMPTY_ROW: unknown = (() => {
  const empty: unknown = new Proxy(function empty() {}, {
    get: (_target, key) => key === Symbol.toPrimitive ? (hint: string) => (hint === "number" ? Number.NaN : "") : empty,
    apply: () => empty,
  });
  return empty;
})();

/**
 * The unit a column draws a number of this row in (`%` for an IV, `""` for a
 * plain figure), read from what its format draws for one; null when it draws
 * no figure for one, passes the value through as it is, or throws.
 */
function drawnUnit<Row>(column: CliReportColumn<Row>, row: Row, rowUnitKey?: string): string | null {
  // A figure in the row's own unit is bare: the row's `currency_or_unit` names it.
  if (rowUnitKey && column.unitKey === rowUnitKey) return "";
  const unit = column.unitKey ? (row as Record<string, unknown> | undefined)?.[column.unitKey] : undefined;
  if (typeof unit === "string" && unit) return unit;
  if (!column.format) return null;
  try {
    const drawn = column.format(UNIT_PROBE, row);
    if (typeof drawn !== "string" || drawn.trim() === String(UNIT_PROBE)) return null;
    const read = readDisplay(drawn);
    return read && read !== BLANK_DISPLAY ? read.unit : null;
  } catch {
    // Intentional ignore: a format that cannot draw a number for this row draws no unit for it.
    return null;
  }
}

/**
 * The unit a column draws its figures in whatever the rows, read without one:
 * on an empty row, or through a row of nothing when the format throws on an
 * empty one. The same with rows and without, so a header and the table's
 * status column do not depend on what was loaded. Null for a column of text.
 */
function columnUnit<Row>(column: CliReportColumn<Row>): string | null {
  if (column.unitKey) return "";
  if (!column.format) return null;
  try {
    column.format(UNIT_PROBE, {} as Row);
    return drawnUnit(column, {} as Row);
  } catch {
    // Intentional ignore: the format reads a field an empty row lacks; read it through a row of nothing.
    return drawnUnit(column, EMPTY_ROW as Row);
  }
}

/** What a status cell says: each reason once, after the columns it is the reason for. */
function statusText(reasons: ReadonlyArray<{ header: string; text: string }>): string {
  const byText = new Map<string, string[]>();
  for (const { header, text } of reasons) byText.set(text, [...byText.get(text) ?? [], header]);
  return [...byText].map(([text, headers]) => `${headers.join(", ")}: ${text}`).join("; ");
}

const isMissing = (value: unknown) => value == null || (typeof value === "number" && !Number.isFinite(value));

// Codes a spreadsheet must not turn into numbers, even when they are digits.
const IDENTIFIER_KEY = /^(?:id|cik|code|cusip|figi|isin|symbol|ticker)$|(?:Id|Cik|Code|Cusip|Figi|Isin|Symbol|Ticker)$/;

/**
 * A table of rows under the columns the text view draws. A figure that is
 * missing still names the unit its column draws it in, so a header is the same
 * whichever figures a symbol has. With `status`, a reason the text draws in
 * place of a missing figure (`not quoted`, `under 7d`) leaves the cell empty
 * and goes to the `status` column the table ends its own columns with, so a
 * column of figures holds only numbers. Only a row whose own value is missing,
 * in a column that draws that row's figures, has a reason: text a format draws
 * from the rest of the row (a range, N/M, ATM) stays. A table has the column
 * when one of its columns draws figures through a format, read from the
 * columns alone so it is there with or without rows, and a table of text has
 * none; beside a column of its own named Status it is `value_status`.
 * `rowUnitKey` is the row field its `currency_or_unit` cell is read from: a
 * column whose `unitKey` is that field exports its figures bare under its own
 * header (`Last`, never `Last ($)` beside a franc), each row's unit named there.
 */
export function exportRowsTable<Row extends Record<string, unknown>>(
  title: string,
  columns: readonly CliReportColumn<Row>[],
  rows: readonly Row[],
  { status = false, rowUnitKey, appendedColumns = 0 }: { status?: boolean; rowUnitKey?: string; appendedColumns?: number } = {},
): CliReportTable {
  const reasons = rows.map((): Array<{ header: string; text: string }> => []);
  const units = columns.map(columnUnit);
  // Decided by the columns alone, so a table has the column, or not, whatever rows it has.
  const withStatus = status && units.some((unit) => unit != null);
  const resolved = columns.map((column, columnIndex): ResolvedColumn => {
    const rowUnits = rows.map((row) => drawnUnit(column, row, rowUnitKey));
    const values = rows.map((row) => (row as Record<string, unknown> | undefined)?.[column.key]);
    const inRowUnit = !!rowUnitKey && column.unitKey === rowUnitKey;
    const { header, cells } = resolveColumn(
      column.header,
      rows.map((row, index): Cell => {
        const unit = column.unitKey ? (row as Record<string, unknown> | undefined)?.[column.unitKey] : undefined;
        const drawn = column.format ? column.format(values[index], row) : null;
        const value = column.exportAsShown && drawn != null && typeof values[index] === "number"
          ? figureAsDrawn(values[index], drawn) : values[index];
        // A figure the text leaves out of this row (another session's print) is not one of its figures.
        const left = drawn != null && readDisplay(drawn) === BLANK_DISPLAY;
        if (!left && typeof value === "number" && Number.isFinite(value) && (inRowUnit || (typeof unit === "string" && unit))) {
          return { kind: "number", value: exportNumber(value), unit: inRowUnit ? "" : unit as string };
        }
        return exportCell(value, drawn, column.key);
      }),
      !IDENTIFIER_KEY.test(column.key),
    );
    const table: ResolvedColumn = {
      header,
      cells: cells.map((cell, index): ResolvedCell => {
        const unit = rowUnits[index];
        const blank: ResolvedCell = unit != null ? { kind: "blank", unit } : BLANK;
        if (cell.kind === "blank") return cell.unit == null ? blank : cell;
        // Text drawn in place of a figure this row does not have, where the column draws this row's figures: a reason.
        // Text drawn from the rest of the row (a range, N/M, ATM) is no figure's absence and stays.
        if (!withStatus || cell.kind !== "text" || cell.time || unit == null || !isMissing(values[index])) return cell;
        reasons[index]!.push({ header: column.header, text: cell.text });
        return blank;
      }),
    };
    const unit = units[columnIndex];
    const withUnit = unit == null ? table : { ...table, unit };
    const last = column.exportLast ? { ...withUnit, last: true } : withUnit;
    return column.unitColumn && column.unitKey && !inRowUnit
      ? { ...last, unitColumn: true, ...column.unitColumn === "last" ? { unitLast: true } : {} } : last;
  });
  const statusColumn = withStatus ? {
    header: columns.some((column) => column.header.trim().toLowerCase() === "status") ? "value_status" : "status",
    values: reasons.map(statusText),
  } : undefined;
  const table = assembleTable(title, resolved, rows.length, statusColumn);
  if (appendedColumns && statusColumn) {
    const before = table.columns.length - 1 - appendedColumns;
    const reorder = <Value,>(values: Value[]) => [...values.slice(0, before), values.at(-1)!, ...values.slice(before, -1)];
    table.columns = reorder(table.columns);
    table.rows = table.rows.map(reorder);
  }
  return appendedColumns ? { ...table, appendedColumns } : table;
}

/** Label/value lines as `Metric,Value`; a number's unit moves into its label. */
export function exportEntriesTable(title: string, entries: readonly CliReportEntry[]): CliReportTable {
  return {
    title,
    columns: ["Metric", "Value"],
    rows: entries.map((entry) => {
      if (entry.unit != null && typeof entry.value === "number" && Number.isFinite(entry.value)) {
        return [labelWithUnit(entry.label, entry.unit), exportNumber(entry.value)];
      }
      const [cell] = resolveColumn(entry.label, [exportCell(entry.value, entry.formatted ?? null, entry.key)], true).cells;
      return cell?.kind === "number"
        ? [labelWithUnit(entry.label, cell.unit), cell.value]
        : [entry.label, cellValue(cell ?? BLANK)];
    }),
  };
}

/** A table known only by the text it shows, such as a rendered pane; `instant` is the time behind a shortened one. */
export function exportTextTable(
  title: string,
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<{ text: string; instant?: string; value?: number | null; unit?: string } | undefined>>,
): CliReportTable {
  return assembleTable(title, headers.map((header, index) => resolveColumn(
    header,
    rows.map((row) => {
      const cell = row[index];
      if (!cell) return BLANK;
      if (cell.unit) return cell.value == null ? { kind: "blank", unit: cell.unit }
        : { kind: "number", value: exportNumber(cell.value), unit: cell.unit };
      // The number behind a figure drawn short (a volume of 1.18M) exports as the source gave it.
      if (cell.instant) return exportCell(cell.instant, null);
      // A day the pane draws first (`25 Nov 2026`) exports as its ISO day, as the pane's own Export CSV writes it.
      const day = isoFromDayText(cell.text);
      if (day) return exportCell(null, day);
      return exportCell(cell.value != null && COMPACT_FIGURE.test(cell.text.trim()) ? cell.value : null, cell.text);
    }),
    true,
  )), rows.length);
}

/**
 * The closing `#` lines: the text view's source and as-of line with the
 * publisher, observation date, publication time and retrieval time
 * (`exportSourceLines`), then whatever kept the report from being whole.
 */
export function reportFooterLines(input: {
  freshness?: ReportFreshness;
  /** `true`, or what is missing, such as "19 of 20 available". */
  incomplete?: boolean | string;
  /** What Gloom Pro would unlock, which is not a failure. */
  locked?: readonly string[];
  errors?: readonly string[];
  notes?: readonly string[];
}): string[] {
  return [
    ...(input.freshness ? exportSourceLines(input.freshness) : []),
    ...(input.incomplete ? [typeof input.incomplete === "string" ? `incomplete: ${input.incomplete}` : "incomplete"] : []),
    ...(input.locked ?? []).map((lock) => `pro: ${lock}`),
    ...(input.errors ?? []).map((error) => `error: ${error}`),
    ...(input.notes ?? []).map((note) => `note: ${note}`),
  ];
}

function sectionList(tables: readonly CliReportTable[]): string {
  const titles = tables.map((table) => table.title);
  return tables.length === 1
    ? `${titles[0]} (or 1)`
    : `${titles.join(", ")}, or a number from 1 to ${tables.length}`;
}

/**
 * The table `--section` names by title, in any case: the one titled so, else
 * the one whose title starts with it, as a title that carries its date does
 * (`Strikes` for `Strikes · Oct 30 '26`). A start several titles share picks
 * none.
 */
function sectionByTitle(tables: readonly CliReportTable[], wanted: string): CliReportTable | undefined {
  const name = wanted.toLowerCase();
  const titles = tables.map((table) => table.title.trim().toLowerCase());
  const exact = titles.indexOf(name);
  if (exact >= 0) return tables[exact];
  const starting = tables.filter((_, index) => titles[index]!.startsWith(name));
  if (starting.length > 1) {
    throw new Error(`"${wanted}" starts more than one section: ${starting.map((table) => table.title).join(", ")}. Give more of the title, or its number.`);
  }
  return starting[0];
}

/**
 * The report with a row for each listing a list left out (a pair with no options of its own, a listing abroad where
 * the data covers US listings only), added to its first table that has a Symbol and a status column: the symbol, its
 * reason in status, the figures empty, so every symbol asked for has a row, as `fn` help says a missing figure's
 * reason goes in status. A report with no such table is as it was.
 */
export function withRefusedRows(report: CliReportTables, refused: ReadonlyArray<{ symbol: string; reason: string }> | undefined): CliReportTables {
  if (!refused?.length) return report;
  const at = report.tables.findIndex((table) => table.columns.some((column) => column.toLowerCase() === "symbol")
    && table.columns.some((column) => column === "status" || column === "value_status"));
  if (at < 0) return report;
  const table = report.tables[at]!;
  const symbolAt = table.columns.findIndex((column) => column.toLowerCase() === "symbol");
  const statusAt = table.columns.findIndex((column) => column === "status" || column === "value_status");
  const rows = refused.map(({ symbol, reason }) => table.columns.map((_column, index) => index === symbolAt ? symbol : index === statusAt ? reason : ""));
  const rowIdentities = [...table.rowIdentities ?? table.rows.map(() => undefined), ...refused.map(({ symbol }) => ({ symbolOrSeries: symbol, asOf: null }))];
  const tables = [...report.tables];
  tables[at] = { ...table, rows: [...table.rows, ...rows], rowIdentities };
  return { ...report, tables };
}

/**
 * `--section`: one table, by its title or the start of it (any case), or its
 * 1-based position. Without a selector the report keeps every table.
 */
export function selectReportTables(report: CliReportTables, selector: string | true | undefined): CliReportTables {
  if (selector === undefined) return report;
  if (selector === true || !selector.trim()) throw new Error("--section needs a section title or number.");
  const wanted = selector.trim();
  if (report.tables.length === 0) throw new Error(`No section "${wanted}": this report has no tables.`);
  const table = /^\d+$/.test(wanted) ? report.tables[Number(wanted) - 1] : sectionByTitle(report.tables, wanted);
  if (!table) throw new Error(`No section "${wanted}". Sections: ${sectionList(report.tables)}.`);
  return { ...report, tables: [table] };
}

function commentLine(value: string): string {
  return `# ${value.replace(/\s*[\r\n]+\s*/g, " ").trim()}`;
}

/** A row whose first cell starts with `#` (a rank column) quotes it, so no reader takes the row for a comment. */
function csvLine(row: readonly unknown[]): string {
  const line = serializeCsv([row]);
  if (!line.startsWith("#")) return line;
  const first = String(row[0]);
  return `"${first}"${line.slice(first.length)}`;
}

/**
 * A table with the fixed columns after its own, every row naming what it is
 * and the source and as-of the footer cites. A fixed column the table already
 * has under the same name is left out, so its own per-row values stay the
 * only ones (CBR's `source` and `as_of`) and a reader keyed by name finds one
 * column. A table without columns stays empty.
 */
function identifiedTable(table: CliReportTable, report: CliReportTables, freshness: ReportFreshness | undefined): CliReportTable {
  if (!freshness || table.columns.length === 0) return table;
  const identity = { ...report.identity, ...table.identity };
  const identityFor = (index: number) => {
    const own = table.rowIdentities?.[index];
    return own ? { ...identity, ...own } : identity;
  };
  const added = EXPORT_IDENTITY_COLUMNS.flatMap((column, index) => table.columns.includes(column) ? [] : [index]);
  const dating = report.dated
    ? EXPORT_DATING_COLUMNS.flatMap((column, index) => table.columns.includes(column) ? [] : [index]) : [];
  // An undated row says when it was retrieved last; a dated one says it in `retrieved`.
  const retrieval = !report.dated && !table.columns.includes(EXPORT_RETRIEVAL_COLUMN);
  if (added.length === 0 && dating.length === 0 && !retrieval) return table;
  const retrieved = exportRetrievalCell(freshness);
  // Columns the export gained later close the row, after the fixed ones, so none of those moves.
  const own = table.columns.length - Math.min(table.columns.length, Math.max(0, table.appendedColumns ?? 0));
  return {
    ...table,
    columns: [...table.columns.slice(0, own), ...added.map((index) => EXPORT_IDENTITY_COLUMNS[index]!),
      ...dating.map((index) => EXPORT_DATING_COLUMNS[index]!), ...retrieval ? [EXPORT_RETRIEVAL_COLUMN] : [], ...table.columns.slice(own)],
    rows: table.rows.map((row, index) => {
      const rowIdentity = identityFor(index);
      const identityCells = exportIdentityCells(freshness, rowIdentity);
      const datingCells = exportDatingCells(freshness, rowIdentity);
      return [...row.slice(0, own), ...added.map((column) => identityCells[column]!), ...dating.map((column) => datingCells[column]!),
        ...retrieval ? [retrieved] : [], ...row.slice(own)];
    }),
  };
}

/**
 * One table writes as a plain CSV; several write as blocks, each under a
 * `# section: <title>` line, with a blank line between. The footer follows
 * the data as `#` lines after a blank line. With the `freshness` the footer
 * cites, every row ends with the fixed columns of `EXPORT_IDENTITY_COLUMNS`
 * and the retrieval time (`retrieved_at`).
 */
export function renderReportCsv(report: CliReportTables, freshness?: ReportFreshness): string {
  const marked = report.tables.length > 1;
  const tables = report.tables.map((table) => identifiedTable(table, report, freshness));
  const blocks = tables.map((table) => [
    ...(marked ? [commentLine(`section: ${table.title}`)] : []),
    ...(table.columns.length > 0 ? [[table.columns, ...table.rows].map(csvLine).join("\n")] : []),
  ].join("\n"));
  // Rows dated apart: the observation date is the newest row's, not each row's.
  const asOf = tables.flatMap((table) => {
    const at = table.columns.indexOf("as_of");
    return at < 0 ? [] : table.rows.map((row) => String(row[at] ?? ""));
  });
  const footer = freshness && rowsDatedApart(asOf) ? withRowsDatedApart(report.footer, freshness, report.asOfScope) : report.footer;
  return withCsvFooter(blocks.join("\n\n"), footer);
}

/**
 * A CSV as `withCsvFooter` writes it, split into its rows and its closing
 * lines (without their `# `): what goes to the file or pipe, where a
 * spreadsheet would read a `#` line as a row of junk, and what goes to
 * standard error beside the warnings. Every row already names its source and
 * as-of in its own columns. A section's `# section:` line stays with its rows.
 */
export function splitCsvFooter(text: string): { csv: string; footer: string[] } {
  const isComment = (line: string) => line.startsWith("# ");
  const blocks = text.split("\n\n");
  const last = blocks.at(-1) ?? "";
  const lines = last.split("\n");
  if (!last || !lines.every(isComment) || lines.some((line) => line.startsWith("# section: "))) return { csv: text, footer: [] };
  const csv = blocks.slice(0, -1).join("\n\n");
  let quoted = false;
  for (let index = 0; index < csv.length; index++) {
    if (csv[index] !== '"') continue;
    if (quoted && csv[index + 1] === '"') index++;
    else quoted = !quoted;
  }
  return quoted ? { csv: text, footer: [] } : { csv, footer: lines.map((line) => line.slice(2)) };
}

/** CSV with its closing `#` lines after a blank line. */
export function withCsvFooter(csv: string, footer: readonly string[]): string {
  return [csv, footer.map(commentLine).join("\n")].filter(Boolean).join("\n\n");
}

/**
 * One JSON object per row, keyed by column; rows of a report with several
 * tables name their section. With the report's `freshness`, every row ends
 * with the fixed fields CSV ends it with.
 */
export function renderReportNdjson(report: CliReportTables, freshness?: ReportFreshness): string {
  const tagged = report.tables.length > 1;
  return report.tables.map((table) => identifiedTable(table, report, freshness)).flatMap((table) => {
    const sectionKey = table.columns.some((column) => column.toLowerCase() === "section") ? "_section" : "section";
    return table.rows.map((row) => {
      const object: Record<string, CliReportValue | null> = tagged ? { [sectionKey]: table.title } : {};
      table.columns.forEach((column, index) => {
        const value = row[index];
        object[column] = value === undefined || value === "" ? null : value;
      });
      return JSON.stringify(object, exportJsonValue);
    });
  }).join("\n");
}
