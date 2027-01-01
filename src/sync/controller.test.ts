import { Database } from "bun:sqlite";
import { afterEach, describe, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import {
  appReducer,
  createInitialState,
  type AppAction,
  type AppState,
} from "../core/state/app/state";
import { runTickerWrite } from "../data/ticker-writes";
import { BROWSER_STORAGE_KEYS } from "../data/json-storage";
import { resolveInitialAppConfig } from "../app/app-bootstrap-state";
import { buildDesk, DESKS } from "../layout/desks";
import { oldResearchLayout } from "../layout/research-workspace";
import { retargetTickerPane } from "../layout/ticker-retarget";
import { applyFirstRunLayout, buildFirstRunLayout, onboardingDeskLayoutId } from "../components/onboarding/first-run-workspace";
import * as configStore from "../data/config/store";
import { createBrowserConfigStore } from "../renderers/browser/config-host";
import { asServed, createSharedCloud } from "../test-support/sync-cloud";
import { captureConfigSaves } from "../test-support/config-store";
import { flushPendingPersistence } from "../state/persist-scheduler";
import { TickerRepository } from "../data/ticker-repository";
import { normalizeConfigForSave, normalizeLoadedConfig } from "../data/config/store/normalize";
import { createBlankLayout, createDefaultConfig, createPaneInstance, type AppConfig, type DockLayoutNode, type LayoutConfig } from "../types/config";
import { materializeDetachedLayouts } from "../core/state/app/layout";
import {
  __syncContributorInternalsForTests,
  coreCollectionsSyncContributor,
  coreConfigSyncContributor,
  portfolioSymbolWeightsSyncContributor,
  watchlistFormulasSyncContributor,
  watchlistOrdersSyncContributor,
} from "./core-contributors";
import { CloudSyncController } from "./controller";
import { untouchedStarter } from "./starter-layouts";
import { createLandingViewKeeper, noteSyncDispatch, subscribeWorkspaceSwapped } from "../app/runtime/landing-view";
import { isAccountWorkspaceBlocked } from "./account-workspace";
import { createAccountWorkspaceStore, createSyncBaselineStore } from "./baseline";
import { createTestTicker } from "../test-support/ticker";
import { createTestQuote } from "../test-support/data-provider";
import { alertQuoteError, alertVenue } from "../market-data/quotes/alert-listing";
import { acceptAlertListing } from "../plugins/builtin/app/alerts/quotes";
import { subscribeToCloudVerification } from "./auth-transition";
import { editAlert, evaluateAlert, rearmAlert, type AlertRule } from "../plugins/builtin/app/alerts/alert-engine";
import { rearmScheduledAlert } from "../plugins/builtin/app/alerts/scheduled";
import type { EventAlertRule } from "../plugins/builtin/app/alerts/events";
import { AppPersistence } from "../data/app-persistence";
import { createTempDbPath, removeTempDbFiles } from "../test-support/temp-db";
import { lotFingerprint, mergeSavedSuffixedListings, mergeSuffixedListings } from "../portfolio/suffixed-listings";
import { addWatchlistFormulas, removeWatchlistFormulas } from "../portfolio/watchlist-formulas";
import { setWatchlistOrder } from "../portfolio/watchlist-order";
import { hydrateTickerMetadata } from "../tickers/metadata";
import { baselineNativeLotsFromPayload, collectionsBaselineDigest } from "./ticker-merge";
import { configPayloadEdits } from "./plugin-config-merge";
import { clearSyncedProfileAnalytics, setSyncedProfileAnalytics } from "./profile-analytics";
import type { collectWatchlistFormulas } from "./sanitize";
import { sanitizeTickerMetadata } from "./ticker-payload";
import { defaultWatchlistTickers } from "../tickers/starter-symbols";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import {
  SYNC_SNAPSHOT_SCHEMA_VERSION,
  SyncHistoryUnavailableError,
  SyncRevisionConflictError,
  type SyncBaselineStore,
  type SyncContributor,
  type SyncSnapshot,
  type SyncSnapshotResponse,
  type SyncTransport,
} from "./types";

afterEach(removeTempDbFiles);
const configSaves = captureConfigSaves();

type SyncRuntimeOptions = Parameters<typeof syncRuntime>[0];

/** A controller syncing through `transport`; state and dispatch default to an idle app. */
function startController(options: SyncRuntimeOptions): CloudSyncController {
  const controller = new CloudSyncController();
  controller.setRuntime(syncRuntime(options));
  return controller;
}

/** The runtime an app hands the controller; each call is a new runtime, as when the app re-creates it. */
function syncRuntime({
  transport,
  contributors = [],
  getState = () => ({} as AppState),
  dispatch = () => {},
  baselineStore,
  tickerRepository,
  getSessionIdentity,
  getAccountId,
}: {
  tickerRepository?: TickerRepository;
  transport: SyncTransport;
  contributors?: SyncContributor[];
  getState?: () => AppState;
  dispatch?: (action: AppAction) => void;
  baselineStore?: SyncBaselineStore;
  getSessionIdentity?: () => object | null;
  getAccountId?: () => string | null | undefined;
}): Parameters<CloudSyncController["setRuntime"]>[0] {
  return {
    getState,
    dispatch,
    tickerRepository: tickerRepository ?? {} as TickerRepository,
    ...(baselineStore ? { baselineStore } : {}),
    getSessionIdentity,
    getAccountId,
    getContributors: () => contributors.map((contributor) => ({ pluginId: "test", contributor })),
    getTransport: () => ({ pluginId: "test", transport }),
  };
}

/** Another client's snapshot holding one schema 1 contributor payload, written at `createdAt`. */
function remoteSnapshot(contributorId: string, payload: unknown, createdAt: string, clientId = "remote-client"): SyncSnapshot {
  return {
    schemaVersion: SYNC_SNAPSHOT_SCHEMA_VERSION,
    appId: "gloomberb",
    clientId,
    createdAt,
    contributors: { [contributorId]: { schemaVersion: 1, updatedAt: createdAt, payload } },
  };
}

test.each(["same session", "restart during sign-out", "different account after restart"])("sign-out opens a fresh workspace and preserves edits for their account: %s", async (scenario) => {
  let account: string | null = "account-a";
  let identity: object | null = {};
  let listener: (() => void) | undefined;
  let pendingSync = Promise.resolve();
  let state = createInitialState(createDefaultConfig(":memory:"));
  const originalConfig = state.config;
  const persistence = new AppPersistence(":memory:");
  const baselineStore = createSyncBaselineStore(persistence.pluginState);
  const workspaceStore = createAccountWorkspaceStore(persistence.pluginState);
  const repository = new TickerRepository(persistence.tickers);
  const ticker = createTestTicker("AAPL", "Apple");
  let interruptSignOut = scenario === "restart during sign-out";
  let remote = remoteSnapshot("core.config", __syncContributorInternalsForTests.collectCoreConfigPayload(originalConfig), "2026-10-01T00:00:00.000Z");
  let revision = 8;
  const transport: SyncTransport = {
    id: "account-cloud",
    isAvailable: () => identity !== null,
    pullSnapshot: async () => ({ snapshot: remote, revision, updatedAt: remote.createdAt }),
    pushSnapshot: async (snapshot, options) => {
      expect(options?.baseRevision).toBe(revision);
      remote = snapshot;
      return { revision: ++revision, updatedAt: snapshot.createdAt };
    },
  };
  const start = () => {
    const controller = new CloudSyncController();
    controller.setRuntime({ ...syncRuntime({
      transport, contributors: [coreConfigSyncContributor], getState: () => state,
      dispatch: (action) => { state = appReducer(state, action); },
      baselineStore, getSessionIdentity: () => identity, getAccountId: () => identity ? account : account === null ? null : undefined,
    }), tickerRepository: repository, workspaceStore: {
      ...workspaceStore,
      finish: async (accountId, history) => {
        if (accountId === null && interruptSignOut) {
          interruptSignOut = false;
          throw new Error("Workspace installation interrupted");
        }
        await workspaceStore.finish(accountId, history);
      },
    } });
    return controller;
  };
  let controller = start();
  const subscribe = () => subscribeToCloudVerification({
    getCurrentUser: () => account ? { id: account } : null,
    isSignedIn: () => account !== null,
    getVerifiedSessionIdentity: () => identity,
    subscribeCurrentUser: (next) => { listener = next; return () => { listener = undefined; }; },
  }, () => { pendingSync = controller.requestSync({ reason: "session-verified", force: true }); },
  (id) => controller.resetAccount(id), () => controller.retireSession());
  let stop = subscribe();
  try {
    await controller.requestSync();
    state = appReducer(state, { type: "SET_THEME", theme: "green" });
    state = appReducer(state, { type: "RENAME_LAYOUT", index: 0, name: "Unsynced layout" });
    state = { ...state, tickers: new Map([["AAPL", ticker]]) };
    await repository.saveTicker(ticker);
    controller.schedulePush("unsynced-edit");
    identity = null;
    listener!();
    await controller.requestSync();
    expect(workspaceStore.owner()).toBe("account-a");
    expect(state.tickers.has("AAPL")).toBe(true);

    account = null;
    listener!();
    expect(isAccountWorkspaceBlocked(workspaceStore, null)).toBe(true);
    await controller.requestSync({ reason: "workspace" });
    if (scenario === "restart during sign-out") {
      expect(workspaceStore.pending()).toEqual({ accountId: null });
      expect(isAccountWorkspaceBlocked(workspaceStore, null)).toBe(true);
    }
    remote = remoteSnapshot("core.config", __syncContributorInternalsForTests.collectCoreConfigPayload({
      ...originalConfig, baseCurrency: "EUR",
    }), "2026-10-02T00:00:00.000Z");
    revision = 9;
    if (scenario !== "same session") {
      stop();
      controller.clearRuntime();
      controller = start();
      stop = subscribe();
    }
    await controller.requestSync({ reason: "startup" });
    expect(workspaceStore.owner()).toBeNull();
    expect(isAccountWorkspaceBlocked(workspaceStore, null)).toBe(false);
    const visitor = resolveInitialAppConfig({ initialConfig: createDefaultConfig(":memory:"), hasDesktopWindowBridge: false });
    expect(state.config).toMatchObject({
      layouts: visitor.layouts.map(({ name, layout }) => ({ name, layout })),
      portfolios: visitor.portfolios, watchlists: visitor.watchlists, theme: visitor.theme,
    });
    const seeded = defaultWatchlistTickers(visitor.watchlists[0]!.id);
    expect([...state.tickers.values()].map(({ metadata }) => metadata)).toEqual(seeded);
    expect((await repository.loadAllTickers()).map(({ metadata }) => metadata.name).sort()).toEqual(seeded.map(({ name }) => name).sort());

    account = scenario === "different account after restart" ? "account-b" : "account-a";
    identity = {};
    expect(isAccountWorkspaceBlocked(workspaceStore, account)).toBe(true);
    listener!();
    await pendingSync;
    const expectedTheme = account === "account-a" ? "green" : originalConfig.theme;
    const expectedLayout = account === "account-a" ? "Unsynced layout" : originalConfig.layouts[0]!.name;
    const cloud = remote.contributors["core.config"]!.payload as typeof originalConfig;
    expect(state.config.theme).toBe(expectedTheme);
    expect(state.config.layouts[0]!.name).toBe(expectedLayout);
    expect(state.config.baseCurrency).toBe("EUR");
    expect(cloud.theme).toBe(expectedTheme);
    expect(cloud.layouts[0]!.name).toBe(expectedLayout);
    expect(baselineStore.loadAccountId!()).toBe(account);
    expect(isAccountWorkspaceBlocked(workspaceStore, account)).toBe(false);
    const restoredSymbols = account === "account-a" ? ["AAPL"] : [];
    expect([...state.tickers.keys()]).toEqual(restoredSymbols);
    expect((await repository.loadAllTickers()).map((record) => record.metadata.ticker)).toEqual(restoredSymbols);
  } finally {
    stop();
    controller.clearRuntime();
    persistence.close();
  }
});

// One running app keeps its transport when its signed-in account changes.
// Exercise the same auth subscription used by the terminal, desktop and web.
test("the next launch goes on syncing the account the last one opened", async () => {
  const path = createTempDbPath("sync-relaunch");
  const cloud = createSharedCloud();
  let config = createDefaultConfig(":memory:");
  for (const theme of ["green", "amber"]) {
    const persistence = new AppPersistence(path);
    const workspaceStore = createAccountWorkspaceStore(persistence.pluginState);
    let state = createInitialState(config);
    const controller = new CloudSyncController();
    controller.setRuntime({ ...syncRuntime({
      transport: cloud.transport({ online: true }), contributors: [coreConfigSyncContributor], getState: () => state,
      dispatch: (action) => { state = appReducer(state, action); },
      baselineStore: createSyncBaselineStore(persistence.pluginState), getAccountId: () => "account-a",
    }), tickerRepository: new TickerRepository(persistence.tickers), workspaceStore });
    try {
      await controller.requestSync({ reason: "startup" });
      expect(isAccountWorkspaceBlocked(workspaceStore, "account-a")).toBe(false);
      state = appReducer(state, { type: "SET_THEME", theme });
      await controller.requestSync({ reason: "state-change" });
      expect(cloud.config()?.theme).toBe(theme);
    } finally {
      controller.clearRuntime();
      persistence.close();
    }
    config = state.config;
  }
});

test.each([2, 20])("switching accounts keeps local and cloud holdings separate at revision %i", async (revision) => {
  let account: string | null = "account-a";
  let identity: object | null = {};
  let listener: (() => void) | undefined;
  let pendingSync = Promise.resolve();
  const persistence = new AppPersistence(":memory:");
  const repository = new TickerRepository(persistence.tickers);
  const workspaceStore = createAccountWorkspaceStore(persistence.pluginState);
  let state = createInitialState(createDefaultConfig(":memory:"));
  const holding = (symbol: string, shares: number, avgCost: number) => createTestTicker(symbol, symbol, {
    portfolios: ["main"], positions: [{ portfolio: "main", broker: "manual", shares, avgCost }],
  });
  const holdingA = holding("AAPL", 5, 135);
  const holdingB = holding("MSFT", 9, 300);
  await repository.saveTicker(holdingA);
  state = { ...state, tickers: new Map([["AAPL", holdingA]]) };
  const accountB = {
    ...state.config,
    theme: "green",
    portfolios: [{ id: "main", name: "Account B", currency: "USD" }],
    layouts: state.config.layouts.map((layout) => ({ ...layout, name: `Account B ${layout.name}` })),
  };
  const date = "2026-10-01T00:00:00.000Z";
  const snapshotB = remoteSnapshot("core.config", __syncContributorInternalsForTests.collectCoreConfigPayload(accountB), date);
  snapshotB.contributors["core.collections"] = {
    schemaVersion: 1, updatedAt: date, payload: { tickers: [holdingB.metadata] },
  };
  const snapshots = new Map([
    ["account-a", { snapshot: null as SyncSnapshot | null, revision: 0 }],
    ["account-b", { snapshot: snapshotB, revision }],
  ]);
  const symbols = () => [...state.tickers.keys()];
  const pushes: string[] = [];
  const transport: SyncTransport = {
    id: "account-cloud",
    isAvailable: () => account !== null,
    pullSnapshot: async () => {
      if (account === "account-b" && pushes.length === 1) expect(symbols()).toEqual([]);
      return { ...snapshots.get(account!)!, updatedAt: null };
    },
    pushSnapshot: async (snapshot, options) => {
      const cloud = snapshots.get(account!)!;
      expect(options?.baseRevision).toBe(cloud.revision);
      pushes.push(account!);
      snapshots.set(account!, { snapshot, revision: cloud.revision + 1 });
      return { revision: cloud.revision + 1, updatedAt: snapshot.createdAt };
    },
  };
  const controller = new CloudSyncController();
  let interruptInstall = revision === 20;
  const runtime = () => ({ ...syncRuntime({
    transport,
    contributors: [coreConfigSyncContributor, coreCollectionsSyncContributor],
    getState: () => state,
    dispatch: (action) => { state = appReducer(state, action); },
    baselineStore: createSyncBaselineStore(persistence.pluginState),
    getSessionIdentity: () => identity,
    getAccountId: () => account,
  }), tickerRepository: repository, workspaceStore: {
    ...workspaceStore,
    finish: async (accountId: string | null, history: Parameters<typeof workspaceStore.finish>[1]) => {
      if (accountId === "account-b" && interruptInstall) {
        interruptInstall = false;
        throw new Error("Workspace installation interrupted");
      }
      await workspaceStore.finish(accountId, history);
    },
  } });
  controller.setRuntime(runtime());
  const stop = subscribeToCloudVerification({
    getCurrentUser: () => account ? { id: account } : null,
    isSignedIn: () => account !== null,
    getVerifiedSessionIdentity: () => identity,
    subscribeCurrentUser: (next) => { listener = next; return () => { listener = undefined; }; },
  }, () => { pendingSync = controller.requestSync({ reason: "session-verified", force: true }); },
  (id) => controller.resetAccount(id), () => controller.retireSession());
  const switchTo = (id: string | null) => {
    account = id;
    identity = id ? {} : null;
    listener!();
    return pendingSync;
  };
  const checkHolding = (snapshot: SyncSnapshot | null, ticker: ReturnType<typeof holding>) => {
    const payload = snapshot?.contributors["core.collections"]?.payload as { tickers: Array<typeof ticker.metadata> };
    expect(payload.tickers.map(({ ticker, positions }) => ({ ticker, positions }))).toEqual([
      { ticker: ticker.metadata.ticker, positions: ticker.metadata.positions },
    ]);
  };
  try {
    await controller.requestSync({ reason: "startup" });
    expect(workspaceStore.owner()).toBe("account-a");
    checkHolding(snapshots.get("account-a")!.snapshot, holdingA);
    expect(symbols()).toEqual(["AAPL"]);
    state = appReducer(state, { type: "NEW_LAYOUT", name: "Account A edit" });
    const unsynced = holding("AAPL", 7, 142);
    state = { ...state, tickers: new Map([["AAPL", unsynced]]) };
    await repository.saveTicker(unsynced);
    await switchTo("account-b");
    if (revision === 20) {
      expect(workspaceStore.owner()).toBe("account-a");
      expect(workspaceStore.pending()).toEqual({ accountId: "account-b" });
      expect(pushes).toEqual(["account-a"]);
      controller.clearRuntime();
      controller.setRuntime(runtime());
      await controller.requestSync({ reason: "startup", force: true });
    }
    expect(workspaceStore.pending()).toBeNull();
    expect(workspaceStore.owner()).toBe("account-b");

    const cloud = snapshots.get("account-b")!.snapshot.contributors["core.config"]!.payload as typeof accountB;
    expect({ local: state.config.layouts.map((layout) => layout.name), cloud: cloud.layouts.map((layout) => layout.name) })
      .toEqual({ local: accountB.layouts.map((layout) => layout.name), cloud: accountB.layouts.map((layout) => layout.name) });
    expect(state.config.theme).toBe("green");
    expect(cloud.portfolios).toEqual(accountB.portfolios);
    expect(symbols()).toEqual(["MSFT"]);
    expect((await repository.loadAllTickers()).map((ticker) => ticker.metadata.ticker)).toEqual(["MSFT"]);
    checkHolding(snapshots.get("account-b")!.snapshot, holdingB);
    checkHolding(snapshots.get("account-a")!.snapshot, holdingA);

    controller.clearRuntime();
    controller.setRuntime(runtime());
    await switchTo("account-a");
    expect(state.tickers.get("AAPL")?.metadata.positions).toEqual(unsynced.metadata.positions);
    expect(state.config.layouts.map((layout) => layout.name)).toContain("Account A edit");
    checkHolding(snapshots.get("account-a")!.snapshot, unsynced);
    expect(symbols()).toEqual(["AAPL"]);
  } finally {
    stop();
    controller.clearRuntime();
    persistence.close();
  }
});

test("an account reset drops an old account's pending pull and persisted merge state", async () => {
  let account = "account-a";
  let local = { value: "a" };
  let baseline: Record<string, unknown> | null = null;
  let memos: Record<string, unknown> | null = null;
  const latePull = Promise.withResolvers<SyncSnapshotResponse>();
  const oldSnapshot = remoteSnapshot("test.data", { value: "a" }, "2026-10-01T00:00:00.000Z");
  let delayPull = false;
  const applied: string[] = [];
  const pushes: string[] = [];
  const contributor: SyncContributor = {
    id: "test.data",
    schemaVersion: 1,
    collect: () => local,
    apply: (payload, context) => {
      if (account === "account-b") {
        expect(context.baselinePayload).toBeNull();
        expect(context.memo!.get()).toBeNull();
      }
      local = payload as typeof local;
      applied.push(local.value);
      context.memo!.set({ account });
    },
  };
  const transport: SyncTransport = {
    id: "account-cloud",
    isAvailable: () => true,
    pullSnapshot: async () => delayPull ? latePull.promise : {
      snapshot: account === "account-a" ? oldSnapshot : remoteSnapshot("test.data", { value: "b" }, "2026-10-02T00:00:00.000Z"),
      revision: account === "account-a" ? 10 : 2,
      updatedAt: null,
    },
    pushSnapshot: async () => {
      pushes.push(account);
      return { revision: 11, updatedAt: "2026-10-02T00:00:00.000Z" };
    },
  };
  const controller = startController({ transport, contributors: [contributor], baselineStore: {
    load: () => baseline,
    save: (next) => { baseline = next; },
    loadMemos: () => memos,
    saveMemos: (next) => { memos = next; },
  } });
  try {
    await controller.requestSync();
    delayPull = true;
    const oldRun = controller.requestSync();
    // The second account can sync before the old account's request returns.
    account = "account-b";
    controller.resetAccount();
    expect(baseline).toEqual({});
    expect(memos).toEqual({});
    expect(controller.getStatus().revision).toBeNull();
    delayPull = false;
    await controller.requestSync();
    latePull.resolve({ snapshot: oldSnapshot, revision: 10, updatedAt: null });
    await oldRun;

    expect(applied).toEqual(["a", "b"]);
    expect(local).toEqual({ value: "b" });
    expect(controller.getStatus().revision).toBe(2);
    expect(pushes).toEqual([]);
    expect(baseline).toEqual({ "test.data": { value: "b" } });
    expect(memos).toEqual({ "test.data": { account: "account-b" } });
  } finally {
    controller.clearRuntime();
  }
});

test("a late contributor cannot restore the previous account's revision or edit memo", async () => {
  const applying = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let value = "a";
  let revision = 10;
  let local = { value };
  let delayApply = false;
  let memos: Record<string, unknown> | null = null;
  const controller = startController({
    contributors: [{
      id: "test.data",
      schemaVersion: 1,
      collect: () => local,
      apply: async (payload, context) => {
        if (delayApply) {
          applying.resolve();
          await release.promise;
          context.memo!.set({ account: "old" });
        }
        if (context.isCurrent()) local = payload as typeof local;
      },
    }],
    baselineStore: {
      load: () => null,
      save: () => {},
      loadMemos: () => memos,
      saveMemos: (next) => { memos = next; },
    },
    transport: {
      id: "account-cloud",
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: remoteSnapshot("test.data", { value }, "2026-10-01T00:00:00.000Z"), revision, updatedAt: null }),
      pushSnapshot: async () => { throw new Error("matching copies should not push"); },
    },
  });
  try {
    await controller.requestSync();
    delayApply = true;
    revision = 11;
    const oldRun = controller.requestSync();
    await applying.promise;
    controller.resetAccount();
    delayApply = false;
    value = "b";
    revision = 2;
    await controller.requestSync();
    release.resolve();
    await oldRun;
    value = "b-edited-elsewhere";
    revision = 3;
    await controller.requestSync();

    expect(local).toEqual({ value });
    expect(controller.getStatus()).toMatchObject({ phase: "synced", revision: 3, error: null });
    expect(memos).toEqual({});
  } finally {
    controller.clearRuntime();
  }
});

test("an older read on the same account leaves its newer synced state in place", async () => {
  let local = { value: "current" };
  let revision = 10;
  let remote = remoteSnapshot("test.data", local, "2026-10-02T00:00:00.000Z");
  const applied: unknown[] = [];
  let pushes = 0;
  const controller = startController({
    contributors: [{
      id: "test.data",
      schemaVersion: 1,
      collect: () => local,
      apply: (payload) => { local = payload as typeof local; applied.push(payload); },
    }],
    transport: {
      id: "stale-read",
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: remote, revision, updatedAt: remote.createdAt }),
      pushSnapshot: async () => { pushes += 1; return { revision: 11, updatedAt: remote.createdAt }; },
    },
  });
  try {
    await controller.requestSync();
    revision = 9;
    remote = remoteSnapshot("test.data", { value: "stale" }, "2026-10-01T00:00:00.000Z");
    await controller.requestSync({ reason: "poll" });

    expect(local).toEqual({ value: "current" });
    expect(applied).toEqual([{ value: "current" }]);
    expect(controller.getStatus()).toMatchObject({ phase: "synced", revision: 10, error: null });
    expect(pushes).toBe(0);
  } finally {
    controller.clearRuntime();
  }
});

test("an available custom transport syncs without a Cloud session", async () => {
  const pushed: SyncSnapshot[] = [];
  const controller = startController({
    getSessionIdentity: () => null,
    contributors: [{ id: "test.data", schemaVersion: 1, collect: () => ({ local: true }) }],
    transport: {
      id: "custom-sync",
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: null, revision: 0, updatedAt: null }),
      pushSnapshot: async (snapshot) => { pushed.push(snapshot); return { revision: 1, updatedAt: snapshot.createdAt }; },
    },
  });
  try {
    await controller.requestSync();
    expect(pushed.map((snapshot) => snapshot.contributors["test.data"]?.payload)).toEqual([{ local: true }]);
    expect(controller.getStatus()).toMatchObject({ phase: "synced", revision: 1 });
  } finally {
    controller.clearRuntime();
  }
});

test("keeps workspace edits made while the app was closed and uploads them", async () => {
  // The CLI writes config.json directly, so at launch local state looks
  // pristine and the cloud copy used to overwrite it.
  const syncedConfig = createDefaultConfig("/tmp/gloomberb-sync-offline-edit-test");
  syncedConfig.portfolios = [{ id: "main", name: "Main", currency: "USD" }];
  const syncedPayload = __syncContributorInternalsForTests.collectCoreConfigPayload(syncedConfig);
  const stored: Record<string, unknown> = { "core.config": syncedPayload };
  const baselineStore: SyncBaselineStore = {
    load: () => stored,
    save: (payloads) => Object.assign(stored, payloads),
  };

  let state = createInitialState({
    ...syncedConfig,
    portfolios: [...syncedConfig.portfolios, { id: "research", name: "Research", currency: "USD" }],
  });
  const dispatch = (action: AppAction) => {
    state = appReducer(state, action);
  };
  const pushes: SyncSnapshot[] = [];
  const transport: SyncTransport = {
    id: "offline-edit",
    isAvailable: () => true,
    pullSnapshot: async () => ({
      snapshot: remoteSnapshot("core.config", syncedPayload, "2026-08-23T10:00:00.000Z"),
      revision: 4,
      updatedAt: "2026-08-23T10:00:00.000Z",
    }),
    pushSnapshot: async (snapshot) => {
      pushes.push(snapshot);
      return { revision: 5, updatedAt: "2026-08-23T10:00:05.000Z" };
    },
  };

  const controller = startController({ transport, contributors: [coreConfigSyncContributor], getState: () => state, dispatch, baselineStore });

  await controller.requestSync({ reason: "startup" });

  const pushedPortfolios = (pushes[0]?.contributors["core.config"]?.payload as {
    portfolios: Array<{ id: string }>;
  }).portfolios.map((portfolio) => portfolio.id);
  expect(state.config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", "research"]);
  expect(pushedPortfolios).toEqual(["main", "research"]);
  expect((stored["core.config"] as { portfolios: Array<{ id: string }> }).portfolios).toHaveLength(2);
});

/**
 * Merge history kept in plugin state that refuses reads while `readable` is false or for `unreadableKeys`, and
 * writes while `writable` is false.
 */
function failingHistoryStorage(stored: Map<string, unknown>) {
  const storage = { readable: true, writable: true, unreadableKeys: new Set<string>(), writes: [] as string[] };
  const store = () => createSyncBaselineStore({
    get: <T,>(pluginId: string, key: string) => {
      if (!storage.readable || storage.unreadableKeys.has(key)) throw new Error("database is locked");
      return stored.has(key) ? { pluginId, key, value: stored.get(key) as T, schemaVersion: 1, updatedAt: 0 } : null;
    },
    set: (_pluginId, key, value) => {
      if (!storage.writable) throw new Error("disk is full");
      storage.writes.push(key);
      stored.set(key, value);
    },
  });
  return Object.assign(storage, { store });
}

function portfolioIds(payload: unknown): string[] {
  return (payload as { portfolios: Array<{ id: string }> }).portfolios.map((portfolio) => portfolio.id);
}

test("a sync history storage cannot read is not taken for a device that never synced", async () => {
  const syncedConfig = createDefaultConfig("/tmp/gloomberb-sync-unreadable-history-test");
  syncedConfig.portfolios = [{ id: "main", name: "Main", currency: "USD" }];
  const syncedPayload = __syncContributorInternalsForTests.collectCoreConfigPayload(syncedConfig);
  const stored = new Map<string, unknown>([
    ["account", { id: "account-a" }],
    ["last-synced-payloads", { "core.config": syncedPayload }],
  ]);
  const storage = failingHistoryStorage(stored);
  storage.readable = false;
  // Edited while the app was closed; the cloud still holds what this device last pushed.
  let state = createInitialState({
    ...syncedConfig,
    portfolios: [...syncedConfig.portfolios, { id: "research", name: "Research", currency: "USD" }],
  });
  let dispatched = 0;
  const pushes: SyncSnapshot[] = [];
  const transport: SyncTransport = {
    id: "unreadable-history",
    isAvailable: () => true,
    pullSnapshot: async () => ({
      snapshot: remoteSnapshot("core.config", syncedPayload, "2026-08-23T10:00:00.000Z"),
      revision: 4,
      updatedAt: "2026-08-23T10:00:00.000Z",
    }),
    pushSnapshot: async (snapshot) => {
      pushes.push(snapshot);
      return { revision: 5, updatedAt: "2026-08-23T10:00:05.000Z" };
    },
  };
  const controller = startController({
    transport, contributors: [coreConfigSyncContributor], getState: () => state,
    dispatch: (action) => { dispatched += 1; state = appReducer(state, action); },
    baselineStore: storage.store(), getAccountId: () => "account-a",
  });
  try {
    await controller.requestSync({ reason: "startup" });
    expect(state.config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", "research"]);
    expect(dispatched).toBe(0);
    expect(pushes).toEqual([]);
    expect(storage.writes).toEqual([]);
    expect(controller.getStatus().phase).toBe("error");

    storage.readable = true;
    await controller.requestSync({ reason: "poll" });
    expect(state.config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", "research"]);
    expect(pushes.map((snapshot) => portfolioIds(snapshot.contributors["core.config"]!.payload))).toEqual([["main", "research"]]);
    expect(portfolioIds((stored.get("last-synced-payloads") as Record<string, unknown>)["core.config"])).toEqual(["main", "research"]);
    expect(stored.get("account")).toEqual({ id: "account-a" });
    expect(controller.getStatus().phase).toBe("synced");
  } finally {
    controller.clearRuntime();
  }
});

test("a sync history storage could not save is saved before it decides a later merge", async () => {
  const syncedConfig = createDefaultConfig("/tmp/gloomberb-sync-unsaved-history-test");
  syncedConfig.portfolios = [{ id: "main", name: "Main", currency: "USD" }];
  const portfolio = (id: string) => ({ id, name: id, currency: "USD" });
  const payloadWith = (ids: string[]) => __syncContributorInternalsForTests.collectCoreConfigPayload({
    ...syncedConfig, portfolios: ids.map(portfolio),
  });
  const stored = new Map<string, unknown>([["last-synced-payloads", { "core.config": payloadWith(["main"]) }]]);
  const storage = failingHistoryStorage(stored);
  let remote = remoteSnapshot("core.config", payloadWith(["main"]), "2026-08-23T10:00:00.000Z");
  let revision = 4;
  let pushes = 0;
  const transport: SyncTransport = {
    id: "unsaved-history",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: remote, revision, updatedAt: remote.createdAt }),
    pushSnapshot: async (snapshot) => {
      pushes += 1;
      remote = snapshot;
      return { revision: ++revision, updatedAt: snapshot.createdAt };
    },
  };
  let state = createInitialState({ ...syncedConfig, portfolios: ["main", "research"].map(portfolio) });
  const controller = startController({
    transport, contributors: [coreConfigSyncContributor], getState: () => state,
    dispatch: (action) => { state = appReducer(state, action); }, baselineStore: storage.store(),
  });
  try {
    storage.writable = false;
    await controller.requestSync({ reason: "startup" });
    expect(portfolioIds(remote.contributors["core.config"]!.payload)).toEqual(["main", "research"]);
    expect(controller.getStatus().phase).toBe("error");

    // Until the history is saved, a later edit waits instead of moving the cloud further from it.
    state = { ...state, config: { ...state.config, portfolios: [...state.config.portfolios, portfolio("growth")] } };
    await controller.requestSync({ reason: "state-change" });
    expect(pushes).toBe(1);

    storage.writable = true;
    await controller.requestSync({ reason: "poll" });
    expect(pushes).toBe(2);
    expect(controller.getStatus().phase).toBe("synced");
    expect(portfolioIds((stored.get("last-synced-payloads") as Record<string, unknown>)["core.config"]))
      .toEqual(["main", "research", "growth"]);
  } finally {
    controller.clearRuntime();
  }
});

test.each([
  ["a damaged merge baseline", "last-synced-payloads", "UPDATE plugin_state SET value = '{\"core.config\":' WHERE plugin_id = 'core.sync' AND key = ?"],
  ["edit memos from another schema version", "contributor-memos", "UPDATE plugin_state SET schema_version = 2 WHERE plugin_id = 'core.sync' AND key = ?"],
])("%s pauses sync and stays stored instead of reading as never synced", async (_row, key, damage) => {
  const persistence = new AppPersistence(createTempDbPath("sync-history-row"));
  const syncedConfig = createDefaultConfig("/tmp/gloomberb-sync-damaged-history-test");
  syncedConfig.portfolios = [{ id: "main", name: "Main", currency: "USD" }];
  const syncedPayload = __syncContributorInternalsForTests.collectCoreConfigPayload(syncedConfig);
  const baselineStore = createSyncBaselineStore(persistence.pluginState);
  const writeHistory = () => {
    baselineStore.save({ "core.config": syncedPayload });
    baselineStore.saveMemos!({});
  };
  baselineStore.saveAccountId!("account-a");
  writeHistory();
  persistence.database.connection.query(damage).run(key);
  const rows = () => persistence.database.connection
    .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM plugin_state WHERE plugin_id = 'core.sync' AND key = ?")
    .get(key)!.count;
  let state = createInitialState({
    ...syncedConfig,
    portfolios: [...syncedConfig.portfolios, { id: "research", name: "Research", currency: "USD" }],
  });
  let dispatched = 0;
  const pushes: SyncSnapshot[] = [];
  const transport: SyncTransport = {
    id: "damaged-history",
    isAvailable: () => true,
    pullSnapshot: async () => ({
      snapshot: remoteSnapshot("core.config", syncedPayload, "2026-08-23T10:00:00.000Z"),
      revision: 4,
      updatedAt: "2026-08-23T10:00:00.000Z",
    }),
    pushSnapshot: async (snapshot) => {
      pushes.push(snapshot);
      return { revision: 5, updatedAt: "2026-08-23T10:00:05.000Z" };
    },
  };
  const controller = startController({
    transport, contributors: [coreConfigSyncContributor], getState: () => state,
    dispatch: (action) => { dispatched += 1; state = appReducer(state, action); },
    baselineStore, getAccountId: () => "account-a",
  });
  try {
    await controller.requestSync({ reason: "startup" });
    expect(state.config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main", "research"]);
    expect(dispatched).toBe(0);
    expect(pushes).toEqual([]);
    expect(controller.getStatus().phase).toBe("error");
    expect(rows()).toBe(1);

    writeHistory();
    await controller.requestSync({ reason: "poll" });
    expect(pushes.map((snapshot) => portfolioIds(snapshot.contributors["core.config"]!.payload))).toEqual([["main", "research"]]);
    expect(controller.getStatus().phase).toBe("synced");
  } finally {
    controller.clearRuntime();
    persistence.close();
  }
});

test("history the cloud already holds is saved again first, and a new runtime merges against it without reading it back", async () => {
  const syncedConfig = createDefaultConfig("/tmp/gloomberb-sync-held-history-test");
  syncedConfig.layouts.forEach((tab, i) => { tab.id = `tab-${i}`; });
  const portfolio = (id: string) => ({ id, name: id, currency: "USD" });
  const payloadWith = (ids: string[]) => __syncContributorInternalsForTests.collectCoreConfigPayload({
    ...syncedConfig, portfolios: ids.map(portfolio),
  });
  const stored = new Map<string, unknown>([["last-synced-payloads", { "core.config": payloadWith(["main"]) }]]);
  const storage = failingHistoryStorage(stored);
  const baselineStore = storage.store();
  // The cloud already holds this device's edit, as after a push whose history save was lost.
  let remote = remoteSnapshot("core.config", payloadWith(["main", "research"]), "2026-08-23T10:00:00.000Z");
  let revision = 4;
  let pushes = 0;
  const transport: SyncTransport = {
    id: "held-history",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: remote, revision, updatedAt: remote.createdAt }),
    pushSnapshot: async (snapshot) => {
      pushes += 1;
      remote = snapshot;
      return { revision: ++revision, updatedAt: snapshot.createdAt };
    },
  };
  let state = createInitialState({ ...syncedConfig, portfolios: ["main", "research"].map(portfolio) });
  const runtime = () => syncRuntime({
    transport, contributors: [coreConfigSyncContributor], getState: () => state,
    dispatch: (action) => { state = appReducer(state, action); }, baselineStore,
  });
  const controller = new CloudSyncController();
  controller.setRuntime(runtime());
  try {
    storage.writable = false;
    await controller.requestSync({ reason: "startup" });
    expect(pushes).toBe(0);
    expect(controller.getStatus().phase).toBe("error");

    // The app hands over a new runtime on the same store; the history it could not save is still the one to use.
    controller.setRuntime(runtime());
    storage.writable = true;
    storage.unreadableKeys.add("last-synced-payloads");
    state = { ...state, config: { ...state.config, portfolios: [...state.config.portfolios, portfolio("growth")] } };
    await controller.requestSync({ reason: "state-change" });
    expect(pushes).toBe(1);
    expect(portfolioIds(remote.contributors["core.config"]!.payload)).toEqual(["main", "research", "growth"]);
    expect(portfolioIds((stored.get("last-synced-payloads") as Record<string, unknown>)["core.config"]))
      .toEqual(["main", "research", "growth"]);
    expect(controller.getStatus().phase).toBe("synced");
  } finally {
    controller.clearRuntime();
  }
});

test("edit memos storage could not save are pushed by a new runtime without reading them back", async () => {
  const stored = new Map<string, unknown>();
  const storage = failingHistoryStorage(stored);
  const baselineStore = storage.store();
  let note = "draft";
  const contributor: SyncContributor = {
    id: "test.notes",
    schemaVersion: 1,
    observe: ({ memo }) => {
      if (!memo.get()) memo.set({ editedAt: "2026-08-23T09:00:00.000Z" });
    },
    collect: ({ memo }) => ({ note, edit: memo?.get() ?? null }),
  };
  const pushed: unknown[] = [];
  const transport: SyncTransport = {
    id: "unsaved-memos",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: null, revision: null, updatedAt: null }),
    pushSnapshot: async (snapshot) => {
      pushed.push(snapshot.contributors["test.notes"]!.payload);
      return { revision: pushed.length, updatedAt: snapshot.createdAt };
    },
  };
  const runtime = () => syncRuntime({ transport, contributors: [contributor], baselineStore });
  const controller = new CloudSyncController();
  controller.setRuntime(runtime());
  try {
    storage.writable = false;
    await controller.requestSync({ reason: "startup" });
    expect(controller.getStatus().phase).toBe("error");

    controller.setRuntime(runtime());
    storage.writable = true;
    storage.unreadableKeys.add("contributor-memos");
    note = "final";
    await controller.requestSync({ reason: "state-change" });
    expect(pushed).toEqual([
      { note: "draft", edit: { editedAt: "2026-08-23T09:00:00.000Z" } },
      { note: "final", edit: { editedAt: "2026-08-23T09:00:00.000Z" } },
    ]);
    expect(stored.get("contributor-memos")).toEqual({ "test.notes": { editedAt: "2026-08-23T09:00:00.000Z" } });
    expect(controller.getStatus().phase).toBe("synced");
  } finally {
    controller.clearRuntime();
  }
});

test("a push that lands after its sync was retired is recorded as this device's history, unless the account changed", async () => {
  const stored = new Map<string, unknown>();
  const storage = failingHistoryStorage(stored);
  let value = "signed-out";
  const contributor: SyncContributor = { id: "test.data", schemaVersion: 1, collect: () => ({ value }) };
  let landing = Promise.withResolvers<void>();
  let land = Promise.withResolvers<void>();
  let revision = 0;
  const transport: SyncTransport = {
    id: "retired-push",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: null, revision: null, updatedAt: null }),
    pushSnapshot: async () => {
      landing.resolve();
      await land.promise;
      return { revision: ++revision, updatedAt: "2026-08-23T10:00:00.000Z" };
    },
  };
  const controller = startController({ transport, contributors: [contributor], baselineStore: storage.store() });
  try {
    // Signed out while the push was on its way: the cloud holds it, so the history must too.
    const signedOut = controller.requestSync({ reason: "startup" });
    await landing.promise;
    controller.retireSession();
    land.resolve();
    await signedOut;
    expect(stored.get("last-synced-payloads")).toEqual({ "test.data": { value: "signed-out" } });

    // Another account signed in while the push was on its way: its history stays empty.
    value = "account-switch";
    landing = Promise.withResolvers<void>();
    land = Promise.withResolvers<void>();
    const switched = controller.requestSync({ reason: "state-change" });
    await landing.promise;
    controller.resetAccount("account-b");
    land.resolve();
    await switched;
    expect(stored.get("last-synced-payloads")).toEqual({});
  } finally {
    controller.clearRuntime();
  }
});

test("history a store could not save is written by a new runtime on that store, never into another store", async () => {
  const storedA = new Map<string, unknown>();
  const storedB = new Map<string, unknown>();
  const storageA = failingHistoryStorage(storedA);
  const storageB = failingHistoryStorage(storedB);
  const storeA = storageA.store();
  let available = true;
  let value = "first";
  const contributor: SyncContributor = { id: "test.data", schemaVersion: 1, collect: () => ({ value }) };
  let revision = 0;
  const transport: SyncTransport = {
    id: "store-change",
    isAvailable: () => available,
    pullSnapshot: async () => ({ snapshot: null, revision: null, updatedAt: null }),
    pushSnapshot: async () => ({ revision: ++revision, updatedAt: "2026-08-23T10:00:00.000Z" }),
  };
  const runtime = (baselineStore: SyncBaselineStore) => syncRuntime({ transport, contributors: [contributor], baselineStore });
  const controller = new CloudSyncController();
  try {
    storageA.writable = false;
    controller.setRuntime(runtime(storeA));
    await controller.requestSync({ reason: "startup" });
    controller.setRuntime(runtime(storeA));
    storageA.writable = true;
    available = false;
    await controller.requestSync({ reason: "poll" });
    expect(storedA.get("last-synced-payloads")).toEqual({ "test.data": { value: "first" } });

    storageA.writable = false;
    available = true;
    value = "second";
    await controller.requestSync({ reason: "state-change" });
    controller.setRuntime(runtime(storageB.store()));
    available = false;
    await controller.requestSync({ reason: "poll" });
    expect(storageB.writes).toEqual([]);
    expect(storedA.get("last-synced-payloads")).toEqual({ "test.data": { value: "first" } });
  } finally {
    controller.clearRuntime();
  }
});

test("does not push local state when the initial pull fails", async () => {
  let pushes = 0;
  const transport: SyncTransport = {
    id: "failing-pull",
    isAvailable: () => true,
    pullSnapshot: () => Promise.reject(new Error("pull failed")),
    pushSnapshot: async () => {
      pushes += 1;
      return { revision: 1, updatedAt: new Date().toISOString() };
    },
  };
  const controller = startController({ transport });

  await controller.requestSync({ force: true });

  expect(pushes).toBe(0);
  expect(controller.getStatus()).toMatchObject({ phase: "error", error: "pull failed" });
});

test("rejects incompatible snapshot versions before applying or pushing", async () => {
  let applied = 0;
  let pushes = 0;
  const contributor: SyncContributor = {
    id: "test.settings",
    schemaVersion: 2,
    collect: () => ({ local: true }),
    apply: () => {
      applied += 1;
    },
  };
  const snapshot = {
    schemaVersion: SYNC_SNAPSHOT_SCHEMA_VERSION + 1,
    appId: "gloomberb",
    clientId: "future-client",
    createdAt: "2026-07-26T00:00:00.000Z",
    contributors: {},
  } as unknown as SyncSnapshot;
  const transport: SyncTransport = {
    id: "future-snapshot",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot, revision: 1, updatedAt: snapshot.createdAt }),
    pushSnapshot: async () => {
      pushes += 1;
      return { revision: 2, updatedAt: snapshot.createdAt };
    },
  };
  const controller = startController({ transport, contributors: [contributor] });

  await controller.requestSync({ force: true });

  expect(applied).toBe(0);
  expect(pushes).toBe(0);
  expect(controller.getStatus()).toMatchObject({
    phase: "error",
    error: `Unsupported sync snapshot schema version ${SYNC_SNAPSHOT_SCHEMA_VERSION + 1}; expected ${SYNC_SNAPSHOT_SCHEMA_VERSION}`,
  });
});

test("rejects incompatible contributor versions before applying or pushing", async () => {
  let applied = 0;
  let pushes = 0;
  const contributor: SyncContributor = {
    id: "test.settings",
    schemaVersion: 2,
    collect: () => ({ local: true }),
    apply: () => {
      applied += 1;
    },
  };
  const snapshot = remoteSnapshot("test.settings", { remote: true }, "2026-07-26T00:00:00.000Z", "old-client");
  const transport: SyncTransport = {
    id: "old-contributor",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot, revision: 1, updatedAt: snapshot.createdAt }),
    pushSnapshot: async () => {
      pushes += 1;
      return { revision: 2, updatedAt: snapshot.createdAt };
    },
  };
  const controller = startController({ transport, contributors: [contributor] });

  await controller.requestSync({ force: true });

  expect(applied).toBe(0);
  expect(pushes).toBe(0);
  expect(controller.getStatus()).toMatchObject({
    phase: "error",
    error: "Unsupported sync contributor schema for test.settings: 1; expected 2",
  });
});

test("keeps startup layout changes while serializing pull and push", async () => {
  let state = createInitialState(createDefaultConfig("/tmp/gloomberb-sync-controller-test"));
  const dispatch = (action: AppAction) => {
    state = appReducer(state, action);
  };
  let resolvePull!: (response: SyncSnapshotResponse) => void;
  const deferredPull = new Promise<SyncSnapshotResponse>((resolve) => {
    resolvePull = resolve;
  });
  let pulls = 0;
  const pushes: Array<{
    snapshot: SyncSnapshot;
    options?: { baseRevision?: number | null };
  }> = [];
  const transport: SyncTransport = {
    id: "deferred-pull",
    isAvailable: () => true,
    pullSnapshot: () => {
      pulls += 1;
      return deferredPull;
    },
    pushSnapshot: async (snapshot, options) => {
      pushes.push({ snapshot, options });
      return { revision: 8, updatedAt: "2026-07-13T10:00:08.000Z" };
    },
  };
  const contributor: SyncContributor = {
    ...coreConfigSyncContributor,
    apply: (payload, context) => {
      const config = __syncContributorInternalsForTests.mergeConfigPayload(
        context.state.config,
        payload,
        context.baselineState.config,
      );
      if (config) context.dispatch({ type: "SET_CONFIG", config });
    },
  };
  const controller = startController({ transport, contributors: [contributor], getState: () => state, dispatch });

  const startupSync = controller.requestSync({ reason: "startup" });
  const startupPane = {
    instanceId: "help:startup",
    paneId: "help",
    binding: { kind: "none" as const },
  };
  const localLayout = {
    ...state.config.layout,
    instances: [...state.config.layout.instances, startupPane],
    floating: [
      ...state.config.layout.floating,
      { instanceId: startupPane.instanceId, x: 4, y: 3, width: 60, height: 20 },
    ],
  };
  dispatch({
    type: "SET_CONFIG",
    config: {
      ...state.config,
      layout: localLayout,
      layouts: state.config.layouts.map((saved, index) => (
        index === state.config.activeLayoutIndex ? { ...saved, layout: localLayout } : saved
      )),
    },
  });
  const queuedPush = controller.requestSync({ reason: "state-change" });

  const remoteConfig = createDefaultConfig("/remote/path-is-not-synced");
  remoteConfig.theme = "green";
  resolvePull({
    snapshot: remoteSnapshot(
      "core.config",
      __syncContributorInternalsForTests.collectCoreConfigPayload(remoteConfig),
      "2026-07-13T10:00:07.000Z",
    ),
    revision: 7,
    updatedAt: "2026-07-13T10:00:07.000Z",
  });
  await Promise.all([startupSync, queuedPush]);

  const pushedConfig = pushes[0]?.snapshot.contributors["core.config"]?.payload as {
    layout: AppState["config"]["layout"];
  };
  expect(pulls).toBe(2);
  expect(pushes).toHaveLength(1);
  expect(pushes[0]?.options).toEqual({ baseRevision: 7 });
  expect(state.config.theme).toBe("green");
  expect(state.config.layout.instances).toContainEqual(startupPane);
  expect(pushedConfig.layout.instances).toContainEqual(startupPane);
});

test("keeps a layout switched to while a pull is in flight", async () => {
  let state = createInitialState(createDefaultConfig("/tmp/gloomberb-sync-layout-roundtrip-test"));
  const dispatch = (action: AppAction) => {
    state = appReducer(state, action);
  };

  let resolvePull!: (response: SyncSnapshotResponse) => void;
  const deferredPull = new Promise<SyncSnapshotResponse>((resolve) => {
    resolvePull = resolve;
  });
  const pushes: SyncSnapshot[] = [];
  const transport: SyncTransport = {
    id: "deferred-layout-pull",
    isAvailable: () => true,
    pullSnapshot: () => deferredPull,
    pushSnapshot: async (snapshot) => {
      pushes.push(snapshot);
      return { revision: 12, updatedAt: "2026-07-21T10:00:12.000Z" };
    },
  };
  const controller = startController({ transport, contributors: [coreConfigSyncContributor], getState: () => state, dispatch });

  const startupSync = controller.requestSync({ reason: "startup" });
  dispatch({ type: "SWITCH_LAYOUT", index: 2 });
  const queuedPush = controller.requestSync({ reason: "state-change" });

  const remoteConfig = createDefaultConfig("/remote/path-is-not-synced");
  remoteConfig.theme = "green";
  remoteConfig.layout = remoteConfig.layouts[1]!.layout;
  remoteConfig.activeLayoutIndex = 1;
  resolvePull({
    snapshot: remoteSnapshot(
      "core.config",
      __syncContributorInternalsForTests.collectCoreConfigPayload(remoteConfig),
      "2026-07-21T10:00:11.000Z",
    ),
    revision: 11,
    updatedAt: "2026-07-21T10:00:11.000Z",
  });
  await Promise.all([startupSync, queuedPush]);

  const pushedConfig = pushes[0]?.contributors["core.config"]?.payload as {
    activeLayoutIndex: number;
  };
  expect(state.config.theme).toBe("green");
  expect(state.config.activeLayoutIndex).toBe(2);
  expect(pushedConfig.activeLayoutIndex).toBe(2);
});

// Two clients on one account used to trade views: a pull replaced live pane
// state with the other device's, the resulting config change pushed this
// device's view straight back, and an open detail or a scrolled tab strip
// reset every few seconds on both.
test("another device's layout never replaces this device's view", async () => {
  let state = createInitialState(createDefaultConfig("/tmp/gloomberb-sync-view-test"));
  const dispatch = (action: AppAction) => {
    state = appReducer(state, action);
  };
  dispatch({
    type: "UPDATE_PLUGIN_PANE_STATE",
    paneId: "portfolio-list:main",
    pluginId: "jobs",
    key: "jobs:open",
    value: "NVDA",
  });
  dispatch({ type: "UPDATE_PANE_STATE", paneId: "ticker-detail:main", patch: { activeTabId: "filings" } });

  const remoteConfig = createDefaultConfig("/remote/path-is-not-synced");
  remoteConfig.theme = "green";
  const remotePayload = __syncContributorInternalsForTests.collectCoreConfigPayload(remoteConfig) as {
    layouts: Array<Record<string, unknown>>;
  };
  // A device on an older build still sends the view it is looking at.
  remotePayload.layouts[0] = {
    ...remotePayload.layouts[0],
    paneState: {
      "portfolio-list:main": { pluginState: { jobs: { "jobs:open": null } } },
      "ticker-detail:main": { activeTabId: "overview" },
    },
    focusedPaneId: "chat:main",
  };
  const pushes: SyncSnapshot[] = [];
  const transport: SyncTransport = {
    id: "remote-view",
    isAvailable: () => true,
    pullSnapshot: async () => ({
      snapshot: remoteSnapshot("core.config", remotePayload, "2026-09-20T10:00:00.000Z"),
      revision: 3,
      updatedAt: "2026-09-20T10:00:00.000Z",
    }),
    pushSnapshot: async (snapshot) => {
      pushes.push(snapshot);
      return { revision: 4, updatedAt: "2026-09-20T10:00:01.000Z" };
    },
  };
  const controller = startController({ transport, contributors: [coreConfigSyncContributor], getState: () => state, dispatch });

  await controller.requestSync({ reason: "startup" });

  expect(state.config.theme).toBe("green");
  expect(state.paneState["portfolio-list:main"]?.pluginState?.jobs?.["jobs:open"]).toBe("NVDA");
  expect(state.paneState["ticker-detail:main"]?.activeTabId).toBe("filings");

  // Looking at something else is not a reason to talk to the cloud again.
  const pushesAfterFirstSync = pushes.length;
  dispatch({
    type: "UPDATE_PLUGIN_PANE_STATE",
    paneId: "portfolio-list:main",
    pluginId: "jobs",
    key: "jobs:open",
    value: "AMD",
  });
  await controller.requestSync({ reason: "state-change" });

  expect(pushes).toHaveLength(pushesAfterFirstSync);
  expect(state.paneState["portfolio-list:main"]?.pluginState?.jobs?.["jobs:open"]).toBe("AMD");
});

test("the launch's early read is the first sync's pull, and only for the session that asked for it", async () => {
  let identity: object | null = {};
  let pulls = 0;
  const applied: unknown[] = [];
  const transport: SyncTransport = {
    id: "early-read",
    isAvailable: () => identity !== null,
    pullSnapshot: async () => {
      pulls += 1;
      return { snapshot: remoteSnapshot("test.data", { read: pulls }, "2026-10-01T00:00:00.000Z"), revision: pulls, updatedAt: null };
    },
    pushSnapshot: async () => ({ revision: 9, updatedAt: "2026-10-01T00:00:01.000Z" }),
  };
  const contributor: SyncContributor = {
    id: "test.data", schemaVersion: 1,
    collect: () => applied.at(-1) ?? null,
    apply: (payload) => { applied.push(payload); },
  };
  const controller = startController({ transport, contributors: [contributor], getSessionIdentity: () => identity });

  controller.prefetchPull();
  controller.prefetchPull();
  expect(controller.hasEarlyPullInHand()).toBe(false);
  await Bun.sleep(0);
  expect(controller.hasEarlyPullInHand()).toBe(true);
  await controller.requestSync({ reason: "startup" });
  expect(pulls).toBe(1);
  expect(applied).toEqual([{ read: 1 }]);
  expect(controller.hasEarlyPullInHand()).toBe(false);

  // Read for a session that has since been replaced: never applied.
  controller.prefetchPull();
  await Bun.sleep(0);
  identity = {};
  await controller.requestSync({ reason: "session-verified", force: true });
  expect(applied).toEqual([{ read: 1 }, { read: 3 }]);
});

test("pulls remote changes on later syncs instead of only once per session", async () => {
  const applied: unknown[] = [];
  const contributor: SyncContributor = {
    id: "test.data",
    schemaVersion: 1,
    collect: () => ({ local: applied.at(-1) ?? null }),
    apply: (payload) => {
      applied.push(payload);
    },
  };
  let remote = { value: 1 };
  let remoteRevision = 4;
  let pulls = 0;
  const transport: SyncTransport = {
    id: "repeat-pull",
    isAvailable: () => true,
    pullSnapshot: async () => {
      pulls += 1;
      return {
        snapshot: remoteSnapshot("test.data", remote, "2026-08-27T00:00:00.000Z"),
        revision: remoteRevision,
        updatedAt: "2026-08-27T00:00:00.000Z",
      };
    },
    pushSnapshot: async () => ({ revision: remoteRevision + 1, updatedAt: "2026-08-27T00:00:01.000Z" }),
  };
  const controller = startController({ transport, contributors: [contributor] });

  await controller.requestSync({ reason: "startup" });
  remote = { value: 2 };
  remoteRevision = 12;
  await controller.requestSync({ reason: "poll" });

  expect(pulls).toBe(2);
  expect(applied).toEqual([{ value: 1 }, { value: 2 }]);
});

// The cloud copy's signature is kept between polls; another write
// that comes back under a revision number seen before must not reuse it.
test("a cloud copy written again under a revision number seen before is compared as written", async () => {
  let local: unknown = { value: 1 };
  const contributor: SyncContributor = { id: "test.data", schemaVersion: 1, collect: () => local };
  let remote = remoteSnapshot("test.data", { value: 1 }, "2026-08-27T00:00:00.000Z", "device-a");
  let pushes = 0;
  const transport: SyncTransport = {
    id: "same-revision",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: remote, revision: 7, updatedAt: remote.createdAt }),
    pushSnapshot: async () => {
      pushes += 1;
      return { revision: 8, updatedAt: "2026-08-27T00:00:02.000Z" };
    },
  };
  const controller = startController({ transport, contributors: [contributor] });

  await controller.requestSync({ reason: "startup" });
  await controller.requestSync({ reason: "poll" });
  // A rewritten copy at the same revision, which this device already holds.
  remote = remoteSnapshot("test.data", { value: 2 }, "2026-08-27T00:00:01.000Z", "device-b");
  local = { value: 2 };
  await controller.requestSync({ reason: "poll" });

  expect(pushes).toBe(0);
});

test("a broker profile removed on one device stays removed after another device that synced it since syncs", async () => {
  // One cloud document, written whole by each device after it pulls.
  let cloud: { snapshot: SyncSnapshot | null; revision: number } = { snapshot: null, revision: 0 };
  const transport: SyncTransport = {
    id: "shared-cloud",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: cloud.snapshot, revision: cloud.snapshot ? cloud.revision : null, updatedAt: null }),
    pushSnapshot: async (snapshot) => {
      cloud = { snapshot, revision: cloud.revision + 1 };
      return { revision: cloud.revision, updatedAt: "2026-09-29T00:00:00.000Z" };
    },
  };
  const flex = { id: "ibkr-flex", brokerType: "ibkr", label: "IBKR Flex", config: { token: "secret" }, lastSyncedAt: 100 };
  const signedIn = { id: "signed-in-ibkr", brokerType: "signed-in", label: "Interactive Brokers", connectionMode: "ibkr", config: {}, lastSyncedAt: 100 };
  const device = () => {
    let state = createInitialState({
      ...createDefaultConfig("/tmp/gloomberb-sync-broker-removal-test"),
      brokerInstances: [flex, signedIn],
    });
    const stored: Record<string, unknown> = {};
    const controller = startController({
      transport,
      contributors: [coreConfigSyncContributor],
      getState: () => state,
      dispatch: (action) => { state = appReducer(state, action); },
      baselineStore: { load: () => stored, save: (payloads) => Object.assign(stored, payloads) },
    });
    const setBrokerInstances = (brokerInstances: AppState["config"]["brokerInstances"]) => {
      state = appReducer(state, { type: "SET_CONFIG", config: { ...state.config, brokerInstances } });
    };
    return { controller, profileIds: () => state.config.brokerInstances.map((instance) => instance.id), setBrokerInstances };
  };
  const laptop = device();
  const desktop = device();
  await laptop.controller.requestSync({ reason: "startup" });
  await desktop.controller.requestSync({ reason: "startup" });

  laptop.setBrokerInstances([flex]);
  await laptop.controller.requestSync({ reason: "state-change" });
  // The desktop's own broker sync moved the profile before it saw the removal.
  desktop.setBrokerInstances([flex, { ...signedIn, lastSyncedAt: 200 }]);
  await desktop.controller.requestSync({ reason: "state-change" });
  await laptop.controller.requestSync({ reason: "poll" });

  const cloudProfiles = (cloud.snapshot?.contributors["core.config"]?.payload as { brokerInstances: Array<{ id: string }> })
    .brokerInstances.map((instance) => instance.id);
  expect({ laptop: laptop.profileIds(), desktop: desktop.profileIds(), cloud: cloudProfiles }).toEqual({
    laptop: ["ibkr-flex"],
    desktop: ["ibkr-flex"],
    cloud: ["ibkr-flex"],
  });
});

/**
 * A signed-in app on its own machine. Its config, sync baseline and memos
 * survive a restart. A terminal has no desktop windows, so like the terminal
 * app it draws a pane in one as a floating pane.
 */
function createDevice(cloud: ReturnType<typeof createSharedCloud>, name: string, { terminal = false, repository }: { terminal?: boolean; repository?: TickerRepository } = {}) {
  let config = createDefaultConfig(`/devices/${name}`);
  let baseline: Record<string, unknown> | null = null;
  let memos: Record<string, unknown> | null = null;
  let state!: AppState;
  let controller: CloudSyncController | null = null;
  const device = {
    online: true,
    contributor: coreConfigSyncContributor,
    moreContributors: [] as SyncContributor[],
    phase: () => controller!.getStatus().phase,
    history: () => ({ baseline: baseline?.["core.config"], memo: memos?.["core.config"] }),
    restartFromDisk: () => {
      const saved = configSaves.findLast(entry => entry.dataDir === config.dataDir);
      device.restart(saved ?? createDefaultConfig(config.dataDir));
    },
    afterPush: undefined as (() => void) | undefined,
    duringPull: undefined as (() => void) | undefined,
    beforePush: undefined as (() => Promise<void>) | undefined,
    /** Sees what sync is about to apply, as the app does before it applies it. */
    onSyncDispatch: undefined as ((action: AppAction) => void) | undefined,
    get state() { return state; },
    dispatch: (action: AppAction) => {
      state = appReducer(state, terminal && action.type === "SET_CONFIG"
        ? { ...action, config: materializeDetachedLayouts(action.config) }
        : action);
    },
    sync: (reason: string) => controller!.requestSync({ reason }),
    /** The app's own reaction to a change, and its last write as it closes. */
    changed: () => controller!.schedulePush("state-change"),
    flush: () => controller!.flush(),
    whenIdle: () => controller!.whenIdle(),
    mergedPulls: () => controller!.getMergedPullCount(),
    /** Quits, then launches again from config.json, read the way a launch reads it. */
    restart: (disk?: AppState["config"]) => {
      config = disk ?? state?.config ?? config;
      controller?.clearRuntime();
      const saved = JSON.parse(JSON.stringify(normalizeConfigForSave(config))) as Record<string, unknown>;
      const loaded = normalizeLoadedConfig(saved, config.dataDir).config;
      state = createInitialState(terminal ? materializeDetachedLayouts(loaded) : loaded);
      controller = startController({
        transport: cloud.transport(device),
        tickerRepository: repository,
        contributors: [device.contributor, ...repository ? [coreCollectionsSyncContributor] : [], ...device.moreContributors],
        getState: () => state,
        dispatch: (action) => {
          device.onSyncDispatch?.(action);
          device.dispatch(action);
        },
        baselineStore: {
          load: () => baseline,
          save: (payloads) => { baseline = payloads; },
          loadMemos: () => memos,
          saveMemos: (next) => { memos = next; },
        },
      });
    },
    layoutNames: () => state.config.layouts.map((layout) => layout.name),
  };
  device.restart();
  return device;
}

const DEFAULT_LAYOUT_NAMES = createDefaultConfig("/devices/defaults").layouts.map((layout) => layout.name);

test("legacy news refreshes on either device do not change the synced workspace", async () => {
  const cloud = createSharedCloud();
  const current = createDevice(cloud, "current");
  const homeTicker = current.state.config.layout.instances.find((pane) => pane.paneId === "ticker-research")!;
  const monitorTop = current.state.config.layouts.find((entry) => entry.name === "Monitor")!
    .layout.instances.find((pane) => pane.paneId === "news-top")!;
  const tickerKey = "articles:AAPL::v2";
  const topKey = "top:curated:articles:v2";
  const tickerState = (title: string) => ({ pluginState: { "ticker-research": { [tickerKey]: [{ title }] } } });
  const monitorState = { pluginState: { news: { [topKey]: [{ title: "Monitor headline" }] } } };
  current.dispatch({ type: "UPDATE_PANE_STATE", paneId: homeTicker.instanceId, patch: { activeTabId: "news" } });
  await current.sync("startup");
  let pushes = 0;
  current.beforePush = async () => { pushes += 1; };
  cloud.updateConfig((config) => ({
    ...config, layouts: config.layouts.map((saved) => ({ ...saved, paneState: {
      ...(saved.name === "Home" ? { [homeTicker.instanceId]: tickerState("Remote ticker headline") } : {}),
      ...(saved.name === "Monitor" ? { [monitorTop.instanceId]: monitorState } : {}),
    } })),
  }));
  const { layout, layouts, activeLayoutIndex } = current.state.config;
  const local = current.state.paneState[homeTicker.instanceId];
  await current.sync("poll");
  expect(current.state.config.layout).toBe(layout);
  expect(current.state.config.layouts).toBe(layouts);
  expect(current.state.paneState[homeTicker.instanceId]).toBe(local);
  expect(pushes).toBe(0);

  for (const title of ["Local ticker headline", "Next local headline"]) {
    current.dispatch({ type: "UPDATE_PANE_STATE", paneId: homeTicker.instanceId, patch: tickerState(title) });
    expect(current.state.config.layouts[activeLayoutIndex]?.paneState?.[homeTicker.instanceId])
      .toMatchObject(tickerState(title));
    await current.sync("state-change");
    expect(pushes).toBe(0);
  }

  const help = createPaneInstance("help", { instanceId: "help:monitor" });
  cloud.updateConfig((config) => ({
    ...config, layouts: config.layouts.map((saved) => saved.name === "Monitor" ? { ...saved, layout: {
      ...saved.layout,
      instances: [...saved.layout.instances, help],
      floating: [...saved.layout.floating, { instanceId: help.instanceId, x: 4, y: 3, width: 55, height: 17 }],
    } } : saved),
  }));
  await current.sync("poll");
  const monitor = current.state.config.layouts.find((saved) => saved.name === "Monitor")!;
  expect(current.state.config.activeLayoutIndex).toBe(activeLayoutIndex);
  expect(monitor.layout.instances).toContainEqual(help);
  expect(monitor.paneState?.[monitorTop.instanceId]).toBeUndefined();
});

function cloudLayoutNames(cloud: ReturnType<typeof createSharedCloud>): string[] | undefined {
  return cloud.config()?.layouts.map((layout) => layout.name);
}

/** The portfolio list settles its cursor while the app starts, which rewrites the pane state its layout mirrors. */
function settleCursorAtLaunch(device: ReturnType<typeof createDevice>): () => void {
  return () => device.dispatch({ type: "UPDATE_PANE_STATE", paneId: "portfolio-list:main", patch: { cursorSymbol: "AAPL" } });
}

// A layout edited on the Mac was gone the next day once the Linux
// terminal started. Its cursor settled during its first pull, the pulled
// layout was refused as if Linux had edited its own, and its startup push
// wrote the older layout over the Mac's everywhere.
test("a layout edited on one device survives another device's launch", async () => {
  const cloud = createSharedCloud();
  const linux = createDevice(cloud, "linux");
  const mac = createDevice(cloud, "mac");
  await linux.sync("startup");
  await mac.sync("startup");

  mac.dispatch({ type: "NEW_LAYOUT", name: "Mac edit" });
  await mac.sync("state-change");
  linux.restart();
  linux.duringPull = settleCursorAtLaunch(linux);
  await linux.sync("startup");
  mac.restart();
  await mac.sync("startup");

  const edited = [...DEFAULT_LAYOUT_NAMES, "Mac edit"];
  expect({ linux: linux.layoutNames(), mac: mac.layoutNames(), cloud: cloudLayoutNames(cloud) })
    .toEqual({ linux: edited, mac: edited, cloud: edited });
});

test("a device's first sync takes the cloud's layout instead of pushing its own", async () => {
  const cloud = createSharedCloud();
  const mac = createDevice(cloud, "mac");
  await mac.sync("startup");
  mac.dispatch({ type: "NEW_LAYOUT", name: "Mac edit" });
  await mac.sync("state-change");

  const laptop = createDevice(cloud, "laptop");
  laptop.duringPull = settleCursorAtLaunch(laptop);
  await laptop.sync("startup");

  const edited = [...DEFAULT_LAYOUT_NAMES, "Mac edit"];
  expect({ laptop: laptop.layoutNames(), cloud: cloudLayoutNames(cloud) }).toEqual({ laptop: edited, cloud: edited });
});

// A link in an email lands its reader in the web app on the view it names, signed out. They sign in, and this
// browser's first sync takes the layout the account's other devices saved, which never held that view.
test("a link's view is opened again on the layout a first sync takes, and reaches the cloud as an edit", async () => {
  const cloud = createSharedCloud();
  const mac = createDevice(cloud, "mac");
  await mac.sync("startup");
  mac.dispatch({ type: "NEW_LAYOUT", name: "Mac edit" });
  await mac.sync("state-change");

  const browser = createDevice(cloud, "browser");
  const view = createPaneInstance("help", { instanceId: "help:link" });
  const shownOn = (config: AppState["config"] | undefined) => config?.layout.instances.some((pane) => pane.instanceId === view.instanceId);
  const opened: string[] = [];
  let dialogOpen = false;
  let keptLink: string | null = null;
  const keeper = createLandingViewKeeper({
    links: { load: () => null, save: (link) => { keptLink = link?.url ?? null; } },
    now: Date.now,
    mergedPulls: browser.mergedPulls,
    syncIdle: browser.whenIdle,
    blocked: () => dialogOpen,
    open: (url) => {
      opened.push(url);
      // As in the app, opening a view that is on screen adds no second one.
      if (shownOn(browser.state.config)) return;
      const layout = browser.state.config.layout;
      browser.dispatch({ type: "UPDATE_LAYOUT", layout: {
        ...layout,
        instances: [...layout.instances, view],
        floating: [...layout.floating, { instanceId: view.instanceId, x: 4, y: 3, width: 55, height: 17 }],
      } });
    },
  });
  browser.onSyncDispatch = (action) => noteSyncDispatch(action, browser.state.config);
  const stop = subscribeWorkspaceSwapped(keeper.workspaceSwapped);
  const settled = async () => {
    await browser.whenIdle();
    await Bun.sleep(0);
  };
  try {
    keeper.landed("gloomberb://fn/HELP");
    expect({ keptLink, shown: shownOn(browser.state.config) }).toEqual({ keptLink: "gloomberb://fn/HELP", shown: false });

    // The sign-in dialog is still up when the first sync puts the Mac's layout on screen.
    dialogOpen = true;
    await browser.sync("startup");
    await settled();
    const edited = [...DEFAULT_LAYOUT_NAMES, "Mac edit"];
    expect({ layouts: browser.layoutNames(), shown: shownOn(browser.state.config), opened }).toEqual({ layouts: edited, shown: false, opened: [] });

    // The dialog closes while the next pass is still reading the cloud: the view waits for that pass too.
    let underPull: unknown;
    browser.duringPull = () => {
      browser.duringPull = undefined;
      dialogOpen = false;
      keeper.settle();
      underPull = shownOn(browser.state.config);
    };
    await browser.sync("poll");
    await settled();
    expect({ underPull, shown: shownOn(browser.state.config), opened }).toEqual({ underPull: false, shown: true, opened: ["gloomberb://fn/HELP"] });
    // The view is back on the account's merged workspace: a reload has nothing left to bring back.
    expect(keptLink).toBeNull();
    await browser.sync("state-change");
    expect({ layouts: cloudLayoutNames(cloud), shown: shownOn(cloud.config()) }).toEqual({ layouts: edited, shown: true });

    // From here the workspace is the account's: a layout another device saves later is not the sign-in.
    await mac.sync("poll");
    const macLayout = mac.state.config.layout;
    mac.dispatch({ type: "UPDATE_LAYOUT", layout: {
      ...macLayout,
      instances: macLayout.instances.filter((pane) => pane.instanceId !== view.instanceId),
      floating: macLayout.floating.filter((entry) => entry.instanceId !== view.instanceId),
    } });
    await mac.sync("state-change");
    await browser.sync("poll");
    await settled();
    expect({ shown: shownOn(browser.state.config), opened: opened.length }).toEqual({ shown: false, opened: 1 });
  } finally {
    stop();
  }
});

type Device = ReturnType<typeof createDevice>;

function addPane(device: Device, instanceId: string) {
  const { layout } = device.state.config;
  device.dispatch({ type: "UPDATE_LAYOUT", layout: {
    ...layout,
    instances: [...layout.instances, createPaneInstance("help", { instanceId })],
    floating: [...layout.floating, { instanceId, x: 4, y: 3, width: 55, height: 17 }],
  } });
}

async function syncedDevices() {
  const cloud = createSharedCloud();
  const web = createDevice(cloud, "web");
  const desktop = createDevice(cloud, "desktop");
  const config = desktop.state.config;
  desktop.dispatch({ type: "SET_CONFIG", config: {
    ...config, layouts: config.layouts.map((tab, index) => ({ ...tab, id: `tab-${index}` })),
  } });
  await desktop.sync("startup");
  await web.sync("startup");
  return { cloud, web, desktop };
}

async function expectConvergence(cloud: ReturnType<typeof createSharedCloud>, devices: Device[], names: string[]) {
  const revision = cloud.revision();
  for (const device of devices) {
    await device.sync("poll");
    device.restart();
    await device.sync("startup");
    expect(device.layoutNames()).toEqual(names);
    const { layout, layouts, activeLayoutIndex } = device.state.config;
    expect(layout).toEqual(layouts[activeLayoutIndex]!.layout);
    expect(layouts.map(tab => tab.id)).toEqual(cloud.config()!.layouts.map(tab => tab.id));
  }
  expect(cloudLayoutNames(cloud)).toEqual(names);
  const remote = cloud.config()!;
  expect(remote.layout).toEqual(remote.layouts[remote.activeLayoutIndex]!.layout);
  expect(cloud.revision()).toBe(revision);
}

/** The v0.21.4 wire format and memo. A later offline edit sends the entire local list.
 * After adopting a workspace the old client echoes only the fields it understands. */
function legacyConfigContributor(): SyncContributor {
  const { collectCoreConfigPayload, layoutIntent } = __syncContributorInternalsForTests;
  return {
    id: "core.config",
    schemaVersion: 1,
    observe({ state, baselinePayload, memo }) {
      const intent = layoutIntent(state.config);
      if (baselinePayload && intent !== layoutIntent(baselinePayload) && intent !== (memo.get() as { intent?: string } | null)?.intent) {
        memo.set({ intent, editedAt: Date.now() });
      }
    },
    apply(payload, { state, dispatch, memo, baselinePayload }) {
      const { layout, layouts, activeLayoutIndex, layoutEditedAt } = payload as AppState["config"] & { layoutEditedAt: number };
      const previous = memo!.get() as { editedAt: number; synced?: unknown } | null;
      if (previous && !previous.synced && layoutIntent(state.config) !== layoutIntent(baselinePayload)
        && previous.editedAt > layoutEditedAt) return;
      const config = { ...state.config, layout, layouts, activeLayoutIndex };
      dispatch({ type: "SET_CONFIG", config });
      memo!.set({ intent: layoutIntent(config), editedAt: layoutEditedAt, synced: { layout, layouts, activeLayoutIndex, layoutEditedAt } });
    },
    collect({ state, memo }) {
      const saved = memo!.get() as { editedAt: number; synced?: object } | null;
      return { ...collectCoreConfigPayload(state.config) as object, layoutEditedAt: saved?.editedAt ?? Date.now(), ...saved?.synced };
    },
  };
}

/** v0.21.7's `core.config`: it neither reads nor sends the rows' order of a watchlist, its formula rows, or a portfolio's weight of PATH. */
function contributorWithoutRows(): SyncContributor {
  const without = (payload: unknown) => {
    const { watchlistOrders: _orders, watchlistFormulas: _formulas, portfolioSymbolWeights: _weights, ...rest } = payload as Record<string, unknown>;
    return rest;
  };
  return {
    ...coreConfigSyncContributor,
    edits: configPayloadEdits,
    collect: async (context) => without(await coreConfigSyncContributor.collect(context)),
    apply: (payload, context) => coreConfigSyncContributor.apply!(without(payload), { ...context, snapshot: undefined }),
  };
}

test("a watchlist's row order outlives an older app's pushes, a reset reaches a device that was away, and of two orders one wins whole", async () => {
  const cloud = createSharedCloud();
  const stores: AppPersistence[] = [];
  const device = (name: string) => {
    const persistence = new AppPersistence(":memory:");
    stores.push(persistence);
    return createDevice(cloud, name, { repository: new TickerRepository(persistence.tickers) });
  };
  const [desk, laptop, old] = [device("desk"), device("laptop"), device("old")];
  for (const current of [desk, laptop]) current.moreContributors = [watchlistOrdersSyncContributor];
  old.contributor = contributorWithoutRows();
  for (const entry of [desk, laptop, old]) entry.restart();
  const listId = desk.state.config.watchlists[0]!.id;
  const add = (entry: Device, symbol: string) => entry.dispatch({ type: "UPDATE_TICKER", ticker: createTestTicker(symbol, symbol, { watchlists: [listId] }) });
  const arrange = (entry: Device, order: string[] | null) => entry.dispatch({ type: "SET_CONFIG", config: setWatchlistOrder(entry.state.config, listId, order) });
  const rename = (entry: Device, name: string) => entry.dispatch({ type: "SET_CONFIG", config: {
    ...entry.state.config, watchlists: entry.state.config.watchlists.map((list) => ({ ...list, name })),
  } });
  const seen = (entry: Device) => {
    const { name, order } = entry.state.config.watchlists[0]!;
    return { name, order, members: [...entry.state.tickers.values()].filter((row) => row.metadata.watchlists.includes(listId)).map((row) => row.metadata.ticker).sort() };
  };
  const poll = async (...devices: Device[]) => { for (const entry of devices) await entry.sync("poll"); };
  try {
    for (const symbol of ["AAPL", "MSFT", "NVDA"]) add(desk, symbol);
    await poll(desk, laptop, old);
    arrange(desk, ["NVDA", "AAPL", "MSFT"]);
    await poll(desk, old, laptop, desk);
    const settled = cloud.revision();
    // The older app takes the order for no edit of its own to push back, however often it pulls.
    await poll(old, laptop, desk, old, laptop, desk);
    expect(cloud.revision()).toBe(settled);
    expect(seen(old).order).toBeUndefined();

    // The older app edits the list and pushes a copy without the order.
    rename(old, "Tech");
    add(old, "TSLA");
    await poll(old);
    expect(cloud.config()).not.toHaveProperty("watchlistOrders");
    await poll(laptop, desk, laptop);
    const ordered = { name: "Tech", order: ["NVDA", "AAPL", "MSFT", "TSLA"], members: ["AAPL", "MSFT", "NVDA", "TSLA"] };
    expect([seen(desk), seen(laptop)]).toEqual([ordered, ordered]);

    // Reset here, then written over by the older app, while the laptop is away.
    arrange(desk, null);
    await poll(desk, old);
    rename(old, "Chips");
    await poll(old, laptop, desk);
    const alphabetical = { ...ordered, name: "Chips", order: undefined };
    expect([seen(desk), seen(laptop)]).toEqual([alphabetical, alphabetical]);

    // Two orders made apart: the last to sync wins, whole, and every ticker stays once.
    arrange(desk, ["TSLA", "NVDA", "MSFT", "AAPL"]);
    arrange(laptop, ["MSFT", "TSLA", "AAPL", "NVDA"]);
    await poll(desk, laptop, desk, laptop);
    const won = { ...alphabetical, order: ["MSFT", "TSLA", "AAPL", "NVDA"] };
    expect([seen(desk), seen(laptop)]).toEqual([won, won]);
  } finally {
    for (const persistence of stores) persistence.close();
  }
});

test("a watchlist's ratios outlive an older app's pushes without being pushed back and forth, and one removed stays removed", async () => {
  const cloud = createSharedCloud();
  const [desk, laptop, old] = [createDevice(cloud, "desk"), createDevice(cloud, "laptop"), createDevice(cloud, "old")];
  for (const current of [desk, laptop]) current.moreContributors = [watchlistOrdersSyncContributor, watchlistFormulasSyncContributor];
  old.contributor = contributorWithoutRows();
  for (const entry of [desk, laptop, old]) entry.restart();
  const listId = desk.state.config.watchlists[0]!.id;
  const ratio = (over: string) => ({ [`${over}:ARCA/SPY:ARCA`]: { expression: `${over}/SPY`, legs: [{ symbol: over, exchange: "ARCA" }, { symbol: "SPY", exchange: "ARCA" }] } });
  const edit = (entry: Device, change: (config: AppConfig) => AppConfig) => entry.dispatch({ type: "SET_CONFIG", config: change(entry.state.config) });
  const add = (entry: Device, over: string) => edit(entry, (config) => addWatchlistFormulas(config, listId, ratio(over), []));
  const rename = (entry: Device, name: string) => edit(entry, (config) => ({ ...config, watchlists: config.watchlists.map((list) => ({ ...list, name })) }));
  const seen = (entry: Device) => { const { name, formulas, order } = entry.state.config.watchlists[0]!; return { name, formulas, order }; };
  const poll = async (...devices: Device[]) => { for (const entry of devices) await entry.sync("poll"); };

  add(desk, "RSP");
  await poll(desk, old, laptop, desk);
  const settled = cloud.revision();
  // The older app takes the row for no edit of its own to push back, however often it pulls.
  await poll(old, laptop, desk, old, laptop, desk);
  expect(cloud.revision()).toBe(settled);
  expect(seen(laptop).formulas).toEqual(ratio("RSP"));
  expect(seen(old).formulas).toBeUndefined();

  // The older app writes its copy over the settings while each of the others adds a row of its own.
  rename(old, "Breadth");
  add(desk, "IWM");
  add(laptop, "MDY");
  await poll(old, desk, laptop, desk, laptop);
  const all = { name: "Breadth", formulas: { ...ratio("RSP"), ...ratio("IWM"), ...ratio("MDY") }, order: undefined };
  expect([seen(desk), seen(laptop)]).toEqual([all, all]);

  // Removed here from a list put in order, then written over by the older app, while the laptop is away.
  edit(desk, (config) => setWatchlistOrder(config, listId, ["MDY:ARCA/SPY:ARCA", "RSP:ARCA/SPY:ARCA", "IWM:ARCA/SPY:ARCA"]));
  edit(desk, (config) => removeWatchlistFormulas(config, listId, ["RSP:ARCA/SPY:ARCA"]));
  await poll(desk, old);
  rename(old, "Size");
  await poll(old, laptop, desk);
  const left = { name: "Size", formulas: { ...ratio("IWM"), ...ratio("MDY") }, order: ["MDY:ARCA/SPY:ARCA", "IWM:ARCA/SPY:ARCA"] };
  expect([seen(desk), seen(laptop)]).toEqual([left, left]);
});

test("a weight and a price level of PATH, whose name reads as a secret's, reach the other devices, outlive an older app's pushes and stay removed", async () => {
  const cloud = createSharedCloud();
  const [desk, laptop, old] = [createDevice(cloud, "desk"), createDevice(cloud, "laptop"), createDevice(cloud, "old")];
  for (const current of [desk, laptop]) current.moreContributors = [portfolioSymbolWeightsSyncContributor];
  old.contributor = contributorWithoutRows();
  for (const entry of [desk, laptop, old]) entry.restart();
  const editBook = (entry: Device, patch: Partial<AppConfig["portfolios"][number]>) => entry.dispatch({ type: "SET_CONFIG", config: {
    ...entry.state.config, portfolios: entry.state.config.portfolios.map((book) => ({ ...book, ...patch })),
  } });
  const level = (id: string) => ({ id, price: 12, color: "#f5a524" });
  const setLevels = (entry: Device, priceLevels: Record<string, unknown>) => entry.dispatch({ type: "SET_CONFIG", config: {
    ...entry.state.config, pluginConfig: { ...entry.state.config.pluginConfig, "ticker-research": { apiToken: "s3cret", priceLevels } },
  } });
  const seen = ({ state: { config } }: Device) => {
    const { name, targetWeights, importedFrom } = config.portfolios[0]!;
    return { name, targetWeights, weights: importedFrom?.weights, levels: config.pluginConfig["ticker-research"]?.priceLevels };
  };
  const poll = async (...devices: Device[]) => { for (const entry of devices) await entry.sync("poll"); };
  const filing = { kind: "13f" as const, cik: "1", name: "Fund", period: "2026-09-30", filed: "2026-11-14" };

  editBook(desk, { targetWeights: { AAPL: 10, PATH: 5 }, importedFrom: { ...filing, weights: { IBM: 0.4, PATH: 0.6 } } });
  setLevels(desk, { AAPL: [level("a")], "PATH:NYSE": [level("p")] });
  await poll(desk, old, laptop, desk);
  const all = { name: "Main Portfolio", targetWeights: { AAPL: 10, PATH: 5 }, weights: { IBM: 0.4, PATH: 0.6 }, levels: { AAPL: [level("a")], "PATH:NYSE": [level("p")] } };
  expect([seen(desk), seen(laptop)]).toEqual([all, all]);
  expect(JSON.stringify(cloud.config())).not.toMatch(/s3cret|"PATH[^"]*":/);
  // On the portfolio itself an older app would strip it, and push the difference back on every pull.
  const settled = cloud.revision();
  await poll(old, laptop, desk, old, laptop, desk);
  expect(cloud.revision()).toBe(settled);

  // The older app writes its copy of the portfolio over the settings, while one of the others changes the weight.
  editBook(old, { name: "Core" });
  editBook(laptop, { targetWeights: { AAPL: 10, PATH: 7 } });
  await poll(old, desk, laptop, desk);
  const renamed = { ...all, name: "Core", targetWeights: { AAPL: 10, PATH: 7 } };
  expect([seen(desk), seen(laptop)]).toEqual([renamed, renamed]);

  // Removed here, then written over by the older app, while the laptop is away.
  editBook(desk, { targetWeights: { AAPL: 10 } });
  setLevels(desk, { AAPL: [level("a")] });
  await poll(desk, old);
  editBook(old, { name: "Growth" });
  await poll(old, laptop, desk);
  const left = { ...renamed, name: "Growth", targetWeights: { AAPL: 10 }, levels: { AAPL: [level("a")] } };
  expect([seen(desk), seen(laptop)]).toEqual([left, left]);
});

test("devices that hold a watchlist's ratios in different orders send the same list, so their polls settle", async () => {
  const cloud = createSharedCloud();
  const [desk, laptop] = [createDevice(cloud, "desk"), createDevice(cloud, "laptop")];
  for (const current of [desk, laptop]) {
    current.moreContributors = [watchlistOrdersSyncContributor, watchlistFormulasSyncContributor];
    current.restart();
  }
  const listId = desk.state.config.watchlists[0]!.id;
  const keyOf = (over: string) => `${over}:ARCA/SPY:ARCA`;
  const edit = (entry: Device, change: (config: AppConfig) => AppConfig) => entry.dispatch({ type: "SET_CONFIG", config: change(entry.state.config) });
  const add = (entry: Device, over: string) => edit(entry, (config) => addWatchlistFormulas(config, listId, {
    [keyOf(over)]: { expression: `${over}/SPY`, legs: [{ symbol: over, exchange: "ARCA" }, { symbol: "SPY", exchange: "ARCA" }] },
  }, []));
  const held = (entry: Device) => Object.keys(entry.state.config.watchlists[0]!.formulas ?? {});
  const poll = async (...devices: Device[]) => { for (const entry of devices) await entry.sync("poll"); };
  /** The revisions three rounds of polls leave behind: one that keeps growing is two devices answering each other. */
  const revisions = async () => {
    const seen: number[] = [];
    for (let round = 0; round < 3; round++) {
      await poll(desk, laptop);
      seen.push(cloud.revision());
    }
    return seen;
  };

  // Both add the same two rows before either has synced, each in its own order.
  for (const over of ["RSP", "IWM"]) add(desk, over);
  for (const over of ["IWM", "RSP"]) add(laptop, over);
  await poll(desk, laptop);
  expect([held(desk), held(laptop)]).toEqual([[keyOf("IWM"), keyOf("RSP")], [keyOf("RSP"), keyOf("IWM")]]);
  let settled = cloud.revision();
  expect(await revisions()).toEqual([settled, settled, settled]);

  // One removes a row and adds it back, which puts it first here, while the other is closed.
  edit(desk, (config) => removeWatchlistFormulas(config, listId, [keyOf("RSP")]));
  await poll(desk);
  add(desk, "RSP");
  await poll(desk, laptop);
  settled = cloud.revision();
  expect(await revisions()).toEqual([settled, settled, settled]);

  // A copy written in the order of the device that sent it is put right by one push.
  cloud.updateConfig((config) => {
    const { watchlistFormulas } = config as unknown as { watchlistFormulas: ReturnType<typeof collectWatchlistFormulas> };
    return { ...config, watchlistFormulas: watchlistFormulas.map(({ id, formulas }) => ({ id, formulas: formulas.toReversed() })) };
  });
  settled = cloud.revision() + 1;
  expect(await revisions()).toEqual([settled, settled, settled]);
});

test("a later v0.21.4 whole-workspace push cannot delete an unseen tab and alternating polls settle", async () => {
  const cloud = createSharedCloud();
  const current = createDevice(cloud, "current");
  const old = createDevice(cloud, "old");
  old.contributor = legacyConfigContributor();
  old.restart();
  try {
    setSystemTime(new Date("2026-10-14T09:00:00Z"));
    current.dispatch({ type: "DELETE_LAYOUT", index: 2 });
    current.dispatch({ type: "DELETE_LAYOUT", index: 1 });
    await current.sync("startup");
    await old.sync("startup");
    old.online = false;
    current.dispatch({ type: "NEW_LAYOUT", name: "B" });
    await current.sync("state-change");
    setSystemTime(new Date("2026-10-14T10:00:00Z"));
    old.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "A edited" });
    await old.sync("state-change");
    old.online = true;
    await old.sync("poll");
    expect(cloudLayoutNames(cloud)).toEqual(["A edited"]);
    expect(cloud.config()).not.toHaveProperty("layoutEditTimes");
    await current.sync("poll");
    expect(cloudLayoutNames(cloud)).toEqual(["A edited", "B"]);
    await old.sync("poll");
    await current.sync("poll");
    const revision = cloud.revision();
    for (let i = 0; i < 3; i++) {
      await old.sync("poll");
      await current.sync("poll");
    }
    expect(old.layoutNames()).toEqual(["A edited", "B"]);
    expect(current.layoutNames()).toEqual(old.layoutNames());
    expect(cloud.revision()).toBe(revision);
  } finally {
    setSystemTime();
  }
});

test("a missing tab without valid edit metadata is restored even if the last push already had it", async () => {
  const { cloud, desktop } = await syncedDevices();
  // All three edits have the same timestamp, so a repair can be byte-for-byte identical to our last push.
  desktop.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "First" });
  desktop.dispatch({ type: "RENAME_LAYOUT", index: 1, name: "Second" });
  desktop.dispatch({ type: "RENAME_LAYOUT", index: 2, name: "Keep" });
  await desktop.sync("state-change");
  cloud.updateConfig(config => ({ ...config, layouts: config.layouts.slice(0, 2) }));
  await desktop.sync("poll");
  expect(cloudLayoutNames(cloud)).toEqual(["First", "Second", "Keep"]);
});

test.each([false, true])("upgrading a v0.21.4 baseline and memo keeps edits and deletions (offline edit %s)", async (edit) => {
  const cloud = createSharedCloud();
  const peer = createDevice(cloud, "peer");
  const upgrading = createDevice(cloud, "upgrading");
  peer.contributor = legacyConfigContributor();
  peer.restart();
  upgrading.contributor = legacyConfigContributor();
  upgrading.restart();
  peer.dispatch({ type: "DELETE_LAYOUT", index: 2 });
  peer.dispatch({ type: "NEW_LAYOUT", name: "Existing" });
  await peer.sync("startup");
  await upgrading.sync("startup");
  if (edit) {
    upgrading.online = false;
    upgrading.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "Offline" });
    await upgrading.sync("state-change");
  }
  expect(upgrading.history().baseline).not.toHaveProperty("layoutEditTimes");
  expect(upgrading.history().memo).not.toHaveProperty("tabs");
  peer.contributor = coreConfigSyncContributor;
  peer.restart();
  peer.dispatch({ type: "DELETE_LAYOUT", index: 1 });
  peer.dispatch({ type: "NEW_LAYOUT", name: "New" });
  await peer.sync("startup");
  upgrading.contributor = coreConfigSyncContributor;
  upgrading.online = true;
  upgrading.restart();
  await upgrading.sync("startup");
  await expectConvergence(cloud, [peer, upgrading], [edit ? "Offline" : "Home", "Existing", "New"]);
});

function removeTabIds(device: Device, start: number) {
  const config = device.state.config;
  device.dispatch({ type: "SET_CONFIG", config: {
    ...config, layouts: config.layouts.map((tab, i) => i < start ? tab : { ...tab, id: undefined }),
  } });
}

test.each([false, true])("a lost push response keeps two identical tabs exactly once each (legacy %s)", async legacy => {
  const { cloud, web, desktop } = await syncedDevices();
  for (let i = 0; i < 2; i++) web.dispatch({ type: "NEW_LAYOUT", name: "Twin" });
  if (legacy) removeTabIds(web, 3);
  web.afterPush = () => { throw new Error("response lost"); };
  await web.sync("state-change");
  web.afterPush = undefined;
  const uploaded = cloud.config()!.layouts.slice(3).map(tab => tab.id);
  web.restartFromDisk();
  const saved = web.state.config.layouts.slice(3).map(tab => tab.id);
  await web.sync("startup");
  await expectConvergence(cloud, [desktop, web], [...DEFAULT_LAYOUT_NAMES, "Twin", "Twin"]);
  expect(new Set(uploaded.filter(Boolean)).size).toBe(2);
  expect(saved).toEqual(uploaded);
});

test("retrying a pane edit keeps the original unacknowledged tab as its comparison point", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  const before = cloud.config()!;
  web.dispatch({ type: "NEW_LAYOUT", name: "Notes" });
  web.afterPush = () => { throw new Error("response lost"); };
  await web.sync("state-change");
  web.afterPush = undefined;
  const original = cloud.config()!;
  // A legacy writer omits Notes. A later whole-workspace save includes
  // the original blank Notes again, with a newer workspace date.
  cloud.updateConfig(() => before);
  addPane(web, "help:notes");
  web.beforePush = async () => { throw new Error("rejected"); };
  await web.sync("state-change");
  web.beforePush = undefined;
  cloud.updateConfig(() => ({
    ...__syncContributorInternalsForTests.collectCoreConfigPayload(original) as AppState["config"],
    layoutEditedAt: Date.now() + 1000,
  }));
  await web.sync("poll");
  await desktop.sync("poll");
  for (const config of [web.state.config, desktop.state.config, cloud.config()!]) {
    expect(config.layouts.at(-1)?.layout.instances.map(pane => pane.instanceId)).toEqual(["help:notes"]);
  }
});

test.each(["first", "latest"])("a newer peer edit matching the %s attempted upload wins", async version => {
  try {
    const { cloud, web, desktop } = await syncedDevices();
    web.dispatch({ type: "NEW_LAYOUT", name: "A" });
    await web.sync("state-change");
    await desktop.sync("poll");
    setSystemTime(new Date(1_800_000_001_000));
    web.dispatch({ type: "RENAME_LAYOUT", index: 3, name: "B" });
    web.beforePush = async () => { throw new Error("rejected"); };
    await web.sync("state-change");
    web.beforePush = undefined;
    setSystemTime(new Date(1_800_000_002_000));
    addPane(web, "help:later");
    if (version === "first") {
      web.afterPush = () => { throw new Error("response lost"); };
      await web.sync("state-change");
      web.afterPush = undefined;
      await desktop.sync("poll");
      desktop.dispatch({ type: "SWITCH_LAYOUT", index: 3 });
      expect(desktop.state.config.layout.instances[0]?.instanceId).toBe("help:later");
    }
    setSystemTime(new Date(1_800_000_003_000));
    if (version === "first") desktop.dispatch({ type: "UPDATE_LAYOUT", layout: createBlankLayout() });
    else desktop.dispatch({ type: "RENAME_LAYOUT", index: 3, name: "B" });
    await desktop.sync("state-change");
    await web.sync("poll");
    for (const config of [web.state.config, cloud.config()!]) {
      expect(config.layouts[3]?.name).toBe("B");
      expect(config.layouts[3]?.layout.instances).toEqual([]);
    }
  } finally {
    setSystemTime();
  }
});

test("deleting an edited retry after a lost response recognizes the latest upload", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  web.dispatch({ type: "NEW_LAYOUT", name: "Notes" });
  web.beforePush = async () => { throw new Error("rejected"); };
  await web.sync("state-change");
  web.beforePush = undefined;
  addPane(web, "help:notes");
  web.afterPush = () => { throw new Error("response lost"); };
  await web.sync("state-change");
  web.afterPush = undefined;
  await desktop.sync("poll");
  expect(desktop.layoutNames()).toContain("Notes");
  web.dispatch({ type: "DELETE_LAYOUT", index: 3 });
  await web.sync("state-change");
  await expectConvergence(cloud, [desktop, web], DEFAULT_LAYOUT_NAMES);
});

test("a pull interrupted after saving idless twins but before recording history matches each once", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  desktop.dispatch({ type: "NEW_LAYOUT", name: "Twin" });
  const twin = { ...desktop.state.config.layouts.at(-1)!, id: undefined };
  cloud.updateConfig(config => ({ ...config, layouts: [...config.layouts, twin, twin] }));
  const history = web.history();
  let savedHistory: unknown;
  spyOn(configStore, "saveConfig").mockImplementationOnce(async config => {
    configSaves.push(config);
    savedHistory = web.history();
    web.restartFromDisk();
  });
  await web.sync("poll");
  expect(savedHistory).toMatchObject(history);
  expect(web.history().baseline).toEqual(history.baseline);
  expect(web.layoutNames()).toEqual([...DEFAULT_LAYOUT_NAMES, "Twin", "Twin"]);
  await web.sync("startup");
  expect(web.layoutNames()).toEqual([...DEFAULT_LAYOUT_NAMES, "Twin", "Twin"]);
  expect(new Set(cloud.config()!.layouts.map(tab => tab.id).filter(Boolean)).size).toBe(5);
});

test("two devices migrating the same legacy rename agree on one tab after rejected pushes", async () => {
  const { cloud, desktop, web } = await syncedDevices();
  const publish = (name: string) => cloud.updateConfig(config => ({
    ...__syncContributorInternalsForTests.collectCoreConfigPayload(config) as AppState["config"],
    layouts: [...config.layouts.slice(0, 3), { name, nameIsDefault: false, layout: createBlankLayout() }],
  }));
  publish("First");
  web.beforePush = async () => { throw new Error("rejected"); };
  await web.sync("poll");
  publish("Renamed");
  web.beforePush = undefined;
  await web.sync("poll");
  publish("Renamed");
  await desktop.sync("poll");
  await web.sync("poll");
  await expectConvergence(cloud, [desktop, web], [...DEFAULT_LAYOUT_NAMES, "Renamed"]);
});

function fullBrowserStore() {
  return createBrowserConfigStore({
    getItem: () => null,
    setItem: key => {
      if (key === BROWSER_STORAGE_KEYS.config) throw new DOMException("full", "QuotaExceededError");
    },
    removeItem: () => {},
  });
}

test.each(["initDataDir", "resetAllData"] as const)("browser %s keeps working when the config key rejects writes", async method => {
  const blocked = () => { throw new DOMException("blocked", "SecurityError"); };
  for (const browser of [fullBrowserStore(), createBrowserConfigStore({
    getItem: blocked, setItem: blocked, removeItem: blocked,
  })]) {
    await browser[method]("browser://local");
    expect((await browser.loadConfig("browser://local")).onboardingComplete).toBe(true);
  }
});

test("blocked browser config writes defer only layouts while both contributors sync in both directions", async () => {
  const cloud = createSharedCloud();
  const db = new AppPersistence(":memory:");
  const peer = new AppPersistence(":memory:");
  const desktop = createDevice(cloud, "desktop", { repository: new TickerRepository(peer.tickers) });
  const web = createDevice(cloud, "web", { repository: new TickerRepository(db.tickers) });
  const edit = (device: Device, symbol: string) => {
    device.dispatch({ type: "SET_CONFIG", config: {
      ...device.state.config, watchlists: [{ id: "list", name: symbol }],
      portfolios: [{ id: "portfolio", name: symbol, currency: "USD" }],
    } });
    device.dispatch({ type: "UPDATE_TICKER", ticker: createTestTicker(symbol, symbol, { watchlists: ["list"] }) });
  };
  const check = (device: Device, symbol: string) => {
    expect(device.state.config.watchlists[0]?.name).toBe(symbol);
    expect(device.state.config.portfolios[0]?.name).toBe(symbol);
    expect(device.state.tickers.has(symbol)).toBe(true);
  };
  try {
    await desktop.sync("startup");
    await web.sync("startup");
    const baseline = web.history().baseline as AppState["config"];
    const browser = fullBrowserStore();
    spyOn(configStore, "saveConfig").mockImplementation(async (config, options) => {
      if (config.dataDir === "/devices/web") return browser.saveConfig(config, options);
      configSaves.push(config);
    });
    // Same revision: the failed save happens in collect, without apply.
    web.dispatch({ type: "NEW_LAYOUT", name: "Web" });
    edit(web, "MSFT");
    await web.sync("state-change");
    await desktop.sync("poll");
    check(desktop, "MSFT");
    expect(cloudLayoutNames(cloud)).toEqual(DEFAULT_LAYOUT_NAMES);
    // New revision: apply must let the other contributor run too.
    desktop.dispatch({ type: "NEW_LAYOUT", name: "Desktop" });
    edit(desktop, "AAPL");
    await desktop.sync("state-change");
    await web.sync("poll");
    check(web, "AAPL");
    edit(web, "NVDA");
    await web.sync("state-change");
    await desktop.sync("poll");
    check(desktop, "NVDA");
    expect(web.layoutNames()).toContain("Web");
    expect(cloudLayoutNames(cloud)).toEqual([...DEFAULT_LAYOUT_NAMES, "Desktop"]);
    expect((web.history().baseline as AppState["config"]).layouts).toEqual(baseline.layouts);
    expect(web.phase()).toBe("error");
    spyOn(configStore, "saveConfig").mockImplementation(async config => { configSaves.push(config); });
    await web.sync("poll");
    await expectConvergence(cloud, [web, desktop], [...DEFAULT_LAYOUT_NAMES, "Desktop", "Web"]);
  } finally {
    db.close();
    peer.close();
  }
});

test("a blocked browser save defers a layout pulled alongside a broker removal", async () => {
  const { cloud, desktop, web } = await syncedDevices();
  const profile = { id: "flex", brokerType: "ibkr", label: "IBKR Flex", config: {} };
  desktop.dispatch({ type: "SET_CONFIG", config: { ...desktop.state.config, brokerInstances: [profile] } });
  await desktop.sync("state-change");
  await web.sync("poll");
  expect(web.state.config.brokerInstances).toHaveLength(1);
  desktop.dispatch({ type: "SET_CONFIG", config: { ...desktop.state.config, brokerInstances: [] } });
  desktop.dispatch({ type: "NEW_LAYOUT", name: "Desktop" });
  await desktop.sync("state-change");
  spyOn(configStore, "saveConfig").mockImplementationOnce(fullBrowserStore().saveConfig);
  await web.sync("poll");
  expect(web.state.config.brokerInstances).toHaveLength(0);
  expect(web.layoutNames()).toEqual(DEFAULT_LAYOUT_NAMES);
  web.restartFromDisk();
  await web.sync("startup");
  await expectConvergence(cloud, [web, desktop], [...DEFAULT_LAYOUT_NAMES, "Desktop"]);
});

test("a deletion survives different window collation in English and Czech", async () => {
  const { cloud, desktop, web } = await syncedDevices();
  const compare = spyOn(String.prototype, "localeCompare");
  const intents = new Set<string | null>();
  try {
    for (const [locale, device] of [["en", desktop], ["cs", web]] as const) {
      const collator = new Intl.Collator(locale);
      compare.mockImplementation(function (this: string, other: string) { return collator.compare(this, other); });
      if (device === desktop) {
        addPane(device, "chart-composer");
        addPane(device, "econ-calendar");
        device.dispatch({ type: "DELETE_LAYOUT", index: 2 });
      }
      await device.sync("poll");
      // A fresh object bypasses the per-payload cache, as a second device does.
      intents.add(__syncContributorInternalsForTests.layoutIntent(structuredClone(cloud.config())));
    }
    expect(intents.size).toBe(1);
    expect(cloudLayoutNames(cloud)).toEqual(["Home", "Monitor"]);
  } finally {
    compare.mockRestore();
  }
});

test("a stale stamp leaves the dates of other tabs intact", async () => {
  const { cloud, desktop, web } = await syncedDevices();
  try {
    setSystemTime(new Date("2026-10-14T09:00:00Z"));
    desktop.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "Earlier" });
    await desktop.sync("state-change");
    setSystemTime(new Date("2026-10-14T10:00:00Z"));
    web.online = false;
    web.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "Later" });
    await web.sync("state-change");
    setSystemTime(new Date("2026-10-14T11:00:00Z"));
    cloud.updateConfig(config => ({
      ...config, layoutEditedAt: Date.now(),
      layouts: config.layouts.map((tab, i) => i === 1 ? { ...tab, name: "Unstamped" } : tab),
    }));
    web.online = true;
    await web.sync("poll");
    await expectConvergence(cloud, [desktop, web], ["Later", "Unstamped", "Macro"]);
  } finally {
    setSystemTime();
  }
});

const freshProfiles = ["browser", "desktop", "phone", "reinstall", "terminal", "onboarding", "compact setup", "localized", "legacy Research"] as const;
type FreshProfile = typeof freshProfiles[number];

async function freshConfig(kind: FreshProfile, dataDir: string) {
  const config = createDefaultConfig(dataDir);
  const narrow = { width: 42, height: 24 };
  switch (kind) {
    case "browser":
    case "phone":
    case "legacy Research": {
      const host = createBrowserConfigStore({ getItem: () => null, setItem() {}, removeItem() {} }, "",
        () => kind === "browser" ? { width: 150, height: 45 } : narrow);
      const built = await host.initDataDir(dataDir);
      // Releases before localized display names stored no name marker.
      if (kind === "legacy Research") for (const tab of built.layouts) {
        delete tab.nameIsDefault;
        delete tab.layout.starterFingerprint;
      }
      return built;
    }
    case "desktop":
    case "terminal":
      return resolveInitialAppConfig({
        initialConfig: config, hasDesktopWindowBridge: kind === "desktop",
        screen: kind === "terminal" ? narrow : { width: 160, height: 40 },
      });
    case "onboarding":
    case "compact setup":
      return applyFirstRunLayout(config, buildFirstRunLayout({
        symbol: "TSLA", portfolioId: "main", watchlistId: "watchlist",
        hasPane: () => true, compact: kind === "compact setup", holdings: true,
      }));
    case "localized":
      config.layouts.forEach((tab, i) => { tab.name = ["首页", "监控", "宏观"][i]!; });
      return config;
    case "reinstall":
      // A desktop host can give untouched tabs window IDs before sign-in.
      config.layouts.forEach((tab, i) => { tab.id = "window-" + i; });
      return config;
  }
}

function arrangements(config: AppState["config"]) {
  return config.layouts.map(({ id, name, layout }) => ({ id, name, layout }));
}

test.each(freshProfiles)("fresh %s sign-in preserves the account's exact tabs and panes", async kind => {
  const { cloud, desktop } = await syncedDevices();
  if (kind === "phone" || kind === "terminal") {
    desktop.dispatch({ type: "DELETE_LAYOUT", index: 1 });
    await desktop.sync("state-change");
  }
  const expected = arrangements(cloud.config()!);
  const fresh = createDevice(cloud, "fresh", { terminal: kind === "terminal" });
  fresh.restart(await freshConfig(kind, fresh.state.config.dataDir));
  await fresh.sync("startup");
  await desktop.sync("poll");
  expect(arrangements(cloud.config()!)).toEqual(expected);
  expect(arrangements(fresh.state.config)).toEqual(expected);
  expect(arrangements(desktop.state.config)).toEqual(expected);
});

test("customizing Research before sign-in keeps the edit alongside the account's Home", async () => {
  const { cloud, web } = await syncedDevices();
  const home = cloud.config()!.layouts[0]!;
  const phone = createDevice(cloud, "phone");
  phone.restart(await freshConfig("phone", phone.state.config.dataDir));
  addPane(phone, "help:phone");
  await phone.sync("startup");
  expect(cloud.config()!.layouts[0]).toEqual(home);
  expect(phone.state.config.layout.instances.some(pane => pane.instanceId === "help:phone")).toBe(true);
  await expectConvergence(cloud, [web, phone], [...DEFAULT_LAYOUT_NAMES, "Research"]);
});

test.each(["picked", "filled in"])("an old Research tab with a company %s is told apart at first sign-in", async (by) => {
  const { cloud } = await syncedDevices();
  const expected = arrangements(cloud.config()!);
  const old = createDevice(cloud, "old");
  const { config } = old.state;
  // Setup and a link made the tab around their own company. Choosing one there also titles the pane.
  let layout = oldResearchLayout(by === "picked" ? "NVDA" : "AAPL");
  const pane = layout.instances.find(({ paneId }) => paneId === "ticker-research")!;
  if (by === "picked") layout = retargetTickerPane(layout, pane, "AAPL", { previous: "NVDA" });
  old.restart({ ...config, layout, layouts: [{ name: "Research", layout, paneState: {} }, ...config.layouts.slice(1)] });
  await old.sync("startup");
  if (by === "filled in") expect(arrangements(cloud.config()!)).toEqual(expected);
  else {
    expect(cloudLayoutNames(cloud)).toEqual([...DEFAULT_LAYOUT_NAMES, "Research"]);
    expect(arrangements(cloud.config()!).slice(0, -1)).toEqual(expected);
    expect(JSON.stringify(old.state.config.layout)).toContain("AAPL");
  }
});

test.each([true, false])("setup desks stay local until customized (legacy %s)", async legacy => {
  const { browserBuiltinPlugins } = await import("../plugins/catalog-browser");
  const catalog = {
    panes: new Map(browserBuiltinPlugins.flatMap(plugin => (plugin.panes ?? []).map(p => [p.id, p] as const))),
    paneTemplates: new Map(browserBuiltinPlugins.flatMap(plugin => (plugin.paneTemplates ?? []).map(p => [p.id, p] as const))),
  };
  const { cloud } = await syncedDevices();
  const expected = arrangements(cloud.config()!);
  const fresh = createDevice(cloud, "setup");
  const config = fresh.state.config;
  const desks = await Promise.all(DESKS.map(async desk => ({
    ...((await buildDesk(desk, { catalog, config, company: "TSLA", pro: true }))!),
    id: onboardingDeskLayoutId(desk.key),
  })));
  const setup = applyFirstRunLayout(config, buildFirstRunLayout({
    symbol: "TSLA", portfolioId: "main", watchlistId: "watchlist", hasPane: () => true,
  }), desks);
  if (legacy) for (const tab of setup.layouts) delete tab.layout.starterFingerprint;
  fresh.restart(setup);
  await fresh.sync("startup");
  expect(arrangements(cloud.config()!)).toEqual(expected);
  const edited = createDevice(cloud, "edited");
  edited.restart(setup);
  edited.dispatch({ type: "SWITCH_LAYOUT", index: 1 });
  addPane(edited, "help:equities");
  await edited.sync("startup");
  expect(cloudLayoutNames(cloud)).toEqual([...DEFAULT_LAYOUT_NAMES, "Equities"]);
  expect(edited.state.config.layout.instances.at(-1)?.instanceId).toBe("help:equities");
});

test("a legacy setup Home with a floating market gauge does not replace the account Home", async () => {
  const { cloud } = await syncedDevices();
  const expected = arrangements(cloud.config()!);
  const fresh = createDevice(cloud, "legacy-setup");
  const config = fresh.state.config;
  const home = buildFirstRunLayout({
    symbol: "TSLA", portfolioId: "main", watchlistId: "watchlist", holdings: true,
    hasPane: id => id === "news-top" || id === "attention-trending",
  });
  const instanceId = "fear-greed:home";
  home.layout.instances.push({ instanceId, paneId: "fear-greed", binding: { kind: "none" } });
  home.layout.floating.push({ instanceId, x: 9999, y: 9999, width: 46, height: 16 });
  fresh.restart({ ...config, layout: home.layout, layouts: [home, ...config.layouts.slice(1)] });
  await fresh.sync("startup");
  expect(arrangements(cloud.config()!)).toEqual(expected);
});

test("the default Home from before Gloom Trending was removed still counts as untouched", () => {
  const { layout } = createDefaultConfig("");
  const trending = { instanceId: "attention-trending:home", paneId: "attention-trending", binding: { kind: "none" as const } };
  const root = layout.dockRoot as Extract<DockLayoutNode, { kind: "split" }>;
  const old: LayoutConfig = { ...layout, instances: [trending, ...layout.instances], dockRoot: { ...root, second: {
    kind: "split", axis: "vertical", ratio: 0.76, first: root.second, second: { kind: "pane", instanceId: trending.instanceId },
  } } };
  expect(untouchedStarter({ name: "Home", layout: old, paneState: {} })).toBe(true);
  expect(untouchedStarter({ name: "Desk", layout: old, paneState: {} })).toBe(false);
  expect(untouchedStarter({ name: "Home", layout: { ...old, instances: old.instances.slice(1) }, paneState: {} })).toBe(false);
});

function setCollections(device: Device, name: string) {
  device.dispatch({ type: "SET_CONFIG", config: {
    ...device.state.config, watchlists: [{ id: "watchlist", name }],
    portfolios: [{ id: "main", name, currency: "USD" }],
  } });
}

// These outcomes also run against the pre-tab-merge controller (d9d80f10e).
// A failed config save can leave the file older than the accepted collections.
test.each(["disk A", "disk B", "live", "reopen C", "reopen B"])(
  "failed saves follow main for watchlist and portfolio renames (%s)", async scenario => {
    const { cloud, web, desktop } = await syncedDevices();
    setCollections(web, "A");
    configSaves.push(web.state.config);
    await web.sync("state-change");
    await desktop.sync("poll");
    await flushPendingPersistence();
    const browser = fullBrowserStore();
    spyOn(configStore, "saveConfig").mockImplementation(async (config, options) => {
      if (config.dataDir === web.state.config.dataDir) return browser.saveConfig(config, options);
      configSaves.push(config);
    });
    const check = (config: AppState["config"], name: string) => {
      expect([config.watchlists[0]?.name, config.portfolios[0]?.name]).toEqual([name, name]);
    };
    setCollections(web, "B");
    if (scenario === "disk B") configSaves.push(web.state.config);
    await web.sync("state-change");
    check(cloud.config()!, "B");
    check(web.history().baseline as AppState["config"], "B");
    if (scenario.startsWith("disk")) {
      await desktop.sync("poll");
      setCollections(desktop, "C");
      await desktop.sync("state-change");
      check(cloud.config()!, "C");
      web.restartFromDisk();
    } else {
      setCollections(web, "C");
      await web.sync("state-change");
      check(web.history().baseline as AppState["config"], "C");
      if (scenario === "reopen C") {
        configSaves.push(web.state.config);
        web.restartFromDisk();
      }
      setCollections(web, "B");
      configSaves.push(web.state.config);
      if (scenario === "reopen B") web.restartFromDisk();
    }
    spyOn(configStore, "saveConfig").mockImplementation(async config => { configSaves.push(config); });
    await web.sync("poll");
    await desktop.sync("poll");
    const expected = scenario === "disk A" ? "A" : scenario === "disk B" ? "C" : "B";
    for (const config of [web.state.config, desktop.state.config, cloud.config()!]) check(config, expected);
  },
);

test("a settings push racing a stale deletion keeps a newly received portfolio", async () => {
  const { cloud, web } = await syncedDevices();
  const original = cloud.config()!.portfolios;
  const replace = (id: string) => cloud.updateConfig(config => ({
    ...config, portfolios: [...original, { id, name: id, currency: "USD" }],
  }));
  replace("Old");
  await web.sync("poll");
  replace("New");
  web.dispatch({ type: "SET_CONFIG", config: { ...web.state.config, refreshIntervalMinutes: 17 } });
  web.beforePush = async () => {
    web.beforePush = undefined;
    // A peer deletes Old before seeing New.
    cloud.updateConfig(config => ({ ...config, portfolios: original }));
  };
  await web.sync("poll");
  expect(cloud.config()!.portfolios.map(row => row.id)).toContain("New");
});

test("a rejected layout push leaves applied collection values in the baseline", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  setCollections(desktop, "B");
  await desktop.sync("state-change");
  web.dispatch({ type: "NEW_LAYOUT", name: "Pending" });
  web.beforePush = async () => { throw new Error("rejected"); };
  await web.sync("poll");
  expect(web.state.config.watchlists[0]?.name).toBe("B");
  expect(web.phase()).toBe("error");
  web.beforePush = undefined;
  setCollections(desktop, "C");
  await desktop.sync("state-change");
  await web.sync("poll");
  expect(cloud.config()!.watchlists[0]?.name).toBe("C");
  expect(cloud.config()!.portfolios[0]?.name).toBe("C");
});

test("deleting the same tab a second time after restoring it keeps it deleted", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  const saved = web.state.config;
  web.dispatch({ type: "DELETE_LAYOUT", index: 2 });
  await web.sync("state-change");
  await desktop.sync("poll");
  web.restart(saved);
  // The restoring device still remembers the first deletion when the second arrives.
  web.afterPush = () => { throw new Error("lost"); };
  await web.sync("startup");
  web.afterPush = undefined;
  await desktop.sync("poll");
  expect(desktop.layoutNames()).toEqual(DEFAULT_LAYOUT_NAMES);
  desktop.dispatch({ type: "DELETE_LAYOUT", index: 2 });
  await desktop.sync("state-change");
  web.restartFromDisk();
  await expectConvergence(cloud, [web, desktop], DEFAULT_LAYOUT_NAMES.slice(0, 2));
});

test.each(["import", "undo", "team"] as const)("restoring a synced deletion by %s survives a stale peer", async method => {
  const { cloud, web, desktop } = await syncedDevices();
  const origin = { kind: "team" as const, teamId: "team", layoutId: "shared", revision: 1, contentHash: "v1", syncedAt: "2026-10-14" };
  web.dispatch({ type: "NEW_LAYOUT", name: "X" });
  addPane(web, "help:restored");
  if (method === "team") web.dispatch({ type: "SET_LAYOUT_ORIGIN", index: 3, origin });
  await web.sync("state-change");
  await desktop.sync("poll");
  const exported = structuredClone(web.state.config);
  const tab = exported.layouts[3]!;
  web.dispatch({ type: "DELETE_LAYOUT", index: 3 });
  await web.sync("state-change");
  desktop.restart();
  await desktop.sync("startup");
  expect(cloudLayoutNames(cloud)).toEqual(DEFAULT_LAYOUT_NAMES);
  if (method === "team") {
    web.dispatch({ type: "INSTALL_LAYOUT_COPY", name: "X", layout: tab.layout, paneState: {}, origin });
  } else if (method === "undo") {
    web.dispatch({ type: "SET_CONFIG", config: exported });
    web.dispatch({ type: "PUSH_LAYOUT_HISTORY" });
    addPane(web, "help:undo");
    web.dispatch({ type: "UNDO_LAYOUT" });
  } else {
    web.restart(exported);
  }
  web.restart();
  await web.sync("startup");
  await expectConvergence(cloud, [desktop, web], [...DEFAULT_LAYOUT_NAMES, "X"]);
  expect(desktop.state.config.layouts[3]!.layout).toEqual(tab.layout);
  if (method === "team") expect(desktop.state.config.layouts[3]!.origin).toEqual(origin);
});

test("a late upgrade recognizes a completely rebuilt idless v0.21.4 tab", async () => {
  const cloud = createSharedCloud();
  const early = createDevice(cloud, "early");
  const late = createDevice(cloud, "late");
  for (const device of [early, late]) {
    device.contributor = legacyConfigContributor();
    device.restart();
  }
  early.dispatch({ type: "NEW_LAYOUT", name: "X" });
  addPane(early, "help:original");
  removeTabIds(early, 0);
  await early.sync("startup");
  await late.sync("startup");
  expect(cloud.config()!.layouts[3]!.id).toBeUndefined();
  early.contributor = coreConfigSyncContributor;
  early.restart();
  await early.sync("startup");
  early.dispatch({ type: "REPLACE_LAYOUT_CONTENT", index: 3, name: "Rebuilt", layout: createBlankLayout(), paneState: {} });
  addPane(early, "help:replacement");
  await early.sync("state-change");
  late.contributor = coreConfigSyncContributor;
  late.restart();
  await late.sync("startup");
  await expectConvergence(cloud, [early, late], [...DEFAULT_LAYOUT_NAMES, "Rebuilt"]);
  expect(late.state.config.layouts[3]!.layout.instances.map(pane => pane.instanceId)).toEqual(["help:replacement"]);
});

// Names retain a unique token even across renames. This oracle is independent of
// the IDs sync assigns, so a retry creating a second ID is visible too.
async function exerciseLayoutSync(seed: number) {
  let n = seed;
  const pick = (limit: number) => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    return Math.floor(n / 2 ** 32 * limit);
  };
  const steps: string[] = [];
  const cloud = createSharedCloud();
  const devices = Array.from({ length: seed % 3 ? 2 : 3 }, (_, i) => createDevice(cloud, String(i)));
  const old = seed % 3 === 1 ? createDevice(cloud, "legacy") : undefined;
  const first = devices[0]!;
  const token = (name: string) => name.split("/")[0]!;
  const labels = (device: Device) => device.layoutNames().map(token);
  const added = new Set<string>();
  const deleted = new Set<string>();
  const editedBy = new Map<string, Set<number>>();
  const deletedWithoutConflict = new Set<string>();
  const oldWrites = new Set<string>();
  const strippedPanes = new Set<string>();
  const panes = new Map<string, Set<string>>();
  const expectPane = (key: string, instance: string) => {
    panes.set(key, new Set([...(panes.get(key) ?? []), instance]));
  };
  let collections = "Initial";
  // Main can republish the names actually reopened from a stale file.
  // Allow just that device's replay after a refused write, and still
  // require every copy to agree. No layout assertion uses this exception.
  const refused = new Set<Device>();
  const reopened = new Map<Device, string>();
  const restart = (device: Device) => {
    device.restartFromDisk();
    if (refused.delete(device)) reopened.set(device, device.state.config.watchlists[0]!.name);
  };
  const removedIds = (config?: AppState["config"]) =>
    (config as { layoutDeletions?: { id: string }[] })?.layoutDeletions?.map(record => record.id) ?? [];
  let failed = false;
  let crashOnSave = false;
  let running = first;
  const save = spyOn(configStore, "saveConfig").mockImplementation(async config => {
    if (failed) {
      refused.add(running);
      throw new Error("storage full");
    }
    refused.delete(running);
    configSaves.push(config);
    if (crashOnSave) restart(running);
  });
  const poll = async (device: Device, fault: string) => {
    running = device;
    failed = fault === "full";
    crashOnSave = fault === "save";
    if (fault === "reject") device.beforePush = async () => { throw new Error("rejected"); };
    if (fault === "lost") device.afterPush = () => { throw new Error("lost"); };
    const revision = cloud.revision();
    const before = device === old ? cloud.config() : undefined;
    if (device === old && before) {
      // This writer models the old workspace conflict only. As in the
      // released app, unedited collections follow the incoming copy.
      device.dispatch({ type: "SET_CONFIG", config: {
        ...device.state.config, watchlists: before.watchlists, portfolios: before.portfolios,
      } });
    }
    const pending = device.sync("poll");
    if (fault === "crash") {
      const turn = pick(22);
      steps.push("await " + turn);
      for (let i = 0; i < turn; i++) await Promise.resolve();
      // A queued write that hasn't run when the process dies can't
      // update the disk underneath the newly opened app.
      failed = true;
      restart(device);
    }
    await pending;
    if (fault === "crash" && refused.delete(device)) reopened.set(device, device.state.config.watchlists[0]!.name);
    if (revision !== cloud.revision() && reopened.has(device)
      && cloud.config()!.watchlists[0]?.name === reopened.get(device)) collections = reopened.get(device)!;
    if (device.phase() === "synced") reopened.delete(device);
    if (device === old && revision !== cloud.revision()) {
      // The old client can republish a deleted tab or strip the evidence
      // of its deletion. In either case the old-build exception applies.
      const after = cloud.config()!;
      // Exempt only the exact panes the legacy push removed, including
      // omissions that can subsequently be repaired from a stale peer.
      for (const tab of before?.layouts ?? []) {
        const name = token(tab.name);
        const replacement = after.layouts.find(entry => token(entry.name) === name);
        if (!replacement) oldWrites.add(name);
        for (const pane of tab.layout.instances) {
          if (!replacement?.layout.instances.some(next => next.instanceId === pane.instanceId)) {
            // A stale repair can reintroduce a different version of this
            // very tab, which conflicts with a later deletion.
            oldWrites.add(name);
            strippedPanes.add(pane.instanceId);
          }
        }
      }
      for (const id of removedIds(before)) {
        if (removedIds(after).includes(id)) continue;
        for (const device of devices) {
          const tab = device.state.config.layouts.find(tab => tab.id === id);
          if (tab) oldWrites.add(token(tab.name));
        }
      }
      // A stale whole-workspace write can also roll back a previous edit,
      // which looks exactly like a concurrent edit by another device.
      for (const tab of cloud.config()!.layouts) {
        const name = token(tab.name);
        const previous = before?.layouts.find(entry => token(entry.name) === name);
        if (!previous && deleted.has(name)) oldWrites.add(name);
        if (previous && (previous.name !== tab.name || previous.layout.instances.length !== tab.layout.instances.length)) {
          deletedWithoutConflict.delete(name);
          editedBy.set(name, new Set([...(editedBy.get(name) ?? []), devices.length]));
        }
      }
    }
    failed = crashOnSave = false;
    device.afterPush = device.beforePush = undefined;
  };
  try {
    setSystemTime(new Date(1_800_000_000_000));
    const late = seed % 4 === 0;
    const profile = freshProfiles[seed % freshProfiles.length]!;
    steps.push(late ? "v0.21.4 upgrade" : profile);
    const layouts = ["A", "B", "C"].map(name => ({ name, id: name, layout: createBlankLayout(), nameIsDefault: false }));
    first.dispatch({ type: "SET_CONFIG", config: { ...first.state.config, layouts, layout: layouts[0]!.layout } });
    setCollections(first, collections);
    for (const name of ["A", "B", "C"]) added.add(name);
    if (late) {
      for (const [i, tab] of layouts.entries()) {
        first.dispatch({ type: "SWITCH_LAYOUT", index: i });
        addPane(first, "help:legacy-" + tab.name);
      }
      removeTabIds(first, 0);
      for (const device of devices) {
        device.contributor = legacyConfigContributor();
        setCollections(device, collections);
        device.restart();
        await poll(device, "legacy");
        configSaves.push(device.state.config);
      }
      first.contributor = coreConfigSyncContributor;
      first.restartFromDisk();
      await poll(first, "upgrade");
      first.dispatch({ type: "REPLACE_LAYOUT_CONTENT", index: 2, name: "C/new", layout: createBlankLayout(), paneState: {} });
      addPane(first, "help:rebuilt");
      expectPane("C", "help:rebuilt");
      await poll(first, "rebuilt");
    } else {
      await poll(first, "startup");
    }
    for (const device of devices.slice(1)) {
      device.contributor = coreConfigSyncContributor;
      if (late) restart(device);
      else device.restart(await freshConfig(profile, device.state.config.dataDir));
      await poll(device, "startup");
      expect(labels(device)).toEqual(["A", "B", "C"]);
      expect(arrangements(device.state.config)).toEqual(arrangements(cloud.config()!));
    }
    if (old) {
      old.contributor = legacyConfigContributor();
      old.restart();
      await poll(old, "startup");
    }
    for (let i = 0; i < 36; i++) {
      setSystemTime(new Date(1_800_000_001_000 + i * 1000));
      const d = pick(devices.length + Number(!!old));
      const device = devices[d] ?? old!;
      const count = device.layoutNames().length;
      const index = pick(count);
      const key = labels(device)[index]!;
      const action = ["add", "idless", "delete", "rename", "move", "pane", "poll", "poll",
        "reject", "lost", "full", "save", "crash", "restart", "import", "undo", "collections", "unsaved",
      ][pick(device === old ? 7 : 18)]!;
      steps.push(`${i}: device ${d} ${action} ${key}`);
      if (action === "rename" || action === "pane") {
        editedBy.set(key, new Set([...(editedBy.get(key) ?? []), d]));
        deletedWithoutConflict.delete(key);
      }
      switch (action) {
        case "add":
        case "idless": {
          const name = "T" + i;
          added.add(name);
          device.dispatch({ type: "NEW_LAYOUT", name });
          // A legacy rename needs a persistent pane to be distinguishable
          // from deleting one blank tab and adding another.
          if (device === old) {
            addPane(device, "help:legacy-" + i);
            expectPane(name, "help:legacy-" + i);
          }
          if (action === "idless" || device === old) removeTabIds(device, count);
          break;
        }
        case "delete":
          if (count > 1) {
            deleted.add(key);
            if (device !== old && ![...editedBy.get(key) ?? []].some(editor => editor !== d)) deletedWithoutConflict.add(key);
            device.dispatch({ type: "DELETE_LAYOUT", index });
          }
          break;
        case "rename":
          device.dispatch({ type: "RENAME_LAYOUT", index, name: key + "/" + i });
          break;
        case "pane":
          device.dispatch({ type: "SWITCH_LAYOUT", index });
          addPane(device, "help:" + i);
          expectPane(key, "help:" + i);
          break;
        case "move":
          device.dispatch({ type: "REORDER_LAYOUT", fromIndex: index, toIndex: pick(count) });
          break;
        case "collections": {
          const peer = devices[1 + pick(devices.length - 1)]!;
          const outgoing = (seed + i) % 2 === 0;
          if (outgoing) {
            steps.push("outgoing from " + devices.indexOf(peer));
            reopened.delete(peer);
            setCollections(peer, "Before " + i);
            configSaves.push(peer.state.config);
            await poll(peer, "full");
            expect(cloud.config()!.watchlists[0]?.name).toBe("Before " + i);
            if (i % 3 !== 0) {
              steps.push("rename back" + (i % 3 === 1 ? " after restart" : ""));
              setCollections(peer, "Interim " + i);
              await poll(peer, "full");
              if (i % 3 === 1) {
                configSaves.push(peer.state.config);
                restart(peer);
              }
              setCollections(peer, "Before " + i);
              configSaves.push(peer.state.config);
              await poll(peer, "edit");
              expect(cloud.config()!.watchlists[0]?.name).toBe("Before " + i);
              expect(cloud.config()!.portfolios[0]?.name).toBe("Before " + i);
            }
            restart(peer);
            await poll(first, "poll");
          }
          collections = "Lists " + i;
          reopened.delete(first);
          setCollections(first, collections);
          await poll(first, "edit");
          if (!outgoing) {
            await poll(peer, "full");
            restart(peer);
          }
          continue;
        }
        case "unsaved":
        case "import":
        case "undo": {
          const name = "R" + i;
          added.add(name);
          device.dispatch({ type: "NEW_LAYOUT", name });
          addPane(device, "help:" + name);
          expectPane(name, "help:" + name);
          // No scheduler write yet. Sync must save what it publishes.
          await poll(device, "edit");
          restart(device);
          expect(labels(device)).toContain(name);
          if (action === "unsaved" || device.layoutNames().length === 1) continue;
          const exported = device.state.config;
          device.dispatch({ type: "DELETE_LAYOUT", index: labels(device).indexOf(name) });
          await poll(device, "delete");
          expect(cloudLayoutNames(cloud)).not.toContain(name);
          if (action === "import") device.restart(exported);
          else {
            device.dispatch({ type: "SET_CONFIG", config: exported });
            device.dispatch({ type: "PUSH_LAYOUT_HISTORY" });
            addPane(device, "help:temporary");
            device.dispatch({ type: "UNDO_LAYOUT" });
          }
          break;
        }
        case "restart":
          restart(device);
          continue;
        default:
          await poll(device, action);
          continue;
      }
      // User edits have reached disk independently of the sync scheduler.
      configSaves.push(device.state.config);
      if (device === old) await poll(device, "legacy");
    }
    for (let i = 0; i < 4; i++) for (const device of devices) await poll(device, "settle");
    const remote = cloud.config()!;
    const names = remote.layouts.map(tab => token(tab.name));
    const ids = remote.layouts.map(tab => tab.id);
    expect(new Set(ids.filter(Boolean)).size).toBe(ids.length);
    expect(new Set(names).size).toBe(names.length);
    for (const name of added) {
      if (!deleted.has(name)) {
        expect(names).toContain(name);
        if ((editedBy.get(name)?.size ?? 0) <= 1) {
          const instances = remote.layouts[names.indexOf(name)]!.layout.instances.map(pane => pane.instanceId);
          for (const instance of panes.get(name) ?? []) {
            if (!strippedPanes.has(instance)) expect(instances).toContain(instance);
          }
        }
      }
      else if (deletedWithoutConflict.has(name) && !oldWrites.has(name)) expect(names).not.toContain(name);
    }
    const revision = cloud.revision();
    const tabs = (config: AppState["config"]) => {
      expect(config.watchlists[0]?.name).toBe(collections);
      expect(config.portfolios[0]?.name).toBe(collections);
      expect(config.layout).toEqual(config.layouts[config.activeLayoutIndex]!.layout);
      return config.layouts.map(({ id, name, layout }) => ({ id, name, layout }));
    };
    for (const device of devices) {
      await poll(device, "idle");
      expect(tabs(device.state.config)).toEqual(tabs(remote));
    }
    expect(cloud.revision()).toBe(revision);

    // Return a synced tab to the exact content of a previous attempt.
    // Every current device sees the intermediate version before the undo.
    const writer = devices[pick(devices.length)]!;
    const peers = devices.filter(device => device !== writer);
    const closer = peers[pick(peers.length)]!;
    const index = pick(names.length);
    const pane = pick(2) === 0;
    const name = "Previous " + seed;
    steps.push(`retry ${devices.indexOf(writer)} tab ${index}, ${pane ? "close" : "rename back"} on ${devices.indexOf(closer)}`);
    setSystemTime(new Date(1_800_000_040_000));
    writer.dispatch({ type: "SWITCH_LAYOUT", index });
    writer.dispatch({ type: "RENAME_LAYOUT", index, name });
    await poll(writer, "reject");
    const previous = writer.state.config.layout;
    setSystemTime(new Date(1_800_000_041_000));
    if (pane) addPane(writer, "help:close");
    else writer.dispatch({ type: "RENAME_LAYOUT", index, name: "Temporary" });
    await poll(writer, "lost");
    for (const peer of peers) {
      await poll(peer, "poll");
      const received = peer.state.config.layouts[index]!;
      if (pane) expect(received.layout.instances.some(row => row.instanceId === "help:close")).toBe(true);
      else expect(received.name).toBe("Temporary");
    }
    setSystemTime(new Date(1_800_000_042_000));
    closer.dispatch({ type: "SWITCH_LAYOUT", index });
    if (pane) closer.dispatch({ type: "UPDATE_LAYOUT", layout: previous });
    else closer.dispatch({ type: "RENAME_LAYOUT", index, name });
    await poll(closer, "edit");
    const closed = cloud.revision();
    for (const device of devices) {
      await poll(device, "poll");
      const tab = device.state.config.layouts[index]!;
      expect(tab.name).toBe(name);
      expect(tab.layout.instances.some(row => row.instanceId === "help:close")).toBe(false);
    }
    expect(cloud.revision()).toBe(closed);
  } catch (error) {
    throw new Error(`seed ${seed}\n${steps.join(", ")}\ncloud: ${cloudLayoutNames(cloud).join(", ")}\n${error}`, { cause: error });
  } finally {
    setSystemTime();
    configSaves.length = 0;
    save.mockClear();
  }
}

test("seeded layout edits and interrupted sync converge", async () => {
  const start = Number(process.env.LAYOUT_SYNC_SEED ?? 1);
  const seeds = process.env.LAYOUT_SYNC_RUNS
    ? Array.from({ length: Number(process.env.LAYOUT_SYNC_RUNS) }, (_, i) => start + i)
    : [1, 2, 3, 6, 10, 15, 66, 75, 94, 96, 109, 158, 329, 409, 497, 551, 628, 629, 806, 807, 923, 1147, 1645, 2212, 3012, 4356, 5859, 7801, 9832, 2500771, 8001025, 8005087];
  for (const seed of seeds) await exerciseLayoutSync(seed);
}, 600_000);

test("a crash immediately after a pull reopens the persisted tabs before sync history can delete them", async () => {
  const { cloud, desktop, web } = await syncedDevices();
  await flushPendingPersistence();
  desktop.dispatch({ type: "NEW_LAYOUT", name: "B" });
  await desktop.sync("state-change");
  await web.sync("poll");
  web.restartFromDisk();
  const reopened = web.layoutNames();
  await web.sync("startup");
  const expected = [...DEFAULT_LAYOUT_NAMES, "B"];
  expect({ reopened, cloud: cloudLayoutNames(cloud) }).toEqual({ reopened: expected, cloud: expected });
});

test("a list pulled just before a crash is not taken for one deleted here", async () => {
  const { cloud, desktop, web } = await syncedDevices();
  await flushPendingPersistence();
  setCollections(desktop, "Watchlist");
  desktop.dispatch({ type: "SET_CONFIG", config: { ...desktop.state.config, watchlists: [...desktop.state.config.watchlists, { id: "new", name: "New" }] } });
  await desktop.sync("state-change");
  // The app is gone before the pull reaches disk.
  spyOn(configStore, "saveConfig").mockImplementationOnce(async () => { web.restartFromDisk(); });
  await web.sync("poll");
  expect(web.state.config.watchlists).toHaveLength(1);
  await web.sync("startup");
  for (const { watchlists } of [web.state.config, cloud.config()!]) expect(watchlists.map(({ id }) => id)).toEqual(["watchlist", "new"]);
});

describe("lists and portfolios two devices changed apart", () => {
  const stores: AppPersistence[] = [];
  afterEach(() => { for (const store of stores.splice(0)) store.close(); });

  function collectionsDevice(cloud: ReturnType<typeof createSharedCloud>, name: string) {
    const persistence = new AppPersistence(":memory:");
    stores.push(persistence);
    const repository = new TickerRepository(persistence.tickers);
    const device = createDevice(cloud, name, { repository });
    const change = <K extends "watchlists" | "portfolios">(key: K, next: (rows: AppState["config"][K]) => AppState["config"][K]) => {
      device.dispatch({ type: "SET_CONFIG", config: { ...device.state.config, [key]: next(device.state.config[key]) } });
    };
    const file = (symbol: string, next: (metadata: TickerMetadata) => Partial<TickerMetadata>) => {
      const ticker = device.state.tickers.get(symbol) ?? createTestTicker(symbol, symbol, {});
      device.dispatch({ type: "UPDATE_TICKER", ticker: { ...ticker, metadata: { ...ticker.metadata, ...next(ticker.metadata) } } });
    };
    return Object.assign(device, {
      change,
      repository,
      watch: (symbol: string, list: string) => file(symbol, ({ watchlists }) => ({ watchlists: [...watchlists, list] })),
      unwatch: (symbol: string, list: string) => file(symbol, ({ watchlists }) => ({ watchlists: watchlists.filter((id) => id !== list) })),
      buy: (symbol: string, portfolio: string, shares: number) => file(symbol, ({ portfolios, positions }) => ({
        portfolios: [...new Set([...portfolios, portfolio])], positions: [...positions, { portfolio, broker: "manual", shares, avgCost: 1 }],
      })),
      ids: (key: "watchlists" | "portfolios") => device.state.config[key].map(({ id }) => id),
      /** What a symbol is filed in, with its lots. */
      filed: (symbol: string) => filedIn(device.state.tickers.get(symbol)?.metadata),
    });
  }
  const filedIn = ({ watchlists = [], positions = [] }: Partial<TickerMetadata> = {}) => (
    [...watchlists, ...positions.map(({ portfolio, shares }) => `${portfolio}:${shares}`)].sort()
  );

  test("a device back after weeks loses none of what either side made, renamed or filed", async () => {
    const cloud = createSharedCloud();
    const back = collectionsDevice(cloud, "back");
    const other = collectionsDevice(cloud, "other");
    other.change("watchlists", (rows) => [...rows, { id: "tech", name: "Tech" }, { id: "old", name: "Old" }, { id: "gone", name: "Gone" }]);
    other.change("portfolios", (rows) => [...rows, { id: "growth", name: "Growth", currency: "USD" }]);
    other.watch("AAPL", "tech");
    other.watch("AAPL", "watchlist");
    other.buy("AAPL", "main", 10);
    for (const device of [other, back]) await device.sync("startup");

    back.online = false;
    back.change("watchlists", (rows) => [...rows.filter(({ id }) => id !== "old").map((row) => (row.id === "tech" ? { ...row, name: "Chips" } : row)), { id: "mine", name: "Mine" }]);
    back.change("portfolios", (rows) => [...rows.map((row) => (row.id === "main" ? { ...row, cash: { amount: 500, currency: "USD" } } : row)), { id: "bench", name: "Bench", currency: "USD" }]);
    back.watch("AAPL", "mine");
    back.buy("NVDA", "bench", 3);
    await back.sync("state-change");
    other.change("watchlists", (rows) => [
      ...rows.filter(({ id }) => id !== "gone").map((row) => (row.id === "tech" ? { ...row, groups: [{ name: "Big", symbols: ["AAPL"] }] } : row)),
      { id: "theirs", name: "Theirs" },
    ]);
    other.change("portfolios", (rows) => [
      ...rows.filter(({ id }) => id !== "growth").map((row) => ({ ...row, targetWeights: { AAPL: 40 } })),
      { id: "income", name: "Income", currency: "USD" },
    ]);
    other.unwatch("AAPL", "watchlist");
    other.watch("AAPL", "theirs");
    other.buy("MSFT", "income", 4);
    await other.sync("state-change");

    back.online = true;
    for (const device of [back, other]) await device.sync("poll");
    const revision = cloud.revision();
    for (const device of [back, other, back]) await device.sync("poll");
    expect(cloud.revision()).toBe(revision);
    for (const device of [back, other]) {
      expect(device.ids("watchlists")).toEqual(["watchlist", "tech", "theirs", "mine"]);
      expect(device.state.config.watchlists[1]).toEqual({ id: "tech", name: "Chips", groups: [{ name: "Big", symbols: ["AAPL"] }] });
      expect(device.ids("portfolios")).toEqual(["main", "income", "bench"]);
      expect(device.state.config.portfolios[0]).toMatchObject({ cash: { amount: 500, currency: "USD" }, targetWeights: { AAPL: 40 } });
      expect(device.filed("AAPL")).toEqual(["main:10", "mine", "tech", "theirs"]);
      expect(device.filed("NVDA")).toEqual(["bench:3"]);
      expect(device.filed("MSFT")).toEqual(["income:4"]);
    }
  });

  test("a device that never synced adds what it holds, and brings back no starter the account deleted", async () => {
    const cloud = createSharedCloud();
    const account = collectionsDevice(cloud, "account");
    account.change("watchlists", () => [{ id: "tech", name: "Tech" }]);
    account.change("portfolios", () => [{ id: "growth", name: "Growth", currency: "USD" }]);
    account.watch("AAPL", "tech");
    account.buy("AAPL", "growth", 10);
    await account.sync("startup");
    const local = collectionsDevice(cloud, "local");
    local.change("watchlists", (rows) => [...rows, { id: "mine", name: "Mine" }]);
    local.watch("AAPL", "mine");
    local.buy("AAPL", "main", 3);
    for (const device of [local, account]) await device.sync("startup");
    for (const device of [local, account]) {
      expect(device.ids("watchlists")).toEqual(["tech", "mine"]);
      expect(device.ids("portfolios")).toEqual(["growth", "main"]);
      expect(device.filed("AAPL")).toEqual(["growth:10", "main:3", "mine", "tech"]);
    }
  });

  /** Two devices with the same lists, portfolios, broker holding and alert, one keeping its tickers as the browser does and one as SQLite, on an `older` build if given. */
  async function openPair(older?: SyncContributor) {
    const cloud = createSharedCloud();
    const [web, terminal] = [collectionsDevice(cloud, "web"), collectionsDevice(cloud, "terminal")];
    if (older) terminal.contributor = older;
    for (const device of [web, terminal]) {
      if (device === web || !older) device.moreContributors = [watchlistOrdersSyncContributor, watchlistFormulasSyncContributor];
      device.restart();
    }
    web.change("watchlists", (rows) => [...rows, { id: "tech", name: "Tech", order: ["NVDA"] }]);
    web.change("portfolios", (rows) => [
      ...rows, { id: "growth", name: "Growth", currency: "USD" }, { id: "broker:x:U1", name: "Broker", currency: "USD", brokerId: "ibkr", lastSyncedAt: 100 },
    ]);
    for (const symbol of ["NVDA", "GOOGL", "AAPL"]) web.watch(symbol, "watchlist");
    web.watch("NVDA", "tech");
    web.buy("NVDA", "main", 1);
    web.buy("NVDA", "growth", 2);
    const hold = (device: typeof web, symbol: string, markPrice: number) => {
      const ticker = device.state.tickers.get(symbol) ?? createTestTicker(symbol);
      device.dispatch({ type: "UPDATE_TICKER", ticker: { metadata: { ...ticker.metadata,
        portfolios: ["broker:x:U1"], positions: [{ portfolio: "broker:x:U1", broker: "ibkr", shares: 4, avgCost: 90, currency: "USD", markPrice }],
      } } });
    };
    hold(web, "IBM", 100);
    await web.sync("startup");
    await terminal.sync("startup");
    // The terminal opens again: its store reads the tickers back by symbol, where the browser keeps them as they came. The
    // lists and portfolios of one stand in the order they were filed on each.
    const persistence = new AppPersistence(":memory:");
    stores.push(persistence);
    for (const { metadata } of terminal.state.tickers.values()) {
      persistence.tickers.save(metadata.ticker, { ...metadata, portfolios: metadata.portfolios.toReversed(), watchlists: metadata.watchlists.toReversed() });
    }
    const stored = await new TickerRepository(persistence.tickers).loadAllTickers();
    terminal.restart();
    terminal.dispatch({ type: "SET_TICKERS", tickers: new Map(stored.map((ticker) => [ticker.metadata.ticker, ticker])) });
    expect([web, terminal].map(({ state }) => [...state.tickers.keys()])).toEqual([["NVDA", "GOOGL", "AAPL", "IBM"], ["AAPL", "GOOGL", "IBM", "NVDA"]]);

    let price = 250;
    /** Both, or the `open` ones, check an alert and poll a few times over; returns how often they wrote. A write that only holds a check waits minutes. */
    const leftOpen = async (meanwhile?: (price: number) => void, open = [web, terminal]) => {
      const poll = async () => {
        for (const device of open) {
          price += 1;
          device.dispatch({ type: "SET_CONFIG", config: { ...device.state.config, pluginConfig: { ...device.state.config.pluginConfig, alerts: { alerts: JSON.stringify([
            { id: "a", symbol: "NVDA", condition: "above", targetPrice: 900, createdAt: 1, status: "active", lastCheckedPrice: price, lastCheckedAt: Date.now() },
          ]) } } } });
          meanwhile?.(price);
          await device.sync("poll");
        }
      };
      for (let round = 0; round < 3; round += 1) await poll();
      const revision = cloud.revision();
      for (let round = 0; round < 3; round += 1) await poll();
      return cloud.revision() - revision;
    };
    return { cloud, web, terminal, hold, leftOpen };
  }

  test("two apps that hold the same symbols in different orders leave the cloud's copy alone, and an edit still goes out at once", async () => {
    const { cloud, web, terminal, leftOpen } = await openPair();
    expect(await leftOpen()).toBe(0);
    const edits = [() => web.watch("AMZN", "tech"), () => terminal.unwatch("NVDA", "tech"), () => web.buy("GOOGL", "main", 3), () => terminal.buy("NVDA", "main", 5)];
    for (const [index, edit] of edits.entries()) {
      const [from, to] = index % 2 ? [terminal, web] : [web, terminal];
      const revision = cloud.revision();
      edit();
      await from.sync("state-change");
      expect(cloud.revision()).toBe(revision + 1);
      await to.sync("poll");
    }
    for (const device of [web, terminal]) {
      expect(["AMZN", "GOOGL", "NVDA"].map(device.filed)).toEqual([["tech"], ["main:3", "watchlist"], ["growth:2", "main:1", "main:5", "watchlist"]]);
    }
    for (const open of [[web, terminal], [web], [terminal]]) expect(await leftOpen(undefined, open)).toBe(0);
  });

  test("a list put in the user's own order on one of them reaches the other at once, and stays", async () => {
    const { cloud, web, terminal, leftOpen } = await openPair();
    const arrange = (device: typeof web, order: string[]) => device.dispatch({ type: "SET_CONFIG", config: setWatchlistOrder(device.state.config, "watchlist", order) });
    const orders = () => [web, terminal].map(({ state }) => state.config.watchlists[0]!.order);
    await leftOpen();
    for (const [from, to, order] of [[web, terminal, ["GOOGL", "NVDA", "AAPL"]], [terminal, web, ["AAPL", "GOOGL", "NVDA"]]] as const) {
      const revision = cloud.revision();
      arrange(from, [...order]);
      await from.sync("state-change");
      expect(cloud.revision()).toBe(revision + 1);
      await to.sync("poll");
      expect(orders()).toEqual([[...order], [...order]]);
      expect(await leftOpen()).toBe(0);
    }
  });

  test("an older app that leaves the lists' orders out of each copy it pushes is not answered each time", async () => {
    const { cloud, web, terminal, leftOpen } = await openPair(contributorWithoutRows());
    expect(await leftOpen()).toBe(0);
    terminal.watch("AAPL", "tech");
    await terminal.sync("state-change");
    expect(cloud.config()).not.toHaveProperty("watchlistOrders");
    expect(await leftOpen()).toBe(0);
    expect(web.state.config.watchlists[1]!.order).toContain("NVDA");
    expect(web.filed("AAPL")).toEqual(["tech", "watchlist"]);
  });

  /** The terminal alone has the connection that reads the broker account. */
  function connectAccount({ cloud, terminal }: Awaited<ReturnType<typeof openPair>>) {
    terminal.dispatch({ type: "SET_CONFIG", config: { ...terminal.state.config, brokerInstances: [{ id: "x", brokerType: "ibkr", label: "Broker", config: {}, enabled: true }] } });
    terminal.change("portfolios", (rows) => rows.map((row) => (row.id === "broker:x:U1" ? { ...row, brokerInstanceId: "x", brokerAccountId: "U1" } : row)));
    return {
      read: (netLiquidation: number, updatedAt?: number) => terminal.dispatch({
        type: "SET_BROKER_ACCOUNTS", instanceId: "x", accounts: [{ accountId: "U1", name: "U1", currency: "USD", netLiquidation, updatedAt }],
      }),
      sent: () => (cloud.payload("core.collections") as { accountsByPortfolio: unknown }).accountsByPortfolio,
      value: (netLiquidation: number, updatedAt: number) => ({ "broker:x:U1": { currency: "USD", netLiquidation, updatedAt } }),
    };
  }

  test("what each app reads for itself is no reason to write over the other's: a quote, an account value, a beta, one broker sync's figures", async () => {
    const pair = await openPair();
    const { web, terminal, hold, leftOpen } = pair;
    const quote = (device: typeof web, price: number) => device.dispatch({
      type: "MERGE_QUOTE", symbol: "AAPL", quote: { symbol: "AAPL", price, currency: "USD", change: 0, changePercent: 0, lastUpdated: Date.now() },
    });
    quote(web, 200);
    quote(terminal, 201);
    // The same broker sync, saved differently: other figures on one, no row at all on the other.
    hold(web, "IBM", 101);
    hold(terminal, "ORCL", 50);
    const { read, sent, value } = connectAccount(pair);
    read(1_000, 100);
    expect(await leftOpen()).toBe(0);
    // Nothing says which of the two is right, so each keeps what it has.
    expect([web, terminal].map(({ filed }) => filed("ORCL"))).toEqual([[], ["broker:x:U1:4"]]);
    // A write by the app that reads no account leaves the value the other sent.
    terminal.watch("AAPL", "tech");
    await terminal.sync("state-change");
    web.watch("GOOGL", "tech");
    await web.sync("state-change");
    expect(sent()).toEqual(value(1_000, 100));
    expect(await leftOpen((price) => setSyncedProfileAnalytics("main", { oneYearReturn: price, spyBeta: 1 / price, basis: "holdings" }))).toBe(0);
    clearSyncedProfileAnalytics();
  });

  test("an account value follows the latest reading, whether or not the broker dates it", async () => {
    const time = (minute: number) => Date.parse("2026-10-14T09:00:00Z") + minute * 60_000;
    try {
      setSystemTime(time(0));
      const pair = await openPair();
      const { web, terminal } = pair;
      const { read, sent, value } = connectAccount(pair);
      const syncBroker = (device: typeof web) => device.change("portfolios", (rows) => rows.map((row) => (row.brokerId ? { ...row, lastSyncedAt: Date.now() } : row)));
      /** Any edit carries the account value along. */
      const send = async (device: typeof web, symbol: string) => { device.watch(symbol, "watchlist"); await device.sync("state-change"); };
      read(1_000);
      await terminal.sync("state-change");
      read(1_100, time(1));
      await send(terminal, "AMZN");
      expect(sent()).toEqual(value(1_100, time(1)));
      // Undated, it is as old as the last sync here.
      setSystemTime(time(2));
      syncBroker(terminal);
      read(1_200);
      await terminal.sync("state-change");
      expect(sent()).toEqual(value(1_200, time(2)));
      // A sync elsewhere does not make it later.
      await web.sync("poll");
      setSystemTime(time(3));
      syncBroker(web);
      await web.sync("state-change");
      await send(terminal, "MSFT");
      expect(sent()).toEqual(value(1_200, time(2)));
      // One read since does, under whatever sync.
      setSystemTime(time(4));
      read(1_300);
      await send(terminal, "META");
      expect(sent()).toEqual(value(1_300, time(4)));
      setSystemTime(time(5));
      await send(terminal, "INTC");
      expect(sent()).toEqual(value(1_300, time(4)));
      // Nor does a broker that dates two readings alike hold back the second.
      read(1_400, time(6));
      await send(terminal, "TSLA");
      setSystemTime(time(7));
      syncBroker(terminal);
      read(1_500, time(6));
      await terminal.sync("state-change");
      expect(sent()).toEqual(value(1_500, time(6)));
      await send(web, "ORCL");
      expect(sent()).toEqual(value(1_500, time(6)));
    } finally {
      setSystemTime();
    }
  });

  const book = "broker:x:U1";
  /** What a broker sync that `device` completes leaves of the broker's lots. */
  function brokerSync(device: ReturnType<typeof collectionsDevice>, held: Record<string, number>, lastSyncedAt: number) {
    for (const symbol of ["KO", "IBM", "ORCL"]) {
      const { metadata } = device.state.tickers.get(symbol) ?? createTestTicker(symbol);
      const positions = metadata.positions.filter(({ broker }) => broker === "manual");
      if (held[symbol]) positions.unshift({ portfolio: book, broker: "ibkr", shares: held[symbol], avgCost: 90, currency: "USD" });
      device.dispatch({ type: "UPDATE_TICKER", ticker: { metadata: { ...metadata, positions, portfolios: positions.length ? [book] : [] } } });
    }
    device.change("portfolios", (rows) => [...rows.filter(({ id }) => id !== book), { id: book, name: "Broker", currency: "USD", brokerId: "ibkr", lastSyncedAt }]);
  }
  /** A pull whose rows the disk refuses once the settings are saved, after which the app opens again. */
  async function stoppedPull(device: ReturnType<typeof collectionsDevice>) {
    const save = device.repository.saveTicker;
    device.repository.saveTicker = async () => { throw new Error("The disk is full."); };
    await device.sync("poll");
    expect(device.phase()).toBe("error");
    device.repository.saveTicker = save;
    const rows = await device.repository.loadAllTickers();
    device.restartFromDisk();
    device.dispatch({ type: "SET_TICKERS", tickers: new Map(rows.map((ticker) => [ticker.metadata.ticker, ticker])) });
  }

  // An older build saves the time of a broker sync with the settings, so once stopped it holds the rows from before under it.
  describe.each([["this build", undefined], ["v0.21.8", contributorWithoutRows]] as const)("a broker sync stops between the settings and the rows on %s", (_build, older) => {
    test.each([
      ["one sold", { KO: 5 }, false],
      ["one sold that is still on a watchlist", { KO: 5 }, true],
      ["part of one sold", { KO: 5, IBM: 3 }, false],
      ["another one bought", { KO: 5, IBM: 10, ORCL: 7 }, false],
    ] as Array<[string, Record<string, number>, boolean]>)("%s: only the right holdings spread", async (_name, held, watched) => {
      for (const stoppedFirst of [true, false]) {
        const cloud = createSharedCloud();
        const [synced, stopped] = [collectionsDevice(cloud, "synced"), collectionsDevice(cloud, "stopped")];
        if (older) stopped.contributor = older();
        stopped.restart();
        const filedAt = (filed: (symbol: string) => string[]) => ["KO", "IBM", "ORCL"].map(filed);
        const holdings = () => {
          const { tickers } = cloud.payload("core.collections") as { tickers: TickerMetadata[] };
          return [synced.filed, stopped.filed, (symbol: string) => filedIn(tickers.find(({ ticker }) => ticker === symbol))].map(filedAt);
        };

        brokerSync(synced, { KO: 5, IBM: 10 }, 100);
        synced.buy("KO", book, 2);
        if (watched) synced.watch("IBM", "watchlist");
        for (const device of [synced, stopped]) await device.sync("startup");
        const before = filedAt(stopped.filed);
        const right = [
          [`${book}:2`, `${book}:5`], [...held.IBM ? [`${book}:${held.IBM}`] : [], ...watched ? ["watchlist"] : []], held.ORCL ? [`${book}:7`] : [],
        ];
        const revision = cloud.revision();
        brokerSync(synced, held, 200);
        await synced.sync("state-change");
        expect(cloud.revision()).toBe(revision + 1);
        await stoppedPull(stopped);
        expect(holdings()).toEqual([right, before, right]);

        let writes = 0;
        synced.beforePush = async () => { writes += 1; };
        for (let round = 1; round <= 4; round += 1) {
          for (const device of stoppedFirst ? [stopped, synced] : [synced, stopped]) {
            device.dispatch({ type: "SET_CONFIG", config: { ...device.state.config, pluginConfig: { ...device.state.config.pluginConfig, alerts: { alerts: JSON.stringify([
              { id: "a", symbol: "KO", condition: "above", targetPrice: 900, createdAt: 1, status: "active", lastCheckedPrice: round, lastCheckedAt: Date.now() },
            ]) } } } });
            await device.sync("poll");
          }
        }
        // An older build sends the rows it kept. Nobody takes them, and the one write is for the alert.
        expect(holdings()).toEqual(older ? [right, before, before] : [right, right, right]);
        expect(writes).toBeLessThanOrEqual(1);

        brokerSync(stopped, held, 300);
        for (const device of [stopped, synced]) await device.sync("poll");
        expect(holdings()).toEqual([right, right, right]);
      }
    });
  });

  test("an app stopped in its first pull of a broker's holdings keeps none that is sold before the next", async () => {
    const cloud = createSharedCloud();
    const [synced, stopped] = [collectionsDevice(cloud, "synced"), collectionsDevice(cloud, "stopped")];
    for (const device of [stopped, synced]) await device.sync("startup");
    brokerSync(synced, { KO: 5, IBM: 10 }, 100);
    await synced.sync("state-change");
    const save = stopped.repository.saveTicker;
    // One of the two rows is saved before the disk refuses the next.
    stopped.repository.saveTicker = async (ticker) => {
      if (ticker.metadata.ticker !== "KO") throw new Error("The disk is full.");
      return save.call(stopped.repository, ticker);
    };
    await stopped.sync("poll");
    stopped.repository.saveTicker = save;
    expect([stopped.phase(), ...["KO", "IBM"].map(stopped.filed)]).toEqual(["error", [`${book}:5`], []]);
    brokerSync(synced, { IBM: 10 }, 200);
    for (const device of [synced, stopped, synced]) await device.sync("poll");
    for (const device of [synced, stopped]) expect(["KO", "IBM"].map(device.filed)).toEqual([[], [`${book}:10`]]);
  });
});

test.each(["disk", "browser"])("a failed %s layout save leaves the pull retryable without advancing the memo or baseline", async (host) => {
  const { cloud, desktop, web } = await syncedDevices();
  desktop.dispatch({ type: "NEW_LAYOUT", name: "B" });
  await desktop.sync("state-change");
  await flushPendingPersistence();
  const history = web.history();
  if (host === "browser") {
    const browser = createBrowserConfigStore({
      getItem: () => null,
      setItem: () => { throw new DOMException("full", "QuotaExceededError"); },
      removeItem: () => {},
    });
    spyOn(configStore, "saveConfig").mockImplementationOnce(browser.saveConfig);
  } else {
    spyOn(configStore, "saveConfig").mockRejectedValueOnce(new Error("disk full"));
  }
  await web.sync("poll");
  expect(web.history()).toEqual(history);
  expect(web.phase()).toBe("error");
  web.restartFromDisk();
  await web.sync("startup");
  await expectConvergence(cloud, [desktop, web], [...DEFAULT_LAYOUT_NAMES, "B"]);
});

test("retrying a blocked pull commits the layout baseline even without another cloud write", async () => {
  const { cloud, desktop, web } = await syncedDevices();
  desktop.dispatch({ type: "NEW_LAYOUT", name: "Desktop" });
  await desktop.sync("state-change");
  spyOn(configStore, "saveConfig").mockRejectedValueOnce(new Error("disk full"));
  const revision = cloud.revision();
  await web.sync("poll");
  expect(web.phase()).toBe("error");
  await web.sync("poll");
  expect(web.phase()).toBe("synced");
  expect(cloud.revision()).toBe(revision);
  expect((web.history().baseline as AppState["config"]).layouts.map(tab => tab.name)).toEqual(cloudLayoutNames(cloud));
});

test("a local edit during the layout save survives the pull and a crash", async () => {
  const { cloud, desktop, web } = await syncedDevices();
  desktop.dispatch({ type: "NEW_LAYOUT", name: "Desktop" });
  await desktop.sync("state-change");
  await flushPendingPersistence();
  spyOn(configStore, "saveConfig").mockImplementationOnce(async config => {
    web.dispatch({ type: "NEW_LAYOUT", name: "During save" });
    configSaves.push(config);
  });
  await web.sync("poll");
  web.restartFromDisk();
  await expectConvergence(cloud, [desktop, web], [...DEFAULT_LAYOUT_NAMES, "Desktop", "During save"]);
});

test("an unsaved local tab cannot reach the baseline ahead of the config", async () => {
  const { cloud, desktop, web } = await syncedDevices();
  await flushPendingPersistence();
  web.dispatch({ type: "NEW_LAYOUT", name: "Local" });
  await web.sync("state-change");
  web.restartFromDisk();
  await web.sync("startup");
  await expectConvergence(cloud, [desktop, web], [...DEFAULT_LAYOUT_NAMES, "Local"]);
});

test.each([false, true])("stale per-tab times cannot backdate a new edit (reordered %s)", async (reorder) => {
  const { cloud, desktop, web } = await syncedDevices();
  try {
    setSystemTime(new Date("2026-10-14T09:00:00Z"));
    desktop.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "First" });
    desktop.dispatch({ type: "RENAME_LAYOUT", index: 1, name: "Second" });
    await desktop.sync("state-change");
    await web.sync("poll");
    setSystemTime(new Date("2026-10-14T10:00:00Z"));
    web.online = false;
    web.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "Offline" });
    await web.sync("state-change");
    setSystemTime(new Date("2026-10-14T11:00:00Z"));
    cloud.updateConfig(config => {
      const [a, b, c] = config.layouts;
      const edited = { ...a!, name: "Latest" };
      return { ...config, layoutEditedAt: Date.now(), activeLayoutIndex: reorder ? 1 : 0,
        layouts: reorder ? [b!, edited, c!] : [edited, b!, c!] };
    });
    web.online = true;
    await web.sync("poll");
    expect(web.layoutNames()[reorder ? 1 : 0]).toBe("Latest");
    await expectConvergence(cloud, [desktop, web], reorder ? ["Second", "Latest", "Macro"] : ["Latest", "Second", "Macro"]);
  } finally {
    setSystemTime();
  }
});

test("a new tab first noticed at launch survives another device's edit", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  web.dispatch({ type: "NEW_LAYOUT", name: "Before quit" });
  web.restart();
  desktop.dispatch({ type: "NEW_LAYOUT", name: "Other" });
  await desktop.sync("state-change");
  await web.sync("startup");
  await expectConvergence(cloud, [desktop, web], [...DEFAULT_LAYOUT_NAMES, "Other", "Before quit"]);
});

test("first sync keeps built tabs and panes without restoring deleted or replaced starters", async () => {
  const { cloud, desktop } = await syncedDevices();
  desktop.dispatch({ type: "DELETE_LAYOUT", index: 2 });
  desktop.dispatch({ type: "RENAME_LAYOUT", index: 1, name: "Cloud" });
  await desktop.sync("state-change");
  const laptop = createDevice(cloud, "laptop");
  addPane(laptop, "help:offline");
  laptop.dispatch({ type: "NEW_LAYOUT", name: "Before sign-in" });
  await laptop.sync("startup");
  await expectConvergence(cloud, [laptop, desktop], ["Home", "Cloud", "Before sign-in"]);
  expect(cloud.config()!.layouts[0]!.layout.instances.map(pane => pane.instanceId)).toContain("help:offline");
});

test("edits to different tabs survive a reorder and keep selection, pane state and focus by id", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  web.dispatch({ type: "SWITCH_LAYOUT", index: 1 });
  addPane(web, "help:web");
  web.dispatch({ type: "UPDATE_PANE_STATE", paneId: "help:web", patch: { cursorSymbol: "AAPL" } });
  web.dispatch({ type: "FOCUS_PANE", paneId: "help:web" });
  addPane(desktop, "help:desktop");
  desktop.dispatch({ type: "REORDER_LAYOUT", fromIndex: 1, toIndex: 2 });
  await desktop.sync("state-change");
  await web.sync("state-change");
  expect(web.state.config.activeLayoutIndex).toBe(2);
  expect(web.state.focusedPaneId).toBe("help:web");
  expect(web.state.paneState["help:web"]?.cursorSymbol).toBe("AAPL");
  await expectConvergence(cloud, [desktop, web], ["Home", "Macro", "Monitor"]);
  expect(desktop.state.config.activeLayoutIndex).toBe(0);
  expect(web.state.config.activeLayoutIndex).toBe(2);
  expect(cloud.config()!.layouts[0]!.layout.instances.at(-1)?.instanceId).toBe("help:desktop");
  expect(cloud.config()!.layouts[2]!.layout.instances.at(-1)?.instanceId).toBe("help:web");
});

test.each([true, false])("a deletion wins over an untouched tab but loses to an edit (delete first %s)", async (first) => {
  const { cloud, web, desktop } = await syncedDevices();
  web.dispatch({ type: "DELETE_LAYOUT", index: 2 });
  web.dispatch({ type: "DELETE_LAYOUT", index: 1 });
  desktop.dispatch({ type: "RENAME_LAYOUT", index: 1, name: "Keep" });
  for (const device of first ? [web, desktop] : [desktop, web]) await device.sync("state-change");
  await expectConvergence(cloud, [desktop, web], ["Home", "Keep"]);
});

test("a saved id still identifies a completely rebuilt tab on first sync", async () => {
  const { cloud, desktop } = await syncedDevices();
  const laptop = createDevice(cloud, "laptop");
  laptop.dispatch({ type: "NEW_LAYOUT", name: "Rebuilt" });
  addPane(laptop, "help:rebuilt");
  const config = laptop.state.config;
  laptop.dispatch({ type: "SET_CONFIG", config: {
    ...config, activeLayoutIndex: 0,
    layouts: [{ ...config.layouts.at(-1)!, id: "tab-0" }, ...config.layouts.slice(1, 3)],
  } });
  await laptop.sync("startup");
  await expectConvergence(cloud, [laptop, desktop], ["Rebuilt", "Monitor", "Macro"]);
  expect(desktop.state.config.layout.instances.at(-1)?.instanceId).toBe("help:rebuilt");
});

test("an edited starter on first sync cannot overwrite a separately customized cloud tab", async () => {
  const { cloud, desktop } = await syncedDevices();
  addPane(desktop, "help:cloud");
  await desktop.sync("state-change");
  const laptop = createDevice(cloud, "laptop");
  addPane(laptop, "help:local");
  await laptop.sync("startup");
  await expectConvergence(cloud, [laptop, desktop], [...DEFAULT_LAYOUT_NAMES, "Home"]);
  expect(laptop.state.config.layout.instances.at(-1)?.instanceId).toBe("help:local");
  expect(desktop.state.config.layout.instances.at(-1)?.instanceId).toBe("help:cloud");
  const revision = cloud.revision();
  for (let i = 0; i < 3; i++) {
    const restored = createDevice(cloud, "restored");
    addPane(restored, "help:local");
    await restored.sync("startup");
    expect(restored.layoutNames()).toEqual([...DEFAULT_LAYOUT_NAMES, "Home"]);
    expect(restored.state.config.activeLayoutIndex).toBe(3);
  }
  expect(cloud.revision()).toBe(revision);
});

test("two offline edits keep separate dates even when the cloud changed both tabs in between", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  try {
    web.online = false;
    setSystemTime(new Date("2026-10-14T10:00:00Z"));
    web.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "First" });
    await web.sync("state-change");
    setSystemTime(new Date("2026-10-14T11:00:00Z"));
    desktop.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "Middle" });
    desktop.dispatch({ type: "RENAME_LAYOUT", index: 1, name: "Also middle" });
    await desktop.sync("state-change");
    setSystemTime(new Date("2026-10-14T12:00:00Z"));
    web.dispatch({ type: "RENAME_LAYOUT", index: 1, name: "Last" });
    await web.sync("state-change");
    web.restart();
    web.online = true;
    await web.sync("startup");
    await expectConvergence(cloud, [desktop, web], ["Middle", "Last", "Macro"]);
  } finally {
    setSystemTime();
  }
});

test("an in-flight pane edit protects only the tab being edited", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  desktop.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "Earlier" });
  desktop.dispatch({ type: "NEW_LAYOUT", name: "Other" });
  await desktop.sync("state-change");
  web.duringPull = () => {
    web.duringPull = undefined;
    addPane(web, "help:latest");
  };
  await web.sync("poll");
  await expectConvergence(cloud, [desktop, web], [...DEFAULT_LAYOUT_NAMES, "Other"]);
  expect(web.state.config.layout.instances.at(-1)?.instanceId).toBe("help:latest");
});

test("deleting disjoint sets of tabs leaves one blank tab instead of resurrecting a deletion", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  web.dispatch({ type: "DELETE_LAYOUT", index: 2 });
  web.dispatch({ type: "DELETE_LAYOUT", index: 1 });
  desktop.dispatch({ type: "DELETE_LAYOUT", index: 0 });
  await desktop.sync("state-change");
  await web.sync("state-change");
  await expectConvergence(cloud, [web, desktop], ["Default"]);
  expect(web.state.config.layout.instances).toEqual([]);
});

test("a third device's later edit to another tab cannot decide a same-tab conflict", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  const laptop = createDevice(cloud, "laptop");
  await laptop.sync("startup");
  try {
    setSystemTime(new Date("2026-10-14T10:00:00Z"));
    desktop.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "Older" });
    await desktop.sync("state-change");
    setSystemTime(new Date("2026-10-14T11:00:00Z"));
    web.online = false;
    web.dispatch({ type: "RENAME_LAYOUT", index: 0, name: "Newer" });
    await web.sync("state-change");
    setSystemTime(new Date("2026-10-14T12:00:00Z"));
    laptop.dispatch({ type: "RENAME_LAYOUT", index: 2, name: "Third" });
    await laptop.sync("state-change");
    web.restart();
    web.online = true;
    await web.sync("startup");
    await expectConvergence(cloud, [desktop, web, laptop], ["Newer", "Monitor", "Third"]);
  } finally {
    setSystemTime();
  }
});

test.each(["tab", "theme"])("retrying a %s change cannot resurrect a tab learned on the first pull", async (edit) => {
  const { cloud, web, desktop } = await syncedDevices();
  desktop.dispatch({ type: "NEW_LAYOUT", name: "Temporary" });
  await desktop.sync("state-change");
  if (edit === "tab") web.dispatch({ type: "NEW_LAYOUT", name: "Keep" });
  else web.dispatch({ type: "SET_THEME", theme: "green" });
  web.beforePush = async () => {
    web.beforePush = undefined;
    desktop.dispatch({ type: "DELETE_LAYOUT", index: 3 });
    await desktop.sync("state-change");
  };
  await web.sync("state-change");
  await expectConvergence(cloud, [desktop, web], edit === "tab" ? [...DEFAULT_LAYOUT_NAMES, "Keep"] : DEFAULT_LAYOUT_NAMES);
  if (edit === "theme") expect(cloud.config()!.theme).toBe("green");
});

test("selection alone never pushes and a remote rename keeps the selected tab's local view", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  const revision = cloud.revision();
  web.dispatch({ type: "SWITCH_LAYOUT", index: 1 });
  const paneId = web.state.focusedPaneId!;
  web.dispatch({ type: "UPDATE_PANE_STATE", paneId, patch: { cursorSymbol: "AAPL" } });
  await web.sync("state-change");
  expect(cloud.revision()).toBe(revision);
  desktop.dispatch({ type: "RENAME_LAYOUT", index: 1, name: "Macro" });
  desktop.dispatch({ type: "REORDER_LAYOUT", fromIndex: 1, toIndex: 2 });
  await desktop.sync("state-change");
  await web.sync("poll");
  expect(web.state.config.activeLayoutIndex).toBe(2);
  expect(web.state.focusedPaneId).toBe(paneId);
  expect(web.state.paneState[paneId]?.cursorSymbol).toBe("AAPL");
  await expectConvergence(cloud, [web, desktop], ["Home", "Macro", "Macro"]);
});

test("an older build's undated idless tabs merge with a team link and never import its session", async () => {
  const cloud = createSharedCloud();
  const web = createDevice(cloud, "web");
  await web.sync("startup");
  const origin = { kind: "team" as const, teamId: "team", layoutId: "shared", revision: 1, contentHash: "v1", syncedAt: "2026-10-14" };
  web.dispatch({ type: "SET_LAYOUT_ORIGIN", index: 1, origin });
  cloud.updateConfig(config => ({
    ...__syncContributorInternalsForTests.collectCoreConfigPayload(config) as AppState["config"],
    layouts: config.layouts.map(({ id: _id, ...tab }, i) => i === 2
      ? { ...tab, name: "Old build", focusedPaneId: "foreign", paneState: { foreign: {} } } : tab),
  }));
  await web.sync("state-change");
  await expectConvergence(cloud, [web], ["Home", "Monitor", "Old build"]);
  expect(cloud.config()!.layouts[1]!.origin).toEqual(origin);
  expect(cloud.config()!.layouts[2]).not.toHaveProperty("paneState");
  expect(web.state.config.layouts[2]!.focusedPaneId).not.toBe("foreign");
});

test("a malformed layout list cannot erase valid tabs or block the next pull", async () => {
  const { cloud, web, desktop } = await syncedDevices();
  cloud.updateConfig(config => ({ ...config, theme: "green", layouts: [config.layouts[0]!, null!] }));
  await web.sync("poll");
  expect(web.layoutNames()).toEqual(DEFAULT_LAYOUT_NAMES);
  expect(web.state.config.theme).toBe("green");
  desktop.dispatch({ type: "NEW_LAYOUT", name: "Valid" });
  await desktop.sync("state-change");
  await web.sync("poll");
  expect(web.layoutNames()).toEqual([...DEFAULT_LAYOUT_NAMES, "Valid"]);
});

test("tabs added offline and in the cloud both survive in either edit order", async () => {
  const at = (time: string) => setSystemTime(new Date(`2026-10-14T${time}:00.000Z`));
  const run = async (offlineEditAt: string, macEditAt: string) => {
    at("09:00");
    const cloud = createSharedCloud();
    const linux = createDevice(cloud, "linux");
    const mac = createDevice(cloud, "mac");
    await linux.sync("startup");
    await mac.sync("startup");
    linux.online = false;
    const edits = [
      { time: offlineEditAt, edit: async () => {
        linux.dispatch({ type: "NEW_LAYOUT", name: "Linux offline" });
        await linux.sync("state-change");
      } },
      { time: macEditAt, edit: async () => {
        mac.dispatch({ type: "NEW_LAYOUT", name: "Mac edit" });
        await mac.sync("state-change");
      } },
    ].sort((left, right) => left.time.localeCompare(right.time));
    for (const { time, edit } of edits) {
      at(time);
      await edit();
    }
    at("12:00");
    linux.restart();
    linux.online = true;
    await linux.sync("startup");
    await mac.sync("poll");
    await expectConvergence(cloud, [linux, mac], [...DEFAULT_LAYOUT_NAMES, "Mac edit", "Linux offline"]);
  };

  try {
    await run("11:00", "10:00");
    await run("10:00", "11:00");
  } finally {
    setSystemTime();
  }
});

test("two devices editing different settings at once both keep their edit", async () => {
  const cloud = createSharedCloud();
  const linux = createDevice(cloud, "linux");
  const mac = createDevice(cloud, "mac");
  await linux.sync("startup");
  await mac.sync("startup");

  mac.dispatch({ type: "SET_CONFIG", config: { ...mac.state.config, theme: "green" } });
  linux.dispatch({ type: "NEW_LAYOUT", name: "Linux edit" });
  // The Mac's push lands between Linux's pull and Linux's push.
  linux.beforePush = async () => {
    linux.beforePush = undefined;
    await mac.sync("state-change");
  };
  await linux.sync("state-change");
  await mac.sync("poll");

  const edited = [...DEFAULT_LAYOUT_NAMES, "Linux edit"];
  expect({
    linux: [linux.state.config.theme, linux.layoutNames()],
    mac: [mac.state.config.theme, mac.layoutNames()],
    cloud: [cloud.config()?.theme, cloudLayoutNames(cloud)],
  }).toEqual({
    linux: ["green", edited],
    mac: ["green", edited],
    cloud: ["green", edited],
  });
});

test("a terminal that syncs leaves a desktop pane in its own window", async () => {
  const cloud = createSharedCloud();
  const desktop = createDevice(cloud, "desktop");
  const layout = desktop.state.config.layout;
  desktop.dispatch({
    type: "UPDATE_LAYOUT",
    layout: {
      ...layout,
      instances: [...layout.instances, createPaneInstance("help", { instanceId: "help:window" })],
      detached: [{ instanceId: "help:window", x: 120, y: 80, width: 640, height: 420 }],
    },
  });
  await desktop.sync("startup");
  const terminal = createDevice(cloud, "terminal", { terminal: true });
  await terminal.sync("startup");
  terminal.dispatch({ type: "RENAME_LAYOUT", index: 1, name: "Terminal" });
  await terminal.sync("state-change");
  await desktop.sync("poll");
  expect(desktop.layoutNames()[1]).toBe("Terminal");

  expect(terminal.state.config.layout.floating.map((entry) => entry.instanceId)).toContain("help:window");
  expect({
    desktop: desktop.state.config.layout.detached.map((entry) => entry.instanceId),
    cloud: cloud.config()?.layout.detached.map((entry) => entry.instanceId),
  }).toEqual({ desktop: ["help:window"], cloud: ["help:window"] });
});

const SUFFIXED_PAIRS = [
  { symbol: "0700:XHKG", alias: "0700.HK", exchange: "HKEX", currency: "HKD" },
  { symbol: "600519:XSHG", alias: "600519.SS", exchange: "SSE", currency: "CNY" },
] as const;

function suffixedManualHolding(
  ticker: string,
  exchange: string,
  currency: string,
  shares: number,
  extra: Partial<TickerMetadata> = {},
): TickerRecord {
  return {
    metadata: hydrateTickerMetadata({
      ticker,
      exchange,
      currency,
      portfolios: ["main"],
      positions: [{ portfolio: "main", broker: "manual", shares, avgCost: 300, currency }],
      ...extra,
    }),
  };
}

function collectionsPayload(rows: readonly TickerRecord[]) {
  return { tickers: rows.map((row) => sanitizeTickerMetadata(row.metadata)) };
}

function summarizeHoldings(rows: readonly TickerMetadata[], symbol: string, alias: string) {
  const listing = rows.find((row) => row.ticker === symbol);
  return {
    totalShares: rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0),
    receiptCount: listing?.mergedLots?.[alias]?.length ?? 0,
    portfolios: listing?.portfolios ?? [],
    positions: listing?.positions ?? [],
    watchlists: listing?.watchlists ?? [],
    tags: listing?.tags ?? [],
    name: listing?.name ?? "",
    custom: listing?.custom ?? {},
  };
}

async function runCollectionSyncSession(
  dbPath: string,
  currency: string,
  transport: SyncTransport,
  attempts = 1,
  configure?: (config: AppState["config"]) => void,
) {
  const config = createDefaultConfig(":memory:");
  config.portfolios = [{ id: "main", name: "Main", currency }];
  configure?.(config);
  const persistence = new AppPersistence(dbPath);
  try {
    const tickerRepository = new TickerRepository(persistence.tickers);
    const baselineStore = createSyncBaselineStore(persistence.pluginState);
    await mergeSavedSuffixedListings(await tickerRepository.loadAllTickers(), config, {
      config: async () => {},
      tickers: async (rows) => {
        for (const row of rows) await tickerRepository.saveTicker(row);
      },
    });
    let state = createInitialState(config);
    state.tickers = new Map((await tickerRepository.loadAllTickers()).map((row) => [row.metadata.ticker, row]));
    const controller = new CloudSyncController();
    const stop = controller.setRuntime({
      getState: () => state,
      dispatch: (action) => { state = appReducer(state, action); },
      tickerRepository,
      baselineStore,
      getContributors: () => [{ pluginId: "core", contributor: coreCollectionsSyncContributor }],
      getTransport: () => ({ pluginId: "test", transport }),
    });
    const statuses: ReturnType<CloudSyncController["getStatus"]>[] = [];
    try {
      for (let i = 0; i < attempts; i += 1) {
        await controller.requestSync({ reason: "startup" });
        statuses.push(controller.getStatus());
      }
      return {
        statuses,
        baselineSaved: !!baselineStore.load()?.[coreCollectionsSyncContributor.id],
        rows: [...state.tickers.values()].map((row) => row.metadata),
      };
    } finally {
      stop();
    }
  } finally {
    persistence.close();
  }
}

async function readDiskTickers(dbPath: string): Promise<TickerMetadata[]> {
  const persistence = new AppPersistence(dbPath);
  try {
    return (await new TickerRepository(persistence.tickers).loadAllTickers()).map((row) => row.metadata);
  } finally {
    persistence.close();
  }
}

test.each(SUFFIXED_PAIRS.flatMap((pair) => (
  (["tag", "rename", "none"] as const).map((localEdit) => ({ ...pair, localEdit }))
)))("local $localEdit edit preserves pulled mergedLots receipt and avoids double counting on legacy replay ($symbol / $alias)", async ({ symbol, alias, exchange, currency, localEdit }) => {
  const dbPath = createTempDbPath(`sync-merged-lots-double-${localEdit}`);
  const destination = suffixedManualHolding(symbol, exchange, currency, 10);
  const legacyAlias = suffixedManualHolding(alias, exchange, currency, 5);

  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([destination]) }),
    );
    const local = structuredClone(destination);
    if (localEdit === "tag") local.metadata.tags = ["local-tag"];
    if (localEdit === "rename") {
      local.metadata.name = "Personal Name";
      local.metadata.custom = { displayName: "Personal Name" };
    }
    await new TickerRepository(initial.tickers).saveTicker(local);
  } finally {
    initial.close();
  }

  const migrated = mergeSuffixedListings([destination, legacyAlias])!.saves[0]!;
  let revision = 4;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([migrated])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  const transport: SyncTransport = {
    id: "collections-replay",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const firstRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(firstRun.statuses[0]!.phase).toBe("synced");
  const afterFirst = summarizeHoldings(await readDiskTickers(dbPath), symbol, alias);
  expect(afterFirst.totalShares).toBe(15);
  expect(afterFirst.receiptCount).toBe(1);
  if (localEdit === "tag") expect(afterFirst.tags).toEqual(["local-tag"]);
  if (localEdit === "rename") {
    expect(afterFirst.name).toBe("Personal Name");
    expect(afterFirst.custom).toEqual({ displayName: "Personal Name" });
  }

  // Reopen the database and sync against a later snapshot from a legacy peer holding only the 5-share alias row.
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([legacyAlias])),
    "2026-12-17T02:00:00.000Z",
  );
  revision += 1;

  const replayRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(replayRun.statuses[0]!.phase).toBe("synced");
  const afterReplayDisk = summarizeHoldings(await readDiskTickers(dbPath), symbol, alias);
  const afterReplayCloud = summarizeHoldings(cloudTickers(), symbol, alias);
  for (const summary of [afterReplayDisk, afterReplayCloud]) {
    expect(summary.totalShares).toBe(15);
    expect(summary.receiptCount).toBe(1);
    if (localEdit === "tag") expect(summary.tags).toEqual(["local-tag"]);
    if (localEdit === "rename") {
      expect(summary.name).toBe("Personal Name");
      expect(summary.custom).toEqual({ displayName: "Personal Name" });
    }
  }
});

test.each(SUFFIXED_PAIRS.flatMap((pair) => (
  (["restart", "conflict", "same-process"] as const).map((scenario) => ({ ...pair, scenario }))
)))("migrated lot survives $scenario before the first baseline is saved ($symbol / $alias)", async ({ symbol, alias, exchange, currency, scenario }) => {
  const dbPath = createTempDbPath(`sync-merged-lots-loss-${scenario}`);
  const destination = suffixedManualHolding(symbol, exchange, currency, 10);
  const legacyAlias = suffixedManualHolding(alias, exchange, currency, 5);
  let revision = 4;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([destination, legacyAlias])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  const proposedTotals: number[] = [];
  const transport: SyncTransport = {
    id: "collections-first-sync",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      const proposed = (proposal.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
      proposedTotals.push(summarizeHoldings(proposed, symbol, alias).totalShares);
      if (proposedTotals.length === 1) {
        if (scenario === "conflict") {
          cloudTickers()[0]!.tags = ["peer-tag"];
          revision += 1;
          throw new SyncRevisionConflictError();
        }
        throw new Error("rejected before accepting upload");
      }
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const firstRun = await runCollectionSyncSession(dbPath, currency, transport, scenario === "same-process" ? 2 : 1);
  if (scenario === "restart") {
    expect(firstRun.statuses[0]!.phase).toBe("error");
    expect(firstRun.baselineSaved).toBe(false);
    expect(summarizeHoldings(await readDiskTickers(dbPath), symbol, alias)).toMatchObject({ totalShares: 15, receiptCount: 1 });
    const secondRun = await runCollectionSyncSession(dbPath, currency, transport);
    expect(secondRun.statuses[0]!.phase).toBe("synced");
  } else {
    expect(firstRun.statuses.at(-1)!.phase).toBe("synced");
  }

  expect(proposedTotals).toEqual([15, 15]);
  const finalDisk = summarizeHoldings(await readDiskTickers(dbPath), symbol, alias);
  const finalCloud = summarizeHoldings(cloudTickers(), symbol, alias);
  for (const summary of [finalDisk, finalCloud]) {
    expect(summary.totalShares).toBe(15);
    expect(summary.receiptCount).toBe(1);
    if (scenario === "conflict") expect(summary.tags).toEqual(["peer-tag"]);
  }
});

test("real sales of a migrated lot stay intact across peer tag edits and legacy alias replays", async () => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const destination = suffixedManualHolding(symbol, exchange, currency, 10);
  const legacyAlias = suffixedManualHolding(alias, exchange, currency, 5);
  const consolidated = mergeSuffixedListings([destination, legacyAlias])!.saves[0]!;
  const afterSale: TickerRecord = {
    metadata: {
      ...structuredClone(consolidated.metadata),
      positions: consolidated.metadata.positions.filter((lot) => lot.shares !== 5),
    },
  };

  // Case 1: local sells the migrated 5-share lot while a peer only edits a tag; then a legacy peer replays 0700.HK.
  {
    const dbPath = createTempDbPath("sync-merged-lots-local-sale");
    const initial = new AppPersistence(dbPath);
    try {
      createSyncBaselineStore(initial.pluginState).save(
        structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([consolidated]) }),
      );
      await new TickerRepository(initial.tickers).saveTicker(afterSale);
    } finally {
      initial.close();
    }

    let revision = 5;
    const peerTagEdit: TickerRecord = {
      metadata: { ...structuredClone(consolidated.metadata), tags: ["peer-tag"] },
    };
    let cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([peerTagEdit])),
      "2026-12-17T01:00:00.000Z",
    );
    const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
    const transport: SyncTransport = {
      id: "local-sale",
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal) => {
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    const synced = await runCollectionSyncSession(dbPath, currency, transport);
    expect(synced.statuses[0]!.phase).toBe("synced");
    expect(summarizeHoldings(await readDiskTickers(dbPath), symbol, alias)).toMatchObject({
      totalShares: 10,
      receiptCount: 1,
      tags: ["peer-tag"],
    });

    cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([legacyAlias])),
      "2026-12-17T02:00:00.000Z",
    );
    revision += 1;
    await runCollectionSyncSession(dbPath, currency, transport);
    for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
      expect(summarizeHoldings(rows, symbol, alias)).toMatchObject({ totalShares: 10, receiptCount: 1, tags: ["peer-tag"] });
    }
  }

  // Case 2: peer sells the migrated 5-share lot while local edits a tag; then a legacy peer replays 0700.HK.
  {
    const dbPath = createTempDbPath("sync-merged-lots-peer-sale");
    const initial = new AppPersistence(dbPath);
    try {
      createSyncBaselineStore(initial.pluginState).save(
        structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([consolidated]) }),
      );
      const localTagged: TickerRecord = {
        metadata: { ...structuredClone(consolidated.metadata), tags: ["local-tag"] },
      };
      await new TickerRepository(initial.tickers).saveTicker(localTagged);
    } finally {
      initial.close();
    }

    let revision = 5;
    let cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([afterSale])),
      "2026-12-17T01:00:00.000Z",
    );
    const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
    const transport: SyncTransport = {
      id: "peer-sale",
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal) => {
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    const synced = await runCollectionSyncSession(dbPath, currency, transport);
    expect(synced.statuses[0]!.phase).toBe("synced");
    expect(summarizeHoldings(await readDiskTickers(dbPath), symbol, alias)).toMatchObject({
      totalShares: 10,
      receiptCount: 1,
      tags: ["local-tag"],
    });

    cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([legacyAlias])),
      "2026-12-17T02:00:00.000Z",
    );
    revision += 1;
    await runCollectionSyncSession(dbPath, currency, transport);
    for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
      expect(summarizeHoldings(rows, symbol, alias)).toMatchObject({ totalShares: 10, receiptCount: 1, tags: ["local-tag"] });
    }
  }

  // Case 3: peer sells the entire migrated position and removes the portfolio link while keeping the ticker on a watchlist.
  {
    const dbPath = createTempDbPath("sync-merged-lots-full-sale");
    const watchOnly = mergeSuffixedListings([
      suffixedManualHolding(alias, exchange, currency, 5, { watchlists: ["watchlist"] }),
    ])!.saves[0]!;
    const fullySold: TickerRecord = {
      metadata: { ...structuredClone(watchOnly.metadata), portfolios: [], positions: [], watchlists: ["watchlist"] },
    };
    const initial = new AppPersistence(dbPath);
    try {
      createSyncBaselineStore(initial.pluginState).save(
        structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([watchOnly]) }),
      );
      const localTagged: TickerRecord = {
        metadata: { ...structuredClone(watchOnly.metadata), tags: ["watch-tag"] },
      };
      await new TickerRepository(initial.tickers).saveTicker(localTagged);
    } finally {
      initial.close();
    }

    let revision = 5;
    let cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([fullySold])),
      "2026-12-17T01:00:00.000Z",
    );
    const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
    const transport: SyncTransport = {
      id: "full-sale",
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal) => {
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    await runCollectionSyncSession(dbPath, currency, transport);
    expect(summarizeHoldings(await readDiskTickers(dbPath), symbol, alias)).toMatchObject({
      totalShares: 0,
      portfolios: [],
      positions: [],
      watchlists: ["watchlist"],
      receiptCount: 1,
      tags: ["watch-tag"],
    });

    cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([legacyAlias])),
      "2026-12-17T02:00:00.000Z",
    );
    revision += 1;
    await runCollectionSyncSession(dbPath, currency, transport);
    for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
      expect(summarizeHoldings(rows, symbol, alias)).toMatchObject({
        totalShares: 0,
        portfolios: [],
        positions: [],
        watchlists: ["watchlist"],
        receiptCount: 1,
        tags: ["watch-tag"],
      });
    }
  }
});

test.each([
  { label: "with baseline, distinct lots", withBaseline: true, baseShares: 10, pulledListingShares: [10], aliasShares: [5], expectedShares: [10, 5] },
  { label: "with baseline, identical repeated lots", withBaseline: true, baseShares: 5, pulledListingShares: [5], aliasShares: [5], expectedShares: [5, 5] },
  { label: "with baseline, partial repeated migrated lots", withBaseline: true, baseShares: 5, pulledListingShares: [5, 5], aliasShares: [5, 5], expectedShares: [5, 5, 5] },
  { label: "without baseline, legacy listing already holds migrated distinct lot", withBaseline: false, baseShares: 10, pulledListingShares: [10, 5], aliasShares: [5], expectedShares: [10, 5] },
  { label: "without baseline, legacy listing already holds identical repeated lot", withBaseline: false, baseShares: 5, pulledListingShares: [5, 5], aliasShares: [5], expectedShares: [5, 5] },
  { label: "without baseline, legacy listing already holds repeated migrated lots", withBaseline: false, baseShares: 5, pulledListingShares: [5, 5, 5], aliasShares: [5, 5], expectedShares: [5, 5, 5] },
  { label: "without baseline, legacy listing holds only native identical lot", withBaseline: false, baseShares: 5, pulledListingShares: [5], aliasShares: [5], expectedShares: [5, 5] },
])("reconciles mergedLots receipts against selected lot multiplicities ($label)", async ({
  withBaseline, baseShares, pulledListingShares, aliasShares, expectedShares,
}) => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const makeLots = (sharesList: number[]) => sharesList.map((shares) => ({
    portfolio: "main", broker: "manual", shares, avgCost: 300, currency,
  }));
  const row = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker, exchange, currency, portfolios: ["main"], positions: makeLots(sharesList),
    }),
  });
  const consolidated = mergeSuffixedListings([row(symbol, [baseShares]), row(alias, aliasShares)])!.saves[0]!;
  const dbPath = createTempDbPath(`sync-reconcile-${withBaseline ? "base" : "nobase"}-${baseShares}-${pulledListingShares.join("-")}`);

  const initial = new AppPersistence(dbPath);
  try {
    if (withBaseline) {
      createSyncBaselineStore(initial.pluginState).save(
        structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([consolidated]) }),
      );
    }
    await new TickerRepository(initial.tickers).saveTicker(consolidated);
  } finally {
    initial.close();
  }

  let revision = 6;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([row(symbol, pulledListingShares), row(alias, aliasShares)])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  const pushedShares: number[][] = [];
  const transport: SyncTransport = {
    id: "reconcile-receipts",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      const proposed = (proposal.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
      pushedShares.push(proposed.flatMap((entry) => entry.positions.map((lot) => lot.shares)));
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const result = await runCollectionSyncSession(dbPath, currency, transport);
  expect(result.statuses[0]!.phase).toBe("synced");
  expect(pushedShares).toEqual([expectedShares]);
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const summary = summarizeHoldings(rows, symbol, alias);
    expect(summary.positions.map((lot) => lot.shares)).toEqual(expectedShares);
    expect(summary.totalShares).toBe(expectedShares.reduce((sum, shares) => sum + shares, 0));
    expect(summary.receiptCount).toBe(aliasShares.length);
  }
});

test.each(["manual", "mixed-broker"] as const)("receipt-only offline migrate-and-sell does not freeze incoming peer purchase (%s)", async (kind) => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const brokerPortfolioId = "broker:ibkr-main:U1";
  const portfolioId = kind === "manual" ? "main" : brokerPortfolioId;
  const manualLot = (shares: number) => ({ portfolio: portfolioId, broker: "manual", shares, avgCost: 300, currency });
  const brokerLot = () => ({
    portfolio: brokerPortfolioId, broker: "ibkr", shares: 100, avgCost: 280, currency,
    brokerInstanceId: "ibkr-main", brokerAccountId: "U1",
  });
  const basePositions = kind === "manual" ? [manualLot(10)] : [brokerLot(), manualLot(10)];
  const peerPositions = kind === "manual" ? [manualLot(10), manualLot(2)] : [brokerLot(), manualLot(10), manualLot(2)];
  const configure = kind === "mixed-broker"
    ? (config: AppState["config"]) => {
      config.brokerInstances = [{
        id: "ibkr-main", brokerType: "ibkr", label: "IBKR", connectionMode: "gateway", config: {}, enabled: true, lastSyncedAt: 200,
      }];
      config.portfolios = [
        ...config.portfolios,
        { id: brokerPortfolioId, name: "U1", currency, brokerId: "ibkr", brokerInstanceId: "ibkr-main", brokerAccountId: "U1", lastSyncedAt: 200 },
      ];
    }
    : undefined;

  const baseRow: TickerRecord = {
    metadata: hydrateTickerMetadata({ ticker: symbol, exchange, currency, portfolios: [portfolioId], positions: basePositions }),
  };
  const aliasRow: TickerRecord = {
    metadata: hydrateTickerMetadata({ ticker: alias, exchange, currency, portfolios: [portfolioId], positions: [manualLot(5)] }),
  };
  const migrated = mergeSuffixedListings([baseRow, aliasRow])!.saves[0]!;
  const localAfterOfflineSale: TickerRecord = {
    metadata: {
      ...structuredClone(migrated.metadata),
      positions: migrated.metadata.positions.filter((lot) => !(lot.broker === "manual" && lot.shares === 5)),
    },
  };
  const peerWithNewPurchase: TickerRecord = {
    metadata: hydrateTickerMetadata({ ticker: symbol, exchange, currency, portfolios: [portfolioId], positions: peerPositions }),
  };

  const dbPath = createTempDbPath(`sync-receipt-only-sale-${kind}`);
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([baseRow]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(localAfterOfflineSale);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([peerWithNewPurchase])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  const transport: SyncTransport = {
    id: `receipt-only-${kind}`,
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const first = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
  expect(first.statuses[0]!.phase).toBe("synced");
  const expectedManual = [10, 2];
  const expectedTotal = kind === "manual" ? 12 : 112;
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const summary = summarizeHoldings(rows, symbol, alias);
    expect(summary.positions.filter((lot) => lot.broker === "manual").map((lot) => lot.shares)).toEqual(expectedManual);
    expect(summary.totalShares).toBe(expectedTotal);
    expect(summary.receiptCount).toBe(1);
  }

  // Later legacy alias replay of the sold 5-share lot must not bring it back.
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([aliasRow])),
    "2026-12-17T02:00:00.000Z",
  );
  revision += 1;
  const afterReplay = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
  expect(afterReplay.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const summary = summarizeHoldings(rows, symbol, alias);
    expect(summary.positions.filter((lot) => lot.broker === "manual").map((lot) => lot.shares)).toEqual(expectedManual);
    expect(summary.totalShares).toBe(expectedTotal);
    expect(summary.receiptCount).toBe(1);
  }
});

test.each(["manual", "mixed-broker"] as const)("local purchase winning over peer keeps pulled sold-lot receipt but drops unapplied live receipt (%s)", async (kind) => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const brokerPortfolioId = "broker:ibkr-main:U1";
  const portfolioId = kind === "manual" ? "main" : brokerPortfolioId;
  const manualLot = (shares: number) => ({ portfolio: portfolioId, broker: "manual", shares, avgCost: 300, currency });
  const brokerLot = () => ({
    portfolio: brokerPortfolioId, broker: "ibkr", shares: 100, avgCost: 280, currency,
    brokerInstanceId: "ibkr-main", brokerAccountId: "U1",
  });
  const basePositions = kind === "manual" ? [manualLot(10)] : [brokerLot(), manualLot(10)];
  const localBoughtPositions = kind === "manual" ? [manualLot(10), manualLot(2)] : [brokerLot(), manualLot(10), manualLot(2)];
  const configure = kind === "mixed-broker"
    ? (config: AppState["config"]) => {
      config.brokerInstances = [{
        id: "ibkr-main", brokerType: "ibkr", label: "IBKR", connectionMode: "gateway", config: {}, enabled: true, lastSyncedAt: 200,
      }];
      config.portfolios = [
        ...config.portfolios,
        { id: brokerPortfolioId, name: "U1", currency, brokerId: "ibkr", brokerInstanceId: "ibkr-main", brokerAccountId: "U1", lastSyncedAt: 200 },
      ];
    }
    : undefined;

  const baseRow: TickerRecord = {
    metadata: hydrateTickerMetadata({ ticker: symbol, exchange, currency, portfolios: [portfolioId], positions: basePositions }),
  };
  const localWithPurchase: TickerRecord = {
    metadata: hydrateTickerMetadata({ ticker: symbol, exchange, currency, portfolios: [portfolioId], positions: localBoughtPositions }),
  };
  const aliasRow: TickerRecord = {
    metadata: hydrateTickerMetadata({ ticker: alias, exchange, currency, portfolios: [portfolioId], positions: [manualLot(5)] }),
  };
  const peerMigratedLive = mergeSuffixedListings([baseRow, aliasRow])!.saves[0]!;
  const peerMigratedAndSold: TickerRecord = {
    metadata: {
      ...structuredClone(peerMigratedLive.metadata),
      positions: peerMigratedLive.metadata.positions.filter((lot) => !(lot.broker === "manual" && lot.shares === 5)),
    },
  };

  // Case A: peer migrated and sold 5 while local bought 2 -> local lots [10, 2] win AND pulled sold receipt survives.
  {
    const dbPath = createTempDbPath(`sync-pulled-sold-receipt-${kind}`);
    const initial = new AppPersistence(dbPath);
    try {
      createSyncBaselineStore(initial.pluginState).save(
        structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([baseRow]) }),
      );
      await new TickerRepository(initial.tickers).saveTicker(localWithPurchase);
    } finally {
      initial.close();
    }

    let revision = 5;
    let cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([peerMigratedAndSold])),
      "2026-12-17T01:00:00.000Z",
    );
    const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
    const transport: SyncTransport = {
      id: `pulled-sold-${kind}`,
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal, options) => {
        expect(options?.baseRevision).toBe(revision);
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    const first = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
    expect(first.statuses[0]!.phase).toBe("synced");
    const expectedTotal = kind === "manual" ? 12 : 112;
    for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
      const summary = summarizeHoldings(rows, symbol, alias);
      expect(summary.positions.filter((lot) => lot.broker === "manual").map((lot) => lot.shares)).toEqual([10, 2]);
      expect(summary.totalShares).toBe(expectedTotal);
      expect(summary.receiptCount).toBe(1);
    }

    // Subsequent legacy alias replay must leave 12 (or 112), not 17 (or 117).
    cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([aliasRow])),
      "2026-12-17T02:00:00.000Z",
    );
    revision += 1;
    const afterReplay = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
    expect(afterReplay.statuses[0]!.phase).toBe("synced");
    for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
      const summary = summarizeHoldings(rows, symbol, alias);
      expect(summary.positions.filter((lot) => lot.broker === "manual").map((lot) => lot.shares)).toEqual([10, 2]);
      expect(summary.totalShares).toBe(expectedTotal);
      expect(summary.receiptCount).toBe(1);
    }
  }

  // Case B: peer migrated and kept 5 (unapplied live purchase) while local bought 2 -> receipt must NOT be retained.
  {
    const dbPath = createTempDbPath(`sync-pulled-live-receipt-${kind}`);
    const initial = new AppPersistence(dbPath);
    try {
      createSyncBaselineStore(initial.pluginState).save(
        structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([baseRow]) }),
      );
      await new TickerRepository(initial.tickers).saveTicker(localWithPurchase);
    } finally {
      initial.close();
    }

    let revision = 5;
    let cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([peerMigratedLive])),
      "2026-12-17T01:00:00.000Z",
    );
    const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
    const transport: SyncTransport = {
      id: `pulled-live-${kind}`,
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal, options) => {
        expect(options?.baseRevision).toBe(revision);
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    const first = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
    expect(first.statuses[0]!.phase).toBe("synced");
    const expectedAfterFirst = kind === "manual" ? 12 : 112;
    for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
      const summary = summarizeHoldings(rows, symbol, alias);
      expect(summary.positions.filter((lot) => lot.broker === "manual").map((lot) => lot.shares)).toEqual([10, 2]);
      expect(summary.totalShares).toBe(expectedAfterFirst);
      expect(summary.receiptCount).toBe(0);
    }

    // Because the unapplied live purchase's receipt was not kept, an alias row carrying that 5-share lot merges cleanly.
    cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([aliasRow])),
      "2026-12-17T02:00:00.000Z",
    );
    revision += 1;
    const afterAlias = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
    expect(afterAlias.statuses[0]!.phase).toBe("synced");
    const expectedAfterAlias = kind === "manual" ? 17 : 117;
    for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
      const summary = summarizeHoldings(rows, symbol, alias);
      expect(summary.positions.filter((lot) => lot.broker === "manual").map((lot) => lot.shares)).toEqual([10, 2, 5]);
      expect(summary.totalShares).toBe(expectedAfterAlias);
      expect(summary.receiptCount).toBe(1);
    }
  }
});

test("offline sale of a migrated lot survives a legacy pull even without a saved baseline", async () => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const destination = suffixedManualHolding(symbol, exchange, currency, 10);
  const legacyAlias = suffixedManualHolding(alias, exchange, currency, 5);
  const dbPath = createTempDbPath("sync-nobase-offline-sale");

  let revision = 4;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([destination, legacyAlias])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  let rejectFirst = true;
  const transport: SyncTransport = {
    id: "nobase-offline-sale",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      if (rejectFirst) {
        rejectFirst = false;
        throw new Error("rejected before accepting first upload");
      }
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const first = await runCollectionSyncSession(dbPath, currency, transport);
  expect(first.statuses[0]!.phase).toBe("error");
  expect(first.baselineSaved).toBe(false);
  expect(summarizeHoldings(await readDiskTickers(dbPath), symbol, alias)).toMatchObject({ totalShares: 15, receiptCount: 1 });

  // Sell the migrated 5-share lot offline while no baseline has been saved yet.
  const editDb = new AppPersistence(dbPath);
  try {
    const repo = new TickerRepository(editDb.tickers);
    const saved = (await repo.loadAllTickers()).find((row) => row.metadata.ticker === symbol)!;
    await repo.saveTicker({
      metadata: { ...saved.metadata, positions: saved.metadata.positions.filter((lot) => lot.shares !== 5) },
    });
  } finally {
    editDb.close();
  }

  // Restart and pull the original legacy [10] + alias [5] snapshot without receipts.
  const second = await runCollectionSyncSession(dbPath, currency, transport);
  expect(second.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const summary = summarizeHoldings(rows, symbol, alias);
    expect(summary.positions.map((lot) => lot.shares)).toEqual([10]);
    expect(summary.totalShares).toBe(10);
    expect(summary.receiptCount).toBe(1);
  }
});

test("legacy peer edit on the listing without an alias retains the migration receipt across subsequent alias replays", async () => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const destination = suffixedManualHolding(symbol, exchange, currency, 10);
  const legacyAlias = suffixedManualHolding(alias, exchange, currency, 5);
  const consolidated = mergeSuffixedListings([destination, legacyAlias])!.saves[0]!;
  const legacyEditedListing: TickerRecord = {
    metadata: hydrateTickerMetadata({
      ticker: symbol,
      exchange,
      currency,
      portfolios: ["main"],
      positions: [
        { portfolio: "main", broker: "manual", shares: 10, avgCost: 300, currency },
        { portfolio: "main", broker: "manual", shares: 3, avgCost: 300, currency },
      ],
    }),
  };

  const dbPath = createTempDbPath("sync-legacy-listing-edit");
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([consolidated]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(consolidated);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([legacyEditedListing])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  const transport: SyncTransport = {
    id: "legacy-listing-edit",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  // Legacy peer edited 5 -> 3 on the listing without receipts or an alias row.
  const afterEdit = await runCollectionSyncSession(dbPath, currency, transport);
  expect(afterEdit.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const summary = summarizeHoldings(rows, symbol, alias);
    expect(summary.positions.map((lot) => lot.shares)).toEqual([10, 3]);
    expect(summary.totalShares).toBe(13);
    expect(summary.receiptCount).toBe(1);
  }

  // Subsequent legacy replay carrying only the 5-share alias row must stay at 13.
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([legacyAlias])),
    "2026-12-17T02:00:00.000Z",
  );
  revision += 1;
  const afterAliasOnlyReplay = await runCollectionSyncSession(dbPath, currency, transport);
  expect(afterAliasOnlyReplay.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const summary = summarizeHoldings(rows, symbol, alias);
    expect(summary.positions.map((lot) => lot.shares)).toEqual([10, 3]);
    expect(summary.totalShares).toBe(13);
    expect(summary.receiptCount).toBe(1);
  }

  // Even a legacy replay carrying both the edited [10, 3] listing without receipts and the 5-share alias must stay at 13.
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([legacyEditedListing, legacyAlias])),
    "2026-12-17T03:00:00.000Z",
  );
  revision += 1;
  const afterCombinedReplay = await runCollectionSyncSession(dbPath, currency, transport);
  expect(afterCombinedReplay.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const summary = summarizeHoldings(rows, symbol, alias);
    expect(summary.positions.map((lot) => lot.shares)).toEqual([10, 3]);
    expect(summary.totalShares).toBe(13);
    expect(summary.receiptCount).toBe(1);
  }
});

test("reconciles supplied and covered copies per alias so one alias receipt cannot suppress another alias's live lot", async () => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const destination = suffixedManualHolding(symbol, exchange, currency, 10);
  const rowA = suffixedManualHolding(aliasA, exchange, currency, 5);
  const rowB = suffixedManualHolding(aliasB, exchange, currency, 5);
  const consolidatedBoth = mergeSuffixedListings([destination, rowA, rowB])!.saves.find((row) => row.metadata.ticker === symbol)!;
  const consolidatedOnlyA = mergeSuffixedListings([destination, rowA])!.saves.find((row) => row.metadata.ticker === symbol)!;
  expect(consolidatedBoth.metadata.positions.map((lot) => lot.shares)).toEqual([10, 5, 5]);
  expect(consolidatedBoth.metadata.mergedLots?.[aliasA]).toHaveLength(1);
  expect(consolidatedBoth.metadata.mergedLots?.[aliasB]).toHaveLength(1);

  // Pull canonical [10, 5] with only A's receipt plus B's live [5] row -> A's receipt must not suppress B (20 shares, not 15).
  {
    const dbPath = createTempDbPath("sync-per-alias-distinct-supply");
    const initial = new AppPersistence(dbPath);
    try {
      createSyncBaselineStore(initial.pluginState).save(
        structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([consolidatedBoth]) }),
      );
      await new TickerRepository(initial.tickers).saveTicker(consolidatedBoth);
    } finally {
      initial.close();
    }

    let revision = 5;
    let cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([consolidatedOnlyA, rowB])),
      "2026-12-17T01:00:00.000Z",
    );
    const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
    const transport: SyncTransport = {
      id: "per-alias-supply",
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal, options) => {
        expect(options?.baseRevision).toBe(revision);
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    const result = await runCollectionSyncSession(dbPath, currency, transport);
    expect(result.statuses[0]!.phase).toBe("synced");
    const diskRows = await readDiskTickers(dbPath);
    expect(diskRows.find((row) => row.ticker === aliasB)?.positions).toEqual([]);
    for (const rows of [diskRows, cloudTickers()]) {
      const listing = rows.find((row) => row.ticker === symbol)!;
      expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5, 5]);
      expect(listing.mergedLots?.[aliasA]).toHaveLength(1);
      expect(listing.mergedLots?.[aliasB]).toHaveLength(1);
      expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(20);
    }
  }

  // Companion check: when canonical already holds [10, 5, 5] with only A's receipt alongside stale B [5], B's receipt stays covered (20, not 25).
  {
    const dbPath = createTempDbPath("sync-per-alias-covered-supply");
    const initial = new AppPersistence(dbPath);
    try {
      createSyncBaselineStore(initial.pluginState).save(
        structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([consolidatedBoth]) }),
      );
      await new TickerRepository(initial.tickers).saveTicker(consolidatedBoth);
    } finally {
      initial.close();
    }

    const canonicalFullOnlyAReceipt: TickerRecord = {
      metadata: {
        ...structuredClone(consolidatedBoth.metadata),
        mergedLots: { [aliasA]: [...consolidatedBoth.metadata.mergedLots![aliasA]!] },
      },
    };
    let revision = 5;
    let cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([canonicalFullOnlyAReceipt, rowB])),
      "2026-12-17T01:00:00.000Z",
    );
    const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
    const transport: SyncTransport = {
      id: "per-alias-covered",
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal, options) => {
        expect(options?.baseRevision).toBe(revision);
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    const result = await runCollectionSyncSession(dbPath, currency, transport);
    expect(result.statuses[0]!.phase).toBe("synced");
    for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
      const listing = rows.find((row) => row.ticker === symbol)!;
      expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5, 5]);
      expect(listing.mergedLots?.[aliasA]).toHaveLength(1);
      expect(listing.mergedLots?.[aliasB]).toHaveLength(1);
      expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(20);
    }
  }
});

test("first pull carrying both a legacy 5->3 listing edit and stale alias keeps 13 while preserving genuine pre-migration purchases", async () => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const destination = suffixedManualHolding(symbol, exchange, currency, 10);
  const legacyAlias = suffixedManualHolding(alias, exchange, currency, 5);
  const consolidated = mergeSuffixedListings([destination, legacyAlias])!.saves[0]!;

  const runCase = async (
    tag: string,
    pulledRows: TickerRecord[],
    expectedShares: number[],
    expectedReceipts: number,
  ) => {
    const dbPath = createTempDbPath(`sync-first-pull-edit-${tag}`);
    const initial = new AppPersistence(dbPath);
    try {
      createSyncBaselineStore(initial.pluginState).save(
        structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([consolidated]) }),
      );
      await new TickerRepository(initial.tickers).saveTicker(consolidated);
    } finally {
      initial.close();
    }

    let revision = 5;
    let cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload(pulledRows)),
      "2026-12-17T01:00:00.000Z",
    );
    const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
    const transport: SyncTransport = {
      id: `first-pull-${tag}`,
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal, options) => {
        expect(options?.baseRevision).toBe(revision);
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    const result = await runCollectionSyncSession(dbPath, currency, transport);
    expect(result.statuses[0]!.phase).toBe("synced");
    const diskRows = await readDiskTickers(dbPath);
    expect(diskRows.find((row) => row.ticker === alias)?.positions).toEqual([]);
    for (const rows of [diskRows, cloudTickers()]) {
      const summary = summarizeHoldings(rows, symbol, alias);
      expect(summary.positions.map((lot) => lot.shares)).toEqual(expectedShares);
      expect(summary.totalShares).toBe(expectedShares.reduce((sum, shares) => sum + shares, 0));
      expect(summary.receiptCount).toBe(expectedReceipts);
    }
  };

  // Legacy peer edited the migrated 5-share lot to 3 (same purchase terms) and still carries stale alias [5] on the first pull -> 13, not 18.
  const editedListing: TickerRecord = {
    metadata: hydrateTickerMetadata({
      ticker: symbol,
      exchange,
      currency,
      portfolios: ["main"],
      positions: [
        { portfolio: "main", broker: "manual", shares: 10, avgCost: 300, currency },
        { portfolio: "main", broker: "manual", shares: 3, avgCost: 300, currency },
      ],
    }),
  };
  await runCase("5-to-3-with-stale-alias", [editedListing, legacyAlias], [10, 3], 1);

  // Genuine pre-migration alias purchase alongside canonical [10] -> [10, 5, 7] (22) with both alias receipts.
  const aliasWithNewPurchase: TickerRecord = {
    metadata: hydrateTickerMetadata({
      ticker: alias,
      exchange,
      currency,
      portfolios: ["main"],
      positions: [
        { portfolio: "main", broker: "manual", shares: 5, avgCost: 300, currency },
        { portfolio: "main", broker: "manual", shares: 7, avgCost: 320, currency },
      ],
    }),
  };
  await runCase("pre-migration-alias-purchase", [destination, aliasWithNewPurchase], [10, 5, 7], 2);

  // Genuine new canonical purchase at a different cost alongside pre-migration alias [5] -> [10, 7, 5] (22), alias lot not suppressed.
  const canonicalWithNewPurchase: TickerRecord = {
    metadata: hydrateTickerMetadata({
      ticker: symbol,
      exchange,
      currency,
      portfolios: ["main"],
      positions: [
        { portfolio: "main", broker: "manual", shares: 10, avgCost: 300, currency },
        { portfolio: "main", broker: "manual", shares: 7, avgCost: 450, currency },
      ],
    }),
  };
  await runCase("pre-migration-canonical-purchase", [canonicalWithNewPurchase, legacyAlias], [10, 7, 5], 1);
});

test("explicit pulled receipt from another alias is not treated as an edit of a missing migrated lot", async () => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const destination = suffixedManualHolding(symbol, exchange, currency, 10);
  const rowA = suffixedManualHolding(aliasA, exchange, currency, 5);
  const rowB = suffixedManualHolding(aliasB, exchange, currency, 7);
  const localConsolidatedA = mergeSuffixedListings([destination, rowA])!.saves.find((row) => row.metadata.ticker === symbol)!;
  const peerConsolidatedB = mergeSuffixedListings([destination, rowB])!.saves.find((row) => row.metadata.ticker === symbol)!;

  const dbPath = createTempDbPath("sync-explicit-receipt-not-edit");
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([localConsolidatedA]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(localConsolidatedA);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([peerConsolidatedB, rowA])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  const transport: SyncTransport = {
    id: "explicit-receipt-not-edit",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const result = await runCollectionSyncSession(dbPath, currency, transport);
  expect(result.statuses[0]!.phase).toBe("synced");
  const diskRows = await readDiskTickers(dbPath);
  expect(diskRows.find((row) => row.ticker === aliasA)?.positions).toEqual([]);
  for (const rows of [diskRows, cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => [lot.shares, lot.avgCost])).toEqual([[10, 300], [7, 300], [5, 300]]);
    expect(listing.mergedLots?.[aliasA]).toHaveLength(1);
    expect(listing.mergedLots?.[aliasB]).toHaveLength(1);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(22);
  }
});

test.each([
  { label: "3@300 then 5@400", pulledOrder: [[3, 300], [5, 400]] as const },
  { label: "5@400 then 3@300", pulledOrder: [[5, 400], [3, 300]] as const },
])("matches multiple legacy edited lots one-to-one independently of row order ($label)", async ({ pulledOrder }) => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const makeLot = (shares: number, avgCost: number) => ({
    portfolio: "main", broker: "manual", shares, avgCost, currency,
  });
  const aliasRow: TickerRecord = {
    metadata: hydrateTickerMetadata({
      ticker: alias,
      exchange,
      currency,
      portfolios: ["main"],
      positions: [makeLot(5, 300), makeLot(7, 300)],
    }),
  };
  const consolidated = mergeSuffixedListings([aliasRow])!.saves.find((row) => row.metadata.ticker === symbol)!;
  expect(consolidated.metadata.mergedLots?.[alias]).toHaveLength(2);

  const pulledListing: TickerRecord = {
    metadata: hydrateTickerMetadata({
      ticker: symbol,
      exchange,
      currency,
      portfolios: ["main"],
      positions: pulledOrder.map(([shares, avgCost]) => makeLot(shares, avgCost)),
    }),
  };

  const dbPath = createTempDbPath(`sync-bipartite-edit-${pulledOrder[0][0]}`);
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([consolidated]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(consolidated);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([pulledListing, aliasRow])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  const transport: SyncTransport = {
    id: `bipartite-edit-${pulledOrder[0][0]}`,
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const result = await runCollectionSyncSession(dbPath, currency, transport);
  expect(result.statuses[0]!.phase).toBe("synced");
  const diskRows = await readDiskTickers(dbPath);
  expect(diskRows.find((row) => row.ticker === alias)?.positions).toEqual([]);
  const expectedPairs = pulledOrder.map(([shares, avgCost]) => [shares, avgCost]);
  for (const rows of [diskRows, cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => [lot.shares, lot.avgCost])).toEqual(expectedPairs);
    expect(listing.mergedLots?.[alias]).toHaveLength(2);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(8);
  }
});

test.each([
  {
    label: "new B receipt explains one of two canonical 5s, other supports A (20, not 25)",
    baseAShares: [5],
    pulledCanonicalShares: [10, 5, 5],
    pulledAReceiptCount: 0,
    pulledBReceiptCount: 1,
    pulledAShares: [5],
    expectedShares: [10, 5, 5],
    expectedAReceipts: 1,
    expectedBReceipts: 1,
  },
  {
    label: "new B receipt explains sole canonical 5, so live A is added (20, not 15)",
    baseAShares: [5],
    pulledCanonicalShares: [10, 5],
    pulledAReceiptCount: 0,
    pulledBReceiptCount: 1,
    pulledAShares: [5],
    expectedShares: [10, 5, 5],
    expectedAReceipts: 1,
    expectedBReceipts: 1,
  },
  {
    label: "same-alias overlap with repeated identical lots: A:1+B:1 leaves third 5 supporting second A receipt (25, not 30)",
    baseAShares: [5, 5],
    pulledCanonicalShares: [10, 5, 5, 5],
    pulledAReceiptCount: 1,
    pulledBReceiptCount: 1,
    pulledAShares: [5, 5],
    expectedShares: [10, 5, 5, 5],
    expectedAReceipts: 2,
    expectedBReceipts: 1,
  },
  {
    label: "same-alias overlap with repeated identical lots: A:1+B:1 explains both canonical 5s, second A lot merges (25, not 20)",
    baseAShares: [5, 5],
    pulledCanonicalShares: [10, 5, 5],
    pulledAReceiptCount: 1,
    pulledBReceiptCount: 1,
    pulledAShares: [5, 5],
    expectedShares: [10, 5, 5, 5],
    expectedAReceipts: 2,
    expectedBReceipts: 1,
  },
])("reserves explicit pulled receipts before capping remaining source coverage ($label)", async ({
  baseAShares,
  pulledCanonicalShares,
  pulledAReceiptCount,
  pulledBReceiptCount,
  pulledAShares,
  expectedShares,
  expectedAReceipts,
  expectedBReceipts,
}) => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLots = (sharesList: number[]) => sharesList.map((shares) => ({
    portfolio: "main", broker: "manual", shares, avgCost: 300, currency,
  }));
  const rowWith = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({ ticker, exchange, currency, portfolios: ["main"], positions: makeLots(sharesList) }),
  });

  const localConsolidated = mergeSuffixedListings([rowWith(symbol, [10]), rowWith(aliasA, baseAShares)])!
    .saves.find((row) => row.metadata.ticker === symbol)!;
  const receiptFive = localConsolidated.metadata.mergedLots![aliasA]![0]!;
  const pulledMergedLots: Record<string, string[]> = {};
  if (pulledAReceiptCount > 0) pulledMergedLots[aliasA] = Array.from({ length: pulledAReceiptCount }, () => receiptFive);
  if (pulledBReceiptCount > 0) pulledMergedLots[aliasB] = Array.from({ length: pulledBReceiptCount }, () => receiptFive);

  const pulledCanonical: TickerRecord = {
    metadata: hydrateTickerMetadata({
      ticker: symbol,
      exchange,
      currency,
      portfolios: ["main"],
      positions: makeLots(pulledCanonicalShares),
      mergedLots: pulledMergedLots,
    }),
  };
  const pulledAliasA = rowWith(aliasA, pulledAShares);

  const dbPath = createTempDbPath(`sync-reserve-explicit-${baseAShares.length}-${pulledCanonicalShares.length}-${pulledAReceiptCount}`);
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([localConsolidated]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(localConsolidated);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([pulledCanonical, pulledAliasA])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  const transport: SyncTransport = {
    id: `reserve-explicit-${baseAShares.length}-${pulledCanonicalShares.length}`,
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const result = await runCollectionSyncSession(dbPath, currency, transport);
  expect(result.statuses[0]!.phase).toBe("synced");
  const diskRows = await readDiskTickers(dbPath);
  expect(diskRows.find((row) => row.ticker === aliasA)?.positions).toEqual([]);
  expect(cloudTickers().find((row) => row.ticker === aliasA)).toBeUndefined();
  const expectedTotal = expectedShares.reduce((sum, shares) => sum + shares, 0);
  for (const rows of [diskRows, cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual(expectedShares);
    expect(Object.keys(listing.mergedLots ?? {}).sort()).toEqual([aliasA, aliasB].sort());
    expect(listing.mergedLots?.[aliasA]).toHaveLength(expectedAReceipts);
    expect(listing.mergedLots?.[aliasB]).toHaveLength(expectedBReceipts);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(expectedTotal);
  }
});

test.each([
  {
    label: "subsequent pre-migration full stale replay ([10] + A:[5,5]) revives no shares",
    replayCanonicalShares: [10],
    replayAliasShares: [5, 5],
  },
  {
    label: "subsequent canonical-plus-full-stale replay ([10,5] + A:[5,5]) revives no shares",
    replayCanonicalShares: [10, 5],
    replayAliasShares: [5, 5],
  },
  {
    label: "subsequent repeat of partial-sale snapshot ([10] + A:[5]) stays idempotent at 15",
    replayCanonicalShares: [10],
    replayAliasShares: [5],
  },
])("keeps surviving lot and full historical receipt multiplicity on repeated same-alias partial sale ($label)", async ({
  replayCanonicalShares,
  replayAliasShares,
}) => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const makeLots = (sharesList: number[]) => sharesList.map((shares) => ({
    portfolio: "main", broker: "manual", shares, avgCost: 300, currency,
  }));
  const rowWith = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({ ticker, exchange, currency, portfolios: ["main"], positions: makeLots(sharesList) }),
  });

  // Baseline/local: canonical [10, 5, 5] with two identical 5-share lots migrated from alias A (A: 2).
  const initialConsolidated = mergeSuffixedListings([rowWith(symbol, [10]), rowWith(alias, [5, 5])])!
    .saves.find((row) => row.metadata.ticker === symbol)!;
  expect(initialConsolidated.metadata.mergedLots?.[alias]).toHaveLength(2);

  const dbPath = createTempDbPath(`sync-partial-sale-${replayCanonicalShares.length}-${replayAliasShares.length}`);
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([initialConsolidated]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(initialConsolidated);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10]), rowWith(alias, [5])])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  const transport: SyncTransport = {
    id: `partial-sale-${replayCanonicalShares.length}-${replayAliasShares.length}`,
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  // Pull 1: legacy snapshot canonical [10] without receipts + A:[5] (one surviving lot).
  const first = await runCollectionSyncSession(dbPath, currency, transport);
  expect(first.statuses[0]!.phase).toBe("synced");
  const afterPartialDisk = await readDiskTickers(dbPath);
  expect(afterPartialDisk.find((row) => row.ticker === alias)?.positions).toEqual([]);
  expect(cloudTickers().find((row) => row.ticker === alias)).toBeUndefined();
  for (const rows of [afterPartialDisk, cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5]);
    expect(listing.mergedLots?.[alias]).toHaveLength(2);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(15);
  }

  // Pull 2: subsequent stale replay must not revive the sold 5-share lot or drop the second receipt.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, replayCanonicalShares), rowWith(alias, replayAliasShares)])),
    "2026-12-17T02:00:00.000Z",
  );
  const second = await runCollectionSyncSession(dbPath, currency, transport);
  expect(second.statuses[0]!.phase).toBe("synced");
  const afterReplayDisk = await readDiskTickers(dbPath);
  expect(afterReplayDisk.find((row) => row.ticker === alias)?.positions).toEqual([]);
  expect(cloudTickers().find((row) => row.ticker === alias)).toBeUndefined();
  for (const rows of [afterReplayDisk, cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5]);
    expect(listing.mergedLots?.[alias]).toHaveLength(2);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(15);
  }
});

test("repeated same-alias full sale and unlink keeps both receipts across partial and full stale replays", async () => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const makeLots = (sharesList: number[]) => sharesList.map((shares) => ({
    portfolio: "main", broker: "manual", shares, avgCost: 300, currency,
  }));
  const aliasRow = (sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker: alias, exchange, currency, portfolios: ["main"], watchlists: ["watchlist"], positions: makeLots(sharesList),
    }),
  });
  const unlinkedCanonical = (mergedLots?: Record<string, string[]>): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker: symbol, exchange, currency, portfolios: [], watchlists: ["watchlist"], positions: [],
      ...(mergedLots ? { mergedLots } : {}),
    }),
  });

  const migrated = mergeSuffixedListings([aliasRow([5, 5])])!
    .saves.find((row) => row.metadata.ticker === symbol)!;
  const soldAndUnlinked = unlinkedCanonical(migrated.metadata.mergedLots);
  expect(soldAndUnlinked.metadata.mergedLots?.[alias]).toHaveLength(2);

  const dbPath = createTempDbPath("sync-repeated-full-sale-unlink");
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([soldAndUnlinked]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(soldAndUnlinked);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([unlinkedCanonical(), aliasRow([5])])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  const transport: SyncTransport = {
    id: "repeated-full-sale-unlink",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  for (const staleAliasShares of [[5], [5, 5]]) {
    revision += 1;
    cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload([unlinkedCanonical(), aliasRow(staleAliasShares)])),
      `2026-12-17T0${staleAliasShares.length}:00:00.000Z`,
    );
    const result = await runCollectionSyncSession(dbPath, currency, transport);
    expect(result.statuses[0]!.phase).toBe("synced");
    const diskRows = await readDiskTickers(dbPath);
    expect(diskRows.find((row) => row.ticker === alias)?.positions).toEqual([]);
    expect(cloudTickers().find((row) => row.ticker === alias)).toBeUndefined();
    for (const rows of [diskRows, cloudTickers()]) {
      const listing = rows.find((row) => row.ticker === symbol)!;
      expect(listing.portfolios).toEqual([]);
      expect(listing.positions).toEqual([]);
      expect(listing.watchlists).toEqual(["watchlist"]);
      expect(listing.mergedLots?.[alias]).toHaveLength(2);
    }
  }
});

test.each([
  {
    label: "second pull has legacy canonical [10] + A:[5] (one survivor)",
    partialCanonicalShares: [10],
    partialAliasShares: [5] as number[] | null,
  },
  {
    label: "second pull has legacy canonical [10,5] without receipts and no alias",
    partialCanonicalShares: [10, 5],
    partialAliasShares: null as number[] | null,
  },
])("keeps absent-copy receipt floor without a baseline after rejected first push and restart ($label)", async ({
  partialCanonicalShares,
  partialAliasShares,
}) => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const makeLots = (sharesList: number[]) => sharesList.map((shares) => ({
    portfolio: "main", broker: "manual", shares, avgCost: 300, currency,
  }));
  const rowWith = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({ ticker, exchange, currency, portfolios: ["main"], positions: makeLots(sharesList) }),
  });

  const dbPath = createTempDbPath(`sync-nobase-partial-${partialCanonicalShares.length}-${partialAliasShares ? "alias" : "noalias"}`);
  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10]), rowWith(alias, [5, 5])])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  let rejectFirst = true;
  const transport: SyncTransport = {
    id: `nobase-partial-${partialCanonicalShares.length}-${partialAliasShares ? "alias" : "noalias"}`,
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      if (rejectFirst) {
        rejectFirst = false;
        throw new Error("rejected before accepting first upload");
      }
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  // Session 1: fresh profile pulls [10] + A:[5,5], consolidates to [10,5,5] with A:2, push is rejected (no baseline saved).
  const firstRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(firstRun.statuses[0]!.phase).toBe("error");
  expect(firstRun.baselineSaved).toBe(false);
  const afterRejectedDisk = await readDiskTickers(dbPath);
  expect(afterRejectedDisk.find((row) => row.ticker === alias)?.positions).toEqual([]);
  const afterRejectedListing = afterRejectedDisk.find((row) => row.ticker === symbol)!;
  expect(afterRejectedListing.positions.map((lot) => lot.shares)).toEqual([10, 5, 5]);
  expect(afterRejectedListing.mergedLots?.[alias]).toHaveLength(2);

  // Session 2: reopen SQLite with no baseline; accept a legacy partial-sale snapshot.
  revision += 1;
  const partialRows = partialAliasShares
    ? [rowWith(symbol, partialCanonicalShares), rowWith(alias, partialAliasShares)]
    : [rowWith(symbol, partialCanonicalShares)];
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload(partialRows)),
    "2026-12-17T02:00:00.000Z",
  );
  const secondRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(secondRun.statuses[0]!.phase).toBe("synced");
  expect(secondRun.baselineSaved).toBe(true);
  const afterPartialDisk = await readDiskTickers(dbPath);
  expect(afterPartialDisk.find((row) => row.ticker === alias)?.positions ?? []).toEqual([]);
  expect(cloudTickers().find((row) => row.ticker === alias)).toBeUndefined();
  for (const rows of [afterPartialDisk, cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5]);
    expect(listing.mergedLots?.[alias]).toHaveLength(2);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(15);
  }

  // Session 3: subsequent full stale A:[5,5] replay must not revive the sold 5-share lot.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10]), rowWith(alias, [5, 5])])),
    "2026-12-17T03:00:00.000Z",
  );
  const thirdRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(thirdRun.statuses[0]!.phase).toBe("synced");
  const afterReplayDisk = await readDiskTickers(dbPath);
  expect(afterReplayDisk.find((row) => row.ticker === alias)?.positions).toEqual([]);
  expect(cloudTickers().find((row) => row.ticker === alias)).toBeUndefined();
  for (const rows of [afterReplayDisk, cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5]);
    expect(listing.mergedLots?.[alias]).toHaveLength(2);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(15);
  }
});

test("identical native and migrated lots stay idempotent across rejected push, restart, unchanged retry, and stale replay", async () => {
  const { symbol, alias, exchange, currency } = SUFFIXED_PAIRS[0];
  const makeLots = (count: number) => Array.from({ length: count }, () => ({
    portfolio: "main", broker: "manual", shares: 5, avgCost: 300, currency,
  }));
  const rowWith = (ticker: string, count: number, extra: Partial<TickerMetadata> = {}): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker, exchange, currency, portfolios: ["main"], positions: makeLots(count), ...extra,
    }),
  });

  // Seed SQLite by consolidating canonical [5] and A:[5,5] (all three lots identical), with no baseline.
  const seededConsolidated = mergeSuffixedListings([rowWith(symbol, 1), rowWith(alias, 2)])!
    .saves.find((row) => row.metadata.ticker === symbol)!;
  expect(seededConsolidated.metadata.positions.map((lot) => lot.shares)).toEqual([5, 5, 5]);
  expect(seededConsolidated.metadata.mergedLots?.[alias]).toHaveLength(2);

  const dbPath = createTempDbPath("sync-identical-native-retry-idempotent");
  const initial = new AppPersistence(dbPath);
  try {
    await new TickerRepository(initial.tickers).saveTicker(seededConsolidated);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, 1), rowWith(alias, 1)])),
    "2026-12-17T01:00:00.000Z",
  );
  const cloudTickers = () => (cloud.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }).tickers;
  let rejectFirst = true;
  const transport: SyncTransport = {
    id: "identical-native-retry-idempotent",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      if (rejectFirst) {
        rejectFirst = false;
        throw new Error("rejected before accepting first upload");
      }
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  // Session 1: pull receiptless canonical [5] + A:[5]; first push is rejected (no baseline saved).
  const firstRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(firstRun.statuses[0]!.phase).toBe("error");
  expect(firstRun.baselineSaved).toBe(false);
  const afterRejectedDisk = await readDiskTickers(dbPath);
  expect(afterRejectedDisk.find((row) => row.ticker === alias)?.positions).toEqual([]);
  const afterRejectedListing = afterRejectedDisk.find((row) => row.ticker === symbol)!;
  expect(afterRejectedListing.positions.map((lot) => lot.shares)).toEqual([5, 5]);
  expect(afterRejectedListing.mergedLots?.[alias]).toHaveLength(2);

  // Session 2: reopen SQLite with no baseline and retry against the exact unchanged revision/snapshot.
  const retryRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(retryRun.statuses[0]!.phase).toBe("synced");
  expect(retryRun.baselineSaved).toBe(true);
  const afterRetryDisk = await readDiskTickers(dbPath);
  expect(afterRetryDisk.find((row) => row.ticker === alias)?.positions).toEqual([]);
  expect(cloudTickers().find((row) => row.ticker === alias)).toBeUndefined();
  for (const rows of [afterRetryDisk, cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([5, 5]);
    expect(listing.mergedLots?.[alias]).toHaveLength(2);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(10);
  }

  // Session 3: local tag edit survives a new-revision legacy pull of [5] + A:[5] without dropping to 5.
  const taggedPersistence = new AppPersistence(dbPath);
  try {
    const repo = new TickerRepository(taggedPersistence.tickers);
    const saved = (await repo.loadAllTickers()).find((row) => row.metadata.ticker === symbol)!;
    await repo.saveTicker({ metadata: { ...saved.metadata, tags: ["keep-me"] } });
  } finally {
    taggedPersistence.close();
  }
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, 1), rowWith(alias, 1)])),
    "2026-12-17T02:00:00.000Z",
  );
  const tagRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(tagRun.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([5, 5]);
    expect(listing.mergedLots?.[alias]).toHaveLength(2);
    expect(listing.tags).toEqual(["keep-me"]);
  }

  // Session 4: subsequent full stale A:[5,5] replay revives no shares (stays 10 shares, A:2).
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, 1), rowWith(alias, 2)])),
    "2026-12-17T03:00:00.000Z",
  );
  const replayRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(replayRun.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([5, 5]);
    expect(listing.mergedLots?.[alias]).toHaveLength(2);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(10);
  }

  // Session 5: legitimate remote sale of the remaining migrated 5 (canonical [5], no alias) drops to 5 with A:2.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, 1)])),
    "2026-12-17T04:00:00.000Z",
  );
  const remoteSaleRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(remoteSaleRun.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([5]);
    expect(listing.mergedLots?.[alias]).toHaveLength(2);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(5);
  }

  // Session 6: stale A:[5,5] replay after the remote sale still revives neither migrated lot (stays 5 shares, A:2).
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, 1), rowWith(alias, 2)])),
    "2026-12-17T05:00:00.000Z",
  );
  const postSaleReplayRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(postSaleReplayRun.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), cloudTickers()]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([5]);
    expect(listing.mergedLots?.[alias]).toHaveLength(2);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(5);
  }
});

test.each([
  {
    label: "two aliases (A:1, B:2) with identical native [5] -> 15 shares",
    nativeShares: [5],
    seedACount: 1,
    seedBCount: 2,
    pullACount: 1,
    pullBCount: 1,
    expectedShares: [5, 5, 5],
  },
  {
    label: "two aliases reversed (A:2, B:1) with identical native [5] -> 15 shares",
    nativeShares: [5],
    seedACount: 2,
    seedBCount: 1,
    pullACount: 1,
    pullBCount: 1,
    expectedShares: [5, 5, 5],
  },
  {
    label: "two aliases (A:1, B:2) with distinct native [10] -> 20 shares",
    nativeShares: [10],
    seedACount: 1,
    seedBCount: 2,
    pullACount: 1,
    pullBCount: 1,
    expectedShares: [10, 5, 5],
  },
  {
    label: "two aliases reversed (A:2, B:1) with distinct native [10] -> 20 shares",
    nativeShares: [10],
    seedACount: 2,
    seedBCount: 1,
    pullACount: 1,
    pullBCount: 1,
    expectedShares: [10, 5, 5],
  },
  {
    label: "one alias (A:2) with identical native [5] -> 10 shares",
    nativeShares: [5],
    seedACount: 2,
    seedBCount: 0,
    pullACount: 1,
    pullBCount: 0,
    expectedShares: [5, 5],
  },
  {
    label: "one alias (A:2) with distinct native [10] -> 15 shares",
    nativeShares: [10],
    seedACount: 2,
    seedBCount: 0,
    pullACount: 1,
    pullBCount: 0,
    expectedShares: [10, 5],
  },
])("unchanged-revision retry after rejected push stays idempotent across aliases and native lots ($label)", async ({
  nativeShares,
  seedACount,
  seedBCount,
  pullACount,
  pullBCount,
  expectedShares,
}) => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLots = (sharesList: number[]) => sharesList.map((shares) => ({
    portfolio: "main", broker: "manual", shares, avgCost: 300, currency,
  }));
  const rowWith = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker, exchange, currency, portfolios: ["main"], positions: makeLots(sharesList),
    }),
  });
  const fives = (count: number) => Array.from({ length: count }, () => 5);
  const seedRows = [
    rowWith(symbol, nativeShares),
    ...(seedACount > 0 ? [rowWith(aliasA, fives(seedACount))] : []),
    ...(seedBCount > 0 ? [rowWith(aliasB, fives(seedBCount))] : []),
  ];
  const seededConsolidated = mergeSuffixedListings(seedRows)!
    .saves.find((row) => row.metadata.ticker === symbol)!;

  const dbPath = createTempDbPath(`sync-unchanged-retry-${nativeShares[0]}-${seedACount}-${seedBCount}`);
  const initial = new AppPersistence(dbPath);
  try {
    await new TickerRepository(initial.tickers).saveTicker(seededConsolidated);
  } finally {
    initial.close();
  }

  let revision = 5;
  const pullRows = [
    rowWith(symbol, nativeShares),
    ...(pullACount > 0 ? [rowWith(aliasA, fives(pullACount))] : []),
    ...(pullBCount > 0 ? [rowWith(aliasB, fives(pullBCount))] : []),
  ];
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload(pullRows)),
    "2026-12-17T01:00:00.000Z",
  );
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const proposals: TickerMetadata[][] = [];
  const transport: SyncTransport = {
    id: `unchanged-retry-${nativeShares[0]}-${seedACount}-${seedBCount}`,
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      proposals.push(structuredClone(extractTickers(proposal)));
      if (proposals.length === 1) throw new Error("rejected before accepting first upload");
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const expectedTotal = expectedShares.reduce((sum, shares) => sum + shares, 0);
  const assertExact = (rows: readonly TickerMetadata[], expectAliasEmptyOnDisk: boolean) => {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual(expectedShares);
    expect(listing.mergedLots?.[aliasA] ?? []).toHaveLength(seedACount);
    expect(listing.mergedLots?.[aliasB] ?? []).toHaveLength(seedBCount);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(expectedTotal);
    if (expectAliasEmptyOnDisk) {
      if (pullACount > 0) expect(rows.find((row) => row.ticker === aliasA)?.positions).toEqual([]);
      if (pullBCount > 0) expect(rows.find((row) => row.ticker === aliasB)?.positions).toEqual([]);
    } else {
      expect(rows.find((row) => row.ticker === aliasA)).toBeUndefined();
      expect(rows.find((row) => row.ticker === aliasB)).toBeUndefined();
    }
  };

  // Session 1: first push is rejected; assert initial push proposal and reopened SQLite (no baseline).
  const firstRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(firstRun.statuses[0]!.phase).toBe("error");
  expect(firstRun.baselineSaved).toBe(false);
  expect(proposals).toHaveLength(1);
  assertExact(proposals[0]!, false);
  assertExact(await readDiskTickers(dbPath), true);

  // Session 2: reopen SQLite and accept retry against the exact unchanged snapshot at the same revision.
  const retryRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(retryRun.statuses[0]!.phase).toBe("synced");
  expect(retryRun.baselineSaved).toBe(true);
  expect(proposals).toHaveLength(2);
  assertExact(await readDiskTickers(dbPath), true);
  assertExact(extractTickers(cloud), false);

  // Session 3: subsequent full stale replay with original alias counts revives no shares.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload(seedRows)),
    "2026-12-17T02:00:00.000Z",
  );
  const replayRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(replayRun.statuses[0]!.phase).toBe("synced");
  assertExact(await readDiskTickers(dbPath), true);
  assertExact(extractTickers(cloud), false);
});

test("same-revision fixed point holds for canonical [10,5,5] + A:[5] + B:[5] from A:[5,5] + B:[5,5], and stale replays stay suppressed after sale", async () => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLots = (sharesList: number[]) => sharesList.map((shares) => ({
    portfolio: "main", broker: "manual", shares, avgCost: 300, currency,
  }));
  const rowWith = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker, exchange, currency, portfolios: ["main"], positions: makeLots(sharesList),
    }),
  });

  const seededConsolidated = mergeSuffixedListings([
    rowWith(symbol, [10]),
    rowWith(aliasA, [5, 5]),
    rowWith(aliasB, [5, 5]),
  ])!.saves.find((row) => row.metadata.ticker === symbol)!;

  const dbPath = createTempDbPath("sync-fixed-point-ab-2-2");
  const initial = new AppPersistence(dbPath);
  try {
    await new TickerRepository(initial.tickers).saveTicker(seededConsolidated);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10, 5, 5]), rowWith(aliasA, [5]), rowWith(aliasB, [5])])),
    "2026-12-17T01:00:00.000Z",
  );
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const snapshotView = (rows: readonly TickerMetadata[]) => {
    const listing = rows.find((row) => row.ticker === symbol)!;
    return {
      shares: listing.positions.map((lot) => lot.shares),
      totalShares: rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0),
      receiptsA: listing.mergedLots?.[aliasA]?.length ?? 0,
      receiptsB: listing.mergedLots?.[aliasB]?.length ?? 0,
    };
  };
  const proposals: TickerMetadata[][] = [];
  const transport: SyncTransport = {
    id: "fixed-point-ab-2-2",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      proposals.push(structuredClone(extractTickers(proposal)));
      if (proposals.length === 1) throw new Error("rejected before accepting first upload");
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  // Session 1: pull receiptless [10,5,5] + A:[5] + B:[5], reject first push (no baseline saved).
  const firstRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(firstRun.statuses[0]!.phase).toBe("error");
  expect(firstRun.baselineSaved).toBe(false);
  const firstDisk = await readDiskTickers(dbPath);
  expect(firstDisk.find((row) => row.ticker === aliasA)?.positions).toEqual([]);
  expect(firstDisk.find((row) => row.ticker === aliasB)?.positions).toEqual([]);

  // Session 2: reopen SQLite and retry the exact unchanged revision; fixed point on positions and receipts.
  const retryRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(retryRun.statuses[0]!.phase).toBe("synced");
  expect(retryRun.baselineSaved).toBe(true);
  const retryDisk = await readDiskTickers(dbPath);
  expect(retryDisk.find((row) => row.ticker === aliasA)?.positions).toEqual([]);
  expect(retryDisk.find((row) => row.ticker === aliasB)?.positions).toEqual([]);
  expect(extractTickers(cloud).find((row) => row.ticker === aliasA)).toBeUndefined();
  expect(extractTickers(cloud).find((row) => row.ticker === aliasB)).toBeUndefined();

  const expected = { shares: [10, 5, 5], totalShares: 20, receiptsA: 2, receiptsB: 2 };
  expect(snapshotView(proposals[0]!)).toEqual(expected);
  expect(snapshotView(firstDisk)).toEqual(expected);
  expect(snapshotView(proposals[1]!)).toEqual(expected);
  expect(snapshotView(retryDisk)).toEqual(expected);
  expect(snapshotView(extractTickers(cloud))).toEqual(expected);

  // Session 3: distinct genuine remote sale to a lower quantity (canonical [10,5], no alias rows) -> 15 shares, A:2/B:2.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10, 5])])),
    "2026-12-17T02:00:00.000Z",
  );
  const saleRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(saleRun.statuses[0]!.phase).toBe("synced");
  const afterSale = { shares: [10, 5], totalShares: 15, receiptsA: 2, receiptsB: 2 };
  expect(snapshotView(await readDiskTickers(dbPath))).toEqual(afterSale);
  expect(snapshotView(extractTickers(cloud))).toEqual(afterSale);

  // Session 4 & 5: subsequent partial ([10,5]+A:[5]+B:[5]) and full ([10]+A:[5,5]+B:[5,5]) stale replays stay at 15.
  for (const [idx, staleRows] of [
    [rowWith(symbol, [10, 5]), rowWith(aliasA, [5]), rowWith(aliasB, [5])],
    [rowWith(symbol, [10]), rowWith(aliasA, [5, 5]), rowWith(aliasB, [5, 5])],
  ].entries()) {
    revision += 1;
    cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload(staleRows)),
      `2026-12-17T0${3 + idx}:00:00.000Z`,
    );
    const replayRun = await runCollectionSyncSession(dbPath, currency, transport);
    expect(replayRun.statuses[0]!.phase).toBe("synced");
    expect(snapshotView(await readDiskTickers(dbPath))).toEqual(afterSale);
    expect(snapshotView(extractTickers(cloud))).toEqual(afterSale);
  }
});

test("same-revision fixed-point matrix across canonical migrated copies and independently varied alias supplies", async () => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLots = (sharesList: number[]) => sharesList.map((shares) => ({
    portfolio: "main", broker: "manual", shares, avgCost: 300, currency,
  }));
  const rowWith = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker, exchange, currency, portfolios: ["main"], positions: makeLots(sharesList),
    }),
  });
  const fives = (count: number) => Array.from({ length: count }, () => 5);
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const view = (rows: readonly TickerMetadata[]) => {
    const listing = rows.find((row) => row.ticker === symbol)!;
    return {
      shares: listing.positions.map((lot) => lot.shares),
      totalShares: rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0),
      receiptsA: listing.mergedLots?.[aliasA]?.length ?? 0,
      receiptsB: listing.mergedLots?.[aliasB]?.length ?? 0,
    };
  };

  // Bounded matrix combining native lot shape, symmetric/asymmetric/new-alias seeds, canonical migrated
  // copies (0..3), and independently varied partial/full/empty supplies across A and B.
  // `expectedTotal` asserts the independent expected quantity for cases with a defined history
  // (duplicate replay, partial sale, absent alias explaining canonical + live other alias, or brand-new alias);
  // wire-ambiguous mixed cases omit `expectedTotal` and assert fixed-point + receipt stability.
  const cases: Array<{
    nativeShares: number[];
    seedA: number;
    seedB: number;
    pullCanon5s: number;
    pullA: number;
    pullB: number;
    expectedTotal?: number;
  }> = [
    // Defined history: partial sale on both A and B (1 surviving 5 on each) -> 20
    { nativeShares: [10], seedA: 2, seedB: 2, pullCanon5s: 0, pullA: 1, pullB: 1, expectedTotal: 20 },
    // Wire-ambiguous mixed canonical + partial supplies (resolved consistently at 15)
    { nativeShares: [10], seedA: 2, seedB: 2, pullCanon5s: 1, pullA: 1, pullB: 1 },
    // Defined history: duplicate-replay fixture (canonical [10,5,5] + stale A:[5] + stale B:[5]) -> 20
    { nativeShares: [10], seedA: 2, seedB: 2, pullCanon5s: 2, pullA: 1, pullB: 1, expectedTotal: 20 },
    // Defined history: completely absent alias explains canonical [5,5], live other alias merges -> 25
    { nativeShares: [10], seedA: 2, seedB: 2, pullCanon5s: 2, pullA: 1, pullB: 0, expectedTotal: 25 },
    { nativeShares: [10], seedA: 2, seedB: 2, pullCanon5s: 2, pullA: 0, pullB: 1, expectedTotal: 25 },
    // Defined history: single-lot per alias, absent alias explains canonical [5], live other alias merges -> 20
    { nativeShares: [10], seedA: 1, seedB: 1, pullCanon5s: 1, pullA: 1, pullB: 0, expectedTotal: 20 },
    { nativeShares: [10], seedA: 1, seedB: 1, pullCanon5s: 1, pullA: 0, pullB: 1, expectedTotal: 20 },
    // Wire-ambiguous mixed full + partial alias supplies with canonical copies
    { nativeShares: [10], seedA: 2, seedB: 2, pullCanon5s: 1, pullA: 2, pullB: 1 },
    { nativeShares: [10], seedA: 2, seedB: 2, pullCanon5s: 1, pullA: 1, pullB: 2 },
    { nativeShares: [10], seedA: 2, seedB: 2, pullCanon5s: 2, pullA: 2, pullB: 1 },
    { nativeShares: [10], seedA: 2, seedB: 2, pullCanon5s: 2, pullA: 1, pullB: 2 },
    // Identical native [5] + symmetric A:2, B:2 (duplicate replay at c=2 -> 15)
    { nativeShares: [5], seedA: 2, seedB: 2, pullCanon5s: 1, pullA: 1, pullB: 1 },
    { nativeShares: [5], seedA: 2, seedB: 2, pullCanon5s: 2, pullA: 1, pullB: 1, expectedTotal: 15 },
    { nativeShares: [5], seedA: 2, seedB: 2, pullCanon5s: 2, pullA: 2, pullB: 1 },
    // Asymmetric A:1, B:2 and reversed A:2, B:1 (duplicate replay at c=2 -> 20)
    { nativeShares: [10], seedA: 1, seedB: 2, pullCanon5s: 1, pullA: 1, pullB: 1 },
    { nativeShares: [10], seedA: 2, seedB: 1, pullCanon5s: 1, pullA: 1, pullB: 1 },
    { nativeShares: [10], seedA: 1, seedB: 2, pullCanon5s: 2, pullA: 1, pullB: 1, expectedTotal: 20 },
    { nativeShares: [10], seedA: 2, seedB: 1, pullCanon5s: 2, pullA: 1, pullB: 1, expectedTotal: 20 },
    { nativeShares: [5], seedA: 1, seedB: 2, pullCanon5s: 1, pullA: 1, pullB: 1 },
    { nativeShares: [5], seedA: 2, seedB: 1, pullCanon5s: 1, pullA: 1, pullB: 1 },
    // Defined history: brand-new live alias arriving alongside canonical [10,5,5] + stale other alias -> 25
    { nativeShares: [10], seedA: 0, seedB: 2, pullCanon5s: 2, pullA: 1, pullB: 1, expectedTotal: 25 },
    { nativeShares: [10], seedA: 2, seedB: 0, pullCanon5s: 2, pullA: 1, pullB: 1, expectedTotal: 25 },
    // Defined history: brand-new extra purchase on one alias alongside canonical copies + stale other alias -> 30
    { nativeShares: [10], seedA: 1, seedB: 2, pullCanon5s: 3, pullA: 2, pullB: 1, expectedTotal: 30 },
    { nativeShares: [10], seedA: 2, seedB: 1, pullCanon5s: 3, pullA: 1, pullB: 2, expectedTotal: 30 },
  ];

  for (const [index, entry] of cases.entries()) {
    const seedRows = [
      rowWith(symbol, entry.nativeShares),
      ...(entry.seedA > 0 ? [rowWith(aliasA, fives(entry.seedA))] : []),
      ...(entry.seedB > 0 ? [rowWith(aliasB, fives(entry.seedB))] : []),
    ];
    const seededConsolidated = mergeSuffixedListings(seedRows)!
      .saves.find((row) => row.metadata.ticker === symbol)!;
    const dbPath = createTempDbPath(`sync-fp-matrix-${index}`);
    const initial = new AppPersistence(dbPath);
    try {
      await new TickerRepository(initial.tickers).saveTicker(seededConsolidated);
    } finally {
      initial.close();
    }

    let revision = 5;
    const pullRows = [
      rowWith(symbol, [...entry.nativeShares, ...fives(entry.pullCanon5s)]),
      ...(entry.pullA > 0 ? [rowWith(aliasA, fives(entry.pullA))] : []),
      ...(entry.pullB > 0 ? [rowWith(aliasB, fives(entry.pullB))] : []),
    ];
    let cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload(pullRows)),
      "2026-12-17T01:00:00.000Z",
    );
    const proposals: TickerMetadata[][] = [];
    const transport: SyncTransport = {
      id: `fp-matrix-${index}`,
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal, options) => {
        expect(options?.baseRevision).toBe(revision);
        proposals.push(structuredClone(extractTickers(proposal)));
        if (proposals.length === 1) throw new Error("rejected before accepting first upload");
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    const firstRun = await runCollectionSyncSession(dbPath, currency, transport);
    expect(firstRun.statuses[0]!.phase).toBe("error");
    expect(firstRun.baselineSaved).toBe(false);
    const firstDisk = await readDiskTickers(dbPath);

    const retryRun = await runCollectionSyncSession(dbPath, currency, transport);
    expect(retryRun.statuses[0]!.phase).toBe("synced");
    expect(retryRun.baselineSaved).toBe(true);
    const retryDisk = await readDiskTickers(dbPath);

    // Same-revision fixed point: first proposal, reopened SQLite after reject, retry proposal,
    // reopened SQLite after retry, and accepted cloud state all match on positions and receipts.
    const firstProposalView = view(proposals[0]!);
    if (entry.expectedTotal !== undefined) expect(firstProposalView.totalShares).toBe(entry.expectedTotal);
    expect(view(firstDisk)).toEqual(firstProposalView);
    expect(view(proposals[1]!)).toEqual(firstProposalView);
    expect(view(retryDisk)).toEqual(firstProposalView);
    expect(view(extractTickers(cloud))).toEqual(firstProposalView);
    expect(firstProposalView.receiptsA).toBe(Math.max(entry.seedA, entry.pullA));
    expect(firstProposalView.receiptsB).toBe(Math.max(entry.seedB, entry.pullB));
  }
});

test("saved-baseline unchanged retry with a new alias reconciles canonical coverage with one budget (20 shares, A:1/B:2)", async () => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLots = (sharesList: number[]) => sharesList.map((shares) => ({
    portfolio: "main", broker: "manual", shares, avgCost: 300, currency,
  }));
  const rowWith = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker, exchange, currency, portfolios: ["main"], positions: makeLots(sharesList),
    }),
  });

  // Seed both SQLite and saved baseline as canonical [10,5,5] consolidated from [10] + B:[5,5], with no A receipt.
  const seededConsolidated = mergeSuffixedListings([rowWith(symbol, [10]), rowWith(aliasB, [5, 5])])!
    .saves.find((row) => row.metadata.ticker === symbol)!;
  expect(seededConsolidated.metadata.positions.map((lot) => lot.shares)).toEqual([10, 5, 5]);
  expect(seededConsolidated.metadata.mergedLots?.[aliasA]).toBeUndefined();
  expect(seededConsolidated.metadata.mergedLots?.[aliasB]).toHaveLength(2);

  const dbPath = createTempDbPath("sync-saved-baseline-new-alias-retry");
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([seededConsolidated]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(seededConsolidated);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10, 5]), rowWith(aliasA, [5]), rowWith(aliasB, [5])])),
    "2026-12-17T01:00:00.000Z",
  );
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const view = (rows: readonly TickerMetadata[]) => {
    const listing = rows.find((row) => row.ticker === symbol)!;
    return {
      shares: listing.positions.map((lot) => lot.shares),
      totalShares: rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0),
      receiptsA: listing.mergedLots?.[aliasA]?.length ?? 0,
      receiptsB: listing.mergedLots?.[aliasB]?.length ?? 0,
    };
  };
  const proposals: TickerMetadata[][] = [];
  const transport: SyncTransport = {
    id: "saved-baseline-new-alias-retry",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      proposals.push(structuredClone(extractTickers(proposal)));
      if (proposals.length === 1) throw new Error("rejected before accepting first upload");
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  // Session 1: pull receiptless [10,5] + A:[5] + B:[5], reject first push (saved baseline stays [10,5,5], B:2).
  const firstRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(firstRun.statuses[0]!.phase).toBe("error");
  const firstDisk = await readDiskTickers(dbPath);
  expect(firstDisk.find((row) => row.ticker === aliasA)?.positions).toEqual([]);
  expect(firstDisk.find((row) => row.ticker === aliasB)?.positions).toEqual([]);

  // Session 2: reopen SQLite and retry the exact same revision; single budget keeps 20 shares and A:1/B:2.
  const retryRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(retryRun.statuses[0]!.phase).toBe("synced");
  const retryDisk = await readDiskTickers(dbPath);
  expect(retryDisk.find((row) => row.ticker === aliasA)?.positions).toEqual([]);
  expect(retryDisk.find((row) => row.ticker === aliasB)?.positions).toEqual([]);
  expect(extractTickers(cloud).find((row) => row.ticker === aliasA)).toBeUndefined();
  expect(extractTickers(cloud).find((row) => row.ticker === aliasB)).toBeUndefined();

  const expected = { shares: [10, 5, 5], totalShares: 20, receiptsA: 1, receiptsB: 2 };
  expect(view(proposals[0]!)).toEqual(expected);
  expect(view(firstDisk)).toEqual(expected);
  expect(view(proposals[1]!)).toEqual(expected);
  expect(view(retryDisk)).toEqual(expected);
  expect(view(extractTickers(cloud))).toEqual(expected);

  // Session 3: subsequent full stale replay ([10] + A:[5] + B:[5,5]) stays at 20 with A:1/B:2.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10]), rowWith(aliasA, [5]), rowWith(aliasB, [5, 5])])),
    "2026-12-17T02:00:00.000Z",
  );
  const replayRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(replayRun.statuses[0]!.phase).toBe("synced");
  expect(view(await readDiskTickers(dbPath))).toEqual(expected);
  expect(view(extractTickers(cloud))).toEqual(expected);
});

test("saved-baseline fixed-point matrix with new aliases and varied canonical/alias supplies", async () => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLots = (sharesList: number[]) => sharesList.map((shares) => ({
    portfolio: "main", broker: "manual", shares, avgCost: 300, currency,
  }));
  const rowWith = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker, exchange, currency, portfolios: ["main"], positions: makeLots(sharesList),
    }),
  });
  const fives = (count: number) => Array.from({ length: count }, () => 5);
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const view = (rows: readonly TickerMetadata[]) => {
    const listing = rows.find((row) => row.ticker === symbol)!;
    return {
      shares: listing.positions.map((lot) => lot.shares),
      totalShares: rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0),
      receiptsA: listing.mergedLots?.[aliasA]?.length ?? 0,
      receiptsB: listing.mergedLots?.[aliasB]?.length ?? 0,
    };
  };

  const cases: Array<{
    nativeShares: number[];
    seedA: number;
    seedB: number;
    pullCanonShares: number[];
    pullA: number;
    pullB: number;
    expectedTotal: number;
  }> = [
    // Saved baseline B:2, new alias A:[5] + stale B:[5] at c=1 and c=2 (and reversed A:2 + new B:[5])
    { nativeShares: [10], seedA: 0, seedB: 2, pullCanonShares: [10, 5], pullA: 1, pullB: 1, expectedTotal: 20 },
    { nativeShares: [10], seedA: 2, seedB: 0, pullCanonShares: [10, 5], pullA: 1, pullB: 1, expectedTotal: 20 },
    { nativeShares: [10], seedA: 0, seedB: 2, pullCanonShares: [10, 5, 5], pullA: 1, pullB: 1, expectedTotal: 25 },
    { nativeShares: [10], seedA: 2, seedB: 0, pullCanonShares: [10, 5, 5], pullA: 1, pullB: 1, expectedTotal: 25 },
    // Saved baseline B:3 (same post-pull positions as baseline!) + c=2 + new A:[5] + stale B:[5]
    { nativeShares: [10], seedA: 0, seedB: 3, pullCanonShares: [10, 5, 5], pullA: 1, pullB: 1, expectedTotal: 25 },
    { nativeShares: [10], seedA: 3, seedB: 0, pullCanonShares: [10, 5, 5], pullA: 1, pullB: 1, expectedTotal: 25 },
    // Saved baseline with identical native [5] replaced by alias purchase (baselineNative overridden to 0)
    { nativeShares: [10, 5], seedA: 0, seedB: 1, pullCanonShares: [10], pullA: 0, pullB: 2, expectedTotal: 20 },
    { nativeShares: [10, 5], seedA: 0, seedB: 1, pullCanonShares: [10], pullA: 1, pullB: 1, expectedTotal: 20 },
    { nativeShares: [5], seedA: 0, seedB: 2, pullCanonShares: [5, 5], pullA: 1, pullB: 1, expectedTotal: 15 },
    // Saved baseline duplicate-replay fixture (A:2, B:2 + c=2 + stale A:[5] + stale B:[5]) -> 20
    { nativeShares: [10], seedA: 2, seedB: 2, pullCanonShares: [10, 5, 5], pullA: 1, pullB: 1, expectedTotal: 20 },
  ];

  for (const [index, entry] of cases.entries()) {
    const seedRows = [
      rowWith(symbol, entry.nativeShares),
      ...(entry.seedA > 0 ? [rowWith(aliasA, fives(entry.seedA))] : []),
      ...(entry.seedB > 0 ? [rowWith(aliasB, fives(entry.seedB))] : []),
    ];
    const seededConsolidated = mergeSuffixedListings(seedRows)!
      .saves.find((row) => row.metadata.ticker === symbol)!;
    const dbPath = createTempDbPath(`sync-saved-base-fp-${index}`);
    const initial = new AppPersistence(dbPath);
    try {
      createSyncBaselineStore(initial.pluginState).save(
        structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([seededConsolidated]) }),
      );
      await new TickerRepository(initial.tickers).saveTicker(seededConsolidated);
    } finally {
      initial.close();
    }

    let revision = 5;
    const pullRows = [
      rowWith(symbol, entry.pullCanonShares),
      ...(entry.pullA > 0 ? [rowWith(aliasA, fives(entry.pullA))] : []),
      ...(entry.pullB > 0 ? [rowWith(aliasB, fives(entry.pullB))] : []),
    ];
    let cloud = remoteSnapshot(
      coreCollectionsSyncContributor.id,
      structuredClone(collectionsPayload(pullRows)),
      "2026-12-17T01:00:00.000Z",
    );
    const proposals: TickerMetadata[][] = [];
    const transport: SyncTransport = {
      id: `saved-base-fp-${index}`,
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal, options) => {
        expect(options?.baseRevision).toBe(revision);
        proposals.push(structuredClone(extractTickers(proposal)));
        if (proposals.length === 1) throw new Error("rejected before accepting first upload");
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    const firstRun = await runCollectionSyncSession(dbPath, currency, transport);
    expect(firstRun.statuses[0]!.phase).toBe("error");
    const firstDisk = await readDiskTickers(dbPath);

    const retryRun = await runCollectionSyncSession(dbPath, currency, transport);
    expect(retryRun.statuses[0]!.phase).toBe("synced");
    const retryDisk = await readDiskTickers(dbPath);

    const firstProposalView = view(proposals[0]!);
    expect(firstProposalView.totalShares).toBe(entry.expectedTotal);
    expect(view(firstDisk)).toEqual(firstProposalView);
    expect(view(proposals[1]!)).toEqual(firstProposalView);
    expect(view(retryDisk)).toEqual(firstProposalView);
    expect(view(extractTickers(cloud))).toEqual(firstProposalView);
    expect(firstProposalView.receiptsA).toBe(Math.max(entry.seedA, entry.pullA));
    expect(firstProposalView.receiptsB).toBe(Math.max(entry.seedB, entry.pullB));
  }
});

test.each([
  { label: "manual-A-before-B", kind: "manual" as const, soldAlias: "0700.HK:XHKG", newAlias: "0700.HK", pulledOrder: ["0700.HK", "0700.HK:XHKG"] as const },
  { label: "manual-B-before-A", kind: "manual" as const, soldAlias: "0700.HK:XHKG", newAlias: "0700.HK", pulledOrder: ["0700.HK:XHKG", "0700.HK"] as const },
  { label: "manual-swapped-B-before-A", kind: "manual" as const, soldAlias: "0700.HK", newAlias: "0700.HK:XHKG", pulledOrder: ["0700.HK:XHKG", "0700.HK"] as const },
  { label: "manual-swapped-A-before-B", kind: "manual" as const, soldAlias: "0700.HK", newAlias: "0700.HK:XHKG", pulledOrder: ["0700.HK", "0700.HK:XHKG"] as const },
  { label: "mixed-broker-A-before-B", kind: "mixed-broker" as const, soldAlias: "0700.HK:XHKG", newAlias: "0700.HK", pulledOrder: ["0700.HK", "0700.HK:XHKG"] as const },
  { label: "mixed-broker-B-before-A", kind: "mixed-broker" as const, soldAlias: "0700.HK:XHKG", newAlias: "0700.HK", pulledOrder: ["0700.HK:XHKG", "0700.HK"] as const },
])("local-wins established sold receipt does not mislabel peer new purchase as sold ($label)", async ({ label, kind, soldAlias, newAlias, pulledOrder }) => {
  const { symbol, exchange, currency } = SUFFIXED_PAIRS[0];
  const brokerPortfolioId = "broker:ibkr-main:U1";
  const portfolioId = kind === "manual" ? "main" : brokerPortfolioId;
  const makeLot = (shares: number) => ({ portfolio: portfolioId, broker: "manual", shares, avgCost: 300, currency });
  const brokerLot = () => ({
    portfolio: brokerPortfolioId, broker: "ibkr", shares: 100, avgCost: 280, currency,
    brokerInstanceId: "ibkr-main", brokerAccountId: "U1",
  });
  const configure = kind === "mixed-broker"
    ? (config: AppState["config"]) => {
      config.brokerInstances = [{
        id: "ibkr-main", brokerType: "ibkr", label: "IBKR", connectionMode: "gateway", config: {}, enabled: true, lastSyncedAt: 200,
      }];
      config.portfolios = [
        ...config.portfolios,
        { id: brokerPortfolioId, name: "U1", currency, brokerId: "ibkr", brokerInstanceId: "ibkr-main", brokerAccountId: "U1", lastSyncedAt: 200 },
      ];
    }
    : undefined;
  const listingRowWith = (sharesList: number[], mergedLots?: Record<string, string[]>): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker: symbol,
      exchange,
      currency,
      portfolios: [portfolioId],
      positions: kind === "manual" ? sharesList.map(makeLot) : [brokerLot(), ...sharesList.map(makeLot)],
      ...(mergedLots ? { mergedLots } : {}),
    }),
  });
  const aliasRowWith = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker,
      exchange,
      currency,
      portfolios: [portfolioId],
      positions: sharesList.map(makeLot),
    }),
  });
  const fp8 = lotFingerprint(makeLot(8));
  const fp5 = lotFingerprint(makeLot(5));

  // Baseline: canonical [10,8] where `newAlias` migrated [8] (live) and `soldAlias` migrated [5] (previously sold).
  const consolidated = mergeSuffixedListings([
    listingRowWith([10]),
    aliasRowWith(newAlias, [8]),
    aliasRowWith(soldAlias, [5]),
  ])!.saves.find((row) => row.metadata.ticker === symbol)!;
  const baselineRow: TickerRecord = {
    metadata: {
      ...structuredClone(consolidated.metadata),
      positions: consolidated.metadata.positions.filter((lot) => !(lot.broker === "manual" && lot.shares === 5)),
    },
  };
  expect(baselineRow.metadata.positions.filter((lot) => lot.broker === "manual").map((lot) => lot.shares)).toEqual([10, 8]);
  expect(baselineRow.metadata.mergedLots?.[newAlias]).toEqual([fp8]);
  expect(baselineRow.metadata.mergedLots?.[soldAlias]).toEqual([fp5]);

  // Local adds 2 -> [10,8,2] while keeping the same receipts.
  const localRow: TickerRecord = {
    metadata: {
      ...structuredClone(baselineRow.metadata),
      positions: [...structuredClone(baselineRow.metadata.positions), makeLot(2)],
    },
  };

  // Peer pull: [10,8,5] carrying newAlias:[8,5] and soldAlias:[5] in the requested key order.
  const pulledMergedLots: Record<string, string[]> = {};
  for (const alias of pulledOrder) {
    pulledMergedLots[alias] = alias === newAlias ? [fp8, fp5] : [fp5];
  }
  expect(Object.keys(pulledMergedLots)).toEqual([...pulledOrder]);
  const peerPullRow = listingRowWith([10, 8, 5], pulledMergedLots);

  const dbPath = createTempDbPath(`sync-local-wins-sold-order-${label}`);
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([baselineRow]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(localRow);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([peerPullRow])),
    "2026-12-17T01:00:00.000Z",
  );
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const transport: SyncTransport = {
    id: `local-wins-sold-order-${label}`,
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const brokerOffset = kind === "manual" ? 0 : 100;
  const assertState = (
    rows: readonly TickerMetadata[],
    expectedManualShares: number[],
    expectedNewReceipts: string[],
    expectedSoldReceipts: string[],
  ) => {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.filter((lot) => lot.broker === "manual").map((lot) => lot.shares)).toEqual(expectedManualShares);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0))
      .toBe(brokerOffset + expectedManualShares.reduce((sum, shares) => sum + shares, 0));
    expect(listing.mergedLots?.[newAlias]).toEqual(expectedNewReceipts);
    expect(listing.mergedLots?.[soldAlias]).toEqual(expectedSoldReceipts);
  };

  // Session 1: peer pull [10,8,5] with newAlias:[8,5] and soldAlias:[5]; local [10,8,2] wins.
  // Established sold receipt on `soldAlias` absorbs the sold budget so `newAlias`'s new 5 is NOT marked sold.
  const firstRun = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
  expect(firstRun.statuses[0]!.phase).toBe("synced");
  assertState(await readDiskTickers(dbPath), [10, 8, 2], [fp8], [fp5]);
  assertState(extractTickers(cloud), [10, 8, 2], [fp8], [fp5]);

  // Session 2: subsequent replay of `newAlias`:[8,5] alone must skip 8, add the new 5, and reach 25 manual shares.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([aliasRowWith(newAlias, [8, 5])])),
    "2026-12-17T02:00:00.000Z",
  );
  const afterNewAliasReplay = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
  expect(afterNewAliasReplay.statuses[0]!.phase).toBe("synced");
  const diskAfterNew = await readDiskTickers(dbPath);
  assertState(diskAfterNew, [10, 8, 2, 5], [fp8, fp5], [fp5]);
  expect(diskAfterNew.find((row) => row.ticker === newAlias)?.positions).toEqual([]);
  const cloudAfterNew = extractTickers(cloud);
  assertState(cloudAfterNew, [10, 8, 2, 5], [fp8, fp5], [fp5]);
  expect(cloudAfterNew.find((row) => row.ticker === newAlias)).toBeUndefined();

  // Session 3: subsequent replay of `soldAlias`:[5] alone must keep it sold (stays at 25 manual shares).
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([aliasRowWith(soldAlias, [5])])),
    "2026-12-17T03:00:00.000Z",
  );
  const afterSoldAliasReplay = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
  expect(afterSoldAliasReplay.statuses[0]!.phase).toBe("synced");
  const diskAfterSold = await readDiskTickers(dbPath);
  assertState(diskAfterSold, [10, 8, 2, 5], [fp8, fp5], [fp5]);
  expect(diskAfterSold.find((row) => row.ticker === soldAlias)?.positions).toEqual([]);
  const cloudAfterSold = extractTickers(cloud);
  assertState(cloudAfterSold, [10, 8, 2, 5], [fp8, fp5], [fp5]);
  expect(cloudAfterSold.find((row) => row.ticker === soldAlias)).toBeUndefined();
});

test.each([
  ["0700.HK", "0700.HK:XHKG"] as const,
  ["0700.HK:XHKG", "0700.HK"] as const,
])("local-wins keeps genuine peer sold receipt alongside an existing live alias receipt (%s before %s)", async (firstKey, secondKey) => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLot = (shares: number) => ({ portfolio: "main", broker: "manual", shares, avgCost: 300, currency });
  const rowWith = (ticker: string, sharesList: number[], mergedLots?: Record<string, string[]>): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker,
      exchange,
      currency,
      portfolios: ["main"],
      positions: sharesList.map(makeLot),
      ...(mergedLots ? { mergedLots } : {}),
    }),
  });
  const fp5 = lotFingerprint(makeLot(5));

  // Baseline: [10,5] where B:[5] is live (not sold). Local adds 2 -> [10,5,2].
  // Peer keeps B:[5] live and migrates+sells A:[5] -> pulled [10,5] with A:[5], B:[5].
  const baselineRow = mergeSuffixedListings([rowWith(symbol, [10]), rowWith(aliasB, [5])])!
    .saves.find((row) => row.metadata.ticker === symbol)!;
  const localRow: TickerRecord = {
    metadata: {
      ...structuredClone(baselineRow.metadata),
      positions: [...structuredClone(baselineRow.metadata.positions), makeLot(2)],
    },
  };
  const pulledMergedLots: Record<string, string[]> = {};
  pulledMergedLots[firstKey] = [fp5];
  pulledMergedLots[secondKey] = [fp5];
  const peerPullRow = rowWith(symbol, [10, 5], pulledMergedLots);

  const dbPath = createTempDbPath(`sync-local-wins-live-b-sold-a-${firstKey}`);
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([baselineRow]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(localRow);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([peerPullRow])),
    "2026-12-17T01:00:00.000Z",
  );
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const transport: SyncTransport = {
    id: `local-wins-live-b-sold-a-${firstKey}`,
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const firstRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(firstRun.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), extractTickers(cloud)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5, 2]);
    expect(listing.mergedLots?.[aliasA]).toEqual([fp5]);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }

  // Subsequent stale replay of A:[5] leaves 17 shares.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(aliasA, [5])])),
    "2026-12-17T02:00:00.000Z",
  );
  const replayRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(replayRun.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), extractTickers(cloud)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5, 2]);
    expect(listing.mergedLots?.[aliasA]).toEqual([fp5]);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }
});

test("local-wins rejected push retry with offline native purchase stays idempotent on pulled partial-sale receipts", async () => {
  const { symbol, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLot = (shares: number) => ({ portfolio: "main", broker: "manual", shares, avgCost: 300, currency });
  const rowWith = (ticker: string, sharesList: number[], mergedLots?: Record<string, string[]>): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker,
      exchange,
      currency,
      portfolios: ["main"],
      positions: sharesList.map(makeLot),
      ...(mergedLots ? { mergedLots } : {}),
    }),
  });
  const fp5 = lotFingerprint(makeLot(5));

  // Baseline: [10]. Local buys native [2, 5] offline -> [10, 2, 5].
  // Peer migrates B:[5, 5], sells one and keeps one live -> pulled [10, 5], B:[5, 5].
  const baselineRow = rowWith(symbol, [10]);
  const localRow = rowWith(symbol, [10, 2, 5]);
  const peerPullRow = rowWith(symbol, [10, 5], { [aliasB]: [fp5, fp5] });

  const dbPath = createTempDbPath("sync-local-wins-offline-native-retry");
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([baselineRow]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(localRow);
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([peerPullRow])),
    "2026-12-17T01:00:00.000Z",
  );
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const proposals: TickerMetadata[][] = [];
  const transport: SyncTransport = {
    id: "local-wins-offline-native-retry",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      proposals.push(structuredClone(extractTickers(proposal)));
      if (proposals.length === 1) throw new Error("rejected before accepting first upload");
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  // Session 1: first push rejected; local keeps [10, 2, 5] and carries only the 1 sold receipt on B.
  const firstRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(firstRun.statuses[0]!.phase).toBe("error");
  const firstDisk = await readDiskTickers(dbPath);

  // Session 2: reopen SQLite and retry exact unchanged revision; B receipt must stay at 1 (not inflate to 2).
  const retryRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(retryRun.statuses[0]!.phase).toBe("synced");
  const retryDisk = await readDiskTickers(dbPath);

  for (const rows of [proposals[0]!, firstDisk, proposals[1]!, retryDisk, extractTickers(cloud)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 2, 5]);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }

  // Session 3: subsequent replay of B:[5, 5] skips the 1 sold copy and adds the 1 unapplied live copy -> 22 shares.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(aliasB, [5, 5])])),
    "2026-12-17T02:00:00.000Z",
  );
  const afterReplay = await runCollectionSyncSession(dbPath, currency, transport);
  expect(afterReplay.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), extractTickers(cloud)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 2, 5, 5]);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5, fp5]);
  }
});

test.each([
  { label: "manual-A-before-B", kind: "manual" as const, pulledOrder: ["0700.HK", "0700.HK:XHKG"] as const },
  { label: "manual-B-before-A", kind: "manual" as const, pulledOrder: ["0700.HK:XHKG", "0700.HK"] as const },
  { label: "mixed-broker-A-before-B", kind: "mixed-broker" as const, pulledOrder: ["0700.HK", "0700.HK:XHKG"] as const },
  { label: "mixed-broker-B-before-A", kind: "mixed-broker" as const, pulledOrder: ["0700.HK:XHKG", "0700.HK"] as const },
])("accepted baseline native provenance survives reopen so a second local-wins pull retains both sold receipts ($label)", async ({ label, kind, pulledOrder }) => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const brokerPortfolioId = "broker:ibkr-main:U1";
  const portfolioId = kind === "manual" ? "main" : brokerPortfolioId;
  const makeLot = (shares: number) => ({ portfolio: portfolioId, broker: "manual", shares, avgCost: 300, currency });
  const brokerLot = () => ({
    portfolio: brokerPortfolioId, broker: "ibkr", shares: 100, avgCost: 280, currency,
    brokerInstanceId: "ibkr-main", brokerAccountId: "U1",
  });
  const configure = kind === "mixed-broker"
    ? (config: AppState["config"]) => {
      config.brokerInstances = [{
        id: "ibkr-main", brokerType: "ibkr", label: "IBKR", connectionMode: "gateway", config: {}, enabled: true, lastSyncedAt: 200,
      }];
      config.portfolios = [
        ...config.portfolios,
        { id: brokerPortfolioId, name: "U1", currency, brokerId: "ibkr", brokerInstanceId: "ibkr-main", brokerAccountId: "U1", lastSyncedAt: 200 },
      ];
    }
    : undefined;
  const listingRowWith = (sharesList: number[], mergedLots?: Record<string, string[]>): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker: symbol,
      exchange,
      currency,
      portfolios: [portfolioId],
      positions: kind === "manual" ? sharesList.map(makeLot) : [brokerLot(), ...sharesList.map(makeLot)],
      ...(mergedLots ? { mergedLots } : {}),
    }),
  });
  const aliasRowWith = (ticker: string, sharesList: number[]): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker,
      exchange,
      currency,
      portfolios: [portfolioId],
      positions: sharesList.map(makeLot),
    }),
  });
  const fp5 = lotFingerprint(makeLot(5));
  const brokerOffset = kind === "manual" ? 0 : 100;

  // Start with baseline [10], then buy a native 5 locally -> [10, 5].
  const dbPath = createTempDbPath(`sync-committed-native-two-accepts-${label}`);
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([listingRowWith([10])]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(listingRowWith([10, 5]));
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([listingRowWith([10], { [aliasB]: [fp5] })])),
    "2026-12-17T01:00:00.000Z",
  );
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const acceptedPushes: TickerMetadata[][] = [];
  const transport: SyncTransport = {
    id: `committed-native-two-accepts-${label}`,
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      acceptedPushes.push(structuredClone(extractTickers(proposal)));
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  const assertState = (
    rows: readonly TickerMetadata[],
    expectedManualShares: number[],
    expectedA: string[] | undefined,
    expectedB: string[] | undefined,
  ) => {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.filter((lot) => lot.broker === "manual").map((lot) => lot.shares)).toEqual(expectedManualShares);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0))
      .toBe(brokerOffset + expectedManualShares.reduce((sum, shares) => sum + shares, 0));
    expect(listing.mergedLots?.[aliasA]).toEqual(expectedA);
    expect(listing.mergedLots?.[aliasB]).toEqual(expectedB);
  };

  // Acceptance 1: pull [10] with B:[5] already sold -> accepted baseline becomes [10, 5], B:1 with native 5 committed.
  const firstRun = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
  expect(firstRun.statuses[0]!.phase).toBe("synced");
  expect(acceptedPushes).toHaveLength(1);
  assertState(await readDiskTickers(dbPath), [10, 5], undefined, [fp5]);
  assertState(acceptedPushes[0]!, [10, 5], undefined, [fp5]);

  // Reopen SQLite and buy 2 locally -> [10, 5, 2], B:1.
  const editDb = new AppPersistence(dbPath);
  try {
    const repo = new TickerRepository(editDb.tickers);
    const saved = (await repo.loadAllTickers()).find((row) => row.metadata.ticker === symbol)!;
    await repo.saveTicker({
      metadata: {
        ...structuredClone(saved.metadata),
        positions: [...structuredClone(saved.metadata.positions), makeLot(2)],
      },
    });
  } finally {
    editDb.close();
  }

  // Acceptance 2: pull [10, 5] with unchanged sold B:[5] plus newly migrated-and-sold A:[5] (in requested key order).
  const pulledMergedLots: Record<string, string[]> = {};
  for (const alias of pulledOrder) pulledMergedLots[alias] = [fp5];
  expect(Object.keys(pulledMergedLots)).toEqual([...pulledOrder]);
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([listingRowWith([10, 5], pulledMergedLots)])),
    "2026-12-17T02:00:00.000Z",
  );
  const secondRun = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
  expect(secondRun.statuses[0]!.phase).toBe("synced");
  expect(acceptedPushes).toHaveLength(2);
  assertState(await readDiskTickers(dbPath), [10, 5, 2], [fp5], [fp5]);
  assertState(acceptedPushes[1]!, [10, 5, 2], [fp5], [fp5]);

  // Replay 1: A:[5] alone must stay at 17 manual shares (not 22), keeping both sold receipts.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([aliasRowWith(aliasA, [5])])),
    "2026-12-17T03:00:00.000Z",
  );
  const replayA = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
  expect(replayA.statuses[0]!.phase).toBe("synced");
  const diskAfterA = await readDiskTickers(dbPath);
  assertState(diskAfterA, [10, 5, 2], [fp5], [fp5]);
  expect(diskAfterA.find((row) => row.ticker === aliasA)?.positions).toEqual([]);
  const cloudAfterA = extractTickers(cloud);
  assertState(cloudAfterA, [10, 5, 2], [fp5], [fp5]);
  expect(cloudAfterA.find((row) => row.ticker === aliasA)).toBeUndefined();

  // Replay 2: B:[5] alone also stays at 17 manual shares with both sold receipts intact.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([aliasRowWith(aliasB, [5])])),
    "2026-12-17T04:00:00.000Z",
  );
  const replayB = await runCollectionSyncSession(dbPath, currency, transport, 1, configure);
  expect(replayB.statuses[0]!.phase).toBe("synced");
  const diskAfterB = await readDiskTickers(dbPath);
  assertState(diskAfterB, [10, 5, 2], [fp5], [fp5]);
  expect(diskAfterB.find((row) => row.ticker === aliasB)?.positions).toEqual([]);
  const cloudAfterB = extractTickers(cloud);
  assertState(cloudAfterB, [10, 5, 2], [fp5], [fp5]);
  expect(cloudAfterB.find((row) => row.ticker === aliasB)).toBeUndefined();
});

test("accepted baseline native provenance still leaves a peer new live alias purchase unsuppressed", async () => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLot = (shares: number) => ({ portfolio: "main", broker: "manual", shares, avgCost: 300, currency });
  const rowWith = (ticker: string, sharesList: number[], mergedLots?: Record<string, string[]>): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker,
      exchange,
      currency,
      portfolios: ["main"],
      positions: sharesList.map(makeLot),
      ...(mergedLots ? { mergedLots } : {}),
    }),
  });
  const fp5 = lotFingerprint(makeLot(5));

  // Baseline [10], local buys native 5 -> pull [10] with sold B:[5] and accept -> baseline [10, 5], B:1 (native 5 known).
  const dbPath = createTempDbPath("sync-committed-native-new-live-peer");
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([rowWith(symbol, [10])]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(rowWith(symbol, [10, 5]));
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10], { [aliasB]: [fp5] })])),
    "2026-12-17T01:00:00.000Z",
  );
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const transport: SyncTransport = {
    id: "committed-native-new-live-peer",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  expect((await runCollectionSyncSession(dbPath, currency, transport)).statuses[0]!.phase).toBe("synced");

  // Reopen SQLite, buy 2 locally -> [10, 5, 2], B:1.
  const editDb = new AppPersistence(dbPath);
  try {
    const repo = new TickerRepository(editDb.tickers);
    const saved = (await repo.loadAllTickers()).find((row) => row.metadata.ticker === symbol)!;
    await repo.saveTicker({
      metadata: {
        ...structuredClone(saved.metadata),
        positions: [...structuredClone(saved.metadata.positions), makeLot(2)],
      },
    });
  } finally {
    editDb.close();
  }

  // Peer pull [10, 5, 5] carries unchanged sold B:[5] plus a new LIVE A:[5] (A before B key order).
  // B absorbs the sole sold slot; A's new live purchase must NOT be marked sold.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10, 5, 5], { [aliasA]: [fp5], [aliasB]: [fp5] })])),
    "2026-12-17T02:00:00.000Z",
  );
  expect((await runCollectionSyncSession(dbPath, currency, transport)).statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), extractTickers(cloud)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5, 2]);
    expect(listing.mergedLots?.[aliasA]).toBeUndefined();
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }

  // Subsequent replay of A:[5] adds the live 5 -> 22 shares while B stays sold.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(aliasA, [5])])),
    "2026-12-17T03:00:00.000Z",
  );
  expect((await runCollectionSyncSession(dbPath, currency, transport)).statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), extractTickers(cloud)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5, 2, 5]);
    expect(listing.mergedLots?.[aliasA]).toEqual([fp5]);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }
});

test.each([
  "delayed-push-after-clearRuntime",
  "fault-after-baseline-write",
] as const)("two-acceptance committed native provenance survives %s and reopen so stale A leaves 17 shares", async (mode) => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLot = (shares: number) => ({ portfolio: "main", broker: "manual", shares, avgCost: 300, currency });
  const rowWith = (ticker: string, sharesList: number[], mergedLots?: Record<string, string[]>): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker,
      exchange,
      currency,
      portfolios: ["main"],
      positions: sharesList.map(makeLot),
      ...(mergedLots ? { mergedLots } : {}),
    }),
  });
  const fp5 = lotFingerprint(makeLot(5));

  // Start with baseline [10], buy native 5 locally -> [10, 5].
  const dbPath = createTempDbPath(`sync-committed-native-${mode}`);
  const initial = new AppPersistence(dbPath);
  try {
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([rowWith(symbol, [10])]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(rowWith(symbol, [10, 5]));
  } finally {
    initial.close();
  }

  let revision = 5;
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10], { [aliasB]: [fp5] })])),
    "2026-12-17T01:00:00.000Z",
  );
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;

  // Acceptance 1: pull [10] with sold B:[5], triggering either:
  // - delayed push resolving after `clearRuntime()` on the same history store, or
  // - a fault immediately after writing `last-synced-payloads` (before `saveMemos` runs).
  {
    const persistence = new AppPersistence(dbPath);
    const baseStore = createSyncBaselineStore(persistence.pluginState);
    let failMemoAfterBaseline = false;
    let baselineWriteCount = 0;
    const baselineStore: SyncBaselineStore = mode === "fault-after-baseline-write"
      ? {
        ...baseStore,
        // A store that can only write them one after the other.
        saveWithMemos: undefined,
        save: (payloads) => {
          baseStore.save(payloads);
          baselineWriteCount += 1;
          failMemoAfterBaseline = true;
        },
        saveMemos: (memos) => {
          if (failMemoAfterBaseline) {
            failMemoAfterBaseline = false;
            throw new SyncHistoryUnavailableError();
          }
          baseStore.saveMemos?.(memos);
        },
      }
      : baseStore;

    const pushEntered = Promise.withResolvers<void>();
    const releasePush = Promise.withResolvers<void>();
    const transport1: SyncTransport = {
      id: `committed-native-session1-${mode}`,
      isAvailable: () => true,
      pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
      pushSnapshot: async (proposal, options) => {
        expect(options?.baseRevision).toBe(revision);
        if (mode === "delayed-push-after-clearRuntime") {
          pushEntered.resolve();
          await releasePush.promise;
        }
        cloud = asServed(proposal);
        return { revision: ++revision, updatedAt: proposal.createdAt };
      },
    };

    const config = createDefaultConfig(":memory:");
    config.portfolios = [{ id: "main", name: "Main", currency }];
    const tickerRepository = new TickerRepository(persistence.tickers);
    const loaded = await tickerRepository.loadAllTickers();
    let state = createInitialState(config);
    state.tickers = new Map(loaded.map((row) => [row.metadata.ticker, row]));
    const controller = new CloudSyncController();
    controller.setRuntime({
      getState: () => state,
      dispatch: (action) => { state = appReducer(state, action); },
      tickerRepository,
      baselineStore,
      getContributors: () => [{ pluginId: "core", contributor: coreCollectionsSyncContributor }],
      getTransport: () => ({ pluginId: "test", transport: transport1 }),
    });
    try {
      const pending = controller.requestSync({ reason: "startup" });
      if (mode === "delayed-push-after-clearRuntime") {
        await pushEntered.promise;
        // Clears in-memory baseline/memo while the push is in flight on the same history store.
        controller.clearRuntime();
        releasePush.resolve();
      }
      await pending;
      if (mode === "fault-after-baseline-write") {
        expect(baselineWriteCount).toBe(1);
        expect(controller.getStatus().phase).toBe("error");
      }
    } finally {
      controller.clearRuntime();
      persistence.close();
    }
  }

  // Reopen SQLite and directly verify Acceptance 1's committed native count (1) and [10, 5], B:1 on disk and cloud.
  for (const rows of [await readDiskTickers(dbPath), extractTickers(cloud)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5]);
    expect(listing.mergedLots?.[aliasA]).toBeUndefined();
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }
  const editDb = new AppPersistence(dbPath);
  try {
    const persistedStore = createSyncBaselineStore(editDb.pluginState);
    const savedBaseline1 = persistedStore.load()?.[coreCollectionsSyncContributor.id];
    expect(baselineNativeLotsFromPayload(savedBaseline1).get(symbol)?.get(fp5)).toBe(1);
    if (mode === "fault-after-baseline-write") {
      // Confirm the torn write actually left a stale pre-commit memo whose digest differs from the new baseline.
      const storedMemo = persistedStore.loadMemos?.()?.[coreCollectionsSyncContributor.id] as { baselineDigest?: unknown } | undefined;
      expect(storedMemo?.baselineDigest).not.toBe(collectionsBaselineDigest(savedBaseline1));
    }
    const repo = new TickerRepository(editDb.tickers);
    const saved = (await repo.loadAllTickers()).find((row) => row.metadata.ticker === symbol)!;
    await repo.saveTicker({
      metadata: {
        ...structuredClone(saved.metadata),
        positions: [...structuredClone(saved.metadata.positions), makeLot(2)],
      },
    });
  } finally {
    editDb.close();
  }

  // Acceptance 2 on reopened SQLite: pull [10, 5] with sold B:[5] + newly migrated-and-sold A:[5] (A before B).
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10, 5], { [aliasA]: [fp5], [aliasB]: [fp5] })])),
    "2026-12-17T02:00:00.000Z",
  );
  const transport2: SyncTransport = {
    id: `committed-native-session2-${mode}`,
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };
  const secondRun = await runCollectionSyncSession(dbPath, currency, transport2);
  expect(secondRun.statuses[0]!.phase).toBe("synced");
  const verifyAfterSecond = new AppPersistence(dbPath);
  try {
    const savedBaseline2 = createSyncBaselineStore(verifyAfterSecond.pluginState).load()?.[coreCollectionsSyncContributor.id];
    expect(baselineNativeLotsFromPayload(savedBaseline2).get(symbol)?.get(fp5)).toBe(1);
  } finally {
    verifyAfterSecond.close();
  }
  for (const rows of [await readDiskTickers(dbPath), extractTickers(cloud)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5, 2]);
    expect(listing.mergedLots?.[aliasA]).toEqual([fp5]);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }

  // Stale A:[5] replay must stay at 17 shares (not 22) with both sold receipts on reopened disk and accepted cloud.
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(aliasA, [5])])),
    "2026-12-17T03:00:00.000Z",
  );
  const replayRun = await runCollectionSyncSession(dbPath, currency, transport2);
  expect(replayRun.statuses[0]!.phase).toBe("synced");
  const diskAfterReplay = await readDiskTickers(dbPath);
  expect(diskAfterReplay.find((row) => row.ticker === aliasA)?.positions).toEqual([]);
  const cloudAfterReplay = extractTickers(cloud);
  expect(cloudAfterReplay.find((row) => row.ticker === aliasA)).toBeUndefined();
  for (const rows of [diskAfterReplay, cloudAfterReplay]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5, 2]);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(17);
    expect(listing.mergedLots?.[aliasA]).toEqual([fp5]);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }
});

test("pull-only no-op baseline commit preserves accepted native provenance across reopen and stale replay", async () => {
  const { symbol, alias: aliasA, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLot = (shares: number) => ({ portfolio: "main", broker: "manual", shares, avgCost: 300, currency });
  const rowWith = (ticker: string, sharesList: number[], mergedLots?: Record<string, string[]>): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker,
      exchange,
      currency,
      portfolios: ["main"],
      positions: sharesList.map(makeLot),
      ...(mergedLots ? { mergedLots } : {}),
    }),
  });
  const fp5 = lotFingerprint(makeLot(5));

  // Start with accepted baseline [10, 5] (native 5, no receipts).
  const dbPath = createTempDbPath("sync-pull-only-committed-native");
  const initial = new AppPersistence(dbPath);
  try {
    const seeded = rowWith(symbol, [10, 5]);
    createSyncBaselineStore(initial.pluginState).save(
      structuredClone({ [coreCollectionsSyncContributor.id]: collectionsPayload([seeded]) }),
    );
    await new TickerRepository(initial.tickers).saveTicker(seeded);
  } finally {
    initial.close();
  }

  let revision = 5;
  let pushes = 0;
  // Peer already holds [10, 5] with sold B:[5]: pull matches collected payload byte-for-byte, so no push occurs.
  const matchingConfig = createDefaultConfig(":memory:");
  matchingConfig.portfolios = [{ id: "main", name: "Main", currency }];
  const pulledRow = rowWith(symbol, [10, 5], { [aliasB]: [fp5] });
  const pulledFullPayload = __syncContributorInternalsForTests.collectCoreCollectionsPayload(
    matchingConfig,
    new Map([[symbol, pulledRow]]),
    new Map(),
    new Map(),
    {},
  );
  let cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(pulledFullPayload),
    "2026-12-17T01:00:00.000Z",
  );
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const transport: SyncTransport = {
    id: "pull-only-committed-native",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      pushes += 1;
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  expect((await runCollectionSyncSession(dbPath, currency, transport)).statuses[0]!.phase).toBe("synced");
  expect(pushes).toBe(0);

  // Reopen SQLite, assert committed native count (1) survived the pull-only commit, add local 2 -> [10, 5, 2], B:[5].
  const editDb = new AppPersistence(dbPath);
  try {
    const savedBaseline1 = createSyncBaselineStore(editDb.pluginState).load()?.[coreCollectionsSyncContributor.id];
    expect(baselineNativeLotsFromPayload(savedBaseline1).get(symbol)?.get(fp5)).toBe(1);
    const repo = new TickerRepository(editDb.tickers);
    const saved = (await repo.loadAllTickers()).find((row) => row.metadata.ticker === symbol)!;
    await repo.saveTicker({
      metadata: {
        ...structuredClone(saved.metadata),
        positions: [...structuredClone(saved.metadata.positions), makeLot(2)],
      },
    });
  } finally {
    editDb.close();
  }

  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(symbol, [10, 5], { [aliasA]: [fp5], [aliasB]: [fp5] })])),
    "2026-12-17T02:00:00.000Z",
  );
  expect((await runCollectionSyncSession(dbPath, currency, transport)).statuses[0]!.phase).toBe("synced");
  expect(pushes).toBe(1);

  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(aliasA, [5])])),
    "2026-12-17T03:00:00.000Z",
  );
  expect((await runCollectionSyncSession(dbPath, currency, transport)).statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), extractTickers(cloud)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 5, 2]);
    expect(listing.mergedLots?.[aliasA]).toEqual([fp5]);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }
});

test("delayed retired push after clearRuntime never overwrites a newer session on the same store", async () => {
  const stored = new Map<string, unknown>();
  const storage = failingHistoryStorage(stored);
  const sharedStore = storage.store();
  let value = "session-1";
  const contributor: SyncContributor = {
    id: "test.data",
    schemaVersion: 1,
    collect: () => ({ value }),
    commitBaseline: (payload, { memo }) => ({
      baselinePayload: { ...(payload as Record<string, unknown>), committed: true },
      memo: { from: (payload as { value: string }).value, prevMemo: memo },
    }),
  };

  const session1PushEntered = Promise.withResolvers<void>();
  const releaseSession1Push = Promise.withResolvers<void>();
  let revision = 0;
  const session1 = { id: "s1" };
  const session2 = { id: "s2" };
  const transport1: SyncTransport = {
    id: "delayed-session-1",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: null, revision: null, updatedAt: null }),
    pushSnapshot: async () => {
      session1PushEntered.resolve();
      await releaseSession1Push.promise;
      return { revision: ++revision, updatedAt: "2026-12-17T01:00:00.000Z" };
    },
  };
  const transport2: SyncTransport = {
    id: "newer-session-2",
    isAvailable: () => true,
    pullSnapshot: async () => ({ snapshot: null, revision: null, updatedAt: null }),
    pushSnapshot: async () => ({ revision: ++revision, updatedAt: "2026-12-17T02:00:00.000Z" }),
  };

  const controller = new CloudSyncController();
  controller.setRuntime(syncRuntime({
    transport: transport1,
    contributors: [contributor],
    baselineStore: sharedStore,
    getSessionIdentity: () => session1,
    getAccountId: () => "account-a",
  }));
  try {
    const sync1 = controller.requestSync({ reason: "startup" });
    await session1PushEntered.promise;

    // Clear runtime and mount a newer session on the same store that completes its own sync.
    controller.clearRuntime();
    value = "session-2";
    controller.setRuntime(syncRuntime({
      transport: transport2,
      contributors: [contributor],
      baselineStore: sharedStore,
      getSessionIdentity: () => session2,
      getAccountId: () => "account-a",
    }));
    await controller.requestSync({ reason: "startup" });
    expect(stored.get("last-synced-payloads")).toEqual({ "test.data": { value: "session-2", committed: true } });
    expect(stored.get("contributor-memos")).toEqual({ "test.data": { from: "session-2", prevMemo: null } });

    // Now the older delayed push resolves: it must NOT overwrite session-2's baseline or memos.
    releaseSession1Push.resolve();
    await sync1;
    expect(stored.get("last-synced-payloads")).toEqual({ "test.data": { value: "session-2", committed: true } });
    expect(stored.get("contributor-memos")).toEqual({ "test.data": { from: "session-2", prevMemo: null } });
  } finally {
    controller.clearRuntime();
  }
});

test("same-controller accepted baseline digest matches persisted SQLite JSON across reopen and offline native retry", async () => {
  const { symbol, exchange, currency } = SUFFIXED_PAIRS[0];
  const aliasB = "0700.HK:XHKG";
  const makeLot = (shares: number) => ({
    portfolio: "main",
    broker: "manual",
    shares,
    avgCost: 300,
    currency,
    dateAcquired: undefined,
    costFxRate: undefined,
    costFxCurrency: undefined,
  });
  const rowWith = (ticker: string, sharesList: number[], mergedLots?: Record<string, string[]>): TickerRecord => ({
    metadata: hydrateTickerMetadata({
      ticker,
      exchange,
      currency,
      portfolios: ["main"],
      positions: sharesList.map(makeLot),
      ...(mergedLots ? { mergedLots } : {}),
    }),
  });
  const fp5 = lotFingerprint(makeLot(5));

  // Start with [10] locally and NO pre-seeded baseline: accept [10] through the running controller first,
  // so `this.baseline` holds the live in-memory collected payload (including undefined optional keys).
  const dbPath = createTempDbPath("sync-same-controller-baseline-digest-retry");
  const initial = new AppPersistence(dbPath);
  try {
    await new TickerRepository(initial.tickers).saveTicker(rowWith(symbol, [10]));
  } finally {
    initial.close();
  }

  let revision = 0;
  let cloud: SyncSnapshot | null = null;
  const extractTickers = (snapshot: SyncSnapshot) => (
    snapshot.contributors[coreCollectionsSyncContributor.id]!.payload as { tickers: TickerMetadata[] }
  ).tickers;
  const proposals: TickerMetadata[][] = [];
  let rejectNextPush = false;
  const transport: SyncTransport = {
    id: "same-controller-digest-retry",
    isAvailable: () => true,
    pullSnapshot: async () => (cloud
      ? { snapshot: structuredClone(cloud), revision, updatedAt: cloud.createdAt }
      : { snapshot: null, revision: null, updatedAt: null }),
    pushSnapshot: async (proposal, options) => {
      expect(options?.baseRevision).toBe(revision);
      const tickers = structuredClone(extractTickers(proposal));
      if (rejectNextPush) {
        proposals.push(tickers);
        rejectNextPush = false;
        throw new Error("rejected before accepting upload");
      }
      if (revision > 0) proposals.push(tickers);
      cloud = asServed(proposal);
      return { revision: ++revision, updatedAt: proposal.createdAt };
    },
  };

  // Session 1 (running controller):
  // 1) Accept [10] through the running controller (live in-memory baseline contains undefined optional fields).
  // 2) In that SAME running controller, buy native [2, 5], pull [10, 5] with B:[5, 5] (1 live, 1 sold), and reject push.
  {
    const persistence = new AppPersistence(dbPath);
    const config = createDefaultConfig(":memory:");
    config.portfolios = [{ id: "main", name: "Main", currency }];
    const tickerRepository = new TickerRepository(persistence.tickers);
    const baselineStore = createSyncBaselineStore(persistence.pluginState);
    let state = createInitialState(config);
    state.tickers = new Map((await tickerRepository.loadAllTickers()).map((row) => [row.metadata.ticker, row]));
    const controller = new CloudSyncController();
    const stop = controller.setRuntime({
      getState: () => state,
      dispatch: (action) => { state = appReducer(state, action); },
      tickerRepository,
      baselineStore,
      getContributors: () => [{ pluginId: "core", contributor: coreCollectionsSyncContributor }],
      getTransport: () => ({ pluginId: "test", transport }),
    });
    try {
      await controller.requestSync({ reason: "startup" });
      expect(controller.getStatus().phase).toBe("synced");
      expect(revision).toBe(1);

      // Buy native [2, 5] in the same running controller.
      const localWithNative = rowWith(symbol, [10, 2, 5]);
      await tickerRepository.saveTicker(localWithNative);
      state = appReducer(state, {
        type: "SET_TICKERS",
        tickers: new Map([[symbol, localWithNative]]),
      });

      // Peer pulls [10, 5] with B:[5, 5] (1 live + 1 sold); reject this push so pending memo is saved against
      // the in-memory accepted [10] baseline.
      revision += 1;
      cloud = remoteSnapshot(
        coreCollectionsSyncContributor.id,
        structuredClone(collectionsPayload([rowWith(symbol, [10, 5], { [aliasB]: [fp5, fp5] })])),
        "2026-12-17T01:00:00.000Z",
      );
      rejectNextPush = true;
      await controller.requestSync({ reason: "state-change" });
      expect(controller.getStatus().phase).toBe("error");
      expect(proposals).toHaveLength(1);
    } finally {
      stop();
      persistence.close();
    }
  }

  const diskAfterReject = await readDiskTickers(dbPath);
  for (const rows of [proposals[0]!, diskAfterReject]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 2, 5]);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }

  // Session 2: reopen SQLite (baseline is loaded from persisted JSON without undefined keys) and retry the
  // exact unchanged [10, 5], B:[5, 5] snapshot. Pending memo must match the persisted baseline so B stays at 1.
  const retryRun = await runCollectionSyncSession(dbPath, currency, transport);
  expect(retryRun.statuses[0]!.phase).toBe("synced");
  expect(proposals).toHaveLength(2);
  const diskAfterRetry = await readDiskTickers(dbPath);
  for (const rows of [proposals[0]!, diskAfterReject, proposals[1]!, diskAfterRetry, extractTickers(cloud!)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 2, 5]);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5]);
  }

  // Session 3: replay B:[5, 5] must skip the 1 sold copy and add the genuine remaining 5 -> 22 shares (not 17).
  revision += 1;
  cloud = remoteSnapshot(
    coreCollectionsSyncContributor.id,
    structuredClone(collectionsPayload([rowWith(aliasB, [5, 5])])),
    "2026-12-17T02:00:00.000Z",
  );
  const afterReplay = await runCollectionSyncSession(dbPath, currency, transport);
  expect(afterReplay.statuses[0]!.phase).toBe("synced");
  for (const rows of [await readDiskTickers(dbPath), extractTickers(cloud!)]) {
    const listing = rows.find((row) => row.ticker === symbol)!;
    expect(listing.positions.map((lot) => lot.shares)).toEqual([10, 2, 5, 5]);
    expect(rows.flatMap((row) => row.positions).reduce((sum, lot) => sum + lot.shares, 0)).toBe(22);
    expect(listing.mergedLots?.[aliasB]).toEqual([fp5, fp5]);
  }
});

/** Minimal two-device harness for manual-lot conflict, adoption checkpoint, and resolution tests. */
function createManualLotSyncHarness() {
  let cloudSnapshot: SyncSnapshot | null = null;
  let revision = 0;
  let rejected = 0;

  const makeDevice = (name: string, options?: {
    accountId?: () => string | null | undefined;
    sessionIdentity?: () => object | null;
    useWorkspaceStore?: boolean;
  }) => {
    const dbPath = createTempDbPath(`sync-manual-lot-${name}`);
    let persistence = new AppPersistence(dbPath);
    let state = createInitialState(createDefaultConfig(":memory:"));
    let controller = new CloudSyncController();
    let afterSave: ((row: TickerRecord) => Promise<void>) | undefined;
    let beforeSave: ((row: TickerRecord) => Promise<void>) | undefined;
    let beforeDelete: ((symbol: string) => Promise<void>) | undefined;
    let afterPush: (() => void) | undefined;
    let beforePush: (() => Promise<void>) | undefined;
    let beforePull: (() => Promise<void>) | undefined;
    let onRejected: (() => void) | undefined;

    // Reserve on the client before yielding to a hook, like the desktop RPC repository.
    // The backing SQLite repository owns a separate queue. After-save edits may use the same symbol.
    const openRepository = () => {
      const storage = new TickerRepository(persistence.tickers);
      const client = {
        loadAllTickers: storage.loadAllTickers.bind(storage),
        loadTicker: storage.loadTicker.bind(storage),
        storedTickers: () => storage.storedTickers(),
        createTicker: storage.createTicker.bind(storage),
        async saveTicker(row: TickerRecord): Promise<void> {
          await runTickerWrite(client, row.metadata.ticker, async () => {
            await beforeSave?.(row);
            await storage.saveTicker(row);
          });
          const hook = afterSave;
          afterSave = undefined;
          await hook?.(row);
        },
        deleteTicker(symbol: string): Promise<void> {
          return runTickerWrite(client, symbol, async () => {
            await beforeDelete?.(symbol);
            await storage.deleteTicker(symbol);
          });
        },
      };
      return client;
    };
    let repository = openRepository();
    const connect = () => {
      const transport: SyncTransport = {
        id: "test-cloud",
        isAvailable: () => true,
        pullSnapshot: async () => {
          const hook = beforePull;
          beforePull = undefined;
          await hook?.();
          return {
            snapshot: cloudSnapshot ? structuredClone(cloudSnapshot) : null,
            revision: cloudSnapshot ? revision : null,
            updatedAt: cloudSnapshot?.createdAt ?? null,
          };
        },
        pushSnapshot: async (proposal, pushOpts) => {
          const hook = beforePush;
          beforePush = undefined;
          await hook?.();
          if (pushOpts?.baseRevision !== revision) {
            rejected += 1;
            onRejected?.();
            throw new SyncRevisionConflictError();
          }
          cloudSnapshot = structuredClone(proposal);
          revision++;
          const stored = afterPush;
          afterPush = undefined;
          stored?.();
          return { revision, updatedAt: proposal.createdAt };
        },
      };
      const contributors = [coreConfigSyncContributor, coreCollectionsSyncContributor].map((contributor) => ({
        pluginId: "core",
        contributor,
      }));
      controller.setRuntime({
        getState: () => state,
        dispatch: (action) => { state = appReducer(state, action); },
        tickerRepository: repository,
        getContributors: () => contributors,
        getTransport: () => ({ pluginId: "test", transport }),
        baselineStore: createSyncBaselineStore(persistence.pluginState),
        ...(options?.useWorkspaceStore ? { workspaceStore: createAccountWorkspaceStore(persistence.pluginState) } : {}),
        ...(options?.accountId ? { getAccountId: options.accountId } : {}),
        ...(options?.sessionIdentity ? { getSessionIdentity: options.sessionIdentity } : {}),
      });
    };
    connect();

    return {
      get state() { return state; },
      get controller() { return controller; },
      setAfterSave(fn: ((row: TickerRecord) => Promise<void>) | undefined) { afterSave = fn; },
      setBeforeSave(fn: ((row: TickerRecord) => Promise<void>) | undefined) { beforeSave = fn; },
      setBeforeDelete(fn: ((symbol: string) => Promise<void>) | undefined) { beforeDelete = fn; },
      setAfterPush(fn: () => void) { afterPush = fn; },
      setBeforePush(fn: (() => Promise<void>) | undefined) { beforePush = fn; },
      setBeforePull(fn: (() => Promise<void>) | undefined) { beforePull = fn; },
      setOnRejected(fn: (() => void) | undefined) { onRejected = fn; },
      configure(update: (config: AppState["config"]) => AppState["config"]) {
        state = appReducer(state, { type: "SET_CONFIG", config: update(state.config) });
      },
      async saveRow(record: TickerRecord) {
        const copy = structuredClone(record);
        await repository.saveTicker(copy);
        const next = new Map(state.tickers);
        next.set(copy.metadata.ticker, copy);
        state = appReducer(state, { type: "SET_TICKERS", tickers: next });
      },
      async setTickers(records: readonly TickerRecord[]) {
        const next = new Map(records.map((record) => [record.metadata.ticker, structuredClone(record)]));
        for (const symbol of state.tickers.keys()) {
          if (!next.has(symbol)) await repository.deleteTicker(symbol);
        }
        for (const row of next.values()) await repository.saveTicker(row);
        state = appReducer(state, { type: "SET_TICKERS", tickers: next });
      },
      sync: () => controller.requestSync({ reason: "test" }),
      async restart() {
        const savedConfig = structuredClone({ ...normalizeConfigForSave(state.config) });
        controller.clearRuntime();
        persistence.close();
        persistence = new AppPersistence(dbPath);
        repository = openRepository();
        state = createInitialState(normalizeLoadedConfig(savedConfig, ":memory:").config);
        state = {
          ...state,
          tickers: new Map((await repository.loadAllTickers()).map((row) => [row.metadata.ticker, row])),
        };
        controller = new CloudSyncController();
        connect();
      },
      async diskTickers() {
        return new TickerRepository(persistence.tickers).loadAllTickers();
      },
      /** Writes a stored row as text, or reads it. */
      storedRow(symbol: string, text?: string): string | undefined {
        const db = new Database(dbPath);
        try {
          if (text !== undefined) db.query("UPDATE tickers SET metadata = ? WHERE symbol = ?").run(text, symbol);
          return db.query<{ metadata: string }, [string]>("SELECT metadata FROM tickers WHERE symbol = ?").get(symbol)?.metadata;
        } finally {
          db.close();
        }
      },
      forgetMemos() { createSyncBaselineStore(persistence.pluginState).saveMemos!({}); },
      setAside: () => persistence.pluginState.get("core.sync", "unreadable-listings")?.value,
      /** The next `count` writes that have to be on disk at once are refused, as while another program holds the database. */
      refuseStrictWrites(count: number) {
        const { pluginState } = persistence;
        const save = pluginState.setManyStrict.bind(pluginState);
        pluginState.setManyStrict = (entries) => {
          if (count-- > 0) throw new Error("database is locked");
          save(entries);
        };
      },
      /** The app is killed before the write of its sync history after the next `count`. */
      stopAtHistoryWrite(count: number) {
        const { pluginState } = persistence;
        const setMany = pluginState.setMany.bind(pluginState);
        pluginState.setMany = (...entries) => {
          if (count-- <= 0) {
            controller.clearRuntime();
            throw new Error("stopped");
          }
          setMany(...entries);
        };
      },
      /** The app opened with nothing in it: reading its rows failed at startup. */
      dropView() { state = { ...state, tickers: new Map() }; },
      async showStoredRows() {
        const rows = await repository.loadAllTickers();
        state = appReducer(state, { type: "SET_TICKERS", tickers: new Map(rows.map((row) => [row.metadata.ticker, row])) });
      },
      close() {
        controller.clearRuntime();
        persistence.close();
      },
    };
  };

  return {
    makeDevice,
    get revision() { return revision; },
    get rejected() { return rejected; },
    get snapshot() { return cloudSnapshot; },
  };
}

test("manual-lot sync converges one-sided reordered edits and complete-snapshot omissions silently", async () => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const lot1 = { portfolio: "main", broker: "manual", shares: 20, avgCost: 19, currency: "USD" };
    const lot2 = { portfolio: "main", broker: "manual", shares: 5, avgCost: 19, currency: "USD" };
    const edited1 = { ...lot1, shares: 70 };
    await a.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lot1, lot2] })]);
    await a.sync();
    await b.sync();

    // Locally reordering identical lots must not overwrite a peer edit.
    await a.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lot2, lot1] })]);
    await b.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [edited1, lot2] })]);
    await b.sync();
    await a.sync();
    expect(a.controller.getManualLotConflict()).toBeNull();
    expect(a.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares).sort((x, y) => x - y)).toEqual([5, 70]);

    // Complete snapshot omitting a sold row deletes the unchanged local manual lot across view and SQLite.
    await b.setTickers([]);
    await b.sync();
    await a.sync();
    await b.sync();
    expect(a.controller.getManualLotConflict()).toBeNull();
    expect(a.state.tickers.get("LOT")?.metadata.positions ?? []).toEqual([]);
    expect((await a.diskTickers()).flatMap((row) => row.metadata.positions)).toEqual([]);
  } finally {
    a.close();
    b.close();
  }
});

test.each(["keep-local", "use-cloud", "keep-both"] as const)("concurrent manual-lot edits pause safely and converge idempotently on %s", async (choice) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const shared = { portfolio: "main", broker: "manual", shares: 20, avgCost: 19, currency: "USD" };
    const buyA = {
      portfolio: "main", broker: "manual", shares: 4, avgCost: 98, currency: "USD",
      priceBasis: "percent-of-par" as const, costFxRate: 1.1, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const buyB = {
      portfolio: "main", broker: "manual", shares: 9, avgCost: 99, currency: "USD",
      priceBasis: "percent-of-par" as const, costFxRate: 1.15, costFxCurrency: "EUR",
      costFxSource: "close" as const, costFxDate: "2026-03-04",
    };
    const growthLot = { portfolio: "growth", broker: "manual", shares: 15, avgCost: 30, currency: "USD" };
    const withGrowth = (config: AppState["config"]) => ({
      ...config,
      portfolios: [...config.portfolios, { id: "growth", name: "Growth", currency: "USD" }],
    });
    a.configure(withGrowth);
    b.configure(withGrowth);
    await a.setTickers([createTestTicker("NOTE", "Treasury", { assetCategory: "BOND", portfolios: ["main", "growth"], positions: [shared, growthLot] })]);
    await a.sync();
    await b.sync();

    await a.setTickers([createTestTicker("NOTE", "Treasury", { assetCategory: "BOND", portfolios: ["main", "growth"], positions: [shared, buyA, growthLot] })]);
    await b.setTickers([createTestTicker("NOTE", "Treasury", { assetCategory: "BOND", portfolios: ["main", "growth"], positions: [shared, buyB, growthLot] })]);
    await b.sync();
    const revBefore = env.revision;
    await a.sync();

    const conflict = a.controller.getManualLotConflict();
    expect(conflict).not.toBeNull();
    expect(a.controller.getStatus().phase).toBe("conflict");
    expect(conflict!.scopes).toHaveLength(1);
    expect(conflict!.scopes[0]).toMatchObject({ portfolioId: "main", ticker: "NOTE" });
    const preview = conflict!.scopes[0]!.resultLots[choice]!;
    expect(preview).toBeDefined();
    expect(env.revision).toBe(revBefore);

    // Dismiss and re-poll: inputs and cloud remain untouched; reopen restores prompt.
    a.controller.dismissManualLotConflict(conflict!.id);
    await a.sync();
    await a.controller.flush();
    expect(a.controller.getManualLotConflict()?.dismissed).toBe(true);
    expect(env.revision).toBe(revBefore);
    a.controller.reopenManualLotConflict();
    expect(a.controller.getManualLotConflict()?.dismissed).toBe(false);

    const res = await a.controller.resolveManualLotConflict(conflict!.id, choice);
    expect(res).toEqual({ ok: true, status: "applied" });
    await b.sync();
    const settledRev = env.revision;
    await a.sync();
    await b.sync();
    expect(env.revision).toBe(settledRev);

    const expectedMain = choice === "keep-local" ? [4, 20] : choice === "use-cloud" ? [9, 20] : [4, 9, 20];
    for (const dev of [a, b]) {
      const lots = dev.state.tickers.get("NOTE")!.metadata.positions;
      const mainLots = lots.filter((lot) => lot.portfolio === "main");
      expect(mainLots.map((lot) => lot.shares).sort((x, y) => x - y)).toEqual(expectedMain);
      expect(mainLots).toEqual(preview);
      expect(lots.filter((lot) => lot.portfolio === "growth").map((lot) => lot.shares)).toEqual([15]);
      if (choice === "keep-local" || choice === "keep-both") {
        expect(mainLots.find((lot) => lot.shares === 4)).toMatchObject({ priceBasis: "percent-of-par", costFxSource: "manual" });
      }
      if (choice === "use-cloud" || choice === "keep-both") {
        expect(mainLots.find((lot) => lot.shares === 9)).toMatchObject({
          priceBasis: "percent-of-par", costFxSource: "close", costFxDate: "2026-03-04",
        });
      }
    }
  } finally {
    a.close();
    b.close();
  }
});

test.each([
  { sanitized: false, choice: "keep-local" as const },
  { sanitized: false, choice: "use-cloud" as const },
  { sanitized: true, choice: "keep-local" as const },
  { sanitized: true, choice: "use-cloud" as const },
])("remote broker profile removal preserves unsynced manual lot until resolved (sanitized=$sanitized, choice=$choice)", async ({ sanitized, choice }) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  const brokerBook = "broker:flex-1:demo";
  try {
    const withBroker = (config: AppState["config"]) => ({
      ...config,
      brokerInstances: [{ id: "flex-1", label: "Flex", brokerType: "ibkr", config: {} }],
      portfolios: [...config.portfolios, {
        id: brokerBook, name: "Flex Demo", currency: "USD", brokerId: "ibkr",
        brokerInstanceId: "flex-1", brokerAccountId: "demo", lastSyncedAt: 100,
      }],
    });
    const sharedLot = { portfolio: "main", broker: "manual", shares: 10, avgCost: 20, currency: "USD" };
    const importedLot = { portfolio: brokerBook, broker: "ibkr", shares: 103, brokerInstanceId: "flex-1" };
    const owner = sanitized ? b : a;
    owner.configure(withBroker);
    await owner.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main", brokerBook], positions: [sharedLot, importedLot] })]);
    await owner.sync();
    await (sanitized ? a : b).sync();

    const manualPurchase = { portfolio: brokerBook, broker: "manual", shares: 6, avgCost: 19, currency: "USD" };
    const { brokerInstanceId: _stripped, ...wireImport } = importedLot;
    await a.setTickers([
      createTestTicker("LOT", "LOT", { portfolios: ["main", brokerBook], positions: [sharedLot, sanitized ? wireImport : importedLot] }),
      createTestTicker("MANUAL", "MANUAL", { portfolios: [brokerBook], positions: [manualPurchase] }),
    ]);

    b.configure((config) => ({
      ...config,
      brokerInstances: [],
      portfolios: config.portfolios.filter((portfolio) => portfolio.id !== brokerBook),
    }));
    await b.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [sharedLot] })]);
    await b.sync();
    await a.sync();

    const conflict = a.controller.getManualLotConflict();
    expect(conflict).not.toBeNull();
    expect(conflict!.scopes[0]).toMatchObject({ kind: "removed-portfolio", portfolioId: brokerBook, ticker: "MANUAL" });
    expect(a.state.config.brokerInstances).toHaveLength(1);
    expect(a.state.tickers.get("MANUAL")?.metadata.positions).toHaveLength(1);

    const resolved = await a.controller.resolveManualLotConflict(conflict!.id, choice);
    expect(resolved).toEqual({ ok: true, status: "applied" });
    await b.sync();
    await a.sync();
    await b.sync();

    for (const dev of [a, b]) {
      expect(dev.state.config.brokerInstances).toEqual([]);
      const portfolio = dev.state.config.portfolios.find((entry) => entry.id === brokerBook);
      const hasImports = [...dev.state.tickers.values()].some((row) =>
        row.metadata.positions.some((lot) => lot.broker !== "manual"),
      );
      expect(hasImports).toBe(false);
      if (choice === "keep-local") {
        expect(portfolio).toBeDefined();
        expect(portfolio?.brokerId).toBeUndefined();
        expect(portfolio?.brokerInstanceId).toBeUndefined();
        expect(dev.state.tickers.get("MANUAL")?.metadata.positions.map((lot) => lot.shares)).toEqual([6]);
      } else {
        expect(portfolio).toBeUndefined();
        expect(dev.state.tickers.get("MANUAL")?.metadata.positions ?? []).toEqual([]);
      }
    }
  } finally {
    a.close();
    b.close();
  }
});

test.each(["none", "save", "restart"] as const)("rejected CAS push tracks immutable adoption checkpoint across late edits (%s)", async (late) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const initial = { portfolio: "main", broker: "manual", shares: 30, avgCost: 19, currency: "USD" };
    const peer1 = { ...initial, shares: 60 };
    const peer2 = { ...initial, shares: 80 };
    const other = { portfolio: "main", broker: "manual", shares: 7, avgCost: 19, currency: "USD" };
    const lateLocal = { ...initial, shares: late === "save" ? 30 : 100 };

    await a.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [initial] })]);
    await a.sync();
    await b.sync();

    await a.setTickers([
      createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [initial] }),
      createTestTicker("OTHER", "OTHER", { portfolios: ["main"], positions: [other] }),
    ]);
    await b.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [peer1] })]);
    await b.sync();

    if (late === "save") {
      a.setAfterSave(async () => {
        await a.setTickers([
          createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lateLocal] }),
          createTestTicker("OTHER", "OTHER", { portfolios: ["main"], positions: [other] }),
        ]);
      });
    }
    a.setBeforePush(async () => {
      await b.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [peer2] })]);
      await b.sync();
      if (late === "restart") {
        await a.setTickers([
          createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lateLocal] }),
          createTestTicker("OTHER", "OTHER", { portfolios: ["main"], positions: [other] }),
        ]);
      }
    });
    if (late === "restart") a.setOnRejected(() => a.controller.clearRuntime());

    await a.sync();
    expect(env.rejected).toBe(1);

    if (late === "none") {
      await b.sync();
      expect(a.controller.getManualLotConflict()).toBeNull();
      expect(a.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares)).toEqual([80]);
      expect(a.state.tickers.get("OTHER")?.metadata.positions.map((lot) => lot.shares)).toEqual([7]);
      expect(b.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares)).toEqual([80]);
      expect(b.state.tickers.get("OTHER")?.metadata.positions.map((lot) => lot.shares)).toEqual([7]);
    } else {
      if (late === "restart") {
        await a.restart();
        await a.sync();
      }
      const conflict = a.controller.getManualLotConflict();
      expect(conflict).not.toBeNull();
      expect(conflict!.scopes).toHaveLength(1);
      expect(conflict!.scopes[0]).toMatchObject({ ticker: "LOT", portfolioId: "main" });
      const res = await a.controller.resolveManualLotConflict(conflict!.id, "keep-local");
      expect(res).toEqual({ ok: true, status: "applied" });
      await b.sync();
      expect(b.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares)).toEqual([lateLocal.shares]);
      expect(b.state.tickers.get("OTHER")?.metadata.positions.map((lot) => lot.shares)).toEqual([7]);
    }
  } finally {
    a.close();
    b.close();
  }
});

test("stale manual-lot conflict choices are rejected after local edits, newer cloud revisions, or account switches", async () => {
  const env = createManualLotSyncHarness();
  let currentAccount: string | null = "acct-1";
  let session: object | null = { id: "s1" };
  const a = env.makeDevice("a", {
    accountId: () => currentAccount,
    sessionIdentity: () => session,
    useWorkspaceStore: true,
  });
  const b = env.makeDevice("b");
  try {
    const base = { portfolio: "main", broker: "manual", shares: 10, avgCost: 19, currency: "USD" };
    await a.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [base] })]);
    await a.sync();
    await b.sync();

    await a.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 12 }] })]);
    await b.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 14 }] })]);
    await b.sync();
    await a.sync();

    const conflict1 = a.controller.getManualLotConflict()!;
    expect(conflict1).not.toBeNull();

    // 1. Stale after local edit.
    await a.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 16 }] })]);
    const staleLocal = await a.controller.resolveManualLotConflict(conflict1.id, "use-cloud");
    expect(staleLocal.ok).toBe(false);
    if (!staleLocal.ok) expect(staleLocal.reason).toBe("stale");
    expect(a.state.tickers.get("LOT")?.metadata.positions[0]?.shares).toBe(16);

    const conflict2 = a.controller.getManualLotConflict()!;
    expect(conflict2.id).not.toBe(conflict1.id);

    // 2. Stale after newer cloud revision.
    await b.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 18 }] })]);
    await b.sync();
    const revBefore = env.revision;
    const staleRemote = await a.controller.resolveManualLotConflict(conflict2.id, "keep-local");
    expect(staleRemote.ok).toBe(false);
    if (!staleRemote.ok) expect(staleRemote.reason).toBe("stale");
    expect(env.revision).toBe(revBefore);

    const conflict3 = a.controller.getManualLotConflict()!;
    expect(conflict3.remoteRevision).toBe(revBefore);

    // 3. Stale after account switch (even before resetAccount is called, live account mismatch blocks writes).
    a.controller.dismissManualLotConflict(conflict3.id);
    currentAccount = "acct-2";
    session = { id: "s2" };
    const staleAccount = await a.controller.resolveManualLotConflict(conflict3.id, "keep-local");
    expect(staleAccount.ok).toBe(false);
    if (!staleAccount.ok) expect(staleAccount.reason).toBe("account-changed");
    expect(a.controller.getStatus().phase).not.toBe("conflict");
    expect(a.controller.getManualLotConflict()).toBeNull();
    expect(env.revision).toBe(revBefore);
  } finally {
    a.close();
    b.close();
  }
});

test("failed ticker write during pull never rolls back or deletes peer edits after restart (agreed, fresh, and partial multi-row)", async () => {
  // Case A: agreed [4], peer pushes [9], saveTicker fails before persisting [9], immediate restart.
  {
    const env = createManualLotSyncHarness();
    const a = env.makeDevice("a");
    const b = env.makeDevice("b");
    try {
      const lot4 = { portfolio: "main", broker: "manual", shares: 4, avgCost: 19, currency: "USD" };
      const lot9 = { ...lot4, shares: 9 };
      await a.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lot4] })]);
      await a.sync();
      await b.sync();

      await b.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lot9] })]);
      await b.sync();

      a.setBeforeSave(async (row) => {
        if (row.metadata.ticker === "LOT") throw new Error("disk write failed");
      });
      await a.sync();
      expect(a.controller.getStatus().phase).toBe("error");

      // Immediate restart before any retry: SQLite still holds [4], cloud holds [9].
      a.setBeforeSave(undefined);
      await a.restart();
      expect(a.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares)).toEqual([4]);
      await a.sync();
      await b.sync();
      expect(a.controller.getManualLotConflict()).toBeNull();
      expect(a.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares)).toEqual([9]);
      expect(b.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares)).toEqual([9]);
    } finally {
      a.close();
      b.close();
    }
  }

  // Case B: fresh receiver with no row fails saveTicker on first pull [9], restarts -> must NOT delete cloud [9].
  {
    const env = createManualLotSyncHarness();
    const a = env.makeDevice("a");
    const b = env.makeDevice("b");
    try {
      const lot9 = { portfolio: "main", broker: "manual", shares: 9, avgCost: 19, currency: "USD" };
      await b.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lot9] })]);
      await b.sync();

      a.setBeforeSave(async (row) => {
        if (row.metadata.ticker === "LOT") throw new Error("disk write failed");
      });
      await a.sync();
      expect(a.controller.getStatus().phase).toBe("error");

      a.setBeforeSave(undefined);
      await a.restart();
      expect(a.state.tickers.size).toBe(0);
      await a.sync();
      await b.sync();
      expect(a.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares)).toEqual([9]);
      expect(b.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares)).toEqual([9]);
    } finally {
      a.close();
      b.close();
    }
  }

  // Case C: partial multi-row save (LOT1 saved, LOT2 fails) + restart must adopt LOT2 instead of rolling LOT2 back.
  {
    const env = createManualLotSyncHarness();
    const a = env.makeDevice("a");
    const b = env.makeDevice("b");
    try {
      const base = (shares: number) => ({ portfolio: "main", broker: "manual", shares, avgCost: 19, currency: "USD" });
      await a.setTickers([
        createTestTicker("LOT1", "LOT1", { portfolios: ["main"], positions: [base(4)] }),
        createTestTicker("LOT2", "LOT2", { portfolios: ["main"], positions: [base(10)] }),
      ]);
      await a.sync();
      await b.sync();

      await b.setTickers([
        createTestTicker("LOT1", "LOT1", { portfolios: ["main"], positions: [base(9)] }),
        createTestTicker("LOT2", "LOT2", { portfolios: ["main"], positions: [base(20)] }),
      ]);
      await b.sync();

      a.setBeforeSave(async (row) => {
        if (row.metadata.ticker === "LOT2") throw new Error("disk write failed on second row");
      });
      await a.sync();
      expect(a.controller.getStatus().phase).toBe("error");

      a.setBeforeSave(undefined);
      await a.restart();
      expect(a.state.tickers.get("LOT1")?.metadata.positions.map((lot) => lot.shares)).toEqual([9]);
      expect(a.state.tickers.get("LOT2")?.metadata.positions.map((lot) => lot.shares)).toEqual([10]);
      await a.sync();
      await b.sync();
      expect(a.state.tickers.get("LOT1")?.metadata.positions.map((lot) => lot.shares)).toEqual([9]);
      expect(a.state.tickers.get("LOT2")?.metadata.positions.map((lot) => lot.shares)).toEqual([20]);
      expect(b.state.tickers.get("LOT2")?.metadata.positions.map((lot) => lot.shares)).toEqual([20]);
    } finally {
      a.close();
      b.close();
    }
  }
});

test("intervening local purchase during config cleanup is never erased by a stale preflight plan", async () => {
  // Case A: local buys LOT [2] while config cleanup removes an unrelated broker profile; peer changed LOT [4]->[9].
  {
    const env = createManualLotSyncHarness();
    const a = env.makeDevice("a");
    const b = env.makeDevice("b");
    const brokerBook = "broker:flex-1:demo";
    try {
      const withBroker = (config: AppState["config"]) => ({
        ...config,
        brokerInstances: [{ id: "flex-1", label: "Flex", brokerType: "ibkr", config: {} }],
        portfolios: [...config.portfolios, {
          id: brokerBook, name: "Flex Demo", currency: "USD", brokerId: "ibkr",
          brokerInstanceId: "flex-1", brokerAccountId: "demo", lastSyncedAt: 100,
        }],
      });
      const lot4 = { portfolio: "main", broker: "manual", shares: 4, avgCost: 19, currency: "USD" };
      const lot2 = { portfolio: "main", broker: "manual", shares: 2, avgCost: 19, currency: "USD" };
      const lot9 = { portfolio: "main", broker: "manual", shares: 9, avgCost: 19, currency: "USD" };
      const imp = { portfolio: brokerBook, broker: "ibkr", shares: 50, brokerInstanceId: "flex-1" };
      a.configure(withBroker);
      await a.setTickers([
        createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lot4] }),
        createTestTicker("IMP", "IMP", { portfolios: [brokerBook], positions: [imp] }),
      ]);
      await a.sync();
      await b.sync();

      // B removes broker profile and edits LOT [4]->[9].
      b.configure((config) => ({
        ...config,
        brokerInstances: [],
        portfolios: config.portfolios.filter((entry) => entry.id !== brokerBook),
      }));
      await b.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lot9] })]);
      await b.sync();

      // During config cleanup's deleteTicker(IMP), user buys LOT [2] locally -> LOT becomes [4, 2].
      let injected = false;
      a.setBeforeDelete(async (symbol) => {
        if (symbol !== "IMP" || injected) return;
        injected = true;
        await a.saveRow(createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [lot4, lot2] }));
      });

      await a.sync();
      // LOT [4, 2] vs cloud [9] is a real conflict: [2] must NOT be silently erased!
      expect(a.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares).sort((x, y) => x - y)).toEqual([2, 4]);
      expect(a.controller.getManualLotConflict()).not.toBeNull();
    } finally {
      a.close();
      b.close();
    }
  }

  // Case B: local adds a manual lot to the removed portfolio itself while config cleanup is removing an imported row.
  {
    const env = createManualLotSyncHarness();
    const a = env.makeDevice("a");
    const b = env.makeDevice("b");
    const brokerBook = "broker:flex-1:demo";
    try {
      const withBroker = (config: AppState["config"]) => ({
        ...config,
        brokerInstances: [{ id: "flex-1", label: "Flex", brokerType: "ibkr", config: {} }],
        portfolios: [...config.portfolios, {
          id: brokerBook, name: "Flex Demo", currency: "USD", brokerId: "ibkr",
          brokerInstanceId: "flex-1", brokerAccountId: "demo", lastSyncedAt: 100,
        }],
      });
      const imp = { portfolio: brokerBook, broker: "ibkr", shares: 50, brokerInstanceId: "flex-1" };
      const manualNew = { portfolio: brokerBook, broker: "manual", shares: 6, avgCost: 19, currency: "USD" };
      a.configure(withBroker);
      await a.setTickers([createTestTicker("IMP", "IMP", { portfolios: [brokerBook], positions: [imp] })]);
      await a.sync();
      await b.sync();

      b.configure((config) => ({
        ...config,
        brokerInstances: [],
        portfolios: config.portfolios.filter((entry) => entry.id !== brokerBook),
      }));
      await b.setTickers([]);
      await b.sync();

      let injected = false;
      a.setBeforeDelete(async (symbol) => {
        if (symbol !== "IMP" || injected) return;
        injected = true;
        await a.saveRow(createTestTicker("NEWMAN", "NEWMAN", { portfolios: [brokerBook], positions: [manualNew] }));
      });

      await a.sync();
      expect(a.state.tickers.get("NEWMAN")?.metadata.positions.map((lot) => lot.shares)).toEqual([6]);
      expect(a.controller.getManualLotConflict()).not.toBeNull();
    } finally {
      a.close();
      b.close();
    }
  }
});

test("third sanitized receiver missing intermediate profile removal strips stale imports and honours incoming detached manual holdings", async () => {
  const brokerBook = "broker:flex-1:demo";
  const withBroker = (config: AppState["config"]) => ({
    ...config,
    brokerInstances: [{ id: "flex-1", label: "Flex", brokerType: "ibkr", config: {} }],
    portfolios: [...config.portfolios, {
      id: brokerBook, name: "Flex Demo", currency: "USD", brokerId: "ibkr",
      brokerInstanceId: "flex-1", brokerAccountId: "demo", lastSyncedAt: 100,
    }],
  });
  const imported = { portfolio: brokerBook, broker: "ibkr", shares: 103, brokerInstanceId: "flex-1" };
  const manualY = { portfolio: brokerBook, broker: "manual", shares: 7, avgCost: 22, currency: "USD" };
  const manualZ = { portfolio: brokerBook, broker: "manual", shares: 11, avgCost: 25, currency: "USD" };

  // Case A: C has only imported X in P, misses B's removal, pulls A's detached P + manual Y directly.
  {
    const env = createManualLotSyncHarness();
    const a = env.makeDevice("a");
    const b = env.makeDevice("b");
    const c = env.makeDevice("c");
    try {
      b.configure(withBroker);
      await b.setTickers([createTestTicker("X", "X", { portfolios: [brokerBook], positions: [imported] })]);
      await b.sync();
      await a.sync();
      await c.sync();
      // C is sanitized: no brokerInstanceId on portfolio or position.
      expect(c.state.config.portfolios.find((p) => p.id === brokerBook)?.brokerInstanceId).toBeUndefined();

      // A adds manual Y locally; B removes the profile.
      await a.setTickers([
        ...a.state.tickers.values(),
        createTestTicker("Y", "Y", { portfolios: [brokerBook], positions: [manualY] }),
      ]);
      b.configure((config) => ({
        ...config,
        brokerInstances: [],
        portfolios: config.portfolios.filter((entry) => entry.id !== brokerBook),
      }));
      await b.setTickers([]);
      await b.sync();

      // A pauses, resolves keep-local -> uploads detached P + Y without X or broker instance.
      await a.sync();
      const conflictA = a.controller.getManualLotConflict()!;
      expect(conflictA).not.toBeNull();
      expect(await a.controller.resolveManualLotConflict(conflictA.id, "keep-local")).toEqual({ ok: true, status: "applied" });

      // C comes online directly at A's detached revision: must drop stale import X and adopt detached P + Y!
      await c.sync();
      await a.sync();
      await b.sync();
      expect(c.controller.getManualLotConflict()).toBeNull();
      expect(c.state.config.brokerInstances).toEqual([]);
      expect(c.state.config.portfolios.find((p) => p.id === brokerBook)?.brokerId).toBeUndefined();
      expect(c.state.tickers.get("X")?.metadata.positions ?? []).toEqual([]);
      expect(c.state.tickers.get("Y")?.metadata.positions.map((lot) => lot.shares)).toEqual([7]);
      expect(a.state.tickers.get("X")?.metadata.positions ?? []).toEqual([]);
    } finally {
      a.close();
      b.close();
      c.close();
    }
  }

  // Case B: C also has a local manual lot Z on Y while A uploaded detached P + manual Y -> Use cloud must adopt Y (not []).
  {
    const env = createManualLotSyncHarness();
    const a = env.makeDevice("a");
    const b = env.makeDevice("b");
    const c = env.makeDevice("c");
    try {
      b.configure(withBroker);
      await b.setTickers([createTestTicker("X", "X", { portfolios: [brokerBook], positions: [imported] })]);
      await b.sync();
      await a.sync();
      await c.sync();

      await a.setTickers([
        ...a.state.tickers.values(),
        createTestTicker("Y", "Y", { portfolios: [brokerBook], positions: [manualY] }),
      ]);
      await c.setTickers([
        ...c.state.tickers.values(),
        createTestTicker("Y", "Y", { portfolios: [brokerBook], positions: [manualZ] }),
      ]);
      b.configure((config) => ({
        ...config,
        brokerInstances: [],
        portfolios: config.portfolios.filter((entry) => entry.id !== brokerBook),
      }));
      await b.setTickers([]);
      await b.sync();

      await a.sync();
      const conflictA = a.controller.getManualLotConflict()!;
      expect(await a.controller.resolveManualLotConflict(conflictA.id, "keep-local")).toEqual({ ok: true, status: "applied" });

      // C pulls detached P + Y: C has competing local manual Z on Y -> conflict with cloudLots = [manualY], NOT removed-portfolio [].
      await c.sync();
      const conflictC = c.controller.getManualLotConflict()!;
      expect(conflictC).not.toBeNull();
      expect(conflictC.scopes[0]?.cloudLots.map((lot) => lot.shares)).toEqual([7]);
      expect(await c.controller.resolveManualLotConflict(conflictC.id, "use-cloud")).toEqual({ ok: true, status: "applied" });
      await a.sync();
      expect(c.state.tickers.get("Y")?.metadata.positions.map((lot) => lot.shares)).toEqual([7]);
      expect(a.state.tickers.get("Y")?.metadata.positions.map((lot) => lot.shares)).toEqual([7]);
      expect(c.state.tickers.get("X")?.metadata.positions ?? []).toEqual([]);
    } finally {
      a.close();
      b.close();
      c.close();
    }
  }
});

test("unmigrated suffixed alias lot in a removed portfolio is protected from config cleanup before review", async () => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  const portfolioP = { id: "asia", name: "Asia", currency: "HKD" };
  try {
    const withAsia = (config: AppState["config"]) => ({ ...config, portfolios: [...config.portfolios, portfolioP] });
    a.configure(withAsia);
    b.configure(withAsia);
    const watchCanon = createTestTicker("0700:XHKG", "Tencent", {
      exchange: "HKEX", currency: "HKD", watchlists: ["watchlist"], portfolios: [], positions: [],
    });
    await a.setTickers([watchCanon]);
    await a.sync();
    await b.sync();

    // Local A adds an unsynced manual lot under suffixed alias 0700.HK in portfolio "asia".
    const aliasLot = { portfolio: "asia", broker: "manual", shares: 5, avgCost: 300, currency: "HKD" };
    const aliasRow = createTestTicker("0700.HK", "Tencent", {
      exchange: "HKEX", currency: "HKD", portfolios: ["asia"], positions: [aliasLot],
    });
    await a.setTickers([watchCanon, aliasRow]);

    // Peer B deletes manual portfolio "asia" while retaining 0700:XHKG watchlist row.
    b.configure((config) => ({ ...config, portfolios: config.portfolios.filter((entry) => entry.id !== "asia") }));
    await b.sync();

    await a.sync();
    const conflict = a.controller.getManualLotConflict();
    expect(conflict).not.toBeNull();
    expect(a.state.config.portfolios.some((entry) => entry.id === "asia")).toBe(true);
    expect(a.state.tickers.get("0700.HK")?.metadata.positions.map((lot) => lot.shares)).toEqual([5]);

    const res = await a.controller.resolveManualLotConflict(conflict!.id, "keep-local");
    expect(res).toEqual({ ok: true, status: "applied" });
    await b.sync();
    const allSharesA = [...a.state.tickers.values()].flatMap((row) => row.metadata.positions).map((lot) => lot.shares);
    const allSharesB = [...b.state.tickers.values()].flatMap((row) => row.metadata.positions).map((lot) => lot.shares);
    expect(allSharesA).toEqual([5]);
    expect(allSharesB).toEqual([5]);
  } finally {
    a.close();
    b.close();
  }
});

test("Keep both preserves an explicit peer bond priceBasis correction or withholds Keep both when provenance is ambiguous", async () => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const sharedPerUnit = {
      portfolio: "main", broker: "manual", shares: 1000, avgCost: 98, currency: "USD",
      priceBasis: "per-unit" as const,
    };
    const sharedPercentPar = { ...sharedPerUnit, priceBasis: "percent-of-par" as const };
    const addedA = { portfolio: "main", broker: "manual", shares: 500, avgCost: 99, currency: "USD", priceBasis: "per-unit" as const };
    const addedB = { portfolio: "main", broker: "manual", shares: 200, avgCost: 97, currency: "USD", priceBasis: "percent-of-par" as const };

    await a.setTickers([createTestTicker("NOTE", "Treasury", { assetCategory: "BOND", portfolios: ["main"], positions: [sharedPerUnit] })]);
    await a.sync();
    await b.sync();

    // A adds a distinct lot; B corrects shared lot per-unit -> percent-of-par AND adds another lot.
    await a.setTickers([createTestTicker("NOTE", "Treasury", { assetCategory: "BOND", portfolios: ["main"], positions: [sharedPerUnit, addedA] })]);
    await b.setTickers([createTestTicker("NOTE", "Treasury", { assetCategory: "BOND", portfolios: ["main"], positions: [sharedPercentPar, addedB] })]);
    await b.sync();
    await a.sync();

    const conflict = a.controller.getManualLotConflict()!;
    expect(conflict).not.toBeNull();
    const scope = conflict.scopes[0]!;
    if (scope.choices.includes("keep-both")) {
      // If Keep both is offered, the shared lot's explicit percent-of-par correction from B MUST be preserved!
      expect(scope.combinedLots?.find((lot) => lot.shares === 1000)?.priceBasis).toBe("percent-of-par");
      expect(await a.controller.resolveManualLotConflict(conflict.id, "keep-both")).toEqual({ ok: true, status: "applied" });
      await b.sync();
      expect(a.state.tickers.get("NOTE")?.metadata.positions.find((lot) => lot.shares === 1000)?.priceBasis).toBe("percent-of-par");
    } else {
      // Withholding Keep both when provenance changed on the shared lot is also safe (never silently drops B's correction).
      expect(scope.combinedLots).toBeUndefined();
    }
  } finally {
    a.close();
    b.close();
  }
});

test("failed resolution pull remains retryable and reopenable after reconnecting on unchanged inputs", async () => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const base = { portfolio: "main", broker: "manual", shares: 10, avgCost: 19, currency: "USD" };
    await a.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [base] })]);
    await a.sync();
    await b.sync();

    await a.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 12 }] })]);
    await b.setTickers([createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 14 }] })]);
    await b.sync();
    await a.sync();

    const initialConflict = a.controller.getManualLotConflict()!;
    expect(initialConflict).not.toBeNull();
    expect(initialConflict.dismissed).toBe(false);

    // Transport fails before preflight while resolving.
    a.setBeforePull(async () => { throw new Error("network offline"); });
    const failed = await a.controller.resolveManualLotConflict(initialConflict.id, "keep-local");
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.reason).toBe("sync-failed");

    // Reconnect and poll unchanged inputs, then reopen via status widget / command.
    await a.sync();
    const beforeReopen = a.controller.getManualLotConflict()!;
    expect(beforeReopen).not.toBeNull();
    let notified = 0;
    const stop = a.controller.subscribe(() => { notified += 1; });
    a.controller.reopenManualLotConflict();
    stop();
    const reopened = a.controller.getManualLotConflict()!;
    // Reopening must produce a fresh visible prompt transition so a closed dialog host actually re-opens.
    expect(reopened.dismissed).toBe(false);
    expect(notified).toBeGreaterThan(0);
    expect(reopened).not.toBe(beforeReopen);

    const retried = await a.controller.resolveManualLotConflict(reopened.id, "keep-local");
    expect(retried).toEqual({ ok: true, status: "applied" });
    await b.sync();
    expect(b.state.tickers.get("LOT")?.metadata.positions.map((lot) => lot.shares)).toEqual([12]);
  } finally {
    a.close();
    b.close();
  }
});

test("Review later stays dismissed across unrelated remote revisions, layouts, quotes, and unrelated local edits, reopening only when affected lots change", async () => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const base = { portfolio: "main", broker: "manual", shares: 10, avgCost: 19, currency: "USD" };
    const other = { portfolio: "main", broker: "manual", shares: 5, avgCost: 50, currency: "USD" };
    await a.setTickers([
      createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [base] }),
      createTestTicker("OTHER", "OTHER", { portfolios: ["main"], positions: [other] }),
    ]);
    await a.sync();
    await b.sync();

    await a.setTickers([
      createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 12 }] }),
      createTestTicker("OTHER", "OTHER", { portfolios: ["main"], positions: [other] }),
    ]);
    await b.setTickers([
      createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 14 }] }),
      createTestTicker("OTHER", "OTHER", { portfolios: ["main"], positions: [other] }),
    ]);
    await b.sync();
    await a.sync();

    const conflict = a.controller.getManualLotConflict()!;
    expect(conflict).not.toBeNull();
    a.controller.dismissManualLotConflict(conflict.id);
    expect(a.controller.getManualLotConflict()?.dismissed).toBe(true);

    // 1. Unrelated remote change (theme / layout / OTHER lot) -> new cloud revision, must stay dismissed!
    b.configure((config) => ({ ...config, theme: "green" }));
    await b.setTickers([
      createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 14 }] }),
      createTestTicker("OTHER", "OTHER", { portfolios: ["main"], positions: [{ ...other, shares: 8 }] }),
    ]);
    await b.sync();
    await a.sync();
    expect(a.controller.getManualLotConflict()?.dismissed).toBe(true);

    // 2. A local purchase on a third listing does not conflict.
    await a.setTickers([
      createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 12 }] }),
      createTestTicker("OTHER", "OTHER", { portfolios: ["main"], positions: [other] }),
      createTestTicker("NEW", "NEW", { portfolios: ["main"], positions: [{ ...other, shares: 9 }] }),
    ]);
    await a.sync();
    expect(a.controller.getManualLotConflict()?.dismissed).toBe(true);

    // 3. Stale conflict.id from before those changes must still be rejected by strict exact-input validation!
    const staleAttempt = await a.controller.resolveManualLotConflict(conflict.id, "keep-local");
    expect(staleAttempt.ok).toBe(false);
    if (!staleAttempt.ok) expect(staleAttempt.reason).toBe("stale");

    // 4. Affected lot changes on peer (LOT 14 -> 18) -> MUST reopen (dismissed becomes false)!
    await b.setTickers([
      createTestTicker("LOT", "LOT", { portfolios: ["main"], positions: [{ ...base, shares: 18 }] }),
      createTestTicker("OTHER", "OTHER", { portfolios: ["main"], positions: [{ ...other, shares: 8 }] }),
    ]);
    await b.sync();
    await a.sync();
    expect(a.controller.getManualLotConflict()?.dismissed).toBe(false);
  } finally {
    a.close();
    b.close();
  }
});

function manualRow(symbol: string, ...shares: number[]) {
  return createTestTicker(symbol, symbol, {
    portfolios: ["main"],
    positions: shares.map(count => ({ portfolio: "main", broker: "manual", shares: count, avgCost: 19, currency: "USD" })),
  });
}

for (const recovery of ["retry", "restart", "CAS retry"] as const) {
  test.each(["add", "edit", "new listing"])(`an accepted push with a lost reply confirms one copy on ${recovery} (%s)`, async change => {
    const env = createManualLotSyncHarness();
    const a = env.makeDevice("a");
    const b = env.makeDevice("b");
    try {
      await a.setTickers([manualRow("LOT", 4)]);
      await a.sync();
      const expected = change === "new listing" ? [manualRow("LOT", 4), manualRow("NEW", 9)]
        : [change === "add" ? manualRow("LOT", 4, 9) : manualRow("LOT", 9)];
      await a.setTickers(expected);
      a.setAfterPush(() => {
        if (recovery === "CAS retry") throw new SyncRevisionConflictError();
        throw new Error("reply lost");
      });
      await a.sync();
      if (recovery !== "CAS retry") {
        expect(a.controller.getStatus().phase).toBe("error");
        if (recovery === "restart") await a.restart();
        await a.sync();
      }
      expect(a.controller.getManualLotConflict()).toBeNull();
      expect(a.controller.getStatus().phase).toBe("synced");
      await b.sync();
      for (const device of [a, b]) {
        for (const { metadata } of expected) {
          expect(device.state.tickers.get(metadata.ticker)?.metadata.positions.map(lot => lot.shares))
            .toEqual(metadata.positions.map(lot => lot.shares));
        }
      }
      // A later peer correction must compare against the confirmed push.
      await b.saveRow(manualRow("LOT", 12));
      await b.sync();
      await a.sync();
      expect(a.controller.getStatus().phase).toBe("synced");
      expect(a.state.tickers.get("LOT")?.metadata.positions.map(lot => lot.shares)).toEqual([12]);
    } finally {
      a.close();
      b.close();
    }
  });
}

test.each(["edit", "addition"])("identical independent changes require review only for a distinct combined result (%s)", async kind => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    await a.setTickers([manualRow("LOT", 4)]);
    await a.sync();
    await b.sync();
    const same = kind === "edit" ? manualRow("LOT", 9) : manualRow("LOT", 4, 9);
    await a.saveRow(same);
    await b.saveRow(same);
    await b.sync();
    await a.sync();
    const review = a.controller.getManualLotConflict();
    if (kind === "addition") {
      expect(review?.scopes[0]?.resultLots["keep-both"]?.map(lot => lot.shares)).toEqual([4, 9, 9]);
      expect((await a.controller.resolveManualLotConflict(review!.id, "keep-both")).ok).toBe(true);
    } else {
      expect(review).toBeNull();
    }
    expect(a.controller.getStatus().phase).toBe("synced");
    expect(a.state.tickers.get("LOT")?.metadata.positions.map(lot => lot.shares))
      .toEqual(kind === "edit" ? [9] : [4, 9, 9]);
  } finally {
    a.close();
    b.close();
  }
});

test("Review later reopens for a new conflicting listing and holds when a scope drops out", async () => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    await a.setTickers([manualRow("FIRST", 1), manualRow("SECOND", 1)]);
    await a.sync();
    await b.sync();
    await a.setTickers([manualRow("FIRST", 2), manualRow("SECOND", 2)]);
    await b.saveRow(manualRow("FIRST", 3));
    await b.sync();
    await a.sync();
    a.controller.dismissManualLotConflict(a.controller.getManualLotConflict()!.id);
    await b.saveRow(manualRow("SECOND", 3));
    await b.sync();
    await a.sync();
    const both = a.controller.getManualLotConflict()!;
    expect(both.scopes).toHaveLength(2);
    expect(both.dismissed).toBe(false);
    a.controller.dismissManualLotConflict(both.id);
    await a.saveRow(manualRow("FIRST", 1));
    await a.sync();
    expect(a.controller.getManualLotConflict()).toMatchObject({ dismissed: true, scopes: [{ ticker: "SECOND" }] });
  } finally {
    a.close();
    b.close();
  }
});

test.each([
  { late: "buy", restart: false }, { late: "sell", restart: false }, { late: "buy", restart: true }, { late: "sell", restart: true },
])("a purchase whose push was stored without an answer counts once after a later $late (restart=$restart)", async ({ late, restart }) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const [held, bought, again] = [extraLot("main", 1), extraLot("main", 2), extraLot("main", 3)];
    await a.setTickers([extraRow(held)]);
    await a.sync();
    await b.sync();
    await a.sync();

    await a.setTickers([extraRow(held, bought)]);
    a.setAfterPush(() => { throw new Error("connection lost"); });
    await a.sync();
    expect(a.controller.getStatus().phase).toBe("error");
    await a.setTickers([late === "buy" ? extraRow(held, bought, again) : extraRow(held)]);
    if (restart) await a.restart();
    await a.sync();

    // What was sent is on record: the rest was changed here since, also for a later run.
    expect(a.controller.getManualLotConflict()).toBeNull();
    await b.sync();
    for (const device of [a, b]) {
      expect(lotsIn(device, "main")).toEqual(late === "buy" ? ["manual 1", "manual 2", "manual 3"] : ["manual 1"]);
    }
  } finally {
    a.close();
    b.close();
  }
});

const extraLot = (portfolio: string, shares: number, broker = "manual") => ({ portfolio, broker, shares, avgCost: 10 + shares, currency: "USD" });
const extraRow = (...lots: Array<ReturnType<typeof extraLot>>) => (
  createTestTicker("LOT", "LOT", { portfolios: [...new Set(lots.map((lot) => lot.portfolio))], positions: lots })
);
const lotsIn = (device: { state: AppState }, portfolio: string) => [...device.state.tickers.values()]
  .flatMap(({ metadata }) => metadata.positions).filter((lot) => lot.portfolio === portfolio).map(({ shares, broker }) => `${broker} ${shares}`).sort();
const FLEX_BOOK = "broker:flex-1:demo";
const withExtraPortfolio = (id: string) => (config: AppState["config"]): AppState["config"] => ({
  ...config,
  ...(id === FLEX_BOOK ? { brokerInstances: [{ id: "flex-1", label: "Flex", brokerType: "ibkr", config: {} }] } : {}),
  portfolios: [...config.portfolios, {
    id, name: "Extra", currency: "USD",
    ...(id === FLEX_BOOK ? { brokerId: "ibkr", brokerInstanceId: "flex-1", brokerAccountId: "demo", lastSyncedAt: 100 } : {}),
  }],
});
const withoutExtraPortfolio = (id: string) => (config: AppState["config"]): AppState["config"] => ({
  ...config, brokerInstances: [], portfolios: config.portfolios.filter((portfolio) => portfolio.id !== id),
});

test.each([
  { id: "extra", held: false }, { id: "extra", held: true }, { id: FLEX_BOOK, held: false }, { id: FLEX_BOOK, held: true },
])("a lot bought in a portfolio deleted on another device brings the portfolio back with it ($id, held=$held)", async ({ id, held }) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const before = [...(held ? [extraLot(id, 1)] : []), ...(id === FLEX_BOOK ? [extraLot(id, 9, "ibkr")] : []), extraLot("main", 3)];
    a.configure(withExtraPortfolio(id));
    await a.setTickers([extraRow(...before)]);
    await a.sync();
    await b.sync();
    await a.sync();

    a.configure(withoutExtraPortfolio(id));
    await a.setTickers([extraRow(extraLot("main", 3))]);
    await b.setTickers([extraRow(...before, extraLot(id, 2))]);
    await b.sync();
    await a.sync();
    const conflict = a.controller.getManualLotConflict();
    expect(!!conflict).toBe(held);
    if (conflict) expect((await a.controller.resolveManualLotConflict(conflict.id, "use-cloud")).ok).toBe(true);
    await b.sync();
    await a.sync();

    for (const device of [a, b]) {
      expect(device.controller.getStatus().phase).toBe("synced");
      expect(device.state.config.portfolios.find((portfolio) => portfolio.id === id)).toEqual({ id, name: "Extra", currency: "USD" });
      expect(lotsIn(device, id)).toEqual([...(held ? ["manual 1"] : []), "manual 2"]);
      expect(lotsIn(device, "main")).toEqual(["manual 3"]);
    }
  } finally {
    a.close();
    b.close();
  }
});

test.each(["keep-local", "use-cloud"] as const)("a portfolio renamed here and deleted elsewhere is not emptied without asking, also after a stop (%s)", async (choice) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  let stopped: ReturnType<typeof spyOn> | undefined;
  try {
    a.configure(withExtraPortfolio("extra"));
    await a.setTickers([extraRow(extraLot("extra", 1), extraLot("main", 3))]);
    await a.sync();
    await b.sync();
    await a.sync();

    a.configure((config) => ({
      ...config, portfolios: config.portfolios.map((portfolio) => (portfolio.id === "extra" ? { ...portfolio, name: "Renamed" } : portfolio)),
    }));
    b.configure(withoutExtraPortfolio("extra"));
    await b.setTickers([extraRow(extraLot("main", 3))]);
    await b.sync();
    await a.sync();
    expect(a.controller.getManualLotConflict()?.scopes).toMatchObject([{ kind: "removed-portfolio", portfolioId: "extra" }]);

    // The settings reach storage and the holdings do not: the lots kept are asked about again. A portfolio let go takes its lots with it.
    stopped = spyOn(coreCollectionsSyncContributor, "apply").mockImplementationOnce(async () => { throw new Error("stopped"); });
    expect((await a.controller.resolveManualLotConflict(a.controller.getManualLotConflict()!.id, choice)).ok).toBe(false);
    await a.restart();
    await a.sync();
    expect(lotsIn(a, "extra")).toEqual(choice === "keep-local" ? ["manual 1"] : []);
    const again = a.controller.getManualLotConflict();
    expect(again === null).toBe(choice === "use-cloud");
    if (again) expect((await a.controller.resolveManualLotConflict(again.id, choice)).ok).toBe(true);
    await b.sync();
    await a.sync();

    for (const device of [a, b]) {
      expect(device.controller.getStatus().phase).toBe("synced");
      // The cloud has no such portfolio: taking its side deletes it here too.
      expect(device.state.config.portfolios.find((portfolio) => portfolio.id === "extra")?.name).toBe(choice === "keep-local" ? "Renamed" : undefined);
      expect(lotsIn(device, "extra")).toEqual(choice === "keep-local" ? ["manual 1"] : []);
    }
  } finally {
    stopped?.mockRestore();
    a.close();
    b.close();
  }
});

test("a broker portfolio another profile carries on keeps its broker, the newer imports and lots entered here", async () => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    a.configure(withExtraPortfolio(FLEX_BOOK));
    await a.setTickers([extraRow(extraLot(FLEX_BOOK, 1), extraLot(FLEX_BOOK, 9, "ibkr"))]);
    await a.sync();
    await b.sync();
    await a.sync();

    // The other device replaces the profile and hands its portfolio to the new one, while a lot is bought here.
    b.configure((config) => ({
      ...config,
      brokerInstances: [{ id: "flex-2", label: "Flex 2", brokerType: "ibkr", config: {} }],
      portfolios: config.portfolios.map((portfolio) => (portfolio.id === FLEX_BOOK ? { ...portfolio, brokerInstanceId: "flex-2", lastSyncedAt: 200 } : portfolio)),
    }));
    await b.setTickers([extraRow(extraLot(FLEX_BOOK, 1), extraLot(FLEX_BOOK, 8, "ibkr"))]);
    await a.setTickers([extraRow(extraLot(FLEX_BOOK, 1), extraLot(FLEX_BOOK, 2), extraLot(FLEX_BOOK, 9, "ibkr"))]);
    await b.sync();
    await a.sync();
    await b.sync();
    await a.sync();

    for (const device of [a, b]) {
      expect(device.controller.getManualLotConflict()).toBeNull();
      expect(device.state.config.brokerInstances.map(({ id }) => id)).toEqual(["flex-2"]);
      expect(device.state.config.portfolios.find((portfolio) => portfolio.id === FLEX_BOOK)).toMatchObject({ brokerId: "ibkr", lastSyncedAt: 200 });
      expect(lotsIn(device, FLEX_BOOK)).toEqual(["ibkr 8", "manual 1", "manual 2"]);
    }
  } finally {
    a.close();
    b.close();
  }
});

describe("alert rules and plugin settings between two devices", () => {
  const START = Date.parse("2026-11-20T15:00:00Z");
  const { collectCoreConfigPayload, mergeConfigPayload } = __syncContributorInternalsForTests;
  afterEach(() => { setSystemTime(); });

  const rule = (id: string, fields: Partial<AlertRule> = {}): AlertRule => (
    { id, symbol: id.toUpperCase(), condition: "crosses", targetPrice: 300, createdAt: START - 60_000, status: "active", ...fields }
  );
  const parsed = <T,>(value: unknown): T[] => JSON.parse((value as string | undefined) ?? "[]") as T[];

  /** A device that keeps its rules and settings as the app does: whole lists, as JSON, in the plugin settings. */
  function alertDevice(cloud: ReturnType<typeof createSharedCloud>, name: string, contributor?: SyncContributor) {
    const device = createDevice(cloud, name);
    if (contributor) {
      device.contributor = contributor;
      device.restart();
    }
    const set = (pluginId: string, key: string, value: unknown) => {
      const { pluginConfig } = device.state.config;
      const next = { ...pluginConfig[pluginId], [key]: value };
      if (value === undefined) delete next[key];
      device.dispatch({ type: "SET_CONFIG", config: { ...device.state.config, pluginConfig: { ...pluginConfig, [pluginId]: next } } });
    };
    const setting = (pluginId: string, key: string) => device.state.config.pluginConfig[pluginId]?.[key];
    const rules = (key = "alerts") => parsed<AlertRule>(setting("alerts", key));
    const update = <T extends { id: string } = AlertRule>(change: (rules: T[]) => T[], key = "alerts") => (
      set("alerts", key, JSON.stringify(change(parsed<T>(setting("alerts", key)))))
    );
    return Object.assign(device, {
      set, setting, rules, update,
      ids: (key?: string) => rules(key).map((entry) => entry.id).sort(),
      rule: (id: string, key?: string) => rules(key).find((entry) => entry.id === id),
      change: (id: string, change: (rule: AlertRule) => AlertRule) => update((all) => all.map((entry) => (entry.id === id ? change(entry) : entry))),
      /** One pass of the app's price check: a rule it sets off is triggered and notified, the others keep the reading. */
      check(price: number): string[] {
        const fired: string[] = [];
        const at = Date.now();
        update((all) => all.map((entry) => {
          if (entry.status !== "active") return entry;
          const reading = { lastCheckedPrice: price, lastCheckedAt: at, lastQuoteUpdatedAt: at };
          if (!evaluateAlert(entry, price)) return { ...entry, ...reading };
          fired.push(entry.id);
          return { ...entry, ...reading, status: "triggered", triggeredAt: at };
        }));
        return fired;
      },
    });
  }

  /** What v0.21 and earlier do with plugin settings: take the cloud's whole map or refuse it, and push their own. */
  const olderContributor: SyncContributor = {
    ...coreConfigSyncContributor,
    edits: undefined, flush: undefined,
    collect: async ({ state }) => {
      const { pluginConfigMergedByKey: _mark, ...payload } = collectCoreConfigPayload(state.config) as Record<string, unknown>;
      return payload;
    },
    apply: (payload, { state, baselinePayload, dispatch }) => {
      const own = (collectCoreConfigPayload(state.config) as AppState["config"]).pluginConfig;
      const synced = (baselinePayload as AppState["config"] | null)?.pluginConfig;
      if (synced && !Bun.deepEquals(own, synced)) return;
      dispatch({ type: "SET_CONFIG", config: { ...state.config, pluginConfig: (payload as AppState["config"]).pluginConfig } });
    },
  };

  let clock = START;
  const later = (ms = 60_000) => { clock += ms; setSystemTime(clock); };
  /** Both devices hold rules a, b and an event rule, and have synced them. */
  async function pair(older = false) {
    clock = START;
    setSystemTime(clock);
    const cloud = createSharedCloud();
    const a = alertDevice(cloud, "a");
    const b = alertDevice(cloud, "b", older ? olderContributor : undefined);
    a.update(() => [rule("a1"), rule("b1")]);
    a.update<EventAlertRule>(() => [
      { id: "e1", kind: "earnings_date", target: "rule", value: "{}", createdAt: START, status: "active", eventDate: "2026-11-24" },
    ], "eventAlerts");
    a.set("notes", "size", "small");
    a.set("feeds", "layout", "list");
    for (const device of [a, b, a]) await device.sync("startup");
    const cloudIds = () => parsed<AlertRule>(cloud.config()?.pluginConfig.alerts?.alerts).map((entry) => entry.id).sort();
    /** A checks its alerts before every sync, so it always has a change of its own when it pulls. */
    const settle = async () => {
      for (let pass = 0; pass < 3; pass += 1) {
        for (const device of [a, b]) {
          later(5_000);
          if (device === a) a.check(250);
          await device.sync("poll");
        }
      }
    };
    return { cloud, a, b, cloudIds, settle };
  }

  test("what one device adds, edits, deletes, fires, re-arms or sets reaches one that keeps checking its alerts", async () => {
    for (const offline of [false, true]) {
      const { a, b, cloudIds, settle } = await pair();
      later();
      a.check(250);
      if (offline) a.online = b.online = false;
      // Settings of unrelated plugins change on each side.
      b.update((all) => [...all.filter((entry) => entry.id !== "a1"), rule("c1", { targetPrice: 1_000, createdAt: clock })]);
      b.change("b1", (entry) => editAlert(entry, entry.symbol, "above", 400));
      b.update((all) => [...all, rule("pe1", { metric: { kind: "pe" } as AlertRule["metric"], createdAt: clock })], "metricAlerts");
      b.set("notes", "size", "large");
      a.set("feeds", "layout", "grid");
      a.set("feeds", "width", 40);
      await b.sync("state-change");
      await a.sync("state-change");
      a.online = b.online = true;
      await settle();
      for (const device of [a, b]) {
        expect(device.ids()).toEqual(["b1", "c1"]);
        expect(device.ids("metricAlerts")).toEqual(["pe1"]);
        expect(device.rule("b1")).toMatchObject({ condition: "above", targetPrice: 400, status: "active" });
        expect(device.state.config.pluginConfig).toMatchObject({ notes: { size: "large" }, feeds: { layout: "grid", width: 40 } });
      }
      expect(cloudIds()).toEqual(["b1", "c1"]);
      // The ledger is only on the wire.
      expect(Object.keys(a.state.config.pluginConfig.alerts!)).not.toContain("syncedRules");

      // B's rule goes off, and A, whose copy still waits for it, neither re-arms it nor sets it off again.
      later();
      if (offline) a.online = false;
      expect(b.check(410)).toEqual(["b1"]);
      const firedAt = b.rule("b1")!.triggeredAt!;
      await b.sync("state-change");
      later(1_000);
      a.check(250);
      a.online = true;
      await settle();
      for (const device of [a, b]) expect(device.rule("b1")).toMatchObject({ status: "triggered", triggeredAt: firedAt });
      expect(a.check(500)).not.toContain("b1");

      // Re-armed on B, it is armed on A too, whose copy says it went off, and judges its first price afresh.
      later();
      b.change("b1", rearmAlert);
      await b.sync("state-change");
      await settle();
      for (const device of [a, b]) {
        expect(device.rule("b1")).toMatchObject({ status: "active" });
        expect(device.rule("b1")!.triggeredAt).toBeUndefined();
      }
    }
  });

  test("a plugin setting removed on one device goes from the other, and one changed on both keeps the last to sync", async () => {
    const { a, b, cloud, settle } = await pair();
    later();
    a.check(250);
    b.set("notes", "size", undefined);
    b.set("feeds", "layout", "grid");
    await b.sync("state-change");
    a.set("feeds", "layout", "columns");
    await settle();
    for (const device of [a, b]) {
      expect(device.setting("notes", "size")).toBeUndefined();
      expect(device.setting("feeds", "layout")).toBe("columns");
    }
    // Changed there, it stays although it was removed here.
    b.set("feeds", "layout", "rows");
    await b.sync("state-change");
    a.set("feeds", "layout", undefined);
    await settle();
    for (const device of [a, b]) expect(device.setting("feeds", "layout")).toBe("rows");
    expect(cloud.config()?.pluginConfig.feeds).toEqual({ layout: "rows" });
  });

  test("the same rule changed on both: the later edit wins, and an edit outlives a deletion", async () => {
    const { a, b, settle } = await pair();
    a.online = b.online = false;
    later();
    b.change("a1", (entry) => editAlert(entry, entry.symbol, "above", 310));
    b.update((all) => all.filter((entry) => entry.id !== "b1"));
    later();
    a.change("a1", (entry) => editAlert(entry, entry.symbol, "below", 200));
    a.change("b1", (entry) => editAlert(entry, entry.symbol, "above", 320));
    a.online = b.online = true;
    await b.sync("poll");
    await settle();
    for (const device of [a, b]) {
      expect(device.rule("a1")).toMatchObject({ condition: "below", targetPrice: 200 });
      expect(device.rule("b1")).toMatchObject({ condition: "above", targetPrice: 320 });
    }
  });

  test("a deleted rule put back is not taken for a copy the other device had yet to drop", async () => {
    const { a, b, settle } = await pair();
    const removed = a.rule("b1")!;
    a.update((all) => all.filter((entry) => entry.id !== "b1"));
    await settle();
    expect(b.ids()).toEqual(["a1"]);
    a.update((all) => [...all, removed]);
    b.set("notes", "size", "large");
    await b.sync("state-change");
    await settle();
    for (const device of [a, b]) expect(device.ids()).toEqual(["a1", "b1"]);
  });

  test("an event alert that went off stays so, and re-arming it for the same event is kept", async () => {
    const { a, b, settle } = await pair();
    const event = (device: typeof a) => device.rule("e1", "eventAlerts") as unknown as EventAlertRule;
    const change = (device: typeof a, update: (entry: EventAlertRule) => EventAlertRule) => (
      device.update<EventAlertRule>((all) => all.map(update), "eventAlerts")
    );
    later();
    change(b, (entry) => ({ ...entry, firedFor: "2026-11-24" }));
    // A has looked the date up since, and found it unchanged but for its time.
    change(a, (entry) => ({ ...entry, eventTime: "2026-11-24T21:00:00Z" }));
    await b.sync("state-change");
    await settle();
    for (const device of [a, b]) expect(event(device)).toMatchObject({ firedFor: "2026-11-24", eventTime: "2026-11-24T21:00:00Z" });
    later();
    change(b, (entry) => rearmScheduledAlert(entry));
    await b.sync("state-change");
    await settle();
    for (const device of [a, b]) expect(event(device).firedFor).toBeUndefined();
  });

  test("a push refused because the other device wrote first keeps both devices' changes, and the newer of two of its values", async () => {
    const { a, b, settle } = await pair();
    later();
    a.check(250);
    a.update((all) => [...all, rule("mine", { createdAt: clock })]);
    let writes = 0;
    a.beforePush = async () => {
      writes += 1;
      if (writes > 2) return;
      later(1_000);
      b.set("notes", "size", `edit ${writes}`);
      b.update((all) => writes === 1 ? [...all, rule("theirs", { createdAt: clock })] : all.filter((entry) => entry.id !== "a1"));
      await b.sync("state-change");
    };
    await a.sync("state-change");
    expect(writes).toBe(3);
    await settle();
    for (const device of [a, b]) {
      expect(device.ids()).toEqual(["b1", "mine", "theirs"]);
      expect(device.setting("notes", "size")).toBe("edit 2");
    }
  });

  test("a device on an older version pushing its whole map neither loses nor brings back another's alerts", async () => {
    const { a, b, cloudIds, settle } = await pair(true);
    // The older device checks its own alerts too, so it refuses what it pulls and pushes its copy over the cloud's.
    const overwrite = async () => {
      later(5_000);
      b.check(250);
      await b.sync("state-change");
    };
    later();
    a.update((all) => [...all, rule("c1", { createdAt: clock })]);
    a.change("b1", (entry) => editAlert(entry, entry.symbol, "above", 400));
    a.set("notes", "note", "kept");
    await a.sync("state-change");
    await overwrite();
    expect(cloudIds()).toEqual(["a1", "b1"]);
    await a.sync("poll");
    expect(a.ids()).toEqual(["a1", "b1", "c1"]);
    expect(a.rule("b1")!.targetPrice).toBe(400);
    expect(a.setting("notes", "note")).toBe("kept");
    // Put right in the cloud at once, not at the next check that is due.
    expect(cloudIds()).toEqual(["a1", "b1", "c1"]);

    // Deleted here: the older copy still lists it, and does not bring it back.
    a.update((all) => all.filter((entry) => entry.id !== "a1"));
    await a.sync("state-change");
    await overwrite();
    expect(cloudIds()).toContain("a1");
    await a.sync("poll");
    expect(a.ids()).toEqual(["b1", "c1"]);
    expect(cloudIds()).toEqual(["b1", "c1"]);

    // The older device has taken this copy. What it adds and deletes from here on is followed.
    await b.sync("poll");
    expect(b.ids()).toEqual(["b1", "c1"]);
    later();
    b.update((all) => [...all.filter((entry) => entry.id !== "c1"), rule("old1", { createdAt: clock })]);
    await b.sync("state-change");
    await settle();
    expect(a.ids()).toEqual(["b1", "old1"]);
    expect(b.ids()).toEqual(["b1", "old1"]);
  });

  test("a first pull joins both sides' rules and settings, the cloud's value winning, and an edit made meanwhile stays", async () => {
    const { cloud, a } = await pair();
    const fresh = alertDevice(cloud, "fresh");
    fresh.update(() => [rule("own"), rule("a1", { symbol: "OLD" })]);
    fresh.set("notes", "size", "tiny");
    fresh.set("notes", "own", true);
    fresh.set("feeds", "layout", "tiles");
    fresh.duringPull = () => {
      fresh.duringPull = undefined;
      fresh.set("feeds", "layout", "columns");
      fresh.update((all) => [...all, rule("meanwhile")]);
    };
    await fresh.sync("startup");
    expect(fresh.ids()).toEqual(["a1", "b1", "meanwhile", "own"]);
    expect(fresh.rule("a1")!.symbol).toBe("A1");
    expect(fresh.state.config.pluginConfig).toMatchObject({ notes: { size: "small", own: true }, feeds: { layout: "columns" } });
    await a.sync("poll");
    expect(a.ids()).toEqual(["a1", "b1", "meanwhile", "own"]);
  });

  test("each device's secrets stay on it, beside the settings merged around them", async () => {
    const { cloud, a, b, settle } = await pair();
    a.set("social", "token", "a-token");
    a.set("social", "account", { name: "desk", sessionToken: "a-session" });
    b.set("social", "token", "b-token");
    b.set("social", "url", "https://social.example");
    await settle();
    b.set("social", "account", { name: "renamed" });
    await b.sync("state-change");
    await settle();
    expect(a.state.config.pluginConfig.social).toEqual({
      token: "a-token", url: "https://social.example", account: { name: "renamed", sessionToken: "a-session" },
    });
    expect(b.state.config.pluginConfig.social).toEqual({ token: "b-token", url: "https://social.example", account: { name: "renamed" } });
    expect(JSON.stringify(cloud.config())).not.toMatch(/[ab]-(token|session)/);
  });

  function mergeLevel(mine: AlertRule, theirs: AlertRule, base: AlertRule | null = mine, started = mine) {
    const key = mine.move ? "moveAlerts" : "alerts";
    const config = (level: AlertRule) => ({
      ...createDefaultConfig("/tmp/gloomberb-sync-alert-check-test"), pluginConfig: { alerts: { [key]: JSON.stringify([level]) } },
    });
    const local = config(mine);
    const lastSynced = base ? collectCoreConfigPayload(config(base)) : undefined;
    const result = mergeConfigPayload(local, collectCoreConfigPayload(config(theirs)), config(started), lastSynced)!;
    return parsed<AlertRule>(result.pluginConfig.alerts![key])[0]!;
  }

  function mergeBothWays(a: AlertRule, b: AlertRule, base?: AlertRule | null) {
    return [mergeLevel(a, b, base), mergeLevel(b, a, base)];
  }

  test.each([
    ["display price", { lastDisplayPrice: 200 }],
    ["trigger", { status: "triggered" }],
    ["trigger time", { triggeredAt: START }],
    ["move session", { moveSession: "2026-11-19" }],
    ["move day", { moveDay: "2026-11-20" }],
    ["move fire", { status: "triggered", triggeredAt: START, moveSession: "2026-11-19", moveDay: "2026-11-20" }],
  ] as const)("a bare %s cannot follow a listing through sync or re-arming", (_name, fields) => {
    const bare = rule("a1", { symbol: "AAPL", move: "moveSession" in fields || "moveDay" in fields });
    const pinned = { ...bare, exchange: "NASDAQ", listingCurrency: "USD" };
    for (const arming of [{}, { armedAt: START }]) {
      const unverified = { ...bare, ...fields, ...arming, lastCheckedAt: START };
      for (const merged of mergeBothWays(pinned, unverified)) expect(merged).toEqual({ ...pinned, ...arming });
    }
  });

  for (const [name, identity] of [
    ["qualified key", { symbol: "000001:SSE" }],
    ["venue suffix", { symbol: "000001.SS" }],
    ["qualified key and exchange", { symbol: "000001:SSE", exchange: "SSE" }],
    ["last quote", { lastQuoteExchange: "SSE" }],
  ] as const) {
    test(`the synced Shanghai ${name} keeps a Shenzhen reading out of the crossing baseline`, () => {
      const level = rule("a1", { symbol: "000001", targetPrice: 3400 });
      const prior = { ...level, ...identity };
      const good = { ...level, exchange: "SSE", lastQuoteCurrency: "CNY", lastCheckedPrice: 3200, lastCheckedAt: START };
      const newer = { ...level, lastQuoteCurrency: "CNY", lastCheckedPrice: 3550, lastCheckedAt: START + 1 };
      const saved = { ...prior, lastQuoteCurrency: "CNY", lastCheckedPrice: 3200 };
      for (const merged of mergeBothWays(saved, { ...newer, symbol: prior.symbol, exchange: "SZSE" }, prior)) {
        expect(merged).toEqual(saved);
      }
      for (const wrong of [{ ...newer, exchange: "SZSE" }, { ...newer, symbol: "000001:SZSE" },
        { ...newer, symbol: "000001:SZSE", exchange: "SSE" }, { ...newer, symbol: "000002", exchange: "SSE" }]) {
        for (const merged of mergeBothWays(good, wrong, prior)) {
          expect(merged.lastCheckedPrice).toBe(3200);
          expect(alertVenue(merged)).toBe("SSE");
          expect(merged.exchange).not.toBe("SZSE");
          expect(merged.symbol).toBe(prior.symbol);
          expect(evaluateAlert(merged, 3200)).toBe(false);
          expect(evaluateAlert(merged, 3550)).toBe(true);
        }
      }
      expect(mergeLevel(prior, prior)).toEqual(prior);
    });
  }

  test.each(["older", "newer"])("the %s arming's synced quote venue takes priority over a conflicting copy", (which) => {
    const level = rule("a1", { symbol: "000001", targetPrice: 3400 });
    const prior = { ...level, lastQuoteExchange: "SSE", ...(which === "newer" ? { armedAt: START } : {}) };
    const old = which === "newer" ? { ...level, exchange: "SZSE" } : { ...level, lastQuoteExchange: "SZSE" };
    const bad = { ...level, armedAt: START, lastQuoteExchange: "SZSE", lastQuoteCurrency: "CNY", lastCheckedPrice: 3550,
      status: "triggered" as const, triggeredAt: START };
    for (const merged of mergeBothWays(old, bad, prior)) {
      expect(merged).toEqual({ ...level, armedAt: START, exchange: "SSE" });
      expect(evaluateAlert(merged, 3200)).toBe(false);
    }
  });

  test("a London currency pin cannot redirect a synced US reading of the same ticker", () => {
    const base = rule("a1", { symbol: "VOD", lastQuoteExchange: "NASDAQ", lastQuoteCurrency: "USD" });
    const good = { ...base, lastCheckedPrice: 10, lastCheckedAt: START };
    const wrong = rule("a1", { symbol: "VOD", exchange: "LSE", listingCurrency: "GBP", lastQuoteExchange: "LSE",
      lastQuoteCurrency: "GBP", lastCheckedPrice: 0.8, lastCheckedAt: START + 1, status: "triggered", triggeredAt: START + 1 });
    const london = createTestQuote({ symbol: "VOD", exchangeName: "LSE", currency: "GBP" });
    for (const competing of [wrong, { ...wrong, symbol: "VOD:LSE", exchange: undefined }, { ...wrong, exchange: undefined }]) {
      for (const merged of mergeBothWays(good, competing, base)) {
        expect(merged).toEqual(good);
        expect(alertQuoteError(merged, london)).toBe("Wrong venue: LSE");
      }
      const armed = { ...competing, armedAt: START };
      for (const merged of mergeBothWays(good, armed, { ...base, armedAt: START })) {
        expect(merged).toEqual(rule("a1", { symbol: "VOD", armedAt: START, exchange: "NASDAQ", listingCurrency: "USD" }));
      }
    }
    const chart = rule("a1", { symbol: "VOD", listingCurrency: "USD" });
    for (const merged of mergeBothWays(good, chart, base)) expect(merged).toEqual({ ...good, listingCurrency: "USD" });
  });

  test("a synced Shanghai arming rejects an explicit Shenzhen trigger until a new arming changes the listing", () => {
    const old = rule("a1", { symbol: "000001", exchange: "SZSE", targetPrice: 3400 });
    const base = { ...old, exchange: "SSE", armedAt: START };
    const triggered = { ...old, armedAt: START, lastCheckedPrice: 3550, lastQuoteExchange: "SZSE",
      lastQuoteCurrency: "CNY", status: "triggered" as const, triggeredAt: START + 2 };
    const unchecked = { ...old, symbol: "000001:SZSE", armedAt: START };
    for (const merged of mergeBothWays(old, unchecked, base)) expect(merged).toEqual(base);
    for (const current of [triggered, { ...triggered, symbol: "000001:SZSE" }]) {
      for (const prior of [base, { ...base, exchange: undefined, lastQuoteExchange: "SSE" },
        { ...base, symbol: "000001:SSE", exchange: undefined }]) {
        for (const merged of mergeBothWays(old, current, prior)) {
          expect(merged).toEqual({ ...base, symbol: prior.symbol });
          expect(evaluateAlert(merged, 3200)).toBe(false);
        }
      }
      const edited = { ...current, armedAt: START + 1 };
      for (const merged of mergeBothWays(base, edited, base)) expect(merged).toEqual(edited);
    }
  });

  test("a price listing cannot rewrite a newer metric alert", () => {
    const old = rule("a1", { symbol: "VOD", exchange: "LSE", listingCurrency: "GBP" });
    const metric = rule("a1", { symbol: "VOD", armedAt: START, metric: { kind: "pe" }, lastCheckedPrice: 12 });
    for (const merged of mergeBothWays(old, metric, { ...old, armedAt: START })) expect(merged).toEqual(metric);
  });

  test("a conflicting legacy venue cannot displace an explicit chart currency", () => {
    const old = rule("a1", { symbol: "VOD", exchange: "LSE" });
    const armed = rule("a1", { symbol: "VOD", armedAt: START, listingCurrency: "GBP" });
    const prior = { ...armed, lastQuoteExchange: "NASDAQ", lastQuoteCurrency: "USD" };
    for (const merged of mergeBothWays(old, armed, prior)) expect(merged).toEqual({ ...armed, exchange: "LSE" });
    const oldBase = { ...prior, armedAt: undefined, listingCurrency: undefined };
    for (const merged of mergeBothWays(old, armed, oldBase)) expect(merged).toEqual({ ...armed, exchange: "LSE" });
    const quoted = { ...prior, listingCurrency: undefined };
    for (const merged of mergeBothWays(armed, quoted, armed)) expect(merged).toEqual(armed);
    for (const merged of mergeBothWays({ ...old, exchange: undefined }, quoted, armed)) expect(merged).toEqual(armed);
    for (const merged of mergeBothWays(old, armed, quoted)) expect(merged).toEqual({ ...armed, exchange: "LSE" });
  });

  test("a pin from another venue cannot redirect a synced listing even when both copies lack a price", () => {
    const bare = rule("a1", { symbol: "VOD", armedAt: START });
    const base = { ...bare, lastQuoteExchange: "NASDAQ", lastQuoteCurrency: "USD" };
    const london = { ...bare, exchange: "LSE", listingCurrency: "GBP" };
    for (const copy of [london, { ...london, armedAt: undefined }]) {
      for (const merged of mergeBothWays(copy, bare, base)) {
        expect(merged).toEqual({ ...bare, exchange: "NASDAQ", listingCurrency: "USD" });
      }
    }
  });

  test("a pinned sync base survives two bare readings without their prices or fires", () => {
    const bare = rule("a1", { symbol: "AAPL", move: true });
    const prior = { ...bare, exchange: "NASDAQ", listingCurrency: "USD" };
    const reading = { ...bare, lastCheckedPrice: 4, lastCheckedAt: START };
    const fired = { ...bare, status: "triggered" as const, triggeredAt: START, moveSession: "2026-11-19", moveDay: "2026-11-20" };
    // Without listing evidence anywhere, the two old copies still merge normally.
    for (const merged of mergeBothWays(reading, fired, bare)) expect(merged).toEqual({ ...reading, ...fired });
    for (const other of [reading, bare]) {
      for (const merged of mergeBothWays(other, fired, prior)) expect(merged).toEqual(prior);
    }
    for (const merged of mergeBothWays(reading, { ...fired, armedAt: START }, prior)) {
      expect(merged).toEqual({ ...prior, armedAt: START });
    }
  });

  test("a bare reading cannot borrow a venue in a ticker key or the last synced quote", () => {
    const empty = rule("a1", { symbol: "VOD" });
    const bare = { ...empty, lastCheckedPrice: 1, lastCheckedAt: START };
    const keyed = { ...empty, symbol: "VOD:LSE", lastCheckedPrice: 0.7, lastQuoteCurrency: "GBP" };
    for (const merged of mergeBothWays(bare, keyed)) {
      expect(merged.lastCheckedPrice).toBe(0.7);
      expect(alertQuoteError(merged, createTestQuote({ symbol: "VOD", exchangeName: "NASDAQ" }))).not.toBeNull();
    }
    const prior = { ...empty, lastQuoteExchange: "LSE", lastQuoteCurrency: "GBP" };
    for (const merged of mergeBothWays(bare, empty, prior)) {
      expect(merged).toEqual({ ...empty, exchange: "LSE", listingCurrency: "GBP" });
    }
  });

  test("unchecked copies preserve verified readings and compatible move fires still merge", () => {
    const bare = rule("a1", { symbol: "AAPL" });
    const pinned = { ...bare, exchange: "NASDAQ", listingCurrency: "USD" };
    const close = { ...pinned, lastDisplayPrice: 260 };
    for (const merged of mergeBothWays(bare, close)) expect(merged).toEqual(close);
    const fired = { ...pinned, move: true, status: "triggered" as const, triggeredAt: START,
      moveSession: "2026-11-19", moveDay: "2026-11-20", lastCheckedPrice: 6, lastCheckedAt: START };
    for (const merged of mergeBothWays({ ...bare, move: true }, fired)) expect(merged).toEqual(fired);
    const next = { ...bare, move: true, lastQuoteExchange: "NYSE", lastCheckedPrice: 7, lastCheckedAt: START + 1 };
    for (const merged of mergeBothWays(fired, next)) {
      expect(merged).toEqual({ ...fired, lastQuoteExchange: "NYSE", lastCheckedPrice: 7, lastCheckedAt: START + 1 });
    }
  });

  test("inheriting London on re-arming cannot verify a bare dollar reading", () => {
    const old = rule("a1", { symbol: "VOD", exchange: "LSE" });
    const armed = rule("a1", { symbol: "VOD", armedAt: START, lastQuoteCurrency: "USD", lastCheckedPrice: 1 });
    const quote = createTestQuote({ symbol: "VOD", exchangeName: "LSE", currency: "GBP", price: 0.7 });
    for (const merged of [mergeLevel(old, armed), mergeLevel(armed, old)]) {
      expect(merged).toEqual({ ...old, armedAt: START });
      expect(alertQuoteError(merged, quote)).toBeNull();
      acceptAlertListing(merged, quote);
      expect(merged.listingCurrency).toBe("GBP");
    }
    const pinned = { ...old, listingCurrency: "GBP" };
    const triggered = { ...armed, status: "triggered" as const, triggeredAt: START };
    expect(mergeLevel(pinned, triggered)).toEqual({ ...pinned, armedAt: START });
    expect(mergeLevel(old, { ...armed, lastQuoteCurrency: undefined })).toEqual({ ...old, armedAt: START });
    const verified = { ...armed, lastQuoteCurrency: "GBP", lastQuoteExchange: "XLON" };
    expect(mergeLevel(old, verified)).toEqual({ ...verified, exchange: "LSE" });
  });

  test("a rejected same-arming move cannot leave either of its session dates behind", () => {
    const good = rule("a1", { symbol: "0700", exchange: "HKEX", move: true, lastQuoteCurrency: "HKD",
      moveDay: "2026-11-18", moveSession: "2026-11-17" });
    const bad = { ...good, lastQuoteCurrency: "CNY", moveDay: "2026-11-20", moveSession: "2026-11-19",
      status: "triggered" as const, triggeredAt: START };
    expect(mergeLevel(good, bad)).toEqual(good);
    expect(mergeLevel(bad, good)).toEqual(good);
  });

  function mergePriceRules(mine: AlertRule[], theirs: AlertRule[], base: AlertRule[] | null = mine, legacyRemote = false) {
    const config = (rules: AlertRule[]) => ({
      ...createDefaultConfig("/tmp/gloomberb-sync-alert-check-test"), pluginConfig: { alerts: { alerts: JSON.stringify(rules) } },
    });
    const local = config(mine);
    const remote = collectCoreConfigPayload(config(theirs)) as Record<string, unknown>;
    if (legacyRemote) delete remote.pluginConfigMergedByKey;
    const result = mergeConfigPayload(local, remote, local, base ? collectCoreConfigPayload(config(base)) : undefined)!;
    return parsed<AlertRule>(result.pluginConfig.alerts!.alerts);
  }

  test.each([
    ["RY", "USD", "TSX", "CAD"],
    ["VOD", "GBP", "NASDAQ", "USD"],
    ["VOD", "GBP", "NASDAQ", ""],
    ["0700", "CNY", "HKEX", "HKD"],
    ["80700", "HKD", "HKEX", ""],
  ] as const)("first sync drops an incompatible legacy venue for %s pinned to %s (%s, %j)", (symbol, listingCurrency, lastQuoteExchange, currency) => {
    const base = rule("a1", { symbol, listingCurrency, condition: "above", targetPrice: 0.8 });
    const checked = { ...base, lastQuoteExchange, lastQuoteCurrency: currency || undefined, lastCheckedPrice: 1 };
    const fired = { ...checked, status: "triggered" as const, triggeredAt: START };
    for (const copy of [checked, fired]) {
      expect(mergePriceRules([copy], [], null)).toEqual([base]);
      expect(mergePriceRules([], [copy], null)).toEqual([base]);
    }
  });

  test.each([{ exchange: "TSX" }, { symbol: "RY:TSX" }])("an unchecked CAD chart cannot supply %j for a USD alert", (venue) => {
    const base = rule("a1", { symbol: "RY", listingCurrency: "USD" });
    const toronto = { ...base, ...venue, listingCurrency: "CAD" };
    const nyse = { ...base, exchange: "NYSE", lastQuoteExchange: "NYSE", lastQuoteCurrency: "USD", lastCheckedPrice: 100 };
    expect(mergeBothWays(nyse, toronto, base)).toEqual([nyse, nyse]);
    expect(mergeBothWays(base, toronto, base)).toEqual([base, base]);
    expect(mergePriceRules([toronto], [], [base], true)).toEqual([base]);
    const edited = { ...toronto, armedAt: START };
    expect(mergeBothWays(base, edited, base)).toEqual([edited, edited]);
  });

  test.each([{ exchange: "TSX" }, { symbol: "RY:TSX" }])("a CAD reading cannot supply %j for a USD pin", (venue) => {
    const level = rule("a1", { symbol: "RY" });
    const base = { ...level, listingCurrency: "USD" };
    const wrong = { ...level, ...venue, lastQuoteExchange: "TSX", lastQuoteCurrency: "CAD", lastCheckedPrice: 140 };
    const valid = createTestQuote({ symbol: "RY", exchangeName: "NYSE", currency: "USD" });
    for (const other of [base, level, wrong]) {
      for (const merged of mergeBothWays(other, wrong, base)) {
        expect(merged).toEqual(base);
        expect(alertQuoteError(merged, valid)).toBeNull();
      }
    }
    for (const merged of mergeBothWays(base, wrong, level)) expect(merged).toEqual(base);
    expect(mergePriceRules([wrong], [], [base], true)).toEqual([base]);
    const armed = { ...base, armedAt: START };
    const edited = { ...wrong, armedAt: START };
    for (const merged of mergeBothWays(wrong, edited, armed)) expect(merged).toEqual(armed);
    for (const merged of mergeBothWays(wrong, { ...level, armedAt: START }, base)) expect(merged).toEqual(armed);
    const changed = { ...edited, listingCurrency: "CAD" };
    for (const merged of mergeBothWays(base, changed, base)) expect(merged).toEqual(changed);
  });

  test("sync cannot borrow a legacy Toronto venue from a CAD reading against a USD pin", () => {
    const base = rule("a1", { symbol: "RY", listingCurrency: "USD" });
    const wrong = rule("a1", { symbol: "RY", lastQuoteExchange: "TSX", lastQuoteCurrency: "CAD", lastCheckedPrice: 140 });
    for (const merged of mergeBothWays(base, wrong, base)) expect(merged).toEqual(base);
    expect(mergePriceRules([wrong], [], [base], true)).toEqual([base]);
    const armed = { ...wrong, armedAt: START };
    for (const merged of mergeBothWays(base, armed, base)) expect(merged).toEqual({ ...base, armedAt: START });
    const changed = { ...armed, exchange: "TSX", listingCurrency: "CAD" };
    for (const merged of mergeBothWays(base, changed, base)) expect(merged).toEqual(changed);
  });

  test.each(["local", "remote"] as const)("a re-arm surviving a %s deletion keeps the listing unless edited", (deleted) => {
    const level = rule("a1", { symbol: "000001", targetPrice: 3400 });
    const base = { ...level, exchange: "SSE", lastCheckedPrice: 3200 };
    const armed = { ...level, armedAt: START };
    const wrong = { ...armed, lastQuoteExchange: "SZSE", lastQuoteCurrency: "CNY", lastCheckedPrice: 3550 };
    const fired = { ...wrong, status: "triggered" as const, triggeredAt: START + 1 };
    const merge = (survivor: AlertRule) => deleted === "local"
      ? mergePriceRules([], [survivor], [base], true)
      : mergePriceRules([survivor], [], [base]);
    for (const survivor of [wrong, fired, { ...armed, lastCheckedPrice: 3550 }]) {
      expect(merge(survivor)).toEqual([{ ...armed, exchange: "SSE" }]);
    }
    const valid = { ...wrong, lastQuoteExchange: "SSE", lastCheckedPrice: 3250 };
    expect(merge(valid)).toEqual([{ ...valid, exchange: "SSE" }]);
    for (const changed of [{ ...fired, exchange: "SZSE" }, { ...fired, symbol: "000001:SZSE" }]) {
      expect(merge(changed)).toEqual([changed]);
    }
    expect(merge(base)).toEqual([]);
  });

  test.each([{ exchange: "NASDAQ" }, { symbol: "VOD:NASDAQ" }])("a fixed USD venue cannot redirect a synced GBP alert (%o)", (venue) => {
    const level = rule("a1", { symbol: "VOD", condition: "above", targetPrice: 0.8 });
    const base = { ...level, listingCurrency: "GBP" };
    const wrong = { ...level, ...venue, lastQuoteExchange: "NASDAQ", lastQuoteCurrency: "USD",
      lastCheckedPrice: 1, status: "triggered" as const, triggeredAt: START + 1 };
    expect(mergePriceRules([wrong], [], [base], true)).toEqual([base]);
    expect(mergePriceRules([], [wrong], [base])).toEqual([]);
    const unchecked = { ...level, ...venue };
    expect(mergePriceRules([unchecked], [], [base], true)).toEqual([base]);
    const noMetadata = { ...unchecked, lastCheckedPrice: 1, status: "triggered" as const };
    for (const merged of mergeBothWays(noMetadata, level, base)) expect(merged).toEqual(base);
    for (const other of [level, wrong]) {
      for (const merged of mergeBothWays(other, wrong, base)) expect(merged).toEqual(base);
    }
    const london = { ...level, exchange: "LSE", lastQuoteCurrency: "GBP", lastCheckedPrice: 0.7 };
    for (const merged of mergeBothWays(london, wrong, base)) expect(merged).toEqual({ ...london, listingCurrency: "GBP" });
    const edited = { ...wrong, armedAt: START };
    const synced = { ...base, armedAt: START };
    for (const merged of mergeBothWays(level, edited, synced)) expect(merged).toEqual(synced);
    for (const merged of mergeBothWays(wrong, { ...level, armedAt: START }, base)) expect(merged).toEqual(synced);
    for (const merged of mergeBothWays(base, edited, base)) expect(merged).toEqual(edited);
    expect(mergePriceRules([], [edited], [base], true)).toEqual([edited]);
    expect(mergePriceRules([edited], [], [base])).toEqual([edited]);
  });

  test("a re-arm surviving either deletion cannot infer a US listing from a quote against a GBP pin", () => {
    const base = rule("a1", { symbol: "VOD", listingCurrency: "GBP", condition: "above", targetPrice: 0.8 });
    const armed = { ...base, armedAt: START };
    const wrong = { ...armed, listingCurrency: undefined, lastQuoteExchange: "NASDAQ", lastQuoteCurrency: "USD",
      lastCheckedPrice: 1, status: "triggered" as const, triggeredAt: START + 1 };
    expect(mergePriceRules([], [wrong], [base], true)).toEqual([armed]);
    expect(mergePriceRules([wrong], [], [base])).toEqual([armed]);
  });

  test("a rule missing from an older client's list keeps its same-arming currency without reviving the prior check", () => {
    const level = rule("a1", { symbol: "9001", exchange: "HKEX", targetPrice: 500 });
    const base = { ...level, lastQuoteCurrency: "USD", lastCheckedPrice: 388 };
    const wrong = { ...level, lastQuoteCurrency: "HKD", lastCheckedPrice: 612, status: "triggered" as const, triggeredAt: START };
    expect(mergePriceRules([wrong], [], [base], true)).toEqual([{ ...level, listingCurrency: "USD" }]);
    expect(mergePriceRules([wrong], [], [base])).toEqual([]);
    const legacy = { ...base, exchange: undefined, lastQuoteExchange: "HKEX" };
    expect(mergePriceRules([legacy], [], [legacy], true)).toEqual([legacy]);
  });

  test("every sync path drops an incompatible price and its trigger while keeping the chosen arming", () => {
    const merge = (mine: AlertRule[], theirs: AlertRule[], base = mine) => mergePriceRules(mine, theirs, base)[0]!;
    const bare = rule("a1", { symbol: "VOD", lastQuoteCurrency: "USD", lastCheckedPrice: 1, lastCheckedAt: START });
    const london = rule("a1", { symbol: "VOD", lastQuoteExchange: "LSE", lastQuoteCurrency: "GBP", lastCheckedPrice: 0.7 });
    const venueOnly = { ...london, lastQuoteCurrency: undefined };
    for (const base of [bare, venueOnly]) {
      expect(merge([bare], [london], [base])).toEqual(london);
      expect(merge([london], [bare], [base])).toEqual(london);
    }
    const level = rule("a1", { symbol: "0700", exchange: "HKEX", lastQuoteCurrency: "HKD", lastCheckedPrice: 388 });
    const bad = { ...level, lastQuoteCurrency: "CNY", lastCheckedPrice: 353, lastDisplayPrice: 353, lastQuoteExchange: "HKEX",
      lastCheckedAt: START, status: "triggered" as const, triggeredAt: START };
    const rearmed = { ...bad, armedAt: START };
    for (const result of [
      merge([level], [rearmed]), merge([rearmed], [level]), merge([bad], [{ ...bad, lastCheckedAt: START + 1 }]),
      merge([], [bad]), merge([bad], [], []), merge([bad], [bad]),
    ]) {
      expect(result.status).toBe("active");
      expect(result.triggeredAt).toBeUndefined();
      expect(result.lastCheckedPrice).toBeUndefined();
      expect(result.lastDisplayPrice).toBeUndefined();
      expect(result.lastQuoteCurrency).toBeUndefined();
      expect(result.exchange).toBe("HKEX");
    }
    expect(merge([level], [rearmed]).armedAt).toBe(START);
    expect(merge([level], [bad])).toEqual(level);
    const usd = { ...level, symbol: "9001", lastQuoteCurrency: "USD" };
    expect(merge([usd], [{ ...bad, symbol: "9001", lastQuoteCurrency: "HKD" }])).toEqual(usd);
  });

  test("a legacy USD pin survives two HKEX checks without verified counters", () => {
    const counter = rule("a1", { symbol: "9001", exchange: "HKEX", targetPrice: 500 });
    const prior = { ...counter, lastQuoteCurrency: "USD", lastCheckedPrice: 388 };
    const checked = { ...counter, lastCheckedPrice: 390, lastCheckedAt: START };
    const bare = { ...checked, exchange: undefined, lastCheckedPrice: 612, lastCheckedAt: START + 1 };
    const quote = createTestQuote({ symbol: "9001", exchangeName: "HKEX", price: 612, currency: "HKD" });
    for (const merged of mergeBothWays(checked, bare, prior)) {
      expect(merged.lastCheckedPrice).toBeUndefined();
      expect(alertQuoteError(merged, quote)).toBe("Wrong currency: HKD");
      expect(merged).toEqual({ ...counter, listingCurrency: "USD" });
      expect(alertQuoteError(merged, { ...quote, currency: "USD" })).toBeNull();
    }
  });

  test("a venue-only copy does not hide a verified currency on another copy", () => {
    const counter = rule("a1", { symbol: "9001", exchange: "HKEX" });
    const prior = { ...counter, lastQuoteExchange: "HKEX" };
    const usd = { ...counter, lastQuoteExchange: "XHKG", lastQuoteCurrency: "USD", lastCheckedPrice: 388 };
    const checked = { ...prior, lastCheckedPrice: 390, lastCheckedAt: START };
    for (const merged of mergeBothWays(usd, checked, prior)) {
      expect(merged).toEqual(usd);
    }
    const bare = { ...usd, exchange: undefined, lastQuoteExchange: undefined };
    for (const merged of mergeBothWays(bare, checked, prior)) expect(merged).toEqual(counter);
  });

  test("re-arming a venue-only copy recovers the prior counter unit before checking the new reading", () => {
    const counter = rule("a1", { symbol: "9001", exchange: "HKEX" });
    const prior = { ...counter, lastQuoteCurrency: "USD" };
    const old = { ...counter, lastQuoteExchange: "HKEX", lastCheckedPrice: 390 };
    const armed = { ...counter, armedAt: START };
    const bad = { ...armed, lastQuoteCurrency: "HKD", lastCheckedPrice: 612, status: "triggered" as const, triggeredAt: START };
    for (const newer of [armed, bad]) {
      for (const merged of mergeBothWays(old, newer, prior)) expect(merged).toEqual({ ...armed, listingCurrency: "USD" });
    }
    for (const merged of mergeBothWays(old, armed, { ...prior, exchange: undefined })) expect(merged).toEqual(armed);
  });

  test.each(["same arming", "new arming"])("a chart currency without a venue protects the London rule (%s)", (arming) => {
    const base = rule("a1", { symbol: "VOD", listingCurrency: "GBP" });
    const old = rule("a1", { symbol: "VOD", exchange: "LSE" });
    const current = arming === "new arming" ? { ...old, armedAt: START } : old;
    const wrong = { ...current, lastCheckedPrice: 1, lastQuoteCurrency: "USD", status: "triggered" as const, triggeredAt: START };
    const quote = createTestQuote({ symbol: "VOD", exchangeName: "LSE", currency: "GBP" });
    for (const prior of [base, { ...base, lastQuoteCurrency: "GBP" }]) {
      for (const merged of mergeBothWays(old, wrong, prior)) {
        expect(merged).toEqual({ ...current, listingCurrency: "GBP" });
        expect(alertQuoteError(merged, quote)).toBeNull();
        expect(alertQuoteError(merged, { ...quote, currency: "USD" })).toBe("Wrong currency: USD");
      }
    }
    const legacy = rule("a1", { symbol: "VOD", lastQuoteCurrency: "GBP" });
    for (const merged of mergeBothWays(old, current, legacy)) expect(merged).toEqual(current);
  });

  test("a later check without a counter cannot replace a verified crossing baseline", () => {
    const base = rule("a1", { symbol: "9001:HKEX", exchange: "HKEX", targetPrice: 500 });
    const unchecked = { ...base, lastCheckedPrice: 390, lastCheckedAt: START + 1 };
    expect(mergePriceRules([], [unchecked], null)).toEqual([base]);
    const verified = { ...base, lastCheckedPrice: 510, lastQuoteCurrency: "USD", lastCheckedAt: START };
    for (const merged of mergeBothWays(verified, unchecked, base)) {
      expect(merged).toMatchObject({ status: "active", lastCheckedPrice: 510, lastQuoteCurrency: "USD" });
    }
  });

  test.each(["9001", "9001:HKEX"])("first pull protects the local USD counter for %s", symbol => {
    const local = rule("a1", { symbol, exchange: symbol === "9001" ? "HKEX" : undefined, listingCurrency: "USD",
      lastQuoteExchange: "HKEX", lastQuoteCurrency: "USD", lastCheckedPrice: 90, lastCheckedAt: START });
    const remote = { ...local, exchange: "HKEX", listingCurrency: "HKD", lastQuoteCurrency: "HKD",
      lastCheckedPrice: 120, lastCheckedAt: START + 1, status: "triggered" as const, triggeredAt: START + 1 };
    expect(mergeLevel(local, remote, null)).toEqual(local);
    const unchecked = rule("a1", { symbol, exchange: local.exchange, listingCurrency: "USD" });
    expect(mergeLevel(unchecked, { ...remote, symbol: "9001" }, null)).toEqual(unchecked);
    const compatible = { ...remote, listingCurrency: "USD", lastQuoteCurrency: "USD" };
    expect(mergeLevel(local, compatible, null)).toEqual(compatible);
  });

  test.each(["EURONEXT", "EPA"])("first pull respects the local %s venue when the remote trigger is foreign", exchange => {
    const local = rule("a1", { symbol: "AIR", exchange });
    const remote = { ...local, exchange: "NYSE", lastQuoteExchange: "NYSE", lastQuoteCurrency: "USD",
      lastCheckedPrice: 320, status: "triggered" as const, triggeredAt: START };
    for (const copy of [remote, { ...remote, exchange: undefined }]) {
      expect(mergeLevel(local, copy, null)).toEqual(local);
    }
    const paris = { ...remote, exchange: "EPA", lastQuoteExchange: "EPA", lastQuoteCurrency: "EUR" };
    expect(mergeLevel(local, paris, null)).toEqual(paris);
  });

  test.each(["AIR", "AIR:EURONEXT"])("first pull drops a shared reading for %s without a verified board", symbol => {
    const base = rule("a1", { symbol, exchange: symbol === "AIR" ? "EURONEXT" : undefined,
      condition: "crosses", targetPrice: 100, armedAt: START });
    const active = { ...base, lastCheckedPrice: 90, lastCheckedAt: START, lastQuoteCurrency: "EUR" };
    const fired = { ...active, status: "triggered" as const, triggeredAt: START + 1, lastCheckedPrice: 110 };
    for (const reading of [active, fired]) {
      expect(mergePriceRules([], [reading], null)).toEqual([base]);
      const verified = { ...reading, lastQuoteExchange: "EPA" };
      expect(mergePriceRules([], [verified], null)).toEqual([verified]);
    }
  });

  test("a bare legacy reading cannot trigger a shared or concrete listing during sync", () => {
    const bare = rule("a1", { symbol: "AIR", lastQuoteCurrency: "USD", lastCheckedPrice: 320, lastCheckedAt: START });
    const fired = { ...bare, status: "triggered" as const, triggeredAt: START };
    for (const venue of [{ exchange: "EURONEXT" }, { exchange: "EPA" }, { symbol: "AIR:EURONEXT" }]) {
      const base = rule("a1", { symbol: "AIR", ...venue });
      for (const copy of [bare, fired, { ...fired, symbol: base.symbol }]) {
        for (const merged of mergeBothWays(base, copy, base)) expect(merged).toEqual(base);
        expect(mergePriceRules([copy], [], [base], true)).toEqual([base]);
      }
    }
  });

  test("a shared alert exchange rejects a foreign trigger and accepts a compatible board in either direction", () => {
    const base = rule("a1", { symbol: "AIR", exchange: "EURONEXT" });
    const fired = { ...base, exchange: "NYSE", lastQuoteExchange: "NYSE", lastQuoteCurrency: "USD",
      lastCheckedPrice: 320, status: "triggered" as const, triggeredAt: START };
    for (const wrong of [fired, { ...fired, exchange: undefined }, { ...fired, exchange: "EURONEXT" }]) {
      for (const merged of mergeBothWays(base, wrong, base)) expect(merged).toEqual(base);
      expect(mergePriceRules([wrong], [], [base], true)).toEqual([base]);
      for (const merged of mergeBothWays(wrong, wrong, base)) expect(merged).toEqual(base);
    }
    const paris = { ...base, exchange: "EPA", lastQuoteExchange: "EPA", lastQuoteCurrency: "EUR", lastCheckedPrice: 290 };
    for (const donor of [paris, { ...paris, exchange: undefined }, { ...paris, exchange: "EURONEXT" }]) {
      for (const merged of mergeBothWays(base, donor, base)) expect(merged).toEqual(paris);
    }
    expect(mergePriceRules([{ ...paris, exchange: undefined }], [], [base], true)).toEqual([paris]);
    const armed = { ...base, armedAt: START };
    const oldClient = { ...fired, armedAt: START, exchange: undefined };
    for (const merged of mergeBothWays(base, oldClient, base)) expect(merged).toEqual(armed);
    const pin = { ...base, exchange: "EPA" };
    for (const merged of mergeBothWays(base, pin, base)) expect(merged).toEqual(pin);
  });

  test.each(["OR.L:EPA", "OR.L:EURONEXT"])("sync discards a trigger on a contradictory ticker %s", symbol => {
    const base = rule("a1", { symbol });
    for (const metadata of [{ lastQuoteExchange: "EPA", lastQuoteCurrency: "EUR" }, {}]) {
      const fired = { ...base, ...metadata, status: "triggered" as const, lastCheckedPrice: 120, triggeredAt: START };
      for (const merged of mergeBothWays(base, fired, base)) expect(merged).toEqual(base);
    }
  });

  test("a matching quote cannot replace an explicit chart currency during sync", () => {
    const chart = rule("a1", { symbol: "VOD", listingCurrency: "GBP" });
    const london = rule("a1", { symbol: "VOD", exchange: "LSE" });
    const quote = { ...london, lastQuoteCurrency: "GBP", lastCheckedPrice: 0.7, lastCheckedAt: START };
    for (const merged of [...mergeBothWays(london, quote, chart), ...mergeBothWays(chart, quote, london)]) {
      expect(merged).toEqual({ ...quote, listingCurrency: "GBP" });
      const next = { ...london, lastCheckedPrice: 0.75, lastCheckedAt: START + 1 };
      expect(mergeLevel(merged, next)).toEqual(merged);
      const verified = { ...next, lastQuoteCurrency: "GBP" };
      expect(mergeLevel(merged, verified)).toEqual({ ...verified, listingCurrency: "GBP" });
    }
    expect(mergeLevel(quote, quote)).toEqual(quote);
    const bare = rule("a1", { symbol: "VOD", lastQuoteCurrency: "GBP" });
    for (const merged of mergeBothWays(london, quote, bare)) expect(merged).toEqual(quote);
  });

  test("a chart pin in the newer sync base rejects a false trigger in either direction", () => {
    const old = rule("a1", { symbol: "VOD", exchange: "LSE" });
    const armed = { ...old, armedAt: START };
    const base = rule("a1", { symbol: "VOD", armedAt: START, listingCurrency: "GBP" });
    const wrong = { ...armed, lastQuoteCurrency: "USD", lastCheckedPrice: 1, status: "triggered" as const, triggeredAt: START };
    const quote = createTestQuote({ symbol: "VOD", exchangeName: "LSE", currency: "USD" });
    for (const current of [wrong, { ...wrong, exchange: undefined }]) {
      for (const merged of mergeBothWays(old, current, base)) {
        expect(merged).toEqual({ ...armed, listingCurrency: "GBP" });
        expect(alertQuoteError(merged, quote)).toBe("Wrong currency: USD");
      }
    }
    const legacy = rule("a1", { symbol: "VOD", armedAt: START, lastQuoteCurrency: "GBP" });
    for (const merged of mergeBothWays(old, armed, legacy)) expect(merged).toEqual(armed);
  });

  test("a changed listing keeps the newer arming's venue and unit even when the editor omitted them", () => {
    const base = rule("a1", { symbol: "VOD", exchange: "LSE", listingCurrency: "GBP", armedAt: START });
    const bare = rule("a1", { symbol: "VOD", armedAt: START });
    const old = rule("a1", { symbol: "VOD", exchange: "NASDAQ", listingCurrency: "USD" });
    for (const previous of [old, { ...old, symbol: "AAPL" }]) {
      for (const merged of mergeBothWays(previous, bare, base)) expect(merged).toEqual(base);
      const wrong = { ...bare, exchange: "LSE", lastCheckedPrice: 1, lastQuoteCurrency: "USD", status: "triggered" as const };
      for (const merged of mergeBothWays(previous, wrong, base)) expect(merged).toEqual(base);
    }
  });

  test("a newer chart pin is checked against the venue supplied by either arming", () => {
    const bare = rule("a1", { symbol: "0700" });
    const hk = { ...bare, exchange: "HKEX" };
    const base = { ...bare, listingCurrency: "CNY", armedAt: START };
    for (const [old, current] of [[bare, hk], [hk, bare]] as const) {
      for (const merged of mergeBothWays(old, { ...current, armedAt: START }, base)) {
        expect(merged).toEqual({ ...hk, armedAt: START });
      }
    }
  });

  test.each(["empty", "previous arming"])("an agreed incompatible pin survives sync with base %s", kind => {
    const level = rule("a1", { symbol: "AAPL", exchange: "NASDAQ", listingCurrency: "GBP", armedAt: START });
    const base = kind === "empty" ? [] : [rule("a1", { symbol: "AAPL", exchange: "NASDAQ", listingCurrency: "USD" })];
    const [merged] = mergePriceRules([level], [level], base);
    expect(merged).toEqual(level);
    const quote = createTestQuote({ symbol: "AAPL", exchangeName: "NASDAQ", currency: "USD", price: 310 });
    expect(alertQuoteError(merged!, quote)).not.toBeNull();
  });

  test("an agreed threshold keeps its currency across equivalent US venues in either direction", () => {
    const nasdaq = rule("a1", { symbol: "AAPL", exchange: "NASDAQ", listingCurrency: "GBP", armedAt: START });
    const nyse = { ...nasdaq, exchange: "NYSE" };
    const quote = createTestQuote({ symbol: "AAPL", exchangeName: "NASDAQ", currency: "USD", price: 310 });
    for (const base of [[], [rule("a1", { symbol: "AAPL", exchange: "NASDAQ", listingCurrency: "USD" })]]) {
      for (const [mine, theirs] of [[nasdaq, nyse], [nyse, nasdaq]] as const) {
        const [merged] = mergePriceRules([mine], [theirs], base);
        expect(merged?.listingCurrency).toBe("GBP");
        expect(alertQuoteError(merged!, quote)).not.toBeNull();
      }
    }
  });

  test("an unverified or conflicting donor cannot supply a unilateral pin without a base", () => {
    const healthy = rule("a1", { symbol: "AAPL", exchange: "NASDAQ", lastQuoteCurrency: "USD",
      lastQuoteExchange: "NASDAQ", lastCheckedPrice: 190, lastCheckedAt: START });
    const bare = rule("a1", { symbol: "AAPL", listingCurrency: "GBP" });
    for (const donor of [bare, { ...bare, exchange: "NYSE" }, { ...bare, symbol: "AAPL:NASDAQ", exchange: "LSE" }]) {
      for (const [mine, theirs] of [[healthy, donor], [donor, healthy]] as const) {
        const [merged] = mergePriceRules([mine], [theirs], []);
        expect(merged).toMatchObject({ exchange: "NASDAQ", lastQuoteCurrency: "USD", lastCheckedPrice: 190 });
        expect(merged?.listingCurrency).toBeUndefined();
      }
    }
  });

  test("a first pull checks both currency donors while keeping edits made during the pull", () => {
    const healthy = rule("a1", { symbol: "AAPL", exchange: "NASDAQ", lastQuoteCurrency: "USD",
      lastQuoteExchange: "NASDAQ", lastCheckedPrice: 190, lastCheckedAt: START });
    const donor = rule("a1", { symbol: "AAPL", exchange: "NASDAQ", listingCurrency: "GBP" });
    for (const [mine, theirs] of [[donor, healthy], [healthy, donor]] as const) {
      expect(mergeLevel(mine, theirs, null)).toEqual(healthy);
      const remote = { ...theirs, message: "remote" };
      expect(mergeLevel(mine, remote, null)).toEqual({ ...healthy, message: "remote" });
      expect(mergeLevel({ ...mine, message: "edited" }, remote, null, mine)).toEqual({ ...healthy, message: "edited" });
    }
  });

  test("an incompatible donor pin cannot replace a verified reading in either direction", () => {
    const healthy = rule("a1", { symbol: "AAPL", exchange: "NASDAQ", lastQuoteCurrency: "USD",
      lastQuoteExchange: "NASDAQ", lastCheckedPrice: 190, lastCheckedAt: START });
    const donor = rule("a1", { symbol: "AAPL", exchange: "NASDAQ", listingCurrency: "GBP" });
    const quote = createTestQuote({ symbol: "AAPL", exchangeName: "NASDAQ", currency: "USD" });
    for (const merged of mergeBothWays(healthy, donor, healthy)) {
      expect(merged).toEqual(healthy);
      expect(alertQuoteError(merged, quote)).toBeNull();
    }
    for (const merged of mergeBothWays(healthy, donor, donor)) {
      expect(merged).toEqual(donor);
      expect(alertQuoteError(merged, quote)).not.toBeNull();
    }
  });

  test("an explicit currency must agree with the venue learned during sync", () => {
    const bare = rule("a1", { symbol: "0700", listingCurrency: "CNY" });
    const listing = rule("a1", { symbol: "0700", exchange: "HKEX" });
    for (const current of [listing, { ...listing, armedAt: START }]) {
      for (const merged of mergeBothWays(bare, current)) expect(merged).toEqual(current);
    }
    const other = rule("a1", { symbol: "9001", listingCurrency: "USD" });
    for (const merged of mergeBothWays(listing, { ...listing, armedAt: START }, other)) {
      expect(merged.listingCurrency).toBeUndefined();
    }
  });

  test("discarding both readings retains the counter unit without rewriting unchanged legacy rules", () => {
    const counter = rule("a1", { symbol: "9001", exchange: "HKEX" });
    const legacy = { ...counter, lastQuoteCurrency: "USD", lastCheckedPrice: 388 };
    const wrong = { ...counter, lastQuoteCurrency: "HKD", lastCheckedPrice: 612, status: "triggered" as const, triggeredAt: START };
    for (const merged of mergeBothWays(wrong, { ...wrong, lastCheckedPrice: 615 }, legacy)) {
      expect(merged).toEqual({ ...counter, listingCurrency: "USD" });
    }
    expect(mergeLevel(legacy, legacy)).toEqual(legacy);
    for (const merged of mergeBothWays(legacy, wrong, legacy)) expect(merged).toEqual(legacy);
  });

  test.each(["baseline", "trigger"])("a named HKEX counter rejects a different unit's %s even without a quote currency", (kind) => {
    const base = rule("a1", { symbol: "9001:HKEX", listingCurrency: "USD", condition: "above", targetPrice: 500 });
    const good = { ...base, lastCheckedPrice: 388, lastCheckedAt: START };
    const wrong = { ...base, listingCurrency: "HKD", lastCheckedPrice: 612, lastCheckedAt: START + 1,
      ...(kind === "trigger" ? { status: "triggered" as const, triggeredAt: START + 1 } : {}) };
    expect(mergeBothWays(good, wrong, base)).toEqual([good, good]);
    const armed = { ...base, exchange: "HKEX", armedAt: START };
    const current = { ...wrong, armedAt: START };
    expect(mergeBothWays(good, current, armed)).toEqual([armed, armed]);
    expect(mergePriceRules([current], [], [armed], true)).toEqual([armed]);
    expect(mergeBothWays(good, current, base)).toEqual([current, current]);
  });

  test("a synced USD arming keeps its baseline over an older HKD reading unless the listing has an explicit pin", () => {
    const counter = rule("a1", { symbol: "9001", exchange: "HKEX", condition: "above", targetPrice: 500 });
    const old = { ...counter, lastQuoteCurrency: "HKD", lastCheckedPrice: 612 };
    const base = { ...counter, armedAt: START, lastQuoteCurrency: "USD", lastCheckedPrice: 388 };
    const current = { ...base, lastCheckedAt: START + 1 };
    const hkd = createTestQuote({ symbol: "9001", exchangeName: "HKEX", currency: "HKD", price: 612 });
    const usd = { ...hkd, currency: "USD" };
    for (const merged of mergeBothWays(old, current, base)) {
      expect(merged).toEqual(current);
      expect(alertQuoteError(merged, hkd)).toBe("Wrong currency: HKD");
      expect(alertQuoteError(merged, usd)).toBeNull();
      expect(evaluateAlert(merged, usd.price)).toBe(true);
    }
    for (const merged of mergeBothWays({ ...old, listingCurrency: "HKD" }, current, base)) {
      expect(merged).toEqual({ ...counter, armedAt: START, listingCurrency: "HKD" });
      expect(alertQuoteError(merged, hkd)).toBeNull();
      expect(alertQuoteError(merged, usd)).toBe("Wrong currency: USD");
    }
  });

  test("a newer arming inherits the unit across aliases, never across a deliberate venue change", () => {
    const bare = rule("a1", { symbol: "VOD", lastQuoteCurrency: "USD" });
    const london = rule("a1", { symbol: "VOD:LSE", armedAt: START });
    expect(mergeLevel(bare, london)).toEqual(london);
    expect(mergeLevel(london, bare)).toEqual(london);
    const usd = rule("a1", { symbol: "9001", exchange: "XHKG", lastQuoteCurrency: "USD", lastCheckedPrice: 389 });
    for (const symbol of ["9001", "9001:HKEX"]) {
      const swapped = { ...usd, symbol, exchange: "HKEX", armedAt: START, lastQuoteCurrency: "HKD", lastCheckedPrice: 612,
        status: "triggered" as const, triggeredAt: START };
      const firstPull = mergeBothWays(usd, swapped, null);
      for (const result of [...mergeBothWays(usd, swapped, usd), ...firstPull]) {
        expect(result).toMatchObject({ exchange: "HKEX", listingCurrency: "USD", status: "active", armedAt: START });
        expect(result.lastCheckedPrice).toBeUndefined();
        expect(result.triggeredAt).toBeUndefined();
      }
    }
    const bank = rule("a1", { symbol: "000001", lastQuoteExchange: "SZSE", lastQuoteCurrency: "CNY", lastCheckedPrice: 12 });
    const index = rule("a1", { symbol: "000001:SSE", armedAt: START });
    expect(mergeLevel(bank, index)).toEqual(index);
    const explicit = rule("a1", { symbol: "000001", exchange: "SSE", armedAt: START });
    expect(mergeLevel(bank, explicit)).toEqual(explicit);
    const misread = { ...bank, armedAt: START, status: "triggered" as const, triggeredAt: START };
    const restored = mergeLevel({ ...explicit, armedAt: undefined, lastQuoteCurrency: "CNY" }, misread);
    expect(restored).toMatchObject({ status: "active", exchange: "SSE", listingCurrency: "CNY" });
    expect(restored.lastCheckedPrice).toBeUndefined();
    const vix = rule("a1", { symbol: "^VIX", exchange: "CXI", lastQuoteExchange: "CBOE INDICES", lastQuoteCurrency: "USD",
      status: "triggered", lastCheckedPrice: 21, triggeredAt: START });
    expect(mergeLevel(vix, vix)).toEqual(vix);
  });

  test("a rule only checked never refuses a pull, whichever side checked it last", () => {
    const base = createDefaultConfig("/tmp/gloomberb-sync-alert-check-test");
    const config = (rules: AlertRule[], other: AppState["config"]["pluginConfig"] = {}) => (
      { ...base, pluginConfig: { ...base.pluginConfig, alerts: { alerts: JSON.stringify(rules) }, ...other } }
    );
    const checked = (id: string, at: number) => rule(id, { lastCheckedAt: at, lastCheckedPrice: at });
    const synced = config([checked("a1", 1_000)]);
    // A more recent bare price cannot establish a crossing on the pinned listing.
    const reading = { ...checked("a1", 1_000), exchange: "NASDAQ", listingCurrency: "USD", targetPrice: 1_500 };
    const pinned = config([reading]);
    for (const merged of mergeBothWays(reading, { ...checked("a1", 2_000), targetPrice: 1_500 })) {
      expect(merged).toEqual(reading);
      expect(evaluateAlert(merged, 1_200)).toBe(false);
      expect(evaluateAlert(merged, 1_600)).toBe(true);
    }
    const rearmed = collectCoreConfigPayload(config([rule("a1", { armedAt: START })]));
    const next = mergeConfigPayload(pinned, rearmed, pinned, collectCoreConfigPayload(pinned))!;
    expect(parsed<AlertRule>(next.pluginConfig.alerts!.alerts)[0]).toEqual({
      ...rule("a1", { armedAt: START }), exchange: "NASDAQ", listingCurrency: "USD",
    });
    const swapped = collectCoreConfigPayload(config([{ ...checked("a1", 2_500), lastQuoteCurrency: "CNY",
      lastQuoteExchange: "NASDAQ", status: "triggered", triggeredAt: 2_500 }]));
    const kept = mergeConfigPayload(pinned, swapped, pinned, collectCoreConfigPayload(pinned))!;
    expect(parsed<AlertRule>(kept.pluginConfig.alerts!.alerts)[0]).toMatchObject({
      exchange: "NASDAQ", listingCurrency: "USD", status: "active", lastCheckedPrice: 1_000,
    });
    const cloud = collectCoreConfigPayload(config([checked("a1", 1_500), checked("b1", 1)], { notes: { size: "large" } }));
    for (const [local, newest] of [[synced, 1_500], [config([checked("a1", 2_000)]), 2_000]] as const) {
      const merged = mergeConfigPayload(local, cloud, local, collectCoreConfigPayload(synced))!;
      expect(parsed<AlertRule>(merged.pluginConfig.alerts!.alerts)).toEqual([checked("a1", newest), checked("b1", 1)]);
      expect(merged.pluginConfig.notes).toEqual({ size: "large" });
    }
  });

  /**
   * Half an hour of an app checking an alert every `every` seconds, on its real timers; `poll` as while it is in
   * front. Returns when it wrote its copy.
   */
  async function writesWhileChecking({ every, poll, failAt = [] }: { every: number; poll: boolean; failAt?: number[] }) {
    jest.useFakeTimers({ now: START });
    clock = START;
    const cloud = createSharedCloud();
    const device = alertDevice(cloud, "a");
    try {
      device.update(() => [rule("a1", { targetPrice: 1_000 })]);
      await device.sync("startup");
      const writes: number[] = [];
      let attempts = 0;
      device.beforePush = async () => {
        attempts += 1;
        if (failAt.includes(attempts)) throw new Error("unreachable");
      };
      device.afterPush = () => { writes.push((Date.now() - START) / 1_000); };
      for (let second = 1; second <= 30 * 60; second += 1) {
        jest.advanceTimersByTime(1_000);
        if (second % every === 0) {
          device.check(250 + (second % 7));
          device.changed();
        }
        if (poll && second % 15 === 0) void device.sync("poll");
        for (let turn = 0; turn < 40; turn += 1) await Promise.resolve();
      }
      const times = [0, ...writes];
      return { writes, longestGap: Math.max(...times.slice(1).map((at, index) => at - times[index]!)), cloud, device };
    } finally {
      jest.useRealTimers();
    }
  }

  test("checks alone are written every few minutes, not at every check, and well inside the 15 minutes that mean a closed app", async () => {
    const front = await writesWhileChecking({ every: 15, poll: true });
    // The first reading after a rule is armed goes out at once: a crossing is judged from it.
    expect(front.writes[0]).toBeLessThan(20);
    // Every check was a write before: 120 of them.
    expect(front.writes.length).toBe(8);
    expect(front.longestGap).toBe(4 * 60);
    // Hidden, with the slowest check: no poll comes along, only checks and the timer behind them.
    const hidden = await writesWhileChecking({ every: 300, poll: false });
    expect(hidden.longestGap).toBeLessThanOrEqual(5 * 60 + 5);
    // Two writes in a row that fail are tried again a minute later each, without waiting for the next check.
    const failing = await writesWhileChecking({ every: 300, poll: false, failAt: [3, 4] });
    expect(failing.longestGap).toBeLessThanOrEqual(7 * 60 + 5);
  });

  test("a closing app leaves its last check behind, and one another device outran leaves that device's copy", async () => {
    const { cloud, a, b } = await pair();
    a.check(250);
    await a.sync("state-change");
    later();
    a.check(275);
    b.set("notes", "size", "large");
    await a.sync("poll");
    const cloudPrice = () => parsed<AlertRule>(cloud.config()?.pluginConfig.alerts?.alerts)[0]!.lastCheckedPrice;
    expect(cloudPrice()).toBe(250);
    await a.flush();
    expect(cloudPrice()).toBe(275);
    const revision = cloud.revision();
    await a.flush();
    expect(cloud.revision()).toBe(revision);

    await b.sync("state-change");
    later();
    a.check(290);
    await a.flush();
    expect(cloud.config()?.pluginConfig.notes).toEqual({ size: "large" });
    expect(cloudPrice()).toBe(275);
    await a.sync("poll");
    expect(a.setting("notes", "size")).toBe("large");
  });
});

const filedRow = (symbol: string) => createTestTicker(symbol, symbol, { portfolios: ["main"] });

// Every way the answer to a push can go missing, then what follows it before the next sync.
test.each([
  { after: "restart", bought: "after the pull" }, { after: "peer", bought: "after the pull" },
  { after: "restart", bought: "while the pull is saved" }, { after: "peer", bought: "while the pull is saved" },
])("a lot sold after its push went unanswered does not come back ($after, bought $bought)", async ({ after, bought }) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const [held, peers, own] = [extraLot("main", 1), extraLot("main", 2), extraLot("main", 3)];
    await a.setTickers([extraRow(held)]);
    await a.sync();
    await b.sync();
    await a.sync();

    // A takes the peer's lot in a pull whose own push never lands, so its last confirmed copy is older than its holdings.
    await b.setTickers([extraRow(held, peers)]);
    await b.sync();
    await a.saveRow(filedRow("OTHER"));
    if (bought === "while the pull is saved") a.setAfterSave(() => a.saveRow(extraRow(held, peers, own)));
    a.setBeforePush(async () => { throw new Error("offline"); });
    await a.sync();
    if (bought === "after the pull") await a.saveRow(extraRow(held, peers, own));
    expect(lotsIn(a, "main")).toEqual(["manual 1", "manual 2", "manual 3"]);
    a.setAfterPush(() => { throw new Error("connection lost"); });
    await a.sync();
    expect(a.controller.getStatus().phase).toBe("error");

    if (after === "restart") await a.restart();
    else {
      await b.sync();
      await b.saveRow(filedRow("THIRD"));
      await b.sync();
    }
    await a.saveRow(extraRow(held, peers));
    await a.sync();
    // The copy this device sent proves the sale. One a peer wrote since does not, and is asked about.
    const conflict = a.controller.getManualLotConflict();
    expect(conflict?.scopes.map(({ choices }) => choices)).toEqual(after === "peer" ? [["keep-local", "use-cloud"]] : undefined);
    if (conflict) expect((await a.controller.resolveManualLotConflict(conflict.id, "keep-local")).ok).toBe(true);
    await b.sync();
    await a.sync();
    for (const device of [a, b]) {
      expect(device.controller.getStatus().phase).toBe("synced");
      expect(lotsIn(device, "main")).toEqual(["manual 1", "manual 2"]);
    }
  } finally {
    a.close();
    b.close();
  }
});

test("no push goes out before the lots in it are on disk, however often that is refused", async () => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  try {
    await a.setTickers([extraRow(extraLot("main", 1))]);
    await a.sync();
    const { revision } = env;
    await a.saveRow(extraRow(extraLot("main", 1), extraLot("main", 2)));
    a.refuseStrictWrites(2);
    for (const _ of [1, 2]) {
      await a.sync();
      expect([a.controller.getStatus().phase, env.revision]).toEqual(["error", revision]);
    }
    await a.sync();
    expect([a.controller.getStatus().phase, env.revision]).toEqual(["synced", revision + 1]);
  } finally {
    a.close();
  }
});

test.each(["kept", "lost"])("Keep both never doubles a lot this device already sent (its record is %s)", async (record) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const [held, sent] = [extraLot("main", 1), extraLot("main", 2)];
    await a.setTickers([extraRow(held)]);
    await a.sync();
    await b.sync();
    await a.sync();
    await a.setTickers([extraRow(held, sent)]);
    a.setAfterPush(() => { throw new Error("connection lost"); });
    await a.sync();
    if (record === "lost") a.forgetMemos();
    await a.restart();
    await a.setTickers([extraRow(sent)]);
    await a.sync();
    const conflict = a.controller.getManualLotConflict();
    expect(conflict?.scopes.map(({ choices }) => choices)).toEqual(record === "lost" ? [["keep-local", "use-cloud"]] : undefined);
    if (conflict) expect((await a.controller.resolveManualLotConflict(conflict.id, "keep-local")).ok).toBe(true);
    await b.sync();
    for (const device of [a, b]) expect(lotsIn(device, "main")).toEqual(["manual 2"]);
  } finally {
    a.close();
    b.close();
  }
});

test("a refused push leaves no record that would ask about a purchase", async () => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    await a.setTickers([extraRow(extraLot("main", 1))]);
    await a.sync();
    await b.sync();
    await a.saveRow(extraRow(extraLot("main", 1), extraLot("main", 2)));
    // Two writes of the other device's between this one's pull and its push.
    a.setBeforePush(async () => {
      for (const symbol of ["OTHER", "THIRD"]) {
        await b.saveRow(filedRow(symbol));
        await b.sync();
      }
    });
    await a.sync();
    expect(env.rejected).toBe(1);
    expect(a.controller.getManualLotConflict()).toBeNull();
    await b.sync();
    for (const device of [a, b]) expect(lotsIn(device, "main")).toEqual(["manual 1", "manual 2"]);
  } finally {
    a.close();
    b.close();
  }
});

test.each(["refused", "lost"])("a second edit made elsewhere while a push is %s is not taken back", async (push) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  type Config = AppState["config"];
  const edit = (name: string, targets: Record<string, number>, order: string[]) => b.configure((config: Config) => ({
    ...config,
    watchlists: config.watchlists.map((list) => ({ ...list, name: `${name} ${list.id}`, order })),
    portfolios: config.portfolios.map((book) => ({ ...book, name: `${name} ${book.id}`, targetWeights: targets })),
  }));
  const book = (id: string) => ({ id, name: id, currency: "USD" });
  const row = (watchlists: string[], portfolios: string[], tags: string[]) => createTestTicker("LOT", "LOT", { watchlists, portfolios, tags });
  try {
    b.configure((config) => ({
      ...config,
      watchlists: [...config.watchlists, { id: "old", name: "old" }],
      portfolios: [...config.portfolios, book("old")],
    }));
    await b.saveRow(row(["watchlist", "old"], [], []));
    await b.sync();
    await a.sync();
    b.configure((config) => ({
      ...config,
      watchlists: [...config.watchlists, { id: "new", name: "new" }],
      portfolios: [...config.portfolios, book("new")],
    }));
    edit("First", { AAPL: 1 }, ["AAPL", "MSFT"]);
    await b.saveRow(row(["watchlist", "old"], ["main"], ["first"]));
    await b.sync();
    a.configure((config) => ({ ...config, watchlists: [...config.watchlists, { id: "own", name: "own" }] }));
    a.setBeforePush(async () => {
      b.configure((config) => ({
        ...config,
        watchlists: config.watchlists.filter(({ id }) => id !== "old"),
        portfolios: config.portfolios.filter(({ id }) => id !== "old"),
      }));
      edit("Second", { MSFT: 2 }, ["MSFT", "AAPL"]);
      await b.saveRow(row(["watchlist"], [], ["second"]));
      await b.sync();
      if (push === "lost") throw new Error("offline");
    });
    await a.sync();
    expect(env.rejected).toBe(push === "refused" ? 1 : 0);
    // A push that never got there is made up for by the next sync.
    if (push === "lost") await a.sync();
    await b.sync();
    for (const { state: { config, tickers } } of [a, b]) {
      expect(Object.fromEntries(config.watchlists.map(({ id, name, order }) => [id, [name, order]]))).toEqual({
        watchlist: ["Second watchlist", ["MSFT", "AAPL"]], new: ["Second new", ["MSFT", "AAPL"]], own: ["own", undefined],
      });
      expect(Object.fromEntries(config.portfolios.map(({ id, name, targetWeights }) => [id, [name, targetWeights]]))).toEqual({
        main: ["Second main", { MSFT: 2 }], new: ["Second new", { MSFT: 2 }],
      });
      expect(tickers.get("LOT")!.metadata).toMatchObject({ watchlists: ["watchlist"], portfolios: [], tags: ["second"] });
    }
  } finally {
    a.close();
    b.close();
  }
});

test.each([
  "{\"ticker\":\"LOT\",\"positions\":[{\"portf", "null", "{\"ticker\":\"LOT\",\"positions\":{\"0\":1}}", "{\"positions\":[]}",
])("a stored row that cannot be read is no sale and stays as it is: %s", async (damaged) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    a.configure(withExtraPortfolio("extra"));
    await a.setTickers([extraRow(extraLot("main", 1), extraLot("extra", 5)), filedRow("OTHER")]);
    await a.sync();
    await b.sync();
    await a.sync();
    const before = b.storedRow("LOT")!;
    b.storedRow("LOT", damaged);
    await b.restart();
    expect(b.state.tickers.has("LOT")).toBe(false);

    // On collect: this device's own change goes out, and the row it cannot read goes out as the cloud has it.
    await b.saveRow(filedRow("THIRD"));
    await b.sync();
    expect(b.controller.getStatus().phase).toBe("synced");
    await a.sync();
    expect([...a.state.tickers.keys()].sort()).toEqual(["LOT", "OTHER", "THIRD"]);
    expect(lotsIn(a, "main")).toEqual(["manual 1"]);

    // On pull: the other device's changes arrive, and the row is neither asked about nor written over.
    await a.saveRow(extraRow(extraLot("main", 1), extraLot("main", 2), extraLot("extra", 5)));
    await a.saveRow(filedRow("FOURTH"));
    await a.sync();
    await b.sync();
    expect(b.controller.getManualLotConflict()).toBeNull();
    expect(b.controller.getStatus().phase).toBe("synced");
    expect(b.state.tickers.has("FOURTH")).toBe(true);
    expect(b.storedRow("LOT")).toBe(damaged);
    await b.saveRow(extraRow(extraLot("main", 9))).then(() => { throw new Error("written over"); }, () => {});
    expect(b.storedRow("LOT")).toBe(damaged);
    const revision = env.revision;
    await a.sync();
    await b.sync();
    expect(env.revision).toBe(revision);

    // Put right, it takes what it missed: being behind was no edit.
    b.storedRow("LOT", before);
    await b.restart();
    await b.sync();
    await a.sync();
    for (const device of [a, b]) {
      expect(device.controller.getManualLotConflict()).toBeNull();
      expect([lotsIn(device, "main"), lotsIn(device, "extra")]).toEqual([["manual 1", "manual 2"], ["manual 5"]]);
    }
  } finally {
    a.close();
    b.close();
  }
});

test("a row that cannot be read as its account signs out comes back with the account, and is no sale", async () => {
  const env = createManualLotSyncHarness();
  let account = "one";
  let session = {};
  const a = env.makeDevice("a", { accountId: () => account, sessionIdentity: () => session, useWorkspaceStore: true });
  const b = env.makeDevice("b");
  const switchTo = async (next: string) => {
    [account, session] = [next, {}];
    if (next === "two") a.setBeforePull(async () => { throw new Error("offline"); });
    await a.sync();
  };
  try {
    await a.setTickers([extraRow(extraLot("main", 1)), filedRow("OTHER")]);
    await a.sync();
    await b.sync();
    a.storedRow("LOT", "{");
    await a.restart();
    await switchTo("two");
    expect([a.state.tickers.size, a.storedRow("LOT")]).toEqual([0, undefined]);
    expect(a.setAside()).toEqual({ LOT: ["{"] });
    await switchTo("one");
    await b.sync();
    await a.sync();
    for (const device of [a, b]) {
      expect(device.controller.getManualLotConflict()).toBeNull();
      expect(lotsIn(device, "main")).toEqual(["manual 1"]);
      expect(device.state.tickers.has("OTHER")).toBe(true);
    }
  } finally {
    a.close();
    b.close();
  }
});

test.each([0, 1, 2, 3])("a stop at history write %i keeps what is known of a row that cannot be read", async (write) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    const held = extraRow(extraLot("main", 1));
    await a.setTickers([held]);
    await a.sync();
    await b.sync();
    await a.saveRow(extraRow(extraLot("main", 1), extraLot("main", 2)));
    await a.sync();
    // Pulled, while this device's own push does not get through: the second lot is on record, not in the baseline.
    await b.saveRow(filedRow("OTHER"));
    b.setBeforePush(async () => { throw new Error("offline"); });
    await b.sync();
    expect(lotsIn(b, "main")).toEqual(["manual 1", "manual 2"]);
    const before = b.storedRow("LOT")!;
    b.storedRow("LOT", "{");
    await b.restart();
    b.stopAtHistoryWrite(write);
    await b.sync().catch(() => {});
    b.storedRow("LOT", before);
    await b.restart();

    await a.sync();
    await a.saveRow(held);
    await a.sync();
    await b.sync();
    await a.sync();
    for (const device of [a, b]) {
      expect(device.controller.getManualLotConflict()).toBeNull();
      expect(lotsIn(device, "main")).toEqual(["manual 1"]);
      expect(device.state.tickers.has("OTHER")).toBe(true);
    }
  } finally {
    a.close();
    b.close();
  }
});

test.each(["sold once the app has opened", "added to by a command before that"])("a row saved as its pull was stopped is known to hold those lots: %s", async (edit) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  const [first, second, third] = [extraLot("main", 1), extraLot("main", 2), extraLot("main", 3)];
  try {
    await a.setTickers([extraRow(first)]);
    await a.sync();
    await b.sync();
    await a.saveRow(extraRow(first, second));
    await a.sync();
    // Killed once the row is stored and before that is on record.
    b.setAfterSave(async () => {
      b.controller.clearRuntime();
      throw new Error("stopped");
    });
    await b.sync().catch(() => {});
    await b.restart();
    expect(lotsIn(b, "main")).toEqual(["manual 1", "manual 2"]);
    const isSold = edit.startsWith("sold");
    if (isSold) {
      b.setBeforePull(async () => { throw new Error("offline"); });
      await b.sync();
    }
    await b.saveRow(isSold ? extraRow(first) : extraRow(first, second, third));
    await b.sync();
    const conflict = b.controller.getManualLotConflict();
    if (isSold) expect(conflict).toBeNull();
    else {
      // The cloud's second lot is not one more: adding both sides up is not offered.
      expect(conflict!.scopes[0]!.choices).toEqual(["keep-local", "use-cloud"]);
      expect((await b.controller.resolveManualLotConflict(conflict!.id, "keep-local")).ok).toBe(true);
    }
    await a.sync();
    for (const device of [a, b]) {
      expect(lotsIn(device, "main")).toEqual(isSold ? ["manual 1"] : ["manual 1", "manual 2", "manual 3"]);
    }
  } finally {
    a.close();
    b.close();
  }
});

test.each(["restart", "reload"])("rows the app failed to load at startup are not sold, and a %s shows them", async (after) => {
  const env = createManualLotSyncHarness();
  const a = env.makeDevice("a");
  const b = env.makeDevice("b");
  try {
    await a.setTickers([extraRow(extraLot("main", 1))]);
    await a.sync();
    await b.sync();
    await b.restart();
    b.dropView();
    await b.sync();
    b.configure(withExtraPortfolio("extra"));
    await b.sync();
    expect(b.controller.getStatus().phase).toBe("synced");
    await a.saveRow(extraRow(extraLot("main", 1), extraLot("main", 2)));
    await a.sync();
    await b.sync();
    expect(lotsIn(a, "main")).toEqual(["manual 1", "manual 2"]);
    if (after === "restart") await b.restart();
    else await b.showStoredRows();
    await b.sync();
    await a.sync();
    for (const device of [a, b]) {
      expect(device.state.config.portfolios.some(({ id }) => id === "extra")).toBe(true);
      expect(lotsIn(device, "main")).toEqual(["manual 1", "manual 2"]);
    }
  } finally {
    a.close();
    b.close();
  }
});
