import { verificationRows } from "./ticker-verification";
import { checkListingTarget, resolveListingCreation, resolveListingEdit, type ListingState } from "../tickers/collection-ownership";
import { logFailure } from "../utils/log-failure";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { hydrateTickerMetadata } from "../tickers/metadata";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { BROWSER_STORAGE_KEYS, SafeJsonStorage, type StorageLike } from "./json-storage";
import { isRecord } from "../utils/guards";
import {
  readTickerSnapshot,
  runTickerWrite,
  tickerAlreadyExists,
  listingEditConflict,
  type TickerSaveExpectation,
} from "./ticker-writes";

type StoredTickers = Record<string, TickerMetadata>;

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

export class JsonTickerRepository implements AppTickerRepositoryPort {
  private readonly data: SafeJsonStorage<StoredTickers>;

  constructor(private readonly storage?: StorageLike, tickers: readonly TickerRecord[] = []) {
    const initial = Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata]));
    this.data = new SafeJsonStorage(storage, BROWSER_STORAGE_KEYS.tickers, initial,
      (value): value is StoredTickers => isRecord(value), "lazy");
  }

  async loadAllTickers(mode?: "snapshot", keys?: readonly string[]): Promise<TickerRecord[]> {
    if (mode === "snapshot") {
      const stored = await readTickerSnapshot(this, () => this.data.readLatest("strict"));
      return [...verificationRows(Object.entries(stored), keys).rows.values()];
    }
    const rows = this.data.readLatest();
    return Object.values(rows).flatMap((metadata) => {
      const ticker = hydrate(metadata);
      return ticker ? [ticker] : [];
    });
  }

  replaceAll(tickers: readonly TickerRecord[]): void | Promise<void> {
    const write = this.withWriteLock(() => {
      this.data.setStrict(Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata])));
    });
    if (write) return runTickerWrite(this, [], () => write);
  }

  async loadTicker(symbol: string): Promise<TickerRecord | null> {
    const metadata = this.data.readLatest()[normalizeSymbol(symbol)];
    return metadata ? hydrate(metadata) : null;
  }

  // One JSON document holds every ticker, so all tabs and symbols share
  // a lock from the fresh read through the synchronous storage write.
  private withWriteLock<T>(write: () => T, requireLock = false): T | Promise<T> {
    const locks = this.storage && globalThis.navigator?.locks;
    if (locks) return locks.request(BROWSER_STORAGE_KEYS.tickers, write);
    // Memory stores are synchronous. A browser without Web Locks cannot
    // guarantee a conditional write across tabs.
    if (requireLock && typeof Storage !== "undefined" && this.storage instanceof Storage) {
      throw new Error("Saving a listing safely requires browser storage locks.");
    }
    return write();
  }

  saveTicker(ticker: TickerRecord): Promise<void>;
  saveTicker(ticker: TickerRecord, snapshot: TickerSaveExpectation, getState: ListingState): Promise<TickerRecord | void>;
  saveTicker(ticker: TickerRecord, snapshot?: TickerSaveExpectation, getState?: ListingState): Promise<TickerRecord | void> {
    const symbol = normalizeSymbol(ticker.metadata.ticker);
    return runTickerWrite(this, symbol, () => this.withWriteLock(() => {
      if (!snapshot) {
        // Ordinary writes retain the in-memory fallback on quota failure.
        this.data.set({ ...this.data.readLatest(), [symbol]: ticker.metadata });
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
        return;
      }
      const metadata = resolveListingEdit(stored, ticker, snapshot);
      if (!metadata) throw listingEditConflict(symbol);
      const saved = { metadata: hydrateTickerMetadata(metadata as unknown as Record<string, unknown>) };
      this.data.setStrict({ ...current, [symbol]: metadata });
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
      const tickers = { ...this.data.readLatest() };
      delete tickers[normalizeSymbol(symbol)];
      this.data.set(tickers);
    }));
  }
}
