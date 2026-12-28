import { diffSharedConfig } from "../../data/config/store/shared-layout";
import { BROWSER_SAVED_DATA_KEY, BROWSER_STORAGE_KEYS, type StorageLike } from "../../data/json-storage";
import { mergeTickerRows } from "../../data/json-ticker-repository";
import { sameProfileJson, type ProfileJson } from "../../data/profile-merge";
import { withSyncHistoryFound, withSyncHistoryNamed, withSyncHistoryOf } from "../../sync/baseline";
import { logFailure } from "../../utils/log-failure";

type StorageEvents = Pick<Window, "addEventListener">;

type PluginEntries = Record<string, Record<string, ProfileJson>>;

/** `current` with the entries one save changed, where no other did. A plugin's value is its own: it is never merged. */
function mergePluginEntries(before: PluginEntries, after: PluginEntries, current: PluginEntries): PluginEntries {
  let merged = current;
  for (const pluginId of Object.keys({ ...before, ...after })) {
    for (const key of Object.keys({ ...before[pluginId], ...after[pluginId] })) {
      const [was, now] = [before[pluginId]?.[key], after[pluginId]?.[key]];
      if (sameProfileJson(was, now) || !sameProfileJson(was, current[pluginId]?.[key])) continue;
      const { [key]: _was, ...entries } = merged[pluginId] ?? {};
      merged = { ...merged, [pluginId]: now === undefined ? entries : { ...entries, [key]: now } };
    }
  }
  return merged;
}

/** The documents every tab writes whole, and how a save's change to one is made again on another copy of it. */
const SHARED_DOCUMENTS: Record<string, (before: never, after: never, current: never) => unknown> = {
  [BROWSER_STORAGE_KEYS.config]: (before: ProfileJson, after: ProfileJson, current: ProfileJson) => (
    diffSharedConfig(before, after, { ownView: true, keepEdited: true }).apply(current)
  ),
  [BROWSER_STORAGE_KEYS.tickers]: mergeTickerRows,
  [BROWSER_STORAGE_KEYS.pluginState]: mergePluginEntries,
};

/**
 * The saves a stored document holds, by tab: how many, and when the last was made, always later than the ones it was
 * made on. It names the tabs that saved last; under no name is when the latest save of the ones it no longer names was made.
 */
type SavesHeld = Record<string, readonly [count: number, at: number]>;
const NAMED_TABS = 10;

/** The latest saves of a document each tab remembers, its own and the others': this many, in this many characters. */
const REMEMBERED_SAVES = 32;
const REMEMBERED_TEXT = 8_000_000;

/**
 * The counts are blank space after the JSON, two bits a character: one write saves both, and nothing that reads the
 * document sees them. In a key of its own they stop an older release, open in another tab, from adding a listing.
 */
const BLANKS = " \t\n\r";

function withCounts(text: string, held: SavesHeld): string {
  const counts = JSON.stringify(held);
  return text + Array.from(counts, (character) => [6, 4, 2, 0].map((bits) => BLANKS[(character.charCodeAt(0) >> bits) & 3]).join("")).join("");
}

function heldIn(raw: string | null): SavesHeld {
  const blanks = raw?.slice(raw.trimEnd().length) ?? "";
  const counts = blanks.match(/.{4}/gs)?.map((group) => String.fromCharCode([...group].reduce((code, blank) => code * 4 + BLANKS.indexOf(blank), 0)));
  try {
    return JSON.parse(counts?.join("") ?? "{}") as SavesHeld;
  } catch {
    // Intentional ignore: blank space this app did not write counts nothing.
    return {};
  }
}

/** One save of a shared document, as every open tab hears of it. */
interface SharedSave {
  /** The document's key in storage. */
  key: string;
  tab: string;
  count: number;
  at: number;
  /** The saves held by the copy it was made from: it goes on nothing less. */
  on: SavesHeld;
  before: string;
  after: string;
}

function holds(held: SavesHeld, tab: string, count: number, at: number): boolean {
  return held[tab] ? held[tab][0] >= count : at <= (held[""]?.[1] ?? 0);
}

/** Whether a document that holds `held` is without `save`, and can take it. */
function lacks(held: SavesHeld, { tab, count, at, on }: SharedSave): boolean {
  return !holds(held, tab, count, at) && Object.entries(on).every(([other, last]) => !other || holds(held, other, ...last));
}

