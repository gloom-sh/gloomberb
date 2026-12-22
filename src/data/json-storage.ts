import { logFailure } from "../utils/log-failure";
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

// The browser host uses the same best-effort setter for boot, reset and
// scheduled saves. Only a caller waiting for persistence needs a rejection.
let configWriteFailures = 0;
export async function verifyConfigWrite(save: () => Promise<void>): Promise<void> {
  const before = configWriteFailures;
  await save();
  if (configWriteFailures !== before) throw new Error("Browser config could not be saved.");
}

/** localStorage wrapper that keeps the app usable when JSON or quota is bad. */
export class SafeJsonStorage<T> {
  private value: T;
  private unsaved = false;

  constructor(
    private readonly storage: StorageLike | undefined,
    readonly key: string,
    private readonly fallback: T,
    private readonly validate: (value: unknown) => value is T = (_value): _value is T => true,
    initialize: "eager" | "lazy" = "eager",
  ) {
    this.value = fallback;
    // A shared store reads on demand and must not remove data outside its write lock.
    if (initialize === "lazy") return;
    try {
      const raw = storage?.getItem(key) ?? null;
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (!validate(parsed)) throw new Error("Invalid stored value");
        this.value = parsed;
      }
    } catch {
      try { storage?.removeItem(key); } catch { /* Intentional ignore: Optional browser storage may reject removal in private mode; the in-memory fallback is retained. */ }
    }
  }

  get(): T {
    return this.value;
  }

  /**
   * Re-read shared browser storage before a write so another tab's changes are
   * folded into the saved value. An unreadable value leaves the current copy intact.
   */
  readLatest(mode: "strict" | "fallback" = "fallback"): T {
    if (!this.storage) return this.value;
    if (this.unsaved) {
      if (mode === "strict") throw new Error("A browser storage write failed.");
      return this.value;
    }
    try {
      const raw = this.storage.getItem(this.key);
      if (raw === null) {
        this.value = this.fallback;
        return this.value;
      }
      const parsed: unknown = JSON.parse(raw);
      if (!this.validate(parsed)) throw new Error("Invalid stored value");
      this.value = parsed;
    } catch (error) {
      if (mode === "strict") throw error;
      logFailure("data.json-storage", "Refreshing browser JSON storage failed")(error);
    }
    return this.value;
  }

  set(value: T): void {
    this.value = value;
    try {
      this.storage?.setItem(this.key, JSON.stringify(value));
      this.unsaved = false;
    } catch (error) {
      this.unsaved = true;
      if (this.key === BROWSER_STORAGE_KEYS.config) configWriteFailures++;
      logFailure("data.json-storage", "Saving browser JSON storage failed")(error);
    }
  }

  setStrict(value: T): void {
    this.storage?.setItem(this.key, JSON.stringify(value));
    this.value = value;
    this.unsaved = false;
  }

  clear(fallback: T): void {
    this.value = fallback;
    this.unsaved = false;
    try { this.storage?.removeItem(this.key); } catch { /* Intentional ignore: Optional browser storage may reject removal in private mode; the in-memory value is cleared. */ }
  }
}

export const BROWSER_STORAGE_KEYS = {
  config: "gloomberb.web.config.v1",
  tickers: "gloomberb.web.tickers.v1",
  pluginState: "gloomberb.web.plugin-state.v1",
  session: "gloomberb.web.session.v1",
  /** Broker account snapshots; other caches stay in memory. */
  resources: "gloomberb.web.resources.v1",
  /** The layout the page draws before its script loads (renderers/dom/boot-frame.ts). */
  bootFrame: "gloomberb.web.boot-frame.v1",
} as const;
