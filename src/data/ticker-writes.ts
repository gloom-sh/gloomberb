import { resolveListingCreation, type ListingCreation, type ListingEdit, type SavedPositionEdit } from "../tickers/collection-ownership";
import type { TickerRecord } from "../types/ticker";
import { collectionListingKey } from "../tickers/listing-identity";

export type TickerCollectionKind = "watchlist" | "portfolio";

/**
 * Omit for an ordinary save, pass the verified row for an edit, or require
 * that no saved row owns this listing. A kind limits that check to holders of
 * that collection kind; plain "create-only" checks both kinds.
 */
export type TickerSaveExpectation =
  | ListingEdit
  | SavedPositionEdit
  | TickerRecord
  | "create-only"
  | { createOnly: TickerCollectionKind }
  | ListingCreation;

export function createOnlyExpectation(kind: TickerCollectionKind): TickerSaveExpectation {
  return { createOnly: kind };
}

export function createOnlyScope(
  expectation: TickerSaveExpectation | undefined,
): TickerCollectionKind | "all" | null {
  if (expectation === "create-only") return "all";
  if (expectation && typeof expectation === "object" && "createOnly" in expectation) return expectation.createOnly;
  return null;
}

export function isListingEdit(expectation?: TickerSaveExpectation): expectation is ListingEdit | SavedPositionEdit | TickerRecord {
  return !!expectation && typeof expectation === "object" && ("base" in expectation || "metadata" in expectation);
}

export function listingEditConflict(symbol: string): Error {
  return new Error(`The saved listing or collection changed for ${symbol}. Reopen the listing to review it.`);
}

export function tickerAlreadyExists(symbol: string): Error {
  return new Error(`A saved listing for ${symbol} already exists or has changed. Reopen the listing to review it.`);
}

function ownsCollection(ticker: TickerRecord, kind: TickerCollectionKind | "all"): boolean {
  const { metadata } = ticker;
  if (kind === "watchlist") return (metadata.watchlists?.length ?? 0) > 0;
  if (kind === "portfolio") return (metadata.portfolios?.length ?? 0) > 0 || (metadata.positions?.length ?? 0) > 0;
  return (metadata.watchlists?.length ?? 0) > 0
    || (metadata.portfolios?.length ?? 0) > 0
    || (metadata.positions?.length ?? 0) > 0;
}

/**
 * Whether a create-only save would overwrite the same key or duplicate a
 * listing another writer has already put into a collection. Unowned research
 * aliases stay compatible with an ordinary save's separate destination row.
 */
export function createOnlyTickerConflict(
  ticker: TickerRecord,
  saved: readonly TickerRecord[],
  expectation: TickerSaveExpectation | undefined,
): boolean {
  const scope = createOnlyScope(expectation);
  if (!scope) return false;
  const symbol = ticker.metadata.ticker.trim().toUpperCase();
  const listing = collectionListingKey(ticker);
  if (saved.some((row) => (
    row.metadata.ticker.trim().toUpperCase() === symbol
      || (listing !== null && ownsCollection(row, scope) && collectionListingKey(row) === listing)
  ))) return true;
  if (expectation && typeof expectation === "object" && "createOnly" in expectation && "choice" in expectation) {
    // A verified create must still resolve from the same source, including
    // when an alias now has contradictory or missing venue evidence.
    const rows = new Map(saved.map(row => [row.metadata.ticker, row]));
    return !resolveListingCreation(rows, ticker, expectation);
  }
  return false;
}

interface TickerWrites {
  revisions: Map<string, number>;
  tails: Map<string, Promise<unknown>>;
  pending: Set<Promise<unknown>>;
}

const repositories = new WeakMap<object, TickerWrites>();

function writesFor(repository: object): TickerWrites {
  let writes = repositories.get(repository);
  if (!writes) {
    writes = { revisions: new Map(), tails: new Map(), pending: new Set() };
    repositories.set(repository, writes);
  }
  return writes;
}

function tickerKey(symbol: string): string {
  return symbol.trim().toUpperCase();
}

/** Reserve writes when requested, including ones waiting for an earlier acknowledgement. */
export function runTickerWrite<Result>(
  repository: object,
  symbols: string | readonly string[],
  write: () => Result | PromiseLike<Result>,
): Promise<Result> {
  const writes = writesFor(repository);
  const keys = [...new Set((typeof symbols === "string" ? [symbols] : symbols).map(tickerKey))];
  const previous = [...new Set(keys.flatMap((key) => {
    const tail = writes.tails.get(key);
    return tail ? [tail] : [];
  }))];
  let resolve!: (value: Result | PromiseLike<Result>) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<Result>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  for (const key of keys) {
    writes.revisions.set(key, (writes.revisions.get(key) ?? 0) + 1);
    writes.tails.set(key, result);
  }
  writes.pending.add(result);
  const finished = () => {
    writes.pending.delete(result);
    for (const key of keys) {
      if (writes.tails.get(key) === result) writes.tails.delete(key);
    }
  };
  void result.then(finished, finished);
  const start = () => {
    try {
      resolve(write());
    } catch (error) {
      reject(error);
    }
  };
  if (previous.length) void Promise.allSettled(previous).then(start);
  else start();
  return result;
}

/** Changes immediately when a save or deletion is requested, before its acknowledgement. */
export function tickerWriteRevision(repository: object, symbol: string): number {
  return repositories.get(repository)?.revisions.get(tickerKey(symbol)) ?? 0;
}

/** Whether a write arrived after a caller last waited for acknowledgements. */
export function hasPendingTickerWrites(repository: object): boolean {
  return (repositories.get(repository)?.pending.size ?? 0) > 0;
}

/** Whether a write of `symbol` is requested and not yet done. */
export function hasPendingTickerWrite(repository: object, symbol: string): boolean {
  return repositories.get(repository)?.tails.has(tickerKey(symbol)) ?? false;
}

// Allow a full SQLite retry interval (up to two seconds) without forcing a
// synchronous flush on the UI thread. A timeout abandons only the verification.
const VERIFICATION_WAIT_MS = 3_000;

/**
 * An alias can own the same listing, so wait for all outstanding ticker writes.
 * A repository acknowledgement can precede SQLite's commit. Check both layers
 * again after waking, including any replacements coalesced while we waited.
 */
export async function readTickerSnapshot<T>(
  repository: object,
  read: () => T,
  queued?: () => Promise<boolean> | undefined,
): Promise<T> {
  const writes = writesFor(repository);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeout: Promise<never> | undefined;
  try {
    for (;;) {
      const landing = queued?.();
      if (!landing && !writes.pending.size) return read();
      timeout ??= new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for ticker writes.")), VERIFICATION_WAIT_MS);
      });
      const [ok] = await Promise.race([Promise.all([landing, ...writes.pending]), timeout]);
      if (ok === false) throw new Error("A queued ticker write failed.");
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Let save-await callers publish their edits before cleanup reads the current rows. */
export async function settleTickerWrites(repository: object): Promise<void> {
  const writes = writesFor(repository);
  do {
    // Each writer handles its own failure; cleanup still needs the last published row.
    await Promise.allSettled([...writes.pending]);
  } while (writes.pending.size);
}
