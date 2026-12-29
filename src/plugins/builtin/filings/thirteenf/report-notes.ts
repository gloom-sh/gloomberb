import { t, tf } from "../../../../i18n";
import { MISSING_VALUE } from "../../../../utils/format";
import type { CrowdingRow, TickerHolderRow } from "./signals";
import { formatMoneyCompact } from "./format";
import { adjacentQuarterPeriods, formatSplitRatio } from "./model";
import type { FundDetailData, ThirteenFFilingGap, ThirteenFOtherManager, ThirteenFPeriodReport } from "./types";

/** Summary lines for the 13F text reports. */

/** The largest `--limit` the 13F report accepts. */
export const THIRTEENF_MAX_LIMIT = 200;

export const AS_FILED_VALUE = "Value (USD) as reported at period end, not today's price";

/** What a 13F filing leaves out and how late it arrives; the text reports' note and the catalog's limitation. */
export const THIRTEENF_LIMITS = "Long US-listed equity positions only: shorts, cash and most foreign stocks are absent. Filed up to 45 days after quarter end.";

/** The value basis of option rows, for exports. */
export const THIRTEENF_OPTIONS_NOTE = "CALL/PUT rows: Value and Shares are the underlying stock's (notional), not the option premium.";

/** The marker the text reports put on an option row's type, explained by `OPTION_ROWS_NOTE`. */
const OPTION_MARK = "*";
export const OPTION_ROWS_NOTE = `${OPTION_MARK} ${THIRTEENF_OPTIONS_NOTE}`;

export function isOptionType(type: unknown): boolean {
  const text = typeof type === "string" ? type.trim().toUpperCase() : "";
  return text === "CALL" || text === "PUT";
}

/** The type a ticker's holder row names after its fund: a put, a call or principal, never shares (`SH`), which nearly every row is. */
export function fundPositionType(type: unknown): string {
  const text = typeof type === "string" ? type.trim().toUpperCase() : "";
  return text === "SH" || text === MISSING_VALUE ? "" : text;
}

/** A ticker's holder as the text report prints it: the fund, then a type other than shares (`BlackRock, Inc. PUT*`). */
export function fundPositionText(fund: unknown, row: { type?: unknown }): string {
  const name = typeof fund === "string" && fund ? fund : MISSING_VALUE;
  const type = fundPositionType(row.type);
  return type ? `${name} ${markedPositionType(type)}` : name;
}

/** A position type as the text report prints it: `CALL*` for an option, which `OPTION_ROWS_NOTE` explains. */
export function markedPositionType(type: unknown): string {
  const text = typeof type === "string" && type ? type : MISSING_VALUE;
  return isOptionType(type) ? `${text}${OPTION_MARK}` : text;
}

const count = (value: number) => value.toLocaleString("en-US");

function periodText(period: string | null | undefined, previousPeriod?: string | null): string {
  if (!period) return "";
  return previousPeriod ? `Period ${period} vs ${previousPeriod}` : `Period ${period}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const DAY_MS = 86_400_000;

function calendarDay(date: string | null | undefined): Date | null {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const day = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(day.getTime()) ? day : null;
}

/** "30 Jun 2026", or "30 Jun" in `omitYear`. */
export function filingDayText(date: string, omitYear?: number): string {
  const day = calendarDay(date);
  if (!day) return date;
  const text = `${day.getUTCDate()} ${MONTHS[day.getUTCMonth()]}`;
  return day.getUTCFullYear() === omitYear ? text : `${text} ${day.getUTCFullYear()}`;
}

/**
 * A quarter read in part because the reader is not signed in, in a fund's
 * warnings: "Signed out, Gloom Cloud sends a filing's first 1,000 lines:
 * 30 Sep 2026 is 1,000 of 3,856, in the filing's order, not the largest. Sign
 * in for the whole book."
 */
export function cappedReadText(report: Pick<ThirteenFPeriodReport, "periodOfReport" | "capped">): string {
  const { loaded, entries, limit } = report.capped ?? { loaded: 0, entries: null, limit: 0 };
  return `Signed out, Gloom Cloud sends a filing's first ${count(limit)} lines: ${filingDayText(report.periodOfReport)} `
    + `is ${linesOf(loaded, entries)}, in the filing's order, not the largest. Sign in for the whole book.`;
}

/** What the footer's row keeps of {@link cappedReadText}, its longest form first; empty when no quarter was cut. */
export function cappedReadPrompt(data: Pick<FundDetailData, "latestReport" | "previousReport"> | null | undefined): string[] {
  const capped = data?.latestReport?.capped ?? data?.previousReport?.capped;
  if (!capped) return [];
  const ask = t("Sign in for all");
  return [`${tf("First {count} lines", { count: count(capped.limit) })} · ${ask}`, ask];
}