/** What the keys of one set of saved documents end in: nothing until the first replacement. */
interface SavedKeys {
  rest: string;
  /** Plugin state's end in another set's when there was no room for a second copy of it: it stayed where it was. */
  plugins: string;
}
const PLUGINS = BROWSER_STORAGE_KEYS.pluginState;

function keyOf(key: string, { rest, plugins }: SavedKeys): string {
  return key + (key === PLUGINS ? plugins : rest);
}

/** The keys of a new set. They say when it was made, for a page load to find what a browser that crashed left of one. */
function newKeys(previous: SavedKeys): SavedKeys {
  const suffix = crypto.randomUUID().slice(0, 4);
  let time = Date.now();
  let rest: string;
  // Recovery can replace the workspace twice in one millisecond. Reusing the
  // retained plugin key would hide the sync history stored under its old name.
  do {
    rest = `@${(time++).toString(36)}${suffix}`;
  } while (rest === previous.rest || rest === previous.plugins);
  return { rest, plugins: rest };
}
const LEFTOVER_AFTER_MS = 60_000;

interface SharedDocument {
  /** What is stored, as this tab last read or wrote it, then the document in it and the saves that holds. */
  raw: string | null;
  text: string | null;
  held: SavesHeld;
  /** This tab's saves so far. */
  count: number;
  saves: SharedSave[];
}

/**
 * Local storage as one browser tab uses it.
 *
 * Every open tab writes the same documents whole, and sees another's write only between its own tasks: two writes can
 * cross, even under a Web Lock outside Chrome. So each document says which saves it holds, every tab tells the others
 * of each save it makes, and one that finds a document written without a save makes that change again on top.
 *
 * A reset, or another account's workspace, replaces the documents under new keys. One write says which keys are
 * current, so the change is whole or not made, and a tab still on the old keys can write nothing into the new ones.
 * Without room for both sets, plugin state keeps its key and says itself which set it belongs to (`replaceInPlace`).
 */
export class TabStorage implements StorageLike {
  readonly shared: boolean;
  private readonly tab = `t${crypto.randomUUID().slice(0, 8)}`;
  private keys: SavedKeys;
  private left = false;
  /** What is saved, which this tab leaves as it is while it saves in memory only. */
  private stored?: StorageLike;
  private readonly documents = new Map<string, SharedDocument>();
  private readonly staged = new Map<string, string>();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(
    private storage: StorageLike & { keys?(): string[] },
    events: StorageEvents | undefined = globalThis.window,
    private readonly reload: () => void = () => {},
    /** Where the tabs tell each other of their saves. */
    private readonly channel?: Pick<BroadcastChannel, "postMessage" | "addEventListener">,
  ) {
    this.shared = typeof Storage !== "undefined" && storage instanceof Storage;
    const [now, before] = this.current();
    this.keys = now;
    this.removeLeftovers(now, before);
    events?.addEventListener("storage", ({ key: stored }) => {
      if (this.leaveIfReplaced()) return;
      // No key: the browser's own "clear site data".
      for (const key of Object.values(BROWSER_STORAGE_KEYS)) if (stored === null || stored === keyOf(key, this.keys)) this.changed(key);
    });
    channel?.addEventListener("message", ({ data }: MessageEvent<SharedSave>) => {
      const key = Object.keys(SHARED_DOCUMENTS).find((name) => keyOf(name, this.keys) === data.key);
      if (!key || this.leaveIfReplaced() || this.isOfOldSet(key, data.on)) return;
      this.remember(key, data);
      // Heard of only now, it may be missing from what this tab wrote meanwhile.
      if (lacks(this.document(key).held, data)) this.changed(key);
    });
  }

  getItem(key: string): string | null {
    this.requireCurrent();
    return Object.hasOwn(SHARED_DOCUMENTS, key) ? this.readShared(key).text : this.storage.getItem(keyOf(key, this.keys));
  }

  /** `base` is what the first save of a shared document was made from: this tab's own starting copy. */
  setItem(key: string, value: string, base = "{}"): void {
    this.requireCurrent();
    if (!Object.hasOwn(SHARED_DOCUMENTS, key)) {
      this.storage.setItem(keyOf(key, this.keys), value);
      return;
    }
    const document = this.documents.get(key) ?? this.readShared(key);
    const { held: on, text } = document;
    // The clock may have been set back since.
    const [count, at] = [document.count + 1, Math.max(Date.now(), ...Object.values(on).map(([, made]) => made + 1))];
    this.writeShared(key, value, { ...on, [this.tab]: [count, at] });
    document.count = count;
    const save: SharedSave = { key: keyOf(key, this.keys), tab: this.tab, count, at, on, before: text ?? base, after: value };
    this.remember(key, save);
    this.channel?.postMessage(save);
  }

