/** @jsxImportSource react */
import { existsSync } from "fs";
import { appendFile, mkdir, rm } from "fs/promises";
import { join, resolve } from "path";
import { findAbsorbedPlugin } from "../../src/plugins/absorbed";
import { takeOption, writeFreshInstallConfig } from "../tui-benchmark-harness";
import { needsAuditRegistry, SHELL_VIEW_IDS } from "./audit-scope";
import { cacheDir } from "./browser";
import { checkoutPlugin, pluginLock } from "./plugin-lock";
import { researchTabOwner } from "./research-tab-owner";
import { terminalFallbackInstance, terminalRenderFailure } from "./terminal-reach-policy";
import { argument, createReplay, dealOut, readCatalog, serveWebApp, shardOf, type CatalogEntry } from "./web-app";

/**
 * Every function in the catalog in the terminal, as the UI audit opens it on
 * the web (ui-audit.ts): opened through the command bar, docked alone in a
 * short terminal (24 rows, about 20 of pane), then its detail (Enter) and
 * each of its tabs, and the renderables read for content cut off with
 * nothing to scroll it into view (terminal-reach-measure.ts). The app runs
 * whole in this process on OpenTUI's test renderer, driven by its remote
 * control, signed out, reading Gloom Cloud offline from the same kept
 * snapshot as the UI tokens check (web-app.ts) on that snapshot's clock;
 * `--record` reads live instead and keeps what it read in the snapshot.
 *
 * Then a Hiring company on invented data (src/test-support/jobs.ts), signed
 * in on Pro with Gloom Cloud answered in the process: each of its tabs must
 * show all of it, and a tab taller than the pane must scroll to its end and
 * back with End and Home and to its end with the wheel.
 *
 * With `--registry`, the registry's plugins too, checked out at the commits
 * the snapshot pins (plugin-lock.ts) and loaded as the terminal loads an
 * installed plugin, each of their functions opened the same way.
 *
 *   bun run check:terminal-reach [--only TOP,CHG] [--shard 0/2] [--replay <dir>] [--record]
 *                                [--registry] [--jobs 3] [--width 110] [--height 24] [--out <dir>] [--list]
 *
 * `--list` prints the functions it would open (token, pane, plugin) and stops.
 * `--jobs 3` runs this shard as three processes at once, each an app of its
 * own on its share of the functions, dealt so that they end together.
 *
 * A view with content out of reach fails the run, unless
 * `src/architecture/ui-tokens-allowlist.json` allows `reach` for the
 * function with a why. Results and each view's frame go to `--out` (default
 * ~/.cache/gloomberb-pane-chrome/terminal-reach); `TERMINAL_REACH_TRACE=1`
 * prints each step as it goes.
 */

const args = process.argv.slice(2);
const root = resolve(join(import.meta.dir, "../.."));
const only = takeOption(args, "--only")?.split(",");
const [shardIndex, shardCount] = (takeOption(args, "--shard") ?? "0/1").split("/").map(Number) as [number, number];
const width = Number(takeOption(args, "--width") ?? 110);
const height = Number(takeOption(args, "--height") ?? 24);
const out = resolve(takeOption(args, "--out") ?? cacheDir("terminal-reach"));
const offline = !args.includes("--record");
const withRegistry = args.includes("--registry");
const replayDir = resolve(takeOption(args, "--replay") ?? cacheDir("ui-tokens-replay"));
const replay = createReplay(replayDir, { offline });
const jobs = Math.max(1, Number(takeOption(args, "--jobs") ?? 1));
/** Which of the --jobs of this shard this process is, as `1/5`; none for a sweep in one process. */
const [job, jobCount] = process.env.TERMINAL_REACH_JOB?.split("/").map(Number) as [number, number] | undefined ?? [0, 1];
const part = `${shardIndex}of${shardCount}${jobCount > 1 ? `-${job}of${jobCount}` : ""}`;
const home = cacheDir(`terminal-reach-home-${part}`);

interface SweepEntry extends CatalogEntry {
  /** The registry plugin a function comes from; built-in functions have none. */
  plugin?: string;
}

