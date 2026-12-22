import type { AppPluginStateStorePort } from "../core/app-service-ports";
import { SyncHistoryUnavailableError, type SyncBaselineStore } from "./types";
import { logFailure } from "../utils/log-failure";
import type { AccountWorkspace, AccountWorkspaceStore } from "./account-workspace";

const BASELINE_PLUGIN_ID = "core.sync";
const BASELINE_KEY = "last-synced-payloads";
const MEMOS_KEY = "contributor-memos";
const PROGRESS_KEY = "collections-adoption-progress";
const ACCOUNT_KEY = "account";
const WORKSPACE_TRANSITION_KEY = "workspace-transition";
const archiveKey = (accountId: string) => `workspace:${accountId}`;

export function createAccountWorkspaceStore(pluginState: AppPluginStateStorePort): AccountWorkspaceStore {
  const load = <T>(key: string) => (pluginState.getStrict
    ? pluginState.getStrict<T>(BASELINE_PLUGIN_ID, key)
    : pluginState.get<T>(BASELINE_PLUGIN_ID, key))?.value ?? null;
  const save = async (rows: Record<string, unknown>) => {
    if (!pluginState.setManyStrict) throw new Error("This profile cannot save an account workspace.");
    await pluginState.setManyStrict(Object.entries(rows).map(([key, value]) => ({ pluginId: BASELINE_PLUGIN_ID, key, value })));
  };
  return {
    owner: () => load<{ id: string | null }>(ACCOUNT_KEY)?.id,
    pending: () => {
      const target = load<string | { accountId: string | null }>(WORKSPACE_TRANSITION_KEY);
      return typeof target === "string" ? { accountId: target } : target;
    },
    archive: (accountId) => load<AccountWorkspace>(archiveKey(accountId)),
    begin: (to, outgoing) => save({
      ...(outgoing && { [archiveKey(outgoing.accountId)]: outgoing.workspace }),
      [WORKSPACE_TRANSITION_KEY]: { accountId: to },
    }),
    finish: (id, { baseline, memos }) => save({
      [ACCOUNT_KEY]: { id }, [BASELINE_KEY]: baseline, [MEMOS_KEY]: memos, [WORKSPACE_TRANSITION_KEY]: null,
    }),
  };
}

/**
 * Persists what this device last pushed so the next pull can tell "the cloud is newer" from "local
 * changed while the app was closed".
 */
export function createSyncBaselineStore(pluginState: Pick<AppPluginStateStorePort, "get" | "set" | "getStrict" | "setManyStrict">): SyncBaselineStore {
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
  const save = (key: string, value: Record<string, unknown>) => {
    try {
      pluginState.set(BASELINE_PLUGIN_ID, key, value);
    } catch (error) {
      logFailure("sync.baseline", "Save sync baseline failed")(error);
      throw new SyncHistoryUnavailableError();
    }
  };
  return {
    loadAccountId: () => {
      const id = load(ACCOUNT_KEY)?.id;
      return typeof id === "string" ? id : null;
    },
    saveAccountId: (id) => save(ACCOUNT_KEY, { id }),
    load: () => load(BASELINE_KEY),
    save: (payloads) => save(BASELINE_KEY, payloads),
    loadMemos: () => load(MEMOS_KEY),
    saveMemos: (memos) => save(MEMOS_KEY, memos),
    adoptionProgress: {
      load: (batch) => {
        const cursor = load(PROGRESS_KEY);
        return cursor?.batch === batch && typeof cursor.count === "number" && Number.isSafeInteger(cursor.count)
          ? cursor.count : 0;
      },
      save: (batch, count) => {
        const value = { batch, count };
        if (!pluginState.setManyStrict) return save(PROGRESS_KEY, value);
        // The desktop store normally debounces set(). Require the pending memo
        // and its initial cursor to reach SQLite together before any row save.
        return pluginState.setManyStrict([
          { pluginId: BASELINE_PLUGIN_ID, key: PROGRESS_KEY, value },
          ...(count === 0 ? [{ pluginId: BASELINE_PLUGIN_ID, key: MEMOS_KEY, value: load(MEMOS_KEY) }] : []),
        ]);
      },
    },
  };
}
