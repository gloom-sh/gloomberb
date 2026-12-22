import { diffSharedConfig } from "../../data/config/store/shared-layout";
import { BROWSER_STORAGE_KEYS, type StorageLike } from "../../data/json-storage";
import { sameProfileJson, type ProfileJson } from "../../data/profile-merge";
import { logFailure } from "../../utils/log-failure";

/** Which reset or account workspace the saved data belongs to; absent until the first one. */
const GENERATION_KEY = "gloomberb.web.generation.v1";

/** What the user makes: each a document every tab writes whole. */
const SHARED_DOCUMENTS: readonly string[] = [BROWSER_STORAGE_KEYS.config, BROWSER_STORAGE_KEYS.tickers, BROWSER_STORAGE_KEYS.pluginState];

/** How many of its own last texts a tab keeps, for a save that landed between two of them. */
const KNOWN_TEXTS = 4;

type StorageEvents = Pick<Window, "addEventListener" | "removeEventListener">;

type PluginEntries = Record<string, Record<string, ProfileJson>>;

/** Plugin state with each entry one save changed that another left alone. A plugin's value is its own: it is never merged. */
function withChangedEntries(before: PluginEntries, after: PluginEntries, current: PluginEntries): PluginEntries {
  let restored = current;
  for (const pluginId of Object.keys({ ...before, ...after })) {
    for (const key of Object.keys({ ...before[pluginId], ...after[pluginId] })) {
      const [was, now] = [before[pluginId]?.[key], after[pluginId]?.[key]];
      if (sameProfileJson(was, now) || !sameProfileJson(was, current[pluginId]?.[key])) continue;
      const { [key]: _was, ...entries } = restored[pluginId] ?? {};
      restored = { ...restored, [pluginId]: now === undefined ? entries : { ...entries, [key]: now } };
    }
  }
  return restored;
}

/**
 * Local storage as one browser tab uses it. Every open tab keeps a copy of the saved data and writes to the
 * same keys. A reset, or another account's workspace, replaces all of it: a tab still holding the data from
 * before writes nothing more, so it cannot bring that data back, and loads again from what replaced it.
 */
export class TabStorage implements StorageLike {
  readonly shared: boolean;
  private generation: string | null;
  private left = false;
  /** Each shared document as this tab last wrote it, and the texts it knew were saved there when it did. */
  private readonly written = new Map<string, { text: string; over: string[] }>();

  constructor(
    private readonly storage: StorageLike,
    private readonly events: StorageEvents | undefined = globalThis.window,
    private readonly reload: () => void = () => {},
  ) {
    this.shared = typeof Storage !== "undefined" && storage instanceof Storage;
    this.generation = this.savedGeneration();
    this.events?.addEventListener("storage", (event) => {
      if (!this.leaveIfReplaced()) this.restoreOverwritten(event);
    });
  }

  getItem(key: string): string | null {
    return this.storage.getItem(key);
  }

  setItem(key: string, value: string): void {
    this.requireCurrent();
    const over = SHARED_DOCUMENTS.includes(key) ? this.storage.getItem(key) : null;
    this.storage.setItem(key, value);
    if (over === null) return;
    const last = this.written.get(key);
    this.written.set(key, { text: value, over: last?.text === over ? [...last.over, over].slice(-KNOWN_TEXTS) : [over] });
  }

  removeItem(key: string): void {
    this.requireCurrent();
    this.storage.removeItem(key);
  }

  /** Calls `listener` when another tab writes or removes `key`. */
  onChange(key: string, listener: () => void): () => void {
    const onStorage = (event: StorageEvent) => {
      // No key: the browser's own "clear site data".
      if ((event.key === key || event.key === null) && !this.leaveIfReplaced()) listener();
    };
    this.events?.addEventListener("storage", onStorage);
    return () => this.events?.removeEventListener("storage", onStorage);
  }

  /** This tab replaces the saved data and carries on; the others leave. */
  startGeneration(): void {
    this.requireCurrent();
    const generation = crypto.randomUUID();
    this.storage.setItem(GENERATION_KEY, generation);
    this.generation = generation;
  }

  /** The saved data was replaced and no tab holds it: all of them leave, this one too. */
  startOver(): void {
    this.requireCurrent();
    this.storage.setItem(GENERATION_KEY, crypto.randomUUID());
    this.leaveIfReplaced();
  }

  /**
   * A tab hears of another's save only between its own tasks, so one that was busy, or saved in the same instant,
   * can write over a save it never saw. The news of that save comes after: its change goes on top of what is saved.
   */
  private restoreOverwritten({ key, oldValue, newValue }: StorageEvent): void {
    const last = key === null ? undefined : this.written.get(key);
    if (!key || !last || !oldValue || !newValue) return;
    // Saved by a tab that had this one's.
    if (oldValue === last.text) this.written.delete(key);
    if (!last.over.includes(oldValue)) return;
    try {
      const saved = this.getItem(key);
      last.over.push(newValue);
      if (!saved || saved === newValue) return;
      const [before, after, current] = [oldValue, newValue, saved].map((text) => JSON.parse(text) as ProfileJson) as [ProfileJson, ProfileJson, ProfileJson];
      const restored = key === BROWSER_STORAGE_KEYS.pluginState
        ? withChangedEntries(before as PluginEntries, after as PluginEntries, current as PluginEntries)
        : diffSharedConfig(before, after, { ownView: true }).apply(current);
      if (restored !== current) this.storage.setItem(key, last.text = JSON.stringify(restored));
    } catch (error) {
      logFailure("web-storage", "Could not restore a save another tab made at the same time")(error);
    }
  }

  private requireCurrent(): void {
    if (this.leaveIfReplaced()) throw new Error("The saved data was replaced in another tab.");
  }

  private leaveIfReplaced(): boolean {
    if (this.left) return true;
    if (this.savedGeneration() === this.generation) return false;
    this.left = true;
    this.reload();
    return true;
  }

  private savedGeneration(): string | null {
    try {
      return this.storage.getItem(GENERATION_KEY);
    } catch {
      // Intentional ignore: storage the page cannot read holds no data another tab could replace.
      return this.generation ?? null;
    }
  }
}

let shared: TabStorage | undefined;

/** This page's local storage. */
export function tabStorage(): TabStorage {
  return shared ??= new TabStorage(localStorage, window, () => window.location.reload());
}
