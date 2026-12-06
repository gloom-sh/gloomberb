import {
  type Forms13FReadOptions,
  type HoldingsSession,
  holdingsSessionCurrent,
  inHoldingsSession,
  isSignInChange,
  listThirteenFFormHoldings,
  listThirteenFFormHoldingsPage,
  listThirteenFForms,
  listThirteenFFilingsPage,
  listTopThirteenFFunds,
  loadThirteenFFilerStatus,
  lookupThirteenFHoldersByCusip,
  lookupThirteenFTickers,
  normalizeCik,
  retryAfterSeconds,
  searchThirteenFFunds,
  thirteenFReadError,
} from "./api";
import { isoDateDaysAgo, isoDateToday, isoDateYearsAgo } from "../../../../utils/calendar-date";
import { abortable, OperationTimeoutError, withDeadline } from "../../../../utils/async-deadline";
import { logFailure } from "../../../../utils/log-failure";
import { quarterFallbackText } from "./signals";
import { cappedReadText, THIRTEENF_MAX_LIMIT } from "./report-notes";
import {
  amendmentKind,
  buildBrowserRows,
  filingGapFor,
  estimateFilingQuarterReturn,
  hasComparable13FQuarter,
  latestLikely13FQuarter,
  oneFundPerCik,
  buildPeriodReports,
  dedupeLatestForms,
  filingSplitCandidates,
  type FilingQuarterReturn,
  type SplitFactors,
} from "./model";
import { mapWithConcurrency } from "../../../../utils/concurrency";
import { describeTickerChange, movedAwayChange, startTickerChangeLookup } from "../../../../tickers/ticker-changes";
import type { DataProvider } from "../../../../types/data-provider";
import { prefetchSplitHistories, readSplitHistory, type SplitHistorySource } from "./split-history";
import type {
  FundBrowserRow,
  FundDetailData,
  ThirteenFBrowserTab,
  ThirteenFDetailLoading,
  ThirteenFFilingGap,
  ThirteenFFund,
  ThirteenFHoldingRecord,
  ThirteenFTopFund,
  ThirteenFPeriodReport,
} from "./types";

const BROWSER_PAGE_LIMIT = 75;
const LATEST_FILINGS_PAGE_LIMIT = 120;
const FORM_ENRICHMENT_LIMIT = 35;

