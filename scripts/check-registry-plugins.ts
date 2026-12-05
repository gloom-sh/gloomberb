import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { basename, join, resolve } from "path";

import { PluginBundleError, bundleExternalPlugin } from "../src/plugins/bundle";
import { findMissingHostExport } from "../src/plugins/compat";
import { EXTRACTED_PLUGINS } from "../src/plugins/extracted-plugin-catalog";
import { linkHostPackages } from "../src/plugins/host-link";
import { resolvePluginBrowserEntry, resolvePluginEntry } from "../src/plugins/loader";
import { annotate, cloneRegistryPlugins, linkInstallFolders, reportFault, runWithConcurrency, type RegistryPluginCheckout } from "./registry-plugins";
import { testAppEnv } from "./test-app-env";

/**
 * Compiles every plugin the registry lists against this checkout, the way the
 * desktop compiles one from disk, and fails when a plugin imports a host
 * export that does not exist here. A change that drops or renames a public
 * export some published plugin still uses fails in CI rather than in the
 * installs of everyone who updates Gloomberb before the plugin.
 *
 * Each plugin is checked at the commit users get (registry-plugins.ts). Then
 * every function code of the official plugins that left the app
 * (`EXTRACTED_PLUGINS`) runs as `gloom fn <CODE>` from this checkout's
 * sources, offline, and the check fails when one breaks on a call to
 * something the host no longer has: 0.20.27 dropped the alt-data, power and
 * awards methods from the API client their reports were handed, and seven
 * codes failed while every compile passed. Those plugins ship at commits this
 * checkout pins, so their reports are its to keep working.
 *
 * Anything else that goes wrong (the registry or GitHub unreachable, a
 * dependency of the plugin's own that does not resolve) is reported as a
 * warning. This job judges the host, not the plugins.
 *
 * Compiling against sources says nothing about the terminal as it is
 * packaged; check-packaged-registry-plugins.ts loads the same plugins in the
 * compiled binary and the desktop's terminal bundle.
 */

const args = process.argv.slice(2);
let savePluginsDir: string | null = null;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]!;
  if (arg === "--save-plugins-dir") savePluginsDir = args[++index] ?? null;
  else if (arg.startsWith("--save-plugins-dir=")) savePluginsDir = arg.slice("--save-plugins-dir=".length);
}

const rootDir = join(import.meta.dir, "..");
const REPORT_TIMEOUT_MS = 90_000;
/** Nothing listens here, so every request a report makes fails at once and no service's answer decides the check. */
const OFFLINE_URL = "http://127.0.0.1:9";

