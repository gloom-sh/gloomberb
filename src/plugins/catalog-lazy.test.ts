import { expect, test } from "bun:test";
import { createElement, lazy, Suspense, useEffect, useState } from "react";
import { PaneContent } from "../components/layout/pane/content";
import { testRender } from "../renderers/opentui/test-utils";
import { AppContext, createInitialState } from "../state/app/context";
import { createStaticAppStore } from "../test-support/app-store";
import { createDefaultConfig } from "../types/config";
import type { PaneProps } from "../types/plugin";
import { Box, Text } from "../ui";
import { lazyBuiltinComponent } from "./builtin/lazy-component";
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

// React draws what `React.lazy` suspended in a lane every ordinary update interrupts, so a spinner or live
// quotes could keep a pane on "Loading..." for good: built-in panes must not suspend, and a plugin's must recover.
test("a lazy pane appears on a screen that updates faster than the pane draws", async () => {
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  const SlowPane = ({ paneId }: PaneProps) => {
    const drawnAt = performance.now() + 40;
    while (performance.now() < drawnAt);
    return createElement(Text, null, `${paneId} drawn`);
  };
  const BuiltIn = lazyBuiltinComponent(() => arrived.then(() => ({ SlowPane })), "SlowPane").component;
  const PluginOwn = lazy(() => arrived.then(() => ({ default: SlowPane })));
  const pane = { paneType: "slow", title: "Slow", focused: false, width: 40, height: 5 };

  // A spinner or a quote: it redraws itself and nothing around it.
  function Updating() {
    const [updates, setUpdates] = useState(0);
    useEffect(() => {
      const timer = setInterval(() => setUpdates((count) => count + 1), 10);
      return () => clearInterval(timer);
    }, []);
    return createElement(Text, null, `${updates}`);
  }
  const screen = createElement(Box, { flexDirection: "column" },
    createElement(Updating),
    createElement(Suspense, { fallback: null }, createElement(BuiltIn, { ...pane, paneId: "built-in" })),
    createElement(PaneContent, { ...pane, paneId: "plugin", component: PluginOwn }));

  const store = createStaticAppStore(createInitialState(createDefaultConfig("/tmp/gloomberb-lazy-pane-test")));
  const setup = await testRender(
    createElement(AppContext, { value: store }, screen),
    { width: 60, height: 20 },
  );
  // Outside `act`, which would render everything at once: React schedules as it does in the app.
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    arrive();
    let frame = "";
    const giveUpAt = performance.now() + 4_000;
    while (performance.now() < giveUpAt && !(frame.includes("built-in drawn") && frame.includes("plugin drawn"))) {
      await Bun.sleep(50);
      await setup.renderOnce();
      frame = setup.captureCharFrame();
    }
    expect(frame).toContain("built-in drawn");
    expect(frame).toContain("plugin drawn");
  } finally {
    environment.IS_REACT_ACT_ENVIRONMENT = true;
    setup.renderer.destroy();
  }
}, 15_000);