async function loadReportsForFunds(
  funds: ThirteenFFund[],
  options: Forms13FReadOptions & { from: string; to: string; signal?: AbortSignal; periods?: Map<string, string> },
): Promise<{ reports: Map<string, ThirteenFPeriodReport>; warning?: string }> {
  const reports = new Map<string, ThirteenFPeriodReport>();
  const failures: string[] = [];
  let index = 0;
  async function worker() {
    while (!options.signal?.aborted && index < funds.length) {
      const fund = funds[index++]!;
      try {
        const selectedPeriod = options.periods?.get(fund.cik);
        // The row shows one quarter's report: its filings date the row's saved copy.
        const forms = await listThirteenFForms(fund.cik, options.from, options.to, 100, options.signal,
          { ...options, shownPeriod: selectedPeriod ?? "newest" });
        const periods = buildPeriodReports(forms);
        const report = selectedPeriod ? periods.find((item) => item.periodOfReport === selectedPeriod) : periods[0];
        if (report) reports.set(fund.cik, report);
      } catch {
        if (options.signal?.aborted) throw options.signal.reason;
        failures.push(`${fund.cik}: filing metadata unavailable.`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(5, funds.length) }, worker));
  return { reports, ...(failures.length ? { warning: failures.join(" ") } : {}) };
}

function copyReportFields(rows: FundBrowserRow[], nextRows: FundBrowserRow[]) {
  const byId = new Map(nextRows.map((row) => [row.id, row]));
  for (const row of rows) {
    const next = byId.get(row.id);
    if (!next) continue;
    row.name = next.name;
    row.periodOfReport = next.periodOfReport;
    row.filedAsOfDate = next.filedAsOfDate;
    row.tableValueTotal = next.tableValueTotal;
    row.tableEntryTotal = next.tableEntryTotal;
    if ("estQuarterReturn" in next) row.estQuarterReturn = next.estQuarterReturn;
  }
}

function fillReports(
  result: BrowserLoadResult,
  rows: FundBrowserRow[],
  pending: Promise<{ reports: Map<string, ThirteenFPeriodReport>; warning?: string }>,
  rebuild: (reports: Map<string, ThirteenFPeriodReport>) => FundBrowserRow[],
  signal?: AbortSignal,
) {
  result.reportsLoaded = pending.then(({ reports, warning }) => {
    if (signal?.aborted) return;
    copyReportFields(rows, rebuild(reports));
    if (warning) result.warning = [result.warning, warning].filter(Boolean).join(" ");
  }).catch((error: unknown) => {
    if (signal?.aborted) return;
    throw error;
  });
}

export interface BrowserLoadResult {
  rows: FundBrowserRow[];
  period?: string;
  quarter?: string;
  /** Present when the performance list is ranked by reported value instead of estimated returns. */
  reportedValue?: {
    through: string;
    complete: boolean;
    sourceAsOf?: string;
  };
  warning?: string;
  /** A refresh failed and the oldest copy that answered instead was saved at this time (ms). */
  savedAt?: number;
  hasMore?: boolean;
  nextOffset?: number;
  reportsLoaded?: Promise<void>;
}

export async function loadBrowserRows(
  tab: ThirteenFBrowserTab,
  query: string,
  signal?: AbortSignal,
  options: Pick<Forms13FReadOptions, "forceRefresh" | "onSavedCopy"> & { offset?: number; limit?: number } = {},
): Promise<BrowserLoadResult> {
  const warnings: string[] = [];
  const page: { result?: BrowserLoadResult; savedAt?: number } = {};
  const onSavedCopy = (savedAt: number) => {
    page.savedAt = Math.min(page.savedAt ?? savedAt, savedAt);
    // The rows' reports answer after the page does, and their copies date it too.
    if (page.result) page.result.savedAt = page.savedAt;
    options.onSavedCopy?.(savedAt);
  };
  const result = await loadBrowserPage(tab, query, signal, { ...options, onSavedCopy, onWarning: warning => warnings.push(warning) });
  page.result = result;
  if (page.savedAt != null) result.savedAt = page.savedAt;
  if (warnings.length) result.warning = [...new Set([result.warning, ...warnings].filter(Boolean))].join(" ") || undefined;
  return result;
}

/** The oldest saved copy a load answered from (`savedAt`), each also passed on to `onSavedCopy`. */
function savedCopies(onSavedCopy?: (savedAt: number) => void) {
  const copies: { savedAt?: number; note: (savedAt: number) => void } = {
    note: (savedAt) => {
      copies.savedAt = Math.min(copies.savedAt ?? savedAt, savedAt);
      onSavedCopy?.(savedAt);
    },
  };
  return copies;
}

/**
 * Slices raw newest-first 13F filings into one page of at most `limit` distinct
 * managers and reports how many raw upstream rows were consumed (accounting for
 * malformed rows dropped before slicing) so consecutive pages advance by exact
 * raw offsets and never skip managers or misreport exhaustion.
 */
export function sliceLatestFilingsPage<T extends { cik: string }>(
  items: readonly { rawIndex: number; form: T }[],
  rawCount: number,
  limit: number,
): { consumed: T[]; consumedRawCount: number; hasRemaining: boolean } {
  const target = Math.max(1, limit);
  const seen = new Set<string>();
  let stopItemIndex = items.length;
  for (let index = 0; index < items.length; index += 1) {
    const cik = items[index]!.form.cik;
    if (seen.size < target) {
      seen.add(cik);
      continue;
    }
    if (seen.has(cik)) continue;
    stopItemIndex = index;
    break;
  }
  const consumed = items.slice(0, stopItemIndex).map((item) => item.form);
  const hasRemaining = stopItemIndex < items.length;
  const consumedRawCount = hasRemaining ? items[stopItemIndex]!.rawIndex : rawCount;
  return { consumed, consumedRawCount, hasRemaining };
}

async function loadBrowserPage(
  tab: ThirteenFBrowserTab,
  query: string,
  signal?: AbortSignal,
  options: Forms13FReadOptions & { offset?: number; limit?: number } = {},
): Promise<BrowserLoadResult> {
  const now = new Date();
  const from = isoDateYearsAgo(2, now);
  const to = isoDateToday(now);
  const quarter = latestLikely13FQuarter(now);
  const offset = Math.max(0, options.offset ?? 0);
  const browserLimit = Math.max(1, options.limit ?? BROWSER_PAGE_LIMIT);
  const latestLimit = Math.max(1, options.limit ?? LATEST_FILINGS_PAGE_LIMIT);
  const apiOptions = { forceRefresh: options.forceRefresh, onWarning: options.onWarning, onSavedCopy: options.onSavedCopy };
  const pageApiOptions = { ...apiOptions, offset };

  if (tab === "performance") {
    const topFunds = await listTopThirteenFFunds(quarter, browserLimit, signal, pageApiOptions);
    const reported = topFunds.find((fund) => fund.reportedValue)?.reportedValue;
    if (reported) {
      return {
        rows: buildBrowserRows({ topFunds, source: "performance" }),
        quarter,
        period: topFunds[0]?.periodOfReport,
        reportedValue: {
          through: reported.through,
          complete: reported.complete,
          ...(reported.sourceAsOf ? { sourceAsOf: reported.sourceAsOf } : {}),
        },
        hasMore: topFunds.length >= browserLimit,
        nextOffset: offset + topFunds.length,
      };
    }
    const quarters = priorQuarters(quarter);
    const history = await loadRankingHistory(quarters, signal, apiOptions);
    const funds: ThirteenFFund[] = topFunds.map((fund) => ({ cik: fund.cik, name: fund.name }));
    const rows = buildBrowserRows({ topFunds, source: "performance" }).map(row => ({ ...row, priorReturns: quarters.map((previous, index) => ({ quarter: previous, value: history[index]?.get(row.cik) ?? null })) }));
    const result: BrowserLoadResult = {
      rows,
      quarter,
      period: topFunds[0]?.periodOfReport,
      hasMore: topFunds.length >= browserLimit,
      nextOffset: offset + topFunds.length,
    };
    fillReports(result, rows, loadReportsForFunds(funds.slice(0, Math.min(browserLimit, FORM_ENRICHMENT_LIMIT)), {
      from, to, signal, ...apiOptions,
      periods: new Map(topFunds.map((fund) => [fund.cik, fund.periodOfReport])),
    }), (reports) => buildBrowserRows({ topFunds, reports, source: "performance" }), signal);
    return result;
  }

  if (tab === "latest") {
    const windowFrom = isoDateDaysAgo(21, now);
    // One filer can submit many back-dated quarters in one day, so fetch extra raw filings before deduplicating per CIK.
    let fetchLimit = Math.min(THIRTEENF_MAX_LIMIT, Math.max(latestLimit * 4, 60));
    let rawPage = await listThirteenFFilingsPage(windowFrom, to, fetchLimit, signal, pageApiOptions);
    let page = sliceLatestFilingsPage(rawPage.items, rawPage.rawCount, latestLimit);
    let shownRows = buildBrowserRows({ latestFilings: page.consumed, source: "latest" });
    while (shownRows.length < latestLimit && rawPage.rawCount >= fetchLimit && fetchLimit < THIRTEENF_MAX_LIMIT) {
      fetchLimit = THIRTEENF_MAX_LIMIT;
      rawPage = await listThirteenFFilingsPage(windowFrom, to, fetchLimit, signal, pageApiOptions);
      page = sliceLatestFilingsPage(rawPage.items, rawPage.rawCount, latestLimit);
      shownRows = buildBrowserRows({ latestFilings: page.consumed, source: "latest" });
    }
    const shownCiks = new Set(shownRows.map((row) => row.cik));
    // An original filing or a restatement is its period's whole report, and an
    // amendment of unknown kind shows no totals either way: only one that adds
    // NEW HOLDINGS needs the fund's earlier filing for its quarter's totals.
    const selected = dedupeLatestForms(page.consumed).filter((form) => shownCiks.has(form.cik) && amendmentKind(form) === "new-holdings");
    // Advance only past the raw rows actually consumed for this page so undisplayed rows stay reachable on the next page.
    const hasMore = page.hasRemaining || rawPage.rawCount >= fetchLimit;
    const result: BrowserLoadResult = {
      rows: shownRows,
      period: page.consumed[0]?.periodOfReport ?? rawPage.items[0]?.form.periodOfReport,
      hasMore,
      nextOffset: offset + page.consumedRawCount,
    };
    fillReports(result, shownRows, loadReportsForFunds(selected.map((form) => ({ cik: form.cik, name: form.companyName })), {
      from, to, signal, ...apiOptions,
      periods: new Map(selected.map((form) => [form.cik, form.periodOfReport])),
    }), (reports) => buildBrowserRows({ latestFilings: page.consumed, reports, source: "latest" }), signal);
    return result;
  }

  if (tab === "byTicker") {
    const ticker = query.trim().toUpperCase();
    if (!ticker) return { rows: [], quarter };
    const tickers = await lookupThirteenFTickers([ticker], signal, apiOptions);
    const exact = tickers.filter((item) => item.ticker === ticker);
    const candidates = exact.length > 0 ? exact : tickers;
    const cusips = [...new Set(candidates.map((item) => item.cusip).filter(Boolean))];
    const cusip = cusips.length === 1 ? cusips[0] : undefined;
    if (!cusip) {
      return {
        rows: [],
        quarter,
        warning: cusips.length === 0 ? `No CUSIP found for ${ticker}` : `Ambiguous CUSIP for ${ticker}`,
      };
    }
    const periodOfReport = quarterToPeriod(quarter);
    try {
      const holders = await lookupThirteenFHoldersByCusip(cusip, periodOfReport, signal, apiOptions);
      const fallback = holders.periodOfReport < periodOfReport
        ? quarterFallbackText({ period: holders.periodOfReport, fallbackFromPeriod: holders.fallbackFromPeriod ?? periodOfReport }) : null;
      const pageCiks = holders.ciks.slice(offset, offset + browserLimit);
      const funds = pageCiks.map((cik) => ({ cik, name: cik }));
      const rows = buildBrowserRows({ funds, source: "ticker" });
      const result: BrowserLoadResult = {
        rows,
        period: holders.periodOfReport,
        ...(fallback ? { warning: `${fallback}.` } : {}),
        hasMore: holders.ciks.length > offset + pageCiks.length,
        nextOffset: offset + pageCiks.length,
      };
      fillReports(result, rows, loadReportsForFunds(funds, {
        from, to, signal, ...apiOptions,
        periods: new Map(pageCiks.map((cik) => [cik, holders.periodOfReport])),
      }), (reports) => buildBrowserRows({
        funds: pageCiks.map((cik) => ({ cik, name: reports.get(cik)?.filings.at(-1)?.companyName || cik })),
        reports,
        source: "ticker",
      }), signal);
      return result;
    } catch (error) {
      return {
        rows: [],
        quarter,
        warning: error instanceof Error ? error.message : "Ticker holder lookup failed",
      };
    }
  }

  const trimmed = query.trim();
  if (!trimmed) return { rows: [], quarter };
  if (/^\d{6,10}$/.test(trimmed)) {
    const cik = normalizeCik(trimmed);
    const forms = await listThirteenFForms(cik, from, to, 100, signal, { ...apiOptions, shownPeriod: "newest" });
    const report = buildPeriodReports(forms)[0];
    const form = report?.filings.at(-1);
    const fund = { cik, name: form?.companyName || cik };
    const reports = new Map<string, ThirteenFPeriodReport>();
    if (report) reports.set(cik, report);
    return {
      rows: buildBrowserRows({ funds: [fund], reports, source: "funds" }),
      period: form?.periodOfReport,
      hasMore: false,
      nextOffset: offset + 1,
    };
  }
  // The rows show each fund's report, whose filings date the page: the names found, and the ranking, date it only
  // when no report answers, or when a ranked fund is shown (ARK's 30 Sep report read on 13 Nov, not the name
  // search read on 7 Nov).
  const listed: { savedAt?: number } = {};
  const noteListed = (savedAt: number) => { listed.savedAt = Math.min(listed.savedAt ?? savedAt, savedAt); };
  const found = await searchThirteenFFunds(trimmed, browserLimit, signal, { ...pageApiOptions, onSavedCopy: noteListed });
  const funds = oneFundPerCik(found);
  let rankedAt: number | undefined;
  const topFunds = await listTopThirteenFFunds(quarter, browserLimit, signal, { ...apiOptions, onSavedCopy: (savedAt) => { rankedAt = savedAt; } })
    .catch((error: unknown): ThirteenFTopFund[] => {
      if (!signal?.aborted) logFailure("thirteenf.data", "Load performance ranks for fund search failed")(error);
      return [];
    });
  const topByCik = new Map(topFunds.map((fund) => [fund.cik, fund]));
  const matchedTopFunds = funds
    .map((fund) => topByCik.get(fund.cik))
    .filter((fund): fund is ThirteenFTopFund => !!fund);
  if (rankedAt != null && matchedTopFunds.length > 0) options.onSavedCopy?.(rankedAt);
  const rows = buildBrowserRows({ funds: oneFundPerCik(found), topFunds: matchedTopFunds, source: "funds" });
  const result: BrowserLoadResult = {
    rows,
    quarter,
    hasMore: found.length >= browserLimit,
    nextOffset: offset + found.length,
  };
  fillReports(result, rows, loadReportsForFunds(funds.slice(0, Math.min(browserLimit, FORM_ENRICHMENT_LIMIT)), {
    from, to, signal, ...apiOptions,
  }).then((loaded) => {
    if (loaded.reports.size === 0 && listed.savedAt != null) options.onSavedCopy?.(listed.savedAt);
    return loaded;
  }), (reports) => buildBrowserRows({
    funds: oneFundPerCik(found, reports),
    topFunds: matchedTopFunds,
    reports,
    source: "funds",
  }), signal);
  return result;
}

/** How long a fund's report waits on EDGAR's filing list before it goes out unchecked. */
const FILER_STATUS_TIMEOUT_MS = 4_000;

/**
 * What the fund filed for the newest quarter past its deadline, when its
 * latest report (`latestPeriod`) predates that quarter: EDGAR says whether it
 * was a 13F-NT and who reported instead. Null when the report is current; a
 * gap with `checked: false` when EDGAR could not be asked (a server without
 * the route, a failure, or no answer within the deadline).
 */
export async function loadFilingGap(
  cik: string,
  latestPeriod: string | null | undefined,
  signal?: AbortSignal,
  now = new Date(),
  options: { forceRefresh?: boolean; timeoutMs?: number } = {},
): Promise<ThirteenFFilingGap | null> {
  if (!filingGapFor(latestPeriod, null, now)) return null;
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timeoutMs = options.timeoutMs ?? FILER_STATUS_TIMEOUT_MS;
  try {
    const status = await withDeadline(
      loadThirteenFFilerStatus(cik, controller.signal, { forceRefresh: options.forceRefresh }),
      timeoutMs,
      `13F filer status timed out after ${timeoutMs}ms`,
      (error) => controller.abort(error),
    ).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      return null;
    });
    return filingGapFor(latestPeriod, status, now);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** The three quarters before `quarter` (`2026Q2`), newest first, as the performance list's columns name them. */
function priorQuarters(quarter: string): string[] {
  return [1, 2, 3].map(back => {
    const year = Number(quarter.slice(0, 4));
    const index = Number(quarter.at(-1)) - 1 - back;
    return `${year + Math.floor(index / 4)}Q${((index % 4) + 4) % 4 + 1}`;
  });
}

/** Each quarter's ranked estimates by CIK; a quarter whose ranking fails is empty, with a warning. */
async function loadRankingHistory(
  quarters: readonly string[],
  signal: AbortSignal | undefined,
  options: Forms13FReadOptions,
): Promise<Array<Map<string, number | null>>> {
  return Promise.all(quarters.map(async previous => {
    try { return new Map((await listTopThirteenFFunds(previous, 100, signal, options)).filter(fund => fund.periodOfReport === quarterToPeriod(previous)).map(fund => [fund.cik, fund.pnl])); }
    catch (error) { if (signal?.aborted) throw error; options.onWarning?.(`${previous}: performance ranking unavailable.`); return new Map<string, number | null>(); }
  }));
}

/** How far down the performance ranking a fund's own row is looked for. */
const RANKING_LOOKUP_LIMIT = 100;

/** One fund's row of the performance list, and where its estimate comes from. */
export interface FundPerformanceResult extends BrowserLoadResult {
  /** `ranking`: the fund's own row of the ranking; `filings`: estimated from its last two filings; null: neither has one. */
  basis: "ranking" | "filings" | null;
  /**
   * The fund in its latest quarter's ranking: `ranked` (with or without a
   * return), `unranked`, or `unavailable` when the ranking failed to load;
   * null without a filed quarter.
   */
  ranking: "ranked" | "unranked" | "unavailable" | null;
  /** Lines of a filings estimate split between the filings (priced split-adjusted) and those left out; see estimateFilingQuarterReturn. */
  splits?: FilingQuarterReturn["splits"];
  skipped?: FilingQuarterReturn["skipped"];
  /** What the lines left out weighed in the book at the quarter's start, as a fraction. */
  skippedShare?: number;
  /** What EDGAR shows for the quarter after the fund's latest report, when it is behind (loadFundDetail). */
  filingGap?: ThirteenFFilingGap | null;
  /** Why there is no estimate, when there is none. */
  unavailable?: string;
}

/** A ticker's split factor, new shares per old, after one day through another: 1 for none, null when its actions cannot be read. */
export type SplitFactorLookup = ((ticker: string, after: string, through: string) => Promise<number | null>) & {
  /** Starts reading every ticker a pass will look up, so they go out together before the first is waited on. */
  prefetch?(tickers: readonly string[]): void;
};

/** Where a ticker's split factor is read: its split history, and its change record when it has none. */
export type SplitFactorSource = SplitHistorySource & Pick<DataProvider, "getTickerChanges">;

/** The least provider adjustment that is a share split: 5:4. A spinoff's price adjustment, nearer 1, changes no share count. */
const MIN_SPLIT_FACTOR = 1.25;

/** The share splits a ticker's own corporate actions show, as one factor; see corporateSplitFactor. */
async function ownSplitFactor(marketData: SplitHistorySource, ticker: string, after: string, through: string): Promise<number | null> {
  if (!marketData.getCorporateActions && !marketData.getSplitHistoryBatch) return null;
  const history = await readSplitHistory(marketData, ticker);
  if (!history || history.coverage === "unavailable") return null;
  return history.splits.reduce((factor, split) => {
    const ratio = split.fromFactor && split.toFactor ? split.toFactor / split.fromFactor : split.ratio;
    const inWindow = split.date.slice(0, 10) > after && split.date.slice(0, 10) <= through;
    return inWindow && ratio && Number.isFinite(ratio) && Math.abs(Math.log(ratio)) >= Math.log(MIN_SPLIT_FACTOR) - 1e-9 ? factor * ratio : factor;
  }, 1);
}

/** How long a renamed ticker's change record is waited for. */
const RENAME_LOOKUP_MS = 5_000;

/**
 * The share splits a ticker's corporate actions show after `after` through
 * `through` (ex-dates, `YYYY-MM-DD`), as one factor of new shares per old: 1
 * for none, null when the source has no corporate actions or says it has no
 * splits for the ticker.
 *
 * A ticker its company has left (BK became BNY, VSCO became VSXY) has none of
 * its own, so when the ticker's actions are unreadable they are asked of the
 * symbol the company trades as now, once, when its change record says nothing
 * lists under the old one. A ticker with no such record stays unreadable.
 *
 * A ticker's splits are read once a session (readSplitHistory), however many
 * funds, reopens and refreshes ask for them.
 */
async function corporateSplitFactor(marketData: SplitFactorSource, ticker: string, after: string, through: string): Promise<number | null> {
  let failure: unknown;
  const own = await ownSplitFactor(marketData, ticker, after, through).catch((error: unknown) => { failure = error; return null; });
  if (own != null) return own;
  const payload = await startTickerChangeLookup(marketData, ticker).settle(RENAME_LOOKUP_MS);
  const current = movedAwayChange(describeTickerChange(ticker, payload))?.tradesAs;
  if (!current || current.toUpperCase() === ticker.trim().toUpperCase()) {
    if (failure) throw failure;
    return null;
  }
  return ownSplitFactor(marketData, current, after, through);
}

/** corporateSplitFactor as a SplitFactorLookup, whose pass reads every candidate's splits ahead in a few batched requests. */
export function corporateSplitLookup(marketData: SplitFactorSource): SplitFactorLookup {
  return Object.assign(
    (ticker: string, after: string, through: string) => corporateSplitFactor(marketData, ticker, after, through),
    { prefetch: (tickers: readonly string[]) => prefetchSplitHistories(marketData, tickers) },
  );
}

/** Corporate-action lookups in flight at once for one fund's split candidates. */
const SPLIT_LOOKUP_CONCURRENCY = 6;
/** How long one ticker's corporate actions are waited for before its split reads as unconfirmed. */
const SPLIT_LOOKUP_TIMEOUT_MS = 10_000;

/** Which split candidates loadSplitFactors reads. */
export interface SplitFactorScope {
  /** Only these row ids: a report of a large filer's biggest positions reads theirs, not the hundreds of lines across its book that move like a split. */
  only?: ReadonlySet<string>;
  /**
   * How long the whole pass may take. Lines are read largest first, and one not answered by then reads as
   * unconfirmed, as a lookup past its own timeout does, and is listed in the result's `late`.
   */
  budgetMs?: number;
}

/**
 * The split factor between a fund's two quarter ends for each of its split
 * candidates (filingSplitCandidates), by row id, for estimateFilingQuarterReturn
 * and the Holdings rows: a few lookups at once, each as the lookup answers it.
 * A line the lookup cannot answer for (no ticker, a failure, no answer in time)
 * is null, unconfirmed; one the budget ran out on is in `late` as well. Only
 * an abort rejects. A fund with no candidates, or without two comparable
 * quarters, makes no lookup.
 */
export async function loadSplitFactors(
  detail: FundDetailData,
  lookup: SplitFactorLookup,
  signal?: AbortSignal,
  scope: SplitFactorScope = {},
): Promise<Map<string, number | null> & { late: ReadonlySet<string> }> {
  const late = new Set<string>();
  const period = detail.latestForm?.periodOfReport;
  const previousPeriod = detail.previousForm?.periodOfReport;
  if (!period || !previousPeriod) return Object.assign(new Map<string, number | null>(), { late });
  const candidates = filingSplitCandidates(detail).filter((line) => !scope.only || scope.only.has(line.id));
  lookup.prefetch?.(candidates.flatMap((line) => line.ticker ? [line.ticker] : []));
  const endsAt = scope.budgetMs == null ? Infinity : Date.now() + scope.budgetMs;
  const factors = await mapWithConcurrency(candidates, SPLIT_LOOKUP_CONCURRENCY, async (line) => {
    signal?.throwIfAborted();
    if (!line.ticker) return [line.id, null] as const;
    const left = Math.min(SPLIT_LOOKUP_TIMEOUT_MS, endsAt - Date.now());
    if (left <= 0) {
      late.add(line.id);
      return [line.id, null] as const;
    }
    // A deadline shorter than a lookup's own is the budget's end.
    const budgetEnds = left < SPLIT_LOOKUP_TIMEOUT_MS;
    const factor = await abortable(
      withDeadline(lookup(line.ticker, previousPeriod, period), left, `${line.ticker} split lookup timed out`),
      signal,
      "Split lookup aborted",
    ).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      if (budgetEnds && error instanceof OperationTimeoutError) late.add(line.id);
      return null;
    });
    return [line.id, factor] as const;
  });
  return Object.assign(new Map<string, number | null>(factors), { late });
}

