import { apiClient } from "../api-client";
import { createListenerSet } from "../utils/listeners";
import { logFailure } from "../utils/log-failure";
import type { AppPluginStateStorePort } from "../core/app-service-ports";
import type { AppNotificationRequest } from "../types/plugin";

const NOTIFICATION_LOG_LIMIT = 300;

/**
 * The notices worth finding again after their toast is gone: a price alert or a catalyst that fired, a
 * high-impact economic print, a team card, and new matches of a live scan with its alerts on.
 */
export type MissedNoticeKind = "price" | "catalyst" | "econ" | "team" | "scan";

const KIND_PREFIXES: ReadonlyArray<readonly [MissedNoticeKind, string]> = [
  ["price", "price:"],
  ["catalyst", "catalyst:"],
  ["econ", "econ:"],
  ["team", "team:"],
  ["scan", "scan:"],
];

export interface NotificationLogEntry {
  id: string;
  /** `price:<alertId>`, `catalyst:<eventId>`, `econ:<eventId>`, `team:<cardId>` or `scan:<paneId>`. A later notice with the same ref updates this row. */
  refId: string;
  title?: string;
  body: string;
  at: number;
  read: boolean;
}

interface NotificationLogStore {
  get(scope: string): readonly unknown[];
  set(scope: string, entries: readonly NotificationLogEntry[]): void;
}

export interface NotificationLogAuth {
  subscribeCurrentUser(listener: () => void): () => void;
  getCurrentUser(): { id: string } | null;
  getConfirmedDisplayUser?: () => { id: string } | null;
  isChangingSession?: () => boolean;
  isDisplayScopePending?: () => boolean;
}

/** What a ref points at, and the id inside it; null for anything the log does not keep. */
export function parseNoticeRef(refId: string | undefined): { kind: MissedNoticeKind; id: string } | null {
  if (!refId) return null;
  for (const [kind, prefix] of KIND_PREFIXES) {
    if (refId.startsWith(prefix) && refId.length > prefix.length) return { kind, id: refId.slice(prefix.length) };
  }
  return null;
}

let entries: NotificationLogEntry[] = [];
let store: NotificationLogStore | null = null;
let activeScope: string | null = null;
const listeners = createListenerSet();

// The log keeps one notice per ref. Retire its visible surfaces when it is
// replaced, evicted or no longer belongs to the confirmed display account.
const deliveries = new Map<string, () => void>();

function retireDelivery(id: string): void {
  const dismiss = deliveries.get(id);
  if (!dismiss) return;
  deliveries.delete(id);
  try {
    dismiss();
  } catch (error) {
    logFailure("notifications.notification-log", "Dismissing notification failed")(error);
  }
}

export function trackNotificationDelivery(entry: NotificationLogEntry, dismiss: () => void): () => void {
  if (!entries.includes(entry)) {
    dismiss();
    return () => {};
  }
  deliveries.set(entry.id, dismiss);
  return () => {
    if (deliveries.get(entry.id) === dismiss) deliveries.delete(entry.id);
  };
}

function normalizeEntry(value: unknown): NotificationLogEntry | null {
  if (!value || typeof value !== "object") return null;
  const entry = value as Partial<NotificationLogEntry>;
  if (typeof entry.id !== "string" || typeof entry.body !== "string" || typeof entry.at !== "number") return null;
  if (typeof entry.refId !== "string" || !parseNoticeRef(entry.refId)) return null;
  return {
    id: entry.id,
    refId: entry.refId,
    ...(typeof entry.title === "string" && entry.title ? { title: entry.title } : {}),
    body: entry.body,
    at: entry.at,
    read: entry.read === true,
  };
}

/** One row per ref, oldest first, the newest {@link NOTIFICATION_LOG_LIMIT} kept. */
function settle(next: readonly NotificationLogEntry[]): NotificationLogEntry[] {
  const byRef = new Map<string, NotificationLogEntry>();
  for (const entry of next) {
    byRef.delete(entry.refId);
    byRef.set(entry.refId, entry);
  }
  return [...byRef.values()].sort((left, right) => left.at - right.at).slice(-NOTIFICATION_LOG_LIMIT);
}

function commit(next: NotificationLogEntry[], options: { persist?: boolean } = {}): void {
  entries = next;
  if (deliveries.size) {
    const retained = new Set(next.map(entry => entry.id));
    for (const id of deliveries.keys()) {
      if (!retained.has(id)) retireDelivery(id);
    }
  }
  if (options.persist !== false && store && activeScope) {
    try {
      store.set(activeScope, entries);
    } catch (error) {
      logFailure("notifications.notification-log", "Saving notification history failed")(error);
    }
  }
  listeners.notify();
}

