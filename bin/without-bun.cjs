"use strict";

// `bin/gloom` is started by sh, which a Mac and Linux always have. Windows has
// none of its own, and npm's command there runs whatever the first line names.
//
// Run as npm's preinstall (before npm links the command, so its Windows shims
// follow it), this points the command at Node, which npm runs on. Under Node,
// `bin/gloom` hands over to Bun, or says in one line how to get it (startBun).
// Elsewhere the file stays as shipped. Never fails an install.

const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { dirname, join, posix, win32 } = require("node:path");

const SH_LINE = "#!/usr/bin/env sh";
const NODE_LINE = "#!/usr/bin/env node";

/**
 * A Bun on PATH, or where Bun's installer puts it; null when there is none.
 * On Windows only bun.exe counts, as Node cannot start a .cmd shim without a
 * shell: an npm-installed Bun is found by the bun.exe beside its shims. A
 * relative PATH entry is another folder wherever Gloom starts, so it is skipped.
 */
function findBun(env = process.env, platform = process.platform) {
  const { delimiter, isAbsolute } = platform === "win32" ? win32 : posix;
  const dirs = [
    ...(env.PATH ?? env.Path ?? "").split(delimiter),
    join(env.BUN_INSTALL || join(homedir(), ".bun"), "bin"),
  ].filter((dir) => isAbsolute(dir));
  for (const dir of dirs) {
    const candidates = platform === "win32"
      ? [join(dir, "bun.exe"), join(dir, "node_modules", "bun", "bin", "bun.exe")]
      : [join(dir, "bun")];
    const found = candidates.find((candidate) => existsSync(candidate));
    if (found) return found;
  }
  return null;
}

/** The one line a machine without Bun gets, naming both ways out. */
function missingBunMessage(platform = process.platform) {
  return platform === "win32"
    ? "gloom runs on Bun, which is not installed. Install Bun (powershell -c \"irm bun.sh/install.ps1 | iex\") and run gloom again, or install Gloom with: irm https://gloom.sh/install.ps1 | iex"
    : "gloom runs on Bun, which is not installed. Install Bun (curl -fsSL https://bun.sh/install | bash) and run gloom again, or install Gloom with: curl -fsSL https://gloom.sh/install | bash";
}

/**
 * Points `launcher` at Node when npm installs it on Windows. True when it
 * changed it. A source checkout (not under node_modules) stays as it is.
 */
function useNodeOnWindows(launcher, platform = process.platform) {
  if (platform !== "win32") return false;
  if (!launcher.split(/[\\/]/).includes("node_modules")) return false;
  const text = readFileSync(launcher, "utf8");
  if (text.split(/\r?\n/, 1)[0] !== SH_LINE) return false;
  writeFileSync(launcher, NODE_LINE + text.slice(SH_LINE.length));
  return true;
}

/**
 * `bin/gloom` under Node: runs `script` with the Bun found now, passing the
 * arguments, stdio and exit status through, or prints missingBunMessage. Bun
 * starts in the script's folder and is told the caller's, which the script
 * goes back to. Resolves to the exit code.
 */
function startBun(script, args) {
  const bun = findBun();
  if (!bun) {
    process.stderr.write(`${missingBunMessage()}\n`);
    return Promise.resolve(1);
  }
  const { spawn } = require("node:child_process");
  const { constants } = require("node:os");
  return new Promise((resolve) => {
    const child = spawn(bun, [script, ...args], {
      cwd: dirname(script),
      env: { ...process.env, GLOOMBERB_CALLER_CWD: process.cwd() },
      stdio: "inherit",
    });
    // The terminal sends Ctrl+C to Bun as well; Node waits for it to finish.
    const ignore = () => {};
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, ignore);
    child.on("error", (error) => {
      process.stderr.write(`gloom: could not start Bun at ${bun}: ${error.message}\n`);
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      resolve(code ?? 128 + (signal ? constants.signals[signal] ?? 0 : 0));
    });
  });
}

module.exports = { findBun, missingBunMessage, startBun, useNodeOnWindows };

if (require.main === module && !process.versions.bun) {
  try {
    useNodeOnWindows(join(__dirname, "gloom"));
  } catch {
    // Intentional ignore: a launcher that cannot be rewritten stays as shipped.
  }
}
