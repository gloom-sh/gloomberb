import type { AppState } from "../core/state/app/state";
import { SyncRevisionConflictError, type SyncSnapshot, type SyncTransport } from "../sync/types";
import { isRecord } from "../utils/guards";

/**
 * A pushed copy as an app gets it back: without what JSON has no word for, and with the keys of every object in
 * another order than they were sent in, shorter ones first, then byte by byte.
 */
export function asServed<T>(copy: T): T {
  const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => Buffer.byteLength(a) - Buffer.byteLength(b) || Buffer.compare(Buffer.from(a), Buffer.from(b));
  const inOrder = (value: unknown): unknown => (Array.isArray(value) ? value.map(inOrder)
    : isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, field]): [string, unknown] => [key, inOrder(field)]).sort(byKey))
    : value);
  return inOrder(JSON.parse(JSON.stringify(copy))) as T;
}

/**
 * One account's synced copy, replaced whole by each push. Like the Cloud with
 * If-Match, it refuses a push merged with an older revision than it holds.
 */
export function createSharedCloud() {
  let snapshot: SyncSnapshot | null = null;
  let revision = 0;
  const payload = (id: string) => snapshot?.contributors[id]?.payload;
  return {
    revision: () => revision,
    payload,
    config: () => payload("core.config") as AppState["config"] | undefined,
    updateConfig: (update: (config: AppState["config"]) => AppState["config"]) => {
      const contributor = snapshot!.contributors["core.config"]!;
      snapshot = asServed({ ...snapshot!, contributors: { ...snapshot!.contributors, "core.config": {
        ...contributor, payload: update(contributor.payload as AppState["config"]),
      } } });
      revision += 1;
    },
    transport: (device: { online: boolean; duringPull?: () => void; afterPush?: () => void; beforePush?: () => Promise<void> }): SyncTransport => ({
      id: "shared-cloud",
      isAvailable: () => true,
      pullSnapshot: async () => {
        if (!device.online) throw new Error("offline");
        const response = { snapshot, revision: snapshot ? revision : null, updatedAt: snapshot?.createdAt ?? null };
        device.duringPull?.();
        return response;
      },
      pushSnapshot: async (next, options) => {
        await device.beforePush?.();
        if (options?.baseRevision != null && options.baseRevision !== revision) throw new SyncRevisionConflictError();
        snapshot = asServed(next);
        revision += 1;
        device.afterPush?.();
        return { revision, updatedAt: next.createdAt };
      },
    }),
  };
}
