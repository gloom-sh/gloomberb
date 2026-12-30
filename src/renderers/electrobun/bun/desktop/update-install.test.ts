import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { UpdateFailureReport } from "../../../../api-client";
import { updateFailureReason } from "../../../../updater/failure";
import { forgetStagedUpdate, installUpdateFailureReporter, noteUpdateStaged, reviewLastUpdateAttempt, type UpdateReportState } from "../../../../telemetry/update-failures";
import { createUpdateInstaller, decideInstall, findDesktopInstall, installWaitingUpdate, removeOrphanedCopies, type InstallHost, type StagedUpdate, type UpdateInstaller } from "./update-install";
import { downloadStableArchive } from "./update-download";
import { createElectrobunDesktopUpdater, type ElectrobunUpdaterApi } from "./update";
import { assertReplaceable, exchangeFolders, othersRunFrom, windowsSwapTask, type WindowsSwapRequest } from "./update-swap";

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

function testHost(): InstallHost {
  return {
    now: () => (clock += 1),
    unpack: async (_archive, folder) => writeApp(folder, NEW.version, NEW.hash),
    runTool: async () => { throw new Error("unexpected codesign"); },
    startBun: async () => 0,
    sameDisk: () => true,
    assertReplaceable: () => {},
    bundleAccess: () => ({ writable: true, own: true }),
    exchange: (left, right) => {
      renameSync(left, `${left}.x`);
      renameSync(right, left);
      renameSync(`${left}.x`, right);
    },
    replace: () => { throw new Error("not expected"); },
    inUseElsewhere: () => false,
    startWindowsSwap: () => {},
    removeWindowsSwapTask: () => {},
  };
}

/** One start of the app in `work`, as its version there then. */
function start(platform: "linux" | "win32", host: Partial<InstallHost> = {}): UpdateInstaller {
  const install = findDesktopInstall(join(work, "app", "bin", "bun"), platform)!;
  return createUpdateInstaller(install, { ...testHost(), ...host });
}

