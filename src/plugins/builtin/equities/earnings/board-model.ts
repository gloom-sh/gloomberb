import { earningsDay, earningsText } from "./display";
import type { EarningsCalendarReport, EarningsHistoryPayload, EarningsTiming } from "../../../../api-client/earnings";
import { getExtendedSessionDisplay, getRegularSessionMoveDisplay } from "../../../../market-data/market/status";
import { getPublishedUsEquityCalendarDay } from "../../../../market-data/published-us-sessions";
import type { DataProvider, EarningsEvent } from "../../../../types/data-provider";
import type { EarningsDateStatus, EarningsEpsBasis, FilingEpsDetails, Quote } from "../../../../types/financials";
import type { TickerRecord } from "../../../../types/ticker";
import { dateStatusFromEstimateFlag, displayEarningsEpsBasis, earningsDateStatus, hasPublishedEarnings, isProvisionalActual, reportedEpsComparison, streetEstimateForDisplay } from "../../shared/earnings-report";
import { calendarReport, listingDay, SAME_REPORT_DAYS } from "../../shared/earnings-calendar";
import { listingSuffixCandidate } from "../../../../sources/listing-symbols";
import { canonicalTickerKey, isUsListingExchange, parsePublicTickerKey } from "../../../../utils/exchanges";
import { listingAbroadVenue } from "../../../../utils/sec";
import { sameHistoryListing } from "./client";
import { shortDate, weekday, type Surprise } from "./format";
import { regularSessionMarketCapitalization } from "../../../../market-data/quotes/regular-session-valuation";
import { heldCurrencyUnit } from "../../../../utils/currency-units";
import { logFailure } from "../../../../utils/log-failure";
import { mapWithConcurrency } from "../../../../utils/concurrency";

/** A held name is in a portfolio; a watched one only in watchlists. */
export type Ownership = "held" | "watched";

export interface BoardReport extends FilingEpsDetails {
  key: string;
  symbol: string;
  exchange?: string;
  name: string;
  date: string;
  timing: EarningsTiming | null;
  /** Timing taken from the company's last reports, not announced yet. */
  expectedTiming: boolean;
  /** Whether the date is out, announced or projected; null when the source does not say. */
  dateStatus: EarningsDateStatus | null;
  dateBasis?: EarningsEvent["dateBasis"];
  marketCap: number | null;
  epsEstimate: number | null;
  /** Analysts behind `epsEstimate`. */
  epsAnalysts: number | null;
  epsActual: number | null;
  /** The actual is the company's press release's, until the calendar's replaces it. */
  provisional: boolean;
  /** Null when the reported figure's basis cannot be determined. */
  epsBasis: EarningsEpsBasis | null;
  /** Actual over estimate minus one: N/M against a loss or zero estimate. */
  epsSurprise: Surprise;
  revenueEstimate: number | null;
  impliedMove: number | null;
  averageMove: number | null;
  /** The move on a report already out: the close after it over the close before, signed. Null until both closes are in. */
  realizedMove: number | null;
  owned: Ownership | null;
  /** ISO currency of the EPS and sales figures; null when the report has none. The market cap is always dollars. */
  currency?: string | null;
  /** A listing abroad's lines on its markets, the one shown first. */
  listings?: readonly string[];
}

export type BoardRow =
  | { kind: "section"; key: string; label: string }
  | { kind: "report"; key: string; report: BoardReport; showDay: boolean };

export type BoardSort = { column: "symbol" | "cap" | "implied" | "average"; direction: "asc" | "desc" };

/** An average of fewer reports says more about one quarter than about the company. */
export const MIN_AVERAGE_REPORTS = 4;

const DAY_MS = 86_400_000;
const newYorkDate = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });

export function newYorkToday(now = new Date()): string {
  return newYorkDate.format(now);
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** NYSE sessions from the published calendar; weekdays for years it does not cover. */
export function isSession(date: string): boolean {
  const known = getPublishedUsEquityCalendarDay("NYSE", date);
  if (known) return known === "session";
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day !== 0 && day !== 6;
}

function nextSession(date: string): string {
  let cursor = addDays(date, 1);
  while (!isSession(cursor)) cursor = addDays(cursor, 1);
  return cursor;
}

/** The Friday closing the week that `date` falls in. */
function weekEnd(date: string): string {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, (5 - day + 7) % 7);
}

export interface MarketDay {
  label: string;
  /** A dated heading, as opposed to a relative one such as Tomorrow. */
  dated?: boolean;
  from: string;
  to: string;
}

/**
 * The market's earnings days: today when it trades, the next session, then
 * the rest of that session's week. When no session is left in that week (the
 * next one is its Friday, or the Friday is a holiday), the following week
 * stands in for the rest.
 */
export function marketDays(today: string): MarketDay[] {
  const days: MarketDay[] = [];
  if (isSession(today)) days.push({ label: "Today", from: today, to: today });
  const next = nextSession(today);
  const tomorrow = next === addDays(today, 1);
  days.push({ label: tomorrow ? "Tomorrow" : `${weekday(next)} ${shortDate(next)}`, dated: !tomorrow, from: next, to: next });
  const restStart = addDays(next, 1);
  const restEnd = weekEnd(next);
  if (nextSession(next) <= restEnd) days.push({ label: "Rest of week", from: restStart, to: restEnd });
  else days.push({ label: "Next week", from: restStart, to: weekEnd(nextSession(next)) });
  return days;
}

/** Named companies can still have a recent result on their individual calendars. */
export function relativeDays(today: string): MarketDay[] {
  const tomorrow = addDays(today, 1);
  // Weeks run Sunday to Saturday.
  const nextSunday = addDays(today, 7 - new Date(`${today}T00:00:00Z`).getUTCDay());
  return [
    { label: "Earlier", from: "0001-01-01", to: addDays(today, -1) },
    { label: "Today", from: today, to: today },
    { label: "Tomorrow", from: tomorrow, to: tomorrow },
    { label: "This week", from: addDays(tomorrow, 1), to: addDays(nextSunday, -1) },
    { label: "Next week", from: nextSunday, to: addDays(nextSunday, 6) },
    { label: "Later", from: addDays(nextSunday, 7), to: "9999-12-31" },
  ];
}

/** Keep an explicit saved venue even for a ticker stored separately from its exchange. */
export function savedBoardKey({ ticker, exchange }: TickerRecord["metadata"]): string {
  const key = boardKey(ticker);
  return listingAbroadVenue(key, exchange) ? boardKey(canonicalTickerKey(key, exchange)) : key;
}

export function ownershipBySymbol(tickers: Iterable<TickerRecord>): ReadonlyMap<string, Ownership> {
  const owned = new Map<string, Ownership>();
  for (const { metadata } of tickers) {
    const symbol = savedBoardKey(metadata);
    if (metadata.portfolios.length > 0) owned.set(symbol, "held");
    else if (metadata.watchlists.length > 0 && !owned.has(symbol)) owned.set(symbol, "watched");
  }
  return owned;
}

