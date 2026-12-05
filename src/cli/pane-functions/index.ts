import { logFailure } from "../../utils/log-failure";
import { extname, isAbsolute, relative, resolve } from "path";
import type { CliCommandContext, GloomPlugin, HeadlessArgumentExpansion } from "../../types/plugin";
import type { ConfigContext, MarketContext } from "../types";
import { withConfigData, withMarketData } from "../context";
import { buildForFile, cliPlainEnabled, cliStyles, renderCliText, renderForFile, renderStats, type CliStatEntry } from "../../utils/cli-output";
import { correctCatalogQuery, filterPaneCatalogEntries, findFunctionCode, nearFunctionCodes, renderFunctionHelp, renderPaneCatalogReport, renderUninstalledFunctions, selectPaneCatalogMatches, suggestPaneFunctions, type PaneFunctionCatalog, buildPaneCatalogEntries, exampleListName, type PaneCatalogEntry } from "./catalog";
import { createPaneCatalog } from "./discovery";
import { getHeadlessPaneDefinition } from "./capabilities";
import { catalogFredSeriesIds, findCatalogSeries, findSeriesFacts, type SeriesMatch } from "../series-search";
import {
  normalizeLookupToken,
  parsePaneCatalogArgs,
  parsePaneFunctionArgs,
  type ParsedPaneFunctionArgs,
} from "./options";
import {
  applyListingArgument, findPaneFunction, parsePaneFunctionArgsFor, resolvePaneFunction, typedFunctionCode, UnknownPaneFunctionError,
  withRenamedTickers, type PluginCodeStopFinder, type ResolvedPaneFunction,
} from "./resolver";
import { idleCliPlugins, installedPluginCount } from "../registry";
import { pluginSupportsTarget } from "../../plugins/plugin-export";
import type { RegistryPlugin } from "../../plugins/marketplace/model";
import type { PluginCodeSources, UninstalledFunction } from "./plugin-code";
import type { AppResourceStorePort } from "../../core/app-service-ports";
import { buildFunctionReport, resolvePaneFunctionReportSource } from "./report";
import { expandResolvedArgument } from "./headless";
import { defaultScreenshotPath, shotSizeWarnings } from "./screenshot-payload";
import { renderDesktopShot } from "./screenshot-render";
import { shotLeftReadsBehind } from "../desktop-pane-shot";
import { shotCutColumnsWarning, shotStatusIssues } from "./screenshot-assessment";
import { PANE_SWEEP_EVIDENCE_PATH } from "./screenshot-types";
import { readCatalogSnapshot, snapshotEntries } from "./catalog-snapshot";
import { loadBuiltinPlugin } from "../../plugins/catalog-lazy";
import { incompleteReportGateMessage } from "./access-gate";
import { withPersistedCloudSession } from "./cloud-session";
import {
  failUnchosenListing, isMovedSymbolFailure, ListingArgError, listingFateLoader, listingReadNotes, loadForListing, loadListingQuoteAnswer, quotedListingChoiceNotes, refuseMovedListing,
} from "../listing-arg";
import { notATickerStop } from "../company-name-hint";
import { CLI_ERROR_CODE, failUnreachable, failWithError, isCliFailure, isSourceUnavailableAnswer, unreachableError } from "../errors";
import { dataServiceUnreachable, forgetDataServiceReach } from "../../api-client/request";
import { DATA_SERVICE_UNREACHABLE_MESSAGE, isNetworkFailure } from "../../utils/network-failure";
import { isTickerLinkPeer } from "../../layout/ticker-navigation";
import { appCommandPointer, knownGapMessage, commandPointer, commandPointerLeads, topicPointer } from "../known-gaps";
import { selectReportTables, splitCsvFooter, withRefusedRows, type CliReportTables } from "../report-tables";
import { portableCsv } from "../csv-export";
import { cliOutputWritten, exitLeavingReadsBehind, printCliResult, serializeCliResult, type CliErrorObject } from "../result";
import { checkOutputPath, resolveOutputPath, writeOutputFile } from "../output-file";
import type { CatalogCommandHit } from "../unknown-command";
import { CLI_EXIT_CODES } from "../exit-codes";
import { shotOptionRefusal } from "./shot-options";
import { listingChangeLine, searchRecordedListingEnd } from "../../tickers/listing-fate";
import {
  GLOSSARY,
  glossaryRecord,
  lookupGlossary,
  renderGlossaryEntries,
  renderGlossaryIndex,
  renderReportGlossary,
  reportGlossary,
} from "../glossary";
import { errorMessage } from "../../utils/errors";

async function withPaneRuntime<T>(
  ctx: CliCommandContext,
  args: string[],
  run: (runtime: {
    parsed: ParsedPaneFunctionArgs;
    context: MarketContext;
    registry: PaneFunctionCatalog;
    resolved: ResolvedPaneFunction;
  }) => Promise<T>,
  settings: { strictHeadlessOptions?: boolean; strictRenderedOptions?: boolean; tableSection?: boolean; rowWindow?: boolean; command?: "fn" | "shot" } = {},
): Promise<T> {
  return withMarketData(ctx, async (market) => {
    const context: MarketContext = ctx.cliOptions.refresh ? { ...market, refresh: true } : market;
    // `shot` draws a pane as the desktop app does, so it also opens the panes of plugins only the desktop app runs (Gloom Social).
    const plugins = settings.command === "shot" ? [...ctx.plugins, ...desktopOnlyPlugins(ctx)] : await pluginsOfFunction(ctx, context, args);
    const registry = await createPaneCatalog(context, plugins);
    try {
      return await withPersistedCloudSession(context, async () => {
        const asked = parsePaneFunctionArgsFor(registry, args, ctx.cliOptions);
        let parsed = await applyListingArgument(registry, context, settings.command === "fn"
          ? commoditiesTabReport(registry, asked) : asked, settings.command);
        const resolution = { ...settings, seriesSources: () => ctx.plugins, pluginStop: pluginStopFor(ctx, context) };
        let resolved = await resolvePaneFunction(registry, context, parsed, resolution);
        // A ticker whose company moved (SQ) is read as its new symbol (XYZ) before the function asks for anything.
        const renamed = await withRenamedTickers(context, parsed, resolved, isTickerLinkPeer(resolved.instance, registry.panes));
        if (renamed) {
          parsed = renamed;
          resolved = await resolvePaneFunction(registry, context, parsed, resolution);
        }
        // A function that widens its argument (RV's --peers) runs, reports and captures the widened one.
        const expansion = await expandResolvedArgument(resolved, context, parsed.arg);
        if (expansion) {
          parsed = { ...parsed, arg: expansion.argument };
          resolved = withExpansion(await resolvePaneFunction(registry, context, parsed, resolution), expansion);
        }
        return await run({ parsed, context, registry, resolved });
      });
    } finally {
      registry.destroy();
    }
  });
}

