import { afterEach, expect, spyOn, test } from "bun:test";
import { apiClient, setCloudApiFetchTransport, type AuthUser } from "../api-client";
import { ChatController, chatController } from "../plugins/builtin/cloud/chat/controller";
import { readChatComposerState, writeChatComposerState } from "../plugins/builtin/cloud/chat/controller/persistence";
import { createEmptyChannelState } from "../plugins/builtin/cloud/chat/controller/state";
import { MemoryPluginPersistence } from "../test-support/plugin-persistence";
import { changeAccountPassword, performEmailAuth } from "./auth-model";
import { DeviceSignInController } from "./device-signin";
import { accountSession, registerAccountSession } from "./session";

const restore: Array<() => void> = [];
let sessionOwner: ChatController | undefined;
afterEach(() => {
  restore.splice(0).forEach((reset) => reset());
  setCloudApiFetchTransport(null);
  sessionOwner?.reset(true);
  sessionOwner?.dispose();
  registerAccountSession(chatController);
  apiClient.dispose();
  apiClient.setSessionToken(null);
});

test.each(["email", "device"] as const)("%s sign-in persists through the registered session owner before an offline refresh", async (flow) => {
  expect(accountSession).toBe(chatController);
  apiClient.setSessionToken(null);
  apiClient.restoreCachedUser(null);
  const persistence = new MemoryPluginPersistence();
  sessionOwner = new ChatController();
  sessionOwner.attachPersistence(persistence);
  registerAccountSession(sessionOwner);
  const activity = spyOn(apiClient, "recordResearchActivity").mockResolvedValue(undefined);
  restore.push(() => activity.mockRestore());
  const user: AuthUser = {
    id: "account-session-test", email: "account@example.invalid", username: "account",
    name: "Account", emailVerified: true, plan: "free", image: null, createdAt: "", updatedAt: "",
  };
  let persistedBeforeRefresh: unknown;
  const refresh = spyOn(sessionOwner, "refreshSession").mockImplementation(async () => {
    persistedBeforeRefresh = persistence.getState("session", { schemaVersion: 1 });
    throw new Error("Offline after sign-in");
  });
  restore.push(() => refresh.mockRestore());

  if (flow === "email") {
    const signIn = spyOn(apiClient, "signIn").mockImplementation(async () => {
      apiClient.setSessionToken("account-test-token");
      apiClient.restoreCachedUser(user);
      return user;
    });
    restore.push(() => signIn.mockRestore());
    expect(await performEmailAuth("login", user.email, "test-password")).toBe(user);
  } else {
    const approved = Promise.withResolvers<AuthUser | null>();
    const controller = new DeviceSignInController({ io: {
      start: async () => ({
        deviceCode: "device-test", userCode: "TEST-CODE", verificationUri: "https://example.invalid/device",
        expiresAt: "1970-01-01T00:01:00.000Z", pollIntervalMs: 1000,
      }),
      poll: async () => ({ status: "approved", sessionToken: "account-test-token", user }),
      now: () => 0,
      delay: async () => {},
    } });
    const unsubscribe = controller.subscribe((snapshot) => {
      if (snapshot.phase === "approved") approved.resolve(snapshot.user);
    });
    try {
      controller.start();
      expect(await approved.promise).toBe(user);
    } finally {
      unsubscribe();
      controller.cancel();
    }
  }

  expect(refresh).toHaveBeenCalledTimes(1);
  expect(persistedBeforeRefresh).toMatchObject({
    sessionToken: "account-test-token", user: { id: user.id, emailVerified: true, plan: "free" },
  });
  expect(apiClient.getSessionToken()).toBe("account-test-token");
  expect(apiClient.getCurrentUser()?.id).toBe(user.id);
});

const passwordUser: AuthUser = {
  id: "password-change-test", email: "password@example.invalid", username: "password",
  name: "Password", emailVerified: true, plan: "free", image: null, createdAt: "", updatedAt: "",
};
const NEW_SESSION = "__Secure-gloomberb.session_token=new-session.signature%3D; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=Lax";

test.each([
  ["answers", 200, { token: null, user: passwordUser, signedOut: { sessions: 2, agents: 0 } }],
  ["says other devices are still signed in", 500, {
    message: "Your password changed, but other devices are still signed in: use Sign out other devices.",
    passwordChanged: true,
    signedOut: null,
  }],
] as const)("a password change that %s keeps the app signed in on its new session, after a restart too", async (_case, status, body) => {
  apiClient.setSessionToken(null);
  apiClient.restoreCachedUser(null);
  const persistence = new MemoryPluginPersistence();
  sessionOwner = new ChatController();
  sessionOwner.attachPersistence(persistence);
  registerAccountSession(sessionOwner);
  sessionOwner.adoptSession("old-session.signature%3D", passwordUser);
  const refresh = spyOn(sessionOwner, "refreshSession").mockResolvedValue(undefined);
  restore.push(() => refresh.mockRestore());
  const sentWith: string[] = [];
  setCloudApiFetchTransport(async (_url, init) => {
    sentWith.push(new Headers(init?.headers).get("cookie") ?? "");
    return Response.json(body, { status, headers: { "set-cookie": NEW_SESSION } });
  });

  const changed = changeAccountPassword("old-password", "new-password");
  if (status === 200) await changed;
  else await expect(changed).rejects.toThrow(
    "Your password changed, but other devices are still signed in: use Sign out other devices.",
  );

  expect(sentWith[0]).toContain("old-session.signature%3D");
  expect(apiClient.getSessionToken()).toBe("new-session.signature%3D");
  expect(persistence.getState("session", { schemaVersion: 1 })).toMatchObject({
    sessionToken: "new-session.signature%3D", user: { id: passwordUser.id },
  });
  expect(refresh).toHaveBeenCalledTimes(1);

  // A restart restores the new session, not the one the change ended.
  sessionOwner.dispose();
  apiClient.setSessionToken(null);
  apiClient.restoreCachedUser(null);
  sessionOwner = new ChatController();
  sessionOwner.attachPersistence(persistence);
  expect(apiClient.getSessionToken()).toBe("new-session.signature%3D");
  expect(apiClient.getCurrentUser()?.id).toBe(passwordUser.id);
});

