/**
 * Diagnostic baseline. Run with bun --no-env-file scripts/manual-lot-sync-history.ts [seed].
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
import { flushPendingPersistence } from "../src/state/persist-scheduler";
import { createSyncBaselineStore } from "../src/sync/baseline";
import { CloudSyncController } from "../src/sync/controller";
import { createCoreSyncContributors } from "../src/sync/core-contributors";
import { clearSyncedProfileAnalytics } from "../src/sync/profile-analytics";
import { SyncRevisionConflictError, type SyncSnapshot, type SyncTransport } from "../src/sync/types";
import { createTestTicker } from "../src/test-support/ticker";
import { createDefaultConfig, type AppConfig } from "../src/types/config";
import type { Portfolio, TickerPosition, TickerRecord } from "../src/types/ticker";

const COL = "core.collections";
const CFG = "core.config";
const SYMBOL = "LOT";
const PROFILE = "synthetic-flex";
const BROKER_BOOK = `broker:${PROFILE}:demo`;
const DEFAULT_SEEDS = 16;

type Terms = Omit<TickerPosition, "broker">;
type Trade = Terms & { symbol: string };
// The keys are acquisition identities known to the history author. Never encode them in sync.
type Ledger = Readonly<Record<string, Trade>>;
type WireLot = Omit<TickerPosition, "broker"> & {
  broker?: string;
  avg_cost?: number;
  date_acquired?: string;
};
type WireRow = { ticker: string; positions?: WireLot[] };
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
  const holdings = new Map<string, TickerPosition[]>();
  for (const { symbol, ...terms } of Object.values(book)) {
    const positions = holdings.get(symbol) ?? [];
    positions.push({ ...terms, broker: "manual" });
    holdings.set(symbol, positions);
  }
  return [...holdings].map(([symbol, positions]) => createTestTicker(symbol, symbol, {
    positions, portfolios: [...new Set(positions.map((lot) => lot.portfolio))],
  }));
}

function ledgerBag(book: Ledger): string[] {
  return Object.values(book).map(({ symbol, ...lot }) => lotKey(symbol, lot)).sort();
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

function holdingsBag(input: WireRow[]): string[] {
  return input.flatMap((row) => (row.positions ?? [])
    .filter((lot) => (lot.broker ?? "manual") === "manual")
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
      isAvailable: () => true,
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

class Device {
  private persistence: AppPersistence;
  private repository: TickerRepository;
  state = createInitialState(createDefaultConfig(":memory:"));
  controller = new CloudSyncController();
  afterSave?: (row: TickerRecord) => Promise<void>;
  beforePush?: () => Promise<void>;
  onRejected?: () => void;

  constructor(readonly name: string, private readonly dbPath: string, private readonly cloud: Cloud) {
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
    const transport = this.cloud.transport(this);
    const contributors = createCoreSyncContributors().map((contributor) => ({ pluginId: "core", contributor }));
    this.controller.setRuntime({
      getState: () => this.state,
      dispatch: (action) => { this.state = appReducer(this.state, action); },
      tickerRepository: repository,
      getContributors: () => contributors,
      getTransport: () => ({ pluginId: "fixture", transport }),
      baselineStore: createSyncBaselineStore(this.persistence.pluginState),
    });
  }

  async write(book: Ledger, imported?: TickerPosition): Promise<void> {
    const next = new Map(rows(book).map((row) => [row.metadata.ticker, row]));
    if (imported) {
      const row = next.get(SYMBOL) ?? createTestTicker(SYMBOL);
      row.metadata.positions.push(imported);
      if (!row.metadata.portfolios.includes(imported.portfolio)) row.metadata.portfolios.push(imported.portfolio);
      next.set(SYMBOL, row);
    }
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

  bag(): string[] {
    return holdingsBag([...this.state.tickers.values()].map((row) => row.metadata));
  }

  async disk(): Promise<string[]> {
    const reader = new TickerRepository(this.persistence.tickers);
    return holdingsBag((await reader.loadAllTickers()).map((row) => row.metadata));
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
  heldForReview = false;

  constructor(dir: string, seed: number) {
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
  async settle(book: Ledger): Promise<string[]> {
    await this.a.sync();
    await this.b.sync();
    const revision = this.cloud.version;
    await this.a.sync();
    await this.b.sync();
    const expected = ledgerBag(book);
    const errors: string[] = [];
    const mismatches = new Map<string, string[]>();
    for (const [site, actual] of [
      ["A view", this.a.bag()], ["A disk", await this.a.disk()],
      ["B view", this.b.bag()], ["B disk", await this.b.disk()],
      ["cloud", holdingsBag(cloudRows(this.cloud.current))],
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

const histories: Record<string, (history: History, seed: number) => Promise<string[]>> = {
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
    await h.agree({});
    // Both buy independently after both accepted the empty contributor.
    const here = { a: h.added };
    const there = { b: h.added };
    await h.a.write(here);
    await h.b.write(there);
    await h.b.sync();
    return expectReview(h, here, there, { ...here, ...there });
  },
  async "concurrent purchases with shared holding"(h) {
    await h.agree(h.shared);
    const here = { ...h.shared, a: h.added };
    const there = { ...h.shared, b: h.peer };
    await h.a.write(here);
    await h.b.write(there);
    await h.b.sync();
    return expectReview(h, here, there, { ...h.shared, a: h.added, b: h.peer });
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
    h.a.configure((config) => brokerConfig(config, 100));
    h.b.configure((config) => brokerConfig(config, 200));
    const here = { edit: { ...h.added, portfolio: BROKER_BOOK } };
    const there = { edit: { ...h.peer, portfolio: BROKER_BOOK } };
    // Two edits to the same inherited lot, without an available common checkpoint.
    await h.a.write(here);
    await h.b.write(there);
    await h.b.sync();
    return expectReview(h, here, there);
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
    // B now reads the explicit empty row as a sale, too.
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
    await h.agree(h.shared);
    const here = { ...h.shared, purchase: h.added };
    await h.a.write(here);
    await h.b.write({});
    await h.b.sync();
    // Event history proves the sale and the independent acquisition.
    // An older payload might also describe an edit/replacement of the sold lot.
    return expectReview(h, here, {}, { purchase: h.added });
  },
  "profile removal, linked receiver": (h) => removedProfile(h, false),
  "profile removal, sanitized receiver": (h) => removedProfile(h, true),
  "rejected push without local edit": (h) => rejectedPush(h, "none"),
  "late edit during pulled-row save": (h) => rejectedPush(h, "save"),
  "late edit on rejected push and restart": (h) => rejectedPush(h, "restart"),
};

async function removedProfile(h: History, sanitized: boolean): Promise<string[]> {
  const owner = sanitized ? h.b : h.a;
  owner.configure((config) => brokerConfig(config, 100));
  const imported = { portfolio: BROKER_BOOK, shares: 103, broker: "ibkr", brokerInstanceId: PROFILE };
  if (sanitized) {
    await h.b.write(h.shared, imported);
    await h.b.sync();
    await h.a.sync();
  } else {
    await h.agree(h.shared, imported);
  }
  const portfolio = h.a.state.config.portfolios.find((entry) => entry.id === BROKER_BOOK);
  assert(portfolio && h.a.state.config.brokerInstances.some((instance) => instance.id === PROFILE));
  assert.equal(portfolio.brokerAccountId, sanitized ? undefined : "demo");
  assert(h.a.state.tickers.get(SYMBOL)?.metadata.positions.some((lot) => lot.broker === "ibkr"));
  const here = { ...h.shared, purchase: { ...h.added, symbol: "MANUAL", portfolio: BROKER_BOOK } };
  const { brokerInstanceId: _local, ...wireImport } = imported;
  await h.a.write(here, sanitized ? wireImport : imported);
  h.b.configure((config) => ({
    ...config, brokerInstances: [], portfolios: config.portfolios.filter((entry) => entry.id !== BROKER_BOOK),
  }));
  await h.b.write(h.shared);
  await h.b.sync();
  assert((h.cloud.current.contributors[CFG]!.payload as AppConfig).brokerInstances.length === 0);
  return expectReview(h, here, h.shared);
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

// Main has no review API. Keep the fixture usable once a candidate exposes its review.
// A paused review counts only if both exact input bags survive and it made no write.
async function expectReview(
  h: History, here: Ledger, there: Ledger, merged?: Ledger, beforeRetry?: { revision: number; config: AppConfig },
): Promise<string[]> {
  const before = beforeRetry ?? { revision: h.cloud.version, config: h.a.state.config };
  if (!beforeRetry) {
    assert.deepEqual(h.a.bag(), ledgerBag(here));
    assert.deepEqual(holdingsBag(cloudRows(h.cloud.current)), ledgerBag(there));
    await h.a.sync();
  }
  const controller: CloudSyncController & { getManualLotConflict?: () => unknown } = h.a.controller;
  const view = show(h.a.bag());
  const disk = show(await h.a.disk());
  const cloud = show(holdingsBag(cloudRows(h.cloud.current)));
  if (controller.getManualLotConflict?.()) {
    if (view === show(ledgerBag(here)) && disk === view && h.cloud.version === before.revision
      && cloud === show(ledgerBag(there))
      && JSON.stringify(h.a.state.config.brokerInstances) === JSON.stringify(before.config.brokerInstances)
      && JSON.stringify(h.a.state.config.portfolios) === JSON.stringify(before.config.portfolios)) {
      h.heldForReview = true;
      return [];
    }
    return ["review visible but input holdings, profile scope or cloud was mutated"];
  }
  if (merged && view === show(ledgerBag(merged))) return h.settle(merged);
  return [
    `no review, A input ${show(ledgerBag(here))}, cloud input ${show(ledgerBag(there))}`,
    `A view ${view}, A disk ${disk}, cloud ${cloud}`,
  ];
}

async function rejectedPush(h: History, late: "none" | "save" | "restart"): Promise<string[]> {
  await h.agree(h.shared);
  const adopted = { initial: h.peer };
  const latest = { initial: { ...h.peer, shares: h.peer.shares + 20 } };
  const unrelated = { side: { ...h.added, symbol: "OTHER" } };
  // Reverting to the original terms during save is still a new edit.
  const edited = { initial: late === "save" ? h.shared.initial! : { ...h.peer, shares: h.peer.shares + 40 } };
  await h.a.write({ ...h.shared, ...unrelated });
  await h.b.write(adopted);
  await h.b.sync();
  let beforeRetry: { revision: number; config: AppConfig } | undefined;
  if (late === "save") {
    h.a.afterSave = async (row) => {
      assert.equal(row.metadata.ticker, SYMBOL);
      assert.deepEqual(h.a.bag(), ledgerBag({ ...adopted, ...unrelated }));
      await h.a.write({ ...edited, ...unrelated });
    };
  }
  h.a.beforePush = async () => {
    await h.b.write(latest);
    await h.b.sync();
    if (late === "restart") await h.a.write({ ...edited, ...unrelated });
    beforeRetry = { revision: h.cloud.version, config: h.a.state.config };
  };
  if (late === "restart") h.a.onRejected = () => h.a.controller.clearRuntime();
  await h.a.sync();
  assert.equal(h.cloud.rejected, 1, "the race must exercise a real CAS rejection");
  if (late === "none") return h.settle({ ...latest, ...unrelated });
  if (late === "restart") {
    await h.a.restart();
    assert.deepEqual(h.a.bag(), ledgerBag({ ...edited, ...unrelated }), "the late edit survived restart before retry");
    await h.a.sync();
  }
  assert(beforeRetry, "the newer peer snapshot must have landed before the rejection");
  return expectReview(h, { ...edited, ...unrelated }, latest, undefined, beforeRetry);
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
let preservedReviews = 0;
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
        if (history.heldForReview) preservedReviews++;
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
console.log(`${failures}/${seeds.length * Object.keys(histories).length} histories failed`);
if (preservedReviews) console.log(`${preservedReviews} histories held both inputs for review; resolution was not exercised`);
process.exitCode = failures ? 1 : 0;
