import type { AppPluginStateStorePort } from "../core/app-service-ports";
import { SyncHistoryUnavailableError, type SyncBaselineStore } from "./types";
import type { SessionEnd } from "./session-end";
import { logFailure } from "../utils/log-failure";
import type { AccountWorkspace, AccountWorkspaceStore, WorkspaceHistory } from "./account-workspace";

const BASELINE_PLUGIN_ID = "core.sync";
const BASELINE_KEY = "last-synced-payloads";
const MEMOS_KEY = "contributor-memos";
const PROGRESS_KEY = "collections-adoption-progress";
const CLIENT_KEY = "client";
const ACCOUNT_KEY = "account";
const CREATED_KEY = "created-account";
const WORKSPACE_TRANSITION_KEY = "workspace-transition";
const SET_ASIDE_KEY = "unreadable-listings";
const archiveKey = (accountId: string) => `workspace:${accountId}`;

/** The saved rows are gone as a whole, or can no longer be read, which sold nothing: this device takes the cloud's anew. */
export function forgetSyncedRows(pluginState: Pick<AppPluginStateStorePort, "get" | "set">): void {
  for (const key of [BASELINE_KEY, MEMOS_KEY]) {
    const { "core.collections": synced, ...others } = pluginState.get<Record<string, unknown>>(BASELINE_PLUGIN_ID, key)?.value ?? {};
    if (synced !== undefined) pluginState.set(BASELINE_PLUGIN_ID, key, others);
  }
}

export function createAccountWorkspaceStore(pluginState: AppPluginStateStorePort): AccountWorkspaceStore {
  const load = <T>(key: string) => (pluginState.getStrict
    ? pluginState.getStrict<T>(BASELINE_PLUGIN_ID, key)
    : pluginState.get<T>(BASELINE_PLUGIN_ID, key))?.value ?? null;
  const save = async (rows: Record<string, unknown>) => {
    if (!pluginState.setManyStrict) throw new Error("This profile cannot save an account workspace.");
    await pluginState.setManyStrict(Object.entries(rows).map(([key, value]) => ({ pluginId: BASELINE_PLUGIN_ID, key, value })));
  };
  const createdAccount = () => load<string>(CREATED_KEY);
  return {
    createdAccount,
    clearCreation: () => save({ [CREATED_KEY]: null }),
    owner: () => load<{ id: string | null }>(ACCOUNT_KEY)?.id,
    pending: () => {
      const target = load<string | { accountId: string | null }>(WORKSPACE_TRANSITION_KEY);
      return typeof target === "string" ? { accountId: target } : target;
    },
    archive: (accountId) => load<AccountWorkspace>(archiveKey(accountId)),
    begin: (to, outgoing) => {
      // The cursor is written separately after each row. Archive it with the
      // memo before another account starts saving its own batch.
      const adoptionProgress = outgoing && load<WorkspaceHistory["adoptionProgress"]>(PROGRESS_KEY);
      return save({
        ...(outgoing && { [archiveKey(outgoing.accountId)]: {
          ...outgoing.workspace, ...(adoptionProgress && { adoptionProgress }),
        } }),
        [WORKSPACE_TRANSITION_KEY]: { accountId: to },
      });
    },
    finish: (id, { baseline, memos, adoptionProgress }) => {
      const created = createdAccount();
      return save({
        ...(created && created !== id && { [CREATED_KEY]: null }),
        [ACCOUNT_KEY]: { id }, [BASELINE_KEY]: baseline, [MEMOS_KEY]: memos, [WORKSPACE_TRANSITION_KEY]: null,
        // Claiming a legacy workspace in place keeps its existing progress.
        ...(load(WORKSPACE_TRANSITION_KEY) && { [PROGRESS_KEY]: adoptionProgress ?? null }),
      });
    },
    setAside: (listings) => {
      const kept = load<Record<string, string[]>>(SET_ASIDE_KEY) ?? {};
      return save({ [SET_ASIDE_KEY]: { ...kept, ...Object.fromEntries(Object.entries(listings).map(([symbol, stored]) => (
        [symbol, [...new Set([...kept[symbol] ?? [], stored])]]
      ))) } });
    },
  };
}

