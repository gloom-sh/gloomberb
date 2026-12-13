import { ApiRequestError } from "../../../../api-client/errors";
import type { PluginPersistence } from "../../../../types/plugin";
import { debugLog } from "../../../../utils/debug-log";
import { logFailure } from "../../../../utils/log-failure";
import type { NoteFileEntry, NotesFiles } from "./files";
import { NotesSessionChangedError, splitNoteKey, type CloudNotesStore } from "./store";

const MIGRATED_AT_KEY = "notes:migratedAt";
const MIGRATION_OWNER_KEY = "notes:migrationOwner";
const notesLog = debugLog.createLogger("notes");

export interface NotesMigrationResult {
  uploaded: number;
  skipped: number;
  /** Keys the server refused; they stay on disk. */
  rejected: string[];
}

interface NotesMigrationOptions {
  /** Returns false once the initiating account/session is no longer active. */
  isCurrent?: () => boolean;
}

export function notesMigratedAt(persistence: PluginPersistence | null): string | null {
  return persistence?.getState<string>(MIGRATED_AT_KEY) ?? null;
}

/** The account id that started a pending local-notes import, if any. */
export function notesMigrationOwner(persistence: PluginPersistence | null): string | null {
  const raw = persistence?.getState<unknown>(MIGRATION_OWNER_KEY);
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

/** First signed-in launch: every `.md` on disk goes up unless the cloud already holds a newer copy. */
export async function migrateLocalNotes(
  files: NotesFiles,
  cloud: CloudNotesStore,
  persistence: PluginPersistence | null,
  options: NotesMigrationOptions = {},
): Promise<NotesMigrationResult | null> {
  const initiatingAccountId = cloud.activeAccountId();
  const isCurrent = () => {
    if (options.isCurrent && !options.isCurrent()) return false;
    if (notesMigratedAt(persistence)) return false;
    if (cloud.readOnly || initiatingAccountId === null || cloud.activeAccountId() !== initiatingAccountId) {
      return false;
    }
    const owner = notesMigrationOwner(persistence);
    return owner === null || owner === initiatingAccountId;
  };
  if (notesMigratedAt(persistence) || !isCurrent()) return null;
  if (!notesMigrationOwner(persistence) && initiatingAccountId) {
    persistence?.setState(MIGRATION_OWNER_KEY, initiatingAccountId);
  }

  const { entries: local, unreadable } = await files.listForMove();
  if (!isCurrent()) return null;

  const quickIndex = await files.loadQuickNotesIndex({ strict: true })
    .catch(logFailure("notes.migration", "Read the quick notes index for the move to Gloom Cloud failed", null));
  if (!isCurrent()) return null;

  const titles = new Map((quickIndex ?? []).map((entry) => [files.quickNoteKey(entry.id), entry.title]));
  let remoteEntries: NoteFileEntry[];
  try {
    remoteEntries = await cloud.list();
  } catch (error) {
    if (!isCurrent() || error instanceof NotesSessionChangedError) return null;
    throw error;
  }
  if (!isCurrent()) return null;
  const remote = new Map(remoteEntries.map((entry) => [entry.key, entry]));

  let uploaded = 0;
  let skipped = 0;
  const rejected: string[] = [];
  // A key the server refuses (400) will be refused next launch too, so it is logged once and does not block the stamp.
  const save = async (key: string, text: string, title: string | null): Promise<boolean> => {
    if (!isCurrent()) return false;
    try {
      await cloud.save(key, text, { title });
      if (!isCurrent()) return false;
      uploaded += 1;
      return true;
    } catch (error) {
      if (!isCurrent() || error instanceof NotesSessionChangedError) return false;
      if (error instanceof ApiRequestError && error.status === 400) {
        rejected.push(key);
        return true;
      }
      throw error;
    }
  };
  for (const entry of local) {
    if (!isCurrent()) return null;
    // Without the index a quick note's title is unknown, and a copy uploaded
    // untitled would keep that title once the index can be read again.
    if (!quickIndex && splitNoteKey(entry.key).kind === "quick") continue;
    const existing = remote.get(entry.key);
    const title = titles.get(entry.key) ?? null;
    // Empty files are placeholders the notes pane left behind; nothing to import.
    if (!entry.text.trim() && !title) {
      skipped += 1;
      continue;
    }
    if (existing && (existing.updatedAt >= entry.updatedAt || existing.text === entry.text)) {
      skipped += 1;
      continue;
    }
    if (existing) cloud.forgetRevision(entry.key);
    if (!(await save(entry.key, entry.text, title))) return null;
  }
  // Quick note tabs that exist in the index but have no body yet still get a title.
  for (const entry of quickIndex ?? []) {
    if (!isCurrent()) return null;
    const key = files.quickNoteKey(entry.id);
    if (local.some((note) => note.key === key) || remote.has(key)) continue;
    if (!(await save(key, "", entry.title))) return null;
  }
  if (!isCurrent()) return null;
  if (rejected.length > 0) {
    notesLog.warn(`${rejected.length} local note(s) were not accepted by Gloom Cloud and stay local`, { rejected });
  }
  if (unreadable > 0 || !quickIndex) {
    notesLog.warn("Some local notes could not be read; the move to Gloom Cloud tries again on the next launch");
    return { uploaded, skipped, rejected };
  }
  if (!isCurrent()) return null;
  persistence?.setState(MIGRATED_AT_KEY, new Date().toISOString());
  return { uploaded, skipped, rejected };
}
