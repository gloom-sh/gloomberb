/**
 * Seeded manual-lot sync diagnostic.
 * Run with: bun --no-env-file scripts/manual-lot-sync-history.ts [seed | first..last] [part of a history's name]
 * Expected data-integrity findings exit 1. Fixture or runtime errors throw.
 */
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appReducer, createInitialState } from "../src/core/state/app/state";
import { AppPersistence } from "../src/data/app-persistence";
import { normalizeConfigForSave, normalizeLoadedConfig } from "../src/data/config/store/normalize";
import { setConfigStoreHost } from "../src/data/config/store";
import * as nodeConfig from "../src/data/config/store/node";
import { runTickerWrite } from "../src/data/ticker-writes";
import { TickerRepository } from "../src/data/ticker-repository";
import { mergeSuffixedListings } from "../src/portfolio/suffixed-listings";
import { flushPendingPersistence } from "../src/state/persist-scheduler";
import { createAccountWorkspaceStore, createSyncBaselineStore } from "../src/sync/baseline";
import { CloudSyncController } from "../src/sync/controller";
import { createCoreSyncContributors } from "../src/sync/core-contributors";
import type { ManualLotConflictChoice } from "../src/sync/manual-lot-conflicts";
import { clearSyncedProfileAnalytics } from "../src/sync/profile-analytics";
import { SyncHistoryUnavailableError, SyncRevisionConflictError, type SyncSnapshot, type SyncTransport } from "../src/sync/types";
import { createTestTicker } from "../src/test-support/ticker";
import { createDefaultConfig, type AppConfig } from "../src/types/config";
import type { Portfolio, TickerMetadata, TickerPosition, TickerRecord } from "../src/types/ticker";

const COL = "core.collections";
const CFG = "core.config";
const SYMBOL = "LOT";
const PROFILE = "synthetic-flex";
const BROKER_BOOK = `broker:${PROFILE}:demo`;
const DEFAULT_SEEDS = 16;

type Terms = Omit<TickerPosition, "broker">;
type Trade = Terms & { symbol: string; listing?: Partial<Pick<TickerMetadata, "exchange" | "currency" | "assetCategory" | "isin">> };
// The keys are acquisition identities known to the history author. Never encode them in sync.
type Ledger = Readonly<Record<string, Trade>>;
type WireLot = Omit<TickerPosition, "broker"> & {
  broker?: string;
  avg_cost?: number;
  date_acquired?: string;
};
type WireRow = { ticker: string; positions?: WireLot[]; mergedLots?: Record<string, string[]> };
type Collections = { tickers?: WireRow[]; portfolios?: Portfolio[] };

function stored<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function trade(shares: number, overrides: Partial<Trade> = {}): Trade {
  return {
    symbol: SYMBOL, portfolio: "main", shares, avgCost: 19, currency: "USD",
    dateAcquired: "2026-03-04", ...overrides,
  };
}

function rows(book: Ledger): TickerRecord[] {
  const holdings = new Map<string, { positions: TickerPosition[]; listing?: Trade["listing"] }>();
  for (const { symbol, listing, ...terms } of Object.values(book)) {
    const entry = holdings.get(symbol) ?? { positions: [], listing };
    entry.positions.push({ ...terms, broker: "manual" });
    if (listing && !entry.listing) entry.listing = listing;
    holdings.set(symbol, entry);
  }
  return [...holdings].map(([symbol, { positions, listing }]) => createTestTicker(symbol, symbol, {
    ...listing,
    positions,
    portfolios: [...new Set(positions.map((lot) => lot.portfolio))],
  }));
}

function ledgerBag(book: Ledger): string[] {
  return Object.values(book).map(({ symbol, listing: _listing, ...lot }) => lotKey(symbol, lot)).sort();
}

// A sorted bag of terms preserves repeated acquisitions and ignores row order.
// Only decode the legacy encodings that the fixtures write.
function lotKey(symbol: string, lot: WireLot): string {
  return JSON.stringify([
    symbol, lot.portfolio, lot.shares, lot.avgCost ?? lot.avg_cost ?? null, lot.currency ?? null,
    lot.dateAcquired ?? lot.date_acquired ?? null, lot.side ?? null, lot.multiplier ?? null,
    lot.priceBasis ?? null, lot.costFxRate ?? null, lot.costFxCurrency ?? null,
    lot.costFxSource ?? null, lot.costFxDate ?? null,
  ]);
}

function holdingsBag(input: WireRow[], filterPortfolio?: (portfolioId: string) => boolean): string[] {
  return input.flatMap((row) => (row.positions ?? [])
    .filter((lot) => (lot.broker ?? "manual") === "manual" && (!filterPortfolio || filterPortfolio(lot.portfolio)))
    .map((lot) => lotKey(row.ticker, lot))).sort();
}

function show(bag: string[]): string {
  return `[${bag.join(",")}]`;
}

function cloudRows(snapshot: SyncSnapshot): WireRow[] {
  return (snapshot.contributors[COL]?.payload as Collections | undefined)?.tickers ?? [];
}

class Cloud {
  private snapshot: SyncSnapshot | null = null;
  private revision = 0;
  rejected = 0;

  get current(): SyncSnapshot {
    assert(this.snapshot, "fixture should already have an accepted cloud snapshot");
    return stored(this.snapshot);
  }

  get version(): number {
    return this.revision;
  }

  // Compatibility fixtures model an old writer's actual JSON, including omitted fields.
  legacyWrite(update: (snapshot: SyncSnapshot) => void): void {
    const snapshot = this.current;
    update(snapshot);
    this.snapshot = snapshot;
    this.revision++;
  }

  transport(device: Device): SyncTransport {
    return {
      id: "synthetic-cloud",
      isAvailable: () => device.online,
      pullSnapshot: async () => {
        if (device.failNextPull) {
          device.failNextPull = false;
          throw new Error("offline");
        }
        return { snapshot: stored(this.snapshot), revision: this.snapshot ? this.revision : null, updatedAt: null };
      },
      pushSnapshot: async (snapshot, options) => {
        const hook = device.beforePush;
        device.beforePush = undefined;
        await hook?.();
        if (options?.baseRevision !== this.revision) {
          this.rejected++;
          device.onRejected?.();
          throw new SyncRevisionConflictError();
        }
        device.boundary?.("push", "before");
        this.snapshot = stored(snapshot);
        this.revision++;
        device.boundary?.("push", "after");
        return { revision: this.revision, updatedAt: snapshot.createdAt };
      },
    };
  }
}

interface DeviceOptions {
  accountId?: () => string | null | undefined;
  sessionIdentity?: () => object | null;
  useWorkspaceStore?: boolean;
  cloudForAccount?: () => Cloud;
}

class Device {
  private persistence: AppPersistence;
  private repository: TickerRepository;
  state = createInitialState(createDefaultConfig(":memory:"));
  controller = new CloudSyncController();
  online = true;
  failNextPull = false;
  afterSave?: (row: TickerRecord) => Promise<void>;
  beforePush?: () => Promise<void>;
  onRejected?: () => void;
  boundary?: (point: string, phase: "before" | "after") => void;

  constructor(
    readonly name: string,
    private readonly dbPath: string,
    private readonly cloud: Cloud,
    private readonly options: DeviceOptions = {},
  ) {
    this.persistence = new AppPersistence(dbPath);
    this.repository = new TickerRepository(this.persistence.tickers);
    this.connect();
  }

  private connect(): void {
    const repository = this.repository;
    const save = repository.saveTicker.bind(repository);
    repository.saveTicker = async (row) => {
      const point = `save ${row.metadata.ticker}`;
      try {
        this.boundary?.(point, "before");
      } catch (error) {
        return runTickerWrite(repository, row.metadata.ticker, () => { throw error; });
      }
      await save(row);
      this.boundary?.(point, "after");
      const hook = this.afterSave;
      this.afterSave = undefined;
      await hook?.(row);
    };
    const remove = repository.deleteTicker.bind(repository);
    repository.deleteTicker = async (symbol) => {
      try {
        this.boundary?.("cleanup", "before");
      } catch (error) {
        return runTickerWrite(repository, symbol, () => { throw error; });
      }
      await remove(symbol);
      this.boundary?.("cleanup", "after");
    };
    const storage = createSyncBaselineStore(this.persistence.pluginState);
    const transports = new WeakMap<Cloud, SyncTransport>();
    const transportFor = (target: Cloud) => {
      let existing = transports.get(target);
      if (!existing) {
        existing = target.transport(this);
        transports.set(target, existing);
      }
      return existing;
    };
    const contributors = createCoreSyncContributors().map((contributor) => ({ pluginId: "core", contributor }));
    this.controller.setRuntime({
      getState: () => this.state,
      dispatch: (action) => { this.state = appReducer(this.state, action); },
      tickerRepository: repository,
      getContributors: () => contributors,
      getTransport: () => {
        const activeCloud = this.options.cloudForAccount ? this.options.cloudForAccount() : this.cloud;
        return { pluginId: "fixture", transport: transportFor(activeCloud) };
      },
      baselineStore: {
        ...storage,
        adoptionProgress: {
          load: storage.adoptionProgress!.load,
          save: async (batch, count) => {
            this.boundary?.(`ack ${count}`, "before");
            await storage.adoptionProgress!.save(batch, count);
            this.boundary?.(`ack ${count}`, "after");
          },
        },
        saveMemos: (memos) => {
          const memo = memos[COL] as Record<string, unknown> | undefined;
          const point = memo?.pendingAdoption ? "pending memo" : JSON.stringify(memo ?? null).includes('"sent"') ? "sent memo"
            : memo?.adoption ? "applied memo" : "clear memo";
          this.boundary?.(point, "before");
          storage.saveMemos!(memos);
          this.boundary?.(point, "after");
        },
        save: (payloads) => {
          this.boundary?.("baseline", "before");
          storage.save(payloads);
          this.boundary?.("baseline", "after");
        },
        saveWithMemos: (payloads, memos) => {
          this.boundary?.("baseline", "before");
          storage.saveWithMemos!(payloads, memos);
          this.boundary?.("baseline", "after");
        },
      },
      ...(this.options.useWorkspaceStore ? { workspaceStore: createAccountWorkspaceStore(this.persistence.pluginState) } : {}),
      ...(this.options.accountId ? { getAccountId: this.options.accountId } : {}),
      ...(this.options.sessionIdentity ? { getSessionIdentity: this.options.sessionIdentity } : {}),
    });
  }

