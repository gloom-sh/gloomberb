import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { runInNewContext } from "vm";

import { bundleExternalPlugin, buildSharedModuleSource } from "./bundle";
import { PLUGIN_HOST_GLOBAL } from "./host-modules";
import { VERSION } from "../version";

/**
 * This is the seam that lets a plugin on disk run inside the desktop and
 * browser renderers, and the failure it prevents is nasty: if `react` or a
 * `gloomberb/*` module gets bundled into the plugin instead of shared with the
 * host, the plugin loads fine and then throws on its first hook, or silently
 * renders against a second copy of the theme. That is worth pinning down.
 */

function scratchPlugin(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), "gloom-bundle-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "scratch", main: "index.tsx" }));
  writeFileSync(join(dir, "index.tsx"), source);
  return dir;
}

const fakeExports = async (specifier: string) => (
  specifier === "gloomberb/ui"
    ? ["Box", "Text"]
    : specifier === "react"
      ? ["useState"]
      : specifier === "gloomberb/broker"
        ? ["PRESERVED_PASSWORD_HINT", "getBrokerRemoteClient"]
        : specifier === "gloomberb/types/config"
          ? ["TICKER_RESEARCH_PANE_ID"]
          : []
);

describe("buildSharedModuleSource", () => {
  test("re-exports each name from the host registry", () => {
    const source = buildSharedModuleSource("gloomberb/ui", ["Box", "Text"]);

    expect(source).toContain(PLUGIN_HOST_GLOBAL);
    expect(source).toContain('export const Box = mod["Box"];');
    expect(source).toContain('export const Text = mod["Text"];');
  });

  test("throws a directed error when the host registry is missing", () => {
    // A plugin bundle loaded before the host installs its modules should say so,
    // not fail later with an undefined property read deep in a render.
    const source = buildSharedModuleSource("gloomberb/ui", []);
    expect(source).toContain("was not installed before this plugin loaded");
  });

  test("skips a default export, which the module already provides", () => {
    expect(buildSharedModuleSource("react", ["default", "useState"]))
      .not.toContain("export const default");
  });
});