export function boardReport(report: EarningsCalendarReport, owned: ReadonlyMap<string, Ownership>): BoardReport {
  const listing = parsePublicTickerKey(report.symbol);
  const { epsEstimate, epsAnalysts } = streetEstimateForDisplay(report) ?? report;
  const exchange = listing.exchange || report.listings?.map(parsePublicTickerKey).find((row) => row.symbol === listing.symbol)?.exchange;
  return {
    key: `${report.symbol}:${report.date}`,
    symbol: report.symbol,
    ...(exchange ? { exchange } : {}),
    name: report.name ?? report.symbol,
    date: report.date,
    timing: report.timing,
    expectedTiming: report.timingSource === "history",
    dateStatus: hasPublishedEarnings(report) ? "reported" : earningsDateStatus(report.dateStatus),
    dateBasis: "calendar",
    marketCap: report.marketCap,
    epsEstimate,
    epsAnalysts,
    epsActual: report.epsActual,
    provisional: isProvisionalActual(report),
    epsBasis: displayEarningsEpsBasis(report),
    streetEps: report.streetEps,
    gaapEps: report.gaapEps,
    epsSurprise: reportedEpsComparison(report)?.surprise ?? null,
    revenueEstimate: report.revenueEstimate,
    impliedMove: report.implied?.move ?? null,
    averageMove: report.averageReports >= MIN_AVERAGE_REPORTS ? report.averageMove : null,
    realizedMove: report.realized?.move ?? null,
    owned: owned.get(report.symbol) ?? null,
    // The board's US reports are in dollars; a listing abroad's say their own.
    currency: report.currency ?? "USD",
    ...report.listings?.length ? { listings: report.listings } : {},
  };
}

/** Whether a board row is a report already out or one still to come, each with columns of its own. */
export type BoardKind = "upcoming" | "reported";

/** An elapsed schedule with no result belongs in neither board view. */
export function boardReportKind(report: Pick<BoardReport, "date" | "dateStatus" | "epsActual">, today: string): BoardKind | null {
  if (hasPublishedEarnings(report)) return "reported";
  return report.date >= today ? "upcoming" : null;
}

/**
 * A listing as the board and Gloom Cloud's earnings history key it, however it
 * was typed: a vendor's suffix as the venue it names (0700.HK, 700.HK and
 * 00700.HK are 0700:HKEX, VOD.L is VOD:LSE), a venue by its own code
 * (0700:XHKG is 0700:HKEX), a Hong Kong code by its four digits, and a US
 * listing by its ticker (AAPL:NASDAQ is AAPL). Any other key stays as typed.
 */
export function boardKey(symbol: string): string {
  const typed = symbol.trim().toUpperCase();
  const suffixed = listingSuffixCandidate(typed);
  const key = suffixed ? `${suffixed.symbol}:${suffixed.exchange}` : typed;
  const parsed = parsePublicTickerKey(key);
  if (parsed.exchange && isUsListingExchange(parsed.exchange)) return parsed.symbol;
  const venue = listingAbroadVenue(key);
  if (!venue) return key;
  const code = venue === "HKEX" && /^\d{1,5}$/.test(parsed.symbol) && Number(parsed.symbol) > 0
    ? String(Number(parsed.symbol)).padStart(4, "0") : parsed.symbol;
  return `${code}:${venue}`;
}

/** The venues abroad whose listings' own reports Gloom Cloud reads: their exchange's results calendar and announcements. */
const HISTORY_VENUES_ABROAD: ReadonlySet<string> = new Set(["HKEX", "SGX", "SSE", "SZSE"]);

/**
 * How ERN reads a symbol's past reports: by its listing's key, however it was
 * typed (`boardKey`: 0700.HK is 0700:HKEX). A US listing's are the US
 * board's, where SAN is not SAN:EPA's company; a Hong Kong, Singapore or
 * China A listing has its own (`ownAbroad`), which Gloom Cloud reads from its
 * exchange's results calendar and announcements, in their currency. Any other
 * listing abroad has none (`abroad`) and shows its next report. A server that
 * reads only Hong Kong's refuses the others (`noHistoryAbroad`), which then
 * show their next report as before.
 */
export function historyListing(symbol: string): { listing: string; abroad: boolean; ownAbroad: boolean } {
  const listing = boardKey(symbol);
  const venue = listingAbroadVenue(listing);
  const own = venue != null && HISTORY_VENUES_ABROAD.has(venue);
  return { listing, abroad: venue != null && !own, ownAbroad: own };
}

