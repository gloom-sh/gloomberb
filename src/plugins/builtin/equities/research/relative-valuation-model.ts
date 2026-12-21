import { MISSING_VALUE, formatCompact, formatCurrency } from "../../../../utils/format";
import { getLanguage } from "../../../../i18n";
import { comparablePriceEarnings, forwardFiscalYear, notMeaningfulMultiples } from "../../../../utils/price-earnings";
import { marketCapBasisNote, viewMarketCapitalization, withheldMarketCap } from "../../../../utils/market-capitalization";
import { enterpriseValueNotMeaningful, enterpriseValueReconciliationNote, enterpriseValueWithdrawn, fundamentalsCurrency, financialEnterpriseValue, reportedEnterpriseToRevenue, reportedEnterpriseValue, withFinancialEnterpriseValue, trailingEpsFiscalYear } from "../../../../utils/fundamentals";
import { filedTrailingFreeCashFlow } from "../../../../time-series/filed-trailing-free-cash-flow";
import { extendedPrintTime, getExtendedSessionDisplay, getQuoteSessionFields, quoteHeadlineTime } from "../../../../market-data/market/status";
import { atRegularSessionPrice, movePriceDerivedFigures, regularSessionValuationPrice, regularSessionValuationTime } from "../../../../market-data/quotes/regular-session-valuation";
import { fiscalPeriodLabel, fiscalYearEndMonth } from "../../../../utils/fiscal-period";
import { latestFinancialPeriod, latestReportedPeriod } from "../../../../utils/latest-financial-period";
import { areNearbyFinancialPeriodEnds, halfYearGrowthPeriod, quarterRows } from "../../../../utils/financial-statements";
import { servedRatesNotMeaningful } from "../../../../utils/served-rates";
import { isNotMeaningful, rateValue, revenueMargin } from "../../../../utils/growth";
import { enterpriseValueBridgeBasis, listingEnterpriseValue } from "../../../../market-data/quotes/listing-enterprise-value";
import type { Quote, TickerFinancials } from "../../../../types/financials";

export function formatRelativePrice(price: number | null | undefined, currency: string | null | undefined): string {
  if (price == null) return MISSING_VALUE;
  return formatCurrency(price, currency ?? "");
}

export const RELATIVE_VALUATION_STALE_QUOTE_NOTICE = "Quote stale: quote-based values unavailable";

/** The RV figures a row can lack, each with the short reason it draws in its place. */
export type RelativeValuationGapKey = "price" | "changePercent" | "marketCap" | "trailingPE" | "forwardPE"
  | "evSales" | "fcfYield" | "revenueGrowth" | "operatingMargin";

const NOT_REPORTED = "not reported";
const QUOTE_STALE = "quote stale";

const finiteNumber = (value: number | null | undefined): value is number => value != null && Number.isFinite(value);

/** Why EV/S is missing, in the order the figure needs its parts. `currency` is the trailing figures' (`fundamentalsCurrency`). */
function evSalesGap(
  fundamentals: TickerFinancials["fundamentals"],
  currency: string | undefined,
  quoteCurrency: string | undefined,
  withdrawn: boolean,
  enterpriseValueGap: boolean,
): string {
  if (withdrawn || enterpriseValueGap) return "EV unavailable";
  if (!fundamentals) return NOT_REPORTED;
  if (!finiteNumber(fundamentals.enterpriseToRevenue) && !finiteNumber(fundamentals.enterpriseValue)) return "no EV";
  if (!finiteNumber(fundamentals.enterpriseToRevenue) && !(finiteNumber(fundamentals.revenue) && fundamentals.revenue > 0)) return "no revenue";
  // EV/S is read only where the TTM block's currency is known (its own label, else the statements') and is the price's.
  if (!currency) return "revenue ccy unstated";
  if (quoteCurrency && currency !== quoteCurrency) return `revenue in ${currency}`;
  return NOT_REPORTED;
}

