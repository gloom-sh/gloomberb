import { diffSharedConfig } from "../../data/config/store/shared-layout";
import { BROWSER_SAVED_DATA_KEY, BROWSER_STORAGE_KEYS, type StorageLike } from "../../data/json-storage";
import { mergeTickerRows } from "../../data/json-ticker-repository";
import { sameProfileJson, type ProfileJson } from "../../data/profile-merge";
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
    diffSharedConfig(before, after, { ownView: true }).apply(current)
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
 */
export class TabStorage implements StorageLike {
  readonly shared: boolean;
  private readonly tab = `t${crypto.randomUUID().slice(0, 8)}`;
  /** What the current documents' keys end in: nothing until the first replacement. */
  private suffix: string;
  private left = false;
  private readonly documents = new Map<string, SharedDocument>();
  private readonly staged = new Map<string, string>();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(
    private readonly storage: StorageLike,
    events: StorageEvents | undefined = globalThis.window,
    private readonly reload: () => void = () => {},
    /** Where the tabs tell each other of their saves. */
    private readonly channel?: Pick<BroadcastChannel, "postMessage" | "addEventListener">,
  ) {
    this.shared = typeof Storage !== "undefined" && storage instanceof Storage;
    const [suffix, replaced] = this.current();
    this.suffix = suffix;
    // What a tab closed before it heard of the replacement may have left behind.
    if (replaced !== undefined) this.removeDocuments(replaced);
    events?.addEventListener("storage", ({ key: stored }) => {
      if (this.leaveIfReplaced()) return;
      // No key: the browser's own "clear site data".
      for (const key of Object.values(BROWSER_STORAGE_KEYS)) if (stored === null || stored === key + this.suffix) this.changed(key);
    });
    channel?.addEventListener("message", ({ data }: MessageEvent<SharedSave>) => {
      const key = Object.keys(SHARED_DOCUMENTS).find((name) => name + this.suffix === data.key);
      if (!key || this.leaveIfReplaced()) return;
      this.remember(key, data);
      // Heard of only now, it may be missing from what this tab wrote meanwhile.
      if (lacks(this.document(key).held, data)) this.changed(key);
    });
  }

  getItem(key: string): string | null {
    this.requireCurrent();
    return Object.hasOwn(SHARED_DOCUMENTS, key) ? this.readShared(key).text : this.storage.getItem(key + this.suffix);
  }

  /** `base` is what the first save of a shared document was made from: this tab's own starting copy. */
  setItem(key: string, value: string, base = "{}"): void {
    this.requireCurrent();
    if (!Object.hasOwn(SHARED_DOCUMENTS, key)) {
      this.storage.setItem(key + this.suffix, value);
      return;
    }
    const document = this.documents.get(key) ?? this.readShared(key);
    const { held: on, text } = document;
    // The clock may have been set back since.
    const [count, at] = [document.count + 1, Math.max(Date.now(), ...Object.values(on).map(([, made]) => made + 1))];
    this.writeShared(key, value, { ...on, [this.tab]: [count, at] });
    document.count = count;
    const save: SharedSave = { key: key + this.suffix, tab: this.tab, count, at, on, before: text ?? base, after: value };
    this.remember(key, save);
    this.channel?.postMessage(save);
  }

  removeItem(key: string): void {
    this.requireCurrent();
    this.storage.removeItem(key + this.suffix);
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
   * Puts `documents`, and the staged ones, in place of everything saved. This tab carries on with them; the others
   * leave. When storage refuses any of it, everything stays as it was and this throws.
   */
  replace(documents: Record<string, string | null>): void {
    this.requireCurrent();
    const suffix = `@${crypto.randomUUID().slice(0, 8)}`;
    const replaced = this.suffix;
    try {
      for (const [key, text] of Object.entries({ ...documents, ...Object.fromEntries(this.staged) })) {
        if (text !== null) this.storage.setItem(key + suffix, text);
      }
      this.suffix = suffix;
      this.storage.setItem(BROWSER_SAVED_DATA_KEY, `${suffix} ${replaced}`);
    } catch (error) {
      this.suffix = replaced;
      this.removeDocuments(suffix);
      throw error;
    }
    this.documents.clear();
    this.removeDocuments(replaced);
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
    const raw = this.storage.getItem(key + this.suffix);
    const changed = raw !== document.raw;
    if (changed) Object.assign(document, { raw, text: raw?.trimEnd() ?? null, held: heldIn(raw) });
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
    const tabs = Object.entries(named).sort(([, [, a]], [, [, b]]) => b - a);
    const left = tabs.splice(NAMED_TABS)[0]?.[1] ?? unnamed;
    const held: SavesHeld = { ...(left && { "": [0, Math.max(left[1], unnamed?.[1] ?? 0)] }), ...Object.fromEntries(tabs) };
    const raw = withCounts(text, held);
    this.storage.setItem(key + this.suffix, raw);
    Object.assign(this.document(key), { raw, text, held });
  }

  private requireCurrent(): void {
    if (this.leaveIfReplaced()) throw new Error("The saved data was replaced in another tab.");
  }

  private leaveIfReplaced(): boolean {
    if (this.left) return true;
    if (this.current()[0] === this.suffix) return false;
    this.leave();
    this.removeDocuments(this.suffix);
    return true;
  }

  private removeDocuments(suffix: string): void {
    for (const key of Object.values(BROWSER_STORAGE_KEYS)) {
      try { this.storage.removeItem(key + suffix); } catch (error) { logFailure("web-storage", "Could not remove replaced data")(error); }
    }
  }

  /** What the current documents' keys end in, then the same for the ones they replaced. */
  private current(): [suffix: string, replaced?: string] {
    try {
      const [suffix = "", replaced] = this.storage.getItem(BROWSER_SAVED_DATA_KEY)?.split(" ") ?? [];
      return [suffix, replaced];
    } catch {
      // Intentional ignore: storage the page cannot read holds no data another tab could replace.
      return [this.suffix ?? ""];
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
