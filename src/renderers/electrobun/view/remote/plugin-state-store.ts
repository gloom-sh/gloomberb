import {
  createPersistScheduler,
  PLUGIN_STATE_SAVE_DEBOUNCE_MS,
} from "../../../../state/persist-scheduler";
import type {
  DesktopBackendRequestPayload,
  DesktopCloudSession,
  DesktopPluginStateMutationResult,
} from "../../shared/protocol";
import type { SessionOutcome } from "../../../../api-client";
import { logFailure } from "../../../../utils/log-failure";
import type { PluginStateSetEntry } from "../../../../data/plugin-state-store";

interface PluginStatePersistEntry {
  pluginId: string;
  key: string;
  value: unknown;
  schemaVersion: number;
}

/** The latest unsaved change to one plugin key: its new value, or its removal. */
type PluginStateChange = PluginStatePersistEntry | { pluginId: string; key: string; deleted: true };

const CLOUD_PLUGIN_ID = "gloomberb-cloud";
const CLOUD_SESSION_KEYS = ["session", "resume:session"] as const;

function isCloudSessionKey(pluginId: string, key: string): boolean {
  return pluginId === CLOUD_PLUGIN_ID && (key === "session" || key === "resume:session");
}

function changeKey({ pluginId, key }: Pick<PluginStateChange, "pluginId" | "key">): string {
  return `${pluginId}\u0000${key}`;
}

interface RemotePluginStateTransport {
  setMany(
    payload: DesktopBackendRequestPayload<"pluginState.setMany">,
  ): Promise<DesktopPluginStateMutationResult | null>;
  delete(
    payload: DesktopBackendRequestPayload<"pluginState.delete">,
  ): Promise<DesktopPluginStateMutationResult | null>;
}

interface RemotePluginStateStoreOptions {
  initialCloudSessionVersion?: number;
  transport: RemotePluginStateTransport;
  onRejectedCloudSession?: (session: DesktopCloudSession | null, version: number, outcome?: SessionOutcome) => void;
}

export class RemotePluginStateStore {
  private readonly state = new Map<string, Map<string, unknown>>();
  private readonly unsaved = new Map<string, PluginStateChange>();
  private cloudSessionVersion: number;
  private cloudSession: DesktopCloudSession | null;
  private readonly transport: RemotePluginStateTransport;
  private readonly onRejectedCloudSession?: RemotePluginStateStoreOptions["onRejectedCloudSession"];
  /** A save is armed or queued that has not taken the unsaved batch yet. */
  private pending = false;
  // One batch for every key, armed by the first unsaved change and not pushed
  // back by later ones, so a key written on every frame cannot hold the others
  // back. Saves run one at a time and a key's latest change replaces its
  // earlier one, so a delete and a later write cannot land out of order. A
  // change whose request failed goes back into the batch, unless a newer
  // change to its key has replaced it, and goes out with the next save.
  private readonly saves = createPersistScheduler<void>({
    delayMs: PLUGIN_STATE_SAVE_DEBOUNCE_MS,
    save: async () => {
      this.pending = false;
      const changes = [...this.unsaved.values()];
      this.unsaved.clear();
      if (changes.length === 0) return;
      const entries = changes.filter((change): change is PluginStatePersistEntry => !("deleted" in change));
      const rawDeletions = changes.filter((change) => "deleted" in change);
      // The backend deletes both cloud session keys atomically and advances the
      // session version once, so coalesce duplicate cloud deletes in one batch.
      let sawCloudDelete = false;
      const deletions = rawDeletions.filter((change) => {
        if (!isCloudSessionKey(change.pluginId, change.key)) return true;
        if (sawCloudDelete) return false;
        sawCloudDelete = true;
        return true;
      });
      const hasCloudEntry = entries.some((entry) => isCloudSessionKey(entry.pluginId, entry.key));
      const sentCloudVersion = this.cloudSessionVersion;
      const [written, ...deleted] = await Promise.allSettled([
        entries.length > 0
          ? this.transport.setMany(
              hasCloudEntry
                ? { entries, cloudSessionVersion: sentCloudVersion }
                : { entries },
            )
          : null,
        ...deletions.map(({ pluginId, key }) =>
          this.transport.delete(
            isCloudSessionKey(pluginId, key)
              ? { pluginId, key, cloudSessionVersion: sentCloudVersion }
              : { pluginId, key },
          ),
        ),
      ]);
      const results = [written!, ...deleted];
      for (const result of results) {
        if (result.status !== "fulfilled" || !result.value) continue;
        const mutation = result.value;
        if (mutation.rejectedCloudSession) {
          const { session, version, outcome } = mutation.rejectedCloudSession;
          if (this.onRejectedCloudSession) this.onRejectedCloudSession(session, version, outcome);
          else this.applyExternalCloudSession(session, version);
        } else if (
          typeof mutation.cloudSessionVersion === "number"
          && mutation.cloudSessionVersion > this.cloudSessionVersion
        ) {
          this.cloudSessionVersion = mutation.cloudSessionVersion;
          const entry = entries.findLast(({ pluginId, key }) => isCloudSessionKey(pluginId, key));
          this.cloudSession = result === written
            ? (entry?.value as DesktopCloudSession | null) ?? null
            : null;
        }
      }
      const cloudVersionChanged = this.cloudSessionVersion !== sentCloudVersion;
      const failed = [
        ...(written!.status === "rejected" ? entries : []),
        ...deletions.filter((_, index) => deleted[index]!.status === "rejected"),
      ];
      for (const change of failed) {
        if (cloudVersionChanged && isCloudSessionKey(change.pluginId, change.key)) continue;
        if (!this.unsaved.has(changeKey(change))) this.unsaved.set(changeKey(change), change);
      }
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    },
  });