/** Why the FCF yield is missing: no trailing free cash flow, no cap, or the two in different currencies. */
function fcfYieldGap(freeCashFlow: { value: number; currency: string | undefined } | null, capCurrency: string | null): string {
  if (!freeCashFlow) return "no TTM FCF";
  if (!capCurrency) return "no market cap";
  if (!freeCashFlow.currency) return "FCF ccy unstated";
  if (freeCashFlow.currency !== capCurrency) return `FCF in ${freeCashFlow.currency}`;
  return NOT_REPORTED;
}

export const RELATIVE_VALUATION_STALE_FUNDAMENTALS_NOTICE = "Fundamentals stale: retained values may be out of date";

/** A source rounds a growth rate it serves to a tenth of a percent: 0.258 for 25.83%. */
const SERVED_GROWTH_ROUNDING = 0.0006;

/**
 * Each quarter's revenue against the same quarter a year earlier, newest
 * first, as FA's quarterly income statement shows both: a period end within a
 * week of the date a year before, in the same currency. A half the statements
 * filled from results is no quarter; a half-year reporter's halves compare
 * with the halves a year before. A base at or below zero gives no rate (N/M,
 * as servedRatesNotMeaningful says).
 */
function filedRevenueGrowths(financials: Pick<TickerFinancials, "quarterlyStatements">): Array<{ value: number; quarter: string }> {
  const rows = quarterRows(financials.quarterlyStatements).filter((row) => finiteNumber(row.totalRevenue) && isCalendarDate(row.date));
  return rows.flatMap((row) => {
    const date = row.date.slice(0, 10);
    const yearBefore = `${Number(date.slice(0, 4)) - 1}${date.slice(4)}`;
    const base = rows.find((other) => other !== row && areNearbyFinancialPeriodEnds(other.date.slice(0, 10), yearBefore)
      && (other.currency ?? null) === (row.currency ?? null));
    return base && base.totalRevenue! > 0 ? [{ value: row.totalRevenue! / base.totalRevenue! - 1, quarter: date }] : [];
  }).sort((left, right) => right.quarter.localeCompare(left.quarter));
}

const isCalendarDate = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value);

/**
 * The revenue growth RV shows and the quarter it is of, read from one quarter
 * so the two never part: the latest quarter the statements compare with a
 * year earlier, else the served figure dated by the filed quarter it matches
 * (to the source's rounding), else the served figure with no quarter. CRWD on
 * 30 Nov 2026 served 25.8%, its quarter to July, beside statements through
 * October (28.3%): RV showed 25.8% "for" October.
 */
function quarterRevenueGrowth(
  financials: Pick<TickerFinancials, "quarterlyStatements"> | null | undefined,
  served: number | null | undefined,
): { value: number; quarter: string | null } | null {
  const filed = financials ? filedRevenueGrowths(financials) : [];
  const latest = latestFinancialPeriod(quarterRows(financials?.quarterlyStatements ?? []).filter((row) => finiteNumber(row.totalRevenue)), (row) => row.date.slice(0, 10));
  // The latest quarter with revenue is the one compared; an older quarter's rate never stands in for it.
  const current = latest ? filed.find((growth) => growth.quarter === latest.date.slice(0, 10)) : undefined;
  if (current) return current;
  if (!finiteNumber(served)) return null;
  const matched = filed.find((growth) => Math.abs(growth.value - served) <= SERVED_GROWTH_ROUNDING);
  return { value: served, quarter: matched?.quarter ?? null };
}

/**
 * The operating margin of the latest fiscal year, for a row whose trailing
 * twelve months are not whole (a quarter the source has not carried yet):
 * that year's operating income over its revenue, named for the year ("FY25")
 * so a cell never passes it off as trailing. Null when the latest year lacks
 * either figure; an older year is never stood in for it.
 */
function fiscalYearOperatingMargin(annualStatements: TickerFinancials["annualStatements"] | undefined) {
  const latest = latestFinancialPeriod(annualStatements, (row) => row.date);
  const margin = latest ? revenueMargin(latest.operatingIncome, latest.totalRevenue) : undefined;
  if (!latest || margin === undefined) return null;
  const year = /^FY\d{2}(\d{2})$/.exec(fiscalPeriodLabel(latest.date, "annual", fiscalYearEndMonth(annualStatements ?? [])))?.[1];
  return {
    // N/M over revenue at or below zero.
    value: margin,
    // The fiscal year's own name; the calendar year of its end where the year cannot be named.
    label: `FY${year ?? latest.date.slice(2, 4)}`,
    periodEnd: latest.date.slice(0, 10),
  };
}


