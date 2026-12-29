import type { CorporateActionsData, DeclaredDividendAction, Fundamentals } from "../types/financials";
import { declaredDividendCash, declaredDividends } from "./declared-dividends";

/**
 * What a forward dividend yield is everywhere it shows (fundamentals, DVD, EQS): the indicated annual
 * rate Gloom Cloud serves over the price, dated by the ex-date of the distribution it annualizes.
 */
export const LATEST_DISTRIBUTION = "latest distribution annualized";
/** What a forward rate is when it is the trailing year's regular payments: the label exports give it. */
export const TRAILING_REGULAR_PAYMENTS = "trailing regular payments";
/** The basis of a forward rate that is the year's regular payments, which differ too widely for one to be annualized (unevenRegularPayments). */
export const UNEVEN_REGULAR_PAYMENTS = `${TRAILING_REGULAR_PAYMENTS}: uneven interims`;

/**
 * What a trailing dividend yield is everywhere it shows (DVD, a fund's in
 * fundamentals, EQS): the distributions that went ex in the last twelve months
 * over the price, so it differs from the forward yield whenever the latest
 * distribution is not the year's usual one.
 */
export const TRAILING_DIVIDEND_BASIS = "last 12 months of distributions";

/** `2026-10-01` from a date or an ISO text; null when it is neither. */
function isoDay(value: string | Date | null | undefined): string | null {
  const text = value instanceof Date ? (Number.isFinite(value.getTime()) ? value.toISOString() : "") : value ?? "";
  return /^\d{4}-\d{2}-\d{2}/.test(text) ? text.slice(0, 10) : null;
}

export function isFutureExDate(exDate: string | null | undefined, now = new Date()): exDate is string {
  return exDate != null && /^\d{4}-\d{2}-\d{2}$/.test(exDate) && exDate > now.toISOString().slice(0, 10);
}

interface DeclaredBasisOptions {
  /** Current declarations, or undefined when unavailable; only one on the rate's ex-date counts. */
  declared?: readonly DeclaredDividendAction[];
  /** The currency their amounts are in; without it no amount is named. */
  currency?: string | null;
  /** The forward annual rate being labeled; when set, only a declared row matching a regular cadence multiple is named. */
  annualRate?: number | null;
  now?: Date;
}

const ANNUALIZING_CADENCES = [1, 2, 4, 12] as const;

/** Shortest decimal within single-precision float noise, matching stated dividend rates. */
function atSourcePrecision(value: number): number {
  const tolerance = Math.abs(value) * 2 ** -23;
  for (let digits = 1; digits <= 17; digits += 1) {
    const rounded = Number(value.toPrecision(digits));
    if (Math.abs(rounded - value) <= tolerance) return rounded;
  }
  return value;
}

/** Half a unit of the last stated decimal place (at least two places, i.e. half a cent). */
function statedRounding(value: number): number {
  const [mantissa, exponent] = String(atSourcePrecision(Math.abs(value))).split("e");
  const places = (mantissa!.split(".")[1]?.length ?? 0) - Number(exponent ?? 0);
  return 0.5 * 10 ** -Math.max(2, places);
}

function matchesDeclaredRate(annualRate: number | null | undefined, amount: number | null | undefined): boolean {
  if (typeof annualRate !== "number" || !Number.isFinite(annualRate) || annualRate <= 0) return true;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return true;
  const rounding = statedRounding(annualRate);
  return ANNUALIZING_CADENCES.some((count) => {
    const expected = amount * count;
    return Math.abs(annualRate - expected) <= rounding + expected * 1e-6;
  });
}

export function forwardDistributionStatus(asOf: string | Date | null | undefined, options: DeclaredBasisOptions = {}) {
  const exDate = isoDay(asOf);
  if (!isFutureExDate(exDate, options.now)) return null;
  if (options.declared === undefined) return "unconfirmed";
  return options.declared.some((row) => row.exDate === exDate) ? "declared" : "forecast";
}

