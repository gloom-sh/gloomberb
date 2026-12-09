import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiRequestError } from "../../api-client/errors";
import { AppPersistence } from "../../data/app-persistence";
import { createPluginPersistence } from "../../plugins/plugin-persistence";
import {
  createRemoteBrokerAdapter,
  getBrokerRemoteClient,
  setBrokerRemoteClient,
  type BrokerRemoteClient,
} from "../remote-broker-adapter";
import { subscribeTradingStatus } from "../../plugins/builtin/broker/broker-trading/pane-model";
import type { AppConfig, BrokerInstanceConfig } from "../../types/config";
import type { BrokerAdapter, BrokerConnectionStatus } from "../../types/broker";
import { createSignedInBrokerAdapter as createAdapter, type SignedInBrokerAdapterDeps } from "./adapter";
import type { SignedInBroker } from "./client";
import { connectSignedInBrokerProfile, reconnectSignedInBrokerProfile } from "./connect";

const IBKR: SignedInBroker = {
  id: "ibkr",
  name: "Interactive Brokers",
  capabilities: { history: true, executions: false, orders: false, singleConnection: true },
};

// Synced from another device: the broker is only in connectionMode.
const instance: BrokerInstanceConfig = { id: "ibkr-main", brokerType: "signed-in", label: "IBKR", connectionMode: "ibkr", config: {} };

function createSignedInBrokerAdapter(deps: Partial<SignedInBrokerAdapterDeps>) {
  const { signal } = new AbortController();
  return createAdapter({ getSessionSignal: () => signal, ...deps });
}

function adapterAnswering(answer: (path: string) => unknown, brokers: SignedInBroker[] = [IBKR]) {
  const requests: string[] = [];
  const adapter = createSignedInBrokerAdapter({
    request: async <T,>(broker: string, path: string) => {
      requests.push(`${broker}${path}`);
      const result = answer(path);
      if (result instanceof Error) throw result;
      return result as T;
    },
    findBroker: (id) => brokers.find((broker) => broker.id === id) ?? null,
    refreshBrokers: async () => {},
    now: () => 1_000,
  });
  return { adapter, requests };
}

describe("signedInBrokerAdapter", () => {
  test("a replacement session cannot join or reuse a previous account's broker reads", async () => {
    let session = new AbortController();
    const oldSession = session;
    const lateRead = Promise.withResolvers<unknown>();
    const requests: AbortSignal[] = [];
    const adapter = createSignedInBrokerAdapter({
      getSessionSignal: () => session.signal,
      request: async <T,>(_broker: string, path: string, options?: { signal?: AbortSignal }) => {
        if (path === "") return { broker: "ibkr", status: "connected", scopes: ["read"], canTrade: false, accountIds: [] } as T;
        requests.push(options!.signal!);
        if (requests.length === 2) return await lateRead.promise as T;
        const accountId = requests.length === 1 ? "account-a" : "account-b";
        return { accounts: [{ accountId }], positions: [] } as T;
      },
    });
    expect(await adapter.listAccounts!(instance)).toEqual([{ accountId: "account-a" }]);
    const cached = adapter.listAccounts!(instance);
    const pending = adapter.importPortfolioSnapshot!(instance);
    const cachedOutcome = cached.catch((error: unknown) => error);
    const pendingOutcome = pending.catch((error: unknown) => error);
    oldSession.abort();
    session = new AbortController();

    expect(requests[1]?.aborted).toBe(true);
    expect(await adapter.listAccounts!(instance)).toEqual([{ accountId: "account-b" }]);
    lateRead.resolve({ accounts: [{ accountId: "account-a" }], positions: [] });
    expect(await cachedOutcome).toMatchObject({ name: "AbortError" });
    expect(await pendingOutcome).toMatchObject({ name: "AbortError" });
    expect(await adapter.listAccounts!(instance)).toEqual([{ accountId: "account-b" }]);
    expect(requests.map((signal) => signal.aborted)).toEqual([true, true, false]);
  });

  test("rejects explicit ownership from a different session before caching a snapshot", async () => {
    let owner = "account-a";
    const requests: string[] = [];
    const adapter = createSignedInBrokerAdapter({
      getSessionAccountId: () => "account-b",
      request: async <T,>(_broker: string, path: string) => {
        requests.push(path);
        return (path === "/snapshot"
          ? { accounts: [{ accountId: "U123", cloudAccountId: owner }, { accountId: "U456" }], positions: [] }
          : { status: "connected" }) as T;
      },
    });

    await expect(adapter.importPortfolioSnapshot!(instance)).rejects.toThrow("The broker returned accounts for a different session.");
    expect(requests).toEqual(["/snapshot"]);
    owner = "account-b";
    expect(await adapter.listAccounts!(instance)).toEqual([
      { accountId: "U123", cloudAccountId: "account-b" },
      { accountId: "U456", cloudAccountId: "account-b" },
    ]);
    expect(requests).toEqual(["/snapshot", "/snapshot", ""]);
  });

  test("says what to do for each failure and keeps the last result as the profile's status", async () => {
    const cases: Array<[number, string, { needsSignIn?: true }]> = [
      [401, "Sign in to Gloom first, then connect Interactive Brokers.", { needsSignIn: true }],
      [404, "Interactive Brokers needs you to sign in again. Press Connect in Brokers.", { needsSignIn: true }],
      [502, "Interactive Brokers is not responding. Try again shortly.", {}],
    ];
    for (const [status, message, signIn] of cases) {
      const { adapter, requests } = adapterAnswering(() => new ApiRequestError("upstream", status));
      let notified = 0;
      adapter.subscribeStatus!(instance, () => { notified += 1; });
      await expect(adapter.importPortfolioSnapshot!(instance)).rejects.toThrow(message);
      expect(requests).toEqual(["ibkr/snapshot"]);
      expect(adapter.getStatus!(instance)).toEqual({ state: "error", message, mode: "Sign in", ...signIn, updatedAt: 1_000 });
      expect(notified).toBe(1);
    }
  });

  test("a sign-in the broker ended shows Gloom's own message, without its error code", async () => {
    const message = "Interactive Brokers needs you to sign in again: Authorization grant has expired, re-authentication required. Reconnect it in Gloom.";
    const shapes = [
      // As the request client builds it: the body in `details`, the code appended to the message.
      new ApiRequestError(`${message} reauth_required`, 409, undefined, "reauth_required", { error: "reauth_required", message }),
      new ApiRequestError(`${message} reauth_required`, 409, undefined, "reauth_required"),
    ];
    for (const error of shapes) {
      const { adapter } = adapterAnswering(() => error);
      await expect(adapter.importPortfolioSnapshot!(instance)).rejects.toThrow(message);
      expect(adapter.getStatus!(instance)).toMatchObject({ state: "error", message, needsSignIn: true });
    }

    // A 409 that says nothing keeps the app's own guidance.
    const { adapter } = adapterAnswering(() => new ApiRequestError("", 409));
    await expect(adapter.importPortfolioSnapshot!(instance)).rejects.toThrow("Interactive Brokers needs you to sign in again. Press Connect in Brokers.");
  });

  test("connect says why the broker ended the sign-in, and still works against a server that does not", async () => {
    const connection = (lastError?: string | null) => ({ status: "reauth_required", ...(lastError === undefined ? {} : { lastError }) });
    const reasons: Array<[ReturnType<typeof connection>, string]> = [
      [connection("invalid_grant: Authorization grant has expired, re-authentication required"), "Interactive Brokers needs you to sign in again: Authorization grant has expired, re-authentication required. Press Connect in Brokers."],
      [connection("The broker refused the refresh."), "Interactive Brokers needs you to sign in again: The broker refused the refresh. Press Connect in Brokers."],
      // IBKR keeps one AI app per account; another one connected to it ended Gloom's grant.
      [connection("invalid_grant: Invalid authorization status"), "Interactive Brokers disconnected Gloom, most often because another AI app was connected to the same account, and Interactive Brokers allows one at a time. Press Connect in Brokers."],
      [connection(null), "Press Connect in Brokers to sign in to Interactive Brokers."],
      [connection(), "Press Connect in Brokers to sign in to Interactive Brokers."],
    ];
    for (const [answer, message] of reasons) {
      const { adapter } = adapterAnswering(() => answer);
      await expect(adapter.connect!(instance)).rejects.toThrow(message);
      expect(adapter.getStatus!(instance)).toMatchObject({ state: "error", message, needsSignIn: true });
    }
  });

  test("a successful call marks the profile connected, and an unsupported route is an empty answer", async () => {
    const { adapter } = adapterAnswering((path) => path === "/snapshot"
      ? { accounts: [{ accountId: "U123", name: "U123", source: "cloud" }], positions: [], fetchedAt: 1 }
      : new ApiRequestError("Interactive Brokers does not support this in Gloom.", 422, undefined, "unsupported"));
    expect(adapter.getStatus!(instance).state).toBe("disconnected");
    expect(await adapter.listAccounts!(instance)).toEqual([{ accountId: "U123", name: "U123", source: "cloud" }]);
    expect(await adapter.listExecutions!(instance)).toEqual([]);
    expect(await adapter.listOpenOrders!(instance)).toEqual([]);
    expect(await adapter.getPortfolioPerformance!(instance, "U123")).toBeNull();
    expect(adapter.getStatus!(instance)).toMatchObject({ state: "connected", mode: "Sign in" });
  });

  test("a broker tool that failed is an error, not an empty answer", async () => {
    const message = "Interactive Brokers could not complete the request.";
    const { adapter } = adapterAnswering(() => new ApiRequestError(message, 422, undefined, "tool_error"));
    await expect(adapter.listOpenOrders!(instance)).rejects.toThrow(message);
    await expect(adapter.listExecutions!(instance)).rejects.toThrow(message);
    await expect(adapter.getPortfolioPerformance!(instance, "U123")).rejects.toThrow(message);
    expect(adapter.getStatus!(instance)).toMatchObject({ state: "error", message });
  });

  test("falls back to the profile label while the connector list is unknown", async () => {
    const { adapter } = adapterAnswering(() => new ApiRequestError("gone", 502), []);
    expect(adapter.describeInstance!(instance)).toEqual({ brokerName: "IBKR", method: "Sign in" });
    expect(adapter.portfolioBrokerId!(instance)).toBe("ibkr");
    await expect(adapter.importPositions(instance)).rejects.toThrow("IBKR is not responding. Try again shortly.");
  });
});

