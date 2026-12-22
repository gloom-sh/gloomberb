import { logFailure } from "../utils/log-failure";
import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { hydrateTickerMetadata } from "../tickers/metadata";
import type { TickerMetadata, TickerRecord } from "../types/ticker";
import { BROWSER_STORAGE_KEYS, SafeJsonStorage, type StorageLike } from "./json-storage";
import { isRecord } from "../utils/guards";
import { serializeJson } from "./sqlite/json";
import { mergeTickerRow } from "./ticker-repository";
import { hasPendingTickerWrite, runTickerWrite } from "./ticker-writes";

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

  constructor(storage?: StorageLike, tickers: readonly TickerRecord[] = []) {
    this.data = new SafeJsonStorage(storage, BROWSER_STORAGE_KEYS.tickers, Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata])), (value): value is StoredTickers => isRecord(value));
    this.copyAll();
  }

  private copyAll(): void {
    this.copies.clear();
    for (const [symbol, metadata] of Object.entries(this.data.get())) this.copies.set(symbol, serializeJson(metadata));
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

  async loadAllTickers(): Promise<TickerRecord[]> {
    return Object.entries(this.data.readLatest()).flatMap(([symbol, metadata]) => {
      const ticker = this.read(symbol, metadata);
      return ticker ? [ticker] : [];
    });
  }

  replaceAll(tickers: readonly TickerRecord[]): void {
    this.data.setStrict(Object.fromEntries(tickers.map((ticker) => [normalizeSymbol(ticker.metadata.ticker), ticker.metadata])));
    this.copyAll();
  }

  async loadTicker(symbol: string): Promise<TickerRecord | null> {
    const key = normalizeSymbol(symbol);
    const metadata = this.data.readLatest()[key];
    if (metadata) return this.read(key, metadata);
    if (!hasPendingTickerWrite(this, key)) this.copies.delete(key);
    return null;
  }

  private writeTicker(ticker: TickerRecord): void {
    const symbol = normalizeSymbol(ticker.metadata.ticker);
    const rows = this.data.readLatest();
    const stored = Object.hasOwn(rows, symbol) ? serializeJson(rows[symbol]) : null;
    // A listing another tab saved before this one read it is added to, not replaced.
    const base = this.copies.get(symbol) ?? (stored === null ? undefined : serializeJson({ ...ticker.metadata, ...NO_HOLDINGS }));
    const row = mergeTickerRow(ticker.metadata, base, stored);
    if (!row) return;
    this.data.set({ ...rows, [symbol]: row });
    this.copies.set(symbol, serializeJson(ticker.metadata));
  }

  saveTicker(ticker: TickerRecord): Promise<void> {
    return runTickerWrite(this, ticker.metadata.ticker, () => this.writeTicker(ticker));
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
      const key = normalizeSymbol(symbol);
      const { [key]: _deleted, ...tickers } = this.data.readLatest();
      this.data.set(tickers);
      this.copies.delete(key);
    });
  }
}
