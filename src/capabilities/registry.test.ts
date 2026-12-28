import { describe, expect, test } from "bun:test";
import { chartSeriesResolveOutputSchema, MAX_CHART_SERIES_POINTS } from "./chart-series";
import { createTestQuote } from "../test-support/data-provider";
import { valuationPriceAtOrBefore, valuationQuoteIssue } from "../time-series/valuation-price";
import type { ResolvedSeries } from "../time-series/types";
import { chartSeriesProvider } from "./factories";
import { CapabilityRegistry } from "./registry";
import { ConnectionHealthRegistry } from "../core/connection-health";
import type { CapabilitySchema, PluginCapability } from "./types";

interface IncrementInput {
  value: number;
}

const incrementSchema: CapabilitySchema<IncrementInput> = {
  parse(value) {
    if (!value || typeof value !== "object" || typeof (value as any).value !== "number") {
      throw new Error("Expected numeric value.");
    }
    return value as IncrementInput;
  },
};

function testCapability(overrides: Partial<PluginCapability> = {}): PluginCapability {
  return {
    id: "plugin-service.test",
    kind: "plugin-service",
    name: "Test Capability",
    operations: {
      increment: {
        kind: "read",
        rendererSafe: true,
        input: incrementSchema,
        handler: (input: IncrementInput) => input.value + 1,
      },
      privateRead: {
        kind: "read",
        rendererSafe: false,
        handler: () => "private",
      },
    },
    ...overrides,
  };
}

