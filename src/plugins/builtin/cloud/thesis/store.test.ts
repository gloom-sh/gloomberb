import { describe, expect, test } from "bun:test";
import type { AuthUser, CloudThesis } from "../../../../api-client";
import type { PluginPersistence } from "../../../../types/plugin";
import { addSectionFor, buildDetailRows, settleSelection, stepSelection, type DetailSection } from "./detail-rows";
import { emptyDocument } from "./model";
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

  test("clicking a thesis signal notification action dismisses the delivery before dropping its handle", async () => {
    const persistence = memoryPersistence();
    const userListeners = new Set<() => void>();
    const signalEventListeners = new Set<(data: unknown) => void>();
    let currentUser: AuthUser | null = makeUser("acct-a");
    let dismissCount = 0;
    const opened: string[] = [];
    let lastAction: (() => void) | undefined;

    const client: ThesisStoreClient = {
      isVerified: () => Boolean(currentUser?.emailVerified),
      getCurrentUser: () => currentUser,
      getConfirmedDisplayUser: () => currentUser,
      subscribeCurrentUser: (listener) => {
        userListeners.add(listener);
        return () => userListeners.delete(listener);
      },
      subscribeCloudEvent: (event, listener) => {
        if (event === "thesis.signals") signalEventListeners.add(listener);
        return () => signalEventListeners.delete(listener);
      },
      listTheses: async () => [],
      getThesis: async () => null,
      createThesis: async () => makeThesis("t-a", "A", "acct-a"),
      updateThesis: async () => makeThesis("t-a", "A", "acct-a"),
      deleteThesis: async () => {},
      resolveThesisSignal: async () => { throw new Error("unused"); },
      createThesisSignal: async () => { throw new Error("unused"); },
      reviewThesis: async () => { throw new Error("unused"); },
      draftThesis: async () => { throw new Error("unused"); },
    };

    const store = new ThesisStore(client);
    store.attach(persistence);
    store.setNotifier(
      (request) => {
        lastAction = request.action?.onClick;
        return {
          toastVisible: false,
          desktopRequested: true,
          dismiss: () => {
            dismissCount += 1;
          },
        };
      },
      (thesisId) => { opened.push(thesisId); },
    );
    store.start();

    for (const listener of signalEventListeners) {
      listener({ id: "t-a", title: "Account A Thesis", review: true, open: 2 });
    }
    expect(lastAction).toBeDefined();
    expect(dismissCount).toBe(0);

    // Clicking the notification while on A dismisses both surfaces immediately.
    lastAction?.();
    expect(dismissCount).toBe(1);
    expect(opened).toEqual(["t-a"]);

    // Switching to B afterward does not double-dismiss or leave an active delivery behind.
    currentUser = makeUser("acct-b");
    for (const listener of userListeners) listener();
    expect(dismissCount).toBe(1);

    store.dispose();
  });
});

describe("ThesisDetail rows", () => {
  test("fills every empty section from the keyboard once another section has an item", () => {
    let thesis = {
      ...makeThesis("t-k", "NVDA", "acct-a"),
      document: {
        ...emptyDocument([{ symbol: "NVDA" }]),
        pillars: [{ id: "p1", text: "Data center demand compounds", kind: "qualitative", status: "intact" }],
      },
    } as CloudThesis;
    let rows = buildDetailRows(thesis, [], 80);
    let selected = settleSelection(rows, null, { userPicked: false, section: null });
    let section: DetailSection | null = null;
    const row = () => rows.find((entry) => entry.id === selected) ?? null;
    const relayout = () => {
      rows = buildDetailRows(thesis, [], 80);
      selected = settleSelection(rows, selected, { userPicked: true, section });
    };
    const press = (key: "j" | "k") => {
      selected = stepSelection(rows, selected, key === "j" ? 1 : -1);
      section = row()?.section ?? section;
    };
    // `n` adds to the selected row's section; the flow saves what this appends.
    const pressN = (text: string) => {
      const target = addSectionFor(row());
      const document = thesis.document;
      const id = `${target}-${document.pillars.length + document.killConditions.length + document.catalysts.length}`;
      thesis = {
        ...thesis,
        document: target === "pillars"
          ? { ...document, pillars: [...document.pillars, { id, text, kind: "qualitative", status: "unverified" }] }
          : target === "kills"
            ? { ...document, killConditions: [...document.killConditions, { id, text, triggered: false }] }
            : target === "catalysts"
              ? { ...document, catalysts: [...document.catalysts, { id, text, status: "pending" }] }
              : document,
      };
      relayout();
      return target;
    };

    expect(selected).toBe("p:p1");
    expect(addSectionFor(row())).toBe("pillars");
    // Nothing to rule on is not a row to add to.
    press("k");
    expect(selected).toBe("p:p1");

    press("j");
    expect(row()?.kind).toBe("empty");
    expect(pressN("Gross margin under 65% two quarters running")).toBe("kills");
    expect(selected).toBe("k:kills-1");

    press("j");
    expect(selected).toBe("e:catalysts");
    expect(pressN("Q3 data center revenue above $30B")).toBe("catalysts");
    expect(selected).toBe("c:catalysts-2");

    expect(thesis.document.pillars.map((entry) => entry.text)).toEqual(["Data center demand compounds"]);
    expect(thesis.document.killConditions.map((entry) => entry.text)).toEqual(["Gross margin under 65% two quarters running"]);
    expect(thesis.document.catalysts.map((entry) => entry.text)).toEqual(["Q3 data center revenue above $30B"]);

    // Deleting a section's last item leaves the cursor on its empty row, ready for the next one.
    press("k");
    expect(selected).toBe("k:kills-1");
    thesis = { ...thesis, document: { ...thesis.document, killConditions: [] } };
    relayout();
    expect(selected).toBe("e:kills");
  });
});
