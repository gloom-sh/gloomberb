import type { Fundamentals, FinancialStatement, TickerFinancials } from "../types/financials";
import { parsePublicTickerKey, usShareClassSpellings } from "../utils/exchanges";
import { resolveCurrencyUnit } from "../utils/currency-units";
import { dateScopedEarnings, listingOwnsSeries, priceScopedEarnings } from "../utils/statement-scope";
import { withStatementRevenue } from "../utils/statement-revenue";
import { areNearbyFinancialPeriodEnds, financialAvailabilityTime, statementFieldAvailability } from "../utils/financial-statements";
import { extractFundamentalSeries, knownWhenFiled } from "./fundamentals";
import { sourceStatements } from "./fundamentals/source-statements";
import type { SecuritySeriesSource, TimeSeriesPoint } from "./types";
import { statementsMovedAcross } from "../market-data/statement-split-basis";

const DAY_MS = 86_400_000;
/**
 * Maximum days a headline `trailingPeriodEnd` may sit ahead of the latest
 * 4-quarter statement window before filed statements are treated as lagging
 * behind a newly reported quarter (rather than a 52/53-week fiscal end offset).
 */
const FILED_EPS_MAX_BEHIND_HEADLINE_DAYS = 45;

/** Whether an ISO date (YYYY-MM-DD) is the last calendar day of its month. */
function isCalendarMonthEnd(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  return day === new Date(Date.UTC(year, month, 0)).getUTCDate();
}
/** A figure stops pricing this long after its period end. */
export const STALE_TRAILING_EPS_MS = 487 * DAY_MS;
/**
 * The latest period's trailing figure reads statements this far back at most: its four quarters (some
 * 270 days), and for a fiscal fourth quarter read from its year, the three quarters before it.
 */
const LATEST_WINDOW_MS = 760 * DAY_MS;

/** One trailing-twelve-month EPS figure and when it became known. */
export interface EpsStep {
  /** ISO period end. */
  periodEnd: string;
  /** Four reported quarters summed, or a reported fiscal year. */
  basis: "ttm" | "annual";
  knownAt: Date;
  /** False when no publication date or report is on record and `knownAt` is the period end. */
  dated: boolean;
  /** Statement currency units; null when unavailable (a declared gap or an incomplete run of quarters). */
  eps: number | null;
  currency: string | null;
  /** The figure rests on an EPS estimated where none was reported (utils/estimated-per-share). */
  estimated: boolean;
}

function epsSeries(financials: TickerFinancials, period: "ttm" | "annual"): TimeSeriesPoint[] {
  const source: SecuritySeriesSource = { kind: "security", instrument: { symbol: "" }, fieldId: "fundamental.eps", period, timestampMode: "available-at" };
  return extractFundamentalSeries(financials, source);
}

/** Trailing EPS through time, oldest first. */
export function trailingEpsSteps(
  financials: TickerFinancials,
  known: (row: FinancialStatement) => FinancialStatement = knownWhenFiled,
): EpsStep[] {
  if (!listingOwnsSeries(financials)) return [];
  if (financials.statementScope) {
    const earnings = financials.fundamentals?.scopedEarnings;
    return earnings?.epsAvailableAt ? [{ periodEnd: earnings.periodEnd, basis: "ttm", knownAt: new Date(financialAvailabilityTime(earnings.epsAvailableAt)), dated: true,
      eps: earnings.eps, currency: earnings.currency, estimated: false }] : [];
  }
  const adjusted = { ...financials, quarterlyStatements: financials.quarterlyStatements.map(known),
    annualStatements: financials.annualStatements.map(known) };
  const toStep = (basis: EpsStep["basis"]) => (point: TimeSeriesPoint): EpsStep => ({
    periodEnd: point.observedAt.toISOString().slice(0, 10), basis, knownAt: point.date, dated: point.availableAt !== undefined,
    eps: point.value != null && Number.isFinite(point.value) ? point.value : null, currency: point.provenance?.currency ?? null,
    estimated: point.provenance?.quality === "estimated",
  });
  const steps = epsSeries(adjusted, "annual").map(toStep("annual"));
  for (const step of epsSeries(adjusted, "ttm").map(toStep("ttm"))) {
    const index = steps.findIndex((other) => areNearbyFinancialPeriodEnds(other.periodEnd, step.periodEnd));
    if (index < 0) steps.push(step);
    else if (steps[index]!.eps == null && step.eps != null) steps[index] = step;
  }
  return steps.sort((a, b) => a.knownAt.getTime() - b.knownAt.getTime() || a.periodEnd.localeCompare(b.periodEnd));
}

