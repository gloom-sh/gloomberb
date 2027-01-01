import { describe, expect, test } from "bun:test";
import { existsSync } from "fs";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";
import { createContext, runInContext } from "vm";
import { webDictionaryFiles } from "../../scripts/web-dictionaries";
import { DICTIONARIES } from "../i18n/dictionaries";
import { earlyScriptFailures, pageBundleFailures } from "../../scripts/page-builtins";
import { buildViewBundle, builtinPolyfillScript, electrobunViewPath, POLYFILLED_BUILTINS } from "../renderers/dom/build-assets";

const SOURCE_ROOT = process.cwd();
/** Matches across lines, so a multi-line `import { … } from` is not missed. Group 1 marks `import type`. */
const IMPORT_PATTERN = /\b(?:import|export)\s+(type\s+)?(?:[^'";]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

/**
 * Entry points that run in a browser context: the Electrobun desktop view and
 * the hosted web app. Neither has `process`, a filesystem, or a Bun runtime.
 */
const BROWSER_ENTRIES = [
  "src/renderers/electrobun/view/main.tsx",
  "src/renderers/browser/main.tsx",
];

/**
 * Modules that only work under Bun. Each reads the filesystem or the process
 * environment at module scope, so merely importing one from a browser bundle
 * throws on load — the bundle still builds, which is exactly what makes this
 * worth a test.
 *
 * `plugins/loader` reaching the desktop view through `plugins/bundle` shipped a
 * broken desktop build: the view crashed with "Can't find variable: process"
 * before rendering anything, while `desktop:view:build` reported success.
 * `cli/pane-functions/cloud-session` reads `process.env` when called rather
 * than on load; reaching it from Ask Gloom's tool executor failed every pane
 * tool in the app with the same error.
 */
const BUN_ONLY_MODULES = [
  "src/plugins/loader.ts",
  "src/plugins/bundle.ts",
  "src/plugins/extracted-plugins.ts",
  "src/plugins/host-link.ts",
  "src/plugins/host-resolver.ts",
  "src/cli/restore-plugins.ts",
  "src/cli/pane-functions/cloud-session.ts",
];

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx"];

function resolveSpecifier(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [base, ...EXTENSIONS.map((ext) => `${base}${ext}`), ...EXTENSIONS.map((ext) => join(base, `index${ext}`))]) {
    if (existsSync(candidate) && !candidate.endsWith("/")) {
      try {
        if (Bun.file(candidate).size >= 0 && !candidate.match(/\/$/)) return candidate;
      } catch {
        // Directory or unreadable entry: keep trying the other candidates.
      }
    }
  }
  return null;
}

/** Walks runtime imports only; `import type` is erased and cannot pull code in. */
async function reachableFrom(entry: string): Promise<Map<string, string[]>> {
  const seen = new Map<string, string[]>();
  const queue: Array<{ file: string; path: string[] }> = [{ file: resolve(SOURCE_ROOT, entry), path: [entry] }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const key = relative(SOURCE_ROOT, current.file);
    if (seen.has(key)) continue;
    seen.set(key, current.path);

    let source: string;
    try {
      source = await Bun.file(current.file).text();
    } catch {
      continue;
    }

    for (const match of source.matchAll(IMPORT_PATTERN)) {
      if (match[1]) continue;
      const specifier = match[2] ?? match[3] ?? "";
      const resolved = resolveSpecifier(current.file, specifier);
      if (resolved) queue.push({ file: resolved, path: [...current.path, relative(SOURCE_ROOT, resolved)] });
    }
  }

  return seen;
}

describe("browser entry import graph", () => {
  for (const entry of BROWSER_ENTRIES) {
    test(`${entry} does not reach a Bun-only module`, async () => {
      const reachable = await reachableFrom(entry);

      const violations = BUN_ONLY_MODULES
        .filter((module) => reachable.has(module))
        .map((module) => `${module} via ${reachable.get(module)!.slice(-3).join(" -> ")}`);

      expect(violations).toEqual([]);
    });
  }
});

test("Web dictionaries share keys without losing translations or filling gaps", async () => {
  const entry = join(SOURCE_ROOT, "src/i18n/check-dictionaries.ts");
  const bundle = async (files: Record<string, string>) => {
    const result = await Bun.build({
      entrypoints: [entry],
      files: { ...files, [entry]: 'import { DICTIONARIES } from "./dictionaries"; globalThis.tables = DICTIONARIES;' },
      target: "browser",
      minify: true,
    });
    return result.outputs[0]!.text();
  };
  const packed = await bundle(webDictionaryFiles());
  const context = createContext({});
  runInContext(packed, context);
  expect(Object.keys(context.tables)).toEqual(Object.keys(DICTIONARIES));
  expect(context.tables).toEqual(DICTIONARIES);
  expect(Bun.gzipSync(packed).length).toBeLessThan(Bun.gzipSync(await bundle({})).length);
});

test("the desktop build ships on-demand listing data outside its startup script", async () => {
  const outdir = await mkdtemp(join(tmpdir(), "gloom-view-build-"));
  try {
    const { script } = await buildViewBundle({
      entrypoint: electrobunViewPath("main.tsx"),
      outdir,
      sourcemap: "external",
      define: { __GLOOMBERB_API_URL__: JSON.stringify("") },
      failureMessage: "Desktop view build failed",
      missingEntryMessage: "Desktop view build did not emit an entry",
    });
    const { sources }: { sources: string[] } = await Bun.file(`${script}.map`).json();
    const exchange = await Bun.file(join(outdir, "exchange-names.chunk.js")).text();
    const mainland = await Bun.file(join(outdir, "mainland-names.chunk.js")).text();
    expect(exchange).toContain("騰訊控股");
    expect(mainland).toContain("贵州茅台");
    expect(exchange).not.toContain("贵州茅台");
    expect(mainland).not.toContain("騰訊控股");
    expect(Bun.gzipSync(exchange).length).toBeLessThan(128 * 1024);
    for (const [chunk, data] of [
      ["major-listings", "major-listings.chunk.ts"],
      ["japanese-names", "japanese-names.json"],
      ["mainland-names", "mainland-names.json"],
      ["exchange-names", "exchange-names.json"],
    ]) {
      expect(sources.some((source) => source.endsWith(`/tickers/search/${data}`)), data).toBe(false);
      expect(await Bun.file(join(outdir, `${chunk}.chunk.js`)).exists(), chunk).toBe(true);
    }
  } finally {
    await rm(outdir, { recursive: true, force: true });
  }
});

describe("built-in polyfills", () => {
  const inPage = (name: string) => name.startsWith(".") ? `Array.prototype${name}` : name;

  /** What reads a page's globals after the polyfills ran in it, on an engine with or without native versions. */
  async function polyfilledPage(engine: "older" | "current") {
    const older = engine === "older";
    // A new context has its own Map, Array and Promise. URL and AbortSignal would be this process's, so it gets stand-ins.
    const page = createContext({
      AbortController,
      AbortSignal: older ? {} : { any: AbortSignal.any },
      URL: Object.assign(function (url: string, base?: string) { return new URL(url, base); }, older ? {} : { canParse: URL.canParse }),
    });
    const read = (expression: string) => runInContext(expression, page);
    if (older) for (const name of POLYFILLED_BUILTINS) read(`delete ${inPage(name)}`);
    const before = POLYFILLED_BUILTINS.map((name) => read(inPage(name)));
    read(await builtinPolyfillScript());
    return { read, before, after: POLYFILLED_BUILTINS.map((name) => read(inPage(name))) };
  }

  test("install what an engine lacks and leave what it has", async () => {
    const older = await polyfilledPage("older");
    expect(older.before.filter(Boolean)).toEqual([]);
    expect(older.after.map((value) => typeof value)).toEqual(POLYFILLED_BUILTINS.map(() => "function"));
    expect(older.read("Object.keys(Map).concat(Object.keys(Promise), Object.keys(Array.prototype)).length")).toBe(0);
    const current = await polyfilledPage("current");
    expect(current.before.every((value) => typeof value === "function")).toBe(true);
    expect(current.after.every((value, index) => value === current.before[index])).toBe(true);
  });

  test("Map.groupBy groups as the native one does", async () => {
    const groupBy: typeof Map.groupBy = (await polyfilledPage("older")).read("Map.groupBy");
    const shared = {};
    const keys = [NaN, "b", -0, shared, 0, "a", NaN, undefined, shared, "1", 1];
    for (const items of [keys, new Set(keys), new Map(keys.entries()), (function* () { yield* keys; })(), "text", []]) {
      const list = [...items as Iterable<unknown>];
      const asked: unknown[][] = [];
      const key = (item: unknown, index: number) => (asked.push([item, index]), keys[index]);
      const grouped = groupBy(items === keys ? keys : list.values(), key);
      expect(asked).toEqual(list.map((item, index) => [item, index]));
      expect([...grouped]).toEqual([...Map.groupBy(list, (_, index) => keys[index])]);
      expect([...grouped.keys()].some((value) => Object.is(value, -0))).toBe(false);
    }
    let closed = false;
    const open = (function* () { try { yield 1; } finally { closed = true; } })();
    expect(() => groupBy(open, () => { throw new Error("no key"); })).toThrow("no key");
    expect(closed).toBe(true);
    expect(() => groupBy([], undefined as never)).toThrow("is not a function");
    expect(() => groupBy(undefined as never, String)).toThrow();
  });

  test("AbortSignal.any follows the first signal to abort", async () => {
    const any: typeof AbortSignal.any = (await polyfilledPage("older")).read("AbortSignal.any");
    const [first, second] = [new AbortController(), new AbortController()];
    const signal = any([first.signal, second.signal]);
    expect(signal.aborted).toBe(false);
    second.abort("late");
    first.abort("later");
    expect([signal.aborted, signal.reason]).toEqual([true, "late"]);
    expect(any([new AbortController().signal, second.signal, first.signal]).reason).toBe("late");
    expect(any([]).aborted).toBe(false);
  });

  test("the build check refuses a missing polyfill and a call nothing covers", async () => {
    const polyfills = await builtinPolyfillScript();
    expect(await pageBundleFailures("main.js", `${polyfills}\nMap.groupBy(rows,key);map.values().next();fields.entries().flatMap(f)`)).toEqual([]);
    expect(await pageBundleFailures("main.js", "Map.groupBy(rows,key)")).toHaveLength(1);
    expect(await pageBundleFailures("main.js", `${polyfills}\nObject.groupBy(rows,key);map?.values().some(f)`)).toHaveLength(2);
    expect(earlyScriptFailures("index.html", "Map.groupBy(rows,key);rows.toSorted()")).toHaveLength(2);
    expect(earlyScriptFailures("index.html", "myMap.groupByName(rows)")).toEqual([]);
  });
});
