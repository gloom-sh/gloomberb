/** Temporary: times the Windows process list and repeats the capture cleanup, before and after. Not part of the change. */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const [mode, side = "after", count = "10"] = process.argv.slice(2);
const root = join(import.meta.dir, "..", "..");
const say = (kind: string, value: unknown) => {
  const line = `RESULT ${mode} ${side} ${kind} ${JSON.stringify(value)}`;
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};
const POWERSHELL = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
  + "Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress"];
type Row = { ProcessId: number; ParentProcessId: number; CommandLine: string | null };
async function powershell(): Promise<{ ms: number; rows: Row[] }> {
  const started = performance.now();
  const child = Bun.spawn(POWERSHELL, { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
  const text = await new Response(child.stdout).text();
  return { ms: Math.round(performance.now() - started), rows: JSON.parse(text) as Row[] };
}
const useSide = () => {
  if (side === "before") copyFileSync(join(import.meta.dir, "before.txt"), join(root, "src", "cli", "shot-leftovers.ts"));
};

if (mode === "list") {
  const { windowsProcessList } = await import("../../src/cli/windows-processes");
  const native: number[] = [];
  let list: ReturnType<typeof windowsProcessList> = null;
  for (let i = 0; i < 50; i += 1) {
    const started = performance.now();
    list = windowsProcessList();
    native.push(Number((performance.now() - started).toFixed(2)));
  }
  say("native ms", { first: native[0], median: [...native].sort((a, b) => a - b)[25], max: Math.max(...native.slice(1)), processes: list?.length ?? null });
  const cold = await Promise.all([powershell(), powershell()]);
  say("powershell two at once, cold ms", cold.map((run) => run.ms));
  const warm = [];
  for (let i = 0; i < 3; i += 1) warm.push((await Promise.all([powershell(), powershell()])).map((run) => run.ms));
  say("powershell two at once, warm ms", warm);
  // The same list? A child with a long and unusual command line is in both.
  const odd = `--name=C:\\Users\\Zoë 株式 "quoted" ${"x".repeat(6_000)} end`;
  const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)", "--", odd], { stdio: ["ignore", "ignore", "ignore"] });
  await Bun.sleep(500);
  const mine = new Map((windowsProcessList() ?? []).map((row) => [row.pid, row]));
  const theirs = new Map((await powershell()).rows.map((row) => [row.ProcessId, row]));
  const again = new Map((windowsProcessList() ?? []).map((row) => [row.pid, row]));
  const steady = [...mine.keys()].filter((pid) => again.has(pid));
  const both = steady.filter((pid) => theirs.has(pid));
  say("compared with WMI", {
    steady: steady.length, inBoth: both.length, wmiOnly: [...theirs.keys()].filter((pid) => !mine.has(pid) && !again.has(pid)).length,
    otherParent: both.filter((pid) => mine.get(pid)!.parent !== theirs.get(pid)!.ParentProcessId).length,
    sameCommand: both.filter((pid) => mine.get(pid)!.command === (theirs.get(pid)!.CommandLine ?? "")).length,
    onlyWmiHasCommand: both.filter((pid) => !mine.get(pid)!.command && theirs.get(pid)!.CommandLine).map((pid) => theirs.get(pid)!.CommandLine!.slice(0, 60)),
    onlyNativeHasCommand: both.filter((pid) => mine.get(pid)!.command && !theirs.get(pid)!.CommandLine).map((pid) => mine.get(pid)!.command.slice(0, 60)),
    different: both.filter((pid) => mine.get(pid)!.command && theirs.get(pid)!.CommandLine && mine.get(pid)!.command !== theirs.get(pid)!.CommandLine).map((pid) => [mine.get(pid)!.command.slice(0, 80), theirs.get(pid)!.CommandLine!.slice(0, 80)]),
    child: { parentIsMe: mine.get(child.pid)?.parent === process.pid, command: mine.get(child.pid)?.command === theirs.get(child.pid)?.CommandLine, holdsText: mine.get(child.pid)?.command.includes("Zoë 株式") && mine.get(child.pid)?.command.endsWith(`end"`), length: mine.get(child.pid)?.command.length },
  });
  child.kill();
}

const trace = join(tmpdir(), "trace.jsonl");
const sayLists = () => {
  if (!existsSync(trace)) return;
  const lists = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { ms: number; signalCode: string | null });
  say("lists", { count: lists.length, cutOff: lists.filter((list) => list.signalCode).length, first: lists.slice(0, 4), slowest: Math.max(...lists.map((list) => list.ms)) });
};

