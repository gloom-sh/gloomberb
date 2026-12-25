/**
 *   bun scripts/desktop-measure/windows-update-helper.ts --out <dir>
 *
 * The program that installs an update on Windows once the app has quit
 * (src/renderers/electrobun/native/windows-update-swap.cs), started the way the
 * app starts it, on a stand-in for the app: a launcher that runs a `bun.exe`,
 * and a second folder that is the update. It has to
 *
 * - install while the app's launcher is still ending, its runtime already gone;
 * - leave the app alone while another copy of it runs, once the app has called
 *   it off, and while a setup or the uninstaller is at work;
 * - put only the app it moved away back at the next sign-in, and only whole;
 * - install for a user who is no administrator. A local user is made for that
 *   and signed in over a remote desktop connection to this same machine, since
 *   Windows runs a user's tasks only in a session of theirs.
 *
 * It makes that user and changes the machine's remote desktop settings, so it
 * runs only on a CI machine. Writes what it saw to <out>/windows-update-helper.json.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { randomBytes } from "crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join, resolve, win32 } from "path";
import { startWindowsSwap, windowsTool } from "../../src/renderers/electrobun/bun/desktop/update-swap";

const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

if (process.env.GITHUB_ACTIONS !== "true" && !args.includes("--as-user")) {
  console.error("Skipping the Windows update helper outside CI.");
  process.exit(0);
}

/** The launcher, which runs `bun.exe` for its first argument's milliseconds and ends its second's after it, and that `bun.exe`. */
const STAND_IN = `
using System;
using System.Diagnostics;
using System.IO;
using System.Threading;
static class StandIn {
    static void Main(string[] args) {
        if (args.Length < 2) { Thread.Sleep(args.Length == 0 ? 0 : Int32.Parse(args[0])); return; }
        string runtime = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "bun.exe");
        Process child = Process.Start(new ProcessStartInfo(runtime, args[0]) { UseShellExecute = false });
        Console.WriteLine(child.Id);
        child.WaitForExit();
        Thread.Sleep(Int32.Parse(args[1]));
    }
}`;

const outDir = resolve(option("--out") ?? "windows-update-helper");
/** Holds the compiled programs, and what the other user runs and writes. */
const shared = resolve(option("--programs") ?? join(process.env.SystemDrive ?? "C:", "\\gloom-update-check"));
const root = join(process.env.LOCALAPPDATA ?? "", "gloom-update-check");
const HELPER = "gloom-swap.exe";
const APP = "stand-in.exe";
const USER = "gloomcheck";

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
async function waitUntil(seconds: number, condition: () => boolean): Promise<boolean> {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline && !condition()) await sleep(50);
  return condition();
}

function run(command: string[], env?: Record<string, string>): string {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
  if (!result.success) throw new Error(`${command[0]} exited with ${result.exitCode}: ${result.stdout.toString().trim()} ${result.stderr.toString().trim()}`);
  return result.stdout.toString();
}