/**
 * Whether a board row is the listing named: its own line, or another of its
 * company's (0939:HKEX for 601939:SSE, 9988:HKEX for BABA the day both report).
 */
export function boardRowOf(entry: Pick<BoardReport, "symbol" | "listings">, named: string): boolean {
  return boardRowMatcher(named)(entry);
}

/** `boardRowOf` for many rows against one listing, whose key is read once. */
export function boardRowMatcher(named: string): (entry: Pick<BoardReport, "symbol" | "listings">) => boolean {
  const symbol = boardKey(named);
  const [bare = symbol, venue] = symbol.split(":");
  // A US ticker is a US row's bare symbol, never a listing abroad's.
  if (!venue || isUsListingExchange(venue)) return (entry) => !entry.symbol.includes(":") && entry.symbol.toUpperCase() === bare;
  return (entry) => [entry.symbol, ...entry.listings ?? []].some((line) => sameHistoryListing(line, symbol));
}

type BoardCandidate = { key: string; date: string; rank: number } & ({ row: BoardReport } | { event: EarningsEvent });

const priority = { elapsed: 0, projection: 1, estimate: 2, confirmed: 3, notice: 4, reported: 5, actual: 6 };

/** A past date alone is not evidence that the company published results. */
function reportRank(source: BoardReport | EarningsEvent, date: string, today: string): number {
  if (source.epsActual != null) return priority.actual;
  if (hasPublishedEarnings(source)) return priority.reported;
  if (date < today) return priority.elapsed;
  const status = source.dateStatus ?? ("isDateEstimate" in source ? dateStatusFromEstimateFlag(source.isDateEstimate) : null);
  if (status === "confirmed") return source.dateBasis === "board meeting" ? priority.notice : priority.confirmed;
  return source.dateBasis === "events" || source.dateBasis === "history" ? priority.projection : priority.estimate;
}

function listingKey(symbol: string, exchange?: string) {
  const key = boardKey(symbol);
  return exchange && !key.includes(":") ? boardKey(canonicalTickerKey(key, exchange)) : key;
}

/** Join only the lines the board identifies as one issuer, including overlapping groups across quarters. */
function boardIssuers(stored: readonly BoardReport[]) {
  const parent = new Map<string, string>();
  const issuer = (key: string): string => {
    while (parent.has(key)) key = parent.get(key)!;
    return key;
  };
  for (const row of stored) {
    const primary = issuer(listingKey(row.symbol, row.exchange));
    for (const listing of row.listings ?? []) {
      const other = issuer(boardKey(listing));
      if (other !== primary) parent.set(other, primary);
    }
  }
  return issuer;
}

/** Anchor each report on its best evidence so a weaker date cannot pull another quarter into it. */
function issuerReports(candidates: BoardCandidate[]) {
  candidates.sort((a, b) => {
    if (a.rank !== b.rank) return b.rank - a.rank;
    // At equal confidence prefer the stored result, otherwise the individual listing's calendar.
    const preferStored = a.rank >= priority.reported;
    if (("row" in a) !== ("row" in b)) return ("row" in a) === preferStored ? -1 : 1;
    return a.date.localeCompare(b.date) || a.key.localeCompare(b.key);
  });
  const groups: { winner: BoardCandidate; matching: BoardCandidate[] }[] = [];
  for (const candidate of candidates) {
    const group = groups.find(({ winner }) => Math.abs(Date.parse(winner.date) - Date.parse(candidate.date)) <= SAME_REPORT_DAYS * DAY_MS);
    if (group) group.matching.push(candidate);
    else groups.push({ winner: candidate, matching: [candidate] });
  }
  return groups;
}

