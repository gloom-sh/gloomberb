import { MISSING_VALUE, signedFixed } from "../../../../utils/format";
import type {
  HeadlessPaneColumn,
  HeadlessPaneContext,
  HeadlessPaneDefinition,
  HeadlessPaneLoadArgs,
  HeadlessShotState,
} from "../../../../types/plugin";
import { servedFromSavedCopy } from "../../../../data/saved-copies";
import { type HoldingsSession, inHoldingsSession, normalizeCik, searchThirteenFFunds, TOP_FUNDS_MAX_LIMIT } from "./api";
import { ApiRequestError } from "../../../../api-client/errors";
import { enumOption, limitOption, offsetOption } from "../../shared/headless-options";
import { numCol } from "../../shared/headless-columns";
import { newestPeriodOnRight, periodSlots } from "../../../../utils/period-columns";
import { buildFundOverlap, buildManagerEtfOverlap, overlapPeriod } from "./overlap";
import type { FundMembersPayload, MemberFundsPayload } from "../../../../api-client/members";
import { fetchFunds, fetchMembers } from "../../markets/members/client";
import { coveredFund } from "../../markets/members/model";
import { appendTickerHoldings, holdersTicker, loadCrowding, loadTickerHoldings, quarterFallbackText, type CrowdingRow, type TickerHoldings } from "./signals";
import {
  AS_FILED_VALUE,
  cappedHoldingsText,
  cappedReadText,
  compareCrowding,
  crowdingForTicker,
  cutText,
  filedPeriodText,
  filingDayText,
  filingGapText,
  filingLagDays,
  holdingSplitNotes,
  isOptionType,
  isStaleFiling,
  fundPositionText,
  markedPositionType,
  nextFilingText,
  OPTION_ROWS_NOTE,
  restatedValuesText,
  splitAdjustedText,
  splitUnreadText,
  staleFilingText,
  staleFundsText,
  summarizeTickerHoldings,
  THIRTEENF_LIMITS,
  THIRTEENF_MAX_LIMIT,
  THIRTEENF_OPTIONS_NOTE,
  uncheckedFundsText,
} from "./report-notes";
import {
  loadBrowserRows,
  loadFilingGap,
  loadFundDetail,
  corporateSplitLookup,
  loadFundPerformance,
  loadSplitFactors,
  type BrowserLoadResult,
  type FundPerformanceResult,
} from "./data";
import {
  DEFAULT_BROWSER_SORT,
  browserSortFor,
  DEFAULT_HOLDING_SORT,
  DEFAULT_TIMELINE_SORT,
  buildFundHoldingRows,
  buildTimelineRows,
  filingGapFor,
  inferBrowserTabFromQuery,
  comparedWithText,
  hasComparable13FQuarter,
  isCikQuery,
  isRankedByReportedValue,
  isTickerShapedQuery,
  newestDueQuarter,
  nextThirteenFDue,
  oneFundPerCik,
  positionType,
  quartersBehindLatest,
  sortBrowserRows,
  sortHoldingRows,
  sortTimelineRows,
  type SplitFactors,
} from "./model";
import {
  holdingActionLabel,
  formatChangeShares,
  formatMoneyCompact,
  formatPercentMaybe,
  formatRawPercentMaybe,
  formatShares,
  formatWeightMaybe,
} from "./format";
import type {
  FundDetailData,
  ThirteenFBrowserTab,
  ThirteenFFilingGap,
  ThirteenFFund,
} from "./types";
import { finiteOrNull } from "../../../../utils/guards";
import { formatDaysInText } from "../../../../utils/day-format";
import { SEC_FILINGS } from "../../shared/report-freshness";
import { errorMessage } from "../../../../utils/errors";

const money = (value: unknown) => formatMoneyCompact(finiteOrNull(value));
const weight = (value: unknown) => formatWeightMaybe(finiteOrNull(value));
const shares = (value: unknown) => formatShares(finiteOrNull(value));
const weightPoints = (value: unknown) => {
  const change = finiteOrNull(value);
  return change == null ? MISSING_VALUE : `${signedFixed(change * 100, 2)}pp`;
};

/** A filing day as the text prints Period beside it, day first (`14 Aug 2026`); JSON and CSV keep the ISO day. */
const filedText = (value: unknown) => (typeof value === "string" && value ? formatDaysInText(value) : MISSING_VALUE);

const BROWSER_COLUMNS: HeadlessPaneColumn[] = [
  { key: "name", header: "Fund" },
  { key: "cik", header: "CIK" },
  { key: "periodOfReport", header: "Period" },
  numCol("estQuarterReturn", "Est 13F", (value) => formatRawPercentMaybe(value == null ? null : Number(value))),
  numCol("tableValueTotal", "Value (USD)", (value) => formatMoneyCompact(value == null ? null : Number(value))),
  numCol("tableEntryTotal", "Rows"),
  // The day as Period gives it, with its year: a fund that stopped filing did so years ago.
  { key: "filedAsOfDate", header: "Filed", format: (value) => (typeof value === "string" && value) || MISSING_VALUE, textFormat: filedText },
];

/** What a 13F position report notes after its table: the filing's limits, and what the option marker means when option rows are shown. */
function positionNotes(rows: readonly { type?: unknown }[]): string[] {
  return [THIRTEENF_LIMITS, ...(rows.some((row) => isOptionType(row.type)) ? [OPTION_ROWS_NOTE] : [])];
}

const TYPE_COLUMN: HeadlessPaneColumn = { key: "type", header: "Type", textFormat: markedPositionType };

/** A ticker's holder's position after its fund, CIK and type. */
const TICKER_HOLDER_FIGURES: HeadlessPaneColumn[] = [
  numCol("value", "Value (USD)", money), numCol("shares", "Shares", shares),
  numCol("weight", "13F weight", weight), { key: "action", header: "Action" },
];

const HOLDING_COLUMNS: HeadlessPaneColumn[] = [
  { key: "ticker", header: "Ticker" },
  TYPE_COLUMN,
  { key: "issuer", header: "Issuer" },
  numCol("value", "Value (USD)", (value) => formatMoneyCompact(value == null ? null : Number(value))),
  numCol("estimatedPnl", "Est P&L (USD)", (value) => formatMoneyCompact(value == null ? null : Number(value))),
  numCol("weight", "13F %", weight, { description: "Share of the filing's reported value, including underlying notional for options; not portfolio allocation." }),
  numCol("shares", "Shares", (value) => formatShares(value == null ? null : Number(value))),
  numCol("sharesChange", "QoQ", (value) => formatChangeShares(value == null ? null : Number(value))),
  { key: "actionLabel", header: "Action" },
];

const FILING_COLUMNS: HeadlessPaneColumn[] = [
  { key: "periodOfReport", header: "Period" },
  // The whole day, as the period beside it: the list spans years.
  { key: "filedAsOfDate", header: "Filed", format: (value) => (typeof value === "string" && value) || MISSING_VALUE, textFormat: filedText },
  numCol("tableValueTotal", "Value (USD)", (value) => formatMoneyCompact(value == null ? null : Number(value))),
  numCol("tableEntryTotal", "Rows"),
  numCol("valueChangePercent", "Value%", (value) => formatPercentMaybe(value == null ? null : Number(value))),
  { key: "submissionType", header: "Form" },
  { key: "amendmentType", header: "Amendment" },
];

type HeadlessThirteenFView =
  | "overlap"
  | "crowding"
  | "ticker-holdings"
  | "auto"
  | "performance"
  | "funds"
  | "by-ticker"
  | "latest"
  | "holdings"
  | "filings";

