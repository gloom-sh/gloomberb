import { describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { detectUpdateAction } from "../src/updater";
import { PACKAGE_NAME } from "../src/version";
import { testAppEnv, writeProjectBunSettings } from "./test-app-env";

const root = join(import.meta.dir, "..");
const binDir = join(root, "bin");
const withoutBun = createRequire(import.meta.url)(join(binDir, "without-bun.cjs")) as {
  useNodeOnWindows(launcher: string, platform?: string): boolean;
};
const windows = process.platform === "win32";
const node = Bun.which("node");
const npm = Bun.which("npm");
const STUB_NAME = "@gloom-sh/terminal";

function scratch(): string {
  const parent = join(homedir(), ".cache", "gloom-smoke");
  mkdirSync(parent, { recursive: true });
  return realpathSync(mkdtempSync(join(parent, "npm-without-bun-")));
}

/** In place of the app: says what it was started with, and exits 7. */
const ENTRY = `
import { homedir } from "node:os";
console.log(JSON.stringify({
  pid: process.pid,
  args: process.argv.slice(2),
  cwd: process.cwd(),
  launcher: process.argv[1],
  pwd: process.env.PWD,
  home: process.env.HOME || homedir(),
  env: Object.fromEntries(["FROM_DOTENV", "EXPORTED", "GLOOMBERB_CALLER_CWD", "GLOOMBERB_SH_HOME"].map((name) => [name, process.env[name]])),
}));
process.exit(7);
`;

/** The package in `dir` with ENTRY for the app: the launcher and what it reads, and a package.json that makes it ESM. */
function writePackage(dir: string): string {
  mkdirSync(join(dir, "bin"), { recursive: true });
  mkdirSync(join(dir, "src", "cli"), { recursive: true });
  for (const file of ["bin/gloom", "bin/without-bun.cjs", "src/cli/caller-folder.ts"]) copyFileSync(join(root, file), join(dir, file));
  chmodSync(join(dir, "bin", "gloom"), 0o755);
  writeFileSync(join(dir, "src", "cli", "entry.ts"), ENTRY);
  const { bin, scripts: { preinstall } } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: STUB_NAME, version: "1.0.0", type: "module", bin, scripts: { preinstall } }));
  return join(dir, "bin", "gloom");
}

