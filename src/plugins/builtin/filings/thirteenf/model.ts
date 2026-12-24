import { MISSING_VALUE } from "../../../../utils/format";
import { compareSortValues } from "../../../../utils/sort-values";
import { zonedDateKey } from "../../../../utils/zoned-date-time";
import { periodSlots } from "../../../../utils/period-columns";
import type {
  FilingPositionColumn,
  FilingPositionColumnId,
  FilingPositionRow,
  FundBrowserColumn,
  FundBrowserColumnId,
  FundBrowserRow,
  FundDetailData,
  FundHoldingColumn,
  FundHoldingColumnId,
  FundHoldingRow,
  FundSortPreference,
  FundTimelineColumn,
  FundTimelineColumnId,
  FundTimelineRow,
  HoldingAction,
  ThirteenFBrowserTab,
  ThirteenFDetailTab,
  ThirteenFFilerStatus,
  ThirteenFFilingGap,
  ThirteenFFormSummary,
  ThirteenFFund,
  ThirteenFHoldingRecord,
  ThirteenFTopFund,
  ThirteenFPeriodReport,
} from "./types";

export const THIRTEENF_PANE_ID = "thirteenf-funds";
export const THIRTEENF_TEMPLATE_ID = "thirteenf-funds-pane";

export const FUND_DETAIL_TABS: Array<{ label: string; value: ThirteenFDetailTab }> = [
  { label: "Holdings", value: "holdings" },
  { label: "Filings", value: "filings" },
  { label: "Overlap", value: "overlap" },
];

export const DEFAULT_BROWSER_SORT: FundSortPreference<FundBrowserColumnId> = {
  columnId: "estQuarterReturn",
  direction: "desc",
};

const RETURN_SORT_COLUMNS = new Set<FundBrowserColumnId>(["estQuarterReturn", "return1", "return2", "return3"]);

/** Whether a browser list was ranked by reported value rather than estimated returns. */
export function isRankedByReportedValue(rows: readonly Pick<FundBrowserRow, "rankedByReportedValue">[]): boolean {
  return rows.some((row) => row.rankedByReportedValue === true);
}

/** Estimated returns exist only on the performance ranking; other lists sort by reported value instead. */
export function browserSortFor(
  preference: FundSortPreference<FundBrowserColumnId>,
  tab: ThirteenFBrowserTab,
  rankedByReportedValue = false,
): FundSortPreference<FundBrowserColumnId> {
  return (tab !== "performance" || rankedByReportedValue) && RETURN_SORT_COLUMNS.has(preference.columnId)
    ? { columnId: "value", direction: "desc" }
    : preference;
}

export const DEFAULT_HOLDING_SORT: FundSortPreference<FundHoldingColumnId> = {
  columnId: "value",
  direction: "desc",
};

export const DEFAULT_TIMELINE_SORT: FundSortPreference<FundTimelineColumnId> = {
  columnId: "period",
  direction: "desc",
};

export const DEFAULT_FILING_POSITION_SORT: FundSortPreference<FilingPositionColumnId> = {
  columnId: "value",
  direction: "desc",
};

const TICKER_LIKE_RE = /^[A-Z][A-Z0-9.-]{0,5}$/;
const CIK_RE = /^\d{6,10}$/;

/** A word shaped like a ticker in any case (aapl, BRK.B, brk-b), for a report that tries it as a ticker before a fund name. */
export function isTickerShapedQuery(query: string): boolean {
  const trimmed = query.trim();
  return !CIK_RE.test(trimmed) && !/^(latest|recent)$/i.test(trimmed)
    && TICKER_LIKE_RE.test(trimmed.replace(/^\$/, "").toUpperCase());
}

export function inferBrowserTabFromQuery(query: string): ThirteenFBrowserTab {
  const trimmed = query.trim();
  if (!trimmed) return "performance";
  // The recent-filings feed has no tab of its own; this keyword is how it is reached.
  if (/^(latest|recent)$/i.test(trimmed)) return "latest";
  if (!/[a-z]/.test(trimmed) && TICKER_LIKE_RE.test(trimmed.replace(/^\$/, "").toUpperCase())) return "byTicker";
  return "funds";
}

function normalizeQuarterDate(value: Date): string {
  const year = value.getUTCFullYear();
  const month = value.getUTCMonth();
  const quarter = Math.floor(month / 3) + 1;
  return `${year}Q${quarter}`;
}

const DUE_DAYS = 45;

/** The third Monday of February, a federal holiday a February deadline can fall on. */
function presidentsDay(year: number): number {
  const first = new Date(Date.UTC(year, 1, 1)).getUTCDay();
  return 1 + ((8 - first) % 7) + 14;
}

/**
 * The day a quarter's 13F is due: 45 days after the quarter ends, moved past a
 * weekend, and past Presidents' Day, the one federal holiday a 13F deadline
 * (14 Feb, 15 May, 14 Aug, 14 Nov) can roll onto.
 */
export function thirteenFDueDate(period: string): string {
  const due = new Date(`${period}T00:00:00Z`);
  due.setUTCDate(due.getUTCDate() + DUE_DAYS);
  for (;;) {
    const day = due.getUTCDay();
    const holiday = due.getUTCMonth() === 1 && due.getUTCDate() === presidentsDay(due.getUTCFullYear());
    if (day !== 0 && day !== 6 && !holiday) break;
    due.setUTCDate(due.getUTCDate() + 1);
  }
  return due.toISOString().slice(0, 10);
}

/** The newest quarter whose 13F deadline has passed in New York, with that deadline. */
export function newestDueQuarter(now = new Date()): { period: string; due: string } {
  const today = zonedDateKey(now.getTime(), "America/New_York");
  const month = Number(today.slice(5, 7)) - 1;
  const quarterStart = month - (month % 3);
  // The current quarter ends after today; its predecessors end before it.
  for (let back = 0; ; back += 1) {
    const period = new Date(Date.UTC(Number(today.slice(0, 4)), quarterStart - back * 3, 0)).toISOString().slice(0, 10);
    const due = thirteenFDueDate(period);
    if (due < today) return { period, due };
  }
}

/**
 * The fund's next 13F: the first quarter after its latest report whose
 * deadline (thirteenFDueDate: 45 days, past a weekend or Presidents' Day) is
 * today or later in New York. Q3 2026's falls on Saturday 14 Nov, so it is
 * due Monday 16 Nov. A quarter it is already late for is the filing gap's.
 */
export function nextThirteenFDue(
  latestPeriod: string | null | undefined,
  now = new Date(),
): { period: string; due: string } | null {
  if (!latestPeriod || !/^\d{4}-\d{2}-\d{2}$/.test(latestPeriod)) return null;
  const today = zonedDateKey(now.getTime(), "America/New_York");
  const year = Number(latestPeriod.slice(0, 4));
  const month = Number(latestPeriod.slice(5, 7));
  for (let ahead = 1; ahead <= 8; ahead += 1) {
    const period = new Date(Date.UTC(year, month + ahead * 3, 0)).toISOString().slice(0, 10);
    const due = thirteenFDueDate(period);
    if (due >= today) return { period, due };
  }
  return null;
}