/** Keep the successful signup across email verification, another tab taking over and a restart during the switch. */
export function recordAccountCreation(pluginState: AppPluginStateStorePort, id: string | null): void {
  const store = createAccountWorkspaceStore(pluginState);
  // The first account already keeps the install's workspace. A returning one has its own.
  const owner = store.owner();
  if (id && owner !== undefined && owner !== id && !store.archive(id)) {
    pluginState.set(BASELINE_PLUGIN_ID, CREATED_KEY, id);
  } else if (pluginState.get(BASELINE_PLUGIN_ID, CREATED_KEY)) {
    pluginState.delete(BASELINE_PLUGIN_ID, CREATED_KEY);
  }
}

const SESSION_END_KEY = "session-end";

/** How the last session here ended (session-end.ts), kept beside the workspaces it is about so it goes wherever they do. */
export function createSessionEndRecords(pluginState: AppPluginStateStorePort) {
  return {
    load: () => pluginState.get<SessionEnd>(BASELINE_PLUGIN_ID, SESSION_END_KEY)?.value ?? null,
    save: (record: SessionEnd | null) => {
      if (record) pluginState.set(BASELINE_PLUGIN_ID, SESSION_END_KEY, record);
      else pluginState.delete(BASELINE_PLUGIN_ID, SESSION_END_KEY);
    },
    hasArchivedAccount: () => pluginState.keys(BASELINE_PLUGIN_ID).some((key) => key.startsWith(archiveKey(""))),
  };
}

type PluginStateDocument = Record<string, Record<string, unknown>>;

/** What sync's own part of plugin state goes by beside a workspace whose keys end in `@`, a time and four characters. */
const nameOfSyncHistory = (state: PluginStateDocument) => (
  Object.keys(state).find((id) => /^core\.sync@\w{12}$/.test(id)) ?? BASELINE_PLUGIN_ID
);

/**
 * Plugin state as it is written beside a workspace, `set`, that an older release does not find: the sync history goes
 * by a name it does not know either. Found alone, the history would have it delete that workspace from the cloud.
 */
export function withSyncHistoryNamed(pluginState: string, set: string): string {
  const { [BASELINE_PLUGIN_ID]: own, ...others } = JSON.parse(pluginState) as PluginStateDocument;
  return own ? JSON.stringify({ ...others, [BASELINE_PLUGIN_ID + set]: own }) : pluginState;
}

export function withSyncHistoryFound(pluginState: string): string {
  const state = JSON.parse(pluginState) as PluginStateDocument;
  const { [nameOfSyncHistory(state)]: own, ...others } = state;
  return own ? JSON.stringify({ ...others, [BASELINE_PLUGIN_ID]: own }) : pluginState;
}

/**
 * Plugin state that was not written for `set`, the workspace saved beside it. An older release leaves the history it
 * does not know. Any other is of an unknown owner. Unless a switch is under way it is now, to nobody: neither account's
 * archive is made of what is saved, and the one signed in opens its own.
 */
export function withSyncHistoryOf(set: string, pluginState: string): string {
  const state = JSON.parse(pluginState) as PluginStateDocument;
  const name = nameOfSyncHistory(state);
  const { [name]: own, [BASELINE_PLUGIN_ID]: _older, ...others } = state;
  if (!own) return pluginState;
  const isKnown = name === BASELINE_PLUGIN_ID + set || (own[WORKSPACE_TRANSITION_KEY] as { value?: unknown } | undefined)?.value;
  const transition = { value: { accountId: null }, schemaVersion: 1, updatedAt: Date.now() };
  return JSON.stringify({
    ...others, [BASELINE_PLUGIN_ID]: { ...own, ...(!isKnown && { [WORKSPACE_TRANSITION_KEY]: transition }) },
  });
}

/**
 * Persists what this device last pushed so the next pull can tell "the cloud is newer" from "local
 * changed while the app was closed".
 */
