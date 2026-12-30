/**
 *   bun scripts/desktop-measure/update-in-place.ts --app <installed app> --release <artifacts> --out <dir> [--setup <installer>]
 *
 * An installed desktop app updated in the app the way a user updates it, from
 * a copy of the release served on this machine:
 *
 * 1. On macOS and Linux the installed build (an earlier release, built with
 *    Electrobun 1) finds the release in --release (this build's artifacts),
 *    downloads it, and the command bar's "Update ready, restart to apply"
 *    restarts it into this build, in the same place. On Windows this build is
 *    installed already (scripts/verify-windows-update.ps1 checks that step).
 * 2. This build updates the same way to a newer one (the same build under
 *    another hash and the next patch version, with a file of its own).
 * 3. A newer one is ready and the app is closed instead: it is installed, and
 *    the app stays closed until it is opened, as the new version. macOS closes
 *    it with the quit the Dock and a log out send. There an app this user may
 *    not write is updated too: one its owner locked, whose old copy goes, and
 *    one that is root's, whose old copy stays and is the only one ever to.
 * 4. Closed while a terminal session runs from its folder, the app keeps its
 *    version. Windows then installs the update as the app opens, before its
 *    window; elsewhere the next quit does.
 * 5. The install is cut off partway: on Windows between its two moves, with
 *    what puts the old app back at the next sign-in, and elsewhere while the
 *    update is unpacked. The app opens again on the version it had.
 * 6. On Windows, with --setup: the app is closed with an update ready and the
 *    setup run at once, so both replace the app's files. A whole app is left.
 *
 * `--app` is the installed app: `/Applications/Gloom.app` on macOS, elsewhere
 * the `app` folder Electrobun's updater keeps it in, under
 * `~/.local/share/<identifier>/<channel>` or `%LOCALAPPDATA%`. It seeds the
 * config in ~/.gloomberb and changes the installed app, so it runs only on a
 * CI machine. The command bar is driven through the app's remote control.
 * Writes what it saw, step by step, and how long closing and opening the app
 * took, to <out>/update-in-place.json.
 */
import { existsSync, mkdirSync, readdirSync, readlinkSync, rmdirSync } from "fs";
import { cp, mkdir, readFile, rm, writeFile } from "fs/promises";
import { homedir } from "os";
import { basename, dirname, join, resolve } from "path";
import { checkUpdateDownload } from "./update-download";

const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

const appPath = option("--app");
const releaseDir = option("--release");
const outDir = resolve(option("--out") ?? "update-in-place");
if (!appPath || !releaseDir) throw new Error("Usage: update-in-place.ts --app <installed app> --release <artifacts> --out <dir>");
if (process.env.GITHUB_ACTIONS !== "true") {
  console.error("Skipping the in-app update of an installed app outside CI.");
  process.exit(0);
}

await checkUpdateDownload();

const mac = process.platform === "darwin";
const windows = process.platform === "win32";
const platform = mac ? "macos" : windows ? "win" : "linux";
const arch = process.arch === "arm64" ? "arm64" : "x64";
const prefix = `stable-${platform}-${arch}`;
const resources = mac ? join(appPath, "Contents", "Resources") : join(appPath, "Resources");
const bin = mac ? join(appPath, "Contents", "MacOS") : join(appPath, "bin");
const launcher = join(bin, windows ? "launcher.exe" : "launcher");
const runtime = join(bin, windows ? "bun.exe" : "bun");
const identifier = "com.vincelwt.gloomberb";
const dataHome = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
const channelRoot = mac
  ? join(homedir(), "Library", "Application Support", identifier, "stable")
  : join(windows ? process.env.LOCALAPPDATA! : dataHome, identifier, "stable");
/** Where an update is unpacked and its record kept (src/renderers/electrobun/bun/desktop/update-install.ts). */
const updates = join(channelRoot, "self-extraction");
const work = join(homedir(), ".cache", "gloom-smoke", "update-in-place");
const served = join(work, "release");
const configHome = join(homedir(), ".gloomberb");

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const steps: Array<Record<string, unknown>> = [];
function log(message: string): void {
  console.error(`[update ${new Date().toISOString().slice(11, 23)}] ${message}`);
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")) as T;
  } catch {
    return null;
  }
}

