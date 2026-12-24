import { logFailure } from "../utils/log-failure";
import {
  apiClient,
  type FunctionUsageCount,
  type UsageCountsPayload,
  type UsageCountsSurface,
} from "../api-client";
import { isCloudOff } from "../api-client/cloud-switch";
import { isOfficialPluginRepo } from "../plugins/reviewed-pins";
import { listExternalPlugins } from "../plugins/external-runtime";
import { getCurrentPluginTarget } from "../plugins/current-target";
import type { PluginRegistry } from "../plugins/registry";
import { TICKER_RESEARCH_PANE_ID, type TelemetryConfig } from "../types/config";
import { VERSION } from "../version";
import { telemetryOptedOut } from "./crash-reports";

/** Anonymous function usage counts. */

const FIRST_FLUSH_DELAY_MS = 60_000;
const FLUSH_INTERVAL_MS = 15 * 60_000;
/** Distinct functions held, so one request never carries more than the server takes. */
const MAX_FUNCTIONS = 200;
/** The server clamps each count to this as well. */
const MAX_COUNT = 1_000;
const FUNCTION_NAME = /^[A-Z0-9][A-Z0-9-]{0,23}$/;
const OTHER_PLUGIN = "plugin";
/** Panes the app's own commands open, which no pane template names. */
const PANE_FUNCTIONS: Record<string, string> = {
  [TICKER_RESEARCH_PANE_ID]: "DES",
  help: "HELP",
  "layout-marketplace": "LAY",
  "twitter-feed": "TWIT",
  team: "TEAM",
};

/** A function as the app knows it. Only its public name is ever sent. */
export interface UsageFunction {
  /** The mnemonic the command bar knows it by, such as `DES` or `GP`. */
  shortcut: string | null | undefined;
  /** The external plugin that contributes it; null for the app's own functions. */
  externalPluginId: string | null;
}

export interface UsageCounterHost {
  surface: UsageCountsSurface;
  /** Platform, release and architecture. */
  os?: string;
  /** The off switch, read when a function is counted and again before sending. */
  isEnabled(): boolean;
  /** The crash reports' install id. Null means nothing can be sent yet. */
  getInstallId(): Promise<string | null> | string | null;
  /** The official gloom-sh plugins, whose functions keep their mnemonic. */
  officialPluginIds?(): Promise<ReadonlySet<string>>;
  /** Defaults to the Cloud API client. */
  send?(payload: UsageCountsPayload): Promise<void>;
}

interface PendingCount {
  /** The normalized mnemonic; empty when the function has none that could be sent. */
  name: string;
  externalPluginId: string | null;
  opened: number;
  restored: number;
}

let host: UsageCounterHost | null = null;
const pending = new Map<string, PendingCount>();
let restoredRecorded = false;
let flushedOnce = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<void> | null = null;
let officialIds: ReadonlySet<string> | null = null;
let officialLookup: Promise<void> | null = null;
let automationDepth = 0;
const builtinPlugins = new WeakSet<object>();

/** Reads the config switch and the environment. Absent means on. */
export function usageCountsEnabled(
  config: { telemetry?: TelemetryConfig } | null | undefined,
  env: Record<string, string | undefined> = {},
): boolean {
  if (isCloudOff() || config?.telemetry?.usage === false) return false;
  return !telemetryOptedOut(env);
}

/**
 * Whether the Usage setting allows sending something right now, for what it covers besides the counts
 * (command-bar searches): the config switch and the environment, plus the installed surface's own opt-outs, such as Do Not Track in the browser and the launch environment on the desktop.
 */
export function usageTelemetryAllowed(config: { telemetry?: TelemetryConfig } | null | undefined): boolean {
  try {
    if (!usageCountsEnabled(config, typeof process !== "undefined" ? process.env : undefined)) return false;
    return !host || host.isEnabled();
  } catch {
    // Intentional ignore: An unreadable consent setting disables usage reporting.
    return false;
  }
}

/** Tells a function of the app, built-in plugins included, from one an external plugin contributes. */
export function describeUsageFunction(
  registry: Pick<PluginRegistry, "allPlugins">,
  pluginId: string | null | undefined,
  shortcut: string | null | undefined,
): UsageFunction {
  if (!pluginId) return { shortcut, externalPluginId: null };
  try {
    const plugin = registry.allPlugins.get(pluginId);
    // By identity rather than id: a failed external plugin can carry a built-in's id.
    const entry = plugin ? listExternalPlugins().find((candidate) => candidate.plugin === plugin) : undefined;
    // A plugin still being set up after an install is not in the external
    // list yet; only a registered plugin the app started with is built in.
    if (plugin && !entry && builtinPlugins.has(plugin)) return { shortcut, externalPluginId: null };
    const trusted = !!entry && (entry.directory === undefined || isOfficialPluginRepo(entry.repo));
    return { shortcut: trusted ? shortcut : null, externalPluginId: pluginId };
  } catch {
    return { shortcut: null, externalPluginId: pluginId };
  }
}