function loadScopeEntries(nextStore: NotificationLogStore | null, scope: string | null): NotificationLogEntry[] {
  if (!nextStore || !scope) return [];
  let saved: readonly unknown[] = [];
  try {
    saved = nextStore.get(scope);
  } catch (error) {
    logFailure("notifications.notification-log", "Loading notification history failed")(error);
    saved = [];
  }
  return saved.map(normalizeEntry).filter((entry): entry is NotificationLogEntry => !!entry);
}

const LOG_STATE_OWNER = "core.notifications";
const LOG_STATE_PREFIX = "missed:";
const NOTIFICATION_LOG_SCHEMA_VERSION = 2;

function notificationLogStateKey(scope: string): string {
  return scope === "signed-out"
    ? `${LOG_STATE_PREFIX}signed-out`
    : `${LOG_STATE_PREFIX}${encodeURIComponent(scope)}`;
}

interface StoredNotificationLog {
  scope: string;
  entries: NotificationLogEntry[];
}

function resolveNotificationLogScope(auth: Pick<NotificationLogAuth, "getCurrentUser" | "getConfirmedDisplayUser" | "isChangingSession" | "isDisplayScopePending">): string | null {
  if (auth.isChangingSession?.() || auth.isDisplayScopePending?.()) return null;
  const confirmed = auth.getConfirmedDisplayUser ? auth.getConfirmedDisplayUser() : auth.getCurrentUser();
  if (confirmed?.id) return `account:${confirmed.id}`;
  if (auth.getCurrentUser()?.id) return null;
  return "signed-out";
}

/** Switches the active account scope, replacing in-memory notices with that scope's saved notices. */
function setNotificationLogScope(nextScope: string | null): void {
  if (nextScope === activeScope) return;
  activeScope = nextScope;
  const loaded = loadScopeEntries(store, nextScope);
  commit(settle(loaded), { persist: false });
}

/**
 * Keeps the log in the app's local state store (SQLite in the terminal and the desktop app, browser
 * storage on the web), scoped per account and never in config.json or synced settings.
 */
export function attachNotificationLog(
  pluginState: Pick<AppPluginStateStorePort, "get" | "set">,
  auth: NotificationLogAuth = apiClient,
): () => void {
  const nextStore: NotificationLogStore = {
    get: (scope) => {
      const value = pluginState.get<unknown>(LOG_STATE_OWNER, notificationLogStateKey(scope), NOTIFICATION_LOG_SCHEMA_VERSION)?.value;
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const record = value as Partial<StoredNotificationLog>;
      return record.scope === scope && Array.isArray(record.entries) ? record.entries : [];
    },
    set: (scope, next) => pluginState.set(
      LOG_STATE_OWNER,
      notificationLogStateKey(scope),
      { scope, entries: [...next] } satisfies StoredNotificationLog,
      NOTIFICATION_LOG_SCHEMA_VERSION,
    ),
  };
  store = nextStore;
  const initialScope = resolveNotificationLogScope(auth);
  const preAttachEntries = activeScope === null ? entries : [];
  activeScope = initialScope;
  const loaded = loadScopeEntries(nextStore, initialScope);
  commit(settle(initialScope ? [...loaded, ...preAttachEntries] : []), { persist: Boolean(initialScope && preAttachEntries.length > 0) });

  const unsubscribe = auth.subscribeCurrentUser(() => {
    setNotificationLogScope(resolveNotificationLogScope(auth));
  });
  return () => {
    unsubscribe();
    if (store === nextStore) {
      store = null;
      activeScope = null;
      commit([], { persist: false });
    }
  };
}

export const subscribeNotificationLog = listeners.subscribe;

export function getNotificationLog(): readonly NotificationLogEntry[] {
  return entries;
}

/** Records a notice whose `refId` names a price alert, a catalyst, an economic release, a team card or a live scan. */
export function appendNotificationLog(
  notification: Pick<AppNotificationRequest, "title" | "body" | "refId">,
  at = Date.now(),
): NotificationLogEntry | null {
  const refId = notification.refId;
  if (!refId || !parseNoticeRef(refId) || (store && !activeScope)) return null;
  const existing = entries.find((candidate) => candidate.refId === refId);
  if (existing) retireDelivery(existing.id);
  const title = notification.title?.trim();
  const entry: NotificationLogEntry = {
    id: existing?.id ?? `notice-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    refId,
    ...(title ? { title } : {}),
    body: notification.body,
    at,
    read: false,
  };
  commit(settle([...entries, entry]));
  return entry;
}

export function markNotificationLogRead(ids?: Iterable<string>): void {
  const selected = ids ? new Set(ids) : null;
  let changed = false;
  const next = entries.map((entry) => {
    if (entry.read || (selected && !selected.has(entry.id))) return entry;
    changed = true;
    return { ...entry, read: true };
  });
  if (changed) commit(next);
}

export function markNotificationLogReadByRef(refIds: Iterable<string>): void {
  const wanted = new Set(refIds);
  if (wanted.size === 0) return;
  markNotificationLogRead(entries.filter((entry) => wanted.has(entry.refId)).map((entry) => entry.id));
}
