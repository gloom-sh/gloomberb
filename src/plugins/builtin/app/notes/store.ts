import {
  apiClient,
  type CloudNote,
  type CloudNoteScope,
  type CloudNoteSummary,
  NoteConflictError,
  type NoteKind,
} from "../../../../api-client";
import type { PluginPersistence } from "../../../../types/plugin";
import type { NoteFileEntry, NotesListOptions, QuickNoteEntry } from "./files";

export { NoteConflictError };

const QUICK_KEY = /^__note-(.+)__$/;
/** The schema of a Cloud store's saved copy of its notes (`cloudNotesCacheKey`). */
export const CLOUD_NOTES_CACHE_SCHEMA_VERSION = 2;
const CACHE_SCHEMA_VERSION = CLOUD_NOTES_CACHE_SCHEMA_VERSION;

/** What the notes tabs need from wherever notes live. */
export interface NotesStore {
  /** True while saves cannot land: signed out, offline, or a team store without a session. */
  readonly readOnly: boolean;
  /** Who this store belongs to, for section headers and owner pickers. */
  readonly owner: NoteOwner;
  load(key: string): Promise<string>;
  save(key: string, text: string, options?: { title?: string | null }): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every note, newest first. */
  list(options?: NotesListOptions): Promise<NoteFileEntry[]>;
  /** The quick notes' ids and titles. */
  loadQuickNotesIndex(options?: { strict?: boolean }): Promise<QuickNoteEntry[]>;
  saveQuickNotesIndex(entries: QuickNoteEntry[]): Promise<void>;
  quickNoteKey(id: string): string;
  /** Called after a server-side change so the next load sees it. */
  invalidate?(key?: string): void;
}

export type NoteOwner = { kind: "user" } | { kind: "team"; teamId: string };

export function noteOwnerKey(owner: NoteOwner): string {
  return owner.kind === "user" ? "user" : `team:${owner.teamId}`;
}

/** The plugin state key under which a Cloud store keeps one account's copy of an owner's notes, which it reads offline. */
export function cloudNotesCacheKey(owner: NoteOwner, accountId: string): string {
  return `notes:cache:account:${encodeURIComponent(accountId)}:${noteOwnerKey(owner)}`;
}

function noteOwnerScope(owner: NoteOwner): CloudNoteScope {
  return owner.kind === "user" ? { scope: "user" } : { scope: "team", teamId: owner.teamId };
}

/** Splits a store key into the cloud (kind, key) pair. */
export function splitNoteKey(key: string): { kind: NoteKind; key: string } {
  const quick = QUICK_KEY.exec(key);
  return quick?.[1] ? { kind: "quick", key: quick[1] } : { kind: "ticker", key: key.toUpperCase() };
}

function joinNoteKey(kind: NoteKind, key: string): string {
  return kind === "quick" ? `__note-${key}__` : key;
}

interface CachedNote {
  id: string;
  revision: number;
  title: string | null;
  content: string;
  updatedAt: string;
  updatedBy: string;
}

type Cache = Record<string, CachedNote>;

interface StoredNotesCache {
  accountId: string;
  entries: Cache;
}