/** A named range is applied only after the issuer's competing report dates have been reconciled. */
export function namedReports(
  stored: readonly BoardReport[], events: readonly EarningsEvent[], today: string,
  range?: { from: string; to: string; includeOutsideEvents?: boolean },
) {
  const issuer = boardIssuers(stored);
  const candidates = new Map<string, BoardCandidate[]>();
  const add = (candidate: BoardCandidate) => {
    const id = issuer(candidate.key);
    const group = candidates.get(id) ?? [];
    group.push(candidate);
    candidates.set(id, group);
  };
  for (const row of stored) add({ key: listingKey(row.symbol, row.exchange), date: row.date, rank: reportRank(row, row.date, today), row });
  for (const event of events) {
    const date = event.earningsDate.toISOString().slice(0, 10);
    add({ key: listingKey(event.symbol, event.listingExchange), date, rank: reportRank(event, date, today), event });
  }

  const reports: BoardReport[] = [];
  const uncovered: EarningsEvent[] = [];
  for (const group of candidates.values()) {
    for (const { winner, matching } of issuerReports(group)) {
      if (winner.rank === priority.elapsed) continue;
      if (range && (winner.date < range.from || winner.date > range.to)
        && !(range.includeOutsideEvents && matching.some((item) => "event" in item))) continue;
      if ("row" in winner) {
        reports.push(winner.row);
        continue;
      }
      // Only enrich the winning listing from its own board row on that day. A linked line's EPS stays separate.
      const own = matching.find((item) => item.key === winner.key && item.date === winner.date && "row" in item);
      if (!own || !("row" in own)) {
        uncovered.push(winner.event);
        continue;
      }
      const result = calendarReport(winner.event, today);
      reports.push(result.dateStatus === "reported" ? publishedBoardReport(own.row, winner.event, today) : {
        ...own.row, dateStatus: result.dateStatus ?? own.row.dateStatus, dateBasis: winner.event.dateBasis,
        timing: result.timing ?? own.row.timing,
      });
    }
  }
  return { reports, uncovered };
}

/** Retain the board's valuation and moves when the listing has the result first. */
function publishedBoardReport(row: BoardReport, event: EarningsEvent, today: string): BoardReport {
  if (row.epsActual != null) return row;
  const report = calendarReport(event, today);
  const currency = event.epsCurrency ?? report.currency ?? row.currency;
  const sameCurrency = !row.currency || row.currency === currency;
  return {
    ...row, dateStatus: "reported", dateBasis: event.dateBasis,
    date: report.date, key: `${row.symbol}:${report.date}`,
    timing: report.timing ?? row.timing, expectedTiming: !report.timing && row.expectedTiming,
    epsActual: report.epsActual, epsBasis: report.epsBasis, currency,
    epsEstimate: sameCurrency ? row.epsEstimate ?? report.epsEstimate : report.epsEstimate,
    epsAnalysts: sameCurrency && row.epsEstimate != null ? row.epsAnalysts : report.epsAnalysts,
    revenueEstimate: sameCurrency ? row.revenueEstimate : null,
  };
}

/**
 * A company the stored calendar does not carry (a listing abroad, a date past
 * its horizon) from the per-ticker calendar, read as every earnings surface
 * reads its report, keeping only the consensus for that quarter.
 */
export function fallbackReport(event: EarningsEvent, owned: ReadonlyMap<string, Ownership>, today: string): BoardReport {
  const report = calendarReport(event, event.listingExchange ? listingDay(event.listingExchange) : today);
  const epsEstimate = report.epsEstimate;
  const epsCurrency = epsEstimate == null && report.epsActual == null ? null : event.epsCurrency ?? report.currency ?? "USD";
  const salesCurrency = report.revenueEstimate == null ? null : event.estimateBasis?.revenueEstimate?.currency ?? "USD";
  return {
    key: `${event.symbol}:${report.date}`,
    symbol: event.symbol,
    exchange: event.listingExchange,
    dateBasis: event.dateBasis,
    name: event.name || event.symbol,
    date: report.date,
    timing: report.timing,
    expectedTiming: false,
    dateStatus: report.dateStatus,
    marketCap: null,
    epsEstimate,
    // The count and the basis belong to the estimate beside them.
    epsAnalysts: epsEstimate == null ? null : report.epsAnalysts,
    epsActual: report.epsActual,
    provisional: false,
    epsBasis: report.epsBasis,
    epsSurprise: null,
    revenueEstimate: epsCurrency && salesCurrency && epsCurrency !== salesCurrency ? null : report.revenueEstimate,
    impliedMove: null,
    averageMove: null,
    realizedMove: null,
    owned: owned.get(event.symbol) ?? null,
    currency: epsCurrency ?? salesCurrency,
  };
}