function commoditiesTabReport(registry: PaneFunctionCatalog, asked: ParsedPaneFunctionArgs): ParsedPaneFunctionArgs {
  if (findPaneFunction(registry, asked.target)?.template?.id !== "futures-pane") return asked;
  const tab = typeof asked.options.tab === "string" ? asked.options.tab.trim().toLowerCase() : null;
  const target = tab === "crops" ? "PSD" : tab === "positioning" ? "COT" : null;
  if (!target || !findPaneFunction(registry, target)) return asked;
  const options = { ...asked.options };
  delete options.tab;
  return { ...asked, target, options };
}

/** The plugins `fn` resolves a function among. */
async function pluginsOfFunction(ctx: CliCommandContext, context: MarketContext, args: string[]): Promise<GloomPlugin[]> {
  if ((context.config.disabledPlugins ?? []).length > 0 || await installedPluginCount(ctx) > 0) return ctx.plugins;
  let target: string;
  try {
    target = parsePaneFunctionArgs(args, ctx.cliOptions).target;
  } catch {
    // Intentional ignore: arguments that do not parse fail where they are parsed for the function.
    return ctx.plugins;
  }
  const holders = target ? readCatalogSnapshot()?.functions[normalizeLookupToken(target)] : undefined;
  const found = holders?.flatMap((id) => loadBuiltinPlugin(id) ?? []);
  return found?.length ? found : ctx.plugins;
}

/** Installed plugins the command line does not run but the desktop app does, which `shot` draws as it does. */
function desktopOnlyPlugins(ctx: CliCommandContext): GloomPlugin[] {
  return idleCliPlugins(ctx)
    .filter(({ plugin, reason }) => reason === "target" && pluginSupportsTarget(plugin, "desktop"))
    .map(({ plugin }) => plugin);
}

/** The plugin of a function that does not run in the desktop app (IBKR Gateway is the terminal's), or null. */
function terminalOnlyPlugin(resolved: ResolvedPaneFunction, ctx: CliCommandContext): GloomPlugin | null {
  const owner = ctx.plugins.find((plugin) => (
    plugin.panes?.some((pane) => pane.id === resolved.pane.id)
    || (!!resolved.template && plugin.paneTemplates?.some((template) => template.id === resolved.template!.id))
  ));
  return owner && !pluginSupportsTarget(owner, "desktop") ? owner : null;
}

/**
 * How long a code no function answers to (most often a mistyped ticker) waits
 * for the plugin registry, to say which plugin it is: one request, cut off then.
 */
const PLUGIN_REGISTRY_WAIT_MS = 2_500;
/** The registry the command line read, kept in the profile's cache: a day before it is asked again, a week to fall back on. */
const PLUGIN_REGISTRY_CACHE = { namespace: "plugin-registry", kind: "feed", entityKey: "plugins.gloom.sh" };
const PLUGIN_REGISTRY_CACHE_POLICY = { staleMs: 24 * 60 * 60_000, expireMs: 7 * 24 * 60 * 60_000 };

/** When the registry last could not be read, so offline a search waits on it once in a while, not every time. */
const PLUGIN_REGISTRY_MISS = { namespace: "plugin-registry", kind: "unreachable", entityKey: "plugins.gloom.sh" };
const PLUGIN_REGISTRY_MISS_POLICY = { staleMs: 10 * 60_000, expireMs: 10 * 60_000 };

/**
 * The registry for a code no function answers to, or a catalog search: the profile's copy from the last day,
 * else one short request that nothing waits on once it is cut off, else the copy from the last week. A
 * request that failed is not made again for ten minutes, so offline only the first search waits on it.
 */
async function readCodeRegistry(resources: AppResourceStorePort | undefined): Promise<readonly RegistryPlugin[]> {
  const cached = resources?.get<RegistryPlugin[]>(PLUGIN_REGISTRY_CACHE);
  const kept = Array.isArray(cached?.value) ? cached.value : null;
  if (kept && !cached!.stale) return kept;
  const missed = resources?.get<number>(PLUGIN_REGISTRY_MISS);
  if (missed && !missed.stale) {
    if (kept) return kept;
    throw new Error("The plugin registry could not be read a few minutes ago.");
  }
  try {
    const { readRegistryOnce } = await import("../../plugins/marketplace/feed");
    const plugins = await readRegistryOnce(PLUGIN_REGISTRY_WAIT_MS);
    resources?.set(PLUGIN_REGISTRY_CACHE, plugins, { cachePolicy: PLUGIN_REGISTRY_CACHE_POLICY });
    return plugins;
  } catch (error) {
    resources?.set(PLUGIN_REGISTRY_MISS, Date.now(), { cachePolicy: PLUGIN_REGISTRY_MISS_POLICY });
    if (kept) return kept;
    throw error;
  }
}

/** Why a code is a plugin's that does not run here (`pluginCodeStop`), read from the profile and the registry. */
function pluginStopFor(ctx: CliCommandContext, context: MarketContext): PluginCodeStopFinder {
  return async (name, commands) => {
    const { pluginCodeStop } = await import("./plugin-code");
    return pluginCodeStop(name, {
      idle: idleCliPlugins(ctx),
      running: ctx.plugins.map((plugin) => plugin.id),
      loadRegistry: () => readCodeRegistry(context.persistence?.resources),
    }, commands);
  };
}

/** The resolved function with what its expansion adds to the pane: settings, and a title that says how. */
function withExpansion(resolved: ResolvedPaneFunction, { settings = {}, title }: HeadlessArgumentExpansion): ResolvedPaneFunction {
  return {
    ...resolved,
    optionSettings: { ...resolved.optionSettings, ...settings },
    instance: { ...resolved.instance, ...(title ? { title } : {}), settings: { ...resolved.instance.settings, ...settings } },
  };
}

/** A word that can be a function code: letters and digits, with the dots and dashes some codes carry. */
const FUNCTION_CODE_WORD = /^[\w.$-]{1,24}$/;

/** An argument as a shell reads it back: bare when it is one word, in quotes when it is not. */
function commandWord(argument: string): string {
  return /^[\w.:,=%+@/-]+$/.test(argument) ? argument : JSON.stringify(argument);
}

/**
 * What to run when a command name is a function's code (`gloom OVDV KO`, `gloom help OVDV`): `fn` with
 * the reader's own arguments, or the function's argument hint when they gave none.
 */
async function withPaneCatalog<T>(
  ctx: CliCommandContext,
  run: (registry: PaneFunctionCatalog, market: MarketContext) => Promise<T> | T,
): Promise<T> {
  return withMarketData(ctx, async (market) => {
    const registry = await createPaneCatalog(market, ctx.plugins);
    try {
      return await run(registry, market);
    } finally {
      registry.destroy();
    }
  });
}

export async function functionCodeCommand(
  ctx: CliCommandContext,
  token: string,
  args: readonly string[],
): Promise<{ code: string; command: string; message?: string } | null> {
  const word = token.trim();
  if (!FUNCTION_CODE_WORD.test(word)) return null;
  try {
    const found = await withPaneCatalog(ctx, (registry) => findFunctionCode(registry, word));
    if (!found) return null;
    const code = word.replace(/^\$/, "").toUpperCase();
    const argument = args.length > 0 ? args.map(commandWord).join(" ") : found.argument;
    // A function with no report (CAT) points where `fn` would send the reader, not at a `gloom fn` that fails.
    const noReport = found.noReport(code, args.join(" "));
    if (noReport?.command) return { code, command: noReport.command, message: noReport.message };
    return { code, command: ["gloom fn", code, argument].filter(Boolean).join(" ") };
  } catch (error) {
    logFailure("cli.pane-functions-index", "Resolve function code command failed")(error);
    return null;
  }
}

