import { afterEach, describe, expect, jest, spyOn, test } from "bun:test";
import { apiClient, ASSIST_ARG_OPTION_LIMIT, setCloudApiFetchTransport } from "./index";
import { SOCKET_FIRST_RECONNECT_MAX_MS, SOCKET_RESYNC_AFTER_SILENCE_MS } from "./socket";
import { publishableMarketplaceLayout } from "../shares/portable-layout";
import { createDefaultConfig } from "../types/config";
import type { PaneDef } from "../types/plugin";
import { GloomberbCloudProvider } from "../sources/gloomberb-cloud";
import type { Quote } from "../types/financials";
import { getActiveQuoteDisplay } from "../market-data/market/status";
import { installTestWebSocket, verifiedUser } from "../test-support/cloud-api";
import { cloudSessionGap } from "./verified-session";
import { ApiRequestError, isProRefusalText } from "./errors";
import { resolvePlanAccess } from "./plan-rules";
import { refusalWall, refusedForPro, refusedLock, trackRefusals } from "../plugins/builtin/shared/cloud-denied";
import { signedOutAsk } from "../plugins/builtin/cloud/research-walls";
import type { AssistCommandDescriptor } from "./types";
import { SyncRevisionConflictError } from "../sync/types";
import { getLanguage, setLanguage } from "../i18n";
import type { DebtMaturitiesPayload, DebtQuarter } from "./debt-maturities";
import { fetchDebtMaturities } from "../plugins/builtin/credit/debt-maturities/client";
import { debtNewestAsOf, debtNewestForm, newerQuarter } from "../plugins/builtin/credit/debt-maturities/model";

const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

function mockFetch(
  handler: (
    input: Request | string | URL,
    init?: RequestInit,
  ) => Response | Promise<Response>,
): typeof fetch {
  return handler as unknown as typeof fetch;
}

/** Runs the batched subscription sends, short of the socket's connect timeout and silence checks, which never run out. */
function flushQuoteSubscriptionUpdates(): void {
  jest.advanceTimersByTime(1_000);
}

afterEach(() => {
  jest.restoreAllMocks();
  apiClient.dispose();
  globalThis.fetch = originalFetch;
  globalThis.WebSocket = originalWebSocket;
  setCloudApiFetchTransport(null);
  apiClient.setSessionToken(null);
  apiClient.setWebSocketToken(null);
  apiClient.setCookieSessionMode(false);
  jest.useRealTimers();
});

test("normalizes unavailable JSON changes through REST, embedded financials, batches and quote streams", async () => {
  const sockets = installTestWebSocket();
  apiClient.setSessionToken("quote-wire-session");
  apiClient.restoreCachedUser(verifiedUser);
  const provider = new GloomberbCloudProvider();
  const target = { symbol: "AAPL", exchange: "NASDAQ" };
  let quote = {
    ...target, price: 100, currency: "USD", providerId: "gloomberb-cloud",
    dataSource: "live", lastUpdated: Date.parse("2026-09-16T14:00:00Z"),
    marketState: "REGULAR", change: Number.NaN, changePercent: Number.NaN,
  };
  setCloudApiFetchTransport(mockFetch((input) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith("/auth/session")) return Response.json({ user: verifiedUser });
    const data = path.includes("/financials")
      ? { quote, annualStatements: [], quarterlyStatements: [], priceHistory: [] }
      : quote;
    return Response.json({ status: "success", data: path.endsWith("/batch")
      ? { items: [{ ...target, status: "success", data }] } : data });
  }));
  const seen: Quote[] = [];
  const unsubscribe = provider.subscribeQuotes([target], (_target, value) => seen.push(value));
  const socket = sockets[0]!;
  socket.open();
  try {
    for (const [index, change] of [Number.NaN, 0, 2].entries()) {
      quote = { ...quote, price: Number.isFinite(change) ? 100 + change : 100, change, changePercent: change };
      // Both transports serialize NaN to null before the real client parses it.
      socket.receive({ type: "market.quote", ...target, quote });
      const values = [
        await provider.getQuote(target.symbol, target.exchange),
        (await provider.getTickerFinancials(target.symbol, target.exchange)).quote,
        (await provider.getQuotesBatch([target]))[0]?.quote,
        (await provider.getTickerFinancialsBatch([target]))[0]?.financials?.quote,
        seen.at(-1),
      ];
      expect(seen).toHaveLength(index + 1);
      for (const value of values) {
        expect(value).toBeDefined();
        expect(value?.change).toBe(change);
        expect(value?.changePercent).toBe(change);
        expect(getActiveQuoteDisplay(value)?.change).toBe(change);
        expect(getActiveQuoteDisplay(value)?.changePercent).toBe(change);
      }
    }
  } finally {
    unsubscribe();
  }
});

describe("apiClient layout marketplace", () => {
  test("lists and publishes validated layouts through authenticated transport", async () => {
    const config = createDefaultConfig("/tmp/api-layout-marketplace-test");
    const panes = new Map(
      config.layout.instances.map((instance) => [
        instance.paneId,
        {
          id: instance.paneId,
          name: instance.paneId,
          component: () => null,
          defaultPosition: "right" as const,
        } satisfies PaneDef,
      ]),
    );
    const payload = publishableMarketplaceLayout(config.layout, {}, panes);
    const entry = {
      id: "0123456789abcdef0123456789abcdef",
      name: "Research Desk",
      ...payload,
      author: { username: "analyst", displayName: "Analyst" },
      publishedAt: "2026-08-26T00:00:00.000Z",
    };
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    apiClient.setSessionToken("marketplace-session");
    setCloudApiFetchTransport(async (url, init) => {
      calls.push({
        url,
        method: init?.method ?? "GET",
        ...(typeof init?.body === "string"
          ? { body: JSON.parse(init.body) }
          : {}),
      });
      const path = new URL(url).pathname;
      return Response.json(
        path === `/layouts/${entry.id}` || init?.method === "POST"
          ? entry
          : { items: [entry] },
      );
    });

    await expect(apiClient.listMarketplaceLayouts()).resolves.toEqual([entry]);
    await expect(apiClient.getMarketplaceLayout(entry.id)).resolves.toEqual(
      entry,
    );
    await expect(
      apiClient.publishMarketplaceLayout(entry.name, payload),
    ).resolves.toEqual(entry);

    expect(
      calls.map((call) => [new URL(call.url).pathname, call.method]),
    ).toEqual([
      ["/layouts", "GET"],
      [`/layouts/${entry.id}`, "GET"],
      ["/layouts", "POST"],
    ]);
    expect(calls[2]?.body).toMatchObject({
      name: "Research Desk",
      schemaVersion: 2,
      paneState: {},
    });
  });
});

// The Cloud reads the base revision only from If-Match. Sent in the body
// alone, a push merged with an older revision replaced another device's newer
// one instead of being refused so this device could pull it first.
test("a sync push names the revision it merged with, and a refused one is a conflict", async () => {
  const snapshot = {
    schemaVersion: 1 as const, appId: "gloomberb" as const, clientId: "client_test",
    createdAt: "2026-10-14T12:00:00.000Z", contributors: {},
  };
  const ifMatch: Array<string | null> = [];
  apiClient.setSessionToken("sync-session");
  setCloudApiFetchTransport(async (_url, init) => {
    ifMatch.push(new Headers(init?.headers).get("if-match"));
    return Response.json({ message: "Sync snapshot changed since the revision you edited.", revision: 8 }, { status: 409 });
  });

  await expect(apiClient.putSyncSnapshot(snapshot, { baseRevision: 7 })).rejects.toBeInstanceOf(SyncRevisionConflictError);
  await expect(apiClient.putSyncSnapshot(snapshot, { baseRevision: 0 })).rejects.toBeInstanceOf(SyncRevisionConflictError);
  expect(ifMatch).toEqual(["7", "0"]);
});

test("a checkout tells the server the app's language", async () => {
  const language = getLanguage();
  const sent: unknown[] = [];
  globalThis.fetch = mockFetch(async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    expect(new URL(request.url).pathname).toEndWith("/stripe/checkout");
    sent.push(await request.json());
    return Response.json({ url: "https://checkout.stripe.com/c/pay/cs_test" });
  });

  try {
    setLanguage("zh-TW");
    await apiClient.createCloudCheckout(undefined, "year");
    setLanguage("en");
    await apiClient.createCloudCheckout("https://term.gloom.sh/");
  } finally {
    setLanguage(language);
  }
  expect(sent).toEqual([
    { interval: "year", lang: "zh-TW" },
    { returnTo: "https://term.gloom.sh/", interval: "month", lang: "en" },
  ]);
});