/**
 * What a fund whose latest report is `latestPeriod` filed for the newest
 * quarter past its deadline, or null when that report is not behind it.
 * `status` is EDGAR's list of the fund's filings, null when it could not be
 * read. The latest filing for the quarter decides: a 13F-NT, or a report the
 * loaded filings do not have yet.
 */
export function filingGapFor(
  latestPeriod: string | null | undefined,
  status: ThirteenFFilerStatus | null,
  now = new Date(),
): ThirteenFFilingGap | null {
  const { period, due } = newestDueQuarter(now);
  if (!latestPeriod || latestPeriod >= period) return null;
  const filing = status?.filings
    .filter((entry) => entry.period === period)
    .sort((left, right) => right.filed.localeCompare(left.filed) || right.accession.localeCompare(left.accession))[0] ?? null;
  return { period, due, filing, checked: status != null };
}

export function latestLikely13FQuarter(now = new Date()): string {
  const currentQuarterStart = Math.floor(now.getUTCMonth() / 3) * 3;
  // Allow the provider's existing 50-day reporting buffer, including January
  // when the latest broadly available filing period is the previous Q3.
  for (let offset = 0; offset < 8; offset += 1) {
    const end = new Date(Date.UTC(now.getUTCFullYear(), currentQuarterStart - offset * 3, 0));
    if (end.getTime() + 50 * 86_400_000 <= now.getTime()) return normalizeQuarterDate(end);
  }
  return "";
}

function quarterIndex(period: string): number | null {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(period) ?? /^(\d{4})Q([1-4])$/.exec(period);
  if (!match) return null;
  const year = Number(match[1]);
  const part = Number(match[2]);
  return year * 4 + (period.includes("Q") ? part - 1 : Math.floor((part - 1) / 3));
}

/**
 * How many quarters a fund's latest report period trails the latest quarter
 * filers have had time to report (`latestLikely13FQuarter`); 0 when it is
 * current or ahead, null without a readable period.
 */
export function quartersBehindLatest(period: string | null | undefined, now = new Date()): number | null {
  const latest = quarterIndex(latestLikely13FQuarter(now));
  const own = period ? quarterIndex(period) : null;
  return latest == null || own == null ? null : Math.max(0, latest - own);
}

/**
 * The fund search lists a manager once for each name it has filed under
 * ("PERSHING SQUARE HOLDCO, L.P." and "PERSHING SQUARE INC." share a CIK).
 * One row per CIK: a renamed manager takes the name on its latest loaded
 * filing, else the longest of its names.
 */
export function oneFundPerCik(
  funds: readonly ThirteenFFund[],
  reports?: ReadonlyMap<string, ThirteenFPeriodReport>,
): ThirteenFFund[] {
  const byCik = new Map<string, ThirteenFFund[]>();
  for (const fund of funds) byCik.set(fund.cik, [...(byCik.get(fund.cik) ?? []), fund]);
  return [...byCik.values()].map((names) => {
    if (names.length === 1) return names[0]!;
    const filed = reports?.get(names[0]!.cik)?.filings.at(-1)?.companyName;
    const longest = names.reduce((best, fund) => (fund.name.length > best.name.length ? fund : best));
    return { ...longest, name: filed || longest.name };
  });
}

export function buildBrowserRows(options: {
  funds?: ThirteenFFund[];
  topFunds?: ThirteenFTopFund[];
  forms?: Map<string, ThirteenFFormSummary>;
  reports?: Map<string, ThirteenFPeriodReport>;
  latestFilings?: ThirteenFFormSummary[];
  source: FundBrowserRow["source"];
}): FundBrowserRow[] {
  if (options.latestFilings) {
    return dedupeLatestForms(options.latestFilings).map((form) => {
      const report = options.reports?.get(form.cik);
      return {
        id: `${options.source}:${form.cik}`,
        cik: form.cik,
        name: form.companyName || form.cik,
        periodOfReport: form.periodOfReport,
        filedAsOfDate: form.filedAsOfDate,
        tableValueTotal: browserReportTotal(form, report, "tableValueTotal"),
        tableEntryTotal: browserReportTotal(form, report, "tableEntryTotal"),
        source: options.source,
      };
    });
  }

  const topByCik = new Map((options.topFunds ?? []).map((fund) => [fund.cik, fund]));
  const funds = options.funds ?? options.topFunds ?? [];
  return funds.map((fund) => {
    const topFund = topByCik.get(fund.cik);
    const report = options.reports?.get(fund.cik);
    const latestForm = report?.filings.at(-1) ?? options.forms?.get(fund.cik);
    // Performance belongs to its supplied quarter; a later (or stale) filing
    // cannot supply that quarter's portfolio value or filing date.
    const periodOfReport = options.source === "performance"
      ? topFund?.periodOfReport ?? latestForm?.periodOfReport
      : latestForm?.periodOfReport ?? topFund?.periodOfReport;
    const form = latestForm?.periodOfReport === periodOfReport ? latestForm : undefined;
    const ranked = topFund?.periodOfReport === periodOfReport ? topFund?.reportedValue : undefined;
    const isReportedPerformance = options.source === "performance" && !!ranked;
    return {
      id: `${options.source}:${fund.cik}`,
      cik: fund.cik,
      name: fund.name,
      periodOfReport,
      filedAsOfDate: isReportedPerformance ? (ranked.filed || form?.filedAsOfDate) : (form?.filedAsOfDate || ranked?.filed),
      tableValueTotal: isReportedPerformance ? ranked.value : (browserReportTotal(form, report, "tableValueTotal") ?? ranked?.value),
      tableEntryTotal: isReportedPerformance ? ranked.entries : (browserReportTotal(form, report, "tableEntryTotal") ?? ranked?.entries),
      estQuarterReturn: topFund && topFund.periodOfReport === periodOfReport ? topFund.pnl : null,
      ...(isReportedPerformance ? {
        rankedByReportedValue: true,
        ...(ranked.rank != null ? { reportedValueRank: ranked.rank } : {}),
      } : {}),
      source: options.source,
    };
  });
}

export type ThirteenFAmendmentKind = "restatement" | "new-holdings" | "unknown";

/** How a 13F-HR/A combines with its period's report; null for an original filing. */
export function amendmentKind(form: Pick<ThirteenFFormSummary, "isAmendment" | "amendmentType">): ThirteenFAmendmentKind | null {
  if (!form.isAmendment) return null;
  const type = form.amendmentType?.trim().toUpperCase();
  return type === "RESTATEMENT" ? "restatement" : type === "NEW HOLDINGS" ? "new-holdings" : "unknown";
}

