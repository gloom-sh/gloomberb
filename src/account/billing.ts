import { formatShortDate } from "../utils/datetime-format";
import type { CloudAccountPlan, CloudPricing, PaidCloudPlan } from "../api-client";
import { tf } from "../i18n";

const DEFAULT_TRIAL_DAYS = 7;

/** Whole dollars when exact, else cents: $99, $56.50. */
export function formatUsdCents(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

export type CloudBillingInterval = "month" | "year";

/**
 * What a new subscriber pays, in cents, for while `/pricing` has not answered
 * (still loading, or unreachable), so the table never renders a blank cell.
 * `/pricing` takes its place as soon as it answers.
 */
const LIST_PRICES: Record<PaidCloudPlan, { monthly: { amount: number }; yearly: { amount: number } }> = {
  plus: { monthly: { amount: 2_900 }, yearly: { amount: 24_900 } },
  pro: { monthly: { amount: 9_900 }, yearly: { amount: 89_900 } },
};

/** The two prices of a plan, in cents; null when `/pricing` did not give them. */
function planPrices(pricing: CloudPricing | null | undefined, plan: PaidCloudPlan) {
  if (!pricing) return null;
  return plan === "plus" ? pricing.plus ?? null : pricing;
}

/** An amount in cents with its period: "$99/mo", "$899/yr". */
function formatPeriodPrice(cents: number, interval: CloudBillingInterval, long = false): string {
  const amount = formatUsdCents(cents);
  if (long) return interval === "year" ? tf("{amount}/year", { amount }) : tf("{amount}/month", { amount });
  return interval === "year" ? tf("{amount}/yr", { amount }) : tf("{amount}/mo", { amount });
}

/**
 * A plan's price for one billing interval as `/pricing` lists it for a new
 * subscriber, suffixed with the period; Pro's when no plan is named.
 */
export function formatCloudPrice(
  pricing: CloudPricing | null | undefined,
  interval: CloudBillingInterval = "month",
  plan: PaidCloudPlan = "pro",
  period: "short" | "long" = "short",
): string {
  const prices = planPrices(pricing, plan) ?? LIST_PRICES[plan];
  return formatPeriodPrice((interval === "year" ? prices.yearly : prices.monthly).amount, interval, period === "long");
}

/**
 * What the account's own subscription to `plan` bills, with its period, as
 * `/account/cloud` reports it: a subscriber keeps the price they signed up at
 * when the list price moves. Null when the account has no subscription to
 * that plan or the server does not report its price; show the list price
 * then. A server from before Plus names no plan, and its only plan was Pro.
 */
export function formatSubscriptionPrice(
  subscription: CloudAccountPlan["subscription"] | null | undefined,
  plan: PaidCloudPlan,
): string | null {
  if (!subscription || (subscription.plan ?? "pro") !== plan) return null;
  const { amountUsd, billingInterval } = subscription;
  if (typeof amountUsd !== "number" || !Number.isFinite(amountUsd) || amountUsd <= 0) return null;
  if (billingInterval !== "month" && billingInterval !== "year") return null;
  return formatPeriodPrice(Math.round(amountUsd * 100), billingInterval);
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