interface ThirteenFHeadlessDependencies {
  loadBrowser(
    tab: ThirteenFBrowserTab,
    query: string,
    limit: number,
    args: HeadlessPaneLoadArgs,
    ctx: HeadlessPaneContext,
  ): Promise<BrowserLoadResult>;
  /** A fund read in the report's sign-in (`session`), which reads it again itself when that changes. */
  loadDetail(
    cik: string,
    name: string,
    args: HeadlessPaneLoadArgs,
    ctx: HeadlessPaneContext,
    session?: HoldingsSession,
  ): Promise<FundDetailData>;
  /** The split factor of each of a fund's split candidates between its two quarter ends (loadSplitFactors), for its Est P&L; with `only`, of those rows alone. */
  loadSplitFactors?(detail: FundDetailData, ctx: HeadlessPaneContext, only?: ReadonlySet<string>): Promise<SplitFactors>;
  /** What a fund in a search filed for the newest quarter past its deadline, from EDGAR. */
  loadFilingGap?(cik: string, latestPeriod: string | null | undefined, ctx: HeadlessPaneContext): Promise<ThirteenFFilingGap | null>;
  /** 13F filers whose names contain `query`, without their reports. */
  searchFunds?(query: string, ctx: HeadlessPaneContext): Promise<ThirteenFFund[]>;
  /** One fund's row of the performance list (loadFundPerformance). */
  loadPerformance?(cik: string, name: string, ctx: HeadlessPaneContext): Promise<FundPerformanceResult>;
  /** The ETFs whose holdings files MEMB serves. */
  loadEtfFunds?(ctx: HeadlessPaneContext): Promise<MemberFundsPayload["funds"]>;
  /** One covered ETF's holdings file, as `fn MEMB` reads it. */
  loadEtfHoldings?(ticker: string, ctx: HeadlessPaneContext): Promise<FundMembersPayload>;
}

/** The oldest copy a load's 13F reads answered from because their refresh failed, by the load's context. */
const savedCopies = new WeakMap<HeadlessPaneContext, { savedAt: number | null }>();

/** How a 13F read for the load `ctx` says it answered from the copy saved at `savedAt`. */
const noteSavedCopy = (ctx: HeadlessPaneContext) => (savedAt: number) => {
  const entry = savedCopies.get(ctx);
  if (entry) entry.savedAt = Math.min(entry.savedAt ?? savedAt, savedAt);
};

/**
 * One load, whose report ends with when the oldest saved copy it answered
 * from was saved (`couldn't refresh; saved copy from <time>`), as every
 * command says it, instead of listing each failed refresh as an error.
 */
async function readingSavedCopies<T extends object>(ctx: HeadlessPaneContext, run: () => Promise<T>): Promise<T> {
  const entry: { savedAt: number | null } = { savedAt: null };
  savedCopies.set(ctx, entry);
  try {
    const result = await run();
    return entry.savedAt == null ? result : servedFromSavedCopy(result, entry.savedAt);
  } finally {
    if (savedCopies.get(ctx) === entry) savedCopies.delete(ctx);
  }
}

/** How long a report waits on its split lookups, largest lines first. */
const SPLIT_LOOKUP_BUDGET_MS = 8_000;

const defaultDependencies: Required<ThirteenFHeadlessDependencies> = {
  loadBrowser: (tab, query, limit, _args, ctx) => loadBrowserRows(
    tab,
    query,
    ctx.signal,
    { limit, onSavedCopy: noteSavedCopy(ctx) },
  ),
  // An overlap never shows a fund's missed quarter, so it does not ask EDGAR.
  loadDetail: (cik, name, args, ctx, session) => loadFundDetail(cik, name, ctx.signal, {
    filingGap: !isOverlapLoad(args), onSavedCopy: noteSavedCopy(ctx), ...(session ? { session } : {}),
  }),
  loadSplitFactors: (detail, ctx, only) => loadSplitFactors(
    detail,
    corporateSplitLookup(ctx.marketData),
    ctx.signal,
    { only, budgetMs: SPLIT_LOOKUP_BUDGET_MS },
  ),
  loadFilingGap: (cik, latestPeriod, ctx) => loadFilingGap(cik, latestPeriod, ctx.signal),
  searchFunds: (query, ctx) => searchThirteenFFunds(query, THIRTEENF_MAX_LIMIT, ctx.signal),
  loadPerformance: (cik, name, ctx) => loadFundPerformance(cik, name, ctx.signal, {
    splitFactor: corporateSplitLookup(ctx.marketData),
    splitBudgetMs: SPLIT_LOOKUP_BUDGET_MS,
    onSavedCopy: noteSavedCopy(ctx),
  }),
  loadEtfFunds: async (ctx) => (await fetchFunds(ctx.apiClient)).funds,
  loadEtfHoldings: (ticker, ctx) => fetchMembers(ticker, ctx.apiClient),
};

/**
 * A report's 13F books and every input it waits on with them (a split lookup, a second fund, an ETF's
 * holdings file), read in one sign-in from the first book to the last input.
 */
function inReportSession<T>(ctx: HeadlessPaneContext, read: (session: HoldingsSession) => Promise<T>): Promise<T> {
  const entry = savedCopies.get(ctx);
  const before = entry?.savedAt ?? null;
  return inHoldingsSession(read, ctx.signal, { onRestart: () => { if (entry) entry.savedAt = before; } });
}

function isOverlapLoad(args: HeadlessPaneLoadArgs): boolean {
  return args.options.view === "overlap" || (typeof args.options.compare === "string" && args.options.compare.trim() !== "");
}

const VIEW_TITLES: Record<string, string> = {
  overlap: "13F Overlap",
  crowding: "13F Crowding",
  "ticker-holdings": "13F Holders",
  byTicker: "13F Holders",
  "by-ticker": "13F Holders",
  holdings: "13F Holdings",
  filings: "13F Filings",
  performance: "13F Performance",
  funds: "13F Funds",
  latest: "13F Latest Filings",
};

/** The view a query resolved to and what it is about, never the bare `auto` it was asked as. */
function thirteenFTitle(args: HeadlessPaneLoadArgs, metadata: Record<string, unknown> | undefined): string {
  const query = typeof args.argument === "string" ? args.argument.trim() : "";
  const view = String(metadata?.view ?? args.options.view);
  const text = (value: unknown) => (typeof value === "string" && value ? value : "");
  const baseTitle = view === "performance" && metadata?.rankingBasis === "reported_value"
    ? "13F Funds by Reported Value"
    : VIEW_TITLES[view] ?? "13F Funds";
  const subject = view === "overlap" && metadata?.firstFund && metadata.secondFund
    ? `${text(metadata.firstFund)} vs ${text(metadata.secondFund)}`
    : text(metadata?.ticker) || text(metadata?.fund) || (view === "latest" || view === "performance" ? "" : query);
  return [baseTitle, subject].filter(Boolean).join(" | ");
}

/**
 * The browser's columns: the performance list's prior quarters in place of Rows and Filed when it has them, newest
 * first or with the newest on the right as the pane lays them out (`newestPeriod`), and Est 13F on it alone.
 */
