import {
  createPersistScheduler,
  SESSION_SAVE_DEBOUNCE_MS,
  type PersistScheduler,
} from "../../../../state/persist-scheduler";
import { backendRequest, getElectrobunBackendInitSnapshot, onBackendMessage } from "../backend-rpc";
import type { DesktopCloudSession } from "../../shared/protocol";
import { apiClient, type SessionOutcome } from "../../../../api-client";
import { applyExternalAccountSession } from "../../../../account/session";
import { WriteThroughResourceStore } from "../../../../data/memory-resource-store";
import { createBatchedResourceSink, isViewResourceKey } from "../../../../data/durable-resources";
import { logFailure } from "../../../../utils/log-failure";
import { RemotePluginStateStore } from "./plugin-state-store";

class RemoteSessionStore {
  private snapshot = getElectrobunBackendInitSnapshot()?.sessionSnapshot ?? null;
  /** One debounced save per session, so a write or a delete of one session leaves another's pending save alone. */
  private readonly schedulers = new Map<string, PersistScheduler<{ value: unknown; schemaVersion: number }>>();

  private scheduler(sessionId: string): PersistScheduler<{ value: unknown; schemaVersion: number }> {
    let scheduler = this.schedulers.get(sessionId);
    if (!scheduler) {
      scheduler = createPersistScheduler({
        delayMs: SESSION_SAVE_DEBOUNCE_MS,
        save: async ({ value, schemaVersion }) => {
          await backendRequest("session.set", { sessionId, value, schemaVersion });
        },
      });
      this.schedulers.set(sessionId, scheduler);
    }
    return scheduler;
  }

  get<T>(sessionId = "app", schemaVersion = 1) {
    if (sessionId !== "app" || !this.snapshot) return null;
    return {
      sessionId,
      value: this.snapshot as T,
      schemaVersion,
      updatedAt: Date.now(),
    };
  }

  set(sessionId: string, value: unknown, schemaVersion = 1): void {
    if (sessionId === "app") this.snapshot = value as typeof this.snapshot;
    this.scheduler(sessionId).schedule({ value, schemaVersion });
  }

  delete(sessionId: string): void {
    if (sessionId === "app") this.snapshot = null;
    this.schedulers.get(sessionId)?.cancel();
    void backendRequest("session.delete", { sessionId }).catch(logFailure("desktop-view-persistence", "Could not delete a saved session"));
  }

  async flush(): Promise<void> {
    await Promise.all([...this.schedulers.values()].map((scheduler) => scheduler.flush()));
  }
}

/**
 * The plugins' caches live in the view's memory and are written through to
 * the Bun process's cache database, as the terminal keeps them, in batches.
 * A window starts from the records it read most recently there (and every
 * broker account snapshot), so its panes open on their saved copies.
 */
export class RemotePersistence {
  readonly tickers = {};
  private readonly resourceSink = createBatchedResourceSink(
    (batch) => backendRequest("resources.sync", batch),
    { label: "desktop-view-persistence" },
  );
  readonly resources = new WriteThroughResourceStore(
    getElectrobunBackendInitSnapshot()?.savedResources?.splice(0) ?? [],
    this.resourceSink,
    isViewResourceKey,
  );
  readonly pluginState = new RemotePluginStateStore(
    getElectrobunBackendInitSnapshot()?.pluginState ?? {},
    {
      initialCloudSessionVersion: getElectrobunBackendInitSnapshot()?.cloudSessionVersion ?? 0,
      transport: {
        setMany: (payload) => backendRequest("pluginState.setMany", payload),
        delete: (payload) => backendRequest("pluginState.delete", payload.cloudSessionVersion === undefined
          ? payload : { ...payload, sessionOutcome: apiClient.getSessionOutcome() ?? undefined }),
      },
      onRejectedCloudSession: (session, version, outcome) => this.applyCloudSessionUpdate(session, version, outcome),
    },
  );
  readonly sessions = new RemoteSessionStore();
  private readonly stopCloudSessionSync = onBackendMessage("desktop.cloudSession", ({ session, version, outcome }) => {
    this.applyCloudSessionUpdate(session, version, outcome);
  });

  private applyCloudSessionUpdate(session: DesktopCloudSession | null, version: number, outcome?: SessionOutcome): void {
    if (!this.pluginState.applyExternalCloudSession(session, version)) return;
    applyExternalAccountSession(session?.sessionToken ?? null, session?.user ?? null, outcome);
  }

  close(): void {
    this.stopCloudSessionSync();
    void this.sessions.flush();
    void this.pluginState.flush();
    void this.resourceSink.flush().catch(logFailure("desktop-view-persistence", "Could not flush cached resources"));
  }
}
