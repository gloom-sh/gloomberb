/** Temporary: times the Windows process list and repeats the capture cleanup, before and after. Not part of the change. */
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "fs";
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

if (mode === "probe") {
  const { dlopen, ptr } = await import("bun:ffi");
  const { windowsProcessList } = await import("../../src/cli/windows-processes");
  const nt = dlopen("ntdll.dll", { NtQueryInformationProcess: { args: ["u64", "i32", "ptr", "u32", "ptr"], returns: "u32" } }).symbols;
  const kernel = dlopen("kernel32.dll", {
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" }, CloseHandle: { args: ["u64"], returns: "i32" },
    GetCurrentThread: { args: [], returns: "u64" }, GetThreadTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  }).symbols;
  /** What this thread has had of the processor, in ms (steps of 15.6). */
  const cpu = () => {
    const times = new BigUint64Array(4);
    kernel.GetThreadTimes(kernel.GetCurrentThread(), ptr(times, 0), ptr(times, 8), ptr(times, 16), ptr(times, 24));
    return Number(times[2]! + times[3]!) / 10_000;
  };
  const stats = (all: number[]) => {
    const sorted = [...all].sort((a, b) => a - b).map(Math.round);
    return { n: sorted.length, median: sorted[sorted.length >> 1], p90: sorted[Math.floor(sorted.length * 0.9)], max: sorted.at(-1), over1s: sorted.filter((ms) => ms > 1_000).length };
  };
  let sink = 0;
  const spin = (rounds: number) => {
    for (let i = 0; i < rounds; i += 1) sink = (sink * 31 + i) | 0;
  };
  let rounds = 100_000;
  for (;;) {
    const from = performance.now();
    spin(rounds);
    if (performance.now() - from > 3) break;
    rounds *= 1.3;
  }
  /** Starts a process in a folder and renames it, at once or once the process has said a word: whether it could be. */
  const renamesUnder = async (waits: boolean) => {
    const base = mkdtempSync(join(tmpdir(), "sit-"));
    mkdirSync(join(base, "a", "b"), { recursive: true });
    const child = Bun.spawn([process.execPath, "-e", "console.log(1); setInterval(() => {}, 1000)"], { cwd: join(base, "a", "b"), stdio: ["ignore", "pipe", "ignore"] });
    if (waits) await child.stdout.getReader().read();
    let renamed = true;
    try {
      renameSync(join(base, "a"), join(base, "c"));
    } catch {
      renamed = false;
    }
    child.kill();
    await child.exited;
    rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    return renamed;
  };
  const phase = async (name: string, tries: number) => {
    let early = 0;
    let settled = 0;
    for (let i = 0; i < tries; i += 1) {
      if (await renamesUnder(false)) early += 1;
      if (await renamesUnder(true)) settled += 1;
    }
    say(`${name}: folder a process sits in renamed`, { tries, atOnce: early, onceItRuns: settled });
    const list: number[] = [];
    const listCpu: number[] = [];
    const control: number[] = [];
    let slowest = { ms: 0, call: "", pid: 0 };
    const calls: number[] = [];
    const buffer = new BigUint64Array(9_000);
    for (let i = 0; i < 150; i += 1) {
      let from = performance.now();
      let had = cpu();
      const processes = windowsProcessList() ?? [];
      list.push(performance.now() - from);
      listCpu.push(cpu() - had);
      from = performance.now();
      spin(rounds);
      control.push(performance.now() - from);
      if (i % 5) continue;
      for (const { pid } of processes) {
        from = performance.now();
        const handle = kernel.OpenProcess(0x1000, 0, pid);
        const opened = performance.now();
        if (handle) nt.NtQueryInformationProcess(handle, 60, ptr(buffer), buffer.byteLength, null);
        const asked = performance.now();
        if (handle) kernel.CloseHandle(handle);
        calls.push(asked - from);
        if (asked - from > slowest.ms) slowest = { ms: Math.round(asked - from), call: opened - from > asked - opened ? "open" : "ask", pid };
      }
    }
    say(`${name}: list and a plain loop of 3 ms, wall ms`, { list: stats(list), loop: stats(control), listCpuTotal: Math.round(listCpu.reduce((a, b) => a + b, 0)) });
    say(`${name}: one process asked`, { ...stats(calls), slowest });
  };
  await phase("idle", 60);
  const spinning = Array.from({ length: 24 }, () => Bun.spawn([process.execPath, "-e", "for (;;) {}"], { stdio: ["ignore", "ignore", "ignore"] }));
  await phase("busy", 12);
  for (const child of spinning) child.kill();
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
