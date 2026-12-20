/**
 * Reading back a number a table or report drew ("+1.25%", "1.20B", "$1,234.50"), so a CSV export can
 * write the number a spreadsheet uses and name the unit in its header instead of in every cell.
 */

/** What a cell draws for a missing value: a dash, a run of dashes, or the loading ellipsis. */
export const DISPLAY_PLACEHOLDER = /^(?:[-\u2013\u2014]{1,3}|\u2026|\.\.\.)$/;

/**
 * A number as a table draws it: sign, currency symbol, thousands commas, decimals, a compact scale
 * (12.3k, 1.20B) and a unit (%, x, bp, USD, or c for the cents grain futures quote in).
 */
const DISPLAY_NUMBER = /^([+-]?)([A-Z]{0,3}[$\u20ac\u00a3\u00a5\u20b9\u20a9\u20bd\u20ba\u20aa\u20ab\u0e3f])?(?=\.?\d)(\d{1,3}(?:,\d{3})+|\d*)(?:\.(\d+))?(万亿|萬億|亿|億|万|萬|[kKMBT])?(%|x|c|\u00a2| ?bps?| [A-Z]{3})?$/;

const SCALE_DIGITS: Record<string, number> = { k: 3, K: 3, M: 6, B: 9, T: 12, 万: 4, 萬: 4, 亿: 8, 億: 8, 万亿: 12, 萬億: 12 };

export interface DisplayNumber {
  /** Plain decimal text: no sign for positives, no commas, no scale letter. */
  number: string;
  /** What the column header has to name once the cells are bare numbers. */
  unit: string;
  /** The place value of the last digit drawn: 0.01 for "1.25%", 10,000,000 for "1.20B". */
  step: number;
}

export const BLANK_DISPLAY = "blank";

/** Moves the decimal point right without going through a float, so 1.23B is exactly 1230000000. */
function scaleDecimal(integer: string, fraction: string, digits: number): string {
  const whole = `${integer}${fraction.padEnd(digits, "0").slice(0, digits)}`.replace(/^0+(?=\d)/, "") || "0";
  const rest = fraction.slice(digits);
  return rest ? `${whole}.${rest}` : whole;
}

export function parseDisplayNumber(text: string): DisplayNumber | typeof BLANK_DISPLAY | null {
  // A direction arrow beside a signed move repeats the sign.
  const trimmed = text.trim().replace(/\u2212/g, "-").replace(/\s*[\u2191\u2193]$/, "");
  if (!trimmed || DISPLAY_PLACEHOLDER.test(trimmed)) return BLANK_DISPLAY;
  const match = DISPLAY_NUMBER.exec(trimmed);
  if (!match) return null;
  const [, sign, currency = "", grouped, fraction = "", scale, unitText = ""] = match;
  const integer = grouped!.replace(/,/g, "") || "0";
  const digits = scale ? SCALE_DIGITS[scale]! : 0;
  const magnitude = digits ? scaleDecimal(integer, fraction, digits) : fraction ? `${integer}.${fraction}` : integer;
  const unit = unitText.trim().replace(/^bps$/, "bp").replace(/^\u00a2$/, "c");
  return {
    number: `${sign === "-" ? "-" : ""}${magnitude}`,
    unit: [currency, unit].filter(Boolean).join(" "),
    step: 10 ** (digits - fraction.length),
  };
}

/** Adds the unit the cells dropped, unless the label already names it. */
export function labelWithUnit(label: string, unit: string): string {
  if (!unit) return label;
  // A word unit has to stand alone: "Max" does not name x.
  const named = unit === "bp" ? /\bbps?\b/i.test(label)
    : /^[A-Za-z]+$/.test(unit) ? new RegExp(`\\b${unit}\\b`, "i").test(label)
      : label.includes(unit);
  return named ? label : `${label} (${unit})`;
}

/**
 * A figure to the digits its cell draws: -315.12 for the -315.12046875 drawn
 * "-HK$315.12", -1.27 for a percent drawn "-1.27%". The figure as it is where
 * the cell draws no number, or draws it in another scale (a yield's 0.022 as
 * "+2.2bp"), so a figure is never cut to what another reading shows.
 */
export function figureAsDrawn(value: number, drawn: string): number {
  if (!Number.isFinite(value)) return value;
  const read = parseDisplayNumber(drawn);
  if (!read || read === BLANK_DISPLAY) return value;
  const shown = Number(read.number);
  return Math.abs(Math.abs(shown) - Math.abs(value)) <= (read.step / 2) * (1 + 1e-9) + Number.EPSILON
    ? Math.sign(value) * Math.abs(shown) : value;
}

/** A unit led by a currency code: `USD` of `USD bn`, `CNY` of `CNY per share`, and a code alone (`USD`, no scale). */
const CURRENCY_LED = /^([A-Z]{3})(?: (\S.*))?$/;

/**
 * The unit each row's figures are in, for a table whose columns hold figures in units that differ by row (a
 * statement's money, per-share and percent lines), from each row's units in those columns (`units[row][column]`): the
 * one a row's figures share, else undefined. Where those columns are each in a currency of their own (a statement table
 * with a currency per column: `USD bn` under one period, `CNY bn` under another), that currency is the column's, for
 * its header (`columns`), and a row's unit is what is left of its figures' (`bn`, `per share`), so a money row still
 * names its unit. A code alone (`USD`, a line not scaled) is the column's currency with nothing left: a row of them
 * has no unit beyond the headers', and one beside a scaled figure (`CNY k`) shares none, so no column's figures are
 * read in another's scale. `columns` is all undefined where the columns share their currency.
 */
export function rowAndColumnUnits(units: ReadonlyArray<ReadonlyArray<string | undefined>>): {
  rows: Array<string | undefined>;
  columns: Array<string | undefined>;
} {
  // An empty unit says nothing; past this point an empty string is what a code alone leaves (`USD`).
  const said = units.map((row) => row.map((unit) => unit || undefined));
  const currencyOf = (unit: string | undefined) => (unit ? CURRENCY_LED.exec(unit)?.[1] : undefined);
  const shared = (list: ReadonlyArray<string | undefined>) => {
    const distinct = new Set(list.filter((unit): unit is string => unit !== undefined));
    return distinct.size === 1 ? [...distinct][0] || undefined : undefined;
  };
  const columns = Array.from({ length: Math.max(0, ...said.map((row) => row.length)) }, (_, column) => {
    const currencies = new Set(said.flatMap((row) => currencyOf(row[column]) ?? []));
    return currencies.size === 1 ? [...currencies][0] : undefined;
  });
  if (new Set(columns.filter(Boolean)).size < 2) return { rows: said.map(shared), columns: columns.map(() => undefined) };
  return {
    rows: said.map((row) => shared(row.map((unit, column) => (
      unit && columns[column] && currencyOf(unit) === columns[column] ? CURRENCY_LED.exec(unit)![2] ?? "" : unit
    )))),
    columns,
  };
}
