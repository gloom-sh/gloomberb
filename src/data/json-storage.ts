import { logFailure } from "../utils/log-failure";
import { applyProfileEdits, diffProfile, type ProfileJson } from "./profile-merge";

export interface StorageLike {
  /** Other tabs of the browser write to it too. */
  readonly shared?: boolean;
  /** Holds a document back to be saved together with the config that replaces the workspace; the returned call drops it. */
  stage?(key: string, value: string): () => void;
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
  /** The text `value` was last read from or written as. */
  private text: string | null = null;
  private unsaved = false;
  /** How many times a read found another tab's write. */
  changesElsewhere = 0;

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
        this.text = raw;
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
    if (this.unsaved && mode === "strict") throw new Error("A browser storage write failed.");
    try {
      const raw = this.storage.getItem(this.key);
      const known = this.text;
      if (raw === known && mode === "fallback") return this.value;
      this.text = raw;
      const latest = this.parse(raw);
      // What storage refused is still this tab's to save, with what the other tab changed.
      this.value = this.unsaved
        ? applyProfileEdits(this.value as ProfileJson, diffProfile(this.parse(known) as ProfileJson, latest as ProfileJson)) as T
        : latest;
      if (raw !== known) this.changesElsewhere += 1;
    } catch (error) {
      if (mode === "strict") throw error;
      logFailure("data.json-storage", "Refreshing browser JSON storage failed")(error);
    }
    return this.value;
  }

  private parse(raw: string | null): T {
    if (raw === null) return this.fallback;
    const parsed: unknown = JSON.parse(raw);
    if (!this.validate(parsed)) throw new Error("Invalid stored value");
    return parsed;
  }

  set(value: T): void {
    this.value = value;
    try {
      this.write(value);
    } catch (error) {
      this.unsaved = true;
      if (this.key === BROWSER_STORAGE_KEYS.config) configWriteFailures++;
      logFailure("data.json-storage", "Saving browser JSON storage failed")(error);
    }
  }

  setStrict(value: T): void {
    this.write(value);
    this.value = value;
  }

  private write(value: T): void {
    const text = JSON.stringify(value);
    this.storage?.setItem(this.key, text);
    if (this.storage) this.text = text;
    this.unsaved = false;
  }

  /** `value` was saved in place of everything before it, what storage had refused included. */
  replaced(value: T): void {
    this.value = value;
    this.text = JSON.stringify(value);
    this.unsaved = false;
  }

  clear(fallback: T): void {
    this.value = fallback;
    this.text = null;
    this.unsaved = false;
    try { this.storage?.removeItem(this.key); } catch { /* Intentional ignore: Optional browser storage may reject removal in private mode; the in-memory value is cleared. */ }
  }
}

/** Says which saved data is in use: what its keys end in, then the same for the data it replaced (renderers/browser/tab-storage.ts). */
export const BROWSER_SAVED_DATA_KEY = "gloomberb.web.generation.v1";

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