interface ViewResult {
  token: string;
  plugin?: string;
  paneId: string;
  view: string;
  unreachable: Array<{ rows: number; text: string; path: string }>;
}

interface Outcome {
  results: ViewResult[];
  /** Functions the sweep failed on, with why. */
  unopened: string[];
  pluginRenderWarnings: string[];
  hiringFailures: string[];
}

/** The summary and exit code for the whole run, after joining any workers. */
async function report({ results, unopened, pluginRenderWarnings, hiringFailures }: Outcome): Promise<number> {
  const allowlist: Record<string, Array<{ measure: string; why: string }>> = await Bun.file(join(root, "src/architecture/ui-tokens-allowlist.json")).json();
  const cut = results.filter((result) => result.unreachable.length > 0 && !(allowlist[result.token] ?? []).some((entry) => entry.measure === "reach"));
  // A registry plugin's views draw the plugin's code at the snapshot's commit: what they cut is for its author.
  const failing = cut.filter((result) => !result.plugin);
  const pluginWarnings = cut.filter((result) => result.plugin);
  const describeCut = (result: ViewResult) => result.unreachable.map((entry) => `- ${result.token} ${result.view}: ${entry.rows} rows of "${entry.text}" past the bottom of ${entry.path}`);
  const lines = [
    "## Reach in the terminal",
    "",
    `${results.length} views of ${new Set(results.map((result) => result.token)).size} functions at ${width}x${height} cells.`,
    results.length === 0 ? "**No terminal views were measured.**"
      : failing.length
      ? `**${failing.length} views draw content out of reach.** Put a body taller than its box in a ScrollBox or DetailScrollBody (docs/pane-conventions.md, Stack):`
      : "Every view's content can be scrolled to.",
    ...failing.flatMap(describeCut),
    ...(pluginWarnings.length ? ["", `Registry plugins' own views with content out of reach (warnings, for their authors): ${pluginWarnings.length}`, ...pluginWarnings.flatMap((result) => describeCut(result).map((line) => `${line} (${result.plugin})`))] : []),
    ...(pluginRenderWarnings.length ? ["", "Registry plugin views not measured (headless compatibility warnings):", ...pluginRenderWarnings.map((warning) => `- ${warning}`)] : []),
    ...(hiringFailures.length ? ["", "**A Hiring company's tabs on invented data did not scroll as they should:**", ...hiringFailures.map((failure) => `- ${failure}`)] : []),
    ...(unopened.length ? ["", `**Could not open or measure:** ${[...new Set(unopened)].join(", ")}.`] : []),
  ];
  const summary = lines.join("\n");
  console.log(`\n${summary}`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  return !results.length || failing.length || hiringFailures.length || unopened.length ? 1 : 0;
}

const builtInCatalog: SweepEntry[] = readCatalog(root, cacheDir(`terminal-reach-catalog-${part}`));
const inShard = (entry: SweepEntry) => shardOf(entry.token, shardCount) === shardIndex && (!only || only.includes(entry.token));
const wantsRegistry = withRegistry && needsAuditRegistry(builtInCatalog, only);
const pluginsDir = cacheDir("ui-audit-plugins");

/**
 * The registry's plugins at the snapshot's commits (plugin-lock.ts), checked out and linked to this
 * checkout's host packages; with TERMINAL_REACH_REGISTRY_READY, as a parent process left them.
 */
async function registryPluginDirs(): Promise<string[]> {
  await mkdir(pluginsDir, { recursive: true });
  const lock = await pluginLock(replayDir, pluginsDir);
  const ready = !!process.env.TERMINAL_REACH_REGISTRY_READY;
  const dirs: string[] = [];
  for (const plugin of lock.plugins) {
    // Built in again under the same id; loading time leaves out any other built-in id.
    if (findAbsorbedPlugin({ id: plugin.id })) continue;
    const kept = join(pluginsDir, plugin.repo.split("/")[1]!);
    const dir = ready ? (existsSync(join(kept, "package.json")) ? kept : null) : await checkoutPlugin(plugin, pluginsDir);
    if (dir) dirs.push(dir);
    else if (!ready) console.warn(`Left out ${plugin.id}: could not fetch ${plugin.repo}@${plugin.commit.slice(0, 12)}`);
  }
  if (!ready) {
    const { linkHostPackages } = await import("../../src/plugins/host-link");
    // Linked once all are checked out: a plugin's peer may come after it.
    for (const dir of dirs) linkHostPackages(dir, undefined, pluginsDir);
  }
  return dirs;
}

if (jobs > 1 && !args.includes("--list")) {
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--jobs") index += 1;
    else if (!args[index]!.startsWith("--jobs=")) rest.push(args[index]!);
  }
  // Checked out once, here, rather than by every process at the same time; one clock for all of them.
  if (wantsRegistry) await registryPluginDirs();
  await replay.clock();
  await mkdir(out, { recursive: true });
  if (shardCount === 1) await rm(join(out, "frames"), { recursive: true, force: true });
  const outcomes = Array.from({ length: jobs }, (_, k) => join(out, `outcome-${part}-${k}.json`));
  const children = outcomes.map((outcome, k) => Bun.spawn(
    [process.execPath, import.meta.path, ...rest],
    { stdout: "inherit", stderr: "inherit", env: { ...process.env, TERMINAL_REACH_JOB: `${k}/${jobs}`, TERMINAL_REACH_OUTCOME: outcome, TERMINAL_REACH_REGISTRY_READY: wantsRegistry ? "1" : "" } },
  ));
  const codes = await Promise.all(children.map((child) => child.exited));
  const merged: Outcome = { results: [], unopened: [], pluginRenderWarnings: [], hiringFailures: [] };
  for (const [k, outcome] of outcomes.entries()) {
    const file = Bun.file(outcome);
    if (codes[k] !== 0 || !(await file.exists())) { merged.unopened.push(`process ${k} of ${jobs} (exited ${codes[k]})`); continue; }
    const part: Outcome = await file.json();
    merged.results.push(...part.results);
    merged.unopened.push(...part.unopened);
    merged.pluginRenderWarnings.push(...part.pluginRenderWarnings);
    merged.hiringFailures.push(...part.hiringFailures);
    await rm(outcome, { force: true });
  }
  process.exit(await report(merged));
}

