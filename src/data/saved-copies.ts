/** Answers given from a copy saved earlier because refreshing it failed: offline, a hung or refused proxy, a service error. */
const SAVED_AT = Symbol("gloomberb.savedCopyAt");
/** On a saved copy shown while what replaces it is on its way: its refresh has not failed. */
const REFRESHING = Symbol("gloomberb.savedCopyRefreshing");

let collecting = 0;
/** Whether anything was ever marked, so output is not searched for marks that cannot be there. */
let anyMarked = false;

type Marked = { [SAVED_AT]?: number; [REFRESHING]?: true };

function mark<T>(value: T, savedAt: number, enumerable = true): T {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  anyMarked = true;
  return Object.defineProperty({ ...value }, SAVED_AT, { value: savedAt, enumerable });
}

/**
 * The value a command answers with when it came from a copy saved at `savedAt` (ms) after its refresh
 * failed: a marked copy while a command runs, the value itself otherwise.
 */
export function servedFromSavedCopy<T>(value: T, savedAt: number): T {
  if (collecting === 0 || !Number.isFinite(savedAt) || !value || typeof value !== "object") return value;
  return (Array.isArray(value) ? value.map((item) => mark(item, savedAt)) : mark(value, savedAt)) as T;
}

export function markSavedCopy<T extends object>(value: T, savedAt: number, enumerable = false): T {
  if (Array.isArray(value) && Number.isFinite(savedAt)) {
    return Object.defineProperty(value.slice(), SAVED_AT, { value: savedAt }) as T;
  }
  return Number.isFinite(savedAt) ? mark(value, savedAt, enumerable) : value;
}

/** A quote answered from a copy saved at `savedAt` (ms) after its refresh failed: marked, in a command and in the app. */
export function quoteServedFromSavedCopy<T extends object>(quote: T, savedAt: number): T {
  return Number.isFinite(savedAt) ? mark(quote, savedAt) : quote;
}

/**
 * The saved-copy mark of `value`, to spread into what is drawn from it (a
 * report row built from a quote's fields), or nothing when it has none.
 */
export function savedCopyMark(value: unknown): object {
  const savedAt = savedCopyAt(value);
  return savedAt != null ? { [SAVED_AT]: savedAt } : {};
}

/**
 * The refresh failure a command still prints for `result`: none when a saved
 * copy answered for it (`servedFromSavedCopy`), whose closing line says so.
 */
export function unansweredRefreshError(result: { refreshError?: string | null } | null | undefined): string | null {
  return result?.refreshError && savedCopyAt(result) == null ? result.refreshError : null;
}

/** When `value` itself was saved, if it is a saved copy served after a failed refresh; null otherwise. */
export function savedCopyAt(value: unknown): number | null {
  const savedAt = value && typeof value === "object" ? (value as Marked)[SAVED_AT] : undefined;
  return typeof savedAt === "number" ? savedAt : null;
}

export function markSavedCopyRefreshing<T extends object>(copy: T): T {
  return Object.defineProperty({ ...copy }, REFRESHING, { value: true, enumerable: true });
}

/** Whether the refresh of every saved copy among `values` is still on its way, so none of them stands in for one that failed. */
export function savedCopiesRefreshing(values: Iterable<unknown>): boolean {
  for (const value of values) if (savedCopyAt(value) != null && !(value as Marked)[REFRESHING]) return false;
  return true;
}

/** The oldest saved copy among `values` (a pane's quotes), by when it was saved; null when none is one. */
export function oldestSavedCopyAt(values: Iterable<unknown>): number | null {
  let oldest: number | null = null;
  for (const value of values) {
    const savedAt = savedCopyAt(value);
    if (savedAt != null) oldest = Math.min(oldest ?? savedAt, savedAt);
  }
  return oldest;
}

/**
 * `value` carrying the saved-copy mark of `served` and no other: what is built from an answer
 * (resolved, merged onto an older quote) is a saved copy exactly when that answer was.
 */
