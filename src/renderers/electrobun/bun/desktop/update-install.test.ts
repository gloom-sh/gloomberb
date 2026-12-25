import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { UpdateFailureReport } from "../../../../api-client";
import { installUpdateFailureReporter, noteUpdateStaged, reviewLastUpdateAttempt, type UpdateReportState } from "../../../../telemetry/update-failures";
import { createUpdateInstaller, decideInstall, findDesktopInstall, removeOrphanedCopies, type InstallHost, type StagedUpdate, type UpdateInstaller } from "./update-install";
import { exchangeFolders, othersRunFrom, windowsSwapTask, type WindowsSwapRequest } from "./update-swap";

let work: string;
let archive: string;
let clock = Date.now();
const NEW = { version: "1.1.0", hash: "new", channel: "stable" as const };
const DEAD_PID = 2 ** 30;

beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "update-install-")));
  writeApp(join(work, "app"), "1.0.0", "old");
  mkdirSync(join(work, "self-extraction"));
  archive = join(work, "self-extraction", "new.tar");
  writeFileSync(archive, "");
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

function writeApp(app: string, version: string, hash: string, identifier = "test.app"): void {
  mkdirSync(join(app, "Resources"), { recursive: true });
  mkdirSync(join(app, "bin"), { recursive: true });
  writeFileSync(join(app, "Resources", "version.json"), JSON.stringify({ identifier, channel: "stable", version, hash }));
  for (const name of ["launcher", "bun", "launcher.exe", "bun.exe", "gloom-swap.exe"]) writeFileSync(join(app, "bin", name), hash);
}

const systemError = (code: string) => Object.assign(new Error(code), { code });

/** One start of the app in `work`, as its version there then. */
function start(platform: "linux" | "win32", host: Partial<InstallHost> = {}): UpdateInstaller {
  const install = findDesktopInstall(join(work, "app", "bin", "bun"), platform)!;
  return createUpdateInstaller(install, {
    now: () => (clock += 1),
    unpack: async (_archive, folder) => writeApp(folder, NEW.version, NEW.hash),
    checkApp: async () => {},
    sameDisk: () => true,
    exchange: (left, right) => {
      renameSync(left, `${left}.x`);
      renameSync(right, left);
      renameSync(`${left}.x`, right);
    },
    replace: () => { throw new Error("not expected"); },
    inUseElsewhere: () => false,
    startWindowsSwap: () => {},
    removeWindowsSwapTask: () => {},
    ...host,
  });
}

const installedHash = () => (JSON.parse(readFileSync(join(work, "app", "Resources", "version.json"), "utf8")) as { hash: string }).hash;
const recordPath = () => join(work, "self-extraction", "gloom-update.json");
const readRecord = () => JSON.parse(readFileSync(recordPath(), "utf8")) as StagedUpdate;
const outcomes = (installer: UpdateInstaller) => installer.takeInstalls().map(({ trigger, outcome }) => `${trigger}:${outcome}`);

