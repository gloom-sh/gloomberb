import type { PluginRegistry } from "../../../../plugins/registry";
import type { PersistedAuthUser } from "../../../../api-client";
import { applyExternalAccountSession } from "../../../../account/session";
import type {
  DesktopCloudSession,
  DesktopPluginStateRequest,
  DesktopPluginStateSetEntry,
} from "../../shared/protocol";

const CLOUD_PLUGIN_ID = "gloomberb-cloud";
const CLOUD_SESSION_KEYS = ["resume:session", "session"] as const;

interface PluginStateBackendStore {
  get?<T>(pluginId: string, key: string, schemaVersion?: number): { value: T } | null;
  setMany(entries: DesktopPluginStateSetEntry[]): void;
  delete(pluginId: string, key: string): void;
}

interface PersistedCloudSession {
  sessionToken?: string | null;
  user?: PersistedAuthUser | null;
}

interface HandleDesktopPluginStateOptions {
  onCloudSessionChange?: (session: DesktopCloudSession | null) => void;
}

function isCloudSessionKey(pluginId: string, key: string): boolean {
  return pluginId === CLOUD_PLUGIN_ID && (key === "session" || key === "resume:session");
}

function normalizePluginStateSetEntry(entry: unknown): DesktopPluginStateSetEntry | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  if (typeof record.pluginId !== "string" || typeof record.key !== "string") return null;
  return {
    pluginId: record.pluginId,
    key: record.key,
    value: record.value,
    schemaVersion: typeof record.schemaVersion === "number" ? record.schemaVersion : undefined,
  };
}

function normalizeCloudSession(value: unknown): DesktopCloudSession | null {
  if (!value || typeof value !== "object") return null;
  const session = value as PersistedCloudSession;
  const sessionToken = typeof session.sessionToken === "string" && session.sessionToken.length > 0
    ? session.sessionToken
    : null;
  if (!sessionToken) return null;
  const user = session.user && typeof session.user === "object" ? session.user : null;
  return { sessionToken, user };
}

function samePersistedUser(a: PersistedAuthUser | null, b: PersistedAuthUser | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id
    && (a.name ?? null) === (b.name ?? null)
    && (a.email ?? null) === (b.email ?? null)
    && (a.username ?? null) === (b.username ?? null)
    && (a.emailVerified ?? false) === (b.emailVerified ?? false)
    && (a.image ?? null) === (b.image ?? null)
    && (a.plan ?? null) === (b.plan ?? null)
    && (a.effectivePlan ?? null) === (b.effectivePlan ?? null)
    && (a.tier ?? null) === (b.tier ?? null)
    && (a.trialEndsAt ?? null) === (b.trialEndsAt ?? null);
}

function sameDesktopCloudSession(a: DesktopCloudSession | null, b: DesktopCloudSession | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.sessionToken === b.sessionToken && samePersistedUser(a.user, b.user);
}

function readStoredCloudSession(store: PluginStateBackendStore): DesktopCloudSession | null | undefined {
  if (typeof store.get !== "function") return undefined;
  for (const key of CLOUD_SESSION_KEYS) {
    const record = store.get<PersistedCloudSession>(CLOUD_PLUGIN_ID, key, 1);
    if (record) return normalizeCloudSession(record.value);
  }
  return null;
}

function syncBackendCloudAuthState(session: DesktopCloudSession | null): void {
  // Update both apiClient and the backend's chat session owner without touching
  // SQLite: updating apiClient alone triggers chatController's account-mismatch
  // guard, which deletes the session keys that were just persisted.
  applyExternalAccountSession(session?.sessionToken ?? null, session?.user ?? null);
}

export function handleDesktopPluginStateRequest(
  store: PluginStateBackendStore,
  request: DesktopPluginStateRequest,
  options: HandleDesktopPluginStateOptions = {},
): null {
  switch (request.method) {
    case "pluginState.setMany": {
      const entries = Array.isArray(request.payload.entries)
        ? request.payload.entries.flatMap((entry) => {
            const normalized = normalizePluginStateSetEntry(entry);
            return normalized ? [normalized] : [];
          })
        : [];
      const cloudEntries = entries.filter((entry) => isCloudSessionKey(entry.pluginId, entry.key));
      const previous = cloudEntries.length > 0 ? readStoredCloudSession(store) : undefined;
      store.setMany(entries);
      if (cloudEntries.length > 0) {
        const next = normalizeCloudSession(cloudEntries[cloudEntries.length - 1]!.value);
        syncBackendCloudAuthState(next);
        if (previous === undefined || !sameDesktopCloudSession(previous, next)) {
          options.onCloudSessionChange?.(next);
        }
      }
      return null;
    }
    case "pluginState.delete": {
      const { pluginId, key } = request.payload;
      if (isCloudSessionKey(pluginId, key)) {
        const previous = readStoredCloudSession(store);
        for (const sessionKey of CLOUD_SESSION_KEYS) {
          store.delete(CLOUD_PLUGIN_ID, sessionKey);
        }
        syncBackendCloudAuthState(null);
        if (previous === undefined || previous !== null) {
          options.onCloudSessionChange?.(null);
        }
        return null;
      }
      store.delete(pluginId, key);
      return null;
    }
    default: {
      const exhaustive: never = request;
      throw new Error(`Unknown plugin state method: ${String(exhaustive)}`);
    }
  }
}

function pluginStateIds(registry: PluginRegistry): string[] {
  const store = registry.persistence.pluginState as { pluginIds?: () => string[] };
  const storedIds = typeof store.pluginIds === "function" ? store.pluginIds() : [];
  return [...new Set([CLOUD_PLUGIN_ID, ...registry.allPlugins.keys(), ...storedIds])];
}

export function loadDesktopPluginState(registry: PluginRegistry): Record<string, Record<string, unknown>> {
  const state: Record<string, Record<string, unknown>> = {};
  for (const pluginId of pluginStateIds(registry)) {
    const keys = registry.persistence.pluginState.keys(pluginId);
    if (keys.length === 0) continue;
    state[pluginId] = {};
    for (const key of keys) {
      const record = registry.persistence.pluginState.get(pluginId, key);
      if (record) state[pluginId]![key] = record.value;
    }
  }
  return state;
}