  constructor(initial: Record<string, Record<string, unknown>>, options: RemotePluginStateStoreOptions) {
    this.cloudSessionVersion = options.initialCloudSessionVersion ?? 0;
    const cloud = initial[CLOUD_PLUGIN_ID];
    this.cloudSession = (cloud?.["resume:session"] ?? cloud?.session ?? null) as DesktopCloudSession | null;
    this.transport = options.transport;
    this.onRejectedCloudSession = options.onRejectedCloudSession;
    for (const [pluginId, values] of Object.entries(initial)) {
      this.state.set(pluginId, new Map(Object.entries(values)));
    }
  }

  brokerSessionVersion(token: string | null, accountId: string | null): number | null {
    return token === (this.cloudSession?.sessionToken ?? null) && accountId === (this.cloudSession?.user?.id ?? null)
      ? this.cloudSessionVersion : null;
  }

  get<T>(pluginId: string, key: string, schemaVersion = 1) {
    const value = this.state.get(pluginId)?.get(key);
    if (value == null) return null;
    return { value: value as T, schemaVersion, updatedAt: Date.now() };
  }

  set(pluginId: string, key: string, value: unknown, schemaVersion = 1): void {
    if (!this.state.has(pluginId)) this.state.set(pluginId, new Map());
    this.state.get(pluginId)!.set(key, value);
    // Closing the window tears down the RPC before a debounced save can land.
    // Auth has to reach SQLite immediately or the next launch is signed out.
    this.record({ pluginId, key, value, schemaVersion }, key === "session" || key === "resume:session");
  }

  /** The batch goes out as one write. */
  setMany(entries: PluginStateSetEntry[]): void {
    for (const { pluginId, key, value, schemaVersion } of entries) this.set(pluginId, key, value, schemaVersion);
  }

  async setManyStrict(entries: PluginStateSetEntry[]): Promise<void> {
    await this.flush();
    for (const entry of entries) this.unsaved.delete(changeKey(entry));
    await this.transport.setMany({ entries, immediate: true });
    for (const { pluginId, key, value } of entries) {
      if (!this.state.has(pluginId)) this.state.set(pluginId, new Map());
      this.state.get(pluginId)!.set(key, value);
    }
  }

  delete(pluginId: string, key: string): void {
    this.state.get(pluginId)?.delete(key);
    this.record({ pluginId, key, deleted: true }, true);
  }

  keys(pluginId: string): string[] {
    return [...(this.state.get(pluginId)?.keys() ?? [])];
  }

  clear(pluginId: string): void {
    this.state.delete(pluginId);
  }

  /**
   * Mirrors a cloud session broadcast from another window without writing back
   * over RPC. Returns false when an older or already-applied version arrives.
   */
  applyExternalCloudSession(session: DesktopCloudSession | null, version: number): boolean {
    if (version <= this.cloudSessionVersion) return false;
    this.cloudSessionVersion = version;
    this.cloudSession = session;
    for (const key of CLOUD_SESSION_KEYS) {
      this.unsaved.delete(`${CLOUD_PLUGIN_ID}\u0000${key}`);
    }
    if (!session) {
      const entries = this.state.get(CLOUD_PLUGIN_ID);
      if (entries) {
        for (const key of CLOUD_SESSION_KEYS) entries.delete(key);
      }
      return true;
    }
    let entries = this.state.get(CLOUD_PLUGIN_ID);
    if (!entries) {
      entries = new Map();
      this.state.set(CLOUD_PLUGIN_ID, entries);
    }
    for (const key of CLOUD_SESSION_KEYS) {
      entries.set(key, session);
    }
    return true;
  }

  flush(): Promise<void> {
    // Changes put back after a failed save have no save armed until this one.
    if (this.unsaved.size > 0) this.arm();
    return this.saves.flush();
  }

  private record(change: PluginStateChange, immediate: boolean): void {
    this.unsaved.set(changeKey(change), change);
    if (!immediate) {
      this.arm();
      return;
    }
    this.pending = true;
    void this.saves.saveImmediately().catch(logFailure("desktop-view-persistence", "Could not save plugin state right away"));
  }

  /** Only the first change arms a save: one already armed or queued takes the whole batch when it runs. */
  private arm(): void {
    if (this.pending) return;
    this.pending = true;
    this.saves.schedule();
  }
}