describe("a downloaded update when the app closes", () => {
  test("takes the app's place at quit, and the next launch clears up after it", async () => {
    const app = start("linux");
    await app.prepare(archive, NEW);
    expect(installedHash()).toBe("old");
    app.installAtQuit("stable");
    expect(installedHash()).toBe("new");

    expect(outcomes(start("linux"))).toEqual(["quit:installed"]);
    expect(existsSync(recordPath())).toBe(false);
    expect(outcomes(start("linux"))).toEqual([]);
  });

  test("a second quit request, and a quit during the download or the unpacking, install nothing", async () => {
    let exchanges = 0;
    let unpacked = () => {};
    const app = start("linux", {
      exchange: () => { exchanges += 1; },
      unpack: (_archive, folder) => new Promise((resolve) => { unpacked = () => { writeApp(folder, NEW.version, NEW.hash); resolve(); }; }),
    });
    app.installAtQuit("stable");
    const preparing = app.prepare(archive, NEW);
    await Bun.sleep(1);
    app.installAtQuit("stable");
    expect(exchanges).toBe(0);
    unpacked();
    await preparing;
    app.installAtQuit("stable");
    app.installAtQuit("stable");
    expect(exchanges).toBe(1);
  });

  test("an earlier update still goes in while a newer one downloads", async () => {
    await start("linux").prepare(archive, NEW);
    await new Promise<void>((resolve) => {
      const app = start("linux", { unpack: () => new Promise(() => { app.installAtQuit("stable"); resolve(); }) });
      void app.prepare(archive, { ...NEW, version: "1.2.0", hash: "newer" });
    });
    expect(installedHash()).toBe("new");
  });

  test("only a newer version for this copy, on a channel that allows it, with tries left", () => {
    const install = { app: "/a", version: "1.0.0", hash: "old" };
    const staged: StagedUpdate = { ...NEW, app: "/a", folder: "/f", pid: 1, tries: { quit: 0, launch: 0 }, runs: [] };
    const nightly = { ...staged, version: "1.1.0-nightly.2", channel: "nightly" as const };
    expect(decideInstall(null, install, "stable", "quit")).toBe("nothing_staged");
    expect(decideInstall(staged, install, "stable", "quit")).toBe("install");
    expect(decideInstall(staged, { ...install, app: "/b" }, "stable", "quit")).toBe("other_copy");
    expect(decideInstall(staged, { ...install, version: "1.1.0" }, "stable", "restart")).toBe("outdated");
    expect(decideInstall(nightly, install, "nightly", "quit")).toBe("install");
    for (const trigger of ["restart", "quit", "launch"] as const) expect(decideInstall(nightly, install, "stable", trigger)).toBe("channel");
    const spent = { ...staged, tries: { quit: 3, launch: 1 } };
    expect(decideInstall(spent, install, "stable", "quit")).toBe("tries_spent");
    expect(decideInstall(spent, install, "stable", "launch")).toBe("tries_spent");
    expect(decideInstall(spent, install, "stable", "restart")).toBe("install");
  });

  test("one the channel no longer allows is deleted, not kept for the next quit", async () => {
    const app = start("linux", { unpack: async (_archive, folder) => writeApp(folder, "1.1.0-nightly.2", "new") });
    await app.prepare(archive, { version: "1.1.0-nightly.2", hash: "new", channel: "nightly" });
    app.installAtQuit("stable");
    expect(installedHash()).toBe("old");
    expect(existsSync(recordPath())).toBe(false);
  });

  test("a copy or terminal session that still runs from the app puts it off without using up a try", async () => {
    const app = start("linux", { inUseElsewhere: () => true });
    await app.prepare(archive, NEW);
    app.installAtQuit("stable");
    expect(installedHash()).toBe("old");
    const next = start("linux");
    expect(outcomes(next)).toEqual(["quit:app_in_use"]);
    expect(readRecord().tries.quit).toBe(0);
    next.installAtQuit("stable");
    expect(installedHash()).toBe("new");
  });

  test("one that fails keeps the old app, is named at the next launch and tried at three quits, then left to Restart", async () => {
    const failing = { exchange: () => { throw systemError("EACCES"); } };
    await start("linux").prepare(archive, NEW);
    for (let quit = 0; quit < 3; quit += 1) {
      const app = start("linux", failing);
      expect(outcomes(app)).toEqual(quit ? ["quit:permission_denied"] : []);
      app.installAtQuit("stable");
      expect(installedHash()).toBe("old");
    }
    const app = start("linux");
    outcomes(app);
    app.installAtQuit("stable");
    expect(installedHash()).toBe("old");

    const restarted = start("linux");
    expect(outcomes(restarted)).toEqual([]);
    const opened: string[] = [];
    await restarted.beginRestart("stable", async (path) => { opened.push(path); });
    restarted.installAtQuit("stable");
    expect(opened).toEqual([join(work, "app")]);
    expect(installedHash()).toBe("new");
  });

  test("a disk without the one-step swap waits for Restart, which moves the folders one by one", async () => {
    const replaced: string[] = [];
    const host = { exchange: () => { throw systemError("ENOTSUP"); }, replace: (app: string) => { replaced.push(app); } };
    const app = start("linux", host);
    await app.prepare(archive, NEW);
    app.installAtQuit("stable");
    expect(replaced).toEqual([]);
    expect(outcomes(start("linux"))).toEqual(["quit:no_exchange"]);
    const restarted = start("linux", host);
    await restarted.beginRestart("stable", async () => {});
    restarted.installAtQuit("stable");
    expect(replaced).toEqual([join(work, "app")]);
  });

  test("a machine that stopped during the install says so, on either version", async () => {
    const app = start("linux", { exchange: () => { throw systemError("EIO"); } });
    await app.prepare(archive, NEW);
    app.installAtQuit("stable");
    const record = readRecord();
    delete record.runs[0]!.outcome;
    writeFileSync(recordPath(), JSON.stringify(record));
    expect(outcomes(start("linux"))).toEqual(["quit:interrupted"]);
  });
});

