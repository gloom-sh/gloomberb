import { expect, test } from "bun:test";
import { createTestDataProvider, createTestQuote } from "../../../test-support/data-provider";
import type { HeadlessPaneContext } from "../../../types/headless";
import { riskFactorsLock } from "../risk-factors/lock-note";
import { knownLockOffer, lockOffer, lockWallCopy, proLockNote } from "./pro-lock-note";

/** The forms each company files with the SEC; a company absent from it files none. */
const FILED: Record<string, string[]> = { AAPL: ["10-K"], ASML: ["20-F"] };

/** A service where RISK has read Apple's 10-Ks alone, and a market that knows each listing's company. */
function riskLockFixture() {
  const asked: string[] = [];
  const lock = riskFactorsLock(async (_wall, symbol) => {
    asked.push(`summary ${symbol}`);
    return symbol === "AAPL" ? { kind: "counts", items: [{ label: "risk_count", value: 34 }] } : null;
  });
  const context = {
    signal: new AbortController().signal,
    marketData: createTestDataProvider({ getQuote: async (symbol) => createTestQuote({ symbol, name: `${symbol} Holdings` }) }),
    apiClient: {
      getCloudSecFilings: async ({ ticker, forms }: { ticker: string; forms: string[] }) => {
        asked.push(`${forms[0]} ${ticker}`);
        return { filings: (FILED[ticker] ?? []).filter((form) => forms.includes(form)).map((form) => ({ form })) };
      },
    },
  } as unknown as HeadlessPaneContext;
  return { lock, context, asked };
}

// Signed out the wall is the sign-in wall; signed in on the free plan it is the upgrade wall.
const GATES = ["sign-in", "pro"] as const;

test("a Pro wall names the free route its fn note names, and gives way where no plan reads anything", async () => {
  const { lock, context, asked } = riskLockFixture();
  const wall = async (symbol: string, gate: (typeof GATES)[number]) => lockWallCopy(lock, await lockOffer(lock, symbol, context), symbol, gate);
  const note = (symbol: string, gate: (typeof GATES)[number]) => proLockNote({ gate, symbol, context }, lock);

  // Nothing is known until the routes are asked, and a wall waits for them.
  expect(knownLockOffer(lock, "AAPL")).toBeNull();
  for (const gate of GATES) {
    // A company whose 10-Ks RISK has read: both walls keep their ask and name the free page in one line.
    expect(await wall("AAPL", gate)).toEqual({ free: "Free: gloom.sh/stocks/aapl/risk-factors has each 10-K's risk factors." });
    expect(await note("AAPL", gate)).toContain("Free, with no sign-in: gloom.sh/stocks/aapl/risk-factors has AAPL's risk factors");
    expect(await note("AAPL", gate)).toContain("To read it in RISK, ");

    // A listing whose company files no 10-K or 20-F: no route and nothing to sign up for or buy, on either plan.
    const none = "ALL:ASX's company files no 10-K or 20-F with the SEC, so RISK has no risk factors for it.";
    expect(await wall("ALL:ASX", gate)).toEqual({ none });
    expect(await note("ALL:ASX", gate)).toContain(none);
    expect(await note("ALL:ASX", gate)).not.toMatch(/To read it in RISK|upgrade|sign up|Free, with no sign-in/);

    // A foreign issuer with no page yet has its 20-Fs, the second route down.
    expect(await wall("ASML", gate)).toEqual({ free: "Free: SEC lists the 20-Fs, whose Item 3.D holds the risk factors." });
    expect(await note("ASML", gate)).toContain("gloom filings ASML --form 20-F");
  }
  // The wall and the note asked each route once between them, and a wall drawn again knows without asking.
  expect(asked.filter((read) => read === "summary AAPL")).toHaveLength(1);
  expect(asked.filter((read) => read === "10-K ALL")).toHaveLength(1);
  expect(knownLockOffer(lock, "ALL:ASX")).toEqual({ free: null, uncovered: true });
});

test("a route that could not be read leaves the wall as it was, and a free account's wall says its route needs no sign-in", async () => {
  // Offline, the summary reads as none and the listing's quote fails: the company is not known to file
  // nothing, so the wall keeps its ask and names no route.
  const failing = riskFactorsLock(async () => null);
  const offline = {
    signal: new AbortController().signal,
    marketData: createTestDataProvider(),
    apiClient: { getCloudSecFilings: async () => { throw new Error("offline"); } },
  } as unknown as HeadlessPaneContext;
  for (const symbol of ["ALL:ASX", "AAPL"]) {
    const unread = await lockOffer(failing, symbol, offline);
    expect(unread, symbol).toEqual({ free: null, uncovered: false });
    expect(lockWallCopy(failing, unread, symbol, "sign-in")).toEqual({});
    // The failure is not kept: the next wall asks again.
    expect(knownLockOffer(failing, symbol)).toBeNull();
  }

  // Without a ticker the first route is named unasked, and a sign-in wall's account is free too.
  const signIn = { needs: "sign-in" as const, free: [{ text: () => "", wall: () => "ERN lists the next report date" }] };
  const offer = await lockOffer(signIn, null);
  expect(lockWallCopy(signIn, offer, null, "sign-in")).toEqual({ free: "No sign-in needed: ERN lists the next report date." });
  expect(lockWallCopy(signIn, offer, null, "pro")).toEqual({ free: "Free: ERN lists the next report date." });
});
