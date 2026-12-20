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

  constructor(storage?: StorageLike, tickers: readonly TickerRecord[] = []) {
    this.data = new SafeJsonStorage(storage, BROWSER_STORAGE_KEYS.tickers, Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata])), (value): value is StoredTickers => isRecord(value));
  }

  async loadAllTickers(): Promise<TickerRecord[]> {
    return Object.values(this.data.get()).flatMap((metadata) => {
      const ticker = hydrate(metadata);
      return ticker ? [ticker] : [];
    });
  }

  replaceAll(tickers: readonly TickerRecord[]): void {
    this.data.setStrict(Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata])));
  }

  async loadTicker(symbol: string): Promise<TickerRecord | null> {
    const metadata = this.data.get()[normalizeSymbol(symbol)];
    return metadata ? hydrate(metadata) : null;
  }

  private writeTicker(ticker: TickerRecord): void {
    const symbol = normalizeSymbol(ticker.metadata.ticker);
    this.data.set({ ...this.data.readLatest(), [symbol]: ticker.metadata });
  }

  saveTicker(ticker: TickerRecord, snapshot?: TickerSaveExpectation): Promise<void> {
    const symbol = normalizeSymbol(ticker.metadata.ticker);
    return runTickerWrite(this, symbol, () => {
      const current = this.data.readLatest();
      if (createOnlyScope(snapshot)) {
        if (Object.hasOwn(current, symbol)) throw tickerAlreadyExists(symbol);
        const saved = Object.values(current).flatMap((metadata) => {
          const row = hydrate(metadata);
          return row ? [row] : [];
        });
        if (createOnlyTickerConflict(ticker, saved, snapshot)) throw tickerAlreadyExists(symbol);
        this.data.set({ ...current, [symbol]: ticker.metadata });
        return;
      }
      const base = tickerSaveSnapshot(snapshot);
      if (!base) {
        this.data.set({ ...current, [symbol]: ticker.metadata });
        return;
      }
      if (normalizeSymbol(base.metadata.ticker) !== symbol) throw new Error("Ticker snapshot mismatch");
      const stored = current[symbol];
      if (!stored) return;
      this.data.set({ ...current, [symbol]: mergeTicker(stored, base.metadata, ticker.metadata) });
    });
  }

  createTicker(metadata: TickerMetadata): Promise<TickerRecord> {
    const ticker = { metadata };
    return runTickerWrite(this, metadata.ticker, () => {
      this.writeTicker(ticker);
      return ticker;
    });
  }

  deleteTicker(symbol: string): Promise<void> {
    return runTickerWrite(this, symbol, () => {
      const tickers = { ...this.data.readLatest() };
      delete tickers[normalizeSymbol(symbol)];
      this.data.set(tickers);
    });
  }
}
