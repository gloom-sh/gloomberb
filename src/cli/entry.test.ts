import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createDefaultConfig } from "../types/config";

async function smokeDirectory() {
  const parent = join(homedir(), ".cache", "gloom-smoke");
  await mkdir(parent, { recursive: true });
  return mkdtemp(join(parent, "cli-cold-start-entry-"));
}

test("packaged UI launches plan the plugin restore before the TUI catalog and install only once the app is up; headless commands do neither", async () => {
  const root = join(import.meta.dir, "../..");
  const directory = await smokeDirectory();
  const preload = join(directory, "preload.ts");
  const modulePath = (path: string) => JSON.stringify(join(root, "src", path));
  try {
    // Isolate module mocks from the rest of the suite, while exercising the shipped bin entry.
    await Bun.write(preload, `
      import { mock } from "bun:test";
      const calls = [];
      mock.module(${modulePath("cli/restore-plugins.ts")}, () => ({ prepareExtractedPluginSeed: async () => {
        calls.push("plan");
        return { record: {}, start: async () => { calls.push("install"); return {}; } };
      }}));
      mock.module(${modulePath("plugins/loader.ts")}, () => ({ loadExternalPlugins: async (target = "cli") => {
        calls.push("catalog:" + target);
        return [{ plugin: { id: "tv" }, path: "tv" }];
      }}));
      mock.module(${modulePath("cli/index.ts")}, () => ({
        dispatchCli: async (args, options) => {
          calls.push("dispatch:" + args[0]);
          await options.loadExternalPlugins();
          return args[0] === "handoff" ? { kind: "launch-ui", request: { source: "handoff" } } : { kind: "handled" };
        },
        failUnknownCliCommand: async () => {},
      }));
      mock.module(${modulePath("renderers/opentui/start.tsx")}, () => ({ startOpenTuiApp: async (options) => {
        calls.push({ launch: options.externalPlugins.map((entry) => entry.plugin.id), request: options.cliLaunchRequest });
      }}));
      process.on("beforeExit", () => console.log(JSON.stringify(calls)));
    `);
    await Promise.all([[], ["ui"], ["launch-ui", "TV"], ["handoff"], ["help"]].map(async (args) => {
      const child = Bun.spawn([process.execPath, "--preload", preload, join(root, "bin/gloom"), ...args], {
        cwd: root, stdout: "pipe", stderr: "pipe",
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
      const calls = JSON.parse(stdout.trim());
      if (args[0] === "help") {
        expect(calls).toEqual(["dispatch:help", "catalog:cli"]);
      } else {
        // The first frame waits for no download: the installs start after it.
        expect(calls).toEqual([
          ...(args[0] === "handoff" ? ["dispatch:handoff", "catalog:cli"] : []),
          "plan", "catalog:tui",
          { launch: ["tv"], request: args[0] === "handoff" ? { source: "handoff" } : null },
          "install",
        ]);
      }
    }));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the entry loads installed commands on a miss and preserves inventories, aliases and disabled plugins", async () => {
  const root = join(import.meta.dir, "../..");
  const directory = await smokeDirectory();
  const pluginDirectory = join(directory, "plugins", "startup-check");
  const config = createDefaultConfig(directory);
  try {
    await mkdir(pluginDirectory, { recursive: true });
    await Bun.write(join(directory, "config.json"), JSON.stringify(config));
    await Bun.write(join(pluginDirectory, "index.ts"), `
      import { appendFileSync } from "node:fs";
      appendFileSync(process.env.PLUGIN_IMPORT_MARKER!, "imported\\n");
      export default {
        id: "startup-check", name: "Startup check", version: "1.0.0",
        cliCommands: [{
          name: "startup-check", aliases: ["startup-alias"], description: "Installed startup command",
          execute: (args, ctx) => ctx.printResult({ data: { args } }),
        }],
        panes: [{ id: "startup-pane", name: "Startup pane", component: () => null, defaultPosition: "right" }],
        paneTemplates: [{
          id: "startup-template", paneId: "startup-pane", label: "Startup pane", description: "Installed startup pane",
          shortcut: { prefix: "STARTUP" }, catalogSettings: { installed: true },
        }],
      };
    `);
    let runCounter = 0;
    const run = async (args: string[]) => {
      const runMarker = join(directory, `plugin-imports-${++runCounter}.txt`);
      const child = Bun.spawn([process.execPath, join(root, "bin/gloom"), ...args, "--json"], {
        cwd: root, stdout: "pipe", stderr: "pipe",
        env: { ...process.env, GLOOMBERB_HOME: directory, PLUGIN_IMPORT_MARKER: runMarker, GLOOMBERB_NO_TELEMETRY: "1", DO_NOT_TRACK: "1" },
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try {
        const [stdout, stderr, status] = await Promise.all([
          new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
        ]);
        const imports = await Bun.file(runMarker).exists() ? (await readFile(runMarker, "utf8")).trim().split("\n").length : 0;
        return { stdout, stderr, status, imports };
      } finally {
        clearTimeout(timer);
      }
    };
    const [fastResults, cmdResults, helpResults, catalog, plugins, unknown] = await Promise.all([
      Promise.all([["--version"], ["quote", "--help"], ["help", "quote"], ["notes", "--help"], ["catalog", "glossary", "SOFR"]].map(async (args) => ({ args, result: await run(args) }))),
      Promise.all(["startup-check", "startup-alias"].map((command) => run([command, "hello"]))),
      Promise.all([["help"], ["help", "startup-alias"], ["startup-check", "--help"]].map((args) => run(args))),
      run(["catalog", "STARTUP"]),
      run(["plugin", "list"]),
      run(["not-a-startup-command"]),
    ]);
    for (const { args, result } of fastResults) {
      expect({ args, status: result.status, stderr: result.stderr, imports: result.imports })
        .toEqual({ args, status: 0, stderr: "", imports: 0 });
    }
    for (const result of cmdResults) {
      expect({ status: result.status, stderr: result.stderr, imports: result.imports }).toEqual({ status: 0, stderr: "", imports: 1 });
      expect(JSON.parse(result.stdout).data).toEqual({ args: ["hello"] });
    }
    for (const result of helpResults) {
      expect({ status: result.status, stderr: result.stderr, imports: result.imports }).toEqual({ status: 0, stderr: "", imports: 1 });
      expect(result.stdout).toContain("Installed startup command");
    }
    expect({ status: catalog.status, stderr: catalog.stderr, imports: catalog.imports }).toEqual({ status: 0, stderr: "", imports: 1 });
    expect(JSON.parse(catalog.stdout).data).toContainEqual(expect.objectContaining({ token: "STARTUP", defaultSettings: { installed: true } }));
    expect({ status: plugins.status, stderr: plugins.stderr, imports: plugins.imports }).toEqual({ status: 0, stderr: "", imports: 1 });
    expect(JSON.parse(plugins.stdout).data).toContainEqual(expect.objectContaining({ id: "startup-check" }));
    expect({ status: unknown.status, imports: unknown.imports }).toEqual({ status: 1, imports: 1 });
    expect(JSON.parse(unknown.stderr).error.message).toContain('Unknown command "not-a-startup-command"');

    await Bun.write(join(directory, "config.json"), JSON.stringify({ ...config, disabledPlugins: ["startup-check"] }));
    const [disabled, help] = await Promise.all([run(["startup-check"]), run(["help"])]);
    expect({ status: disabled.status, imports: disabled.imports }).toEqual({ status: 1, imports: 1 });
    expect(JSON.parse(disabled.stderr).error.message).toContain('Unknown command "startup-check"');
    expect(help.status).toBe(0);
    expect(help.stdout).not.toContain("Installed startup command");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);

test("plugin inspection and name resolution use metadata until doctor evaluates the selected plugin", async () => {
  const root = join(import.meta.dir, "../..");
  const profile = await smokeDirectory();
  const plugins = join(profile, "plugins");
  const marker = join(profile, "imports.txt");
  const preload = join(profile, "offline.ts");
  const writePlugin = async (directory: string, exportId: string, manifest?: { id: string; name?: string; version?: string }) => {
    await mkdir(directory, { recursive: true });
    if (manifest) await Bun.write(join(directory, "gloom.json"), JSON.stringify(manifest));
    await Bun.write(join(directory, "index.ts"), `
      import { appendFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${exportId}\n`)});
      export default { id: ${JSON.stringify(exportId)}, name: "Fixture export", version: "9.0.0", targets: ["cli"] };
    `);
  };
  const run = async (args: string[]) => {
    await rm(marker, { force: true });
    const child = Bun.spawn([process.execPath, "--preload", preload, join(root, "bin/gloom"), ...args, "--json"], {
      cwd: profile, stdout: "pipe", stderr: "pipe",
      env: { ...process.env, GLOOMBERB_HOME: profile, GLOOMBERB_NO_TELEMETRY: "1", DO_NOT_TRACK: "1" },
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try {
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      const imports = await Bun.file(marker).exists() ? (await readFile(marker, "utf8")).trim().split("\n") : [];
      return { stdout, stderr, status, imports };
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    await Bun.write(preload, `globalThis.fetch = () => { throw new Error("This test runs offline"); };`);
    const manifest = { id: "sample", name: "Sample metadata", version: "1.2.3" };
    await writePlugin(join(plugins, "gloom-sample"), "sample", manifest);
    await writePlugin(join(plugins, "overlap"), "gloom-sample", { id: "gloom-sample" });
    await writePlugin(join(plugins, "legacy-folder"), "legacy-export");
    await writePlugin(join(profile, "checkout"), "checkout-id", { id: "checkout-id" });

    for (const [name, expected] of [
      ["gloom-sample", { ...manifest, directory: "gloom-sample" }],
      ["sample", { ...manifest, directory: "gloom-sample" }],
      ["./checkout", { id: "checkout-id", path: join(profile, "checkout") }],
      ["legacy-folder", { id: "legacy-folder", name: "legacy-folder", version: null }],
      ["news", { id: "news", enabled: true, panes: expect.any(Number), templates: expect.any(Number), capabilities: expect.any(Number) }],
    ] as const) {
      const { stdout, stderr, status, imports } = await run(["plugin", "info", name]);
      expect({ name, stderr, status, imports }).toEqual({ name, stderr: "", status: 0, imports: [] });
      expect(JSON.parse(stdout).data).toEqual(expect.objectContaining(expected));
    }

    for (const [name, id] of [["sample", "sample"], ["legacy-folder", "legacy-export"]] as const) {
      const { stdout, stderr, status, imports } = await run(["plugin", "doctor", name]);
      expect({ name, stderr, status, imports }).toEqual({ name, stderr: "", status: 0, imports: [id] });
      expect(JSON.parse(stdout).data).toEqual([expect.objectContaining({ id, name: "Fixture export" })]);
    }

    await writePlugin(join(plugins, "sample-copy"), "sample", manifest);
    for (const [args, message] of [
      [["plugin", "info", "sample"], "gloom-sample, sample-copy"],
      [["plugin", "info", "./missing-checkout"], "No plugin directory"],
      [["plugin", "info", "legacy-export"], 'Plugin "legacy-export" was not found.'],
      [["plugin", "doctor", "legacy-export"], 'Plugin "legacy-export" was not found.'],
      [["update", "legacy-export"], 'Plugin "legacy-export" was not found.'],
      [["remove", "legacy-export"], 'Plugin "legacy-export" was not found.'],
    ] as const) {
      const { stderr, status, imports } = await run([...args]);
      expect({ args, status, imports }).toEqual({ args, status: 1, imports: [] });
      expect(JSON.parse(stderr).error.message).toContain(message);
    }
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}, 30_000);