/** `gloom --json fn <code>` from this checkout's sources, in `home`, with every request failing. */
async function runReport(code: string, home: string, cwd: string): Promise<{ stdout: string; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn([process.execPath, join(rootDir, "src", "cli", "entry.ts"), "--json", "fn", code], {
    cwd,
    env: testAppEnv({
      GLOOMBERB_HOME: home,
      GLOOMBERB_API_URL: OFFLINE_URL,
      HTTP_PROXY: OFFLINE_URL,
      HTTPS_PROXY: OFFLINE_URL,
      http_proxy: OFFLINE_URL,
      https_proxy: OFFLINE_URL,
      NO_PROXY: "",
      no_proxy: "",
    }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { proc.kill("SIGKILL"); } catch { /* process already exited */ }
  }, REPORT_TIMEOUT_MS);
  try {
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/** Runs each extracted plugin's codes with every extracted plugin installed, as onboarding installs them. */
async function checkExtractedReports(cloned: readonly RegistryPluginCheckout[]): Promise<number> {
  const extracted = new Map<string, (typeof EXTRACTED_PLUGINS)[number]>(EXTRACTED_PLUGINS.map((plugin) => [plugin.repo, plugin]));
  const installed = cloned.filter((checkout) => extracted.has(checkout.repo.toLowerCase()));
  for (const plugin of EXTRACTED_PLUGINS) {
    if (plugin.codes.length > 0 && !installed.some((checkout) => checkout.repo.toLowerCase() === plugin.repo)) {
      annotate("warning", `${plugin.id}: not checked out, so ${plugin.codes.join(", ")} did not run.`);
    }
  }
  const runs = installed.flatMap((checkout) => extracted.get(checkout.repo.toLowerCase())!.codes.map((code) => ({ checkout, code })));
  const cwd = join(workDir, "reports-cwd");
  mkdirSync(cwd, { recursive: true });
  await runWithConcurrency(runs, 4, async ({ checkout, code }) => {
    const home = join(workDir, "reports", code);
    mkdirSync(join(home, "plugins"), { recursive: true });
    for (const plugin of installed) {
      symlinkSync(resolve(plugin.dir), join(home, "plugins", plugin.installName), process.platform === "win32" ? "junction" : "dir");
    }
    const run = await runReport(code, home, cwd);
    const fault = reportFault(run);
    if (fault) reportFailures.push(`${checkout.id} (${checkout.repo}): gloom fn ${code} fails on this host: ${fault.slice(0, 300)}`);
    else if (run.timedOut) annotate("warning", `${checkout.id}: gloom fn ${code} did not finish in ${REPORT_TIMEOUT_MS / 1000} s.`);
    console.log(`ran fn ${code} (${checkout.id})`);
  });
  return runs.length;
}

const workDir = mkdtempSync(join(tmpdir(), "gloom-registry-plugins-"));
const cloneDir = savePluginsDir ? resolve(savePluginsDir) : workDir;
const failures: string[] = [];
const reportFailures: string[] = [];
let listed = 0;
let reports = 0;

try {
  if (savePluginsDir) {
    rmSync(cloneDir, { recursive: true, force: true });
    mkdirSync(cloneDir, { recursive: true });
  }
  const result = await cloneRegistryPlugins(cloneDir);
  listed = result.listed;
  // When keeping clean checkouts for check-packaged-registry-plugins.ts, copy
  // before linking host packages so the saved folder stays unlinked.
  const cloned = savePluginsDir
    ? result.cloned.map((checkout) => {
      const copyDir = join(workDir, basename(checkout.dir));
      cpSync(checkout.dir, copyDir, { recursive: true });
      return { ...checkout, dir: copyDir };
    })
    : result.cloned;
  if (savePluginsDir) linkInstallFolders(workDir, cloned);

  for (const { dir } of cloned) linkHostPackages(dir, undefined, workDir);

  await runWithConcurrency(cloned, 6, async ({ id, dir }) => {
    const nativeEntry = await resolvePluginEntry(dir);
    // The terminal imports the native entry; the desktop and web compile the
    // browser one. Both, when a plugin ships two.
    const targets: Array<"browser" | "bun"> = nativeEntry && nativeEntry !== await resolvePluginBrowserEntry(dir)
      ? ["browser", "bun"]
      : ["browser"];
    for (const target of targets) {
      try {
        await bundleExternalPlugin(dir, join(workDir, ".out", id, target), {
          target,
          define: { "process.env.NODE_ENV": "\"production\"" },
        });
      } catch (error) {
        const causes = error instanceof PluginBundleError ? error.causes : [String(error)];
        const missing = causes.flatMap((cause) => findMissingHostExport(cause) ?? []);
        for (const { name, specifier } of missing) {
          failures.push(`${id} (${target} entry) imports ${name} from ${specifier}, which this checkout does not export.`);
        }
        if (missing.length === 0) annotate("warning", `${id} (${target} entry) did not compile: ${causes[0]}`);
      }
    }
    console.log(`checked ${id}`);
  });

  reports = await checkExtractedReports(cloned);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

if (listed === 0) process.exit(0);

for (const failure of [...failures, ...reportFailures]) annotate("error", failure);
if (failures.length > 0) {
  console.log(`\n${failures.length} import${failures.length === 1 ? "" : "s"} of host exports this checkout does not have. See the policy in PLUGINS.md.`);
}
if (reportFailures.length > 0) {
  console.log(`\n${reportFailures.length} official plugin report${reportFailures.length === 1 ? "" : "s"} broke on this checkout. A plugin's report reads through what the host hands it (ctx.apiClient and the rest of its context); a change that takes something away from it breaks the plugin's pinned commit.`);
}
if (failures.length > 0 || reportFailures.length > 0) process.exit(1);
console.log(`\nEvery registry plugin's host imports resolve (${listed} listed), and the official plugins' ${reports} function codes run.`);