export function isStoredNotesCacheFor(value: unknown, accountId: string): value is StoredNotesCache {
  if (!accountId || !value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<StoredNotesCache>;
  return record.accountId === accountId
    && !!record.entries
    && typeof record.entries === "object"
    && !Array.isArray(record.entries);
}

export type CloudNotesClient = Pick<
  typeof apiClient,
  "isVerified" | "listCloudNotes" | "getCloudNote" | "putCloudNote" | "deleteCloudNote"
> & Partial<Pick<typeof apiClient, "getCurrentUser" | "getConfirmedDisplayUser">>;

export interface CloudNotesStoreOptions {
  /** Explicit account binding (used when a caller already resolved the session identity). */
  accountId?: string | null;
  /** Dynamic account binding; falls back to the client's confirmed user when omitted. */
  getAccountId?: () => string | null;
}

const MAX_INVALIDATION_RETRIES = 4;

/** Thrown when an in-flight Cloud notes read or write is superseded by sign-out or an account change. */
export class NotesSessionChangedError extends Error {
  constructor(message = "The Gloom Cloud session changed while accessing notes.") {
    super(message);
    this.name = "NotesSessionChangedError";
  }
}

/**
 * Cloud notes for one owner with a read-through cache in plugin persistence.
 * Reads go to the server when a session exists and fall back to the cache
 * otherwise; writes carry If-Match so an edit by a teammate since the note
 * was loaded surfaces as NoteConflictError instead of being overwritten.
 */
export class CloudNotesStore implements NotesStore {
  private index: Map<string, CloudNoteSummary> | null = null;
  private indexPromise: Promise<Map<string, CloudNoteSummary>> | null = null;
  private indexAccountId: string | null = null;
  private indexPromiseAccountId: string | null = null;
  private indexPromiseGeneration = 0;
  private generation = 0;

  constructor(
    readonly owner: NoteOwner,
    private readonly persistence: Pick<PluginPersistence, "getState" | "setState"> | null,
    private readonly client: CloudNotesClient = apiClient,
    private readonly options: CloudNotesStoreOptions = {},
  ) {}

  get readOnly(): boolean {
    return !this.client.isVerified();
  }

  /** The account id currently bound to this store, or null when signed out/unconfirmed. */
  activeAccountId(): string | null {
    return this.currentAccountId();
  }

  private hasLiveAccountSource(): boolean {
    return typeof this.client.getConfirmedDisplayUser === "function"
      || typeof this.client.getCurrentUser === "function";
  }

  private liveVerifiedAccountId(): string | null {
    const user = this.client.getConfirmedDisplayUser
      ? this.client.getConfirmedDisplayUser()
      : this.client.getCurrentUser?.() ?? null;
    return user?.id || null;
  }

  private liveOfflineAccountId(): string | null {
    const user = this.client.getConfirmedDisplayUser?.() ?? this.client.getCurrentUser?.() ?? null;
    return user?.id || null;
  }

  private resolveBoundAccountId(bound: string | null): string | null {
    if (!bound) return null;
    if (!this.hasLiveAccountSource()) return bound;
    if (!this.readOnly) {
      return this.liveVerifiedAccountId() === bound ? bound : null;
    }
    const live = this.liveOfflineAccountId();
    return live && live !== bound ? null : bound;
  }

  private currentAccountId(): string | null {
    if (this.options.getAccountId) {
      return this.resolveBoundAccountId(this.options.getAccountId() || null);
    }
    if (this.options.accountId !== undefined) {
      return this.resolveBoundAccountId(this.options.accountId || null);
    }
    return this.liveVerifiedAccountId();
  }

  private ensureSameAccount(accountId: string): void {
    if (this.readOnly || this.currentAccountId() !== accountId) {
      throw new NotesSessionChangedError();
    }
  }

  private readCache(accountId = this.currentAccountId()): Cache {
    if (!this.persistence || !accountId) return {};
    const raw = this.persistence.getState<unknown>(cloudNotesCacheKey(this.owner, accountId), {
      schemaVersion: CACHE_SCHEMA_VERSION,
    });
    return isStoredNotesCacheFor(raw, accountId) ? { ...raw.entries } : {};
  }

  private writeCache(mutate: (cache: Cache) => void, accountId = this.currentAccountId()): void {
    if (!this.persistence || !accountId) return;
    const cache = this.readCache(accountId);
    mutate(cache);
    this.persistence.setState(
      cloudNotesCacheKey(this.owner, accountId),
      { accountId, entries: cache } satisfies StoredNotesCache,
      { schemaVersion: CACHE_SCHEMA_VERSION },
    );
  }

  private remember(key: string, note: CloudNote, accountId = this.currentAccountId()): void {
    if (!accountId) return;
    this.writeCache((cache) => {
      cache[key] = {
        id: note.id,
        revision: note.revision,
        title: note.title,
        content: note.content,
        updatedAt: note.updatedAt,
        updatedBy: note.updatedBy.username ? `@${note.updatedBy.username}` : note.updatedBy.displayName,
      };
    }, accountId);
    if (this.indexAccountId === accountId) {
      this.index?.set(key, { ...note, size: note.content.length });
    }
  }

  cached(key: string): CachedNote | null {
    return this.readCache()[key] ?? null;
  }

  invalidate(key?: string): void {
    this.generation += 1;
    this.index = null;
    this.indexPromise = null;
    this.indexAccountId = null;
    this.indexPromiseAccountId = null;
    if (key) this.writeCache((cache) => { delete cache[key]; });
  }

  private async loadIndexFor(accountId: string): Promise<{ index: Map<string, CloudNoteSummary>; generation: number }> {
    for (let attempt = 0; attempt <= MAX_INVALIDATION_RETRIES; attempt += 1) {
      this.ensureSameAccount(accountId);
      if (this.indexAccountId !== accountId) {
        this.index = null;
        this.indexAccountId = null;
      }
      if (this.index && this.indexAccountId === accountId) {
        return { index: this.index, generation: this.generation };
      }

      let promise: Promise<Map<string, CloudNoteSummary>>;
      let startedGeneration: number;
      if (this.indexPromise && this.indexPromiseAccountId === accountId) {
        promise = this.indexPromise;
        startedGeneration = this.indexPromiseGeneration;
      } else {
        startedGeneration = this.generation;
        const created = this.client.listCloudNotes(noteOwnerScope(this.owner))
          .then((items) => {
            const index = new Map(items.map((item) => [joinNoteKey(item.kind, item.key), item]));
            if (this.generation === startedGeneration && this.currentAccountId() === accountId && !this.readOnly) {
              this.index = index;
              this.indexAccountId = accountId;
              // Drop cached bodies for notes that no longer exist upstream.
              this.writeCache((cache) => {
                for (const key of Object.keys(cache)) {
                  if (!index.has(key)) delete cache[key];
                }
              }, accountId);
            }
            return index;
          })
          .finally(() => {
            if (this.indexPromise === created) {
              this.indexPromise = null;
              this.indexPromiseAccountId = null;
            }
          });
        this.indexPromise = created;
        this.indexPromiseAccountId = accountId;
        this.indexPromiseGeneration = startedGeneration;
        promise = created;
      }

      let index: Map<string, CloudNoteSummary>;
      try {
        index = await promise;
      } catch (error) {
        this.ensureSameAccount(accountId);
        if (this.generation !== startedGeneration) continue;
        throw error;
      }
      this.ensureSameAccount(accountId);
      if (this.generation === startedGeneration) {
        return { index, generation: startedGeneration };
      }
      // Same-account invalidation occurred while the index loaded; retry with a fresh read.
    }
    throw new Error("Notes changed repeatedly while loading. Try again.");
  }

  async load(key: string): Promise<string> {
    const accountId = this.currentAccountId();
    if (this.readOnly) return this.readCache(accountId)[key]?.content ?? "";
    if (!accountId) throw new NotesSessionChangedError();

    for (let attempt = 0; attempt <= MAX_INVALIDATION_RETRIES; attempt += 1) {
      this.ensureSameAccount(accountId);
      const attemptGeneration = this.generation;
      let loaded: { index: Map<string, CloudNoteSummary>; generation: number };
      try {
        loaded = await this.loadIndexFor(accountId);
      } catch (error) {
        if (error instanceof NotesSessionChangedError) throw error;
        if (this.currentAccountId() !== accountId) throw new NotesSessionChangedError();
        if (!this.readOnly && this.generation !== attemptGeneration) continue;
        const fallback = this.readCache(accountId)[key] ?? null;
        if (fallback) return fallback.content;
        throw error;
      }
      this.ensureSameAccount(accountId);
      const { index, generation } = loaded;
      if (this.generation !== generation) continue;

      const cached = this.readCache(accountId)[key] ?? null;
      const summary = index.get(key);
      if (!summary) {
        if (cached) this.writeCache((cache) => { delete cache[key]; }, accountId);
        return "";
      }
      if (cached && cached.id === summary.id && cached.revision === summary.revision) {
        return cached.content;
      }
      let note: CloudNote | null;
      try {
        note = await this.client.getCloudNote(summary.id);
      } catch (error) {
        if (this.readOnly || this.currentAccountId() !== accountId) throw new NotesSessionChangedError();
        if (this.generation !== generation) continue;
        throw error;
      }
      this.ensureSameAccount(accountId);
      if (this.generation !== generation) continue;
      if (!note) return "";
      this.remember(key, note, accountId);
      return note.content;
    }
    throw new Error("Notes changed repeatedly while loading. Try again.");
  }

  async save(key: string, text: string, options: { title?: string | null } = {}): Promise<void> {
    if (this.readOnly) throw new Error("Sign in to save notes to Gloom Cloud.");
    const accountId = this.currentAccountId();
    if (!accountId) throw new NotesSessionChangedError();
    const generation = this.generation;
    const { kind, key: cloudKey } = splitNoteKey(key);
    const cached = this.readCache(accountId)[key] ?? null;
    if (cached && cached.content === text && (options.title === undefined || options.title === cached.title)) return;
    const note = await this.client.putCloudNote({
      scope: noteOwnerScope(this.owner),
      kind,
      key: cloudKey,
      content: text,
      ...(options.title !== undefined ? { title: options.title } : cached ? { title: cached.title } : {}),
      ...(cached ? { expectedRevision: cached.revision } : {}),
    });
    this.ensureSameAccount(accountId);
    if (generation === this.generation) {
      this.remember(key, note, accountId);
    }
  }

  /** Accepts the server's copy after a conflict, so the next save is clean. */
  acceptCurrent(key: string, current: CloudNote): void {
    this.remember(key, current);
  }

  /** Forces the next save to overwrite whatever the server holds. */
  forgetRevision(key: string): void {
    this.writeCache((cache) => {
      const entry = cache[key];
      if (entry) cache[key] = { ...entry, revision: 0 };
    });
  }

  async delete(key: string): Promise<void> {
    if (this.readOnly) throw new Error("Sign in to delete notes in Gloom Cloud.");
    const accountId = this.currentAccountId();
    if (!accountId) throw new NotesSessionChangedError();
    for (let attempt = 0; attempt <= MAX_INVALIDATION_RETRIES; attempt += 1) {
      this.ensureSameAccount(accountId);
      const { index, generation } = await this.loadIndexFor(accountId);
      this.ensureSameAccount(accountId);
      if (this.generation !== generation) continue;
      const summary = index.get(key);
      if (summary) await this.client.deleteCloudNote(summary.id);
      this.ensureSameAccount(accountId);
      if (this.generation === generation) {
        index.delete(key);
        this.writeCache((cache) => { delete cache[key]; }, accountId);
      }
      return;
    }
    throw new Error("Notes changed repeatedly while deleting. Try again.");
  }

  async list(): Promise<NoteFileEntry[]> {
    const accountId = this.currentAccountId();
    if (this.readOnly) {
      return Object.entries(this.readCache(accountId))
        .map(([key, entry]) => ({ key, text: entry.content, updatedAt: Date.parse(entry.updatedAt) || 0 }))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    }
    if (!accountId) throw new NotesSessionChangedError();

    for (let attempt = 0; attempt <= MAX_INVALIDATION_RETRIES; attempt += 1) {
      this.ensureSameAccount(accountId);
      const { index, generation } = await this.loadIndexFor(accountId);
      this.ensureSameAccount(accountId);
      if (this.generation !== generation) continue;
      const entries: NoteFileEntry[] = [];
      let invalidated = false;
      for (const [key, summary] of index) {
        this.ensureSameAccount(accountId);
        if (this.generation !== generation) {
          invalidated = true;
          break;
        }
        const text = await this.load(key);
        this.ensureSameAccount(accountId);
        if (this.generation !== generation) {
          invalidated = true;
          break;
        }
        entries.push({ key, text, updatedAt: Date.parse(summary.updatedAt) || 0 });
      }
      if (invalidated) continue;
      this.ensureSameAccount(accountId);
      if (this.generation !== generation) continue;
      return entries.sort((a, b) => b.updatedAt - a.updatedAt);
    }
    throw new Error("Notes changed repeatedly while listing. Try again.");
  }

  async loadQuickNotesIndex(): Promise<QuickNoteEntry[]> {
    const accountId = this.currentAccountId();
    if (this.readOnly) {
      return Object.entries(this.readCache(accountId))
        .filter(([key]) => QUICK_KEY.test(key))
        .map(([key, entry]) => ({ id: splitNoteKey(key).key, title: entry.title ?? "Note", updatedAt: Date.parse(entry.updatedAt) || undefined }));
    }
    if (!accountId) throw new NotesSessionChangedError();

    for (let attempt = 0; attempt <= MAX_INVALIDATION_RETRIES; attempt += 1) {
      this.ensureSameAccount(accountId);
      const { index, generation } = await this.loadIndexFor(accountId);
      this.ensureSameAccount(accountId);
      if (this.generation !== generation) continue;
      return [...index.values()]
        .filter((summary) => summary.kind === "quick")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map((summary) => ({
          id: summary.key,
          title: summary.title ?? "Note",
          updatedAt: Date.parse(summary.updatedAt) || undefined,
          ...(summary.createdBy !== undefined ? { createdBy: summary.createdBy } : {}),
        }));
    }
    throw new Error("Notes changed repeatedly while loading quick notes. Try again.");
  }

  /**
   * The index is the server's list, so saving it means writing titles: new
   * tabs become empty notes and renamed tabs carry their body along.
   */
  async saveQuickNotesIndex(entries: QuickNoteEntry[]): Promise<void> {
    if (this.readOnly) return;
    const accountId = this.currentAccountId();
    if (!accountId) throw new NotesSessionChangedError();
    for (let attempt = 0; attempt <= MAX_INVALIDATION_RETRIES; attempt += 1) {
      this.ensureSameAccount(accountId);
      const { index, generation } = await this.loadIndexFor(accountId);
      this.ensureSameAccount(accountId);
      if (this.generation !== generation) continue;
      let invalidated = false;
      for (const entry of entries) {
        this.ensureSameAccount(accountId);
        if (this.generation !== generation) {
          invalidated = true;
          break;
        }
        const key = joinNoteKey("quick", entry.id);
        const summary = index.get(key);
        if (summary && summary.title === entry.title) continue;
        const content = summary ? await this.load(key) : "";
        this.ensureSameAccount(accountId);
        if (this.generation !== generation) {
          invalidated = true;
          break;
        }
        const cached = this.readCache(accountId)[key] ?? null;
        const note = await this.client.putCloudNote({
          scope: noteOwnerScope(this.owner),
          kind: "quick",
          key: entry.id,
          title: entry.title,
          content,
          ...(cached ? { expectedRevision: cached.revision } : {}),
        });
        this.ensureSameAccount(accountId);
        if (generation === this.generation) {
          this.remember(key, note, accountId);
        }
      }
      if (!invalidated) return;
    }
    throw new Error("Notes changed repeatedly while saving quick notes. Try again.");
  }

  quickNoteKey(id: string): string {
    return joinNoteKey("quick", id);
  }
}

/** One store per owner, created lazily; the registry decides cloud or disk. */
export class NotesStoreRegistry {
  private readonly stores = new Map<string, NotesStore>();

  constructor(
    private readonly options: {
      persistence: PluginPersistence | null;
      /** The disk store for personal notes while signed out. */
      files: NotesStore;
      isSignedIn: () => boolean;
      client?: CloudNotesClient;
      getAccountId?: () => string | null;
    },
  ) {}

  /** Personal notes: cloud when signed in, the files on disk otherwise. */
  personal(): NotesStore {
    if (!this.options.isSignedIn()) return this.options.files;
    return this.forOwner({ kind: "user" });
  }

  forOwner(owner: NoteOwner): NotesStore {
    if (owner.kind === "user" && !this.options.isSignedIn()) return this.options.files;
    const key = noteOwnerKey(owner);
    let store = this.stores.get(key);
    if (!store) {
      store = new CloudNotesStore(
        owner,
        this.options.persistence,
        this.options.client,
        this.options.getAccountId ? { getAccountId: this.options.getAccountId } : {},
      );
      this.stores.set(key, store);
    }
    return store;
  }

  cloud(owner: NoteOwner): CloudNotesStore | null {
    const store = this.forOwner(owner);
    return store instanceof CloudNotesStore ? store : null;
  }

  invalidateAll(): void {
    for (const store of this.stores.values()) store.invalidate?.();
  }
}
