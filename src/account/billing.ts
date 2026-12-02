import { formatShortDate } from "../utils/datetime-format";
import type { CloudPricing, PaidCloudPlan } from "../api-client";
import { t, tf } from "../i18n";

const DEFAULT_TRIAL_DAYS = 7;

/** Whole dollars when exact, else cents: $70, $56.50. */
export function formatUsdCents(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

export type CloudBillingInterval = "month" | "year";

/** The two prices of a plan, in cents; null when `/pricing` did not give them. */
function planPrices(pricing: CloudPricing | null | undefined, plan: PaidCloudPlan) {
  if (!pricing) return null;
  return plan === "plus" ? pricing.plus ?? null : pricing;
}

/**
 * A plan's price for one billing interval, suffixed with the period; Pro's
 * when no plan is named. Falls back to the current price when `/pricing` is
 * unreachable so the table never renders a blank cell.
 */
export function formatCloudPrice(
  pricing: CloudPricing | null | undefined,
  interval: CloudBillingInterval = "month",
  plan: PaidCloudPlan = "pro",
): string {
  const yearly = interval === "year";
  const prices = planPrices(pricing, plan);
  if (!prices) {
    if (plan === "plus") return yearly ? t("$249/yr") : t("$29/mo");
    return yearly ? t("$630/yr") : t("$70/mo");
  }
  const amount = formatUsdCents((yearly ? prices.yearly : prices.monthly).amount);
  return yearly ? tf("{amount}/yr", { amount }) : tf("{amount}/mo", { amount });
}

export function formatCloudMonthlyPrice(pricing: CloudPricing | null | undefined): string {
  return formatCloudPrice(pricing, "month");
}

/**
 * Whole months of the monthly price the yearly price leaves unpaid, e.g. 3;
 * Pro's when no plan is named. Rounded down, so the sheet never promises a
 * month the price does not quite give.
 */
export function monthsFreeYearly(pricing: CloudPricing | null | undefined, plan: PaidCloudPlan = "pro"): number {
  const prices = planPrices(pricing, plan);
  if (!prices || prices.monthly.amount <= 0) return 0;
  const saved = (prices.monthly.amount * 12 - prices.yearly.amount) / prices.monthly.amount;
  return saved > 0 ? Math.floor(saved + 1e-9) : 0;
}

/** Short calendar date for the trial countdown, e.g. "11 Aug". */
export function formatTrialEnd(endsAt: Date | null | undefined): string | null {
  if (!endsAt || Number.isNaN(endsAt.getTime())) return null;
  return formatShortDate(endsAt, { year: false });
}

/**
 * Pro-column note for the plan comparison, e.g. "7-day free trial". The trial
 * is part of the Pro subscription (card required, cancel before it converts),
 * so it is never advertised as something the free plan includes.
 */
export function formatTrialOffer(pricing: CloudPricing | null | undefined): string {
  return tf("{days}-day free trial", { days: trialDaysOf(pricing) });
}

/** The trial length `/pricing` gives, or today's length when it is unreachable. */
export function trialDaysOf(pricing: CloudPricing | null | undefined): number {
  return pricing?.trialDays ?? DEFAULT_TRIAL_DAYS;
}
