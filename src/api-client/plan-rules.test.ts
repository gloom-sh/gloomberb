import { describe, expect, test } from "bun:test";
import { FUNCTION_HELP, freshnessByPlan } from "../cli/pane-functions/function-help";
import { freeQuoteDelayMinutes, freeQuotesDelayMinutes, resolvePlanAccess, type PlanAccessUser } from "./plan-rules";

const NOW = Date.parse("2026-08-04T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function user(overrides: Partial<PlanAccessUser> = {}): PlanAccessUser {
  return { emailVerified: true, plan: "free", ...overrides };
}

describe("plan access", () => {
  test("rounds trial days up so the final hours still read as a day left", () => {
    const cases: Array<[number, number]> = [
      [7 * DAY, 7],
      [6 * DAY + HOUR, 7],
      [DAY, 1],
      [HOUR, 1],
      [60_000, 1],
    ];
    for (const [remaining, expected] of cases) {
      const access = resolvePlanAccess(
        user({ trialEndsAt: new Date(NOW + remaining).toISOString(), effectivePlan: "pro" }),
        NOW,
      );
      expect(access.isTrialActive).toBe(true);
      expect(access.hasProAccess).toBe(true);
      expect(access.trialDaysLeft).toBe(expected);
    }
  });

  test("drops Pro access the moment the trial clock runs out, even on a stale effectivePlan", () => {
    const lapsed = resolvePlanAccess(
      user({ trialEndsAt: new Date(NOW - 1).toISOString(), effectivePlan: "pro" }),
      NOW,
    );
    expect(lapsed).toMatchObject({ hasProAccess: false, isTrialActive: false, trialDaysLeft: 0 });
  });

  test("treats plan pro with a live trialEndsAt as a card-backed trial, not a paying pro", () => {
    // The server only sends trialEndsAt while the subscription is actually
    // trialing, so plan "pro" + trialEndsAt = Stripe trial in progress.
    const trialing = resolvePlanAccess(
      user({ plan: "pro", effectivePlan: "pro", trialEndsAt: new Date(NOW + DAY).toISOString() }),
      NOW,
    );
    expect(trialing).toMatchObject({
      hasProAccess: true,
      isPayingPro: false,
      isTrialActive: true,
      trialDaysLeft: 1,
    });
  });

  test("treats plan pro without trialEndsAt as a paying pro", () => {
    const paid = resolvePlanAccess(user({ plan: "pro", effectivePlan: "pro" }), NOW);
    expect(paid).toMatchObject({ hasProAccess: true, isPayingPro: true, isTrialActive: false });
  });

  test("requires a verified email and falls back to the legacy plan field", () => {
    expect(resolvePlanAccess(
      user({ emailVerified: false, effectivePlan: "pro", trialEndsAt: new Date(NOW + DAY).toISOString() }),
      NOW,
    ).hasProAccess).toBe(false);
    // Sessions from a server without effectivePlan still resolve.
    expect(resolvePlanAccess({ emailVerified: true, plan: "pro" }, NOW).hasProAccess).toBe(true);
    expect(resolvePlanAccess(null, NOW)).toMatchObject({ signedIn: false, hasProAccess: false });
  });

  test("gives Plus the data in real time and none of the research, whatever effectivePlan says", () => {
    // To apps from before Plus the server calls a Plus account "pro", so its prices show live there.
    const plus = { plan: "plus", tier: "plus", effectivePlan: "pro" } as const;
    expect(resolvePlanAccess(user(plus), NOW)).toMatchObject({
      tier: "plus", hasLiveAccess: true, hasProAccess: false, isPayingPlus: true, isPayingPro: false, isTrialActive: false,
    });
    expect(resolvePlanAccess(user({ ...plus, trialEndsAt: new Date(NOW + DAY).toISOString() }), NOW)).toMatchObject({
      tier: "plus", hasLiveAccess: true, hasProAccess: false, isPayingPlus: false, isTrialActive: true, trialDaysLeft: 1,
    });
    // A session captured before the Plus trial lapsed claims nothing.
    expect(resolvePlanAccess(user({ ...plus, trialEndsAt: new Date(NOW - 1).toISOString() }), NOW)).toMatchObject({
      tier: "free", hasLiveAccess: false, hasProAccess: false,
    });
    // A saved copy of the account that kept `plan` and no `tier` is still Plus, never Pro.
    expect(resolvePlanAccess(user({ plan: "plus", effectivePlan: "pro" }), NOW)).toMatchObject({ tier: "plus", hasProAccess: false });
    expect(resolvePlanAccess(user({ ...plus, emailVerified: false }), NOW)).toMatchObject({ tier: "free", hasLiveAccess: false });
    // Free and Pro read as they did before Plus.
    expect(resolvePlanAccess(user(), NOW)).toMatchObject({ tier: "free", hasLiveAccess: false, isPayingPlus: false });
    expect(resolvePlanAccess(user({ plan: "pro", effectivePlan: "pro", tier: "pro" }), NOW)).toMatchObject({
      tier: "pro", hasLiveAccess: true, hasProAccess: true, isPayingPro: true, isPayingPlus: false,
    });
  });
});