describe("CapabilityRegistry", () => {
  test("registers capabilities and rejects duplicate ids", () => {
    const registry = new CapabilityRegistry();
    const dispose = registry.register("plugin-a", testCapability());

    expect(registry.list().map((entry) => entry.capability.id)).toEqual(["plugin-service.test"]);
    expect(() => registry.register("plugin-b", testCapability())).toThrow("already registered");

    dispose();
    expect(registry.list()).toEqual([]);

    registry.register("plugin-b", testCapability());
    dispose();
    expect(registry.list()).toHaveLength(1);
  });

  test("filters disabled plugins and disabled capabilities", () => {
    const registry = new CapabilityRegistry({
      isPluginEnabled: (pluginId) => pluginId !== "disabled-plugin",
      isCapabilityEnabled: (capability) => capability.sourceId !== "disabled-source",
    });

    registry.register("disabled-plugin", testCapability({ id: "plugin-service.disabled-plugin" }));
    registry.register("enabled-plugin", testCapability({
      id: "plugin-service.disabled-source",
      sourceId: "disabled-source",
    }));
    registry.register("enabled-plugin", testCapability({ id: "plugin-service.enabled" }));

    expect(registry.list().map((entry) => entry.capability.id)).toEqual(["plugin-service.enabled"]);
  });

  test("enforces renderer safety and input schemas on invoke", async () => {
    const registry = new CapabilityRegistry();
    registry.register("plugin-a", testCapability());

    await expect(registry.invoke("plugin-service.test", "privateRead", {}, { renderer: true }))
      .rejects.toThrow("not available to renderers");
    await expect(registry.invoke("plugin-service.test", "increment", { value: "1" }, { renderer: true }))
      .rejects.toThrow("Expected numeric value");

    await expect(registry.invoke("plugin-service.test", "increment", { value: 1 }, { renderer: true }))
      .resolves.toBe(2);
  });

  test("reports invokable provider operations through the connection boundary", async () => {
    let clock = 10;
    const health = new ConnectionHealthRegistry({ clock: () => clock });
    health.registerSource({ id: "asset-data.test", name: "Test", kind: "asset-data" });
    const registry = new CapabilityRegistry({ connectionHealth: health });
    registry.register("plugin-a", testCapability({
      id: "asset-data.test",
      kind: "asset-data",
      operations: {
        read: {
          kind: "read",
          handler: async () => {
            clock = 16;
            return "ok";
          },
        },
      },
    }));

    await expect(registry.invoke("asset-data.test", "read", {})).resolves.toBe("ok");
    expect(health.getSnapshot().sources[0]).toMatchObject({
      status: "connected",
      lastOperation: "read",
      lastLatencyMs: 6,
    });
  });

  test("does not treat cached and static capability operations as network health", async () => {
    const health = new ConnectionHealthRegistry();
    health.registerSource({ id: "asset-data.test", name: "Test", kind: "asset-data" });
    const registry = new CapabilityRegistry({ connectionHealth: health });
    registry.register("plugin-a", testCapability({
      id: "asset-data.test",
      kind: "asset-data",
      operations: Object.fromEntries([
        "canProvide",
        "getCachedFinancialsForTargets",
        "getChartResolutionSupport",
      ].map((id) => [id, { kind: "read", handler: () => true }])),
    }));

    await registry.invoke("asset-data.test", "canProvide", {});
    await registry.invoke("asset-data.test", "getCachedFinancialsForTargets", {});
    await registry.invoke("asset-data.test", "getChartResolutionSupport", {});

    expect(health.getSnapshot().sources[0]).toMatchObject({ status: "idle", lastRequestAt: null });
  });

  test("emits renderer-safe manifests only when requested", () => {
    const registry = new CapabilityRegistry();
    registry.register("plugin-a", testCapability());

    expect(registry.manifests({ rendererOnly: true })[0]?.operations.map((operation) => operation.id))
      .toEqual(["increment"]);
    expect(registry.manifests()[0]?.operations.map((operation) => operation.id))
      .toEqual(["increment", "privateRead"]);
  });

  test("subscribes, unsubscribes, and cleans up subscriptions on unregister", async () => {
    const registry = new CapabilityRegistry();
    const events: string[] = [];
    let disposed = 0;

    const disposeCapability = registry.register("plugin-a", testCapability({
      id: "plugin-service.streams",
      operations: {
        ticks: {
          kind: "stream",
          rendererSafe: true,
          subscribe: (input: any, emit) => {
            emit(input.value);
            return () => {
              disposed += 1;
            };
          },
        },
      },
    }));

    const subscriptionId = await registry.subscribe<string>(
      "plugin-service.streams",
      "ticks",
      { value: "first" },
      (event) => events.push(event),
      { renderer: true },
    );

    expect(events).toEqual(["first"]);
    registry.unsubscribe(subscriptionId);
    expect(disposed).toBe(1);

    await registry.subscribe<string>(
      "plugin-service.streams",
      "ticks",
      { value: "second" },
      (event) => events.push(event),
      { renderer: true, subscriptionId: "renderer:quote:1" },
    );
    disposeCapability();

    expect(events).toEqual(["first", "second"]);
    expect(disposed).toBe(2);
    expect(registry.list()).toEqual([]);
  });

  test("registers, searches, resolves, disables, and disposes chart-series providers", async () => {
    let enabled = true;
    const registry = new CapabilityRegistry({ isPluginEnabled: () => enabled });
    const dispose = registry.register("charts", chartSeriesProvider({
      id: "charts.test",
      name: "Test Charts",
      provider: {
        search: ({ query }) => [{ seriesId: "one", label: `Result ${query}` }],
        resolve: ({ seriesId }) => ({
          id: seriesId,
          label: "Resolved",
          color: "#fff",
          unit: "value",
          unitGroup: "value",
          nativeFrequency: "daily",
          dataShape: "scalar",
          style: "line",
          transform: "raw",
          axis: "left",
          panelId: "main",
          interpolation: "none",
          points: [{ date: new Date("2026-01-01"), observedAt: new Date("2026-01-01"), value: 1 }],
        }),
      },
    }));

    await expect(registry.invoke<any[]>("charts.test", "search", { query: "x" }))
      .resolves.toEqual([{ seriesId: "one", label: "Result x" }]);
    await expect(registry.invoke<any>("charts.test", "resolve", {
      seriesId: "one",
      viewport: { range: "1M", resolution: "auto" },
    })).resolves.toMatchObject({ id: "one", points: [{ value: 1 }] });

    enabled = false;
    expect(registry.list("chart-series")).toEqual([]);
    await expect(registry.invoke("charts.test", "search", {})).rejects.toThrow("not available");
    enabled = true;
    dispose();
    await expect(registry.invoke("charts.test", "search", {})).rejects.toThrow("not available");
  });

  test("chart series round-trip display metadata, market dates and provenance across the wire", () => {
    const date = new Date("2026-01-02");
    const series: ResolvedSeries = {
      id: "prices", label: "Prices", color: "#fff", unit: "USD", unitGroup: "price", nativeFrequency: "daily",
      style: "band", dataShape: "band", transform: "raw", axis: "left", panelId: "main", interpolation: "none",
      returnBasis: "price", convertedFrom: "HKD", priceAssetCategory: "fund", priceListingTickTable: "hkex-reduced",
      statedUnit: "USD / share", valueDecimals: 3, figureDecimals: 2, tickGrid: 0.001, historyStart: date, historyResolution: "1d",
      timeBasis: { kind: "market", exchange: "HKEX", timeZone: "Asia/Hong_Kong" },
      points: [{ date, observedAt: date, barStart: date, availableOn: "2026-01-09", value: 1.234, rawValue: null, provenance: { currency: "HKD" } }],
    };
    const parse = chartSeriesResolveOutputSchema.parse;
    expect(parse(JSON.parse(JSON.stringify(series)))).toEqual(series);
    for (const invalid of [
      { wholeValues: false }, { valueDecimals: 1.5 }, { figureDecimals: -1 }, { tickGrid: Infinity }, { returnBasis: "unknown" },
      { historyStart: "invalid" }, { extra: true }, { timeBasis: { ...series.timeBasis, extra: true } },
      { points: [{ ...series.points[0], provenance: { quality: "unknown" } }] },
      { points: new Array(MAX_CHART_SERIES_POINTS + 1) },
    ]) {
      expect(() => parse({ ...series, ...invalid })).toThrow("Invalid chart series");
    }
  });

  test("a full chart accepts sparse fields and checks even the last point", () => {
    const date = new Date("2025-01-02");
    const scalar = { date, observedAt: date, value: 42 };
    const bar = { ...scalar, open: 41, high: 43, low: 40, close: 42, volume: 100 };
    const points = new Array<unknown>(MAX_CHART_SERIES_POINTS).fill(scalar);
    const parse = () => chartSeriesResolveOutputSchema.parse({
      id: "prices", label: "Prices", color: "#fff", unit: "USD", unitGroup: "price", nativeFrequency: "daily",
      style: "line", dataShape: "scalar", transform: "raw", axis: "left", panelId: "main", interpolation: "none", points,
    });
    const last = points.length - 1;
    points[last] = bar;
    expect(parse().points[last]).toEqual(bar);
    points[last] = { date, observedAt: date };
    expect(parse).toThrow(`point ${last} value`);
    points[last] = { ...scalar, constructor: true };
    expect(parse).toThrow(`point ${last}: unsupported field "constructor"`);
  });

  test("rejected prices survive local and JSON chart resolution without weakening plotted values", () => {
    const date = new Date("2025-01-02");
    const quote = valuationQuoteIssue(createTestQuote({ price: NaN, lastUpdated: date.getTime() }))!;
    const untimed = valuationQuoteIssue(createTestQuote({ price: 37, lastUpdated: NaN }))!;
    const history = valuationPriceAtOrBefore([{ date, close: Infinity }], date.toISOString())!.issue!;
    const integrity = valuationPriceAtOrBefore([
      { date, high: 10, low: 12, close: -Infinity, volume: NaN },
    ], date.toISOString())!.integrity!;
    const series: ResolvedSeries = {
      id: "prices", label: "Prices", color: "#fff", unit: "USD", unitGroup: "price", nativeFrequency: "daily",
      style: "line", dataShape: "scalar", transform: "raw", axis: "left", panelId: "main", interpolation: "none",
      valuationPriceIssues: [quote, history, untimed],
      points: [{ date, observedAt: date, value: 42, provenance: {
        valuationPriceIssues: [history], priceHistoryIntegrity: integrity,
      } }],
    };
    const parse = chartSeriesResolveOutputSchema.parse;
    const parsed = parse(series);
    expect(parsed.valuationPriceIssues).toMatchObject([
      { kind: "quote", reason: "invalid-price", quote: { price: null, symbol: "AAPL" } },
      { kind: "history", reason: "invalid-price", point: { close: null, date: date.toISOString() } },
      { kind: "quote", reason: "invalid-timestamp", quote: { price: 37, lastUpdated: null } },
    ]);
    expect(parsed.points[0]).toMatchObject({
      value: 42, provenance: {
        valuationPriceIssues: [parsed.valuationPriceIssues![1]],
        priceHistoryIntegrity: { reason: "inconsistent-ohlc", sourcePoints: [{ high: 10, low: 12, close: null, volume: null }] },
      },
    });
    expect(parse(JSON.parse(JSON.stringify(series)))).toEqual(parsed);
    expect(parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
    expect(() => parse({ ...series, valuationPriceIssues: [
      { ...history, point: { ...history.point, close: "bad" } },
    ] })).toThrow("expected a number or null");
    for (const invalid of [{ value: NaN }, { close: Infinity }, { volume: -Infinity }]) {
      expect(() => parse({ ...series, points: [{ ...series.points[0], ...invalid }] })).toThrow("expected a finite number");
    }
  });

  test("rejects unsafe chart-series requests and provider output before rendering", async () => {
    const registry = new CapabilityRegistry();
    registry.register("charts", chartSeriesProvider({
      id: "charts.unsafe",
      name: "Unsafe Charts",
      provider: {
        catalog: () => [{ seriesId: "ok", label: "x".repeat(161) }],
        resolve: ({ seriesId }) => ({
          id: seriesId,
          label: "Unsafe",
          color: "#ffffff",
          unit: "value",
          unitGroup: "value",
          nativeFrequency: "daily",
          dataShape: "scalar",
          style: "line",
          transform: "raw",
          axis: "left",
          panelId: "main",
          interpolation: "none",
          points: [{ date: new Date("invalid"), observedAt: new Date(), value: 1 }],
        }),
      },
    }));

    await expect(registry.invoke("charts.unsafe", "catalog", { query: "x".repeat(201), limit: 8 }, { renderer: true }))
      .rejects.toThrow("catalog query");
    await expect(registry.invoke("charts.unsafe", "catalog", { query: "x", limit: 8 }, { renderer: true }))
      .rejects.toThrow("catalog item 0 label");
    await expect(registry.invoke("charts.unsafe", "resolve", {
      seriesId: "bad?query",
      viewport: { range: "1M", resolution: "auto" },
    }, { renderer: true })).rejects.toThrow("series ID");
    await expect(registry.invoke("charts.unsafe", "resolve", {
      seriesId: "safe-id",
      parameters: {},
      viewport: { range: "1M", resolution: "auto" },
    }, { renderer: true })).rejects.toThrow('unsupported field "parameters"');
    await expect(registry.invoke("charts.unsafe", "resolve", {
      seriesId: "safe-id",
      viewport: { range: "1M", resolution: "auto" },
    }, { renderer: true })).rejects.toThrow("point 0 date");
  });

  test("disposes subscriptions that finish after their capability is removed", async () => {
    const registry = new CapabilityRegistry();
    let finishSubscribe!: (dispose: () => void) => void;
    let disposed = 0;
    const disposeCapability = registry.register("plugin-a", testCapability({
      operations: {
        ticks: {
          kind: "stream",
          subscribe: () => new Promise((resolve) => { finishSubscribe = resolve; }),
        },
      },
    }));

    const subscribing = registry.subscribe("plugin-service.test", "ticks", {}, () => {});
    disposeCapability();
    finishSubscribe(() => { disposed += 1; });

    await expect(subscribing).rejects.toThrow("not available");
    expect(disposed).toBe(1);
  });
});

test("a CAP series no source answers to is not covered and names the nearest series, never a plugin to enable", async () => {
  const { createChartSeriesResolver } = await import("./chart-series");
  const registry = new CapabilityRegistry();
  const resolve = createChartSeriesResolver({
    capabilityManifests: () => [],
    invokeCapability: (capabilityId, operationId, payload) => registry.invoke(capabilityId, operationId, payload),
  });
  const asked = resolve({ kind: "capability", capabilityId: "bond-yield", seriesId: "za-10y" }, {} as never, {} as never);
  await expect(asked).rejects.toThrow(
    'CAP:bond-yield:za-10y is not covered: no chart series is called "bond-yield:za-10y". The government yields a chart can name are listed by '
    + 'gloom catalog "10Y government bond" (CAP:bond-yield:de-10y, UST:10Y); the 2- and 10-year yields of every market GC covers are on gloom fn GC --tab world.',
  );
  const other = resolve({ kind: "capability", capabilityId: "widgets", seriesId: "count" }, {} as never, {} as never);
  await expect(other).rejects.toThrow("Series a chart can name: SYMBOL, SYMBOL:field, FUT:code, UST:maturity, FRED:series and GEO:series");
  await expect(other).rejects.not.toThrow(/Enable its plugin/);
});
