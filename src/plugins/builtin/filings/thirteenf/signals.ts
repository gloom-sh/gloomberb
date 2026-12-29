import { getLanguage, tf } from "../../../../i18n";
import { apiClient } from "../../../../api-client";
import type { PaneFooterSegment } from "../../../../components";
import { formatShortDate } from "../../../../utils/datetime-format";
import type { HoldingAction } from "./types";
import { newestDueQuarter, thirteenFDueDate } from "./model";
import { movedListing, movedListingNote } from "../../../../tickers/listing-fate";
import { logFailure } from "../../../../utils/log-failure";
import { zonedDateKey } from "../../../../utils/zoned-date-time";

export interface TickerHolderRow {
  id: string;
  cik: string;
  fund: string;
  ticker: string;
  cusip: string;
  issuer: string;
  type: string;
  value: number | null;
  shares: number | null;
  /** Shares at the prior period end when the two reports compare: 0 for a new position, null when unknown. Absent from an older service. */
  previousShares?: number | null;
  weight: number | null;
  previousWeight: number | null;
  weightChange: number | null;
  action: HoldingAction;
}
export interface CrowdingRow {
  id: string;
  ticker: string;
  cusip: string;
  issuer: string;
  type: string;
  holderCount: number;
  newCount: number;
  exitCount: number;
  comparedFunds: number;
  totalValue: number | null;
  weightChange: number | null;
}
interface SignalsBase {
  quarter: string;
  period: string;
  previousPeriod: string;
  fallbackFromPeriod?: string;
  warnings: string[];
  asOf: string;
}

type QuarterFallback = Pick<SignalsBase, "period" | "fallbackFromPeriod"> | null | undefined;
const quarterEnd = /^\d{4}-(03-31|06-30|09-30|12-31)$/;

export function quarterFallbackText(data: QuarterFallback, now = new Date()): string | null {
  return quarterFallbackForms(data, now)?.[0] ?? null;
}

/**
 * The note and its shorter forms, longest first, for a footer row with less room.
 */
function quarterFallbackForms(data: QuarterFallback, now: Date, localize = false): [string, ...string[]] | null {
  if (!data || !quarterEnd.test(data.period)) return null;
  const latest = newestDueQuarter(now).period;
  const requested = data.fallbackFromPeriod ?? "";
  const target = latest > data.period || !quarterEnd.test(requested) ? latest : requested;
  if (target <= data.period) return null;
  const year = target.slice(0, 4) !== data.period.slice(0, 4) ? "numeric" : false;
  const due = thirteenFDueDate(target);
  const overdue = due < zonedDateKey(now.getTime(), "America/New_York");
  // Reports always use the English wording, even when captured from a translated pane.
  if (localize && getLanguage() === "zh-CN") {
    const date = (day: string) => year ? day : day.slice(5);
    const dates = { newer: date(target), shown: date(data.period), due: date(due) };
    return overdue ? [
      tf("{newer} holders still being indexed; showing {shown}", dates),
      tf("{newer} indexing; showing {shown}", dates),
      tf("{newer} indexing", dates),
    ] : [
      tf("{newer} holders not indexed yet (13Fs due {due}); showing {shown}", dates),
      tf("{newer} not indexed; showing {shown}", dates),
      tf("{newer} not indexed yet", dates),
    ];
  }
  const date = (period: string) => formatShortDate(period, { utc: true, year, language: "en" });
  const newer = date(target);
  const shown = `showing ${date(data.period)}`;
  if (overdue) return [
    `${newer} holders still being indexed; ${shown}`,
    `${newer} still indexing; ${shown}`,
    `${newer} indexing; ${shown}`,
    `${newer} indexing; ${date(data.period)}`,
    `${newer} indexing`,
  ];
  return [
    `${newer} holders not indexed yet (13Fs due ${date(due)}); ${shown}`,
    `${newer} holders not indexed yet; ${shown}`,
    `${newer} not indexed; ${shown}`,
    `${newer} not indexed yet`,
  ];
}

export function quarterFallbackFooter(data: QuarterFallback, now = new Date()): PaneFooterSegment[] {
  const forms = quarterFallbackForms(data, now, true);
  if (!forms || !data) return [];
  const [text, ...shorter] = forms;
  // The quarter shown is the data's own date, so the row keeps it.
  const quarter = tf("showing {shown}", { shown: getLanguage() === "zh-CN" ? data.period : formatShortDate(data.period, { utc: true }) });
  return [{ id: "quarter-fallback", notice: text, row: { parts: [{ text: quarter, tone: "muted" }] }, parts: [{ text, tone: "warning" }], variants: shorter.map((form) => [{ text: form, tone: "warning" as const }]) }];
}
export interface TickerHoldings extends SignalsBase {
  ticker: string;
  rows: TickerHolderRow[];
  holderCount: number;
  newCount: number | null;
  exitCount: number | null;
  totalValue: number | null;
  valueScope: string;
  hasMore: boolean;
  nextOffset: number;
}

/** Conflicting identifiers can leave the entry and exit totals unknown. */
export function netFundChange({ newCount, exitCount }: Pick<TickerHoldings, "newCount" | "exitCount">): number | null {
  return newCount == null || exitCount == null ? null : newCount - exitCount;
}

export interface Crowding extends SignalsBase {
  rows: CrowdingRow[];
  requestedFunds: number;
  sourceFunds: number;
  loadedFunds: number;
}
export async function loadTickerHoldings(ticker: string, offset = 0, signal?: AbortSignal): Promise<TickerHoldings> {
  signal?.throwIfAborted();
  const result = await apiClient.getCloudSec13F("ticker-holdings", { tickers: ticker, offset, limit: 25 }, { signal }) as TickerHoldings;
  signal?.throwIfAborted();
  return result;
}
/**
 * What a ticker's 13F holders are read under: the symbol its company trades
 * as now when it moved (SQ became XYZ), with the note that says so, asked
 * before any holders request. The holders source maps a symbol to its
 * security, and an old one maps to nothing: it gave up after 20 s.
 */
export async function holdersTicker(ticker: string, marketData: Parameters<typeof movedListing>[1] | null | undefined): Promise<{ ticker: string; note?: string }> {
  const change = marketData ? await movedListing({ symbol: ticker }, marketData)
    .catch(logFailure("thirteenf-signals", "Read whether a 13F ticker moved failed", null)) : null;
  return change ? { ticker: change.tradesAs, note: movedListingNote(change) } : { ticker };
}
export async function loadCrowding(signal?: AbortSignal): Promise<Crowding> {
  signal?.throwIfAborted();
  const result = await apiClient.getCloudSec13F("crowding", { limit: 25 }) as Crowding;
  signal?.throwIfAborted();
  return result;
}
export function appendTickerHoldings(current: TickerHoldings, page: TickerHoldings): TickerHoldings {
  if (current.ticker !== page.ticker || current.period !== page.period) return page;
  const rows = [...new Map([...current.rows, ...page.rows].map(row => [row.id, row])).values()];
  return { ...page, rows, warnings: [...new Set([...current.warnings, ...page.warnings])], totalValue: rows.filter(row => row.action !== "exit").reduce<number | null>((total, row) => total != null && row.value != null ? total + row.value : null, 0), valueScope: "loaded funds" };
}
