import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { apiClient, type AuthUser, type CloudNote, type CloudNoteSummary } from "../../../../api-client";
import type { HeadlessPaneContext } from "../../../../types/headless";
import type { PluginPersistence } from "../../../../types/plugin";
import { diskNotesFilesIO, isNotesFile, NotesFiles } from "./files";
import { notesHeadless } from "./headless";
import { notesPlugin } from "./index";
import { migrateLocalNotes, notesMigratedAt, notesMigrationOwner } from "./migration";
import {
  CLOUD_NOTES_CACHE_SCHEMA_VERSION,
  CloudNotesStore,
  cloudNotesCacheKey,
  NotesSessionChangedError,
  type CloudNotesClient,
} from "./store";

const tempDirs: string[] = [];

afterEach(() => {
  apiClient.dispose();
  apiClient.setSessionToken(null);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createMemoryPersistence() {
  const state = new Map<string, { value: unknown; schemaVersion: number; savedAt: number }>();
  const persistence: Pick<PluginPersistence, "getState" | "setState"> = {
    getState: <T,>(key: string, options?: { schemaVersion?: number }) => {
      const entry = state.get(key);
      if (!entry) return null;
      if (options?.schemaVersion !== undefined && entry.schemaVersion !== options.schemaVersion) return null;
      return entry.value as T;
    },
    setState: (key, value, options) => {
      state.set(key, { value, schemaVersion: options?.schemaVersion ?? 1, savedAt: Date.now() });
    },
  };
  return { state, persistence };
}

function makeNote(overrides: Partial<CloudNote> & { id: string; key: string; content: string }): CloudNote {
  const { id, key, content, ...rest } = overrides;
  return {
    id,
    kind: "ticker",
    key,
    title: null,
    content,
    revision: 1,
    owner: { kind: "user", id: "acct-a" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    createdBy: "alice",
    updatedBy: { id: "acct-a", username: "alice", displayName: "Alice" },
    ...rest,
  };
}

function toSummary(note: CloudNote): CloudNoteSummary {
  const { content, ...rest } = note;
  return { ...rest, size: content.length };
}

describe("CloudNotesStore account-scoped cache", () => {
  test("isolates personal and team caches across sign-out, account switch, online revision collisions, and offline reads", async () => {
    const { persistence } = createMemoryPersistence();
    let activeUser: { id: string; emailVerified: boolean } | null = { id: "acct-a", emailVerified: true };
    let verified = true;
    let offline = false;

    const noteA = makeNote({ id: "note-a-1", key: "AAPL", content: "Account A private AAPL thesis", revision: 1 });
    const quickA = makeNote({
      id: "quick-a-1",
      kind: "quick",
      key: "memo",
      title: "A Memo",
      content: "Account A quick note",
      revision: 1,
    });
    const teamNoteA = makeNote({
      id: "team-note-a-1",
      key: "NVDA",
      content: "Account A view of team note",
      revision: 1,
      owner: { kind: "team", id: "team-1" },
    });
    // Account B has a different note id on the same symbol and SAME revision 1.
    const noteB = makeNote({
      id: "note-b-1",
      key: "AAPL",
      content: "Account B own AAPL note",
      revision: 1,
      owner: { kind: "user", id: "acct-b" },
      updatedBy: { id: "acct-b", username: "bob", displayName: "Bob" },
    });
    const teamNoteB = makeNote({
      id: "team-note-b-1",
      key: "NVDA",
      content: "Account B view of team note",
      revision: 1,
      owner: { kind: "team", id: "team-1" },
      updatedBy: { id: "acct-b", username: "bob", displayName: "Bob" },
    });

    const notesByAccount: Record<string, { user: CloudNote[]; team: CloudNote[] }> = {
      "acct-a": { user: [noteA, quickA], team: [teamNoteA] },
      "acct-b": { user: [noteB], team: [teamNoteB] },
    };
    const allNotes = new Map<string, CloudNote>([noteA, quickA, teamNoteA, noteB, teamNoteB].map((n) => [n.id, n]));
    const fetchedIds: string[] = [];

    const client: CloudNotesClient = {
      isVerified: () => verified && !!activeUser?.emailVerified,
      getCurrentUser: () => (activeUser ? { ...activeUser, username: activeUser.id, name: activeUser.id, email: "", image: null, createdAt: "", updatedAt: "" } : null),
      getConfirmedDisplayUser: () => (activeUser ? { ...activeUser, username: activeUser.id, name: activeUser.id, email: "", image: null, createdAt: "", updatedAt: "" } : null),
      listCloudNotes: async (scope) => {
        if (offline) throw new Error("network down");
        const bucket = activeUser ? notesByAccount[activeUser.id] : null;
        const list = scope.scope === "team" ? bucket?.team ?? [] : bucket?.user ?? [];
        return list.map(toSummary);
      },
      getCloudNote: async (id) => {
        if (offline) throw new Error("network down");
        fetchedIds.push(id);
        return allNotes.get(id) ?? null;
      },
      putCloudNote: async (input) => {
        const current = makeNote({
          id: `saved-${activeUser?.id}-${input.key}`,
          kind: input.kind,
          key: input.key,
          title: input.title ?? null,
          content: input.content,
          revision: (input.expectedRevision ?? 0) + 1,
        });
        return current;
      },
      deleteCloudNote: async () => {},
    };

    const userStore = new CloudNotesStore({ kind: "user" }, persistence, client);
    const teamStore = new CloudNotesStore({ kind: "team", teamId: "team-1" }, persistence, client);

    // 1. Account A loads and caches personal + quick + team notes online.
    expect(await userStore.load("AAPL")).toBe("Account A private AAPL thesis");
    expect(await userStore.load("__note-memo__")).toBe("Account A quick note");
    expect(await teamStore.load("NVDA")).toBe("Account A view of team note");
    expect(fetchedIds).toEqual(["note-a-1", "quick-a-1", "team-note-a-1"]);

    // 2. Account A signs out: readOnly paths never expose A's cached notes.
    activeUser = null;
    verified = false;
    userStore.invalidate();
    teamStore.invalidate();
    expect(await userStore.load("AAPL")).toBe("");
    expect(await userStore.list()).toEqual([]);
    expect(await userStore.loadQuickNotesIndex()).toEqual([]);
    expect(await teamStore.load("NVDA")).toBe("");

    // 3. Account B signs in OFFLINE (readOnly path): never reads A's personal or team cache.
    activeUser = { id: "acct-b", emailVerified: true };
    verified = false;
    expect(await userStore.load("AAPL")).toBe("");
    expect(await userStore.list()).toEqual([]);
    expect(await userStore.loadQuickNotesIndex()).toEqual([]);
    expect(await teamStore.load("NVDA")).toBe("");

    // 4. Account B goes ONLINE: same ticker & same revision 1 fetches B's own note, never reuses A's.
    verified = true;
    offline = false;
    expect(await userStore.load("AAPL")).toBe("Account B own AAPL note");
    expect(await teamStore.load("NVDA")).toBe("Account B view of team note");
    expect(fetchedIds).toContain("note-b-1");
    expect(fetchedIds).toContain("team-note-b-1");

    // 5. Same cache entry with matching revision but different id still refetches from server.
    const replacedNoteB = makeNote({
      ...noteB,
      id: "note-b-recreated",
      content: "Account B recreated note",
      revision: 1,
    });
    notesByAccount["acct-b"]!.user = [replacedNoteB];
    allNotes.set(replacedNoteB.id, replacedNoteB);
    userStore.invalidate();
    expect(await userStore.load("AAPL")).toBe("Account B recreated note");
    expect(fetchedIds).toContain("note-b-recreated");

    // 6. Account A signs back in OFFLINE: A still reads its own cached personal, quick, and team notes.
    activeUser = { id: "acct-a", emailVerified: true };
    verified = false;
    userStore.invalidate();
    teamStore.invalidate();
    expect(await userStore.load("AAPL")).toBe("Account A private AAPL thesis");
    expect(await userStore.loadQuickNotesIndex()).toEqual([
      expect.objectContaining({ id: "memo", title: "A Memo" }),
    ]);
    expect((await userStore.list()).map((entry) => entry.key).sort()).toEqual(["AAPL", "__note-memo__"]);
    expect(await teamStore.load("NVDA")).toBe("Account A view of team note");

    // And when verified is true while the network fails, load() falls back to A's own cache.
    verified = true;
    offline = true;
    userStore.invalidate();
    expect(await userStore.load("AAPL")).toBe("Account A private AAPL thesis");
  });

  test("headless NOTE offline fallback reads only the matching account's saved cache", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gloom-notes-headless-"));
    tempDirs.push(dir);
    const savedAt = Date.parse("2026-10-05T12:00:00.000Z");
    const stateMap = new Map<string, { value: unknown; savedAt: number; schemaVersion: number }>();
    const setSaved = (pluginId: string, key: string, value: unknown, schemaVersion: number) => {
      stateMap.set(`${pluginId}:${key}`, { value, savedAt, schemaVersion });
    };
    setSaved("notes", cloudNotesCacheKey({ kind: "user" }, "acct-a"), {
      accountId: "acct-a",
      entries: {
        "__note-alpha__": {
          id: "n-1",
          revision: 1,
          title: "Alpha",
          content: "Account A offline quick note",
          updatedAt: "2026-10-05T11:00:00.000Z",
          updatedBy: "@alice",
        },
      },
    }, CLOUD_NOTES_CACHE_SCHEMA_VERSION);
    setSaved("gloomberb-cloud", "resume:session", {
      sessionToken: "tok-a",
      user: { id: "acct-a", username: "alice", emailVerified: true },
    }, 1);

    const originalEnsure = apiClient.ensureVerifiedSession.bind(apiClient);
    apiClient.ensureVerifiedSession = async () => {
      throw new Error("offline");
    };

    const makeContext = (): HeadlessPaneContext => ({
      config: { dataDir: dir } as HeadlessPaneContext["config"],
      readSavedState: <T,>(pluginId: string, key: string, schemaVersion?: number) => {
        const hit = stateMap.get(`${pluginId}:${key}`);
        if (!hit) return null;
        if (schemaVersion !== undefined && hit.schemaVersion !== schemaVersion) return null;
        return { value: hit.value as T, savedAt: hit.savedAt };
      },
    } as unknown as HeadlessPaneContext);

    const loadArgs = { rawArgument: "", argument: "", symbols: [], options: {} };
    try {
      // Account A's token matches saved session for acct-a -> offline fallback reads A's own notes.
      apiClient.setSessionToken("tok-a");
      const loadedA = await notesHeadless.load(loadArgs, makeContext());
      expect(loadedA.rows).toHaveLength(1);
      expect(loadedA.rows[0]).toMatchObject({ id: "alpha", title: "Alpha", text: "Account A offline quick note" });

      // Token for Account B does not match saved session for acct-a -> fails without reading A's notes.
      apiClient.setSessionToken("tok-b");
      await expect(notesHeadless.load(loadArgs, makeContext())).rejects.toThrow("no copy of your notes");

      // Saved session updated to Account B -> still never reads A's notes.
      setSaved("gloomberb-cloud", "resume:session", {
        sessionToken: "tok-b",
        user: { id: "acct-b", username: "bob", emailVerified: true },
      }, 1);
      await expect(notesHeadless.load(loadArgs, makeContext())).rejects.toThrow("no copy of your notes");
    } finally {
      apiClient.ensureVerifiedSession = originalEnsure;
    }
  });

  test("notes file validation and disk IO enforce containment inside dataDir", async () => {
    expect(isNotesFile("AAPL.md")).toBe(true);
    expect(isNotesFile("BTC/USD.md")).toBe(true);
    expect(isNotesFile("__quick-notes-index__.json")).toBe(true);
    for (const bad of ["", "../AAPL.md", "a/../../AAPL.md", "/etc/passwd.md", "a\\b.md", "C:/AAPL.md", ".md", "a/.md", "AAPL\0.md", "config.json"]) {
      expect([bad, isNotesFile(bad)]).toEqual([bad, false]);
    }

    const dir = mkdtempSync(join(tmpdir(), "gloom-notes-io-"));
    tempDirs.push(dir);
    const io = diskNotesFilesIO(dir);
    await io.write("BTC/USD.md", "pair note");
    expect(await io.read("BTC/USD.md")).toBe("pair note");
    await expect(io.read("../outside.md")).rejects.toThrow("is not a notes file");
    await expect(io.write("../outside.md", "x")).rejects.toThrow("is not a notes file");
    await expect(io.delete("../outside.md")).rejects.toThrow("is not a notes file");
  });

  test("retries same-account invalidations and cancels cross-account reads for deferred index and body fetches", async () => {
    const { persistence } = createMemoryPersistence();
    let activeUser: { id: string; emailVerified: boolean } | null = { id: "acct-a", emailVerified: true };

    const noteV1 = makeNote({ id: "note-a-1", key: "AAPL", content: "stale v1 body", revision: 1 });
    const noteV2 = makeNote({ id: "note-a-1", key: "AAPL", content: "fresh v2 body", revision: 2 });
    const quickV1 = makeNote({ id: "quick-a-1", kind: "quick", key: "q1", title: "Old Title", content: "q1 old", revision: 1 });
    const quickV2 = makeNote({ id: "quick-a-2", kind: "quick", key: "q2", title: "Fresh Title", content: "q2 fresh", revision: 1 });

    const listQueue: Array<() => Promise<CloudNoteSummary[]>> = [];
    const getQueue: Array<(id: string) => Promise<CloudNote | null>> = [];

    const client: CloudNotesClient = {
      isVerified: () => Boolean(activeUser?.emailVerified),
      getCurrentUser: () => (activeUser ? { ...activeUser, username: activeUser.id, name: activeUser.id, email: "", image: null, createdAt: "", updatedAt: "" } : null),
      getConfirmedDisplayUser: () => (activeUser ? { ...activeUser, username: activeUser.id, name: activeUser.id, email: "", image: null, createdAt: "", updatedAt: "" } : null),
      listCloudNotes: async () => {
        const next = listQueue.shift();
        if (!next) throw new Error("unexpected listCloudNotes");
        return await next();
      },
      getCloudNote: async (id) => {
        const next = getQueue.shift();
        if (!next) throw new Error(`unexpected getCloudNote(${id})`);
        return await next(id);
      },
      putCloudNote: async () => noteV2,
      deleteCloudNote: async () => {},
    };

    const store = new CloudNotesStore({ kind: "user" }, persistence, client);

    // 1. Same-account invalidation while index loads retries instead of returning a false empty note.
    const deferredIndex1 = Promise.withResolvers<CloudNoteSummary[]>();
    listQueue.push(
      () => deferredIndex1.promise,
      async () => [toSummary(noteV2)],
    );
    getQueue.push(async () => noteV2);

    const loadAfterIndexInvalidation = store.load("AAPL");
    store.invalidate();
    deferredIndex1.resolve([]);
    expect(await loadAfterIndexInvalidation).toBe("fresh v2 body");

    // 2. Same-account invalidation while getCloudNote is in flight retries and never returns or caches stale text.
    store.invalidate("AAPL");
    const body1Started = Promise.withResolvers<void>();
    const deferredBody1 = Promise.withResolvers<CloudNote | null>();
    listQueue.push(
      async () => [toSummary(noteV1)],
      async () => [toSummary(noteV2)],
    );
    getQueue.push(
      async () => {
        body1Started.resolve();
        return await deferredBody1.promise;
      },
      async () => noteV2,
    );

    const loadAfterBodyInvalidation = store.load("AAPL");
    await body1Started.promise;
    store.invalidate();
    deferredBody1.resolve(noteV1);
    expect(await loadAfterBodyInvalidation).toBe("fresh v2 body");
    expect(store.cached("AAPL")?.content).toBe("fresh v2 body");

    // 3. Same-account invalidation during list() and loadQuickNotesIndex() retries cleanly.
    store.invalidate();
    const deferredQuickIndex = Promise.withResolvers<CloudNoteSummary[]>();
    listQueue.push(
      () => deferredQuickIndex.promise,
      async () => [toSummary(quickV2)],
    );
    const quickPromise = store.loadQuickNotesIndex();
    store.invalidate();
    deferredQuickIndex.resolve([toSummary(quickV1)]);
    expect(await quickPromise).toEqual([expect.objectContaining({ id: "q2", title: "Fresh Title" })]);

    store.invalidate("AAPL");
    const listBodyStarted = Promise.withResolvers<void>();
    const deferredListBody = Promise.withResolvers<CloudNote | null>();
    listQueue.push(
      async () => [toSummary(noteV1), toSummary(quickV1)],
      async () => [toSummary(noteV2)],
    );
    getQueue.push(
      async () => {
        listBodyStarted.resolve();
        return await deferredListBody.promise;
      },
      async () => noteV2,
    );
    const listPromise = store.list();
    await listBodyStarted.promise;
    store.invalidate();
    deferredListBody.resolve(noteV1);
    expect(await listPromise).toEqual([expect.objectContaining({ key: "AAPL", text: "fresh v2 body" })]);

    // 4. Cross-account switch during deferred index read cancels load(), list(), and loadQuickNotesIndex() without returning A's data.
    store.invalidate();
    const deferredCrossIndex = Promise.withResolvers<CloudNoteSummary[]>();
    listQueue.push(() => deferredCrossIndex.promise);
    const crossLoad = store.load("AAPL").catch((error: unknown) => error);
    const crossList = store.list().catch((error: unknown) => error);
    const crossQuick = store.loadQuickNotesIndex().catch((error: unknown) => error);
    activeUser = { id: "acct-b", emailVerified: true };
    store.invalidate();
    deferredCrossIndex.resolve([toSummary(noteV2), toSummary(quickV2)]);
    const [loadErr, listErr, quickErr] = await Promise.all([crossLoad, crossList, crossQuick]);
    expect(loadErr).toBeInstanceOf(NotesSessionChangedError);
    expect(listErr).toBeInstanceOf(NotesSessionChangedError);
    expect(quickErr).toBeInstanceOf(NotesSessionChangedError);
    expect(store.cached("AAPL")).toBeNull();

    // 5. Cross-account switch during deferred getCloudNote cancels without returning or caching A's body.
    activeUser = { id: "acct-a", emailVerified: true };
    store.invalidate("AAPL");
    const crossBodyStarted = Promise.withResolvers<void>();
    const deferredCrossBody = Promise.withResolvers<CloudNote | null>();
    listQueue.push(async () => [toSummary(noteV2)]);
    getQueue.push(async () => {
      crossBodyStarted.resolve();
      return await deferredCrossBody.promise;
    });
    const crossBodyLoad = store.load("AAPL");
    await crossBodyStarted.promise;
    activeUser = { id: "acct-b", emailVerified: true };
    store.invalidate();
    deferredCrossBody.resolve(noteV2);
    await expect(crossBodyLoad).rejects.toBeInstanceOf(NotesSessionChangedError);
    expect(store.cached("AAPL")).toBeNull();
  });

  test("warm-cache reads recheck account and generation after awaiting the index", async () => {
    const { persistence } = createMemoryPersistence();
    let activeUser: { id: string; emailVerified: boolean } | null = { id: "acct-a", emailVerified: true };

    const noteAV1 = makeNote({ id: "note-a-1", key: "AAPL", content: "Account A warm v1", revision: 1 });
    const noteAV2 = makeNote({ id: "note-a-1", key: "AAPL", content: "Account A fresh v2", revision: 2 });
    const quickAV1 = makeNote({ id: "quick-a-1", kind: "quick", key: "q1", title: "Warm Tab", content: "q1 v1", revision: 1 });
    const quickAV2 = makeNote({ id: "quick-a-2", kind: "quick", key: "q2", title: "Fresh Tab", content: "q2 v1", revision: 1 });

    const listQueue: Array<() => Promise<CloudNoteSummary[]>> = [];
    const getQueue: Array<(id: string) => Promise<CloudNote | null>> = [];

    const client: CloudNotesClient = {
      isVerified: () => Boolean(activeUser?.emailVerified),
      getCurrentUser: () => (activeUser ? { ...activeUser, username: activeUser.id, name: activeUser.id, email: "", image: null, createdAt: "", updatedAt: "" } : null),
      getConfirmedDisplayUser: () => (activeUser ? { ...activeUser, username: activeUser.id, name: activeUser.id, email: "", image: null, createdAt: "", updatedAt: "" } : null),
      listCloudNotes: async () => {
        const next = listQueue.shift();
        if (!next) throw new Error("unexpected listCloudNotes");
        return await next();
      },
      getCloudNote: async (id) => {
        const next = getQueue.shift();
        if (!next) throw new Error(`unexpected getCloudNote(${id})`);
        return await next(id);
      },
      putCloudNote: async () => noteAV2,
      deleteCloudNote: async () => {},
    };

    const store = new CloudNotesStore({ kind: "user" }, persistence, client);

    const warmAccountA = async () => {
      activeUser = { id: "acct-a", emailVerified: true };
      store.invalidate();
      listQueue.push(async () => [toSummary(noteAV1), toSummary(quickAV1)]);
      if (!store.cached("AAPL")) getQueue.push(async () => noteAV1);
      if (!store.cached("__note-q1__")) getQueue.push(async () => quickAV1);
      expect(await store.load("AAPL")).toBe("Account A warm v1");
      expect(await store.load("__note-q1__")).toBe("q1 v1");
      // Index and persisted cache are now both warm for acct-a.
      expect(listQueue).toHaveLength(0);
      expect(getQueue).toHaveLength(0);
    };

    // 1. Account switch + invalidate before the warm loadIndexFor() microtask resumes.
    await warmAccountA();
    const switchedLoad = store.load("AAPL").catch((error: unknown) => error);
    const switchedList = store.list().catch((error: unknown) => error);
    const switchedQuick = store.loadQuickNotesIndex().catch((error: unknown) => error);
    activeUser = { id: "acct-b", emailVerified: true };
    store.invalidate();
    const [loadErr, listErr, quickErr] = await Promise.all([switchedLoad, switchedList, switchedQuick]);
    expect(loadErr).toBeInstanceOf(NotesSessionChangedError);
    expect(listErr).toBeInstanceOf(NotesSessionChangedError);
    expect(quickErr).toBeInstanceOf(NotesSessionChangedError);

    // 2. Account switch even without invalidate() before the warm loadIndexFor() microtask resumes.
    await warmAccountA();
    const switchedNoInvLoad = store.load("AAPL").catch((error: unknown) => error);
    const switchedNoInvList = store.list().catch((error: unknown) => error);
    const switchedNoInvQuick = store.loadQuickNotesIndex().catch((error: unknown) => error);
    activeUser = { id: "acct-b", emailVerified: true };
    const [noInvLoadErr, noInvListErr, noInvQuickErr] = await Promise.all([
      switchedNoInvLoad,
      switchedNoInvList,
      switchedNoInvQuick,
    ]);
    expect(noInvLoadErr).toBeInstanceOf(NotesSessionChangedError);
    expect(noInvListErr).toBeInstanceOf(NotesSessionChangedError);
    expect(noInvQuickErr).toBeInstanceOf(NotesSessionChangedError);

    // 3. Sign-out before the warm loadIndexFor() microtask resumes.
    await warmAccountA();
    const signedOutLoad = store.load("AAPL").catch((error: unknown) => error);
    activeUser = null;
    expect(await signedOutLoad).toBeInstanceOf(NotesSessionChangedError);

    // 4. Same-account invalidation before the warm loadIndexFor() microtask resumes retries and fetches fresh data.
    await warmAccountA();
    listQueue.push(async () => [toSummary(noteAV2), toSummary(quickAV2)]);
    getQueue.push(async () => noteAV2);
    const retriedLoad = store.load("AAPL");
    store.invalidate();
    expect(await retriedLoad).toBe("Account A fresh v2");

    // 5. Same-account invalidation before warm loadQuickNotesIndex() resumes retries and returns the fresh index.
    listQueue.push(async () => [toSummary(quickAV2)]);
    const retriedQuick = store.loadQuickNotesIndex();
    store.invalidate();
    expect(await retriedQuick).toEqual([expect.objectContaining({ id: "q2", title: "Fresh Tab" })]);

    // 6. Explicitly bound store ({ accountId }) checks the live verified identity before using warm index/cache,
    // while keeping offline fallback working when there is no live verified user.
    const { persistence: boundPersistence } = createMemoryPersistence();
    let boundConfirmed = true;
    const boundClient: CloudNotesClient = {
      ...client,
      getConfirmedDisplayUser: () => (
        boundConfirmed && activeUser
          ? { ...activeUser, username: activeUser.id, name: activeUser.id, email: "", image: null, createdAt: "", updatedAt: "" }
          : null
      ),
    };
    const boundStore = new CloudNotesStore({ kind: "user" }, boundPersistence, boundClient, { accountId: "acct-a" });
    const warmBoundAccountA = async () => {
      activeUser = { id: "acct-a", emailVerified: true };
      boundConfirmed = true;
      boundStore.invalidate();
      listQueue.push(async () => [toSummary(noteAV1), toSummary(quickAV1)]);
      if (!boundStore.cached("AAPL")) getQueue.push(async () => noteAV1);
      if (!boundStore.cached("__note-q1__")) getQueue.push(async () => quickAV1);
      expect(await boundStore.load("AAPL")).toBe("Account A warm v1");
      expect(await boundStore.load("__note-q1__")).toBe("q1 v1");
      expect(listQueue).toHaveLength(0);
      expect(getQueue).toHaveLength(0);
    };

    // 6a. Verified switch A -> B before the warm loadIndexFor() microtask resumes cancels without returning A's cache.
    await warmBoundAccountA();
    const boundSwitchLoad = boundStore.load("AAPL").catch((error: unknown) => error);
    const boundSwitchList = boundStore.list().catch((error: unknown) => error);
    const boundSwitchQuick = boundStore.loadQuickNotesIndex().catch((error: unknown) => error);
    activeUser = { id: "acct-b", emailVerified: true };
    const [boundLoadErr, boundListErr, boundQuickErr] = await Promise.all([
      boundSwitchLoad,
      boundSwitchList,
      boundSwitchQuick,
    ]);
    expect(boundLoadErr).toBeInstanceOf(NotesSessionChangedError);
    expect(boundListErr).toBeInstanceOf(NotesSessionChangedError);
    expect(boundQuickErr).toBeInstanceOf(NotesSessionChangedError);
    // Subsequent calls under verified Account B also cancel and never expose A's cached copy.
    await expect(boundStore.load("AAPL")).rejects.toBeInstanceOf(NotesSessionChangedError);
    expect(boundStore.cached("AAPL")).toBeNull();

    // 6b. Unconfirmed replacement session (isVerified still true, getConfirmedDisplayUser null) also cancels warm reads.
    await warmBoundAccountA();
    const unconfirmedLoad = boundStore.load("AAPL").catch((error: unknown) => error);
    boundConfirmed = false;
    expect(await unconfirmedLoad).toBeInstanceOf(NotesSessionChangedError);

    // 6c. Sign-out before warm loadIndexFor() resumes cancels the online read.
    await warmBoundAccountA();
    const boundSignOutLoad = boundStore.load("AAPL").catch((error: unknown) => error);
    activeUser = null;
    expect(await boundSignOutLoad).toBeInstanceOf(NotesSessionChangedError);

    // 6d. Offline fallback with no live verified user keeps reading the bound account's saved copy.
    activeUser = null;
    boundConfirmed = false;
    expect(await boundStore.load("AAPL")).toBe("Account A warm v1");
    expect(await boundStore.loadQuickNotesIndex()).toEqual([
      expect.objectContaining({ id: "q1", title: "Warm Tab" }),
    ]);
    expect((await boundStore.list()).map((entry) => entry.key).sort()).toEqual(["AAPL", "__note-q1__"]);

    // 6e. Offline read when a different live user is present on the client never returns the bound account's cache.
    activeUser = { id: "acct-b", emailVerified: false };
    expect(await boundStore.load("AAPL")).toBe("");
    expect(await boundStore.loadQuickNotesIndex()).toEqual([]);
    expect(await boundStore.list()).toEqual([]);
    expect(boundStore.cached("AAPL")).toBeNull();
  });

  test("local notes import cancels without further writes or stamping notes:migratedAt when the account switches", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gloom-notes-migration-"));
    tempDirs.push(dir);
    const files = new NotesFiles(dir);
    await files.save("AAPL", "Local AAPL note");
    await files.save("MSFT", "Local MSFT note");
    await files.saveQuickNotesIndex([{ id: "tab1", title: "Local Tab" }]);

    // Helper to build a persistence + store + fake client that records saves per account.
    const setupHarness = () => {
      const { persistence } = createMemoryPersistence();
      const fullPersistence = {
        ...persistence,
        deleteState: () => {},
        getResource: () => null,
        setResource: (() => null) as unknown as PluginPersistence["setResource"],
        deleteResource: () => {},
      } satisfies PluginPersistence;
      let activeUser: { id: string; emailVerified: boolean } | null = { id: "acct-a", emailVerified: true };
      const savedCalls: Array<{ accountId: string | null; key: string; content: string }> = [];
      let nextSaveGate: PromiseWithResolvers<void> | null = null;
      let nextListGate: PromiseWithResolvers<void> | null = null;

      const client: CloudNotesClient = {
        isVerified: () => Boolean(activeUser?.emailVerified),
        getCurrentUser: () => (activeUser ? { ...activeUser, username: activeUser.id, name: activeUser.id, email: "", image: null, createdAt: "", updatedAt: "" } : null),
        getConfirmedDisplayUser: () => (activeUser ? { ...activeUser, username: activeUser.id, name: activeUser.id, email: "", image: null, createdAt: "", updatedAt: "" } : null),
        listCloudNotes: async () => {
          if (nextListGate) {
            const gate = nextListGate;
            nextListGate = null;
            await gate.promise;
          }
          return [];
        },
        getCloudNote: async () => null,
        putCloudNote: async (input) => {
          const startedBy = activeUser?.id ?? null;
          savedCalls.push({ accountId: startedBy, key: input.key, content: input.content });
          if (nextSaveGate) {
            const gate = nextSaveGate;
            nextSaveGate = null;
            await gate.promise;
          }
          return makeNote({
            id: `saved-${input.key}`,
            kind: input.kind,
            key: input.key,
            title: input.title ?? null,
            content: input.content,
            revision: 1,
            owner: { kind: "user", id: startedBy ?? "unknown" },
          });
        },
        deleteCloudNote: async () => {},
      };
      const cloud = new CloudNotesStore({ kind: "user" }, fullPersistence, client);
      return {
        persistence: fullPersistence,
        cloud,
        savedCalls,
        setUser: (next: { id: string; emailVerified: boolean } | null) => {
          activeUser = next;
          cloud.invalidate();
        },
        pauseNextList: () => {
          nextListGate = Promise.withResolvers<void>();
          return nextListGate;
        },
        pauseNextSave: () => {
          nextSaveGate = Promise.withResolvers<void>();
          return nextSaveGate;
        },
      };
    };

    // Case 1: Account switches while listForMove() is reading local files.
    {
      const h = setupHarness();
      const readGate = Promise.withResolvers<void>();
      const slowFiles = new NotesFiles(dir, {
        ...diskNotesFilesIO(dir),
        listKeys: async (options) => {
          await readGate.promise;
          return await diskNotesFilesIO(dir).listKeys(options);
        },
      });
      const run = migrateLocalNotes(slowFiles, h.cloud, h.persistence);
      h.setUser({ id: "acct-b", emailVerified: true });
      readGate.resolve();
      expect(await run).toBeNull();
      expect(h.savedCalls).toEqual([]);
      expect(notesMigratedAt(h.persistence)).toBeNull();
    }

    // Case 1b: Account switches while loadQuickNotesIndex() is reading the local quick-notes index.
    {
      const h = setupHarness();
      const indexGate = Promise.withResolvers<void>();
      const baseIo = diskNotesFilesIO(dir);
      const slowIndexFiles = new NotesFiles(dir, {
        ...baseIo,
        read: async (file) => {
          if (file === "__quick-notes-index__.json") await indexGate.promise;
          return await baseIo.read(file);
        },
      });
      const run = migrateLocalNotes(slowIndexFiles, h.cloud, h.persistence);
      await Promise.resolve();
      await Promise.resolve();
      h.setUser({ id: "acct-b", emailVerified: true });
      indexGate.resolve();
      expect(await run).toBeNull();
      expect(h.savedCalls).toEqual([]);
      expect(notesMigratedAt(h.persistence)).toBeNull();
    }

    // Case 2: Account switches while cloud.list() is in flight.
    {
      const h = setupHarness();
      const listGate = h.pauseNextList();
      const run = migrateLocalNotes(files, h.cloud, h.persistence);
      await Promise.resolve();
      await Promise.resolve();
      h.setUser({ id: "acct-b", emailVerified: true });
      listGate.resolve();
      expect(await run).toBeNull();
      expect(h.savedCalls).toEqual([]);
      expect(notesMigratedAt(h.persistence)).toBeNull();
    }

    // Case 3: Account switches during the first cloud.save() -> remaining notes are not uploaded and migratedAt is not stamped.
    {
      const h = setupHarness();
      const saveGate = h.pauseNextSave();
      const run = migrateLocalNotes(files, h.cloud, h.persistence);
      // Wait until the first save has started.
      for (let i = 0; i < 20 && h.savedCalls.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(h.savedCalls).toHaveLength(1);
      expect(h.savedCalls[0]!.accountId).toBe("acct-a");
      h.setUser({ id: "acct-b", emailVerified: true });
      saveGate.resolve();
      expect(await run).toBeNull();
      // Neither the second ticker note nor the quick note tab was uploaded under Account B.
      expect(h.savedCalls).toHaveLength(1);
      expect(notesMigratedAt(h.persistence)).toBeNull();
      expect(notesMigrationOwner(h.persistence)).toBe("acct-a");

      // A direct retry under Account B never imports or stamps while Account A owns the pending import.
      expect(await migrateLocalNotes(files, h.cloud, h.persistence)).toBeNull();
      expect(h.savedCalls).toHaveLength(1);
      expect(notesMigratedAt(h.persistence)).toBeNull();

      // Switching back to Account A lets it resume and complete the import.
      h.setUser({ id: "acct-a", emailVerified: true });
      const resumed = await migrateLocalNotes(files, h.cloud, h.persistence);
      expect(resumed).toEqual({ uploaded: 3, skipped: 0, rejected: [] });
      expect(notesMigratedAt(h.persistence)).not.toBeNull();
    }

    // Case 4: Uninterrupted import completes and stamps notes:migratedAt.
    {
      const h = setupHarness();
      const result = await migrateLocalNotes(files, h.cloud, h.persistence);
      expect(result).toEqual({ uploaded: 3, skipped: 0, rejected: [] });
      expect(notesMigratedAt(h.persistence)).not.toBeNull();
    }
  });

  test("notesPlugin binds a pending local import to the initiating account across a verified switch and lets the original account resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gloom-notes-plugin-migrate-"));
    tempDirs.push(dir);
    const files = new NotesFiles(dir);
    await files.save("AAPL", "Local AAPL note");
    await files.save("MSFT", "Local MSFT note");

    const { persistence } = createMemoryPersistence();
    const fullPersistence: PluginPersistence = {
      ...persistence,
      deleteState: () => {},
      getResource: () => null,
      setResource: (() => null) as unknown as PluginPersistence["setResource"],
      deleteResource: () => {},
    };

    const notifications: unknown[] = [];
    const errors: unknown[] = [];
    const savedCalls: Array<{ accountId: string | null; key: string }> = [];
    const serverNotesByAccount: Record<string, CloudNote[]> = {
      "acct-a": [],
      "acct-b": [],
    };
    const firstSaveStarted = Promise.withResolvers<void>();
    const firstSaveRelease = Promise.withResolvers<void>();

    const originalList = apiClient.listCloudNotes.bind(apiClient);
    const originalPut = apiClient.putCloudNote.bind(apiClient);
    const originalGet = apiClient.getCloudNote.bind(apiClient);
    apiClient.listCloudNotes = async () => {
      const accountId = apiClient.getConfirmedDisplayUser()?.id ?? null;
      const notes = accountId ? serverNotesByAccount[accountId] ?? [] : [];
      return notes.map(toSummary);
    };
    apiClient.getCloudNote = async (id) => {
      const accountId = apiClient.getConfirmedDisplayUser()?.id ?? null;
      const notes = accountId ? serverNotesByAccount[accountId] ?? [] : [];
      return notes.find((note) => note.id === id) ?? null;
    };
    apiClient.putCloudNote = async (input) => {
      const accountId = apiClient.getConfirmedDisplayUser()?.id ?? null;
      savedCalls.push({ accountId, key: input.key });
      if (savedCalls.length === 1) {
        firstSaveStarted.resolve();
        await firstSaveRelease.promise;
      }
      const saved = makeNote({
        id: `saved-${accountId}-${input.key}`,
        kind: input.kind,
        key: input.key,
        title: input.title ?? null,
        content: input.content,
        revision: 1,
        owner: { kind: "user", id: accountId ?? "unknown" },
      });
      if (accountId) {
        const bucket = serverNotesByAccount[accountId] ?? [];
        const existingIdx = bucket.findIndex((n) => n.kind === saved.kind && n.key === saved.key);
        if (existingIdx >= 0) bucket[existingIdx] = saved;
        else bucket.push(saved);
        serverNotesByAccount[accountId] = bucket;
      }
      return saved;
    };

    const userA: AuthUser = {
      id: "acct-a",
      username: "alice",
      name: "Alice",
      email: "alice@example.invalid",
      emailVerified: true,
      image: null,
      createdAt: "",
      updatedAt: "",
    };
    const verifiedUserB: AuthUser = {
      ...userA,
      id: "acct-b",
      username: "bob",
      name: "Bob",
      email: "bob@example.invalid",
      emailVerified: true,
    };

    const fakeCtx = {
      runtime: "app",
      getConfig: () => ({ dataDir: dir }),
      persistence: fullPersistence,
      notify: (notice: unknown) => { notifications.push(notice); },
      log: { error: (...args: unknown[]) => { errors.push(args); }, warn: () => {}, info: () => {}, debug: () => {} },
      on: () => () => {},
      registerTickerResearchTab: () => {},
      registerPane: () => {},
      registerPaneTemplate: () => {},
      registerCommand: () => {},
    } as unknown as Parameters<NonNullable<typeof notesPlugin.setup>>[0];

    try {
      apiClient.setSessionToken("tok-a");
      apiClient.restoreCachedUser(userA);
      notesPlugin.setup?.(fakeCtx);

      await firstSaveStarted.promise;
      expect(savedCalls).toEqual([{ accountId: "acct-a", key: expect.any(String) }]);
      expect(notesMigrationOwner(fullPersistence)).toBe("acct-a");

      // Switch to a verified second account mid-import: old import cancels and B never starts importing or stamps.
      apiClient.setSessionToken("tok-b");
      apiClient.restoreCachedUser(verifiedUserB);
      firstSaveRelease.resolve();
      await new Promise((resolve) => setTimeout(resolve, 25));

      expect(savedCalls).toHaveLength(1);
      expect(savedCalls.filter((call) => call.accountId === "acct-b")).toEqual([]);
      expect(serverNotesByAccount["acct-b"]).toEqual([]);
      expect(notesMigratedAt(fullPersistence)).toBeNull();
      expect(notesMigrationOwner(fullPersistence)).toBe("acct-a");
      expect(notifications).toEqual([]);
      expect(errors).toEqual([]);

      // Even after plugin re-setup while verified Account B is active, B still never imports or stamps.
      notesPlugin.dispose?.();
      notesPlugin.setup?.(fakeCtx);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(savedCalls.filter((call) => call.accountId === "acct-b")).toEqual([]);
      expect(serverNotesByAccount["acct-b"]).toEqual([]);
      expect(notesMigratedAt(fullPersistence)).toBeNull();

      // Original Account A signs back in and completes the pending import.
      apiClient.setSessionToken("tok-a-resumed");
      apiClient.restoreCachedUser(userA);
      for (let i = 0; i < 40 && !notesMigratedAt(fullPersistence); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(notesMigratedAt(fullPersistence)).not.toBeNull();
      expect(savedCalls.filter((call) => call.accountId === "acct-b")).toEqual([]);
      expect(serverNotesByAccount["acct-a"]?.map((note) => note.key).sort()).toEqual(["AAPL", "MSFT"]);
      expect(notifications).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      notesPlugin.dispose?.();
      apiClient.listCloudNotes = originalList;
      apiClient.putCloudNote = originalPut;
      apiClient.getCloudNote = originalGet;
    }
  });
});