/**
 * The one function code a command name is a slip from (`gloom RCDF PLTR` for RDCF), with the command
 * that runs it on the reader's arguments, read as a command word is (nearFunctionCodes), so a ticker is not taken for one.
 */
export async function nearFunctionCodeCommand(
  ctx: CliCommandContext,
  token: string,
  args: readonly string[],
): Promise<{ code: string; label: string; command: string } | null> {
  const word = token.trim();
  if (!FUNCTION_CODE_WORD.test(word)) return null;
  try {
    const near = await withPaneCatalog(ctx, (registry) => nearFunctionCodes(registry, word, { commandWord: true }));
    if (near.length !== 1) return null;
    const { code, label } = near[0]!;
    return { code, label, command: ["gloom fn", code, ...args.map(commandWord)].join(" ") };
  } catch (error) {
    logFailure("cli.pane-functions-index", "Find nearby function code command failed")(error);
    return null;
  }
}

/** How many functions an unknown command word is answered with. */
const COMMAND_HIT_LIMIT = 3;

/**
 * The functions the catalog finds for a word typed as a command (`gloomberb comps`): what `catalog
 * <word>` would list first, as many as are close.
 */
export async function catalogCommandHits(ctx: CliCommandContext, token: string): Promise<CatalogCommandHit[]> {
  const word = token.trim();
  if (!/^[a-z][\w-]{1,30}$/i.test(word)) return [];
  try {
    return await withPaneCatalog(ctx, async (registry, market) => (
      (await suggestPaneFunctions(registry, market, word)).slice(0, COMMAND_HIT_LIMIT).map((entry) => {
        const pane = registry.panes.get(entry.paneId);
        const template = entry.templateId ? registry.paneTemplates.get(entry.templateId) : undefined;
        const headless = pane ? getHeadlessPaneDefinition(template, pane) : undefined;
        const refuse = headless?.refuseSymbol;
        return {
          code: entry.token,
          label: entry.label,
          argKind: entry.argKind ?? null,
          argPlaceholder: entry.argPlaceholder ?? null,
          peers: entry.capability.options.some((option) => option.key === "peers" && option.type === "boolean"),
          ...(refuse ? { refusesSymbol: (key: string) => refuse(key) != null } : {}),
          ...(headless?.currencyPairs ? { takesFx: true } : {}),
        };
      })
    ));
  } catch (error) {
    logFailure("cli.pane-functions-index", "Find catalog command suggestions failed")(error);
    return [];
  }
}

/** A board's rows in a shot: "72" when the image holds them all, "37 of 72 rows" when it was cut. */
function shotRowsText(rows: { shown: number; total: number }): string {
  return rows.shown >= rows.total ? String(rows.total) : `${rows.shown} of ${rows.total} rows`;
}

/** Whether a list report has no row with data: it is empty, or every row is a name without any. */
function foundNothing(data: { rowCount: number; unavailableSymbols: readonly string[] }): boolean {
  return data.rowCount === 0 || data.unavailableSymbols.length >= data.rowCount;
}

/** A listing key as asked or reported (`BHP:XASX`, `fred:DGS10`, `SPY`), in one case. */
const listingKey = (symbol: string) => symbol.trim().toUpperCase();
const bareKey = (key: string) => key.split(":")[0]!;

/**
 * The listings asked that a report has no data for. A report names one by its
 * full key; one that names it by the bare symbol (`SAN` for `SAN:EPA`), or by
 * the listing a bare symbol resolved to (`SXR8:XETRA` for `SXR8`), stands for
 * the one listing asked that way, never for a listing asked by its own key:
 * with `BHP:XASX` and `BHP` asked, `BHP:XASX` unavailable leaves `BHP`.
 */
function missingListings(asked: readonly string[], unavailable: readonly string[]): Set<string> {
  const keys = asked.map(listingKey);
  const exact = new Set(keys);
  const missing = new Set<string>();
  for (const entry of unavailable.map(listingKey)) {
    if (exact.has(entry)) {
      missing.add(entry);
      continue;
    }
    const loose = keys.filter((key) => bareKey(key) === bareKey(entry) && key.includes(":") !== entry.includes(":"));
    if (loose.length === 1) missing.add(loose[0]!);
  }
  return missing;
}

/** Whether a table holds a matching cell past its first column (a row's label or date) and its status columns. */
function tablesHold(tables: CliReportTables, match: (cell: unknown) => boolean): boolean {
  return tables.tables.some((table) => {
    const skipped = new Set(table.columns.flatMap((header, index) => index === 0 || header === "status" || header === "value_status" ? [index] : []));
    return table.rows.some((row) => row.some((cell, index) => !skipped.has(index) && match(cell)));
  });
}
/**
 * Whether a table holds a figure: a digit in a cell past its first column,
 * other than a zero. A name or a dash is no figure, so RRG's rows of names and
 * dashes for symbols it has nothing for hold none; nor is a count of nothing,
 * CORR's 0 shared observations for a pair it read no bars of.
 */
const tablesHoldFigures = (tables: CliReportTables) =>
  tablesHold(tables, (cell) => /\d/.test(String(cell ?? "")) && !/^[-+]?0*\.?0*$/.test(String(cell).trim()));

/**
 * Whether a report holds nothing because its reads failed: empty with a
 * failure said, every row failing to reach the data service (WEI's twenty
 * indices each "couldn't reach"), or every row's listing without data and no
 * figure anywhere (BI's sectors, all dashes). Never one behind a wall, whose
 * note is its answer, one with nothing asked yet ("Select a ticker."), or one
 * with a figure from a read that did answer (VIX's term structure beside
 * quotes it has none of).
 */
function reportHasNoData(data: {
  empty: boolean; rowCount: number; unavailableSymbols: readonly string[]; errors?: readonly string[]; locked?: unknown;
}, tables?: CliReportTables): boolean {
  if (data.locked) return false;
  const errors = data.errors ?? [];
  if (data.unavailableSymbols.length === 0 && errors.length === 0) return false;
  if (data.empty) return true;
  if (data.rowCount === 0) return false;
  const unreached = errors.filter((error) => error.includes(DATA_SERVICE_UNREACHABLE_MESSAGE)).length;
  if (unreached >= data.rowCount) return true;
  return data.unavailableSymbols.length >= data.rowCount && !!tables && !tablesHoldFigures(tables);
}

/** A report with nothing in it because the data service went unanswered: no answer, not "no data" dated now. */
function reportFailedUnreached(data: Parameters<typeof reportHasNoData>[0], tables: CliReportTables): boolean {
  return reportHasNoData(data, tables) && dataServiceUnreachable();
}