export function createSyncBaselineStore(
  pluginState: Pick<AppPluginStateStorePort, "get" | "set" | "getStrict" | "setMany" | "setManyStrict" | "shared">
    & Partial<Pick<AppPluginStateStorePort, "delete">>,
): SyncBaselineStore {
  // TabStorage reconciles concurrent writes by plugin key. Batch IDs are
  // unique across accounts and survive workspace replacement with plugin state.
  const progressKey = (batch: string) => pluginState.shared ? `${PROGRESS_KEY}:${batch}` : PROGRESS_KEY;
  const load = (key: string) => {
    try {
      // `get` drops a row it cannot read and answers null, which would read as never synced.
      const record = pluginState.getStrict
        ? pluginState.getStrict<Record<string, unknown>>(BASELINE_PLUGIN_ID, key)
        : pluginState.get<Record<string, unknown>>(BASELINE_PLUGIN_ID, key);
      return record?.value ?? null;
    } catch (error) {
      logFailure("sync.baseline", "Load sync baseline failed")(error);
      throw new SyncHistoryUnavailableError();
    }
  };
  const save = (key: string, value: Record<string, unknown>, memos?: Record<string, unknown>) => {
    try {
      if (!memos) pluginState.set(BASELINE_PLUGIN_ID, key, value);
      else if (pluginState.setMany) {
        pluginState.setMany([{ pluginId: BASELINE_PLUGIN_ID, key, value }, { pluginId: BASELINE_PLUGIN_ID, key: MEMOS_KEY, value: memos }]);
      } else {
        pluginState.set(BASELINE_PLUGIN_ID, key, value);
        pluginState.set(BASELINE_PLUGIN_ID, MEMOS_KEY, memos);
      }
    } catch (error) {
      logFailure("sync.baseline", "Save sync baseline failed")(error);
      throw new SyncHistoryUnavailableError();
    }
  };
  return {
    loadClientId: () => {
      const id = load(CLIENT_KEY)?.id;
      return typeof id === "string" && id ? id : null;
    },
    saveClientId: (id) => save(CLIENT_KEY, { id }),
    loadAccountId: () => {
      const id = load(ACCOUNT_KEY)?.id;
      return typeof id === "string" ? id : null;
    },
    saveAccountId: (id) => save(ACCOUNT_KEY, { id }),
    load: () => load(BASELINE_KEY),
    save: (payloads) => save(BASELINE_KEY, payloads),
    saveWithMemos: (payloads, memos) => save(BASELINE_KEY, payloads, memos),
    loadMemos: () => load(MEMOS_KEY),
    saveMemos: (memos) => save(MEMOS_KEY, memos),
    // A browser writes at once, and keeps what it has no room for in memory.
    ...(pluginState.setManyStrict && !pluginState.shared ? {
      flushMemos: () => pluginState.setManyStrict!([{ pluginId: BASELINE_PLUGIN_ID, key: MEMOS_KEY, value: load(MEMOS_KEY) }]),
    } : {}),
    adoptionProgress: {
      load: (batch) => {
        const cursor = load(progressKey(batch)) ?? (pluginState.shared ? load(PROGRESS_KEY) : null);
        return cursor?.batch === batch && typeof cursor.count === "number" && Number.isSafeInteger(cursor.count)
          ? cursor.count : 0;
      },
      save: (batch, count) => {
        const value = { batch, count };
        const key = progressKey(batch);
        if (!pluginState.setManyStrict) return save(key, value);
        // The desktop store normally debounces set(). Require the pending memo
        // and its initial cursor to reach SQLite together before any row save.
        return pluginState.setManyStrict([
          { pluginId: BASELINE_PLUGIN_ID, key, value },
          ...(count === 0 ? [{ pluginId: BASELINE_PLUGIN_ID, key: MEMOS_KEY, value: load(MEMOS_KEY) }] : []),
        ]);
      },
      discard: (batch) => {
        if (pluginState.shared) pluginState.delete?.(BASELINE_PLUGIN_ID, progressKey(batch));
      },
    },
  };
}