function browserReportTotal(
  form: ThirteenFFormSummary | undefined,
  report: ThirteenFPeriodReport | undefined,
  key: "tableValueTotal" | "tableEntryTotal",
): number | null | undefined {
  if (!form) return undefined;
  if (report?.periodOfReport === form.periodOfReport) return report.complete ? report[key] : null;
  const kind = amendmentKind(form);
  return kind == null || kind === "restatement" ? form[key] : null;
}

export function dedupeLatestForms(forms: ThirteenFFormSummary[]): ThirteenFFormSummary[] {
  const byCik = new Map<string, ThirteenFFormSummary>();
  for (const form of forms) {
    const current = byCik.get(form.cik);
    if (!current || compareFormRecency(form, current) > 0) {
      byCik.set(form.cik, form);
    }
  }
  return [...byCik.values()].sort((left, right) => compareFormRecency(right, left));
}

/** SEC Form 13F special instruction 3: restatements replace the report;
 * NEW HOLDINGS filings add entries to the existing public report. Row counts
 * cannot establish which kind of amendment a filer submitted. */
export function buildPeriodReports(forms: ThirteenFFormSummary[]): ThirteenFPeriodReport[] {
  const byPeriod = new Map<string, ThirteenFPeriodReport>();
  const unique = [...new Map(forms.map((form) => [form.accessionNumber, form])).values()];
  for (const form of unique.sort(compareFormRecency)) {
    let report = byPeriod.get(form.periodOfReport);
    const kind = amendmentKind(form);
    if (kind == null || kind === "restatement") {
      report = { periodOfReport: form.periodOfReport, filings: [form], complete: true,
        tableValueTotal: form.tableValueTotal, tableEntryTotal: form.tableEntryTotal };
    } else if (kind === "new-holdings") {
      report = report ?? { periodOfReport: form.periodOfReport, filings: [], complete: false,
        tableValueTotal: null, tableEntryTotal: null };
      report.filings.push(form);
      report.tableValueTotal = addKnown(report.tableValueTotal, form.tableValueTotal);
      report.tableEntryTotal = addKnown(report.tableEntryTotal, form.tableEntryTotal);
    } else {
      // An untyped amendment could replace or supplement the report. Display
      // its disclosed entries without inventing a reconciled full portfolio.
      report = { periodOfReport: form.periodOfReport, filings: [form], complete: false,
        tableValueTotal: null, tableEntryTotal: null };
    }
    byPeriod.set(form.periodOfReport, report);
  }
  return [...byPeriod.values()].sort((left, right) => right.periodOfReport.localeCompare(left.periodOfReport));
}

function addKnown(left: number | null, right: number | null): number | null {
  return left != null && right != null ? left + right : null;
}

function compareFormRecency(left: ThirteenFFormSummary, right: ThirteenFFormSummary): number {
  const period = left.periodOfReport.localeCompare(right.periodOfReport);
  if (period !== 0) return period;
  const filed = left.filedAsOfDate.localeCompare(right.filedAsOfDate);
  if (filed !== 0) return filed;
  return left.accessionNumber.localeCompare(right.accessionNumber);
}

interface HoldingAggregate {
  id: string;
  ticker: string;
  issuer: string;
  cusip: string;
  titleOfClass: string;
  putCall: string;
  shareType: string;
  value: number | null;
  shares: number | null;
  accessionNumber: string;
  secListStatus?: "added" | "deleted";
}

function holdingKey(holding: ThirteenFHoldingRecord): string {
  return [
    holding.cusip.trim().toUpperCase(),
    holding.putCall.trim().toUpperCase(),
    holding.shareType.trim().toUpperCase(),
  ].join("|");
}

function aggregateHoldings(holdings: ThirteenFHoldingRecord[]): Map<string, HoldingAggregate> {
  const aggregates = new Map<string, HoldingAggregate>();
  for (const holding of holdings) {
    const id = holdingKey(holding);
    const current = aggregates.get(id);
    const value = holding.value;
    const shares = holding.shares;
    if (current) {
      current.value = addKnown(current.value, value);
      current.shares = addKnown(current.shares, shares);
      if (!current.ticker && holding.ticker) current.ticker = holding.ticker;
      if (!current.secListStatus && holding.secListStatus) current.secListStatus = holding.secListStatus;
      continue;
    }
    aggregates.set(id, {
      id,
      ticker: holding.ticker,
      issuer: holding.issuer,
      cusip: holding.cusip,
      titleOfClass: holding.titleOfClass,
      putCall: holding.putCall,
      shareType: holding.shareType,
      value,
      shares,
      accessionNumber: holding.accessionNumber,
      ...(holding.secListStatus ? { secListStatus: holding.secListStatus } : {}),
    });
  }
  return aggregates;
}

/**
 * The change from `previous` shares to `shares`, with the previous ones carried
 * across a split of `ratio` new shares per old (1 for none, as filed). A line
 * held through a split is not a change, whatever float noise (70 × 0.1) says.
 */
function sharesDelta(shares: number, previous: number, ratio: number): number {
  const delta = shares - previous * ratio;
  if (ratio === 1) return delta;
  // A split pays a fraction of a share out in cash: 4,920,248 shares at 1-for-10 are 492,025, unchanged.
  return Math.abs(delta) < 1 ? 0 : Math.round(delta * 1e3) / 1e3 || 0;
}

/** The most new shares per old, or old per new, read as a split: 1-for-1,000. */
const MAX_CUSIP_SPLIT = 1000;
/** How far the prior shares carried across a split may land from the new count and still fit it: a few shares, */
const CUSIP_SPLIT_FEW_SHARES = 5;
/** or 0.1% of the carried count. */
const CUSIP_SPLIT_FIT = 0.001;

/** Whether `previous` shares carried across `ratio` new shares per old land on `current`: within a few shares or 0.1%. */
function splitFits(previous: number, current: number, ratio: number): boolean {
  const rebuilt = previous * ratio;
  return Math.abs(rebuilt - current) <= Math.max(CUSIP_SPLIT_FEW_SHARES, rebuilt * CUSIP_SPLIT_FIT);
}

/**
 * The new shares per old of a split two share counts fit: a whole number of
 * new shares for one (10 for 10-for-1) or one for a whole number (0.1 for
 * 1-for-10), the prior count carried across it within a few shares or 0.1%
 * of the new; null for counts no split explains. 10,000,000 to 150,000 is no
 * 1-for-67 split: carried across one it is 149,254.
 */
function splitRatioBetween(previous: number | null, current: number | null): number | null {
  if (!previous || !current || previous <= 0 || current <= 0) return null;
  const up = current / previous;
  const whole = Math.round(up >= 1 ? up : 1 / up);
  if (whole < 2 || whole > MAX_CUSIP_SPLIT) return null;
  const ratio = up >= 1 ? whole : 1 / whole;
  return splitFits(previous, current, ratio) ? ratio : null;
}