function run(command: string[], cwd: string, env: Record<string, string | undefined>) {
  // npm and the shims it writes are batch files on Windows. cmd strips the outer quotes and reads the rest as it is.
  const batch = command[0]!.toLowerCase().endsWith(".cmd");
  const cmd = batch
    ? [process.env.ComSpec ?? "cmd.exe", "/d", "/s", "/c", `"${command.map((part) => `"${part}"`).join(" ")}"`]
    : command;
  const child = Bun.spawnSync(cmd, { cwd, env: testAppEnv(env), stdout: "pipe", stderr: "pipe", windowsVerbatimArguments: batch });
  return { pid: child.pid, exitCode: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
}

describe("the package's command", () => {
  // Bun reads the .env and bunfig.toml of the folder it starts in before any of Gloom runs, so each way the command is
  // installed has to start it elsewhere: Bun and npm link the launcher, or write a Windows shim from its first line.
  test.skipIf(!node || !npm)("starts the same way from a project with its own Bun settings", () => {
    const dir = scratch();
    try {
      const source = join(dir, "source");
      const launcher = writePackage(source);
      const archive = join(dir, "package.tgz");
      const packed = run([process.execPath, "pm", "pack", "--filename", archive, "--ignore-scripts", "--quiet"], source, {});
      expect(packed.exitCode, packed.stderr).toBe(0);

      const bunInstall = join(dir, "bun install");
      const byBun = run([process.execPath, "install", "--global", archive], dir, { BUN_INSTALL: bunInstall });
      expect(byBun.exitCode, byBun.stderr).toBe(0);
      const prefix = join(dir, "npm prefix");
      mkdirSync(join(prefix, "lib"), { recursive: true });
      const byNpm = run([npm!, "install", "--global", "--prefix", prefix, "--offline", "--no-audit", "--no-fund", archive], dir, {
        npm_config_cache: join(dir, "npm cache"), npm_config_update_notifier: "false",
      });
      expect(byNpm.exitCode, byNpm.stderr).toBe(0);

      const project = join(dir, "a project");
      mkdirSync(project);
      writeProjectBunSettings(project, { FROM_DOTENV: "yes", EXPORTED: "from the .env" });
      // Windows has no HOME, and a work PC's HOMEDRIVE and HOMEPATH can name a network drive, which sh there reads.
      const networkHome = join(dir, "network home");
      mkdirSync(networkHome);
      const homeEnv = windows ? { HOME: undefined, HOMEDRIVE: networkHome.slice(0, 2), HOMEPATH: networkHome.slice(2) } : {};
      const starts: Array<{ name: string; command: string[]; execs?: boolean; remover?: string; remove?: string[] }> = [
        {
          name: "bun install -g", command: [join(bunInstall, "bin", windows ? "gloom.exe" : "gloom")], execs: !windows,
          remover: "bun remove -g", remove: [process.execPath, "remove", "-g", STUB_NAME],
        },
        {
          name: "npm install -g", command: [windows ? join(prefix, "gloomberb.cmd") : join(prefix, "bin", "gloomberb")], execs: !windows,
          remover: "npm uninstall -g", remove: [npm!, "uninstall", "-g", STUB_NAME],
        },
        { name: "Node", command: [node!, launcher] },
      ];
      // cmd reads its own characters again in what a .cmd shim is given.
      const args = ["shot", "--output", "chart 1.png", "/ES", "", ...(windows ? [] : ["*", "$HOME", "it's \"quoted\""])];
      for (const { name, command, execs, remover, remove } of starts) {
        const started = run([...command, ...args], project, { EXPORTED: "by the user", ...homeEnv });
        expect(started.exitCode, `${name}: ${started.stderr}`).toBe(7);
        const seen = JSON.parse(started.stdout);
        expect({ name, args: seen.args, cwd: seen.cwd, env: seen.env }).toEqual({ name, args, cwd: project, env: { EXPORTED: "by the user" } });
        if (!windows) expect(seen.pwd ?? project, name).toBe(project);
        // Gloom's data folder is in it.
        expect(seen.home, name).toBe(windows ? process.env.USERPROFILE! : process.env.HOME!);
        // The updater tells how Gloom was installed from this path.
        expect(seen.launcher.replaceAll("\\", "/"), name).toEndWith("/bin/gloom");
        // Bun replaces the launcher's process, so signals and the exit status are its own.
        if (execs) expect(seen.pid, name).toBe(started.pid);
        if (!remove) continue;
        // On Windows the updater says to remove the package this way, which has to take the command away.
        expect(detectUpdateAction(process.execPath, [process.execPath, seen.launcher], "win32"), name)
          .toMatchObject({ remove: `${remover} ${PACKAGE_NAME}` });
        const removed = run(remove, dir, { BUN_INSTALL: bunInstall, npm_config_prefix: prefix, npm_config_cache: join(dir, "npm cache"), npm_config_update_notifier: "false" });
        expect(removed.exitCode, `${name}: ${removed.stderr}`).toBe(0);
        expect(existsSync(command[0]!), name).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // Gloom's data is under HOME when the user has set it, else in the user's profile. sh sets a HOME of its own when
  // there is none, which must not move the data, and Node none, so there HOME is always the user's.
  test.skipIf(!windows || !node)("keeps the data folder on Windows whichever sh or Node starts it", () => {
    const dir = scratch();
    try {
      const launcher = writePackage(join(dir, "source"));
      const shells = ["Program Files\\Git\\bin", "Program Files\\Git\\usr\\bin", "msys64\\usr\\bin", "cygwin64\\bin"]
        .map((folder) => `C:\\${folder}\\sh.exe`).filter((sh) => existsSync(sh));
      expect(shells.length).toBeGreaterThan(0);
      const cases = [
        { name: "no HOME", data: [], sh: "profile", node: "profile" },
        { name: "no HOME, data in the profile and on the drive", data: ["profile", "drive"], sh: "profile", node: "profile" },
        { name: "HOME on the drive, with the data", home: "drive", data: ["drive"], sh: "drive", node: "drive" },
        // sh could have set this one.
        { name: "HOME on the drive, no data", home: "drive", data: [], sh: "profile", node: "drive" },
        { name: "HOME in a folder sh never sets", home: "own", data: ["profile", "own"], sh: "own", node: "own" },
      ];
      cases.forEach(({ name, home, data, sh: withSh, node: withNode }, index) => {
        const folder = (which: string) => join(dir, `case ${index}`, which);
        for (const which of ["profile", "drive", "own"]) mkdirSync(folder(which), { recursive: true });
        for (const which of data) mkdirSync(join(folder(which), ".gloomberb"));
        const env = {
          HOME: home && folder(home), USERPROFILE: folder("profile"), HOMEDRIVE: dir.slice(0, 2), HOMEPATH: folder("drive").slice(2),
        };
        for (const [starter, expected] of [...shells.map((sh) => [sh, withSh] as const), [node!, withNode] as const]) {
          if (!home && starter !== node) {
            // Without a HOME of sh's own this case would pass whatever the launcher does.
            const made = run([starter, "-c", '"$1" -p process.env.HOME', "sh", process.execPath], dir, env).stdout.trim();
            if (index === 0) console.log(`${starter} sets HOME to ${made}`);
            expect(made, starter).not.toBe(folder("profile"));
          }
          const started = run([starter, launcher], dir, env);
          expect(started.exitCode, `${name}, ${starter}: ${started.stderr}`).toBe(7);
          const seen = JSON.parse(started.stdout);
          expect({ name, starter, home: seen.home, env: seen.env }).toEqual({ name, starter, home: folder(expected), env: {} });
        }
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("is started by Node when npm installs it on Windows, and left as shipped otherwise", () => {
    const dir = scratch();
    try {
      const launcher = writePackage(join(dir, "node_modules", "@gloom-sh", "terminal"));
      const shipped = readFileSync(join(binDir, "gloom"), "utf8");
      expect(shipped.split(/\r?\n/)[0]).toBe("#!/usr/bin/env sh");
      expect(withoutBun.useNodeOnWindows(launcher, "linux")).toBe(false);
      // A source checkout, as a contributor's `npm install` would run it.
      expect(withoutBun.useNodeOnWindows(writePackage(join(dir, "checkout")), "win32")).toBe(false);
      expect(readFileSync(launcher, "utf8")).toBe(shipped);
      expect(withoutBun.useNodeOnWindows(launcher, "win32")).toBe(true);
      expect(readFileSync(launcher, "utf8")).toBe(shipped.replace("#!/usr/bin/env sh", "#!/usr/bin/env node"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // npm and npx install it on machines without Bun too.
  test.skipIf(windows || !node)("says in one line how to get Bun when there is none", () => {
    const dir = scratch();
    try {
      const launcher = writePackage(join(dir, "package"));
      for (const command of [[launcher], [node!, launcher]]) {
        const child = Bun.spawnSync([...command, "--version"], {
          env: { PATH: "/usr/bin:/bin", HOME: dir }, stdout: "pipe", stderr: "pipe",
        });
        expect(child.exitCode).toBe(1);
        expect(child.stdout.toString()).toBe("");
        const lines = child.stderr.toString().trimEnd().split("\n");
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain("gloom runs on Bun, which is not installed.");
        expect(lines[0]).toContain("curl -fsSL https://gloom.sh/install | bash");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
