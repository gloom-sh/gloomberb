import { MISSING_VALUE } from "../../../../utils/format";
/**
 * `gloom fn NOTE`: the quick notes the Notes pane opens, read where the pane reads them (Gloom Cloud
 * when signed in, the files on this device otherwise), with no page drawn and no market data waited on.
 */
import { apiClient } from "../../../../api-client";
import type { HeadlessPaneContext, HeadlessPaneDefinition, HeadlessPaneFreshness, HeadlessPaneRow } from "../../../../types/headless";
import type { PluginPersistence } from "../../../../types/plugin";
import { mapWithConcurrency } from "../../../../utils/concurrency";
import { errorMessage } from "../../../../utils/errors";
import { formatReaderTime } from "../../../../utils/utc-time";
import { NotesFiles } from "./files";
import { CLOUD_NOTES_CACHE_SCHEMA_VERSION, CloudNotesStore, cloudNotesCacheKey, isStoredNotesCacheFor, type NotesStore } from "./store";

export const NOTES_FRESHNESS: HeadlessPaneFreshness = { source: "Your notes", status: "not-a-feed", basis: "your notes", local: true };

const NOTES_PLUGIN_ID = "notes";
const CLOUD_PLUGIN_ID = "gloomberb-cloud";
const CLOUD_SESSION_KEYS = ["resume:session", "session"] as const;
/** Note bodies read from Gloom Cloud at once: one request each, for a note this device has no current copy of. */
const CLOUD_NOTE_READS = 4;

/** A note's first line with text, which the text report shows; exports keep the whole note. */
function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find(Boolean) ?? "";
}

/**
 * The notes plugin's saved state as the app left it, read only: the Cloud store's copy of the notes it
 * read, which answers a note that has not changed since without a request, and every note offline.
 */
function savedNotesState(context: Pick<HeadlessPaneContext, "readSavedState">): Pick<PluginPersistence, "getState" | "setState"> {
  return {
    // A copy: the store edits what it reads before saving it back, which must not reach the app's state.
    getState: <T,>(key: string, options?: { schemaVersion?: number }) => {
      const saved = context.readSavedState?.<T>(NOTES_PLUGIN_ID, key, options?.schemaVersion)?.value;
      return saved == null ? null : structuredClone(saved);
    },
    setState: () => {},
  };
}

interface PersistedCloudSessionRecord {
  sessionToken?: unknown;
  user?: { id?: unknown } | null;
}

/** Account id matching the active token when offline; null if the token does not match any saved session. */
function offlineSessionAccountId(
  context: Pick<HeadlessPaneContext, "readSavedState">,
  token: string | null,
): string | null {
  const confirmed = apiClient.getConfirmedDisplayUser() ?? apiClient.getCurrentUser();
  if (confirmed?.id) return confirmed.id;
  if (!token) return null;
  for (const key of CLOUD_SESSION_KEYS) {
    const saved = context.readSavedState?.<PersistedCloudSessionRecord>(CLOUD_PLUGIN_ID, key, 1)?.value;
    if (saved && saved.sessionToken === token && typeof saved.user?.id === "string" && saved.user.id) {
      return saved.user.id;
    }
  }
  return null;
}

/** The store the pane opens, and what the report says of it. */
async function personalStore(context: Pick<HeadlessPaneContext, "config" | "readSavedState">): Promise<{ store: NotesStore; offline?: { savedAt: number; reason: string } }> {
  const token = apiClient.getSessionToken();
  if (!token) return { store: new NotesFiles(context.config.dataDir) };
  const saved = savedNotesState(context);
  let user: Awaited<ReturnType<typeof apiClient.ensureVerifiedSession>>;
  try {
    user = await apiClient.ensureVerifiedSession();
  } catch (error) {
    const accountId = offlineSessionAccountId(context, token);
    const copy = accountId
      ? context.readSavedState?.(NOTES_PLUGIN_ID, cloudNotesCacheKey({ kind: "user" }, accountId), CLOUD_NOTES_CACHE_SCHEMA_VERSION)
      : null;
    if (!accountId || !copy || !isStoredNotesCacheFor(copy.value, accountId)) {
      throw new Error(`Gloom Cloud could not be reached (${errorMessage(error)}), and this device has no copy of your notes.`);
    }
    return {
      store: new CloudNotesStore({ kind: "user" }, saved, apiClient, { accountId }),
      offline: { savedAt: copy.savedAt, reason: errorMessage(error) },
    };
  }
  return user
    ? { store: new CloudNotesStore({ kind: "user" }, saved, apiClient, { accountId: user.id }) }
    : { store: new NotesFiles(context.config.dataDir) };
}

export const notesHeadless = {
  shape: "rows",
  description: "Your quick notes: each note's title, when it last changed and its text.",
  // A user's notes reach Ask Gloom only when they paste them.
  askGloom: false,
  argument: { kind: "none" },
  options: [],
  columns: [
    { key: "title", header: "Note" },
    { key: "updated", header: "Updated", textFormat: (value) => (typeof value === "string" ? formatReaderTime(value) : MISSING_VALUE) },
    { key: "text", header: "Text", textHeader: "First line", shrink: true, textFormat: (value) => firstLine(typeof value === "string" ? value : "") },
  ],
  discovery: { screenshotReadiness: "ready" },
  async shotState(_args, load) {
    if (apiClient.getSessionToken()) return {};
    const { rows } = await load();
    return { settings: { localNotesSnapshot: rows.flatMap(({ id, title, updated, text }) =>
      typeof id === "string" && typeof title === "string" && typeof text === "string"
        ? [{ id, title, updatedAt: typeof updated === "string" ? Date.parse(updated) : undefined, text }] : []) } };
  },
  async load(_args, context) {
    const { store, offline } = await personalStore(context);
    const index = [...await store.loadQuickNotesIndex()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const rows: HeadlessPaneRow[] = await mapWithConcurrency(index, CLOUD_NOTE_READS, async (entry) => ({
      id: entry.id,
      title: entry.title,
      updated: entry.updatedAt ? new Date(entry.updatedAt).toISOString() : null,
      text: (await store.load(store.quickNoteKey(entry.id))).trim(),
    }));
    const savedAt = offline && new Date(offline.savedAt).toISOString();
    return {
      rows,
      empty: "No quick notes yet. Open NOTE in the app to write one.",
      freshness: savedAt ? { ...NOTES_FRESHNESS, asOf: savedAt } : NOTES_FRESHNESS,
      ...(offline ? {
        warnings: [`Gloom Cloud could not be reached (${offline.reason}): these are your notes as this device saved them at ${formatReaderTime(savedAt!)}.`],
      } : {}),
    };
  },
} satisfies HeadlessPaneDefinition<"rows">;
