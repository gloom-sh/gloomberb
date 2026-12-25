import { lstat, mkdir, readFile, realpath } from "fs/promises";
import { dirname, join, resolve } from "path";
import { logFailure } from "../../../../utils/log-failure";

/**
 * Electrobun 2 keeps an install's records (its uninstaller, and a manifest that names the app and its version)
 * in its folder for the app, and its launcher writes them at every start until they exist. A Mac app that never
 * updated has no folder for them, and nothing corrects them once the app moves or updates itself.
 */

export interface InstallRecordsContext {
  platform: string;
  /** The running Bun: `<bundle>/Contents/MacOS/bun`, or `<app folder>/bin/bun` on Linux. */
  execPath: string;
  /** The running version. */
  version: () => Promise<string>;
  /** Electrobun's folder for this install, such as `~/Library/Application Support/<identifier>/<channel>`. */
  channelRoot: () => Promise<string>;
  /** The build's channel; a dev build has no records. */
  channel: () => Promise<string>;
  run?: (command: string[]) => Promise<number>;
}

export type InstallRecordsResult = "none" | "written" | "failed";

const MANIFEST = ".electrobun-uninstall.json";
const MANAGER = "uninstall";

async function isFile(path: string): Promise<boolean> {
  return lstat(path).then((stat) => stat.isFile(), () => {
    // Intentional ignore: a missing or unreadable path is not a file, so the records are written again.
    return false;
  });
}

async function readManifest(root: string): Promise<Record<string, unknown> | null> {
  return readFile(join(root, MANIFEST), "utf8").then((text) => JSON.parse(text) as Record<string, unknown> | null).catch(() => {
    // Intentional ignore: missing or unreadable records are written again.
    return null;
  });
}

async function runQuietly(command: string[]): Promise<number> {
  const child = Bun.spawn(command, { stdio: ["ignore", "ignore", "pipe"] });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  if (code !== 0 && stderr.trim()) console.error(`[desktop] ${stderr.trim()}`);
  return code;
}

export async function ensureInstallRecords(context: InstallRecordsContext): Promise<InstallRecordsResult> {
  if (context.platform !== "darwin" && context.platform !== "linux") return "none";
  const run = async (command: string[]): Promise<InstallRecordsResult> => {
    const code = await (context.run ?? runQuietly)(command);
    if (code !== 0) throw new Error(`the uninstaller exited with ${code}`);
    return "written";
  };
  try {
    if ((await context.channel()) === "dev") return "none";
    const [root, version] = await Promise.all([context.channelRoot(), context.version()]);
    const manager = join(root, MANAGER);
    const manifest = await isFile(manager) ? await readManifest(root) : null;
    if (context.platform === "linux") {
      return manifest && manifest.version !== version ? await run([manager, "--refresh-metadata", "--quiet"]) : "none";
    }
    const bundle = await realpath(resolve(dirname(context.execPath), "..", ".."));
    if (manifest?.version === version && manifest.app_bundle_path === bundle) return "none";
    const bundledManager = join(bundle, "Contents", "Resources", MANAGER);
    if (!await isFile(bundledManager)) return "none";
    await mkdir(root, { recursive: true });
    return await run([bundledManager, "--bootstrap-install", root, "--quiet"]);
  } catch (error) {
    logFailure("desktop-install-records", "Could not write the app's install records")(error);
    return "failed";
  }
}
