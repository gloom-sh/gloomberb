import { logFailure } from "../utils/log-failure";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { hydrateTickerMetadata } from "../tickers/metadata";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { BROWSER_STORAGE_KEYS, SafeJsonStorage, type StorageLike } from "./json-storage";
import { isRecord } from "../utils/guards";
import { applyProfileEdits, diffProfile, type ProfileJson } from "./profile-merge";
import { serializeJson } from "./sqlite/json";
import {
  createOnlyScope,
  createOnlyTickerConflict,
  runTickerWrite,
  tickerAlreadyExists,
  tickerSaveSnapshot,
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

function mergeTicker(stored: TickerMetadata, base: TickerMetadata, mine: TickerMetadata): TickerMetadata {
  const baseJson = serializeJson(base);
  const storedJson = serializeJson(stored);
  const mineJson = serializeJson(mine);
  if (storedJson === baseJson || storedJson === mineJson) return mine;
  try {
    const edits = diffProfile(JSON.parse(baseJson) as ProfileJson, JSON.parse(storedJson) as ProfileJson);
    return applyProfileEdits(JSON.parse(mineJson) as ProfileJson, edits) as unknown as TickerMetadata;
  } catch (error) {
    logFailure("data.json-ticker-repository", "Reading a ticker row another tab changed failed")(error);
    return mine;
  }
}

export class JsonTickerRepository implements AppTickerRepositoryPort {
  private readonly data: SafeJsonStorage<StoredTickers>;

  constructor(private readonly storage?: StorageLike, tickers: readonly TickerRecord[] = []) {
    const initial = Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata]));
    this.data = new SafeJsonStorage(storage, BROWSER_STORAGE_KEYS.tickers, initial,
      (value): value is StoredTickers => isRecord(value), "lazy");
  }

  async loadAllTickers(): Promise<TickerRecord[]> {
    return Object.values(this.data.readLatest()).flatMap((metadata) => {
      const ticker = hydrate(metadata);
      return ticker ? [ticker] : [];
    });
  }

  replaceAll(tickers: readonly TickerRecord[]): void | Promise<void> {
    return this.withWriteLock(() => {
      this.data.setStrict(Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata])));
    });
  }

  async loadTicker(symbol: string): Promise<TickerRecord | null> {
    const metadata = this.data.readLatest()[normalizeSymbol(symbol)];
    return metadata ? hydrate(metadata) : null;
  }

  // One JSON document holds every ticker, so all tabs and symbols share
  // a lock from the fresh read through the synchronous storage write.
  private withWriteLock(write: () => void, requireLock = false): void | Promise<void> {
    const locks = this.storage && globalThis.navigator?.locks;
    if (locks) return locks.request(BROWSER_STORAGE_KEYS.tickers, write);
    // Memory stores are synchronous. A browser without Web Locks cannot
    // guarantee a conditional create across tabs.
    if (requireLock && typeof Storage !== "undefined" && this.storage instanceof Storage) {
      throw new Error("Creating a listing safely requires browser storage locks.");
    }
    return write();
  }

  saveTicker(ticker: TickerRecord, snapshot?: TickerSaveExpectation): Promise<void> {
    const symbol = normalizeSymbol(ticker.metadata.ticker);
    const createOnly = !!createOnlyScope(snapshot);
    return runTickerWrite(this, symbol, () => this.withWriteLock(() => {
      const current = this.data.readLatest("strict");
      if (createOnly) {
        if (Object.hasOwn(current, symbol)) throw tickerAlreadyExists(symbol);
        const saved = Object.values(current).flatMap((metadata) => {
          const row = hydrate(metadata);
          return row ? [row] : [];
        });
        if (createOnlyTickerConflict(ticker, saved, snapshot)) throw tickerAlreadyExists(symbol);
      }
      const base = tickerSaveSnapshot(snapshot);
      if (base && normalizeSymbol(base.metadata.ticker) !== symbol) throw new Error("Ticker snapshot mismatch");
      const stored = current[symbol];
      if (base && !stored) return;
      const metadata = base && stored ? mergeTicker(stored, base.metadata, ticker.metadata) : ticker.metadata;
      this.data.setStrict({ ...current, [symbol]: metadata });
    }, createOnly));
  }

  async createTicker(metadata: TickerMetadata): Promise<TickerRecord> {
    const ticker = { metadata };
    await this.saveTicker(ticker);
    return ticker;
  }

  deleteTicker(symbol: string): Promise<void> {
    return runTickerWrite(this, symbol, () => this.withWriteLock(() => {
      const tickers = { ...this.data.readLatest("strict") };
      delete tickers[normalizeSymbol(symbol)];
      this.data.setStrict(tickers);
    }));
  }
}
