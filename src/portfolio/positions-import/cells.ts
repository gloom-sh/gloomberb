import { readCalendarDate } from "../../utils/calendar-date";
import { normalizeHeldCurrencyCode, resolveCurrencyUnit } from "../../utils/currency-units";
import { isCurrencyCode } from "../../utils/currency-pair";

/** Why the file cannot be imported. */
export type PositionsFileProblem = "no-table" | "activity" | "too-many" | "empty" | "venues" | "scope";

export class PositionsFileError extends Error {
  constructor(message: string, readonly problem: PositionsFileProblem) {
    super(message);
    this.name = "PositionsFileError";
  }
}

/** A CUSIP where a ticker should be: a security with no ticker, which a broker's export means a bond or CD. */
export const CUSIP = /^[0-9]{3}[0-9A-Z]{5}[0-9]$/;

/** An ISIN with a character wrong, missing or added: it names a security, though not which. */
export const ISIN_LIKE = /^[A-Z]{2}[A-Z0-9]{8,10}\d$/;

export const MAX_NUMBER_CELL = 40;
export const MAX_LABEL = 60;

export function clip(text: string): string {
  return text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1).trimEnd()}…` : text;
}

/** Text without accents, lower case: Quantité, QUANTITE and quantite are one name. */
export function fold(text: string): string {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/ß/g, "ss").toLowerCase();
}

/**
 * An ISIN as written in a cell (spaces allowed): two letters, nine letters or
 * digits, and a check digit that holds. Null for anything else.
 */
export function readIsin(text: string): string | null {
  if (text.length > 20) return null;
  const code = text.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(code)) return null;
  const digits = [...code.slice(0, -1)].map((char) => /\d/.test(char) ? char : String(char.charCodeAt(0) - 55)).join("");
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    const digit = Number(digits[digits.length - 1 - index]) * (index % 2 === 0 ? 2 : 1);
    sum += digit > 9 ? digit - 9 : digit;
  }
  return (10 - (sum % 10)) % 10 === Number(code.at(-1)) ? code : null;
}

/**
 * A CUSIP as written in a cell (spaces and dashes allowed), with the leading zeros a spreadsheet takes
 * off one in all digits put back when its check digit holds. Null for anything else.
 */
export function readCusip(text: string | null | undefined): string | null {
  if (!text || text.length > 20) return null;
  const code = text.toUpperCase().replace(/[^A-Z0-9*@#]/g, "");
  if (/^[A-Z0-9*@#]{8}\d$/.test(code)) return /^0+$/.test(code) ? null : code;
  if (!/^\d{5,8}$/.test(code)) return null;
  const padded = code.padStart(9, "0");
  return checksAsCusip(padded) ? padded : null;
}

/** Whether nine digits end in the check digit of a CUSIP. */
export function checksAsCusip(code: string): boolean {
  const sum = [...code.slice(0, 8)].reduce((total, char, index) => {
    const digit = Number(char) * (index % 2 ? 2 : 1);
    return total + Math.floor(digit / 10) + digit % 10;
  }, 0);
  return (10 - (sum % 10)) % 10 === Number(code[8]);
}

/** The ISINs a CUSIP is part of: a US security's, and a Canadian one's. */
export function isinsOfCusip(cusip: string): string[] {
  return ["US", "CA"].flatMap((country) => {
    for (let check = 0; check < 10; check += 1) {
      const isin = readIsin(`${country}${cusip}${check}`);
      if (isin) return [isin];
    }
    return [];
  });
}

/** A WKN: six letters and digits, at least one a digit. */
export function readWkn(text: string): string | null {
  const code = text.trim().toUpperCase();
  return /^[A-Z0-9]{6}$/.test(code) && /\d/.test(code) ? code : null;
}

export interface CsvRecord {
  line: number;
  cells: string[];
}

/** RFC 4180 records: quoted cells may hold the delimiter, doubled quotes and line breaks. */
export function readRecords(text: string, delimiter: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let start = 1;
  const endCell = () => {
    cells.push(cell.trim());
    cell = "";
  };
  const endRecord = () => {
    endCell();
    records.push({ line: start, cells });
    cells = [];
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === "\"") {
        if (text[index + 1] === "\"") {
          cell += "\"";
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        if (char === "\n") line += 1;
        cell += char;
      }
      continue;
    }
    if (char === "\"") {
      quoted = true;
    } else if (char === delimiter) {
      endCell();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      endRecord();
      line += 1;
      start = line;
    } else {
      cell += char;
    }
  }
  if (cell || cells.length > 0) endRecord();
  return records;
}

/**
 * A number as the exports write one: `$1,234.56`, `+$1.14`, `-$2.97`,
 * `(1,234.56)`, `1,000`, `1'234.50`, `USD 1895.00`; with a decimal comma,
 * `1.234,56`, `1 234,56` and `1234,56 €`. Null for `--`, `n/a`, `Incomplete`
 * and anything else that is not a number.
 */