/** Notes when each step of the tests, and of the sweeps in them, starts and how long the process list takes. */
function traceSteps(): void {
  const mark = `require("fs").appendFileSync(Bun.env.STEPS, JSON.stringify({ at: Date.now(), step: `;
  const note = (step: string) => `${mark}${JSON.stringify(step)} }) + "\\n");`;
  const testFile = join(root, "src", "cli", "shot-temp-dir.test.ts");
  let inside = false;
  let inStart = false;
  writeFileSync(testFile, readFileSync(testFile, "utf8").split("\n").map((line, index) => {
    if (/^(?:test|afterEach|async function startCapture)/.test(line)) [inside, inStart] = [line.trimEnd().endsWith("{"), line.startsWith("async")];
    if (/^}/.test(line)) inside = false;
    return inside && /^ {2,4}(?:const|await|expect|age|child|closeSync|command|started|browsers|rmSync|inUse)\b/.test(line) && !(inStart && line.startsWith("    "))
      ? `${note(`test ${index + 1}: ${line.trim().slice(0, 70)}`)}${line}` : line;
  }).join("\n").replaceAll("}, 60_000);", "}, 240_000);"));
  const sweepFile = join(root, "src", "cli", "shot-leftovers.ts");
  writeFileSync(sweepFile, readFileSync(sweepFile, "utf8")
    .replace("  const processes = windowsProcessList();", `  ${note("sweep: list")} const processes = windowsProcessList(); ${mark}"sweep: listed " + processes?.length }) + "\\n");`)
    .replace("      await rename(folder, claimed);", `      ${note("sweep: rename")} await rename(folder, claimed); ${note("sweep: renamed")}`)
    .replace("  removeChromeSocketFolder(folder);", `  removeChromeSocketFolder(folder); ${note("sweep: remove")}`));
}

if (mode === "test" || mode === "busy" || mode === "steps") {
  useSide();
  const steps = join(tmpdir(), "steps.jsonl");
  if (mode === "steps") traceSteps();
  const spinning = mode !== "test" ? Array.from({ length: 24 }, () => Bun.spawn([process.execPath, "-e", "for (;;) {}"], { stdio: ["ignore", "ignore", "ignore"] })) : [];
  const failed: string[] = [];
  const took: number[] = [];
  for (let i = 0; i < Number(count); i += 1) {
    const run = Bun.spawnSync([process.execPath, "test", "--timeout", "60000", "src/cli/shot-temp-dir.test.ts"], { cwd: root, env: { ...process.env, TRACE: trace, STEPS: steps }, stdout: "pipe", stderr: "pipe" });
    const text = `${run.stdout}${run.stderr}`;
    const ms = /\((?:pass|fail)\) what a killed command left.*\[([\d.]+)ms\]/.exec(text)?.[1];
    took.push(Math.round(Number(ms)));
    if (run.exitCode !== 0) failed.push(...new Set((text.match(/^\(fail\).*$/gm) ?? [`exit ${run.exitCode}`]).map((line) => line.trim())));
    if (mode === "steps") {
      const notes = readFileSync(steps, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { at: number; step: string });
      rmSync(steps);
      const slow = notes.map((note, at) => ({ step: note.step, ms: (notes[at + 1]?.at ?? note.at) - note.at })).filter((note) => note.ms > 1_500);
      say("slow steps", { run: i, failed: run.exitCode !== 0, notes: notes.length, slow, list: notes.flatMap((note, at) => note.step === "sweep: list" ? [notes[at + 1]!.at - note.at] : []) });
      if (run.exitCode !== 0) console.log(text);
    }
  }
  for (const child of spinning) child.kill();
  say("runs of the test file", { runs: Number(count), failed: failed.length, failures: failed.slice(0, 6), sweepTestMs: took.slice(0, 40) });
  sayLists();
}

if (mode === "capture") {
  useSide();
  const temp = mkdtempSync(join(tmpdir(), "capture-"));
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp, GLOOMBERB_HOME: join(temp, "home"), GLOOMBERB_NO_TELEMETRY: "1", DO_NOT_TRACK: "1", GLOOMBERB_API_URL: "http://127.0.0.1:9", TRACE: trace };
  const start = () => Bun.spawn([process.execPath, "src/cli/entry.ts", "shot", "HELP", "--output", join(temp, "help.png")], { cwd: root, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const folders = () => readdirSync(temp).filter((name) => name.startsWith("gloom-pane-shot"));
  const chromes = async () => (await powershell()).rows.filter((row) => row.CommandLine?.includes(temp) && row.CommandLine.includes("--user-data-dir")).length;
  const age = () => {
    const then = new Date(Date.now() - 25 * 60 * 60_000);
    for (const name of folders()) utimesSync(join(temp, name), then, then);
  };
  const runs = [];
  for (let i = 0; i < Number(count); i += 1) {
    mkdirSync(join(temp, `gloom-pane-shot-old${100 + i}`, "chrome-profile"), { recursive: true });
    age();
    const started = performance.now();
    const status = await start().exited;
    runs.push({ status, ms: Math.round(performance.now() - started), left: folders().length });
    for (const name of folders()) rmSync(join(temp, name), { recursive: true, force: true });
  }
  say("captures with one day-old folder", runs);
  sayLists();
  for (const waitMs of Number(count) > 1 ? [300, 1_200] : []) {
    const command = start();
    while (!folders().some((name) => existsSync(join(temp, name, "chrome-profile", "Default")))) await Bun.sleep(20);
    await Bun.sleep(waitMs);
    command.kill("SIGKILL");
    await command.exited;
    await Bun.sleep(3_000);
    const killed = { folders: folders().length, chromes: await chromes() };
    age();
    const next = await start().exited;
    say("killed outright, then a capture a day later", { killed, next, folders: folders().length, chromes: await chromes() });
  }
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(0);