  async write(book: Ledger, imported?: TickerPosition | TickerPosition[]): Promise<void> {
    const next = new Map(rows(book).map((row) => [row.metadata.ticker, row]));
    const extras = imported ? (Array.isArray(imported) ? imported : [imported]) : [];
    for (const item of extras) {
      const symbol = SYMBOL;
      const row = next.get(symbol) ?? createTestTicker(symbol);
      row.metadata.positions.push(item);
      if (!row.metadata.portfolios.includes(item.portfolio)) row.metadata.portfolios.push(item.portfolio);
      next.set(symbol, row);
    }
    for (const symbol of this.state.tickers.keys()) {
      if (!next.has(symbol)) await this.repository.deleteTicker(symbol);
    }
    for (const row of next.values()) await this.repository.saveTicker(row);
    this.state = appReducer(this.state, { type: "SET_TICKERS", tickers: next });
  }

  async writeRows(records: readonly TickerRecord[]): Promise<void> {
    const next = new Map(records.map((row) => [row.metadata.ticker, stored(row)]));
    for (const symbol of this.state.tickers.keys()) {
      if (!next.has(symbol)) await this.repository.deleteTicker(symbol);
    }
    for (const row of next.values()) await this.repository.saveTicker(row);
    this.state = appReducer(this.state, { type: "SET_TICKERS", tickers: next });
  }

  configure(update: (config: AppConfig) => AppConfig): void {
    this.state = appReducer(this.state, { type: "SET_CONFIG", config: update(this.state.config) });
  }

  sync(): Promise<void> {
    return this.controller.requestSync({ reason: "fixture" });
  }

  // Publish and request persistence in the same turn, even inside synchronous memo writes.
  saveRow(row: TickerRecord): Promise<void> {
    const next = new Map(this.state.tickers);
    next.set(row.metadata.ticker, row);
    this.state = appReducer(this.state, { type: "SET_TICKERS", tickers: next });
    return this.repository.saveTicker(row);
  }

  /** The stored row as text, or with `text` in its place. */
  storedRow(symbol: string, text?: string): string | undefined {
    const db = new Database(this.dbPath);
    try {
      if (text !== undefined) db.query("UPDATE tickers SET metadata = ? WHERE symbol = ?").run(text, symbol);
      return db.query<{ metadata: string }, [string]>("SELECT metadata FROM tickers WHERE symbol = ?").get(symbol)?.metadata;
    } finally {
      db.close();
    }
  }

  async removeRow(symbol: string): Promise<void> {
    const next = new Map(this.state.tickers);
    next.delete(symbol);
    this.state = appReducer(this.state, { type: "SET_TICKERS", tickers: next });
    await this.repository.deleteTicker(symbol);
  }

  /** The app opened with nothing in it: reading its rows failed. */
  dropView(): void {
    this.state = appReducer(this.state, { type: "SET_TICKERS", tickers: new Map() });
  }

  buy({ symbol, listing: _listing, ...terms }: Trade): Promise<void> {
    const row = stored(this.state.tickers.get(symbol)!);
    row.metadata.positions.push({ ...terms, broker: "manual" });
    return this.saveRow(row);
  }

  async restart(saved = this.state.config): Promise<void> {
    const config = stored({ ...normalizeConfigForSave(saved) });
    this.close();
    this.persistence = new AppPersistence(this.dbPath);
    this.repository = new TickerRepository(this.persistence.tickers);
    this.state = createInitialState(normalizeLoadedConfig(config, ":memory:").config);
    this.state = { ...this.state, tickers: new Map((await this.repository.loadAllTickers())
      .map((row) => [row.metadata.ticker, row])) };
    this.controller = new CloudSyncController();
    this.connect();
  }

  bag(filterPortfolio?: (portfolioId: string) => boolean): string[] {
    return holdingsBag([...this.state.tickers.values()].map((row) => row.metadata), filterPortfolio);
  }

  async disk(filterPortfolio?: (portfolioId: string) => boolean): Promise<string[]> {
    const reader = new TickerRepository(this.persistence.tickers);
    return holdingsBag((await reader.loadAllTickers()).map((row) => row.metadata), filterPortfolio);
  }

  acceptedBook(): Collections | undefined {
    return createSyncBaselineStore(this.persistence.pluginState).load()?.[COL] as Collections | undefined;
  }

  close(): void {
    this.controller.clearRuntime();
    this.persistence.close();
  }
}

class History {
  readonly cloud = new Cloud();
  readonly a: Device;
  readonly b: Device;
  readonly shared: Ledger;
  readonly added: Trade;
  readonly peer: Trade;
  resolvedReviews = 0;

  constructor(readonly dir: string, readonly seed: number) {
    // Reproducible terms and device assignment independent of the schedule.
    const n = Math.imul(seed, 0x9e3779b1) >>> 0;
    this.shared = { initial: trade(20 + (n & 31)) };
    this.added = trade(1 + ((n >>> 6) & 7));
    this.peer = trade(61 + ((n >>> 12) & 15));
    const reverse = !!(n & 32);
    this.a = new Device(reverse ? "right" : "left", join(dir, reverse ? "right.db" : "left.db"), this.cloud);
    this.b = new Device(reverse ? "left" : "right", join(dir, reverse ? "left.db" : "right.db"), this.cloud);
  }

  async agree(book: Ledger, imported?: TickerPosition): Promise<void> {
    await this.a.write(book, imported);
    await this.a.sync();
    await this.b.sync();
    assert.deepEqual(this.a.bag(), ledgerBag(book), "first device fixture setup");
    assert.deepEqual(this.b.bag(), ledgerBag(book), "second device fixture setup");
    assert.deepEqual(holdingsBag(cloudRows(this.cloud.current)), ledgerBag(book), "cloud fixture setup");
    for (const device of [this.a, this.b]) {
      const accepted = device.acceptedBook()?.tickers;
      assert(Array.isArray(accepted), "fixture needs a confirmed collections baseline on both devices");
      assert.deepEqual(holdingsBag(accepted), ledgerBag(book));
    }
  }

  // Apply the peer's change and verify two more polls reach a fixed point.
  async settle(book: Ledger, filterPortfolio?: (portfolioId: string) => boolean): Promise<string[]> {
    await this.a.sync();
    await this.b.sync();
    const revision = this.cloud.version;
    await this.a.sync();
    await this.b.sync();
    const expected = ledgerBag(book);
    const errors: string[] = [];
    const mismatches = new Map<string, string[]>();
    for (const [site, actual] of [
      ["A view", this.a.bag(filterPortfolio)], ["A disk", await this.a.disk(filterPortfolio)],
      ["B view", this.b.bag(filterPortfolio)], ["B disk", await this.b.disk(filterPortfolio)],
      ["cloud", holdingsBag(cloudRows(this.cloud.current), filterPortfolio)],
    ] as const) {
      if (show(actual) !== show(expected)) {
        const key = show(actual);
        const sites = mismatches.get(key) ?? [];
        sites.push(site);
        mismatches.set(key, sites);
      }
    }
    for (const [actual, sites] of mismatches) {
      errors.push(`${sites.join(", ")} expected ${show(expected)} got ${actual}`);
    }
    if (revision !== this.cloud.version) errors.push("an unchanged replay sent another revision");
    for (const [site, device] of [["A", this.a], ["B", this.b]] as const) {
      const status = device.controller.getStatus();
      if (status.phase !== "synced") errors.push(`${site} status ${status.phase} ${status.error ?? ""}`);
      if (device.controller.getManualLotConflict() !== null) errors.push(`${site} still has unresolved conflict`);
    }
    return errors;
  }

  close(): void {
    this.a.close();
    this.b.close();
  }
}

function brokerConfig(config: AppConfig, stamp: number): AppConfig {
  return {
    ...config,
    portfolios: [...config.portfolios, {
      id: BROKER_BOOK, name: "Synthetic holdings", currency: "USD", brokerId: "ibkr",
      brokerInstanceId: PROFILE, brokerAccountId: "demo", lastSyncedAt: stamp,
    }],
    brokerInstances: [{ id: PROFILE, label: "Synthetic Flex", brokerType: "ibkr", config: {} }],
  };
}

interface ReviewBranch {
  choice: ManualLotConflictChoice;
  expected: Ledger;
  verify?: (h: History) => Promise<string[]>;
}

/**
 * Runs a scenario factory once per explicit review choice (keep-local, use-cloud, and optional keep-both),
 * verifying that:
 * 1. Sync initially pauses with both exact inputs, disk, config, and cloud untouched;
 * 2. Dismissing and re-polling preserves dismissed state and inputs, then reopening restores review;
 * 3. Applying the choice converges both devices, disk, and cloud, and stays idempotent across two extra polls.
 */
async function exerciseReviewBranches(
  parent: History,
  setupConflict: (h: History) => Promise<{ here: Ledger; there: Ledger; before: { revision: number; config: AppConfig } }>,
  branches: readonly ReviewBranch[],
): Promise<string[]> {
  const errors: string[] = [];
  for (const branch of branches) {
    console.log(`seed=${parent.seed} history=${activeHistory} choice=${branch.choice}`);
    const subDir = mkdtempSync(join(parent.dir, `branch-${branch.choice}-`));
    const h = new History(subDir, parent.seed);
    try {
      const { here, there, before } = await setupConflict(h);
      const conflict = h.a.controller.getManualLotConflict();
      const view = show(h.a.bag());
      const disk = show(await h.a.disk());
      const cloud = show(holdingsBag(cloudRows(h.cloud.current)));
      if (!conflict) {
        errors.push(`[${branch.choice}] expected review conflict, got status=${h.a.controller.getStatus().phase}`);
        continue;
      }
      if (h.a.controller.getStatus().phase !== "conflict") {
        errors.push(`[${branch.choice}] expected status phase conflict, got ${h.a.controller.getStatus().phase}`);
        continue;
      }
      if (view !== show(ledgerBag(here)) || disk !== view || h.cloud.version !== before.revision
        || cloud !== show(ledgerBag(there))
        || JSON.stringify(h.a.state.config.brokerInstances) !== JSON.stringify(before.config.brokerInstances)
        || JSON.stringify(h.a.state.config.portfolios) !== JSON.stringify(before.config.portfolios)) {
        errors.push(`[${branch.choice}] review visible but input holdings, profile scope or cloud was mutated`);
        continue;
      }
      // Exercise dismissal -> poll -> reopen without mutating anything.
      h.a.controller.dismissManualLotConflict(conflict.id);
      if (h.a.controller.getManualLotConflict()?.dismissed !== true) {
        errors.push(`[${branch.choice}] dismiss did not mark conflict dismissed`);
        continue;
      }
      await h.a.sync();
      if (h.a.controller.getManualLotConflict()?.id !== conflict.id
        || h.a.controller.getManualLotConflict()?.dismissed !== true
        || h.cloud.version !== before.revision) {
        errors.push(`[${branch.choice}] poll while dismissed altered conflict or cloud`);
        continue;
      }
      h.a.controller.reopenManualLotConflict();
      if (h.a.controller.getManualLotConflict()?.dismissed !== false) {
        errors.push(`[${branch.choice}] reopen did not clear dismissed flag`);
        continue;
      }
      if (!conflict.scopes.every((scope) => scope.choices.includes(branch.choice))) {
        errors.push(`[${branch.choice}] choice not offered in conflict scopes`);
        continue;
      }
      const result = await h.a.controller.resolveManualLotConflict(conflict.id, branch.choice);
      if (!result.ok) {
        errors.push(`[${branch.choice}] resolution failed: ${result.reason}`);
        continue;
      }
      const settleErrors = await h.settle(branch.expected);
      for (const err of settleErrors) errors.push(`[${branch.choice}] ${err}`);
      if (branch.verify) {
        for (const err of await branch.verify(h)) errors.push(`[${branch.choice}] ${err}`);
      }
      parent.resolvedReviews += 1;
    } finally {
      h.close();
      await flushPendingPersistence();
      rmSync(subDir, { recursive: true, force: true });
    }
  }
  return errors;
}