/**
 * One fund's row of the performance list, with the list's columns: its
 * ranking's return for its latest quarter when the ranking gives one,
 * otherwise its return estimated from its own last two filings
 * (estimateFilingQuarterReturn); `ranking` says whether the ranking lists it
 * without a return, leaves it out, or failed to load. The prior quarters are
 * the ranking's, as the list's are.
 */
export async function loadFundPerformance(
  cik: string,
  fallbackName: string,
  signal?: AbortSignal,
  options: Pick<Forms13FReadOptions, "forceRefresh" | "onSavedCopy"> & { splitFactor?: SplitFactorLookup; splitBudgetMs?: number } = {},
): Promise<FundPerformanceResult> {
  // The estimate is drawn from the fund's holdings: both are the one sign-in's, read again whole if it changes.
  return inHoldingsSession((session) => fundPerformanceIn(session, cik, fallbackName, signal, options), signal);
}

async function fundPerformanceIn(
  session: HoldingsSession,
  cik: string,
  fallbackName: string,
  signal: AbortSignal | undefined,
  options: Pick<Forms13FReadOptions, "forceRefresh" | "onSavedCopy"> & { splitFactor?: SplitFactorLookup; splitBudgetMs?: number },
): Promise<FundPerformanceResult> {
  const warnings: string[] = [];
  const saved = savedCopies(options.onSavedCopy);
  const apiOptions = { forceRefresh: options.forceRefresh, onSavedCopy: saved.note, onWarning: (warning: string) => warnings.push(warning) };
  const detail = await fundDetailIn(session, cik, fallbackName, signal, options);
  const period = detail.latestForm?.periodOfReport;
  const quarter = period ? periodToQuarter(period) : null;
  const quarters = quarter ? priorQuarters(quarter) : [];
  const [ranked, history] = await Promise.all([
    quarter
      ? listTopThirteenFFunds(quarter, RANKING_LOOKUP_LIMIT, signal, apiOptions).catch((error: unknown): null => {
        if (signal?.aborted) throw error;
        warnings.push(`${quarter}: performance ranking unavailable.`);
        return null;
      })
      : Promise.resolve(null),
    loadRankingHistory(quarters, signal, apiOptions),
  ]);
  const own = ranked?.find((fund) => fund.cik === detail.cik && fund.periodOfReport === period);
  const ranking = !quarter ? null : !ranked || ranked.some((fund) => fund.reportedValue) ? "unavailable" : own ? "ranked" : "unranked";
  // A line that moved as across a split is priced by its corporate actions: split-adjusted, as a trade, or left out unread.
  const factors: SplitFactors = own?.pnl != null || !options.splitFactor ? new Map() : await loadSplitFactors(detail, options.splitFactor, signal, { budgetMs: options.splitBudgetMs });
  const filed = own?.pnl != null ? null : estimateFilingQuarterReturn(detail, factors);
  const estimate = own?.pnl ?? filed?.percent ?? null;
  const basis = own?.pnl != null ? "ranking" : estimate != null ? "filings" : null;
  const latest = detail.latestReport;
  const row: FundBrowserRow = {
    id: `performance:${detail.cik}`,
    cik: detail.cik,
    name: detail.name,
    periodOfReport: period,
    filedAsOfDate: detail.latestForm?.filedAsOfDate,
    // An incomplete report has no total to state, as the list leaves it out.
    tableValueTotal: latest ? (latest.complete ? latest.tableValueTotal : null) : null,
    tableEntryTotal: latest ? (latest.complete ? latest.tableEntryTotal : null) : null,
    estQuarterReturn: estimate,
    priorReturns: quarters.map((previous, index) => ({ quarter: previous, value: history[index]?.get(detail.cik) ?? null })),
    source: "performance",
  };
  const unavailable = basis ? undefined
    : !period ? "No 13F filing in the last four years."
      : !hasComparable13FQuarter(detail) ? `No comparable quarter before ${period} to estimate a return from.`
        : filed?.skipped.length ? `No share position held through the quarter to ${period} that could be priced across it.`
          : `No share position held through the quarter to ${period}.`;
  const warning = [...new Set([...(detail.warnings ?? []), ...warnings])].join(" ") || undefined;
  const savedAt = Math.min(detail.savedAt ?? Infinity, saved.savedAt ?? Infinity);
  return {
    ...(Number.isFinite(savedAt) ? { savedAt } : {}),
    rows: [row], ...(quarter ? { quarter } : {}), ...(period ? { period } : {}), hasMore: false, basis, ranking,
    ...(filed?.splits.length ? { splits: filed.splits } : {}),
    ...(filed?.skipped.length ? { skipped: filed.skipped } : {}),
    ...(filed?.skippedShare != null ? { skippedShare: filed.skippedShare } : {}),
    ...(detail.filingGap ? { filingGap: detail.filingGap } : {}),
    ...(unavailable ? { unavailable } : {}), ...(warning ? { warning } : {}),
  };
}