// What the server bills on: the plan a checkout buys, the plan a subscription
// moves to and from where, and the Plus price the cancel flow may offer.
test("billing requests name the plan, and the cancel flow reads its Plus offer", async () => {
  const language = getLanguage();
  const sent: Array<{ path: string; body: unknown }> = [];
  let offer: unknown = { offer: null, extendedTrialEndsAt: null, keptPrice: null, plusOffer: { amount: 2900, interval: "month" } };
  apiClient.setSessionToken("billing-session");
  globalThis.fetch = mockFetch(async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const path = new URL(request.url).pathname;
    if (request.method === "GET") return Response.json(offer);
    sent.push({ path, body: await request.json() });
    return Response.json(path.endsWith("/checkout") ? { url: "https://checkout.stripe.com/c/pay/cs_test" } : { plan: "pro", interval: "month", amount: 7000, trialing: false });
  });

  try {
    setLanguage("en");
    await apiClient.createCloudCheckout(undefined, "year", "plus");
    await apiClient.createGuestCheckout("plus", "month", "https://term.gloom.sh/");
    await apiClient.checkCloudTrial("original");
    await apiClient.retryCloudTrial("original");
    await apiClient.switchCloudPlan("pro");
    await apiClient.switchCloudPlan("plus", { reason: "too_expensive", comment: "  too much for me  " });
    expect((await apiClient.getCloudRetentionOffer()).plusOffer).toEqual({ amount: 2900, interval: "month" });
    // A server from before Plus sends none, and a malformed one is no offer.
    offer = { offer: "discount", extendedTrialEndsAt: null, keptPrice: null };
    expect(await apiClient.getCloudRetentionOffer()).toMatchObject({ offer: "discount", plusOffer: null });
    offer = { offer: null, plusOffer: { amount: "2900", interval: "week" } };
    expect((await apiClient.getCloudRetentionOffer()).plusOffer).toBeNull();
  } finally {
    setLanguage(language);
  }
  expect(sent).toEqual([
    { path: "/stripe/checkout", body: { interval: "year", lang: "en", plan: "plus" } },
    { path: "/stripe/cloud/guest-checkout", body: { plan: "plus", interval: "month", returnTo: "https://term.gloom.sh/", lang: "en" } },
    { path: "/stripe/cloud/trial-check", body: { sessionId: "original" } },
    { path: "/stripe/cloud/trial-check/retry", body: { sessionId: "original" } },
    { path: "/stripe/subscription/plan", body: { plan: "pro", source: "plans" } },
    { path: "/stripe/subscription/plan", body: { plan: "plus", source: "cancel_flow", reason: "too_expensive", comment: "too much for me" } },
  ]);
});