const histories: Record<string, (history: History, seed: number) => Promise<string[]>> = {
  // --- Original 19 baseline categories (identical names for main vs candidate comparison) ---
  async "one-sided edit and sale"(h) {
    const book = { ...h.shared, duplicate1: h.added, duplicate2: h.added };
    await h.agree(book);
    const next = { initial: h.peer, duplicate2: h.added };
    await h.b.write(next);
    await h.b.sync();
    return h.settle(next);
  },
  async "one-sided edit with locally reordered lots"(h) {
    const book = { initial: h.shared.initial!, purchase: h.added };
    await h.agree(book);
    await h.a.write({ purchase: h.added, initial: book.initial });
    const next = { ...book, initial: h.peer };
    await h.b.write(next);
    await h.b.sync();
    return h.settle(next);
  },
  async "independent listings"(h, seed) {
    await h.agree(h.shared);
    const side = { ...h.peer, symbol: "OTHER" };
    await h.a.write(seed % 2 ? { ...h.shared, side } : { side, ...h.shared });
    await h.b.write({ ...h.shared, primary: h.added });
    await h.b.sync();
    return h.settle({ ...h.shared, side, primary: h.added });
  },
  async "concurrent purchases after known empty"(h) {
    const here = { a: h.added };
    const there = { b: h.added };
    return exerciseReviewBranches(h, async (sub) => {
      await sub.agree({});
      await sub.a.write(here);
      await sub.b.write(there);
      await sub.b.sync();
      const before = { revision: sub.cloud.version, config: stored(sub.a.state.config) };
      await sub.a.sync();
      return { here, there, before };
    }, [
      { choice: "keep-local", expected: here },
      { choice: "use-cloud", expected: there },
      { choice: "keep-both", expected: { ...here, ...there } },
    ]);
  },
  async "concurrent purchases with shared holding"(h) {
    const here = { ...h.shared, a: h.added };
    const there = { ...h.shared, b: h.peer };
    return exerciseReviewBranches(h, async (sub) => {
      await sub.agree(sub.shared);
      await sub.a.write(here);
      await sub.b.write(there);
      await sub.b.sync();
      const before = { revision: sub.cloud.version, config: stored(sub.a.state.config) };
      await sub.a.sync();
      return { here, there, before };
    }, [
      { choice: "keep-local", expected: here },
      { choice: "use-cloud", expected: there },
      { choice: "keep-both", expected: { ...h.shared, a: h.added, b: h.peer } },
    ]);
  },
  async "unknown history, identical legacy copies"(h) {
    await h.a.write({ copy: h.added });
    await h.b.write({ copy: h.added });
    await h.b.sync();
    return h.settle({ copy: h.added });
  },
  async "unknown history, complete empty snapshot"(h) {
    await h.a.write(h.shared);
    await h.b.sync();
    assert.deepEqual(cloudRows(h.cloud.current), []);
    assert.equal(h.a.acceptedBook(), undefined);
    return h.settle(h.shared);
  },
  async "unknown history, competing edits in stamped portfolio"(h) {
    const here = { edit: { ...h.added, portfolio: BROKER_BOOK } };
    const there = { edit: { ...h.peer, portfolio: BROKER_BOOK } };
    return exerciseReviewBranches(h, async (sub) => {
      sub.a.configure((config) => brokerConfig(config, 100));
      sub.b.configure((config) => brokerConfig(config, 200));
      await sub.a.write(here);
      await sub.b.write(there);
      await sub.b.sync();
      const before = { revision: sub.cloud.version, config: stored(sub.a.state.config) };
      await sub.a.sync();
      return { here, there, before };
    }, [
      { choice: "keep-local", expected: here },
      { choice: "use-cloud", expected: there },
      { choice: "keep-both", expected: { a: here.edit, b: there.edit } },
    ]);
  },
  "stamped first pull with explicit broker": (h, seed) => stampedCopy(h, seed, false),
  "legacy first pull with omitted broker": (h, seed) => stampedCopy(h, seed, true),
  async "missing collections data"(h, seed) {
    await h.agree(h.shared);
    h.cloud.legacyWrite((snapshot) => {
      if (seed % 2) delete snapshot.contributors[COL];
      else delete (snapshot.contributors[COL]!.payload as Collections).tickers;
    });
    await h.a.sync();
    const expected = show(ledgerBag(h.shared));
    const view = show(h.a.bag());
    const disk = show(await h.a.disk());
    if (view !== expected || disk !== expected) return [`partial payload: A view ${view}, disk ${disk}, expected ${expected}`];
    const next = { ...h.shared, side: { ...h.added, symbol: "OTHER" } };
    await h.b.write(next);
    await h.b.sync();
    return h.settle(next);
  },
  async "explicit empty positions on retained row"(h) {
    await h.agree(h.shared);
    h.cloud.legacyWrite((snapshot) => {
      cloudRows(snapshot)[0]!.positions = [];
    });
    await h.a.sync();
    return h.settle({});
  },
  async "complete snapshot omits sold row"(h) {
    await h.agree(h.shared);
    await h.b.write({});
    await h.b.sync();
    assert.equal(cloudRows(h.cloud.current).length, 0);
    return h.settle({});
  },
  async "purchase against complete snapshot deletion"(h) {
    const here = { ...h.shared, purchase: h.added };
    return exerciseReviewBranches(h, async (sub) => {
      await sub.agree(sub.shared);
      await sub.a.write(here);
      await sub.b.write({});
      await sub.b.sync();
      const before = { revision: sub.cloud.version, config: stored(sub.a.state.config) };
      await sub.a.sync();
      return { here, there: {}, before };
    }, [
      { choice: "keep-local", expected: here },
      { choice: "use-cloud", expected: {} },
      { choice: "keep-both", expected: { purchase: h.added } },
    ]);
  },
  "profile removal, linked receiver": (h) => removedProfile(h, false),
  "profile removal, sanitized receiver": (h) => removedProfile(h, true),
  "rejected push without local edit": (h) => rejectedPush(h, "none"),
  "late edit during pulled-row save": (h) => rejectedPush(h, "save"),
  "late edit on rejected push and restart": (h) => rejectedPush(h, "restart"),

  // --- Extended acceptance categories ---
  async "stale choice rejected after local edit and newer cloud revision"(h) {
    const errors: string[] = [];
    // Branch 1: local edit invalidates pending choice.
    {
      const subDir = mkdtempSync(join(h.dir, "stale-local-"));
      const sub = new History(subDir, h.seed);
      try {
        await sub.agree(sub.shared);
        const here = { initial: sub.added };
        const there = { initial: sub.peer };
        await sub.a.write(here);
        await sub.b.write(there);
        await sub.b.sync();
        await sub.a.sync();
        const conflict = sub.a.controller.getManualLotConflict();
        if (!conflict) {
          errors.push("stale-local: expected initial conflict");
        } else {
          const editedHere = { initial: { ...sub.added, shares: sub.added.shares + 5 } };
          await sub.a.write(editedHere);
          const stale = await sub.a.controller.resolveManualLotConflict(conflict.id, "use-cloud");
          if (stale.ok || stale.reason !== "stale") {
            errors.push(`stale-local: expected stale rejection, got ${JSON.stringify(stale)}`);
          } else if (show(sub.a.bag()) !== show(ledgerBag(editedHere))) {
            errors.push(`stale-local: stale choice mutated local holdings to ${show(sub.a.bag())}`);
          } else if (!stale.conflict || stale.conflict.id === conflict.id) {
            errors.push("stale-local: expected refreshed conflict with new id");
          } else {
            const ok = await sub.a.controller.resolveManualLotConflict(stale.conflict.id, "keep-local");
            if (!ok.ok) errors.push(`stale-local: refreshed choice failed: ${ok.reason}`);
            else errors.push(...(await sub.settle(editedHere)).map((e) => `stale-local: ${e}`));
          }
        }
      } finally {
        sub.close();
        await flushPendingPersistence();
        rmSync(subDir, { recursive: true, force: true });
      }
    }
    // Branch 2: newer remote revision invalidates pending choice.
    {
      const subDir = mkdtempSync(join(h.dir, "stale-remote-"));
      const sub = new History(subDir, h.seed);
      try {
        await sub.agree(sub.shared);
        const here = { initial: sub.added };
        const there1 = { initial: sub.peer };
        const there2 = { initial: { ...sub.peer, shares: sub.peer.shares + 11 } };
        await sub.a.write(here);
        await sub.b.write(there1);
        await sub.b.sync();
        await sub.a.sync();
        const conflict = sub.a.controller.getManualLotConflict();
        if (!conflict) {
          errors.push("stale-remote: expected initial conflict");
        } else {
          await sub.b.write(there2);
          await sub.b.sync();
          const revBefore = sub.cloud.version;
          const stale = await sub.a.controller.resolveManualLotConflict(conflict.id, "keep-local");
          if (stale.ok || stale.reason !== "stale") {
            errors.push(`stale-remote: expected stale rejection, got ${JSON.stringify(stale)}`);
          } else if (sub.cloud.version !== revBefore || show(holdingsBag(cloudRows(sub.cloud.current))) !== show(ledgerBag(there2))) {
            errors.push("stale-remote: stale choice overwrote newer cloud revision");
          } else if (!stale.conflict || stale.conflict.id === conflict.id || stale.conflict.remoteRevision !== revBefore) {
            errors.push("stale-remote: expected refreshed conflict pinned to newer revision");
          } else {
            const ok = await sub.a.controller.resolveManualLotConflict(stale.conflict.id, "use-cloud");
            if (!ok.ok) errors.push(`stale-remote: refreshed choice failed: ${ok.reason}`);
            else errors.push(...(await sub.settle(there2)).map((e) => `stale-remote: ${e}`));
          }
        }
      } finally {
        sub.close();
        await flushPendingPersistence();
        rmSync(subDir, { recursive: true, force: true });
      }
    }
    return errors;
  },

  async "unaffected lots in other portfolios preserved across scoped review"(h) {
    const addGrowth = (config: AppConfig): AppConfig => ({
      ...config,
      portfolios: [...config.portfolios, { id: "growth", name: "Growth", currency: "USD" }],
    });
    const growthLot = { ...h.added, shares: h.added.shares + 13, portfolio: "growth" };
    const growthOther = { ...h.peer, symbol: "OTHER", portfolio: "growth" };
    const initial = { ...h.shared, growthLot, growthOther };
    const here = { initial: h.added, growthLot, growthOther };
    const there = { initial: h.peer, growthLot, growthOther };
    return exerciseReviewBranches(h, async (sub) => {
      sub.a.configure(addGrowth);
      sub.b.configure(addGrowth);
      await sub.agree(initial);
      await sub.a.write(here);
      await sub.b.write(there);
      await sub.b.sync();
      const before = { revision: sub.cloud.version, config: stored(sub.a.state.config) };
      await sub.a.sync();
      const conflict = sub.a.controller.getManualLotConflict();
      if (conflict && conflict.scopes.some((s) => s.portfolioId !== "main" || s.ticker !== SYMBOL)) {
        throw new Error(`conflict scope leaked to unaffected portfolio: ${JSON.stringify(conflict.scopes.map((s) => s.id))}`);
      }
      return { here, there, before };
    }, [
      { choice: "keep-local", expected: here },
      { choice: "use-cloud", expected: there },
    ]);
  },

  async "legitimate repeated identical lots preserve multiplicity"(h) {
    const dup = h.added;
    const book = { a: dup, b: dup, c: h.shared.initial! };
    await h.agree(book);
    // Peer edits the distinct lot while leaving both identical lots untouched.
    const afterEdit = { a: dup, b: dup, c: h.peer };
    await h.b.write(afterEdit);
    await h.b.sync();
    const editErrors = await h.settle(afterEdit);
    if (editErrors.length) return editErrors;
    // Device A sells one of the two identical lots -> exactly one remains.
    const afterSale = { b: dup, c: h.peer };
    await h.a.write(afterSale);
    await h.a.sync();
    return h.settle(afterSale);
  },

  async "receipt, bond priceBasis, and FX provenance preserved across sync and review"(h) {
    const errors: string[] = [];
    for (const choice of ["keep-local", "use-cloud"] as const) {
      const subDir = mkdtempSync(join(h.dir, `provenance-${choice}-`));
      const sub = new History(subDir, h.seed);
      try {
        const addGrowth = (config: AppConfig): AppConfig => ({
          ...config,
          portfolios: [...config.portfolios, { id: "growth", name: "Growth", currency: "USD" }],
        });
        sub.a.configure(addGrowth);
        sub.b.configure(addGrowth);

        // 1. Migrated HK listing with mergedLots receipt in "growth" + manual conflict in "main" on same ticker!
        const aliasLot: TickerPosition = { portfolio: "growth", broker: "manual", shares: 5, avgCost: 300, currency: "HKD" };
        const hkAlias = createTestTicker("0700.HK", "Tencent", {
          exchange: "HKEX", currency: "HKD", portfolios: ["growth"], positions: [aliasLot],
        });
        const hkCanon = createTestTicker("0700:XHKG", "Tencent", {
          exchange: "HKEX", currency: "HKD", portfolios: ["main"],
          positions: [{ portfolio: "main", broker: "manual", shares: 10, avgCost: 300, currency: "HKD" }],
        });
        const migrated = mergeSuffixedListings([hkCanon, hkAlias])!.saves.find((r) => r.metadata.ticker === "0700:XHKG")!;

        // 2. Bond with priceBasis and FX provenance lot on "main".
        const bondLot: TickerPosition = {
          portfolio: "main", broker: "manual", shares: 1000, avgCost: 98, currency: "USD",
          priceBasis: "percent-of-par", dateAcquired: "2026-03-04",
        };
        const fxLot: TickerPosition = {
          portfolio: "main", broker: "manual", shares: sub.shared.initial!.shares, avgCost: 19, currency: "EUR",
          dateAcquired: "2026-03-04", costFxRate: 1.12, costFxCurrency: "USD", costFxSource: "close", costFxDate: "2026-03-04",
        };
        const noteRow = createTestTicker("NOTE", "Treasury", {
          assetCategory: "BOND", exchange: "NYSE", currency: "USD", portfolios: ["main"], positions: [bondLot],
        });
        const fxRow = createTestTicker("FXLOT", "Euro Stock", {
          exchange: "XETR", currency: "EUR", portfolios: ["main"], positions: [fxLot],
        });

        await sub.a.writeRows([migrated, noteRow, fxRow]);
        await sub.a.sync();
        await sub.b.sync();

        // Create conflict ONLY on (0700:XHKG, main); leave (0700:XHKG, growth), NOTE, and FXLOT untouched.
        const localMainLot: TickerPosition = { portfolio: "main", broker: "manual", shares: 12, avgCost: 300, currency: "HKD" };
        const peerMainLot: TickerPosition = { portfolio: "main", broker: "manual", shares: 14, avgCost: 300, currency: "HKD" };
        const aHk = stored(sub.a.state.tickers.get("0700:XHKG")!);
        aHk.metadata.positions = [localMainLot, aliasLot];
        await sub.a.writeRows([aHk, sub.a.state.tickers.get("NOTE")!, sub.a.state.tickers.get("FXLOT")!]);

        const bHk = stored(sub.b.state.tickers.get("0700:XHKG")!);
        bHk.metadata.positions = [peerMainLot, aliasLot];
        await sub.b.writeRows([bHk, sub.b.state.tickers.get("NOTE")!, sub.b.state.tickers.get("FXLOT")!]);
        await sub.b.sync();

        // Simulate older client stripping priceBasis and costFxSource on NOTE / FXLOT in cloud.
        sub.cloud.legacyWrite((snap) => {
          for (const row of cloudRows(snap)) {
            if (row.ticker === "NOTE") delete row.positions![0]!.priceBasis;
            if (row.ticker === "FXLOT") {
              delete row.positions![0]!.costFxSource;
              delete row.positions![0]!.costFxDate;
            }
          }
        });

        await sub.a.sync();
        const conflict = sub.a.controller.getManualLotConflict();
        if (!conflict) {
          errors.push(`[${choice}] expected conflict on (0700:XHKG, main)`);
          continue;
        }
        if (conflict.scopes.length !== 1 || conflict.scopes[0]!.ticker !== "0700:XHKG" || conflict.scopes[0]!.portfolioId !== "main") {
          errors.push(`[${choice}] unexpected conflict scopes: ${JSON.stringify(conflict.scopes.map((s) => s.id))}`);
          continue;
        }
        const res = await sub.a.controller.resolveManualLotConflict(conflict.id, choice);
        if (!res.ok) {
          errors.push(`[${choice}] resolve failed: ${res.reason}`);
          continue;
        }
        await sub.b.sync();
        await sub.a.sync();
        await sub.b.sync();

        // Check growth lot, mergedLots receipt, bond priceBasis, and FX provenance survived on A!
        const finalHkA = sub.a.state.tickers.get("0700:XHKG")!.metadata;
        const expectedMainShares = choice === "keep-local" ? 12 : 14;
        const mainShares = finalHkA.positions.filter((p) => p.portfolio === "main").map((p) => p.shares);
        const growthShares = finalHkA.positions.filter((p) => p.portfolio === "growth").map((p) => p.shares);
        if (JSON.stringify(mainShares) !== JSON.stringify([expectedMainShares])) {
          errors.push(`[${choice}] main shares expected [${expectedMainShares}] got ${JSON.stringify(mainShares)}`);
        }
        if (JSON.stringify(growthShares) !== JSON.stringify([5])) {
          errors.push(`[${choice}] unaffected growth shares lost: ${JSON.stringify(growthShares)}`);
        }
        if ((finalHkA.mergedLots?.["0700.HK"]?.length ?? 0) !== 1) {
          errors.push(`[${choice}] mergedLots receipt lost: ${JSON.stringify(finalHkA.mergedLots)}`);
        }
        const finalNoteA = sub.a.state.tickers.get("NOTE")!.metadata.positions[0]!;
        if (finalNoteA.priceBasis !== "percent-of-par") {
          errors.push(`[${choice}] bond priceBasis lost: ${String(finalNoteA.priceBasis)}`);
        }
        const finalFxA = sub.a.state.tickers.get("FXLOT")!.metadata.positions[0]!;
        if (finalFxA.costFxSource !== "close" || finalFxA.costFxDate !== "2026-03-04") {
          errors.push(`[${choice}] FX provenance lost: ${JSON.stringify(finalFxA)}`);
        }
        // Stale legacy alias replay of 0700.HK must not double-count the 5-share growth lot!
        sub.cloud.legacyWrite((snap) => {
          const cols = snap.contributors[COL]!.payload as Collections;
          cols.tickers!.push({ ticker: "0700.HK", positions: [aliasLot], ...({ exchange: "HKEX", currency: "HKD", portfolios: ["growth"] } as object) });
        });
        await sub.a.sync();
        const afterReplayGrowth = sub.a.state.tickers.get("0700:XHKG")!.metadata.positions
          .filter((p) => p.portfolio === "growth").map((p) => p.shares);
        if (JSON.stringify(afterReplayGrowth) !== JSON.stringify([5])) {
          errors.push(`[${choice}] stale alias replay doubled growth lot: ${JSON.stringify(afterReplayGrowth)}`);
        }
      } finally {
        sub.close();
        await flushPendingPersistence();
        rmSync(subDir, { recursive: true, force: true });
      }
    }
    return errors;
  },

  async "local-only scope never uploads or conflicts with cloud"(h) {
    const errors: string[] = [];
    const LOCAL_INSTANCE = "local-priv";
    const LOCAL_BOOK = `broker:${LOCAL_INSTANCE}:acct`;
    for (const choice of ["keep-local", "use-cloud"] as const) {
      const subDir = mkdtempSync(join(h.dir, `local-only-${choice}-`));
      const sub = new History(subDir, h.seed);
      try {
        sub.a.configure((config) => ({
          ...config,
          brokerInstances: [...config.brokerInstances, {
            id: LOCAL_INSTANCE, label: "Local Only", brokerType: "ibkr", config: {}, localOnly: true,
          }],
          portfolios: [...config.portfolios, {
            id: LOCAL_BOOK, name: "Private Local", currency: "USD", brokerId: "ibkr",
            brokerInstanceId: LOCAL_INSTANCE, brokerAccountId: "acct",
          }],
        }));
        const localOnlyLot = { ...sub.added, symbol: "PRIV", portfolio: LOCAL_BOOK };
        await sub.a.write({ ...sub.shared, localOnlyLot });
        await sub.a.sync();
        await sub.b.sync();
        if (holdingsBag(cloudRows(sub.cloud.current)).some((k) => k.includes(LOCAL_BOOK))) {
          errors.push(`[${choice}] local-only lot leaked into cloud`);
          continue;
        }
        // Trigger a conflict on public "main" while local-only holds PRIV.
        const herePublic = { initial: sub.added };
        const therePublic = { initial: sub.peer };
        await sub.a.write({ ...herePublic, localOnlyLot });
        await sub.b.write(therePublic);
        await sub.b.sync();
        await sub.a.sync();
        const conflict = sub.a.controller.getManualLotConflict();
        if (!conflict || conflict.scopes.some((s) => s.portfolioId === LOCAL_BOOK)) {
          errors.push(`[${choice}] local-only portfolio entered conflict scopes`);
          continue;
        }
        const res = await sub.a.controller.resolveManualLotConflict(conflict.id, choice);
        if (!res.ok) {
          errors.push(`[${choice}] resolve failed: ${res.reason}`);
          continue;
        }
        const expectedPublic = choice === "keep-local" ? herePublic : therePublic;
        errors.push(...(await sub.settle(expectedPublic, (id) => id !== LOCAL_BOOK)).map((e) => `[${choice}] ${e}`));
        const localPrivView = sub.a.bag((id) => id === LOCAL_BOOK);
        const localPrivDisk = await sub.a.disk((id) => id === LOCAL_BOOK);
        const expectedPriv = ledgerBag({ localOnlyLot });
        if (show(localPrivView) !== show(expectedPriv) || show(localPrivDisk) !== show(expectedPriv)) {
          errors.push(`[${choice}] local-only holding mutated: view=${show(localPrivView)} disk=${show(localPrivDisk)}`);
        }
        if (holdingsBag(cloudRows(sub.cloud.current)).some((k) => k.includes(LOCAL_BOOK))) {
          errors.push(`[${choice}] local-only lot leaked into cloud after resolution`);
        }
      } finally {
        sub.close();
        await flushPendingPersistence();
        rmSync(subDir, { recursive: true, force: true });
      }
    }
    return errors;
  },

  async "account switch clears conflict and isolates accounts"(h) {
    const errors: string[] = [];
    const subDir = mkdtempSync(join(h.dir, "account-switch-"));
    const cloud1 = new Cloud();
    const cloud2 = new Cloud();
    let activeAccount: string | null = "acct-1";
    let sessionObj: object | null = { id: "s1" };
    const devA = new Device("dev-a", join(subDir, "a.db"), cloud1, {
      useWorkspaceStore: true,
      accountId: () => activeAccount,
      sessionIdentity: () => sessionObj,
      cloudForAccount: () => (activeAccount === "acct-2" ? cloud2 : cloud1),
    });
    const peer1 = new Device("peer-1", join(subDir, "p1.db"), cloud1);
    const peer2 = new Device("peer-2", join(subDir, "p2.db"), cloud2);
    try {
      // Account 1 agrees on shared, then diverges to trigger a conflict.
      await devA.write(h.shared);
      await devA.sync();
      await peer1.sync();
      const acct1Here = { initial: h.added };
      const acct1There = { initial: h.peer };
      await devA.write(acct1Here);
      await peer1.write(acct1There);
      await peer1.sync();
      await devA.sync();
      const conflict1 = devA.controller.getManualLotConflict();
      if (!conflict1 || conflict1.accountId !== "acct-1") {
        return ["expected conflict scoped to acct-1"];
      }

      // Account 2 has its own independent holding on cloud2.
      const acct2Book = { other: { ...h.added, symbol: "ACCT2", shares: 99 } };
      await peer2.write(acct2Book);
      await peer2.sync();

      // Switch Device A to Account 2.
      activeAccount = "acct-2";
      sessionObj = { id: "s2" };
      devA.controller.resetAccount("acct-2");
      if (devA.controller.getManualLotConflict() !== null) {
        errors.push("switching account left previous account conflict active");
      }
      const staleAcrossAccounts = await devA.controller.resolveManualLotConflict(conflict1.id, "keep-local");
      if (staleAcrossAccounts.ok) {
        errors.push("stale conflict choice from acct-1 was accepted on acct-2");
      }
      await devA.sync();
      if (show(devA.bag()) !== show(ledgerBag(acct2Book))) {
        errors.push(`acct-2 holdings expected ${show(ledgerBag(acct2Book))} got ${show(devA.bag())}`);
      }
      if (devA.controller.getStatus().phase !== "synced") {
        errors.push(`acct-2 sync status ${devA.controller.getStatus().phase}`);
      }

      // Switch back to Account 1: conflict re-appears cleanly and resolves without touching Account 2.
      activeAccount = "acct-1";
      sessionObj = { id: "s1-back" };
      devA.controller.resetAccount("acct-1");
      await devA.sync();
      const reopened = devA.controller.getManualLotConflict();
      if (!reopened || reopened.accountId !== "acct-1") {
        errors.push("returning to acct-1 did not re-detect acct-1 conflict");
      } else {
        const res = await devA.controller.resolveManualLotConflict(reopened.id, "keep-local");
        if (!res.ok) errors.push(`returning to acct-1 resolve failed: ${res.reason}`);
        await peer1.sync();
        if (show(devA.bag()) !== show(ledgerBag(acct1Here)) || show(peer1.bag()) !== show(ledgerBag(acct1Here))) {
          errors.push("acct-1 did not converge after returning and resolving");
        }
      }
      if (show(holdingsBag(cloudRows(cloud2.current))) !== show(ledgerBag(acct2Book))) {
        errors.push("acct-2 cloud holdings were altered after returning to acct-1");
      }
    } finally {
      devA.close();
      peer1.close();
      peer2.close();
      await flushPendingPersistence();
      rmSync(subDir, { recursive: true, force: true });
    }
    return errors;
  },
};