/** Rows a fund's two newest reports may hold together for their holdings to be read ahead. */
const PREFETCH_HOLDINGS_MAX = 2_000;

/**
 * Reads ahead what opening a fund asks first, while the cursor rests on its
 * row: its filing list, which every other request waits on, and the holdings
 * of its two newest reports when they hold PREFETCH_HOLDINGS_MAX rows or fewer
 * together. A large filer's holdings wait for Enter. These are loadFundDetail's
 * own requests, so opening the fund reads them from cache or joins them.
 */
async function prefetchFundDetail(cik: string, signal: AbortSignal): Promise<void> {
  const now = new Date();
  const forms = await listThirteenFForms(cik, isoDateYearsAgo(4, now), isoDateToday(now), 100, signal);
  const filings = buildPeriodReports(forms).slice(0, 2).flatMap((report) => report.filings);
  const rows = filings.reduce((sum, form) => sum + (form.tableEntryTotal ?? Infinity), 0);
  if (!filings.length || rows > PREFETCH_HOLDINGS_MAX) return;
  await inHoldingsSession((session) => Promise.all(filings.map((form) => (
    listThirteenFFormHoldings(cik, form.accessionNumber, signal, { entries: form.tableEntryTotal, session })))), signal);
}

/**
 * One fund read ahead at a time (prefetchFundDetail): resting on another row
 * stops the last one's requests, and `cancel` stops it when the list goes.
 */