// The replay's clock, restarted for each function as a page load restarts it on the web.
const clockMs = await replay.clock();
const RealDate = Date;
let startedAt = RealDate.now();
const now = () => clockMs + (RealDate.now() - startedAt);
globalThis.Date = class extends RealDate {
  constructor(...values: ConstructorParameters<DateConstructor>) {
    if (values.length === 0) super(now());
    else super(...values);
  }
  static override now() { return now(); }
} as DateConstructor;

// Gloom Cloud through the replay's stand-in, as the web app reads it; anything else through its proxy reads.
const app = serveWebApp(out, replay);
await rm(home, { recursive: true, force: true });
await writeFreshInstallConfig(home);
Object.assign(process.env, {
  GLOOMBERB_HOME: home,
  GLOOMBERB_API_URL: `${app.url}api`,
  GLOOMBERB_NO_TELEMETRY: "1",
  DO_NOT_TRACK: "1",
});

const { setConfigStoreHost, initDataDir } = await import("../../src/data/config/store");
const nodeConfigStoreHost = await import("../../src/data/config/store/node");
const { setCurrentPluginTarget } = await import("../../src/plugins/current-target");
const { createNodePluginManager } = await import("../../src/plugins/manager-node");
const { setPluginManager } = await import("../../src/plugins/marketplace/store");
setConfigStoreHost(nodeConfigStoreHost);
setCurrentPluginTarget("tui");
setPluginManager(createNodePluginManager("tui"));
const config = await initDataDir(home);

