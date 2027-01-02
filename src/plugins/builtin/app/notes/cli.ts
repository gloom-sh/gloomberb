import type { ConfigContext } from "../../../../cli/types";
import { apiClient } from "../../../../api-client";
import { withCliServices, withConfigData, withMarketData } from "../../../../cli/scoped-context";
import type { CliServicesContext } from "../../../../cli/types";
import { CLI_COMMAND_GROUPS } from "../../../../cli/help";
import { dryRunNote } from "../../../../cli/helpers";
import { requireArg, takeOption } from "../../../../cli/commands/command-utils";
import { EXCHANGE_OPTION, listingReadNotes, requireListingArg, loadSavedListing, savedListingCandidates } from "../../../../cli/listing-arg";
import { isNotATickerMessage } from "../../../../cli/not-a-ticker";
import { requireQuotedListing } from "../../../../cli/quote-answer";
import { createPluginPersistence } from "../../../plugin-persistence";
import type { BuiltinCliCommandDef } from "../../../../cli/command-options";
import { cliStyles } from "../../../../utils/cli-output";
import { errorMessage } from "../../../../utils/errors";
import { logFailure } from "../../../../utils/log-failure";
import { readChatSessionState } from "../../cloud/chat/controller/persistence";
import { describeExportSkip, exportNotesToDirectory, type NotesExportSource } from "./export";
import { NotesFiles } from "./files";
import { CloudNotesStore } from "./store";

