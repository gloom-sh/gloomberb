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