/** The trailing EPS of the last period filed, with that period's end and the statements' currency. */
interface FiledTrailingEps {
  eps: number;
  periodEnd: string;
  currency: string;
}

/**
 * How far the filed figure may sit from Gloom Cloud's, either way, before it is taken for another
 * share basis (a receipt or a class the flags miss, as BRK.B's statements are per Class A share) rather than newer or restated quarters: PLTR's 1.17 against 1.13 stands, 4.00 against 0.40 does not.
 */
const SERVED_EPS_RATIO_LIMIT = 1.5;

type TrailingEpsInputs = Pick<TickerFinancials, "quote" | "fundamentals" | "annualStatements" | "quarterlyStatements" | "trailingStatement" | "financialCurrency" | "statementScope">;

const isReceipt = (financials: TrailingEpsInputs) => !!(
  financials.quote?.isDepositaryReceipt || financials.fundamentals?.isDepositaryReceipt
  || financials.fundamentals?.shareBasis === "depositary_receipt" || financials.quote?.adrRatio || financials.fundamentals?.adrRatio
);

/** `filed` is the day the latest EPS on record was filed (a restated one's restating filing), the period end when none is dated. */
type LatestStep = { periodEnd: string; eps: number; currency: string; filed: string; estimated: boolean } | null;

/** The last period's step by what it is read from: the router answers the same rows many times, in new arrays. */
const latestSteps = new Map<string, LatestStep>();
const LATEST_STEPS_KEPT = 500;

/** What the trailing EPS series reads of a row. */
const rowKey = (row: FinancialStatement) => [
  row.date, row.currency ?? "", row.eps ?? "", statementFieldAvailability(row, "eps") ?? "", row.availableAt ?? "", row.dateSource ?? "",
  Object.keys(row.fieldAvailability ?? {}).length,
  row.unavailableFields?.join("+") ?? "", row.unavailableEarnings?.join("+") ?? "", row.epsBasis?.status ?? "", row.shareBasis ?? "",
  row.perShareDerived?.fields.join("+") ?? "",
].join("|");

/** The trailing EPS step for the last period on record, null when that period gives none. */
function latestStep(financials: TrailingEpsInputs): LatestStep {
  const rows = [...financials.quarterlyStatements, ...financials.annualStatements];
  if (!listingOwnsSeries(financials)) return null;
  const latest = rows.map((row) => row.date).filter((date) => Number.isFinite(Date.parse(date))).sort().at(-1);
  if (!latest) return null;
  const recent = (row: FinancialStatement) => Date.parse(latest) - Date.parse(row.date) <= LATEST_WINDOW_MS;
  const quarterlyStatements = financials.quarterlyStatements.filter(recent);
  const annualStatements = financials.annualStatements.filter(recent);
  const key = [financials.financialCurrency ?? "", quarterlyStatements.map(rowKey).join(";"), annualStatements.map(rowKey).join(";")].join("#");
  if (latestSteps.has(key)) return latestSteps.get(key)!;
  const found = trailingEpsSteps({ financialCurrency: financials.financialCurrency, statementScope: financials.statementScope, priceHistory: [], quarterlyStatements, annualStatements })
    .find((candidate) => areNearbyFinancialPeriodEnds(candidate.periodEnd, latest));
  const filed = [...quarterlyStatements, ...annualStatements]
    .flatMap((row) => typeof row.eps === "number" ? [statementFieldAvailability(row, "eps")?.slice(0, 10)] : [])
    .filter((date): date is string => !!date).sort().at(-1);
  const step = found?.eps != null && found.currency
    ? { periodEnd: found.periodEnd, eps: found.eps, currency: found.currency, filed: filed && filed > found.periodEnd ? filed : found.periodEnd, estimated: found.estimated }
    : null;
  if (latestSteps.size >= LATEST_STEPS_KEPT) latestSteps.delete(latestSteps.keys().next().value!);
  latestSteps.set(key, step);
  return step;
}