describe("signedInBrokerAdapter, direct orders (SnapTrade)", () => {
  const createTradingAdapter = (deps: Partial<SignedInBrokerAdapterDeps>) => (
    createSignedInBrokerAdapter({ getSessionAccountId: () => "cloud-account", ...deps })
  );
  const SNAPTRADE: SignedInBroker = {
    id: "snaptrade",
    name: "SnapTrade",
    description: "Brokerages you link in SnapTrade",
    capabilities: { history: false, executions: true, orders: { mode: "direct", types: ["MKT", "LMT"], tif: ["DAY", "GTC"] }, singleConnection: false },
  };
  const profile: BrokerInstanceConfig = { id: "snap-main", brokerType: "signed-in", label: "SnapTrade", connectionMode: "snaptrade", config: {} };
  const optedIn = (adapter: BrokerAdapter, target = profile): BrokerInstanceConfig => (
    { ...target, config: { ...target.config, ...adapter.getTradingConfigUpdate!(target, true) } }
  );
  const order = {
    brokerInstanceId: "snap-main",
    accountId: "acct-1",
    contract: { brokerId: "signed-in", brokerInstanceId: "snap-main", symbol: "AAPL", secType: "STK", currency: "USD" },
    action: "BUY" as const,
    orderType: "LMT" as const,
    quantity: 3,
    limitPrice: 231.5,
    tif: "DAY",
  };
  const placed = {
    orderId: 7, brokerOrderId: "66844501", accountId: "acct-1", status: "PENDING_NEW", action: "BUY", orderType: "LMT",
    quantity: 3, filled: 0, remaining: 3, limitPrice: 231.5, tif: "DAY", updatedAt: 1, contract: { brokerId: "snaptrade", symbol: "AAPL" },
  };

  function snaptrade(answer: (method: string, path: string, body: unknown) => unknown, now = () => 1_000) {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const adapter = createTradingAdapter({
      request: async <T,>(_broker: string, path: string, options: { method?: string; body?: unknown } = {}) => {
        const method = options.method ?? "GET";
        calls.push({ method, path, body: options.body });
        const result = answer(method, path, options.body);
        if (result instanceof Error) throw result;
        return result as T;
      },
      findBroker: (id) => (id === "snaptrade" ? SNAPTRADE : null),
      refreshBrokers: async () => {},
      now,
    });
    return { adapter, calls };
  }

  const connection = (canTrade: boolean) => ({ broker: "snaptrade", status: "connected", scopes: canTrade ? ["read", "trade"] : ["read"], canTrade, accountIds: [] });

  test("the ticket opens only for a grant with trade, on a profile with trading switched on", async () => {
    for (const [grant, tradingEnabled, enabled] of [[true, true, true], [false, true, false], [true, false, false]] as const) {
      const { adapter } = snaptrade((_method, path) => (path === "" ? connection(grant) : []));
      await adapter.connect!(profile);
      const capabilities = adapter.getTradingCapabilities!(tradingEnabled ? optedIn(adapter) : profile);
      expect(capabilities).toMatchObject({ enabled, orderTypes: ["MKT", "LMT"], tif: ["DAY", "GTC"], modify: true, cancel: true });
      if (!grant) expect(capabilities.disabledReason).toBe("SnapTrade is connected read-only. Connect it again in Brokers to allow trading.");
    }
    // A review-mode broker never opens the shared ticket.
    expect(createSignedInBrokerAdapter({ findBroker: () => IBKR }).getTradingCapabilities!(instance)).toMatchObject({ enabled: false, orderTypes: [] });
  });

  test("a trade-granted signed-in profile gets a working ticket after add/sync and after renew without calling connect()", async () => {
    let serverCanTrade = true;
    let catalogReady = false;
    const IBKR_DIRECT: SignedInBroker = {
      id: "ibkr",
      name: "Interactive Brokers",
      capabilities: { history: true, executions: true, orders: { mode: "direct", types: ["MKT", "LMT"], tif: ["DAY", "GTC"] }, singleConnection: true },
    };
    const brokers = [SNAPTRADE, IBKR_DIRECT];
    const adapter = createTradingAdapter({
      request: async <T,>(broker: string, path: string) => {
        if (path === "") {
          return {
            broker,
            status: "connected",
            scopes: serverCanTrade ? ["read", "trade"] : ["read"],
            canTrade: serverCanTrade,
            accountIds: ["acct-1"],
            connectedAt: "2026-12-08T06:25:35Z",
            refreshedAt: null,
            syncedAt: "2026-12-08T06:33:00Z",
          } as T;
        }
        return { accounts: [{ accountId: "acct-1", name: "Main", currency: "USD" }], positions: [] } as T;
      },
      findBroker: (id) => (catalogReady ? brokers.find((broker) => broker.id === id) ?? null : null),
      refreshBrokers: async () => {},
      now: () => 1_000,
    });

    // Startup/add sync while catalog is still loading: grant is recorded and ready once catalog arrives.
    const config = { brokerInstances: [] as BrokerInstanceConfig[] } as AppConfig;
    const added = await connectSignedInBrokerProfile(SNAPTRADE, {
      getConfig: () => config,
      createBrokerInstance: async (brokerType, label, values) => {
        const created: BrokerInstanceConfig = {
          id: "snap-added",
          brokerType,
          label,
          connectionMode: String(values.connectionMode),
          config: values,
          enabled: true,
        };
        config.brokerInstances.push(created);
        return created;
      },
      enableBrokerInstance: async () => {},
      requestSignIn: async () => true,
      syncBrokerInstance: (instanceId) => adapter.importPortfolioSnapshot!(config.brokerInstances.find((entry) => entry.id === instanceId)!),
    });
    expect(added).not.toBeNull();
    catalogReady = true;

    // Newly added profile keeps the per-profile switch off, NOT the read-only grant notice.
    const offProfile = added!.instance;
    expect(adapter.getTradingCapabilities!(offProfile)).toMatchObject({
      enabled: false,
      disabledReason: "Trading is off for this profile.",
    });
    // Switching trading on for this profile opens the ticket immediately without restart.
    const onProfile = optedIn(adapter, offProfile);
    expect(adapter.getTradingCapabilities!(onProfile)).toMatchObject({ enabled: true });
    expect(adapter.getTradingCapabilities!(onProfile).disabledReason).toBeUndefined();

    // A renew or sync that drops trading immediately switches the open ticket to read-only and notifies listeners.
    let statusChanges = 0;
    const unsub = subscribeTradingStatus(adapter, onProfile, () => { statusChanges += 1; });
    try {
      serverCanTrade = false;
      await adapter.importPortfolioSnapshot!(onProfile);
      expect(statusChanges).toBe(1);
      expect(adapter.getTradingCapabilities!(onProfile)).toMatchObject({
        enabled: false,
        disabledReason: "SnapTrade is connected read-only. Connect it again in Brokers to allow trading.",
      });

      // A renew that newly grants trading immediately re-enables the open ticket and notifies listeners.
      serverCanTrade = true;
      await adapter.importPortfolioSnapshot!(onProfile);
      expect(statusChanges).toBe(2);
      expect(adapter.getTradingCapabilities!(onProfile)).toMatchObject({ enabled: true });
      expect(adapter.getTradingCapabilities!(onProfile).disabledReason).toBeUndefined();

      // A routine sync with an unchanged grant does not re-trigger trading status subscribers.
      await adapter.importPortfolioSnapshot!(onProfile);
      expect(statusChanges).toBe(2);
    } finally {
      unsub();
    }

    // Same root behavior for any other direct-order signed-in broker (e.g. IBKR).
    let ibkrProfile: BrokerInstanceConfig = {
      id: "ibkr-direct",
      brokerType: "signed-in",
      label: "Interactive Brokers",
      connectionMode: "ibkr",
      config: {},
    };
    await adapter.importPortfolioSnapshot!(ibkrProfile);
    ibkrProfile = optedIn(adapter, ibkrProfile);
    expect(adapter.getTradingCapabilities!(ibkrProfile)).toMatchObject({ enabled: true });
    expect(adapter.getTradingCapabilities!(ibkrProfile).disabledReason).toBeUndefined();
    serverCanTrade = false;
    await adapter.importPortfolioSnapshot!(ibkrProfile);
    expect(adapter.getTradingCapabilities!(ibkrProfile)).toMatchObject({
      enabled: false,
      disabledReason: "Interactive Brokers is connected read-only. Connect it again in Brokers to allow trading.",
    });
  });

  test("BR reconnect refreshes the server grant on renew (granting or dropping trading), even when snapshot sync fails", async () => {
    let serverCanTrade = false;
    let snapshotFails = false;
    const { adapter } = snaptrade((_method, path) => {
      if (path === "") return connection(serverCanTrade);
      if (snapshotFails) return new ApiRequestError("SnapTrade is busy with this account.", 503, 30_000, "rate_limited");
      return { accounts: [{ accountId: "acct-1", name: "Main", currency: "USD" }], positions: [] };
    });

    // Initial read-only sync.
    await adapter.importPortfolioSnapshot!(profile);
    expect(adapter.getTradingCapabilities!(profile)).toMatchObject({
      enabled: false,
      disabledReason: "SnapTrade is connected read-only. Connect it again in Brokers to allow trading.",
    });

    let statusChanges = 0;
    const tradingProfile = optedIn(adapter);
    const stopStatus = subscribeTradingStatus(adapter, profile, () => { statusChanges += 1; });
    try {
      // BR `c` renew newly grants trading; ticket unlocks immediately after reconnect + sync.
      const signInOptions: Array<{ broker: SignedInBroker; renew?: boolean; replace?: unknown }> = [];
      const firstReconnect = await reconnectSignedInBrokerProfile(profile, "SnapTrade", {
        resolveBroker: async () => SNAPTRADE,
        renew: true,
        requestSignIn: async (broker, options) => {
          signInOptions.push({ broker, ...options });
          serverCanTrade = true;
          return true;
        },
        connectBrokerProfile: (target) => adapter.connect!(target),
        syncBrokerInstance: () => adapter.importPortfolioSnapshot!(profile),
      });
      expect(firstReconnect.outcome).toBe("synced");
      expect(signInOptions).toEqual([{ broker: SNAPTRADE, renew: true, replace: null }]);
      expect(statusChanges).toBe(2);
      expect(adapter.getTradingCapabilities!(tradingProfile)).toMatchObject({ enabled: true });
      expect(adapter.getTradingCapabilities!(tradingProfile).disabledReason).toBeUndefined();

      // BR `c` renew drops trading while upstream snapshot is rate-limited: grant still flips immediately.
      snapshotFails = true;
      const dropReconnect = await reconnectSignedInBrokerProfile(profile, "SnapTrade", {
        resolveBroker: async () => SNAPTRADE,
        renew: true,
        requestSignIn: async () => {
          serverCanTrade = false;
          return true;
        },
        connectBrokerProfile: (target) => adapter.connect!(target),
        syncBrokerInstance: () => adapter.importPortfolioSnapshot!(profile),
      });
      expect(dropReconnect.outcome).toBe("sync-failed");
      expect(statusChanges).toBe(4);
      expect(adapter.getTradingCapabilities!(tradingProfile)).toMatchObject({
        enabled: false,
        disabledReason: "SnapTrade is connected read-only. Connect it again in Brokers to allow trading.",
      });
    } finally {
      stopStatus();
    }
  });

  test("desktop remote broker adapter mirrors the backend trading grant into the view's ticket", async () => {
    let serverCanTrade = true;
    const backendAdapter = createTradingAdapter({
      request: async <T,>(_broker: string, path: string) => {
        if (path === "") return connection(serverCanTrade) as T;
        return { accounts: [{ accountId: "acct-1", name: "Main", currency: "USD" }], positions: [] } as T;
      },
      findBroker: (id) => (id === "snaptrade" ? SNAPTRADE : null),
      refreshBrokers: async () => {},
      now: () => 1_000,
    });
    // Separate adapter instance in the desktop view process: connect/snapshot never run on it directly.
    const viewInnerAdapter = createSignedInBrokerAdapter({
      request: async () => { throw new Error("view adapter must not call network directly"); },
      findBroker: (id) => (id === "snaptrade" ? SNAPTRADE : null),
      refreshBrokers: async () => {},
      now: () => 1_000,
    });

    const remoteStatuses = new Map<string, BrokerConnectionStatus>();
    const remoteListeners = new Map<string, Set<() => void>>();
    const publishStatus = (instanceId: string) => {
      const next = backendAdapter.getStatus!(profile);
      remoteStatuses.set(instanceId, next);
      for (const listener of remoteListeners.get(instanceId) ?? []) listener();
    };
    const stopBackend = backendAdapter.subscribeStatus!(profile, () => publishStatus(profile.id));

    const remoteClient: BrokerRemoteClient = {
      invoke: async <T,>(_instanceId: string, operation: string) => {
        if (operation === "importPortfolioSnapshot") return await backendAdapter.importPortfolioSnapshot!(profile) as T;
        if (operation === "connect") return await backendAdapter.connect!(profile) as T;
        throw new Error(`Unexpected op: ${operation}`);
      },
      getStatus: (instanceId) => remoteStatuses.get(instanceId) ?? null,
      subscribeStatus: (instanceId, listener) => {
        const set = remoteListeners.get(instanceId) ?? new Set();
        set.add(listener);
        remoteListeners.set(instanceId, set);
        return () => { set.delete(listener); };
      },
      subscribeQuotes: () => () => {},
      subscribeOrders: () => () => {},
      removeInstance: async () => {},
      destroyAll: async () => {},
    };

    const previousClient = getBrokerRemoteClient();
    setBrokerRemoteClient(remoteClient);
    const viewAdapter = createRemoteBrokerAdapter(viewInnerAdapter);
    let viewStatusChanges = 0;
    const stopViewStatus = subscribeTradingStatus(viewAdapter, profile, () => { viewStatusChanges += 1; });
    try {
      await viewAdapter.importPortfolioSnapshot!(profile);
      const tradingProfile = optedIn(viewAdapter);
      expect(viewStatusChanges).toBe(1);
      expect(viewAdapter.getTradingCapabilities!(tradingProfile)).toMatchObject({ enabled: true });
      expect(backendAdapter.getTradingCapabilities!(tradingProfile)).toMatchObject({ enabled: true });

      // Grant dropped on renew -> backend pushes updated status -> view ticket updates immediately.
      serverCanTrade = false;
      await viewAdapter.connect!(profile);
      expect(viewStatusChanges).toBe(3);
      expect(viewAdapter.getTradingCapabilities!(tradingProfile)).toMatchObject({
        enabled: false,
        disabledReason: "SnapTrade is connected read-only. Connect it again in Brokers to allow trading.",
      });

      // Grant restored on renew -> backend pushes updated status -> view ticket unlocks immediately.
      serverCanTrade = true;
      await viewAdapter.connect!(profile);
      expect(viewStatusChanges).toBe(5);
      expect(viewAdapter.getTradingCapabilities!(tradingProfile)).toMatchObject({ enabled: true });
    } finally {
      stopViewStatus();
      stopBackend();
      setBrokerRemoteClient(previousClient);
    }
  });

  test("places exactly the order it previewed, with the preview's id, and shows the broker's impact", async () => {
    const { adapter, calls } = snaptrade((method, path, body) => {
      if (path === "") return connection(true);
      if (method === "POST" && !(body as { previewId?: string }).previewId) {
        return { status: "preview", previewId: "sealed-1", expiresAt: new Date(240_000).toISOString(), impact: {
          source: "broker", sourceLabel: "Robinhood via SnapTrade", currency: "USD", estimatedCost: 694.5, cashBefore: 1000, cashAfter: 304.5, commission: 0, fees: 0, disclosure: "Estimated results.",
        } };
      }
      return { status: "placed", order: placed };
    });
    await adapter.connect!(profile);
    calls.length = 0;
    const tradingProfile = optedIn(adapter);
    expect(await adapter.previewOrder!(tradingProfile, order)).toEqual({
      impactSource: "broker", impactSourceLabel: "Robinhood via SnapTrade", disclosure: "Estimated results.", currency: "USD",
      estimatedCost: 694.5, commission: 0, commissionCurrency: "USD", fees: 0, cashBefore: 1000, cashAfter: 304.5,
    });
    // Another order than the one reviewed is refused before anything is sent.
    await expect(adapter.placeOrder!(tradingProfile, { ...order, quantity: 30 })).rejects.toMatchObject({ refused: true, message: "Review this order again before placing it." });
    expect(calls).toHaveLength(1);

    const result = await adapter.placeOrder!(tradingProfile, order);
    expect(calls[1]).toEqual({ method: "POST", path: "/orders", body: { ...calls[0]!.body as object, previewId: "sealed-1" } });
    expect(calls[0]!.body).not.toHaveProperty("brokerInstanceId");
    expect(result).toMatchObject({ orderId: 7, brokerOrderId: "66844501", brokerInstanceId: "snap-main", contract: { brokerId: "signed-in", brokerInstanceId: "snap-main" } });
    // The preview is spent.
    await expect(adapter.placeOrder!(tradingProfile, order)).rejects.toMatchObject({ refused: true });
  });

  test("requires a current grant and an opt-in for this account and profile, and discards old previews", async () => {
    let accountId = "cloud-a";
    let session = new AbortController();
    let granted = true;
    const writes: string[] = [];
    const adapter = createTradingAdapter({
      getSessionAccountId: () => accountId,
      getSessionSignal: () => session.signal,
      findBroker: () => SNAPTRADE,
      now: () => 1_000,
      request: async <T,>(_broker: string, path: string, options: { method?: string; body?: unknown } = {}) => {
        if (path === "") return connection(granted) as T;
        if (!options.method) return [placed] as T;
        writes.push(options.method);
        if (options.method === "DELETE") return { cancelled: true } as T;
        if ((options.body as { previewId?: string }).previewId) return { status: "placed", order: placed } as T;
        return { status: "preview", previewId: "sealed", expiresAt: new Date(240_000).toISOString(), impact: { source: "broker" } } as T;
      },
    });
    const expectNoWrites = async (target: BrokerInstanceConfig) => {
      const count = writes.length;
      await expect(adapter.previewOrder!(target, order)).rejects.toMatchObject({ refused: true });
      await expect(adapter.placeOrder!(target, order)).rejects.toMatchObject({ refused: true });
      await expect(adapter.modifyOrder!(target, 7, order)).rejects.toMatchObject({ refused: true });
      await expect(adapter.cancelOrder!(target, 7)).rejects.toMatchObject({ refused: true });
      expect(writes).toHaveLength(count);
    };

    await adapter.connect!(profile);
    await expectNoWrites({ ...profile, config: { tradingEnabled: true } });
    const optedInA = optedIn(adapter);
    const otherProfile = { ...optedInA, id: "another-profile" };
    await adapter.connect!(otherProfile);
    await expectNoWrites(otherProfile);
    await adapter.previewOrder!(optedInA, order);

    session.abort();
    session = new AbortController();
    accountId = "cloud-b";
    await expectNoWrites(optedInA);
    granted = false;
    await adapter.connect!(profile);
    const optedInB = optedIn(adapter);
    await expectNoWrites(optedInB);
    granted = true;
    await adapter.connect!(profile);
    await expectNoWrites(optedInA);
    await expect(adapter.placeOrder!(optedInB, order)).rejects.toThrow("Review this order again");
    await adapter.previewOrder!(optedInB, order);
    await adapter.connect!(profile);
    await expect(adapter.placeOrder!(optedInB, order)).rejects.toThrow("Review this order again");
    await adapter.previewOrder!(optedInB, order);

    await adapter.disconnect!(profile);
    await expectNoWrites(optedInB);
    await adapter.connect!(profile);
    await expectNoWrites(optedInB);
    const reenabled = optedIn(adapter);
    await expect(adapter.placeOrder!(reenabled, order)).rejects.toThrow("Review this order again");
    await adapter.previewOrder!(reenabled, order);
    expect(await adapter.placeOrder!(reenabled, order)).toMatchObject({ orderId: 7 });
    await adapter.cancelOrder!(reenabled, 7);
    expect(writes.at(-1)).toBe("DELETE");
  });

  test("disconnect invalidates saved trading opt-in across adapter restarts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "signed-in-trading-"));
    const dbPath = join(directory, "state.db");
    const createTradingClient = (persistence: AppPersistence) => createTradingAdapter({
      optInPersistence: createPluginPersistence(persistence.pluginState, persistence.resources, "plugin:brokers", "brokers"),
      findBroker: () => SNAPTRADE,
      now: () => 1_000,
      request: async <T,>(_broker: string, path: string, options?: { body?: unknown }) => {
        if (path === "") return { ...connection(true), connectedAt: "2026-01-01T00:00:00Z" } as T;
        if ((options?.body as { previewId?: string } | undefined)?.previewId) return { status: "placed", order: placed } as T;
        return { status: "preview", previewId: "sealed", expiresAt: new Date(240_000).toISOString(), impact: { source: "broker" } } as T;
      },
    });
    let persistence = new AppPersistence(dbPath);
    try {
      const adapter = createTradingClient(persistence);
      await adapter.connect!(profile);
      const saved = optedIn(adapter);
      expect(adapter.getTradingCapabilities!(saved).enabled).toBe(true);
      await adapter.disconnect!(saved);
      persistence.close();

      persistence = new AppPersistence(dbPath);
      const restarted = createTradingClient(persistence);
      await restarted.connect!(saved);
      expect(restarted.getTradingCapabilities!(saved).enabled).toBe(false);
      await expect(restarted.placeOrder!(saved, order)).rejects.toThrow("Trading is off for this profile.");

      const reenabled = optedIn(restarted, saved);
      await restarted.previewOrder!(reenabled, order);
      expect(await restarted.placeOrder!(reenabled, order)).toMatchObject({ orderId: 7 });
    } finally {
      persistence.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a bracket, OCO pair or trailing stop goes only to a server that names it, which would otherwise place a bare order", async () => {
    const { adapter, calls } = snaptrade((_method, path) => (path === "" ? connection(true) : { status: "preview", previewId: "p", expiresAt: new Date(240_000).toISOString(), impact: { source: "broker" } }));
    await adapter.connect!(profile);
    const tradingProfile = optedIn(adapter);
    const linked = [
      { ...order, orderClass: "bracket" as const, takeProfitPrice: 240, stopLossPrice: 220 },
      { ...order, action: "SELL" as const, orderClass: "oco" as const, limitPrice: 240, stopLossPrice: 220 },
      { ...order, orderType: "TRAIL" as const, limitPrice: undefined, trailingPercent: 2 },
    ];
    for (const request of linked) await expect(adapter.previewOrder!(tradingProfile, request)).rejects.toMatchObject({ refused: true });
    expect(calls.filter((call) => call.path === "/orders")).toHaveLength(0);
    SNAPTRADE.capabilities = { ...SNAPTRADE.capabilities, orders: { mode: "direct", types: ["MKT", "LMT", "TRAIL"], tif: ["DAY"], orderClasses: ["bracket", "oco"], trailing: ["percent"] } };
    try {
      expect(adapter.getTradingCapabilities!(profile)).toMatchObject({ orderClasses: ["bracket", "oco"], trailing: ["percent"] });
      for (const request of linked) await adapter.previewOrder!(tradingProfile, request);
      expect(calls.filter((call) => call.path === "/orders").map((call) => call.body)).toMatchObject([
        { orderClass: "bracket", takeProfitPrice: 240, stopLossPrice: 220 }, { orderClass: "oco", stopLossPrice: 220 }, { orderType: "TRAIL", trailingPercent: 2 }]);
      await expect(adapter.previewOrder!(tradingProfile, { ...linked[2]!, trailingPercent: undefined, trailingAmount: 1 })).rejects.toMatchObject({ refused: true });
      // Exits without a class would reach the broker as a bare entry, even from a server that takes brackets.
      for (const exits of [{ takeProfitPrice: 240 }, { stopLossPrice: 220 }]) {
        await expect(adapter.previewOrder!(tradingProfile, { ...order, ...exits })).rejects.toMatchObject({ refused: true, message: "A take profit or stop loss needs a bracket or OCO order." });
      }
      expect(calls.filter((call) => call.path === "/orders")).toHaveLength(3);
    } finally {
      SNAPTRADE.capabilities = { ...SNAPTRADE.capabilities, orders: { mode: "direct", types: ["MKT", "LMT"], tif: ["DAY", "GTC"] } };
    }
  });

  test("a bracket or OCO pair goes on an account whose own brokerage runs it, though the broker names none for all", async () => {
    const accounts = [
      { accountId: "acct-1", name: "Alpaca Paper", tradingMode: "simulation", orderClasses: ["bracket", "oco"] },
      { accountId: "acct-2", name: "Robinhood", tradingMode: "live" },
    ];
    const preview = { status: "preview", previewId: "p", expiresAt: new Date(240_000).toISOString(), impact: { source: "broker" } };
    let snapshotFails = false;
    const answer = (_method: string, path: string) => path === "" ? connection(true)
      : path === "/snapshot" ? snapshotFails ? new ApiRequestError("SnapTrade is unavailable right now.", 502, undefined, "upstream") : { accounts, positions: [] }
        : preview;
    SNAPTRADE.capabilities = { ...SNAPTRADE.capabilities, orders: { mode: "direct", types: ["MKT", "LMT"], tif: ["DAY", "GTC"], linkedOrders: "group" } };
    try {
      const bracket = { ...order, orderClass: "bracket" as const, takeProfitPrice: 240, stopLossPrice: 220 };
      const oco = { ...order, action: "SELL" as const, orderClass: "oco" as const, limitPrice: 240, stopLossPrice: 220 };
      const { adapter, calls } = snaptrade(answer);
      await adapter.connect!(profile);
      const tradingProfile = optedIn(adapter);
      const capabilities = adapter.getTradingCapabilities!(profile);
      expect(capabilities.orderClasses).toBeUndefined();
      expect(capabilities.linkedOrders).toBe("group");
      // The account names its own, for the ticket to offer there alone.
      expect((await adapter.listAccounts!(profile)).map((account) => account.orderClasses)).toEqual([["bracket", "oco"], undefined]);
      for (const request of [bracket, oco]) await adapter.previewOrder!(tradingProfile, request);
      await expect(adapter.previewOrder!(tradingProfile, { ...bracket, accountId: "acct-2" }))
        .rejects.toMatchObject({ refused: true, message: "SnapTrade does not take bracket orders from Gloom on this account." });
      expect(calls.filter((call) => call.path === "/orders").map((call) => (call.body as { accountId: string }).accountId)).toEqual(["acct-1", "acct-1"]);
      expect(calls.filter((call) => call.path === "/snapshot")).toHaveLength(1);

      // An app that has not read the accounts yet reads them once; a failed read sends nothing.
      const fresh = snaptrade(answer);
      await fresh.adapter.connect!(profile);
      const freshProfile = optedIn(fresh.adapter);
      snapshotFails = true;
      await expect(fresh.adapter.previewOrder!(freshProfile, bracket)).rejects.toMatchObject({ refused: true, message: "SnapTrade is not responding. Try again shortly." });
      snapshotFails = false;
      await fresh.adapter.previewOrder!(freshProfile, bracket);
      await fresh.adapter.previewOrder!(freshProfile, oco);
      expect(fresh.calls.filter((call) => call.path !== "").map((call) => call.path)).toEqual(["/snapshot", "/snapshot", "/orders", "/orders"]);
    } finally {
      SNAPTRADE.capabilities = { ...SNAPTRADE.capabilities, orders: { mode: "direct", types: ["MKT", "LMT"], tif: ["DAY", "GTC"] } };
    }
  });

  test("a refused order leaves the profile connected; a lost answer is not a refusal", async () => {
    const { adapter } = snaptrade((method, path, body) => {
      if (path === "") return connection(true);
      if (method === "POST" && !(body as { previewId?: string }).previewId) return { status: "preview", previewId: "p", expiresAt: new Date(240_000).toISOString(), impact: { source: "unavailable", sourceLabel: "Sandbox via SnapTrade", disclosure: "Order impact unavailable." } };
      return new ApiRequestError("Insufficient buying power order_rejected", 422, undefined, "order_rejected", { message: "Insufficient buying power" });
    });
    await adapter.connect!(profile);
    const tradingProfile = optedIn(adapter);
    await adapter.previewOrder!(tradingProfile, order);
    await expect(adapter.placeOrder!(tradingProfile, order)).rejects.toMatchObject({ refused: true, message: "Insufficient buying power" });
    expect(adapter.getStatus!(profile).state).toBe("connected");

    const lost = snaptrade((method, path, body) => path === "" ? connection(true) : method === "POST" && !(body as { previewId?: string }).previewId
      ? { status: "preview", previewId: "p", expiresAt: new Date(240_000).toISOString(), impact: { source: "broker", sourceLabel: "x", disclosure: "d" } }
      : new ApiRequestError("SnapTrade is unavailable right now.", 502, undefined, "upstream"));
    await lost.adapter.connect!(profile);
    const lostProfile = optedIn(lost.adapter);
    await lost.adapter.previewOrder!(lostProfile, order);
    const error = await lost.adapter.placeOrder!(lostProfile, order).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect((error as { refused?: boolean }).refused).toBeUndefined();
  });

  test("a quote the broker cannot give is the ticket's to say, not the profile's", async () => {
    const { adapter, calls } = snaptrade((_method, path) => path === ""
      ? connection(true)
      : new ApiRequestError("SnapTrade allows ten requests a minute. Try again shortly.", 503, undefined, "rate_limited"));
    await adapter.connect!(profile);
    await expect(adapter.getQuote!("aapl", profile)).rejects.toMatchObject({ refused: true });
    expect(calls.at(-1)?.path).toBe("/quote?symbol=AAPL");
    expect(adapter.getStatus!(profile).state).toBe("connected");
    // A review-mode broker has no ticket quote to ask for.
    await expect(createSignedInBrokerAdapter({ findBroker: () => IBKR }).getQuote!("AAPL", instance)).rejects.toThrow("gives no quotes to the ticket");
  });

  test("asks Gloom not to read the accounts left out of the profile", async () => {
    const { adapter, calls } = snaptrade((_method, path) => path === "" ? connection(true)
      : path.startsWith("/snapshot") ? { accounts: [], positions: [] }
        : path.startsWith("/quote") ? { symbol: "AAPL", price: 230, lastUpdated: 1, dataSource: "live" } : []);
    const leftOut = { ...profile, excludedAccounts: [{ accountId: "acct 2", name: "Roth IRA" }, { accountId: "acct-3", name: "HSA" }] };
    await adapter.connect!(leftOut);
    await adapter.importPortfolioSnapshot!(leftOut);
    await adapter.listOpenOrders!(leftOut);
    await adapter.listExecutions!(leftOut);
    await adapter.getQuote!("AAPL", leftOut);
    expect(calls.filter((call) => call.path !== "").map((call) => call.path)).toEqual([
      "/snapshot?exclude=acct%202,acct-3",
      "/orders?exclude=acct%202,acct-3",
      "/executions?period=DAYS_90&exclude=acct%202,acct-3",
      "/quote?symbol=AAPL&exclude=acct%202,acct-3",
    ]);
  });

  test("changes and cancels an order by the broker's id behind its number", async () => {
    const { adapter, calls } = snaptrade((method, path) => {
      if (path === "") return connection(true);
      if (method === "GET" && path === "/orders") return [placed];
      if (method === "PUT") return { status: "placed", order: { ...placed, limitPrice: 230, status: "WORKING" } };
      return { cancelled: true };
    });
    await adapter.connect!(profile);
    const tradingProfile = optedIn(adapter);
    const [listed] = await adapter.listOpenOrders!(tradingProfile);
    expect(listed).toMatchObject({ orderId: 7, contract: { brokerId: "signed-in", brokerInstanceId: "snap-main" } });
    const changed = await adapter.modifyOrder!(tradingProfile, 7, { ...order, limitPrice: 230 });
    expect(changed.limitPrice).toBe(230);
    expect(calls.at(-1)).toMatchObject({ method: "PUT", path: "/orders/66844501", body: { accountId: "acct-1", limitPrice: 230 } });
    await adapter.cancelOrder!(tradingProfile, 7);
    expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/orders/66844501?accountId=acct-1", body: undefined });
    // An order number nobody listed is refused, with nothing sent.
    await expect(adapter.cancelOrder!(tradingProfile, 99)).rejects.toMatchObject({ refused: true });
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
  });

  test("carries extendedHours and extendedHoursTif from server capabilities, sends outsideRth, and surfaces modify refusals", async () => {
    const serverMessage = "SnapTrade cannot change an extended-hours order in place. Cancel it and place a new one.";
    const preview = { status: "preview", previewId: "sealed-ext", expiresAt: new Date(240_000).toISOString(), impact: { source: "broker", sourceLabel: "Sandbox via SnapTrade", disclosure: "Estimated results." } };
    const { adapter, calls } = snaptrade((method, path, body) => {
      if (path === "") return connection(true);
      if (method === "GET" && path === "/orders") return [placed];
      if (method === "POST" && !(body as { previewId?: string }).previewId) return preview;
      if (method === "POST") return { status: "placed", order: placed };
      if (method === "PUT") {
        return new ApiRequestError(`${serverMessage} unsupported`, 422, undefined, "unsupported", { error: "unsupported", message: serverMessage });
      }
      return undefined;
    });
    await adapter.connect!(profile);
    const tradingProfile = optedIn(adapter);

    // A server that omits extendedHours/extendedHoursTif leaves both absent.
    const withoutExt = adapter.getTradingCapabilities!(profile);
    expect(withoutExt.extendedHours).toBeUndefined();
    expect(withoutExt.extendedHoursTif).toBeUndefined();

    const originalOrders = SNAPTRADE.capabilities.orders;
    try {
      // Server sends extendedHours and extendedHoursTif.
      SNAPTRADE.capabilities = {
        ...SNAPTRADE.capabilities,
        orders: { mode: "direct", types: ["MKT", "LMT"], tif: ["DAY", "GTC"], extendedHours: true, extendedHoursTif: ["DAY", "GTC"] },
      };
      const withExt = adapter.getTradingCapabilities!(profile);
      expect(withExt.extendedHours).toBe(true);
      expect(withExt.extendedHoursTif).toEqual(["DAY", "GTC"]);

      // extendedHours without extendedHoursTif leaves extendedHoursTif omitted; extendedHours: false drops both.
      SNAPTRADE.capabilities = {
        ...SNAPTRADE.capabilities,
        orders: { mode: "direct", types: ["MKT", "LMT"], tif: ["DAY", "GTC"], extendedHours: true },
      };
      expect(adapter.getTradingCapabilities!(profile)).toMatchObject({ extendedHours: true });
      expect(adapter.getTradingCapabilities!(profile).extendedHoursTif).toBeUndefined();

      SNAPTRADE.capabilities = {
        ...SNAPTRADE.capabilities,
        orders: { mode: "direct", types: ["MKT", "LMT"], tif: ["DAY", "GTC"], extendedHours: false, extendedHoursTif: ["DAY"] },
      };
      expect(adapter.getTradingCapabilities!(profile).extendedHours).toBeUndefined();
      expect(adapter.getTradingCapabilities!(profile).extendedHoursTif).toBeUndefined();

      // An extended-hours limit order sends outsideRth on preview and confirm; flipping it requires a fresh review.
      SNAPTRADE.capabilities = {
        ...SNAPTRADE.capabilities,
        orders: { mode: "direct", types: ["MKT", "LMT"], tif: ["DAY", "GTC"], extendedHours: true, extendedHoursTif: ["DAY", "GTC"] },
      };
      const extended = { ...order, outsideRth: true };
      await adapter.previewOrder!(tradingProfile, extended);
      await expect(adapter.placeOrder!(tradingProfile, { ...order, outsideRth: false }))
        .rejects.toMatchObject({ refused: true, message: "Review this order again before placing it." });
      await adapter.placeOrder!(tradingProfile, extended);
      const orderPosts = calls.filter((call) => call.method === "POST" && call.path === "/orders");
      expect(orderPosts).toHaveLength(2);
      expect(orderPosts[0]!.body).toMatchObject({ orderType: "LMT", tif: "DAY", outsideRth: true });
      expect(orderPosts[1]!.body).toMatchObject({ orderType: "LMT", tif: "DAY", outsideRth: true, previewId: "sealed-ext" });

      // Modifying an extended-hours order surfaces the server's clear refusal without an error code and keeps the profile connected.
      await adapter.listOpenOrders!(profile);
      await expect(adapter.modifyOrder!(tradingProfile, 7, { ...extended, limitPrice: 230 }))
        .rejects.toMatchObject({ refused: true, message: serverMessage });
      expect(calls.at(-1)).toMatchObject({ method: "PUT", path: "/orders/66844501", body: { accountId: "acct-1", limitPrice: 230, outsideRth: true } });
      expect(adapter.getStatus!(profile).state).toBe("connected");
    } finally {
      SNAPTRADE.capabilities = { ...SNAPTRADE.capabilities, orders: originalOrders };
    }
  });

  test("holds off reads for Retry-After on rate_limited, backs off exponentially without it, and recovers", async () => {
    let clock = 10_000;
    let rateLimited = true;
    let retryAfterMs: number | undefined = 30_000;
    const { adapter, calls } = snaptrade((_method, path) => {
      if (path === "") return connection(true);
      if (rateLimited) {
        return new ApiRequestError(
          "SnapTrade is busy with this account. Try again in a minute.",
          503,
          retryAfterMs,
          "rate_limited",
        );
      }
      if (path === "/snapshot") return { accounts: [{ accountId: "acct-1", name: "Main", currency: "USD" }], positions: [] };
      if (path.startsWith("/quote")) return { symbol: "AAPL", price: 230, lastUpdated: clock, dataSource: "live" };
      return [];
    }, () => clock);

    // First sync before connected: records error state and holds off for 30s.
    const firstErr = await adapter.importPortfolioSnapshot!(profile).catch((error: unknown) => error);
    expect(firstErr).toBeInstanceOf(ApiRequestError);
    expect(firstErr).toMatchObject({ status: 503, code: "rate_limited", retryAfterMs: 30_000 });
    expect(adapter.getStatus!(profile)).toMatchObject({ state: "error" });
    expect(adapter.getStatus!(profile).needsSignIn).toBeUndefined();
    expect(calls).toHaveLength(1);

    // Every read during cooldown fails fast locally with zero additional network requests.
    clock += 10_000;
    for (const read of [
      () => adapter.importPortfolioSnapshot!(profile),
      () => adapter.listAccounts!(profile),
      () => adapter.listOpenOrders!(profile),
      () => adapter.listExecutions!(profile),
      () => adapter.getQuote!("AAPL", profile),
    ]) {
      const err = await read().catch((error: unknown) => error);
      expect(err).toBeInstanceOf(ApiRequestError);
      expect(err).toMatchObject({ status: 503, code: "rate_limited", retryAfterMs: 20_000 });
    }
    expect(calls).toHaveLength(1);

    // Once cooldown expires and the broker answers, reads recover and mark connected.
    clock += 20_000;
    rateLimited = false;
    const snap = await adapter.importPortfolioSnapshot!(profile);
    expect(snap.accounts).toHaveLength(1);
    expect(adapter.getStatus!(profile).state).toBe("connected");
    expect(calls.filter((call) => call.path !== "")).toHaveLength(2);

    // A transient rate_limited after already connected does not flap status to error,
    // and escalates exponentially (15s -> 30s) when Retry-After is omitted.
    clock += 20_000;
    rateLimited = true;
    retryAfterMs = undefined;
    const secondErr = await adapter.listOpenOrders!(profile).catch((error: unknown) => error);
    expect(secondErr).toMatchObject({ code: "rate_limited", retryAfterMs: 15_000 });
    expect(adapter.getStatus!(profile).state).toBe("connected");

    clock += 15_000;
    const thirdErr = await adapter.listOpenOrders!(profile).catch((error: unknown) => error);
    expect(thirdErr).toMatchObject({ code: "rate_limited", retryAfterMs: 30_000 });
    expect(adapter.getStatus!(profile).state).toBe("connected");
  });

  test("shares in-flight and recent snapshots and executions, and invalidates on order writes", async () => {
    let clock = 1_000;
    let releaseSnapshot!: () => void;
    const snapshotGate = new Promise<void>((resolve) => { releaseSnapshot = resolve; });
    const calls: Array<{ method: string; path: string }> = [];
    const adapter = createTradingAdapter({
      request: async <T,>(_broker: string, path: string, options: { method?: string } = {}) => {
        const method = options.method ?? "GET";
        calls.push({ method, path });
        if (path === "") return connection(true) as T;
        if (path === "/snapshot") {
          if (calls.filter((call) => call.path === "/snapshot").length === 1) await snapshotGate;
          return { accounts: [{ accountId: "acct-1", name: "Main", currency: "USD" }], positions: [] } as T;
        }
        if (path.startsWith("/executions")) return [] as T;
        if (method === "POST" && path === "/orders") {
          return (calls.filter((call) => call.method === "POST").length === 1
            ? { status: "preview", previewId: "p-1", expiresAt: new Date(240_000).toISOString(), impact: { source: "broker", sourceLabel: "SnapTrade", disclosure: "d" } }
            : { status: "placed", order: placed }) as T;
        }
        return [] as T;
      },
      findBroker: (id) => (id === "snaptrade" ? SNAPTRADE : null),
      refreshBrokers: async () => {},
      now: () => clock,
    });

    // Concurrent snapshot callers share one in-flight request.
    const pending = Promise.all([
      adapter.importPortfolioSnapshot!(profile),
      adapter.listAccounts!(profile),
      adapter.importPositions(profile),
    ]);
    releaseSnapshot();
    const [snap, accounts, positions] = await pending;
    expect(snap.accounts).toEqual(accounts);
    expect(snap.positions).toEqual(positions);
    expect(calls.filter((call) => call.path === "/snapshot")).toHaveLength(1);

    // Secondary reads within the short sharing window reuse the cached snapshot & executions.
    clock += 5_000;
    await adapter.listAccounts!(profile);
    await adapter.importPositions(profile);
    await adapter.listExecutions!(profile);
    await adapter.listExecutions!(profile);
    expect(calls.filter((call) => call.path === "/snapshot")).toHaveLength(1);
    expect(calls.filter((call) => call.path.startsWith("/executions"))).toHaveLength(1);

    // An order write clears cached reads so the next read fetches fresh state.
    const tradingProfile = optedIn(adapter);
    await adapter.previewOrder!(tradingProfile, order);
    await adapter.placeOrder!(tradingProfile, order);
    await adapter.listAccounts!(profile);
    await adapter.listExecutions!(profile);
    expect(calls.filter((call) => call.path === "/snapshot")).toHaveLength(2);
    expect(calls.filter((call) => call.path.startsWith("/executions"))).toHaveLength(2);
  });

  test("order writes invalidate in-flight reads and stop stale pre-write completions from repopulating caches", async () => {
    let clock = 1_000;
    let releasePreSnap!: () => void;
    let releasePreExec!: () => void;
    let releaseCancelSnap!: () => void;
    const preSnapGate = new Promise<void>((resolve) => { releasePreSnap = resolve; });
    const preExecGate = new Promise<void>((resolve) => { releasePreExec = resolve; });
    const cancelSnapGate = new Promise<void>((resolve) => { releaseCancelSnap = resolve; });

    let snapCalls = 0;
    let execCalls = 0;
    let postCalls = 0;
    const adapter = createTradingAdapter({
      request: async <T,>(_broker: string, path: string, options: { method?: string } = {}) => {
        const method = options.method ?? "GET";
        if (path === "") return connection(true) as T;
        if (path === "/snapshot") {
          snapCalls += 1;
          if (snapCalls === 1) {
            await preSnapGate;
            return { accounts: [{ accountId: "acct-1", name: "Pre-write", currency: "USD", totalCashValue: 1000 }], positions: [] } as T;
          }
          if (snapCalls === 2) {
            return { accounts: [{ accountId: "acct-1", name: "Post-place", currency: "USD", totalCashValue: 305 }], positions: [] } as T;
          }
          if (snapCalls === 3) {
            await cancelSnapGate;
            return { accounts: [{ accountId: "acct-1", name: "Stale-before-cancel", currency: "USD", totalCashValue: 305 }], positions: [] } as T;
          }
          return { accounts: [{ accountId: "acct-1", name: "Post-cancel", currency: "USD", totalCashValue: 1000 }], positions: [] } as T;
        }
        if (path.startsWith("/executions")) {
          execCalls += 1;
          if (execCalls === 1) {
            await preExecGate;
            return [{ execId: "pre-1", orderId: 1, accountId: "acct-1", side: "BUY", shares: 1, price: 200, time: clock, contract: { brokerId: "snaptrade", symbol: "AAPL" } }] as T;
          }
          return [{ execId: "post-2", orderId: 7, accountId: "acct-1", side: "BUY", shares: 3, price: 231.5, time: clock, contract: { brokerId: "snaptrade", symbol: "AAPL" } }] as T;
        }
        if (method === "POST" && path === "/orders") {
          postCalls += 1;
          return (postCalls === 1
            ? { status: "preview", previewId: "p-write", expiresAt: new Date(240_000).toISOString(), impact: { source: "broker", sourceLabel: "SnapTrade", disclosure: "d" } }
            : { status: "placed", order: placed }) as T;
        }
        if (method === "DELETE") return { cancelled: true } as T;
        return [] as T;
      },
      findBroker: (id) => (id === "snaptrade" ? SNAPTRADE : null),
      refreshBrokers: async () => {},
      now: () => clock,
    });

    await adapter.connect!(profile);
    const tradingProfile = optedIn(adapter);
    await adapter.previewOrder!(tradingProfile, order);

    // Hold pre-write snapshot and executions reads open across a successful placeOrder.
    const staleAccountsPromise = adapter.listAccounts!(profile);
    const staleExecsPromise = adapter.listExecutions!(profile);
    expect(snapCalls).toBe(1);
    expect(execCalls).toBe(1);

    await adapter.placeOrder!(tradingProfile, order);

    // Post-write reads issued while pre-write reads are still open must NOT join the stale
    // in-flight promises and must fetch fresh post-write data.
    const freshAccounts = await adapter.listAccounts!(profile);
    const freshExecs = await adapter.listExecutions!(profile);
    expect(snapCalls).toBe(2);
    expect(execCalls).toBe(2);
    expect(freshAccounts[0]!.name).toBe("Post-place");
    expect(freshExecs.map((entry) => entry.execId)).toEqual(["post-2"]);

    // When the stale pre-write reads finally resolve, they must NOT overwrite the cache.
    releasePreSnap();
    releasePreExec();
    expect((await staleAccountsPromise)[0]!.name).toBe("Pre-write");
    expect((await staleExecsPromise).map((entry) => entry.execId)).toEqual(["pre-1"]);

    clock += 1_000;
    expect((await adapter.listAccounts!(profile))[0]!.name).toBe("Post-place");
    expect((await adapter.listExecutions!(profile)).map((entry) => entry.execId)).toEqual(["post-2"]);
    expect(snapCalls).toBe(2);
    expect(execCalls).toBe(2);

    // Reverse completion order: stale pre-write read settles AFTER cancelOrder completes,
    // before any post-write read; the cache must stay empty so the next read fetches fresh data.
    clock += 20_000;
    const staleBeforeCancel = adapter.listAccounts!(profile);
    expect(snapCalls).toBe(3);
    await adapter.cancelOrder!(tradingProfile, 7);
    releaseCancelSnap();
    expect((await staleBeforeCancel)[0]!.name).toBe("Stale-before-cancel");

    const afterCancel = await adapter.listAccounts!(profile);
    expect(snapCalls).toBe(4);
    expect(afterCancel[0]!.name).toBe("Post-cancel");

    // An explicit portfolio sync (`importPortfolioSnapshot`) fetches fresh instead of joining an
    // older in-flight `listAccounts` read, and that older read cannot overwrite the fresher cache.
    clock += 20_000;
    let releaseOldList!: () => void;
    const oldListGate = new Promise<void>((resolve) => { releaseOldList = resolve; });
    let freshSnapCalls = 0;
    const freshAdapter = createSignedInBrokerAdapter({
      request: async <T,>(_broker: string, path: string) => {
        if (path === "/snapshot") {
          freshSnapCalls += 1;
          if (freshSnapCalls === 1) {
            await oldListGate;
            return { accounts: [{ accountId: "acct-1", name: "Pre-fill", currency: "USD" }], positions: [] } as T;
          }
          return { accounts: [{ accountId: "acct-1", name: "Post-fill", currency: "USD" }], positions: [] } as T;
        }
        return [] as T;
      },
      findBroker: (id) => (id === "snaptrade" ? SNAPTRADE : null),
      refreshBrokers: async () => {},
      now: () => clock,
    });
    const staleList = freshAdapter.listAccounts!(profile);
    const freshSnap = await freshAdapter.importPortfolioSnapshot!(profile);
    expect(freshSnapCalls).toBe(2);
    expect(freshSnap.accounts[0]!.name).toBe("Post-fill");
    releaseOldList();
    expect((await staleList)[0]!.name).toBe("Pre-fill");
    expect((await freshAdapter.listAccounts!(profile))[0]!.name).toBe("Post-fill");
    expect(freshSnapCalls).toBe(2);
  });
});
