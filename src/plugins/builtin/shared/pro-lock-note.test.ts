import { expect, test } from "bun:test";
import { ApiRequestError } from "../../../api-client/errors";
import { createTestDataProvider, createTestQuote } from "../../../test-support/data-provider";
import type { HeadlessPaneContext } from "../../../types/headless";
import { riskFactorsLock } from "../filings/risk-factors/lock-note";
import { filesForm } from "./free-routes";
import { knownLockOffer, lockOffer, lockWallCopy, proLockNote, type ProLock } from "./pro-lock-note";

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

    // A listing whose company files no 10-K or 20-F: leads with the coverage fact, with nothing to sign up for or buy.
    const none = "ALL:ASX's company files no 10-K or 20-F with the SEC, so RISK has no risk factors for it.";
    expect(await wall("ALL:ASX", gate)).toEqual({ none });
    expect(await note("ALL:ASX", gate)).toStartWith(none);
    expect(await note("ALL:ASX", gate)).not.toMatch(/To read it in RISK|upgrade|sign up|Free, with no sign-in|Signed out it shows none/);

    // A foreign issuer with no page yet has its 20-Fs, the second route down.
    expect(await wall("ASML", gate)).toEqual({ free: "Free: SEC lists the 20-Fs, whose Item 3.D holds the risk factors." });
    expect(await note("ASML", gate)).toContain("gloom filings ASML --form 20-F");
  }
  // The wall and the note asked each route once between them, and a wall drawn again knows without asking.
  expect(asked.filter((read) => read === "summary AAPL")).toHaveLength(1);
  expect(asked.filter((read) => read === "10-K ALL")).toHaveLength(1);
  expect(knownLockOffer(lock, "ALL:ASX")).toEqual({ free: null, uncovered: true });
});

test("a read that failed is unknown, never an answer that nothing is there, and a free account's wall says its route needs no sign-in", async () => {
  // A service with no summary answers null; one that cannot be reached rejects. The listing's quote names its
  // company for the SEC's list.
  const down = { summary: true, market: true };
  const asked = { summary: 0, quotes: 0, filings: [] as string[] };
  const lock = riskFactorsLock(async () => {
    asked.summary += 1;
    if (down.summary) throw new Error("offline");
    return null;
  });
  const context = {
    signal: new AbortController().signal,
    marketData: createTestDataProvider({
      getQuote: async (symbol) => {
        asked.quotes += 1;
        if (down.market) throw new Error("offline");
        return createTestQuote({ symbol, name: `${symbol} Holdings` });
      },
    }),
    apiClient: {
      getCloudSecFilings: async ({ ticker, name, forms }: { ticker: string; name?: string; forms: string[] }) => {
        asked.filings.push(`${forms[0]} ${ticker} ${name ?? "unnamed"}`);
        if (down.market) throw new Error("offline");
        return { filings: [] };
      },
    },
  } as unknown as HeadlessPaneContext;

  // Nothing can be read: the wall keeps its ask and names no route, and the note still says how to unlock.
  for (const symbol of ["ALL:ASX", "AAPL"]) {
    const unread = await lockOffer(lock, symbol, context);
    expect(unread, symbol).toEqual({ free: null, uncovered: false });
    expect(lockWallCopy(lock, unread, symbol, "sign-in")).toEqual({});
    // The failure is not kept: the next wall asks again.
    expect(knownLockOffer(lock, symbol)).toBeNull();
    expect(await proLockNote({ gate: "sign-in", symbol, context }, lock), symbol).toContain("To read it in RISK, ");
  }
  // A listing abroad whose quote cannot be read fails its check at the quote: the SEC's list is never asked
  // about a company it could not name, and "files nothing" is never the answer. A US listing needs no name.
  const quotes = asked.quotes;
  await expect(filesForm("ALL:ASX", "10-K", context)).rejects.toThrow("offline");
  expect(asked.quotes).toBe(quotes + 1);
  expect(asked.filings.filter((read) => read.includes(" ALL "))).toEqual([]);
  expect(asked.filings).toContain("10-K AAPL unnamed");

  // The market answers again and the summary still fails: the quote read anew names the company, the SEC lists
  // neither form for it, and the page that could not be asked about leaves the listing unknown, not uncovered.
  down.market = false;
  expect(await lockOffer(lock, "ALL:ASX", context)).toEqual({ free: null, uncovered: false });
  expect(asked.filings).toContain("10-K ALL ALL Holdings");
  expect(asked.filings).toContain("20-F ALL ALL Holdings");
  expect(knownLockOffer(lock, "ALL:ASX")).toBeNull();

  // The summary answers that there is none, asked again and not kept as a no from its failures.
  down.summary = false;
  const summaries = asked.summary;
  expect(await lockOffer(lock, "ALL:ASX", context)).toEqual({ free: null, uncovered: true });
  expect(asked.summary).toBe(summaries + 1);

  // Without a ticker the first route is named unasked, and a sign-in wall's account is free too.
  const signIn = { needs: "sign-in" as const, free: [{ text: () => "", wall: () => "ERN lists the next report date" }] };
  const offer = await lockOffer(signIn, null);
  expect(lockWallCopy(signIn, offer, null, "sign-in")).toEqual({ free: "No sign-in needed: ERN lists the next report date." });
  expect(lockWallCopy(signIn, offer, null, "pro")).toEqual({ free: "Free: ERN lists the next report date." });
});

test("a route kept for Gloom Pro is asked once and never named as a free one", async () => {
  let asked = 0;
  const lock: ProLock = {
    token: "GUID", does: "it reads guidance", shows: "it",
    free: [
      { text: () => "GUIDE lists it", wall: () => "GUIDE lists it", answers: async () => { asked += 1; throw new ApiRequestError("This research requires Gloom Pro.", 403, undefined, "pro_required"); } },
      { text: () => "SEC lists the 8-Ks", wall: () => "SEC lists the 8-Ks", answers: async () => true },
    ],
  };
  const { context } = riskLockFixture();
  for (let turn = 0; turn < 2; turn += 1) {
    expect(lockWallCopy(lock, await lockOffer(lock, "AAPL", context), "AAPL", "pro")).toEqual({ free: "Free: SEC lists the 8-Ks." });
  }
  expect(asked).toBe(1);
});
