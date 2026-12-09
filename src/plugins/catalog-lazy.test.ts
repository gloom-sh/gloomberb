import { expect, test } from "bun:test";
import { uiBuiltinPlugins } from "./catalog-ui";
import { lazyBuiltinPlugins, loadBuiltinPlugin } from "./catalog-lazy";

test("the lazy list holds the same plugins as the apps load, in the same order, and loads the very same objects", () => {
  expect(lazyBuiltinPlugins.map((plugin) => plugin.id)).toEqual(uiBuiltinPlugins.map((plugin) => plugin.id));
  for (const [index, plugin] of uiBuiltinPlugins.entries()) expect(lazyBuiltinPlugins[index]!.load()).toBe(plugin);
  expect(loadBuiltinPlugin("ownership")).toBe(uiBuiltinPlugins.find((plugin) => plugin.id === "ownership"));
  expect(loadBuiltinPlugin("no-such-plugin")).toBeUndefined();
});

test("every built-in pane loads, even when a pane's dependency needs top-level await", () => {
  const result = Bun.spawnSync([process.execPath, "-e", String.raw`
    import { readFileSync } from "node:fs";

    let injectedAwait = false;
    Bun.plugin({
      name: "async pane dependency",
      setup(build) {
        build.onLoad({ filter: /fear-greed[\\/]charts\.tsx$/ }, ({ path }) => {
          injectedAwait = true;
          return { contents: readFileSync(path, "utf8") + "\nawait Bun.sleep(25);", loader: "tsx" };
        });
      },
    });

    const { loadBuiltinComponent } = await import("./builtin/lazy-component");
    const { getLoadablePlugins } = await import("./catalog");
    if (injectedAwait) throw new Error("The async dependency loaded before its pane was opened");
    for (const plugin of getLoadablePlugins()) {
      for (const pane of plugin.panes ?? []) {
        try {
          if (typeof pane.component !== "function") throw new Error("Missing pane component");
          const load = pane[loadBuiltinComponent];
          if (load && typeof (await load()).default !== "function") throw new Error("Missing lazy pane export");
        } catch (error) {
          console.error(plugin.id + "/" + pane.id + ":", error);
          process.exitCode = 1;
        }
      }
    }
    if (!injectedAwait) throw new Error("The async dependency was not loaded");
  `], { cwd: import.meta.dir, timeout: 15_000 });

  expect(result.exitCode, result.stderr.toString()).toBe(0);
}, 20_000);