describe("apiClient auth cookies", () => {
  test("accepts a browser-managed api.gloom.sh cookie without exposing its value", async () => {
    apiClient.setCookieSessionMode(true);
    setCloudApiFetchTransport(
      mockFetch(() => Response.json({ user: verifiedUser })),
    );

    await expect(
      apiClient.signIn("test@example.com", "password"),
    ).resolves.toEqual(verifiedUser);
    expect(apiClient.getSessionToken()).toBeNull();
    expect(apiClient.isVerified()).toBe(true);
  });

  test("reports signed-in from the restored user when the cookie hides the raw token", async () => {
    apiClient.setCookieSessionMode(true);
    setCloudApiFetchTransport(
      mockFetch(() => Response.json({ user: verifiedUser })),
    );

    expect(apiClient.isSignedIn()).toBe(false);
    await apiClient.signIn("test@example.com", "password");
    expect(apiClient.getSessionToken()).toBeNull();
    expect(apiClient.isSignedIn()).toBe(true);
  });

  test("coalesces anonymous browser session checks and remembers the result", async () => {
    apiClient.setCookieSessionMode(true);
    let requests = 0;
    let finishRequest!: () => void;
    setCloudApiFetchTransport(async () => {
      requests += 1;
      await new Promise<void>((resolve) => {
        finishRequest = resolve;
      });
      return Response.json({ user: null });
    });

    const checks = [
      apiClient.ensureVerifiedSession(),
      apiClient.ensureVerifiedSession(),
      apiClient.ensureVerifiedSession(),
    ];
    expect(requests).toBe(1);
    finishRequest();

    await expect(Promise.all(checks)).resolves.toEqual([null, null, null]);
    await expect(apiClient.ensureVerifiedSession()).resolves.toBeNull();
    expect(requests).toBe(1);
  });

  /**
   * On boot a session check can leave before the persisted token is installed.
   * Its "no session" answer must not overwrite the verified user that hydrate
   * restored in the meantime; that exact sequence left the app authenticated
   * for chat while every plan-gated surface reported signed out.
   */
  test("a session check that predates the restored token does not wipe the restored user", async () => {
    const seen: Array<string | null> = [];
    let releaseFirst!: () => void;
    setCloudApiFetchTransport(async (_url, init) => {
      const cookie = new Headers(init?.headers).get("cookie");
      seen.push(cookie);
      if (seen.length === 1) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return Response.json({ user: null });
      }
      return Response.json({ user: verifiedUser });
    });

    // A cookie-less check goes out first.
    const early = apiClient.getSession();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeNull();

    // Hydrate installs the token and the cached user while it is in flight.
    apiClient.setSessionToken("restored-token");
    apiClient.restoreCachedUser(verifiedUser);
    expect(apiClient.getCurrentUser()?.emailVerified).toBe(true);

    releaseFirst();
    await expect(early).resolves.toMatchObject({ id: verifiedUser.id });

    // The stale answer was discarded and a second check went out with the real cookie.
    expect(seen).toHaveLength(2);
    expect(seen[1]).toContain("restored-token");
    expect(apiClient.getCurrentUser()?.emailVerified).toBe(true);
  });

  test("captures secure session cookies after login and reuses them on session refresh", async () => {
    const seenCookies: Array<string | null> = [];

    globalThis.fetch = mockFetch(
      async (_input: Request | string | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenCookies.push(headers.get("Cookie"));

        if (seenCookies.length === 1) {
          return Response.json(
            { token: "ws-token", user: verifiedUser },
            { headers: { "set-cookie": "__Secure-gloomberb.session_token=signed-token.value; Path=/; HttpOnly; Secure; SameSite=Lax" } },
          );
        }

        return Response.json({ user: verifiedUser });
      },
    );

    await apiClient.signIn("test@example.com", "password");
    await apiClient.getSession();

    expect(apiClient.getSessionToken()).toBe("signed-token.value");
    expect(apiClient.getWebSocketToken()).toBe("ws-token");
    expect(seenCookies).toEqual([
      null,
      "__Secure-gloomberb.session_token=signed-token.value",
    ]);
  });

  test("ignores a stale response cookie after the session credential changes", async () => {
    let releaseResponse: (() => void) | null = null;
    let markRequestStarted: (() => void) | null = null;
    const requestStarted = new Promise<void>((resolve) => {
      markRequestStarted = resolve;
    });

    apiClient.setSessionToken("old-session.value");
    setCloudApiFetchTransport(async () => {
      markRequestStarted?.();
      await new Promise<void>((resolve) => {
        releaseResponse = resolve;
      });
      return Response.json(
        {
          channels: [],
          onlineCount: 0,
          channelStates: [],
          notifications: [],
        },
        { headers: { "set-cookie": "__Secure-gloomberb.session_token=old-session.value; Path=/; HttpOnly; Secure; SameSite=None" } },
      );
    });

    const staleRequest = apiClient.getChatState();
    await requestStarted;
    apiClient.setSessionToken("new-session.value");
    releaseResponse?.();
    await staleRequest;

    expect(apiClient.getSessionToken()).toBe("new-session.value");
  });

  test("uses an installed cloud API fetch transport for auth cookie capture", async () => {
    const seenCookies: Array<string | null> = [];
    globalThis.fetch = mockFetch(async () => {
      throw new Error("global fetch should not be used");
    });
    setCloudApiFetchTransport(async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenCookies.push(headers.get("Cookie"));
      return Response.json(
        { token: "ws-token", user: verifiedUser },
        { headers: { "set-cookie": "gloomberb.session_token=signed-token.value; Path=/; HttpOnly; SameSite=Lax" } },
      );
    });

    await apiClient.signIn("test@example.com", "password");

    expect(apiClient.getSessionToken()).toBe("signed-token.value");
    expect(apiClient.getWebSocketToken()).toBe("ws-token");
    expect(seenCookies).toEqual([null]);
  });

  test("rejects login success without a captured session cookie", async () => {
    globalThis.fetch = mockFetch(async () =>
      Response.json({ token: "raw-session-token", user: verifiedUser }),
    );

    await expect(
      apiClient.signIn("test@example.com", "password"),
    ).rejects.toThrow("could not save the login session");
    expect(apiClient.getSessionToken()).toBeNull();
    expect(apiClient.getWebSocketToken()).toBeNull();
    expect(apiClient.getCurrentUser()).toBeNull();
  });

  test("replays both supported cookie names when restoring a saved session token", async () => {
    const seenCookies: Array<string | null> = [];
    apiClient.setSessionToken("persisted-token.value");

    globalThis.fetch = mockFetch(
      async (_input: Request | string | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenCookies.push(headers.get("Cookie"));
        return Response.json({ user: verifiedUser });
      },
    );

    await apiClient.getSession();

    expect(seenCookies).toEqual([
      "__Secure-gloomberb.session_token=persisted-token.value; gloomberb.session_token=persisted-token.value",
    ]);
  });

  test("keeps cached identity when session refresh is rejected without a hard account-missing response", async () => {
    apiClient.setSessionToken("persisted-token.value");
    apiClient.restoreCachedUser(verifiedUser);

    globalThis.fetch = mockFetch(async () =>
      Response.json({ message: "Unauthorized" }, { status: 401 }),
    );

    await expect(apiClient.getSession()).rejects.toThrow("Unauthorized");
    expect(apiClient.getSessionToken()).toBe("persisted-token.value");
    expect(apiClient.getCurrentUser()).toMatchObject({
      id: verifiedUser.id,
      username: verifiedUser.username,
      emailVerified: true,
    });
  });

  test("clears cached identity when session refresh says the account no longer exists", async () => {
    apiClient.setSessionToken("persisted-token.value");
    apiClient.setWebSocketToken("ws-token");
    apiClient.restoreCachedUser(verifiedUser);

    globalThis.fetch = mockFetch(async () =>
      Response.json({ code: "USER_NOT_FOUND" }, { status: 403 }),
    );

    await expect(apiClient.getSession()).resolves.toBeNull();
    expect(apiClient.getSessionToken()).toBeNull();
    expect(apiClient.getWebSocketToken()).toBeNull();
    expect(apiClient.getCurrentUser()).toBeNull();
  });

  test("deletes the account with the password when given, and keeps the session when an old one is refused", async () => {
    apiClient.setSessionToken("persisted-token.value");
    apiClient.restoreCachedUser(verifiedUser);
    const sent: unknown[] = [];
    let answer = () => Response.json(
      { message: "Confirm your password, or log in again, to delete your account.", confirm: "password" },
      { status: 403 },
    );
    globalThis.fetch = mockFetch(async (input, init) => {
      const request = input instanceof Request ? input : new Request(String(input), init);
      expect(new URL(request.url).pathname).toEndWith("/account");
      expect(request.method).toBe("DELETE");
      sent.push(await request.json());
      return answer();
    });

    const refused = await apiClient.deleteAccount().catch((error: unknown) => error);
    expect(refused).toMatchObject({
      status: 403,
      message: "Confirm your password, or log in again, to delete your account.",
      details: { confirm: "password" },
    });
    // Refused, the account and its session stay.
    expect(apiClient.getSessionToken()).toBe("persisted-token.value");
    expect(apiClient.getCurrentUser()).not.toBeNull();

    answer = () => Response.json({ deleted: true });
    await apiClient.deleteAccount("the-password");
    expect(sent).toEqual([{}, { password: "the-password" }]);
    expect(apiClient.getSessionToken()).toBeNull();
    expect(apiClient.getCurrentUser()).toBeNull();
  });

  test("deletion requires a confirmed session and cannot clear a replacement installed during the body", async () => {
    apiClient.setSessionToken("token-a");
    apiClient.restoreCachedUser(verifiedUser, false);
    const reading = Promise.withResolvers<void>();
    const body = Promise.withResolvers<string>();
    let requests = 0;
    setCloudApiFetchTransport(mockFetch(async () => {
      requests++;
      const response = Response.json({});
      response.text = () => { reading.resolve(); return body.promise; };
      return response;
    }));
    await expect(apiClient.deleteAccount()).rejects.toMatchObject({ code: "cookie_fence" });
    expect(requests).toBe(0);
    apiClient.restoreCachedUser(verifiedUser);
    const deleting = apiClient.deleteAccount();
    await reading.promise;
    const signOut = apiClient.signOut().catch((error: Error) => error.message);
    const replacement = { ...verifiedUser, id: "replacement" };
    apiClient.setSessionToken("token-b");
    apiClient.restoreCachedUser(replacement);
    apiClient.noteSessionOutcome("signed-in");
    body.resolve('{"deleted":true}');
    await expect(deleting).rejects.toThrow("Another sign-in");
    expect(await signOut).toContain("Another sign-in");
    expect(requests).toBe(1);
    expect(apiClient.getSessionToken()).toBe("token-b");
    expect(apiClient.getConfirmedDisplayUser()?.id).toBe(replacement.id);
    expect(apiClient.getSessionOutcome()).toBe("signed-in");
  });

  test("sign-out cannot queue behind a replacement login or change its outcome", async () => {
    apiClient.setSessionToken("token-a");
    apiClient.restoreCachedUser(verifiedUser);
    apiClient.noteSessionOutcome("signed-in");
    const headers = Promise.withResolvers<Response>();
    const calls: string[] = [];
    setCloudApiFetchTransport(mockFetch((input) => {
      calls.push(new URL(String(input)).pathname);
      return headers.promise;
    }));
    const replacement = { ...verifiedUser, id: "replacement" };
    const login = apiClient.signIn("bob@example.invalid", "password");
    const signOut = apiClient.signOut().catch((error: unknown) => error);
    const pendingOutcome = apiClient.getSessionOutcome();
    headers.resolve(Response.json({ user: replacement }, {
      headers: { "Set-Cookie": "gloomberb.session_token=token-b; Path=/" },
    }));
    await login;
    expect(await signOut).toBeInstanceOf(ApiRequestError);
    expect(pendingOutcome).toBe("signed-in");
    expect(calls).toEqual(["/auth/sign-in/email"]);
    expect(apiClient.getSessionToken()).toBe("token-b");
    expect(apiClient.getConfirmedDisplayUser()?.id).toBe(replacement.id);
  });

  test("clears local session on explicit sign out even if the server request fails", async () => {
    apiClient.setSessionToken("persisted-token.value");
    apiClient.setWebSocketToken("ws-token");
    apiClient.restoreCachedUser(verifiedUser);

    globalThis.fetch = mockFetch(async () =>
      Response.json({ message: "server unavailable" }, { status: 503 }),
    );

    await expect(apiClient.signOut()).rejects.toThrow("server unavailable");
    expect(apiClient.getSessionToken()).toBeNull();
    expect(apiClient.getWebSocketToken()).toBeNull();
    expect(apiClient.getCurrentUser()).toBeNull();
  });
  // Sign-up, sign-in and sign-out are serialized so a late answer cannot pair
  // one account's user with another's cookie. The sub-API methods the client
  // forwards must not offer a way around that.
  test("signed out and an unverified email are told apart from a session that is restored, checked or changed", async () => {
    let answer: () => Response | Promise<Response> = () => Response.json({ user: null });
    setCloudApiFetchTransport(mockFetch(() => answer()));
    const heard: Array<[string, ReturnType<typeof cloudSessionGap>]> = [["no session", cloudSessionGap()]];
    const note = (name: string) => heard.push([name, cloudSessionGap()]);

    apiClient.setSessionToken("saved-token");
    note("a saved token without its user yet");
    apiClient.restoreCachedUser(verifiedUser, false);
    note("a remembered user not confirmed yet");
    apiClient.restoreCachedUser(verifiedUser);
    note("signed in");
    const pending = Promise.withResolvers<Response>();
    answer = () => pending.promise;
    const signOut = apiClient.signOut();
    note("signing out");
    pending.resolve(Response.json({ success: true }));
    await signOut;
    note("signed out");

    apiClient.setSessionToken("other-token");
    apiClient.restoreCachedUser({ ...verifiedUser, emailVerified: false });
    note("an account whose email is not verified");

    apiClient.setCookieSessionMode(true);
    apiClient.setSessionToken(null);
    apiClient.waitForCookieIdentity();
    note("a browser cookie being checked");
    apiClient.finishCookieIdentityBoot();
    note("a browser cookie that could not be checked");

    expect(heard).toEqual([
      ["no session", "signed-out"],
      ["a saved token without its user yet", null],
      ["a remembered user not confirmed yet", null],
      ["signed in", null],
      ["signing out", null],
      ["signed out", "signed-out"],
      ["an account whose email is not verified", "unverified-email"],
      ["a browser cookie being checked", null],
      ["a browser cookie that could not be checked", null],
    ]);
  });

  test("every session-changing auth call runs as a session transition, from the client or its prototype", async () => {
    apiClient.setCookieSessionMode(true);
    let answer = Promise.withResolvers<Response>();
    setCloudApiFetchTransport(mockFetch(() => answer.promise));
    const proto = Object.getPrototypeOf(apiClient) as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const calls: Array<[string, unknown[], unknown]> = [
      ["signUp", ["new@example.com", "newbie", "Newbie", "password"], verifiedUser],
      ["signIn", ["test@example.com", "password"], verifiedUser],
      ["changePassword", ["password", "new-password"], undefined],
      ["deleteAccount", ["password"], undefined],
    ];
    for (const [name, args, expected] of calls) {
      answer = Promise.withResolvers<Response>();
      const call = proto[name]!.apply(apiClient, args);
      expect([name, apiClient.isChangingSession()]).toEqual([name, true]);
      answer.resolve(Response.json({ user: verifiedUser }));
      await expect(call).resolves.toEqual(expected);
      expect([name, apiClient.isChangingSession()]).toEqual([name, false]);
    }
  });
});