// A step's own PowerShell is a newer one, whose modules this one finds first and cannot load.
const powershell = (script: string, env?: Record<string, string>) => run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = "Stop"; ${script}`], { ...env, PSModulePath: win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "Modules") });

function compile(source: string, program: string): void {
  const compiler = join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  run([compiler, "/nologo", program === HELPER ? "/target:winexe" : "/target:exe", "/platform:anycpu", `/out:${join(shared, program)}`, source]);
}

const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let installs = 0;

/** A stand-in for the installed app, with an update unpacked beside it. */
class StandInInstall {
  readonly folder = join(root, `install-${installs += 1}`);
  readonly app = join(this.folder, "app");
  readonly updates = join(this.folder, "self-extraction");
  readonly update = join(this.updates, "update-a-b");
  readonly id = `check${installs}-${Date.now().toString(36)}`;
  private readonly log = join(this.updates, "gloom-update.log");
  private readonly record = join(this.updates, "gloom-update.json");
  private readonly started: Bun.Subprocess[] = [];

  constructor() {
    this.write(this.app, "old");
    this.write(this.update, "new");
    cpSync(join(shared, HELPER), join(this.updates, HELPER));
    this.note();
  }

  write(folder: string, version: string): void {
    mkdirSync(join(folder, "bin"), { recursive: true });
    mkdirSync(join(folder, "Resources"), { recursive: true });
    for (const program of ["launcher.exe", "bun.exe"]) cpSync(join(shared, APP), join(folder, "bin", program));
    writeFileSync(join(folder, "Resources", "main.js"), "");
    writeFileSync(join(folder, "Resources", "version.json"), JSON.stringify({ version }));
  }

  /** The record the app keeps, with this install in it. */
  note(outcome?: string): void {
    writeFileSync(this.record, JSON.stringify({ runs: [{ id: this.id, trigger: "quit", ...(outcome ? { outcome } : {}) }] }));
  }

  /** Opens the app; its launcher ends `linger` ms after its runtime. The runtime's process. */
  async open(ms: number, linger: number): Promise<number> {
    const launcher = Bun.spawn([join(this.app, "bin", "launcher.exe"), String(ms), String(linger)], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    this.started.push(launcher);
    const { value } = await launcher.stdout.getReader().read();
    return Number(new TextDecoder().decode(value).trim());
  }

  /** Starts the helper as a quit does. */
  install(pid: number): void {
    startWindowsSwap({ helper: join(this.updates, HELPER), id: this.id, trigger: "quit", pid, app: this.app, folder: this.update, log: this.log, record: this.record });
  }

  steps(): string {
    return existsSync(this.log) ? readFileSync(this.log, "utf8").trim().replace(/\r?\n/g, "; ").replaceAll(`${this.id} `, "") : "nothing";
  }

  version(): string {
    const file = join(this.app, "Resources", "version.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { version: string }).version : "none";
  }

  /** The helper has ended: it removes its task last. */
  async ended(): Promise<void> {
    const task = () => Bun.spawnSync([windowsTool("schtasks.exe"), "/query", "/tn", `GloomUpdate-${this.id}`], { stdio: ["ignore", "ignore", "ignore"] }).success;
    if (!await waitUntil(90, () => !task())) throw new Error(`the helper did not end; it wrote ${this.steps()}`);
  }

  close(): void {
    for (const { pid } of this.started) if (running(pid)) Bun.spawnSync([windowsTool("taskkill.exe"), "/f", "/t", "/pid", String(pid)], { stdio: ["ignore", "ignore", "ignore"] });
  }
}

const expect = (install: StandInInstall, version: string, steps: RegExp) => {
  if (install.version() !== version || !steps.test(install.steps())) throw new Error(`the app is "${install.version()}" and should be "${version}"; the helper wrote ${install.steps()}`);
};

/** What a setup and the uninstaller hold while they are at work. */
function holdSetupMutex(): () => void {
  const { symbols } = dlopen("kernel32.dll", {
    CreateMutexW: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.u64 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
  });
  const handle = symbols.CreateMutexW(null, 0, ptr(Buffer.from("GloomSetup\0", "utf16le")));
  if (!handle) throw new Error("could not make the setup's mutex");
  return () => { symbols.CloseHandle(handle); };
}

const cases: Record<string, (install: StandInInstall) => Promise<void>> = {
  async "the launcher is still ending"(install) {
    const app = await install.open(500, 6_000);
    if (!await waitUntil(20, () => !running(app))) throw new Error("the app did not end");
    install.install(app);
    await install.ended();
    expect(install, "new", /installed$/);
  },
  async "another copy runs"(install) {
    const app = await install.open(60_000, 0);
    await install.open(60_000, 0);
    install.install(app);
    await install.ended();
    expect(install, "old", /^failed app_in_use$/);
  },
  async "the app called it off"(install) {
    install.note("helper_not_started");
    install.install(await install.open(0, 0));
    await install.ended();
    expect(install, "old", /^nothing$/);
  },
  async "a setup is at work"(install) {
    const release = holdSetupMutex();
    try {
      install.install(await install.open(0, 0));
      await install.ended();
    } finally {
      release();
    }
    expect(install, "old", /^nothing$/);
  },
  async "a setup starts while it waits"(install) {
    install.install(await install.open(8_000, 0));
    if (!await waitUntil(30, () => install.steps().startsWith("started"))) throw new Error("the helper did not start");
    const release = holdSetupMutex();
    try {
      await install.ended();
    } finally {
      release();
    }
    expect(install, "old", /^started \d+$/);
  },
  async "the sign-in after it was cut off"(install) {
    rmSync(install.app, { recursive: true });
    install.write(join(install.updates, "previous-a-a"), "moved away");
    // What a clean-up that was stopped leaves of an earlier one, and newer.
    mkdirSync(join(install.updates, "previous-z-z", "bin"), { recursive: true });
    const recover = (name: string) => Bun.spawnSync([join(install.updates, HELPER), "--recover", name]).exitCode;
    const half = recover("previous-z-z");
    if (half !== 1 || install.version() !== "none") throw new Error(`half an app was put back (${half})`);
    const whole = recover("previous-a-a");
    if (whole !== 0) throw new Error(`the app was not put back (${whole})`);
    expect(install, "moved away", /^nothing$/);
  },
};

interface Result { name: string; failure?: string; steps?: string; ms: number }

async function check(name: string, body: (install: StandInInstall) => Promise<void>): Promise<Result> {
  const from = Date.now();
  const install = new StandInInstall();
  let failure: string | undefined;
  try {
    await body(install);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  install.close();
  const result: Result = { name, ...(failure ? { failure } : {}), steps: install.steps(), ms: Date.now() - from };
  console.error(`${failure ? "FAILED" : "ok"} ${JSON.stringify(result)}`);
  return result;
}

const STANDARD_USER = "for a user who is no administrator";

/** Signs a new local user without administrator rights in to a session of their own, and runs the first case there. */
async function checkStandardUser(): Promise<Result> {
  const from = Date.now();
  const answer = join(shared, "standard-user.json");
  const startup = join(process.env.ProgramData ?? "C:\\ProgramData", "Microsoft", "Windows", "Start Menu", "Programs", "StartUp", "gloom-update-check.cmd");
  let client: Bun.Subprocess | undefined;
  try {
    run([process.execPath, "build", import.meta.path, "--target=bun", `--outfile=${join(shared, "check.js")}`]);
    cpSync(process.execPath, join(shared, "bun.exe"));
    powershell(`icacls '${shared}' /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null`);
    // Runs in every session that starts from here on, and does something in that user's only.
    writeFileSync(startup, `@if /i not "%USERNAME%"=="${USER}" exit /b\r\n@"${join(shared, "bun.exe")}" "${join(shared, "check.js")}" --as-user --programs "${shared}" > "${join(shared, "standard-user.log")}" 2>&1\r\n`);
    // Never printed, and gone with the user below.
    const env = { CHECK_PASSWORD: `${randomBytes(18).toString("base64url")}aA1!` };
    powershell(`
      New-LocalUser -Name ${USER} -Password (ConvertTo-SecureString $env:CHECK_PASSWORD -AsPlainText -Force) -PasswordNeverExpires | Out-Null
      Add-LocalGroupMember -SID S-1-5-32-545 -Member ${USER}
      Add-LocalGroupMember -SID S-1-5-32-555 -Member ${USER}
      Set-ItemProperty 'HKLM:\\System\\CurrentControlSet\\Control\\Terminal Server' fDenyTSConnections 0
      $Client = 'HKCU:\\Software\\Microsoft\\Terminal Server Client'
      New-Item $Client -Force | Out-Null
      Set-ItemProperty $Client AuthenticationLevelOverride 0 -Type DWord
      Start-Service TermService
      cmdkey /generic:TERMSRV/127.0.0.2 "/user:$env:COMPUTERNAME\\${USER}" "/pass:$env:CHECK_PASSWORD" | Out-Null
    `, env);
    client = Bun.spawn([windowsTool("mstsc.exe"), "/v:127.0.0.2", "/w:1024", "/h:768"], { stdio: ["ignore", "ignore", "ignore"] });
    if (!await waitUntil(240, () => existsSync(answer))) {
      const sessions = Bun.spawnSync([windowsTool("query.exe"), "user"]).stdout.toString().trim();
      const log = join(shared, "standard-user.log");
      throw new Error(`no answer from the user's session. Sessions: ${sessions || "none"}. Its log: ${existsSync(log) ? readFileSync(log, "utf8") : "none"}`);
    }
    await sleep(500);
    const result = JSON.parse(readFileSync(answer, "utf8")) as Result & { administrator: boolean };
    if (result.administrator) throw new Error("the user is an administrator");
    console.error(`${result.failure ? "FAILED" : "ok"} ${JSON.stringify(result)}`);
    return result;
  } catch (error) {
    const result = { name: STANDARD_USER, failure: error instanceof Error ? error.message : String(error), ms: Date.now() - from };
    console.error(`FAILED ${JSON.stringify(result)}`);
    return result;
  } finally {
    client?.kill();
    rmSync(startup, { force: true });
    powershell(`
      cmdkey /delete:TERMSRV/127.0.0.2 | Out-Null
      Get-Process -IncludeUserName | Where-Object { $_.UserName -eq "$env:COMPUTERNAME\\${USER}" } | Stop-Process -Force -ErrorAction SilentlyContinue
      if (Get-LocalUser ${USER} -ErrorAction SilentlyContinue) { Remove-LocalUser ${USER} }
    `);
  }
}

if (args.includes("--as-user")) {
  const administrator = run([windowsTool("whoami.exe"), "/groups"]).includes("S-1-5-32-544");
  const result = await check(STANDARD_USER, cases["the launcher is still ending"]!);
  writeFileSync(join(shared, "standard-user.json"), JSON.stringify({ ...result, administrator }));
} else {
  mkdirSync(shared, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const source = join(shared, "stand-in.cs");
  writeFileSync(source, STAND_IN);
  compile(source, APP);
  compile(join(import.meta.dir, "../../src/renderers/electrobun/native/windows-update-swap.cs"), HELPER);
  const results: Result[] = [];
  for (const [name, body] of Object.entries(cases)) results.push(await check(name, body));
  results.push(await checkStandardUser());
  writeFileSync(join(outDir, "windows-update-helper.json"), JSON.stringify(results, null, 2));
  const failed = results.filter(({ failure }) => failure);
  if (failed.length) throw new Error(`${failed.length} of ${results.length} failed: ${failed.map(({ name }) => name).join(", ")}`);
}
