import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { loadConfig, saveConfig } from "../data/config/store";
import { createDefaultConfig } from "../types/config";
import type { GloomPlugin } from "../types/plugin";
import {
  buildCliCommandRegistry,
  normalizeCliCommandToken,
  type CliCommandRegistry,
} from "./registry";
import { renderCliHelp, renderCommandHelp } from "./help";
import { dispatchCli } from "./index";
import { captureConsole } from "../test-support/console";
import { colorBySign, setCliColorEnabledOverride } from "../utils/cli-output";

const tempDirs: string[] = [];
const originalHome = process.env.HOME;

afterEach(async () => {
  process.env.HOME = originalHome;
  process.exitCode = 0;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempHome(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function renderOverview(registry: CliCommandRegistry): string {
  return renderCliHelp(registry.commands.map(({ command, source }) => ({ command, source })), "0.0.0", "Test");
}

function createSyntheticPlugin(commandName = "example"): GloomPlugin {
  return {
    id: "synthetic-cli",
    name: "Synthetic CLI",
    version: "1.0.0",
    cliCommands: [{
      name: commandName,
      aliases: ["alias-example"],
      description: "Synthetic plugin command",
      help: {
        usage: [`${commandName} [value]`],
        sections: [{
          title: "Synthetic Help",
          lines: ["Hello from the synthetic plugin."],
        }],
      },
      execute: async (args, ctx) => {
        console.log(`${ctx.log ? "ok" : "missing"}:${args.join(" ")}`);
      },
    }],
  };
}

describe("CLI registry", () => {
  test("indexes plugin commands and aliases from the registry", () => {
    const registry = buildCliCommandRegistry({
      coreCommands: [],
      externalPlugins: [{
        plugin: createSyntheticPlugin(),
        path: "/tmp/synthetic-cli",
      }],
      config: null,
    });

    expect(registry.lookup.get(normalizeCliCommandToken("example"))?.ownerId).toBe("synthetic-cli");
    expect(registry.lookup.get(normalizeCliCommandToken("alias-example"))?.ownerId).toBe("synthetic-cli");
  });

  test("lists a plugin command in the overview and keeps its sections for its own help", () => {
    const registry = buildCliCommandRegistry({
      coreCommands: [],
      externalPlugins: [{
        plugin: createSyntheticPlugin(),
        path: "/tmp/synthetic-cli",
      }],
      config: null,
    });

    const overview = renderOverview(registry);
    expect(overview).toContain("Plugin commands");
    expect(overview).toContain("Synthetic plugin command");
    expect(overview).not.toContain("Hello from the synthetic plugin.");

    const help = renderCommandHelp(registry.lookup.get("example")!.command);
    expect(help).toContain("gloom example [value]");
    expect(help).toContain("alias-example");
    expect(help).toContain("Synthetic Help");
    expect(help).toContain("Hello from the synthetic plugin.");
    expect(help).toContain("--limit");
    expect(help).toContain("first");
    expect(help).toContain("--tail");
    expect(help).toContain("export_notes");
  });

  test("rejects duplicate command names and aliases", () => {
    expect(() => buildCliCommandRegistry({
      coreCommands: [{
        name: "duplicate",
        description: "Core command",
        execute: async () => {},
      }],
      externalPlugins: [{
        plugin: {
          id: "dup-plugin",
          name: "Duplicate",
          version: "1.0.0",
          cliCommands: [{
            name: "other",
            aliases: ["duplicate"],
            description: "Plugin command",
            execute: async () => {},
          }],
        },
        path: "/tmp/dup-plugin",
      }],
      config: null,
    })).toThrow(/duplicate/i);
  });

  test("omits disabled plugin commands from help and dispatch lookup", () => {
    const config = createDefaultConfig("/tmp/gloomberb-cli-disabled");
    config.disabledPlugins = ["synthetic-cli"];

    const registry = buildCliCommandRegistry({
      coreCommands: [],
      externalPlugins: [{
        plugin: createSyntheticPlugin(),
        path: "/tmp/synthetic-cli",
      }],
      config,
    });

    expect(registry.lookup.get("example")).toBeUndefined();
    expect(renderOverview(registry)).not.toContain("Synthetic plugin command");
  });

  test("ignores broken external plugins while keeping other commands available", () => {
    const registry = buildCliCommandRegistry({
      coreCommands: [{
        name: "core-only",
        description: "Core command",
        execute: async () => {},
      }],
      externalPlugins: [{
        plugin: {
          id: "broken",
          name: "Broken Plugin",
          version: "0.0.0",
        },
        path: "/tmp/broken",
        error: "Failed to load plugin",
      }],
      config: null,
    });

    expect(registry.lookup.get("core-only")?.ownerId).toBe("core");
    expect(registry.lookup.get("broken")).toBeUndefined();
    expect(registry.commands.some((entry) => entry.ownerId === "core")).toBe(true);
  });

  test("concurrent lazy loads share one request and update an already captured plugin list", async () => {
    const pending = Promise.withResolvers<Array<{ plugin: GloomPlugin; path: string; error?: string; unsupportedTarget?: "cli" }>>();
    let loads = 0;
    const config = createDefaultConfig("/synthetic/lazy-cli");
    config.disabledPlugins = ["disabled-cli"];
    const registry = buildCliCommandRegistry({
      coreCommands: [], config,
      loadExternalPlugins: () => { loads += 1; return pending.promise; },
    });
    const captured = registry.plugins;
    const first = registry.ensureExternalPlugins!();
    const second = registry.ensureExternalPlugins!();
    expect(loads).toBe(1);
    pending.resolve([
      { plugin: createSyntheticPlugin(), path: "/synthetic/enabled" },
      { plugin: { ...createSyntheticPlugin("disabled-example"), id: "disabled-cli", cliCommands: [] }, path: "/synthetic/disabled" },
      { plugin: { ...createSyntheticPlugin("broken-example"), id: "broken-cli" }, path: "/synthetic/broken", error: "Cannot load" },
      // Built for the desktop app alone (Gloom Social): `catalog` listed its function, which the command line does not run.
      { plugin: { ...createSyntheticPlugin(), id: "desktop-only", cliCommands: [], targets: ["desktop"] }, path: "/synthetic/desktop", unsupportedTarget: "cli" },
    ]);
    await Promise.all([first, second]);
    await registry.ensureExternalPlugins!();
    expect(loads).toBe(1);
    expect(registry.plugins).toBe(captured);
    expect(captured.map((plugin) => plugin.id)).toContain("synthetic-cli");
    expect(captured.map((plugin) => plugin.id)).not.toContain("disabled-cli");
    expect(captured.map((plugin) => plugin.id)).not.toContain("broken-cli");
    expect(captured.map((plugin) => plugin.id)).not.toContain("desktop-only");
    // Each one that does not run says why, for a code it owns.
    expect(registry.idlePlugins.map(({ plugin, reason, directory }) => [plugin.id, reason, directory])).toEqual([
      ["disabled-cli", "off", "disabled"], ["broken-cli", "failed", "broken"], ["desktop-only", "target", "desktop"],
    ]);
    expect(registry.lookup.get("alias-example")?.ownerId).toBe("synthetic-cli");
  });
});

describe("CLI dispatch", () => {
  test("dispatches a synthetic plugin command without main CLI changes", async () => {
    process.env.HOME = await createTempHome("gloomberb-cli-registry-home-");

    const { result, stdout } = await captureConsole(() => dispatchCli(
      ["example", "hello", "world"],
      {
        externalPlugins: [{
          plugin: createSyntheticPlugin(),
          path: "/tmp/synthetic-cli",
        }],
      },
    ));

    expect(result).toEqual({ kind: "handled" });
    expect(stdout).toContain("ok:hello world");
  });

  test("help opens with a Start here list of real commands", async () => {
    process.env.HOME = await createTempHome("gloomberb-cli-help-home-");
    const { stdout } = await captureConsole(() => dispatchCli(["help", "--width", "100"]));
    const lines = stdout.split("\n");
    const start = lines.indexOf("Start here");
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(lines.indexOf("Usage"));
    expect(stdout).toContain("--width <n>");
    // Every example names a command that help knows, so none is a dead end.
    const examples = lines.slice(start + 1, lines.indexOf("Usage")).filter((line) => line.trim().startsWith("gloom "));
    expect(examples).toHaveLength(4);
    for (const example of examples) {
      const command = example.trim().split(/\s+/)[1]!;
      const topic = await captureConsole(() => dispatchCli(["help", command]));
      expect([command, topic.stderr]).toEqual([command, ""]);
    }
  });

  test("config sets marketDirectionColors, reads it back from disk, refuses other words and goes back to the default", async () => {
    const dataDir = await createTempHome("gloomberb-cli-market-colors-");
    const previousHome = process.env.GLOOMBERB_HOME;
    process.env.GLOOMBERB_HOME = dataDir;
    try {
      await saveConfig(createDefaultConfig(dataDir));
      const config = (...args: string[]) => captureConsole(() => dispatchCli(["config", ...args]));
      const read = async () => {
        const { stdout } = await config("get", "marketDirectionColors", "--json");
        const saved = JSON.parse(await readFile(join(dataDir, "config.json"), "utf-8"));
        return [JSON.parse(stdout).data.value, saved.marketDirectionColors, (await loadConfig(dataDir)).marketDirectionColors];
      };
      const on = ["red-up-green-down", "red-up-green-down", "red-up-green-down"];
      expect(await read()).toEqual(["theme", undefined, undefined]);
      await config("set", "marketDirectionColors", "red-up-green-down");
      expect(await read()).toEqual(on);
      // The commands print gains in red from here on too, in ANSI's own red and green.
      setCliColorEnabledOverride(true);
      expect([1, -1, 0].map((move) => colorBySign("x", move))).toEqual(["\x1b[31mx\x1b[0m", "\x1b[32mx\x1b[0m", "x"]);
      const refused = await config("set", "marketDirectionColors", "red");
      expect([refused.exitCode, refused.stderr.includes("theme|red-up-green-down")]).toEqual([1, true]);
      expect(await read()).toEqual(on);
      await config("set", "marketDirectionColors", "theme");
      expect(await read()).toEqual(["theme", undefined, undefined]);
    } finally {
      if (previousHome === undefined) delete process.env.GLOOMBERB_HOME;
      else process.env.GLOOMBERB_HOME = previousHome;
    }
  });

  test("renders plugin command failures through structured output", async () => {
    process.env.HOME = await createTempHome("gloomberb-cli-registry-failure-home-");
    const { result, stderr, exitCode } = await captureConsole(() => dispatchCli(
      ["fail-example", "--json"],
      {
        externalPlugins: [{
          plugin: {
            id: "failing-cli",
            name: "Failing CLI",
            version: "1.0.0",
            cliCommands: [{
              name: "fail-example",
              description: "Fail on purpose",
              execute: (_args, ctx) => ctx.fail("Synthetic failure.", "Synthetic details."),
            }],
          },
          path: "/tmp/failing-cli",
        }],
      },
    ));

    expect(result).toEqual({ kind: "handled" });
    expect(exitCode).toBe(1);
    expect(JSON.parse(stderr)).toEqual({
      ok: false,
      error: {
        code: "cli_error",
        message: "Synthetic failure.",
        details: "Synthetic details.",
      },
    });
  });
});