describe("apiClient quote socket", () => {
  test("drops a stale websocket token after socket close so reconnect can use the session token", () => {
    const sockets = installTestWebSocket(0);
    apiClient.setSessionToken("session-token");
    apiClient.setWebSocketToken("stale-ws-token");
    apiClient.restoreCachedUser(verifiedUser);

    const unsubscribe = apiClient.subscribeQuotes(
      [{ symbol: "AAPL" }],
      () => {},
    );

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toContain("token=stale-ws-token");

    sockets[0]!.closeWith({ code: 1008, reason: "Unauthorized" });

    expect(apiClient.getWebSocketToken()).toBeNull();
    expect(apiClient.getSessionToken()).toBe("session-token");

    unsubscribe();
  });

  test("opens an anonymous market websocket and sends quote priority hints", () => {
    const sockets = installTestWebSocket();

    const unsubscribe = apiClient.subscribeQuotes(
      [
        {
          symbol: "AAPL",
          exchange: "NASDAQ",
          surface: "portfolio",
          visible: true,
          selected: true,
          weight: 100,
        },
      ],
      () => {},
    );
    sockets[0]!.open();

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).toBe("wss://api.gloom.sh/cloud/ws");
    expect(sockets[0]!.sent).toContainEqual({
      type: "market.subscribe",
      symbols: [
        {
          symbol: "AAPL",
          exchange: "NASDAQ",
          surface: "portfolio",
          visible: true,
          selected: true,
          weight: 100,
        },
      ],
    });

    unsubscribe();
  });

  test("reconnects and replays quote targets when market entitlement changes", () => {
    const sockets = installTestWebSocket();
    apiClient.setSessionToken("session-token");
    apiClient.restoreCachedUser({ ...verifiedUser, plan: "free" });
    const target = {
      symbol: "AAPL260731C00110000",
      exchange: "OPTIONS",
      surface: "options" as const,
      visible: true,
    };
    const unsubscribe = apiClient.subscribeQuotes([target], () => {});
    sockets[0]!.open();

    apiClient.restoreCachedUser({ ...verifiedUser, plan: "pro" });

    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.closeCalls).toBe(1);
    expect(sockets[1]!.url).toContain("token=session-token");
    sockets[1]!.open();
    expect(sockets[1]!.sent).toContainEqual({
      type: "market.subscribe",
      symbols: [target],
    });
    unsubscribe();
  });

  test("serializes and dispatches compact OCC option quote targets", () => {
    const sockets = installTestWebSocket();
    const seen: Array<{ symbol: string; dataSource: string | undefined }> = [];
    const unsubscribe = apiClient.subscribeQuotes(
      [
        {
          symbol: "AAPL260731C00110000",
          exchange: "OPTIONS",
          surface: "options",
          visible: true,
          selected: true,
          weight: 100,
        },
      ],
      (target, quote) => {
        seen.push({ symbol: target.symbol, dataSource: quote.dataSource });
      },
    );
    const socket = sockets[0]!;
    socket.open();

    expect(socket.sent).toContainEqual({
      type: "market.subscribe",
      symbols: [
        {
          symbol: "AAPL260731C00110000",
          exchange: "OPTIONS",
          surface: "options",
          visible: true,
          selected: true,
          weight: 100,
        },
      ],
    });

    socket.receive({
      type: "market.quote",
      symbol: "AAPL260731C00110000",
      exchange: "OPTIONS",
      quote: {
        symbol: "AAPL260731C00110000",
        providerId: "gloomberb-cloud",
        price: 2.5,
        currency: "USD",
        change: 0,
        changePercent: 0,
        lastUpdated: 1_800_000_000_000,
        dataSource: "live",
      },
    });

    expect(seen).toEqual([
      {
        symbol: "AAPL260731C00110000",
        dataSource: "live",
      },
    ]);
    unsubscribe();
  });

  test("preserves quote delivery and stale metadata from websocket messages", () => {
    const sockets = installTestWebSocket();
    const seen: Array<{ delivery?: string; stale?: boolean }> = [];
    const unsubscribe = apiClient.subscribeQuotes(
      [{ symbol: "AAPL260731C00110000", exchange: "OPTIONS" }],
      (_target, quote) => {
        seen.push({ delivery: quote.delivery, stale: quote.stale });
      },
    );
    const socket = sockets[0]!;
    socket.open();

    socket.receive({
      type: "market.quote",
      symbol: "AAPL260731C00110000",
      exchange: "OPTIONS",
      delivery: "poll",
      stale: true,
      quote: {
        symbol: "AAPL260731C00110000",
        providerId: "gloomberb-cloud",
        price: 2.5,
        currency: "USD",
        change: 0,
        changePercent: 0,
        lastUpdated: 1_800_000_000_000,
        dataSource: "live",
      },
    });

    expect(seen).toEqual([{ delivery: "poll", stale: true }]);
    unsubscribe();
  });

  test("does not invent quote priority hints when opening a socket", () => {
    const sockets = installTestWebSocket();

    const unsubscribe = apiClient.subscribeQuotes(
      [{ symbol: "AAPL", exchange: "NASDAQ" }],
      () => {},
    );
    sockets[0]!.open();

    expect(sockets[0]!.sent).toContainEqual({
      type: "market.subscribe",
      symbols: [{ symbol: "AAPL", exchange: "NASDAQ" }],
    });

    unsubscribe();
  });

  test("recomputes quote priority when overlapping subscriptions are removed", () => {
    jest.useFakeTimers();
    const sockets = installTestWebSocket();
    const deliveredSurfaces: string[] = [];
    const unsubscribeInline = apiClient.subscribeQuotes(
      [
        {
          symbol: "AAPL",
          exchange: "NASDAQ",
          surface: "inline",
          weight: 1,
        },
      ],
      (target) => {
        deliveredSurfaces.push(target.surface ?? "unknown");
      },
    );
    const socket = sockets[0]!;
    socket.open();
    flushQuoteSubscriptionUpdates();
    socket.sent.length = 0;

    const unsubscribeDetail = apiClient.subscribeQuotes(
      [
        {
          symbol: "AAPL",
          exchange: "NASDAQ",
          surface: "detail",
          visible: true,
          selected: true,
          weight: 50,
        },
      ],
      (target) => {
        deliveredSurfaces.push(target.surface ?? "unknown");
      },
    );
    flushQuoteSubscriptionUpdates();

    expect(socket.sent.at(-1)).toEqual({
      type: "market.subscribe",
      symbols: [
        {
          symbol: "AAPL",
          exchange: "NASDAQ",
          surface: "detail",
          visible: true,
          selected: true,
          weight: 50,
        },
      ],
    });

    socket.receive({
      type: "market.quote",
      symbol: "AAPL",
      exchange: "NASDAQ",
      quote: { symbol: "AAPL", price: 123 },
    });
    expect(deliveredSurfaces).toEqual(["inline", "detail"]);

    unsubscribeDetail();
    flushQuoteSubscriptionUpdates();
    expect(socket.sent.at(-1)).toEqual({
      type: "market.subscribe",
      symbols: [
        {
          symbol: "AAPL",
          exchange: "NASDAQ",
          surface: "inline",
          weight: 1,
        },
      ],
    });

    unsubscribeInline();
  });

  test("unsubscribes a server-side quote when queued priority updates are removed", () => {
    jest.useFakeTimers();
    const sockets = installTestWebSocket();
    const unsubscribeMsft = apiClient.subscribeQuotes(
      [{ symbol: "MSFT", exchange: "NASDAQ" }],
      () => {},
    );
    const socket = sockets[0]!;
    socket.open();
    flushQuoteSubscriptionUpdates();

    const unsubscribeInline = apiClient.subscribeQuotes(
      [
        {
          symbol: "AAPL",
          exchange: "NASDAQ",
          surface: "inline",
          weight: 1,
        },
      ],
      () => {},
    );
    flushQuoteSubscriptionUpdates();
    expect(socket.sent.at(-1)).toEqual({
      type: "market.subscribe",
      symbols: [
        { symbol: "AAPL", exchange: "NASDAQ", surface: "inline", weight: 1 },
      ],
    });

    socket.sent.length = 0;
    const unsubscribeDetail = apiClient.subscribeQuotes(
      [
        {
          symbol: "AAPL",
          exchange: "NASDAQ",
          surface: "detail",
          visible: true,
          selected: true,
          weight: 50,
        },
      ],
      () => {},
    );
    unsubscribeDetail();
    unsubscribeInline();
    flushQuoteSubscriptionUpdates();

    expect(socket.sent).toEqual([
      {
        type: "market.unsubscribe",
        symbols: [
          { symbol: "AAPL", exchange: "NASDAQ", surface: "inline", weight: 1 },
        ],
      },
    ]);
    unsubscribeMsft();
  });

  test("unsubscribes removed quote targets before subscribing replacements", () => {
    jest.useFakeTimers();
    const sockets = installTestWebSocket();
    const oldTargets = Array.from({ length: 16 }, (_, index) => ({
      symbol: `OPT${index}`,
      exchange: "OPTIONS",
    }));
    const newTargets = Array.from({ length: 16 }, (_, index) => ({
      symbol: `OPT${index + 2}`,
      exchange: "OPTIONS",
    }));
    const unsubscribeOld = apiClient.subscribeQuotes(oldTargets, () => {});
    const socket = sockets[0]!;
    socket.open();
    flushQuoteSubscriptionUpdates();
    socket.sent.length = 0;

    const unsubscribeNew = apiClient.subscribeQuotes(newTargets, () => {});
    unsubscribeOld();
    flushQuoteSubscriptionUpdates();

    expect(
      socket.sent.map((message) => (message as { type: string }).type),
    ).toEqual(["market.unsubscribe", "market.subscribe"]);
    expect(socket.sent[0]).toMatchObject({
      symbols: [{ symbol: "OPT0" }, { symbol: "OPT1" }],
    });
    expect(socket.sent[1]).toMatchObject({
      symbols: [{ symbol: "OPT16" }, { symbol: "OPT17" }],
    });

    unsubscribeNew();
  });

  test("keeps an anonymous market websocket open after auth rejection", () => {
    const seenPrices: number[] = [];
    const sockets = installTestWebSocket();

    const unsubscribe = apiClient.subscribeQuotes(
      [{ symbol: "AAPL" }],
      (_target, quote) => {
        seenPrices.push(quote.price);
      },
    );
    const socket = sockets[0]!;
    socket.open();
    socket.receive({ type: "auth.unverified" });
    socket.receive({
      type: "market.quote",
      symbol: "AAPL",
      exchange: "",
      quote: {
        symbol: "AAPL",
        price: 123,
        currency: "USD",
        change: 0,
        changePercent: 0,
        lastUpdated: 1,
        providerId: "gloomberb-cloud",
        dataSource: "live",
      },
    });

    expect(socket.closeCalls).toBe(0);
    expect(seenPrices).toEqual([123]);

    unsubscribe();
  });
});

