import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { apiClient, type CloudNote, type CloudNoteSummary } from "../../../../api-client";
import type { HeadlessPaneContext } from "../../../../types/headless";
import type { PluginPersistence } from "../../../../types/plugin";
import { diskNotesFilesIO, isNotesFile } from "./files";
import { notesHeadless } from "./headless";
import {
  CLOUD_NOTES_CACHE_SCHEMA_VERSION,
  CloudNotesStore,
  cloudNotesCacheKey,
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
});
