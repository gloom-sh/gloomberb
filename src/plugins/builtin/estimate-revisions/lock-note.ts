import type { PaneLock } from "../../../types/plugin";
import { fetchCompanyData } from "../company-kpis/client";
import { filesForm } from "../shared/free-routes";
import { readHeadlessIssuerListing } from "../shared/headless-market-data";
import { proLockNote, type FreeRoute, type ProLock } from "../shared/pro-lock-note";

/** GUIDE's free preview, where it holds guidance for the company: Apple issues none, so GUIDE has no AAPL rows. */
const GUIDE_ROUTE: FreeRoute = {
  text: (ticker, company) => `gloom fn GUIDE ${ticker} lists ${company}'s latest guidance ranges, with the date each was issued.`,
  wall: () => "GUIDE lists the latest guidance ranges",
  answers: async (symbol, context) => {
    // A listing abroad whose quote could not be read fails the check: asked without its company, GUIDE could answer "none" for one it covers.
    const data = await fetchCompanyData("guidance", symbol, {}, context.apiClient, await readHeadlessIssuerListing(context, symbol), context.signal);
    return "guidance" in data && data.guidance.length + data.history.length > 0;
  },
};

/** The company's 8-Ks, where results and any guidance it gives are filed, for a company that files them. */
const EIGHT_K_ROUTE: FreeRoute = {
  text: (ticker, company) => `gloom filings ${ticker} --form 8-K lists ${company}'s 8-Ks, where it files its results and any guidance, each with its items and a link to the filing.`,
  wall: () => "SEC lists the 8-Ks, where results and any guidance are filed",
  answers: (symbol, context) => filesForm(symbol, "8-K", context),
};

const EARNINGS_ROUTE: FreeRoute = {
  text: (ticker, company) => `gloom earnings ${ticker} lists ${company}'s next report date with its consensus EPS estimate.`,
  wall: () => "ERN lists the next report date with its consensus EPS",
  answers: async (symbol, context) => (await context.marketData.getEarningsCalendar?.([symbol]) ?? []).length > 0,
};

/**
 * EM, EEO and GUID read one Gloom Cloud route that asks for a signed-in account
 * with a verified email, and no plan. The report names the function it was run
 * for. GUIDE lists a company's latest guidance ranges, as a free preview, and
 * its 8-Ks hold what GUIDE does not cover; `earnings` lists the next report
 * date with its consensus EPS estimate, as ERN does in the app.
 */
const GUIDANCE_LOCK: ProLock = {
  token: "GUID",
  needs: "sign-in",
  does: "it reads the EPS guidance a company issued, cited from its filings and calls, against consensus",
  shows: "it",
  free: [GUIDE_ROUTE, EIGHT_K_ROUTE],
};

const ESTIMATES_LOCK: ProLock = {
  token: "EM",
  needs: "sign-in",
  does: "it reads consensus EPS estimates by fiscal period, how they were revised, the surprises against reported EPS and the guidance",
  shows: "it",
  free: [EARNINGS_ROUTE],
};

/** The lock of the view asked for: the guidance tab's, or the estimates'. */
export function estimateRevisionsLock(guidance: boolean): ProLock {
  return guidance ? GUIDANCE_LOCK : ESTIMATES_LOCK;
}

export function estimateRevisionsLockNote(lock: PaneLock): Promise<string> {
  return proLockNote(lock, estimateRevisionsLock(lock.token === "GUID"));
}