/**
 * The headline trailing EPS, as PEB and GE read the statements: the diluted
 * EPS of the last four filed quarters, or of the fiscal year when that is the
 * last period filed. Null when that period gives none (a quarter missing or
 * withheld, a split basis unresolved, two share bases), when it is overdue,
 * when its currency is not the price's, for a depositary receipt, whose
 * statements are per ordinary share, when a split went ex after the last of
 * its figures was filed (they are on the old share count until a filing
 * restates them), when it is more than SERVED_EPS_RATIO_LIMIT times
 * Gloom Cloud's figure either way, and when it rests on an estimated EPS.
 */
function filedTrailingEps(financials: TrailingEpsInputs, now = Date.now()): FiledTrailingEps | null {
  const price = resolveCurrencyUnit(financials.quote?.currency);
  if (!financials.quote || price.divisor !== 1 || !/^[A-Z]{3}$/.test(price.currency) || isReceipt(financials)) return null;
  const step = latestStep(financials);
  // An estimated EPS never stands in for Gloom Cloud's trailing figure: the headline EPS and P/E stay reported.
  if (!step || step.estimated || now - Date.parse(step.periodEnd) > STALE_TRAILING_EPS_MS) return null;
  const currency = resolveCurrencyUnit(step.currency);
  if (currency.currency !== price.currency || currency.divisor !== 1) return null;
  // The trailing block's amounts are in another currency: an EPS beside them in this one would be read as theirs.
  const block = financials.fundamentals?.financialCurrency?.trim();
  if (block && resolveCurrencyUnit(block).currency !== price.currency) return null;
  const servedCurrency = financials.fundamentals?.epsCurrency;
  if (servedCurrency && resolveCurrencyUnit(servedCurrency).currency !== price.currency) return null;
  // Statements moved across the split (statement-split-basis) are on its basis already.
  const split = financials.fundamentals?.splitShareBasis?.exDate;
  if (split && split > step.filed && !statementsMovedAcross([...financials.quarterlyStatements, ...financials.annualStatements], split)) return null;
  // A class headline can be missing on a partial refresh. The issuer's
  // statements can still be in another class's units, even in the same currency.
  const { symbol, exchange } = parsePublicTickerKey(financials.quote.symbol);
  if (usShareClassSpellings(symbol, exchange || financials.quote.listingExchangeName)) {
    const { netIncome, sharesOutstanding } = financials.fundamentals ?? {};
    if (!finite(netIncome) || !positive(sharesOutstanding) || netIncome === 0
      || !withinServedRatio(step.eps, netIncome / sharesOutstanding, 10)) return null;
  }
  const served = financials.fundamentals?.eps;
  if (typeof served === "number" && Number.isFinite(served)) {
    const headlineEnd = financials.fundamentals?.trailingPeriodEnd?.slice(0, 10);
    const headlineMs = headlineEnd && /^\d{4}-\d{2}-\d{2}$/.test(headlineEnd) ? Date.parse(headlineEnd) : Number.NaN;
    const stepMs = Date.parse(step.periodEnd);
    // Never backdate a strictly newer headline period's EPS to an older 4-quarter statement window.
    if (Number.isFinite(headlineMs) && Number.isFinite(stepMs) && headlineMs - stepMs > FILED_EPS_MAX_BEHIND_HEADLINE_DAYS * DAY_MS) {
      return null;
    }
    if (!withinServedRatio(step.eps, served)) return null;
  }
  return { eps: step.eps, periodEnd: step.periodEnd, currency: price.currency };
}

/** Same sign and within `limit` of each other; a figure against a zero is not. */
function withinServedRatio(filed: number, served: number, limit = SERVED_EPS_RATIO_LIMIT): boolean {
  const ratio = filed / served;
  return Number.isFinite(ratio) && ratio > 0 && ratio <= limit && ratio >= 1 / limit;
}

const finite = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);
const positive = (value: number | null | undefined): value is number => finite(value) && value > 0;

/**
 * The financials with their headline trailing EPS and P/E on the filed quarters (filedTrailingEps):
 * `fundamentals.eps` is that figure and `trailingPE` the quote's price over it, so every view that moves the P/E to the regular session price (atRegularSessionPrice, liveTrailingPE) reads the multiple PEB and GE read.
 */
