/** A keyed in-memory cache that serves a loaded value for a while and shares a load that is still out. */
export interface TtlCacheOptions<V> {
  /** How long a loaded value is served, from when it arrives; a function sets it per value. */
  ttlMs: number | ((value: V) => number);
  /** Whether a loaded value is kept. */
  keep?: (value: V) => boolean;
  /** How long a rejected load is kept and served again. Default 0: it is dropped. */
  rejectionMs?: number;
  /** The oldest keys go first past this many. Default: unbounded. */
  maxEntries?: number;
  /**
   * Forgets a key whose value ran out, when another key is next stored, for a cache whose keys are
   * open-ended and whose values are never read stale: a key asked for once then leaves when its TTL does, not when `maxEntries` pushes it out.
   */
  dropExpired?: boolean;
  /** The clock, for tests. */
  now?: () => number;
}

export interface TtlCache<V> {
  /** The key's fresh value or the load already out for it; otherwise starts `load`. */
  load(key: string, load: () => V | PromiseLike<V>, options?: { force?: boolean }): Promise<V>;
  /** The key's fresh value, `undefined` when it has none. */
  peek(key: string, options?: { stale?: boolean }): V | undefined;
  /** Whether the key's last load was rejected and `rejectionMs` still keeps that rejection. */
  failed(key: string): boolean;
  /** Keeps a value that arrived by another road, for the TTL. */
  set(key: string, value: V): void;
  /** Forgets the key. */
  delete(key: string, only?: Promise<V>): void;
  clear(): void;
}

interface Slot<V> {
  /** The last good value: fresh until `expiresAt`, readable as stale after. */
  held?: { value: V; arrivedAt: number; expiresAt: number };
  /** The load that is out. */
  loading?: { promise: Promise<V>; startedAt: number };
  /** A rejected load kept for `rejectionMs`. */
  failed?: { promise: Promise<V>; expiresAt: number };
}

export function createTtlCache<V>(options: TtlCacheOptions<V>): TtlCache<V> {
  const { keep = () => true, rejectionMs = 0, maxEntries = Infinity, dropExpired = false, now: clock = () => Date.now() } = options;
  const ttlFor = (value: V) => typeof options.ttlMs === "function" ? options.ttlMs(value) : options.ttlMs;
  const shareMs = typeof options.ttlMs === "number" ? options.ttlMs : Infinity;
  const slots = new Map<string, Slot<V>>();

  const store = (key: string, slot: Slot<V>) => {
    if (dropExpired) {
      const at = clock();
      for (const [other, kept] of slots) {
        const live = kept.loading || (kept.held && kept.held.expiresAt > at) || (kept.failed && kept.failed.expiresAt > at);
        if (other !== key && !live) slots.delete(other);
      }
    }
    slots.delete(key);
    slots.set(key, slot);
    while (slots.size > maxEntries) slots.delete(slots.keys().next().value!);
  };
  /** A slot with nothing in it is not kept. */
  const tidy = (key: string, slot: Slot<V>) => {
    if (!slot.held && !slot.loading && !slot.failed && slots.get(key) === slot) slots.delete(key);
  };
  const hold = (slot: Slot<V>, value: V) => {
    const arrivedAt = clock();
    slot.held = { value, arrivedAt, expiresAt: arrivedAt + ttlFor(value) };
    slot.failed = undefined;
  };

  return {
    load(key, load, { force = false } = {}) {
      const at = clock();
      const slot = slots.get(key) ?? {};
      const { held, loading, failed } = slot;
      if (!force) {
        if (held && held.expiresAt > at) return Promise.resolve(held.value);
        if (failed && failed.expiresAt > at) return failed.promise;
      }
      if (loading && at - loading.startedAt < shareMs && (!force || !held || loading.startedAt >= held.arrivedAt)) return loading.promise;

      const run: NonNullable<Slot<V>["loading"]> = { promise: undefined as unknown as Promise<V>, startedAt: at };
      const current = () => slots.get(key)?.loading === run;
      run.promise = new Promise<V>((resolve) => resolve(load())).then((value) => {
        if (current()) {
          slot.loading = undefined;
          try {
            // A `keep` or TTL function that throws rejects for the callers, like the load.
            if (keep(value)) hold(slot, value);
          } finally {
            tidy(key, slot);
          }
        }
        return value;
      }, (error: unknown) => {
        if (current()) {
          slot.loading = undefined;
          const fresh = slot.held && slot.held.expiresAt > clock();
          if (rejectionMs > 0 && !fresh) slot.failed = { promise: run.promise, expiresAt: clock() + rejectionMs };
          tidy(key, slot);
        }
        throw error;
      });
      // A caller that drops the promise must not raise an unhandled rejection.
      run.promise.then(undefined, () => { /* Intentional ignore: every caller holds this promise and sees the rejection. */ });
      slot.loading = run;
      slot.failed = undefined;
      store(key, slot);
      return run.promise;
    },
    peek(key, { stale = false } = {}) {
      const held = slots.get(key)?.held;
      return held && (stale || held.expiresAt > clock()) ? held.value : undefined;
    },
    failed(key) {
      const failed = slots.get(key)?.failed;
      return !!failed && failed.expiresAt > clock();
    },
    set(key, value) {
      if (!keep(value)) return;
      const slot = slots.get(key) ?? {};
      hold(slot, value);
      store(key, slot);
    },
    delete(key, only) {
      const slot = slots.get(key);
      if (!slot) return;
      if (!only) {
        slots.delete(key);
        return;
      }
      if (slot.loading?.promise === only) slot.loading = undefined;
      if (slot.failed?.promise === only) slot.failed = undefined;
      tidy(key, slot);
    },
    clear() {
      slots.clear();
    },
  };
}
