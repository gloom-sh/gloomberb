import { describe, expect, spyOn, test } from "bun:test";
import { apiClient } from "../api-client";
import { CapabilityRegistry } from "../capabilities";
import { formatCompositeSeriesValue } from "../components/chart/composite/format";
import { registeredSeriesCapability } from "../series/capability";
import { SeriesRegistry } from "../series/registry";
import { TICKER_PLACEHOLDER } from "../series/validate";
import type { ResolvedSeries } from "../time-series/types";
import { parseSeriesExpression } from "./builtin/equities/chart-composer/series-expression";
import { getDesktopBackendPlugins } from "./catalog-backend";
import { getLoadablePlugins } from "./catalog";
import { paneStateNamespace } from "./test-fixture";

describe("desktop backend plugin catalog", () => {
  test("keeps plugin identity and order aligned, and runs no Ticker Research module", () => {
    const backendPlugins = getDesktopBackendPlugins();
    const rendererPlugins = getLoadablePlugins();

    expect(backendPlugins.map((plugin) => plugin.id)).toEqual(rendererPlugins.map((plugin) => plugin.id));

    // Ticker Research's modules, wherever they sit now, are renderer-only: the
    // plugins holding nothing else keep their identity alone, and the others
    // run what they had before.
    for (const [index, plugin] of rendererPlugins.entries()) {
      const backend = backendPlugins[index]!;
      const kept = (plugin.panes ?? [])
        .filter((pane) => paneStateNamespace(plugin, pane.id) !== "ticker-research")
        .map((pane) => pane.id);
      expect({ id: plugin.id, panes: (backend.panes ?? []).map((pane) => pane.id) }).toEqual({ id: plugin.id, panes: kept });
    }
    for (const pluginId of ["ticker-core", "options-volatility", "ownership", "filings"]) {
      const plugin = backendPlugins.find((candidate) => candidate.id === pluginId);
      expect(plugin).toMatchObject({ id: pluginId, stateId: "ticker-research", toggleable: true });
      for (const key of ["panes", "paneTemplates", "slots", "capabilities", "cliCommands"] as const) {
        expect(plugin?.[key]).toBeUndefined();
      }
    }
  });

  test("includes compatible external plugins in the native desktop backend", () => {
    const externalPlugin = {
      id: "external-broker",
      name: "External broker",
      version: "1.0.0",
      targets: ["cli", "tui", "desktop"] as const,
    };
    const backendPlugins = getDesktopBackendPlugins([
      { plugin: externalPlugin, path: "/plugins/external-broker" },
      {
        plugin: { id: "broken", name: "Broken", version: "1.0.0" },
        path: "/plugins/broken",
        error: "load failed",
      },
      {
        plugin: { id: "web-only", name: "Web only", version: "1.0.0" },
        path: "/plugins/web-only",
        unsupportedTarget: "desktop",
      },
    ]);

    expect(backendPlugins).toContain(externalPlugin);
    expect(backendPlugins.some((plugin) => plugin.id === "broken")).toBe(false);
    expect(backendPlugins.some((plugin) => plugin.id === "web-only")).toBe(false);
  });
});

describe("built-in chart series", () => {
  const viewport = { range: "1Y", resolution: "auto" } as const;

  test("every chart provider resolves through the renderer boundary and counts reach the legend whole", async () => {
    const registry = new CapabilityRegistry();
    for (const plugin of getDesktopBackendPlugins()) {
      for (const capability of plugin.capabilities ?? []) {
        if (capability.kind === "chart-series") registry.register(plugin.id, capability);
      }
    }
    // A new provider needs an offline request here. Exercise the registered resolver, including its output schema.
    const requests: Record<string, string> = { "geo-series": "SUEZ" };
    expect(registry.list("chart-series").map(({ capability }) => capability.id).sort()).toEqual(Object.keys(requests).sort());
    const geo = spyOn(apiClient, "geo").mockResolvedValueOnce({ series: [] }).mockResolvedValueOnce({
      id: "suez", name: "Suez", frequency: "daily", unit: "vessels", publisher: "IMF PortWatch",
      points: [["2026-11-27", 44], ["2026-11-29", 41]], asOf: "2026-11-29", publishedAt: "2026-11-30T12:00:00Z",
    });
    try {
      for (const [id, seriesId] of Object.entries(requests)) {
        const series = await registry.invoke<ResolvedSeries>(id, "resolve", { seriesId, viewport }, { renderer: true });
        expect(series.points.map((point) => point.value)).toEqual([44, null, 41]);
        const latest = series.points.at(-1)!;
        expect(latest.releasedOn).toBe("2026-11-30");
        expect(formatCompositeSeriesValue(latest.value!, series)).toBe("41");
      }
    } finally {
      geo.mockRestore();
    }
  });

  test("every loaded series and line resolves through its built-in namespace capability", async () => {
    const capabilities = new CapabilityRegistry();
    const registry = new SeriesRegistry({
      onNamespaceChange(namespace, owner) {
        if (owner) capabilities.register(owner, registeredSeriesCapability(registry, namespace));
      },
    });
    const points = [{ date: "2026-11-29", value: 41 }];
    for (const plugin of getDesktopBackendPlugins()) {
      for (const definition of plugin.series ?? []) {
        if (!definition.load) continue;
        // Only replace the data source. Keep each definition and the namespace's real resolver.
        const lines = definition.lines?.map((line) => [line.id, points]);
        const load = () => lines ? { lines: Object.fromEntries(lines) } : points;
        registry.register(plugin.id, { ...definition, load });
      }
    }
    const entries = registry.catalog();
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      for (const { expression } of entry.lines ?? [entry]) {
        const source = parseSeriesExpression(expression.replace(TICKER_PLACEHOLDER, "AAPL"));
        if (source?.kind !== "capability") throw new Error(`Expected a chart capability for ${expression}`);
        const series = await capabilities.invoke<ResolvedSeries>(source.capabilityId, "resolve",
          { seriesId: source.seriesId, viewport }, { renderer: true });
        expect(series.points[0]?.value).toBe(41);
      }
    }
  });
});
