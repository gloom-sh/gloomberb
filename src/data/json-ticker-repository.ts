import { verificationRows } from "./ticker-verification";
import { checkListingTarget, resolveListingCreation, resolveListingEdit, type ListingState } from "../tickers/collection-ownership";
import { logFailure } from "../utils/log-failure";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { hydrateTickerMetadata } from "../tickers/metadata";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { BROWSER_STORAGE_KEYS, SafeJsonStorage, type StorageLike } from "./json-storage";
import { isRecord } from "../utils/guards";
import { serializeJson } from "./sqlite/json";
import { mergeTickerRow } from "./ticker-repository";
import {
  hasPendingTickerWrite,
  readTickerSnapshot,
  runTickerWrite,
  tickerAlreadyExists,
  listingEditConflict,
  type TickerSaveExpectation,
} from "./ticker-writes";

type StoredTickers = Record<string, TickerMetadata>;

/** What the user puts a listing in. */
const NO_HOLDINGS = { portfolios: [], watchlists: [], positions: [], tags: [], broker_contracts: [], custom: {} } satisfies Partial<TickerMetadata>;

function normalizeSymbol(symbol: string): string {
  return symbol.trim().toUpperCase();
}

function hydrate(metadata: TickerMetadata): TickerRecord | null {
  try {
    return { metadata: hydrateTickerMetadata(metadata as unknown as Record<string, unknown>) };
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
    const deleted = [...this.copies].filter(([symbol]) => !Object.hasOwn(stored, symbol) && !hasPendingTickerWrite(this, symbol));
    for (const [symbol] of deleted) this.copies.delete(symbol);
    return deleted.map(([, copy]) => (JSON.parse(copy) as TickerMetadata).ticker);
  }

  private read(symbol: string, metadata: TickerMetadata): TickerRecord | null {
    const ticker = hydrate(metadata);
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

  replaceAll(tickers: readonly TickerRecord[]): void | Promise<void> {
    const write = this.withWriteLock(() => {
      const rows = Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata]));
      this.data.setStrict(rows);
      this.copyAll(rows);
    });
    if (write) return runTickerWrite(this, [], () => write);
  }

  async loadTicker(symbol: string): Promise<TickerRecord | null> {
    const key = normalizeSymbol(symbol);
    const metadata = this.data.readLatest()[key];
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

  /** Saves what this tab changed in the row over what another has saved in it since. */
  private writeTicker(symbol: string, metadata: TickerMetadata): void {
    const rows = this.data.readLatest();
    const stored = Object.hasOwn(rows, symbol) ? serializeJson(rows[symbol]) : null;
    // A listing another tab saved before this one read it is added to, not replaced.
    const base = this.copies.get(symbol) ?? (stored === null ? undefined : serializeJson({ ...rows[symbol], ...NO_HOLDINGS }));
    const row = mergeTickerRow(metadata, base, stored);
    if (!row) return;
    this.data.set({ ...rows, [symbol]: row });
    this.copies.set(symbol, serializeJson(metadata));
  }

  saveTicker(ticker: TickerRecord): Promise<void>;
  saveTicker(ticker: TickerRecord, snapshot: TickerSaveExpectation, getState: ListingState): Promise<TickerRecord | void>;
  saveTicker(ticker: TickerRecord, snapshot?: TickerSaveExpectation, getState?: ListingState): Promise<TickerRecord | void> {
    const symbol = normalizeSymbol(ticker.metadata.ticker);
    return runTickerWrite(this, symbol, () => this.withWriteLock(() => {
      if (!snapshot) {
        // Ordinary writes retain the in-memory fallback on quota failure.
        this.writeTicker(symbol, ticker.metadata);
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
        return;
      }
      const metadata = resolveListingEdit(stored, ticker, snapshot);
      if (!metadata) throw listingEditConflict(symbol);
      const saved = { metadata: hydrateTickerMetadata(metadata as unknown as Record<string, unknown>) };
      this.data.setStrict({ ...current, [symbol]: metadata });
      this.copies.set(symbol, serializeJson(metadata));
      return saved;
    }, !!snapshot));
  }

  async createTicker(metadata: TickerMetadata): Promise<TickerRecord> {
    const ticker = { metadata };
    await this.saveTicker(ticker);
    return ticker;
  }

  deleteTicker(symbol: string): Promise<void> {
    return runTickerWrite(this, symbol, () => this.withWriteLock(() => {
      const key = normalizeSymbol(symbol);
      const tickers = { ...this.data.readLatest() };
      delete tickers[key];
      this.data.set(tickers);
      this.copies.delete(key);
    }));
  }
}