/** The app's own plugins, as the runtime registers them at startup. */
export function rememberBuiltinPlugins(plugins: Iterable<object>): void {
  for (const plugin of plugins) builtinPlugins.add(plugin);
}

/**
 * The function a pane stands for: the mnemonic of the first template with a shortcut that opens it
 * (charts: G, GP, GIP count as G), owned by whoever registered that template.
 */
export function usageFunctionForPane(
  registry: Pick<PluginRegistry, "allPlugins" | "paneTemplates" | "getPanePluginId" | "getPaneTemplatePluginId">,
  paneId: string,
): UsageFunction {
  try {
    const own = PANE_FUNCTIONS[paneId];
    if (own) return describeUsageFunction(registry, registry.getPanePluginId(paneId), own);
    for (const template of registry.paneTemplates.values()) {
      if (template.paneId !== paneId || !template.shortcut?.prefix) continue;
      return describeUsageFunction(registry, registry.getPaneTemplatePluginId(template.id), template.shortcut.prefix);
    }
    return describeUsageFunction(registry, registry.getPanePluginId(paneId), null);
  } catch (error) {
    logFailure("telemetry-usage-counts", "Could not identify function usage")(error);
    return { shortcut: null, externalPluginId: null };
  }
}

/** Runs work that automation drives, such as remote control: what it opens is not the user opening a function. */
export async function runAutomated<T>(work: () => Promise<T> | T): Promise<T> {
  automationDepth += 1;
  try {
    return await work();
  } finally {
    automationDepth -= 1;
  }
}

export function automationActive(): boolean {
  return automationDepth > 0;
}

/** Counts one open of a function by the user. Never throws. */
export function recordFunctionOpen(fn: UsageFunction): void {
  try {
    if (automationDepth > 0) return;
    if (host && !host.isEnabled()) return;
    count(fn, "opened");
    scheduleFlush();
  } catch (error) {
    logFailure("telemetry-usage-counts", "Could not record function usage")(error);
  }
}

/** Counts the functions open in the workspace restored at launch, one per pane. */
export function recordRestoredFunctions(fns: readonly UsageFunction[]): void {
  try {
    if (restoredRecorded) return;
    restoredRecorded = true;
    if (host && !host.isEnabled()) return;
    for (const fn of fns) count(fn, "restored");
    scheduleFlush();
  } catch (error) {
    logFailure("telemetry-usage-counts", "Could not record restored function usage")(error);
  }
}

/**
 * Counts a function that put itself on screen at launch, with nothing opened by the user (the
 * since-last-visit strip): in `restored`, never `opened`, and no open listener hears of it.
 */
export function recordFunctionShown(fn: UsageFunction): void {
  try {
    if (automationDepth > 0) return;
    if (host && !host.isEnabled()) return;
    count(fn, "restored");
    scheduleFlush();
  } catch (error) {
    logFailure("telemetry-usage-counts", "Could not record a function shown at launch")(error);
  }
}

/** What an opening of the account form is counted for, under the names it is sent by. */
const ACCOUNT_FORM_COUNTS = {
  signup: "ACCOUNT-SIGNUP",
  login: "ACCOUNT-LOGIN",
  submit: "ACCOUNT-SUBMIT",
  browser: "ACCOUNT-BROWSER",
} as const;

type AccountFormStep = keyof typeof ACCOUNT_FORM_COUNTS;

/**
 * Counts one opening of the account form: shown for sign-up or for log-in, a sign-up sent, the browser's
 * way in opened. Each at most once an opening, by its fixed name alone. They go out with the function
 * counts but are no functions, so they have a recorder of their own. An opening that automation started or
 * took a step in counts nothing more. The browser app reports its account dialog itself. Never throws.
 */
export function countAccountFormOpening(automated = false): (step: AccountFormStep) => void {
  const counted = new Set<AccountFormStep>();
  return (step) => {
    try {
      automated ||= automationDepth > 0;
      if (automated || counted.has(step) || getCurrentPluginTarget() === "web") return;
      if (host && !host.isEnabled()) return;
      counted.add(step);
      count({ shortcut: ACCOUNT_FORM_COUNTS[step], externalPluginId: null }, "opened");
      scheduleFlush();
    } catch (error) {
      logFailure("telemetry-usage-counts", "Could not record the account form")(error);
    }
  };
}

/** The install as its usage counts name it: the random install id, the surface and the OS. */
export interface UsageInstall {
  installId: string;
  surface: UsageCountsSurface;
  os?: string;
}

/**
 * The install as usage counts report it, for what else the Usage setting covers that is filed under
 * the install id (an install experiment, see api-client/install-experiments.ts).
 */
export async function usageInstall(): Promise<UsageInstall | null> {
  try {
    const current = host;
    if (!current || !current.isEnabled()) return null;
    const installId = await current.getInstallId();
    if (!installId) return null;
    return { installId, surface: current.surface, ...(current.os ? { os: current.os } : {}) };
  } catch (error) {
    logFailure("telemetry-usage-counts", "Could not read the install id")(error);
    return null;
  }
}