/** "new CUSIP, 1-for-10 split", "new CUSIP, 2-for-1 split". */
function cusipSplitLabel(ratio: number): string {
  return ratio >= 1 ? `new CUSIP, ${Math.round(ratio)}-for-1 split` : `new CUSIP, 1-for-${Math.round(1 / ratio)} split`;
}

/** A title of class that is no common share: warrants, units, rights, notes and bonds, or a coupon. */
const NOT_SHARES = /\b(?:WTS?|WARRANTS?|UNITS?|UTS?|RIGHTS?|RTS?|NOTES?|NTS?|DEBT|DEB|BONDS?)\b|\*W\b|%/i;

/** An exited share line and a new one of the same issuer whose counts fit a split, and whether the SEC's list confirms it. */
interface CusipSplitPair {
  addedId: string;
  exitedId: string;
  added: HoldingAggregate;
  exited: HoldingAggregate;
  ratio: number;
  /** The SEC's 13(f) list marks the old CUSIP deleted and the new one added. */
  listed: boolean;
}

/**
 * The exit and new line pairs a split may have moved to a new CUSIP: share
 * lines (no option, type SH or none, no warrant, unit, right or note) of one
 * issuer (the CUSIP's first six characters), the only exit and the only new
 * line of it, whose share counts fit a split (splitRatioBetween).
 */
function cusipSplitPairs(current: Map<string, HoldingAggregate>, previous: Map<string, HoldingAggregate>): CusipSplitPair[] {
  const issuer = (holding: HoldingAggregate) => holding.cusip.trim().toUpperCase().slice(0, 6);
  const shareLine = (holding: HoldingAggregate) => !holding.putCall.trim() && issuer(holding).length === 6
    && ["", "SH"].includes(holding.shareType.trim().toUpperCase()) && !NOT_SHARES.test(holding.titleOfClass);
  const byIssuer = new Map<string, { added: string[]; exited: string[] }>();
  const note = (id: string, holding: HoldingAggregate, side: "added" | "exited") => {
    const entry = byIssuer.get(issuer(holding)) ?? { added: [], exited: [] };
    entry[side].push(id);
    byIssuer.set(issuer(holding), entry);
  };
  for (const [id, holding] of current) if (!previous.has(id) && shareLine(holding)) note(id, holding, "added");
  for (const [id, holding] of previous) if (!current.has(id) && shareLine(holding)) note(id, holding, "exited");
  return [...byIssuer.values()].flatMap(({ added, exited }) => {
    if (added.length !== 1 || exited.length !== 1) return [];
    const now = current.get(added[0]!)!;
    const before = previous.get(exited[0]!)!;
    const ratio = splitRatioBetween(before.shares, now.shares);
    if (ratio === null) return [];
    const listed = before.secListStatus === "deleted" && now.secListStatus === "added";
    return [{ addedId: added[0]!, exitedId: exited[0]!, added: now, exited: before, ratio, listed }];
  });
}

/**
 * The share lines a split moved to a new CUSIP, by the new line's id: a pair
 * of cusipSplitPairs that a split or a CUSIP change confirms, the SEC's list
 * marking the old CUSIP deleted and the new added, or the new line's split
 * factor between the filings (`splits`) carrying the prior shares onto the
 * new. Brera's G13311116 exited at 4.92M and G13311132 new at 492k read as
 * one position only so confirmed; otherwise both stay as filed.
 */
function cusipSplits(
  current: Map<string, HoldingAggregate>,
  previous: Map<string, HoldingAggregate>,
  splits?: SplitFactors,
): Map<string, { previous: HoldingAggregate; previousId: string; ratio: number; confirmedBy: "sec-list" | "split" }> {
  const moved = new Map<string, { previous: HoldingAggregate; previousId: string; ratio: number; confirmedBy: "sec-list" | "split" }>();
  for (const pair of cusipSplitPairs(current, previous)) {
    const factor = splits?.get(pair.addedId);
    const split = factor != null && factor > 0 && factor !== 1 && splitFits(pair.exited.shares!, pair.added.shares!, factor);
    if (pair.listed || split) {
      moved.set(pair.addedId, { previous: pair.exited, previousId: pair.exitedId, ratio: pair.ratio, confirmedBy: pair.listed ? "sec-list" : "split" });
    }
  }
  return moved;
}

function resolveAction(current: HoldingAggregate | undefined, previous: HoldingAggregate | undefined, ratio = 1): HoldingAction {
  if (current && !previous) return "new";
  if (!current && previous) return "exit";
  if (!current || !previous) return "held";
  if (current.shares == null || previous.shares == null) return "unknown";
  const delta = sharesDelta(current.shares, previous.shares, ratio);
  if (delta > 0) return "add";
  if (delta < 0) return "trim";
  return "held";
}

/** The figures of one line of a fund's two filings that its Est P&L reads. */
interface HoldingLine {
  id: string;
  putCall: string;
  value: number | null;
  shares: number | null;
  previousValue: number | null;
  previousShares: number | null;
}

/**
 * Each line's split factor by row id, new shares per old: 1 when its corporate
 * actions show no split between the filings, null when they could not be read.
 * `late` holds the lines left unread because the lookups' time ran out.
 */
export type SplitFactors = ReadonlyMap<string, number | null> & { readonly late?: ReadonlySet<string> };

/**
 * The Est P&L of a line held through the quarter, and the value of the shares
 * it is earned on at the quarter's start. `ratio` is the new shares per old of
 * a split between the filings (1 for none): the start is then priced on
 * split-adjusted shares. Null for a line with nothing to price.
 */
function priceHolding(line: HoldingLine, ratio = 1): { pnl: number; base: number } | null {
  // A 13F option value is underlying notional. Its change cannot price the
  // option, and the filing does not identify strike, expiry or premium.
  if (line.putCall.trim()) return null;
  const { value, shares, previousValue, previousShares } = line;
  if (value == null || previousValue == null || value <= 0 || previousValue <= 0) return null;
  if (shares == null || previousShares == null || shares <= 0 || previousShares <= 0) return null;
  const startPrice = previousValue / (previousShares * ratio);
  const held = Math.min(shares, previousShares * ratio);
  return { pnl: (value / shares - startPrice) * held, base: startPrice * held };
}

type HoldingEstimate =
  | { kind: "none" }
  | { kind: "unread" }
  | { kind: "priced"; pnl: number; base: number; ratio: number };

/**
 * The one rule for a line's Est P&L, behind the Holdings column and a fund's
 * quarter estimate alike. A filing prices a line only as value over shares, so
 * a split between the filings reads as a crash (a reverse split as a surge).
 * A line that moves like a split is priced by its factor in `splits`: split-
 * adjusted shares for a split, as it is for 1 (a trade or rebalance), and not
 * at all (`unread`) when its factor is null or absent: never as the crash.
 * `none`: new, exited, an option, or a figure missing.
 */