function browserColumns(tab: ThirteenFBrowserTab, rows: readonly { priorReturns?: Array<{ quarter: string }>; rankedByReportedValue?: boolean }[], newestRight: boolean): HeadlessPaneColumn[] {
  const history = rows[0]?.priorReturns ?? [];
  if (history.length) {
    return [...BROWSER_COLUMNS.filter(column => !["filedAsOfDate", "tableEntryTotal"].includes(column.key)), ...periodSlots(history, newestRight).map(({ period, index }) => ({ key: `return${index + 1}`, header: period.quarter, align: "right" as const, format: (value: unknown) => formatRawPercentMaybe(typeof value === "number" ? value : null) }))];
  }
  if (tab === "performance" && isRankedByReportedValue(rows)) {
    return BROWSER_COLUMNS
      .filter(column => column.key !== "estQuarterReturn")
      .map(column => column.key === "tableValueTotal" ? { ...column, header: "Reported value (USD)" } : column);
  }
  return tab === "performance" ? BROWSER_COLUMNS : BROWSER_COLUMNS.filter(column => column.key !== "estQuarterReturn");
}

/** `2026-03-31 and 2026-06-30`: the two quarter ends a fund's own estimate compares. */
function detailPeriods(period: string | undefined): string | null {
  const end = period ? new Date(`${period}T00:00:00Z`) : null;
  if (!end || !Number.isFinite(end.getTime())) return null;
  const start = new Date(Date.UTC(end.getUTCFullYear(), Math.floor(end.getUTCMonth() / 3) * 3, 0)).toISOString().slice(0, 10);
  return `${start} and ${period}`;
}

function browserTab(view: HeadlessThirteenFView, query: string): ThirteenFBrowserTab {
  if (view === "performance" || view === "funds" || view === "latest") return view;
  if (view === "by-ticker") return "byTicker";
  return inferBrowserTabFromQuery(query);
}

/** What to search by instead, after a search that found no 13F filer. */
const SEARCH_HINT = 'Search by fund name or CIK, as in fn 13F "Berkshire Hathaway".';

/** Legal forms a manager's filed name ends with and nobody says: "Citadel Advisors" is CITADEL ADVISORS LLC. */
const LEGAL_FORMS = new Set(["llc", "lp", "llp", "lllp", "pllc", "inc", "incorporated", "corp", "corporation", "co", "company", "ltd", "limited", "plc", "sa", "ag", "gmbh", "nv", "bv", "se", "the"]);

/** A manager's name as said: lowercase words, without punctuation or a trailing legal form. */
function spokenName(name: string): string {
  const words = name.toLocaleLowerCase().replace(/\./g, "").split(/[^\p{L}\p{N}&]+/u).filter(Boolean);
  while (words.length > 1 && LEGAL_FORMS.has(words.at(-1)!)) words.pop();
  return words.join(" ");
}

/**
 * The manager a fund name or CIK names: a CIK as given, else the one fund
 * whose name matches exactly, as said without its legal form, or as the
 * first whole words of its name ("ARK Investment Management" is ARK
 * Investment Management LLC, not Spark Investment Management), else the only
 * match. Several managers that fit are named, those that fit first and the
 * largest books first, for the caller to pick one by CIK. `search` lists
 * funds by name, as the 13F browser does.
 */
async function findThirteenFFund(
  query: string,
  search: (query: string, limit: number) => Promise<BrowserLoadResult>,
  { exactOnly = false, notFound }: { exactOnly?: boolean; notFound?: string } = {},
): Promise<{ cik: string; name: string } | null> {
  if (isCikQuery(query)) return { cik: normalizeCik(query), name: query };
  // A small output limit must not hide other matching managers during lookup.
  const result = await search(query, 25);
  await result.reportsLoaded;
  const candidates = [...new Map(result.rows.map((row) => [row.cik, row])).values()];
  const said = spokenName(query);
  const exact = candidates.filter((row) => row.name.toLocaleLowerCase() === query.toLocaleLowerCase());
  const named = candidates.filter((row) => spokenName(row.name) === said);
  const leading = candidates.filter((row) => spokenName(row.name).startsWith(`${said} `) || spokenName(row.name) === said);
  const only = (rows: typeof candidates) => (rows.length === 1 ? rows[0] : undefined);
  // A word that may be a ticker ("SPY") names a manager only by its exact name, never by "SPY Inc".
  if (exactOnly) {
    const match = only(exact);
    return match ? { cik: match.cik, name: match.name } : null;
  }
  // A name only some funds start with names one of them only when the search listed every fund it matched.
  const complete = !result.hasMore;
  const fund = only(exact) ?? only(named) ?? (complete ? only(leading) : undefined) ?? (candidates.length === 1 && complete ? candidates[0] : undefined);
  if (candidates.length === 0) throw new Error(notFound ?? `No 13F fund found for "${query}". ${SEARCH_HINT}`);
  if (!fund) {
    const fits = new Set(leading);
    const choices = candidates
      .toSorted((left, right) => Number(fits.has(right)) - Number(fits.has(left)) || (right.tableValueTotal ?? -1) - (left.tableValueTotal ?? -1))
      .slice(0, 5)
      .map((row) => `${row.name} (${row.cik}${row.tableValueTotal ? `, ${formatMoneyCompact(row.tableValueTotal)} reported` : ""})`)
      .join("; ");
    throw new Error(`Ambiguous 13F fund "${query}". Use an exact fund name or CIK: ${choices}.`);
  }
  return { cik: fund.cik, name: fund.name };
}

async function resolveFund(
  query: string,
  args: HeadlessPaneLoadArgs,
  ctx: HeadlessPaneContext,
  dependencies: ThirteenFHeadlessDependencies,
  { notFound }: { notFound?: string } = {},
): Promise<{ cik: string; name: string }> {
  if (!query) throw new Error("13F holdings and filings require a fund name or CIK.");
  return (await findThirteenFFund(query, (text, limit) => dependencies.loadBrowser("funds", text, limit, args, ctx), { notFound }))!;
}

/** A word that reads as a ticker (SPY, BRK.B), not a manager's name or a CIK. */
const TICKER_WORD = /^\$?[A-Za-z]{1,5}(?:[.-][A-Za-z])?$/;

type OverlapComparison =
  | { kind: "fund"; cik: string; name: string }
  | { kind: "etf"; symbol: string; ticker: string; name: string };

/** "IVV (also SPY, SPX), IJH": the covered funds and the aliases each answers to. */
const coveredEtfs = (funds: MemberFundsPayload["funds"]) => funds
  .map((fund) => fund.aliases.length ? `${fund.ticker} (also ${fund.aliases.join(", ")})` : fund.ticker).join(", ");

/**
 * What `--compare` names. A ticker-like word is an ETF when MEMB has its
 * holdings file, else a 13F manager only by its exact name; it is never
 * matched to a manager by a partial name (SPY is not Spyglass Capital).
 * Anything else, a CIK or a longer name, is a 13F manager as before.
 */
async function resolveComparison(
  text: string,
  args: HeadlessPaneLoadArgs,
  ctx: HeadlessPaneContext,
  dependencies: Required<ThirteenFHeadlessDependencies>,
): Promise<OverlapComparison> {
  if (isCikQuery(text) || !TICKER_WORD.test(text)) return { kind: "fund", ...await resolveFund(text, args, ctx, dependencies) };
  const symbol = text.replace(/^\$/, "").toUpperCase();
  let funds: MemberFundsPayload["funds"] | null = null;
  let failure = "";
  try {
    funds = await dependencies.loadEtfFunds(ctx);
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    failure = errorMessage(error);
  }
  const etf = funds ? coveredFund(funds, symbol) : undefined;
  if (etf) return { kind: "etf", symbol, ticker: etf.ticker, name: etf.name };
  const manager = await findThirteenFFund(text, (query, limit) => dependencies.loadBrowser("funds", query, limit, args, ctx), { exactOnly: true });
  if (manager) return { kind: "fund", ...manager };
  const etfs = funds ? `${symbol} is not an ETF MEMB covers (covered: ${coveredEtfs(funds)})` : `${symbol} could not be checked against MEMB's ETFs (${failure})`;
  throw new Error(`${etfs}, and no 13F manager is named "${text}". For a manager, use its CIK or full name.`);
}

