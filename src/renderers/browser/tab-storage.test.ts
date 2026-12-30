import { runTickerWrite } from "../../data/ticker-writes";
import { upsertTickerFromSearchResult } from "../../tickers/search/upsert";
import { needsCompanyPicks, planCompanyPicks, saveCompanyPickRows } from "../../tickers/company-picks";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { appReducer, createInitialState, type AppAction, type AppState } from "../../core/state/app/state";
import { JsonPersistence } from "../../data/json-persistence";
import { BROWSER_SAVED_DATA_KEY, BROWSER_STORAGE_KEYS, type StorageLike } from "../../data/json-storage";
import { JsonTickerRepository } from "../../data/json-ticker-repository";
import { coreConfigSyncContributor, createCoreSyncContributors } from "../../sync/core-contributors";
import { createSharedCloud } from "../../test-support/sync-cloud";
import { untouchedStarter } from "../../sync/starter-layouts";
import { createTestTicker } from "../../test-support/ticker";
import { createDefaultConfig, createPaneInstance, type AppConfig, type LayoutConfig } from "../../types/config";
import type { TickerMetadata, TickerPosition } from "../../types/ticker";
import { setConfigStoreHost } from "../../data/config/store";
import { isAccountWorkspaceBlocked } from "../../sync/account-workspace";
import { createAccountWorkspaceStore, createSyncBaselineStore, forgetSyncedRows, recordAccountCreation } from "../../sync/baseline";
import { createSessionEndStore, type SessionEndStore } from "../../sync/session-end";
import { defaultWatchlistTickers } from "../../tickers/starter-symbols";
import { CloudSyncController } from "../../sync/controller";
import { saveConfigImmediately, scheduleConfigSave } from "../../state/config-save-scheduler";
import { flushPendingPersistence } from "../../state/persist-scheduler";
import { createBrowserConfigStore, BROWSER_DATA_DIR } from "./config-host";
import { TabStorage } from "./tab-storage";

interface OpenTab {
  events: EventTarget;
  channel: EventTarget;
  /** What a tab too busy to hear of the others' writes still reads, and what it hears of once it is not. */
  busy: { seen: Map<string, string>; late: Array<() => void> } | null;
  /** Its page is gone: nothing it still does reaches storage. */
  closed?: boolean;
}

/** One browser profile: every tab's local storage, the `storage` events each write sends the other tabs, and their channel. */
class Browser {
  readonly values = new Map<string, string>();
  writes = 0;
  full = false;
  /** How many characters storage holds, keys included. */
  quota = Infinity;
  /** The page that writes next closes after this many more writes. */
  closesAfter = Infinity;
  /** Keys storage has no room for. */
  refuses: (key: string) => boolean = () => false;
  /** Runs once a tab has written a key. */
  onWrite: (key: string) => void = () => {};
  private readonly tabs: OpenTab[] = [];

  /** What a new tab's page gives it. */
  page() {
    const tab: OpenTab = { events: new EventTarget(), channel: new EventTarget(), busy: null };
    this.tabs.push(tab);
    const tell = (target: "events" | "channel", event: () => Event) => {
      const others = this.tabs.filter((other) => other !== tab);
      for (const other of others) other.busy?.late.push(() => { other[target].dispatchEvent(event()); });
      for (const other of others) if (!other.busy) other[target].dispatchEvent(event());
    };
    const write = (key: string, newValue: string | null) => {
      if (tab.closed) throw new Error("This page is closed.");
      const oldValue = this.values.get(key) ?? null;
      if (oldValue === newValue) return;
      for (const values of [this.values, tab.busy?.seen]) {
        if (newValue === null) values?.delete(key);
        else values?.set(key, newValue);
      }
      this.writes += 1;
      tell("events", () => Object.assign(new Event("storage"), { key, oldValue, newValue }));
      this.onWrite(key);
      this.closesAfter -= 1;
      if (this.closesAfter > 0) return;
      this.closesAfter = Infinity;
      tab.closed = true;
      this.tabs.splice(this.tabs.indexOf(tab), 1);
      throw new Error("This page is closed.");
    };
    const storage: StorageLike & { keys(): string[] } = {
      keys: () => [...this.values.keys()],
      getItem: (key) => (tab.busy?.seen ?? this.values).get(key) ?? null,
      setItem: (key, value) => {
        const more = key.length + value.length - (this.values.has(key) ? key.length + this.values.get(key)!.length : 0);
        if (this.full || this.refuses(key) || (more > 0 && this.used + more > this.quota)) throw new DOMException("full", "QuotaExceededError");
        write(key, value);
      },
      removeItem: (key) => write(key, null),
    };
    const postMessage = (data: unknown) => tell("channel", () => new MessageEvent("message", { data }));
    return { storage, events: tab.events as unknown as Window, channel: Object.assign(tab.channel, { postMessage }) as unknown as BroadcastChannel };
  }

  /** Makes a tab too busy to hear of the others' writes, until the returned call. */
  hold(index: number): () => void {
    const tab = this.tabs[index]!;
    const { late } = tab.busy = { seen: new Map(this.values), late: [] as Array<() => void> };
    return () => {
      tab.busy = null;
      for (const hear of late) hear();
    };
  }

  closeAll() { this.tabs.length = 0; }
  close(index: number) { this.tabs.splice(index, 1); }
  get used() { return [...this.values].reduce((sum, [key, value]) => sum + key.length + value.length, 0); }

  async open(search = "", width?: number) {
    const tab = new Tab(this, search, width);
    await tab.load();
    return tab;
  }
}

/** The app in one tab: its state, saved when a test says so, and the other tabs' changes as the app takes them in. */
class Tab {
  state!: AppState;
  reloads = 0;
  /** Who is signed in; what the app knows of it before it has looked is whose workspace is saved. */
  account: string | null | undefined;
  private stopWatching = () => {};
  readonly storage: TabStorage;
  readonly tickers: JsonTickerRepository;
  readonly persistence: JsonPersistence;
  private readonly store;

  constructor(browser: Browser, search: string, width?: number) {
    const { storage, events, channel } = browser.page();
    this.storage = new TabStorage(storage, events, () => { this.reloads += 1; }, channel);
    this.store = createBrowserConfigStore(this.storage, search, width ? () => ({ width, height: 40 }) : undefined);
    this.tickers = new JsonTickerRepository(this.storage);
    this.persistence = new JsonPersistence(this.storage);
    this.storage.onChange(BROWSER_STORAGE_KEYS.pluginState, () => this.persistence.pluginStateChanged());
  }

  async load() {
    this.state = createInitialState(await this.store.loadConfig(BROWSER_DATA_DIR));
    this.watch();
  }
  /** Reads the saved listings into the app, as its services and startup do (app-services.ts). */
  async loadRows() {
    if (!this.tickers.hasStoredRows()) forgetSyncedRows(this.persistence.pluginState);
    const rows = await this.tickers.loadAllTickers();
    this.dispatch({ type: "SET_TICKERS", tickers: new Map(rows.map((row) => [row.metadata.ticker, row])) });
  }
  /** The app takes other tabs' changes in while the workspace it holds is the account's (app.tsx). */
  private watch() {
    this.stopWatching();
    this.stopWatching = this.blocked ? () => {} : this.store.watchExternalChanges!(BROWSER_DATA_DIR, (change) => {
      const next = change.apply(this.config);
      if (next !== this.config) this.dispatch({ type: "SET_CONFIG", config: next });
    });
  }

  get config(): AppConfig { return this.state.config; }
  get layoutNames(): string[] { return this.config.layouts.map(({ name }) => name); }
  get openLayout(): string { return this.config.layouts[this.config.activeLayoutIndex]!.name; }
  get panes(): string[] { return this.config.layout.instances.map(({ instanceId }) => instanceId); }

  dispatch(action: AppAction) { this.state = appReducer(this.state, action); }
  edit(change: (config: AppConfig) => Partial<AppConfig>) {
    this.dispatch({ type: "SET_CONFIG", config: { ...this.config, ...change(this.config) } });
  }
  async save(config = this.config, options?: { replaceWorkspace?: boolean }) { await this.store.saveConfig(config, options); }
  reset() { return this.store.resetAllData(BROWSER_DATA_DIR); }

  /** Each page has a long-lived controller. The config host is process-wide in the test runner. */
  connect(cloud: ReturnType<typeof createSharedCloud>, collections = false) {
    const controller = new CloudSyncController();
    const hooks: {
      online: boolean;
      pause?: () => Promise<void>;
      beforePush?: () => Promise<void>;
      acknowledge?: () => Promise<void>;
    } = { online: true };
    const transport = cloud.transport(hooks);
    const pull = transport.pullSnapshot;
    transport.pullSnapshot = async () => {
      const result = await pull();
      await hooks.pause?.();
      setConfigStoreHost(this.store);
      return result;
    };
    const push = transport.pushSnapshot;
    transport.pushSnapshot = async (...args) => {
      try {
        const result = await push(...args);
        await hooks.acknowledge?.();
        return result;
      } finally {
        setConfigStoreHost(this.store);
      }
    };
    const baselineStore = createSyncBaselineStore(this.persistence.pluginState);
    const account = this.owner;
    setConfigStoreHost(this.store);
    try {
      controller.setRuntime({
        getState: () => this.state,
        dispatch: action => this.dispatch(action),
        tickerRepository: this.tickers,
        baselineStore,
        workspaceStore: this.workspaceStore,
        getAccountId: () => account,
        getContributors: () => (collections ? createCoreSyncContributors() : [coreConfigSyncContributor])
          .map(contributor => ({ pluginId: "core", contributor })),
        getTransport: () => ({ pluginId: "core", transport }),
      });
    } finally {
      setConfigStoreHost(null);
    }
    return {
      hooks, baselineStore, controller,
      resolve: async (choice: "keep-local" | "use-cloud") => {
        setConfigStoreHost(this.store);
        try {
          const conflict = controller.getManualLotConflict()!;
          return await controller.resolveManualLotConflict(conflict.id, choice);
        } finally {
          setConfigStoreHost(null);
        }
      },
      poll: async () => {
        setConfigStoreHost(this.store);
        try {
          await controller.requestSync();
        } finally {
          setConfigStoreHost(null);
        }
      },
    };
  }

  /** Signs in as `account`, or out: the sync controller swaps the saved workspace, as it does in the app. */
  async switchTo(account: string | null, sessionEnds?: SessionEndStore) {
    const controller = new CloudSyncController();
    const { pluginState } = this.persistence;
    setConfigStoreHost(this.store);
    this.account = account;
    this.watch();
    try {
      controller.setRuntime({
        getState: () => this.state,
        dispatch: (action) => this.dispatch(action),
        tickerRepository: this.tickers,
        baselineStore: createSyncBaselineStore(pluginState),
        workspaceStore: createAccountWorkspaceStore(pluginState),
        sessionEnds,
        getSessionIdentity: () => null,
        getAccountId: () => account,
        getContributors: () => [],
        getTransport: () => null,
      });
      await controller.requestSync({ reason: "workspace" });
      await flushPendingPersistence();
    } finally {
      setConfigStoreHost(null);
      controller.clearRuntime();
      this.watch();
    }
  }
  private get workspaceStore() { return createAccountWorkspaceStore(this.persistence.pluginState); }
  get owner() { return this.workspaceStore.owner(); }
  /** Whether the app shows nothing but its header, because the saved workspace is not the signed-in account's. */
  get blocked() {
    const { workspaceStore } = this;
    return isAccountWorkspaceBlocked(workspaceStore, this.account === undefined ? workspaceStore.owner() ?? null : this.account);
  }
}

const watchlist = (id: string) => (config: AppConfig) => ({ watchlists: [...config.watchlists, { id, name: id }] });
const portfolio = (id: string) => (config: AppConfig) => ({ portfolios: [...config.portfolios, { id, name: id, currency: "USD" }] });
const ids = (entries: ReadonlyArray<{ id: string }>) => entries.map(({ id }) => id);
const floated = (layout: LayoutConfig, id: string): LayoutConfig => ({
  ...layout,
  instances: [...layout.instances, createPaneInstance("help", { instanceId: id })],
  floating: [...layout.floating, { instanceId: id, x: 1, y: 1, width: 40, height: 12, zIndex: 60 }],
});
const lot = (portfolioId: string, shares: number): TickerPosition => ({ portfolio: portfolioId, shares, avgCost: 1, broker: "manual" });

/** Every tab saves what it holds until none has anything to write, as the app does after it takes a change in. */
async function settle(browser: Browser, tabs: Tab[]): Promise<number> {
  const before = browser.writes;
  for (let round = 0; round < 10; round += 1) {
    const written = browser.writes;
    for (const tab of tabs) await tab.save();
    if (browser.writes === written) return browser.writes - before;
  }
  throw new Error("The tabs keep writing over each other");
}

