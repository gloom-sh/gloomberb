import { MISSING_VALUE } from "../../../../utils/format";
import { formatShortDate } from "../../../../utils/datetime-format";
import { utcDay } from "../../../../utils/day-format";
import type { DataTableColumn } from "../../../../components";
import { fitChartTableColumns } from "../../../../components/chart-table";
import { getTableWidth, keepUnfittedTableColumns } from "../../../../components/ui/table-layout";
import { colors } from "../../../../theme/colors";
import { compareSortValues, type SortPreference } from "../../../../utils/sort-values";
import { zonedDateTimeParts, zonedWallClockToUtcMs } from "../../../../utils/zoned-date-time";

export const MARKET_HALTS_PANE_ID = "market-halts";

/** What the halts table says with no rows: nothing halted, or a filter that hides every halt. */
export const haltsEmptyTitle = (filter: HaltFilter) => filter === "all" ? "No trading halts reported." : "No halts match this filter.";

/** Nasdaq publishes every field of this feed as America/New_York wall-clock time. */
const EXCHANGE_TIME_ZONE = "America/New_York";

export type HaltStatus = "halted" | "quote" | "resumed" | "deleted";

export interface HaltRecord {
  id: string;
  symbol: string;
  company: string;
  market: string;
  reasonCode: string;
  /** Plain-English expansion of `reasonCode`. */
  reason: string;
  haltedAt: number;
  quoteResumeAt: number | null;
  tradeResumeAt: number | null;
}

/**
 * Concise renderings of Nasdaq's trade halt codes (nasdaqtrader.com/trader.aspx?id=TradeHaltCodes),
 * shortened to fit a column while keeping the meaning intact.
 */
const HALT_REASONS: Readonly<Record<string, string>> = {
  T1: "News pending",
  T2: "News released",
  T3: "News released, resumption times set",
  T5: "Single-stock pause, 10% move",
  T6: "Extraordinary market activity",
  T7: "Quotation-only period",
  T8: "ETF halt",
  T12: "Additional info requested by Nasdaq",
  H4: "Listing non-compliance",
  H9: "Filings not current",
  H10: "SEC trading suspension",
  H11: "Regulatory concern",
  O1: "Operations halt",
  IPO1: "IPO not yet trading",
  IPOQ: "IPO released for quotation",
  IPOE: "IPO positioning window extended",
  M: "Volatility pause, listed issue",
  M1: "Corporate action",
  M2: "Quotation not available",
  LUDP: "Volatility pause",
  LUDS: "Volatility pause, straddle",
  MWC0: "Circuit breaker carried over",
  MWC1: "Market-wide circuit breaker, level 1",
  MWC2: "Market-wide circuit breaker, level 2",
  MWC3: "Market-wide circuit breaker, level 3",
  MWCQ: "Market-wide circuit breaker resumption",
  R1: "New issue available",
  R2: "Issue available",
  R4: "Qualification issues resolved",
  R9: "Filing requirements satisfied",
  C3: "Issuer news not forthcoming",
  C4: "Qualifications halt ended",
  C9: "Qualifications halt concluded",
  C11: "Halt concluded by other regulator",
  D: "Security deleted from Nasdaq/CQS",
};

export function describeHaltReason(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (!normalized) return "Reason not available";
  return HALT_REASONS[normalized] ?? `Reason code ${normalized}`;
}

function etParts(utcMs: number) {
  return zonedDateTimeParts(utcMs, EXCHANGE_TIME_ZONE);
}

function etWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond = 0,
): number {
  return zonedWallClockToUtcMs(
    EXCHANGE_TIME_ZONE,
    year,
    month,
    day,
    hour,
    minute,
    second,
    millisecond,
  );
}

/** Parse Nasdaq's "MM/DD/YYYY" date and "HH:MM:SS[.mmm]" time pair. */
export function parseEtDateTime(date: string, time: string): number | null {
  const dateMatch = date.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  const timeMatch = time.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,3}))?$/);
  if (!dateMatch || !timeMatch) return null;
  const year = Number(dateMatch[3]);
  const month = Number(dateMatch[1]);
  const day = Number(dateMatch[2]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = Number(timeMatch[3] ?? "0");
  const millisecond = Number((timeMatch[4] ?? "0").padEnd(3, "0"));
  const daysInMonth = month >= 1 && month <= 12
    ? new Date(Date.UTC(year, month, 0)).getUTCDate()
    : 0;
  if (day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) return null;
  return etWallClockToUtcMs(year, month, day, hour, minute, second, millisecond);
}

