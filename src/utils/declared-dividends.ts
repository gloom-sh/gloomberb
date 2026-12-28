import { zonedDateKey } from "./zoned-date-time";
import type { CorporateActionsData, DeclaredDividendAction, DividendNoticeSource } from "../types/financials";
import { formatDistributionAmount } from "./format";
import { normalizedHttpUrl } from "./url";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A paid row this close to a declared one is that distribution, dated a day apart. */
const SAME_DISTRIBUTION_DAYS = 3;
const DAY_MS = 86_400_000;

export function dividendNoticeSource(raw: DividendNoticeSource | undefined): DividendNoticeSource | undefined {
  const publisher = typeof raw?.publisher === "string" ? raw.publisher.trim() : "";
  const url = normalizedHttpUrl(raw?.url);
  if (!publisher || !url) return undefined;
  const scheduleUrl = normalizedHttpUrl(raw?.scheduleUrl);
  return { publisher, url, ...(scheduleUrl ? { scheduleUrl } : {}) };
}

export function declaredDividendCash(row: DeclaredDividendAction, currency?: string | null): { amount: string; estimate?: string; shortEstimate?: string } {
  const hasCash = typeof row.amount === "number" && Number.isFinite(row.amount) && row.amount > 0;
  const cash = hasCash ? (currency ? formatDistributionAmount(row.amount!, currency) : String(row.amount)) : null;
  const estimate = row.cashEstimate;
  if (!estimate) return { amount: cash ?? "" };
  // The issuer's own amount is not on record: the cash is still an estimate, and says so.
  if (estimate.declaredAmount == null) {
    return {
      amount: cash ? `est. ${cash}` : "",
      estimate: `${estimate.declaredCurrency} amount unavailable${estimate.basis ? `; ${estimate.basis}` : ""}`,
    };
  }
  const ratio = estimate.ordinarySharesPerReceipt;
  if (ratio != null && Number.isFinite(ratio) && ratio > 0 && ratio !== 1) {
    const perShare = formatDistributionAmount(estimate.declaredAmount, estimate.declaredCurrency);
    const perReceipt = formatDistributionAmount(estimate.declaredAmount * ratio, estimate.declaredCurrency);
    if (!cash) {
      return {
        amount: `${perShare} ${estimate.declaredCurrency}/sh`,
        estimate: `${perReceipt} ${estimate.declaredCurrency}/receipt; ${currency || "Cash"}/receipt withheld${estimate.basis ? `; ${estimate.basis}` : ""}`,
      };
    }
    return {
      amount: `${perShare} ${estimate.declaredCurrency}/sh`,
      estimate: `${perReceipt} ${estimate.declaredCurrency}/receipt; ${currency || "Cash"} estimated ${cash}/receipt${estimate.fixingDate ? `; FX fixing ${estimate.fixingDate}` : ""}${estimate.basis ? `; ${estimate.basis}` : ""}`,
      shortEstimate: `est. ${cash}/receipt`,
    };
  }
  const declared = `${formatDistributionAmount(estimate.declaredAmount, estimate.declaredCurrency)} ${estimate.declaredCurrency}`;
  if (!cash) {
    return {
      amount: declared,
      estimate: `${currency || "Cash"} estimate withheld${estimate.basis ? `; ${estimate.basis}` : ""}`,
    };
  }
  return {
    amount: declared,
    estimate: `${currency || "Cash"} estimated ${cash}; FX ${estimate.fixingDate ? `fixing ${estimate.fixingDate}` : "fixing unavailable"}${estimate.basis ? `; ${estimate.basis}` : ""}`,
    shortEstimate: `est. ${cash}`,
  };
}

function isoDate(value: unknown): string | undefined {
  return typeof value === "string" && ISO_DATE.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`)) ? value : undefined;
}

/**
 * The declared, unpaid distributions a corporate actions payload carries,
 * oldest first: rows the source states with a real ex-date and amount, still
 * owed today (not yet paid, or with no pay date, not yet ex), and not in the
 * paid history yet. Kept apart from `dividends`, which history, yields and
 * growth read. A server that does not send them, or a listing it has none
 * for, gives none.
 */
export function declaredDividends(
  actions: Pick<CorporateActionsData, "dividends" | "declaredDividends"> | null | undefined,
  now = new Date(),
): DeclaredDividendAction[] {
  if (!Array.isArray(actions?.declaredDividends)) return [];
  const today = now.toISOString().slice(0, 10);
  const paid = (actions.dividends ?? []).map((payment) => Date.parse(`${payment.exDate}T00:00:00Z`));
  return actions.declaredDividends.flatMap((row): DeclaredDividendAction[] => {
    const exDate = isoDate(row?.exDate);
    const hasCash = typeof row?.amount === "number" && Number.isFinite(row.amount) && row.amount > 0;
    const hasDeclaredEstimate =
      row?.amount === undefined
      && typeof row.cashEstimate?.declaredCurrency === "string"
      && row.cashEstimate.declaredCurrency.trim().length > 0
      && typeof row.cashEstimate.declaredAmount === "number"
      && Number.isFinite(row.cashEstimate.declaredAmount)
      && row.cashEstimate.declaredAmount > 0;
    if (!exDate || (!hasCash && !hasDeclaredEstimate)) return [];
    const payDate = isoDate(row.payDate);
    const declarationDate = isoDate(row.declarationDate);
    const recordDate = isoDate(row.recordDate);
    if ((payDate ?? exDate) < today) return [];
    const at = Date.parse(`${exDate}T00:00:00Z`);
    if (paid.some((time) => Math.abs(time - at) <= SAME_DISTRIBUTION_DAYS * DAY_MS)) return [];
    const source = dividendNoticeSource(row.source);
    return [{ exDate, ...(hasCash ? { amount: row.amount } : {}), ...declarationDate ? { declarationDate } : {},
      ...recordDate ? { recordDate } : {}, ...payDate ? { payDate } : {}, ...row.special === true ? { special: true as const } : {},
      ...row.cashEstimate ? { cashEstimate: row.cashEstimate } : {}, ...source ? { source } : {} }];
  }).sort((left, right) => left.exDate.localeCompare(right.exDate));
}

/** An omitted or stale declaration list cannot establish that an upcoming distribution is only a forecast. */
export function readDividendDeclarations(actions: CorporateActionsData | null | undefined, now?: Date): DeclaredDividendAction[] | undefined {
  return actions?.stale !== true && Array.isArray(actions?.declaredDividends) ? declaredDividends(actions, now) : undefined;
}

export const SCHEDULED_DIVIDEND = "Scheduled by fund sponsor";

/** Dates alone never enter the cash history or the forward-rate basis. */
export function scheduledDividend(actions: CorporateActionsData | null | undefined, today = zonedDateKey(Date.now(), "America/New_York")) {
  if (!Array.isArray(actions?.scheduledDividends)) return undefined;
  return actions.scheduledDividends.find((row) => row?.kind === "scheduled"
    && isoDate(row.exDate) && isoDate(row.recordDate) && isoDate(row.payDate)
    && row.exDate >= today && row.recordDate >= row.exDate && row.payDate >= row.recordDate
    && !actions.dividends.some((paid) => paid.exDate === row.exDate)
    && !actions.declaredDividends?.some((declared) => declared.exDate >= today && declared.exDate <= row.exDate));
}
