import type { TickerRepository } from "../data/ticker-repository";
import { loadTickerRows } from "../data/ticker-writes";
import type { TickerMetadata, TickerRecord } from "../types/ticker";

export type TickerSource = Pick<TickerRepository, "loadTicker" | "loadAllTickers" | "saveTicker"> & Partial<Pick<TickerRepository, "saveTickers" | "loadTickers">>;

/**
 * A ticker store that keeps a command's changes in memory until `commit`,
 * which saves them in one write. A command that adds hundreds of symbols reads
 * its own changes back while it works and writes once at the end, so the app
 * sharing the database is never held up by a write per symbol.
 */
export class StagedTickerRepository {
  private readonly staged = new Map<string, TickerRecord>();
  private saved: Promise<TickerRecord[]> | null = null;
  /** Each row as this store last read it by its key, for `discardOutdated`. */
  private readonly read = new Map<string, string>();

  constructor(
    private readonly base: TickerSource,
    private snapshot?: ReadonlyMap<string, TickerRecord>,
  ) {}

  async loadTicker(symbol: string): Promise<TickerRecord | null> {
    const staged = this.staged.get(symbol);
    if (staged) return staged;
    if (this.snapshot) return this.snapshot.get(symbol) ?? null;
    const saved = await this.base.loadTicker(symbol);
    if (saved) this.remember(saved);
    return saved;
  }

  async loadTickers(symbols: readonly string[]): Promise<TickerRecord[]> {
    const { base, snapshot, staged } = this;
    const rest = snapshot ? [] : symbols.filter((symbol) => !staged.has(symbol));
    const stored = new Map((await loadTickerRows(base, rest)).map((row) => [row.metadata.ticker, row]));
    for (const row of stored.values()) this.remember(row);
    return symbols.flatMap((symbol) => staged.get(symbol) ?? snapshot?.get(symbol) ?? stored.get(symbol) ?? []);
  }

  private remember({ metadata }: TickerRecord): void {
    this.read.set(metadata.ticker, JSON.stringify(metadata));
  }

  async loadAllTickers(mode?: "snapshot", keys?: readonly string[]): Promise<TickerRecord[]> {
    const rows = this.snapshot ? [...this.snapshot.values()]
      : mode === "snapshot" ? await this.base.loadAllTickers(mode, keys)
      : await (this.saved ??= this.base.loadAllTickers());
    const merged = new Map(rows.map((ticker) => [ticker.metadata.ticker, ticker] as const));
    for (const [symbol, ticker] of this.staged) merged.set(symbol, ticker);
    return [...merged.values()];
  }

  async saveTicker(ticker: TickerRecord): Promise<void> {
    this.staged.set(ticker.metadata.ticker, ticker);
  }

  async createTicker(metadata: TickerMetadata): Promise<TickerRecord> {
    const ticker: TickerRecord = { metadata };
    await this.saveTicker(ticker);
    return ticker;
  }

  /** Drops what the command staged for a ticker, so the commit leaves it as it was. */
  discard(symbol: string): void {
    this.staged.delete(symbol);
  }

  /**
   * Drops the staged copy of every row that was saved again or deleted since it was read here, so the commit keeps
   * that later change: in the app another pane, a sync or a broker writes rows while a list is looked up. Returns
   * their keys.
   */
  async discardOutdated(): Promise<Set<string>> {
    const outdated = new Set<string>();
    for (const symbol of [...this.staged.keys()]) {
      const saved = await this.base.loadTicker(symbol);
      if ((saved ? JSON.stringify(saved.metadata) : undefined) === this.read.get(symbol)) continue;
      this.staged.delete(symbol);
      outdated.add(symbol);
    }
    return outdated;
  }

  async deleteTicker(): Promise<void> {
    throw new Error("A staged ticker store does not delete tickers.");
  }

  /** Writes every staged ticker at once. */
  async commit(): Promise<void> {
    const tickers = [...this.staged.values()];
    if (tickers.length === 0) return;
    if (this.base.saveTickers) await this.base.saveTickers(tickers);
    else for (const ticker of tickers) await this.base.saveTicker(ticker);
    this.staged.clear();
    this.snapshot = undefined;
    this.saved = null;
  }
}