describe("getting a downloaded update ready", () => {
  async function failure(host: Partial<InstallHost>): Promise<unknown> {
    const app = start("linux", host);
    const error = await app.prepare(archive, NEW).then(() => null, (reason: unknown) => reason);
    app.installAtQuit("stable");
    expect(installedHash()).toBe("old");
    expect(readdirSync(join(work, "self-extraction"))).toEqual(["new.tar"]);
    return error;
  }

  test("a damaged archive, another app, or one that does not start is refused and leaves nothing", async () => {
    expect(await failure({ unpack: async (_archive, folder) => { mkdirSync(join(folder, "Resources")); throw new Error("Truncated input file"); } })).toBeInstanceOf(Error);
    expect(await failure({ unpack: async (_archive, folder) => writeApp(folder, NEW.version, NEW.hash, "other.app") })).toMatchObject({ code: "corrupt" });
    expect(await failure({ unpack: async (_archive, folder) => writeApp(folder, NEW.version, "other") })).toMatchObject({ code: "corrupt" });
    expect(await failure({ checkApp: async () => { throw systemError("ENOENT"); } })).toMatchObject({ code: "ENOENT" });
  });

  test("the next launch takes what an earlier one unpacked, and removes what one that ended left half done", async () => {
    await start("linux").prepare(archive, NEW);
    const cutOff = join(work, "self-extraction", `update-abc-${DEAD_PID.toString(36)}`);
    const atWork = join(work, "self-extraction", `update-abc-${process.pid.toString(36)}`);
    mkdirSync(cutOff);
    mkdirSync(atWork);
    const app = start("linux");
    await removeOrphanedCopies(findDesktopInstall(join(work, "app", "bin", "bun"), "linux"));
    expect([existsSync(cutOff), existsSync(atWork)]).toEqual([false, true]);
    expect(app.isPrepared("new")).toBe(true);
    expect(app.isPrepared("newer")).toBe(false);
    rmSync(readRecord().folder, { recursive: true });
    expect(app.isPrepared("new")).toBe(false);
  });
});

describe("the Windows helper", () => {
  /** A helper that answers with `lines`, `ID` standing for the install's own. */
  function helper(lines: string[]) {
    const requests: WindowsSwapRequest[] = [];
    return {
      requests,
      startWindowsSwap: (request: WindowsSwapRequest) => {
        requests.push(request);
        writeFileSync(request.log, lines.map((line) => `${request.id} ${line}\n`).join(""), { flag: "a" });
      },
    };
  }

  async function prepared(): Promise<void> {
    await start("win32").prepare(archive, NEW);
    // The process that had it ready is gone.
    writeFileSync(recordPath(), JSON.stringify({ ...readRecord(), pid: DEAD_PID }));
  }

  test("a quit hands the update over and does not wait; the launch reads how it went", async () => {
    for (const [lines, outcome] of [
      [[], "quit:helper_not_started"],
      [[`started ${DEAD_PID}`, "failed file_in_use"], "quit:file_in_use"],
      [[`started ${DEAD_PID}`, "moving"], "quit:interrupted"],
      // Its helper still waits for the app that was opened again meanwhile.
      [[`started ${process.pid}`], "quit:app_in_use"],
    ] as const) {
      await prepared();
      const { requests, startWindowsSwap } = helper([...lines]);
      start("win32", { startWindowsSwap }).installAtQuit("stable");
      expect(requests).toMatchObject([{ trigger: "quit", app: join(work, "app"), pid: process.pid }]);
      expect(outcomes(start("win32"))).toEqual([outcome]);
    }
  });

  test("an update still waiting when the app opens is installed before its window, once", async () => {
    await prepared();
    const failing = helper([`started ${DEAD_PID}`, "failed file_in_use"]);
    expect(await start("win32", failing).installAtLaunch("stable")).toBe(false);
    // The start the failed one gives way to, and every later one, opens the old version straight away.
    const app = start("win32", failing);
    expect(await app.installAtLaunch("stable")).toBe(false);
    expect(failing.requests).toHaveLength(1);
    expect(outcomes(app)).toEqual(["launch:file_in_use"]);

    writeFileSync(recordPath(), JSON.stringify({ ...readRecord(), tries: { quit: 0, launch: 0 } }));
    expect(await start("win32", helper([`started ${DEAD_PID}`])).installAtLaunch("stable")).toBe(true);
  });

  test("after a quit that another copy held back the launch installs it, unless the quit's helper is still at work", async () => {
    for (const [lines, installs] of [[["failed app_in_use"], true], [[`started ${process.pid}`], false]] as const) {
      await prepared();
      start("win32", helper([...lines])).installAtQuit("stable");
      expect(await start("win32", helper([`started ${DEAD_PID}`])).installAtLaunch("stable")).toBe(installs);
    }
  });

  test("a second copy leaves the update to the one that has it ready", async () => {
    await start("win32").prepare(archive, NEW);
    const { requests, startWindowsSwap } = helper([]);
    expect(await start("win32", { startWindowsSwap }).installAtLaunch("stable")).toBe(false);
    expect(requests).toEqual([]);
  });

  test("a launch does not wait long for one that never starts, and calls it off", async () => {
    await prepared();
    let now = 1_000_000;
    const { requests, startWindowsSwap } = helper([]);
    expect(await start("win32", { startWindowsSwap, now: () => (now += 5_000) }).installAtLaunch("stable")).toBe(false);
    expect(readRecord().calledOff).toBe(requests[0]!.id);
  });

  test("Restart keeps the app open when it cannot be installed, with the step in the error", async () => {
    await prepared();
    const app = start("win32", helper(["failed staged_missing"]));
    await expect(app.beginRestart("stable", async () => {})).rejects.toMatchObject({ code: "not_applied_staged_missing" });
  });

  test("its task runs on battery and takes paths with spaces and an ampersand", () => {
    const xml = windowsSwapTask({ helper: "C:\\R & D\\gloom-swap.exe", id: "a-b", trigger: "quit", pid: 7, app: "C:\\R & D\\app", folder: "C:\\f", log: "C:\\l", record: "C:\\r" });
    expect(xml).toContain("<Command>C:\\R &amp; D\\gloom-swap.exe</Command>");
    expect(xml).toContain("--app &quot;C:\\R &amp; D\\app&quot; --folder");
    expect(xml).toContain("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>");
  });
});