/** "1,000 of 3,856", or "its first 1,000" when the cover counts no lines: a count the filing does not state is not made up. */
function linesOf(loaded: number, entries: number | null): string {
  return entries != null ? `${count(loaded)} of ${count(entries)}` : `its first ${count(loaded)}`;
}

/**
 * What a fund's holdings say before their table when a quarter was read in
 * part (cappedReadText): the lines shown are not the fund's largest, and QoQ
 * and Est P&L stay blank until both quarters load whole. Null when neither
 * was cut.
 */
export function cappedHoldingsText(data: Pick<FundDetailData, "latestReport" | "previousReport" | "latestForm" | "previousForm">): string | null {
  const latest = data.latestReport?.capped;
  const compared = adjacentQuarterPeriods(data.latestForm?.periodOfReport, data.previousForm?.periodOfReport);
  const previous = compared ? data.previousReport?.capped : undefined;
  if (!latest && !previous) return null;
  const parts = [
    latest ? `these are ${latest.entries != null ? `${count(latest.loaded)} of the ${count(latest.entries)} lines filed` : `its first ${count(latest.loaded)} lines`}, `
      + "in the filing's order, not the fund's largest" : null,
    previous ? `${filingDayText(data.previousReport!.periodOfReport)}'s are ${linesOf(previous.loaded, previous.entries)}` : null,
  ].filter(Boolean);
  return `Signed out, Gloom Cloud sends a filing's first ${count((latest ?? previous)!.limit)} lines: ${parts.join("; ")}`
    + `${compared ? ", so QoQ and Est P&L stay blank" : ""}. Sign in for the whole book.`;
}

/** Whole days from a quarter end to the filing, or null when either date is unreadable. */
export function filingLagDays(period: string | null | undefined, filed: string | null | undefined): number | null {
  const end = calendarDay(period);
  const day = calendarDay(filed);
  return end && day ? Math.round((day.getTime() - end.getTime()) / DAY_MS) : null;
}

/**
 * "Period 30 Jun 2026 · filed 14 Aug 2026 (45 days after quarter end) | QoQ vs 31 Mar 2026":
 * when the positions date from and when they became public, each date carrying its year.
 */
export function filedPeriodText(
  period: string | null | undefined,
  filed: string | null | undefined,
  previousPeriod?: string | null,
): string {
  if (!period) return "";
  const filedDay = calendarDay(filed);
  if (!filed || !filedDay) return periodText(period, previousPeriod);
  const lag = filingLagDays(period, filed);
  const after = lag != null && lag >= 0 ? ` (${count(lag)} ${lag === 1 ? "day" : "days"} after quarter end)` : "";
  return [
    `Period ${filingDayText(period)} · filed ${filingDayText(filed)}${after}`,
    previousPeriod ? `QoQ vs ${filingDayText(previousPeriod)}` : "",
  ].filter(Boolean).join(" | ");
}

/**
 * The quarters whose filings Gloom Cloud restated to dollars, in its own words:
 * "Values restated from thousands: 30 Jun 2026". Empty when none was.
 */
export function restatedValuesText(forms: readonly { periodOfReport: string; valueNote?: string }[]): string {
  const noted = forms.filter((form) => form.valueNote);
  if (noted.length === 0) return "";
  const note = noted[0]!.valueNote!;
  const periods = [...new Set(noted.map((form) => form.periodOfReport))].sort().reverse();
  return `${note[0]!.toUpperCase()}${note.slice(1)}: ${periods.map((period) => filingDayText(period)).join(", ")}`;
}

/** A filer this many quarters behind the reporting cycle has missed a filing, not just filed late. */
export function isStaleFiling(quartersBehind: number | null | undefined): quartersBehind is number {
  return quartersBehind != null && quartersBehind > 1;
}

export function quartersOldText(quarters: number): string {
  return `${count(quarters)} quarters old`;
}

const NOTHING_LATER = "nothing filed for a later quarter";

export function staleFilingText(quarters: number): string {
  return `Latest filing is ${quartersOldText(quarters)}; ${NOTHING_LATER}`;
}

/** The funds in a list whose latest filing is stale, the first few by name. */
export function staleFundsText(funds: readonly { name: string; quarters: number }[], shown = 3): string {
  if (funds.length === 0) return "";
  if (funds.length === 1) return `${funds[0]!.name}: latest filing is ${quartersOldText(funds[0]!.quarters)}; ${NOTHING_LATER}`;
  const named = funds.slice(0, shown).map((fund) => `${fund.name} (${quartersOldText(fund.quarters)})`).join(", ");
  return `Latest filing 2+ quarters old: ${named}${funds.length > shown ? ` and ${count(funds.length - shown)} more` : ""}`;
}