/**
 * Why `fn` fails a report it printed, or null when the report has data. It
 * fails when it is empty (a pane behind a wall reads nothing), when it has no
 * data for any listing asked and its tables hold no value either, or when it
 * is a list (`failsWithoutData`) with no name that has any. A report with data
 * for some of what was asked, warnings or errors beside it, is a result: a
 * loss-maker's P/E band without a P/E, or IV history with only realized
 * volatility, exits 0. Not one missing a part because the data service could
 * not be reached: that is no answer rather than no data, and fails as
 * retryable `service_unreachable`, whatever else it shows.
 */
export function reportFailure(
  data: { empty: boolean; rowCount: number; symbols: readonly string[]; unavailableSymbols: readonly string[]; errors?: readonly string[]; reason?: unknown },
  asked: string,
  { failsWithoutData = false, tables }: { failsWithoutData?: boolean; tables?: CliReportTables } = {},
): CliErrorObject | null {
  const missing = missingListings(data.symbols, data.unavailableSymbols);
  const noListing = data.symbols.length > 0 && data.symbols.every((symbol) => missing.has(listingKey(symbol)));
  // As reportHasNoData reads it: a row of names and dashes is no value (RRG's against a benchmark it cannot read).
  const noValues = tables ? !tablesHoldFigures(tables) : false;
  const reasons = [...data.errors ?? [], ...typeof data.reason === "string" ? [data.reason] : []];
  const unreached = reasons.filter((reason) => reason.includes(DATA_SERVICE_UNREACHABLE_MESSAGE));
  if (unreached.length > 0 && (data.empty || data.unavailableSymbols.length > 0)) {
    return unreachableError(`${asked}: ${unreached.join("; ")}.`.replace(/\.\.$/, "."));
  }
  if (!data.empty && !(noListing && noValues) && !(failsWithoutData && foundNothing(data))) return null;
  const unavailable = data.unavailableSymbols.length > 0 ? `no data for ${data.unavailableSymbols.join(", ")}` : "no data";
  return { code: "no_data", message: `${asked}: ${reasons.length > 0 ? reasons.join("; ") : unavailable}.`.replace(/\.\.$/, ".") };
}

export async function runPaneFunction(args: string[], ctx: CliCommandContext) {
  try {
    await reportPaneFunction(args, ctx);
  } finally {
    // A report read from a capture that stopped waiting for reads (the quotes a pane streams) is out without them.
    if (shotLeftReadsBehind()) exitLeavingReadsBehind();
  }
}