export async function withFallbackMarketCaps(
  reports: readonly BoardReport[],
  provider: Pick<DataProvider, "getQuote" | "getExchangeRate"> & Partial<Pick<DataProvider, "getTickerFinancials">> | null,
): Promise<BoardReport[]> {
  if (!provider) return [...reports];
  const rates = new Map<string, Promise<number>>();
  const toUsd = async (value: number, currency: string): Promise<number | null> => {
    const unit = heldCurrencyUnit(currency);
    if (unit.currency === "USD") return value / unit.divisor;
    const usdRate = rates.get(unit.currency) ?? provider.getExchangeRate(unit.currency);
    rates.set(unit.currency, usdRate);
    const rate = await usdRate;
    return Number.isFinite(rate) && rate > 0 ? value * rate / unit.divisor : null;
  };
  return mapWithConcurrency(reports, 4, async (report) => {
    if (report.marketCap != null || report.dateStatus === "reported") return report;
    const { symbol, exchange } = parsePublicTickerKey(report.symbol);
    const amount = await provider.getQuote(symbol, exchange).then(async (quote) => {
      let cap = regularSessionMarketCapitalization({ quote });
      if (!cap?.currency && typeof provider.getTickerFinancials === "function") {
        const financials = await provider.getTickerFinancials(symbol, exchange).catch(() => null);
        if (financials) {
          cap = regularSessionMarketCapitalization({ quote: financials.quote ?? quote, fundamentals: financials.fundamentals });
        }
      }
      return cap?.currency ? toUsd(cap.value, cap.currency) : null;
    }).catch(logFailure("earnings.board", "Could not value a fallback report's issuer", null));
    return amount == null ? report : { ...report, marketCap: amount };
  });
}

/**
 * Enrich uncovered fallback board rows with historical average move (last 8 settled quarters,
 * at least MIN_AVERAGE_REPORTS) and upcoming implied move from per-ticker earnings history.
 */
export async function withFallbackHistoryMoves(
  reports: readonly BoardReport[],
  loadHistory: (symbol: string) => Promise<EarningsHistoryPayload | null>,
  today: string,
): Promise<BoardReport[]> {
  if (reports.length === 0) return [];
  return mapWithConcurrency(reports, 4, async (report) => {
    if (report.averageMove != null && report.impliedMove != null) return report;
    if (listingAbroadVenue(boardKey(report.symbol))) return report;
    const payload = await loadHistory(report.symbol).catch(() => null);
    if (!payload?.reports?.length) return report;
    const settledMoves = payload.reports
      .filter((entry) => entry.date < today && entry.realized?.move != null && Number.isFinite(entry.realized.move))
      .sort((left, right) => right.date.localeCompare(left.date))
      .slice(0, 8)
      .map((entry) => Math.abs(entry.realized!.move));
    const averageMove = report.averageMove ?? (
      settledMoves.length >= MIN_AVERAGE_REPORTS
        ? settledMoves.reduce((sum, value) => sum + value, 0) / settledMoves.length
        : null
    );
    const sameEventMatch = payload.reports.find((entry) => entry.date === report.date && entry.implied?.move != null);
    const impliedMove = report.impliedMove ?? (sameEventMatch?.implied?.move ?? null);
    const marketCap = report.marketCap ?? (payload.reports.find((entry) => entry.marketCap != null)?.marketCap ?? null);
    if (averageMove === report.averageMove && impliedMove === report.impliedMove && marketCap === report.marketCap) return report;
    return { ...report, averageMove, impliedMove, marketCap };
  });
}

