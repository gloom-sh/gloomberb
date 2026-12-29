import { verificationRows } from "./ticker-verification";
import { checkListingTarget, resolveListingCreation, resolveListingEdit, type ListingState } from "../tickers/collection-ownership";
import { logFailure } from "../utils/log-failure";
import type { TickerRecord, TickerMetadata, TickerPosition } from "../types/ticker";
import type { ResolvedTickerRow, StoredTickerRecord, TickerStore } from "./ticker-store";
import { readStoredTicker } from "../tickers/metadata";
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
import { serializeJson } from "./sqlite/json";
import { applyProfileEdits, diffProfile, sameProfileJson, type ProfileJson } from "./profile-merge";

function parseTickerMetadata(json: string): TickerMetadata {
  return readStoredTicker(JSON.parse(json));
}

export function isReadable(read: () => unknown): boolean {
  try {
    read();
    return true;
  } catch {
    // Intentional ignore: loading the row logs why.
    return false;
  }
}

function verifiedRows(rows: readonly StoredTickerRecord[], keys?: readonly string[]) {
  return verificationRows(rows.map(row => [row.symbol, row.metadata] as const), keys, JSON.parse);
}

/**
 * Lots carry no id, so a list of them merges whole: one list per portfolio keeps an edit to another's. They stand in
 * the order of the side that changed it.
 */
function mergeLots(base: TickerPosition[], stored: TickerPosition[], mine: TickerPosition[]): TickerPosition[] {
  const merged = new Map([...new Set([...stored, ...mine].map((lot) => lot.portfolio))].map((portfolio) => {
    const lotsIn = (lots: TickerPosition[]) => lots.filter((lot) => lot.portfolio === portfolio);
    return [portfolio, lotsIn(sameProfileJson(lotsIn(mine), lotsIn(base)) ? stored : mine)];
  }));
  const inOrderOfBase = mine.length === base.length && mine.every((lot, index) => lot.portfolio === base[index]!.portfolio);
  const placed = (inOrderOfBase ? stored : mine).flatMap((lot) => merged.get(lot.portfolio)!.splice(0, 1));
  return [...placed, ...[...stored, ...mine].filter((lot) => merged.get(lot.portfolio)!.includes(lot))];
}

/**
 * What a save of `metadata` writes, given the copy it was built on (`base`, none for a row this program has
 * not read) and the row as it is stored now, both as JSON. Null when another program deleted the row since.
 */
export function mergeTickerRow(metadata: TickerMetadata, base: string | undefined, stored: string | null): TickerMetadata | null {
  if (base === undefined) return metadata;
  if (stored === null) return null;
  const mine = serializeJson(metadata);
  if (stored === base || stored === mine) return metadata;
  try {
    const lots = (row: string) => parseTickerMetadata(row).positions;
    const rest = (row: string) => ({ ...JSON.parse(row) as Record<string, ProfileJson>, positions: [] });
    const merged = applyProfileEdits<ProfileJson>(rest(mine), diffProfile(rest(base), rest(stored))) as unknown as TickerMetadata;
    return { ...merged, positions: mergeLots(lots(base), lots(stored), lots(mine)) };
  } catch (error) {
    logFailure("data.ticker-repository", "Reading a ticker row another program changed failed")(error);
    return metadata;
  }
}

/**
 * Ticker rows are shared like config.json: a `gloom watchlist add` or `portfolio position set` run
 * beside the app writes the row the app holds a copy of, and another copy of the app (the desktop app beside the terminal one) can delete a row in its cleanup.
 */
export class TickerRepository {
  /** Each row as this program's copy of it was read or last saved, by symbol: what the next save of it is compared with. */
  private readonly copies = new Map<string, string>();
  /** Rows this program holds a copy of that a read of every row found gone: another program deleted them. */
  private readonly goneElsewhere = new Set<string>();

  constructor(private readonly tickers: TickerStore) {}

  /** Changes when another program commits to the database (see `TickerStore.changesElsewhere`). */
  changesElsewhere(): number | null {
    return this.tickers.changesElsewhere();
  }