async function reportPaneFunction(args: string[], ctx: CliCommandContext) {
  await runPaneCliCommand(ctx, async () => {
    await withPaneRuntime(ctx, args, async ({ parsed, context, registry, resolved }) => {
      if (parsed.strict) {
        throw new Error("--strict is an option of shot. fn takes --require-bot-safe to fail on a report that is not complete.");
      }
      // What only a capture draws is refused, never ignored: the report would print as if it had not been given.
      if (parsed.shotOnly?.length) {
        const one = parsed.shotOnly.length === 1;
        const shot = ["gloom shot", resolved.token, parsed.arg.trim() && commandWord(parsed.arg.trim())].filter(Boolean).join(" ");
        throw new Error(`${parsed.shotOnly.join(" and ")} ${one ? "is an option" : "are options"} of shot, which saves the pane as a PNG; fn prints the report. `
          + `Drop ${one ? "it" : "them"} from fn, or capture the pane with ${shot}.`);
      }
      // The file --output names, checked before the report loads so a path that cannot be written fails at once.
      const outputPath = parsed.outputPath === null ? null : resolveOutputPath(parsed.outputPath);
      const replacing = outputPath ? await checkOutputPath(outputPath) : false;
      if (parsed.requireBotSafe && (
        !resolved.capability.botSafe || resolved.capability.reportReadiness !== "ready"
      )) {
        throw new Error(
          `${resolved.token} is not a verified bot-safe report capability. `
          + `Use "gloom catalog ${resolved.token}" to inspect readiness.`,
        );
      }
      const tabular = ctx.cliOptions.format === "csv" || ctx.cliOptions.format === "ndjson";
      if (resolved.tableSection !== undefined && !tabular) {
        throw new Error("--section picks one table of --csv or --ndjson output.");
      }
      if (resolved.tableSection === true) throw new Error("--section needs a section title or number.");
      // A report read from the pane, and `shot` for a pane with none, draw it as the desktop app does: not one whose plugin does not run there.
      const source = resolvePaneFunctionReportSource(resolved);
      const terminalOnly = source === "headless" ? null : terminalOnlyPlugin(resolved, ctx);
      if (terminalOnly) {
        throw new Error((source
          ? `${resolved.token}'s report is read from its pane as the desktop app draws it, and the ${terminalOnly.name} plugin does not run in the desktop app.`
          : `${resolved.token} is an interactive pane with no data report, and the ${terminalOnly.name} plugin does not run in the desktop app, which shot draws panes with.`)
          + ` Open ${resolved.token} in the terminal app.`);
      }
      // A report's title names the function and the symbol, never the listing a bare one was read on,
      // so it gets `quote`'s line for that. Looked up beside the report, so it costs no wait.
      // A price function (HP) names the index or future a code a security owns is typed for, as `quote` does (GOLD, MOVE).
      const choice = parsed.listing ? quotedListingChoiceNotes(parsed.listing, context,
        resolved.headless?.currencyPairs ? { pricesFor: `fn ${resolved.token}` } : {}) : null;
      // A symbol whose company moved (HFC became DINO) has no data of its own: a report of a pane that shows
      // one ticker, as the app gates those panes, serves none and names the new symbol with the same
      // function, as `history` does. Looked up beside the report. A loader that finds it itself (VCA of
      // one symbol) fails the same way.
      const listing = parsed.listing;
      // The listing's own quote, as `quote` asks for it: what the fate reads, and what says a name is not a ticker.
      let quoted: ReturnType<typeof loadListingQuoteAnswer> | null = null;
      const quoteAnswer = listing ? () => quoted ??= loadListingQuoteAnswer(context.dataProvider, listing) : null;
      const fate = listing && quoteAnswer && isTickerLinkPeer(resolved.instance, registry.panes)
        ? listingFateLoader(listing, context, quoteAnswer().then((answer) => answer.quote), { successor: true })
        : null;
      const listingEnd = fate?.().then(async (status) => {
        if (status.delisted) return status.delisted;
        const ended = listing?.exchange === "HKEX" && !(await quoteAnswer?.())?.quote
          ? await searchRecordedListingEnd(listing, context.dataProvider) : null;
        return ended ? `${listing!.key} (${ended.name}): ${ended.notice}` : undefined;
      });
      // The retry starts with the code typed (`fn DES SQ` suggests `gloom fn DES XYZ`, not T).
      const moved = { command: "fn", retry: (key: string) => `gloom fn ${typedFunctionCode(parsed.target, resolved)} ${key}` };
      // A report that fails or comes back empty for an exchange the symbol is not listed on says so.
      // A report written to a file is drawn for it as it is built: no colour and no terminal width, as a redirect gets it.
      const buildReport = () => buildFunctionReport(resolved, context, parsed.arg, registry);
      // A report still loading after a few seconds (a chain the server reads cold) says so, so it never looks stuck.
      const progress = progressNotice(ctx, [resolved.token, parsed.arg].filter(Boolean).join(" "), FN_PROGRESS_AFTER_MS);
      const report = await refuseMovedListing(fate, moved, () => loadForListing(
        parsed.listing ?? [],
        context,
        ctx,
        outputPath ? () => buildForFile(buildReport) : buildReport,
        (built) => built.data.empty || !built.data.complete,
      )).catch(async (error: unknown) => {
        if (isMovedSymbolFailure(error)) throw error;
        const ended = await listingEnd;
        if (ended) ctx.fail(ended);
        // A bare code several companies list (3988 in Hong Kong and Tokyo) asks which, as `quote` does, rather than "Not a ticker".
        if (listing) await failUnchosenListing(listing, context, ctx, { ...moved, noun: "data" }, error);
        throw error;
      }).finally(progress.stop);
      const ended = await listingEnd;
      if (ended && report.data.empty) ctx.fail(ended);
      // A report with nothing in it while the data service went unanswered is no answer, not "No data" dated now:
      // it fails as `search` and `quote` do (G, CMP, WEI and CHOKE printed empty tables and "retrieved" at the run).
      if (reportFailedUnreached(report.data, report.tables)) {
        if (ended) ctx.fail(ended);
        failUnreachable();
      }
      // A company's name typed where its ticker goes (`fn RDCF Palantir`) found nothing: the answer is `quote`'s,
      // "Not a ticker: PALANTIR. Did you mean PLTR (Palantir Technologies Inc.)?", not an empty report. A source that
      // could not answer for the word (a timeout) says nothing of it, but when search finds the company it is that.
      if (quoteAnswer && listing && (report.data.empty || report.data.unavailableSymbols.length > 0)) {
        const { quote, error } = await quoteAnswer();
        // So does one whose report came back empty.
        if (!quote) await failUnchosenListing(listing, context, ctx, { ...moved, noun: "data" }, error);
        const stop = quote ? null : await notATickerStop(error, listing, context);
        if (stop) ctx.fail(stop);
      }
      if (parsed.requireBotSafe && (report.data.empty || !report.data.complete)) {
        const unavailable = report.data.unavailableSymbols.length > 0
          ? ` Missing data for ${report.data.unavailableSymbols.join(", ")}.`
          : "";
        const gated = incompleteReportGateMessage(resolved.token, report.data.errors);
        if (gated) throw new Error(gated);
        throw new Error(
          `${resolved.token} did not produce a complete bot-safe report.${unavailable}`,
        );
      }
      // A chart or other series exported to CSV or NDJSON with no rows fails, rather than writing a header alone.
      if (tabular && report.data.kind === "series" && report.data.empty) {
        const empty = emptySeriesExport(resolved.token, parsed.arg, report.data, catalogFredSeriesIds(ctx.plugins), `--${ctx.cliOptions.format}`);
        ctx.fail(empty.message, empty.details);
      }
      // --explain follows the report with the terms it shows; JSON lists them under `glossary`.
      const glossary = parsed.explain ? reportGlossary(resolved.token, report.text) : null;
      const data = glossary
        ? { ...report.data, glossary: glossary.map(({ term, short, definition }) => ({ term, ...(short ? { short } : {}), definition })) }
        : report.data;
      // What became of the company that had the symbol (GOGL), as `quote` says it, leads.
      const successor = fate ? listingChangeLine(await fate()) : null;
      // A note the listing and the report both make (a coin's code charted as a fund) is said once.
      const warnings = [...new Set([...ended ? [ended] : [], ...successor ? [successor] : [], ...parsed.listingNotes ?? [], ...await choice ?? [], ...report.data.warnings ?? []])];
      // A report with no data is printed as it is, and fails: exit 1, and `ok: false` in JSON with the reason.
      const failure = reportFailure(report.data, ["fn", resolved.token, parsed.arg.trim()].filter(Boolean).join(" "), {
        failsWithoutData: resolved.headless?.failsWithoutData, tables: report.tables });
      // The report states its own freshness in its data and text; JSON cites it as `source` too.
      const result = { data, exportFreshness: report.data.freshness, ...(warnings.length > 0 ? { warnings } : {}), ...(failure ? { failure } : {}) };
      const renderText = () => glossary
        ? `${report.text}\n\n${renderCliText(() => renderReportGlossary(resolved.token, glossary))}` : report.text;
      const render = {
        renderedText: ctx.cliOptions.format === "text" ? (outputPath ? renderForFile(renderText) : renderText()) : undefined,
        csvTrailingColumns: resolved.headless?.csvTrailingColumns,
        // A symbol of the list left out still has its row, with why.
        ...(tabular ? { tables: selectReportTables(withRefusedRows(report.tables, parsed.refusedListings), resolved.tableSection) } : {}),
      };
      if (outputPath) {
        // A report with no data writes no file: a header alone would read as a screen that matched nothing. It fails
        // as plain --json fails, with its code and whether to retry.
        if (failure) failWithError({ ...failure, details: `Nothing was written to ${outputPath}.` });
        const written = renderForFile(() => serializeCliResult(result, ctx.cliOptions, render));
        const { csv, footer } = ctx.cliOptions.format === "csv" ? splitCsvFooter(written) : { csv: written, footer: [] };
        await writeOutputFile(outputPath, `${ctx.cliOptions.format === "csv" ? portableCsv(written, warnings, [], render.csvTrailingColumns) : csv}\n`);
        if (!ctx.cliOptions.quiet) for (const line of footer) console.error(line);
        // What was written and where; warnings go to stderr as they would beside printed rows, and JSON keeps its envelope.
        const saved = { output: outputPath, format: ctx.cliOptions.format, rows: report.data.rowCount, replaced: replacing };
        printCliResult({ data: saved, ...(warnings.length > 0 ? { warnings } : {}) },
          { ...ctx.cliOptions, format: ctx.cliOptions.format === "json" ? "json" : "text" },
          { text: () => `${replacing ? "Replaced" : "Saved"} ${outputPath}` });
        return;
      }
      ctx.printResult(result, render);
      if (failure) process.exitCode = CLI_EXIT_CODES.error;
    }, { command: "fn", strictHeadlessOptions: true, strictRenderedOptions: true, tableSection: true, rowWindow: true });
  });
}

/**
 * What a series export that came back with no rows says: what was asked, why
 * when the report knows, and what to run instead. A FRED series ID given where
 * a ticker goes (`fn G DEXSFUS`) is charted with the `fred:` prefix.
 */