export function withSavedCopyMarkOf<T extends object>(value: T, served: unknown): T {
  const savedAt = savedCopyAt(served);
  const own = savedCopyAt(value);
  if (own === savedAt) return value;
  if (savedAt != null) return mark(value, savedAt);
  const { [SAVED_AT]: _dropped, ...rest } = value as T & Marked;
  return rest as T;
}

/** How far into a command's output the marks are looked for, so a large report is not walked whole. */
const MAX_DEPTH = 6;
const MAX_NODES = 50_000;

/**
 * When the oldest saved copy among `shown` (what a command prints, or the data its closing line is
 * drawn from) was saved, or null when none of it came from one.
 */
export function savedCopyShownAt(shown: unknown): number | null {
  if (collecting === 0 || !anyMarked) return null;
  let oldest: number | null = null;
  let budget = MAX_NODES;
  const seen = new Set<object>();
  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || seen.has(node) || budget-- <= 0) return;
    seen.add(node);
    const savedAt = (node as Marked)[SAVED_AT];
    if (typeof savedAt === "number") oldest = oldest == null ? savedAt : Math.min(oldest, savedAt);
    if (depth >= MAX_DEPTH) return;
    for (const child of Array.isArray(node) ? node : Object.values(node)) visit(child, depth + 1);
  };
  visit(shown, 0);
  return oldest;
}

/** Runs one command, whose output `savedCopyShownAt` then searches for saved copies. */
export async function collectSavedCopies<T>(run: () => Promise<T>): Promise<T> {
  if (collecting === 0) served.length = 0;
  collecting += 1;
  try {
    return await run();
  } finally {
    collecting -= 1;
  }
}

/**
 * Copies of a dataset read earlier, served again without asking its source: a holder list or a filing
 * list inside its cache time, or one a failed refresh fell back to.
 */
const RETRIEVED_AT = Symbol("gloomberb.retrievedAt");

type Stamped = { [RETRIEVED_AT]?: number };

const served: Array<{ at: number; refreshFailed: boolean }> = [];
/** The stamped form of each served value, so a copy read twice is one object, as it was unstamped. */
const stamped = new WeakMap<object, { at: number; value: object }>();

/**
 * `value` stamped with the time the copy it comes from was read from its source (`at`, ms), not
 * stamped again when it already says.
 */
export function stampRetrievedAt<T>(value: T, at: number): T {
  if (!value || typeof value !== "object" || !Number.isFinite(at)) return value;
  if ((value as Stamped)[RETRIEVED_AT] === at) return value;
  const known = stamped.get(value);
  if (known?.at === at) return known.value as T;
  const copy = Array.isArray(value) ? value.slice() : { ...value };
  Object.defineProperty(copy, RETRIEVED_AT, { value: at });
  stamped.set(value, { at, value: copy });
  return copy as T;
}

/** When the copy `value` comes from was read from its source, if it was served from one; null when it was read just now. */
export function retrievedAtOf(value: unknown): number | null {
  const at = value && typeof value === "object" ? (value as Stamped)[RETRIEVED_AT] : undefined;
  return typeof at === "number" ? at : null;
}

/** Notes, while a command runs, a dataset copy it was served (see `RETRIEVED_AT`); `refreshFailed` when a failed refresh fell back to it. */
export function noteServedCopy(at: number, refreshFailed: boolean): void {
  if (collecting === 0 || !Number.isFinite(at)) return;
  served.push({ at, refreshFailed });
}

/**
 * The oldest dataset copy the running command was served (`retrievedAt`) and the oldest of those a
 * failed refresh fell back to (`savedAt`), ms; null where there is none, and both null outside a command.
 */
export function servedCopiesAt(): { retrievedAt: number | null; savedAt: number | null } {
  if (collecting === 0) return { retrievedAt: null, savedAt: null };
  let retrievedAt: number | null = null;
  let savedAt: number | null = null;
  for (const { at, refreshFailed } of served) {
    retrievedAt = Math.min(retrievedAt ?? at, at);
    if (refreshFailed) savedAt = Math.min(savedAt ?? at, at);
  }
  return { retrievedAt, savedAt };
}
