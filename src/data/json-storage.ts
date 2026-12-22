import { logFailure } from "../utils/log-failure";
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** localStorage wrapper that keeps the app usable when JSON or quota is bad. */
export class SafeJsonStorage<T> {
  private value: T;
  /** The text `value` was last read from or written as. */
  private text: string | null = null;
  /** How many times a read found another tab's write. */
  changesElsewhere = 0;

  constructor(
    private readonly storage: StorageLike | undefined,
    readonly key: string,
    private readonly fallback: T,
    private readonly validate: (value: unknown) => value is T = (_value): _value is T => true,
  ) {
    this.value = fallback;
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
   * The value with what another tab wrote since, which a write must start from: every tab saves the whole value.
   * One that cannot be read, or that this tab could not save, stays as this tab has it.
   */
  readLatest(): T {
    try {
      const raw = this.storage?.getItem(this.key) ?? null;
      if (raw === this.text) return this.value;
      this.text = raw;
      const parsed: unknown = raw === null ? this.fallback : JSON.parse(raw);
      if (!this.validate(parsed)) throw new Error("Invalid stored value");
      this.value = parsed;
      this.changesElsewhere += 1;
    } catch (error) {
      logFailure("data.json-storage", "Reading browser JSON storage failed")(error);
    }
    return this.value;
  }

  set(value: T): void {
    this.value = value;
    try { this.write(value); } catch (error) {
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
  }

  clear(fallback: T): void {
    this.value = fallback;
    this.text = null;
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