async function removedProfile(h: History, sanitized: boolean): Promise<string[]> {
  const here = { ...h.shared, purchase: { ...h.added, symbol: "MANUAL", portfolio: BROKER_BOOK } };
  const checkNoStaleImports = (sub: History, expectDetached: boolean): string[] => {
    const errs: string[] = [];
    for (const [label, device] of [["A", sub.a], ["B", sub.b]] as const) {
      if (device.state.config.brokerInstances.length !== 0) {
        errs.push(`${label} restored removed broker instance`);
      }
      const portfolio = device.state.config.portfolios.find((p) => p.id === BROKER_BOOK);
      if (expectDetached) {
        if (!portfolio) errs.push(`${label} missing detached portfolio ${BROKER_BOOK}`);
        else if (portfolio.brokerId || portfolio.brokerInstanceId || portfolio.brokerAccountId || portfolio.lastSyncedAt) {
          errs.push(`${label} detached portfolio kept broker metadata: ${JSON.stringify(portfolio)}`);
        }
      } else if (portfolio) {
        errs.push(`${label} retained removed portfolio ${BROKER_BOOK}`);
      }
      const hasBrokerImport = [...device.state.tickers.values()].some((row) =>
        row.metadata.positions.some((p) => p.broker !== "manual"),
      );
      if (hasBrokerImport) errs.push(`${label} retained stale broker import`);
    }
    const cloudHasImport = cloudRows(sub.cloud.current).some((row) =>
      (row.positions ?? []).some((p) => (p.broker ?? "manual") !== "manual"),
    );
    if (cloudHasImport) errs.push("cloud retained stale broker import");
    return errs;
  };

  return exerciseReviewBranches(h, async (sub) => {
    const owner = sanitized ? sub.b : sub.a;
    owner.configure((config) => brokerConfig(config, 100));
    const imported = { portfolio: BROKER_BOOK, shares: 103, broker: "ibkr", brokerInstanceId: PROFILE };
    if (sanitized) {
      await sub.b.write(sub.shared, imported);
      await sub.b.sync();
      await sub.a.sync();
    } else {
      await sub.agree(sub.shared, imported);
    }
    const portfolio = sub.a.state.config.portfolios.find((entry) => entry.id === BROKER_BOOK);
    assert(portfolio && sub.a.state.config.brokerInstances.some((instance) => instance.id === PROFILE));
    assert.equal(portfolio.brokerAccountId, sanitized ? undefined : "demo");
    assert(sub.a.state.tickers.get(SYMBOL)?.metadata.positions.some((lot) => lot.broker === "ibkr"));
    const { brokerInstanceId: _local, ...wireImport } = imported;
    await sub.a.write(here, sanitized ? wireImport : imported);
    sub.b.configure((config) => ({
      ...config, brokerInstances: [], portfolios: config.portfolios.filter((entry) => entry.id !== BROKER_BOOK),
    }));
    await sub.b.write(sub.shared);
    await sub.b.sync();
    assert((sub.cloud.current.contributors[CFG]!.payload as AppConfig).brokerInstances.length === 0);
    const before = { revision: sub.cloud.version, config: stored(sub.a.state.config) };
    await sub.a.sync();
    return { here, there: sub.shared, before };
  }, [
    {
      choice: "keep-local",
      expected: here,
      verify: async (sub) => checkNoStaleImports(sub, true),
    },
    {
      choice: "use-cloud",
      expected: h.shared,
      verify: async (sub) => checkNoStaleImports(sub, false),
    },
  ]);
}