function estimateHolding(line: HoldingLine, splits?: SplitFactors): HoldingEstimate {
  const plain = priceHolding(line);
  if (!plain) return { kind: "none" };
  if (!movesLikeSplit(line)) return { kind: "priced", ...plain, ratio: 1 };
  const factor = splits?.get(line.id);
  if (factor == null || !(factor > 0)) return { kind: "unread" };
  return { kind: "priced", ...priceHolding(line, factor)!, ratio: factor };
}

/** A line of a fund's two filings: its ticker, else its issuer. */
export interface FilingLine {
  ticker: string;
  issuer: string;
}

/** A fund's return over its latest quarter estimated from its own two filings. */
export interface FilingQuarterReturn {
  /** Percent, as the performance ranking states one; null without a comparable prior quarter or a position held through it. */
  percent: number | null;
  /** Lines split between the filings, priced on split-adjusted shares, with the new shares per old (10 for 10:1, 0.1 for 1:10). */
  splits: Array<FilingLine & { ratio: number }>;
  /**
   * Lines that moved as across a split whose corporate actions could not be read, left out, largest at the
   * quarter's start first; `late` when the lookups' time ran out before them.
   */
  skipped: Array<FilingLine & { previousValue: number; late?: boolean }>;
  /** What `skipped` weighed in the book at the quarter's start, as a fraction; null when none is left out or the book has no value. */
  skippedShare: number | null;
}

/** The least change in a line's share count that reads as a split: 3:2. */
const SPLIT_MIN_SHARE_RATIO = 1.5;
/** The least move in its value per share the other way: a 3:2 split still reads as one after a quarter up 25%. */
const SPLIT_MIN_PRICE_RATIO = 1.2;

/**
 * Whether a line's shares and value per share moved inversely by about the
 * same ratio between the filings, as across a split: shares up 10x and the
 * value per share down to about a tenth, or a reverse split the other way,
 * the value per share still free to halve or double over the quarter. A
 * position rebalanced to the same dollars after its price doubled or halved
 * moves the same way, so only the line's corporate actions tell the two apart.
 */
function movesLikeSplit(row: HoldingLine): boolean {
  if (!row.previousValue || !row.previousShares || !row.shares || !row.value) return false;
  const shareRatio = row.shares / row.previousShares;
  const startOverEndPrice = (row.previousValue / row.previousShares) / (row.value / row.shares);
  const forward = shareRatio >= SPLIT_MIN_SHARE_RATIO && startOverEndPrice >= SPLIT_MIN_PRICE_RATIO;
  const reverse = shareRatio <= 1 / SPLIT_MIN_SHARE_RATIO && startOverEndPrice <= 1 / SPLIT_MIN_PRICE_RATIO;
  return (forward || reverse) && Math.abs(Math.log(shareRatio) - Math.log(startOverEndPrice)) <= Math.LN2;
}

/** `10:1`, `3:2`, `1:10`: a split ratio of new shares per old. */
export function formatSplitRatio(ratio: number): string {
  const up = ratio >= 1 ? ratio : 1 / ratio;
  const old = [1, 2, 3, 4, 5, 10].find((shares) => Math.abs(up * shares - Math.round(up * shares)) < 1e-6);
  const [next, per] = old ? [Math.round(up * old), old] : [Number(up.toFixed(2)), 1];
  return ratio >= 1 ? `${next}:${per}` : `${per}:${next}`;
}

/**
 * The lines of a fund's two filings whose shares and value per share moved
 * as across a split (movesLikeSplit), by row id, for their corporate actions
 * to say whether one happened: the lines estimateHolding leaves unread when
 * no factor is known.
 */
export function filingSplitCandidates(data: FundDetailData): Array<FilingLine & { id: string }> {
  const held = buildFundHoldingRows(data)
    .filter((row) => row.splitUnread)
    // Largest at the start of the quarter first: the lines that weigh most on an estimate are read first.
    .sort((a, b) => (b.previousValue ?? 0) - (a.previousValue ?? 0))
    .map((row) => ({ id: row.id, ticker: row.ticker, issuer: row.issuer }));
  // A new line that may be an exited one across a split, which the SEC's list does not confirm: its split factor does or not.
  const pairs = data.latestForm && hasComparable13FQuarter(data)
    ? cusipSplitPairs(aggregateHoldings(data.latestHoldings), aggregateHoldings(data.previousHoldings))
      .filter((pair) => !pair.listed)
      .map((pair) => ({ id: pair.addedId, ticker: pair.added.ticker || pair.exited.ticker, issuer: pair.added.issuer }))
    : [];
  return [...held, ...pairs];
}

/**
 * A fund's estimated return over its latest quarter from its own two filings,
 * in percent as the performance ranking states one: the Est P&L of the share
 * positions held at both quarter ends (the Holdings view's column) over what
 * those shares were worth at the start of the quarter. Options are left out,
 * as Est P&L leaves them out.
 *
 * Each line is priced by estimateHolding, the rule the Holdings column uses,
 * so the two cannot disagree. `splits` holds, for each of
 * filingSplitCandidates, the split factor its corporate actions show between
 * the two quarter ends: a split's start is priced on split-adjusted shares,
 * and a line with none (1) is a trade, priced as it is. A candidate without
 * one (null or absent: its actions could not be read) is left out, rather than
 * read as a crash or a split it may not be.
 */
export function estimateFilingQuarterReturn(data: FundDetailData, splits: SplitFactors = new Map()): FilingQuarterReturn {
  const adjusted: FilingQuarterReturn["splits"] = [];
  const skipped: FilingQuarterReturn["skipped"] = [];
  if (!hasComparable13FQuarter(data)) return { percent: null, splits: adjusted, skipped, skippedShare: null };
  let pnl = 0;
  let base = 0;
  let book = 0;
  for (const row of buildFundHoldingRows(data)) {
    book += row.previousValue != null && row.previousValue > 0 ? row.previousValue : 0;
    const estimate = estimateHolding(row, splits);
    const line = { ticker: row.ticker, issuer: row.issuer };
    if (estimate.kind === "unread") {
      skipped.push({ ...line, previousValue: row.previousValue ?? 0, ...(splits.late?.has(row.id) ? { late: true } : {}) });
    }
    if (estimate.kind !== "priced") continue;
    if (estimate.ratio !== 1) adjusted.push({ ...line, ratio: estimate.ratio });
    pnl += estimate.pnl;
    base += estimate.base;
  }
  skipped.sort((left, right) => right.previousValue - left.previousValue);
  const left = skipped.reduce((sum, line) => sum + line.previousValue, 0);
  return { percent: base > 0 ? (pnl / base) * 100 : null, splits: adjusted, skipped, skippedShare: skipped.length && book > 0 ? left / book : null };
}