interface Build { version?: string; hash?: string; electrobun?: string | null }

async function installedBuild(): Promise<Build> {
  const version = await readJson<{ version?: string; hash?: string }>(join(resources, "version.json"));
  const build = await readJson<{ electrobunVersion?: string }>(join(resources, "build.json"));
  return { version: version?.version, hash: version?.hash, electrobun: build?.electrobunVersion ?? null };
}

// Git's tar comes first on a Windows runner's PATH, and takes `C:` for a host.
const tar = windows ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

/** A release this build updates to: another hash and version than its own. */
interface NewerBuild { hash: string; version: string }

async function setUpdateSource(versionJson: string, baseUrl: string, newer?: NewerBuild): Promise<void> {
  const info = await readJson<Record<string, unknown>>(versionJson);
  if (!info) throw new Error(`No version.json at ${versionJson}`);
  await writeFile(versionJson, JSON.stringify({ ...info, baseUrl, ...newer }));
}

/** The patch release `steps` after `version`: the stable channel only takes a newer release. */
function newerVersion(version: string, steps: number): string {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) throw new Error(`This build's version, "${version}", is not major.minor.patch`);
  return `${match[1]}.${match[2]}.${Number(match[3]) + steps}`;
}

function run(command: string[], cwd?: string): string {
  const result = Bun.spawnSync(command, { cwd, stdout: "pipe", stderr: "pipe" });
  if (!result.success) throw new Error(`${command.join(" ")}: ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}

function powershell(script: string): string {
  return run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script]);
}

/** The app's processes: whatever runs from inside it. */
function appProcesses(): Array<{ pid: number; path: string }> {
  if (windows) {
    const listed = powershell(`Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith('${resolve(appPath!)}\\', [StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { "$($_.Id) $($_.Path)" }`);
    return listed.split(/\r?\n/).flatMap((line) => {
      const match = /^(\d+) (.+)$/.exec(line.trim());
      return match ? [{ pid: Number(match[1]), path: match[2]! }] : [];
    });
  }
  const root = `${resolve(appPath!)}/`;
  if (!mac) {
    return readdirSync("/proc").flatMap((entry) => {
      if (!/^\d+$/.test(entry)) return [];
      try {
        const path = readlinkSync(join("/proc", entry, "exe"));
        return path.startsWith(root) ? [{ pid: Number(entry), path }] : [];
      } catch {
        return [];
      }
    });
  }
  return run(["ps", "-axo", "pid=,comm="]).split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) return [];
    const path = match[2]!.trim();
    return path.startsWith(root) ? [{ pid: Number(match[1]), path }] : [];
  });
}

async function waitUntil(seconds: number, condition: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await sleep(1000);
  }
  return Boolean(await condition());
}

async function stopApp(): Promise<void> {
  for (const { pid } of appProcesses()) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
  await waitUntil(20, () => appProcesses().length === 0);
}

function openApp(label: string): void {
  Bun.spawn([launcher], {
    cwd: resolve(launcher, ".."),
    env: { ...process.env, ELECTROBUN_CONSOLE: "1", GLOOMBERB_NO_TELEMETRY: "1", DO_NOT_TRACK: "1" },
    stdout: Bun.file(join(outDir, `${label}.out.txt`)),
    stderr: Bun.file(join(outDir, `${label}.err.txt`)),
  }).unref();
}

/** A request to the app's remote control, which writes where it listens into its data folder. */
async function remoteControl(request: Record<string, unknown>): Promise<{ ok?: boolean; error?: { message?: string } } | null> {
  const endpoint = await readJson<{ port: number; token: string }>(join(work, "data", "remote-control.desktop.json"));
  if (!endpoint) return null;
  const response = await fetch(`http://127.0.0.1:${endpoint.port}/rpc`, {
    method: "POST",
    headers: { authorization: `Bearer ${endpoint.token}`, "content-type": "application/json" },
    body: JSON.stringify(request),
  });
  return await response.json() as { ok?: boolean; error?: { message?: string } };
}

/**
 * Restarts the app into the downloaded update as a person does from the
 * command bar: "update" finds Check for Updates, which reads "Update ready,
 * restart to apply" once the download is in, and Enter restarts. Through the
 * app's remote control rather than keys: a runner's macOS takes no synthetic
 * keys without an accessibility grant.
 */
async function askForRestart(): Promise<void> {
  try {
    const opened = await remoteControl({ type: "call", operation: "app.openCommandBar", input: { query: "update" } });
    if (!opened) {
      log("restart: no remote control yet");
      return;
    }
    const activated = await remoteControl({ type: "call", operation: "commandBar.activateResult", input: { label: "Update ready, restart to apply" } });
    log(`restart: ${activated?.ok ? "asked" : `not yet (${activated?.error?.message ?? opened.error?.message ?? "no answer"})`}`);
  } catch (error) {
    // The app quitting for the restart cuts the request off.
    log(`restart: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The update this build has unpacked and waiting. An earlier release leaves only its archive. */
async function waitingUpdate(): Promise<{ hash?: string; folder?: string } | null> {
  return readJson<{ hash?: string; folder?: string }>(join(updates, "gloom-update.json"));
}

async function waitForUpdate(hash: string, label: string): Promise<void> {
  if (!await waitUntil(300, async () => (await waitingUpdate())?.hash === hash)) {
    throw new Error(`${label}: the app did not get the update ready in ${updates}, which holds ${existsSync(updates) ? readdirSync(updates).join(", ") : "nothing"}`);
  }
}

/** Waits for the download of `hash`, then asks for the restart until the app that ran quits for it. */
async function restartIntoUpdate(hash: string, label: string): Promise<void> {
  const downloaded = join(updates, `${hash}.tar`);
  if (!await waitUntil(300, async () => existsSync(downloaded) || (await waitingUpdate())?.hash === hash)) {
    throw new Error(`${label}: the app did not download the update into ${downloaded}`);
  }
  const before = appProcesses().map(({ pid }) => pid);
  if (before.length === 0) throw new Error(`${label}: the app is not running before U`);
  const alive = () => before.filter((pid) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  for (let attempt = 0; attempt < 30 && alive().length === before.length; attempt += 1) {
    await askForRestart();
    await waitUntil(5, () => alive().length < before.length);
  }
  if (alive().length === before.length) throw new Error(`${label}: the app did not restart into the downloaded update`);
  log(`${label}: the app quits for the restart`);
}

let releases = 0;

/** Serves this build, or with `hash` a newer one than any before it. */
async function writeRelease(hash?: string): Promise<string> {
  await rm(served, { recursive: true, force: true });
  await mkdir(served, { recursive: true });
  const manifest = await readJson<Record<string, unknown> & { hash: string; version: string; artifact?: { file?: string } }>(join(releaseDir!, `${prefix}-update.json`));
  if (!manifest) throw new Error(`No ${prefix}-update.json in ${releaseDir}`);
  // Electrobun 2 installs it only when the archive's version.json names the manifest's version and hash.
  const newer = hash ? { hash, version: newerVersion(manifest.version, releases += 1) } : undefined;
  const archive = manifest.artifact?.file ?? `${prefix}-Gloom${mac ? ".app" : ""}.tar.zst`;
  const unpacked = join(work, "release-build");
  await rm(unpacked, { recursive: true, force: true });
  await mkdir(unpacked, { recursive: true });
  await writeFile(join(work, "release.tar"), Bun.zstdDecompressSync(await Bun.file(join(releaseDir!, archive)).bytes()));
  run([tar, "-xf", join(work, "release.tar"), "-C", unpacked]);
  const top = readdirSync(unpacked);
  if (top.length !== 1) throw new Error(`${archive} should hold one folder; it holds ${top.join(", ")}`);
  const buildResources = mac ? join(unpacked, top[0]!, "Contents", "Resources") : join(unpacked, top[0]!, "Resources");
  await setUpdateSource(join(buildResources, "version.json"), baseUrl, newer);
  if (hash) await writeFile(join(buildResources, "verify-added-by-update.txt"), "added by the update\n");
  run([tar, "-cf", join(work, "release.tar"), "-C", unpacked, top[0]!], undefined);
  await writeFile(join(served, archive), Bun.zstdCompressSync(await Bun.file(join(work, "release.tar")).bytes(), { level: 3 }));
  await rm(unpacked, { recursive: true, force: true });
  await writeFile(join(served, `${prefix}-update.json`), JSON.stringify({ ...manifest, ...newer }));
  // The earlier release's patch to this build, as the release carries it.
  if (!hash) {
    for (const name of readdirSync(releaseDir!)) {
      if (name.startsWith(`${prefix}-`) && name.endsWith(".patch")) await cp(join(releaseDir!, name), join(served, name));
    }
  }
  return hash ?? manifest.hash;
}

const requests: string[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const name = decodeURIComponent(new URL(request.url).pathname.slice(1));
    const file = Bun.file(join(served, name));
    const found = !name.includes("/") && !name.includes("..") && await file.exists();
    requests.push(`${new Date().toISOString()} ${request.method} /${name} ${found ? 200 : 404}`);
    return found ? new Response(file) : new Response("", { status: 404 });
  },
});
const baseUrl = `http://127.0.0.1:${server.port}`;

async function seedConfig(): Promise<void> {
  if (existsSync(configHome)) throw new Error(`Refusing to overwrite the config in ${configHome}`);
  const dataDir = join(work, "data");
  await mkdir(dataDir, { recursive: true });
  await mkdir(configHome, { recursive: true });
  await writeFile(join(configHome, "config.json"), JSON.stringify({ dataDir }));
  const { EXTRACTED_PLUGINS } = await import("../../src/plugins/extracted-plugins");
  await writeFile(join(dataDir, "config.json"), JSON.stringify({
    dataDir,
    onboardingComplete: true,
    // Plugin restoration has its own tests and must not add network installs here.
    seededPlugins: EXTRACTED_PLUGINS.map((plugin) => plugin.id),
    telemetry: { crashReports: false, usage: false },
  }));
}

async function step(label: string, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const state = {
    label,
    build: await installedBuild(),
    running: appProcesses().map(({ path }) => path),
    installRecords: existsSync(join(channelRoot, ".electrobun-uninstall.json")) && existsSync(join(channelRoot, "uninstall")),
    ...extra,
  };
  steps.push(state);
  log(`${label}: ${JSON.stringify(state)}`);
  return state;
}

const timings: Record<string, number[]> = {};
function time(what: string, ms: number): number {
  (timings[what] ??= []).push(Math.round(ms));
  return Math.round(ms);
}

const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

async function pollUntil(seconds: number, condition: () => boolean): Promise<boolean> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline && !condition()) await sleep(10);
  return condition();
}

/** Opens the app and waits for its window to have its data, which is when its remote control answers. */
async function open(label: string, what = "open"): Promise<void> {
  const endpoint = join(work, "data", "remote-control.desktop.json");
  await rm(endpoint, { force: true });
  const from = performance.now();
  openApp(label);
  if (!await pollUntil(120, () => existsSync(endpoint))) throw new Error(`${label}: the app did not open its window`);
  log(`${label}: open after ${time(what, performance.now() - from)} ms`);
}

/** The terminal session this check runs from the app's folder, which is not the app. */
let sessionPid = 0;

function runningApp(): { pid: number } {
  const app = appProcesses().find(({ pid, path }) => pid !== sessionPid && resolve(path).toLowerCase() === resolve(runtime).toLowerCase());
  if (!app) throw new Error("The app is not running");
  return app;
}

/**
 * Sends the Mac app the quit event the Dock and a log out send, the way one app
 * may ask another to quit: `osascript` telling it to would take a permission a
 * runner cannot give.
 */
function sendQuitEvent(): void {
  const pids = JSON.stringify(appProcesses().map(({ pid }) => pid));
  const script = `ObjC.import("AppKit");
    const apps = ${pids}.map((pid) => $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid)).filter((app) => !app.isNil() && Number(app.activationPolicy) === 0);
    apps.length === 1 ? String(apps[0].terminate) : apps.length + " apps to quit";`;
  const answer = run(["/usr/bin/osascript", "-l", "JavaScript", "-e", script]).trim();
  if (answer !== "true") throw new Error(`The app did not take the quit event: ${answer}`);
}

/**
 * Closes the app as a user does, and waits for it to end: with its window's
 * close button on Windows and Linux, and on macOS with a signal, which ends in
 * the same quit as the event `sendQuitEvent` sends (`how` "event").
 */
async function close(label: string, what = "close", how: "signal" | "event" = "signal"): Promise<void> {
  const app = runningApp();
  let from = Date.now();
  if (windows) {
    from = Number(powershell(`$App = Get-Process -Id ${app.pid}; $At = [DateTimeOffset]::Now.ToUnixTimeMilliseconds(); if (-not $App.CloseMainWindow()) { throw 'no window to close' }; $At`).trim());
  } else if (mac && how === "event") {
    sendQuitEvent();
  } else if (mac) {
    process.kill(app.pid, "SIGTERM");
  } else {
    run(["wmctrl", "-c", "Gloom"]);
  }
  if (!await pollUntil(60, () => gone(app.pid))) throw new Error(`${label}: the app did not end after its window was closed`);
  log(`${label}: ended after ${time(what, Date.now() - from)} ms`);
}

/** The app is at `hash` within a minute, and still closed after ten seconds more. */
async function installedWhileClosed(hash: string, label: string): Promise<void> {
  const from = Date.now();
  if (!await waitUntil(60, async () => (await installedBuild()).hash === hash)) {
    throw new Error(`${label}: closing the app should have installed ${hash}; ${await helperLog()}`);
  }
  log(`${label}: installed ${Date.now() - from} ms after it ended, or sooner`);
  await sleep(10_000);
  const running = appProcesses();
  await step(label);
  if (running.length) throw new Error(`${label}: the app opened by itself: ${running.map(({ path }) => path).join(", ")}`);
}

async function helperLog(): Promise<string> {
  const steps = await readFile(join(updates, "gloom-update.log"), "utf8").catch(() => "none");
  return `the update folder holds ${readdirSync(updates).join(", ")}; the Windows helper wrote: ${steps.trim().replaceAll("\n", "; ")}`;
}

/** The open app runs `hash`, and nothing of the install is left. */
async function runsUpdated(hash: string, label: string): Promise<void> {
  const build = await installedBuild();
  const settled = await waitUntil(60, () => !existsSync(join(updates, "gloom-update.json")) && !readdirSync(updates).some((name) => /^(?:update|previous)-/.test(name)));
  await step(label);
  if (build.hash !== hash || !existsSync(join(resources, "verify-added-by-update.txt"))) throw new Error(`${label}: the app should run ${hash}; it is ${build.hash}; ${await helperLog()}`);
  if (!settled) throw new Error(`${label}: the install left something behind; ${await helperLog()}`);
}

/** A program that runs from the app's folder, as the `gloom` command does. */
function terminalSession(): { stop(): Promise<void> } {
  const session = Bun.spawn([runtime, "-e", "setTimeout(() => {}, 600000)"], { cwd: homedir(), stdio: ["ignore", "ignore", "ignore"] });
  sessionPid = session.pid;
  return { stop: async () => { session.kill(); await session.exited; } };
}

/** What an update unpacked beside the Mac app leaves there: the old version, until it is deleted. */
const besideTheApp = (): string[] => readdirSync(dirname(resolve(appPath!))).filter((name) => name.startsWith(`.${basename(appPath!)}.update-`));

/** Closes the app into an update that has to be unpacked beside it, and counts the old copies that leaves. */
async function updateBesideTheApp(hash: string, label: string, leaves: number): Promise<void> {
  await writeRelease(hash);
  await open(`${label}-start`);
  await waitForUpdate(hash, label);
  const folder = (await waitingUpdate())?.folder ?? "";
  if (dirname(folder) !== dirname(resolve(appPath!))) throw new Error(`${label}: the update should be unpacked beside the app, not in ${folder}`);
  await sleep(3_000);
  await close(label, "close that installs");
  await installedWhileClosed(hash, `${label}-closed`);
  await open(`${label}-opened`, "open after an install");
  await runsUpdated(hash, `${label}-opened`);
  if (!await waitUntil(30, () => besideTheApp().length === leaves)) throw new Error(`${label}: ${leaves} old copies should be left beside the app, not ${besideTheApp().join(", ") || "none"}`);
}

/** An app this user may not write: locked by its owner, then root's as an administrator or device management leaves it. */
async function updateAppsThatTakeNoChanges(): Promise<void> {
  const app = resolve(appPath!);
  await close("opened");
  run(["/bin/chmod", "-R", "a-w", app]);
  await updateBesideTheApp("verifylocked1", "locked", 0);

  await close("locked-opened");
  run(["sudo", "chown", "-R", "root:wheel", app]);
  await updateBesideTheApp("verifyrooted1", "rooted", 1);

  // Put back as root's each time: another update would leave another copy, so there is none.
  await close("rooted-opened");
  run(["sudo", "chown", "-R", "root:wheel", app]);
  await writeRelease("verifyrooted2");
  await open("rooted-again");
  const refused = async () => Object.keys((await readJson<{ sent?: Record<string, number> }>(join(work, "data", "update-reports.json")))?.sent ?? {}).some((key) => key.startsWith("apply|permission_denied|"));
  if (!await waitUntil(300, refused)) throw new Error("rooted-again: the app should refuse the update for want of permission");
  await step("rooted-again", { beside: besideTheApp() });
  if (await waitingUpdate() || besideTheApp().length !== 1) throw new Error(`rooted-again: nothing should wait, with one old copy left, not ${besideTheApp().join(", ")}`);
  await close("rooted-again");
  if ((await installedBuild()).hash !== "verifyrooted1") throw new Error("rooted-again: the app changed");
  run(["sudo", "chown", "-R", `${process.getuid!()}:${process.getgid!()}`, app]);
  run(["sudo", "rm", "-rf", join(dirname(app), besideTheApp()[0]!)]);
  await rm(served, { recursive: true, force: true });
  await open("rooted-done");
}

/**
 * Runs the setup `delay` ms after the app was closed with an update ready, while
 * the helper puts that in. The setup copies into the folder the helper moves.
 */
async function setupAsTheUpdateGoesIn(setup: string, hash: string, delay: number): Promise<void> {
  const label = `setup-${delay}`;
  await writeRelease(hash);
  await setUpdateSource(join(resources, "version.json"), baseUrl);
  await open(`${label}-start`);
  await waitForUpdate(hash, label);
  await sleep(3_000);
  await close(label, "close that installs");
  await sleep(delay);
  const from = Date.now();
  run([setup, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CURRENTUSER", `/LOG=${join(outDir, `${label}.log`)}`]);
  log(`${label}: the setup took ${Date.now() - from} ms`);
  // The files that came last, and what the earlier build does not have.
  const whole = [launcher, runtime, join(bin, "gloom-url.exe"), join(resources, "main.js"), join(resources, "version.json")];
  const missing = whole.filter((path) => !existsSync(path));
  await step(label, { helper: await helperLog() });
  if (missing.length) throw new Error(`${label}: the setup and the update left half an app, without ${missing.join(", ")}; ${await helperLog()}`);
  if (existsSync(join(resources, "verify-added-by-update.txt"))) throw new Error(`${label}: the setup's files are mixed with the update's`);
}

const RUN_ONCE = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce";

/**
 * Cuts the Windows install off after it moved the old app away, as a power
 * loss would: a folder in the app's place, made the moment it is free, holds
 * the second move up until the helper is stopped. Then the command it left for
 * the next sign-in runs.
 */
async function cutOffBetweenMoves(): Promise<void> {
  const app = runningApp();
  powershell(`$null = (Get-Process -Id ${app.pid}).CloseMainWindow()`);
  const deadline = Date.now() + 90_000;
  for (;;) {
    try {
      mkdirSync(appPath!);
      break;
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`cut-off: the install did not move the app; ${await helperLog()}`, { cause: error });
    }
  }
  const helper = Number(/started (\d+)/.exec((await readFile(join(updates, "gloom-update.log"), "utf8")).split("\n").filter((line) => line.includes("started")).at(-1) ?? "")?.[1]);
  process.kill(helper, "SIGKILL");
  if (!await pollUntil(20, () => gone(helper))) throw new Error("cut-off: the helper did not stop");
  rmdirSync(appPath!);
  const command = powershell(`(Get-ItemProperty '${RUN_ONCE}').GloomUpdate`).trim();
  log(`cut-off: stopped between the moves with no app in place; the next sign-in runs ${command}`);
  const [, program, aside] = /^"(.+)" --recover (previous-\S+)$/.exec(command) ?? [];
  if (!program || !aside) throw new Error("cut-off: nothing would put the app back");
  powershell(`Remove-ItemProperty '${RUN_ONCE}' GloomUpdate`);
  // What a clean-up that was stopped leaves, and newer than the app that has to come back.
  mkdirSync(join(updates, "previous-zz-zz", "bin"), { recursive: true });
  run([program, "--recover", aside]);
}

/** Ends everything the app started while it unpacks an update. */
async function cutOffWhileUnpacking(): Promise<void> {
  const unpacking = () => existsSync(updates) && readdirSync(updates).some((name) => name.startsWith("update-"));
  if (!await pollUntil(300, unpacking)) throw new Error("cut-off: the app did not unpack the update");
  const cut = (await waitingUpdate()) === null;
  await stopApp();
  Bun.spawnSync(["pkill", "-KILL", "-f", `tar -xpf ${updates}`]);
  if (!cut) throw new Error("cut-off: the update was ready before the app was stopped");
}

let failure: string | null = null;
try {
  await mkdir(outDir, { recursive: true });
  await rm(work, { recursive: true, force: true });
  await mkdir(work, { recursive: true });
  await seedConfig();
  const installed = await step("installed");

  // 1. The earlier release updates to this build.
  if (!windows) {
    const bridgeHash = await writeRelease();
    if ((installed.build as Build).hash === bridgeHash) throw new Error("The earlier release is this build");
    await setUpdateSource(join(resources, "version.json"), baseUrl);
    openApp("earlier");
    if (!await waitUntil(120, () => appProcesses().length > 0)) throw new Error("The earlier release did not start");
    await restartIntoUpdate(bridgeHash, "bridge");
    const bridged = await waitUntil(240, async () => appProcesses().length > 0 && (await installedBuild()).hash === bridgeHash);
    const afterBridge = await step("bridged");
    if (!bridged) throw new Error(`The earlier release's update should open this build (${bridgeHash}) from ${appPath}`);
    if (!(afterBridge.build as Build).electrobun?.startsWith("2.")) throw new Error(`This build reports Electrobun ${(afterBridge.build as Build).electrobun}`);
    if (!await waitUntil(60, () => existsSync(join(channelRoot, ".electrobun-uninstall.json")))) {
      throw new Error(`This build's first start wrote no install records in ${channelRoot}`);
    }
    await stopApp();
  } else {
    await setUpdateSource(join(resources, "version.json"), baseUrl);
  }

  // 2. This build updates to a newer one in place, at the user's Restart.
  await rm(served, { recursive: true, force: true });
  await open("warm-up", "first open");
  await sleep(5_000);
  await close("warm-up", "first close");
  for (let round = 0; round < 3; round += 1) {
    await sleep(1_000);
    await open(`no-update-${round}`);
    await sleep(5_000);
    await close(`no-update-${round}`);
  }
  await writeRelease("verifyupdate2");
  await open("update-start");
  await restartIntoUpdate("verifyupdate2", "restart");
  if (!await waitUntil(240, async () => appProcesses().length > 0 && (await installedBuild()).hash === "verifyupdate2")) {
    await step("restarted");
    throw new Error(`Restart should open the newer build from ${appPath}; ${await helperLog()}`);
  }
  await runsUpdated("verifyupdate2", "restarted");
  if (!await waitUntil(60, async () => (await remoteControl({ type: "call", operation: "app.openCommandBar", input: {} }).catch(() => null))?.ok === true)) throw new Error("The app Restart opened has no window");

  // 3. Closing the app installs the update, and leaves it closed.
  await close("restarted");
  await writeRelease("verifyupdate3");
  await open("quit-start");
  await waitForUpdate("verifyupdate3", "quit");
  await sleep(5_000);
  await close("quit", "close that installs", "event");
  await installedWhileClosed("verifyupdate3", "closed");
  await open("quit-opened", "open after an install");
  await runsUpdated("verifyupdate3", "opened");
  if (mac) await updateAppsThatTakeNoChanges();
  const before = (await installedBuild()).hash;

  // 4. A terminal session runs from the app's folder while it closes.
  await close("opened");
  await writeRelease("verifyupdate4");
  await open("terminal-start");
  await waitForUpdate("verifyupdate4", "terminal");
  const session = terminalSession();
  await sleep(2_000);
  await close("terminal", "close with a terminal session open");
  await sleep(windows ? 20_000 : 3_000);
  await step("terminal-open");
  const kept = (await installedBuild()).hash;
  await session.stop();
  if (kept !== before) throw new Error(`The app's folder was replaced under a terminal session; it is ${kept}`);
  if (windows) {
    await open("launch-install", "open that installs");
  } else {
    await open("terminal-again");
    await sleep(5_000);
    await close("terminal-again", "close that installs");
    await installedWhileClosed("verifyupdate4", "terminal-closed");
    await open("terminal-opened", "open after an install");
  }
  await runsUpdated("verifyupdate4", "terminal-gone");

  // 5. An install that is cut off leaves an app that opens.
  await close("terminal-gone");
  await writeRelease("verifyupdate5");
  openApp("cut-off-start");
  if (windows) {
    await waitForUpdate("verifyupdate5", "cut-off");
    await cutOffBetweenMoves();
  } else {
    await cutOffWhileUnpacking();
  }
  const afterCut = await step("cut-off");
  if ((afterCut.build as Build).hash !== "verifyupdate4") throw new Error(`The cut off install left ${JSON.stringify(afterCut.build)}`);
  await rm(served, { recursive: true, force: true });
  await open("cut-off-opened", "open after a cut off install");
  await step("cut-off-opened");

  // 6. A setup and an update at the same time.
  const setup = option("--setup");
  if (windows && setup) {
    await close("cut-off-opened");
    await setupAsTheUpdateGoesIn(resolve(setup), "verifyupdate6", 0);
    await setupAsTheUpdateGoesIn(resolve(setup), "verifyupdate7", 1_000);
    await rm(served, { recursive: true, force: true });
    await setUpdateSource(join(resources, "version.json"), baseUrl);
    await open("setup-opened");
    if (!await waitUntil(60, () => !readdirSync(updates).some((name) => /^(?:update|previous)-/.test(name)))) throw new Error(`setup-opened: a copy of the app was left behind; ${await helperLog()}`);
  }
  log("updated in place, at Restart and at quit");
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
  await step("failed", { error: failure }).catch(() => {});
} finally {
  // Not by force on Windows, where on Arm a process ended that way can stay behind.
  if (windows && appProcesses().length) await close("end", "last close").catch((error: unknown) => log(String(error)));
  await stopApp().catch(() => {});
  server.stop(true);
  await writeFile(join(outDir, "requests.log"), `${requests.join("\n")}\n`);
  for (const name of ["gloom-update.json", "gloom-update.log"]) await cp(join(updates, name), join(outDir, name)).catch(() => {});
  await cp(join(work, "data", "update-reports.json"), join(outDir, "update-reports.json")).catch(() => {});
  await writeFile(join(outDir, "update-in-place.json"), `${JSON.stringify({ platform, arch, steps, timings, failure }, null, 2)}\n`);
  await rm(configHome, { recursive: true, force: true });
  await rm(work, { recursive: true, force: true }).catch(() => {});
  const rows = Object.entries(timings).map(([what, ms]) => `| ${what} | ${ms.join(", ")} |`);
  const summary = [`### Closing and opening the ${platform}-${arch} app, ms`, "", "| | ms |", "|---|---|", ...rows, ""].join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) await writeFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`, { flag: "a" });
}
if (failure) {
  console.error(failure);
  process.exit(1);
}