async function stampedCopy(h: History, seed: number, legacy: boolean): Promise<string[]> {
  h.a.configure((config) => brokerConfig(config, 100));
  h.b.configure((config) => brokerConfig(config, 200));
  const copy = { ...h.added, portfolio: BROKER_BOOK, avgCost: seed % 2 ? 0 : undefined };
  const book = { copy };
  await h.a.write(book);
  await h.b.write(book);
  await h.b.sync();
  if (legacy) {
    h.cloud.legacyWrite((snapshot) => {
      const lot = cloudRows(snapshot)[0]!.positions![0]!;
      delete lot.broker;
      if (seed % 2) {
        lot.avg_cost = lot.avgCost;
        delete lot.avgCost;
      }
    });
  }
  return h.settle(book);
}

async function rejectedPush(h: History, late: "none" | "save" | "restart"): Promise<string[]> {
  const adopted = { initial: h.peer };
  const latest = { initial: { ...h.peer, shares: h.peer.shares + 20 } };
  const unrelated = { side: { ...h.added, symbol: "OTHER" } };
  // Reverting to the original terms during save is still a new edit.
  const edited = { initial: late === "save" ? h.shared.initial! : { ...h.peer, shares: h.peer.shares + 40 } };

  if (late === "none") {
    await h.agree(h.shared);
    await h.a.write({ ...h.shared, ...unrelated });
    await h.b.write(adopted);
    await h.b.sync();
    h.a.beforePush = async () => {
      await h.b.write(latest);
      await h.b.sync();
    };
    await h.a.sync();
    assert.equal(h.cloud.rejected, 1, "the race must exercise a real CAS rejection");
    return h.settle({ ...latest, ...unrelated });
  }

  return exerciseReviewBranches(h, async (sub) => {
    await sub.agree(sub.shared);
    await sub.a.write({ ...sub.shared, ...unrelated });
    await sub.b.write(adopted);
    await sub.b.sync();
    let before: { revision: number; config: AppConfig } | undefined;
    if (late === "save") {
      sub.a.afterSave = async (row) => {
        assert.equal(row.metadata.ticker, SYMBOL);
        assert.deepEqual(sub.a.bag(), ledgerBag({ ...adopted, ...unrelated }));
        await sub.a.write({ ...edited, ...unrelated });
      };
    }
    sub.a.beforePush = async () => {
      await sub.b.write(latest);
      await sub.b.sync();
      if (late === "restart") await sub.a.write({ ...edited, ...unrelated });
      before = { revision: sub.cloud.version, config: stored(sub.a.state.config) };
    };
    if (late === "restart") sub.a.onRejected = () => sub.a.controller.clearRuntime();
    await sub.a.sync();
    assert.equal(sub.cloud.rejected, 1, "the race must exercise a real CAS rejection");
    if (late === "restart") {
      await sub.a.restart();
      assert.deepEqual(sub.a.bag(), ledgerBag({ ...edited, ...unrelated }), "the late edit survived restart before retry");
      await sub.a.sync();
    }
    assert(before, "the newer peer snapshot must have landed before the rejection");
    return { here: { ...edited, ...unrelated }, there: latest, before };
  }, [
    { choice: "keep-local", expected: { ...edited, ...unrelated } },
    { choice: "use-cloud", expected: { ...latest, ...unrelated } },
  ]);
}