/**
 * A peer's row. Last, its change and the extended print are the quote's
 * sessions as `quote` reads them (getQuoteSessionFields): after the close,
 * the close and its move, and the pre-market or after-hours print measured
 * from it. Every figure measured at the price (market cap, P/E, forward P/E
 * and through the cap the FCF yield) is at that regular session price too.
 */
export function relativeValuationValues(snapshot: TickerFinancials | null) {
  const reported = snapshot?.quote;
  // A bank's EV, and so its EV/S, reads n/m: its deposits are funding, not debt.
  const financials = snapshot ? atRegularSessionPrice({ ...snapshot, fundamentals: withFinancialEnterpriseValue(snapshot.fundamentals, snapshot.profile) }) : null;
  const quote = financials?.quote;
  const fundamentals = financials?.fundamentals;
  const quoteStale = quote?.stale === true;
  const session = getQuoteSessionFields(quoteStale ? null : quote);
  const headlineAt = quote ? quoteHeadlineTime(quote) : null;
  // An overnight price that is the session's bid and ask midpoint, nothing having traded in it.
  const extendedMark = !quoteStale && getExtendedSessionDisplay(quote)?.mark === true;
  // The cap `valuation` shows: the share count times the price where the provider's sits more than 2% from it.
  const capitalization = viewMarketCapitalization(quoteStale ? undefined : quote, fundamentals,
    quoteStale ? null : regularSessionValuationPrice(quote));
  const enterpriseValue = reportedEnterpriseValue(fundamentals);
  // A zero or non-finite enterprise value is the source's gap, and the ratio it serves beside it comes from the same observation.
  const enterpriseValueGap = fundamentals?.enterpriseValue != null && enterpriseValue == null;
  // The trailing figures' currency: the block's own label, else the statements' on a listing that trades in it, as `valuation` reads it.
  const currency = financials ? fundamentalsCurrency(financials) : undefined;
  const compatibleCurrency = !!currency && !!quote?.currency && currency === quote.currency;
  const reportedMultiples = {
    trailingPE: fundamentals?.trailingPE != null && Number.isFinite(fundamentals.trailingPE) ? fundamentals.trailingPE : null,
    forwardPE: fundamentals?.forwardPE != null && Number.isFinite(fundamentals.forwardPE) ? fundamentals.forwardPE : null,
  };
  // A multiple over a loss reads N/M even when the source served a positive one beside it.
  const { trailingPE: trailingNotMeaningful, forwardPE: forwardNotMeaningful } = notMeaningfulMultiples(fundamentals);
  // An EV at or below zero makes EV/S N/M, whatever the source divided it by, as `valuation` reads the EV.
  const evSalesNotMeaningful = enterpriseValueNotMeaningful(fundamentals);
  const notMeaningful: Partial<Record<"trailingPE" | "forwardPE" | "evSales" | "revenueGrowth" | "operatingMargin", string>> = {
    ...(trailingNotMeaningful ? { trailingPE: trailingNotMeaningful } : {}),
    ...(forwardNotMeaningful ? { forwardPE: forwardNotMeaningful } : {}),
    ...(evSalesNotMeaningful ? { evSales: evSalesNotMeaningful } : {}),
  };
  // A provider EV Gloom Cloud withdrew falls back to the market cap + total debt - cash it was checked against.
  const listing = snapshot ? listingEnterpriseValue(snapshot) : null;
  const fxRateFor = (from: string | undefined, to: string | undefined): number | null => {
    if (!from || !to) return null;
    if (from === to) return 1;
    if (listing?.kind === "value" && listing.currency === to && listing.fx?.from === from
      && finiteNumber(listing.fx.rate) && listing.fx.rate > 0) return listing.fx.rate;
    const ttm = fundamentals?.ttmConversion;
    if (ttm?.from === from && fundamentals?.marketCapCurrency === to && finiteNumber(ttm.rate) && ttm.rate > 0)
      return ttm.rate;
    return null;
  };
  const fallback = snapshot && enterpriseValueWithdrawn(fundamentals) ? computedEnterpriseValueSales(snapshot, fundamentals) : null;
  const evSalesWithdrawn = enterpriseValueWithdrawn(fundamentals) && !fallback;
  const revenueRate = !compatibleCurrency ? fxRateFor(currency, quote?.currency) : 1;
  const check = fundamentals?.enterpriseValueCheck;
  const through = fundamentals?.trailingPeriodEnd;
  const revenue = fundamentals?.revenue;
  const checkedEv = !quoteStale && !evSalesNotMeaningful && !evSalesWithdrawn && !enterpriseValueGap &&
    compatibleCurrency && check && capitalization && !capitalization.otherBasis && capitalization.currency === check.currency &&
    check.balanceSheetDate && through && finiteNumber(revenue) && revenue > 0 &&
    ["matches", "differs", "computed"].includes(check.status) && finiteNumber(check.totalDebt) && finiteNumber(check.cash)
    ? capitalization.value + check.totalDebt + (check.leases ?? 0) - check.cash + (check.minorityAndPreferred ?? 0) : null;
  const checked = checkedEv != null && checkedEv > 0 && revenue != null
    ? { evSales: checkedEv / revenue,
      note: `EV uses the market cap shown and the ${check?.balanceSheetDate} balance sheet; sales are TTM through ${through}.` }
    : null;
  const computed = checked ?? fallback;
  const evSalesTime = computed ? regularSessionValuationTime(quote) : null;
  const evSales = computed ? computed.evSales
    : enterpriseValueGap || evSalesNotMeaningful ? null
      : compatibleCurrency && reportedEnterpriseToRevenue(fundamentals) != null
        ? reportedEnterpriseToRevenue(fundamentals)!
        : enterpriseValue != null && fundamentals?.revenue != null && fundamentals.revenue > 0 && revenueRate != null
          ? enterpriseValue / (fundamentals.revenue * revenueRate) : null;
  // The served trailing free cash flow, else the one the filed quarters sum.
  const filedFreeCashFlow = financials && !finiteNumber(fundamentals?.freeCashFlow) ? filedTrailingFreeCashFlow(financials) : null;
  const freeCashFlow = finiteNumber(fundamentals?.freeCashFlow) ? { value: fundamentals.freeCashFlow, currency } : filedFreeCashFlow;
  const fcfRate = freeCashFlow && capitalization ? fxRateFor(freeCashFlow.currency, capitalization.currency) : null;
  const fcfYield = capitalization && freeCashFlow && fcfRate != null && capitalization.value > 0
    ? (freeCashFlow.value * fcfRate) / capitalization.value : null;
  // Growth off revenue at or below zero a year earlier, and a margin over revenue at or below zero, are N/M, as DES
  // and `ticker` read them (servedRatesNotMeaningful).
  const served = servedRatesNotMeaningful(fundamentals, snapshot ?? financials);
  if (served.revenueGrowth) notMeaningful.revenueGrowth = served.revenueGrowth;
  const growth = served.revenueGrowth ? null
    : quarterRevenueGrowth(snapshot ?? financials, fundamentals?.revenueGrowth ?? fundamentals?.lastQuarterGrowth);
  const revenueGrowth = growth?.value ?? null;
  const trailingRevenueNotPositive = served.operatingMargin != null;
  const trailingOperatingMargin = trailingRevenueNotPositive ? null : fundamentals?.operatingMargin ?? null;
  const fiscalYearMargin = trailingOperatingMargin == null && !trailingRevenueNotPositive ? fiscalYearOperatingMargin(financials?.annualStatements) : null;
  if (served.operatingMargin) notMeaningful.operatingMargin = served.operatingMargin;
  else if (isNotMeaningful(fiscalYearMargin?.value)) notMeaningful.operatingMargin = `${fiscalYearMargin.label} revenue is at or below zero`;
  const operatingMargin = trailingOperatingMargin ?? rateValue(fiscalYearMargin?.value);
  const trailingPE = trailingNotMeaningful ? null : comparablePriceEarnings(reportedMultiples.trailingPE);
  // A P/E on a fiscal year's EPS names the year as valuation and the overview do ("FY Mar-26").
  const trailingPEPeriod = reportedMultiples.trailingPE != null && !trailingNotMeaningful && financials
    ? trailingEpsFiscalYear(financials) ?? null : null;
  const forwardPE = forwardNotMeaningful ? null : comparablePriceEarnings(reportedMultiples.forwardPE);
  // The fiscal year the consensus is for, as `valuation` and DES name it (`FY28`): for a September filer, next year
  // is two fiscal years out.
  const forwardPEPeriod = (forwardPE != null || reportedMultiples.forwardPE != null) && !forwardNotMeaningful
    ? forwardFiscalYear(fundamentals?.forwardEpsPeriodEnd) : null;
  // Every figure a row lacks says why, so an export's blank cell is never silent: N/M multiples say so themselves.
  const gaps: Partial<Record<RelativeValuationGapKey, string>> = {};
  if (session.price == null) gaps.price = quoteStale ? QUOTE_STALE : NOT_REPORTED;
  if (session.changePercent == null) gaps.changePercent = quoteStale ? QUOTE_STALE : NOT_REPORTED;
  const withheld = withheldMarketCap(fundamentals);
  if (capitalization == null) gaps.marketCap = withheld?.gap ?? (quoteStale && !fundamentals?.marketCap ? QUOTE_STALE : NOT_REPORTED);
  if (trailingPE == null && !trailingNotMeaningful && reportedMultiples.trailingPE == null) gaps.trailingPE = NOT_REPORTED;
  if (forwardPE == null && !forwardNotMeaningful && reportedMultiples.forwardPE == null) gaps.forwardPE = NOT_REPORTED;
  if (evSales == null && !evSalesNotMeaningful) gaps.evSales = evSalesGap(fundamentals, currency, quote?.currency, evSalesWithdrawn, enterpriseValueGap);
  if (fcfYield == null) gaps.fcfYield = fcfYieldGap(freeCashFlow, capitalization?.currency ?? null);
  if (revenueGrowth == null && !notMeaningful.revenueGrowth) gaps.revenueGrowth = NOT_REPORTED;
  if (operatingMargin == null && !notMeaningful.operatingMargin) gaps.operatingMargin = NOT_REPORTED;
  return {
    ...session,
    extendedMark,
    quoteStale: quote?.stale ?? null,
    quoteAsOf: finiteNumber(headlineAt) && headlineAt > 0 ? headlineAt : null,
    extendedUpdatedAt: session.extendedSession ? extendedPrintTime(quote) : null,
    // The observation as sent, apart from the values used for comparison: a rejected stale quote, or the print the source priced.
    reportedQuote: reported ? {
      price: reported.price, changePercent: reported.changePercent, marketCap: reported.marketCap ?? null,
      currency: reported.currency, lastUpdated: reported.lastUpdated, stale: reported.stale ?? null,
      providerId: reported.providerId ?? null, dataSource: reported.dataSource ?? null,
    } : null,
    fundamentalsProvenance: fundamentals ? {
      source: fundamentals.source ?? null, retrievedAt: fundamentals.fetchedAt ?? null,
      stale: fundamentals.stale ?? null,
    } : null,
    /**
     * The period the trailing figures run through: the one Gloom Cloud dates its trailing block to when it does, else
     * the newest statement period, as `valuation` names it.
     */
    fundamentalsThrough: fundamentals && snapshot
      ? (isCalendarDate(fundamentals.trailingPeriodEnd) ? fundamentals.trailingPeriodEnd.slice(0, 10) : latestReportedPeriod(snapshot)) : null,
    /** The end of the quarter revenueGrowth compares with a year earlier; null when no filed quarter is known to be it. */
    revenueGrowthQuarter: growth?.quarter ?? null,
    /** For a half-year reporter, the halves revenueGrowth compares, "H1 2026 vs H1 2025"; null for a quarter's growth. */
    revenueGrowthHalf: growth?.quarter && snapshot
      ? halfYearGrowthPeriod(snapshot, growth.quarter) : null,
    currency: quote?.currency ?? null,
    /** The company the ticker was read as, as its quote names it. */
    name: reported?.name?.trim() || null,
    marketCap: capitalization?.value ?? null,
    marketCapCurrency: capitalization?.currency ?? null,
    marketCapProvenance: capitalization?.provenance ?? null,
    /** valuation's note when the cap is the share count times the price: the provider's figure it replaced. */
    marketCapNote: marketCapBasisNote(capitalization) ?? null,
    /** Why Gloom Cloud withheld the cap (a receipt priced as ordinary shares), as `valuation` and EQS say it; null otherwise. */
    marketCapWithheld: withheld?.note ?? null,
    trailingPE,
    /** The fiscal year the P/E's EPS is ("FY Mar-26") when it is a year's filed figure, not the trailing four quarters'; null otherwise. */
    trailingPEPeriod,
    forwardPE,
    /** The fiscal year of the consensus EPS the forward P/E is on (`FY28`); null when unknown or there is none. */
    forwardPEPeriod,
    reportedMultiples,
    /**
     * Why a figure is N/M: a P/E's earnings base is zero or a loss, EV/S's enterprise value is at or below zero,
     * revenue growth's base a year earlier or an operating margin's revenue is at or below zero.
     */
    notMeaningful,
    // Vendor ADR ratios can mix unverified valuation and reporting units too.
    evSales,
    /** Why EV/S is missing when the provider's EV was withdrawn, as `valuation` says it; null otherwise. */
    evSalesUnavailable: evSalesWithdrawn
      ? enterpriseValueReconciliationNote(fundamentals) ?? "EV unavailable." : null,
    /** Why EV/S is N/M, as `valuation` says it: "EV N/M: cash and short-term investments exceed ..."; or, for EV/S over a computed EV, what it was computed from; null otherwise. */
    evSalesNote: computed ? computed.note : evSalesNotMeaningful
      ? enterpriseValueReconciliationNote(fundamentals) ?? (financialEnterpriseValue(fundamentals) ? `EV ${financialEnterpriseValue(fundamentals)}.` : null) : null,
    evSalesBasis: computed ? "computed" as const : evSales != null ? "served" as const : null,
    evSalesThrough: evSales != null && (computed || reportedEnterpriseToRevenue(fundamentals) == null) ? through ?? null : null,
    evSalesAsOf: evSales == null ? null : computed
      ? evSalesTime ? new Date(evSalesTime.time).toISOString().slice(0, evSalesTime.dateOnly ? 10 : undefined) : null
      : fundamentals?.fetchedAt ?? null,
    fcfYield,
    /** The quarter end the filed quarters' free cash flow runs through, when the yield is theirs; null when it is the served TTM. */
    fcfYieldThrough: fcfYield != null && filedFreeCashFlow ? filedFreeCashFlow.through : null,
    revenueGrowth,
    operatingMargin,
    /** The fiscal year the operating margin is of ("FY25") when no trailing figure was served; null when it is trailing twelve months. */
    operatingMarginPeriod: operatingMargin != null ? fiscalYearMargin?.label ?? null : null,
    operatingMarginPeriodEnd: fiscalYearMargin?.periodEnd ?? null,
    /** Why each missing figure is missing, in a few words the row draws in its place. */
    gaps,
  };
}

