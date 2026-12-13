import { describe, expect, test } from "bun:test";
import type { AuthUser, CloudThesis } from "../../../../api-client";
import type { PluginPersistence } from "../../../../types/plugin";
import { ThesisStore, type ThesisStoreClient } from "./store";

function memoryPersistence(): PluginPersistence {
  const state = new Map<string, { value: unknown; schemaVersion: number }>();
  return {
    getState: <T,>(key: string, options?: { schemaVersion?: number }) => {
      const entry = state.get(key);
      if (!entry) return null;
      if (options?.schemaVersion !== undefined && entry.schemaVersion !== options.schemaVersion) return null;
      return entry.value as T;
    },
    setState: (key, value, options) => {
      state.set(key, { value, schemaVersion: options?.schemaVersion ?? 1 });
    },
    deleteState: (key) => { state.delete(key); },
    getResource: () => null,
    setResource: (() => null) as unknown as PluginPersistence["setResource"],
    deleteResource: () => {},
  };
}

function makeThesis(id: string, title: string, ownerId: string): CloudThesis {
  return {
    id,
    title,
    status: "active",
    health: "intact",
    revision: 1,
    openSignals: 0,
    owner: { kind: "user", id: ownerId },
    instruments: [{ symbol: "NVDA", exchange: "NASDAQ", role: "primary" }],
    document: { claim: title, pillars: [], risks: [], catalysts: [], kills: [] },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
  } as unknown as CloudThesis;
}

function makeUser(id: string): AuthUser {
  return {
    id,
    username: id,
    name: id,
    email: `${id}@example.invalid`,
    emailVerified: true,
    image: null,
    createdAt: "",
    updatedAt: "",
  };
}

describe("ThesisStore account-scoped cache", () => {
  test("isolates cached theses across sign-out, direct account switches, and offline restarts", async () => {
    const persistence = memoryPersistence();
    const userListeners = new Set<() => void>();
    let currentUser: AuthUser | null = makeUser("acct-a");
    let offline = false;
    let holdNextList = false;
    const pendingLists: Array<PromiseWithResolvers<CloudThesis[]>> = [];

    const thesisA = makeThesis("t-a", "Account A NVDA Long", "acct-a");
    const thesisB = makeThesis("t-b", "Account B Short", "acct-b");

    const client: ThesisStoreClient = {
      isVerified: () => Boolean(currentUser?.emailVerified),
      getCurrentUser: () => currentUser,
      getConfirmedDisplayUser: () => currentUser,
      subscribeCurrentUser: (listener) => {
        userListeners.add(listener);
        return () => userListeners.delete(listener);
      },
      subscribeCloudEvent: () => () => {},
      listTheses: async () => {
        if (holdNextList) {
          holdNextList = false;
          const deferred = Promise.withResolvers<CloudThesis[]>();
          pendingLists.push(deferred);
          return await deferred.promise;
        }
        if (offline) throw new Error("network unavailable");
        return currentUser?.id === "acct-a" ? [thesisA] : currentUser?.id === "acct-b" ? [thesisB] : [];
      },
      getThesis: async () => null,
      createThesis: async () => thesisA,
      updateThesis: async () => thesisA,
      deleteThesis: async () => {},
      resolveThesisSignal: async () => { throw new Error("unused"); },
      createThesisSignal: async () => { throw new Error("unused"); },
      reviewThesis: async () => { throw new Error("unused"); },
      draftThesis: async () => { throw new Error("unused"); },
    };
    const setUser = (next: AuthUser | null) => {
      currentUser = next;
      for (const listener of userListeners) listener();
    };

    const store = new ThesisStore(client);
    store.attach(persistence);
    store.start();
    await store.refreshAndWait();
    expect(store.getSnapshot().theses.map((t) => t.id)).toEqual(["t-a"]);

    // Sign out clears in-memory theses without wiping A's keyed cache.
    setUser(null);
    expect(store.getSnapshot().theses).toEqual([]);

    // Account B signs in offline: never sees Account A's cached theses.
    offline = true;
    setUser(makeUser("acct-b"));
    await store.refreshAndWait();
    expect(store.getSnapshot().theses).toEqual([]);
    expect(store.getSnapshot().offline).toBe(false);

    // Account B goes online and loads its own thesis.
    offline = false;
    await store.refreshAndWait();
    expect(store.getSnapshot().theses.map((t) => t.id)).toEqual(["t-b"]);

    // Direct B -> A switch while offline immediately drops B's theses and restores A's offline copy.
    offline = true;
    setUser(makeUser("acct-a"));
    await store.refreshAndWait();
    expect(store.getSnapshot().theses.map((t) => t.id)).toEqual(["t-a"]);
    expect(store.getSnapshot().offline).toBe(true);

    // Direct A -> B switch abandons an in-flight refresh from A so A's late response never lands on B.
    offline = false;
    holdNextList = true;
    const inFlightA = store.refreshAndWait();
    setUser(makeUser("acct-b"));
    await store.refreshAndWait();
    pendingLists.shift()?.resolve([thesisA]);
    await inFlightA;
    expect(store.getSnapshot().theses.map((t) => t.id)).toEqual(["t-b"]);

    // Fresh store instance attaching while signed out hydrates nothing from persistence.
    store.dispose();
    currentUser = null;
    const cold = new ThesisStore(client);
    cold.attach(persistence);
    expect(cold.getSnapshot().theses).toEqual([]);
    cold.dispose();
  });
});