export function createFundPrefetcher(prefetch: (cik: string, signal: AbortSignal) => Promise<void> = prefetchFundDetail) {
  let current: { cik: string; controller: AbortController } | null = null;
  return {
    prefetch(cik: string) {
      if (current?.cik === cik) return;
      current?.controller.abort();
      const entry = { cik, controller: new AbortController() };
      current = entry;
      void prefetch(cik, entry.controller.signal).catch(() => {
        // Intentional ignore: a fund read ahead that fails is read again, and the failure shown, when it opens.
      }).finally(() => {
        if (current === entry) current = null;
      });
    },
    cancel() {
      current?.controller.abort();
      current = null;
    },
  };
}

type FundDetailOptions = Pick<Forms13FReadOptions, "forceRefresh" | "onSavedCopy"> & {
  /** `filingGap: false` skips EDGAR's filing list, for a load that never shows it (an overlap). */
  filingGap?: boolean;
  /** The fund as it fills in; null when what it showed is thrown away, read for a sign-in the reader left. */
  onProgress?: (detail: FundDetailData | null) => void;
  /**
   * The sign-in of the read this fund is part of (a pane's, a report's), which reads it again itself: a change fails
   * this load instead of reading the fund again here.
   */
  session?: HoldingsSession;
};

/**
 * A fund's latest report and the one before it, with their holdings. With
 * `onProgress`, the fund as it fills in: the latest report's holdings as
 * soon as they are read (a large filing's first rows before the rest), then
 * the prior quarter they are compared with and EDGAR's filing list, each
 * part still loading named in `loading`. The answer is the whole fund.
 * Every filing of both quarters, each page of them and each part shown is
 * read in one sign-in: one that changes under them throws them away (a null
 * progress) and the fund is read again in the new one.
 */
