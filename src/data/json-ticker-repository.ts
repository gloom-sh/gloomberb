import { verificationRows } from "./ticker-verification";
import { checkListingTarget, resolveListingCreation, resolveListingEdit, type ListingState } from "../tickers/collection-ownership";
import { logFailure } from "../utils/log-failure";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { hydrateTickerMetadata, readStoredTicker } from "../tickers/metadata";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { BROWSER_STORAGE_KEYS, SafeJsonStorage, type StorageLike } from "./json-storage";
import { isRecord } from "../utils/guards";
import { sameProfileJson } from "./profile-merge";
import { serializeJson } from "./sqlite/json";
import { isReadable, mergeTickerRow } from "./ticker-repository";
import {
  hasPendingTickerWrite,
  readTickerSnapshot,
  runTickerWrite,
  tickerAlreadyExists,
  listingEditConflict,
  UnreadableTickerError,
  type StoredTickerKeys,
  type TickerSaveExpectation,
} from "./ticker-writes";

type StoredTickers = Record<string, TickerMetadata>;

/** What the user puts a listing in. */
const NO_HOLDINGS = { portfolios: [], watchlists: [], positions: [], tags: [], broker_contracts: [], custom: {} } satisfies Partial<TickerMetadata>;

/** The row to save for `metadata`, built on `base`, over the one stored now; null when that one was deleted since. */
function mergeRow(metadata: TickerMetadata, base: string | undefined, stored: TickerMetadata | undefined): TickerMetadata | null {
  // A listing another tab saved before this one read it is added to, not replaced.
  const from = base ?? (stored && serializeJson({ ...stored, ...NO_HOLDINGS }));
  return mergeTickerRow(metadata, from, stored ? serializeJson(stored) : null);
}

/** `current`, which was saved last, with the rows an earlier save changed. A row either deleted stays deleted. */
export function mergeTickerRows(before: StoredTickers, after: StoredTickers, current: StoredTickers): StoredTickers {
  const merged = { ...current };
  for (const symbol of Object.keys({ ...before, ...after })) {
    const [was, now] = [before[symbol], after[symbol]];
    if (sameProfileJson(was, now)) continue;
    const last = current[symbol];
    const row = last && now ? mergeRow(last, was && serializeJson(was), now) : was ? null : now;
    if (row) merged[symbol] = row;
    else delete merged[symbol];
  }
  return merged;
}

function normalizeSymbol(symbol: string): string {
  return symbol.trim().toUpperCase();
}

function hydrate(metadata: TickerMetadata): TickerRecord | null {
  try {
    return { metadata: readStoredTicker(metadata) };
  } catch (error) {
    logFailure("data.json-ticker-repository", "Hydrating a stored ticker failed")(error);
    return null;
  }
}

/** Every open browser tab writes the one document, as every program on a profile writes its database (`TickerRepository`). */
export class JsonTickerRepository implements AppTickerRepositoryPort {
  private readonly data: SafeJsonStorage<StoredTickers>;
  /** Each row as this tab last read or saved it, as JSON: what its next save of the row is compared with. */
  private readonly copies = new Map<string, string>();
  /** The rows this tab read or saved, as the app holds them: any other it holds has an edit not saved yet. */
  private readonly saved = new WeakSet<TickerRecord>();
  /** How many times every row was replaced: a write asked for before one belongs to what is gone. */
  private replacements = 0;