function emptySeriesExport(
  token: string,
  arg: string,
  data: { unavailableSymbols: readonly string[]; errors?: readonly string[] },
  fredSeriesIds: ReadonlySet<string>,
  formatFlag = "--csv",
): { message: string; details: string } {
  const asked = ["fn", token, arg.trim()].filter(Boolean).join(" ");
  const fred = data.unavailableSymbols
    .map((symbol) => symbol.split(":")[0]!.trim().toUpperCase())
    .filter((id) => /^[A-Z0-9]+$/.test(id) && fredSeriesIds.has(id));
  if (fred.length > 0) {
    const ids = [...new Set(fred)];
    return {
      message: `${asked} has no data to export: ${ids.join(" and ")} ${ids.length === 1 ? "is a FRED series" : "are FRED series"}, not ${ids.length === 1 ? "a ticker" : "tickers"}.`,
      details: `Chart it with the fred: prefix: gloom fn G ${ids.map((id) => `fred:${id}`).join(",")} ${formatFlag}`
        + `${ids.length === 1 ? ` (or gloom fred ${ids[0]} ${formatFlag})` : ""}.`,
    };
  }
  const missing = data.unavailableSymbols.length > 0 ? ` for ${data.unavailableSymbols.join(", ")}` : "";
  const reasons = (data.errors ?? []).map((error) => error.replace(/^[a-z0-9-]+-\d+: /, ""));
  return {
    message: `${asked} has no data to export${missing}.`,
    details: [
      ...reasons,
      `Check the symbol with gloom search, or run gloom ${asked} without ${formatFlag} to see the report.`,
    ].join("\n"),
  };
}

/** How long a capture's process may stay up after its output, for a report it stopped waiting for. */
const STALLED_REPORT_EXIT_MS = 1_000;

/** A capture still going after this long says what it is doing, so it never looks stuck. */
const SHOT_PROGRESS_AFTER_MS = 3_000;
/** A report, which most often prints within this, says so only past it. */
const FN_PROGRESS_AFTER_MS = 5_000;

/**
 * One line on a terminal's standard error while a capture or report is slow:
 * "Still loading the data for PORT izmir." while its data is read, "Still
 * drawing PORT izmir." once a capture's page draws it. It is progress, not
 * part of the answer: the line is cleared once the work ends, so a finished
 * report never starts with it, and standard error that is not a terminal (a
 * file, a pipe, a script reading it) never gets it. Nothing for a quick one,
 * with --quiet, or in plain output (`--plain`, NO_COLOR, a piped answer): a
 * screen reader would read the line out, and its clearing is a control
 * sequence plain output never writes.
 */
function progressNotice(
  ctx: Pick<CliCommandContext, "cliOptions">,
  label: string,
  afterMs = SHOT_PROGRESS_AFTER_MS,
  stream: Pick<NodeJS.WriteStream, "isTTY" | "write"> = process.stderr,
): { drawing(): void; stop(): void } {
  if (ctx.cliOptions.quiet || !stream.isTTY || cliPlainEnabled()) return { drawing: () => {}, stop: () => {} };
  let drawing = false;
  let shown = false;
  const timer = setTimeout(() => {
    // No newline: the line stays the cursor's until it is cleared.
    stream.write(cliStyles.muted(drawing ? `Still drawing ${label}.` : `Still loading the data for ${label}.`));
    shown = true;
  }, afterMs);
  (timer as { unref?: () => void }).unref?.();
  return {
    drawing: () => { drawing = true; },
    stop: () => {
      clearTimeout(timer);
      if (shown) stream.write("\r\x1b[2K");
      shown = false;
    },
  };
}

export async function runPaneScreenshot(args: string[], ctx: CliCommandContext) {
  let stalledReport = false;
  try {
    await capturePaneScreenshot(args, ctx, () => { stalledReport = true; });
  } finally {
    // The capture is written and dated without the report or the reads it
    // stopped waiting for; a loader that ignores its abort must not hold the
    // process open until it settles. Unref'd, so a process with nothing left
    // exits first.
    if (stalledReport || shotLeftReadsBehind()) setTimeout(() => void cliOutputWritten().then(() => process.exit()), STALLED_REPORT_EXIT_MS).unref();
  }
}

async function capturePaneScreenshot(args: string[], ctx: CliCommandContext, onStalledReport: () => void) {
  await runPaneCliCommand(ctx, async () => {
    await withPaneRuntime(ctx, args, async ({ parsed, context, resolved }) => {
      if (parsed.requireBotSafe && (
        !resolved.capability.botSafe || resolved.capability.screenshotReadiness !== "ready"
      )) {
        throw new Error(
          `${resolved.token} is not a verified bot-safe screenshot capability. `
          + `Use "gloom catalog ${resolved.token}" to inspect readiness.`,
        );
      }
      // An option the pane cannot draw fails here, before a capture of its default is saved as if it were the view asked for.
      const refusal = shotOptionRefusal(resolved, parsed.arg, parsed.options, { explain: parsed.explain === true });
      if (refusal) throw new Error(refusal);
      // A capture draws the pane as the desktop app does: a plugin that does not run there has nothing to draw it with.
      const terminalOnly = terminalOnlyPlugin(resolved, ctx);
      if (terminalOnly) {
        throw new Error(`${resolved.token} cannot be captured: the ${terminalOnly.name} plugin does not run in the desktop app, which shot draws panes with. `
          + `Open ${resolved.token} in the terminal app.`);
      }
      const outputPath = parsed.outputPath
        ? resolve(process.cwd(), ensurePngExtension(parsed.outputPath))
        : defaultScreenshotPath(resolved, parsed.arg);
      const progress = progressNotice(ctx, [resolved.token, parsed.arg].filter(Boolean).join(" "));
      const sweepEvidence = parsed.strict === true && ctx.cliOptions.format === "json" && !!parsed.outputPath
        && process.env[PANE_SWEEP_EVIDENCE_PATH] === outputPath;
      const onlyUsable = parsed.requireBotSafe === true || (parsed.strict === true && !sweepEvidence);
      const result = await renderDesktopShot({
        resolved,
        context,
        rawArg: parsed.arg,
        outputPath,
        width: parsed.width,
        height: parsed.height,
        theme: parsed.theme,
        scale: parsed.scale,
        watermark: parsed.watermark,
        statusLine: parsed.status !== false,
        fitRows: parsed.heightGiven !== true,
        options: parsed.options,
        onlyUsable,
        onStalledReport,
        onDrawing: progress.drawing,
      }).finally(progress.stop).catch(async (error: unknown) => {
        // A company's name typed where its ticker goes fails as `fn` words it, with the company search finds.
        const { quote, error: quoteError } = parsed.listing ? await loadListingQuoteAnswer(context.dataProvider, parsed.listing) : { quote: null, error: undefined };
        // A bare code several companies list asks which, as `fn` does.
        if (parsed.listing && !quote) {
          await failUnchosenListing(parsed.listing, context, ctx,
            { command: "shot", noun: "data", retry: (key) => `gloom shot ${typedFunctionCode(parsed.target, resolved)} ${key}` }, quoteError);
        }
        const stop = parsed.listing && !quote ? await notATickerStop(quoteError, parsed.listing, context) : null;
        throw stop ? new Error(stop) : error;
      });
      if (parsed.requireBotSafe && !result.usable) {
        throw new Error(
          `${resolved.token} did not produce a usable bot-safe screenshot: ${result.unusableReason ?? "unknown reason"}`,
        );
      }
      // Text prints a warning on stderr, out of the way of piped output; JSON carries it in the envelope.
      const read = parsed.listing ? listingReadNotes(parsed.listing) : [];
      // A column cut at the table's edge is named, and does not make the picture unusable (or fail --strict).
      const cut = shotCutColumnsWarning(result.cutColumns);
      const warnings = [...read, ...parsed.listingNotes ?? [], ...shotSizeWarnings(parsed.clamped, parsed), ...cut ? [cut] : []];
      ctx.printResult({ data: result, ...(warnings.length > 0 ? { warnings } : {}) }, {
        text: (data) => {
          const issues = shotStatusIssues(data);
          const stats: CliStatEntry[] = [
            // A board that grows to show every row (FUT) says how many of them the image holds when it could not.
            ["Rows", data.tableRows ? shotRowsText(data.tableRows) : String(data.rowCount)],
            ["Status", issues.length > 0 ? cliStyles.warning(issues.join(", ")) : cliStyles.success("complete")],
          ];
          if (data.render.statusLine) stats.push(["Status line", data.render.statusLine]);
          if (data.unusableReason) stats.push(["Reason", data.unusableReason]);
          if (data.notices?.length) stats.push(["Notes", data.notices.join(" ")]);
          if (data.unavailableSymbols.length > 0) stats.push(["No data for", data.unavailableSymbols.join(", ")]);
          if (data.unreadRows?.length) {
            stats.push(["Not loaded", cliStyles.warning(data.unreadRows.map((symbol) => data.unreadReasons?.[symbol] ? `${symbol} (${data.unreadReasons[symbol]})` : symbol).join(", "))]);
          }
          if (data.blankColumns?.length) stats.push(["Blank columns", cliStyles.warning(data.blankColumns.join(", "))]);
          if (data.render.emptyStateMarkers.length > 0) stats.push(["Empty states", data.render.emptyStateMarkers.join(", ")]);
          if (data.render.missingExpectedText.length > 0) stats.push(["Missing text", data.render.missingExpectedText.join(", ")]);
          return [data.saved ? `Saved ${displayPath(data.outputPath)}` : "No image saved.", renderStats(stats)].join("\n");
        },
      });
      // A pane that drew nothing but its empty state ("No ticker selected.") fails either way, as `fn` does for an empty report.
      if (parsed.strict && !result.usable) process.exitCode = CLI_EXIT_CODES.unusableShot;
      else if (!result.usable && result.render.emptyStateDetected && result.rowCount === 0) process.exitCode = CLI_EXIT_CODES.error;
    }, { command: "shot" });
  });
}