describe("the swap", () => {
  test.skipIf(process.platform === "win32")("exchanges two folders, or neither", () => {
    const update = join(work, "update");
    cpSync(join(work, "app"), update, { recursive: true });
    writeFileSync(join(update, "marker"), "");
    exchangeFolders(join(work, "app"), update);
    expect([existsSync(join(work, "app", "marker")), existsSync(join(update, "marker"))]).toEqual([true, false]);
    expect(() => exchangeFolders(join(work, "app"), join(work, "missing"))).toThrow("ENOENT");
    expect(existsSync(join(work, "app", "marker"))).toBe(true);
  });

  test("the app's own processes do not count as another copy", () => {
    const own = [
      { pid: 12, parent: 11, path: "/A.app/Contents/MacOS/helper" },
      { pid: 10, parent: 1, path: "/A.app/Contents/MacOS/launcher" },
      { pid: 11, parent: 10, path: "/A.app/Contents/MacOS/bun" },
      { pid: 13, parent: 1, path: "/A.app.previous/Contents/MacOS/bun" },
    ];
    expect(othersRunFrom("/A.app", 10, own)).toBe(false);
    expect(othersRunFrom("/A.app", 10, [...own, { pid: 20, parent: 5, path: "/A.app/Contents/MacOS/bun" }])).toBe(true);
  });
});

describe("what the next launch reports", () => {
  function reporter(appVersion: string, state: UpdateReportState = { sent: {} }) {
    const sent: string[] = [];
    const uninstall = installUpdateFailureReporter({
      installKind: "desktop-app-data", appVersion, platform: "linux", arch: "x64",
      load: () => state,
      save: (next) => { state = next; },
      send: (report: UpdateFailureReport) => { sent.push(report.code); },
    });
    return { sent, uninstall };
  }
  const attempt = { from: "1.0.0", to: "1.1.0", channel: "stable" as const, at: Date.now() - 1000 };

  test("an install that did not take, by what started it and where it stopped", () => {
    const { sent, uninstall } = reporter("1.0.0");
    noteUpdateStaged("1.1.0", "stable");
    reviewLastUpdateAttempt([{ ...attempt, trigger: "quit", outcome: "file_in_use" }, { ...attempt, trigger: "launch", outcome: "helper_not_started" }]);
    reviewLastUpdateAttempt([{ ...attempt, trigger: "restart", outcome: "interrupted" }]);
    expect(sent).toEqual(["quit_not_applied_file_in_use", "launch_not_applied_helper_not_started", "not_applied_interrupted"]);
    expect(sent.every((code) => /^[a-z0-9_-]{1,40}$/.test(code))).toBe(true);
    uninstall();
  });

  test("not_restarted only when no install was tried, and nothing once the new version runs", () => {
    const old = reporter("1.0.0");
    noteUpdateStaged("1.1.0", "stable");
    reviewLastUpdateAttempt([]);
    reviewLastUpdateAttempt([]);
    expect(old.sent).toEqual(["not_restarted"]);
    old.uninstall();

    const updated = reporter("1.1.0", { sent: {}, staged: attempt });
    const long = { ...attempt, at: Date.now() - 60 * 60 * 1000, outcome: "installed" as const };
    // A quit does not open the app again: when it is opened is up to the user.
    reviewLastUpdateAttempt([{ ...long, trigger: "quit" }]);
    expect(updated.sent).toEqual([]);
    reviewLastUpdateAttempt([{ ...long, trigger: "restart" }]);
    expect(updated.sent).toEqual(["relaunch_missed"]);
    updated.uninstall();
  });
});