  /** A verification snapshot is never adopted as the app's copy or as evidence of a deletion. */
  async loadAllTickers(mode?: "snapshot", keys?: readonly string[]): Promise<TickerRecord[]> {
    if (mode === "snapshot") {
      const stored = await readTickerSnapshot(this, () => this.tickers.getAll(mode), () => this.tickers.pendingWrites());
      return [...verifiedRows(stored, keys).rows.values()];
    }
    const rows = this.tickers.getAll();
    // A row this program holds a copy of that is gone was deleted elsewhere, whoever wrote it last.
    const present = new Set(rows.map((row) => row.symbol));
    for (const symbol of this.copies.keys()) {
      if (!present.has(symbol) && !this.writing(symbol)) this.goneElsewhere.add(symbol);
    }
    return rows.flatMap((row) => {
      try {
        const record = { metadata: parseTickerMetadata(row.metadata) };
        this.noteRead(row.symbol, row.metadata);
        return [record];
      } catch (error) {
        logFailure("data.ticker-repository", "Reading stored ticker metadata failed")(error);
        return [];
      }
    });
  }

  /** Asks the database, so a row that a read left out, or a read that failed, is not taken for a deletion. */
  async storedTickers(): Promise<StoredTickerKeys> {
    const symbols = this.tickers.symbols();
    return { symbols, unread: Object.fromEntries(symbols.flatMap((symbol) => {
      const stored = this.copies.has(symbol) || this.writing(symbol) ? null : this.tickers.get(symbol);
      return stored === null || isReadable(() => parseTickerMetadata(stored)) ? [] : [[symbol, stored]];
    })) };
  }

  async loadTicker(symbol: string): Promise<TickerRecord | null> {
    return this.readRow(symbol, this.tickers.get(symbol));
  }

  async loadTickers(symbols: readonly string[]): Promise<TickerRecord[]> {
    const stored = this.tickers.getMany(symbols);
    return symbols.flatMap((symbol) => this.readRow(symbol, stored.get(symbol) ?? null) ?? []);
  }

  private readRow(symbol: string, json: string | null): TickerRecord | null {
    if (!json) {
      this.noteRead(symbol, null);
      return null;
    }
    try {
      const record = { metadata: parseTickerMetadata(json) };
      this.noteRead(symbol, json);
      return record;
    } catch (error) {
      logFailure("data.ticker-repository", "Reading stored ticker metadata failed")(error);
      return null;
    }
  }

  /** A change built from a verification snapshot must merge against that row, not the older UI copy. */
  saveTicker(ticker: TickerRecord): Promise<void>;
  saveTicker(ticker: TickerRecord, snapshot: TickerSaveExpectation, getState: ListingState): Promise<TickerRecord | void>;
  saveTicker(ticker: TickerRecord, snapshot?: TickerSaveExpectation, getState?: ListingState): Promise<TickerRecord | void> {
    const symbol = ticker.metadata.ticker;
    if (snapshot && "createOnly" in snapshot) {
      return runTickerWrite(this, symbol, async () => {
        const metadata = serializeJson(ticker.metadata);
        const proposed = { metadata: parseTickerMetadata(metadata) };
        const normalizedSymbol = symbol.trim().toUpperCase();
        const inserted = await this.tickers.insertIfAbsent({ symbol, metadata }, (rows) => {
          if (rows.some(row => row.symbol.trim().toUpperCase() === normalizedSymbol)) return true;
          const saved = verifiedRows(rows, [symbol, snapshot.choice.key]);
          checkListingTarget(snapshot, getState!, saved.rows);
          return !resolveListingCreation(saved.rows, proposed, snapshot);
        });
        if (!inserted) throw tickerAlreadyExists(symbol);
        this.copies.set(symbol, metadata);
        this.goneElsewhere.delete(symbol);
      });
    }
    if (snapshot) {
      return runTickerWrite(this, symbol, async () => {
        const written = await this.tickers.updateIfCurrent(symbol, rows => {
          const stored = verifiedRows(rows, [symbol, snapshot.choice.key]);
          checkListingTarget(snapshot, getState!, stored.rows);
          const metadata = resolveListingEdit(stored, ticker, snapshot);
          return metadata ? serializeJson(metadata) : null;
        });
        if (written === null) throw listingEditConflict(symbol);
        this.copies.set(symbol, written);
        this.goneElsewhere.delete(symbol);
        return { metadata: parseTickerMetadata(written) };
      });
    }
    return runTickerWrite(this, symbol, () => {
      this.tickers.saveResolved([this.rowToSave(ticker.metadata)]);
    });
  }