  removeItem(key: string): void {
    this.requireCurrent();
    this.storage.removeItem(keyOf(key, this.keys));
  }

  /** Calls `listener` when another tab writes or removes `key`. */
  onChange(key: string, listener: () => void): () => void {
    const listeners = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, listeners.add(listener));
    return () => { listeners.delete(listener); };
  }

  private changed(key: string): void {
    if (Object.hasOwn(SHARED_DOCUMENTS, key)) this.readShared(key);
    for (const listener of this.listeners.get(key) ?? []) listener();
  }

  /** Holds a document for the next `replace`, until the returned call. */
  stage(key: string, value: string): () => void {
    this.staged.set(key, value);
    return () => { this.staged.delete(key); };
  }

  /**
   * Puts `documents`, and the staged ones, in place of everything saved but plugin state, where that is kept. This tab
   * carries on with them; the others leave. When storage refuses them, what was saved stays and this throws; a reset,
   * which keeps nothing, is made all the same.
   */
  replace(documents: Record<string, string>, { keepsPluginState = false } = {}): void {
    if (this.stored && !keepsPluginState) {
      // A reset is one of what is saved.
      this.storage = this.stored;
      this.stored = undefined;
      this.keys = this.current()[0];
      this.documents.clear();
    }
    this.requireCurrent();
    const contents = Object.entries({ ...documents, ...Object.fromEntries(this.staged) });
    const plugins = keepsPluginState ? this.readShared(PLUGINS).text : null;
    const before = this.keys;
    const next = newKeys(this.keys);
    try {
      for (const [key, text] of contents) this.storage.setItem(keyOf(key, next), text);
      if (plugins !== null) this.storage.setItem(keyOf(PLUGINS, next), plugins);
      this.makeCurrent(next, before);
      this.documents.clear();
    } catch {
      // Intentional ignore: storage has no room for both sets.
      this.removeDocuments(next);
      this.replaceInPlace(contents, keepsPluginState ? { ...next, plugins: before.plugins } : next, before);
    }
    this.removeDocuments(before);
  }

  /**
   * `replace` in the room that writing over the old documents takes. The new keys are made current first, so no other
   * tab writes to either set from there on, and the old documents go one by one as the new ones need their room. Plugin
   * state stays as it is, with the switch it has under way and the old account's archive. A page that closes in between
   * leaves the old set, which the next load goes back to (`removeLeftovers`), or a new one to finish the switch from.
   */
  private replaceInPlace(contents: Array<[key: string, text: string]>, next: SavedKeys, before: SavedKeys): void {
    const replaced = Object.values(BROWSER_STORAGE_KEYS).filter((key) => keyOf(key, next) !== keyOf(key, before));
    const old = replaced.map((key) => [key, this.storage.getItem(keyOf(key, before))] as const);
    const putBack = () => {
      for (const [key, text] of old) {
        try { if (text !== null) this.storage.setItem(keyOf(key, this.keys), text); } catch (error) { logFailure("web-storage", "Could not put replaced data back")(error); }
      }
    };
    const remove = (keys: string[]) => { for (const key of keys) this.storage.removeItem(keyOf(key, before)); };
    // Drawn or fetched again.
    remove([BROWSER_STORAGE_KEYS.bootFrame, BROWSER_STORAGE_KEYS.session, BROWSER_STORAGE_KEYS.resources]);
    const keepsPluginState = next.plugins !== next.rest;
    try {
      this.makeCurrent(next, before);
    } catch (error) {
      if (keepsPluginState) {
        putBack();
        throw error;
      }
      remove(replaced);
      this.makeCurrent(next, before);
    }
    const { held, text, raw, count } = this.document(PLUGINS);
    this.documents.clear();
    if (keepsPluginState) this.documents.set(PLUGINS, { raw, text, count, held: { ...held, [next.rest]: [0, 0] }, saves: [] });
    const spare = [BROWSER_STORAGE_KEYS.tickers, PLUGINS, BROWSER_STORAGE_KEYS.config].filter((key) => replaced.includes(key));
    try {
      for (const [key, value] of contents) {
        for (;;) {
          try {
            this.storage.setItem(keyOf(key, next), value);
            break;
          } catch (error) {
            if (spare.length === 0) throw error;
            remove(spare.splice(0, 1));
          }
        }
      }
    } catch (error) {
      for (const [key] of contents) this.storage.removeItem(keyOf(key, next));
      if (keepsPluginState) putBack();
      throw error;
    }
  }

  /**
   * From here on this tab saves in memory only: storage has no room for its account's workspace beside the one it holds.
   * False when it does already, or holds nothing worth saving.
   */
  keepInMemory(): boolean {
    if (this.stored || this.leaveIfReplaced()) return false;
    const next = newKeys(this.keys);
    const values = new Map([[BROWSER_SAVED_DATA_KEY, next.rest]]);
    for (const key of Object.values(BROWSER_STORAGE_KEYS)) {
      const text = this.getItem(key);
      if (text !== null) values.set(keyOf(key, next), text);
    }
    // The next load draws it before it knows who is signed in.
    this.storage.removeItem(keyOf(BROWSER_STORAGE_KEYS.bootFrame, this.keys));
    this.stored = this.storage;
    this.storage = {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value); },
      removeItem: (key) => { values.delete(key); },
    };
    this.keys = next;
    return true;
  }

  get isInMemory(): boolean {
    return this.stored !== undefined;
  }

  /** This tab holds nothing worth saving any more: it writes nothing, and loads again. */
  leave(): void {
    this.left = true;
    this.reload();
  }

  private document(key: string): SharedDocument {
    let document = this.documents.get(key);
    if (!document) this.documents.set(key, document = { raw: null, text: null, held: {}, count: 0, saves: [] });
    return document;
  }

  private remember(key: string, save: SharedSave): void {
    const { saves } = this.document(key);
    saves.push(save);
    let size = saves.reduce((sum, { before, after }) => sum + before.length + after.length, 0);
    while (saves.length > REMEMBERED_SAVES || (size > REMEMBERED_TEXT && saves.length > 1)) {
      const { before, after } = saves.shift()!;
      size -= before.length + after.length;
    }
  }

  /** The document as it is stored, with the saves it was written without made again. */
  private readShared(key: string): SharedDocument {
    const document = this.document(key);
    const raw = this.storage.getItem(keyOf(key, this.keys));
    const changed = raw !== document.raw;
    if (changed) {
      const held = heldIn(raw);
      let text = raw?.trimEnd() ?? null;
      if (text !== null && this.isOfOldSet(key, held)) {
        // A tab that had not heard of the replacement wrote over it.
        if (document.text !== null) return this.writeBack(key, document);
        text = withSyncHistoryOf(this.keys.rest, text);
        held[this.keys.rest] = [0, 0];
      } else if (text !== null && this.keepsOldKey(key)) text = withSyncHistoryFound(text);
      Object.assign(document, { raw, text, held });
    }
    // An older release counts no saves: what its document is without it may have deleted. So may a browser's "clear site data".
    if (Object.keys(document.held).length === 0 && (changed || raw !== null)) document.saves = [];
    if (document.text === null || !document.saves.some((save) => lacks(document.held, save))) return document;
    try {
      const merge = SHARED_DOCUMENTS[key]! as (before: unknown, after: unknown, current: unknown) => unknown;
      let value: unknown = JSON.parse(document.text);
      let { held } = document;
      for (let save; (save = document.saves.find((entry) => lacks(held, entry)));) {
        value = merge(JSON.parse(save.before), JSON.parse(save.after), value);
        held = { ...held, [save.tab]: [save.count, save.at] };
      }
      // When storage refuses it, this tab's next save starts from it.
      Object.assign(document, { text: JSON.stringify(value), held });
      this.writeShared(key, document.text, held);
    } catch (error) {
      logFailure("web-storage", "Could not make a save again that another tab wrote over")(error);
      // What cannot be made again is not tried at every read.
      document.saves = document.saves.filter((save) => !lacks(document.held, save));
    }
    return document;
  }

  private writeShared(key: string, text: string, saves: SavesHeld): void {
    const { "": unnamed, ...named } = saves;
    const tabs = Object.entries(named).filter(([tab]) => !tab.startsWith("@")).sort(([, [, a]], [, [, b]]) => b - a);
    const left = tabs.splice(NAMED_TABS)[0]?.[1] ?? unnamed;
    const held: SavesHeld = { ...(left && { "": [0, Math.max(left[1], unnamed?.[1] ?? 0)] }), ...Object.fromEntries(tabs) };
    if (this.keepsOldKey(key)) held[this.keys.rest] = [0, 0];
    const raw = withCounts(this.keepsOldKey(key) ? withSyncHistoryNamed(text, this.keys.rest) : text, held);
    try {
      this.storage.setItem(keyOf(key, this.keys), raw);
    } catch (error) {
      // The boot frame is drawn again: it makes room for what is not.
      const frame = keyOf(BROWSER_STORAGE_KEYS.bootFrame, this.keys);
      if (this.storage.getItem(frame) === null) throw error;
      this.storage.removeItem(frame);
      this.storage.setItem(keyOf(key, this.keys), raw);
    }
    Object.assign(this.document(key), { raw, text, held });
  }

  private writeBack(key: string, document: SharedDocument): SharedDocument {
    try {
      this.writeShared(key, document.text!, document.held);
    } catch (error) {
      logFailure("web-storage", "Could not write plugin state over an older tab's")(error);
    }
    return document;
  }

  private keepsOldKey(key: string): boolean {
    return key === PLUGINS && this.keys.plugins !== this.keys.rest;
  }

  /** Whether what holds `held` was written for the set replaced by this one, under the key both use. */
  private isOfOldSet(key: string, held: SavesHeld): boolean {
    return this.keepsOldKey(key) && !Object.hasOwn(held, this.keys.rest);
  }

  private requireCurrent(): void {
    if (this.leaveIfReplaced()) throw new Error("The saved data was replaced in another tab.");
  }

  leaveIfReplaced(): boolean {
    if (this.left) return true;
    if (this.current()[0].rest === this.keys.rest) return false;
    this.leave();
    this.removeDocuments(this.keys);
    return true;
  }

  /** Removes a set of documents, but not one that is in use. */
  private removeDocuments(keys: SavedKeys): void {
    const [now] = this.current();
    for (const key of Object.values(BROWSER_STORAGE_KEYS)) {
      if (keyOf(key, keys) === keyOf(key, now)) continue;
      try { this.storage.removeItem(keyOf(key, keys)); } catch (error) { logFailure("web-storage", "Could not remove replaced data")(error); }
    }
  }

  /** What a page that closed before it heard of a replacement, or while it made one, left behind. */
  private removeLeftovers(now: SavedKeys, before?: SavedKeys): void {
    try {
      const { config } = BROWSER_STORAGE_KEYS;
      if (before && this.keepsOldKey(PLUGINS) && this.storage.getItem(keyOf(config, now)) === null && this.storage.getItem(keyOf(config, before)) !== null) {
        // It closed with nothing written under the new keys yet: the old ones are as good as they were.
        this.makeCurrent(before);
      } else if (before) this.removeDocuments(before);
      const all = this.storage.keys?.() ?? Object.keys(this.storage);
      for (const key of Object.values(BROWSER_STORAGE_KEYS)) {
        for (const stored of all) {
          if (!stored.startsWith(`${key}@`) || stored === keyOf(key, this.keys)) continue;
          if (parseInt(stored.slice(key.length + 1, key.length + 9), 36) < Date.now() - LEFTOVER_AFTER_MS) this.storage.removeItem(stored);
        }
      }
    } catch (error) {
      logFailure("web-storage", "Could not remove what an earlier page left")(error);
    }
  }

  private makeCurrent(keys: SavedKeys, replaced?: SavedKeys): void {
    const { keys: last } = this;
    this.keys = keys;
    try {
      this.storage.setItem(BROWSER_SAVED_DATA_KEY, [keys, replaced].flatMap((set) => (set ? [set.rest, set.plugins] : [])).join(" "));
    } catch (error) {
      this.keys = last;
      throw error;
    }
  }

  /** The documents in use, then the ones they replaced. */
  private current(): [now: SavedKeys, before?: SavedKeys] {
    try {
      const [rest = "", plugins = rest, ...old] = this.storage.getItem(BROWSER_SAVED_DATA_KEY)?.split(" ") ?? [];
      return [{ rest, plugins }, old.length > 1 ? { rest: old[0]!, plugins: old[1]! } : undefined];
    } catch {
      // Intentional ignore: storage the page cannot read holds no data another tab could replace.
      return [this.keys ?? { rest: "", plugins: "" }];
    }
  }
}

let shared: TabStorage | undefined;

function savesChannel(): BroadcastChannel | undefined {
  try {
    return new BroadcastChannel("gloomberb.web.saves");
  } catch {
    // Intentional ignore: without one, a tab still makes its own saves again, only not those of one that closed.
    return undefined;
  }
}

/** This page's local storage. */
export function tabStorage(): TabStorage {
  return shared ??= new TabStorage(localStorage, window, () => window.location.reload(), savesChannel());
}