/** `catalog glossary [term]` and `catalog explain <term>`, which need no market data. */
function runGlossary(term: string, ctx: CliCommandContext): void {
  if (!term) {
    ctx.printResult({ data: GLOSSARY.map(glossaryRecord) }, { text: renderGlossaryIndex });
    return;
  }
  const { exact, partial } = lookupGlossary(term);
  const entries = [...exact, ...partial];
  if (entries.length === 0) {
    ctx.fail(`No glossary entry for "${term}".`, knownGapMessage(term) ?? "gloom catalog glossary lists every term.");
  }
  ctx.printResult({ data: entries.map(glossaryRecord) }, { text: () => renderGlossaryEntries(entries).join("\n") });
}

const GLOSSARY_ACTIONS = new Set(["glossary", "explain"]);

/**
 * The help of a command that runs a function (`fn BT --help`, `shot BT
 * --help`, `help fn BT`): that function's options and examples, as
 * `catalog BT` lists them. The first word is read as `fn` reads it, so a pane
 * id or alias (`fn backtest --help`) helps with what it would run. False when
 * it opens nothing or the catalog cannot be read, so the command's own help prints instead.
 */
export async function runPaneFunctionHelp(command: string, args: string[], ctx: CliCommandContext): Promise<boolean> {
  let target: string;
  try {
    target = parsePaneFunctionArgs(args).target.trim();
  } catch {
    // Intentional ignore: help for arguments that do not parse is the command's own.
    return false;
  }
  if (!target) return false;
  try {
    const entry = await withPaneCatalog(ctx, async (registry, context) => {
      const found = findPaneFunction(registry, target);
      if (!found?.pane) return undefined;
      const { template, pane } = found;
      // A function typed by its code is helped even while it is unlisted.
      const entries = await buildPaneCatalogEntries(registry, context, { unlisted: true });
      // A pane named directly, where functions open it, is helped by the first of them.
      return (template ? entries.find((candidate) => candidate.templateId === template.id) : undefined)
        ?? entries.find((candidate) => candidate.paneId === pane.id);
    });
    if (!entry) return false;
    ctx.printResult({ data: entry }, { text: () => renderFunctionHelp(entry, command) });
    return true;
  } catch (error) {
    logFailure("cli.pane-functions-index", "Read function help failed")(error);
    return false;
  }
}

/** Set to 1 by the UI audits (scripts/pane-chrome/web-app.ts), so `catalog` lists the panes it leaves out for a user. */
const CATALOG_APP_PANES_ENV = "GLOOMBERB_CATALOG_APP_PANES";

export async function runPaneCatalog(args: string[], ctx: CliCommandContext) {
  await runPaneCliCommand(ctx, async () => {
    const parsed = parsePaneCatalogArgs(args);
    const [action = "", ...term] = parsed.query.split(/\s+/);
    if (GLOSSARY_ACTIONS.has(action.toLowerCase())) {
      runGlossary(term.join(" "), ctx);
      return;
    }
    const effectiveParsed = {
      ...parsed,
      limit: ctx.cliOptions.limit ?? parsed.limit,
    };
    if (await listFromSnapshot(ctx, parsed, effectiveParsed)) return;
    await withPaneCatalog(ctx, async (registry, context) => {
      // The UI audits picture every pane the app opens, those the command line has nothing to show for too.
      const entries = await buildPaneCatalogEntries(registry, context, { appPanes: process.env[CATALOG_APP_PANES_ENV] === "1" });
      const uninstalled = await uninstalledFor(ctx, context, parsed, entries);
      printCatalog(ctx, parsed, effectiveParsed, entries, findCatalogSeries(ctx.plugins, parsed.query), uninstalled);
    });
  });
}

/**
 * The catalog read from what the built-in plugins declare (`catalog-snapshot.json`, which a release build writes),
 * where nothing else is installed, switched off or asked for: the plugins' code is not loaded to say what they
 * are. False when it could not answer, with no snapshot among the reasons, and the plugins are asked instead.
 */
async function listFromSnapshot(
  ctx: CliCommandContext,
  parsed: ReturnType<typeof parsePaneCatalogArgs>,
  effectiveParsed: ReturnType<typeof parsePaneCatalogArgs>,
): Promise<boolean> {
  const snapshot = readCatalogSnapshot();
  if (!snapshot || process.env[CATALOG_APP_PANES_ENV] === "1" || await installedPluginCount(ctx) > 0) return false;
  return withConfigData(ctx, async (context) => {
    if ((context.config.disabledPlugins ?? []).length > 0) return false;
    const entries = snapshotEntries(snapshot, await exampleListName(context));
    // Nothing is installed here and only built-in plugins run, which the registry never offers: no plugin is loaded to tell.
    const uninstalled = await uninstalledFor(ctx, context, parsed, entries, { idle: [], running: [] });
    printCatalog(ctx, parsed, effectiveParsed, entries, findSeriesFacts(snapshot.series, parsed.query), uninstalled);
    return true;
  });
}

