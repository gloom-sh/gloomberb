import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/**
 * Bun takes a .env and a bunfig.toml from the folder it starts in, before any
 * of Gloom runs. So the package's launcher (bin/gloom) and the desktop app's
 * command start it in another folder and name the caller's in
 * GLOOMBERB_CALLER_CWD. This goes back there: call it before anything that
 * reads a relative path.
 */
export function returnToCallerFolder(): void {
  const callerCwd = process.env.GLOOMBERB_CALLER_CWD;
  delete process.env.GLOOMBERB_CALLER_CWD;
  if (callerCwd === undefined) return;
  try {
    process.chdir(callerCwd);
  } catch {
    console.error("error: Could not open the caller's working directory.");
    process.exit(1);
  }
  // sh set it to the folder it started Bun in.
  if (process.env.PWD !== undefined) process.env.PWD = callerCwd;
}

/**
 * Gloom keeps its data in the HOME the user set, or else in the user's profile. Windows has no HOME, so sh there sets
 * one before the package's launcher runs: Git's to HOMEDRIVE and HOMEPATH, on some work PCs a network drive, MSYS2's and
 * Cygwin's to a folder of their own. The launcher says in GLOOMBERB_SH_HOME that sh started it (`own` for such a folder),
 * and a HOME sh may have set goes again. The user may have set the same one, so it stays when only it has Gloom's data.
 * @knipignore bin/gloom calls it, a file knip does not read.
 */
export function dropHomeSetBySh(): void {
  const startedBySh = process.env.GLOOMBERB_SH_HOME;
  delete process.env.GLOOMBERB_SH_HOME;
  const { HOME, HOMEDRIVE, HOMEPATH } = process.env;
  if (!startedBySh || !HOME) return;
  const drive = HOMEDRIVE && HOMEPATH ? resolve(HOMEDRIVE + HOMEPATH).toLowerCase() : null;
  if (startedBySh !== "own" && resolve(HOME).toLowerCase() !== drive) return;
  // The profile first: HOME can be a network drive that is slow to answer.
  if (!existsSync(join(homedir(), ".gloomberb")) && existsSync(join(HOME, ".gloomberb"))) return;
  delete process.env.HOME;
}
