import { describe, expect, test } from "bun:test";
import { existsSync } from "fs";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";
import { buildViewBundle, electrobunViewPath } from "../renderers/dom/build-assets";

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
