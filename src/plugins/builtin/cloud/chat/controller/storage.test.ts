import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "../../../../../api-client";
import type { PluginPersistence } from "../../../../../types/plugin";
import type { ChatSessionUser } from "./persistence";
import { ChatControllerStorage } from "./storage";

function memoryPersistence(): PluginPersistence {
  const state = new Map<string, { value: unknown; schemaVersion: number }>();
  const resources = new Map<string, { value: unknown; schemaVersion: number }>();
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
    getResource: <T,>(kind: string, entityKey: string, options?: { sourceKey?: string; schemaVersion?: number }) => {
      const entry = resources.get(`${kind}:${options?.sourceKey ?? ""}:${entityKey}`);
      if (!entry) return null;
      if (options?.schemaVersion !== undefined && entry.schemaVersion !== options.schemaVersion) return null;
      return {
        value: entry.value as T,
        sourceKey: options?.sourceKey ?? "default",
        schemaVersion: entry.schemaVersion,
        fetchedAt: 0,
        staleAt: 0,
        expiresAt: 0,
        expired: false,
      };
    },
    setResource: <T,>(kind: string, entityKey: string, value: T, options: { sourceKey?: string; schemaVersion?: number }) => {
      const schemaVersion = options?.schemaVersion ?? 1;
      resources.set(`${kind}:${options?.sourceKey ?? ""}:${entityKey}`, { value, schemaVersion });
      return {
        value,
        sourceKey: options?.sourceKey ?? "default",
        schemaVersion,
        fetchedAt: 0,
        staleAt: 0,
        expiresAt: 0,
        expired: false,
      };
    },
    deleteResource: (kind, entityKey, options) => {
      resources.delete(`${kind}:${options?.sourceKey ?? ""}:${entityKey}`);
    },
  };
}

function message(id: string, content: string): ChatMessage {
  return {
    id,
    channelId: "dm:private-1",
    userId: "acct-a",
    username: "alice",
    content,
    createdAt: "2026-10-01T10:00:00.000Z",
  } as unknown as ChatMessage;
}

describe("ChatControllerStorage account-scoped transcripts", () => {
  test("keeps persisted transcripts and channel cursors isolated across accounts", () => {
    const persistence = memoryPersistence();
    let user: ChatSessionUser | null = { id: "acct-a", username: "alice", emailVerified: true };
    const storage = new ChatControllerStorage({
      emit: () => {},
      getUser: () => user,
    });
    storage.attachPersistence(persistence);
    storage.setComposerAccount("acct-a");

    const channelA = storage.ensureChannelState("dm:private-1");
    channelA.messages = [message("m-a1", "Account A secret DM")];
    channelA.lastViewedMessageId = "m-a1";
    storage.persistTranscript("dm:private-1");
    channelA.messagesError = "A private read failed";
    channelA.lastRefreshedAt = 123;
    channelA.unreadCountedByServer = true;
    channelA.openViewCount = 1;

    // Sign out clears in-memory messages and switches away from A's persisted transcript.
    user = null;
    storage.setComposerAccount(null);
    expect(storage.ensureChannelState("dm:private-1")).toMatchObject({
      messages: [], messagesError: null, lastRefreshedAt: 0, unreadCountedByServer: false, openViewCount: 1,
    });
    expect(storage.ensureChannelState("dm:private-1").lastViewedMessageId).toBeNull();

    // Account B never sees A's cached transcript or cursor.
    user = { id: "acct-b", username: "bob", emailVerified: true };
    storage.setComposerAccount("acct-b");
    expect(storage.ensureChannelState("dm:private-1").messages).toEqual([]);
    expect(storage.ensureChannelState("dm:private-1").lastViewedMessageId).toBeNull();

    // Account A signing back in restores its own cached transcript and cursor.
    user = { id: "acct-a", username: "alice", emailVerified: true };
    storage.setComposerAccount("acct-a");
    expect(storage.ensureChannelState("dm:private-1").messages.map((m) => m.id)).toEqual(["m-a1"]);
    expect(storage.ensureChannelState("dm:private-1").lastViewedMessageId).toBe("m-a1");
  });
});