export function withFiledTrailingEps<T extends TrailingEpsInputs>(financials: T, now = Date.now()): T {
  const fundamentals = financials.fundamentals;
  if (!fundamentals) return financials;
  if (financials.statementScope) {
    const scopedEarnings = dateScopedEarnings(financials, fundamentals.scopedEarnings);
    const quote = financials.quote;
    return { ...financials, fundamentals: priceScopedEarnings({ ...fundamentals, scopedEarnings }, quote?.price, quote, quote?.lastUpdated, now) };
  }
  const filed = filedTrailingEps(financials, now);
  if (!filed) {
    const served = finite(fundamentals.eps) || finite(fundamentals.trailingPE);
    if (!served || (fundamentals.trailingEpsSource === "served" && fundamentals.trailingEpsPeriodEnd === undefined)) return financials;
    const { trailingEpsPeriodEnd: _period, ...rest } = fundamentals;
    return { ...financials, fundamentals: { ...rest, trailingEpsSource: "served" } };
  }
  const { trailingPEConversion: _conversion, epsCurrency: _currency, trailingPE: _served, ...rest } = fundamentals;
  // filedTrailingEps reads a quote's currency, so there is a quote; its price is the one atRegularSessionPrice moves from.
  const price = financials.quote!.price;
  const next: Fundamentals = {
    ...rest,
    eps: filed.eps,
    // A loss leaves no multiple: priceEarningsOnEarnings reads the EPS as not meaningful.
    ...(positive(price) && filed.eps > 0 ? { trailingPE: price / filed.eps } : {}),
    trailingEpsSource: "filed-quarters",
    trailingEpsPeriodEnd: filed.periodEnd,
  };
  return { ...financials, fundamentals: next };
}

/** Positive evidence that an issuer's statements follow a non-month-end (52/53-week) fiscal calendar. */
function hasNonMonthEndFiscalCalendar(dates: readonly string[], referenceEnd: string): boolean {
  const refMs = Date.parse(referenceEnd);
  const unique = [...new Set(dates.map((d) => d.slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))];
  let nonMonthEnd = 0;
  let monthEnd = 0;
  for (const date of unique) {
    if (Number.isFinite(refMs) && Math.abs(Date.parse(date) - refMs) <= 35 * DAY_MS) continue;
    if (isCalendarMonthEnd(date)) monthEnd += 1;
    else nonMonthEnd += 1;
  }
  return nonMonthEnd >= 2 && nonMonthEnd > monthEnd;
}
const FILED_INCOME_MAX_LAG_DAYS = 100;
/**
 * Company-level revenue sanity bound when aligning headline TTM with 4 filed quarters:
 * wider than per-share EPS so bank net-vs-gross revenue or FX-distorted ADR summaries still reconcile
 * without accepting a unit-mismatched statement.
 */
const SERVED_INCOME_RATIO_LIMIT = 3;
const FILED_INCOME_AGREEMENT = 0.01;

/**
 * Reconciles headline trailing revenue, net income and profit margin with the same
 * four filed quarters FA sums into TTM, dating `trailingPeriodEnd` to that quarter.
 * Runs when `trailingPeriodEnd` is absent, older than, or equal to the 4-quarter period end
 * (never backdating a strictly newer headline), while preserving `netIncomeBasis: "common"`
 * when served revenue already matches the filed quarters.
 */