function formatEtClock(utcMs: number): string {
  const parts = etParts(utcMs);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(parts.hour)}:${pad(parts.minute)}:${pad(parts.second)}`;
}

/** The ET day, `20 Aug`, or with its year (`20 Aug 2024`) once that is not this one: the feed carries halts that are years apart. */
export function formatEtDate(utcMs: number, year = etParts(utcMs).year !== etParts(Date.now()).year): string {
  return formatShortDate(etMidnight(utcMs), { day: "2-digit", year: year ? "numeric" : false, utc: true });
}

/** The ET day as an export keeps it, `2026-08-20`. */
export function etIsoDate(utcMs: number): string {
  return utcDay(etMidnight(utcMs));
}

function etMidnight(utcMs: number): number {
  const parts = etParts(utcMs);
  return Date.UTC(parts.year, parts.month - 1, parts.day);
}

export function formatEtTime(utcMs: number | null): string {
  return utcMs == null ? MISSING_VALUE : formatEtClock(utcMs);
}

/** Resumption times usually share the halt's session, so the time alone reads cleanly. */
export function formatEtResumption(utcMs: number | null, haltedAt: number): string {
  if (utcMs == null) return MISSING_VALUE;
  const sameDay = etMidnight(utcMs) === etMidnight(haltedAt);
  return sameDay ? formatEtClock(utcMs) : `${formatEtDate(utcMs, false)} ${formatEtClock(utcMs).slice(0, 5)}`;
}

export function resolveHaltStatus(record: HaltRecord, now: number): HaltStatus {
  if (record.reasonCode === "D") return "deleted";
  if (record.tradeResumeAt != null && now >= record.tradeResumeAt) return "resumed";
  if (record.quoteResumeAt != null && now >= record.quoteResumeAt) return "quote";
  return "halted";
}

export function haltStatusLabel(status: HaltStatus): string {
  switch (status) {
    case "halted":
      return "HALTED";
    case "quote":
      return "QUOTE";
    case "resumed":
      return "RESUMED";
    case "deleted":
      return "DELETED";
  }
}

/** A halt in force in red, quoting before trading in amber; a resumed one is back to normal and takes no colour. */
export function haltStatusColor(status: HaltStatus): string {
  switch (status) {
    case "halted":
      return colors.negative;
    case "quote":
      return colors.warning;
    case "resumed":
    case "deleted":
      return colors.text;
  }
}

export type HaltFilter = "all" | "active" | "resumed" | "long-term";

const DAY_MS = 86_400_000;
/** Unresolved halts move out of the recent views at 30 elapsed days. */
const LONG_TERM_MS = 30 * DAY_MS;

/** How long a halt has kept trading stopped: to the trade resumption, or to now while it lasts. Quotes resuming do not end it. */
function haltDurationMs(record: HaltRecord, now: number): number {
  const end = record.tradeResumeAt == null ? now : Math.min(now, record.tradeResumeAt);
  return Math.max(0, end - record.haltedAt);
}

/** How long since the halt began, whether or not trading has resumed. */
function haltAgeMs(record: HaltRecord, now: number): number {
  return Math.max(0, now - record.haltedAt);
}

function formatElapsed(elapsed: number): string {
  if (elapsed >= DAY_MS) return `${Math.floor(elapsed / DAY_MS)}d`;
  if (elapsed >= 3_600_000) return `${Math.floor(elapsed / 3_600_000)}h`;
  return `${Math.floor(elapsed / 60_000)}m`;
}

/** HALTED FOR: RAIL halted 16:40 and resumed 17:15 was halted for 35m, read at any later time. */
export function formatHaltDuration(record: HaltRecord, now: number): string {
  return resolveHaltStatus(record, now) === "deleted" ? MISSING_VALUE : formatElapsed(haltDurationMs(record, now));
}

/** AGE: RAIL's 16:40 halt is 1h old at 17:45, though it lasted 35m. */
export function formatHaltAge(record: HaltRecord, now: number): string {
  return formatElapsed(haltAgeMs(record, now));
}

export const HALT_FILTERS: ReadonlyArray<{ label: string; value: HaltFilter }> = [
  { label: "All", value: "all" },
  { label: "Active", value: "active" },
  { label: "Resumed", value: "resumed" },
  { label: "Long-term", value: "long-term" },
];

export function nextHaltFilter(current: HaltFilter): HaltFilter {
  const index = HALT_FILTERS.findIndex((entry) => entry.value === current);
  return HALT_FILTERS[(index + 1) % HALT_FILTERS.length]!.value;
}

export function filterHalts(records: HaltRecord[], filter: HaltFilter, now: number): HaltRecord[] {
  return records.filter((record) => {
    const status = resolveHaltStatus(record, now);
    if (status === "deleted") return filter === "all";
    const longTerm = status !== "resumed" && now - record.haltedAt >= LONG_TERM_MS;
    if (filter === "long-term") return longTerm;
    if (filter === "resumed") return status === "resumed";
    return !longTerm && (filter === "all" || status !== "resumed");
  });
}

export type HaltColumnId =
  | "symbol"
  | "market"
  | "company"
  | "code"
  | "reason"
  | "date"
  | "age"
  | "halted"
  | "quote"
  | "trade"
  | "duration"
  | "status";

export type HaltColumn = DataTableColumn & { id: HaltColumnId };

export const HALT_SORT_COLUMN_IDS: readonly HaltColumnId[] = [
  "symbol",
  "market",
  "company",
  "code",
  "reason",
  "age",
  "halted",
  "quote",
  "trade",
  "duration",
  "status",
];

export type HaltSortPreference = SortPreference<HaltColumnId>;

/** Newest halt first: the reason anyone opens this pane. */
export const DEFAULT_HALT_SORT: HaltSortPreference = { columnId: "halted", direction: "desc" };

const COMPANY_MIN_WIDTH = 12;
const REASON_MIN_WIDTH = 16;

/** Drawn only on asking (Show All Columns), and in exports: REASON says what CODE stands for, and quoting resumes as the halt starts or as trading does. */
const EXTRA_COLUMNS: readonly HaltColumnId[] = ["code", "quote"];

/** Every column at its narrowest. */
const HALT_COLUMNS: readonly HaltColumn[] = [
  { id: "symbol", label: "SYMBOL", width: 8, align: "left" },
  // "Non NASDAQ" and "NYSE Arca" are real feed values, so MKT holds all ten cells.
  { id: "market", label: "MKT", width: 10, align: "left", omitWhenSame: true },
  { id: "company", label: "COMPANY", width: COMPANY_MIN_WIDTH, align: "left", flexGrow: 1 },
  { id: "code", label: "CODE", width: 6, align: "left", omitWhenSame: true },
  { id: "reason", label: "REASON", width: REASON_MIN_WIDTH, align: "left", flexGrow: 1 },
  { id: "date", label: "DATE ET", width: 11, align: "left", omitWhenSame: true },
  { id: "age", label: "AGE", width: 6, align: "right" },
  { id: "halted", label: "HALT ET", width: 9, align: "left" },
  // Set when quoting and trading resume: a halt still in force has neither, so a list of halts in force has no column for them.
  { id: "quote", label: "QUOTE ET", width: 12, align: "left", mayBeBlank: true, omitWhenEmpty: true },
  { id: "trade", label: "TRADE ET", width: 9, align: "left", mayBeBlank: true, omitWhenEmpty: true },
  { id: "duration", label: "HALTED FOR", width: 10, align: "right" },
  // The list is the whole feed, so one status on every row (the Active or Resumed tab) needs no column.
  { id: "status", label: "STATUS", width: 8, align: "left", omitWhenSame: true },
];

/**
 * What a narrow pane gives up first, so STATUS never scrolls out of view. MKT
 * is only the venue. Trade resumption, halt time and then the age, which
 * the date and halt time also give, go only in the narrowest panes; symbol,
 * reason, halt date, how long it was halted for and status always stay.
 */
const NARROW_DROP_ORDER: readonly HaltColumnId[] = ["market", "company", "trade", "halted", "age"];

export function buildHaltColumns(width: number): HaltColumn[] {
  const columns = keepUnfittedTableColumns(fitChartTableColumns(HALT_COLUMNS.filter((column) => !EXTRA_COLUMNS.includes(column.id)), width, NARROW_DROP_ORDER), HALT_COLUMNS);
  // The two text columns share what is left, the company a little over half: most reasons are two words.
  const spare = Math.max(0, width - 1 - getTableWidth(columns));
  const hasCompany = columns.some((column) => column.id === "company");
  const text = (hasCompany ? COMPANY_MIN_WIDTH : 0) + REASON_MIN_WIDTH + spare;
  const companyWidth = hasCompany ? Math.max(COMPANY_MIN_WIDTH, Math.floor(text * 0.55)) : 0;
  const reasonWidth = text - companyWidth;
  return columns.map((column) => {
    if (column.id === "company") return { ...column, width: companyWidth };
    if (column.id === "reason") return { ...column, width: reasonWidth };
    return { ...column };
  });
}

function haltSortValue(columnId: HaltColumnId, record: HaltRecord, now: number): string | number | null {
  switch (columnId) {
    case "symbol":
      return record.symbol;
    case "market":
      return record.market;
    case "company":
      return record.company;
    case "code":
      return record.reasonCode;
    case "reason":
      return record.reason;
    case "date":
    case "halted":
      return record.haltedAt;
    case "age":
      return haltAgeMs(record, now);
    case "duration":
      return resolveHaltStatus(record, now) === "deleted" ? null : haltDurationMs(record, now);
    case "quote":
      return record.quoteResumeAt;
    case "trade":
      return record.tradeResumeAt;
    case "status":
      return resolveHaltStatus(record, now);
  }
}

export function sortHalts(records: HaltRecord[], sort: HaltSortPreference, now: number): HaltRecord[] {
  const columnId = sort.columnId;
  if (!columnId) return records;
  return [...records].sort((a, b) => {
    const compared = compareSortValues(
      haltSortValue(columnId, a, now),
      haltSortValue(columnId, b, now),
      sort.direction,
    );
    // A stable secondary key keeps rows from shuffling between refreshes.
    return compared !== 0 ? compared : b.haltedAt - a.haltedAt;
  });
}

export function nextHaltSort(current: HaltSortPreference, columnId: string): HaltSortPreference {
  const typed = columnId as HaltColumnId;
  if (current.columnId !== typed) return { columnId: typed, direction: "asc" };
  if (current.direction === "asc") return { columnId: typed, direction: "desc" };
  return DEFAULT_HALT_SORT;
}