describe("the delay a price is shown with", () => {
  const delayed = { dataSource: "delayed" as const };
  const live = { dataSource: "live" as const };
  const accounts = {
    "signed out": resolvePlanAccess(null, NOW),
    free: resolvePlanAccess(user(), NOW),
    unverified: resolvePlanAccess(user({ emailVerified: false, plan: "pro" }), NOW),
    "lapsed trial": resolvePlanAccess(user({ trialEndsAt: new Date(NOW - 1).toISOString(), effectivePlan: "pro" }), NOW),
    trial: resolvePlanAccess(user({ trialEndsAt: new Date(NOW + DAY).toISOString(), effectivePlan: "pro" }), NOW),
    Pro: resolvePlanAccess(user({ plan: "pro", effectivePlan: "pro" }), NOW),
    Plus: resolvePlanAccess(user({ plan: "plus", tier: "plus", effectivePlan: "pro" }), NOW),
  };

  test("is the free tier's on every price that is not live, signed out included; Plus, Pro and a trial see none", () => {
    for (const name of ["signed out", "free", "unverified", "lapsed trial"] as const) {
      expect(freeQuoteDelayMinutes(accounts[name], delayed)).toBe(15);
      // A quote that does not say how it was delivered is not claimed live.
      expect(freeQuoteDelayMinutes(accounts[name], {})).toBe(15);
    }
    for (const name of ["trial", "Pro", "Plus"] as const) {
      expect(freeQuoteDelayMinutes(accounts[name], delayed)).toBeNull();
      expect(freeQuotesDelayMinutes(accounts[name], [delayed])).toBeNull();
    }
  });

  test("is none on a live price, on a line that no longer trades or a fund's NAV, and without a price", () => {
    const free = accounts.free;
    expect(freeQuoteDelayMinutes(free, live)).toBeNull();
    expect(freeQuoteDelayMinutes(free, { ...delayed, delisting: { status: "delisted", lastTradeDate: "2026-07-31", historyStart: "2001-01-02" } })).toBeNull();
    expect(freeQuoteDelayMinutes(free, { ...delayed, priceObservation: "nav" })).toBeNull();
    expect(freeQuoteDelayMinutes(free, null)).toBeNull();
    // A board of coins is live; one late price among them makes it late.
    expect(freeQuotesDelayMinutes(free, [live, null, live])).toBeNull();
    expect(freeQuotesDelayMinutes(free, [live, delayed])).toBe(15);
  });

  test("is the quote's own feed delay when it states one, as its footer says it; whose prices are late is unchanged", () => {
    const cloud = (exchange: string) => ({ dataSource: "delayed" as const, providerId: "gloomberb-cloud", listingExchangeName: exchange });
    // D05:SGX's footer said "20 min delayed" while its mark said 15m.
    for (const name of ["signed out", "free", "lapsed trial"] as const) {
      expect(freeQuoteDelayMinutes(accounts[name], cloud("SGX"))).toBe(20);
      expect(freeQuoteDelayMinutes(accounts[name], cloud("NASDAQ"))).toBe(15);
    }
    for (const name of ["trial", "Pro"] as const) expect(freeQuoteDelayMinutes(accounts[name], cloud("SGX"))).toBeNull();
    // A polled perpetual quote has no fixed delay; another source's ordinary quote can fall back to the free-tier lag.
    expect(freeQuoteDelayMinutes(accounts.free, { dataSource: "delayed", providerId: "other", listingExchangeName: "SGX" })).toBe(15);
    expect(freeQuoteDelayMinutes(accounts.free, { ...cloud("BINANCE"), instrumentType: "PERP" })).toBeNull();
    expect(freeQuotesDelayMinutes(accounts.free, [{ ...cloud("BINANCE"), instrumentType: "PERP" }, cloud("NASDAQ")])).toBe(15);
    expect(freeQuoteDelayMinutes(accounts.free, { ...cloud("SGX"), dataSource: "live" })).toBeNull();
    // A board's clock says the longest any of its prices is late.
    expect(freeQuotesDelayMinutes(accounts.free, [cloud("NASDAQ"), cloud("ASX"), live])).toBe(20);
  });
});

// The server's rule: Plus reads US and Hong Kong prices, US options, US scanners, news and deals live,
// and currencies, CME futures and the research functions as Free does.
test("a function's help card puts Plus beside the plan whose data it reads", () => {
  const besidePlus = (code: string) => freshnessByPlan(FUNCTION_HELP[code]!.data!).find((row) => row.plans.includes("plus"))!.plans;
  for (const code of ["DES", "GP", "PF", "ALRT", "G", "WEI", "OMON", "OPX", "OVDV", "HIVG", "ERN", "TAS", "MOST", "THEM", "HILO", "SCAN", "N", "MA"]) {
    expect({ code, plans: besidePlus(code) }).toEqual({ code, plans: ["plus", "pro"] });
  }
  for (const code of ["FXC", "FUT", "CTM", "FLOW", "CALLS", "RISK", "KPIS", "SPLC"]) {
    expect({ code, plans: besidePlus(code) }).toEqual({ code, plans: ["free", "plus"] });
  }
  expect(freshnessByPlan(FUNCTION_HELP.COT!.data!)).toHaveLength(1);
});
