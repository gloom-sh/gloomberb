/**
 * Seeded two-device manual-lot sync diagnostic.
 * Run with: bun --no-env-file scripts/manual-lot-sync-history.ts [seed]
 * Expected data-integrity findings exit 1. Fixture or runtime errors throw.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appReducer, createInitialState } from "../src/core/state/app/state";
import { AppPersistence } from "../src/data/app-persistence";
import { normalizeConfigForSave, normalizeLoadedConfig } from "../src/data/config/store/normalize";
import { TickerRepository } from "../src/data/ticker-repository";
import { mergeSuffixedListings } from "../src/portfolio/suffixed-listings";
import { flushPendingPersistence } from "../src/state/persist-scheduler";
import { createAccountWorkspaceStore, createSyncBaselineStore } from "../src/sync/baseline";
import { CloudSyncController } from "../src/sync/controller";
import { createCoreSyncContributors } from "../src/sync/core-contributors";
import type { ManualLotConflictChoice } from "../src/sync/manual-lot-conflicts";
import { clearSyncedProfileAnalytics } from "../src/sync/profile-analytics";
import { SyncRevisionConflictError, type SyncSnapshot, type SyncTransport } from "../src/sync/types";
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
      pullSnapshot: async () => ({
        snapshot: stored(this.snapshot), revision: this.snapshot ? this.revision : null, updatedAt: null,
      }),
      pushSnapshot: async (snapshot, options) => {
        const hook = device.beforePush;
        device.beforePush = undefined;
        await hook?.();
        if (options?.baseRevision !== this.revision) {
          this.rejected++;
          device.onRejected?.();
          throw new SyncRevisionConflictError();
        }
        this.snapshot = stored({ ...snapshot, clientId: device.name });
        return { revision: ++this.revision, updatedAt: snapshot.createdAt };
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
  afterSave?: (row: TickerRecord) => Promise<void>;
  beforePush?: () => Promise<void>;
  onRejected?: () => void;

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
      await save(row);
      const hook = this.afterSave;
      this.afterSave = undefined;
      await hook?.(row);
    };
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
      baselineStore: createSyncBaselineStore(this.persistence.pluginState),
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

  async restart(): Promise<void> {
    const config = stored({ ...normalizeConfigForSave(this.state.config) });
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
    // Reproducible values and device assignment. The schedule itself is explicit.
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

const requested = Bun.argv.slice(2);
const seedArg = requested.length === 1 && /^[1-9]\d{0,8}$/.test(requested[0]!) ? Number(requested[0]) : null;
assert(requested.length === 0 || seedArg, "usage: bun --no-env-file scripts/manual-lot-sync-history.ts [positive seed]");
const seeds = seedArg ? [seedArg] : Array.from({ length: DEFAULT_SEEDS }, (_, index) => index + 1);
const home = mkdtempSync(join(tmpdir(), "gloom-manual-lot-history-"));
process.env.GLOOMBERB_HOME = home;
process.env.GLOOMBERB_NO_TELEMETRY = "1";
process.env.DO_NOT_TRACK = "1";
const blockNetwork = () => { throw new Error("Network is disabled in this synthetic diagnostic"); };
globalThis.fetch = Object.assign(blockNetwork, { preconnect: blockNetwork });

let failures = 0;
let resolvedReviews = 0;
try {
  for (const [name, replay] of Object.entries(histories)) {
    const failingSeeds: number[] = [];
    let example: string[] = [];
    for (const seed of seeds) {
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
    console.log(`${name}  ${failingSeeds.length}/${seeds.length} failed${failingSeeds.length ? `  seeds ${failingSeeds.join(",")}` : ""}`);
    for (const detail of example) console.log(`  ${detail}`);
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
console.log(`${failures}/${seeds.length * Object.keys(histories).length} histories failed (${resolvedReviews} review resolutions converged)`);
process.exitCode = failures ? 1 : 0;
