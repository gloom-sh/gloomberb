import { describe, expect, test } from "bun:test";
import { browserBuiltinPlugins } from "./catalog-browser";
import { getLoadablePlugins } from "./catalog";
import { RegistryContributions } from "./registry/contributions";
import { getAvailablePaneShortcutTemplatesForQuery } from "../components/command-bar/pane-templates/items";
import { resolveShellVisibleLayout } from "../components/layout/shell/visible-layout";
import { createDefaultConfig, createPaneInstance } from "../types/config";
import { buildFirstRunLayout } from "../components/onboarding/first-run-workspace";
import { buildDesk, DESKS } from "../layout/desks";
import { withResearchWorkspace } from "../layout/research-workspace";
import type { PluginRegistry } from "./registry";

const ids = browserBuiltinPlugins.map((plugin) => plugin.id);
const templateIds = new Set(browserBuiltinPlugins.flatMap((plugin) => plugin.paneTemplates?.map((template) => template.id) ?? []));

describe("browser plugin catalog", () => {
  test("excludes native, filesystem, and debug plugins", () => {
    for (const forbidden of ["broker", "notes", "debug"]) {
      expect(ids).not.toContain(forbidden);
    }
  });

  test("keeps every public pane handoff restorable in the hosted browser", () => {
    const unavailable = getLoadablePlugins()
      .flatMap((plugin) => plugin.paneTemplates ?? [])
      .filter((template) => template.publicShare && !templateIds.has(template.id))
      .map((template) => template.id);
    expect(unavailable).toEqual([]);
  });

  test.each([
    ["browser", browserBuiltinPlugins],
    ["desktop and terminal", getLoadablePlugins()],
  ] as const)("%s registers every pane in starter layouts and templates", async (_host, plugins) => {
    const panes = new Map(plugins.flatMap(plugin => (plugin.panes ?? []).map(pane => [pane.id, pane] as const)));
    const templates = plugins.flatMap(plugin => plugin.paneTemplates ?? []);
    const paneTemplates = new Map(templates.map(template => [template.id, template]));
    const config = createDefaultConfig("");
    const starters = [...config.layouts, ...withResearchWorkspace(config).layouts];
    for (const compact of [false, true]) {
      starters.push(buildFirstRunLayout({
        symbol: "AAPL", portfolioId: "main", watchlistId: "watchlist", compact, hasPane: id => panes.has(id),
      }));
    }
    for (const desk of DESKS) {
      const saved = await buildDesk(desk, { catalog: { panes, paneTemplates }, config, company: "AAPL", pro: true });
      expect(saved?.layout.instances.length, desk.name).toBe(desk.panes.length + (desk.pro?.length ?? 0));
      starters.push(saved!);
    }
    const instances = starters.flatMap(saved => saved.layout.instances);
    const missing = [...instances, ...templates].map(item => item.paneId).filter(id => !panes.has(id));
    expect([...new Set(missing)]).toEqual([]);
  });

  test.each([
    ["browser", browserBuiltinPlugins],
    ["desktop and terminal", getLoadablePlugins()],
  ] as const)("%s offers public research commands and restores their saved panes signed out", (_host, plugins) => {
    const contributions = new RegistryContributions({ wrapComponent: (_id, component) => component });
    for (const plugin of plugins) {
      for (const pane of plugin.panes ?? []) contributions.registerPane(plugin.id, pane);
      for (const template of plugin.paneTemplates ?? []) contributions.registerPaneTemplate(plugin.id, template);
    }
    const config = createDefaultConfig("unused-browser-catalog-profile");
    const registry = {
      paneTemplates: contributions.paneTemplatesMap,
      getPaneTemplatePluginId: (id: string) => contributions.paneTemplatesMap.owners.get(id),
    } as PluginRegistry;
    const functions = [
      ["MOST", "market-movers"],
      ["13F", "thirteenf-funds"],
      ["ERN", "earnings-calendar"],
      ["EVTS", "earnings-calendar"],
      ["HDS AAPL", "holders"],
      ["PL", "plugin-marketplace"],
      ["VIEW", "custom-view"],
    ] as const;
    for (const [query, paneId] of functions) {
      const templates = getAvailablePaneShortcutTemplatesForQuery({
        pluginRegistry: registry,
        disabledPlugins: [],
        context: { config, layout: config.layout, focusedPaneId: null, activeTicker: null, activeCollectionId: null },
        query,
      });
      expect(templates.map((template) => template.paneId)).toEqual([paneId]);
    }
    const instances = functions.map(([query, paneId]) => createPaneInstance(paneId, { instanceId: query, binding: { kind: "none" } }));
    const saved = {
      dockRoot: null,
      instances,
      floating: instances.map((pane, index) => ({ instanceId: pane.instanceId, x: index, y: 0, width: 40, height: 20, zIndex: index })),
      detached: [],
    };
    const restored = resolveShellVisibleLayout(saved, new Set(), contributions.panesMap);
    expect(restored.instances).toEqual(instances);
    expect(restored.floating).toEqual(saved.floating);
  });
});
