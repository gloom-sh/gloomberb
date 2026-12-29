import { useSyncExternalStore } from "react";
import type { AppPluginStateStorePort } from "../core/app-service-ports";
import { fnv1aHex } from "../utils/hash";
import { createListenerSet } from "../utils/listeners";
import { logFailure } from "../utils/log-failure";

/**
 * Which data warnings the user has already read, in the ⚠'s dialog or its tooltip, so the footer's ⚠ stops
 * asking for attention (warning yellow).
 */

/** The most warnings remembered; the one read longest ago is forgotten first. */
const SEEN_PANE_NOTICE_LIMIT = 500;

const STATE_OWNER = "core.pane-notices";
const STATE_KEY = "seen";
const NOTICE_ID = /^[0-9a-f]{16}$/;

interface SeenNoticeStore {
  get(): readonly unknown[];
  set(ids: readonly string[]): void;
}

// Oldest first, so the newest are the ones kept when the list is cut.
let seen: string[] = [];
let store: SeenNoticeStore | null = null;
const listeners = createListenerSet();

/** Two hashes of a text, 16 hex digits, so the stored set stays small and holds no text. */
function textId(text: string): string {
  return `${fnv1aHex(text)}${fnv1aHex(`${text.length}:${text}`)}`;
}

const CALENDAR_WORDS = /\b(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|today|yesterday)\b|(?:周|星期)[一二三四五六日天]/g;

/**
 * What a warning says whatever the hour. Its counts, amounts, times and dates read as one mark and its words
 * lose what follows a count (`1 quote is stale`, `3 quotes are stale`), so a refresh that moves a number inside
 * a warning already read leaves it read. A listing's code (`0700:HKEX`) and a name (`13F`, `10Y`) stay.
 */
export function noticeSubject(notice: string): string {
  return notice.trim()
    .replace(/\b\w*\d\w*(?=[:.][A-Z]{2})/g, (code) => code.replace(/\d/g, (digit) => "abcdefghij"[Number(digit)]!))
    .replace(/\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?|[$€£¥]\d[\d.,]*[KMBT]?|[-+~≈]?\d[\d.,:/%]*(?:[a-z]{1,3})?(?![A-Za-z\d])/g, "#")
    .toLowerCase()
    .replace(CALENDAR_WORDS, "#")
    .replace(/\b(?:are|were)\b/g, "is").replace(/\bhave\b/g, "has").replace(/\b(?:they|them)\b/g, "it")
    .replace(/([a-z]{2,})s\b/g, "$1")
    .replace(/#(?:[\s,.:/年月日时分-]*#)+/g, "#")
    .replace(/\s+/g, " ");
}

const noticeId = (notice: string) => textId(noticeSubject(notice));

function settle(ids: readonly unknown[]): string[] {
  const unique = new Map<string, true>();
  for (const id of ids) {
    if (typeof id !== "string" || !NOTICE_ID.test(id)) continue;
    unique.delete(id);
    unique.set(id, true);
  }
  return [...unique.keys()].slice(-SEEN_PANE_NOTICE_LIMIT);
}

/** Stores the new order, and tells readers only when the set of warnings they see as read changed. */
function commit(next: string[], persist = true): void {
  const before = new Set(seen);
  const changed = next.length !== before.size || next.some((id) => !before.has(id));
  seen = next;
  if (persist) {
    try {
      store?.set(seen);
    } catch (error) {
      logFailure("pane-notice-seen", "Saving seen data warnings failed")(error);
    }
  }
  if (changed) listeners.notify();
}

/** Loads the set from a store. Warnings read before it was attached are kept. */
function configure(nextStore: SeenNoticeStore | null): void {
  store = nextStore;
  let saved: readonly unknown[] = [];
  let loaded = false;
  try {
    saved = nextStore?.get() ?? [];
    loaded = true;
  } catch (error) {
    logFailure("pane-notice-seen", "Loading seen data warnings failed")(error);
  }
  // What is stored is rewritten only to add warnings read before the store
  // was attached, never after a failed read, which would replace it with nothing.
  const savedIds = new Set(settle(saved));
  commit(settle([...saved, ...seen]), loaded && seen.some((id) => !savedIds.has(id)));
}

/**
 * Keeps the set in the app's local state store (SQLite in the terminal and the desktop app, browser
 * storage on the web), never in config.json or synced settings.
 */
export function attachSeenPaneNotices(pluginState: Pick<AppPluginStateStorePort, "get" | "set">): () => void {
  configure({
    get: () => {
      const value = pluginState.get<unknown>(STATE_OWNER, STATE_KEY)?.value;
      return Array.isArray(value) ? value : [];
    },
    set: (ids) => pluginState.set(STATE_OWNER, STATE_KEY, ids),
  });
  return () => configure(null);
}

/** Whether every one of these warnings has been read: false for none at all. */
export function arePaneNoticesSeen(notices: readonly string[]): boolean {
  if (notices.length === 0) return false;
  const known = new Set(seen);
  // A warning opened before ids left the numbers out was kept under its whole text.
  return notices.every((notice) => known.has(noticeId(notice)) || known.has(textId(notice.trim())));
}

/** Records these warnings as read. Reading again keeps them among the newest. */
export function markPaneNoticesSeen(notices: readonly string[]): void {
  if (notices.length === 0) return;
  const next = settle([...seen, ...notices.map(noticeId)]);
  if (next.length === seen.length && next.every((id, index) => id === seen[index])) return;
  commit(next);
}

/** Whether the user has read every one of these warnings; follows the set as it changes. */
export function usePaneNoticesSeen(notices: readonly string[]): boolean {
  return useSyncExternalStore(listeners.subscribe, () => arePaneNoticesSeen(notices), () => false);
}

export function resetSeenPaneNoticesForTest(): void {
  seen = [];
  store = null;
  listeners.clear();
}