describe("apiClient scanner subscriptions", () => {
  test("subscribes once for many panes, fans out, replays the snapshot, and unsubscribes last", () => {
    const sockets = installTestWebSocket();
    const first: unknown[] = [];
    const second: unknown[] = [];

    const unsubscribeFirst = apiClient.subscribeScanner("hilo", (event) =>
      first.push(event),
    );
    const socket = sockets[0]!;
    socket.open();
    expect(socket.sent).toContainEqual({
      type: "scanner.subscribe",
      scanner: "hilo",
    });

    const payload = {
      status: "live",
      asOf: 1,
      windows: {
        s30: { highs: 1, lows: 0 },
        m1: { highs: 2, lows: 1 },
        m5: { highs: 3, lows: 2 },
      },
      highs: [],
      lows: [],
    };
    socket.receive({ type: "scanner.hilo", ...payload });

    // A second pane must not open a second upstream subscription, and must not
    // wait a tick for its first frame.
    const subscribeCount = () =>
      socket.sent.filter((message: any) => message.type === "scanner.subscribe")
        .length;
    const before = subscribeCount();
    const unsubscribeSecond = apiClient.subscribeScanner("hilo", (event) =>
      second.push(event),
    );
    expect(subscribeCount()).toBe(before);
    expect(second).toEqual([{ type: "data", payload }]);

    socket.receive({ type: "scanner.hilo", ...payload, asOf: 2 });
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);

    unsubscribeFirst();
    expect(socket.sent).not.toContainEqual({
      type: "scanner.unsubscribe",
      scanner: "hilo",
    });
    unsubscribeSecond();
    expect(socket.sent).toContainEqual({
      type: "scanner.unsubscribe",
      scanner: "hilo",
    });
  });

  test("replays scanner subscriptions after a reconnect and surfaces denials", () => {
    const sockets = installTestWebSocket();
    const seen: unknown[] = [];
    const unsubscribe = apiClient.subscribeScanner("flow", (event) =>
      seen.push(event),
    );

    const socket = sockets[0]!;
    socket.open();
    socket.receive({
      type: "scanner.denied",
      scanner: "flow",
      reason: "pro_required",
    });
    expect(seen).toEqual([{ type: "denied", reason: "pro_required" }]);

    jest.useFakeTimers();
    socket.closeWith({ code: 1006, reason: "network" });
    // The reconnect waits up to SOCKET_FIRST_RECONNECT_MAX_MS (one second, jittered).
    jest.advanceTimersByTime(SOCKET_FIRST_RECONNECT_MAX_MS);
    const reconnected = sockets[1]!;
    reconnected.open();
    expect(reconnected.sent).toContainEqual({
      type: "scanner.subscribe",
      scanner: "flow",
    });

    unsubscribe();
  });

  // A server restart reconnects every client at once. If each reconnect's
  // hello told every listener the user changed, each client would load its
  // teams, theses and messages again in the same second.
  test("a reconnect whose hello repeats the account does not report a user change, one that changes it does, and so does one after a long silence", () => {
    const sockets = installTestWebSocket();
    apiClient.setSessionToken("reconnect-session");
    apiClient.restoreCachedUser(verifiedUser);
    let changes = 0;
    const stopListening = apiClient.subscribeCurrentUser(() => {
      changes += 1;
    });
    const unsubscribe = apiClient.subscribeScanner("flow", () => {});
    const hello = {
      type: "ready",
      user: { id: verifiedUser.id, username: verifiedUser.username, displayName: "Test User", emailVerified: true, plan: "free", trialEndsAt: null, effectivePlan: "free" },
      features: [],
    };
    try {
      sockets[0]!.open();
      sockets[0]!.receive(hello);
      // The first hello adds what the session load did not have.
      expect(changes).toBe(1);

      jest.useFakeTimers();
      sockets[0]!.closeWith({ code: 1012, reason: "Server restarting" });
      jest.advanceTimersByTime(SOCKET_FIRST_RECONNECT_MAX_MS);
      sockets[1]!.open();
      sockets[1]!.receive(hello);
      expect(changes).toBe(1);

      sockets[1]!.receive({ ...hello, user: { ...hello.user, plan: "pro", effectivePlan: "pro" } });
      expect(changes).toBe(2);
      expect(apiClient.getCurrentUser()).toMatchObject({ plan: "pro", effectivePlan: "pro" });

      // A laptop that slept: its clock is a minute on when it finds the
      // socket dead, and what changed meanwhile was missed.
      const timerClock = Date.now.bind(Date);
      spyOn(Date, "now").mockImplementation(() => timerClock() + SOCKET_RESYNC_AFTER_SILENCE_MS);
      sockets[1]!.closeWith({ code: 1006, reason: "" });
      jest.advanceTimersByTime(SOCKET_FIRST_RECONNECT_MAX_MS);
      sockets[2]!.open();
      sockets[2]!.receive({ ...hello, user: { ...hello.user, plan: "pro", effectivePlan: "pro" } });
      expect(changes).toBe(3);
    } finally {
      unsubscribe();
      stopListening();
    }
  });
});

describe("apiClient chat timestamps", () => {
  // A missed normalize call parses a SQLite-style timestamp as local time.
  const timestampCases: Array<{
    call: string;
    payload: unknown;
    read: () => Promise<unknown[]>;
    expected: string[];
  }> = [
    {
      call: "getMessages",
      payload: [{ id: "m1", createdAt: "2026-04-08 07:28:27.625" }],
      read: async () => [(await apiClient.getMessages("everyone"))[0]?.createdAt],
      expected: ["2026-04-08T07:28:27.625Z"],
    },
    {
      call: "sendMessage",
      payload: { id: "m2", createdAt: "2026-04-08T07:29:27.625" },
      read: async () => [(await apiClient.sendMessage("everyone", "hello")).createdAt],
      expected: ["2026-04-08T07:29:27.625Z"],
    },
    {
      call: "editMessage",
      payload: { id: "m2", createdAt: "2026-04-08 07:29:27.625", editedAt: "2026-04-08 07:30:27.625" },
      read: async () => [(await apiClient.editMessage("everyone", "m2", "hello edited")).editedAt],
      expected: ["2026-04-08T07:30:27.625Z"],
    },
    {
      call: "getChatState",
      payload: {
        channels: [],
        notifications: [{
          id: "n1",
          createdAt: "2026-04-08 07:30:00.000",
          message: { id: "m2", createdAt: "2026-04-08 07:29:00.000" },
        }],
      },
      read: async () => {
        const notification = (await apiClient.getChatState()).notifications[0];
        return [notification?.createdAt, notification?.message.createdAt];
      },
      expected: ["2026-04-08T07:30:00.000Z", "2026-04-08T07:29:00.000Z"],
    },
  ];

  test.each(timestampCases)("$call normalizes timestamps to UTC ISO strings", async ({ payload, read, expected }) => {
    globalThis.fetch = mockFetch(async () => Response.json(payload));

    expect(await read()).toEqual(expected);
  });

  test("normalizes websocket chat timestamps before notifying listeners", async () => {
    const seenCreatedAts: string[] = [];
    const channel = apiClient.connectChannel("everyone", (message) => {
      seenCreatedAts.push(message.createdAt);
    });

    await (apiClient as any).socket.handleSocketMessage(
      JSON.stringify({
        type: "chat.message",
        channelId: "everyone",
        data: {
          id: "m1",
          channelId: "everyone",
          content: "hello",
          replyToId: null,
          createdAt: "2026-04-08 07:28:27.625",
          user: { id: "u1", username: "alice", displayName: "Alice" },
          replyTo: null,
        },
      }),
    );

    expect(seenCreatedAts).toEqual(["2026-04-08T07:28:27.625Z"]);
    channel.close();
  });

  test("emits websocket chat presence and notification events", async () => {
    const seenPresence: number[] = [];
    const seenNotifications: string[] = [];
    const unsubscribePresence = apiClient.subscribeChatPresence(
      (onlineCount) => {
        seenPresence.push(onlineCount);
      },
    );
    const unsubscribeNotifications = apiClient.subscribeChatNotifications(
      (notification) => {
        seenNotifications.push(
          `${notification.id}:${notification.message.createdAt}`,
        );
      },
    );

    await (apiClient as any).socket.handleSocketMessage(
      JSON.stringify({
        type: "chat.presence",
        onlineCount: 5,
      }),
    );
    await (apiClient as any).socket.handleSocketMessage(
      JSON.stringify({
        type: "chat.notification",
        data: {
          id: "n1",
          type: "reply",
          channelId: "everyone",
          messageId: "m2",
          createdAt: "2026-04-08 07:30:00.000",
          message: {
            id: "m2",
            channelId: "everyone",
            content: "reply",
            replyToId: "m1",
            createdAt: "2026-04-08 07:29:00.000",
            user: { id: "u2", username: "bob", displayName: "Bob" },
            replyTo: {
              content: "parent",
              user: { id: "u1", username: "ada" },
            },
          },
        },
      }),
    );

    expect(seenPresence).toEqual([5]);
    expect(seenNotifications).toEqual(["n1:2026-04-08T07:29:00.000Z"]);
    unsubscribePresence();
    unsubscribeNotifications();
  });
});