// One device, two accounts: what one typed into a channel must not show up,
// or be sent, in the other's composer after a switch.
test("a chat draft is kept per account: another account opening the same channel finds none", () => {
  const persistence = new MemoryPluginPersistence();
  const channel = { ...createEmptyChannelState(), draft: "Notes for the desk, not sent yet", replyToId: "m1" };
  writeChatComposerState(persistence, null, "user-a", "general", channel);

  expect(readChatComposerState(persistence, null, "user-a", "general")).toMatchObject({ draft: channel.draft, replyToId: "m1" });
  expect(readChatComposerState(persistence, null, "user-b", "general")).toBeNull();
  // An id that runs into the channel's name does not reach another account's key.
  writeChatComposerState(persistence, null, "user", "a:general", { ...channel, draft: "other" });
  expect(readChatComposerState(persistence, null, "user:a", "general")).toBeNull();
});

test("applying an external session syncs controller and apiClient without echoing writes to persistence", () => {
  const persistence = new MemoryPluginPersistence();
  const writes = spyOn(persistence, "setState");
  const deletes = spyOn(persistence, "deleteState");
  sessionOwner = new ChatController({ bindComposerToApiSession: true });
  sessionOwner.attachPersistence(persistence);
  registerAccountSession(sessionOwner);

  const userA: AuthUser = {
    id: "ext-user-a", email: "a@example.invalid", username: "usera",
    name: "User A", emailVerified: true, plan: "pro", image: null, createdAt: "", updatedAt: "",
  };
  const userB: AuthUser = { ...userA, id: "ext-user-b", username: "userb", name: "User B", plan: "free" };

  sessionOwner.applyExternalSession("tok-a", userA);
  expect(apiClient.getSessionToken()).toBe("tok-a");
  expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userA.id);
  expect(sessionOwner.getSnapshot().user?.id).toBe(userA.id);
  expect(writes).not.toHaveBeenCalled();
  expect(deletes).not.toHaveBeenCalled();

  sessionOwner.applyExternalSession("tok-b", userB);
  expect(apiClient.getSessionToken()).toBe("tok-b");
  expect(apiClient.getConfirmedDisplayUser()?.id).toBe(userB.id);
  expect(sessionOwner.getSnapshot().user?.id).toBe(userB.id);
  expect(writes).not.toHaveBeenCalled();
  expect(deletes).not.toHaveBeenCalled();

  sessionOwner.applyExternalSession(null, null);
  expect(apiClient.isSignedIn()).toBe(false);
  expect(sessionOwner.getSnapshot().user).toBeNull();
  expect(sessionOwner.getSnapshot().hasSavedSession).toBe(false);
  expect(writes).not.toHaveBeenCalled();
  expect(deletes).not.toHaveBeenCalled();
});

test("account-mismatch guard locks the composer without deleting a newer shared persisted session", () => {
  const persistence = new MemoryPluginPersistence();
  const userA: AuthUser = {
    id: "guard-user-a", email: "a@example.invalid", username: "usera",
    name: "User A", emailVerified: true, plan: "pro", image: null, createdAt: "", updatedAt: "",
  };
  const userB: AuthUser = { ...userA, id: "guard-user-b", username: "userb", name: "User B" };

  sessionOwner = new ChatController({ bindComposerToApiSession: true });
  sessionOwner.attachPersistence(persistence);
  registerAccountSession(sessionOwner);

  // Another window wrote User B to the shared store before this controller updated.
  persistence.setState("session", { sessionToken: "tok-b", user: userB }, { schemaVersion: 1 });
  apiClient.setSessionToken("tok-b");
  apiClient.restoreCachedUser(userB);

  expect(sessionOwner.getComposerScope()).toBeNull();
  expect(persistence.getState("session", { schemaVersion: 1 })).toMatchObject({
    sessionToken: "tok-b", user: { id: userB.id },
  });

  // Even if this controller still held User A in memory, a newer shared session for User B is not deleted.
  sessionOwner.applyExternalSession("tok-a", userA);
  persistence.setState("session", { sessionToken: "tok-b", user: userB }, { schemaVersion: 1 });
  apiClient.setSessionToken("tok-b");
  apiClient.restoreCachedUser(userB);

  expect(sessionOwner.getComposerScope()).toBeNull();
  expect(persistence.getState("session", { schemaVersion: 1 })).toMatchObject({
    sessionToken: "tok-b", user: { id: userB.id },
  });

  // When persistence still holds this controller's own stale User A session, switching API identity clears it.
  persistence.setState("session", { sessionToken: "tok-a", user: userA }, { schemaVersion: 1 });
  sessionOwner.applyExternalSession("tok-a", userA);
  apiClient.setSessionToken("tok-b");
  apiClient.restoreCachedUser(userB);

  expect(sessionOwner.getComposerScope()).toBeNull();
  expect(persistence.getState("session", { schemaVersion: 1 })).toBeNull();
});