// The acquisition ledger defines every expected term, including all duplicates.
// Use only for genuinely competing edits, never to accept our own push.
async function resolveLedger(h: History, device: Device, expected: Ledger): Promise<string[]> {
  const active = device.controller.getManualLotConflict();
  if (!active) return [];
  device.controller.dismissManualLotConflict(active.id);
  device.controller.reopenManualLotConflict();
  const review = device.controller.getManualLotConflict();
  if (!review || review.dismissed || review === active) return ["review did not reopen"];
  const choices: Record<string, ManualLotConflictChoice> = {};
  for (const scope of review.scopes) {
    const target = Object.values(expected)
      .filter((lot) => lot.symbol === scope.ticker && lot.portfolio === scope.portfolioId)
      .map(({ symbol, ...lot }) => lotKey(symbol, lot)).sort();
    const picked = scope.choices.find((choice) => {
      const result = scope.resultLots[choice];
      return result && show(result.map((lot) => lotKey(scope.ticker, lot)).sort()) === show(target);
    });
    if (!picked) return [`no choice preserves ${scope.ticker} in ${scope.portfolioId}: ${show(target)}`];
    choices[scope.id] = picked;
  }
  const result = await device.controller.resolveManualLotConflict(review.id, choices);
  if (!result.ok) return [`could not resume review: ${result.reason}`];
  h.resolvedReviews++;
  return [];
}

const originalNames = Object.keys(histories);
const boundaries = [
  "cleanup", "config", "pulled baseline", "pending memo", "ack 0", "save FIRST", "ack 1", "save SECOND", "ack 2",
  "applied memo", "sent memo", "push", "baseline",
] as const;
type Interruption = "purchase" | "throw" | "restart";

function removeProfile(config: AppConfig): AppConfig {
  return { ...config, brokerInstances: [], portfolios: config.portfolios.filter((p) => p.id !== BROKER_BOOK) };
}

async function interruptPull(h: History, point: string, action: Interruption): Promise<string[]> {
  // Seed the order, terms, multiplicity, destination of the edit, and recovery path.
  const bits = Math.imul(h.seed, 0x85ebca6b) >>> 0;
  const first = { ...h.shared.initial!, symbol: "FIRST" };
  const second = { ...h.shared.initial!, symbol: "SECOND", avgCost: 0 };
  const agreed = bits & 1 ? { first, second } : { second, first };
  const imported = { broker: "ibkr", brokerInstanceId: PROFILE, portfolio: BROKER_BOOK, shares: 103 };
  h.a.configure((config) => brokerConfig(config, 100));
  await h.agree(agreed, imported);
  const local = { ...h.added, symbol: "LOCAL" };
  await h.a.write({ ...agreed, local }, imported);
  const peer1 = { ...h.peer, symbol: "FIRST" };
  const peer2 = { ...h.peer, symbol: "SECOND" };
  const peer = { ...agreed, peer1, peer2, ...(bits & 2 ? { twin: peer1 } : {}) };
  h.b.configure(removeProfile);
  await h.b.write(peer);
  await h.b.sync();
  await flushPendingPersistence();

  const late = { ...h.added, symbol: bits & 4 ? "FIRST" : "SECOND", avgCost: 71 };
  const expected = { ...peer, local, ...(action === "purchase" ? { late } : {}) };
  let savedConfig = stored(h.a.state.config);
  let fired = false;
  let pushAccepted = false;
  let edit: Promise<void> | undefined;
  const stop = new Error("simulated interruption");
  setConfigStoreHost({
    ...nodeConfig,
    saveConfig: async (config) => {
      h.a.boundary?.("config", "before");
      savedConfig = stored(config);
      h.a.boundary?.("config", "after");
    },
  });
  h.a.boundary = (boundary, phase) => {
    if (boundary === "push" && phase === "after") pushAccepted = true;
    // What a pull brought to the settings is recorded before the push has a baseline of its own.
    const name = boundary === "baseline" && !pushAccepted ? "pulled baseline" : boundary;
    if (fired || point !== name || phase !== (action === "throw" ? "before" : "after")) return;
    fired = true;
    if (action === "purchase") {
      edit = h.a.buy(late);
      return;
    }
    if (action === "restart") {
      // Retire the runtime at the durable boundary and unwind immediately.
      // Reopen only SQLite and the last config actually handed to storage.
      h.a.controller.clearRuntime();
    } else if (point.includes("memo") || point === "baseline") {
      throw new SyncHistoryUnavailableError();
    }
    throw stop;
  };
  try {
    await h.a.sync();
    await edit;
  } finally {
    h.a.boundary = undefined;
    setConfigStoreHost(null);
  }
  if (!fired) return [`did not reach ${point}`];
  // The next history write carries a refused pull record with it. Every other refusal ends the sync.
  if (action === "throw" && point !== "pulled baseline" && h.a.controller.getStatus().phase !== "error") {
    return ["write error was not surfaced"];
  }
  if (action === "restart" || (action === "throw" && (bits & 8))) await h.a.restart(savedConfig);
  await h.a.sync();
  // From server acceptance onward, recovery without another purchase must
  // never rely on the ledger picking a side for the user.
  if (pushAccepted && action !== "purchase") {
    if (h.a.controller.getStatus().phase !== "synced" || h.a.controller.getManualLotConflict()) {
      return ["the accepted push did not converge silently on recovery"];
    }
    return h.settle(expected);
  }
  const errors = await resolveLedger(h, h.a, expected);
  if (errors.length) return errors;
  return h.settle(expected);
}

for (const point of boundaries) {
  for (const action of ["purchase", "throw", "restart"] as const) {
    histories[`${action} at ${point}`] = (h) => interruptPull(h, point, action);
  }
}

histories["third device skips the broker removal revision"] = async (h, seed) => {
  const c = new Device("third", join(h.dir, "third.db"), h.cloud);
  const imported = { portfolio: BROKER_BOOK, shares: 103, broker: "ibkr", brokerInstanceId: PROFILE };
  const kept = { ...h.peer, symbol: "KEPT", portfolio: BROKER_BOOK };
  const other = { ...h.added, symbol: "KEPT", portfolio: BROKER_BOOK };
  const competing = seed % 2 === 0;
  try {
    h.b.configure((config) => brokerConfig(config, 100));
    await h.b.write({}, imported);
    await h.b.sync();
    await h.a.sync();
    await c.sync();
    const { brokerInstanceId: _instance, ...wire } = imported;
    if (competing) await c.write({ other }, wire);
    await h.a.write({ kept }, wire);
    h.b.configure(removeProfile);
    await h.b.write({});
    await h.b.sync();
    await h.a.sync();
    const errors = await resolveLedger(h, h.a, { kept });
    if (errors.length) return errors;
    await c.sync();
    if (competing !== !!c.controller.getManualLotConflict()) return ["wrong review on detached receiver"];
    // The competing device explicitly discards its named purchase only.
    if (competing) {
      const review = c.controller.getManualLotConflict()!;
      const scope = review.scopes[0]!;
      if (show(scope.localLots.map((lot) => lotKey(scope.ticker, lot))) !== show(ledgerBag({ other }))) {
        return ["review omitted the purchase being discarded"];
      }
      const result = await c.controller.resolveManualLotConflict(review.id, "use-cloud");
      if (!result.ok) return [result.reason];
      h.resolvedReviews++;
    }
    errors.push(...await h.settle({ kept }));
    await c.sync();
    if (show(c.bag()) !== show(ledgerBag({ kept })) || show(await c.disk()) !== show(c.bag())
      || c.controller.getStatus().phase !== "synced" || c.controller.getManualLotConflict()) errors.push("third device stalled");
    for (const device of [h.a, h.b, c]) {
      const book = device.state.config.portfolios.find((item) => item.id === BROKER_BOOK);
      if (!book || book.brokerId || book.brokerInstanceId || device.state.config.brokerInstances.length
        || [...device.state.tickers.values()].some((row) => row.metadata.positions.some((lot) => lot.broker !== "manual"))) {
        errors.push(`${device.name} restored the old broker or its imports`);
      }
    }
    return errors;
  } finally {
    c.close();
  }
};

histories["unmigrated alias survives portfolio removal review"] = async (h, seed) => {
  const book = { id: "asia", name: "Asia", currency: "HKD" };
  h.a.configure((config) => ({ ...config, portfolios: [...config.portfolios, book] }));
  const symbol = "0700:XHKG";
  const listing = { exchange: "HKEX", currency: "HKD" };
  const existing = { ...h.shared.initial!, symbol, listing };
  const canonical = rows({ existing })[0]!;
  canonical.metadata.watchlists = ["watchlist"];
  await h.a.writeRows([canonical]);
  await h.a.sync();
  await h.b.sync();
  const purchase = { ...h.added, symbol: "0700.HK", listing, portfolio: book.id, currency: "HKD" };
  const alias = rows({ purchase, ...(seed % 2 ? { twin: purchase } : {}) })[0]!;
  await h.a.writeRows([canonical, alias]);
  h.b.configure((config) => ({ ...config, portfolios: config.portfolios.filter((p) => p.id !== book.id) }));
  await h.b.sync();
  await h.a.sync();
  const review = h.a.controller.getManualLotConflict();
  if (review?.scopes.length !== 1 || review.scopes[0]!.portfolioId !== book.id) return ["alias bypassed review"];
  const result = await h.a.controller.resolveManualLotConflict(review.id, "keep-local");
  if (!result.ok) return [result.reason];
  h.resolvedReviews++;
  const moved = { ...purchase, symbol };
  const expected = { existing, moved, ...(seed % 2 ? { twin: moved } : {}) };
  const errors = await h.settle(expected);
  h.cloud.legacyWrite((snapshot) => { cloudRows(snapshot).push(stored(alias.metadata)); });
  errors.push(...await h.settle(expected));
  return errors;
};