export const notesCliCommand: BuiltinCliCommandDef = {
  name: "notes",
  description: "Read, write, or export ticker notes",
  // A note's text is saved as typed, and an export's folder is a path; the symbol is read as any other.
  keepsArgAsTyped: ([action], index) => (action === "set" && index >= 2) || (action === "export" && index >= 1),
  help: {
    group: CLI_COMMAND_GROUPS.portfolios,
    usage: ["notes show <symbol>", "notes set <symbol> <text...>", "notes delete <symbol>", "notes quick list", "notes export [dir]"],
    options: [EXCHANGE_OPTION],
    examples: ["notes show AAPL", "notes set AAPL \"Services margin above 70%\"", "notes show SAN:EPA", "notes export ~/notes"],
  },
  execute: async (rawArgs, ctx) => {
    const args = [...rawArgs];
    const exchange = takeOption(args, "--exchange");
    // A note belongs to one listing: SAN:EPA, or SAN with --exchange EPA.
    // What a typed listing was read as (7203:TSE as 7203:JPX, Apple as AAPL) is said beside the note.
    let read: { warnings?: string[] } = {};
    const said = (warnings: string[]) => {
      if (warnings.length > 0) read = { warnings };
    };
    /** The file a note of the symbol typed is kept in, the same for show, set and delete. */
    const noteSymbol = async (usage: string, notes: NotesFiles, store: ConfigContext["store"], options: { refuse?: boolean; lookUp?: boolean } = {}) => {
      const raw = requireArg(args[1], usage, ctx);
      // An exact stored key owns its note even if its canonical spelling has a note too.
      const [candidate] = savedListingCandidates(raw, exchange);
      const savedKey = candidate?.exchange
        ? (await loadSavedListing(store, candidate, () => true))?.metadata.ticker : undefined;
      if (savedKey && savedKey === candidate?.input) return savedKey;
      const typed = await requireListingArg(raw, exchange, ctx);
      const asTyped = () => {
        said(listingReadNotes(typed));
        return typed.key;
      };
      // The holding can be saved as SAN while SAN:EPA owns a separate note.
      // Its key stays the same before the first write and after a deletion.
      if (savedKey && typed.exchange) return asTyped();
      if ((await notes.load(typed.key)).trim()) return asTyped();
      // A suffix such as SAN.PA also names Paris, even though the literal has no colon.
      if (savedKey && candidate) return savedKey === candidate.symbol ? candidate.key : savedKey;
      if (options.lookUp === false) return asTyped();
      try {
        const quoted = await withMarketData(ctx, (market) => requireQuotedListing(raw, exchange, market, ctx, `notes ${args[0] ?? "show"}`));
        said(quoted.notes);
        return typed.exchange ? quoted.listing.key : quoted.listing.symbol;
      } catch (error) {
        if (!isNotATickerMessage(errorMessage(error))) logFailure("notes.cli", "Read a note's symbol as quote does failed")(error);
        else if (options.refuse) throw error;
        return asTyped();
      }
    };
    await withConfigData(ctx, async (config) => {
      const notes = new NotesFiles(config.dataDir);
      const action = args[0] ?? "list";
      if (action === "export") {
        // Local files plus, when a saved session exists, the cloud copies
        // (personal and every team), one folder each.
        const dir = args[1] ?? `${config.dataDir}/notes-export-${new Date().toISOString().slice(0, 10)}`;
        const sources: NotesExportSource[] = [{ label: "local", store: notes }];
        // A Cloud source left out or unreadable is a warning, as `quote` reports
        // a symbol it found nothing for: the local files are always written.
        const warnings: string[] = [];
        const leftOut = (what: string, failure: string) => (error: unknown) => {
          logFailure("notes.cli", failure)(error);
          warnings.push(`${what} (${errorMessage(error)}).`);
          return null;
        };
        const addCloudSources = async (services: CliServicesContext) => {
          const cloudPersistence = createPluginPersistence(services.persistence.pluginState, services.persistence.resources, "plugin:gloomberb-cloud", "gloomberb-cloud");
          const session = readChatSessionState(cloudPersistence, null);
          if (!session?.sessionToken) return;
          apiClient.setSessionToken(session.sessionToken);
          const user = await apiClient.ensureVerifiedSession()
            .catch(leftOut("Skipped Gloom Cloud notes: the saved session could not be checked", "Verify the saved session for the notes export failed"));
          if (!user) return;
          const notesPersistence = createPluginPersistence(services.persistence.pluginState, services.persistence.resources, "plugin:notes", "notes");
          sources.push({ label: "mine", store: new CloudNotesStore({ kind: "user" }, notesPersistence, apiClient, { accountId: user.id }) });
          const teams = await apiClient.listTeams()
            .catch(leftOut("Skipped team notes: the team list could not be read", "List teams for the notes export failed")) ?? [];
          for (const team of teams) {
            sources.push({ label: team.name, store: new CloudNotesStore({ kind: "team", teamId: team.id }, notesPersistence, apiClient, { accountId: user.id }) });
          }
        };
        // The Cloud stores read and cache through these services, so the
        // export runs before they close.
        const result = await withCliServices(ctx, async (services) => {
          await addCloudSources(services);
          return ctx.cliOptions.dryRun ? null : await exportNotesToDirectory(dir, sources);
        });
        if (!result) {
          ctx.printResult({ data: { dryRun: true, dir, sources: sources.map((source) => source.label) }, ...(warnings.length > 0 ? { warnings } : {}) }, {
            text: (data) => `Would export ${data.sources.join(", ")} notes to ${data.dir}.${dryRunNote(true)}`,
          });
          return;
        }
        warnings.push(...(result.warnings ?? []), ...result.skipped.map(describeExportSkip));
        ctx.printResult({
          data: {
            dir: result.dir,
            files: result.files,
            sources: result.exported,
            ...(result.skipped.length > 0 ? { skipped: result.skipped } : {}),
          },
          ...(warnings.length > 0 ? { warnings } : {}),
        }, {
          text: (data) => `Exported ${data.files} notes from ${data.sources.join(", ")} to ${data.dir}.`,
        });
        return;
      }
      if (action === "quick") {
        const subaction = args[1] ?? "list";
        if (subaction !== "list") ctx.fail("Usage: gloom notes quick list");
        const entries = await notes.loadQuickNotesIndex();
        ctx.printResult({ data: entries }, { empty: "No quick notes." });
        return;
      }
      if (action === "show") {
        const symbol = await noteSymbol("Usage: gloom notes show <symbol>", notes, config.store);
        ctx.printResult({ data: { symbol, text: await notes.load(symbol) }, ...read }, {
          text: (data) => data.text?.trim() ? data.text.trimEnd() : cliStyles.muted(`No note for ${symbol}.`),
        });
        return;
      }
      if (action === "set") {
        // A dry run looks nothing up: it says the note it would write under the symbol as typed.
        const symbol = await noteSymbol("Usage: gloom notes set <symbol> <text...>", notes, config.store, { refuse: true, lookUp: !ctx.cliOptions.dryRun });
        const text = args.slice(2).join(" ");
        if (!ctx.cliOptions.dryRun) await notes.save(symbol, text);
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, symbol, bytes: text.length }, ...read }, {
          text: (data) => `Saved the note for ${symbol}.${dryRunNote(data.dryRun)}`,
        });
        return;
      }
      if (action === "delete" || action === "rm") {
        const symbol = await noteSymbol("Usage: gloom notes delete <symbol>", notes, config.store);
        const existed = await notes.load(symbol).then((text) => !!text?.trim(), () => {
          // Intentional ignore: an unreadable note is still deleted, so the message says it existed.
          return true;
        });
        if (!ctx.cliOptions.dryRun) await notes.delete(symbol);
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, symbol }, ...read }, {
          text: (data) => existed
            ? `Deleted the note for ${symbol}.${dryRunNote(data.dryRun)}`
            : cliStyles.muted(`No note for ${symbol}.`),
        });
        return;
      }
      ctx.fail("Usage: gloom notes show|set|delete|quick|export");
    });
  },
};