async function waitFor(condition: () => boolean): Promise<boolean> {
  for (let look = 0; look < 2_000 && !condition(); look += 1) await Bun.sleep(5);
  return condition();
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
    const unpacking = Promise.withResolvers<void>();
    const unpacked = Promise.withResolvers<void>();
    const app = start("linux", {
      exchange: () => { exchanges += 1; },
      unpack: async (_archive, folder) => {
        unpacking.resolve();
        await unpacked.promise;
        writeApp(folder, NEW.version, NEW.hash);
      },
    });
    app.installAtQuit("stable");
    const preparing = app.prepare(archive, NEW);
    await unpacking.promise;
    app.installAtQuit("stable");
    expect(exchanges).toBe(0);
    unpacked.resolve();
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

  test("a full disk, where nothing can be written down, still takes the update and clears up after it", async () => {
    const app = start("linux");
    await app.prepare(archive, NEW);
    // In the way of every save.
    mkdirSync(`${recordPath()}.partial`);
    app.installAtQuit("stable");
    expect(installedHash()).toBe("new");
    expect(outcomes(start("linux"))).toEqual([]);
    expect(existsSync(recordPath())).toBe(false);
  });

  test("how it went is told once it can be written that it was, and reading it never stops a launch", async () => {
    const app = start("linux", { exchange: () => { throw systemError("EACCES"); } });
    await app.prepare(archive, NEW);
    app.installAtQuit("stable");
    mkdirSync(`${recordPath()}.partial`);
    expect(outcomes(start("linux"))).toEqual([]);
    rmSync(`${recordPath()}.partial`, { recursive: true });
    expect(outcomes(start("linux"))).toEqual(["quit:permission_denied"]);
  });

  test("a Restart that came back on the old version is said once, a quit that did is not", async () => {
    const failing = { exchange: () => { throw systemError("EACCES"); } };
    const app = start("linux", failing);
    await app.prepare(archive, NEW);
    app.installAtQuit("stable");
    const next = start("linux", failing);
    outcomes(next);
    expect(next.takeFailedRestart()).toBeNull();
    await next.beginRestart("stable", async () => {});
    next.installAtQuit("stable");
    const back = start("linux");
    outcomes(back);
    expect([back.takeFailedRestart(), back.takeFailedRestart()]).toEqual(["permission_denied", null]);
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
    expect(await failure({ startBun: async () => { throw systemError("ENOENT"); } })).toMatchObject({ code: "ENOENT" });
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

describe("checking a downloaded Mac app", () => {
  const signed = { code: 0, output: "Authority=Developer ID Application\nTeamIdentifier=ABC1234567" };

  function bundle(path: string, version: string, hash: string) {
    const contents = join(path, "Contents");
    writeApp(contents, version, hash);
    renameSync(join(contents, "bin"), join(contents, "MacOS"));
  }

  beforeEach(() => bundle(join(work, "Gloom.app"), "1.0.0", "old"));

  function mac(display: { code: number; output: string } | Error, verify = 0, start = 0) {
    const app = join(work, "Gloom.app");
    const updates = join(work, "self-extraction");
    const calls: string[][] = [];
    let unpacked = "";
    const install = { app, updates, platform: "darwin", identifier: "test.app", channel: "stable", version: "1.0.0", hash: "old" };
    const installer = createUpdateInstaller(install, {
      ...testHost(),
      unpack: async (_archive, folder) => {
        unpacked = folder;
        bundle(folder, NEW.version, NEW.hash);
      },
      runTool: async (command) => {
        calls.push(command);
        if (display instanceof Error) throw display;
        return command[1] === "-d" ? display : { code: verify, output: "" };
      },
      startBun: async (command) => { calls.push(command); return start; },
    });
    return { installer, calls, app, folder: () => unpacked };
  }

  async function refused({ installer, app }: ReturnType<typeof mac>, message: RegExp) {
    await expect(installer.prepare(archive, NEW)).rejects.toThrow(message);
    installer.installAtQuit("stable");
    expect(readFileSync(join(app, "Contents", "MacOS", "bun"), "utf8")).toBe("old");
    expect(readdirSync(join(work, "self-extraction"))).toEqual(["new.tar"]);
  }

  test("a signature mismatch stops before the downloaded program starts", async () => {
    const update = mac(signed, 1);
    await refused(update, /signature does not match/);
    expect(update.calls).toEqual([
      ["/usr/bin/codesign", "-d", "--verbose=2", update.app],
      ["/usr/bin/codesign", "--verify", "--deep", "--strict", "-R", '=anchor apple generic and certificate leaf[subject.OU] = "ABC1234567"', update.folder()],
    ]);
  });

  test("missing, failed or inconclusive codesign stops before the downloaded program starts", async () => {
    for (const display of [
      systemError("ENOENT"),
      { code: 1, output: signed.output },
      { code: 1, output: "permission denied" },
      { code: 1, output: "Signature=adhoc" },
      { code: 0, output: "" },
      { code: 0, output: "TeamIdentifier=not set" },
      { code: 0, output: "TeamIdentifier=unexpected" },
      { code: 0, output: `${signed.output}\nTeamIdentifier=XYZ1234567` },
      { code: 0, output: `${signed.output}\nSignature=adhoc` },
    ]) {
      const update = mac(display);
      await refused(update, /codesign/);
      expect(update.calls).toEqual([["/usr/bin/codesign", "-d", "--verbose=2", update.app]]);
    }
  });

  test.each(["unsigned", "ad-hoc"])("an %s build checks that the update starts and installs it at quit", async (kind) => {
    const update = mac(kind === "unsigned"
      ? { code: 1, output: `${join(work, "Gloom.app")}: code object is not signed at all` }
      : { code: 0, output: "Signature=adhoc\nTeamIdentifier=not set" });
    await update.installer.prepare(archive, NEW);
    expect(update.calls).toEqual([
      ["/usr/bin/codesign", "-d", "--verbose=2", update.app],
      [join(update.folder(), "Contents", "MacOS", "bun"), "--version"],
    ]);
    update.installer.installAtQuit("stable");
    expect(readFileSync(join(update.app, "Contents", "MacOS", "bun"), "utf8")).toBe("new");
  });

  test("a verified app that does not start is refused", async () => {
    const update = mac(signed, 0, 1);
    await refused(update, /does not start/);
    expect(update.calls.map((command) => command[1])).toEqual(["-d", "--verify", "--version"]);
  });
});

/** The rules of the real system, for an app another user owns or one its owner may not write. */
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an app bundle this user cannot write", () => {
  const app = () => join(work, "app");
  const beside = () => readdirSync(work).filter((name) => name.startsWith(".app.update-"));
  const access = (own: boolean) => ({ assertReplaceable, exchange: exchangeFolders, bundleAccess: () => ({ writable: false, own }) });

  test("cannot change places with a folder elsewhere, so its update is unpacked beside it and goes in", async () => {
    chmodSync(join(app(), "bin"), 0o555);
    chmodSync(app(), 0o555);
    const elsewhere = join(work, "self-extraction", "elsewhere");
    writeApp(elsewhere, NEW.version, NEW.hash);
    expect(() => exchangeFolders(app(), elsewhere)).toThrow("EACCES");

    const first = start("linux", access(true));
    await first.prepare(archive, NEW);
    expect(readRecord().folder).toStartWith(join(work, ".app.update-"));
    first.installAtQuit("stable");
    expect(installedHash()).toBe("new");
    // The old copy goes, though its folders may not be written.
    expect(outcomes(start("linux"))).toEqual(["quit:installed"]);
    expect(await waitFor(() => beside().length === 0)).toBe(true);
  });

  test("one unpacked elsewhere before is not offered, and Restart says so while the app is open", async () => {
    await start("linux").prepare(archive, NEW);
    const locked = start("linux", access(true));
    expect(locked.isPrepared("new")).toBe(false);
    const opened: string[] = [];
    await expect(locked.beginRestart("stable", async (path) => { opened.push(path); })).rejects.toMatchObject({ code: "permission_denied" });
    expect(opened).toEqual([]);
    await locked.prepare(archive, NEW);
    expect(locked.isPrepared("new")).toBe(true);
  });

  test("another user's leaves one copy only an administrator can delete, and never a second", async () => {
    const old = join(work, `.app.update-abc-${DEAD_PID.toString(36)}`);
    mkdirSync(join(old, "bin"), { recursive: true });
    // Its own folder takes no changes, as another user's does not.
    const install = start("linux", access(false));
    await install.prepare(archive, NEW);
    expect(existsSync(old)).toBe(false);
    install.discard();
    expect(await waitFor(() => beside().length === 0)).toBe(true);

    mkdirSync(old);
    // Held as one at work is: this cannot be deleted.
    renameSync(old, join(work, `.app.update-abc-${process.pid.toString(36)}`));
    await expect(start("linux", access(false)).prepare(archive, NEW)).rejects.toMatchObject({ code: "permission_denied" });
    expect(beside()).toHaveLength(1);
  });

  test("a folder that takes no changes refuses the update before it is offered", async () => {
    chmodSync(work, 0o555);
    try {
      await expect(start("linux", { assertReplaceable }).prepare(archive, NEW)).rejects.toMatchObject({ code: "EACCES" });
    } finally {
      chmodSync(work, 0o755);
    }
    expect(existsSync(recordPath())).toBe(false);
  });

  test.skipIf(process.platform !== "darwin")("so does an app locked in Finder", () => {
    Bun.spawnSync(["/usr/bin/chflags", "uchg", app()]);
    try {
      expect(() => assertReplaceable(app())).toThrow("EPERM");
    } finally {
      Bun.spawnSync(["/usr/bin/chflags", "nouchg", app()]);
    }
    expect(() => assertReplaceable(app())).not.toThrow();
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
      // Another update: the same one keeps count of its tries, also when it is unpacked again.
      rmSync(recordPath(), { force: true });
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
    // Settled, which is what the helper looks for. No later load and save loses it.
    const settled = [{ id: requests[0]!.id, outcome: "helper_not_started" }];
    expect(readRecord().runs).toMatchObject(settled);
    expect(start("win32").isPrepared("new")).toBe(true);
    expect(readRecord().runs).toMatchObject(settled);
    expect(outcomes(start("win32"))).toEqual(["launch:helper_not_started"]);
  });

  test("nothing that goes wrong with a waiting update stops the launch", async () => {
    await prepared();
    const app = start("win32", helper([`started ${DEAD_PID}`]));
    expect(await installWaitingUpdate(app, () => Promise.reject(new SyntaxError("config.json")), () => true)).toBe(false);
    expect(await installWaitingUpdate(app, async () => "stable", () => { throw new Error("no quit"); })).toBe(false);
    expect(await installWaitingUpdate(start("win32"), async () => "stable", () => true)).toBe(false);
  });

  test("clearing up takes only what the helper moved, from the update folder", async () => {
    const theirs = join(work, "previous-photos");
    const kept = join(work, "self-extraction", "previous-photos");
    const moved = join(work, "self-extraction", "previous-6g8-my2iug0y");
    const outside = join(work, "previous-6g8-my2iug0y");
    for (const path of [theirs, kept, moved, outside]) mkdirSync(path);
    await removeOrphanedCopies(findDesktopInstall(join(work, "app", "bin", "bun"), "win32"));
    expect([theirs, kept, moved, outside].map((path) => existsSync(path))).toEqual([true, true, false, true]);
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

describe("what the header shows after a Restart that came back on the old version", () => {
  test("that it failed and why, once, and the update again at the retry", async () => {
    await start("linux").prepare(archive, NEW);
    const restarted = start("linux", { exchange: () => { throw systemError("EACCES"); } });
    await restarted.beginRestart("stable", async () => {});
    restarted.installAtQuit("stable");

    const installer = start("linux");
    outcomes(installer);
    const found = { version: NEW.version, hash: NEW.hash, updateAvailable: true, updateReady: false, error: "" };
    const electrobun = {
      checkForUpdate: async () => found,
      downloadUpdate: async () => { throw new Error("It is unpacked already."); },
      updateInfo: () => found,
      clearStatusHistory: () => {},
      getStatusHistory: () => [],
      onStatusChange: () => {},
      setUpdateSource: () => {},
      localInfo: { channel: async () => "stable", baseUrl: async () => "https://example.com" },
    } as unknown as ElectrobunUpdaterApi;
    const updater = createElectrobunDesktopUpdater(electrobun, { installer, runningVersion: "1.0.0" });
    const seen: string[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await updater.download({}, (progress) => {
        if (progress.phase === "error" || progress.phase === "ready") seen.push(progress.failure ? updateFailureReason(progress.failure) : progress.phase);
      });
    }
    expect(seen).toEqual(["no permission to replace the app", "ready"]);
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

  test("not_restarted only when the app was cut off, and nothing once the new version runs", () => {
    const old = reporter("1.0.0");
    noteUpdateStaged("1.1.0", "stable");
    // A quit that left it waiting: its tries were spent, or the app was only being opened again.
    forgetStagedUpdate();
    reviewLastUpdateAttempt([]);
    expect(old.sent).toEqual([]);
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

describe("stable desktop archive downloads", () => {
  const originalFetch = globalThis.fetch;
  const file = "stable-macos-arm64-Gloom.app.tar.zst";
  const manifest = { version: "1.2.3", channel: "stable", artifact: { file } };
  const latest = `https://github.com/gloom-sh/gloomberb/releases/latest/download/${file}?cache=transaction`;
  const github = `https://github.com/gloom-sh/gloomberb/releases/download/v1.2.3/${file}`;
  const mirror = `https://downloads.gloom.sh/v1.2.3/${file}`;
  const checksum = new Bun.CryptoHasher("sha256").update("archive").digest("hex");
  const requests: string[] = [];
  let resets = 0;

  beforeEach(() => { requests.length = 0; resets = 0; });
  afterEach(() => { globalThis.fetch = originalFetch; });

  function serve(...responses: Response[]) {
    globalThis.fetch = (async url => {
      requests.push(String(url));
      const response = responses.shift();
      if (!response) throw new Error("Unexpected download");
      return response;
    }) as typeof fetch;
  }

  const save = async (response: Response) => {
    const reader = response.body!.getReader();
    const parts: Uint8Array[] = [];
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      parts.push(chunk.value);
    }
    writeFileSync(archive, Buffer.concat(parts));
  };
  const reset = () => { resets++; };
  const run = () => downloadStableArchive(manifest, latest, save, reset);
  const missing = () => new Response(null, { status: 404 });
  const sidecar = () => new Response(`${checksum}  ${file}\n`);

  test("pins a partial GitHub download and verifies the mirror against the same release", async () => {
    serve(sidecar(), new Response("cut", { headers: { "content-length": "9" } }), new Response("archive"));
    expect(await run()).toBe(true);
    expect(requests).toEqual([github + ".sha256", github, mirror]);
    expect(readFileSync(archive, "utf8")).toBe("archive");
    expect(resets).toBe(1);
  });

  test("a missing mirror retries the pinned GitHub URL only once", async () => {
    serve(sidecar(), missing(), missing(), new Response("archive"));
    expect(await run()).toBe(true);
    expect(requests).toEqual([github + ".sha256", github, mirror, github]);
    expect(resets).toBe(2);
  });

  test.each(["stall", "trickle"])("bounds every attempt through final GitHub failure on a %s", async kind => {
    jest.useFakeTimers();
    try {
      const durations: number[] = [];
      globalThis.fetch = (async (url, options) => {
        requests.push(String(url));
        if (requests.length === 1) return sidecar();
        const primary = requests.length === 2;
        const signal = options!.signal!;
        const start = Date.now();
        let chunks = 0;
        return new Response(new ReadableStream<Uint8Array>({
          start(output) {
            signal.addEventListener("abort", () => {
              durations.push(Date.now() - start);
              output.error(signal.reason);
            });
          },
          pull(output) {
            if (chunks) jest.advanceTimersByTime(kind === "stall" ? 20_000 : 10_000);
            if (signal.aborted) return;
            // A missing deadline must fail the test, not leave an infinite stream.
            if (chunks > 2_160) throw new Error("No transfer deadline");
            // Meet the first window exactly, then miss the floor by one byte.
            output.enqueue(new Uint8Array(primary ? 3_000_000 - chunks : 1));
            chunks++;
          },
        }, { highWaterMark: 0 }));
      }) as typeof fetch;

      await expect(run()).rejects.toThrow("Update download timed out");
      expect(requests).toEqual([github + ".sha256", github, mirror, github]);
      expect(resets).toBe(2);
      expect(durations).toEqual(kind === "stall" ? [20_000, 20_000, 20_000] : [20_000, 30 * 60_000, 6 * 60 * 60_000]);
    } finally {
      jest.useRealTimers();
    }
  });

  test.each(["missing", "wrong file"])("stops before any archive request on a bad checksum response (%s)", async kind => {
    serve(kind === "missing" ? missing() : new Response(checksum + "  other.tar.zst"));
    await expect(run()).rejects.toThrow("GitHub checksum");
    expect(requests).toEqual([github + ".sha256"]);
  });

  test("a corrupt GitHub archive never switches to the mirror", async () => {
    serve(sidecar(), new Response("corrupt"));
    await expect(run()).rejects.toThrow("checksum mismatch");
    expect(requests).toEqual([github + ".sha256", github]);
  });

  test("Windows uses its own archive and the original GitHub checksum on the final retry", async () => {
    const windows = "stable-win-x64-Gloom.tar.zst";
    serve(new Response(`${checksum}  ${windows}\n`), missing(), missing(), new Response("corrupt"));
    await expect(downloadStableArchive({ ...manifest, artifact: { file: windows } }, latest.replace(file, windows), save, reset))
      .rejects.toThrow("checksum mismatch");
    expect(requests).toEqual([github + ".sha256", github, mirror, github].map(url => url.replace(file, windows)));
  });

  test("a checksum mismatch aborts before publishing or retrying", async () => {
    serve(sidecar(), missing(), new Response("corrupt"));
    await expect(run()).rejects.toThrow("checksum mismatch");
    expect(requests).toEqual([github + ".sha256", github, mirror]);
    expect(readFileSync(archive, "utf8")).toBe("");
  });

  test("disk errors do not switch hosts", async () => {
    serve(sidecar(), new Response("archive"));
    await expect(downloadStableArchive(manifest, latest, async () => { throw new Error("ENOSPC"); }, reset))
      .rejects.toThrow("ENOSPC");
    expect(requests).toEqual([github + ".sha256", github]);
  });

  test("leaves custom sources, other files and prereleases to the SDK", async () => {
    serve();
    expect(await downloadStableArchive(manifest, latest.replace("github.com", "example.org"), save, reset)).toBe(false);
    expect(await downloadStableArchive({ ...manifest, version: "1.2.3-nightly.1" }, latest, save, reset)).toBe(false);
    expect(await downloadStableArchive({ ...manifest, channel: "nightly" }, latest, save, reset)).toBe(false);
    expect(await downloadStableArchive({ ...manifest, artifact: { file: "other.tar.zst" } }, latest, save, reset)).toBe(false);
    expect(requests).toHaveLength(0);
  });
});