interface SplitLine {
  ticker: string;
  issuer: string;
}

const lineName = (line: SplitLine) => line.ticker || line.issuer;

/** The first few lines as `text` gives them, then a count of the rest. */
function listedLines<T>(lines: readonly T[], text: (line: T) => string, shown = 5): string {
  return `${lines.slice(0, shown).map(text).join(", ")}${lines.length > shown ? ` and ${count(lines.length - shown)} more` : ""}`;
}

/** "Split-adjusted: NVDA 10:1, Odd Co 1:10 (split between the filings, as the corporate actions show)": lines priced on split-adjusted shares. */
export function splitAdjustedText(lines: readonly (SplitLine & { ratio: number })[], prefix = "Split-adjusted"): string {
  return `${prefix}: ${listedLines(lines, (line) => `${lineName(line)} ${formatSplitRatio(line.ratio)}`)} (split between the filings, as the corporate actions show)`;
}

/** Why lines that moved as across a split have no figure: their corporate actions could not be read, or the time to read them ran out. */
function unreadReason(lines: readonly (SplitLine & { late?: boolean })[]): string {
  const late = lines.filter((line) => line.late).length;
  const failed = lines.length - late;
  if (late === 0) return "the corporate actions could not be read to tell";
  if (failed === 0) return "the report ran out of time before reading their corporate actions";
  return `the report ran out of time before reading the corporate actions of ${count(late)}; those of ${count(failed)} could not be read`;
}

/** "4.2%" of a book, or "under 0.1%". */
function bookShareText(share: number): string {
  return share < 0.001 ? "under 0.1%" : `${(share * 100).toFixed(1)}%`;
}

/**
 * "No Est P&L: XYZ (shares and value per share moved as across a split, and the corporate actions could not be
 * read to tell)": lines left without a figure, in the order given (largest first), `leftOut` opening it, and with
 * `bookShare` what they weighed in the book at the quarter's start.
 */
export function splitUnreadText(lines: readonly (SplitLine & { late?: boolean })[], leftOut: string, bookShare?: number | null): string {
  const share = bookShare != null && bookShare > 0 ? `, ${bookShareText(bookShare)} of the book at the quarter's start` : "";
  return `${leftOut}${share}: ${listedLines(lines, lineName)} (shares and value per share moved as across a split, and ${unreadReason(lines)})`;
}

type UnreadRow = SplitLine & { splitUnread?: boolean; splitLate?: boolean };

/** The note for the lines of a Holdings table left without an Est P&L because their split could not be confirmed: a data limitation, the pane's notice as well as the report's. */
export function holdingUnreadNotes(rows: readonly UnreadRow[]): string[] {
  const unread = rows.filter((row) => row.splitUnread).map((row) => ({ ...row, late: row.splitLate }));
  return unread.length ? [splitUnreadText(unread, "No Est P&L")] : [];
}

/** What a Holdings report says of its lines that moved as across a split: the ones priced split-adjusted (method, so a report's note only), and the ones left without a figure. */
export function holdingSplitNotes(rows: readonly (UnreadRow & { splitRatio?: number; cusipChange?: { previousCusip: string; confirmedBy: "sec-list" | "split" } })[]): string[] {
  const adjusted = rows.flatMap((row) => row.splitRatio && !row.cusipChange ? [{ ...row, ratio: row.splitRatio }] : []);
  // A split that moved the shares to a new CUSIP: the share counts fit it, and the SEC's list or the split record confirms it.
  const moved = rows.flatMap((row) => row.splitRatio && row.cusipChange ? [{ ...row, ratio: row.splitRatio, ...row.cusipChange }] : []);
  const confirmed = (line: (typeof moved)[number]) => line.confirmedBy === "sec-list" ? "per the SEC's 13(f) list" : "per the split record";
  return [
    ...(adjusted.length ? [splitAdjustedText(adjusted, "Est P&L split-adjusted")] : []),
    ...(moved.length ? [`New CUSIP across a split: ${listedLines(moved, (line) => `${lineName(line)} ${formatSplitRatio(line.ratio)}, was ${line.previousCusip} (${confirmed(line)})`)}; Est P&L on split-adjusted shares`] : []),
    ...holdingUnreadNotes(rows),
  ];
}