/** The declared row on the rate's ex-date, as `$0.98`, with its pay date; null when none is stated. */
function statedDeclaration(exDate: string, options: DeclaredBasisOptions): { amount: string | null; payDate: string | null; matchesRate: boolean } | null {
  const row = options.declared?.find((declared) => declared.exDate === exDate);
  if (!row) return null;
  const cash = options.currency ? declaredDividendCash(row, options.currency) : null;
  const hasAnnualRate = typeof options.annualRate === "number" && Number.isFinite(options.annualRate) && options.annualRate > 0;
  return {
    amount: cash ? `${cash.amount}${cash.estimate ? ` (${cash.estimate})` : ""}` : null,
    payDate: isoDay(row.payDate),
    matchesRate: (!hasAnnualRate || row.amount != null) && matchesDeclaredRate(options.annualRate, row.amount),
  };
}

/**
 * `latest distribution annualized, as of 2026-08-20`, or for a rate dated ahead, `annualized from the
 * declared $0.98 payable 2026-12-10, ex 2026-11-19`, the amount and pay date when they are stated; the basis alone when the date is unknown.
 */
export function forwardDividendBasis(
  asOf: string | Date | null | undefined,
  options: DeclaredBasisOptions & { payDate?: string | Date | null } = {},
): string {
  const exDate = isoDay(asOf);
  if (!isFutureExDate(exDate, options.now ?? new Date())) return exDate ? `${LATEST_DISTRIBUTION}, as of ${exDate}` : LATEST_DISTRIBUTION;
  const stated = statedDeclaration(exDate, options);
  if (stated && !stated.matchesRate) return LATEST_DISTRIBUTION;
  const payDate = stated?.payDate ?? isoDay(options.payDate);
  const basis = stated ? `declared ${stated.amount ?? "distribution"}` : options.declared === undefined ? "next distribution" : "forecast distribution";
  return `annualized from the ${basis}${payDate ? ` payable ${payDate}` : ""}, ex ${exDate}`;
}

const DAY_MS = 86_400_000;

/** The usual intervals between distributions, in days: monthly, quarterly, semiannual and annual. */
const CADENCE_DAYS = [365.25 / 12, 365.25 / 4, 365.25 / 2, 365.25] as const;
/** The interval is read from the gaps between the last four distributions in the two years up to the latest. */
const CADENCE_GAPS = 3;
const CADENCE_SPAN_DAYS = 2 * 365.25;
/** Half an interval of grace for a late distribution, kept between a month and three months. */
const MIN_GRACE_DAYS = 30;
const MAX_GRACE_DAYS = 90;
/**
 * With fewer than two distributions to read an interval from, the window an
 * annual payer gets: fifteen months, after which Gloom Cloud withdraws a
 * lapsed forward yield too.
 */
const UNKNOWN_CADENCE_WINDOW_DAYS = 455;
/** Past this many days a monthly payer's next distribution would have gone ex: a history without it ends early. */
const MONTHLY_HISTORY_END_DAYS = 40;
/**
 * Past this many days a monthly payer has stopped paying (FXF, last paid
 * 2024-04-01) rather than its history ended early: Gloom Cloud no longer asks
 * for the distributions after it.
 */
const MONTHLY_STOPPED_DAYS = 183;
/** The shortest a forward yield can take to be withheld: a monthly payer's history that ends (monthlyHistoryEnd). */
const SHORTEST_WINDOW_DAYS = MONTHLY_HISTORY_END_DAYS;

function dayNumber(day: string): number {
  return Date.parse(`${day}T00:00:00Z`) / DAY_MS;
}

/**
 * The issuer's usual interval between distributions in days, read from its
 * own ex-dates: the longest of the last three gaps between them in the two
 * years up to the latest, as the nearest of monthly, quarterly, semiannual and
 * annual. The longest, so a special distribution between two regular ones
 * does not shorten it, and a payer that moved to a longer schedule is read on
 * the new one. One gap alone may be a regular and a special distribution, so
 * with two ex-dates it is at least quarterly. Null with fewer than two in that
 * span.
 */
function distributionIntervalDays(exDates: readonly (string | Date)[]): number | null {
  const days = [...new Set(exDates.flatMap((value) => {
    const day = isoDay(value);
    return day ? [dayNumber(day)] : [];
  }))].sort((left, right) => left - right);
  const latest = days.at(-1);
  if (latest == null) return null;
  const recent = days.filter((day) => day >= latest - CADENCE_SPAN_DAYS).slice(-(CADENCE_GAPS + 1));
  if (recent.length < 2) return null;
  const longest = Math.max(...recent.slice(1).map((day, index) => day - recent[index]!));
  const nearest = CADENCE_DAYS.reduce<number>((best, cadence) =>
    Math.abs(Math.log(longest / cadence)) < Math.abs(Math.log(longest / best)) ? cadence : best, CADENCE_DAYS[0]);
  return recent.length < 3 ? Math.max(nearest, CADENCE_DAYS[1]) : nearest;
}