describe("two tabs of one browser", () => {
  afterEach(() => { mock.restore(); });

  test("keep each other's portfolios, lists, settings and layouts across repeated saves and a reload", async () => {
    const browser = new Browser();
    const first = await browser.open();
    await first.save();
    const second = await browser.open();
    // Edited in both before either has saved.
    second.edit(watchlist("second"));
    first.edit(portfolio("first"));
    first.edit(() => ({ theme: "nord" }));
    second.dispatch({ type: "NEW_LAYOUT", name: "Second" });
    await second.save();
    await first.save();
    first.dispatch({ type: "NEW_LAYOUT", name: "First" });
    second.edit(() => ({ baseCurrency: "EUR" }));
    await first.save();
    await second.save();

    for (const tab of [first, second, await browser.open()]) {
      expect(ids(tab.config.watchlists)).toContain("second");
      expect(ids(tab.config.portfolios)).toContain("first");
      expect(tab.config).toMatchObject({ theme: "nord", baseCurrency: "EUR" });
      expect(tab.layoutNames.slice(-2).sort()).toEqual(["First", "Second"]);
    }
    expect([first.openLayout, second.openLayout]).toEqual(["First", "Second"]);
    expect(await settle(browser, [first, second])).toBe(0);
  });

  test("a deletion reaches the other tab and outlives a save it had waiting", async () => {
    const browser = new Browser();
    const first = await browser.open();
    first.edit(portfolio("old"));
    first.edit(watchlist("old"));
    await first.save();
    const second = await browser.open();
    const waiting = { ...first.config, theme: "nord" };
    second.edit((config) => ({
      portfolios: config.portfolios.filter(({ id }) => id !== "old"),
      watchlists: config.watchlists.filter(({ id }) => id !== "old"),
    }));
    await second.save();
    expect(ids(first.config.portfolios)).not.toContain("old");
    expect(ids(first.config.watchlists)).not.toContain("old");

    await first.save(waiting);
    const reloaded = await browser.open();
    expect(ids(reloaded.config.portfolios)).not.toContain("old");
    expect(ids(reloaded.config.watchlists)).not.toContain("old");
    expect(reloaded.config.theme).toBe("nord");
  });

  test("a layout edit shows in the other tab, which keeps its open layout, focus and pane state", async () => {
    const browser = new Browser();
    const first = await browser.open();
    first.dispatch({ type: "NEW_LAYOUT", name: "Notes" });
    first.dispatch({ type: "SWITCH_LAYOUT", index: 0 });
    await first.save();
    const second = await browser.open();
    const [research, news] = first.panes;
    first.dispatch({ type: "FOCUS_PANE", paneId: research! });
    first.dispatch({ type: "UPDATE_PANE_STATE", paneId: research!, patch: { draft: "typed" } });
    const paneState = first.state.paneState[research!];

    // The same layout with a pane more, another focus and another pane state, then another layout.
    second.dispatch({ type: "UPDATE_LAYOUT", layout: floated(second.config.layout, "help:new") });
    second.dispatch({ type: "UPDATE_PANE_STATE", paneId: research!, patch: { draft: "other" } });
    second.dispatch({ type: "UPDATE_PANE_STATE", paneId: "help:new", patch: { page: 2 } });
    second.dispatch({ type: "FOCUS_PANE", paneId: news! });
    await second.save();
    second.dispatch({ type: "SWITCH_LAYOUT", index: 1 });
    await second.save();

    expect(first.panes).toContain("help:new");
    expect(first.state.paneState["help:new"]).toMatchObject({ page: 2 });
    expect(first.config.activeLayoutIndex).toBe(0);
    expect(first.state.focusedPaneId).toBe(research!);
    expect(first.state.paneState[research!]).toBe(paneState!);
    // Taking it in is no edit of its own: a reload opens where the second tab left off.
    const { panes } = first;
    await settle(browser, [second]);
    const reloaded = await browser.open();
    expect(reloaded.config.activeLayoutIndex).toBe(1);
    expect(reloaded.config.layouts[0]!.layout.instances.map(({ instanceId }) => instanceId).sort()).toEqual([...panes].sort());
  });

  test("windows raised in each tab do not make them save in turns", async () => {
    const browser = new Browser();
    const first = await browser.open();
    first.dispatch({ type: "UPDATE_LAYOUT", layout: floated(floated(first.config.layout, "help:a"), "help:b") });
    await first.save();
    const second = await browser.open();
    first.dispatch({ type: "FOCUS_PANE", paneId: "help:a" });
    second.dispatch({ type: "FOCUS_PANE", paneId: "help:b" });
    first.dispatch({ type: "UPDATE_LAYOUT", layout: floated(first.config.layout, "help:c") });
    second.dispatch({ type: "UPDATE_LAYOUT", layout: floated(second.config.layout, "help:d") });
    await settle(browser, [first, second]);
    for (const tab of [first, second]) expect(tab.panes).toEqual(expect.arrayContaining(["help:c", "help:d"]));
    expect([first.state.focusedPaneId, second.state.focusedPaneId]).toEqual(["help:a", "help:b"]);
    expect(await settle(browser, [second, first])).toBe(0);
  });

  test("a save another tab was too busy to see is not lost under its own", async () => {
    const browser = new Browser();
    const first = await browser.open();
    await first.save();
    await first.tickers.saveTicker(createTestTicker("AAPL"));
    first.persistence.pluginState.set("osa", "saved", 1);
    const second = await browser.open();
    await second.tickers.loadAllTickers();
    second.edit(watchlist("second"));
    second.edit(() => ({ theme: "dracula" }));
    const release = browser.hold(1);
    first.edit(() => ({ theme: "nord" }));
    await first.tickers.saveTicker(createTestTicker("AAPL", "First", { watchlists: ["first"] }));
    for (const id of ["first", "again"]) {
      first.edit(watchlist(id));
      await first.save();
    }
    await first.tickers.saveTicker(createTestTicker("MSFT"));
    first.persistence.pluginState.set("osa", "saved", 2);
    await second.save();
    await second.tickers.saveTicker(createTestTicker("ORCL"));
    await second.tickers.saveTicker(createTestTicker("AAPL", "Second"));
    second.persistence.pluginState.set("alerts", "log", 1);
    release();
    for (const tab of [first, second, await browser.open()]) {
      expect(ids(tab.config.watchlists)).toEqual(expect.arrayContaining(["first", "again", "second"]));
      expect((await tab.tickers.loadAllTickers()).map(({ metadata }) => metadata.ticker).sort()).toEqual(["AAPL", "MSFT", "ORCL"]);
      // Edited in both: the last save wins.
      expect(tab.config.theme).toBe("dracula");
      expect((await tab.tickers.loadTicker("AAPL"))!.metadata).toMatchObject({ name: "Second", watchlists: ["first"] });
      expect(tab.persistence.pluginState.get("osa", "saved")?.value).toBe(2);
      expect(tab.persistence.pluginState.get("alerts", "log")?.value).toBe(1);
    }
    expect(await settle(browser, [first, second])).toBe(0);
  });

  test("two first visits keep the ticker each opened on, and what either adds", async () => {
    const browser = new Browser();
    const first = await browser.open("?ticker=AAPL");
    const second = await browser.open("?ticker=MSFT");
    first.edit(watchlist("first"));
    await first.save();
    expect(ids(second.config.watchlists)).toContain("first");
    expect(JSON.stringify(second.config.layout)).toContain("MSFT");
    second.edit(watchlist("second"));
    await second.save();
    expect(ids((await browser.open()).config.watchlists)).toEqual(expect.arrayContaining(["first", "second"]));
  });

  test("a reset wipes every tab for good, and a replaced workspace takes nothing from an older one", async () => {
    const browser = new Browser();
    const first = await browser.open();
    first.edit(watchlist("wiped"));
    await first.save();
    await first.tickers.saveTicker(createTestTicker("AAPL"));
    first.persistence.pluginState.set("alerts", "draft", 1);
    const second = await browser.open();
    await second.reset();
    expect([first.reloads, second.reloads]).toEqual([1, 1]);
    // Both still hold the old data, and flush it as they close.
    for (const tab of [first, second]) {
      await tab.save();
      await tab.tickers.saveTicker(createTestTicker("MSFT"));
      tab.persistence.pluginState.set("alerts", "draft", 1);
    }
    const fresh = await browser.open();
    expect(ids(fresh.config.watchlists)).not.toContain("wiped");
    expect(await fresh.tickers.loadAllTickers()).toEqual([]);
    expect(fresh.persistence.pluginState.get("alerts", "draft")).toBeNull();

    const other = await browser.open();
    other.edit(watchlist("theirs"));
    fresh.edit(() => ({ watchlists: [{ id: "account", name: "account" }] }));
    await fresh.save(fresh.config, { replaceWorkspace: true });
    expect([fresh.reloads, other.reloads]).toEqual([0, 1]);
    await other.save();
    await fresh.save();
    expect(ids((await browser.open()).config.watchlists)).toEqual(["account"]);
  });

  /** A profile whose saved data belongs to `account`, open in two tabs. */
  async function signedIn(account: string) {
    const browser = new Browser();
    const first = await browser.open();
    first.edit(watchlist("theirs"));
    await first.save();
    await first.switchTo(account);
    const held = createTestTicker("AAPL");
    await first.tickers.saveTicker(held);
    const second = await browser.open();
    await second.tickers.loadAllTickers();
    for (const tab of [first, second]) tab.dispatch({ type: "UPDATE_TICKER", ticker: held });
    return { browser, first, second };
  }
  const symbols = async (tab: Tab) => (await tab.tickers.loadAllTickers()).map(({ metadata }) => metadata.ticker).sort();

  test("only a sync save requests confirmation when browser storage is full", async () => {
    const browser = new Browser();
    const { storage } = browser.page();
    const store = createBrowserConfigStore(storage);
    const config = await store.loadConfig(BROWSER_DATA_DIR);
    setConfigStoreHost(store);
    try {
      browser.refuses = key => key === BROWSER_STORAGE_KEYS.config;
      scheduleConfigSave(config);
      await flushPendingPersistence();
      await saveConfigImmediately(config);
      await expect(saveConfigImmediately(config, { requirePersistence: true })).rejects.toThrow("full");
      browser.refuses = () => false;
      await saveConfigImmediately(config);
      expect(browser.values.has(BROWSER_STORAGE_KEYS.config)).toBe(true);
    } finally {
      setConfigStoreHost(null);
    }
  });

  test("memory-only saves let the account upload its only copy of a layout", async () => {
    const { browser, first } = await signedIn("a");
    const cloud = createSharedCloud();
    const sync = first.connect(cloud);
    expect(first.storage.keepInMemory()).toBe(true);
    first.dispatch({ type: "NEW_LAYOUT", name: "Only copy" });
    await sync.poll();
    expect(cloud.config()?.layouts.map(tab => tab.name)).toContain("Only copy");
    expect((await browser.open()).layoutNames).not.toContain("Only copy");
  });

  test.each(["before", "after"])("two first visits keep starter fingerprints and adopt the account's exact tabs (first save %s sign-in)", async timing => {
    const cloud = createSharedCloud();
    const peer = await new Browser().open("?ticker=IBM");
    peer.dispatch({ type: "DELETE_LAYOUT", index: 1 });
    peer.dispatch({ type: "NEW_LAYOUT", name: "Account" });
    await peer.connect(cloud).poll();
    const original = cloud.config()!.layouts;
    const browser = new Browser();
    const first = await browser.open("?ticker=AAPL");
    const second = await browser.open("?ticker=MSFT", 40);
    if (timing === "before") {
      first.edit(watchlist("first"));
      await first.save();
      second.edit(watchlist("second"));
      await second.save();
    }
    for (const tab of [first, second, await browser.open()]) {
      expect(tab.config.layout.starterFingerprint).toBeTruthy();
      expect(tab.config.layouts.every(entry => untouchedStarter(entry))).toBe(true);
    }
    const a = first.connect(cloud);
    await a.poll();
    // The second page joins the account after its neighbour has committed.
    const b = second.connect(cloud);
    await b.poll();
    await a.poll();
    expect(cloud.config()!.layouts).toEqual(original);
    for (const tab of [first, second, await browser.open()]) expect(tab.layoutNames).toEqual(peer.layoutNames);
  });

  test("a second first visit keeps real edits to its starter during the first account save", async () => {
    const cloud = createSharedCloud();
    const peer = await new Browser().open("?ticker=IBM");
    peer.dispatch({ type: "NEW_LAYOUT", name: "Account" });
    await peer.connect(cloud).poll();
    const browser = new Browser();
    const first = await browser.open("?ticker=AAPL");
    const second = await browser.open("?ticker=MSFT");
    second.dispatch({ type: "UPDATE_LAYOUT", layout: floated(second.config.layout, "my-edit") });
    await first.connect(cloud).poll();
    await second.connect(cloud).poll();
    expect(cloud.config()?.layouts.flatMap(tab => tab.layout.instances.map(pane => pane.instanceId))).toContain("my-edit");
    expect(second.layoutNames).toContain("Account");
  });

  test("a second first visit sees user tabs saved beside the starter before either page syncs", async () => {
    const cloud = createSharedCloud();
    const browser = new Browser();
    const first = await browser.open("?ticker=AAPL");
    const second = await browser.open("?ticker=MSFT");
    first.dispatch({ type: "NEW_LAYOUT", name: "Before sign-in" });
    await first.save();
    expect(second.layoutNames).toContain("Before sign-in");
    expect(JSON.stringify(second.config.layout)).toContain("MSFT");
    await first.connect(cloud).poll();
    await second.connect(cloud).poll();
    expect(cloud.config()?.layouts.map(tab => tab.name)).toEqual(["Research", "Monitor", "Macro", "Before sign-in"]);
  });

  async function connected() {
    const { browser, first, second } = await signedIn("a");
    const cloud = createSharedCloud();
    const peer = await new Browser().open();
    const a = first.connect(cloud);
    await a.poll();
    const b = second.connect(cloud);
    const c = peer.connect(cloud);
    await b.poll();
    await c.poll();
    return { browser, cloud, first, second, peer, a, b, c };
  }

  const position = (page: Tab, shares: number) => page.dispatch({
    type: "UPDATE_TICKER", ticker: createTestTicker("AAPL", "Apple", { portfolios: ["Manual"], positions: shares ? [lot("Manual", shares)] : [] }),
  });
  const sharesOf = (page: Tab) => page.state.tickers.get("AAPL")?.metadata.positions.map(row => row.shares);

  test.each(["unchanged", "edited"])("a late acknowledgement preserves the accepted baseline (%s locally)", async change => {
    const { first, second } = await signedIn("a");
    const cloud = createSharedCloud();
    const peer = await new Browser().open();
    peer.edit(portfolio("Manual"));
    position(peer, 1);
    const c = peer.connect(cloud, true);
    await c.poll();
    const a = first.connect(cloud, true);
    const b = second.connect(cloud, true);
    a.hooks.pause = async () => {
      a.hooks.pause = undefined;
      first.edit(() => ({ refreshIntervalMinutes: 17 }));
    };
    const edit = change === "edited";
    a.hooks.acknowledge = async () => {
      a.hooks.acknowledge = undefined;
      if (edit) second.dispatch({ type: "NEW_LAYOUT", name: "Sibling" });
      await b.poll();
      const shared = b.baselineStore.load()?.["core.collections"] as { tickers: Array<{ positions: unknown[] }> };
      expect(shared.tickers.flatMap(row => row.positions)).toMatchObject([{ shares: 1 }]);
      position(peer, 2);
      await c.poll();
      if (edit) position(first, 3);
    };
    await a.poll();
    expect(a.hooks.acknowledge).toBeUndefined();
    if (edit) {
      const saved = b.baselineStore.load()?.["core.config"] as AppConfig;
      expect(saved.layouts.map(tab => tab.name)).toContain("Sibling");
    }
    await a.poll();
    if (edit) {
      // Both devices changed the accepted one-share lot while its acknowledgement was in flight.
      expect(a.controller.getManualLotConflict()?.scopes).toMatchObject([{
        kind: "concurrent-edit", localLots: [{ shares: 3 }], cloudLots: [{ shares: 2 }],
      }]);
      expect((await a.resolve("keep-local")).ok).toBe(true);
    } else {
      expect(a.controller.getManualLotConflict()).toBeNull();
    }
    await c.poll();
    for (const page of [first, peer]) expect(page.state.tickers.get("AAPL")?.metadata.positions[0]?.shares).toBe(edit ? 3 : 2);
  });

  /** `edited` is what the second page makes of its holding of one share, where the pages have one. */
  async function delayedFirstPush(when: "pull" | "retry", edited?: number) {
    const holdings = edited !== undefined;
    const { browser, first, second } = await signedIn("a");
    const cloud = createSharedCloud();
    const peer = await new Browser().open();
    first.edit(watchlist("W"));
    first.edit(portfolio("Empty"));
    first.edit(portfolio("Manual"));
    await first.save();
    if (holdings) for (const page of [first, second]) position(page, 1);
    const a = first.connect(cloud, holdings);
    const b = second.connect(cloud, holdings);
    const c = peer.connect(cloud, holdings);
    const stored = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    a.hooks.acknowledge = () => { stored.resolve(); return acknowledge.promise; };
    const pushing = a.poll();
    await stored.promise;
    const edit = () => {
      second.edit(config => ({
        watchlists: config.watchlists.filter(list => list.id !== "W"),
        portfolios: config.portfolios.filter(portfolio => portfolio.id !== "Empty"),
      }));
      if (holdings) position(second, edited);
    };
    b.hooks.pause = async () => {
      b.hooks.pause = undefined;
      acknowledge.resolve();
      await pushing;
      if (when === "pull") edit();
      else {
        const unsubscribe = b.controller.subscribe(() => {
          if (b.controller.getStatus().phase !== "idle") return;
          unsubscribe();
          edit();
        });
      }
    };
    await b.poll();
    await c.poll();
    return { browser, first, second, peer, cloud, a, b, c };
  }

  test.each(["pull", "retry"] as const)("a sibling acknowledgement preserves deletions during the first %s", async when => {
    const { cloud, second } = await delayedFirstPush(when);
    for (const config of [cloud.config()!, second.config]) {
      expect(ids(config.watchlists)).not.toContain("W");
      expect(ids(config.portfolios)).not.toContain("Empty");
    }
  });

  test.each([["pull", 2], ["pull", 0], ["retry", 2]] as const)("a holding edited during a first %s survives a sibling acknowledgement (%d shares left)", async (when, left) => {
    const { second, peer, b } = await delayedFirstPush(when, left);
    expect(b.controller.getManualLotConflict()).toBeNull();
    for (const page of [peer, second]) expect(sharesOf(page) ?? []).toEqual(left ? [left] : []);
  });

  test("a revision conflict cannot turn a just-pulled holding into a local edit", async () => {
    const { first, second, peer, a, b, c } = await delayedFirstPush("pull", 2);
    first.edit(watchlist("New"));
    a.hooks.pause = async () => {
      a.hooks.pause = undefined;
      position(second, 3);
      await b.poll();
    };
    await a.poll();
    await c.poll();
    for (const page of [first, peer]) expect(sharesOf(page)).toEqual([3]);
  });

  test("a holding both devices edited around a refused first push is asked about", async () => {
    const { first, a, cloud } = await delayedFirstPush("pull", 2);
    await a.poll();
    const { first: fresh } = await signedIn("a");
    const page = fresh.connect(cloud, true);
    page.hooks.pause = async () => {
      page.hooks.pause = undefined;
      fresh.edit(watchlist("New"));
    };
    page.hooks.beforePush = async () => {
      page.hooks.beforePush = undefined;
      position(fresh, 4);
      position(first, 5);
      await a.poll();
    };
    await page.poll();
    expect(page.controller.getManualLotConflict()?.scopes).toMatchObject([{
      kind: "concurrent-edit", localLots: [{ shares: 4 }], cloudLots: [{ shares: 5 }],
    }]);
    expect([sharesOf(fresh), sharesOf(first)]).toEqual([[4], [5]]);
    expect((await page.resolve("use-cloud")).ok).toBe(true);
    expect(sharesOf(fresh)).toEqual([5]);
  });

  async function overlappingFirstPolls(write: "saved" | "refused", holdings = false) {
    const { browser, first, second } = await signedIn("a");
    const cloud = createSharedCloud();
    const peer = await new Browser().open();
    const lists = (name: string) => ({
      watchlists: [{ id: "watchlist", name }],
      portfolios: [{ id: "main", name, currency: "USD" }],
    });
    first.edit(() => lists("A"));
    await first.save();
    peer.edit(() => lists("B"));
    if (holdings) {
      for (const page of [first, second, peer]) {
        const ticker = createTestTicker("AAPL", "Apple", { portfolios: ["main"], positions: [lot("main", page === peer ? 2 : 1)] });
        page.dispatch({ type: "UPDATE_TICKER", ticker });
        if (page !== second) await page.tickers.saveTicker(ticker);
      }
    }
    const c = peer.connect(cloud, holdings);
    await c.poll();
    const a = first.connect(cloud, holdings);
    const b = second.connect(cloud, holdings);
    expect(b.baselineStore.load()?.["core.config"]).toBeUndefined();
    // B has read the cloud but has yet to apply it when A commits.
    b.hooks.pause = async () => {
      b.hooks.pause = undefined;
      browser.refuses = key => write === "refused" && key === BROWSER_STORAGE_KEYS.config;
      await a.poll();
      if (holdings) {
        expect(a.controller.getManualLotConflict()?.scopes).toMatchObject([{
          kind: "untracked-diverged", localLots: [{ shares: 1 }], cloudLots: [{ shares: 2 }],
        }]);
        await a.resolve("use-cloud");
      }
      await flushPendingPersistence();
      browser.refuses = () => false;
    };
    await b.poll();
    return { browser, first, second, peer, cloud, a, b, c };
  }

  test.each(["refused", "saved"] as const)("overlapping first polls keep the account's lists and portfolios (write %s)", async write => {
    const { second, cloud } = await overlappingFirstPolls(write);
    for (const config of [cloud.config()!, second.config]) {
      expect([config.watchlists[0]?.name, config.portfolios[0]?.name]).toEqual(["B", "B"]);
    }
  });

  test.each(["refused", "saved"] as const)("overlapping first polls keep the account's holding (write %s)", async write => {
    const { second, peer, b, c } = await overlappingFirstPolls(write, true);
    // This page still has its own untracked lot. The other page's decision cannot discard it.
    expect(b.controller.getManualLotConflict()?.scopes).toMatchObject([{
      kind: "untracked-diverged", localLots: [{ shares: 1 }], cloudLots: [{ shares: 2 }],
    }]);
    expect((await b.resolve("use-cloud")).ok).toBe(true);
    await c.poll();
    for (const page of [peer, second]) expect(page.state.tickers.get("AAPL")?.metadata.positions[0]?.shares).toBe(2);
  });

  const renameList = (name: string) => (config: AppConfig) => ({
    watchlists: config.watchlists.map(list => ({ ...list, name })),
  });

  test.each(["pending", "saved with layout"])("a deletion %s cannot make the other page undo a later peer rename", async save => {
    const { second, peer, cloud, a, b, c } = await delayedFirstPush("pull");
    if (save === "saved with layout") {
      second.dispatch({ type: "NEW_LAYOUT", name: "New" });
      await b.poll();
    }
    peer.edit(config => ({
      ...renameList("Later")(config),
      portfolios: config.portfolios.map(row => ({ ...row, name: "Later" })),
    }));
    await c.poll();
    await a.poll();
    await b.poll();
    expect(cloud.config()!.watchlists[0]?.name).toBe("Later");
    expect(cloud.config()!.portfolios[0]?.name).toBe("Later");
    expect(ids(cloud.config()!.watchlists)).not.toContain("W");
    expect(ids(cloud.config()!.portfolios)).not.toContain("Empty");
  });

  test("a shared deletion cannot discard a list the deleting page has not seen", async () => {
    const { first, second, cloud, a, b } = await connected();
    first.edit(watchlist("New"));
    await a.poll();
    expect(ids(second.config.watchlists)).not.toContain("New");
    second.edit(config => ({ watchlists: config.watchlists.filter(row => row.id !== "theirs") }));
    await second.save();
    await b.poll();
    await a.poll();
    expect(ids(cloud.config()!.watchlists)).toContain("New");
    expect(ids(cloud.config()!.watchlists)).not.toContain("theirs");
  });

  test.each(["refused", "saved"])("a sibling's pull cannot turn a stale list into a local rename (write %s)", async result => {
    const refused = result === "refused";
    for (const edit of [false, true]) {
      const { browser, first, second, peer, cloud, a, b, c } = await connected();
      first.edit(renameList("A"));
      await first.save();
      await a.poll();
      await b.poll();
      await c.poll();
      expect(second.config.watchlists[0]?.name).toBe("A");
      peer.edit(renameList("B"));
      await c.poll();
      browser.refuses = key => refused && key === BROWSER_STORAGE_KEYS.config;
      await a.poll();
      browser.refuses = () => false;
      expect(second.config.watchlists[0]?.name).toBe(refused ? "A" : "B");
      if (edit) second.edit(renameList("C"));
      await b.poll();
      expect(second.config.watchlists[0]?.name).toBe(edit ? "C" : "B");
      expect(cloud.config()!.watchlists[0]?.name).toBe(edit ? "C" : "B");
    }
  });

  test("a page that shows what only its sibling pulled does not send it back over a peer's later change", async () => {
    const { second, peer, cloud, a, b, c } = await connected();
    const change = (name: string, target: number) => peer.edit(config => ({
      ...renameList(name)(config), theme: name === "First" ? "nord" : "green",
      portfolios: config.portfolios.map(row => ({ ...row, name, targetWeights: { AAPL: target } })),
    }));
    change("First", 10);
    peer.edit(watchlist("Gone"));
    await c.poll();
    await a.poll();
    expect(ids(second.config.watchlists)).toContain("Gone");
    change("Later", 20);
    peer.edit(config => ({ watchlists: config.watchlists.filter(({ id }) => id !== "Gone") }));
    await c.poll();
    for (const page of [b, a, c]) await page.poll();
    for (const { theme, watchlists, portfolios } of [cloud.config()!, second.config, peer.config]) {
      expect(ids(watchlists)).not.toContain("Gone");
      expect([theme, watchlists[0], portfolios[0]]).toMatchObject(["green", { name: "Later" }, { name: "Later", targetWeights: { AAPL: 20 } }]);
    }
  });

  test("a list renamed back after a sibling's late acknowledgement of that name stays renamed", async () => {
    const { first, second, peer, a, b, c } = await connected();
    first.edit(renameList("One"));
    await first.save();
    const stored = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    a.hooks.acknowledge = () => { stored.resolve(); return acknowledge.promise; };
    const push = a.poll();
    await stored.promise;
    a.hooks.acknowledge = undefined;
    await b.poll();
    await c.poll();
    peer.edit(renameList("Two"));
    await c.poll();
    await b.poll();
    expect(second.config.watchlists[0]?.name).toBe("Two");
    acknowledge.resolve();
    await push;
    second.edit(renameList("One"));
    for (const page of [b, a, c]) await page.poll();
    for (const page of [first, second, peer]) expect(page.config.watchlists[0]?.name).toBe("One");
  });

  test("a tab can delete a layout synced by its neighbour before its own poll", async () => {
    const { browser, cloud, first, second, peer, a, b, c } = await connected();
    first.dispatch({ type: "NEW_LAYOUT", name: "From first" });
    await first.save();
    await a.poll();
    expect(second.layoutNames).toContain("From first");
    second.dispatch({ type: "DELETE_LAYOUT", index: second.layoutNames.indexOf("From first") });
    await b.poll();
    await c.poll();
    expect(peer.layoutNames).not.toContain("From first");
    await a.poll();
    const revision = cloud.revision();
    await b.poll();
    await a.poll();
    expect(cloud.revision()).toBe(revision);
    for (const tab of [first, second, await browser.open()]) expect(tab.layoutNames).toEqual(peer.layoutNames);
  });

  test("unsaved edits in both tabs survive another device's changes and deletion records", async () => {
    const { browser, cloud, first, second, peer, a, b, c } = await connected();
    second.dispatch({ type: "NEW_LAYOUT", name: "Second" });
    first.dispatch({ type: "NEW_LAYOUT", name: "First" });
    await a.poll();
    await b.poll();
    await c.poll();
    peer.dispatch({ type: "NEW_LAYOUT", name: "Other device" });
    peer.dispatch({ type: "DELETE_LAYOUT", index: peer.layoutNames.indexOf("Monitor") });
    await c.poll();
    first.dispatch({ type: "UPDATE_LAYOUT", layout: floated(first.config.layout, "first-edit") });
    second.dispatch({ type: "UPDATE_LAYOUT", layout: floated(second.config.layout, "second-edit") });
    await b.poll();
    await a.poll();
    await c.poll();
    peer.dispatch({ type: "UPDATE_LAYOUT", layout: floated(peer.config.layout, "peer-edit") });
    await c.poll();
    await a.poll();
    await b.poll();
    const revision = cloud.revision();
    await a.poll();
    await b.poll();
    await c.poll();
    for (const tab of [first, second, peer, await browser.open()]) {
      expect(tab.layoutNames.sort()).toEqual(["First", "Macro", "Other device", "Research", "Second"]);
      expect(tab.config.layouts.flatMap(row => row.layout.instances.map(pane => pane.instanceId)))
        .toEqual(expect.arrayContaining(["first-edit", "second-edit", "peer-edit"]));
      expect(tab.config.layout).toEqual(tab.config.layouts[tab.config.activeLayoutIndex]!.layout);
    }
    expect(cloud.revision()).toBe(revision);
  });

  test("different selections settle without rewriting shared history at each poll", async () => {
    const { browser, first, second, a, b } = await connected();
    first.dispatch({ type: "SWITCH_LAYOUT", index: 1 });
    second.dispatch({ type: "SWITCH_LAYOUT", index: 2 });
    await a.poll();
    await b.poll();
    const writes = browser.writes;
    await a.poll();
    await b.poll();
    expect([first.openLayout, second.openLayout]).toEqual(["Monitor", "Macro"]);
    expect(browser.writes).toBe(writes);
  });

  test("an edit to a layout synced by another tab survives a concurrent deletion", async () => {
    const { cloud, first, second, peer, a, b, c } = await connected();
    first.dispatch({ type: "NEW_LAYOUT", name: "Shared" });
    await first.save();
    await a.poll();
    await c.poll();
    second.dispatch({ type: "SWITCH_LAYOUT", index: second.layoutNames.indexOf("Shared") });
    second.dispatch({ type: "UPDATE_LAYOUT", layout: floated(second.config.layout, "editing") });
    peer.dispatch({ type: "DELETE_LAYOUT", index: peer.layoutNames.indexOf("Shared") });
    await c.poll();
    await a.poll();
    expect(second.openLayout).toBe("Shared");
    await b.poll();
    await c.poll();
    expect(cloud.config()?.layouts.find(row => row.name === "Shared")?.layout.instances[0]?.instanceId).toBe("editing");
  });

  test("alternating pulls finish and upload a watchlist despite blocked layout saves", async () => {
    const { browser, first, second, cloud, a, b } = await connected();
    browser.refuses = key => key === BROWSER_STORAGE_KEYS.config;
    first.dispatch({ type: "NEW_LAYOUT", name: "First" });
    second.dispatch({ type: "NEW_LAYOUT", name: "Second" });
    first.edit(watchlist("unrelated"));
    // The other page rewrites its memo between each pull and response.
    // Stop after five rounds so even an unbounded retry fails promptly.
    let pulls = 0;
    a.hooks.pause = async () => {
      if (++pulls <= 5) await b.poll();
    };
    await a.poll();
    expect(pulls).toBe(1);
    expect(ids(cloud.config()!.watchlists)).toContain("unrelated");
    expect(cloud.config()!.layouts.map(tab => tab.name)).toEqual(["Research", "Monitor", "Macro"]);
  });

  test("a stream of sibling commits defers further retries to the next poll", async () => {
    const { first, second, a, b } = await connected();
    let pulls = 0;
    a.hooks.pause = async () => {
      if (++pulls > 5) return;
      second.dispatch({ type: "NEW_LAYOUT", name: "Other " + pulls });
      await b.poll();
    };
    await a.poll();
    expect(pulls).toBe(2);
    a.hooks.pause = undefined;
    await a.poll();
    expect(first.layoutNames).toEqual(second.layoutNames);
  });

  test("a late pull cannot overwrite the deletion another page just committed", async () => {
    const { browser, first, second, peer, a, b, c } = await connected();
    peer.dispatch({ type: "NEW_LAYOUT", name: "Transient" });
    await c.poll();
    a.hooks.pause = async () => {
      a.hooks.pause = undefined;
      await b.poll();
      second.dispatch({ type: "DELETE_LAYOUT", index: second.layoutNames.indexOf("Transient") });
      await b.poll();
    };
    await a.poll();
    for (const tab of [first, second, await browser.open()]) expect(tab.layoutNames).not.toContain("Transient");
    const baseline = a.baselineStore.load()?.["core.config"] as { layoutDeletions: unknown[] };
    expect(baseline.layoutDeletions).toHaveLength(1);
  });

  test.each(["switch", "reset"])("a %s while a neighbour pulls retires its sync", async action => {
    const { browser, cloud, first, second, b } = await connected();
    const revision = cloud.revision();
    second.dispatch({ type: "NEW_LAYOUT", name: "Old account" });
    second.edit(watchlist("old"));
    const pulled = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    b.hooks.pause = () => { pulled.resolve(); return resume.promise; };
    const poll = b.poll();
    await pulled.promise;
    if (action === "switch") await first.switchTo("b");
    else await first.reset();
    resume.resolve();
    await poll;
    const fresh = await browser.open();
    expect(fresh.owner).toBe(action === "switch" ? "b" : undefined);
    expect(fresh.layoutNames).not.toContain("Old account");
    expect(ids(fresh.config.watchlists)).not.toContain("old");
    const nextCloud = createSharedCloud();
    await fresh.connect(nextCloud).poll();
    expect(nextCloud.config()!.layouts.map(tab => tab.name)).not.toContain("Old account");
    expect(ids(nextCloud.config()!.watchlists)).not.toContain("old");
    expect(cloud.revision()).toBe(revision);
  });

  test("seeded shared browser saves and cloud polls converge", async () => {
    const start = Number(process.env.BROWSER_SYNC_SEED ?? 1);
    const runs = Number(process.env.BROWSER_SYNC_RUNS ?? 6);
    for (let seed = start; seed < start + runs; seed++) {
      let n = seed;
      const pick = (limit: number) => {
        n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
        return Math.floor(n / 2 ** 32 * limit);
      };
      const fresh = seed % 3 === 1;
      const pending = seed % 3 === 2;
      const { browser, first, second, peer, a, b, c, cloud } = await (fresh ? overlappingFirstPolls("refused")
        : pending ? delayedFirstPush("pull") : connected());
      const pages = [first, second, peer];
      const polls = [a.poll, b.poll, c.poll];
      const expected = new Map<string, string>();
      let list = peer.config.watchlists[0]!.name;
      const steps: string[] = [];
      try {
        if (fresh) {
          steps.push("overlapping first polls, first config write refused");
          expect(cloud.config()!.watchlists[0]?.name).toBe(list);
          expect(cloud.config()!.portfolios[0]?.name).toBe("B");
        }
        if (pending) {
          steps.push("delete list and portfolio during first pull");
          expect(ids(cloud.config()!.watchlists)).not.toContain("W");
          expect(ids(cloud.config()!.portfolios)).not.toContain("Empty");
        }
        // Each added layout is edited or deleted at most once, so every
        // change is uncontested regardless of the order the copies travel.
        for (let i = 0; i < 18; i++) {
          const index = pick(3);
          const tab = pages[index]!;
          const candidates = tab.layoutNames.filter(name => expected.get(name) === "");
          const name = candidates[pick(candidates.length)];
          const action = pick(6);
          steps.push(index + ":" + action + ":" + (name ?? "-"));
          if (action < 2 || !name) {
            tab.dispatch({ type: "NEW_LAYOUT", name: "Tab" + i });
            expected.set("Tab" + i, "");
          } else if (action === 2) {
            tab.dispatch({ type: "DELETE_LAYOUT", index: tab.layoutNames.indexOf(name) });
            expected.delete(name);
          } else if (action === 3) {
            tab.dispatch({ type: "SWITCH_LAYOUT", index: tab.layoutNames.indexOf(name) });
            tab.dispatch({ type: "UPDATE_LAYOUT", layout: floated(tab.config.layout, "pane" + i) });
            expected.set(name, "pane" + i);
          } else if (action === 4) {
            await tab.save();
          } else {
            browser.refuses = key => key === BROWSER_STORAGE_KEYS.config && i % 2 === 0;
            await polls[index]!();
            browser.refuses = () => false;
          }
          if (pick(2)) await tab.save();
          if (i % 9 === seed % 9) {
            list = "Peer " + i;
            const page = pick(2);
            steps.push("rename " + list + ", block page " + page);
            peer.edit(renameList(list));
            await c.poll();
            browser.refuses = key => key === BROWSER_STORAGE_KEYS.config;
            await polls[page]!();
            browser.refuses = () => false;
            await polls[1 - page]!();
            expect(cloud.config()!.watchlists[0]?.name).toBe(list);
            // Only one page pulls the next name. The other has it from the config they share.
            peer.edit(renameList("Passing " + i));
            await c.poll();
            await polls[page]!();
            peer.edit(renameList(list += " again"));
            await c.poll();
            await polls[1 - page]!();
            expect(cloud.config()!.watchlists[0]?.name).toBe(list);
            await polls[page]!();
          }
          const other = pick(3);
          steps.push("poll" + other);
          await polls[other]!();
        }
        for (let round = 0; round < 3; round++) for (const poll of polls) await poll();
        const revision = cloud.revision();
        for (const poll of polls) await poll();
        expect(cloud.revision()).toBe(revision);
        for (const config of [cloud.config()!, first.config, second.config, peer.config, (await browser.open()).config]) {
          if (pending) {
            expect(ids(config.watchlists)).not.toContain("W");
            expect(ids(config.portfolios)).not.toContain("Empty");
          }
          expect(config.watchlists[0]?.name).toBe(list);
          expect(config.layouts.map(row => row.name).sort()).toEqual(["Research", "Monitor", "Macro", ...expected.keys()].sort());
          expect(config.layouts.map(row => row.id)).toEqual(cloud.config()!.layouts.map(row => row.id));
          expect(config.layout).toEqual(config.layouts[config.activeLayoutIndex]!.layout);
          for (const [name, pane] of expected) {
            if (pane) expect(config.layouts.find(row => row.name === name)?.layout.instances[0]?.instanceId).toBe(pane);
          }
        }
      } catch (error) {
        throw new Error(`browser seed ${seed}: ${steps.join(", ")}\n${error}`, { cause: error });
      }
    }
  }, 600_000);

  test("an account switch takes nothing from a tab still on the old account, whenever its writes and events land", async () => {
    for (const when of ["during", "unseen"] as const) {
      const { browser, first, second } = await signedIn("a");
      const release = when === "unseen" ? browser.hold(1) : () => {};
      let wrote = false;
      const write = () => {
        if (wrote) return;
        wrote = true;
        second.edit(watchlist("late"));
        void second.save();
        void second.tickers.saveTicker(createTestTicker("LATE"));
        second.persistence.pluginState.set("osa", "late", 1);
      };
      if (when === "during") browser.onWrite = (key) => { if (key.startsWith(BROWSER_STORAGE_KEYS.tickers)) write(); };
      await first.switchTo("b");
      browser.onWrite = () => {};
      write();
      release();
      await second.save();
      await first.save();
      const fresh = await browser.open();
      for (const tab of [first, fresh]) {
        expect({ when, lists: ids(tab.config.watchlists), symbols: await symbols(tab), owner: tab.owner })
          .toEqual({ when, lists: [], symbols: [], owner: "b" });
        expect(tab.persistence.pluginState.get("osa", "late")).toBeNull();
      }
      expect([first.reloads, second.reloads]).toEqual([0, 1]);
      // And back: what the old account had is where it was left.
      await fresh.switchTo("a");
      expect(await symbols(fresh)).toEqual(["AAPL"]);
    }
  });

  test("an old tab's save the switching tab hears of late stays with the old account", async () => {
    const { browser, first, second } = await signedIn("a");
    first.edit(watchlist("known"));
    await first.save();
    const release = browser.hold(0);
    second.edit(watchlist("late"));
    await second.save();
    await first.switchTo("b");
    release();
    await first.save();
    expect(ids((await browser.open()).config.watchlists)).toEqual([]);
  });

  test("a session the server ended is said in one tab, and not again in a later one", async () => {
    const browser = new Browser();
    const first = await browser.open();
    await first.switchTo("a");
    const second = await browser.open();
    const endsIn = (tab: Tab) => createSessionEndStore(tab.persistence.pluginState, () => "ended");
    for (const tab of [first, second]) endsIn(tab).note();
    await first.switchTo(null);
    // The workspace it held is gone, so the second page loads again.
    expect(second.reloads).toBe(1);
    const tabs = [first, await browser.open()].map(endsIn);
    for (const tab of tabs) tab.note();
    expect(tabs.map((tab) => tab.isDue())).toEqual([true, true]);
    tabs[1]!.markTold();
    tabs[0]!.note();
    tabs.push(endsIn(await browser.open()));
    tabs[2]!.note();
    expect(tabs.map((tab) => tab.isDue())).toEqual([false, false, false]);
    expect(tabs[2]!.hadAccount()).toBe(true);
  });

  test("a config of the replaced workspace is saved no more, by the tab that replaced it either", async () => {
    const { browser, first } = await signedIn("a");
    const old = first.config;
    // Asked for as the workspace changes, so made after it: one of what the app shows by then, one of the old config.
    const queued: string[] = [];
    let refused: unknown;
    browser.onWrite = (key) => {
      if (key !== BROWSER_SAVED_DATA_KEY) return;
      scheduleConfigSave(() => {
        queued.push(...ids(first.config.watchlists));
        return first.config;
      });
      void flushPendingPersistence();
      void saveConfigImmediately(old, { requirePersistence: true }).catch(error => { refused = error; });
    };
    await first.switchTo("b");
    browser.onWrite = () => {};
    expect(queued).toContain("theirs");
    expect(refused).toEqual(new Error("The workspace was replaced."));
    expect(ids((await browser.open()).config.watchlists)).toEqual([]);
    await first.save(old);
    await first.save({ ...old, theme: "nord" });
    const second = await browser.open();
    expect(ids(second.config.watchlists)).toEqual([]);
    // The new one is saved as ever, with what another tab adds to it.
    second.edit(watchlist("second"));
    await second.save();
    first.edit(watchlist("first"));
    await first.save();
    await first.save(old);
    expect(ids((await browser.open()).config.watchlists).sort()).toEqual(["first", "second"]);
  });

  test("an account gets back what every tab saved before another took over, and this one's unsaved edits", async () => {
    const { browser, first, second } = await signedIn("a");
    const { tickers } = first;
    for (const symbol of ["GONE", "BOTH"]) await tickers.saveTicker(createTestTicker(symbol));
    first.dispatch({ type: "SET_TICKERS", tickers: new Map((await tickers.loadAllTickers()).map((ticker) => [ticker.metadata.ticker, ticker])) });
    // The tab that switches has not taken these in: it looks at the listings every so often, and seldom while hidden.
    const change = async (symbol: string, edit: Partial<TickerMetadata>) => {
      await second.tickers.saveTicker({ metadata: { ...(await second.tickers.loadTicker(symbol))!.metadata, ...edit } });
    };
    await change("AAPL", { positions: [lot("p1", 5)] });
    // Something else in it reads them all the same, as alerts do.
    await tickers.loadAllTickers();
    await change("BOTH", { tags: ["theirs"] });
    await second.tickers.deleteTicker("GONE");
    const edited = first.state.tickers.get("BOTH")!;
    first.dispatch({ type: "UPDATE_TICKER", ticker: { metadata: { ...edited.metadata, watchlists: ["mine"] } } });
    first.dispatch({ type: "UPDATE_TICKER", ticker: createTestTicker("NEW") });

    await first.switchTo("b");
    expect(await symbols(first)).toEqual([]);
    await first.switchTo("a");
    for (const tab of [first, await browser.open()]) {
      expect(await symbols(tab)).toEqual(["AAPL", "BOTH", "NEW"]);
      expect((await tab.tickers.loadTicker("AAPL"))!.metadata.positions).toMatchObject([{ portfolio: "p1", shares: 5 }]);
      expect((await tab.tickers.loadTicker("BOTH"))!.metadata).toMatchObject({ tags: ["theirs"], watchlists: ["mine"] });
    }
  });

  test("interleaved pulls preserve each tab's acknowledged rows across a reload", async () => {
    const { browser, first, second } = await signedIn("a");
    const cursor = (tab: Tab) => createSyncBaselineStore(tab.persistence.pluginState).adoptionProgress!;
    const a = cursor(first);
    const b = cursor(second);
    await a.save("first", 0);
    await b.save("second", 0);
    const release = browser.hold(0);
    await b.save("second", 1);
    await a.save("first", 2);
    release();
    for (const tab of [first, second, await browser.open()]) {
      expect(cursor(tab).load("first")).toBe(2);
      expect(cursor(tab).load("second")).toBe(1);
    }
  });

  test.each(["saved", "rolled back"])("a switch preserves an acknowledged lot edited back during an interrupted multi-row pull (%s)", async outcome => {
    const { browser, first } = await signedIn("a");
    const cloud = createSharedCloud();
    const peer = await new Browser().open();
    peer.edit(portfolio("Manual"));
    const row = (symbol: string, shares: number) => createTestTicker(symbol, symbol, {
      portfolios: ["Manual"], positions: [lot("Manual", shares)],
    });
    const remote = peer.connect(cloud, true);
    const local = first.connect(cloud, true);
    const update = async (shares: number) => {
      for (const symbol of ["AAPL", "MSFT"]) peer.dispatch({ type: "UPDATE_TICKER", ticker: row(symbol, shares) });
      await remote.poll();
    };
    await update(1);
    await local.poll();
    await update(2);
    const save = first.tickers.saveTicker.bind(first.tickers);
    const interrupted = spyOn(first.tickers, "saveTicker").mockImplementation(ticker => {
      if (ticker.metadata.ticker === "MSFT") return Promise.reject(new Error("interrupted"));
      return save(ticker);
    });
    await local.poll();
    interrupted.mockRestore();
    expect(local.controller.getStatus().phase).toBe("error");
    expect(first.state.tickers.get("AAPL")?.metadata.positions[0]?.shares).toBe(2);
    const edited = row("AAPL", 1);
    await first.tickers.saveTicker(edited);
    first.dispatch({ type: "UPDATE_TICKER", ticker: edited });
    if (outcome === "rolled back") {
      // Fail the ownership commit after replacement. The old account must
      // return to disk before the incoming one continues in memory.
      const { pluginState } = first.persistence;
      const write = pluginState.setManyStrict;
      spyOn(pluginState, "setManyStrict").mockImplementationOnce(write).mockImplementationOnce(() => {
        throw new DOMException("full", "QuotaExceededError");
      });
    }
    await first.switchTo("b");
    expect(first.owner).toBe("b");
    expect(first.storage.isInMemory).toBe(outcome === "rolled back");
    await createSyncBaselineStore(first.persistence.pluginState).adoptionProgress!.save("another batch", 0);
    const back = await reopened(browser, "a");
    back.dispatch({ type: "SET_TICKERS", tickers: new Map((await back.tickers.loadAllTickers()).map(row => [row.metadata.ticker, row])) });
    const resumed = back.connect(cloud, true);
    await resumed.poll();
    expect(resumed.controller.getStatus().phase).toBe("synced");
    await remote.poll();
    for (const page of [back, peer]) {
      expect(page.state.tickers.get("AAPL")?.metadata.positions[0]?.shares).toBe(1);
      expect(page.state.tickers.get("MSFT")?.metadata.positions[0]?.shares).toBe(2);
    }
  });

  test("pulls that stop again and again leave no record of their rows", async () => {
    const browser = new Browser();
    const page = await browser.open();
    const peer = await new Browser().open();
    peer.edit(portfolio("Manual"));
    const cloud = createSharedCloud();
    const remote = peer.connect(cloud, true);
    const local = page.connect(cloud, true);
    const update = async (shares: number) => {
      for (const symbol of ["AAPL", "MSFT"]) {
        peer.dispatch({ type: "UPDATE_TICKER", ticker: createTestTicker(symbol, symbol, { portfolios: ["Manual"], positions: [lot("Manual", shares)] }) });
      }
      await remote.poll();
    };
    const records = () => new Set([...browser.values.values()].join().match(/adoption-progress:[\w-]+/g)).size;
    await update(1);
    await local.poll();
    const save = page.tickers.saveTicker.bind(page.tickers);
    const stops = spyOn(page.tickers, "saveTicker").mockImplementation((ticker) => (
      ticker.metadata.ticker === "MSFT" ? Promise.reject(new Error("interrupted")) : save(ticker)
    ));
    for (const shares of [2, 3, 4]) {
      await update(shares);
      await local.poll();
      expect(local.controller.getStatus().phase).toBe("error");
      expect(records()).toBe(0);
    }
    stops.mockRestore();
    await local.poll();
    expect(local.controller.getStatus().phase).toBe("synced");
    expect(records()).toBe(0);
    for (const symbol of ["AAPL", "MSFT"]) expect(page.state.tickers.get(symbol)?.metadata.positions[0]?.shares).toBe(4);
  });

  test.each([
    ["one that cannot be read", (saved: Record<string, unknown>) => JSON.stringify({ ...saved, AAPL: 5 })],
    ["a document that cannot be read", () => "{"],
    ["a document that is gone", () => null],
    ["one there was no room for", null],
  ])("a saved listing missing from the page is no sale: %s", async (kind, damage) => {
    const browser = new Browser();
    const page = await browser.open();
    const peer = await new Browser().open();
    peer.edit(portfolio("Manual"));
    const cloud = createSharedCloud();
    const remote = peer.connect(cloud, true);
    const buy = async (...shares: number[]) => {
      peer.dispatch({ type: "UPDATE_TICKER", ticker: createTestTicker("AAPL", "AAPL", { portfolios: ["Manual"], positions: shares.map((count) => lot("Manual", count)) }) });
      await remote.poll();
    };
    const held = (tab: Tab) => tab.state.tickers.get("AAPL")?.metadata.positions.map(({ shares }) => shares);
    peer.dispatch({ type: "UPDATE_TICKER", ticker: createTestTicker("MSFT", "MSFT", { portfolios: ["Manual"] }) });
    await buy(1);
    if (!damage) browser.refuses = (key) => key === BROWSER_STORAGE_KEYS.tickers;
    const before = page.connect(cloud, true);
    await before.poll();
    expect(held(page)).toEqual([1]);
    before.controller.clearRuntime();
    browser.closeAll();
    browser.refuses = () => false;
    const document = damage?.(JSON.parse(browser.values.get(BROWSER_STORAGE_KEYS.tickers)!)) ?? null;
    if (document === null) browser.values.delete(BROWSER_STORAGE_KEYS.tickers);
    else browser.values.set(BROWSER_STORAGE_KEYS.tickers, document);

    const reopened = await browser.open();
    await reopened.loadRows();
    expect(held(reopened)).toBeUndefined();
    reopened.edit(watchlist("New"));
    const local = reopened.connect(cloud, true);
    await local.poll();
    await buy(1, 2);
    expect(held(peer)).toEqual([1, 2]);
    expect(ids(peer.config.watchlists)).toContain("New");
    await local.poll();
    expect(local.controller.getStatus().phase).toBe("synced");
    // A row that can still be put right waits for that; the others are taken from the cloud.
    const row = JSON.parse(browser.values.get(BROWSER_STORAGE_KEYS.tickers)!).AAPL;
    if (kind === "one that cannot be read") expect([held(reopened), row]).toEqual([undefined, 5]);
    else expect([held(reopened), row.positions.length]).toEqual([[1, 2], 2]);
    expect(reopened.state.tickers.has("MSFT")).toBe(true);
  });

  test("data cleared while a tab is open deletes none of its listings", async () => {
    const browser = new Browser();
    const page = await browser.open();
    await page.tickers.saveTicker(createTestTicker("AAPL"));
    browser.values.clear();
    expect(page.tickers.takeRowsDeletedElsewhere()).toEqual([]);
    await page.tickers.saveTicker(createTestTicker("MSFT"));
    expect((await page.tickers.storedTickers()).unread).toEqual({});
  });

  /** `tab` buys a lot in a new listing and syncs it; `sell` sells it on another device. */
  async function boughtAndSynced(tab: Tab, other?: Tab) {
    const cloud = createSharedCloud();
    const theirs = other?.connect(cloud, true);
    const peer = await new Browser().open();
    const remote = peer.connect(cloud, true);
    const row = (...positions: TickerPosition[]) => createTestTicker("LOT", "LOT", { portfolios: ["Manual"], positions });
    const bought = row(lot("Manual", 7));
    tab.edit(portfolio("Manual"));
    await tab.save();
    const local = tab.connect(cloud, true);
    await local.poll();
    await theirs?.poll();
    tab.dispatch({ type: "UPDATE_TICKER", ticker: bought });
    await tab.tickers.saveTicker(bought);
    await local.poll();
    // Its look at the listings comes after its look at the cloud.
    await theirs?.poll();
    expect(other?.state.tickers.has("LOT")).not.toBe(true);
    for (const { controller } of theirs ? [local, theirs] : [local]) controller.clearRuntime();
    return {
      sell: async () => {
        await remote.poll();
        expect(peer.state.tickers.get("LOT")?.metadata.positions).toHaveLength(1);
        peer.dispatch({ type: "UPDATE_TICKER", ticker: row() });
        await remote.poll();
      },
      expectSold: async (device: Tab) => {
        await device.loadRows();
        const sync = device.connect(cloud, true);
        await sync.poll();
        await remote.poll();
        expect(sync.controller.getStatus().phase).toBe("synced");
        expect(sync.controller.getManualLotConflict()).toBeNull();
        for (const { state } of [device, peer]) expect(state.tickers.get("LOT")?.metadata.positions ?? []).toEqual([]);
      },
    };
  }

  test("a lot another tab bought and synced, sold elsewhere before this tab read it, stays sold", async () => {
    const browser = new Browser();
    const first = await browser.open();
    const second = await browser.open();
    const { sell, expectSold } = await boughtAndSynced(second, first);
    browser.closeAll();
    await sell();
    await expectSold(await browser.open());
  });

  test("what is saved while a hidden tab waits for its turn to switch goes with the old account", async () => {
    const { browser, first, second } = await signedIn("a");
    const { sell, expectSold } = await boughtAndSynced(second);
    const page = globalThis.document;
    globalThis.document = { hidden: true } as Document;
    try {
      const switched = first.switchTo("b");
      await Bun.sleep(50);
      first.edit(watchlist("own"));
      await saveConfigImmediately(first.config);
      second.edit(watchlist("theirs too"));
      await second.save();
      await second.tickers.saveTicker(createTestTicker("MSFT"));
      await switched;
    } finally {
      globalThis.document = page;
    }
    const fresh = await browser.open();
    expect({ owner: fresh.owner, lists: ids(fresh.config.watchlists), symbols: await symbols(fresh) }).toEqual({ owner: "b", lists: [], symbols: [] });
    await fresh.switchTo("a");
    expect(ids(fresh.config.watchlists)).toEqual(expect.arrayContaining(["theirs", "own", "theirs too"]));
    expect(await symbols(fresh)).toEqual(["AAPL", "LOT", "MSFT"]);
    // The switching tab never read that listing: its history comes back with it all the same.
    await sell();
    await expectSold(fresh);
  });

  test("a listing nobody can read is kept aside as another account's workspace takes its place", async () => {
    const { browser } = await signedIn("a");
    browser.closeAll();
    const key = [...browser.values.keys()].find((name) => name.startsWith(BROWSER_STORAGE_KEYS.tickers))!;
    browser.values.set(key, JSON.stringify({ ...JSON.parse(browser.values.get(key)!), AAPL: { positions: 5 } }));
    const page = await browser.open();
    for (const account of ["b", "a"]) {
      await page.switchTo(account);
      expect(await symbols(page)).toEqual([]);
      expect(page.persistence.pluginState.get("core.sync", "unreadable-listings")?.value).toEqual({ AAPL: ['{"positions":5}'] });
    }
  });

  test("what an older release deletes or resets stays gone", async () => {
    // It writes each document whole, or removes it, and counts no saves.
    for (const text of ["{}", null]) {
      const browser = new Browser();
      const [first, second] = [await browser.open(), await browser.open()];
      const older = browser.page().storage;
      await first.tickers.saveTicker(createTestTicker("AAPL"));
      first.persistence.pluginState.set("alerts", "draft", 1);
      for (const key of [BROWSER_STORAGE_KEYS.tickers, BROWSER_STORAGE_KEYS.pluginState]) {
        if (text === null) older.removeItem(key);
        else older.setItem(key, text);
      }
      expect([await symbols(first), await symbols(second)]).toEqual([[], []]);
      await second.tickers.saveTicker(createTestTicker("MSFT"));
      second.persistence.pluginState.set("alerts", "log", 1);
      for (const tab of [first, second, await browser.open()]) {
        expect(await symbols(tab)).toEqual(["MSFT"]);
        expect(tab.persistence.pluginState.keys("alerts")).toEqual(["log"]);
      }
    }
  });

  test("a switch or reset storage takes none, or one part, of leaves the old data or the new, never some of each", async () => {
    const parts = { ...BROWSER_STORAGE_KEYS, generation: "gloomberb.web.generation" };
    for (const [part, name] of Object.entries(parts)) {
      const { browser, first, second } = await signedIn("a");
      browser.refuses = (key) => key.startsWith(name);
      await first.switchTo("b");
      browser.refuses = () => false;
      expect({ part, ...await seen(first) }).toEqual({ part, blocked: false, owner: "b", lists: [], symbols: [], saved: 0 });
      // The other tab still holds what is saved, or has left.
      if (second.reloads === 0) await second.save();
      const back = await seen(await reopened(browser, "a"));
      expect({ part, ...back }).toEqual({ part, blocked: false, owner: "a", lists: ["watchlist", "theirs"], symbols: ["AAPL"], saved: 0 });
    }
    for (const [part, name] of Object.entries(parts)) {
      const { browser, first, second } = await signedIn("a");
      browser.refuses = (key) => key.startsWith(name);
      await first.reset().catch(() => {});
      browser.refuses = () => false;
      await second.save();
      await second.tickers.saveTicker(createTestTicker("LATE"));
      const after = await browser.open();
      const [lists, rows] = [ids(after.config.watchlists).includes("theirs"), (await symbols(after)).length > 0];
      expect({ part, lists, rows }).toEqual({ part, lists: rows, rows });
    }
  });

  /** What is there to use: what the app shows and what it finds saved, for whoever is signed in. */
  const seen = async (tab: Tab) => ({
    blocked: tab.blocked, owner: tab.owner, lists: ids(tab.config.watchlists), symbols: await symbols(tab),
    saved: tab.persistence.pluginState.get<string>("osa", "saved")?.value.length ?? 0,
  });
  /** The browser closed and opened again, signed in as `account`. */
  const reopened = async (browser: Browser, account: string | null) => {
    browser.closeAll();
    const tab = await browser.open();
    await tab.switchTo(account);
    return tab;
  };
  /** An account with a list, listings and `plugins` characters of plugin state, and another it was signed in as before. */
  async function wellFilled(plugins = 200_000, theirs = 1) {
    const browser = new Browser();
    const first = await browser.open();
    await first.switchTo("b");
    first.edit(() => ({ watchlists: Array.from({ length: theirs }, (_, at) => ({ id: `b${at}`, name: "b".repeat(100) })) }));
    await first.save();
    await first.tickers.saveTicker(createTestTicker("BOB"));
    await first.switchTo("a");
    first.edit(watchlist("ann"));
    await first.save();
    for (const symbol of ["AAPL", "MSFT"]) await first.tickers.saveTicker(createTestTicker(symbol, symbol.repeat(500)));
    first.persistence.pluginState.set("osa", "saved", "x".repeat(plugins));
    browser.closeAll();
    const documents = [BROWSER_STORAGE_KEYS.config, BROWSER_STORAGE_KEYS.tickers].reduce((sum, name) => (
      sum + [...browser.values].reduce((size, [key, text]) => size + (key.startsWith(name) ? text.length : 0), 0)
    ), 0);
    return { browser, documents };
  }
  const ann = { blocked: false, owner: "a", lists: ["ann"], symbols: ["AAPL", "MSFT"], saved: 200_000 };
  const bob = { blocked: false, owner: "b", lists: ["b0"], symbols: ["BOB"], saved: 200_000 };
  /** Signed out, a new visitor's workspace. */
  const visitor = { owner: null, lists: ["watchlist"], symbols: defaultWatchlistTickers("watchlist").map(({ ticker }) => ticker).sort() };

  async function follow(tab: Tab, failures: string[] = []) {
    const picks = ["AAPL", "MSFT"].map(symbol => ({ symbol, name: symbol }));
    const plan = planCompanyPicks(tab.config, tab.state.tickers, picks);
    if (plan.config !== tab.config) {
      tab.dispatch({ type: "SET_CONFIG", config: plan.config });
      await tab.save();
    }
    const failed = await saveCompanyPickRows(tab.tickers, plan, ticker => tab.dispatch({ type: "UPDATE_TICKER", ticker }));
    failures.push(...failed.map(row => row.symbol));
  }

  test.each(["create", "update"])("a failed company %s reports just that symbol and saves later picks", async operation => {
    const { browser } = await wellFilled();
    const tab = await reopened(browser, "new");
    if (operation === "update") {
      for (const symbol of ["AAPL", "MSFT"]) await tab.tickers.saveTicker(createTestTicker(symbol));
      await tab.loadRows();
      spyOn(tab.tickers, "saveTicker").mockRejectedValueOnce(new Error("Write failed"));
    } else {
      spyOn(tab.tickers, "createTicker").mockRejectedValueOnce(new Error("Write failed"));
    }
    const failures: string[] = [];
    await follow(tab, failures);
    expect(failures).toEqual(["AAPL"]);
    const next = await reopened(browser, "new");
    await next.loadRows();
    expect(next.state.tickers.get("AAPL")?.metadata.watchlists ?? []).toEqual([]);
    expect(next.state.tickers.get("MSFT")?.metadata.watchlists).toEqual(["watchlist"]);
    const cloud = createSharedCloud();
    await next.connect(cloud, true).poll();
    expect((cloud.payload("core.collections") as { tickers: TickerMetadata[] }).tickers.map(t => t.ticker)).toEqual(["MSFT"]);
  });

  test.each(["login", "offline signup", "after seeding", "slow read", "starter in flight", "lost reply"])(
    "company picks survive %s, reload and sync without extra starters", async timing => {
      const { browser } = await wellFilled();
      const tab = await reopened(browser, null);
      if (timing !== "login") recordAccountCreation(tab.persistence.pluginState, "new");
      await tab.switchTo("new");
      const cloud = createSharedCloud();
      const local = tab.connect(cloud, true);
      if (timing === "slow read") local.hooks.pause = () => follow(tab);
      else if (timing === "starter in flight" || timing === "lost reply") {
        local.hooks.acknowledge = async () => {
          local.hooks.acknowledge = undefined;
          await follow(tab);
          if (timing === "lost reply") throw new Error("disconnected");
        };
      } else {
        local.hooks.online = timing !== "offline signup";
        await local.poll();
        await follow(tab);
      }
      if (local.hooks.online) await local.poll();
      expect(ids(tab.config.watchlists)).toEqual(["watchlist"]);
      const next = await reopened(browser, "new");
      await next.loadRows();
      const members = () => [...next.state.tickers.values()].filter(row => row.metadata.watchlists.includes("watchlist"))
        .map(row => row.metadata.ticker).sort();
      expect(members()).toEqual(["AAPL", "MSFT"]);
      expect(needsCompanyPicks(next.config, next.state.tickers.values())).toBe(false);
      await next.connect(cloud, true).poll();
      expect(members()).toEqual(["AAPL", "MSFT"]);
      const portfolios = timing === "login" ? [] : ["main"];
      expect(ids(cloud.config()!.portfolios)).toEqual(portfolios);
      expect(ids(next.config.portfolios)).toEqual(portfolios);
      expect(ids((await reopened(browser, "new")).config.portfolios)).toEqual(portfolios);
      expect(ids(cloud.config()!.watchlists)).toEqual(["watchlist"]);
      expect((cloud.payload("core.collections") as { tickers: TickerMetadata[] }).tickers.map(t => [t.ticker, t.watchlists]))
        .toEqual([["AAPL", ["watchlist"]], ["MSFT", ["watchlist"]]]);
    },
  );

  test.each(["upload reply", "competing push", "lost reply", "peer picks"])(
    "Follow with a pending search upsert replaces only untouched samples after %s", async timing => {
      const { browser } = await wellFilled();
      const tab = await reopened(browser, null);
      recordAccountCreation(tab.persistence.pluginState, "new");
      await tab.switchTo("new");
      const cloud = createSharedCloud();
      const local = tab.connect(cloud, true);
      const advance = async () => {
        const peer = await new Browser().open();
        const sync = peer.connect(cloud, true);
        await sync.poll();
        if (timing === "peer picks") {
          const plan = planCompanyPicks(peer.config, peer.state.tickers, [{ symbol: "TSLA", name: "Tesla" }, { symbol: "V", name: "Visa" }]);
          const failed = await saveCompanyPickRows(peer.tickers, plan, ticker => peer.dispatch({ type: "UPDATE_TICKER", ticker }));
          expect(failed).toEqual([]);
          await sync.poll();
          return;
        }
        peer.edit(config => ({ watchlists: config.watchlists.map(list => ({
          ...list, name: "Long term", nameIsDefault: false, groups: [{ name: "Banks", symbols: ["JPM"] }],
        })) }));
        await peer.tickers.saveTicker(createTestTicker("KO", "Coca-Cola", { watchlists: ["watchlist"] }));
        const nvda = peer.state.tickers.get("NVDA")!;
        await peer.tickers.saveTicker({ ...nvda, metadata: { ...nvda.metadata, tags: ["important"] } });
        await peer.loadRows();
        await sync.poll();
      };
      let following: Promise<void> | undefined;
      local.hooks.acknowledge = async () => {
        local.hooks.acknowledge = undefined;
        const paused = Promise.withResolvers<void>();
        spyOn(tab.tickers, "loadTicker").mockImplementationOnce(async () => {
          await paused.promise;
          return null;
        });
        following = runTickerWrite(tab.tickers, [], async () => {
          const { ticker } = await upsertTickerFromSearchResult(tab.tickers, {
            providerId: "search", symbol: "AAPL", name: "Apple", exchange: "NASDAQ", type: "stock", currency: "USD",
          });
          tab.dispatch({ type: "UPDATE_TICKER", ticker });
          await follow(tab);
        });
        // Release the search only after the upload's continuation runs. Follow has no list yet.
        setTimeout(paused.resolve, 0);
        if (timing === "lost reply") throw new Error("disconnected");
        if (timing !== "upload reply") local.hooks.beforePush = async () => {
          local.hooks.beforePush = undefined;
          await advance();
        };
      };
      await local.poll();
      await following;
      if (timing === "lost reply") {
        await advance();
        const retry = await reopened(browser, "new");
        await retry.loadRows();
        await retry.connect(cloud, true).poll();
      }
      const expected = timing === "upload reply" ? ["AAPL", "MSFT"]
        : timing === "peer picks" ? ["AAPL", "MSFT", "TSLA", "V"] : ["AAPL", "JPM", "KO", "MSFT", "NVDA"];
      const next = await reopened(browser, "new");
      await next.loadRows();
      expect([...next.state.tickers.keys()].sort()).toEqual(expected);
      expect(ids(next.config.portfolios)).toEqual(["main"]);
      expect(ids(cloud.config()!.portfolios)).toEqual(["main"]);
      const rows = (cloud.payload("core.collections") as { tickers: TickerMetadata[] }).tickers;
      expect(rows.map(row => row.ticker).sort()).toEqual(expected);
      for (const row of rows) expect(row.watchlists).toEqual(["watchlist"]);
      expect(cloud.payload("core.watchlist-starter")).toBeUndefined();
      expect(rows.find(row => row.ticker === "AAPL")?.name).toBe("Apple");
      if (timing === "competing push" || timing === "lost reply") {
        expect(next.config.watchlists[0]?.groups).toEqual([{ name: "Banks", symbols: ["JPM"] }]);
        expect(next.config.watchlists[0]?.name).toBe("Long term");
        expect(cloud.config()!.watchlists[0]?.name).toBe("Long term");
        expect(rows.find(row => row.ticker === "NVDA")?.tags).toEqual(["important"]);
      }
    },
  );

  test("another tab can finish signup offline and save picks for the next tab to sync", async () => {
    const { browser } = await wellFilled();
    const first = await reopened(browser, null);
    const second = await browser.open();
    recordAccountCreation(first.persistence.pluginState, "new");
    await second.switchTo("new");
    await follow(second);
    const third = await browser.open();
    await third.switchTo("new");
    await third.loadRows();
    const cloud = createSharedCloud();
    await third.connect(cloud, true).poll();
    expect(ids(cloud.config()!.portfolios)).toEqual(["main"]);
    expect(ids(cloud.config()!.watchlists)).toEqual(["watchlist"]);
    expect((cloud.payload("core.collections") as { tickers: TickerMetadata[] }).tickers.map(t => [t.ticker, t.watchlists]))
      .toEqual([["AAPL", ["watchlist"]], ["MSFT", ["watchlist"]]]);
    expect(await seen(await reopened(browser, "a"))).toEqual(ann);
  });

  test("a personal list arriving while the picker is open keeps its existing members", async () => {
    const tab = await new Browser().open();
    tab.edit(() => ({ watchlists: [{ id: "mine", name: "Long term" }] }));
    await tab.tickers.saveTicker(createTestTicker("NVDA", "Nvidia", { watchlists: ["mine"] }));
    await tab.loadRows();
    await follow(tab);
    expect(ids(tab.config.watchlists)).toEqual(["mine"]);
    for (const symbol of ["AAPL", "MSFT", "NVDA"]) {
      expect(tab.state.tickers.get(symbol)?.metadata.watchlists).toEqual(["mine"]);
    }
  });

  test.each(["during the read", "before the first write"])("company picks merge with cloud lists saved %s", async timing => {
    const { browser } = await wellFilled();
    const tab = await reopened(browser, null);
    recordAccountCreation(tab.persistence.pluginState, "new");
    await tab.switchTo("new");
    const cloud = createSharedCloud();
    const peer = await new Browser().open();
    const portfolios = timing === "during the read" ? [] : [{ id: "main", name: "Existing", currency: "EUR" }];
    peer.edit(() => ({ portfolios, watchlists: [{ id: "mine", name: "Mine" }, { id: "watchlist", name: "Long term" }] }));
    await peer.tickers.saveTicker(createTestTicker("AAPL", "Apple", { watchlists: ["mine"] }));
    await peer.tickers.saveTicker(createTestTicker("NVDA", "Nvidia", { watchlists: ["watchlist"] }));
    await peer.loadRows();
    const local = tab.connect(cloud, true);
    if (timing === "during the read") {
      await peer.connect(cloud, true).poll();
      local.hooks.pause = () => follow(tab);
    } else {
      local.hooks.beforePush = async () => {
        local.hooks.beforePush = undefined;
        await follow(tab);
        await peer.connect(cloud, true).poll();
      };
    }
    await local.poll();
    expect(cloud.config()!.portfolios).toMatchObject(portfolios);
    expect(ids(cloud.config()!.portfolios)).toEqual(ids(portfolios));
    expect(cloud.config()!.watchlists.map(list => list.name)).toEqual(["Mine", "Long term"]);
    expect((cloud.payload("core.collections") as { tickers: TickerMetadata[] }).tickers.map(t => [t.ticker, t.watchlists]))
      .toEqual([["AAPL", ["mine", "watchlist"]], ["MSFT", ["watchlist"]], ["NVDA", ["watchlist"]]]);
    const next = await reopened(browser, "new");
    await next.loadRows();
    expect(next.state.tickers.get("AAPL")?.metadata.watchlists.sort()).toEqual(["mine", "watchlist"]);
    expect(next.state.tickers.get("MSFT")?.metadata.watchlists).toEqual(["watchlist"]);
  });

  test("one tab signs up, another completes the switch offline and the next open syncs only fresh lists", async () => {
    const { browser } = await wellFilled();
    const first = await reopened(browser, null);
    const second = await browser.open();
    first.edit(watchlist("guest"));
    await first.save();
    await first.tickers.saveTicker(createTestTicker("GUEST"));
    recordAccountCreation(first.persistence.pluginState, "new");
    await second.switchTo("new");
    const cloud = createSharedCloud();
    const offline = second.connect(cloud, true);
    offline.hooks.online = false;
    await offline.poll();
    expect(cloud.revision()).toBe(0);
    expect(second.openLayout).toBe("Research");
    second.dispatch({ type: "UPDATE_LAYOUT", layout: floated(second.config.layout, "opened-offline") });
    await second.save();
    const next = await reopened(browser, "new");
    await next.loadRows();
    await next.connect(cloud, true).poll();
    expect(ids(cloud.config()!.watchlists)).toEqual(visitor.lists);
    expect(cloud.config()!.layouts[0]?.name).toBe("Research");
    expect(next.panes).toContain("opened-offline");
    expect(cloud.config()!.layouts[0]?.layout.instances.some(pane => pane.instanceId === "opened-offline")).toBe(true);
    expect(await seen(await reopened(browser, "new"))).toMatchObject({ ...visitor, owner: "new" });
    expect(await seen(await reopened(browser, "a"))).toEqual(ann);
  });

  test("a signup with a saved cloud workspace takes its exact lists and layout without publishing a starter", async () => {
    const { browser } = await wellFilled();
    const tab = await reopened(browser, null);
    recordAccountCreation(tab.persistence.pluginState, "new");
    await tab.switchTo("new");
    const cloud = createSharedCloud();
    const peer = await new Browser().open();
    peer.edit(() => ({ watchlists: [{ id: "mine", name: "Mine" }] }));
    peer.dispatch({ type: "DELETE_LAYOUT", index: 0 });
    peer.dispatch({ type: "NEW_LAYOUT", name: "Saved" });
    await peer.tickers.saveTicker(createTestTicker("TSM", "TSM", { watchlists: ["mine"] }));
    await peer.loadRows();
    await peer.connect(cloud, true).poll();
    const names = cloud.config()!.layouts.map(({ name }) => name);
    await tab.connect(cloud, true).poll();
    expect(tab.openLayout).toBe("Saved");
    expect(cloud.config()!.layouts.map(({ name }) => name)).toEqual(names);
    expect(ids(cloud.config()!.watchlists)).toEqual(["mine"]);
    expect(await seen(await reopened(browser, "new"))).toMatchObject({ lists: ["mine"], symbols: ["TSM"] });
  });

  test.each(["already saved", "saved during signup"])("a workspace %s on another device wins, even with empty lists", async timing => {
    const { browser } = await wellFilled();
    const tab = await reopened(browser, null);
    recordAccountCreation(tab.persistence.pluginState, "new");
    await tab.switchTo("new");
    const cloud = createSharedCloud();
    const peer = await new Browser().open();
    peer.edit(() => ({ watchlists: [], portfolios: [] }));
    peer.dispatch({ type: "NEW_LAYOUT", name: "Mine" });
    const other = peer.connect(cloud, true);
    const local = tab.connect(cloud, true);
    if (timing === "already saved") await other.poll();
    else local.hooks.beforePush = async () => {
      local.hooks.beforePush = undefined;
      await other.poll();
    };
    await local.poll();
    expect(tab.openLayout).toBe("Mine");
    expect(cloud.config()!.watchlists).toEqual([]);
    expect(cloud.config()!.portfolios).toEqual([]);
    expect((cloud.payload("core.collections") as { tickers: unknown[] }).tickers).toEqual([]);
    expect(await seen(await reopened(browser, "new"))).toMatchObject({ lists: [], symbols: [] });
  });

  test("an in-place switch cannot reuse the key that still holds another account's sync history", async () => {
    spyOn(Date, "now").mockReturnValue(Date.now());
    const { browser, documents } = await wellFilled();
    const tab = await reopened(browser, "a");
    browser.quota = browser.used + documents;
    browser.closesAfter = 7;
    await tab.switchTo("b");
    browser.closesAfter = Infinity;
    const [current, plugins] = browser.values.get(BROWSER_SAVED_DATA_KEY)!.split(" ");
    expect(current).not.toBe(plugins);
    // Reopening first completes the interrupted switch, then signs out.
    // Two replacements in the same millisecond can draw the same four characters.
    const uuid = crypto.randomUUID();
    const random = spyOn(crypto, "randomUUID").mockReturnValue((plugins!.slice(-4) + uuid.slice(4)) as typeof uuid);
    const signedOut = await reopened(browser, null);
    random.mockRestore();
    expect(signedOut.owner).toBeNull();
    expect(await seen(await reopened(browser, "a"))).toEqual(ann);
    expect(await seen(await reopened(browser, "b"))).toEqual(bob);
  });

  test("an account switch or reset has room where the same documents rewritten in place have", async () => {
    const { browser, documents } = await wellFilled();
    // The old account's archive beside its own documents, and not a second copy of plugin state.
    browser.quota = browser.used + documents + 2_000;
    let tab = await reopened(browser, "a");
    expect(await seen(tab)).toEqual(ann);
    await tab.switchTo(null);
    expect(await seen(tab)).toEqual({ ...ann, ...visitor });
    await tab.switchTo("b");
    expect(await seen(tab)).toEqual(bob);
    tab.edit(watchlist("new"));
    await tab.save();
    await tab.tickers.saveTicker(createTestTicker("NEW"));
    tab = await reopened(browser, "b");
    expect(await seen(tab)).toEqual({ ...bob, lists: ["b0", "new"], symbols: ["BOB", "NEW"] });
    await tab.switchTo("a");
    expect(await seen(tab)).toEqual(ann);
    expect(await seen(await reopened(browser, "a"))).toEqual(ann);
    expect(await seen(await reopened(browser, "b"))).toEqual({ ...bob, lists: ["b0", "new"], symbols: ["BOB", "NEW"] });

    tab = await browser.open();
    await tab.reset();
    expect(await seen(await browser.open())).toMatchObject({ blocked: false, owner: undefined, lists: ["watchlist"], symbols: [], saved: 0 });
    expect(browser.used).toBeLessThan(documents + 2_000);
  });

  test("where storage has no room for a switch either way, the app carries on in memory and the saved account stays whole", async () => {
    // No room for the old account's archive, or, with that saved, for the new one's own large documents.
    for (const [lacks, theirs] of [["archive", 1], ["documents", 1_000]] as const) {
      const { browser, documents } = await wellFilled(200_000, theirs);
      browser.quota = browser.used + (lacks === "archive" ? 500 : documents + 2_000);
      const theirLists = Array.from({ length: theirs }, (_, at) => `b${at}`);
      for (const visit of ["first", "again"]) {
        const tab = await reopened(browser, "b");
        expect({ lacks, visit, ...await seen(tab) }).toEqual({ lacks, visit, ...bob, lists: theirLists });
        tab.edit(watchlist("unsaved"));
        await tab.save();
        await tab.tickers.saveTicker(createTestTicker("UNSAVED"));
        expect(await seen(tab)).toEqual({ ...bob, lists: [...theirLists, "unsaved"], symbols: ["BOB", "UNSAVED"] });
        // Signing in as someone else starts over from what is saved.
        await tab.switchTo("a");
        expect(tab.reloads).toBe(1);
      }
      const back = await reopened(browser, "a");
      expect({ lacks, stored: !back.storage.isInMemory, ...await seen(back) }).toEqual({ lacks, stored: true, ...ann });
      const signedOut = await reopened(browser, null);
      expect(await seen(signedOut)).toEqual({ ...ann, ...visitor });
      if (lacks === "documents") {
        // A signed-out workspace has no archive to come back from.
        signedOut.edit(watchlist("mine"));
        await signedOut.save();
        await signedOut.tickers.saveTicker(createTestTicker("MINE"));
        expect(await seen(await reopened(browser, "b"))).toEqual({ ...bob, lists: theirLists });
        expect(await seen(await reopened(browser, null))).toEqual({ ...ann, ...visitor, lists: ["watchlist", "mine"], symbols: [...visitor.symbols, "MINE"].sort() });
      }
      const { quota } = browser;
      browser.quota = Infinity;
      expect(await seen(await reopened(browser, "b"))).toEqual({ ...bob, lists: theirLists });
      const last = await reopened(browser, "a");
      expect(await seen(last)).toEqual(ann);
      // A reset wipes what is saved, not only what a tab holds in memory.
      browser.quota = quota;
      if (lacks === "archive") browser.quota = browser.used;
      last.edit(() => ({ watchlists: Array.from({ length: 100 }, (_, at) => ({ id: `a${at}`, name: "a".repeat(100) })) }));
      await last.switchTo("b");
      expect([last.storage.isInMemory, last.blocked]).toEqual([true, false]);
      await last.reset();
      expect(await seen(await browser.open())).toMatchObject({ blocked: false, owner: undefined, lists: ["watchlist"], symbols: [], saved: 0 });
    }
  });

  /** What storage has room for as the empty workspace is filled, and how many writes it takes before it refuses every one. */
  const refusals = { "the switch": [0, Infinity], "its documents": [1_000, Infinity], "its documents and the way back": [Infinity, 2] } as const;
  test.each(Object.entries(refusals))("the empty workspace an earlier release left signed out stays usable, tried once, where storage refuses %s", async (refused, [room, taken]) => {
    const { browser } = await wellFilled();
    const left = await reopened(browser, null);
    const { layout, layouts } = createDefaultConfig(BROWSER_DATA_DIR);
    left.edit(() => ({ layout, layouts, activeLayoutIndex: 0, portfolios: [], watchlists: [], recentTickers: ["KO"] }));
    await left.save();
    for (const symbol of await symbols(left)) await left.tickers.deleteTicker(symbol);
    browser.closeAll();
    const tab = await browser.open();
    const ends = createSessionEndStore(tab.persistence.pluginState, () => "ended");
    let writes = 0;
    let began = false;
    browser.quota = browser.used + room;
    browser.refuses = () => {
      writes += 1;
      // A switch made over and over never lets go of the page. Here it finds room in the end, and fills the workspace.
      if (writes > 100) browser.quota = Infinity;
      return writes > taken && writes <= 100;
    };
    browser.onWrite = (key) => { began ||= key === BROWSER_SAVED_DATA_KEY; };
    await tab.switchTo(null, ends);
    const tried = writes;
    await tab.switchTo(null, ends);
    // Not even able to go back, the page carries on in memory with the workspace filled.
    const inMemory = refused === "its documents and the way back";
    const kept = inMemory ? { ...ann, ...visitor } : { ...ann, owner: null, lists: [], symbols: [] };
    expect({ began, again: writes - tried, due: ends.isDue(), inMemory: tab.storage.isInMemory, recent: tab.config.recentTickers, ...await seen(tab) })
      .toEqual({ began: refused === "its documents", again: 0, due: true, inMemory, recent: ["KO"], ...kept });

    browser.refuses = () => false;
    browser.quota = Infinity;
    tab.edit(watchlist("mine"));
    await tab.save();
    const next = await reopened(browser, null);
    // A switch it finds under way may be from an account's workspace, so nothing of what is saved goes along.
    expect({ recent: next.config.recentTickers, ...await seen(next) }).toEqual({ recent: inMemory ? [] : ["KO"], ...kept, ...(!inMemory && { lists: ["mine"] }) });
    expect(await seen(await reopened(browser, "a"))).toEqual(ann);
  });

  test("a tab that closes at any point of a switch leaves each account its own workspace", async () => {
    // Room for everything twice; for both sets of documents; once their lists or listings go; only once both do; for
    // the old account's archive and not for the new one's large documents.
    const rooms = { all: Infinity, documents: 3, listings: 1.2, one: 1, archive: 1 };
    const settingsLost = new Set<string>();
    const now = Date.now();
    const clock = spyOn(Date, "now");
    for (const [room, times] of Object.entries(rooms)) {
      const theirs = room === "archive" ? 1_000 : 1;
      const theirBob = { ...bob, lists: Array.from({ length: theirs }, (_, at) => `b${at}`) };
      let closed = true;
      for (let writes = 1; closed; writes += 1) {
        for (const next of ["a", "b", null]) {
          clock.mockReturnValue(now);
          const { browser, documents } = await wellFilled(200_000, theirs);
          const tab = await reopened(browser, "a");
          tab.edit(() => ({ timezone: "Asia/Tokyo" }));
          await tab.save();
          browser.quota = browser.used + documents * times;
          browser.closesAfter = writes;
          await tab.switchTo("b").catch(() => {});
          closed = browser.closesAfter === Infinity;
          browser.closesAfter = Infinity;
          const when = { room, writes, next };
          const after = await reopened(browser, next);
          const expected = next === "a" ? ann : next === "b" ? theirBob : { ...ann, ...visitor };
          expect({ when, ...await seen(after) }).toEqual({ when, ...expected });
          if (after.config.timezone !== "Asia/Tokyo") settingsLost.add(room);
          expect({ when, ...await seen(await reopened(browser, "a")) }).toEqual({ when, ...ann });
          expect({ when, ...await seen(await reopened(browser, "b")) }).toEqual({ when, ...theirBob });
          // Nor does what it was writing stay in the way.
          clock.mockReturnValue(now + 120_000);
          await browser.open();
          const names = [...browser.values.keys()].map((key) => key.replace(/@.*/, ""));
          expect({ when, names }).toEqual({ when, names: [...new Set(names)] });
        }
      }
    }
    // The config holds this browser's own settings too: gone if it closes between the removal of one and the next one's write.
    expect([...settingsLost]).toEqual(["one", "archive"]);
  });

  test("a switch that storage refuses any one write of shows nobody another's workspace, and loses no account's", async () => {
    const lots = async (tab: Tab) => (await tab.tickers.loadAllTickers()).flatMap(({ metadata }) => metadata.positions.map(({ shares }) => shares));
    const found = async (tab: Tab) => ({
      ...await seen(tab), lots: await lots(tab), synced: createSyncBaselineStore(tab.persistence.pluginState).load()?.of,
    });
    const own = {
      a: { ...ann, symbols: ["AAPL"], lots: [5], synced: "a".repeat(50_000) }, b: { ...bob, lots: [7], synced: "b".repeat(50_000) },
      "": { ...ann, ...visitor, lists: ["mine"], symbols: [...visitor.symbols, "MINE"].sort(), lots: [9], synced: undefined },
    };
    const signedOut = { ...own[""], ...visitor, lots: [] };
    // Room for both sets; for one, moved in place; and for one without the new account's sync history.
    for (const [room, characters] of Object.entries({ both: Infinity, one: 60_000, "no history": 20_000 })) {
      for (const [from, to] of [[null, "a"], ["a", null], ["a", "b"]] as const) {
        const browser = new Browser();
        const tab = await browser.open();
        tab.persistence.pluginState.set("osa", "saved", "x".repeat(200_000));
        for (const account of ["b", "a", ...(from === null ? [null] : [])] as const) {
          await tab.switchTo(account);
          const { lists, lots: [shares], synced } = own[account ?? ""];
          const symbol = account === null ? "MINE" : own[account].symbols[0];
          tab.edit(() => ({ watchlists: lists.map((id) => ({ id, name: id })) }));
          await tab.save();
          const ticker = createTestTicker(symbol!);
          await tab.tickers.saveTicker({ metadata: { ...ticker.metadata, positions: [lot("main", shares!)] } });
          if (synced) await createSyncBaselineStore(tab.persistence.pluginState).save({ of: synced });
        }
        const before = [...browser.values];
        const quota = browser.used + characters;
        const restore = (values: Array<[string, string]>) => {
          browser.closeAll();
          browser.values.clear();
          for (const [key, text] of values) browser.values.set(key, text);
          browser.quota = quota;
        };
        /** A tab that opens on `values` and switches to `account`, with one write refused, or null when it makes fewer. */
        const refusing = async (values: Array<[string, string]>, account: string | null, refused: number) => {
          restore(values);
          const switching = await browser.open();
          let writes = 0;
          browser.refuses = () => (writes += 1) === refused;
          await switching.switchTo(account);
          browser.refuses = () => false;
          return writes >= refused ? switching : null;
        };
        for (let refused = 1, switching; (switching = await refusing(before, to, refused)); refused += 1) {
          const when = { room, from, to, refused };
          expect({ when, ...await found(switching) }).toEqual({ when, ...(to === null ? signedOut : own[to]) });
          const after = [...browser.values];
          // The next load, which may have to finish the switch, can be refused a write as well.
          for (let again = 1; await refusing(after, null, again); again += 1) {
            const { lists } = await found(await reopened(browser, null));
            expect({ when, again, lists }).toEqual({ when, again, lists: from === null && lists.includes("mine") ? ["mine"] : visitor.lists });
          }
          for (const next of [null, "a", "b"] as const) {
            restore(after);
            const reloaded = await found(await reopened(browser, next));
            const mine = next === null && from === null && reloaded.lists.includes("mine");
            expect({ when, next, ...reloaded }).toEqual({ when, next, ...(next !== null || mine ? own[next ?? ""] : signedOut) });
            browser.quota = Infinity;
            for (const account of ["b", "a"] as const) {
              expect({ when, next, ...await found(await reopened(browser, account)) }).toEqual({ when, next, ...own[account] });
            }
          }
        }
      }
    }
  });

  test("a tab still on the old account writes nothing into the new one that shares its plugin state either", async () => {
    for (const heard of [true, false]) {
      const { browser, documents } = await wellFilled();
      const [first, second] = [await browser.open(), await browser.open()];
      await first.switchTo("a");
      await second.tickers.loadAllTickers();
      second.persistence.pluginState.get("osa", "saved");
      browser.quota = browser.used + documents + 2_000;
      const release = browser.hold(1);
      await first.switchTo("b");
      // No tab that knows of the switch is left to see what the old one writes.
      if (!heard) browser.close(0);
      second.edit(watchlist("late"));
      await second.save();
      await second.tickers.saveTicker(createTestTicker("LATE"));
      second.persistence.pluginState.set("osa", "late", 1);
      createSyncBaselineStore(second.persistence.pluginState).save({ config: "theirs" });
      if (heard) {
        release();
        expect(await seen(first)).toEqual(bob);
        first.persistence.pluginState.set("osa", "later", 1);
      }
      const after = await reopened(browser, "b");
      expect({ heard, ...await seen(after) }).toEqual({ heard, ...bob });
      expect(createSyncBaselineStore(after.persistence.pluginState).load()).toEqual({});
      if (heard) expect(after.persistence.pluginState.keys("osa").sort()).toEqual(["later", "saved"]);
      const back = await seen(await reopened(browser, "a"));
      // Unheard, the archive is gone with the plugin state written over: nothing of the other account takes its place.
      expect({ heard, ...back }).toEqual({ heard, ...ann, ...(!heard && { lists: [], symbols: [] }) });
    }
  });

  test("a signed-out workspace takes no recent tickers, commands or plugin settings from one of an unknown owner, or an interrupted sign-in", async () => {
    const use = { recentTickers: ["BOB"], recentCommands: [{ id: "portfolio", label: "Portfolio" }], pluginConfig: { osa: { theirs: 1 } } };
    const useOf = ({ config }: Tab) => ({ recentTickers: config.recentTickers, recentCommands: config.recentCommands, pluginConfig: config.pluginConfig });
    /** Signed out in a page, with room to sign in only in place of what is saved, and an account that has used the app. */
    const signedOut = async () => {
      const { browser, documents } = await wellFilled();
      const theirs = await reopened(browser, "b");
      theirs.edit(() => use);
      await theirs.save();
      const { config } = await reopened(browser, null);
      expect(ids(config.watchlists)).toEqual(visitor.lists);
      browser.closeAll();
      browser.quota = browser.used + documents + 2_000;
      return browser;
    };
    const none = { recentTickers: [], recentCommands: [], pluginConfig: {} };

    // A page still signed out, of this release or an older one, saves its plugin state over that of a sign-in it did not hear of.
    for (const release of ["this", "older"]) {
      const browser = await signedOut();
      const [first, second] = [await browser.open(), await browser.open()];
      second.persistence.pluginState.get("osa", "saved");
      browser.hold(1);
      await first.switchTo("b");
      browser.close(0);
      second.persistence.pluginState.set("osa", "late", 1);
      if (release === "older") {
        const key = [...browser.values.keys()].find((name) => name.startsWith(BROWSER_STORAGE_KEYS.pluginState))!;
        browser.values.set(key, browser.values.get(key)!.trimEnd());
      }
      browser.closeAll();
      const next = await browser.open();
      const pending = createAccountWorkspaceStore(next.persistence.pluginState).pending();
      expect({ release, owner: next.owner, pending, ...useOf(next) }).toEqual({ release, owner: null, pending: { accountId: null }, ...use });
      await next.switchTo(null, createSessionEndStore(next.persistence.pluginState, () => "ended"));
      expect({ release, blocked: next.blocked, owner: next.owner, lists: ids(next.config.watchlists), ...useOf(next) })
        .toEqual({ release, blocked: false, owner: null, lists: visitor.lists, ...none });
      expect(useOf(await reopened(browser, "b"))).toEqual(use);
    }

    // A page that closed at any point of signing in, its documents written or not.
    let closed = true;
    for (let writes = 1; closed; writes += 1) {
      const browser = await signedOut();
      const tab = await browser.open();
      browser.closesAfter = writes;
      await tab.switchTo("b").catch(() => {});
      closed = browser.closesAfter === Infinity;
      browser.closesAfter = Infinity;
      expect({ writes, ...useOf(await reopened(browser, null)) }).toEqual({ writes, ...none });
    }
  });

  test("an older release opened after a switch takes the workspace it cannot find for one not synced yet, not for a deleted one", async () => {
    for (const room of ["both sets", "one"]) {
      const { browser, documents } = await wellFilled();
      // As that release left it, everything is still under the first keys.
      for (const [key, text] of [...browser.values]) {
        browser.values.delete(key);
        if (key !== BROWSER_SAVED_DATA_KEY) browser.values.set(key.replace(/@.*/, ""), text.trimEnd());
      }
      if (room === "one") browser.quota = browser.used + documents + 2_000;
      const synced = { config: "theirs" };
      await createSyncBaselineStore((await reopened(browser, "b")).persistence.pluginState).save(synced);
      browser.closeAll();
      const older = browser.page().storage;
      const found = JSON.parse(older.getItem(BROWSER_STORAGE_KEYS.pluginState) ?? "{}");
      expect([older.getItem(BROWSER_STORAGE_KEYS.config), "core.sync" in found]).toEqual([null, false]);
      // It syncs a workspace of its own, and saves all it holds.
      const row = (value: unknown) => ({ value, schemaVersion: 1, updatedAt: 1 });
      const sync = { account: row({ id: "b" }), "last-synced-payloads": row({ config: "older" }) };
      older.setItem(BROWSER_STORAGE_KEYS.pluginState, JSON.stringify({ ...found, "core.sync": sync }));
      older.setItem(BROWSER_STORAGE_KEYS.config, "{}");
      const after = await reopened(browser, "b");
      expect({ room, ...await seen(after) }).toEqual({ room, ...bob });
      expect(createSyncBaselineStore(after.persistence.pluginState).load()).toEqual(synced);
      expect({ room, ...await seen(await reopened(browser, "a")) }).toEqual({ room, ...ann });
    }
  });

  test("what a plugin saved comes back from a switch as it was, whatever its keys are called", async () => {
    const { browser, documents } = await wellFilled();
    const value = { "core.sync@v1": 1, "core.sync": 2, "core.sync@mxy870to1ab6": 3, list: [{ "core.sync": { "core.sync@v1": 4 } }], text: "\"core.sync\":" };
    (await browser.open()).persistence.pluginState.set("osa", "names", value);
    browser.quota = browser.used + documents + 2_000;
    const kept = (tab: Tab) => JSON.stringify(tab.persistence.pluginState.get("osa", "names")?.value);
    expect(kept(await reopened(browser, "b"))).toBe(JSON.stringify(value));
    expect(kept(await browser.open())).toBe(JSON.stringify(value));
    // An older release writes the document whole, without the saves it holds.
    const key = [...browser.values.keys()].find((name) => name.startsWith(BROWSER_STORAGE_KEYS.pluginState))!;
    browser.closeAll();
    browser.values.set(key, browser.values.get(key)!.trimEnd());
    const after = await reopened(browser, "a");
    expect(kept(after)).toBe(JSON.stringify(value));
    expect(await seen(after)).toEqual(ann);
  });

  test("the workspace an account opens is saved, though a pane drawn inside another left its state in it", async () => {
    const { browser, first } = await signedIn("a");
    await first.switchTo("b");
    // A save leaves such a pane out, so what it is given is not the config the app goes on with.
    const { pluginState } = first.persistence;
    const archive = createAccountWorkspaceStore(pluginState).archive("a")!;
    archive.config.layouts[0]!.paneState = { "embed:x": { v: 1 } };
    pluginState.set("core.sync", "workspace:a", archive);
    await first.switchTo("a");
    for (const id of ["one", "two"]) {
      first.edit(watchlist(id));
      await first.save();
    }
    expect(ids((await browser.open()).config.watchlists)).toEqual(expect.arrayContaining(["theirs", "one", "two"]));
  });

  test("the first entries two tabs save at once, and three tabs' in any order, all stay", async () => {
    const add = (tab: Tab, entry: string) => tab.persistence.pluginState.set("osa", entry, entry);
    const entries = async (browser: Browser) => (await browser.open()).persistence.pluginState.keys("osa").sort();
    const empty = new Browser();
    const [one, two] = [await empty.open(), await empty.open()];
    const first = empty.hold(1);
    add(one, "a");
    add(two, "b");
    first();
    expect(await entries(empty)).toEqual(["a", "b"]);

    const clock = spyOn(Date, "now");
    // The clock stands still, and in the last case is set back an hour after the visits before.
    for (const [order, earlier, back] of [[[1, 2], 0, 0], [[2, 1], 0, 0], [[1, 2], 12, 0], [[1, 2], 12, 3_600_000]] as const) {
      clock.mockReturnValue(1_800_000_000_000);
      const browser = new Browser();
      // A document names only the tabs that saved last.
      for (let visit = 0; visit < earlier; visit += 1) {
        const closed = await browser.open();
        closed.edit(() => ({ theme: `t${visit}` }));
        await closed.save();
        await closed.tickers.saveTicker(createTestTicker("SEED", `Visit ${visit}`));
        add(closed, "seed");
      }
      browser.closeAll();
      clock.mockReturnValue(1_800_000_000_000 - back);
      const tabs = [await browser.open(), await browser.open(), await browser.open()];
      add(tabs[0]!, "seed");
      const releases = [() => {}, browser.hold(1), browser.hold(2)];
      for (const [at, entry] of ["a", "b", "c"].entries()) {
        tabs[at]!.edit(watchlist(entry));
        await tabs[at]!.save();
        await tabs[at]!.tickers.saveTicker(createTestTicker(entry.toUpperCase()));
        add(tabs[at]!, entry);
      }
      for (const at of order) releases[at]!();
      expect({ order, earlier, back, entries: await entries(browser) }).toEqual({ order, earlier, back, entries: ["a", "b", "c", "seed"] });
      const fresh = await browser.open();
      expect({ order, lists: ids(fresh.config.watchlists).slice(1).sort(), symbols: (await symbols(fresh)).slice(0, 3) })
        .toEqual({ order, lists: ["a", "b", "c"], symbols: ["A", "B", "C"] });
    }
  });

  test("a save storage refused is made whole by the next one, beside another tab's", async () => {
    const browser = new Browser();
    const first = await browser.open();
    await first.save();
    const second = await browser.open();
    first.edit(watchlist("first"));
    browser.full = true;
    await first.save();
    browser.full = false;
    second.edit(watchlist("second"));
    await second.save();
    await first.save();
    expect(ids((await browser.open()).config.watchlists)).toEqual(expect.arrayContaining(["first", "second"]));

    browser.full = true;
    await first.tickers.saveTicker(createTestTicker("AAPL"));
    browser.full = false;
    await second.tickers.saveTicker(createTestTicker("MSFT"));
    expect(first.tickers.takeRowsDeletedElsewhere()).toEqual([]);
    await first.tickers.saveTicker(createTestTicker("ORCL"));
    expect((await second.tickers.loadAllTickers()).map(({ metadata }) => metadata.ticker).sort()).toEqual(["AAPL", "MSFT", "ORCL"]);

    browser.values.set(BROWSER_STORAGE_KEYS.config, "{");
    await first.save();
    expect(ids((await browser.open()).config.watchlists)).toEqual(expect.arrayContaining(["first", "second"]));
  });

  test("ticker rows keep each tab's listings, lists and lots, and a deleted one stays deleted", async () => {
    const browser = new Browser();
    const first = (await browser.open()).tickers;
    const second = (await browser.open()).tickers;
    await second.createTicker(createTestTicker("MSFT", "Microsoft", { watchlists: ["b"], positions: [lot("p2", 2)] }).metadata);
    await first.createTicker(createTestTicker("AAPL").metadata);
    // Added in the first tab before it has read the second's row.
    const added = createTestTicker("MSFT", "Microsoft", { watchlists: ["a"], positions: [lot("p1", 1)] });
    await first.createTicker(added.metadata);
    const stored = async () => (await (await browser.open()).tickers.loadTicker("MSFT"))?.metadata;
    expect((await stored())?.watchlists.sort()).toEqual(["a", "b"]);
    expect((await stored())?.positions.map(({ portfolio: id, shares }) => `${id} ${shares}`).sort()).toEqual(["p1 1", "p2 2"]);

    // Each edits its own portfolio's lots from a copy the other has changed since.
    const [mine, theirs] = [(await first.loadTicker("MSFT"))!, (await second.loadTicker("MSFT"))!];
    const withLot = ({ metadata }: typeof mine, next: TickerPosition) => ({
      metadata: { ...metadata, positions: metadata.positions.map((entry) => (entry.portfolio === next.portfolio ? next : entry)) },
    });
    await first.saveTicker(withLot(mine, lot("p1", 10)));
    await second.saveTicker(withLot(theirs, lot("p2", 20)));
    expect((await stored())?.positions.map(({ portfolio: id, shares }) => `${id} ${shares}`).sort()).toEqual(["p1 10", "p2 20"]);

    const revision = first.changesElsewhere();
    await second.deleteTicker("MSFT");
    expect(first.changesElsewhere()).not.toBe(revision);
    await first.saveTicker({ metadata: { ...mine.metadata, name: "Renamed" } });
    expect(await stored()).toBeUndefined();
    expect(first.takeRowsDeletedElsewhere()).toEqual(["MSFT"]);
    await first.saveTicker(added);
    expect((await stored())?.watchlists).toEqual(["a"]);
  });

  test("plugin state keeps what each tab saved, down to entries added to one list", async () => {
    const browser = new Browser();
    const [first, second] = [(await browser.open()).persistence.pluginState, (await browser.open()).persistence.pluginState];
    const add = (state: typeof first, entry: string) => state.set("osa", "saved", [...state.get<string[]>("osa", "saved")?.value ?? [], entry]);
    second.set("notes", "draft", "b");
    add(second, "b");
    first.set("alerts", "log", "a");
    add(first, "a");
    second.delete("notes", "draft");
    first.set("alerts", "log", "a2");
    const { pluginState } = (await browser.open()).persistence;
    expect(pluginState.get("osa", "saved")?.value).toEqual(["b", "a"]);
    expect(pluginState.get("alerts", "log")?.value).toBe("a2");
    expect(pluginState.get("notes", "draft")).toBeNull();
  });
});