/**
 * The functions of plugins Gloom publishes, not installed here, that a catalog query names (`uninstalledFunctions`):
 * none for the whole list or for a function's own code, so neither waits on the registry. `plugins` are the installed
 * plugins that do not run and the ones that do, where the caller knows them without loading any.
 */
async function uninstalledFor(
  ctx: CliCommandContext,
  context: ConfigContext,
  { query, botSafeOnly }: ReturnType<typeof parsePaneCatalogArgs>,
  entries: readonly PaneCatalogEntry[],
  plugins?: Pick<PluginCodeSources, "idle" | "running">,
): Promise<UninstalledFunction[]> {
  const asked = query.trim().toUpperCase();
  const known = new Set(entries.flatMap((entry) => [entry.token, ...entry.aliases].map((code) => code.toUpperCase())));
  if (!asked || botSafeOnly || known.has(asked)) return [];
  const { uninstalledFunctions } = await import("./plugin-code");
  return uninstalledFunctions(query, {
    // Read only once a published function matches, so a query that names none loads no plugin to tell.
    get idle() { return plugins?.idle ?? idleCliPlugins(ctx); },
    get running() { return plugins?.running ?? ctx.plugins.map((plugin) => plugin.id); },
    loadRegistry: () => readCodeRegistry(context.persistence?.resources),
  }, known);
}

/** The report of the functions and series a `catalog` query finds. */
function printCatalog(
  ctx: CliCommandContext,
  parsed: ReturnType<typeof parsePaneCatalogArgs>,
  effectiveParsed: ReturnType<typeof parsePaneCatalogArgs>,
  entries: PaneCatalogEntry[],
  series: SeriesMatch[],
  /** The functions a plugin not installed here adds, listed apart with the command that installs each. */
  notInstalled: readonly UninstalledFunction[] = [],
): void {
  const botSafeEntries = effectiveParsed.botSafeOnly
    ? entries.filter((entry) => entry.capability.botSafe)
    : entries;
  // A topic no function covers is answered by its pointer, not by the loose matches its words find; so is a
  // command of the app's own that no function is (FB, Send Feedback).
  const pointer = topicPointer(parsed.query);
  const appCommand = pointer || commandPointer(parsed.query) ? null : appCommandPointer(parsed.query);
  const typed = pointer || appCommand ? [] : filterPaneCatalogEntries(botSafeEntries, parsed.query);
  // Data no source carries yet is said once: in the text, else as the envelope's warning.
  const gap = knownGapMessage(parsed.query);
  // A word one letter off every function's ("fundng") is read as the one it is near, and the report says so; a
  // word the catalog has its own answer for ("libor") is not a typo.
  const corrected = pointer || gap || appCommand || typed.length ? null : correctCatalogQuery(botSafeEntries, parsed.query);
  const correctedMatches = corrected ? filterPaneCatalogEntries(botSafeEntries, corrected) : [];
  const readAs = corrected && correctedMatches.length ? corrected : null;
  const filtered = readAs ? correctedMatches : typed;
  const query = readAs ?? parsed.query;
  // A search also finds the terms it names; text only, the JSON stays a list of functions.
  const glossary = lookupGlossary(parsed.query);
  // A setting or a report can be a command, not a function: "light theme" names `config themes` beside THEM,
  // "drip" names `portfolio show --drip` beside DVD.
  const setting = commandPointer(parsed.query) ?? appCommand;
  const settingLeads = commandPointerLeads(parsed.query) || !!appCommand;
  const listed = pointer
    ? pointer.codes.flatMap((code) => entries.filter((entry) => entry.token === code))
    : selectPaneCatalogMatches(filtered, query, effectiveParsed.limit).shown;
  const readNote = readAs ? `No functions match "${parsed.query}"; showing "${readAs}".` : null;
  const metadata = {
    ...series.length ? { series } : {},
    ...readAs ? { query: readAs } : {},
    ...notInstalled.length ? { notInstalled } : {},
  };
  ctx.printResult({
    data: listed,
    ...Object.keys(metadata).length ? { metadata } : {},
    ...(gap || setting) && ctx.cliOptions.format !== "text" ? { warnings: [gap, setting].filter((note): note is string => !!note) } : {},
  }, {
    text: () => {
      const report = renderPaneCatalogReport(filtered, { ...effectiveParsed, query }, glossary, gap, series, setting, settingLeads);
      const plugins = renderUninstalledFunctions(notInstalled);
      // A query that is one of their codes (`catalog MAP`) is answered by it first.
      const named = notInstalled.some((entry) => entry.code === parsed.query.trim().toUpperCase());
      return [readNote ? cliStyles.muted(readNote) : "", ...named ? [plugins, report] : [report, plugins]].filter(Boolean).join("\n\n");
    },
  });
}

async function runPaneCliCommand(ctx: CliCommandContext, run: () => Promise<void>) {
  // Whether the data service answered is this command's to say, never a request made before it.
  forgetDataServiceReach();
  try {
    await run();
  } catch (error) {
    // A failure with fields for --json (`ticker_moved`, its change and retry), or a code of its own (`no_data`,
    // `service_unreachable` and whether to retry), keeps them.
    if (isCliFailure(error) && (error.fields || error.code !== CLI_ERROR_CODE)) throw error;
    // A source the data service reads was unavailable: retryable `source_unavailable`, in its own words.
    if (isSourceUnavailableAnswer(error)) throw error;
    // A listing it cannot use says what to type instead; a name that opens nothing, what is close to it.
    if (error instanceof ListingArgError || error instanceof UnknownPaneFunctionError) ctx.fail(error.message, error.details || undefined);
    // Whatever a pane made of a request that never reached the data service ("News sources unavailable.", "No ticker
    // match found", a bare ECONNREFUSED), nothing answered since: said as every command says it, with what to check.
    if (dataServiceUnreachable()) failUnreachable();
    const message = errorMessage(error);
    // Nothing answered: said as every command says it, with what to check.
    if (message.includes(DATA_SERVICE_UNREACHABLE_MESSAGE)) failUnreachable(message);
    if (isNetworkFailure(error)) failUnreachable();
    // A failure the command already worded keeps its advice line.
    const stated = error instanceof Error ? (error as Error & { details?: unknown }).details : undefined;
    const details = typeof stated === "string" ? stated : undefined;
    ctx.fail(message, details);
  }
}

/** A path under the working directory reads shorter relative to it. */
function displayPath(path: string): string {
  const relativePath = relative(process.cwd(), path);
  return relativePath && !relativePath.startsWith("..") && !isAbsolute(relativePath) ? relativePath : path;
}

function ensurePngExtension(path: string): string {
  return extname(path) ? path : `${path}.png`;
}
