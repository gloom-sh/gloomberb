/** What a plan is billed in: dollars, or another currency it has a price of its own in. */
export type CloudCurrency = "usd" | "eur" | "gbp" | "hkd" | "sgd" | "cad" | "cny";

interface CloudPricingTier {
  /** Charged amount, in integer cents. */
  amount: number;
}

/** `/account/cloud`, reduced to the plan fields the apps read. */
export interface CloudAccountPlan {
  /** The account's own Cloud subscription; Pro through a team is never here. */
  subscription?: {
    status: string | null;
    /** The plan the subscription is on. Older servers leave it out. */
    plan?: "free" | "plus" | "pro";
    /** Paid or trialing now. */
    active?: boolean;
    /** The interval it bills on; null without a subscription. */
    billingInterval?: "month" | "year" | null;
    /** What the subscription's own price bills each interval, in dollars before any discount; null without a subscription, or one billed in another currency. */
    amountUsd?: number | null;
    /** The same in `currency`. Older servers leave both out. */
    amount?: number | null;
    currency?: CloudCurrency;
    /** ISO end of the period paid for: the renewal, or the end once cancelled. */
    currentPeriodEnd?: string | null;
    /** A cancel is scheduled for the period end. */
    cancelAtPeriodEnd?: boolean;
  };
  effectivePlan?: "free" | "pro";
  /** The plan in force right now. Older servers leave it out. */
  tier?: "free" | "plus" | "pro";
  /** Whether a checkout started now comes with the free trial attached. */
  trialAvailable?: boolean;
  /** Plus and Pro in the currency this account pays in; null or left out for dollars, which `/pricing` has. */
  localPrices?: Pick<CloudPricing, "currency" | "monthly" | "yearly" | "plus"> | null;
  /** The last charge failed; checkout opens the unpaid invoice instead. */
  paymentFailed?: boolean;
  /** The team whose plan gives this account Pro, when its own plan does not. */
  proTeam?: { id: string; name: string } | null;
  /**
   * ISO time the account first paid for Pro, while its own subscription is paid; null on a trial,
   * through a team, or when unknown.
   */
  firstChargeAt?: string | null;
}

/** The one save offer the cancel flow can make, as the server decides it. */
export type CloudRetentionOffer = "trial_extension" | "discount";

/** The subscriber's price when it is below what a new subscriber pays, in integer cents. */
export interface CloudKeptPrice {
  amount: number;
  listAmount: number;
  interval: "month" | "year";
  /** What the subscription bills in; dollars when left out. */
  currency?: CloudCurrency;
}

/** What the cancel flow offers this subscription, read as it opens. */
export interface CloudRetentionOfferAnswer {
  offer: CloudRetentionOffer | null;
  extendedTrialEndsAt: string | null;
  keptPrice: CloudKeptPrice | null;
  /** Plus at this price instead of leaving, for a Pro subscription. Older servers leave it out. */
  plusOffer?: { amount: number; interval: "month" | "year"; currency?: CloudCurrency } | null;
}

/** Moving a monthly Pro subscription to yearly billing, in integer cents. */
export interface CloudYearlyOffer {
  currency: CloudCurrency;
  monthlyAmount: number;
  yearlyAmount: number;
  /** Twelve monthly payments, and what the yearly price saves on them. */
  twelveMonthlyAmount: number;
  savingsAmount: number;
}

/** Whether this account can switch to yearly billing now. */
export type CloudYearlyPlanStatus =
  | { state: "unavailable" }
  | { state: "available"; offer: CloudYearlyOffer }
  /** A switch waiting for its payment; `invoiceUrl` is Stripe's hosted invoice. */
  | { state: "pending"; invoiceUrl: string | null; expiresAt: string | null };

/** The exact charge of a switch made now, from the billing provider's own preview. */
export interface CloudYearlyReview {
  /** Confirms this review, and only this one, for a few minutes. */
  token: string;
  expiresAt: string;
  /** Charged today, after any account credit. */
  amountDue: number;
  /** The yearly price from today to the first yearly billing date. */
  yearlyAmount: number;
  /** Credit for the unused part of the month already paid. */
  credit: number;
  tax: number;
  /** Account credit the charge uses up. */
  balanceApplied: number;
  renewalAmount: number;
  renewsAt: string;
  renewalTaxed: boolean;
  offer: CloudYearlyOffer;
}

/** What a confirmed switch came to. Only `switched` is a completed, paid switch. */
export type CloudYearlyResult =
  | { state: "switched"; currency: CloudCurrency; amountPaid: number | null; renewalAmount: number; renewsAt: string | null }
  | { state: "payment_required"; invoiceUrl: string | null; expiresAt: string | null }
  | { state: "processing" };

/** Public `/pricing` payload; no session required. */
export interface CloudPricing {
  /** Dollars from `/pricing`; an account's own prices may be in another currency (`accountPricing`). */
  currency: CloudCurrency;
  trialDays: number;
  /** Pro. */
  monthly: CloudPricingTier;
  yearly: CloudPricingTier;
  /** Plus, from servers that sell it. */
  plus?: { monthly: CloudPricingTier; yearly: CloudPricingTier };
  /** Whether a trial's checkout can be opened before there is an account. Older servers leave it out. */
  guestCheckout?: boolean;
}

/** A plan an account can pay for. */
export type PaidCloudPlan = "plus" | "pro";

/** Why someone cancelled, as gloom.sh's cancel window and the cancel endpoint name it. */
export type CloudCancelReason = "bugs" | "missing_feature" | "too_expensive" | "not_using" | "temporary" | "other";

/** What a cancel may carry besides the cancel itself; both are optional. */
export interface CloudCancelFeedback {
  reason?: CloudCancelReason;
  /** A short note in the person's words, at most `CLOUD_CANCEL_COMMENT_MAX` characters. */
  comment?: string;
}