/** Installs the surface's host and schedules what was counted before it. */
export function installUsageCounter(next: UsageCounterHost): () => void {
  host = next;
  if (!next.isEnabled()) {
    pending.clear();
  } else {
    if ([...pending.values()].some((entry) => entry.externalPluginId !== null)) void lookUpOfficialPlugins();
    scheduleFlush();
  }
  return () => {
    if (host === next) host = null;
  };
}

/** Sends what has been counted, waiting at most `timeoutMs`. */
export async function flushUsageCounts(options: { timeoutMs?: number } = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 1_500;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pending.size === 0 && !inFlight) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    await Promise.race([flushNow({ exiting: true }), deadline]);
  } catch (error) {
    logFailure("telemetry-usage-counts", "Could not flush usage counts")(error);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function count(fn: UsageFunction, field: "opened" | "restored"): void {
  const name = normalizeShortcut(fn.shortcut);
  const externalPluginId = fn.externalPluginId;
  // An app function without a mnemonic has no name to send. An external
  // plugin's function is kept either way: it may still go out as `plugin`.
  if (externalPluginId === null && !name) return;
  const key = externalPluginId === null ? name : `${externalPluginId}\u0000${name}`;
  let entry = pending.get(key);
  if (!entry) {
    if (pending.size >= MAX_FUNCTIONS) return;
    entry = { name, externalPluginId, opened: 0, restored: 0 };
    pending.set(key, entry);
  }
  entry[field] = Math.min(entry[field] + 1, MAX_COUNT);
  if (externalPluginId !== null) void lookUpOfficialPlugins();
}

function normalizeShortcut(shortcut: string | null | undefined): string {
  const name = shortcut?.trim().toUpperCase() ?? "";
  return FUNCTION_NAME.test(name) ? name : "";
}

/** Asks for the official plugins once an external plugin's function is counted, well before a flush needs them. */
function lookUpOfficialPlugins(): Promise<void> {
  if (officialIds) return Promise.resolve();
  if (officialLookup) return officialLookup;
  const lookup = host?.officialPluginIds;
  if (!lookup) return Promise.resolve();
  officialLookup = Promise.resolve()
    .then(() => lookup())
    .then((ids) => {
      // An empty answer means the registry could not be read; ask again later.
      if (ids.size > 0) officialIds = ids;
    })
    .catch(logFailure("telemetry-usage-counts", "Could not load official plugin identifiers"))
    .finally(() => {
      officialLookup = null;
    });
  return officialLookup;
}

function scheduleFlush(): void {
  if (!host || flushTimer || pending.size === 0) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushNow({ exiting: false });
  }, flushedOnce ? FLUSH_INTERVAL_MS : FIRST_FLUSH_DELAY_MS);
  // Pending counts must not keep a process alive that is otherwise done;
  // exit paths flush explicitly.
  (flushTimer as { unref?: () => void }).unref?.();
}

function flushNow(options: { exiting: boolean }): Promise<void> {
  // `finally` runs on a later tick, so a batch that ends before its first
  // await still clears `inFlight` after it has been set, not before.
  inFlight ??= sendPending(options).finally(() => {
    inFlight = null;
    // Counts that came in while this batch was out.
    scheduleFlush();
  });
  return inFlight;
}

async function sendPending({ exiting }: { exiting: boolean }): Promise<void> {
  try {
    const current = host;
    if (!current || pending.size === 0) return;
    if (!current.isEnabled()) {
      pending.clear();
      return;
    }
    const installId = await current.getInstallId();
    if (!installId) return;
    const entries = [...pending.values()];
    pending.clear();
    flushedOnce = true;
    if (!exiting && entries.some((entry) => entry.externalPluginId !== null)) await lookUpOfficialPlugins();
    const counts = publicCounts(entries, officialIds ?? new Set());
    if (counts.length === 0) return;
    await send(current, {
      installId,
      surface: current.surface,
      appVersion: VERSION,
      ...(current.os ? { os: current.os } : {}),
      counts,
    });
  } catch (error) {
    logFailure("telemetry-usage-counts", "Could not send usage counts")(error);
  }
}

/** Public names only: every other plugin's functions merge into one `plugin` count. */
function publicCounts(entries: PendingCount[], official: ReadonlySet<string>): FunctionUsageCount[] {
  const byName = new Map<string, FunctionUsageCount>();
  for (const entry of entries) {
    const fn = entry.externalPluginId === null
      ? entry.name
      : official.has(entry.externalPluginId) && entry.name ? entry.name : OTHER_PLUGIN;
    if (!fn) continue;
    const total = byName.get(fn) ?? { fn, opened: 0, restored: 0 };
    total.opened = Math.min(total.opened + entry.opened, MAX_COUNT);
    total.restored = Math.min(total.restored + entry.restored, MAX_COUNT);
    byName.set(fn, total);
  }
  return [...byName.values()];
}

function send(current: UsageCounterHost, payload: UsageCountsPayload): Promise<void> {
  return current.send ? current.send(payload) : apiClient.reportUsageCounts(payload);
}