/**
 * A dividend that has stopped, or a monthly payer's history that ends: no
 * forward yield, only the day the last distribution went ex.
 */
export interface DividendLapse {
  /** YYYY-MM-DD; null when no date is known. */
  lastPaid: string | null;
  /**
   * A monthly payer's history that stops at `lastPaid` (monthlyHistoryEnd):
   * the distributions after it are missing from the history, which says
   * nothing of whether the fund stopped paying.
   */
  historyEnds?: true;
}

/** What a forward yield is checked against: the issuer's own distributions. */
export interface DistributionHistory {
  /** Ex-dates of the paid distributions; null when the history is unknown. */
  exDates: readonly (string | Date)[] | null;
  /** Declared and still owed (declaredDividends); one keeps the dividend current. */
  declared?: readonly Pick<DeclaredDividendAction, "exDate">[];
}

/**
 * A corporate actions payload as the history a forward yield is checked
 * against; its ex-dates are unknown when it does not cover dividends or was
 * served stale, which could leave out a recent distribution.
 */
export function distributionHistory(actions: CorporateActionsData | null | undefined, now = new Date()): DistributionHistory | null {
  if (!actions) return null;
  const current = actions.coverage?.dividends === "available" && actions.stale !== true;
  return { exDates: current ? actions.dividends.map((dividend) => dividend.exDate) : null, declared: declaredDividends(actions, now) };
}

/**
 * Whether the dividend behind a forward rate dated `asOf` (the ex-date of the
 * distribution it annualizes) has stopped, or its history ended. A monthly
 * payer's history with no ex-date in the last 40 days ends there
 * (monthlyHistoryEnd, `historyEnds`), until it has been silent more than 183
 * days, when its dividend has stopped. Otherwise it is current while its
 * latest distribution went ex within its usual interval plus grace: half an
 * interval, at least a month and at most three, so a quarterly payer lapses
 * after four and a half months, a semiannual one after nine and an annual one
 * after fifteen (the window Gloom Cloud uses). The interval comes from the
 * issuer's own history, at least quarterly when it has only two
 * distributions; without one (fewer than two distributions, or no history) the
 * annual window applies.
 * A distribution declared and not yet ex, the rate's own or one in the
 * history, keeps it current. Null while current or when nothing is known.
 */
export function lapsedDividend(
  asOf: string | Date | null | undefined,
  history: DistributionHistory | null | undefined,
  now = new Date(),
): DividendLapse | null {
  const today = isoDay(now)!;
  const days = [...history?.exDates ?? [], asOf].flatMap((value) => {
    const day = isoDay(value);
    return day ? [day] : [];
  });
  if (days.some((day) => day > today) || (history?.declared?.length ?? 0) > 0) return null;
  const historyEnd = monthlyHistoryEnd(history, now);
  if (historyEnd) return { lastPaid: historyEnd, historyEnds: true };
  const paid = [...new Set(days)];
  if (paid.length === 0) return null;
  const lastPaid = paid.reduce((latest, day) => (day > latest ? day : latest));
  const interval = history?.exDates ? distributionIntervalDays(paid) : null;
  const window = interval == null ? UNKNOWN_CADENCE_WINDOW_DAYS
    : interval + Math.min(MAX_GRACE_DAYS, Math.max(MIN_GRACE_DAYS, interval / 2));
  return dayNumber(today) - dayNumber(lastPaid) <= window ? null : { lastPaid };
}

/**
 * Whether a forward rate dated `asOf` could have lapsed by `now`, so the
 * history is worth reading: never while its ex-date is ahead or more recent
 * than the shortest window, the 40 days after which a monthly payer's history
 * ends.
 */