export function hasComparable13FQuarter(data: FundDetailData): boolean {
  if (data.latestReport?.complete === false || data.previousReport?.complete === false) return false;
  // Until both quarters are in whole, a line one of them lacks is not a buy or a sale.
  if (data.loading?.positions || data.loading?.comparison) return false;
  const current = data.latestForm?.periodOfReport;
  const previous = data.previousForm?.periodOfReport;
  return adjacentQuarterPeriods(current, previous);
}

/**
 * What the fund's holdings are compared with, as its header says it: the
 * prior quarter, dim while it loads; that it did not load, and when to try
 * again, when it is on file but failed ("No prior quarter" read as if the
 * fund had none); or that there is none.
 */
export function comparedWith(data: FundDetailData | null | undefined): {
  value: string;
  detail?: string;
  tone?: "muted" | "warning";
} {
  if (data && hasComparable13FQuarter(data)) return { value: data.previousForm!.periodOfReport };
  if (data?.comparisonFailed) {
    const seconds = data.comparisonFailed.retryAfterSeconds;
    const again = seconds != null ? `try again in ${seconds} s` : "try again";
    return {
      value: "Previous quarter did not load",
      detail: data.comparisonFailed.signIn ? `too many 13F reads without signing in: ${again}, or sign in` : again,
      tone: "warning",
    };
  }
  // The quarter the changes will compare with, dim until both are in.
  if (data?.loading && hasComparable13FQuarter({ ...data, loading: undefined })) {
    return { value: data.previousForm!.periodOfReport, tone: "muted" };
  }
  // On file, but a quarter loaded in part: no change can be told from a line left unread. Signing in reads the rest
  // only where the signed-out limit is what cut it.
  const partial = [data?.latestReport, data?.previousReport].filter((report) => report?.complete === false);
  if (data && !data.loading && partial.length > 0 && data.latestReport && data.previousReport
    && adjacentQuarterPeriods(data.latestForm?.periodOfReport, data.previousForm?.periodOfReport)) {
    const signIn = partial.every((report) => report!.capped);
    return { value: data.previousForm!.periodOfReport, detail: signIn ? "read in part, sign in for changes" : "read in part", tone: "warning" };
  }
  return { value: "No prior quarter", tone: "muted" };
}

/** comparedWith in one line: "previous quarter did not load, try again in 40 s". */
export function comparedWithText(data: FundDetailData | null | undefined): string {
  const compared = comparedWith(data);
  return [compared.value, compared.detail].filter(Boolean).join(", ").replace(/^./, (first) => first.toLowerCase());
}

export function adjacentQuarterPeriods(current: string | undefined, previous: string | undefined): boolean {
  if (!current || !previous) return false;
  const date = new Date(`${current}T00:00:00Z`);
  if (!Number.isFinite(date.getTime())) return false;
  const priorEnd = new Date(Date.UTC(date.getUTCFullYear(), Math.floor(date.getUTCMonth() / 3) * 3, 0));
  return previous === priorEnd.toISOString().slice(0, 10);
}

/**
 * A fund's holdings with their change from the prior quarter. `splits` says,
 * for the lines that moved as across a split (filingSplitCandidates), whether
 * a split happened between the filings (estimateHolding). A confirmed split
 * prices Est P&L on split-adjusted shares and measures the change in shares
 * and the action from the prior shares carried across it (`splitRatio`); a
 * line without a factor has no Est P&L (`splitUnread`) and keeps its change
 * as filed.
 */
export function buildFundHoldingRows(data: FundDetailData | null, splits?: SplitFactors): FundHoldingRow[] {
  if (!data?.latestForm) return [];
  const current = aggregateHoldings(data.latestHoldings);
  const comparable = hasComparable13FQuarter(data);
  const previous = aggregateHoldings(comparable ? data.previousHoldings : []);
  // A split that moved an issuer's shares to a new CUSIP: one position, the prior line under its old CUSIP.
  const moved = cusipSplits(current, previous, splits);
  for (const { previousId } of moved.values()) previous.delete(previousId);
  const allKeys = new Set([...current.keys(), ...previous.keys()]);
  // A report read in part (signed out) still states its whole value: each line's weight is of that.
  const totalValue = data.latestReport
    ? data.latestReport.complete || data.latestReport.capped ? data.latestReport.tableValueTotal : null
    : data.latestForm.tableValueTotal;

  return [...allKeys].map((id) => {
    const currentHolding = current.get(id);
    const carried = moved.get(id);
    const previousHolding = carried?.previous ?? previous.get(id);
    const display = currentHolding ?? previousHolding!;
    const value = currentHolding?.value ?? null;
    const shares = currentHolding?.shares ?? null;
    const previousValue = previousHolding?.value ?? null;
    const previousShares = previousHolding?.shares ?? null;
    const valueChange = comparable && (!currentHolding || value != null) && (!previousHolding || previousValue != null)
      ? (value ?? 0) - (previousValue ?? 0)
      : null;
    // The split ratio estimateHolding confirmed carries the prior shares to today's basis for the change and the action too: one rule.
    // A new CUSIP's split is the one the SEC's list or the split record confirms.
    const line = { id, putCall: display.putCall, value, shares, previousValue, previousShares };
    const priced = carried ? priceHolding(line, carried.ratio) : null;
    const estimate: HoldingEstimate = carried
      ? priced ? { kind: "priced", ...priced, ratio: carried.ratio } : { kind: "none" }
      : estimateHolding(line, splits);
    const ratio = carried ? carried.ratio : estimate.kind === "priced" ? estimate.ratio : 1;
    const sharesChange = comparable && (!currentHolding || shares != null) && (!previousHolding || previousShares != null)
      ? sharesDelta(shares ?? 0, previousShares ?? 0, ratio)
      : null;
    const sharesChangePercent = sharesChange != null && previousShares && previousShares !== 0
      ? sharesChange / (previousShares * ratio)
      : null;
    return {
      id,
      ticker: display.ticker,
      issuer: display.issuer,
      cusip: display.cusip,
      titleOfClass: display.titleOfClass,
      putCall: display.putCall,
      shareType: display.shareType,
      value,
      shares,
      weight: value != null && totalValue ? value / totalValue : null,
      previousValue,
      previousShares,
      valueChange,
      estimatedPnl: estimate.kind === "priced" ? estimate.pnl : null,
      ...(ratio !== 1 ? { splitRatio: ratio } : {}),
      ...(estimate.kind === "unread" ? { splitUnread: true, ...(splits?.late?.has(id) ? { splitLate: true } : {}) } : {}),
      ...(carried ? { cusipChange: { previousCusip: carried.previous.cusip, label: cusipSplitLabel(carried.ratio), confirmedBy: carried.confirmedBy } } : {}),
      sharesChange,
      sharesChangePercent,
      action: comparable ? resolveAction(currentHolding, previousHolding, ratio) : "unknown",
      accessionNumber: display.accessionNumber,
    };
  });
}