// One at a time, OpenTUI's first: its modules import each other in an order a parallel load breaks.
const { createTestRenderer } = await import("@opentui/core/testing");
const { createOpenTuiTestRoot } = await import("../../src/renderers/opentui/test-utils");
const { findUnreachableContent } = await import("./terminal-reach-measure");
const { setHttpFetchTransport } = await import("../../src/utils/http-transport");
const { App } = await import("../../src/app");
const { createAppServices } = await import("../../src/core/app-services");
const { getLoadablePlugins } = await import("../../src/plugins/catalog");
const { loadExternalPlugin } = await import("../../src/plugins/loader");
const { getSharedRegistry } = await import("../../src/plugins/registry/shared");
const { ScrollBoxRenderable } = await import("@opentui/core");
const { apiClient, setCloudApiFetchTransport } = await import("../../src/api-client");
const { createTestJobsSummary } = await import("../../src/test-support/jobs");
const { debugLog } = await import("../../src/utils/debug-log");

type LoadedPlugin = NonNullable<Awaited<ReturnType<typeof loadExternalPlugin>>>;

/**
 * The registry's plugins that are not built in, loaded as the terminal loads an installed plugin,
 * and their functions: a template's shortcut, or a pane with none.
 */
async function registryPlugins(): Promise<{ loaded: LoadedPlugin[]; entries: SweepEntry[] }> {
  const builtInIds = new Set(getLoadablePlugins([]).map((plugin) => plugin.id));
  const builtInPanes = new Set(builtInCatalog.map((entry) => entry.paneId));
  const loaded: LoadedPlugin[] = [];
  const entries: SweepEntry[] = [];
  for (const dir of await registryPluginDirs()) {
    const result = await loadExternalPlugin(dir, "tui");
    if (!result || result.error) { console.warn(`Left out ${dir}: ${result?.error ?? "not a plugin"}`); continue; }
    if (builtInIds.has(result.plugin.id)) continue;
    loaded.push(result);
    const { plugin } = result;
    const templated = new Set<string>();
    for (const template of plugin.paneTemplates ?? []) {
      if (templated.has(template.paneId) || builtInPanes.has(template.paneId)) continue;
      templated.add(template.paneId);
      entries.push({ token: template.shortcut?.prefix ?? template.id, paneId: template.paneId, argKind: template.shortcut?.argKind ?? null, plugin: plugin.id });
    }
    for (const pane of plugin.panes ?? []) {
      if (!templated.has(pane.id) && !builtInPanes.has(pane.id)) entries.push({ token: pane.id, paneId: pane.id, plugin: plugin.id });
    }
  }
  return { loaded, entries };
}

const registry = wantsRegistry
  ? await registryPlugins()
  : { loaded: [] as LoadedPlugin[], entries: [] as SweepEntry[] };
const registryIds = new Set(registry.loaded.map((entry) => entry.plugin.id));
const available = [...builtInCatalog, ...registry.entries];
const inThisShard = available.filter(inShard);
const catalog = jobCount > 1 ? dealOut(inThisShard, jobCount, "terminal")[job]! : inThisShard;
// The last of a shard's processes, which is dealt to last.
const checksHiring = job === jobCount - 1 && shardOf("JOBS", shardCount) === shardIndex && (!only || only.includes("JOBS"));
if (args.includes("--list")) {
  for (const entry of catalog) console.log(`${entry.token}\t${entry.paneId}\t${entry.plugin ?? ""}`);
  app.stop();
  process.exit(0);
}
// A shard --only leaves empty.
if (!catalog.length && !checksHiring && process.env.TERMINAL_REACH_OUTCOME) {
  app.stop();
  await Bun.write(process.env.TERMINAL_REACH_OUTCOME, JSON.stringify({ results: [], unopened: [], pluginRenderWarnings: [], hiringFailures: [] } satisfies Outcome));
  process.exit(0);
}