/**
 * EV/S over the market cap + total debt - cash a withdrawn provider EV was
 * checked against (listingEnterpriseValue), with the note that says so: TTM
 * revenue in the EV's currency, or converted at the rate the check's balance
 * sheet was ("EUR at 1.133 USD"). Null when there is no such EV or no revenue
 * in a currency it can be divided in.
 */
function computedEnterpriseValueSales(snapshot: TickerFinancials, fundamentals: TickerFinancials["fundamentals"]) {
  const listing = listingEnterpriseValue(snapshot);
  if (listing.kind !== "value" || listing.basis !== "computed") return null;
  const revenue = fundamentals?.revenue;
  const currency = fundamentals?.financialCurrency;
  if (!finiteNumber(revenue) || revenue <= 0 || !currency) return null;
  const fx = listing.fx;
  const rate = currency === listing.currency ? 1 : fx && fx.from === currency && finiteNumber(fx.rate) && fx.rate > 0 ? fx.rate : null;
  if (rate == null) return null;
  const bridge = listing.bridge;
  const basis = bridge ? enterpriseValueBridgeBasis(bridge) : "market cap + total debt - cash";
  const locale = getLanguage();
  const provider = bridge?.source != null ? `; the provider's ${formatCompact(bridge.source, { locale })} ${listing.currency} failed validation against it` : "";
  const noMinority = bridge?.minority === null ? "; no minority interest is on file for that balance sheet" : "";
  return {
    evSales: listing.value / (revenue * rate),
    note: `EV ${formatCompact(listing.value, { locale })} ${listing.currency} computed from ${basis}${provider}${noMinority}.`,
  };
}