for (const field of ["priceBasis", "FX origin", "FX date"] as const) {
  histories[`peer corrects ${field} while both buy`] = async (h, seed) => {
    const base = trade(1000, {
      symbol: "NOTE", avgCost: 98, priceBasis: "per-unit", listing: { assetCategory: "BOND" },
      costFxRate: 1.12, costFxCurrency: "EUR", costFxSource: "close", costFxDate: "2026-03-03",
    });
    const correction: Trade = field === "priceBasis" ? { ...base, priceBasis: "percent-of-par" }
      : field === "FX origin" ? { ...base, costFxSource: "manual", costFxDate: undefined }
        : { ...base, costFxDate: "2026-03-02" };
    const twin = { ...base, priceBasis: "points" as const, costFxDate: "2026-03-01" };
    const a = { ...h.added, symbol: base.symbol };
    const b = { ...h.peer, symbol: base.symbol };
    const shared = seed % 2 ? { base, twin } : { twin, base };
    const peer = seed % 2 ? { twin, correction, b } : { correction, b, twin };
    await h.agree(shared);
    await h.a.write({ ...shared, a });
    await h.b.write(peer);
    await h.b.sync();
    await h.a.sync();
    const scope = h.a.controller.getManualLotConflict()?.scopes[0];
    if (!scope) return ["expected scoped correction review"];
    const expected = { correction, twin, a, b };
    const errors = await resolveLedger(h, h.a, expected);
    if (errors.length) return errors;
    return h.settle(expected);
  };
}


histories["revert an acknowledged row before a later save fails"] = async (h, seed) => {
  const prior = { ...h.shared.initial!, symbol: "FIRST" };
  const oldSecond = { ...h.shared.initial!, symbol: "SECOND" };
  const first = { ...h.peer, symbol: "FIRST" };
  const second = { ...h.peer, symbol: "SECOND" };
  await h.agree({ prior, oldSecond });
  await h.b.write({ first, second });
  await h.b.sync();
  let edited = false;
  h.a.afterSave = async (row) => {
    assert.equal(row.metadata.ticker, "FIRST");
    // This is an edit to the acquisition, deliberately returning to its old terms.
    await h.a.saveRow(rows({ prior })[0]!);
    edited = true;
  };
  h.a.boundary = (name, phase) => {
    if (edited && name === "save SECOND" && phase === "before") throw new Error("storage full");
  };
  await h.a.sync();
  h.a.boundary = undefined;
  assert(edited && h.a.controller.getStatus().phase === "error");
  await h.a.restart();
  if (seed % 2) {
    await h.b.write({ first: { ...first, shares: first.shares + 1 }, second });
    await h.b.sync();
  }
  await h.a.sync();
  const expected = { prior, second };
  const errors = await resolveLedger(h, h.a, expected);
  if (errors.length) return errors;
  return h.settle(expected);
};

for (const late of ["buy again", "sell it"] as const) {
  histories[`${late} before a push whose answer was lost is retried`] = async (h, seed) => {
    await h.agree(h.shared);
    await h.a.write({ ...h.shared, bought: h.added });
    h.a.boundary = (name, phase) => {
      if (name === "push" && phase === "after") throw new Error("connection lost");
    };
    await h.a.sync();
    h.a.boundary = undefined;
    assert.equal(h.a.controller.getStatus().phase, "error");
    const again = seed % 2 ? h.added : { ...h.added, shares: h.added.shares + 1 };
    const expected = late === "sell it" ? h.shared : { ...h.shared, bought: h.added, again };
    await h.a.write(expected);
    await h.a.sync();
    if (h.a.controller.getManualLotConflict()) return ["this device's own purchase was taken for another one"];
    return h.settle(expected);
  };
}

histories["deferred review survives unrelated snapshots and a failed resolution pull"] = async (h, seed) => {
  await h.agree(h.shared);
  const local = { ...h.shared, local: h.added };
  const remote = { ...h.shared, remote: h.peer };
  await h.a.write(local);
  await h.b.write(remote);
  await h.b.sync();
  await h.a.sync();
  const first = h.a.controller.getManualLotConflict();
  if (!first) return ["concurrent purchases did not pause for review"];
  h.a.controller.dismissManualLotConflict(first.id);
  h.cloud.legacyWrite((snapshot) => {
    const config = snapshot.contributors[CFG]!.payload as AppConfig;
    config.layout = { dockRoot: null, floating: [], detached: [], instances: [] };
    const collections = snapshot.contributors[COL]!.payload as Collections;
    collections.portfolios![0]!.lastSyncedAt = seed + 100;
    Object.assign(cloudRows(snapshot)[0]!, { quote: { price: seed + 20 } });
  });
  const unrelated = { ...h.added, symbol: "OTHER" };
  await h.a.write({ ...local, unrelated });
  await h.a.sync();
  const held = h.a.controller.getManualLotConflict();
  if (!held?.dismissed || held.id === first.id) return ["unrelated edits reopened review or left a choice valid"];
  const stale = await h.a.controller.resolveManualLotConflict(first.id, "use-cloud");
  if (stale.ok || stale.reason !== "stale") return ["stale choice accepted"];
  h.a.controller.reopenManualLotConflict();
  h.a.failNextPull = true;
  const failed = await h.a.controller.resolveManualLotConflict(held.id, "keep-both");
  if (failed.ok || failed.reason !== "sync-failed") return ["failed pull was mistaken for a choice"];
  await h.a.sync();
  const closed = h.a.controller.getManualLotConflict();
  h.a.controller.reopenManualLotConflict();
  const retry = h.a.controller.getManualLotConflict();
  if (!retry || retry.dismissed || retry === closed) return ["closed prompt could not reopen"];
  const expected = { ...local, remote: h.peer, unrelated };
  const errors = await resolveLedger(h, h.a, expected);
  if (errors.length) return errors;
  return h.settle(expected);
};

histories["alias in another portfolio does not mask a sale"] = async (h) => {
  const listing = { exchange: "HKEX", currency: "HKD" };
  const symbol = "0700:XHKG";
  const purchased = { ...h.added, symbol, currency: "HKD", listing, portfolio: "asia" };
  h.a.configure((config) => ({
    ...config, portfolios: [...config.portfolios, { id: "asia", name: "Asia", currency: "HKD" }],
  }));
  await h.agree({ sold: { ...h.peer, symbol, listing } });
  h.cloud.legacyWrite((snapshot) => {
    (snapshot.contributors[COL]!.payload as Collections).tickers = [
      rows({ purchased: { ...purchased, symbol: "0700.HK" } })[0]!.metadata,
    ];
  });
  return h.settle({ purchased });
};

histories["both sides correct identical bond copies differently"] = async (h) => {
  const unit = trade(1000, { symbol: "NOTE", priceBasis: "per-unit", listing: { assetCategory: "BOND" } });
  const par: Trade = { ...unit, priceBasis: "percent-of-par" };
  const points: Trade = { ...unit, priceBasis: "points" };
  await h.agree({ first: unit, second: par });
  await h.a.write({ first: points, second: par });
  await h.b.write({ second: points, first: unit });
  await h.b.sync();
  await h.a.sync();
  const review = h.a.controller.getManualLotConflict();
  if (!review || review.scopes[0]?.choices.includes("keep-both")) return ["cannot pair the two corrected copies"];
  const picked = await h.a.controller.resolveManualLotConflict(review.id, "use-cloud");
  if (!picked.ok) return [picked.reason];
  h.resolvedReviews++;
  return h.settle({ first: unit, second: points });
};

type Damage = "none" | "damaged row" | "failed load";
const SEQUENCES = 6;
const STEPS = 18;

/** One purchase, with every set of terms it has had, the latest last. */
interface Acquisition { versions: Trade[]; sold: boolean }

/**
 * Trades, faults, restarts and repairs in an order the seed picks. Every purchase has terms of its own, so the book of
 * acquisitions says what each holding must end as. A review is answered as that book has it, by hand where no choice
 * fits; then every device and the cloud must hold it, and no lot may be asked about that only one device ever traded.
 */