  /**
   * Saves several tickers in one write. One whose stored row cannot be read is left out, and reported once the others
   * are saved; rows that move lots between them go `together` or not at all.
   */
  saveTickers(tickers: readonly TickerRecord[], { together = false } = {}): Promise<void> {
    return runTickerWrite(this, tickers.map((ticker) => ticker.metadata.ticker), () => {
      const leftOut = new Set<string>();
      this.tickers.saveResolved(tickers.map((ticker) => this.rowToSave(ticker.metadata, together ? undefined : leftOut)));
      if (leftOut.size > 0) throw new UnreadableTickerError(leftOut);
    });
  }

  createTicker(metadata: TickerMetadata): Promise<TickerRecord> {
    const ticker: TickerRecord = { metadata };
    return runTickerWrite(this, metadata.ticker, () => {
      this.tickers.saveResolved([this.rowToSave(metadata)]);
      return ticker;
    });
  }

  deleteTicker(symbol: string): Promise<void> {
    return runTickerWrite(this, symbol, () => {
      this.tickers.delete(symbol);
      this.copies.delete(symbol);
      this.goneElsewhere.delete(symbol);
    });
  }

  /**
   * The rows another program deleted that this program held, as reads of every row found them gone since
   * the last call, for the app to drop from what it shows; their copies go with them, so a ticker added again after is a new row.
   */
  takeRowsDeletedElsewhere(): string[] {
    const taken = [...this.goneElsewhere].filter((symbol) => !this.writing(symbol));
    for (const symbol of taken) {
      this.goneElsewhere.delete(symbol);
      this.copies.delete(symbol);
    }
    return taken;
  }

  /** Whether a save of `symbol` is on its way, or waits behind another program's lock. */
  private writing(symbol: string): boolean {
    return hasPendingTickerWrite(this, symbol) || this.tickers.isQueued(symbol);
  }

  /**
   * A row read is what this program's copy of it is built on from now (null: there is none, so the next
   * save writes a new row), but not while a save of the row is on its way or waits behind another program's lock: that save was built on the copy before, and is compared with that one, and what the read sees of the row is that save's own.
   */
  private noteRead(symbol: string, metadata: string | null): void {
    if (this.writing(symbol)) return;
    this.goneElsewhere.delete(symbol);
    if (metadata === null) this.copies.delete(symbol);
    else this.copies.set(symbol, metadata);
  }

  /**
   * `metadata`, this program's copy, as a row the store resolves when the write lands, against the copy
   * it was built on (`copies`, as it stands then): - no copy: a row this program has not read, written as it is, but
   * never over one it cannot read; - the stored row is gone: another program deleted it since, and it stays deleted until the app has dropped it (`takeRowsDeletedElsewhere`) or reads that one row anew (`loadTicker`); - the stored row is the copy, or this very row: written as it is; - otherwise another program changed it, and that change is folded in.
   */
  private rowToSave(metadata: TickerMetadata, leftOut?: Set<string>): ResolvedTickerRow {
    const symbol = metadata.ticker;
    const mine = serializeJson(metadata);
    return {
      symbol,
      preview: metadata,
      resolve: (stored) => {
        const base = this.copies.get(symbol);
        if (base === undefined && stored !== null && !isReadable(() => parseTickerMetadata(stored))) {
          if (!leftOut) throw new UnreadableTickerError([symbol]);
          leftOut.add(symbol);
          return null;
        }
        return mergeTickerRow(metadata, base, stored);
      },
      landed: (written) => {
        if (written === null) return;
        this.copies.set(symbol, mine);
        this.goneElsewhere.delete(symbol);
      },
    };
  }
}
