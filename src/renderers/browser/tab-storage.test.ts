import { describe, expect, test } from "bun:test";
import { appReducer, createInitialState, type AppAction, type AppState } from "../../core/state/app/state";
import { JsonPersistence } from "../../data/json-persistence";
import { BROWSER_STORAGE_KEYS, type StorageLike } from "../../data/json-storage";
import { JsonTickerRepository } from "../../data/json-ticker-repository";
import { createTestTicker } from "../../test-support/ticker";
import { createPaneInstance, type AppConfig, type LayoutConfig } from "../../types/config";
import type { TickerPosition } from "../../types/ticker";
import { createBrowserConfigStore, BROWSER_DATA_DIR } from "./config-host";
import { TabStorage } from "./tab-storage";

/** One browser profile: every tab's local storage, and the `storage` events each write sends the other tabs. */
class Browser {
  readonly values = new Map<string, string>();
  writes = 0;
  full = false;
  private readonly tabs: Array<{ events: EventTarget; busy: { seen: Map<string, string>; events: Event[] } | null }> = [];

  storage(): { storage: StorageLike; events: EventTarget } {
    const tab: (typeof this.tabs)[number] = { events: new EventTarget(), busy: null };
    this.tabs.push(tab);
    const write = (key: string, newValue: string | null) => {
      const oldValue = this.values.get(key) ?? null;
      if (oldValue === newValue) return;
      for (const values of [this.values, tab.busy?.seen]) {
        if (newValue === null) values?.delete(key);
        else values?.set(key, newValue);
      }
      this.writes += 1;
      for (const other of this.tabs) {
        const event = Object.assign(new Event("storage"), { key, oldValue, newValue });
        if (other !== tab) other.busy ? other.busy.events.push(event) : other.events.dispatchEvent(event);
      }
    };
    return {
      events: tab.events,
      storage: {
        getItem: (key) => (tab.busy?.seen ?? this.values).get(key) ?? null,
        setItem: (key, value) => {
          if (this.full) throw new DOMException("full", "QuotaExceededError");
          write(key, value);
        },
        removeItem: (key) => write(key, null),
      },
    };
  }

  /** Runs `task` in a tab too busy to hear of the others' writes: they reach it, and it hears of them, once it is done. */
  async busy(index: number, task: () => Promise<void>) {
    const tab = this.tabs[index]!;
    const { events } = tab.busy = { seen: new Map(this.values), events: [] as Event[] };
    await task();
    tab.busy = null;
    for (const event of events) tab.events.dispatchEvent(event);
  }

  async open(search = "") {
    const tab = new Tab(this, search);
    await tab.load();
    return tab;
  }
}

/** The app in one tab: its state, saved when a test says so, and the other tabs' changes as the app takes them in. */
class Tab {
  state!: AppState;
  reloads = 0;
  readonly storage: TabStorage;
  readonly tickers: JsonTickerRepository;
  readonly persistence: JsonPersistence;
  private readonly store;

  constructor(browser: Browser, search: string) {
    const { storage, events } = browser.storage();
    this.storage = new TabStorage(storage, events as unknown as Window, () => { this.reloads += 1; });
    this.store = createBrowserConfigStore(this.storage, search);
    this.tickers = new JsonTickerRepository(this.storage);
    this.persistence = new JsonPersistence(this.storage);
    this.storage.onChange(BROWSER_STORAGE_KEYS.pluginState, () => this.persistence.pluginStateChanged());
  }

  async load() {
    this.state = createInitialState(await this.store.loadConfig(BROWSER_DATA_DIR));
    this.store.watchExternalChanges!(BROWSER_DATA_DIR, (change) => {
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
    second.edit(watchlist("second"));
    await browser.busy(1, async () => {
      for (const id of ["first", "again"]) {
        first.edit(watchlist(id));
        await first.save();
      }
      await first.tickers.saveTicker(createTestTicker("MSFT"));
      first.persistence.pluginState.set("osa", "saved", 2);
      await second.save();
      await second.tickers.saveTicker(createTestTicker("ORCL"));
      second.persistence.pluginState.set("alerts", "log", 1);
    });
    for (const tab of [first, second, await browser.open()]) {
      expect(ids(tab.config.watchlists)).toEqual(expect.arrayContaining(["first", "again", "second"]));
      expect((await tab.tickers.loadAllTickers()).map(({ metadata }) => metadata.ticker).sort()).toEqual(["AAPL", "MSFT", "ORCL"]);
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
