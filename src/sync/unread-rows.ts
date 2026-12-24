import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import { hasPendingTickerWrites, settleTickerWrites } from "../data/ticker-writes";

const keyOf = (ticker: string) => ticker.trim().toUpperCase();

/**
 * The rows this device has stored and cannot speak for: they could not be read, or are not in the app, as after a load
 * that failed. The store is asked, since the app does not know them from rows that were deleted. Sync leaves each as it
 * is on both sides.
 */
export class UnreadRows {
  private constructor(private readonly keys: ReadonlySet<string>) {}

  static readonly none = new UnreadRows(new Set());

  /** `held` lists the rows the app has. Rejects when the store cannot say what it holds. */
  static async in(repository: AppTickerRepositoryPort, held: () => Iterable<string>): Promise<UnreadRows> {
    if (!repository.storedTickers) return UnreadRows.none;
    while (hasPendingTickerWrites(repository)) await settleTickerWrites(repository);
    const { symbols, unread } = await repository.storedTickers();
    const inApp = new Set([...held()].map(keyOf));
    const keys = [...unread, ...symbols].map(keyOf);
    return new UnreadRows(new Set(keys.filter((key, at) => at < unread.length || !inApp.has(key))));
  }

  get size(): number {
    return this.keys.size;
  }

  has(ticker: string): boolean {
    return this.keys.has(keyOf(ticker));
  }

  with(others: UnreadRows): UnreadRows {
    return new UnreadRows(new Set([...this.keys, ...others.keys]));
  }

  isWithin(others: UnreadRows): boolean {
    return [...this.keys].every((key) => others.keys.has(key));
  }
}