/** "Q2 2026" for the quarter ending 30 Jun 2026. */
function quarterText(period: string): string {
  const day = calendarDay(period);
  return day ? `Q${Math.floor(day.getUTCMonth() / 3) + 1} ${day.getUTCFullYear()}` : period;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** "Q3 2026" and "due Mon 16 Nov 2026": when the fund's next 13F is due, the weekday shown since the deadline moves off a weekend. */
export function nextFilingText(next: { period: string; due: string }): { quarter: string; due: string } {
  const day = calendarDay(next.due);
  return {
    quarter: quarterText(next.period),
    due: `due ${day ? `${WEEKDAYS[day.getUTCDay()]} ` : ""}${filingDayText(next.due)}`,
  };
}

/** The fund to open for a manager: its CIK, else its quoted name. */
function openCommand(manager: ThirteenFOtherManager): string {
  return manager.cik ? `fn 13F ${manager.cik}` : `fn 13F "${manager.name}"`;
}

/**
 * What a fund filed for the newest quarter past its deadline instead of a
 * holdings report: "13F-NT for Q2 2026, filed 14 Aug 2026; holdings reported by
 * PERSHING SQUARE INC. | open: fn 13F 0002026053", or "No 13F for Q2 2026,
 * due 14 Aug 2026" once EDGAR shows nothing. `command: false` names the CIK instead
 * of the command, for the pane.
 */
export function filingGapText(gap: ThirteenFFilingGap, { command = true }: { command?: boolean } = {}): string {
  const quarter = quarterText(gap.period);
  const filing = gap.filing;
  if (filing?.form.startsWith("13F-NT")) {
    const [first, ...others] = filing.otherManagers ?? [];
    const filed = `13F-NT for ${quarter}, filed ${filingDayText(filing.filed)}`;
    if (!first) return `${filed}; another manager reported its holdings`;
    const more = others.length ? ` and ${count(others.length)} more` : "";
    return command
      ? `${filed}; holdings reported by ${first.name}${more} | open: ${openCommand(first)}`
      : `${filed}; holdings reported by ${first.name}${first.cik ? ` (CIK ${first.cik})` : ""}${more}`;
  }
  if (filing) return `${filing.form} for ${quarter} filed ${filingDayText(filing.filed)}; its holdings are not loaded yet`;
  // Unasked, EDGAR may well hold a 13F-NT or a report the source has not loaded: say only what the loaded filings show.
  if (!gap.checked) return `${quarter} 13F (due ${filingDayText(gap.due)}) not in the loaded filings; EDGAR not checked`;
  return `No 13F for ${quarter}, due ${filingDayText(gap.due)}`;
}

/** A search asks EDGAR about a few lagging funds only: "EDGAR checked for the first 10 of 14 funds with no Q2 2026 13F loaded; ...". */
export function uncheckedFundsText(asked: number, behind: number, period: string): string {
  return `EDGAR checked for the first ${count(asked)} of ${count(behind)} funds with no ${quarterText(period)} 13F loaded; fn 13F <CIK> checks any other`;
}

/** "showing 50 of 374" from the start of the list, "showing 51-100 of 374" past it. */
function shownRangeText(offset: number, end: number, total: number): string {
  return offset > 0
    ? `showing ${count(offset + 1)}-${count(end)} of ${count(total)}`
    : `showing ${count(end)} of ${count(total)}`;
}

/** "showing 50 of 104 positions | more: --limit 104"; empty when nothing is cut. */
export function cutText(total: number, limit: number, noun: string): string {
  if (total <= limit) return "";
  return [
    `showing ${count(limit)} of ${count(total)} ${noun}`,
    limit < THIRTEENF_MAX_LIMIT ? `more: --limit ${Math.min(THIRTEENF_MAX_LIMIT, total)}` : "",
  ].filter(Boolean).join(" | ");
}

export interface TickerHoldingsSummary {
  notices: string[];
  /** Funds in the list: holders, then the funds that exited. */
  total: number;
  /** The fund offset where the next page starts. */
  nextOffset: number;
  /** Funds with rows shown. */
  shownFunds: number;
  /** Rows follow the ones shown. */
  truncated: boolean;
  /** Reported value of the positions shown, exits excluded. */
  shownValue: number | null;
}

/**
 * The ticker-holdings list ranks a quarter's holders by size, then the funds
 * that exited. A fund can have several rows (shares, calls, puts), so pages
 * are counted in funds.
 */
export function summarizeTickerHoldings(input: {
  period: string;
  previousPeriod?: string | null;
  holderCount: number;
  newCount?: number | null;
  exitCount?: number | null;
  offset: number;
  limit: number;
  /** Rows of the pages loaded from `offset`, in list order. */
  loaded: readonly Pick<TickerHolderRow, "cik" | "value" | "action">[];
  /** The source has pages after the loaded ones, from `nextOffset`. */
  hasMore: boolean;
  nextOffset: number;
}): TickerHoldingsSummary {
  const shownRows = input.loaded.slice(0, input.limit);
  const funds = [...new Set(shownRows.map((row) => row.cik))];
  const cut = input.loaded.length > shownRows.length;
  const lastCut = cut && input.loaded[shownRows.length]?.cik === shownRows.at(-1)?.cik;
  // A fund whose holdings could not be read keeps its place in the source's
  // list without rows, so a cut page restarts after the funds shown whole:
  // that can repeat a few, never skip one.
  const nextOffset = cut ? input.offset + Math.max(1, funds.length - (lastCut ? 1 : 0)) : input.nextOffset;
  const truncated = cut || input.hasMore;
  const partial = truncated || input.offset > 0;
  const compared = !!input.previousPeriod;
  const exits = compared ? input.exitCount ?? 0 : 0;
  const listed = input.holderCount + exits;
  // The source's next offset steps a whole page, past the end of the list on the last one.
  const total = truncated ? Math.max(listed, nextOffset + 1) : Math.max(listed, input.offset + funds.length);
  const end = !truncated ? total : cut ? input.offset + funds.length : nextOffset;
  const shownValue = shownRows
    .filter((row) => row.action !== "exit")
    .reduce<number | null>((sum, row) => (sum != null && row.value != null ? sum + row.value : null), 0);
  const holders = [
    `${count(input.holderCount)} holders`,
    compared && input.newCount != null ? ` (${count(input.newCount)} new)` : "",
    compared && input.exitCount != null ? `, ${count(input.exitCount)} exited` : "",
    !partial && shownValue ? `, total ${formatMoneyCompact(shownValue)}` : "",
  ].join("");
  const notices = [[periodText(input.period, input.previousPeriod), holders, AS_FILED_VALUE].filter(Boolean).join(" | ")];
  if (partial) {
    const shown = [
      `${shownRangeText(input.offset, end, total)} funds`,
      exits > 0 ? ", exits last" : "",
      shownValue ? `; the ${count(funds.length)} shown hold ${formatMoneyCompact(shownValue)}` : "",
    ].join("");
    // The limit counts rows and a fund can have several, so the larger page is the safe suggestion.
    const more = truncated
      ? `more: --offset ${nextOffset}${input.limit < THIRTEENF_MAX_LIMIT ? ` or --limit ${THIRTEENF_MAX_LIMIT}` : ""}`
      : null;
    notices.push([`${shown[0]!.toUpperCase()}${shown.slice(1)}`, more].filter(Boolean).join(" | "));
  }
  return { notices, total, nextOffset, shownFunds: funds.length, truncated, shownValue };
}

type CrowdingRank = "new" | "exits" | "increases" | "decreases";

const RANK_LABELS: Record<CrowdingRank, string> = {
  new: "new holders",
  exits: "exits",
  increases: "weight increase",
  decreases: "weight decrease",
};

export function compareCrowding(rank: string, left: CrowdingRow, right: CrowdingRow): number {
  if (rank === "new") return right.newCount - left.newCount;
  if (rank === "exits") return right.exitCount - left.exitCount;
  if (left.weightChange == null) return right.weightChange == null ? 0 : 1;
  if (right.weightChange == null) return -1;
  return (left.weightChange - right.weightChange) * (rank === "decreases" ? 1 : -1);
}

/**
 * One ticker's place in the crowding ranking. Ties share a rank, so the
 * number is how many securities rank strictly ahead, plus one.
 */
export function crowdingForTicker(
  ranked: readonly CrowdingRow[],
  ticker: string,
  rank: string,
): { rows: Array<CrowdingRow & { rank: number }>; notice: string } {
  const label = RANK_LABELS[rank as CrowdingRank] ?? rank;
  const rows = ranked
    .filter((row) => row.ticker.toUpperCase() === ticker)
    .map((row) => ({ ...row, rank: 1 + ranked.filter((other) => compareCrowding(rank, other, row) < 0).length }));
  const of = `of ${count(ranked.length)} securities by ${label}`;
  const notice = rows.length === 0
    ? `${ticker} is not in this ranking | full ranking: fn 13F --view crowding | its 13F holders: fn 13F ${ticker}`
    : rows.length === 1
      ? `${ticker} ranks ${count(rows[0]!.rank)} ${of} | full ranking: fn 13F --view crowding`
      : `${ticker} ranks ${rows.map((row) => `${count(row.rank)} (${row.type})`).join(", ")} ${of} | full ranking: fn 13F --view crowding`;
  return { rows, notice };
}