/**
 * The price's move on the report so far, as a fraction, for a report out
 * today: from the close before it, so the regular session's move (or the
 * pre-market's before the open) for one out before or during the session,
 * and the after-hours or overnight print for one out after the close. Null
 * before the report, or when the quote has no trade for it yet.
 */
export function reportMove(report: Pick<BoardReport, "date" | "dateStatus" | "timing">, quote: Quote | null | undefined, today: string): number | null {
  if (!quote || report.dateStatus !== "reported" || report.date !== today || !report.timing) return null;
  // A bid and ask midpoint is no trade, so no move.
  const extended = getExtendedSessionDisplay(quote);
  const traded = extended && !extended.mark ? extended : null;
  // Out after the close, the move is the after-hours one; a last price still at the close is no after-hours trade yet.
  const percent = report.timing === "amc"
    ? traded && traded.session !== "PRE" && traded.change !== 0 ? traded.changePercent : null
    : quote.marketState === "PRE" || quote.marketState === "PREPRE"
      ? traded?.session === "PRE" ? traded.changePercent : null
      : getRegularSessionMoveDisplay(quote)?.changePercent;
  return percent != null && Number.isFinite(percent) ? percent / 100 : null;
}

/**
 * The MOVE a board row shows: the move so far on a report out today
 * (reportMove), else the move across a report already out (`realizedMove`).
 */
export function boardMove(report: BoardReport, quote: Quote | null | undefined, today: string): number | null {
  return reportMove(report, quote, today) ?? report.realizedMove;
}

function compare(left: BoardReport, right: BoardReport, sort: BoardSort): number {
  const value = (report: BoardReport) =>
    sort.column === "cap" ? report.marketCap : sort.column === "implied" ? report.impliedMove
      : sort.column === "average" ? report.averageMove : null;
  if (sort.column === "symbol") {
    const order = left.symbol.localeCompare(right.symbol);
    return sort.direction === "asc" ? order : -order;
  }
  const a = value(left);
  const b = value(right);
  // Missing values sink whichever way the column sorts.
  if (a == null || b == null) return a == null && b == null ? 0 : a == null ? 1 : -1;
  return sort.direction === "asc" ? a - b : b - a;
}

/** Held names, then watched, then the rest, when the board puts mine first; one rank for all otherwise. */
export function ownershipRank(report: Pick<BoardReport, "owned">, mineFirst: boolean): number {
  return !mineFirst ? 0 : report.owned === "held" ? 0 : report.owned === "watched" ? 1 : 2;
}

/**
 * Sections in date order, each ranked by the sort (largest company first by
 * default). With `mineFirst`, held names lead, then watched, then the rest.
 */
export function boardRows(
  reports: readonly BoardReport[],
  days: readonly MarketDay[],
  sort: BoardSort,
  mineFirst: boolean,
): BoardRow[] {
  const rank = (report: BoardReport) => ownershipRank(report, mineFirst);
  const rows: BoardRow[] = [];
  for (const day of days) {
    const inDay = reports
      .filter((report) => report.date >= day.from && report.date <= day.to)
      .sort((left, right) => rank(left) - rank(right) || compare(left, right, sort)
        || left.date.localeCompare(right.date) || left.symbol.localeCompare(right.symbol));
    if (inDay.length === 0) continue;
    const label = day.dated ? earningsDay(day.from) : earningsText(day.label);
    rows.push({ kind: "section", key: `section:${day.label}`, label: `${label} (${inDay.length})` });
    const showDay = day.from !== day.to;
    for (const report of inDay) rows.push({ kind: "report", key: report.key, report, showDay });
  }
  return rows;
}