export function buildFilingPositionRows(
  holdings: ThirteenFHoldingRecord[],
  reportedTotalValue?: number | null,
): FilingPositionRow[] {
  // Filing details are paginated; the loaded page cannot supply a full-report denominator.
  const totalValue = reportedTotalValue;
  return holdings.map((holding, index) => ({
    id: [
      holding.accessionNumber,
      holding.cusip,
      holding.ticker,
      holding.putCall,
      holding.titleOfClass,
      holding.shareType,
      index,
    ].join("|"),
    ticker: holding.ticker,
    issuer: holding.issuer,
    cusip: holding.cusip,
    titleOfClass: holding.titleOfClass,
    putCall: holding.putCall,
    shareType: holding.shareType,
    value: holding.value,
    shares: holding.shares,
    weight: holding.value != null && totalValue ? holding.value / totalValue : null,
    investmentDiscretion: holding.investmentDiscretion,
    votingAuthoritySole: holding.votingAuthoritySole,
    votingAuthorityShared: holding.votingAuthorityShared,
    votingAuthorityNone: holding.votingAuthorityNone,
    accessionNumber: holding.accessionNumber,
  }));
}

export function buildTimelineRows(forms: ThirteenFFormSummary[]): FundTimelineRow[] {
  const reports = buildPeriodReports(forms);
  const selected = [...new Map(forms.map((form) => [form.accessionNumber, form])).values()]
    .sort((left, right) => compareFormRecency(right, left));
  return selected.map((form) => {
    const index = reports.findIndex((report) => report.periodOfReport === form.periodOfReport);
    const report = reports[index];
    const previous = reports[index + 1];
    // A single filing's value is not the combined value of an amended period.
    // Keep every source filing visible, and compare only full adjacent reports.
    const comparable = report?.complete && report.filings.length === 1
      && report.filings[0]?.accessionNumber === form.accessionNumber
      && previous?.complete && adjacentQuarterPeriods(form.periodOfReport, previous.periodOfReport);
    const valueChangePercent = comparable && form.tableValueTotal != null
      && previous.tableValueTotal != null && previous.tableValueTotal !== 0
      ? (form.tableValueTotal - previous.tableValueTotal) / previous.tableValueTotal
      : null;
    return {
      id: form.accessionNumber,
      cik: form.cik,
      companyName: form.companyName,
      periodOfReport: form.periodOfReport,
      filedAsOfDate: form.filedAsOfDate,
      accessionNumber: form.accessionNumber,
      submissionType: form.submissionType,
      amendmentType: form.amendmentType,
      tableValueTotal: form.tableValueTotal,
      tableEntryTotal: form.tableEntryTotal,
      valueChangePercent,
      isAmendment: form.isAmendment,
      url: form.url,
    };
  });
}

function browserSortValue(row: FundBrowserRow, columnId: FundBrowserColumnId): string | number | null {
  switch (columnId) {
    case "return1": return row.priorReturns?.[0]?.value ?? null;
    case "return2": return row.priorReturns?.[1]?.value ?? null;
    case "return3": return row.priorReturns?.[2]?.value ?? null;
    case "fund":
      return row.name;
    case "cik":
      return row.cik;
    case "period":
      return row.periodOfReport ?? null;
    case "filed":
      return row.filedAsOfDate ?? null;
    case "value":
      return row.tableValueTotal ?? null;
    case "rows":
      return row.tableEntryTotal ?? null;
    case "estQuarterReturn":
      return row.estQuarterReturn ?? null;
  }
}

function holdingSortValue(row: FundHoldingRow, columnId: FundHoldingColumnId): string | number | null {
  switch (columnId) {
    case "mine": return row.mine ? 1 : 0;
    case "ticker":
      return row.ticker || row.cusip;
    case "type":
      return row.putCall || row.titleOfClass || row.shareType || null;
    case "issuer":
      return row.issuer;
    case "value":
      return row.value ?? null;
    case "estimatedPnl":
      return row.estimatedPnl ?? null;
    case "weight":
      return row.weight ?? null;
    case "shares":
      return row.shares ?? null;
    case "sharesChange":
      return row.sharesChange ?? null;
    case "action":
      return row.action;
  }
}

function timelineSortValue(row: FundTimelineRow, columnId: FundTimelineColumnId): string | number | null {
  switch (columnId) {
    case "period":
      return row.periodOfReport;
    case "filed":
      return row.filedAsOfDate;
    case "value":
      return row.tableValueTotal ?? null;
    case "rows":
      return row.tableEntryTotal ?? null;
    case "valueChange":
      return row.valueChangePercent ?? null;
    case "form":
      return row.submissionType;
  }
}

function filingPositionSortValue(row: FilingPositionRow, columnId: FilingPositionColumnId): string | number | null {
  switch (columnId) {
    case "ticker":
      return row.ticker || row.cusip;
    case "type":
      return row.putCall || row.titleOfClass || row.shareType || null;
    case "issuer":
      return row.issuer;
    case "value":
      return row.value ?? null;
    case "weight":
      return row.weight ?? null;
    case "shares":
      return row.shares ?? null;
    case "cusip":
      return row.cusip;
    case "discretion":
      return row.investmentDiscretion || null;
  }
}

export function sortBrowserRows(
  rows: FundBrowserRow[],
  preference: FundSortPreference<FundBrowserColumnId>,
): FundBrowserRow[] {
  return [...rows].sort((left, right) => {
    const comparison = compareSortValues(
      browserSortValue(left, preference.columnId),
      browserSortValue(right, preference.columnId),
      preference.direction,
    );
    if (comparison !== 0) return comparison;
    if (preference.columnId === "value" && left.reportedValueRank != null && right.reportedValueRank != null) {
      const rankComparison = left.reportedValueRank - right.reportedValueRank;
      if (rankComparison !== 0) return preference.direction === "desc" ? rankComparison : -rankComparison;
    }
    return left.name.localeCompare(right.name);
  });
}

export function sortFilingPositionRows(
  rows: FilingPositionRow[],
  preference: FundSortPreference<FilingPositionColumnId>,
): FilingPositionRow[] {
  return [...rows].sort((left, right) => {
    const comparison = compareSortValues(
      filingPositionSortValue(left, preference.columnId),
      filingPositionSortValue(right, preference.columnId),
      preference.direction,
    );
    if (comparison !== 0) return comparison;
    return (left.ticker || left.issuer).localeCompare(right.ticker || right.issuer);
  });
}

export function sortHoldingRows(
  rows: FundHoldingRow[],
  preference: FundSortPreference<FundHoldingColumnId>,
): FundHoldingRow[] {
  return [...rows].sort((left, right) => {
    const comparison = compareSortValues(
      holdingSortValue(left, preference.columnId),
      holdingSortValue(right, preference.columnId),
      preference.direction,
    );
    if (comparison !== 0) return comparison;
    return (left.ticker || left.issuer).localeCompare(right.ticker || right.issuer);
  });
}