describe("apiClient account profile", () => {
  test("updates profile fields through the account endpoint", async () => {
    let requestedUrl = "";
    let requestedBody = "";
    apiClient.setSessionToken("session-token");
    apiClient.restoreCachedUser(verifiedUser);
    globalThis.fetch = mockFetch(
      async (input: Request | string | URL, init?: RequestInit) => {
        requestedUrl = String(input);
        requestedBody = String(init?.body ?? "");
        return Response.json({
          profile: {
            id: verifiedUser.id,
            email: verifiedUser.email,
            emailVerified: true,
            plan: "pro",
            username: "renamed",
            name: "Renamed User",
            company: "Gloomberb",
            title: "Founder",
            bio: "Markets.",
            profilePublic: true,
            publicEmail: "public@example.com",
            xAccount: "ada",
            sharedPortfolioId: "main",
            acceptUnknownDms: true,
            chatEmailNotificationsEnabled: false,
            updatedAt: "2026-04-01T00:00:00.000Z",
          },
        });
      },
    );

    const profile = await apiClient.updateAccountProfile({
      username: "renamed",
      name: "Renamed User",
      profilePublic: true,
      sharedPortfolioId: "main",
      acceptUnknownDms: true,
      chatEmailNotificationsEnabled: false,
    });

    expect(new URL(requestedUrl).pathname).toBe("/account/profile");
    expect(JSON.parse(requestedBody)).toEqual({
      username: "renamed",
      name: "Renamed User",
      profilePublic: true,
      sharedPortfolioId: "main",
      acceptUnknownDms: true,
      chatEmailNotificationsEnabled: false,
    });
    expect(profile.username).toBe("renamed");
    expect(apiClient.getCurrentUser()?.username).toBe("renamed");
    expect(apiClient.getCurrentUser()?.plan).toBe("pro");
    expect(apiClient.getCurrentUser()?.chatEmailNotificationsEnabled).toBe(
      false,
    );
  });
});

describe("apiClient command assist", () => {
  test("fits argument values inside the server caps", async () => {
    let sent: AssistCommandDescriptor[] = [];
    apiClient.setSessionToken("session-token");
    apiClient.restoreCachedUser(verifiedUser);
    globalThis.fetch = mockFetch(async (_input, init) => {
      sent = (JSON.parse(String(init?.body)) as { commands: AssistCommandDescriptor[] }).commands;
      return Response.json({ candidates: [] });
    });
    const values = (count: number) => Array.from({ length: count }, (_, index) => ({
      value: `v${index}`,
      label: `Value ${index}`,
    }));

    await apiClient.assistCommand("switch theme", [
      {
        prefix: "TH",
        name: "Change Theme",
        arg: {
          kind: "text",
          // One over the cap, but the value too long to run is dropped before counting.
          options: [{ value: "amber", label: "A".repeat(80) }, { value: "x".repeat(41), label: "Long" }, ...values(ASSIST_ARG_OPTION_LIMIT - 1)],
        },
      },
      { prefix: "CTM", name: "Futures Curve", arg: { kind: "text", optional: true, options: values(ASSIST_ARG_OPTION_LIMIT + 1) } },
    ]);

    const [theme, curve] = sent;
    expect(ASSIST_ARG_OPTION_LIMIT).toBe(128);
    expect(theme?.arg?.options).toHaveLength(ASSIST_ARG_OPTION_LIMIT);
    expect(theme?.arg?.options?.[0]).toEqual({ value: "amber", label: "A".repeat(60) });
    expect(theme?.arg?.options?.some((option) => option.value.length > 40)).toBe(false);
    // A cut list would read as the whole set, so an oversized one is not sent.
    expect(curve?.arg).toEqual({ kind: "text", optional: true });
  });

  test("passes a 76-value list, the size of CTM's roots, through unchanged", async () => {
    let sent: AssistCommandDescriptor[] = [];
    apiClient.setSessionToken("session-token");
    apiClient.restoreCachedUser(verifiedUser);
    globalThis.fetch = mockFetch(async (_input, init) => {
      sent = (JSON.parse(String(init?.body)) as { commands: AssistCommandDescriptor[] }).commands;
      return Response.json({ candidates: [] });
    });
    const roots = Array.from({ length: 76 }, (_, index) => ({ value: `R${index}`, label: `R${index} Root ${index}` }));

    await apiClient.assistCommand("copper curve", [
      { prefix: "CTM", name: "Futures Curve", arg: { kind: "text", optional: true, options: roots } },
    ]);

    expect(sent[0]?.arg).toEqual({ kind: "text", optional: true, options: roots });
  });

  test("passes the caller's log choice through, false included", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    apiClient.setSessionToken("session-token");
    apiClient.restoreCachedUser(verifiedUser);
    globalThis.fetch = mockFetch(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ candidates: [], searchId: "search-1" });
    });

    await apiClient.assistCommand("gamestop options", []);
    const logged = await apiClient.assistCommand("gamestop options", [], { log: true });
    await apiClient.assistCommand("gamestop options", [], { log: false });

    expect(logged.searchId).toBe("search-1");
    // The server keeps a query unless told not to, so false must go out.
    expect(bodies.map((body) => "log" in body ? body.log : "absent")).toEqual(["absent", true, false]);
  });
});

describe("apiClient command search report", () => {
  test("sends only with a session, fits the server caps, and never throws", async () => {
    const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
    let fail = false;
    globalThis.fetch = mockFetch(async (input, init) => {
      if (fail) throw new Error("offline");
      sent.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)) });
      return new Response(null, { status: 204 });
    });
    const report = {
      query: `  new\nchat   ${"pane ".repeat(60)}`,
      outcome: "chosen" as const,
      choice: {
        kind: "a-kind-much-longer-than-the-server-takes",
        label: "L".repeat(130),
        input: "CHAT #general",
        rank: 512,
        category: "Ask AI",
        fromAssist: true,
      },
      appVersion: "1.2.3",
    };

    apiClient.reportCommandSearch(report);
    await Bun.sleep(0);
    expect(sent).toEqual([]);

    apiClient.setSessionToken("session-token");
    apiClient.reportCommandSearch(report);
    apiClient.reportCommandSearch({ ...report, query: "nvda", searchId: "search-1", outcome: "dismissed" });
    await Bun.sleep(0);
    expect(sent.map((request) => request.path)).toEqual(["/assist/searches", "/assist/searches"]);
    const [chosen, dismissed] = sent.map((request) => request.body);
    expect(chosen?.query).toBe(`new chat ${"pane ".repeat(60)}`.slice(0, 200));
    expect(chosen?.choice).toEqual({
      kind: "a-kind-much-longer-than-the-server-takes".slice(0, 24),
      label: "L".repeat(120),
      input: "CHAT #general",
      rank: 200,
      category: "Ask AI",
      fromAssist: true,
    });
    // A dismissal names no row.
    expect(dismissed).toEqual({ query: "nvda", searchId: "search-1", outcome: "dismissed", appVersion: "1.2.3" });

    fail = true;
    expect(() => apiClient.reportCommandSearch(report)).not.toThrow();
    await Bun.sleep(0);
  });
});

