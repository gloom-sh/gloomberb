import type { FinancialStatement, ResultsFillField, StatementFilingDocument } from "../types/financials";
import { safeExternalUrl } from "./external-url";
import { statementPeriodMonths } from "./financial-statements";
import { formatNumber } from "./format";

/**
 * Where one figure of a statement came from, when it was read from the
 * company's own filings (or, for an Australian year, the exchange's key
 * statistics): the period, each filing it was read from with the page, and
 * for a quarter derived from two years to date both figures and the
 * subtraction. A figure from the statements source has none: it names no
 * vendor, so it says nothing here.
 */
export interface FiledFigureSource {
  field: string;
  /** YYYY-MM-DD the column's period ends. */
  periodEnd: string;
  /** The figure the table shows: a blank or withheld line has no source. */
  value: number;
  /** "9 months to 2026-09-30 − 6 months to 2026-06-30" for a difference of two years to date; null otherwise. */
  derived: string | null;
  /** The figure itself, or the later year to date and the earlier one subtracted from it. */
  operands: FiledOperand[];
}

export interface FiledOperand {
  /** -1 for the year to date subtracted. */
  sign: 1 | -1;
  /** The months the figure covers, 0 for a balance at its end; null where the response does not say. */
  months: number | null;
  /** YYYY-MM-DD; null where the response does not say. */
  periodEnd: string | null;
  /** The figure as the filing gives it; null where the response does not carry it. */
  value: number | null;
  filing: FiledFiling | null;
  location: FiledLocation | null;
}

interface FiledFiling {
  /** What it is: "quarterly results", "interim report", "ASX key statistics". */
  name: string;
  /** Its own title; null for the exchange's page. */
  title: string | null;
  /** YYYY-MM-DD it was published, first seen or (the exchange's page) read. */
  date: string | null;
  dateLabel: "published" | "first observed" | "read";
  /** The filing, at the page where it has one; null when the response gives no link. */
  url: string | null;
}

export type FiledLocation =
  | { kind: "page"; page: number }
  | { kind: "xbrl"; concept: string; context: string }
  | { kind: "cell"; sheet: string; cell: string };

/** Lines a period's announcement gives for its length of time; every other filed line is a balance at its end. */
const FLOW_FIELDS = new Set<string>([
  "totalRevenue", "grossProfit", "operatingIncome", "netIncome", "basicEps", "eps",
  "operatingCashFlow", "capitalExpenditure", "freeCashFlow",
]);
const PER_SHARE_FIELDS = new Set<string>(["basicEps", "eps"]);

const FILING_NAMES: Record<StatementFilingDocument["kind"], string> = {
  annual_results: "annual results",
  interim_results: "interim results",
  quarterly_results: "quarterly results",
  annual_report: "annual report",
  interim_report: "interim report",
};

const DERIVED_PERIODS = /^(\d+) months to (\d{4}-\d{2}-\d{2}) − (\d+) months to (\d{4}-\d{2}-\d{2})$/;

/** A link that opens at the page: `#page=N` on the filing, which a PDF viewer opens at. */
function pageUrl(url: string | undefined, location: FiledLocation | null): string | null {
  const safe = safeExternalUrl(url);
  if (!safe) return null;
  if (location?.kind !== "page") return safe;
  return `${safe.replace(/#.*$/, "")}#page=${location.page}`;
}

function locationOf(page: number | null | undefined, line?: { xbrl?: { concept: string; context: string }; location?: { sheet: string; cell: string } }): FiledLocation | null {
  if (typeof page === "number" && Number.isInteger(page) && page > 0) return { kind: "page", page };
  if (line?.xbrl?.concept) return { kind: "xbrl", concept: line.xbrl.concept, context: line.xbrl.context };
  if (line?.location?.sheet && line.location.cell) return { kind: "cell", sheet: line.location.sheet, cell: line.location.cell };
  return null;
}