export function sortTimelineRows(
  rows: FundTimelineRow[],
  preference: FundSortPreference<FundTimelineColumnId>,
): FundTimelineRow[] {
  return [...rows].sort((left, right) => compareSortValues(
    timelineSortValue(left, preference.columnId),
    timelineSortValue(right, preference.columnId),
    preference.direction,
  ));
}

/** The name column takes the room the figures leave; the table lays it out. */
export function buildBrowserColumns(
  options: boolean | { withEstimate?: boolean; rankedByReportedValue?: boolean; withCik?: boolean } = true,
): FundBrowserColumn[] {
  const withEstimate = typeof options === "boolean" ? options : (options.withEstimate ?? true);
  const rankedByReportedValue = typeof options === "boolean" ? false : (options.rankedByReportedValue ?? false);
  // Only a search can list two filers of one name, which their numbers tell apart.
  const withCik = typeof options === "boolean" ? true : (options.withCik ?? true);
  const cikWidth = 12;
  const periodWidth = 11;
  const filedWidth = 11;
  const valueWidth = rankedByReportedValue ? 16 : 11;
  const rowsWidth = 9;
  const retWidth = withEstimate ? 9 : 0;
  return [
    { id: "fund", label: "FUND", width: 18, align: "left", flexGrow: 1 },
    ...(withCik ? [{ id: "cik" as const, label: "CIK", width: cikWidth, align: "left" as const }] : []),
    { id: "period", label: "PERIOD", width: periodWidth, align: "left", omitWhenSame: true },
    ...(retWidth > 0 ? [{ id: "estQuarterReturn" as const, label: "EST 13F", width: retWidth, align: "right" as const }] : []),
    { id: "value", label: rankedByReportedValue ? "REPORTED VALUE" : "VALUE", width: valueWidth, align: "right" },
    { id: "rows", label: "HOLDINGS", width: rowsWidth, align: "right" },
    { id: "filed", label: "FILED", width: filedWidth, align: "left" },
  ];
}

/**
 * The performance list's earlier quarters, a column each after the fund's own: newest first, or oldest first with
 * the newest on the right (`AppConfig.newestPeriod`). Each keeps its id, `return1` the quarter before the list's.
 */
export function priorReturnColumns(history: readonly { quarter: string }[], newestRight: boolean): FundBrowserColumn[] {
  return periodSlots(history, newestRight).map(({ period, index }) => ({
    id: `return${index + 1}` as FundBrowserColumnId, label: period.quarter, width: 10, align: "right", omitWhenEmpty: true,
  }));
}

/**
 * How the performance list lays out its earlier quarters' returns with the newest on the right: it opens on its last
 * column, the newest quarter, in the terminal as on the desktop. Too narrow for them all on the desktop, the oldest
 * quarter leaves first, then the fund's own columns from the right, as they do with the newest first.
 */
export function performanceColumnLayout(columns: readonly FundBrowserColumn[], newestRight: boolean): {
  openAtEnd: boolean;
  columnDropOrder?: FundBrowserColumnId[];
} {
  const isReturn = (column: FundBrowserColumn) => column.id.startsWith("return");
  if (!newestRight || !columns.some(isReturn)) return { openAtEnd: false };
  return {
    openAtEnd: true,
    columnDropOrder: [...columns.filter(isReturn), ...columns.filter((column) => !isReturn(column)).slice(1).reverse()].map((column) => column.id),
  };
}

export function buildFilingPositionColumns(): FilingPositionColumn[] {
  const tickerWidth = 9;
  const typeWidth = 8;
  const valueWidth = 12;
  const weightWidth = 8;
  const sharesWidth = 11;
  const cusipWidth = 10;
  const discretionWidth = 8;
  return [
    { id: "ticker", label: "TICKER", width: tickerWidth, align: "left" },
    { id: "type", label: "TYPE", width: typeWidth, align: "left" },
    { id: "issuer", label: "ISSUER", width: 16, align: "left", flexGrow: 1 },
    { id: "value", label: "VALUE", width: valueWidth, align: "right" },
    { id: "weight", label: "13F %", width: weightWidth, align: "right" },
    { id: "shares", label: "SHARES", width: sharesWidth, align: "right" },
    { id: "cusip", label: "CUSIP", width: cusipWidth, align: "left" },
    { id: "discretion", label: "DISCR", width: discretionWidth, align: "left" },
  ];
}

export function buildHoldingColumns(): FundHoldingColumn[] {
  const tickerWidth = 9;
  const typeWidth = 8;
  const valueWidth = 12;
  const pnlWidth = 12;
  const weightWidth = 8;
  const sharesWidth = 11;
  const changeWidth = 11;
  const actionWidth = 7;
  return [
    { id: "ticker", label: "TICKER", width: tickerWidth, align: "left" },
    { id: "type", label: "TYPE", width: typeWidth, align: "left" },
    { id: "issuer", label: "ISSUER", width: 18, align: "left", flexGrow: 1 },
    { id: "value", label: "VALUE", width: valueWidth, align: "right" },
    { id: "estimatedPnl", label: "EST P&L", width: pnlWidth, align: "right" },
    { id: "weight", label: "13F %", width: weightWidth, align: "right" },
    { id: "shares", label: "SHARES", width: sharesWidth, align: "right" },
    { id: "sharesChange", label: "QOQ", width: changeWidth, align: "right" },
    { id: "action", label: "ACTION", width: actionWidth, align: "left" },
  ];
}

export function buildTimelineColumns(width: number): FundTimelineColumn[] {
  const periodWidth = 11;
  const filedWidth = 11;
  const valueWidth = 12;
  const rowsWidth = 9;
  const changeWidth = 9;
  const formWidth = Math.max(10, width - periodWidth - filedWidth - valueWidth - rowsWidth - changeWidth - 7);
  return [
    { id: "period", label: "PERIOD", width: periodWidth, align: "left" },
    { id: "filed", label: "FILED", width: filedWidth, align: "left" },
    { id: "value", label: "VALUE", width: valueWidth, align: "right" },
    { id: "rows", label: "HOLDINGS", width: rowsWidth, align: "right" },
    { id: "valueChange", label: "VALUE%", width: changeWidth, align: "right" },
    { id: "form", label: "FORM", width: formWidth, align: "left" },
  ];
}

export function selectedIndexById<T extends { id: string }>(rows: T[], selectedId: string | null): number {
  const index = rows.findIndex((row) => row.id === selectedId);
  return index >= 0 ? index : rows.length > 0 ? 0 : -1;
}

export function positionType(row: {
  putCall: string;
  titleOfClass: string;
  shareType: string;
}): string {
  const putCall = row.putCall.trim().toUpperCase();
  if (putCall === "PUT" || putCall === "CALL") return putCall;
  const title = row.titleOfClass.trim().toUpperCase();
  if (title) return title;
  const shareType = row.shareType.trim().toUpperCase();
  return shareType || MISSING_VALUE;
}

export function isCikQuery(query: string): boolean {
  return CIK_RE.test(query.trim());
}