  constructor(private readonly storage?: StorageLike, tickers: readonly TickerRecord[] = []) {
    const initial = Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata]));
    this.data = new SafeJsonStorage(storage, BROWSER_STORAGE_KEYS.tickers, initial,
      (value): value is StoredTickers => isRecord(value), "lazy");
    this.copyAll(initial);
  }

  private copyAll(tickers: StoredTickers): void {
    this.copies.clear();
    for (const [symbol, metadata] of Object.entries(tickers)) this.copies.set(symbol, serializeJson(metadata));
  }

  /** Changes when a read finds another tab's write. */
  changesElsewhere(): number {
    this.data.readLatest();
    return this.data.changesElsewhere;
  }

  /** The rows this tab held that another one deleted, for the app to drop; added again after, one is a new row. */
  takeRowsDeletedElsewhere(): string[] {
    const stored = this.data.readLatest();
    // A browser that cleared its data deleted no listing.
    if (!this.data.isStored()) return [];
    const deleted = [...this.copies].filter(([symbol]) => !Object.hasOwn(stored, symbol) && !hasPendingTickerWrite(this, symbol));
    for (const [symbol] of deleted) this.copies.delete(symbol);
    return deleted.map(([, copy]) => (JSON.parse(copy) as TickerMetadata).ticker);
  }

  private read(symbol: string, metadata: TickerMetadata): TickerRecord | null {
    const ticker = hydrate(metadata);
    if (ticker) this.saved.add(ticker);
    if (ticker && !hasPendingTickerWrite(this, symbol)) this.copies.set(symbol, serializeJson(metadata));
    return ticker;
  }

  async loadAllTickers(mode?: "snapshot", keys?: readonly string[]): Promise<TickerRecord[]> {
    if (mode === "snapshot") {
      const stored = await readTickerSnapshot(this, () => this.data.readLatest("strict"));
      return [...verificationRows(Object.entries(stored), keys).rows.values()];
    }
    return Object.entries(this.data.readLatest()).flatMap(([symbol, metadata]) => {
      const ticker = this.read(symbol, metadata);
      return ticker ? [ticker] : [];
    });
  }

  /** Every row's key, one this tab could not read included. */
  async storedTickers(): Promise<StoredTickerKeys> {
    const rows = Object.entries(this.data.readLatest());
    return { symbols: rows.map(([symbol]) => symbol), unread: Object.fromEntries(rows.flatMap(([symbol, stored]) => (
      this.copies.has(symbol) || hasPendingTickerWrite(this, symbol) || isReadable(() => readStoredTicker(stored)) ? [] : [[symbol, serializeJson(stored)]]
    ))) };
  }

  /** Whether a load finds the rows as a whole, however many: a new browser has none yet. */
  hasStoredRows(): boolean {
    return this.data.isStored();
  }

  /** Storage had no room for the latest rows: closing the page loses them. */
  hasUnsavedRows(): boolean {
    return this.data.isUnsaved;
  }

  async loadAllWithEdits(held: Iterable<TickerRecord>): Promise<TickerRecord[]> {
    const rows = { ...this.data.readLatest() };
    for (const ticker of held) {
      if (this.saved.has(ticker)) continue;
      const symbol = normalizeSymbol(ticker.metadata.ticker);
      const row = mergeRow(ticker.metadata, this.copies.get(symbol), rows[symbol]);
      if (row) rows[symbol] = row;
    }
    return Object.values(rows).flatMap((metadata) => hydrate(metadata) ?? []);
  }

  /** Replaces every row together with the config `saveConfig` writes: when either is refused, both stay as they were. */
  replaceAll(tickers: readonly TickerRecord[], saveConfig: () => Promise<void> = async () => {}): Promise<void> {
    const rows = Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata]));
    return runTickerWrite(this, [], async () => {
      const unstage = this.storage?.stage?.(BROWSER_STORAGE_KEYS.tickers, JSON.stringify(rows));
      try {
        if (!unstage) await this.withWriteLock(() => { this.data.setStrict(rows); });
        await saveConfig();
      } finally {
        unstage?.();
      }
      this.replacements += 1;
      if (unstage) this.data.replaced(rows);
      this.copyAll(rows);
      for (const ticker of tickers) this.saved.add(ticker);
    });
  }

  async loadTicker(symbol: string): Promise<TickerRecord | null> {
    return this.readOne(this.data.readLatest(), symbol);
  }

  async loadTickers(symbols: readonly string[]): Promise<TickerRecord[]> {
    const stored = this.data.readLatest();
    return symbols.flatMap((symbol) => this.readOne(stored, symbol) ?? []);
  }

  private readOne(stored: StoredTickers, symbol: string): TickerRecord | null {
    const key = normalizeSymbol(symbol);
    const metadata = stored[key];
    if (metadata) return this.read(key, metadata);
    if (!hasPendingTickerWrite(this, key)) this.copies.delete(key);
    return null;
  }

  // One JSON document holds every ticker, so all tabs and symbols share
  // a lock from the fresh read through the synchronous storage write.
  private withWriteLock<T>(write: () => T, requireLock = false): T | Promise<T> {
    const locks = this.storage && globalThis.navigator?.locks;
    if (locks) return locks.request(BROWSER_STORAGE_KEYS.tickers, write);
    // Memory stores are synchronous. A browser without Web Locks cannot
    // guarantee a conditional write across tabs.
    if (requireLock && this.storage?.shared) {
      throw new Error("Saving a listing safely requires browser storage locks.");
    }
    return write();
  }

  /** A write of the rows there are now: one that only gets its turn after they were all replaced is refused. */
  private writeRows<T>(symbol: string, write: () => T, requireLock?: boolean): Promise<T> {
    const { replacements } = this;
    return runTickerWrite(this, symbol, () => this.withWriteLock(() => {
      if (replacements !== this.replacements) throw new Error(`The saved listings were replaced before ${symbol} was saved.`);
      return write();
    }, requireLock));
  }

  /** Saves what this tab changed in the row over what another has saved in it since. */
  private writeTicker(symbol: string, ticker: TickerRecord): void {
    const { metadata } = ticker;
    const rows = this.data.readLatest();
    const [base, stored] = [this.copies.get(symbol), Object.hasOwn(rows, symbol) ? rows[symbol] : undefined];
    if (base === undefined && stored !== undefined && !isReadable(() => readStoredTicker(stored))) throw new UnreadableTickerError([symbol]);
    this.saved.add(ticker);
    const row = mergeRow(metadata, base, stored);
    if (!row) return;
    this.data.set({ ...rows, [symbol]: row });
    this.copies.set(symbol, serializeJson(metadata));
  }

  saveTicker(ticker: TickerRecord): Promise<void>;
  saveTicker(ticker: TickerRecord, snapshot: TickerSaveExpectation, getState: ListingState): Promise<TickerRecord | void>;
  saveTicker(ticker: TickerRecord, snapshot?: TickerSaveExpectation, getState?: ListingState): Promise<TickerRecord | void> {
    const symbol = normalizeSymbol(ticker.metadata.ticker);
    return this.writeRows(symbol, () => {
      if (!snapshot) {
        // Ordinary writes retain the in-memory fallback on quota failure.
        this.writeTicker(symbol, ticker);
        return;
      }
      const current = this.data.readLatest("strict");
      const stored = verificationRows(Object.entries(current), [symbol, snapshot.choice.key]);
      checkListingTarget(snapshot, getState!, stored.rows);
      if ("createOnly" in snapshot) {
        if (Object.hasOwn(current, symbol) || !resolveListingCreation(stored.rows, ticker, snapshot)) {
          throw tickerAlreadyExists(symbol);
        }
        this.data.setStrict({ ...current, [symbol]: ticker.metadata });
        this.copies.set(symbol, serializeJson(ticker.metadata));
        this.saved.add(ticker);
        return;
      }
      const metadata = resolveListingEdit(stored, ticker, snapshot);
      if (!metadata) throw listingEditConflict(symbol);
      const saved = { metadata: hydrateTickerMetadata(metadata as unknown as Record<string, unknown>) };
      this.data.setStrict({ ...current, [symbol]: metadata });
      this.copies.set(symbol, serializeJson(metadata));
      this.saved.add(saved);
      return saved;
    }, !!snapshot);
  }

  async createTicker(metadata: TickerMetadata): Promise<TickerRecord> {
    const ticker = { metadata };
    await this.saveTicker(ticker);
    return ticker;
  }

  deleteTicker(symbol: string): Promise<void> {
    return this.writeRows(symbol, () => {
      const key = normalizeSymbol(symbol);
      const tickers = { ...this.data.readLatest() };
      delete tickers[key];
      this.data.set(tickers);
      this.copies.delete(key);
    });
  }
}
