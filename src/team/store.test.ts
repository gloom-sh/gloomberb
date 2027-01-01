import { describe, expect, test } from "bun:test";
import type { AuthUser, TeamNotification, TeamSummary } from "../api-client";
import type { PluginPersistence } from "../types/plugin";
import { TeamStore, type TeamStoreClient } from "./store";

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

const teamA = { id: "team-a", name: "Alpha Desk", role: "owner", memberCount: 3 } as unknown as TeamSummary;
const teamB = { id: "team-b", name: "Beta Fund", role: "member", memberCount: 2 } as unknown as TeamSummary;
const notifA: TeamNotification = {
  id: "notif-a",
  type: "team-invite",
  createdAt: "2026-10-01T10:00:00.000Z",
  data: { kind: "team-invite", team: { id: "team-a", name: "Alpha Desk" }, invitedBy: "alice" },
} as unknown as TeamNotification;
const notifB: TeamNotification = {
  id: "notif-b",
  type: "team-joined",
  createdAt: "2026-10-01T11:00:00.000Z",
  data: { kind: "team-joined", team: { id: "team-b", name: "Beta Fund" }, member: "bob" },
} as unknown as TeamNotification;

describe("TeamStore account-scoped persistence", () => {
  test("scopes notifications, focus, and collapsed channels per account across switches", async () => {
    const persistence = memoryPersistence();
    const userListeners = new Set<() => void>();
    let currentUser: AuthUser | null = makeUser("acct-a");
    let offline = false;

    const client: TeamStoreClient = {
      isVerified: () => Boolean(currentUser?.emailVerified),
      getCurrentUser: () => currentUser,
      getConfirmedDisplayUser: () => currentUser,
      subscribeCurrentUser: (listener) => {
        userListeners.add(listener);
        return () => userListeners.delete(listener);
      },
      subscribeTeamNotifications: () => () => {},
      subscribeTeamUpdates: () => () => {},
      listTeams: async () => {
        if (offline) throw new Error("offline");
        return currentUser?.id === "acct-a" ? [teamA] : currentUser?.id === "acct-b" ? [teamB] : [];
      },
      listMyTeamInvitations: async () => [],
      getTeamNotifications: async () => {
        if (offline) throw new Error("offline");
        return currentUser?.id === "acct-a" ? [notifA] : currentUser?.id === "acct-b" ? [notifB] : [];
      },
      markChatNotificationsDelivered: async () => {},
    };

    const setUser = (next: AuthUser | null) => {
      currentUser = next;
      for (const listener of userListeners) listener();
    };

    const store = new TeamStore(client);
    store.attach(persistence);
    store.start();
    await store.refreshAndWait();
    store.setFocus({ teamId: "team-a" });
    store.toggleTeamCollapsed("team-a");
    expect(store.getSnapshot().teams.map((t) => t.id)).toEqual(["team-a"]);
    expect(store.getSnapshot().notifications.map((n) => n.id)).toEqual(["notif-a"]);
    expect(store.getSnapshot().focus).toEqual({ teamId: "team-a" });
    expect(store.isTeamCollapsed("team-a")).toBe(true);

    // Sign out clears everything in memory.
    setUser(null);
    expect(store.getSnapshot().teams).toEqual([]);
    expect(store.getSnapshot().notifications).toEqual([]);
    expect(store.getSnapshot().focus).toBe("all");
    expect(store.isTeamCollapsed("team-a")).toBe(false);

    // Account B signing in offline sees none of Account A's notifications, focus, or collapsed teams.
    offline = true;
    setUser(makeUser("acct-b"));
    await store.refreshAndWait();
    expect(store.getSnapshot().notifications).toEqual([]);
    expect(store.getSnapshot().focus).toBe("all");
    expect(store.isTeamCollapsed("team-a")).toBe(false);

    // Account B online loads only B's notifications without merging A's.
    offline = false;
    await store.refreshAndWait();
    expect(store.getSnapshot().notifications.map((n) => n.id)).toEqual(["notif-b"]);

    // Direct B -> A switch restores A's focus, collapsed teams, and notifications without keeping B's.
    offline = true;
    setUser(makeUser("acct-a"));
    await store.refreshAndWait();
    expect(store.getSnapshot().focus).toEqual({ teamId: "team-a" });
    expect(store.isTeamCollapsed("team-a")).toBe(true);
    expect(store.getSnapshot().notifications.map((n) => n.id)).toEqual(["notif-a"]);

    store.dispose();
  });

  test("clicking a team notification action dismisses the delivery before dropping its handle", async () => {
    const persistence = memoryPersistence();
    const userListeners = new Set<() => void>();
    const notifListeners = new Set<(notification: TeamNotification) => void>();
    let currentUser: AuthUser | null = makeUser("acct-a");
    let dismissCount = 0;
    let openedInvites = 0;
    let lastAction: (() => void) | undefined;

    const client: TeamStoreClient = {
      isVerified: () => Boolean(currentUser?.emailVerified),
      getCurrentUser: () => currentUser,
      getConfirmedDisplayUser: () => currentUser,
      subscribeCurrentUser: (listener) => {
        userListeners.add(listener);
        return () => userListeners.delete(listener);
      },
      subscribeTeamNotifications: (listener) => {
        notifListeners.add(listener);
        return () => notifListeners.delete(listener);
      },
      subscribeTeamUpdates: () => () => {},
      listTeams: async () => [],
      listMyTeamInvitations: async () => [],
      getTeamNotifications: async () => [],
      markChatNotificationsDelivered: async () => {},
    };

    const store = new TeamStore(client);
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
      { openTeamInvites: () => { openedInvites += 1; } },
    );
    store.start();

    for (const listener of notifListeners) {
      listener({
        id: "notif-a-invite",
        type: "team-invite",
        createdAt: "2026-10-01T10:00:00.000Z",
        data: {
          kind: "team-invite",
          team: { id: "team-a", name: "Alpha Desk" },
          inviter: { username: "alice", displayName: "Alice" },
          via: "invite",
        },
      } as unknown as TeamNotification);
    }
    expect(lastAction).toBeDefined();
    expect(dismissCount).toBe(0);

    // Clicking the notification while on A dismisses both surfaces immediately.
    lastAction?.();
    expect(dismissCount).toBe(1);
    expect(openedInvites).toBe(1);

    // Switching to B afterward does not double-dismiss or leave an active delivery behind.
    currentUser = makeUser("acct-b");
    for (const listener of userListeners) listener();
    expect(dismissCount).toBe(1);

    store.dispose();
  });
});