export function withFiledTrailingIncome<T extends TrailingEpsInputs & { filedStatementsPending?: boolean }>(financials: T, now = Date.now()): T {
  const fundamentals = financials.fundamentals;
  if (!fundamentals || financials.statementScope || financials.filedStatementsPending || !listingOwnsSeries(financials)) return financials;
  const latestQ = financials.quarterlyStatements
    .map((row) => Date.parse(row.date))
    .filter(Number.isFinite)
    .reduce((max, time) => Math.max(max, time), -Infinity);
  const trailing = sourceStatements(financials, "ttm").statements;
  const fromQuarters = trailing.findLast((row) =>
    finite(row.totalRevenue) && row.totalRevenue > 0 && finite(row.netIncome),
  );
  const trailingStatement = financials.trailingStatement ? withStatementRevenue(financials.trailingStatement) : undefined;
  const fromTrailing = trailingStatement
    && finite(trailingStatement.totalRevenue)
    && trailingStatement.totalRevenue > 0
    && finite(trailingStatement.netIncome)
    ? trailingStatement
    : undefined;
  const statement = fromTrailing && (!fromQuarters || fromTrailing.date.slice(0, 10) >= fromQuarters.date.slice(0, 10))
    ? fromTrailing
    : fromQuarters;
  if (!statement) return financials;
  const periodEnd = statement.date.slice(0, 10);
  const periodMs = Date.parse(periodEnd);
  if (!Number.isFinite(periodMs) || now - periodMs > STALE_TRAILING_EPS_MS
    || (Number.isFinite(latestQ) && latestQ - periodMs > FILED_INCOME_MAX_LAG_DAYS * DAY_MS)) return financials;
  const existingEnd = fundamentals.trailingPeriodEnd?.slice(0, 10);
  const existingValid = !!existingEnd && /^\d{4}-\d{2}-\d{2}$/.test(existingEnd);
  const statementDates = [...financials.annualStatements, ...financials.quarterlyStatements].map((row) => row.date);
  const sameMonthRealEnd = existingValid
    && existingEnd.slice(0, 7) === periodEnd.slice(0, 7)
    && isCalendarMonthEnd(existingEnd)
    && !isCalendarMonthEnd(periodEnd)
    && hasNonMonthEndFiscalCalendar(statementDates, existingEnd);
  if (existingValid && existingEnd > periodEnd && !sameMonthRealEnd) return financials;
  const stmtCurrency = resolveCurrencyUnit(statement.currency ?? financials.financialCurrency);
  if (!stmtCurrency.currency || stmtCurrency.divisor !== 1) return financials;
  let scale = 1;
  if (fundamentals.ttmConversion) {
    const fromCurrency = resolveCurrencyUnit(fundamentals.ttmConversion.from);
    const rate = fundamentals.ttmConversion.rate;
    if (fromCurrency.currency !== stmtCurrency.currency || fromCurrency.divisor !== 1 || !positive(rate)) return financials;
    scale = rate;
  } else {
    const blockCurrency = resolveCurrencyUnit(fundamentals.financialCurrency || financials.quote?.currency);
    if (stmtCurrency.currency !== blockCurrency.currency || blockCurrency.divisor !== 1) return financials;
  }
  const stmtRevenue = statement.totalRevenue! * scale;
  const stmtNetIncome = statement.netIncome! * scale;
  if (positive(fundamentals.revenue) && !withinServedRatio(stmtRevenue, fundamentals.revenue, SERVED_INCOME_RATIO_LIMIT)) return financials;
  const revenueMatches = positive(fundamentals.revenue)
    && Math.abs(stmtRevenue - fundamentals.revenue) <= FILED_INCOME_AGREEMENT * Math.max(stmtRevenue, fundamentals.revenue);
  const netIncomeMatches = finite(fundamentals.netIncome)
    && Math.abs(stmtNetIncome - fundamentals.netIncome) <= FILED_INCOME_AGREEMENT * Math.max(Math.abs(stmtNetIncome), Math.abs(fundamentals.netIncome));
  if (revenueMatches && (netIncomeMatches || fundamentals.netIncomeBasis === "common")) {
    return !existingValid || periodEnd > existingEnd || sameMonthRealEnd
      ? { ...financials, fundamentals: { ...fundamentals, trailingPeriodEnd: periodEnd } }
      : financials;
  }
  const { netIncomeBasis: _basis, ...rest } = fundamentals;
  const nextRevenue = scale === 1 ? stmtRevenue : Math.round(stmtRevenue);
  const nextNetIncome = scale === 1 ? stmtNetIncome : Math.round(stmtNetIncome);
  const nextEvToRev = finite(fundamentals.enterpriseToRevenue) && positive(fundamentals.revenue)
    ? (fundamentals.enterpriseToRevenue * fundamentals.revenue) / nextRevenue
    : undefined;
  return {
    ...financials,
    fundamentals: {
      ...rest,
      revenue: nextRevenue,
      netIncome: nextNetIncome,
      profitMargin: nextNetIncome / nextRevenue,
      trailingPeriodEnd: periodEnd,
      ...(nextEvToRev !== undefined ? { enterpriseToRevenue: nextEvToRev } : {}),
    },
  };
}