const percentText = (value: number) => `${(value * 100).toFixed(1)}%`;

/** Funds in one search whose filings EDGAR is asked about. */
const FILING_GAP_LOOKUPS = 10;

/** "No 13F for Q2 2026, due 14 Aug: A, B, C and 2 more", or one fund's own line. */
function missingFilingsText(names: readonly string[], gap: ThirteenFFilingGap, shown = 3): string {
  const text = filingGapText(gap);
  if (names.length === 1) return `${names[0]}: ${text.startsWith("No ") ? `n${text.slice(1)}` : text}`;
  return `${text}: ${names.slice(0, shown).join(", ")}${names.length > shown ? ` and ${names.length - shown} more` : ""}`;
}

/** What a ticker search answers when the word names no security 13F filers report; any other failure is said as one. */
function isTickerMiss(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 404;
}

/** What a fund's latest report misses: the quarters since it stopped filing, else what EDGAR shows for the quarter it skipped. */
function fallbackNotices(data: Parameters<typeof quarterFallbackText>[0]): string[] {
  const text = quarterFallbackText(data);
  return text ? [text] : [];
}

function filingGapNotes(latestPeriod: string | null, gap: ThirteenFFilingGap | null): string[] {
  const quartersBehind = quartersBehindLatest(latestPeriod);
  // A filing EDGAR shows for a later quarter (a 13F-NT) says more than "nothing filed".
  const stale = isStaleFiling(quartersBehind) && !gap?.filing;
  return [...(stale ? [staleFilingText(quartersBehind)] : []), ...(gap && !stale ? [filingGapText(gap)] : [])];
}

/** The holders listing's own word for a ticker it has no single CUSIP for. */
const TICKER_MISS_WARNING = /^(?:No CUSIP found|Ambiguous CUSIP) for /;

/**
 * Filers with `word` as a whole word in their name, those it starts first: "man" in Man Group plc and
 * Prudent Man Advisors, not in Ackerman Asset Management.
 */
function fundsNamed(word: string, funds: readonly ThirteenFFund[]): ThirteenFFund[] {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const named = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i");
  const leading = new RegExp(`^${escaped}(?:$|[^a-z0-9])`, "i");
  return oneFundPerCik(funds.filter((fund) => named.test(fund.name)))
    .toSorted((left, right) => Number(leading.test(right.name)) - Number(leading.test(left.name)));
}

/** The funds a lowercase word also names, each with the command that opens it, beside the ticker holders it was read as. */
function shadowedFundsText(word: string, funds: readonly ThirteenFFund[], shown = 3): string {
  const listed = funds.slice(0, shown).map((fund) => `${fund.name} (fn 13F ${fund.cik})`).join("; ");
  const more = funds.length > shown ? ` and ${funds.length - shown} more` : "";
  return `"${word}" also names ${funds.length === 1 ? "a 13F filer" : "13F filers"}: ${listed}${more}`;
}

/** Where the 13F pane keeps its tabs and the overlap's second holdings. */
const PANE_STATE_ID = "ticker-research";

/** The crowding pane's ranking for each `--rank`. */
const CROWDING_RANKING: Record<string, string> = { new: "newCount", exits: "exitCount", increases: "weightChange", decreases: "decreases" };

/**
 * How `shot` opens the 13F pane on what the report loaded: the fund a name or
 * CIK resolved to, on the tab its view names, with the overlap's second fund
 * or ETF. Throws for the views the pane draws only another way.
 */
function thirteenFShotState(args: HeadlessPaneLoadArgs, metadata: Record<string, unknown>): HeadlessShotState {
  const query = typeof args.argument === "string" ? args.argument.trim() : "";
  const view = String(metadata.view ?? "");
  const cik = typeof metadata.cik === "string" ? metadata.cik : "";
  // A browser list opens without a fund; a fund's tab opens on that fund, whatever name found it.
  const browser = (paneQuery: string, state: Record<string, unknown> = {}): HeadlessShotState => ({
    settings: { query: paneQuery, initialCik: "" },
    pluginState: { [PANE_STATE_ID]: { browserTab: "funds", query: paneQuery, ...state } },
  });
  const fund = (state: Record<string, unknown>): HeadlessShotState => ({
    settings: { initialCik: cik },
    pluginState: { [PANE_STATE_ID]: { browserTab: "funds", ...state } },
  });
  if (args.options.rank != null && view !== "crowding") throw new Error(`--rank orders the crowding ranking only; the 13F pane opens ${VIEW_TITLES[view] ?? "13F Funds"} here. Drop --rank, or add --view crowding.`);
  switch (view) {
    case "holdings":
    case "filings":
      return fund({ detailTab: view });
    case "overlap": {
      const etf = metadata.etf as { symbol: string; ticker: string; name: string } | undefined;
      return fund({
        detailTab: "overlap",
        "overlap:etf": etf ? { symbol: etf.symbol, ticker: etf.ticker, name: etf.name } : null,
        "overlap:target": etf ? null : { cik: metadata.secondCik, name: metadata.secondFund },
      });
    }
    case "crowding":
      if (query) throw new Error(`The 13F pane draws the whole crowding ranking, not one ticker's rank. Drop "${query}" from shot, or run the report: gloom fn 13F ${query} --view crowding`);
      return { pluginState: { [PANE_STATE_ID]: { browserTab: "crowding", "13f-crowding:ranking": CROWDING_RANKING[String(metadata.rank ?? "new")] ?? "newCount" } } };
    case "performance":
      if (cik) throw new Error(`The 13F pane draws the performance ranking, not one fund's row. Run the report for ${metadata.fund ?? cik}: gloom fn 13F ${cik} --view performance, or gloom shot 13F --view performance for the ranking.`);
      return browser("");
    case "latest":
      return browser("latest");
    case "funds":
      return browser(query);
    case "ticker-holdings":
      return browser(query);
    case "byTicker":
      // The pane lists a ticker's holders with their positions, and their whole books only when it cannot.
      if (String(args.options.view) !== "auto") throw new Error(`The 13F pane lists a ticker's holders with their positions. Drop --view ${args.options.view} from shot, or run the report: gloom fn 13F ${query} --view by-ticker`);
      return browser(query);
    default:
      return {};
  }
}