describe("bundleExternalPlugin", () => {
  test("shares react and gloomberb modules instead of bundling them", async () => {
    const dir = scratchPlugin(`
      import { useState } from "react";
      import { Box } from "gloomberb/ui";
      export default { id: "scratch", name: "Scratch", version: "1.0.0", useState, Box };
    `);
    const out = join(dir, "out");
    try {
      const result = await bundleExternalPlugin(dir, out, { exportNamesFor: fakeExports });
      const code = await Bun.file(result.outputPath).text();

      expect(result.shared).toEqual(["gloomberb/ui", "react"]);
      expect(code).toContain(PLUGIN_HOST_GLOBAL);
      // The giveaway that React got inlined rather than shared.
      expect(code).not.toContain("react-dom/client");
      expect(code).not.toContain("Invalid hook call");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bundles a plugin's own dependencies rather than sharing them", async () => {
    const dir = scratchPlugin(`
      import { double } from "./helper";
      export default { id: "scratch", name: "Scratch", version: "1.0.0", value: double(21) };
    `);
    writeFileSync(join(dir, "helper.ts"), "export function double(n: number) { return n * 2; }");
    const out = join(dir, "out");
    try {
      const result = await bundleExternalPlugin(dir, out, { exportNamesFor: fakeExports });
      const code = await Bun.file(result.outputPath).text();

      expect(result.shared).toEqual([]);
      expect(code).toContain("* 2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reports a compile error against the plugin instead of throwing something opaque", async () => {
    const dir = scratchPlugin(`import { missing } from "./nope"; export default missing;`);
    try {
      await expect(bundleExternalPlugin(dir, join(dir, "out"), { exportNamesFor: fakeExports }))
        .rejects.toThrow("./nope");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("names the import an older host does not export", async () => {
    // A plugin built for a newer Gloom, installed on an older one. Bun's
    // own message for this was "Bundle failed", which told the user nothing.
    // Also pins the bundler's wording, which compat.ts has to recognize.
    const dir = scratchPlugin(`
      import { Box, QueryBar } from "gloomberb/ui";
      export default { id: "scratch", name: "Scratch", version: "1.0.0", Box, QueryBar };
    `);
    try {
      await expect(bundleExternalPlugin(dir, join(dir, "out"), { exportNamesFor: fakeExports }))
        .rejects.toThrow(`Uses QueryBar from gloomberb/ui, which Gloom ${VERSION} does not have.`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shares gloomberb/broker rather than bundling the host's copy", async () => {
    // That module owns the remote broker client the desktop view installs at
    // startup. A plugin carrying its own copy reads an empty one and reports
    // that the broker host is unavailable, which looks like a broken broker
    // rather than a bundling mistake.
    const dir = scratchPlugin(`
      import { PRESERVED_PASSWORD_HINT } from "gloomberb/broker";
      export default { id: "scratch", name: "Scratch", version: "1.0.0", hint: PRESERVED_PASSWORD_HINT };
    `);
    try {
      const result = await bundleExternalPlugin(dir, join(dir, "out"), { exportNamesFor: fakeExports });
      const code = await Bun.file(result.outputPath).text();

      expect(result.shared).toEqual(["gloomberb/broker"]);
      expect(code).toContain(PLUGIN_HOST_GLOBAL);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("compiles the browser entry so a plugin with a native half still loads", async () => {
    // Bun's browser target rejects `node:*` imports even behind a dynamic
    // import, so without this a broker that opens a socket or resolves DNS
    // could not ship to the desktop view at all.
    const dir = mkdtempSync(join(tmpdir(), "gloom-bundle-browser-"));
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "scratch", main: "index.ts", browser: "index.browser.ts" }),
    );
    writeFileSync(join(dir, "native.ts"), `
      import { Socket } from "node:net";
      export const connect = () => new Socket();
    `);
    writeFileSync(join(dir, "index.ts"), `
      export default { id: "scratch", name: "Scratch", version: "1.0.0", load: () => import("./native") };
    `);
    writeFileSync(join(dir, "index.browser.ts"), `
      export default { id: "scratch", name: "Scratch", version: "1.0.0" };
    `);
    const out = join(dir, "out");
    try {
      const result = await bundleExternalPlugin(dir, out, { exportNamesFor: fakeExports });
      const code = await Bun.file(result.outputPath).text();

      expect(code).toContain("Scratch");
      expect(code).not.toContain("node:net");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("shares the type modules a plugin reads runtime values from", async () => {
    // `gloomberb/types/config` used to be bundled in from the host's package
    // directory. The packaged desktop app has no such directory, so a plugin
    // that read `TICKER_RESEARCH_PANE_ID` from it failed to compile there. It
    // is served from the host registry now, like `gloomberb/ui`.
    const dir = scratchPlugin(`
      import { TICKER_RESEARCH_PANE_ID } from "gloomberb/types/config";
      export default { id: "scratch", name: "Scratch", version: "1.0.0", pane: TICKER_RESEARCH_PANE_ID };
    `);
    try {
      const result = await bundleExternalPlugin(dir, join(dir, "out"), { exportNamesFor: fakeExports });
      const code = await Bun.file(result.outputPath).text();

      expect(result.shared).toEqual(["gloomberb/types/config"]);
      expect(code).toContain(PLUGIN_HOST_GLOBAL);
      expect(code).not.toContain("ticker-research");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves a host export that is not shared without a linked node_modules", async () => {
    // `gloomberb/package.json` is data, so it is bundled in rather than shared.
    // A plugin on disk finds it through the symlinked node_modules the
    // installer writes; one compiled out of this repo's node_modules has no
    // such link, and before the export map was read it failed to compile at all.
    const dir = scratchPlugin(`
      import pkg from "gloomberb/package.json";
      export default { id: "scratch", name: "Scratch", version: "1.0.0", host: pkg.description };
    `);
    try {
      const result = await bundleExternalPlugin(dir, join(dir, "out"), { exportNamesFor: fakeExports });
      const code = await Bun.file(result.outputPath).text();

      expect(result.shared).toEqual([]);
      expect(code).toContain("Open-source stock research and portfolio tracking, from the keyboard");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("compiles a sibling plugin it imports from the sibling's folder, without its link", async () => {
    // IBKR Gateway's view imports Interactive Brokers. On Windows the link
    // between them can be in place and still not resolve in the process that
    // compiles the view, so the bundler must not need it.
    const pluginsDir = mkdtempSync(join(tmpdir(), "gloom-bundle-siblings-"));
    const peer = join(pluginsDir, "gloom-fixture-peer");
    const gateway = join(pluginsDir, "gloom-fixture-gateway");
    mkdirSync(peer);
    mkdirSync(gateway);
    writeFileSync(join(peer, "package.json"), JSON.stringify({ name: "gloom-fixture-peer" }));
    writeFileSync(join(peer, "bridge.ts"), `export const bridge = "from the sibling";\n`);
    writeFileSync(join(gateway, "package.json"), JSON.stringify({
      name: "gloom-fixture-gateway",
      main: "index.tsx",
      peerDependencies: { "gloom-fixture-peer": ">=1.0.0" },
    }));
    writeFileSync(join(gateway, "index.tsx"), `
      import { bridge } from "gloom-fixture-peer/bridge";
      export default { id: "fixture-gateway", name: bridge, version: "1.0.0" };
    `);
    try {
      const result = await bundleExternalPlugin(gateway, join(pluginsDir, "out"), { exportNamesFor: fakeExports });

      expect(await Bun.file(result.outputPath).text()).toContain("from the sibling");
    } finally {
      rmSync(pluginsDir, { recursive: true, force: true });
    }
  });

  test("rejects a directory with no entry file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gloom-bundle-empty-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    try {
      await expect(bundleExternalPlugin(dir, join(dir, "out"))).rejects.toThrow("No plugin entry file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the process a browser bundle reads", () => {
  // The desktop view has no `process`; a plugin that reads it at load died with
  // "ReferenceError: process is not defined" there while working in the
  // terminal. Bun's own test runner has a `process`, so the bundle runs in a
  // fresh context that lacks one, as the view does.
  function runInView(code: string, userAgent: string): Record<string, any> {
    const sandbox: Record<string, any> = { navigator: { userAgent }, performance, queueMicrotask, console };
    // The bundle is an ES module; a script cannot export, so drop the export list.
    runInNewContext(code.replace(/export\s*\{[^}]*\};?\s*$/, ""), sandbox);
    return sandbox;
  }

  const readsProcess = `
    import nodeProcess, { platform as importedPlatform } from "node:process";
    class Client {
      token = process.env.GLOOM_TEST_TOKEN;
      constructor() { process.env.NODE_ENV === "development" && (this.dev = true); }
    }
    const client = new Client();
    globalThis.seen = {
      token: client.token,
      nodeEnv: process.env.NODE_ENV,
      platform: process.platform,
      importedPlatform,
      sameObject: nodeProcess === process,
      type: typeof process,
      cwd: process.cwd(),
      tickReturned: typeof process.nextTick,
      exit: () => process.exit(1),
    };
    export default { id: "scratch", name: "Scratch", version: "1.0.0" };
  `;

  test("is a stand-in that holds nothing of the host's environment", async () => {
    const dir = scratchPlugin(readsProcess);
    process.env.GLOOM_TEST_TOKEN = "host-secret";
    try {
      const result = await bundleExternalPlugin(dir, join(dir, "out"), {
        exportNamesFor: fakeExports,
        pluginName: "Tradovate",
        // As the desktop compiles it; the bundle still holds a `process` read
        // for everything that is not this one.
        define: { "process.env.NODE_ENV": "\"production\"" },
      });
      const code = await Bun.file(result.outputPath).text();
      const view = runInView(code, "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36");

      expect(view.seen).toMatchObject({
        nodeEnv: "production",
        platform: "win32",
        importedPlatform: "win32",
        sameObject: true,
        type: "object",
        cwd: "/",
        tickReturned: "function",
      });
      expect(view.seen.token).toBeUndefined();
      expect(view.seen.exit).toThrow('Plugin "Tradovate" called process.exit()');
      // The host's own checks for a Node runtime must not see the stand-in.
      expect(view.process).toBeUndefined();
      expect(runInView(code, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)").seen.platform).toBe("darwin");
      expect(runInView(code, "Mozilla/5.0 (X11; Linux x86_64)").seen.platform).toBe("linux");
    } finally {
      delete process.env.GLOOM_TEST_TOKEN;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("is left out of bundles that never read process, and of bundles for Bun", async () => {
    const quiet = scratchPlugin(`export default { id: "scratch", name: "Scratch", version: "1.0.0" };`);
    const native = scratchPlugin(readsProcess);
    try {
      const plain = await bundleExternalPlugin(quiet, join(quiet, "out"), { exportNamesFor: fakeExports });
      expect(await Bun.file(plain.outputPath).text()).not.toContain("__gloomPluginProcess");

      const forBun = await bundleExternalPlugin(native, join(native, "out"), { exportNamesFor: fakeExports, target: "bun" });
      expect(await Bun.file(forBun.outputPath).text()).not.toContain("__gloomPluginProcess");
    } finally {
      rmSync(quiet, { recursive: true, force: true });
      rmSync(native, { recursive: true, force: true });
    }
  });
});