function scaled(value: number | undefined, ratio: number): number | undefined {
  return value != null && Number.isFinite(value) ? value * ratio : value;
}

/** What a quote says about its sessions; a newer quote's replaces the snapshot's whole, so a close never pairs with another day's print. */
const SESSION_FIELDS = [
  "marketState", "changeSessionDate", "regularClose", "regularCloseSessionDate", "regularChange", "regularChangePercent",
  "preMarketPrice", "preMarketChange", "preMarketChangePercent", "postMarketPrice", "postMarketChange", "postMarketChangePercent",
  "extendedSessionPrint", "overnightPrice", "overnightChange", "overnightChangePercent", "overnightPriceKind",
] as const satisfies readonly (keyof Quote)[];

/**
 * The snapshot with a newer quote laid over it, its sessions included, so
 * relativeValuationValues reads the newer quote's regular session and
 * extended print. Fundamentals stay from the snapshot. Values measured
 * against the price move by live price / snapshot price (and from there to
 * the regular session price in relativeValuationValues), but only from a
 * price they were measured at: the quote's market cap (and through it the
 * FCF yield) when the snapshot quote is not stale, and the fundamentals'
 * price-derived figures (movePriceDerivedFigures: the P/E multiples, the cap,
 * and the equity part of the enterprise value and EV/Sales) when the
 * fundamentals are not stale either. A stale snapshot quote drops its cap, so
 * the row falls back to the fundamentals' cap as it would without the live
 * quote. A quote in another currency, or a stale one, leaves the snapshot
 * alone.
 */