export async function loadFundDetail(
  cik: string,
  fallbackName: string,
  signal?: AbortSignal,
  options: FundDetailOptions = {},
): Promise<FundDetailData> {
  const { session, ...read } = options;
  return inHoldingsSession((bound) => fundDetailIn(bound, cik, fallbackName, signal, read), signal, {
    onRestart: () => read.onProgress?.(null),
    ...(session ? { session } : {}),
  });
}

async function fundDetailIn(
  session: HoldingsSession,
  cik: string,
  fallbackName: string,
  signal: AbortSignal | undefined,
  options: FundDetailOptions,
): Promise<FundDetailData> {
  const now = new Date();
  const warnings: string[] = [];
  const saved = savedCopies(options.onSavedCopy);
  const apiOptions = { forceRefresh: options.forceRefresh, onSavedCopy: saved.note, onWarning: (warning: string) => warnings.push(warning) };

  const forms = await listThirteenFForms(
    cik,
    isoDateYearsAgo(4, now),
    isoDateToday(now),
    100,
    signal,
    apiOptions,
  );
  const reports = buildPeriodReports(forms);
  const latestReport = reports[0];
  const previousReport = reports[1];
  const latestForm = latestReport?.filings.at(-1) ?? null;
  const previousForm = previousReport?.filings.at(-1) ?? null;
  const checkGap = options.filingGap !== false;
  const parts: Pick<FundDetailData, "latestHoldings" | "previousHoldings" | "filingGap" | "comparisonFailed"> & { loading: ThirteenFDetailLoading } = {
    latestHoldings: [],
    previousHoldings: [],
    filingGap: null,
    loading: { positions: true, ...(previousReport ? { comparison: true } : {}), ...(checkGap ? { filingGap: true } : {}) },
  };
  const detail = (): FundDetailData => {
    const loading = Object.fromEntries(Object.entries(parts.loading).filter(([, value]) => value)) as ThirteenFDetailLoading;
    return {
      cik: normalizeCik(cik),
      name: latestForm?.companyName || fallbackName,
      forms,
      latestForm,
      previousForm,
      latestHoldings: parts.latestHoldings,
      previousHoldings: parts.previousHoldings,
      latestReport,
      previousReport,
      warnings: [...warnings],
      filingGap: parts.filingGap,
      ...(parts.comparisonFailed ? { comparisonFailed: parts.comparisonFailed } : {}),
      ...(saved.savedAt != null ? { savedAt: saved.savedAt } : {}),
      ...(Object.keys(loading).length ? { loading } : {}),
    };
  };
  let failed = false;
  // The fund is shown once its latest holdings, or a large filing's first rows, are in, and only while they are the
  // reader's sign-in's: after it changes, nothing of this read is shown.
  const progress = () => {
    if (!options.onProgress || failed || signal?.aborted || !holdingsSessionCurrent(session)
      || (parts.loading.positions && !parts.latestHoldings.length)) return;
    options.onProgress(detail());
  };
  async function loadReport(report: ThirteenFPeriodReport | undefined, onFirstRows?: (rows: ThirteenFHoldingRecord[]) => void): Promise<ThirteenFHoldingRecord[]> {
    if (!report) return [];
    // An amended period's filings are read at once: the original and each of its additions.
    const read = await Promise.all(report.filings.map((form, index) => listThirteenFFormHoldings(cik, form.accessionNumber, signal, {
      ...apiOptions,
      entries: form.tableEntryTotal,
      session,
      ...(index === 0 && onFirstRows ? { onFirstRows } : {}),
    })));
    const filings = read.map((filing) => filing.rows);
    // Cut to its first lines by the signed-out limit, as the answer says: the report's totals stand, and it says so up
    // front. A filing short for any other reason says how much loaded, and names no cause. Short is what the answer
    // says (complete: false) or what the cover's count shows; a cover with no count gives no denominator.
    const reconciled = report.complete;
    const short = report.filings.flatMap((form, index) => {
      const filing = read[index]!;
      const counted = form.tableEntryTotal != null && filing.rows.length !== form.tableEntryTotal;
      return filing.complete === false || counted ? [{ form, read: filing }] : [];
    });
    const limit = short.length > 0 && short.every(({ read }) => read.signedOutLimit != null) ? short[0]!.read.signedOutLimit! : null;
    if (short.length) report.complete = false;
    if (reconciled && limit != null) {
      const loaded = filings.reduce((sum, rows) => sum + rows.length, 0);
      report.capped = { loaded, entries: report.tableEntryTotal, limit };
      warnings.push(cappedReadText(report));
    } else {
      for (const { form, read } of short) {
        warnings.push(form.tableEntryTotal != null
          ? `${report.periodOfReport}: loaded ${read.rows.length} of ${form.tableEntryTotal} disclosed entries for ${form.accessionNumber}.`
          : `${report.periodOfReport}: loaded ${read.rows.length} entries for ${form.accessionNumber}, not the whole filing.`);
      }
    }
    if (!report.complete && !report.capped && !warnings.some((warning) => warning.startsWith(report.periodOfReport))) {
      warnings.push(`${report.periodOfReport}: amendment type or original report unavailable; disclosed entries cannot be reconciled into a full report.`);
    }
    return filings.flat();
  }
  await Promise.all([
    loadReport(latestReport, options.onProgress ? (rows) => {
      if (!parts.loading.positions) return;
      parts.latestHoldings = rows;
      progress();
    } : undefined).then((rows) => {
      parts.latestHoldings = rows;
      parts.loading.positions = false;
      progress();
    }),
    loadReport(previousReport).catch((error) => {
      // A prior quarter the sign-in changed under is no failed comparison: the fund is read again.
      if (signal?.aborted || isSignInChange(error)) throw error;
      if (previousReport) previousReport.complete = false;
      // The service's signed-out limit says signing in lifts it, as the quarter's line then does.
      const refused = thirteenFReadError(error);
      const signIn = refused instanceof Error && /\bsign in\b/i.test(refused.message);
      parts.comparisonFailed = { retryAfterSeconds: retryAfterSeconds(error), ...(signIn ? { signIn: true as const } : {}) };
      warnings.push(`${previousReport?.periodOfReport ?? "Prior quarter"}: holdings unavailable; comparison unavailable.`);
      return [];
    }).then((rows) => {
      parts.previousHoldings = rows;
      parts.loading.comparison = false;
      progress();
    }),
    (checkGap ? loadFilingGap(cik, latestForm?.periodOfReport, signal, now, { forceRefresh: options.forceRefresh }) : Promise.resolve(null)).then((gap) => {
      parts.filingGap = gap;
      parts.loading.filingGap = false;
      progress();
    }),
  ]).catch((error: unknown) => {
    failed = true;
    throw error;
  });
  return detail();
}