export function createThirteenFHeadless(
  overrides: Partial<ThirteenFHeadlessDependencies> = {},
): HeadlessPaneDefinition<"rows"> {
  const dependencies: Required<ThirteenFHeadlessDependencies> = { ...defaultDependencies, ...overrides };
  return {
    shape: "rows",
    freshness: { ...SEC_FILINGS, basis: "13F filings", observedKey: "filedAsOfDate" },
    discovery: { limitations: [THIRTEENF_LIMITS] },
    argument: {
      kind: "free-text",
      placeholder: "fund, ticker, or CIK",
      description: "Optional fund name, ticker, CIK, or latest keyword.",
      optional: true,
    },
    options: [
      // No defaults on view-specific options, so a flag the view does not use can be named as ignored.
      enumOption("rank", ["new", "exits", "increases", "decreases"], { description: "Crowding order (crowding view; new when left out)." }),
      { key: "compare", description: "Second fund name or CIK, or an ETF ticker MEMB covers such as SPY; implies the overlap view.", type: "string" },
      offsetOption({ description: "Fund offset for ticker-holdings (0 when left out).", maximum: 100000 }),
      enumOption("view", ["auto", "crowding", "overlap", "ticker-holdings", "performance", "funds",
        { value: "by-ticker", aliases: ["ticker", "byTicker"] }, "latest", "holdings", "filings"], {
        description: "Fund browser mode or detail tab.", defaultValue: "auto",
      }),
      limitOption({ aliases: ["count", "rows"], description: "Maximum rows.", defaultValue: 50, maximum: THIRTEENF_MAX_LIMIT }),
    ],
    describe: (args, result) => thirteenFTitle(args, result?.metadata),
    shotState: async (args, load) => thirteenFShotState(args, (await load()).metadata ?? {}),
    load: (args, ctx) => readingSavedCopies(ctx, async () => {
      const query = typeof args.argument === "string" ? args.argument.trim() : "";
      const requestedView = String(args.options.view) as HeadlessThirteenFView;
      const compare = typeof args.options.compare === "string" ? args.options.compare.trim() : "";
      if (compare && requestedView !== "auto" && requestedView !== "overlap") {
        throw new Error(`--compare is for the overlap view; --view ${requestedView} does not use it. Drop --view, or use --view overlap.`);
      }
      // A ticker's holders with their positions, not the holders' whole books.
      const view = compare ? "overlap"
        : requestedView !== "auto" ? requestedView
          : isCikQuery(query) ? "holdings"
            // A ticker in any case (aapl, brk.b): its holders, else a fund of that name below.
            : isTickerShapedQuery(query) ? "ticker-holdings"
              : requestedView;
      // A flag the view does not use is named, never dropped without a word.
      const flagNotices = [
        compare && requestedView === "auto" ? "--compare implies --view overlap" : "",
        args.options.rank != null && view !== "crowding" ? "--rank orders --view crowding only; ignored here" : "",
        args.options.offset != null && view !== "ticker-holdings" ? "--offset pages a ticker's holders only; ignored here" : "",
        query && (view === "latest" || (view === "performance" && inferBrowserTabFromQuery(query) !== "funds")) ? `--view ${view} lists every manager; "${query}" is not used` : "",
      ].filter(Boolean);
      const limit = Number(args.options.limit);
      if (view === "overlap") {
        if (!compare) throw new Error(`13F overlap compares two holdings: add --compare <fund name, CIK or ETF ticker>, as in fn 13F ${query || "<fund or CIK>"} --compare SPY.`);
        if (!query) throw new Error("13F overlap needs a fund name or CIK first: fn 13F <fund or CIK> --compare <fund, CIK or ETF ticker>.");
        const fund = await resolveFund(query, args, ctx, dependencies);
        const other = await resolveComparison(compare, args, ctx, dependencies);
        if (other.kind === "etf") {
          const [first, etf] = await inReportSession(ctx, (session) => Promise.all([
            dependencies.loadDetail(fund.cik, fund.name, args, ctx, session), dependencies.loadEtfHoldings(other.ticker, ctx),
          ]));
          const overlap = buildManagerEtfOverlap(first, etf.members);
          const period = first.latestForm?.periodOfReport ?? null;
          const filed = first.latestForm?.filedAsOfDate ?? null;
          const rows = overlap?.rows ?? [];
          const cut = cutText(rows.length, limit, "positions");
          const missing = overlap?.missing ?? [];
          const missingNames = missing.slice(0, 5).map((row) => `${row.ticker || row.issuer} ${weight(row.weight)}`).join(", ");
          const leftOut = overlap ? [overlap.leftOut.options ? `${overlap.leftOut.options} option line${overlap.leftOut.options === 1 ? "" : "s"}` : "", overlap.leftOut.principal ? `${overlap.leftOut.principal} principal-amount line${overlap.leftOut.principal === 1 ? "" : "s"}` : ""].filter(Boolean) : [];
          const etfWeight = (value: unknown, row: Record<string, unknown>) => row.etfWeight == null ? "no ticker" : value === 0 ? "not held" : weight(value);
          return {
            columns: [{ key: "ticker", header: "Ticker" }, { key: "issuer", header: "Issuer" }, { key: "weight", header: "13F weight", align: "right", format: weight }, { key: "etfWeight", header: `${other.symbol} weight`, align: "right", format: etfWeight }, { key: "shared", header: "Shared", align: "right", format: weight }],
            rows: rows.slice(0, limit).map((row) => ({ ...row })),
            errors: [
              ...(first.warnings ?? []),
              ...(first.latestReport?.complete === false ? [`The 13F for ${period} did not load completely; weights cover the lines that did.`] : []),
              ...(etf.stale ? [`The ${other.ticker} holdings file is stale.`] : []),
              ...(!overlap ? ["No share positions or ETF weights to compare."] : []),
            ],
            freshness: { source: "SEC EDGAR and Gloom Cloud", ...(period ? { asOf: period } : {}) },
            metadata: {
              view, comparedWith: "etf", firstFund: first.name, cik: first.cik, secondFund: other.symbol,
              etf: { symbol: other.symbol, ticker: other.ticker, name: other.name, asOf: etf.asOf },
              comparedPeriod: period, filed,
              overlap: overlap?.overlap ?? null, activeShare: overlap?.activeShare ?? null,
              missing: missing.map((row) => ({ ticker: row.ticker || null, issuer: row.issuer, weight: row.weight, reason: row.etfWeight == null ? "no ticker" : "not held" })),
              missingWeight: overlap?.missingWeight ?? null,
              leftOut: overlap?.leftOut ?? null,
              shown: Math.min(rows.length, limit), total: rows.length, truncated: rows.length > limit,
              notices: [
                ...flagNotices,
                `${other.symbol} read as an ETF: ${other.name} holdings${other.ticker !== other.symbol ? ` (${other.ticker} file)` : ""}, as fn MEMB ${other.symbol} shows`,
                ...(overlap ? [`Overlap ${percentText(overlap.overlap)} (sum of the smaller weight per name) | Active share ${percentText(overlap.activeShare)}`] : []),
                [
                  period ? `Quarter compared: ${filingDayText(period)}${filed ? `, filed ${filingDayText(filed)}` : ""}` : "",
                  `${other.symbol} holdings as of ${filingDayText(etf.asOf.slice(0, 10))}`,
                  leftOut.length ? `13F weights leave out ${leftOut.join(" and ")}` : "",
                ].filter(Boolean).join(" | "),
                ...(overlap ? [missing.length ? `Not in ${other.symbol}: ${missing.length} of ${rows.length} positions, ${percentText(overlap.missingWeight)} of the 13F | ${missingNames}${missing.length > 5 ? ", ..." : ""}` : `${other.symbol} holds every position in the 13F`] : []),
                ...(cut ? [`${cut[0]!.toUpperCase()}${cut.slice(1)}`] : []),
              ].filter(Boolean),
            },
          };
        }
        const [first, second] = await inReportSession(ctx, (session) => Promise.all([
          dependencies.loadDetail(fund.cik, fund.name, args, ctx, session), dependencies.loadDetail(other.cik, other.name, args, ctx, session),
        ]));
        const comparedPeriod = overlapPeriod(first, second);
        const rows = buildFundOverlap(first, second);
        const cut = cutText(rows.length, limit, "positions");
        const read = `${compare} read as the 13F manager ${second.name} (CIK ${second.cik})`;
        const errors = [...(first.warnings ?? []), ...(second.warnings ?? []), ...(!comparedPeriod ? ["No reporting quarter is loaded for both funds."] : [])];
        const zeroOverlap = !!comparedPeriod && rows.length === 0 && errors.length === 0;
        const overlapWeight = rows.reduce((sum, row) => sum + Math.min(row.weight ?? 0, row.comparedWeight ?? 0), 0);
        return {
          columns: [{ key: "ticker", header: "Ticker" }, { key: "type", header: "Type" }, { key: "issuer", header: "Issuer" }, { key: "weight", header: "First weight", align: "right", format: weight }, { key: "comparedWeight", header: "Second weight", align: "right", format: weight }],
          rows: rows.slice(0, limit).map(row => ({ ...row })),
          ...(zeroOverlap ? { empty: "Overlap 0.0%, 0 shared positions", complete: true, unavailableSymbols: [] } : {}),
          errors,
          metadata: {
            view, comparedWith: "fund", firstFund: first.name, cik: first.cik, secondFund: second.name, secondCik: second.cik,
            firstPeriod: first.latestForm?.periodOfReport ?? null, secondPeriod: second.latestForm?.periodOfReport ?? null,
            comparedPeriod, overlap: comparedPeriod ? overlapWeight : null,
            shown: Math.min(rows.length, limit), total: rows.length, truncated: rows.length > limit,
            notices: [...flagNotices, read, [comparedPeriod ? `Quarter compared: ${comparedPeriod}` : "", cut].filter(Boolean).join(" | ")].filter(Boolean),
          },
        };
      }
      if (view === "crowding") {
        const { rows: sourceRows, ...metadata } = await loadCrowding(ctx.signal);
        const rank = String(args.options.rank ?? "new");
        const ranked = [...sourceRows].sort((left, right) => compareCrowding(rank, left, right));
        // The pane states the fund sample beside the table; the text report needs it too.
        const sample = `${metadata.period}: ${metadata.loadedFunds}/${metadata.sourceFunds} ranked funds`;
        const ticker = query ? query.replace(/^\$/, "").toUpperCase() : null;
        const focus = ticker ? crowdingForTicker(ranked, ticker, rank) : null;
        const rows: Array<CrowdingRow & { rank?: number }> = focus ? focus.rows : ranked;
        const columns: HeadlessPaneColumn[] = [{ key: "ticker", header: "Ticker" }, { key: "issuer", header: "Issuer" }, { key: "type", header: "Type" }, { key: "holderCount", header: "Funds", align: "right" }, { key: "newCount", header: "New", align: "right" }, { key: "exitCount", header: "Exits", align: "right" }, { key: "weightChange", header: "Weight change", align: "right", format: weightPoints }, { key: "comparedFunds", header: "Compared", align: "right" }, { key: "totalValue", header: "Value (USD)", align: "right", format: money }];
        const cut = cutText(rows.length, limit, "securities");
        return { columns: focus ? [{ key: "rank", header: "Rank", align: "right" }, ...columns] : columns, rows: rows.slice(0, limit).map(row => ({ ...row })),
          metadata: { ...metadata, view, rank, ...(ticker ? { ticker, found: rows.length > 0, rankedSecurities: ranked.length } : {}), shown: Math.min(rows.length, limit), total: rows.length, truncated: rows.length > limit, notices: [...flagNotices, [sample, cut].filter(Boolean).join(" | "), ...(focus ? [focus.notice] : []), ...fallbackNotices(metadata)] },
          freshness: { asOf: metadata.period }, errors: metadata.warnings };
      }
      let holdings: TickerHoldings | null = null;
      // "SQ became XYZ on 2025-01-21; showing XYZ.": the holders of a ticker whose company moved are its new symbol's.
      let renamedNote: string | null = null;
      let shadowed: Promise<ThirteenFFund[]> = Promise.resolve([]);
      if (view === "ticker-holdings") {
        if (!query) throw new Error("13F ticker holdings requires a ticker.");
        // A lowercase word read as a ticker may name a fund too ("ares"); asked alongside, so it costs no wait.
        if (requestedView === "auto" && !query.startsWith("$") && query !== query.toUpperCase()) {
          // The name search matches anywhere ("man" in every Management); the word and a space keeps it to whole words.
          shadowed = dependencies.searchFunds(`${query} `, ctx).then((funds) => fundsNamed(query, funds)).catch((error: unknown) => {
            if (ctx.signal?.aborted) throw error;
            return [];
          });
          shadowed.catch(() => {
            // Intentional ignore: only cancellation reaches this guard; the awaited promise still rejects.
          });
        }
        const read = await holdersTicker(query.replace(/^\$/, "").toUpperCase(), ctx.marketData);
        const ticker = read.ticker;
        renamedNote = read.note ?? null;
        try {
          holdings = await loadTickerHoldings(ticker, Number(args.options.offset ?? 0), ctx.signal);
          // The endpoint pages 25 funds at a time.
          while (holdings.hasMore && holdings.rows.length < limit) {
            holdings = appendTickerHoldings(holdings, await loadTickerHoldings(ticker, holdings.nextOffset, ctx.signal));
          }
        } catch (error) {
          // Only a ticker without a mapped CUSIP falls back to the holders listing; an outage is said, not read as no match.
          if (requestedView !== "auto" || ctx.signal?.aborted) throw error;
          if (!isTickerMiss(error))
            throw new Error(`13F holders of ${ticker} could not be loaded: ${errorMessage(error)}`, { cause: error });
        }
      }
      if (holdings) {
        const { rows, ...metadata } = holdings;
        const alsoFunds = await shadowed;
        const offset = Number(args.options.offset ?? 0);
        const summary = summarizeTickerHoldings({ ...metadata, offset, limit, loaded: rows });
        const shown = rows.slice(0, limit).map(row => ({ ...row }));
        return {
          columns: [{ key: "fund", header: "Fund" }, { key: "cik", header: "CIK" }, TYPE_COLUMN, ...TICKER_HOLDER_FIGURES],
          // As the pane: a type other than shares follows its fund, so no column reads SH down the page.
          textColumns: [{ key: "fund", header: "Fund", textFormat: fundPositionText }, { key: "cik", header: "CIK" }, ...TICKER_HOLDER_FIGURES],
          rows: shown,
          notes: positionNotes(shown),
          metadata: {
            ...metadata,
            view,
            offset,
            shown: Math.min(rows.length, limit),
            shownFunds: summary.shownFunds,
            total: summary.total,
            truncated: summary.truncated,
            hasMore: summary.truncated,
            nextOffset: summary.nextOffset,
            // The value of the rows shown, not of every fund a page loaded.
            totalValue: summary.shownValue,
            valueScope: "shown funds",
            valueBasis: "as reported at period end",
            notices: [...renamedNote ? [renamedNote] : [], ...flagNotices, ...summary.notices, ...fallbackNotices(metadata), ...(alsoFunds.length ? [shadowedFundsText(query, alsoFunds)] : [])],
          },
          freshness: { asOf: metadata.period },
          errors: metadata.warnings,
        };
      }

      if (view === "holdings" || view === "filings") {
        const fund = await resolveFund(query, args, ctx, dependencies);
        // A line that moved as across a split gets its Est P&L from its corporate actions: split-adjusted, as a trade, or none.
        // The rows go largest value first, which no split moves, so only the rows shown have theirs read: a large
        // filer's book holds hundreds of such lines (Citadel's 264 took 27 s), its top 50 a handful.
        const { detail, splitFactors } = await inReportSession(ctx, async (session) => {
          const detail = await dependencies.loadDetail(fund.cik, fund.name, args, ctx, session);
          if (view === "filings") return { detail, splitFactors: undefined };
          const shown = new Set(sortHoldingRows(buildFundHoldingRows(detail), DEFAULT_HOLDING_SORT).slice(0, limit).map((row) => row.id));
          return { detail, splitFactors: await dependencies.loadSplitFactors(detail, ctx, shown) };
        });
        const latestPeriod = detail.latestForm?.periodOfReport ?? null;
        const quartersBehind = quartersBehindLatest(latestPeriod);
        const gap = detail.filingGap ?? null;
        const gapNotes = filingGapNotes(latestPeriod, gap);
        if (view === "filings") {
          const all = sortTimelineRows(buildTimelineRows(detail.forms), DEFAULT_TIMELINE_SORT);
          const rows = all
            .slice(0, limit)
            .map((row) => ({ ...row }));
          const cut = cutText(all.length, limit, "filings");
          const shownFilings = new Set(rows.map((row) => row.accessionNumber));
          const restated = restatedValuesText(detail.forms.filter((form) => shownFilings.has(form.accessionNumber)));
          return {
            columns: FILING_COLUMNS,
            rows,
            ...(detail.warnings?.length ? { errors: detail.warnings } : {}),
            metadata: {
              view,
              cik: detail.cik,
              fund: detail.name,
              latestPeriod,
              shown: rows.length,
              total: all.length,
              truncated: all.length > limit,
              ...(gap ? { filingGap: gap } : {}),
              notices: [...flagNotices, [`CIK ${detail.cik}`, cut].filter(Boolean).join(" | "), ...(restated ? [restated] : []), ...gapNotes],
            },
          };
        }
        const all = sortHoldingRows(buildFundHoldingRows(detail, splitFactors), DEFAULT_HOLDING_SORT);
        const previousPeriod = detail.previousForm?.periodOfReport ?? null;
        const comparable = hasComparable13FQuarter(detail);
        const nextDue = nextThirteenFDue(latestPeriod);
        const nextFiling = nextDue ? nextFilingText(nextDue) : null;
        const filed = detail.latestForm?.filedAsOfDate || null;
        const cut = cutText(all.length, limit, "positions, exits included");
        // Values, weights and Est P&L read both compared quarters' filings.
        const reportForms = (report: typeof detail.latestReport, form: typeof detail.latestForm) =>
          report?.filings ?? (form ? [form] : []);
        const restated = restatedValuesText([
          ...reportForms(detail.latestReport, detail.latestForm),
          ...(comparable ? reportForms(detail.previousReport, detail.previousForm) : []),
        ]);
        const rows = all
          .slice(0, limit)
          .map((row) => ({
            ...row,
            type: positionType(row),
            actionLabel: holdingActionLabel(row),
          }));
        // Signed out, a large filing's first lines alone: said before the table, not among its errors after it.
        const capped = cappedHoldingsText(detail);
        const cappedReads = capped
          ? [detail.latestReport, detail.previousReport].flatMap((report) => (report?.capped ? [cappedReadText(report)] : [])) : [];
        const errors = (detail.warnings ?? []).filter((warning) => !cappedReads.includes(warning));
        return {
          columns: HOLDING_COLUMNS,
          rows,
          ...(errors.length ? { errors } : {}),
          notes: positionNotes(rows),
          // Dated by the filing that made the positions public, with the quarter they report beside it.
          ...(latestPeriod ? { freshness: {
            asOf: filed ?? latestPeriod,
            basis: `13F filing for the quarter ended ${filingDayText(latestPeriod)}`,
          } } : {}),
          metadata: {
            view,
            cik: detail.cik,
            fund: detail.name,
            latestPeriod,
            latestFiled: filed,
            filingLagDays: filingLagDays(latestPeriod, filed),
            quartersBehind,
            ...(gap ? { filingGap: gap } : {}),
            previousPeriod,
            shown: rows.length,
            total: all.length,
            truncated: all.length > limit,
            notices: [
              ...flagNotices,
              [
                `CIK ${detail.cik}`,
                filedPeriodText(latestPeriod, filed, comparable ? previousPeriod : null),
                // The prior quarter on file that did not load is said, never left out as if there were none.
                ...(detail.comparisonFailed ? [`QoQ: ${comparedWithText(detail)}`] : []),
                ...(nextFiling ? [`Next 13F ${nextFiling.quarter}, ${nextFiling.due}`] : []),
              ].filter(Boolean).join(" | "),
              ...(capped ? [capped] : []),
              AS_FILED_VALUE,
              ...(restated ? [restated] : []),
              ...holdingSplitNotes(rows),
              ...gapNotes,
              ...(cut ? [`${cut[0]!.toUpperCase()}${cut.slice(1)}`] : []),
            ],
            comparisonAvailable: comparable,
            currentFilings: detail.latestReport?.filings.map((form) => form.accessionNumber) ?? [],
            previousFilings: detail.previousReport?.filings.map((form) => form.accessionNumber) ?? [],
            currentReportedValue: detail.latestReport?.complete ? detail.latestReport.tableValueTotal : null,
            changeBasis: "Changes compare disclosed quarter-end positions, not trades, with the prior shares of a line split between the filings carried across the split. Omitted or confidential holdings can affect apparent entries and exits.",
            valueBasis: THIRTEENF_OPTIONS_NOTE,
            estimatedPnlBasis: "Quarter-end unit-value change on overlapping reported shares, split-adjusted across a split between the filings; excludes options, trading costs and dividends; not actual fund P&L.",
          },
        };
      }

      // A fund's own row of the performance list, with the command that copies its basket.
      if (view === "performance" && query && inferBrowserTabFromQuery(query) === "funds") {
        const fund = await resolveFund(query, args, ctx, dependencies, {
          notFound: `No 13F fund matched "${query}". For the performance ranking, run gloom fn 13F --view performance; for one fund, give its CIK, as in gloom fn 13F 0001067983 --view performance.`,
        });
        const performance = await dependencies.loadPerformance(fund.cik, fund.name, ctx);
        const row = performance.rows[0]!;
        const estimated = performance.basis === "filings" && detailPeriods(row.periodOfReport);
        const quarter = performance.quarter;
        // True of the ranking whenever the row is not the ranking's own figure.
        const rankingText = performance.basis === "ranking" ? null
          : performance.ranking === "ranked" ? `the ${quarter} ranking lists it without a return`
            : performance.ranking === "unranked" ? `not in the ${quarter} ranking`
              : performance.ranking === "unavailable" ? `the ${quarter} ranking did not load` : null;
        return {
          columns: browserColumns("performance", performance.rows, newestPeriodOnRight(ctx.config)),
          rows: performance.rows.map((entry) => ({ ...entry, ...Object.fromEntries((entry.priorReturns ?? []).map((point, index) => [`return${index + 1}`, point.value])) })),
          ...(performance.warning ? { errors: [performance.warning] } : {}),
          metadata: {
            view: "performance",
            query,
            cik: row.cik,
            fund: row.name,
            period: performance.period ?? null,
            quarter: performance.quarter ?? null,
            estimateBasis: performance.basis,
            ranking: performance.ranking,
            ...(performance.splits?.length ? { splits: performance.splits } : {}),
            ...(performance.skipped?.length ? { skipped: performance.skipped } : {}),
            ...(performance.filingGap ? { filingGap: performance.filingGap } : {}),
            shown: 1,
            truncated: false,
            notices: [
              ...flagNotices,
              estimated ? `Est 13F: from the ${estimated} filings, the Est P&L of positions held through the quarter over their value at its start${rankingText ? ` (${rankingText})` : ""}` : "",
              performance.splits?.length ? splitAdjustedText(performance.splits) : "",
              performance.skipped?.length ? splitUnreadText(performance.skipped, "Left out of Est 13F", performance.skippedShare) : "",
              performance.unavailable ? `No Est 13F${rankingText ? ` (${rankingText})` : ""}: ${performance.unavailable}` : "",
              ...filingGapNotes(performance.period ?? null, performance.filingGap ?? null),
              `Copy this basket: gloom portfolio import --13f ${row.cik}`,
            ].filter(Boolean),
          },
        };
      }


      // Reached as "ticker-holdings" only when a ticker-shaped word had no holders: its holders' books, else funds of that name.
      const tickerMiss = view === "ticker-holdings";
      let tab: ThirteenFBrowserTab = tickerMiss ? "byTicker" : browserTab(view, query);
      // The performance ranking pages at most 100 funds; a larger --limit is read as 100, and said so.
      const viewMax = tab === "performance" ? TOP_FUNDS_MAX_LIMIT : THIRTEENF_MAX_LIMIT;
      const rowLimit = Math.min(limit, viewMax);
      let result = await dependencies.loadBrowser(tab, query, rowLimit, args, ctx);
      await result.reportsLoaded;
      // A holder lookup that failed is said; only a ticker with no CUSIP is a miss that moves on to fund names.
      let tickerFailure: string | undefined;
      if (tickerMiss && result.rows.length === 0) {
        if (result.warning && !TICKER_MISS_WARNING.test(result.warning)) tickerFailure = result.warning;
        tab = "funds";
        result = await dependencies.loadBrowser(tab, query, rowLimit, args, ctx);
        await result.reportsLoaded;
      }
      const more = result.hasMore || result.rows.length > rowLimit;
      const rankedByReportedValue = tab === "performance" && isRankedByReportedValue(result.rows);
      const browserRows = sortBrowserRows(result.rows, browserSortFor(DEFAULT_BROWSER_SORT, tab, rankedByReportedValue)).slice(0, rowLimit);
      const reportedValue = rankedByReportedValue ? result.reportedValue : undefined;
      const incompleteWarning = reportedValue && !reportedValue.complete
        ? "SEC filing index still updating; reported-value ranking may be incomplete."
        : undefined;
      const warning = [tickerFailure, result.warning, incompleteWarning].filter(Boolean).join(" ") || undefined;
      const rankingNotice = rankedByReportedValue
        ? [
          "Ranked by reported 13F value (estimated returns unavailable)",
          reportedValue?.through ? `filings through ${filingDayText(reportedValue.through)}` : "",
        ].filter(Boolean).join(" | ")
        : null;
      // A search finds managers behind on their filings. EDGAR says whether one filed a 13F-NT, whose holdings another manager reported.
      const lagging = tab === "funds" ? browserRows.filter((row) => filingGapFor(row.periodOfReport, null)) : [];
      const behind = lagging.slice(0, FILING_GAP_LOOKUPS);
      const gaps = await Promise.all(behind.map(async (row) => {
        const gap = await dependencies.loadFilingGap(row.cik, row.periodOfReport, ctx).catch((error: unknown) => {
          if (ctx.signal.aborted) throw error;
          return filingGapFor(row.periodOfReport, null);
        });
        return gap ? { row, gap } : null;
      }));
      const filed = gaps.filter((entry): entry is NonNullable<typeof entry> => !!entry?.gap.filing);
      const filedCiks = new Set(filed.map((entry) => entry.row.cik));
      // Managers that stopped filing; the Period column alone reads like any other.
      const stale = tab === "funds"
        ? browserRows.flatMap((row) => {
          const quarters = quartersBehindLatest(row.periodOfReport);
          return isStaleFiling(quarters) && !filedCiks.has(row.cik) ? [{ name: row.name, quarters }] : [];
        })
        : [];
      const staleNames = new Set(stale.map((row) => row.name));
      const missing = gaps.filter((entry): entry is NonNullable<typeof entry> => !!entry && !entry.gap.filing && !staleNames.has(entry.row.name));
      // EDGAR's "nothing filed" and an unasked EDGAR read differently, so each is its own line.
      const missingLines = [true, false].flatMap((checked) => {
        const group = missing.filter((entry) => entry.gap.checked === checked);
        return group.length ? [missingFilingsText(group.map((entry) => entry.row.name), group[0]!.gap)] : [];
      });
      const unasked = lagging.length - behind.length;
      // Nothing found: say how to search, not a bare "No data.".
      const empty = browserRows.length === 0 && !warning && query && (tab === "funds" || tab === "byTicker")
        ? `No 13F filer${isTickerShapedQuery(query) ? " or ticker" : ""} matches "${query}". ${SEARCH_HINT}`
        : undefined;
      return {
        columns: browserColumns(tab, result.rows, newestPeriodOnRight(ctx.config)),
        rows: browserRows
          .map((row) => ({ ...row, ...Object.fromEntries((row.priorReturns ?? []).map((point, index) => [`return${index + 1}`, point.value])) })),
        ...(empty ? { empty } : {}),
        ...(warning ? { errors: [warning] } : {}),
        metadata: {
          view: tab,
          query: query || null,
          period: result.period ?? null,
          quarter: result.quarter ?? null,
          ...(tab === "performance" ? { rankingBasis: rankedByReportedValue ? "reported_value" : "estimated_return" } : {}),
          ...(reportedValue ? {
            filingsThrough: reportedValue.through || null,
            rankingComplete: reportedValue.complete,
            ...(reportedValue.sourceAsOf ? { sourceAsOf: reportedValue.sourceAsOf } : {}),
          } : {}),
          hasMore: result.hasMore ?? false,
          shown: Math.min(result.rows.length, rowLimit),
          truncated: more,
          ...(limit > viewMax ? { limit: rowLimit, maxLimit: viewMax } : {}),
          ...(gaps.some(Boolean) ? { filingGaps: gaps.flatMap((entry) => entry ? [{ cik: entry.row.cik, fund: entry.row.name, ...entry.gap }] : []) } : {}),
          notices: [
            ...flagNotices,
            ...(rankingNotice ? [rankingNotice] : []),
            // An uppercase word was meant as a ticker; a lowercase one may be a fund name all along.
            ...(tickerMiss && tab === "funds" && browserRows.length && query === query.toUpperCase() ? [`No 13F holders found for the ticker ${query.replace(/^\$/, "")}; funds named like it`] : []),
            ...(more || limit > viewMax ? [[
              `Showing the first ${Math.min(result.rows.length, rowLimit)}`,
              limit > viewMax ? `the performance ranking stops at ${viewMax} (--limit ${limit} read as ${viewMax})` : more && rowLimit < viewMax ? `more: --limit ${viewMax}` : "",
            ].filter(Boolean).join(" | ")] : []),
            ...filed.map((entry) => `${entry.row.name}: ${filingGapText(entry.gap)}`),
            ...missingLines,
            ...(unasked > 0 ? [uncheckedFundsText(behind.length, lagging.length, newestDueQuarter().period)] : []),
            ...(stale.length ? [staleFundsText(stale)] : []),
          ],
        },
      };
    }),
  };
}

export const thirteenFHeadless = createThirteenFHeadless();