export function withLiveQuote(financials: TickerFinancials | null, live: Quote | null | undefined): TickerFinancials | null {
  const base = financials?.quote;
  if (!financials || !base || !live || live === base || live.stale) return financials;
  if (!live.currency || live.currency !== base.currency) return financials;
  if (!(live.price > 0) || !Number.isFinite(live.price)) return financials;
  if (live.lastUpdated < base.lastUpdated) return financials;
  const quote: Quote = {
    ...base,
    price: live.price,
    change: live.change,
    changePercent: live.changePercent,
    previousClose: live.previousClose ?? base.previousClose,
    ...Object.fromEntries(SESSION_FIELDS.map((key) => [key, live[key]])),
    lastUpdated: live.lastUpdated,
    stale: live.stale,
    ...(live.dataSource ? { dataSource: live.dataSource } : {}),
  };
  if (base.stale || !(base.price > 0)) {
    return { ...financials, quote: { ...quote, marketCap: undefined } };
  }
  const ratio = live.price / base.price;
  const fundamentals = financials.fundamentals;
  return {
    ...financials,
    quote: { ...quote, marketCap: scaled(base.marketCap, ratio) },
    fundamentals: fundamentals && fundamentals.stale !== true ? movePriceDerivedFigures(fundamentals, live.currency, ratio) : fundamentals,
  };
}