describe("apiClient reads kept for Gloom Pro", () => {
  const ACCOUNTS = {
    "signed out": null,
    Free: { ...verifiedUser, plan: "free", effectivePlan: "free", tier: "free" },
    Plus: { ...verifiedUser, plan: "plus", effectivePlan: "free", tier: "plus" },
    Pro: { ...verifiedUser, plan: "pro", effectivePlan: "pro", tier: "pro" },
  } as const;
  const KEPT_FOR_PRO = { error: "pro_required", message: "This research requires Gloom Pro." };
  const signIn = (account: (typeof ACCOUNTS)[keyof typeof ACCOUNTS]) => {
    apiClient.setSessionToken(account ? "plan-session" : null);
    apiClient.restoreCachedUser(account);
  };
  /** Answers each read of KPIS in turn, repeating the last; returns the read's outcome and how often it was asked. */
  const readKpis = async (...answers: Array<[status: number, body: unknown]>) => {
    jest.useFakeTimers();
    let asked = 0;
    setCloudApiFetchTransport(mockFetch(async () => {
      const [status, body] = answers[Math.min(asked, answers.length - 1)]!;
      asked += 1;
      return Response.json(body, { status });
    }));
    let settled = false;
    const read = apiClient.getCloudCompanyKpis("AAPL").then(
      (data) => ({ data, error: null }),
      (error: unknown) => ({ data: null, error }),
    ).finally(() => { settled = true; });
    for (let turn = 0; turn < 50 && !settled; turn += 1) {
      await Promise.resolve();
      jest.advanceTimersByTime(100);
    }
    jest.useRealTimers();
    return { ...await read, asked };
  };

  test("a refusal for want of Pro is the Pro wall below Pro and never one for an account that has it", async () => {
    const walls = { "signed out": "sign-in", Free: "pro", Plus: "pro", Pro: null } as const;
    for (const name of ["signed out", "Free", "Plus", "Pro"] as const) {
      signIn(ACCOUNTS[name]);
      const { error, asked } = await readKpis([403, KEPT_FOR_PRO]);
      // The code never reaches the reader, and a pane that kept only the words still knows the refusal.
      expect((error as Error).message, name).toBe("This research requires Gloom Pro.");
      expect(isProRefusalText((error as Error).message), name).toBe(true);
      const access = resolvePlanAccess(ACCOUNTS[name]);
      expect(refusalWall(error, access), name).toBe(walls[name]);
      expect(refusalWall(new Error("The read failed", { cause: error }), access), name).toBe(walls[name]);
      // A report's lock asks a signed-out reader for Pro too, never to confirm an email.
      expect(refusedLock(error), name).toEqual({ gate: name === "signed out" ? "sign-in" : "pro" });
      expect(asked, name).toBe(name === "Pro" ? 2 : 1);
    }
  });

  test("an account that has Pro reads on when its session was refused for a moment", async () => {
    signIn(ACCOUNTS.Pro);
    expect(await readKpis([403, KEPT_FOR_PRO], [200, { kpis: [] }])).toEqual({ data: { kpis: [] } as never, error: null, asked: 2 });
  });

  test("other refusals keep their own walls, whatever the plan", async () => {
    const refusals = [
      [401, { message: "Unauthorized" }, "sign-in", { gate: "sign-in" }],
      [402, { message: "Payment required" }, "pro", { gate: "pro" }],
      [403, { message: "Email not verified" }, "verify-email", { gate: "sign-in", verifyEmail: true }],
      [403, { error: "forbidden", message: "Not yours" }, "verify-email", { gate: "sign-in", verifyEmail: true }],
      [500, KEPT_FOR_PRO, null, null],
    ] as const;
    for (const [status, body, wall, lock] of refusals) for (const [name, account] of Object.entries(ACCOUNTS)) {
      signIn(account);
      const { error, asked } = await readKpis([status, body]);
      expect(refusalWall(error, resolvePlanAccess(account)), `${status} ${name}`).toBe(wall);
      expect(refusedLock(error), `${status} ${name}`).toEqual(lock);
      if (status < 500) expect(asked, `${status} ${name}`).toBe(1);
    }
  });

  test("signed out, only a function a free account opens offers the sign-up", async () => {
    signIn(null);
    const diagnosticAsk = async (symbol: string, status: number, body: unknown) => {
      setCloudApiFetchTransport(mockFetch(async () => Response.json(body, { status })));
      const error = await apiClient.getCloudEquityDiagnostic(symbol, "NASDAQ").then(() => null, (failure: unknown) => failure);
      expect(refusalWall(error, resolvePlanAccess(null)), symbol).toBe("sign-in");
      return signedOutAsk("equity-diagnostic", { placement: "diag-signin", pro: refusedForPro(error) });
    };
    // DIAG's sample asks for an account alone; the service keeps any other company for Pro.
    expect(await diagnosticAsk("NVDA", 401, { message: "Unauthorized" })).toEqual({ pro: false, signUp: "Sign up free" });
    expect(await diagnosticAsk("AAPL", 403, KEPT_FOR_PRO)).toEqual({ pro: true, signUp: "Review Pro" });
    // KPIS asks for Pro however its pane words the wall; GUID opens with a free account.
    expect(signedOutAsk("company-kpis", { placement: "company-kpis-signin" })).toEqual({ pro: true, signUp: "Review Pro" });
    expect(signedOutAsk("estimate-revisions", { placement: "estimate-revisions-signin" })).toEqual({ pro: false, signUp: "Sign up free" });
  });

  test("a refusal outlasts a later failure, and never lands on the next company", async () => {
    const free = resolvePlanAccess(ACCOUNTS.Free);
    let drawn = 0;
    const refusals = trackRefusals(() => { drawn += 1; });
    const wall = (question: string) => refusalWall(refusals.refusalOf(question), free);
    const fails = async (error: unknown) => { await expect(refusals.guard(Promise.reject(error))).rejects.toBe(error); };
    const refused = new ApiRequestError("This research requires Gloom Pro.", 403, undefined, "pro_required");
    const others = [new ApiRequestError("Unavailable", 500), new ApiRequestError("Not found", 404), new DOMException("Aborted", "AbortError")];

    expect(wall("AAPL")).toBeNull();
    for (const error of others) await fails(error);
    expect([wall("AAPL"), drawn]).toEqual([null, 0]);
    await fails(refused);
    for (const error of others) await fails(error);
    expect([wall("AAPL"), drawn]).toEqual(["pro", 1]);

    // AAPL's second read is still out when the pane moves on, and is refused after it.
    const late = Promise.withResolvers<never>();
    const read = refusals.guard(late.promise);
    expect(wall("NVDA")).toBeNull();
    late.reject(refused);
    await expect(read).rejects.toBe(refused);
    expect(wall("NVDA")).toBeNull();
    // Back on AAPL the service is asked again rather than remembered.
    expect(wall("AAPL")).toBeNull();
  });

  test("a refusal in general words never makes another failure with the same words one", async () => {
    signIn(null);
    for (const [words, status] of [["Forbidden", 403], ["Not found", 404], ["Pro forma figures are missing", 500]] as const) {
      const { error } = await readKpis([403, { error: "pro_required", message: words }]);
      expect(refusalWall(error, resolvePlanAccess(null)), words).toBe("sign-in");
      expect(isProRefusalText((error as Error).message), words).toBe(true);
      const { error: unrelated } = await readKpis([status, { message: words }]);
      expect((unrelated as Error).message).toBe(words);
      expect(isProRefusalText(words), words).toBe(false);
    }
    // A route that asks for Pro in its own words keeps them.
    const own = "Supply chain research requires Gloom Pro. Try SPLC NVDA for a preview.";
    const { error } = await readKpis([403, { error: "pro_required", message: own }]);
    expect((error as Error).message).toBe(own);
    expect(isProRefusalText(own)).toBe(true);
  });
});

test("a revenue breakdown asks for reported periods where companies abroad publish them, and never for a US listing", async () => {
  const asked: URLSearchParams[] = [];
  globalThis.fetch = mockFetch(async (input) => {
    asked.push(new URL(String(input)).searchParams);
    return Response.json({});
  });
  const listings: [symbol: string, exchange?: string][] = [
    ["2330", "TWSE"], ["6488:TWO"], ["8035", "JPX"], ["BANKBARODA", "NSE"], ["532134", "BSE"], ["SAP", "XETR"], ["SHEL:LSE"], ["0002", "HKEX"],
    ["AAPL", "NASDAQ"], ["TSM", "NYSE"], ["AAPL"], ["RY", "TSX"],
  ];
  for (const [symbol, exchange] of listings) await apiClient.getCloudRevenueBreakdown(symbol, "segment", { exchange, name: "Company" });
  for (const query of asked) expect(query.get("filings")).toBe(query.has("periods") ? "extended" : null);
  expect(asked.map((query) => [query.get("symbol"), query.get("exchange"), query.get("periods")])).toEqual([
    ["2330", "TWSE", "reported"], ["6488", "TPEX", "reported"], ["8035", "JPX", "reported"], ["BANKBARODA", "NSE", "reported"],
    ["532134", "BSE", "reported"], ["SAP", "XETRA", "reported"], ["SHEL", "LSE", "reported"], ["0002", "HKEX", "reported"],
    ["AAPL", null, null], ["TSM", null, null], ["AAPL", null, null], ["RY", "TSX", null],
  ]);
});