export function forwardDividendMayHaveLapsed(asOf: string | Date | null | undefined, now = new Date()): boolean {
  const rateDay = isoDay(asOf);
  return !rateDay || dayNumber(isoDay(now)!) - dayNumber(rateDay) > SHORTEST_WINDOW_DAYS;
}

/**
 * Whether a listing's forward yield is old enough to have lapsed, so its
 * distribution history is worth reading; never for a trailing yield or none.
 */
export function forwardYieldMayHaveLapsed(
  fundamentals: Pick<Fundamentals, "dividendYieldBasis" | "exDividendDate"> | null | undefined,
  now = new Date(),
): boolean {
  return fundamentals?.dividendYieldBasis === "forward" && forwardDividendMayHaveLapsed(fundamentals.exDividendDate, now);
}

/**
 * The last ex-date of a monthly payer's history that stops more than 40 days
 * and at most 183 days before `now`, read from its paid ex-dates alone: MUB's
 * history ending at 2026-09-01 while the fund paid on 1 October and 2
 * November. A forward rate, trailing yield and last ex-date read from that
 * history then all stop there too, and say so, rather than read the missing
 * months as a dividend that stopped. Silent longer, the fund stopped paying
 * (FXF, last paid 2024-04-01), which lapsedDividend says. Null for any other
 * cadence, a history that is current, and one with a distribution declared or
 * still ahead.
 */
export function monthlyHistoryEnd(history: DistributionHistory | null | undefined, now = new Date()): string | null {
  if (!history?.exDates || (history.declared?.length ?? 0) > 0) return null;
  const today = isoDay(now)!;
  const days = [...new Set(history.exDates.flatMap((value) => {
    const day = isoDay(value);
    return day ? [day] : [];
  }))].sort();
  const last = days.at(-1);
  const silent = last ? dayNumber(today) - dayNumber(last) : 0;
  if (!last || last > today || silent <= MONTHLY_HISTORY_END_DAYS || silent > MONTHLY_STOPPED_DAYS) return null;
  return distributionIntervalDays(days) === CADENCE_DAYS[0] ? last : null;
}

/** `distribution history ends 2026-09-01`: what a monthly payer's ended history says in place of a yield it cannot give. */
export function historyEndsText(day: string): string {
  return `distribution history ends ${day}`;
}

export const NO_CURRENT_DIVIDEND = "no current dividend";
/** What a short cell reads for a monthly payer's history that ends (DividendLapse.historyEnds), beside `last ex 2026-09-01`. */
const HISTORY_ENDS = "history ends";

/** What a short cell reads in place of a lapsed forward yield: `history ends` for a history that ends, else `no current dividend`. */
export function lapseValue(lapse: DividendLapse): string {
  return lapse.historyEnds && lapse.lastPaid ? HISTORY_ENDS : NO_CURRENT_DIVIDEND;
}

/** `last paid 2026-02-27` beside "no current dividend", `last ex 2026-09-01` beside "history ends"; null when the date is unknown. */
export function lastPaidNote(lapse: DividendLapse): string | null {
  if (!lapse.lastPaid) return null;
  return lapse.historyEnds ? `last ex ${lapse.lastPaid}` : `last paid ${lapse.lastPaid}`;
}

/**
 * `no current dividend (last paid 2026-02-27)`, what a lapsed forward yield
 * reads instead of a percentage; for a monthly payer's history that ends
 * early, `distribution history ends 2026-09-01`.
 */
export function noCurrentDividend(lapse: DividendLapse): string {
  if (lapse.historyEnds && lapse.lastPaid) return historyEndsText(lapse.lastPaid);
  const note = lastPaidNote(lapse);
  return note ? `${NO_CURRENT_DIVIDEND} (${note})` : NO_CURRENT_DIVIDEND;
}

/** The same basis as a pane's short note under the figure: `as of 2026-08-20`, or `declared $0.98` beside the next ex-date it shows. */
export function forwardDividendNote(asOf: string | Date | null | undefined, options: DeclaredBasisOptions = {}): string | null {
  const exDate = isoDay(asOf);
  if (!exDate) return null;
  if (!isFutureExDate(exDate, options.now ?? new Date())) return `as of ${exDate}`;
  const stated = statedDeclaration(exDate, options);
  return stated ? (stated.amount ? `declared ${stated.amount}` : "declared") : options.declared === undefined ? "next distribution" : "forecast";
}
