import { notesPluginMeta } from "../../builtin-plugin-meta";
import { apiClient } from "../../../../api-client";
import type { GloomPlugin } from "../../../../types/plugin";
import { teamStore } from "../../../../team/store";
import { notesCliCommand } from "./cli";
import { NOTES_FRESHNESS, notesHeadless } from "./headless";
import { exportNotesToDirectory, exportNotice, exportSourceLabel } from "./export";
import { NotesFiles } from "./files";
import { migrateLocalNotes, notesMigratedAt, notesMigrationOwner } from "./migration";
import { createQuickNotesPane } from "./quick-notes-pane";
import { NotesStoreRegistry } from "./store";
import { createNotesTab } from "./ticker-notes-tab";
import { errorMessage } from "../../../../utils/errors";

let disposeNotes: (() => void) | null = null;

export const notesPlugin: GloomPlugin = {
  ...notesPluginMeta,
  cliCommands: [notesCliCommand],

  setup(ctx) {
    disposeNotes?.();
    disposeNotes = null;
    const dataDir = ctx.getConfig().dataDir;
    const notesFiles = new NotesFiles(dataDir);
    const registry = new NotesStoreRegistry({
      persistence: ctx.persistence,
      files: notesFiles,
      isSignedIn: () => apiClient.isVerified(),
    });
    const NotesTab = createNotesTab(registry);
    const QuickNotesPane = createQuickNotesPane(registry);
    let activeMigration: { sessionIdentity: object; accountId: string; generation: number } | null = null;
    let migrationGeneration = 0;

    const currentVerifiedSession = (): { sessionIdentity: object; accountId: string } | null => {
      const sessionIdentity = apiClient.getVerifiedSessionIdentity();
      const accountId = apiClient.getConfirmedDisplayUser()?.id ?? null;
      return sessionIdentity && accountId ? { sessionIdentity, accountId } : null;
    };

    const cancelSupersededMigration = (next: { sessionIdentity: object; accountId: string } | null) => {
      if (!activeMigration) return;
      if (
        next
        && next.sessionIdentity === activeMigration.sessionIdentity
        && next.accountId === activeMigration.accountId
      ) {
        return;
      }
      migrationGeneration += 1;
      activeMigration = null;
    };

    // First signed-in launch: the .md files on disk go up, then stay on disk
    // as the export format. Older cloud copies never overwrite newer files.
    const migrate = async () => {
      if (ctx.runtime === "command" || notesMigratedAt(ctx.persistence)) return;
      const session = currentVerifiedSession();
      if (!session) return;
      const migrationOwner = notesMigrationOwner(ctx.persistence);
      if (migrationOwner && migrationOwner !== session.accountId) return;
      if (
        activeMigration
        && activeMigration.sessionIdentity === session.sessionIdentity
        && activeMigration.accountId === session.accountId
      ) {
        return;
      }
      const cloud = registry.cloud({ kind: "user" });
      if (!cloud) return;
      const run = { ...session, generation: ++migrationGeneration };
      activeMigration = run;
      const isCurrent = () => {
        const current = currentVerifiedSession();
        return activeMigration === run
          && current !== null
          && current.sessionIdentity === run.sessionIdentity
          && current.accountId === run.accountId;
      };
      try {
        const result = await migrateLocalNotes(notesFiles, cloud, ctx.persistence, { isCurrent });
        if (result && result.uploaded > 0 && isCurrent()) {
          ctx.notify({
            body: `${result.uploaded} local ${result.uploaded === 1 ? "note" : "notes"} imported to Gloom Cloud. The files stay on disk.`,
            type: "success",
          });
        }
      } catch (error) {
        if (isCurrent()) {
          ctx.log.error("Local note import failed", { error: errorMessage(error) });
        }
      } finally {
        if (activeMigration === run) activeMigration = null;
      }
    };
    void migrate();
    const disposers = [
      apiClient.subscribeCurrentUser(() => {
        cancelSupersededMigration(currentVerifiedSession());
        registry.invalidateAll();
        void migrate();
      }),
      // A teammate's edit invalidates the cached copy so the next open is fresh.
      apiClient.subscribeCloudEvent("note.updated", () => registry.invalidateAll()),
      apiClient.subscribeCloudEvent("note.deleted", () => registry.invalidateAll()),
    ];

    ctx.on("ticker:removed", ({ symbol }) => {
      registry.personal().delete(symbol).catch((error) => {
        ctx.log.error("Failed to delete ticker note", { symbol, error: errorMessage(error) });
        ctx.notify({ body: "Failed to delete note.", type: "error" });
      });
    });

    ctx.registerTickerResearchTab({
      id: "notes",
      // Not "Notes" under Notes (FORMER_VIEW_NAMES).
      name: "Notebook",
      order: 50,
      component: NotesTab,
    });

    ctx.registerPane({
      id: "quick-notes",
      reportFreshness: NOTES_FRESHNESS,
      name: "Notes",
      personalData: "messages",
      icon: "N",
      component: QuickNotesPane,
      defaultPosition: "right",
      defaultMode: "floating",
      defaultFloatingSize: { width: 60, height: 20 },
    });

    ctx.registerPaneTemplate({
      id: "new-quick-notes-pane",
      paneId: "quick-notes",
      label: "Notes",
      description: "Open a general-purpose notes scratchpad",
      keywords: ["notes", "quick", "scratchpad", "memo"],
      shortcut: { prefix: "NOTE" },
      headless: notesHeadless,
      createInstance: () => ({ placement: "floating" }),
    });

    ctx.registerCommand({
      id: "notes-export",
      label: "Export Notes",
      description: "Write every note, yours and your teams', as Markdown files",
      keywords: ["notes", "export", "markdown", "backup"],
      category: "data",
      execute: async () => {
        const stamp = new Date().toISOString().slice(0, 10);
        const dir = `${dataDir}/notes-export-${stamp}`;
        const teams = teamStore.getSnapshot().teams;
        const sources = [
          { label: exportSourceLabel(registry.personal()), store: registry.personal() },
          ...teams.map((team) => ({ label: exportSourceLabel(registry.forOwner({ kind: "team", teamId: team.id }), team.name), store: registry.forOwner({ kind: "team", teamId: team.id }) })),
        ];
        try {
          // What was skipped is said with the count, as `notes export` warns.
          ctx.notify(exportNotice(await exportNotesToDirectory(dir, sources)));
        } catch (error) {
          ctx.notify({ body: error instanceof Error ? error.message : "Could not export notes.", type: "error" });
        }
      },
    });

    disposeNotes = () => {
      migrationGeneration += 1;
      activeMigration = null;
      for (const dispose of disposers) dispose();
    };
  },

  dispose() {
    disposeNotes?.();
    disposeNotes = null;
  },
};
