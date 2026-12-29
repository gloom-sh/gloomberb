import type { AppTickerRepositoryPort } from "../core/app-service-ports";
import type { ListingCreation, ListingEdit } from "../tickers/collection-ownership";
import type { TickerRecord } from "../types/ticker";

export type TickerSaveExpectation = ListingCreation | ListingEdit;

export function listingEditConflict(symbol: string): Error {
  return new Error(`The saved listing or collection changed for ${symbol}. Reopen the listing to review it.`);
}

export function tickerAlreadyExists(symbol: string): Error {
  return new Error(`A saved listing for ${symbol} already exists or has changed. Reopen the listing to review it.`);
}

/** A listing whose stored row this program cannot read is not written over: what it holds is unknown. */
export class UnreadableTickerError extends Error {
  constructor(symbols: Iterable<string>) {
    const [first, ...others] = symbols;
    super(others.length === 0 ? `The saved listing for ${first} could not be read, so it was left as it is.`
      : `The saved listings for ${[first, ...others].join(", ")} could not be read, so they were left as they are.`);
    this.name = "UnreadableTickerError";
  }
}

/** The keys of the stored rows, and what is stored for those among them that cannot be read. One not read yet is not such a row. */
export interface StoredTickerKeys {
  symbols: string[];
  unread: Record<string, string>;
}

/** The rows a store holds under any of `symbols`, in one read where it has one (`loadTickers`). */
export async function loadTickerRows(
  store: Pick<AppTickerRepositoryPort, "loadTicker" | "loadTickers">,
  symbols: readonly string[],
): Promise<TickerRecord[]> {
  if (store.loadTickers) return store.loadTickers(symbols);
  return (await Promise.all(symbols.map((symbol) => store.loadTicker(symbol)))).filter((row) => row !== null);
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