const realFetch = globalThis.fetch;
setHttpFetchTransport(async (url, init) => {
  if (url.startsWith(app.url)) return realFetch(url, init);
  if ((init?.method ?? "GET").toUpperCase() !== "GET") return new Response("Refused in the sweep", { status: 503 });
  const answer = await replay.read(`PROXY ${url}`, async () => {
    const response = await realFetch(url, { signal: AbortSignal.timeout(45_000) });
    const headers: Record<string, string> = {};
    response.headers.forEach((value, name) => { if (name !== "set-cookie") headers[name] = value; });
    const wrapped = { status: response.status, statusText: response.statusText, headers, body: await response.text() };
    return { status: 200, type: "application/json", bytes: new TextEncoder().encode(JSON.stringify(wrapped)) };
  });
  if (answer.status !== 200) return new Response(answer.bytes, { status: answer.status });
  const wrapped = JSON.parse(new TextDecoder().decode(answer.bytes)) as { status: number; statusText: string; headers: Record<string, string>; body: string };
  return new Response(wrapped.body, { status: wrapped.status, statusText: wrapped.statusText, headers: wrapped.headers });
});

type Handle = (request: Record<string, unknown>) => Promise<{ ok: boolean; data?: any; error?: unknown }>;
let handle: Handle | null = null;
const setup = await createTestRenderer({ width, height });
const ui = createOpenTuiTestRoot(setup.renderer);
ui.render(
  <App
    config={config}
    servicesFactory={createAppServices}
    externalPlugins={registry.loaded}
    plugins={getLoadablePlugins(registry.loaded)}
    cliLaunchRequest={null}
    remoteControlAdapter={{
      terminalDevice: { kind: "tui", name: "terminal-reach" },
      startServer: ({ handle: remote }) => {
        handle = remote as unknown as Handle;
        return () => { handle = null; };
      },
    }}
  />,
);

const SPINNER = /[⠀-⣿◐◓◑◒|/\\-]/g;
/** Frames until nothing but a spinner has changed for `quietMs`, at most `maxMs`. */
async function settle(quietMs = offline ? 300 : 700, maxMs = offline ? 5_000 : 9_000): Promise<string> {
  const started = performance.now();
  let last = "";
  let quietFrom = started;
  for (;;) {
    await setup.renderOnce();
    await Bun.sleep(40);
    const frame = setup.captureCharFrame().replace(SPINNER, " ");
    const at = performance.now();
    if (frame !== last) { last = frame; quietFrom = at; }
    else if (at - quietFrom >= quietMs) return setup.captureCharFrame();
    if (at - started >= maxMs) return setup.captureCharFrame();
  }
}

const trace = process.env.TERMINAL_REACH_TRACE ? (step: string) => console.log(`  ${Math.round(performance.now())} ${step}`) : () => {};

async function call(operation: string, input: Record<string, unknown> = {}): Promise<any> {
  const response = await handle!({ type: "call", operation, input });
  if (!response.ok) throw new Error(`${operation}: ${JSON.stringify(response.error)}`);
  return response.data;
}

async function get(resource: string): Promise<any> {
  const response = await handle!({ type: "get", resource });
  if (!response.ok) throw new Error(`${resource}: ${JSON.stringify(response.error)}`);
  return response.data;
}

async function setLayout(layout: Record<string, unknown>): Promise<void> {
  const patch = Object.entries(layout).map(([key, value]) => ({ op: "replace", path: `/${key}`, value }));
  const response = await handle!({ type: "patch", resource: "app://layout/current", patch });
  if (!response.ok) throw new Error(`layout: ${JSON.stringify(response.error)}`);
}

const EMPTY = { dockRoot: null, instances: [], floating: [], detached: [] };

/** Closes what the last view left open over the layout (a sign-in dialog, the command bar). */
async function closeOverlays(): Promise<void> {
  for (let press = 0; press < 3; press += 1) {
    setup.mockInput.pressEscape();
    await settle(60, 400);
  }
}