export async function loadFilingPositions(
  cik: string,
  accessionNumber: string,
  signal?: AbortSignal,
  options: { forceRefresh?: boolean; offset?: number; limit?: number } = {},
): Promise<{ rows: ThirteenFHoldingRecord[]; hasMore: boolean; warnings: string[]; savedAt?: number }> {
  const warnings: string[] = [];
  const saved = savedCopies();
  const result = await listThirteenFFormHoldingsPage(cik, accessionNumber, signal, {
    ...options, onSavedCopy: saved.note, onWarning: warning => warnings.push(warning),
  });
  return { ...result, warnings, ...(saved.savedAt != null ? { savedAt: saved.savedAt } : {}) };
}

/** `2026Q2` for a quarter end such as 2026-06-30. */
function periodToQuarter(period: string): string | null {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(period);
  return match ? `${match[1]}Q${Math.floor((Number(match[2]) - 1) / 3) + 1}` : null;
}

function quarterToPeriod(quarter: string): string {
  const match = /^(\d{4})Q([1-4])$/.exec(quarter);
  if (!match) return "";
  const year = match[1];
  switch (match[2]) {
    case "1":
      return `${year}-03-31`;
    case "2":
      return `${year}-06-30`;
    case "3":
      return `${year}-09-30`;
    default:
      return `${year}-12-31`;
  }
}