function filingOf(document: StatementFilingDocument | undefined, location: FiledLocation | null): FiledFiling | null {
  if (!document) return null;
  return {
    name: FILING_NAMES[document.kind] ?? "filing",
    title: document.title?.trim() || null,
    date: /^\d{4}-\d{2}-\d{2}/.test(document.publishedAt ?? "") ? document.publishedAt.slice(0, 10) : null,
    dateLabel: document.firstObserved ? "first observed" : "published",
    url: pageUrl(document.url, location),
  };
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * Whether figures agree with the table's: the operands' sum within rounding (a per-share
 * difference is printed to the cent). A row converted to another currency or unit after it
 * was filled no longer does, and then shows the filings without their figures.
 */
function agrees(sum: number, cell: number, field: string): boolean {
  const slack = Math.max(Math.abs(sum), Math.abs(cell)) * 1e-6 + (PER_SHARE_FIELDS.has(field) ? 0.006 : 0.5);
  return Math.abs(sum - cell) <= slack;
}

/**
 * A statement figure's source (FiledFigureSource), or null for one the
 * company's filings did not give: a line the statements source has, a
 * trailing twelve months, a line not in the row's `filledFrom.fields`, and a
 * line the table shows blank (no figure, or one the row withholds), which has
 * nothing to open. `columnMonths` is the months the column's own header
 * covers (financialColumnMonths), the length of a filed figure whose row does
 * not say its own (statementPeriodMonths). Every source `filledFrom`
 * carries degrades to what it has: a derived line without the subtracted
 * year's page or the figures (a response from before they were served)
 * names both periods and filings; an XBRL fact names its concept, a
 * spreadsheet its cell; a filing with no link is named without one.
 */
export function filedFigureSource(
  statement: Pick<FinancialStatement, "date" | "filledFrom">,
  field: string,
  columnMonths: number,
): FiledFigureSource | null {
  const fill = statement.filledFrom;
  if (!fill || statement.date === "TTM" || !/^\d{4}-\d{2}-\d{2}/.test(statement.date)) return null;
  const periodEnd = statement.date.slice(0, 10);
  const shown = (statement as unknown as Record<string, unknown>)[field];
  const withheld = (statement as { withheld?: Record<string, unknown> }).withheld;
  if (!finite(shown) || withheld?.[field]) return null;
  const cell: number = shown;
  const flow = FLOW_FIELDS.has(field);
  if (fill.source === "asx") {
    if (!(fill.fields as readonly string[]).includes(field)) return null;
    return {
      field, periodEnd, value: cell, derived: null,
      operands: [{
        sign: 1, months: flow ? columnMonths : 0, periodEnd, value: cell, location: null,
        filing: {
          name: "ASX key statistics", title: null,
          date: /^\d{4}-\d{2}-\d{2}/.test(fill.retrievedAt) ? fill.retrievedAt.slice(0, 10) : null,
          dateLabel: "read", url: safeExternalUrl(fill.page),
        },
      }],
    };
  }
  if (!(fill.fields as readonly string[]).includes(field)) return null;
  const line = fill.lines[field as ResultsFillField];
  const subtracted = line?.subtract ?? (line?.subtractDocument !== undefined ? { document: line.subtractDocument, page: null } : undefined);
  const derived = !!subtracted || (!!fill.derived && (fill.derivedFields
    ? fill.derivedFields.includes(field as ResultsFillField)
    : flow));
  if (!derived) {
    const location = locationOf(line?.page, line);
    const filed = line?.value;
    const value = finite(filed) && agrees(filed, cell, field) ? filed : null;
    return {
      field, periodEnd, value: cell, derived: null,
      operands: [{
        sign: 1, months: flow ? statementPeriodMonths(statement) ?? columnMonths : 0, periodEnd, value, location,
        filing: line ? filingOf(fill.documents[line.document], location) : null,
      }],
    };
  }
  const periods = DERIVED_PERIODS.exec(fill.derived ?? "");
  const laterLocation = locationOf(line?.page, line);
  const earlierLocation = locationOf(subtracted?.page);
  const laterValue = line?.value;
  const earlierValue = line?.subtract?.value;
  const later = finite(laterValue) ? laterValue : null;
  const earlier = finite(earlierValue) ? earlierValue : null;
  // Both figures, only where they give the table's: later less earlier.
  const figures = later !== null && earlier !== null && agrees(later - earlier, cell, field);
  return {
    field, periodEnd, value: cell, derived: fill.derived ?? null,
    operands: [
      {
        sign: 1, months: periods ? Number(periods[1]) : null, periodEnd: periods?.[2] ?? periodEnd,
        value: figures ? later : null, location: laterLocation,
        filing: line ? filingOf(fill.documents[line.document], laterLocation) : null,
      },
      {
        sign: -1, months: periods ? Number(periods[3]) : null, periodEnd: periods?.[4] ?? null,
        value: figures ? earlier : null, location: earlierLocation,
        filing: subtracted ? filingOf(fill.documents[subtracted.document], earlierLocation) : null,
      },
    ],
  };
}

/** "9 months to 2026-09-30", "at 2026-09-30"; `day` writes the date (the pane writes it day first). */
export function filedOperandPeriod(operand: Pick<FiledOperand, "months" | "periodEnd">, day: (iso: string) => string = (iso) => iso): string {
  if (!operand.periodEnd) return operand.months ? `${operand.months} months` : "";
  if (operand.months === 0) return `at ${day(operand.periodEnd)}`;
  return operand.months ? `${operand.months} months to ${day(operand.periodEnd)}` : `to ${day(operand.periodEnd)}`;
}

/** "page 12", "ifrs-full:Revenue", "BS C14"; empty where the response names no place. */
export function filedLocationText(location: FiledLocation | null): string {
  if (!location) return "";
  if (location.kind === "page") return `page ${location.page}`;
  if (location.kind === "xbrl") return location.concept;
  return `${location.sheet} ${location.cell}`;
}

/** A filed figure as a report writes it: whole units, per-share figures to their printed decimals. */
export function filedFigureText(value: number, field: string): string {
  if (PER_SHARE_FIELDS.has(field)) return String(Number(value.toFixed(6)));
  return formatNumber(value, Number.isInteger(value) ? 0 : 2);
}

/** "quarterly results published 2026-10-29, page 12": what a filing is, when it came out and where in it. */
function filedFilingText(operand: Pick<FiledOperand, "filing" | "location">, day: (iso: string) => string = (iso) => iso): string {
  const { filing } = operand;
  const where = filedLocationText(operand.location);
  if (!filing) return where;
  const when = filing.date ? ` ${filing.dateLabel} ${day(filing.date)}` : "";
  return `${filing.name}${when}${where ? `, ${where}` : ""}`;
}

/**
 * A report's line for one filed figure: "Q3 FY26 operating cash flow
 * -4,175,873,000 CNY = 3,215,590,000 for 9 months to 2026-09-30 (quarterly
 * results published 2026-10-29, page 12: <link>) less 7,391,463,000 for 6
 * months to 2026-06-30 (interim results published 2026-08-11, page 83:
 * <link>)."; a figure read as it is, "Q1 FY26 operating cash flow ... CNY
 * for 3 months to 2026-03-31 (quarterly results ..., page 11: <link>)."
 */
export function filedFigureSourceText(source: FiledFigureSource, period: string, line: string, unit: string | null = null): string {
  const operand = (part: FiledOperand, withValue: boolean) => {
    const value = withValue && part.value !== null ? `${filedFigureText(part.value, source.field)} ` : "";
    const when = filedOperandPeriod(part);
    const words = filedFilingText(part);
    const link = part.filing?.url ? `${words ? ": " : ""}${part.filing.url}` : "";
    const where = words || link ? ` (${words}${link})` : "";
    return `${value}${when ? `for ${when}` : "for a year to date"}${where}`.trim();
  };
  const figure = ` ${filedFigureText(source.value, source.field)}${unit ? ` ${unit}` : ""}`;
  const [first, second] = source.operands;
  if (!first) return `${period} ${line}${figure}.`;
  if (!second) return `${period} ${line}${figure} ${operand(first, false)}.`;
  return `${period} ${line}${figure} = ${operand(first, true)} less ${operand(second, true)}.`;
}