/** Fails a function that hangs, so the sweep goes on to the next. */
function withDeadline<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took over ${ms / 1000} s`)), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** The pane the function opens through the command bar, as the app keeps it. */
async function discover(entry: CatalogEntry): Promise<Record<string, unknown> | null> {
  trace(`discover ${entry.token}`);
  await setLayout(EMPTY);
  await closeOverlays();
  await settle(150, 1_500);
  await setup.mockInput.pressKey("p", { ctrl: true });
  await settle(100, 1_000);
  trace("typing");
  await setup.mockInput.typeText(`${entry.token} ${argument(entry)}`.trim());
  await settle(150, 2_000);
  trace("enter");
  setup.mockInput.pressEnter();
  await settle(200, 2_500);
  trace("layout");
  const layout = await get("app://layout/current");
  const instances = (layout?.instances ?? []) as Array<Record<string, unknown>>;
  const instance = instances.find((item) => item.paneId === entry.paneId);
  if (!instance) return null;
  const { placementMemory: _memory, ...rest } = instance;
  return rest;
}

let opened = 0;
/**
 * The pane docked alone and focused, under an id of its own each time, so it
 * starts with nothing it kept before (a tab, an open detail). Returns the id.
 */
async function openAlone(instance: Record<string, unknown>): Promise<string> {
  const paneType = instance.paneId as string;
  if (!getSharedRegistry()?.panes.has(paneType)) throw new Error(`Pane ${paneType} is not registered`);
  const id = `${instance.instanceId as string}-r${++opened}`;
  startedAt = RealDate.now();
  await setLayout(EMPTY);
  await settle(60, 600);
  trace(`open ${id}`);
  await setLayout({ dockRoot: { kind: "pane", instanceId: id }, instances: [{ ...instance, instanceId: id }], floating: [], detached: [] });
  const focused = await call("pane.focus", { paneId: id });
  if (focused?.focusedPaneId !== id || !focused.dockedPaneIds?.includes(id)) throw new Error(`Pane ${paneType} did not open docked and focused`);
  trace("focused");
  await settle();
  return id;
}

function measure(): ViewResult["unreachable"] {
  return findUnreachableContent(setup.renderer.root, height);
}

interface TabsNode { id: string; paneId?: string; metadata?: { activeValue?: string; tabs?: Array<{ label: string; value: string; disabled: boolean }> } }

async function tabsOf(paneId: string): Promise<TabsNode[]> {
  const snapshot = await get("app://snapshot/full");
  const nodes = (snapshot?.ui ?? []) as Array<TabsNode & { role: string }>;
  return nodes.filter((node) => node.role === "tabs" && node.paneId === paneId);
}

/** The scroll box the pane keys move: the largest one showing, as `PaneKeyboardScrollController` picks it. */
function largestScrollBox(): InstanceType<typeof ScrollBoxRenderable> | null {
  let best: InstanceType<typeof ScrollBoxRenderable> | null = null;
  const visit = (node: { visible: boolean; width: number; height: number; getChildren(): any[] }) => {
    if (!node.visible || node.width <= 0 || node.height <= 0) return;
    if (node instanceof ScrollBoxRenderable && node.viewport.height > 0) {
      if (!best || node.viewport.width * node.viewport.height > best.viewport.width * best.viewport.height) best = node;
    }
    for (const child of node.getChildren()) visit(child);
  };
  visit(setup.renderer.root);
  return best;
}

const HIRING_TABS = [["1", "Roles"], ["2", "Locations"], ["3", "Seniority"], ["4", "Pay"]] as const;

/**
 * A Hiring company on invented data, opened from the coverage table docked alone: each tab shows all of what
 * it holds, and one taller than the pane scrolls to its end with End and back
 * with Home, and to its end with the wheel. Returns what failed.
 */
async function checkHiringCompany(): Promise<string[]> {
  const summary = createTestJobsSummary();
  apiClient.setSessionToken("terminal-reach-session");
  apiClient.restoreCachedUser({
    id: "terminal-reach", name: "Sweep", email: "sweep@example.invalid", emailVerified: true, plan: "pro", effectivePlan: "pro",
  } as never);
  setCloudApiFetchTransport(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/cloud/jobs")) {
      const { ticker, companyName, openCount, coverage, change30d, posted30d, new7d } = summary;
      return Response.json({
        asOf: coverage.lastCollectedAt, covered: 1, total: 1,
        movers: [{ ticker, companyName, openCount, employeeCount: coverage.employeeCount, change30d, posted30d, new7d, topFunction: "Engineering", topCountry: { code: "US", share: 0.32 } }],
      });
    }
    if (/\/jobs\/[^/]+\/postings/.test(path)) return Response.json({ postings: [], total: summary.recent.length });
    if (/\/jobs\/[^/]+$/.test(path)) return Response.json(summary);
    trace(`not in the sweep: ${String(url)}`);
    return Response.json({ message: "Not in the sweep" }, { status: 404 });
  });
  const failures: string[] = [];
  const scrolled: string[] = [];
  try {
    const instance = { instanceId: "jobs:ACME", paneId: "jobs", title: "JOBS ACME", binding: { kind: "fixed", symbol: summary.ticker, instrument: null } };
    for (const [key, tab] of HIRING_TABS) {
      // The coverage table, with the company on its one row: Enter opens it.
      const paneId = await openAlone(instance);
      setup.mockInput.pressEnter();
      await settle();
      await setup.mockInput.pressKey(key);
      await settle();
      const view = `company ${tab}`;
      const strip = (await tabsOf(paneId)).find((node) => node.metadata?.tabs?.some((entry) => entry.label === tab));
      if (!strip || strip.metadata?.tabs?.find((entry) => entry.label === tab)?.value !== strip.metadata?.activeValue) {
        failures.push(`JOBS ${view}: the tab did not open`);
        await saveFrame("JOBS", `${view} not open`);
        continue;
      }
      await record("JOBS", "jobs", view);
      const box = largestScrollBox();
      if (!box || box.scrollHeight <= box.viewport.height) continue;
      scrolled.push(tab);
      const end = box.scrollHeight - box.viewport.height;
      await setup.mockInput.pressKey("END");
      await settle(200, 2_000);
      if (box.scrollTop < end) failures.push(`JOBS ${view}: End stopped ${end - box.scrollTop} rows short of the end`);
      await saveFrame("JOBS", `${view} end`);
      await setup.mockInput.pressKey("HOME");
      await settle(200, 2_000);
      if (box.scrollTop !== 0) failures.push(`JOBS ${view}: Home left it ${box.scrollTop} rows down`);
      const x = box.viewport.x + Math.floor(box.viewport.width / 2);
      const y = box.viewport.y + Math.floor(box.viewport.height / 2);
      for (let turn = 0; turn < 3 * box.scrollHeight && box.scrollTop < end; turn += 1) await setup.mockMouse.scroll(x, y, "down");
      await settle(200, 2_000);
      if (box.scrollTop < end) failures.push(`JOBS ${view}: the wheel stopped ${end - box.scrollTop} rows short of the end`);
    }
    // The fixture is there to be taller than the pane where it was cut off.
    if (!scrolled.includes("Seniority")) failures.push(`JOBS company Seniority: fit the pane at ${width}x${height}, so its scrolling was not checked`);
  } finally {
    setCloudApiFetchTransport(null);
    apiClient.setSessionToken(null);
  }
  return failures;
}

await mkdir(out, { recursive: true });
const resultsFile = join(out, `results-${part}.jsonl`);
await rm(resultsFile, { force: true });
const results: ViewResult[] = [];
const availableTokens = new Set<string>([...available.map((entry) => entry.token), ...SHELL_VIEW_IDS]);
const unopened = (only ?? []).filter((token) => !availableTokens.has(token)).map((token) => `${token} (not in the function catalog)`);
const pluginRenderWarnings: string[] = [];
const hiringFailures: string[] = [];
const frameDir = join(out, "frames");
if (shardCount === 1 && jobCount === 1) await rm(frameDir, { recursive: true, force: true });
await mkdir(frameDir, { recursive: true });

async function saveFrame(token: string, view: string): Promise<void> {
  await Bun.write(join(frameDir, `${token}--${view.replace(/[^a-z0-9]+/gi, "-")}.txt`), setup.captureCharFrame());
}

async function record(token: string, paneId: string, view: string, plugin?: string): Promise<void> {
  const result: ViewResult = { token, paneId, ...(plugin ? { plugin } : {}), view, unreachable: measure() };
  results.push(result);
  await appendFile(resultsFile, `${JSON.stringify(result)}\n`);
  await saveFrame(token, view);
}

try {
  await settle(800, 15_000);
  if (!handle) throw new Error("The app did not start its remote control.");
  for (const entry of catalog) {
    const started = performance.now();
    const renderErrors: ReturnType<typeof debugLog.getEntries> = [];
    const unsubscribe = debugLog.subscribe((log) => { if (log.level === "error") renderErrors.push(log); });
    const renderFailed = () => {
      const failure = terminalRenderFailure(entry, renderErrors);
      if (!failure) return false;
      if (!failure.warning) throw new Error(failure.message);
      pluginRenderWarnings.push(`${entry.token} (${entry.plugin}): ${failure.message}`);
      return true;
    };
    const recordView = async (view: string, instanceId: string): Promise<boolean> => {
      let plugin = entry.plugin;
      if (!plugin && registryIds.size && entry.paneId === "ticker-research") {
        for (const node of await tabsOf(instanceId)) {
          const owner = researchTabOwner(entry.paneId, node.metadata?.activeValue, (id) => getSharedRegistry()?.getTickerResearchTabPluginId(id));
          if (owner && registryIds.has(owner)) { plugin = owner; break; }
        }
      }
      if (renderFailed()) return false;
      await record(entry.token, entry.paneId, view, plugin);
      return true;
    };
    const visit = async () => {
      // A second try: the first function after start can meet a command bar still loading its list.
      // One the command bar does not open (no command of its own, an argument it needs) opens as
      // the pane alone with its default settings, as the UI audit opens it.
      const instance = (await discover(entry)) ?? (await discover(entry)) ?? terminalFallbackInstance(entry);
      await closeOverlays();
      const instanceId = await openAlone(instance);
      if (!await recordView("root", instanceId)) return;
      const before = setup.captureCharFrame();
      setup.mockInput.pressEnter();
      const after = await settle();
      if (after !== before && !await recordView("detail", instanceId)) return;
      // What Enter opened over the layout (a sign-in dialog) would sit over every tab.
      await closeOverlays();
      const rootId = await openAlone(instance);
      if (renderFailed()) return;
      for (const node of await tabsOf(rootId)) {
        const tabs = (node.metadata?.tabs ?? []).filter((tab) => !tab.disabled);
        for (const tab of tabs) {
          if (tab.value === node.metadata?.activeValue) continue;
          const paneId = await openAlone(instance);
          if (renderFailed()) return;
          const fresh = (await tabsOf(paneId)).find((candidate) => JSON.stringify(candidate.metadata?.tabs) === JSON.stringify(node.metadata?.tabs));
          if (!fresh) continue;
          await call("ui.invoke", { nodeId: fresh.id, action: "select", input: tab.value });
          await settle();
          if (!await recordView(`tab ${tab.label}`, paneId)) return;
        }
      }
    };
    try {
      await withDeadline(visit(), 240_000, entry.token);
    } catch (error) {
      unopened.push(`${entry.token} (${error instanceof Error ? error.message : String(error)})`);
    } finally {
      unsubscribe();
    }
    console.log(`${entry.token}: ${results.filter((result) => result.token === entry.token).length} views in ${Math.round((performance.now() - started) / 1000)}s`);
  }
  // Last, as signing in changes what other functions draw.
  if (checksHiring) hiringFailures.push(...await checkHiringCompany());
} finally {
  setup.renderer.destroy();
  app.stop();
}

// Run as one of --jobs, the parent reports for all of them.
if (process.env.TERMINAL_REACH_OUTCOME) {
  await Bun.write(process.env.TERMINAL_REACH_OUTCOME, JSON.stringify({ results, unopened, pluginRenderWarnings, hiringFailures } satisfies Outcome));
  process.exit(0);
}
process.exit(await report({ results, unopened, pluginRenderWarnings, hiringFailures }));