async function generatedOrder(h: History, sequence: number, damage: Damage): Promise<string[]> {
  let state = (Math.imul(h.seed, 0x9e3779b1) ^ Math.imul(sequence + 1, 0x85ebca6b) ^ Math.imul(damage.charCodeAt(0), 0xc2b2ae35)) >>> 0;
  // The same draws at every step, whatever came of the last: one seed is one order on every version of the app.
  const draw = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const keyed = (lot: Trade) => { const { symbol, listing: _listing, ...terms } = lot; return lotKey(symbol, terms); };
  const latest = ({ versions }: Acquisition) => versions.at(-1)!;
  const book: Acquisition[] = [{ versions: [h.shared.initial!], sold: false }];
  // Entered once more after a review: nothing tells it from a second purchase, which Keep both is there for.
  const typedIn = new Set<string>();
  let terms = 100;
  const newLot = (symbol: string) => trade(terms += 1, { symbol, avgCost: terms / 4 });
  const log: string[] = [];
  const errors: string[] = [];
  const traders = new Set<Device>();
  let unanswered = false;
  /** The cloud's revision as a push failed: to its device it may have landed, which the next revision still disproves. */
  const failedAt = new Map<Device, number>();
  const damaged = new Map<Device, string | null>();

  await h.agree(h.shared);
  await h.a.sync();
  const saveLots = (device: Device, symbol: string, lots: Trade[]) => {
    const row = stored(device.state.tickers.get(symbol) ?? createTestTicker(symbol, symbol, { portfolios: ["main"] }));
    row.metadata.positions = rows(Object.fromEntries(lots.map((lot, at) => [at, lot])))[0]?.metadata.positions ?? [];
    return device.saveRow(row);
  };
  const lotsOf = (device: Device, symbol: string): Trade[] => (device.state.tickers.get(symbol)?.metadata.positions ?? [])
    .map(({ broker: _broker, ...lot }) => ({ ...lot, symbol }));
  /** The lots `device` holds as the book has them now: what its user can sell or correct. */
  const current = (device: Device, symbol: string) => {
    const held = new Set(lotsOf(device, symbol).map(keyed));
    return book.filter((entry) => !entry.sold && held.has(keyed(latest(entry))) && !typedIn.has(keyed(latest(entry))));
  };
  const answer = async (device: Device): Promise<void> => {
    const review = device.controller.getManualLotConflict();
    if (!review) return;
    const isProvable = !unanswered && h.cloud.version <= (failedAt.get(device) ?? Infinity) + 1;
    if (traders.size < 2 && isProvable && damage === "none") errors.push("asked about lots only one device traded");
    const choices: Record<string, ManualLotConflictChoice> = {};
    const byHand: Array<[symbol: string, lots: Trade[]]> = [];
    for (const scope of review.scopes) {
      const [here, there] = [scope.localLots, scope.cloudLots].map((lots) => new Set(lots.map((lot) => lotKey(scope.ticker, lot))));
      const target = book.flatMap((entry) => {
        const versions = entry.versions.filter(({ symbol }) => symbol === scope.ticker).reverse();
        // One that nobody disputes stays as both have it: the change is still on its way.
        const seen = (!entry.sold && versions.find((lot) => keyed(lot) === keyed(latest(entry)) && (here!.has(keyed(lot)) || there!.has(keyed(lot)))))
          || versions.find((lot) => here!.has(keyed(lot)) && there!.has(keyed(lot)))
          || (!entry.sold && versions.find((lot) => here!.has(keyed(lot)) || there!.has(keyed(lot))));
        return seen ? [seen] : [];
      });
      const both = scope.resultLots["keep-both"]?.map((lot) => lotKey(scope.ticker, lot)).filter((lot) => !typedIn.has(lot)) ?? [];
      if (new Set(both).size !== both.length || book.some(({ versions }) => versions.filter((lot) => both.includes(keyed(lot))).length > 1)) {
        errors.push("Keep both would double a lot");
      }
      const wanted = show(target.map(keyed).sort());
      const fits = scope.choices.find((choice) => show(scope.resultLots[choice]!.map((lot) => lotKey(scope.ticker, lot)).sort()) === wanted);
      choices[scope.id] = fits ?? "keep-local";
      if (!fits) byHand.push([scope.ticker, target]);
    }
    const result = await device.controller.resolveManualLotConflict(review.id, choices);
    // The cloud can have moved on: the next sync asks again.
    if (!result.ok) return;
    h.resolvedReviews++;
    for (const [symbol, lots] of byHand) {
      const held = new Set(lotsOf(device, symbol).map(keyed));
      for (const lot of lots.map(keyed)) if (!held.has(lot)) typedIn.add(lot);
      await saveLots(device, symbol, lots);
    }
  };
  const fail = (device: Device, phase: "before" | "after") => {
    device.boundary = (name, at) => {
      if (name !== "push" || at !== phase) return;
      failedAt.set(device, h.cloud.version);
      throw new Error("connection lost");
    };
  };
  const repair = async (device: Device) => {
    const text = damaged.get(device);
    if (text) device.storedRow(SYMBOL, text);
    damaged.delete(device);
    await device.restart();
  };

  for (let step = 0; step < STEPS; step++) {
    const [who, what, which, how, row] = [draw(), draw(), draw(), draw(), draw()];
    const device = who < 0.62 ? h.a : h.b;
    const symbol = row < 0.7 ? SYMBOL : "TWO";
    const blind = damaged.get(device) === null || (symbol === SYMBOL && damaged.has(device));
    const trades = async (kind: string, act: () => Promise<void>) => {
      log.push(`${device.name} ${kind}`);
      traders.add(device);
      await act();
    };
    const sync = async (kind: string) => {
      log.push(`${device.name} ${kind}`);
      await device.sync();
      device.boundary = undefined;
      device.afterSave = undefined;
      if (device.controller.getStatus().phase === "synced") failedAt.delete(device);
      if (how < 0.6) await answer(device);
    };
    if (what < 0.14 && !blind) {
      const lot = newLot(symbol);
      await trades(`buys ${lot.shares}`, () => saveLots(device, symbol, [...lotsOf(device, symbol), lot]));
      book.push({ versions: [lot], sold: false });
    } else if (what < 0.26 && !blind) {
      const held = current(device, symbol);
      const entry = held[Math.floor(which * held.length)];
      if (!entry) continue;
      const gone = keyed(latest(entry));
      const next = how < 0.3 ? { ...newLot(symbol), shares: latest(entry).shares } : null;
      await trades(`${next ? "corrects" : "sells"} ${latest(entry).shares}`, () => (
        !next && how > 0.9 && lotsOf(device, symbol).length === 1 ? device.removeRow(symbol)
          : saveLots(device, symbol, lotsOf(device, symbol).flatMap((lot) => (keyed(lot) !== gone ? [lot] : next ? [next] : [])))));
      if (next) entry.versions.push(next);
      else entry.sold = true;
    } else if (what < 0.34) {
      log.push(`${device.name} files another ticker`);
      await device.saveRow(createTestTicker(`SIDE${step}`, `SIDE${step}`, { portfolios: ["main"] }));
    } else if (what < 0.52) await sync("syncs");
    else if (what < 0.61) {
      fail(device, "before");
      await sync("push does not land");
    } else if (what < 0.72) {
      unanswered = true;
      fail(device, "after");
      await sync("push gets no answer");
      if (which < 0.4) await device.restart();
    } else if (what < 0.8) {
      // Killed at any of the writes a sync makes, before or after it.
      unanswered = true;
      let writes = Math.floor(which * 30);
      const stop = new Error("stopped");
      device.boundary = () => {
        if (writes-- !== 0) return;
        device.controller.clearRuntime();
        throw stop;
      };
      await sync("stops while it syncs").catch((error: unknown) => { if (error !== stop) throw error; });
      device.boundary = undefined;
      await device.restart();
    } else if (what < 0.83) {
      device.failNextPull = true;
      await sync("cannot pull");
      device.failNextPull = false;
    } else if (what < 0.9 && !blind) {
      const lot = newLot(symbol);
      let bought = false;
      device.afterSave = async () => {
        bought = true;
        await trades(`buys ${lot.shares} while a pull is saved`, () => saveLots(device, symbol, [...lotsOf(device, symbol), lot]));
      };
      if (which < 0.5) fail(device, "before");
      await sync("syncs, buying meanwhile");
      if (bought) book.push({ versions: [lot], sold: false });
    } else if (what < 0.95 || damage === "none") {
      log.push(`${device.name} restarts`);
      await device.restart();
      if (damaged.get(device) === null) damaged.delete(device);
    } else if (blind) {
      log.push(`${device.name} is put right`);
      await repair(device);
    } else {
      log.push(`${device.name} has a ${damage}`);
      if (damage === "failed load") {
        await device.restart();
        device.dropView();
        damaged.set(device, null);
      } else if (device.state.tickers.has(SYMBOL)) {
        const text = device.storedRow(SYMBOL)!;
        device.storedRow(SYMBOL, text.slice(0, Math.floor(text.length * which)));
        damaged.set(device, text);
        await device.restart();
      }
    }
  }
  for (const device of [h.a, h.b]) if (damaged.has(device)) await repair(device);
  for (let round = 0; round < 6; round++) {
    for (const device of [h.a, h.b]) {
      await device.sync();
      await answer(device);
    }
  }
  const expected = Object.fromEntries(book.flatMap((entry, at) => (entry.sold ? [] : [[at, latest(entry)]])));
  errors.push(...await h.settle(expected, (portfolio) => portfolio === "main"));
  if (!errors.length) return [];
  // Which way it went wrong, for a run on another version to be compared with.
  const held = [...lotsOf(h.a, SYMBOL), ...lotsOf(h.a, "TWO")].map(keyed);
  const wrong = new Set(book.flatMap((entry) => {
    const copies = held.filter((lot) => entry.versions.some((version) => keyed(version) === lot)).length;
    return entry.sold ? (copies ? ["returned"] : []) : copies === 0 ? ["lost"] : copies > 1 ? ["doubled"] : held.includes(keyed(latest(entry))) ? [] : ["reverted"];
  }));
  console.log(`generated ${damage} seed=${h.seed} order=${sequence}: ${[...wrong].join(", ") || "unsettled"}`);
  return [...new Set(errors), log.join("; ")];
}

for (const damage of ["none", "damaged row", "failed load"] as const) {
  histories[`generated order, ${damage === "none" ? "no damage" : damage}`] = async (h) => {
    const errors: string[] = [];
    for (let sequence = 0; sequence < SEQUENCES; sequence++) {
      const run = new History(mkdtempSync(join(h.dir, "order-")), h.seed);
      try {
        errors.push(...await generatedOrder(run, sequence, damage));
        h.resolvedReviews += run.resolvedReviews;
      } finally {
        run.close();
      }
    }
    return errors;
  };
}

const requested = Bun.argv.slice(2);
const range = /^([1-9]\d{0,8})(?:\.\.([1-9]\d{0,8}))?$/.exec(requested[0] ?? `1..${DEFAULT_SEEDS}`);
assert(requested.length <= 2 && range, "usage: bun --no-env-file scripts/manual-lot-sync-history.ts [seed | first..last] [part of a history's name]");
const first = Number(range[1]);
const last = Number(range[2] ?? range[1]);
assert(last >= first && last - first < 1000, "use an ascending range of at most 1000 seeds");
const seeds = Array.from({ length: last - first + 1 }, (_, index) => index + first);
const home = mkdtempSync(join(tmpdir(), "gloom-manual-lot-history-"));
process.env.GLOOMBERB_HOME = home;
process.env.GLOOMBERB_NO_TELEMETRY = "1";
process.env.DO_NOT_TRACK = "1";
const blockNetwork = () => { throw new Error("Network is disabled in this synthetic diagnostic"); };
globalThis.fetch = Object.assign(blockNetwork, { preconnect: blockNetwork });

let activeHistory = "";
let failures = 0;
let resolvedReviews = 0;
try {
  for (const [name, replay] of Object.entries(histories).filter(([name]) => name.includes(requested[1] ?? ""))) {
    activeHistory = name;
    const failingSeeds: number[] = [];
    let example: string[] = [];
    for (const seed of seeds) {
      console.log(`seed=${seed} history=${name}`);
      const dir = mkdtempSync(join(home, "history-"));
      const history = new History(dir, seed);
      try {
        clearSyncedProfileAnalytics();
        const problems = await replay(history, seed);
        resolvedReviews += history.resolvedReviews;
        if (problems.length) {
          if (!example.length) example = problems;
          failingSeeds.push(seed);
        }
      } finally {
        history.close();
        await flushPendingPersistence();
        rmSync(dir, { recursive: true, force: true });
      }
    }
    failures += failingSeeds.length;
    if (name === originalNames.at(-1)) {
      console.log(`Original histories: ${failures}/${originalNames.length * seeds.length} failed`);
    }
    console.log(`${name}  ${failingSeeds.length}/${seeds.length} failed${failingSeeds.length ? `  seeds ${failingSeeds.join(",")}` : ""}`);
    for (const detail of example) console.log(`  ${detail}`);
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
const ran = Object.keys(histories).filter((name) => name.includes(requested[1] ?? "")).length;
console.log(`${failures}/${seeds.length * ran} histories failed (${resolvedReviews} review resolutions converged)`);
process.exitCode = failures ? 1 : 0;