export function readDecimal(text: string, decimalComma: boolean): string | null {
  if (text.length > MAX_NUMBER_CELL) return null;
  let value = text.trim();
  if (!value) return null;
  // A currency's code before or after the amount (DEGIRO's USD 1895.00, 1.234,56 EUR).
  value = value.replace(/^[A-Z]{3}\s*(?=[-+(\d.,])/, "").replace(/(?<=[\d)])\s*[A-Z]{3}$/, "").trim();
  let negative = false;
  if (/^\(.*\)$/.test(value)) {
    negative = true;
    value = value.slice(1, -1).trim();
  }
  // Spaces (1 234,56, with a no-break space as French exports write it) and Swiss apostrophes group thousands.
  value = value.replace(/[$€£¥\s]/g, "").replace(/(?<=\d)['’](?=\d{3}(?!\d))/g, "");
  if (value.startsWith("+")) value = value.slice(1);
  if (value.startsWith("-")) {
    negative = !negative;
    value = value.slice(1);
  }
  if (decimalComma) {
    if (!/^\d{1,3}(?:\.\d{3})+(?:,\d+)?$|^\d*(?:,\d+)?$/.test(value)) return null;
    value = value.replace(/\./g, "").replace(",", ".");
  } else {
    if (!/^\d{1,3}(?:,\d{3})+(?:\.\d*)?$|^\d*\.?\d*$/.test(value)) return null;
    value = value.replace(/,/g, "");
  }
  if (!/\d/.test(value)) return null;
  return negative ? `-${value}` : value;
}

export function readNumber(text: string, decimalComma: boolean): number | null {
  const value = readDecimal(text, decimalComma);
  return value === null ? null : Number(value);
}

/** No date is longer: a longer cell is not one, and is not searched. */
export const MAX_DATE_CELL = 40;

/** 1/15/2025, 15/1/2025, and the day-first dashed 15-01-2025 and dotted 15.01.25 Europe writes. */
export const SLASHED_DATE = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/;

export const DAY_FIRST_DATE = /^(\d{1,2})([-.])(\d{1,2})\2(\d{2}|\d{4})$/;

/** A purchase date as YYYY-MM-DD. */
export function readFileDate(text: string, now: Date, dayFirst: boolean): string | null {
  if (text.length > MAX_DATE_CELL) return null;
  const value = text.trim().split(/\s+(?=\d{1,2}:\d{2})/)[0] ?? "";
  if (!value) return null;
  const slashed = SLASHED_DATE.exec(value);
  const european = DAY_FIRST_DATE.exec(value);
  let date: string | null;
  if (slashed) {
    const [first, second] = [Number(slashed[1]), Number(slashed[2])];
    const year = slashed[3]!.length === 2 ? 2000 + Number(slashed[3]) : Number(slashed[3]);
    const [month, day] = first > 12 || (dayFirst && second <= 12) ? [second, first] : [first, second];
    date = readCalendarDate(`${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`);
  } else if (european) {
    const year = european[4]!.length === 2 ? 2000 + Number(european[4]) : Number(european[4]);
    date = readCalendarDate(`${year}-${european[3]!.padStart(2, "0")}-${european[1]!.padStart(2, "0")}`);
  } else {
    date = readCalendarDate(value);
  }
  return date && date <= now.toISOString().slice(0, 10) ? date : null;
}

export function readCurrency(text: string): string | null {
  const raw = text.trim();
  if (!raw || raw.length > 8) return null;
  if (raw === "€") return "EUR";
  if (raw === "£") return "GBP";
  const code = normalizeHeldCurrencyCode(raw);
  // Pence (GBp, GBX) are a unit of the pound, kept as the file writes them.
  if (resolveCurrencyUnit(code).divisor !== 1) return code;
  return /^[A-Z]{3}$/.test(code) && isCurrencyCode(code) ? code : null;
}

/** Keep calculated quantities and costs at 15 significant digits. */
export function tidy(value: number): number {
  return Number(value.toPrecision(15));
}

/** Numbers only a decimal comma reads: 12,5, 0,125, 1,2345, 1.234,56, 1.234.567. */
export const DECIMAL_COMMA_ONLY = /^\d+,\d{1,2}$|^0,\d+$|^\d+,\d{4,}$|^\d{1,3}(?:\.\d{3})+,\d+$|^\d{1,3}(?:\.\d{3}){2,}$/;

/** Numbers only a decimal point reads: 12.5, 0.125, 1.2345, 1,234.56, 1,234,567. */
export const DECIMAL_POINT_ONLY = /^\d*\.\d{1,2}$|^0\.\d+$|^\d*\.\d{4,}$|^\d{1,3}(?:,\d{3})+\.\d+$|^\d{1,3}(?:,\d{3}){2,}$/;

export function numberBody(cell: string): string {
  return cell.trim().replace(/^[A-Z]{3}\s*|\s*[A-Z]{3}$/g, "").replace(/^\((.*)\)$/, "$1").replace(/[$€£¥\s'’]/g, "").replace(/^[+-]/, "");
}
