import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { clearShotLeftovers, isHiddenHelper } from "./shot-leftovers";
import { SHOT_FOLDER, SHOT_PROFILE, SHOT_VIEW_FOLDER, withShotTempDir } from "./shot-temp-dir";

const windows = process.platform === "win32";
let root: string;
const started: Bun.Subprocess[] = [];
const browsers: number[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "shot-test-")));
});

afterEach(async () => {
  for (const child of started.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  for (const browser of browsers.splice(0)) if (runs(browser)) process.kill(browser, "SIGKILL");
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

/** Stands in for Chrome: started with a capture's flags, and running on when its command is gone, as Chrome has. */
const BROWSER = `[process.execPath, "-e", "setInterval(() => {}, 1000)", "--", "--headless=new",
  "--user-data-dir=" + profile, "--window-size=800,600", "--remote-debugging-pipe", "about:blank"]`;

/** A command with a capture under way in `root`; its first line of output is the browser's pid. */
async function startCapture(before = "", wrap: string[] = []): Promise<{ command: Bun.Subprocess<"ignore", "pipe", "inherit">; browser: number }> {
  const script = `
    const { endWithCommand, withShotTempDir } = await import(${JSON.stringify(join(import.meta.dir, "shot-temp-dir.ts"))});
    await withShotTempDir(${JSON.stringify(SHOT_FOLDER)}, async (dir) => {
      const profile = require("path").join(dir, ${JSON.stringify(SHOT_PROFILE)});
      require("fs").mkdirSync(profile);
      const browser = Bun.spawn(${BROWSER}, { stdio: ["ignore", "ignore", "ignore"] });
      endWithCommand(browser);
      console.log(browser.pid);
      ${before}
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    });`;
  const command = Bun.spawn([...wrap, process.execPath, "-e", script], {
    env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root }, stdin: "ignore", stdout: "pipe", stderr: "inherit",
  });
  started.push(command);
  const { value } = await command.stdout.getReader().read();
  const browser = Number(new TextDecoder().decode(value));
  browsers.push(browser);
  return { command, browser };
}

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function ends(pid: number): Promise<boolean> {
  for (let waited = 0; waited < 5_000 && runs(pid); waited += 50) await Bun.sleep(50);
  return !runs(pid);
}

function leftover(name: string, ageHours = 25): string {
  const folder = join(root, name);
  mkdirSync(join(folder, SHOT_PROFILE), { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, SHOT_PROFILE, "Local State"), "{}");
  age(folder, ageHours);
  return folder;
}

function age(folder: string, hours = 25): void {
  const then = new Date(Date.now() - hours * 60 * 60_000);
  utimesSync(folder, then, then);
}

const sweep = () => clearShotLeftovers(new AbortController().signal, root);

test("a capture that ends, or fails, leaves no folder", async () => {
  let made = "";
  expect(await withShotTempDir(SHOT_FOLDER, async (dir) => {
    made = dir;
    writeFileSync(join(dir, "file"), "");
    return "drawn";
  })).toBe("drawn");
  expect(existsSync(made)).toBe(false);
  const failed = withShotTempDir(SHOT_FOLDER, async (dir) => {
    made = dir;
    throw new Error("Timed out waiting for the desktop pane screenshot renderer.");
  });
  await expect(failed).rejects.toThrow("Timed out");
  expect(existsSync(made)).toBe(false);
  // The command listens for its end only while a capture runs.
  expect(process.listenerCount("SIGTERM")).toBe(0);
});

test.skipIf(windows).each(["SIGINT", "SIGTERM", "SIGHUP"] as const)("%s ends the command as ever, its browser and folder gone first", async (signal) => {
  const { command, browser } = await startCapture();
  command.kill(signal);
  await command.exited;
  expect(command.signalCode).toBe(signal);
  expect(readdirSync(root)).toEqual([]);
  expect(await ends(browser)).toBe(true);
});

test.skipIf(!windows)("Ctrl-C ends the command with its usual status on Windows, its browser and folder gone first", async () => {
  // No test can press the keys: this is what the runtime does when they are.
  const { command, browser } = await startCapture('setTimeout(() => process.emit("SIGINT", "SIGINT"), 50);');
  // STATUS_CONTROL_C_EXIT, 0xc000013a, of which Bun hands over the last byte.
  expect(await command.exited).toBe(0x3a);
  expect(readdirSync(root)).toEqual([]);
  expect(await ends(browser)).toBe(true);
});

test("an early process exit keeps its status and leaves nothing", async () => {
  const { command, browser } = await startCapture("setTimeout(() => process.exit(3), 50);");
  expect(await command.exited).toBe(3);
  expect(readdirSync(root)).toEqual([]);
  expect(await ends(browser)).toBe(true);
});

test.skipIf(windows)("a signal the command was started to ignore still does not end it", async () => {
  const { command } = await startCapture("setTimeout(() => process.exit(4), 500);", ["sh", "-c", 'trap "" HUP; exec "$0" "$@"']);
  command.kill("SIGHUP");
  expect(await command.exited).toBe(4);
});

test("what a killed command left is cleared by a capture a day later, the browser it left running too", async () => {
  const { command, browser } = await startCapture();
  command.kill("SIGKILL");
  await command.exited;
  const [name] = readdirSync(root);
  // Windows ends a command's children with it.
  expect(await (windows ? ends(browser) : runs(browser))).toBe(true);
  await sweep();
  expect(readdirSync(root)).toEqual([name!]);
  age(join(root, name!));
  await Promise.all([sweep(), sweep()]);
  expect(readdirSync(root)).toEqual([]);
  expect(await ends(browser)).toBe(true);
}, 60_000);

test("a leftover in use stays until it is let go, and no process is stopped for it", async () => {
  const sitting = leftover(`${SHOT_FOLDER}aaaaa1`);
  const open = leftover(`${SHOT_FOLDER}aaaaa2`);
  const named = leftover(`${SHOT_FOLDER}aaaaa3`);
  // A capture whose command still runs, however old its folder's date.
  const live = await startCapture();
  const liveName = readdirSync(root).find((name) => !name.includes("aaaaa"))!;
  age(join(root, liveName));
  const wait = "setInterval(() => {}, 1000)";
  const inside = Bun.spawn([process.execPath, "-e", wait], { cwd: join(sitting, SHOT_PROFILE), stdio: ["ignore", "ignore", "ignore"] });
  const naming = Bun.spawn([process.execPath, "-e", wait, "--", join(named, SHOT_PROFILE)], { stdio: ["ignore", "ignore", "ignore"] });
  started.push(inside, naming);
  const file = openSync(join(open, SHOT_PROFILE, "Local State"), "r");
  await sweep();
  expect(readdirSync(root).filter((name) => name.includes("aaaaa")).length).toBe(3);
  expect([live.browser, inside.pid, naming.pid].map(runs)).toEqual([true, true, true]);
  closeSync(file);
  for (const child of [inside, naming, live.command]) {
    child.kill("SIGKILL");
    await child.exited;
  }
  await sweep();
  expect(readdirSync(root)).toEqual([]);
}, 60_000);

test("only a day-old folder with this tool's own name and content is cleared", async () => {
  leftover(`${SHOT_FOLDER}Old123`);
  const view = join(root, `${SHOT_VIEW_FOLDER}Old123`);
  mkdirSync(join(view, "search"), { recursive: true, mode: 0o700 });
  for (const file of ["cli-pane-shot-entry.js", "styles.css", join("search", "names.chunk.js")]) writeFileSync(join(view, file), "");
  age(view);

  const kept = [`${SHOT_FOLDER}Young1`, `${SHOT_FOLDER}Other1`, `${SHOT_VIEW_FOLDER}Other1`, `${SHOT_FOLDER}Links1`,
    // Near misses: too short, too long, another character, another prefix or case.
    `${SHOT_FOLDER}abcde`, `${SHOT_FOLDER}abcdefg`, `${SHOT_FOLDER}abc-ef`, `${SHOT_FOLDER}abc123.bak`, `my-${SHOT_FOLDER}abc123`, "gloom-pane-shots-abc123", `${SHOT_VIEW_FOLDER}abcde`];
  leftover(kept[0]!, 23);
  for (const name of kept.slice(1, 3)) {
    writeFileSync(join(leftover(name), "notes.txt"), "mine");
    age(join(root, name));
  }
  const target = leftover("target");
  // A link's own date cannot be set everywhere; what matters is that it is never followed.
  symlinkSync(target, join(root, kept[3]!), "junction");
  for (const name of kept.slice(4)) leftover(name);

  await sweep();
  expect(readdirSync(root).sort()).toEqual([...kept, "target"].sort());
  expect(existsSync(join(target, SHOT_PROFILE, "Local State"))).toBe(true);
}, 60_000);

test("only programs known to leave captures alone may hide what they have open", () => {
  const known: Array<[name: string, command: string]> = [
    ["sshd", "sshd: user@pts/0"], ["sshd-session", "sshd-session: user@notty"],
    ["systemd", "/usr/lib/systemd/systemd --user"], ["chrome", "/opt/google/chrome/chrome --type=renderer --lang=en"],
  ];
  // One of these keeps every folder: a program nobody knows, and others under the SSH server's name.
  const unknown: typeof known = [
    ["editor", "/usr/bin/editor notes.txt"], ["sshd", "/home/user/bin/sshd /tmp"], ["sshd-session", "sshd-sessions: user"],
    ["editor", "sshd: user@pts/0"], ["chrome", "/opt/google/chrome/chrome"],
  ];
  expect(known.filter((process) => !isHiddenHelper(...process))).toEqual([]);
  expect(unknown.filter((process) => isHiddenHelper(...process))).toEqual([]);
});