describe("apiClient cloud news", () => {
  test("uses the existing /news route with backend ticker filters", async () => {
    let seenUrl = "";
    globalThis.fetch = mockFetch(async (input: Request | string | URL) => {
      seenUrl = String(input);
      return Response.json({ items: [], nextCursor: null });
    });

    const result = await apiClient.getCloudNews({
      feed: "ticker",
      ticker: "AAPL",
      exchange: "NASDAQ",
      tickerTier: "primary",
      limit: 25,
      topics: ["earnings", "mna"],
      sectors: ["information_technology"],
      regions: ["HK", "JP"],
      minImportance: 60,
      breaking: false,
      since: new Date("2026-04-01T00:00:00.000Z"),
      cursor: "cursor-1",
    });

    const url = new URL(seenUrl);
    expect(url.pathname).toBe("/news");
    expect(url.searchParams.get("feed")).toBe("ticker");
    expect(url.searchParams.get("tickers")).toBe("AAPL:XNAS");
    expect(url.searchParams.get("tickerTier")).toBe("primary");
    expect(url.searchParams.get("limit")).toBe("25");
    expect(url.searchParams.get("topics")).toBe("earnings,mna");
    expect(url.searchParams.get("sectors")).toBe("information_technology");
    expect(url.searchParams.get("regions")).toBe("HK,JP");
    expect(url.searchParams.get("minImportance")).toBe("60");
    expect(url.searchParams.get("breaking")).toBe("false");
    expect(url.searchParams.get("since")).toBe("2026-04-01T00:00:00.000Z");
    expect(url.searchParams.get("cursor")).toBe("cursor-1");
    expect(result).toEqual({ items: [], nextCursor: null });
  });
});

describe("apiClient IPO calendar", () => {
  test("asks for the default window with no params and sends only the filters given", async () => {
    const seen: URL[] = [];
    globalThis.fetch = mockFetch(async (input: Request | string | URL) => {
      seen.push(new URL(String(input)));
      return Response.json({ asOf: "2026-09-29T00:00:00Z", deals: [], sources: [] });
    });

    expect(await apiClient.getCloudIpoCalendar()).toEqual({ asOf: "2026-09-29T00:00:00Z", deals: [], sources: [] });
    expect(seen[0]!.pathname).toBe("/cloud/ipo/calendar");
    expect(seen[0]!.search).toBe("");

    await apiClient.getCloudIpoCalendar({ region: "apac", status: undefined, from: "2026-10-01" });
    expect(seen[1]!.search).toBe("?region=apac&from=2026-10-01");

    // Several stages go as one comma-separated status, which the server splits (live on 2026-12-01: 6157, postponed).
    await apiClient.getCloudIpoCalendar({ status: ["filed", "postponed", "withdrawn"], q: "6157" });
    expect(seen[2]!.searchParams.get("status")).toBe("filed,postponed,withdrawn");
    expect(seen[2]!.searchParams.getAll("status")).toHaveLength(1);
  });
});

describe("apiClient document search", () => {
  test("builds the search query from filters and omits empty ones", async () => {
    let seenUrl = "";
    globalThis.fetch = mockFetch(async (input: Request | string | URL) => {
      seenUrl = String(input);
      return Response.json({
        hits: [],
        total: 0,
        countCapped: false,
        hasMore: false,
        nextOffset: 0,
        tookMs: 3,
      });
    });

    await apiClient.searchCloudDocuments({
      query: "  margin pressure  ",
      tickers: [" aapl ", "msft"],
      docTypes: ["transcript", "filing"],
      sources: [],
      from: "2026-01-01T00:00:00.000Z",
      sort: "newest",
      limit: 40,
      offset: 0,
    });

    const url = new URL(seenUrl);
    expect(url.pathname).toBe("/cloud/search");
    expect(url.searchParams.get("q")).toBe("margin pressure");
    expect(url.searchParams.get("tickers")).toBe("AAPL,MSFT");
    expect(url.searchParams.get("docTypes")).toBe("transcript,filing");
    expect(url.searchParams.get("from")).toBe("2026-01-01T00:00:00.000Z");
    expect(url.searchParams.get("sort")).toBe("newest");
    expect(url.searchParams.get("limit")).toBe("40");
    expect(url.searchParams.has("sources")).toBe(false);
    expect(url.searchParams.has("to")).toBe(false);
    // Offset 0 is the first page; sending it only lengthens the cache key.
    expect(url.searchParams.has("offset")).toBe(false);
    // Counting is the server default, so only opting out travels.
    expect(url.searchParams.has("count")).toBe(false);

    await apiClient.searchCloudDocuments({
      query: "margin",
      limit: 3,
      count: false,
    });
    expect(new URL(seenUrl).searchParams.get("count")).toBe("false");
  });

  test("accepts a saved-search write with or without an envelope", async () => {
    const record = {
      id: "saved-1",
      name: "margin pressure",
      query: "margin pressure",
      filters: {},
      alertEnabled: true,
      alertChannels: ["email"],
      lastRunAt: null,
      lastMatchAt: null,
      matchCount: 0,
      createdAt: "2026-05-01T00:00:00.000Z",
    };

    globalThis.fetch = mockFetch(async () =>
      Response.json({ search: record }),
    );
    expect(
      (
        await apiClient.createCloudSavedSearch({
          name: record.name,
          query: record.query,
        })
      ).id,
    ).toBe("saved-1");

    globalThis.fetch = mockFetch(async () => Response.json(record));
    expect(
      (
        await apiClient.updateCloudSavedSearch("saved-1", {
          alertEnabled: false,
        })
      ).id,
    ).toBe("saved-1");

    globalThis.fetch = mockFetch(async () => Response.json({}));
    await expect(
      apiClient.updateCloudSavedSearch("saved-1", { alertEnabled: false }),
    ).rejects.toThrow("missing a record");
  });

  test("debt maturities ignores a 10-Q that is not newer than a debt-free 10-K while keeping a newer 10-Q", async () => {
    const makeQuarter = (asOf: string, filed: string, accn: string): DebtQuarter => ({
      asOf,
      filed,
      accession: accn,
      form: "10-Q",
      currency: "USD",
      filingUrl: `https://www.sec.gov/Archives/edgar/data/1933414/${accn.replace(/-/g, "")}-index.htm`,
      current: {
        tag: "SecuredDebtCurrent",
        unit: "USD",
        start: null,
        end: asOf,
        value: 25_000_000,
        filed,
        accession: accn,
        form: "10-Q",
      },
      noncurrent: {
        tag: "SecuredLongTermDebt",
        unit: "USD",
        start: null,
        end: asOf,
        value: 73_273_000,
        filed,
        accession: accn,
        form: "10-Q",
      },
    });
    const baseDebtFree: DebtMaturitiesPayload = {
      version: 3,
      symbol: "MLYS",
      cik: "0001933414",
      entityName: "Mineralys Therapeutics, Inc.",
      taxonomy: "us-gaap",
      status: "unavailable",
      fetchedAt: "2026-12-06T00:00:00Z",
      asOf: null,
      source: {
        name: "SEC EDGAR company facts",
        url: "https://www.sec.gov/Archives/edgar/data/1933414/000193341426000010/R2.htm",
        cadence: "Annual 10-K / 20-F",
      },
      latest: null,
      debtFree: true,
      debtFreeEvidence: {
        asOf: "2025-12-31",
        filed: "2026-03-10",
        accession: "0001933414-26-000010",
        form: "10-K",
        currency: "USD",
        filingUrl: "https://www.sec.gov/Archives/edgar/data/1933414/000193341426000010-index.htm",
      },
      history: [],
      warnings: [],
    };
    const olderQuarter = makeQuarter("2025-09-30", "2025-11-05", "0001933414-25-000101");
    const newerQ = makeQuarter("2026-09-30", "2026-11-04", "0001933414-26-000144");

    // Older 10-Q must NOT outrank a newer debt-free 10-K in either client validation or model selection.
    const withOlder: DebtMaturitiesPayload = { ...baseDebtFree, latestQuarter: olderQuarter };
    expect(newerQuarter(withOlder)).toBeNull();
    expect(debtNewestAsOf(withOlder)).toBe("2025-12-31");
    expect(debtNewestForm(withOlder)).toBe("10-K");
    const validatedOlder = await fetchDebtMaturities("MLYS", {
      getCloudDebtMaturities: async () => withOlder,
    });
    expect(validatedOlder.latestQuarter).toBeUndefined();

    // Newer 10-Q (asOf > debtFreeEvidence.asOf) IS kept.
    const withNewer: DebtMaturitiesPayload = { ...baseDebtFree, latestQuarter: newerQ };
    expect(newerQuarter(withNewer)?.asOf).toBe("2026-09-30");
    expect(debtNewestAsOf(withNewer)).toBe("2026-09-30");
    expect(debtNewestForm(withNewer)).toBe("10-Q");
    const validatedNewer = await fetchDebtMaturities("MLYS", {
      getCloudDebtMaturities: async () => withNewer,
    });
    expect(validatedNewer.latestQuarter?.asOf).toBe("2026-09-30");
  });
});
