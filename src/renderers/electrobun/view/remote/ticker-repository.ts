import type { TickerMetadata, TickerRecord } from "../../../../types/ticker";
import { backendRequest } from "../backend-rpc";
import { checkListingTarget, type ListingState } from "../../../../tickers/collection-ownership";
import { listingEditConflict, readTickerSnapshot, runTickerWrite, type StoredTickerKeys, type TickerSaveExpectation } from "../../../../data/ticker-writes";

export class RemoteTickerRepository {
  async loadAllTickers(mode?: "snapshot", keys?: readonly string[]): Promise<TickerRecord[]> {
    // A view write can still be waiting to send its RPC. The backend waits
    // separately for any acknowledged writes still queued in SQLite.
    return mode === "snapshot"
      ? readTickerSnapshot(this, () => backendRequest("ticker.loadAll", keys ? { keys } : mode))
      : backendRequest("ticker.loadAll", null);
  }

  /** Changes when another program (a `gloom` command, the terminal app) commits to the profile's database. */
  changesElsewhere(): Promise<number | null> {
    return backendRequest("ticker.changesElsewhere");
  }

  /** The rows another program deleted that the backend held, for this window to drop from what it shows. */
  takeRowsDeletedElsewhere(): Promise<string[]> {
    return backendRequest("ticker.takeDeletedElsewhere");
  }

  storedTickers(): Promise<StoredTickerKeys> {
    return backendRequest("ticker.stored");
  }

  async loadTicker(symbol: string): Promise<TickerRecord | null> {
    return backendRequest("ticker.load", { symbol });
  }

  loadTickers(symbols: readonly string[]): Promise<TickerRecord[]> {
    return backendRequest("ticker.loadMany", { symbols });
  }

  saveTicker(ticker: TickerRecord): Promise<void>;
  saveTicker(ticker: TickerRecord, snapshot: TickerSaveExpectation, getState: ListingState): Promise<TickerRecord | void>;
  saveTicker(ticker: TickerRecord, snapshot?: TickerSaveExpectation, getState?: ListingState): Promise<TickerRecord | void> {
    return runTickerWrite(this, ticker.metadata.ticker, async () => {
      if (snapshot) checkListingTarget(snapshot, getState!);
      const saved = await backendRequest("ticker.save", { ticker, snapshot });
      if (snapshot && "base" in snapshot) {
        if (!saved) throw listingEditConflict(ticker.metadata.ticker);
        return saved;
      }
    });
  }

  createTicker(metadata: TickerMetadata): Promise<TickerRecord> {
    const ticker: TickerRecord = { metadata };
    return runTickerWrite(this, metadata.ticker, async () => {
      await backendRequest("ticker.save", { ticker });
      return ticker;
    });
  }

  deleteTicker(symbol: string): Promise<void> {
    return runTickerWrite(this, symbol, async () => {
      await backendRequest("ticker.delete", { symbol });
    });
  }
}
