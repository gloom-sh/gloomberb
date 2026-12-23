import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

const PROJECTS = [
  { name: "opentui", config: "tsconfig.opentui.json" },
  { name: "dom", config: "tsconfig.dom.json" },
  { name: "cloudflare", config: "tsconfig.cloudflare.json" },
  { name: "scripts", config: "tsconfig.scripts.json" },
  { name: "plugin-tests", config: "tsconfig.plugin-tests.json" },
] as const;

// `bun check` came with Bun 1.4. A machine whose default Bun is older may have a
// newer one further down its PATH; `tsc` takes minutes for what it does in seconds.
function findCheckBun(): string | null {
  const canCheck = (version: string) => Bun.semver.satisfies(version, ">=1.4.0");
  if (canCheck(Bun.version)) return process.execPath;
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const path = join(dir, process.platform === "win32" ? "bun.exe" : "bun");
    if (!dir || !existsSync(path)) continue;
    if (canCheck(Bun.spawnSync([path, "--version"]).stdout.toString().trim())) return path;
  }
  return null;
}

// The nightly run in verify.yml passes --tsc, so what the two disagree on shows within a day.
const checkBun = process.argv.includes("--tsc") || process.env.TYPECHECK_USE_TSC === "1" ? null : findCheckBun();
const defaultWorkers = checkBun ? 2 : 4;
const rawWorkers = Number.parseInt(process.env.TYPECHECK_CONCURRENCY ?? String(defaultWorkers), 10);
const concurrency = Math.max(1, Math.min(PROJECTS.length, Number.isFinite(rawWorkers) && rawWorkers > 0 ? rawWorkers : defaultWorkers));

type Outcome = { name: string; tool: "tsc" | "bun check"; code: number; output: string; ms: number };
const outcomes = new Array<Outcome>(PROJECTS.length);
let next = 0;

async function runProject(index: number): Promise<void> {
  const project = PROJECTS[index]!;
  const start = performance.now();
  const tool = checkBun ? "bun check" : "tsc";
  const cmd = !checkBun
    ? ["tsc", "--project", project.config]
    : [checkBun, "check", "--no-pretty", "--all", "--threads=4", "--project", project.config];
  const proc = Bun.spawn(cmd, {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  outcomes[index] = {
    name: project.name,
    tool,
    code,
    output: `${stdout}${stderr}`,
    ms: Math.round(performance.now() - start),
  };
}

await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (next < PROJECTS.length) {
      const idx = next++;
      await runProject(idx);
    }
  }),
);

let failed = false;
for (const outcome of outcomes) {
  if (outcome.code !== 0) {
    failed = true;
    console.error(`\n[typecheck:${outcome.name}] (${outcome.tool}) failed (exit ${outcome.code}, ${(outcome.ms / 1000).toFixed(2)}s):`);
    if (outcome.output.trim()) console.error(outcome.output.trimEnd());
  } else {
    console.log(`[typecheck:${outcome.name}] (${outcome.tool}) ok (${(outcome.ms / 1000).toFixed(2)}s)`);
  }
}

process.exitCode = failed ? 1 : 0;
