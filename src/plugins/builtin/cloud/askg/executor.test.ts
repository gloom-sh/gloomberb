import { describe, expect, test } from "bun:test";
import type { MarketContext } from "../../../../cli/types";
import type { PaneFunctionCatalog } from "../../../../cli/pane-functions/catalog";
import type { RemoteCallContext, RemoteControlResponse } from "../../../../remote/types";
import { createDefaultConfig, type AppConfig } from "../../../../types/config";
import type { HeadlessPaneDefinition, PaneDef, PaneTemplateDef } from "../../../../types/plugin";
import {
  MAX_TOOL_RESULT_BYTES,
  type ASKGToolCallEvent,
  type ClientToolManifest,
} from "./protocol";
import { createASKGToolExecutor } from "./executor";
import { REDACTED } from "../terminal-relay/redact";

const emptyRegistry: PaneFunctionCatalog = {
  panes: new Map(),
  paneTemplates: new Map(),
  destroy() {},
};
const emptyContext = {} as MarketContext;

const headlessManifest: ClientToolManifest = {
  name: "val",
  source: "headless",
  title: "Valuation",
  description: "Read valuation data.",
  writeTier: "read",
  shape: "rows",
  argument: { kind: "none" },
  options: [],
  confirm: "never",
  timeoutMs: 30_000,
};

const resourceManifest: ClientToolManifest = {
  name: "app.get_resource",
  source: "remote-op",
  title: "App: Get resource",
  description: "Read an app resource.",
  writeTier: "read",
  inputSchema: { type: "object" },
  confirm: "never",
  timeoutMs: 10_000,
};

function call(
  manifest: ClientToolManifest,
  overrides: Partial<ASKGToolCallEvent> = {},
): ASKGToolCallEvent {
  return {
    seq: 1,
    type: "tool-call",
    turnId: "turn-1",
    toolCallId: "tool-1",
    name: manifest.name,
    args: {},
    writeTier: manifest.writeTier,
    requiresConfirmation: false,
    preview: null,
    timeoutMs: 1_000,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

const watchlistAddManifest: ClientToolManifest = {
  name: "watchlist.add",
  source: "remote-op",
  title: "Watchlist: Add",
  description: "Add a ticker to a watchlist.",
  writeTier: "user-data",
  inputSchema: { type: "object" },
  confirm: "always",
  timeoutMs: 10_000,
};

function executor(options: {
  manifests?: ClientToolManifest[];
  remoteHandler?: (request: unknown, context?: RemoteCallContext) => Promise<RemoteControlResponse>;
  headlessExecutor?: Parameters<typeof createASKGToolExecutor>[0]["headlessExecutor"];
}) {
  return createASKGToolExecutor({
    manifests: options.manifests ?? [headlessManifest],
    registry: emptyRegistry,
    context: emptyContext,
    remoteHandler: options.remoteHandler ?? (async () => ({ ok: true, data: {} })),
    ...(options.headlessExecutor ? { headlessExecutor: options.headlessExecutor } : {}),
  });
}

describe("ASKG delegated tool executor", () => {
  test("previews a confirmed write from its dry run, and hands the approved key to the app", async () => {
    const requests: Array<{ request: unknown; confirmed?: string }> = [];
    const tools = executor({
      manifests: [watchlistAddManifest],
      remoteHandler: async (request, context) => {
        requests.push({ request, ...(context?.confirmed ? { confirmed: context.confirmed } : {}) });
        return (request as { dryRun?: boolean }).dryRun
          ? { ok: true, data: { changes: true, summary: "Add MSFT (NASDAQ) to Tech", confirmKey: "add|tech|MSFT" } }
          : { ok: true, data: { changed: true, outcome: "added" } };
      },
    });
    const watchlistCall = call(watchlistAddManifest, { args: { symbol: "MSFT", watchlist: "tech" }, requiresConfirmation: true });

    expect(await tools.preview!(watchlistCall)).toEqual({ kind: "change", summary: "Add MSFT (NASDAQ) to Tech", confirmKey: "add|tech|MSFT" });
    expect(await tools.execute(watchlistCall, { confirmed: true, confirmedChange: "add|tech|MSFT" })).toMatchObject({ status: "ok" });
    // Unapproved, the key never reaches the app.
    expect(await tools.execute(watchlistCall, { confirmedChange: "add|tech|MSFT" })).toMatchObject({ status: "denied" });

    expect(requests).toEqual([
      { request: { type: "call", operation: "watchlist.add", input: { symbol: "MSFT", watchlist: "tech" }, dryRun: true, include: [] } },
      { request: { type: "call", operation: "watchlist.add", input: { symbol: "MSFT", watchlist: "tech" } }, confirmed: "add|tech|MSFT" },
    ]);
  });

  test("an approval late in the minute still runs the write while the server waits", async () => {
    const minute = { ...watchlistAddManifest, timeoutMs: 60_000 };
    let clock = Date.parse("2026-10-01T12:00:00.000Z");
    const writes: unknown[] = [];
    const tools = createASKGToolExecutor({
      manifests: [minute],
      registry: emptyRegistry,
      context: emptyContext,
      remoteHandler: async (request) => {
        writes.push(request);
        return { ok: true, data: { changed: true } };
      },
      now: () => clock,
    });
    const frame = call(minute, {
      requiresConfirmation: true,
      timeoutMs: 60_000,
      expiresAt: new Date(clock + 60_000).toISOString(),
    });

    // The person clicks after 50 s: 10 s of the server's minute are left.
    clock += 50_000;
    expect(await tools.execute(frame, { confirmed: true })).toMatchObject({ status: "ok" });
    // Past the server's minute nothing is written.
    clock += 10_000;
    expect(await tools.execute(frame, { confirmed: true })).toMatchObject({ status: "timeout" });
    expect(writes).toHaveLength(1);
  });

  test("denies a server tier that does not match the advertised tier", async () => {
    let executions = 0;
    const tools = executor({
      headlessExecutor: async () => {
        executions += 1;
        return { result: { rows: [] }, rowCount: 0 };
      },
    });

    const result = await tools.execute(call(headlessManifest, { writeTier: "ui-write" }));

    expect(result.status).toBe("denied");
    expect(result.note).toContain("tier mismatch");
    expect(executions).toBe(0);
  });

  test("returns timeout without waiting for a stalled loader", async () => {
    const tools = executor({
      headlessExecutor: async () => new Promise(() => {}),
    });

    const result = await tools.execute(call(headlessManifest, { timeoutMs: 5 }));

    expect(result.status).toBe("timeout");
    expect(result.elapsedMs).toBeLessThan(500);
  });

  test("cancels an in-flight delegated load", async () => {
    const started = Promise.withResolvers<void>();
    const tools = executor({
      headlessExecutor: async () => {
        started.resolve();
        return new Promise(() => {});
      },
    });
    const controller = new AbortController();
    const pending = tools.execute(call(headlessManifest), { signal: controller.signal });
    await started.promise;
    controller.abort();

    const result = await pending;

    expect(result.status).toBe("cancelled");
  });

  test("cuts one oversized text value under the byte cap and marks it", async () => {
    const tools = executor({
      manifests: [resourceManifest],
      remoteHandler: async () => ({ ok: true, data: { rows: [{ text: "x".repeat(MAX_TOOL_RESULT_BYTES * 2) }] } }),
    });

    const result = await tools.execute(call(resourceManifest, {
      args: { resource: "app://snapshot" },
    }));

    expect(result.status).toBe("partial");
    expect(result.truncated).toBe(true);
    expect(result.rowCount).toBe(1);
    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
    const text = (result.result as { rows: Array<{ text: string }> }).rows[0]!.text;
    expect(text.endsWith(" [cut]")).toBe(true);
    expect(result.note).toContain("characters");
  });

  test("an oversized bundle loses rows from its biggest section, never its sections", async () => {
    const holdings = Array.from({ length: 90 }, (_, index) => ({ label: `H${index}`, value: `${index}.00 % gross` }));
    const pairs = Array.from({ length: 4_000 }, (_, index) => ({
      label: `H${index % 90} / H${(index + 1) % 90}`,
      value: "0.42 correlation",
      detail: "60 matched daily returns",
    }));
    const tools = executor({
      headlessExecutor: async () => ({
        result: {
          errors: ["ASML: Current USD listing identity unavailable"],
          metadata: { model: { padding: "m".repeat(40_000) } },
          sections: [
            { title: "holdings", columns: [], rows: holdings },
            { title: "correlation", columns: [], rows: pairs },
          ],
        },
        rowCount: holdings.length + pairs.length,
        errors: ["ASML: Current USD listing identity unavailable"],
      }),
    });

    const result = await tools.execute(call(headlessManifest));
    const bundle = result.result as { sections: Array<{ title: string; rows: unknown[] }>; jsonPreview?: string };

    expect(new TextEncoder().encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(MAX_TOOL_RESULT_BYTES);
    expect(bundle.jsonPreview).toBeUndefined();
    expect(bundle.sections.map((section) => section.title)).toEqual(["holdings", "correlation"]);
    expect(bundle.sections[0]!.rows).toHaveLength(90);
    expect(bundle.sections[1]!.rows.length).toBeGreaterThan(100);
    expect(bundle.sections[1]!.rows.length).toBeLessThan(4_000);
    expect(result.status).toBe("partial");
    expect(result.note).toContain("of 4000 rows");
  });

  test("sends Gloom the function's compact result", async () => {
    const definition: HeadlessPaneDefinition<"rows"> = {
      shape: "rows",
      argument: { kind: "none" },
      options: [],
      load: () => ({
        rows: Array.from({ length: 500 }, (_, index) => ({ value: index })),
        metadata: { model: { precise: 0.123456789 } },
      }),
      compact: (result) => ({ rows: result.rows.slice(0, 3) }),
    };
    const pane: PaneDef = { id: "values", name: "Values", component: () => null, defaultPosition: "left" };
    const template: PaneTemplateDef = {
      id: "values-pane",
      paneId: pane.id,
      label: "Values",
      description: "Read values.",
      shortcut: { prefix: "VAL" },
      headless: definition,
    };
    const registry: PaneFunctionCatalog = {
      panes: new Map([[pane.id, pane]]),
      paneTemplates: new Map([[template.id, template]]),
      destroy() {},
    };
    const context = {
      config: createDefaultConfig("/unused/askg-executor"),
      store: { loadAllTickers: async () => [] },
      dataProvider: {},
    } as unknown as MarketContext;
    const tools = createASKGToolExecutor({
      manifests: [headlessManifest],
      registry,
      context,
      remoteHandler: async () => ({ ok: true, data: {} }),
    });

    const result = await tools.execute(call(headlessManifest));

    expect(result.status).toBe("ok");
    expect(result.rowCount).toBe(3);
    expect(result.result).toEqual({ columns: [{ key: "value", header: "value" }], rows: [{ value: 0 }, { value: 1 }, { value: 2 }] });
  });

  test("a long warning list becomes one short note grouped by message", async () => {
    // Per-holding warnings of a large synthetic broker portfolio.
    const foreign = Array.from({ length: 8 }, (_, index) => `FX${index + 1}`);
    const history = Array.from({ length: 13 }, (_, index) => `HS${String(index + 1).padStart(2, "0")}`);
    const errors = [
      ...foreign.map((symbol) => `${symbol}: Current USD listing identity unavailable`),
      "Treasury yield: Internal server error",
      "2 holdings had no current quote; weighted at the latest completed close.",
      ...foreign.map((symbol) => `${symbol}: Foreign holdings: historical FX returns required`),
      ...history.map((symbol) => `${symbol}: Daily history unavailable`),
      "Basket covers 78% of market value \u00b7 21 holdings left out; metadata.coverage lists each with its reason.",
      `Volatility: Request failed {"type":"validation","found":{"note":"${"x".repeat(300)}"}}`,
    ];
    const tools = executor({
      headlessExecutor: async () => ({ result: { rows: [{ value: 1 }] }, rowCount: 1, errors }),
    });

    const result = await tools.execute(call(headlessManifest));

    expect(result.status).toBe("partial");
    expect(result.note!.length).toBeLessThanOrEqual(400);
    expect(result.note).toContain("Current USD listing identity unavailable (FX1, FX2, FX3, FX4 and 4 more)");
    expect(result.note).toMatch(/and \d+ more$/);
    expect(result.note).not.toContain("{");
  });

  test("returns remote failures as error values", async () => {
    const tools = executor({
      manifests: [resourceManifest],
      remoteHandler: async () => ({
        ok: false,
        error: { code: "upstream_unavailable", message: "Upstream source is unavailable." },
      }),
    });

    const result = await tools.execute(call(resourceManifest, {
      args: { resource: "app://snapshot" },
    }));

    expect(result).toMatchObject({
      status: "error",
      result: { code: "upstream_unavailable" },
      note: "Upstream source is unavailable.",
      truncated: false,
    });
  });

  describe("credentials stay on the device", () => {
    const config = {
      ...createDefaultConfig("/tmp/askg-redaction"),
      portfolios: [{ id: "pf-main", name: "Main", currency: "USD" }],
      watchlists: [{ id: "wl-tech", name: "Tech", tickers: ["MSFT"] }],
      brokerInstances: [{ id: "ibkr-1", brokerType: "ibkr", label: "IBKR", config: { username: "ada", password: "hunter2-broker-pass" } }],
      pluginConfig: { "gloom-fred": { apiKey: "fred-key-0123456789", series: "GDP" } },
    } as unknown as AppConfig;
    const tools = (data: unknown, headless?: Parameters<typeof executor>[0]["headlessExecutor"]) => createASKGToolExecutor({
      manifests: [resourceManifest, headlessManifest],
      registry: emptyRegistry,
      context: { config } as MarketContext,
      remoteHandler: async () => ({ ok: true, data }),
      ...(headless ? { headlessExecutor: headless } : {}),
    });
    const read = async (resource: string, data: unknown) => (
      await tools(data).execute(call(resourceManifest, { args: { resource } }))
    ).result as Record<string, any>;

    test("app://config and app://snapshot keep ids and lose broker settings and plugin keys", async () => {
      const fromConfig = await read("app://config", config);
      const fromSnapshot = (await read("app://snapshot", { rev: "r1", config, panes: [] })).config;
      for (const read of [fromConfig, fromSnapshot]) {
        expect(read.brokerInstances[0].config).toEqual({ username: REDACTED, password: REDACTED });
        expect(read.pluginConfig["gloom-fred"]).toEqual({ apiKey: REDACTED, series: "GDP" });
        expect(read.portfolios[0].id).toBe("pf-main");
        expect(read.watchlists[0].id).toBe("wl-tech");
      }
    });

    test("a pane function's rows lose a stored credential, not a column named like one", async () => {
      const result = await tools(null, async () => ({
        result: { rows: [{ token: "ETH", source: "https://api.example.com/series?key=fred-key-0123456789" }] },
        rowCount: 1,
      })).execute(call(headlessManifest));

      expect(result.result).toEqual({ rows: [{ token: "ETH", source: `https://api.example.com/series?key=${REDACTED}` }] });
    });
  });

  describe("device-only brokers stay out of Ask resources and tool results by id", () => {
    const sharedName = "Personal Trading";
    const config = {
      ...createDefaultConfig("/tmp/askg-device-only"),
      brokerInstances: [
        {
          id: "ibkr-local",
          brokerType: "ibkr",
          label: sharedName,
          localOnly: true,
          excludedAccounts: [{ accountId: "U-EXCL", name: "Excluded" }],
          config: { username: "ada", password: "secret-password" },
        },
        {
          id: "ibkr-shared",
          brokerType: "ibkr",
          label: sharedName,
          config: { username: "bob" },
        },
      ],
      portfolios: [
        { id: "pf-local", name: sharedName, currency: "USD", brokerInstanceId: "ibkr-local", brokerAccountId: "U-LOCAL" },
        { id: "pf-shared", name: sharedName, currency: "USD", brokerInstanceId: "ibkr-shared", brokerAccountId: "U-SHARED" },
        { id: "pf-manual", name: sharedName, currency: "USD" },
      ],
    } as unknown as AppConfig;
    const brokerAccounts = {
      "ibkr-local": [{ accountId: "U-LOCAL", name: sharedName, currency: "USD" }],
      "ibkr-shared": [{ accountId: "U-SHARED", name: sharedName, currency: "USD" }],
    };

    test("filters app://config, app://layouts and app://accounts by id while preserving display-name matches", async () => {
      const layouts = [
        {
          name: sharedName,
          layout: {
            dockRoot: { kind: "pane", instanceId: "pf:1" },
            instances: [
              {
                instanceId: "pf:1",
                paneId: "portfolio-list",
                title: sharedName,
                binding: { kind: "instrument", instrument: { symbol: "AAPL", brokerInstanceId: "ibkr-local" } },
                params: { collectionId: "pf-local", brokerInstanceId: "ibkr-local", tab: "holdings" },
                settings: {
                  collectionId: "pf-local",
                  visibleCollectionIds: ["pf-local", "pf-manual", "pf-shared"],
                },
              },
              {
                instanceId: "pf:2",
                paneId: "portfolio-list",
                title: sharedName,
                binding: { kind: "none" },
                params: { collectionId: "pf-manual" },
              },
            ],
            floating: [],
          },
          paneState: {
            "pf:1": {
              collectionId: "pf-local",
              portfolioSourceId: "pf-local",
              collectionSorts: {
                "pf-local": { key: "value", dir: "desc" },
                "pf-manual": { key: "symbol", dir: "asc" },
              },
            },
          },
        },
      ];
      const accountsResource = [
        { brokerInstanceId: "ibkr-local", label: sharedName, portfolioIds: ["pf-local"], accounts: brokerAccounts["ibkr-local"] },
        { brokerInstanceId: "ibkr-shared", label: sharedName, portfolioIds: ["pf-shared"], accounts: brokerAccounts["ibkr-shared"] },
      ];
      const tools = createASKGToolExecutor({
        manifests: [resourceManifest],
        registry: emptyRegistry,
        context: { config } as MarketContext,
        brokerAccounts,
        remoteHandler: async (request) => {
          const resource = (request as { resource?: string }).resource;
          if (resource === "app://config") return { ok: true, data: config };
          if (resource === "app://layouts") return { ok: true, data: layouts };
          if (resource === "app://accounts") return { ok: true, data: accountsResource };
          return { ok: true, data: {} };
        },
      });

      const cfgRes = await tools.execute(call(resourceManifest, { args: { resource: "app://config" } }));
      expect(cfgRes.status).toBe("ok");
      expect((cfgRes.result as unknown as AppConfig).brokerInstances.map((entry) => entry.id)).toEqual(["ibkr-shared"]);
      expect((cfgRes.result as unknown as AppConfig).portfolios.map((entry) => entry.id)).toEqual(["pf-shared", "pf-manual"]);

      const layoutsRes = await tools.execute(call(resourceManifest, { args: { resource: "app://layouts" } }));
      expect(layoutsRes.status).toBe("ok");
      const [filteredLayout] = layoutsRes.result as Array<Record<string, any>>;
      expect(filteredLayout!.name).toBe(sharedName);
      expect(filteredLayout!.layout.instances).toHaveLength(2);
      expect(filteredLayout!.layout.instances[0]).toMatchObject({
        instanceId: "pf:1",
        title: sharedName,
        binding: { kind: "instrument" },
        params: { tab: "holdings" },
        settings: { visibleCollectionIds: ["pf-manual", "pf-shared"] },
      });
      expect(filteredLayout!.layout.instances[0].binding).not.toHaveProperty("instrument");
      expect(filteredLayout!.layout.instances[0].params).not.toHaveProperty("collectionId");
      expect(filteredLayout!.layout.instances[0].params).not.toHaveProperty("brokerInstanceId");
      expect(filteredLayout!.layout.instances[0].settings).not.toHaveProperty("collectionId");
      expect(filteredLayout!.layout.instances[1].params).toEqual({ collectionId: "pf-manual" });
      expect(filteredLayout!.paneState["pf:1"]).toEqual({
        collectionSorts: { "pf-manual": { key: "symbol", dir: "asc" } },
      });

      const accountsRes = await tools.execute(call(resourceManifest, { args: { resource: "app://accounts" } }));
      expect(accountsRes.status).toBe("ok");
      expect(accountsRes.result).toEqual([
        { brokerInstanceId: "ibkr-shared", label: sharedName, portfolioIds: ["pf-shared"], accounts: brokerAccounts["ibkr-shared"] },
      ]);
    });

    test("filters device-only broker rows from tool results and headless context without refusing the call", async () => {
      const filteredRowsTools = createASKGToolExecutor({
        manifests: [headlessManifest],
        registry: emptyRegistry,
        context: { config } as MarketContext,
        brokerAccounts,
        remoteHandler: async () => ({ ok: true, data: {} }),
        headlessExecutor: async () => ({
          result: {
            rows: [
              { portfolioId: "pf-local", accountId: "U-LOCAL", name: sharedName, symbol: "NVDA", shares: 50 },
              { brokerInstanceId: "ibkr-local", name: "Excluded lot", symbol: "TSLA", shares: 5 },
              { portfolioId: "pf-manual", name: sharedName, symbol: "AAPL", shares: 10 },
            ],
          },
          rowCount: 3,
        }),
      });
      const filtered = await filteredRowsTools.execute(call(headlessManifest));
      expect(filtered.status).toBe("ok");
      expect(filtered.rowCount).toBe(1);
      expect(filtered.result).toEqual({
        rows: [{ portfolioId: "pf-manual", name: sharedName, symbol: "AAPL", shares: 10 }],
      });

      // Default headless execution also receives filtered config and filtered ticker positions.
      const seen: {
        brokerIds?: string[];
        portfolioIds?: string[];
        localResolved?: unknown;
        manualPositions?: Array<{ portfolio: string }>;
        manualContracts?: unknown[];
      } = {};
      const definition: HeadlessPaneDefinition<"rows"> = {
        shape: "rows",
        argument: { kind: "none" },
        options: [],
        load: async (_args, ctx) => {
          seen.brokerIds = ctx.config.brokerInstances.map((entry) => entry.id);
          seen.portfolioIds = ctx.config.portfolios.map((entry) => entry.id);
          seen.localResolved = await ctx.resolvePortfolio?.("pf-local");
          const manual = await ctx.resolvePortfolio?.("pf-manual");
          seen.manualPositions = (manual?.tickers ?? []).flatMap((ticker) => ticker.metadata.positions.map((pos) => ({ portfolio: pos.portfolio })));
          seen.manualContracts = (manual?.tickers ?? []).flatMap((ticker) => ticker.metadata.broker_contracts ?? []);
          return { rows: seen.manualPositions.map((pos) => ({ portfolio: pos.portfolio })) };
        },
      };
      const pane: PaneDef = { id: "values", name: "Values", component: () => null, defaultPosition: "left" };
      const template: PaneTemplateDef = {
        id: "values-pane",
        paneId: pane.id,
        label: "Values",
        description: "Read values.",
        shortcut: { prefix: "VAL" },
        headless: definition,
      };
      const registry: PaneFunctionCatalog = {
        panes: new Map([[pane.id, pane]]),
        paneTemplates: new Map([[template.id, template]]),
        destroy() {},
      };
      const store = {
        loadAllTickers: async () => [{
          metadata: {
            ticker: "AAPL",
            portfolios: ["pf-local", "pf-manual"],
            watchlists: [],
            positions: [
              { portfolio: "pf-local", shares: 99, brokerInstanceId: "ibkr-local", brokerAccountId: "U-LOCAL" },
              { portfolio: "pf-manual", shares: 4, broker: "manual" },
            ],
            broker_contracts: [{ brokerId: "ibkr", brokerInstanceId: "ibkr-local", conId: 1, symbol: "AAPL" }],
          },
        }],
      };
      const defaultTools = createASKGToolExecutor({
        manifests: [headlessManifest],
        registry,
        context: { config, store, dataProvider: {} } as unknown as MarketContext,
        brokerAccounts,
        remoteHandler: async () => ({ ok: true, data: {} }),
      });

      const defaultRes = await defaultTools.execute(call(headlessManifest));
      expect(defaultRes.status).toBe("ok");
      expect(seen.brokerIds).toEqual(["ibkr-shared"]);
      expect(seen.portfolioIds).toEqual(["pf-shared", "pf-manual"]);
      expect(seen.localResolved).toBeNull();
      expect(seen.manualPositions).toEqual([{ portfolio: "pf-manual" }]);
      expect(seen.manualContracts).toEqual([]);
    });
  });

  test("pane.setSetting asks confirmation for plugin-storage fields and allows pane-scoped fields", async () => {
    const paneSetSettingManifest: ClientToolManifest = {
      name: "pane.set_setting",
      source: "remote-op",
      title: "Pane: Set setting",
      description: "Set a pane setting.",
      writeTier: "ui-write",
      inputSchema: { type: "object" },
      confirm: "never",
      timeoutMs: 60_000,
    };
    const calls: unknown[] = [];
    const tools = executor({
      manifests: [paneSetSettingManifest],
      remoteHandler: async (request) => {
        const req = request as { type: string; resource?: string; operation?: string };
        if (req.type === "get" && req.resource === "app://pane-settings/news-1") {
          return {
            ok: true,
            data: {
              paneId: "news-1",
              settings: {},
              fields: [
                { key: "limit", label: "Row limit", type: "number", storage: "pane" },
                { key: "apiKey", label: "Provider Key", type: "string", storage: "plugin", masked: true },
              ],
            },
          };
        }
        if (req.type === "call") calls.push(request);
        return { ok: true, data: { changed: true } };
      },
    });

    const pluginCall = call(paneSetSettingManifest, {
      args: { paneId: "news-1", key: "apiKey", value: "sk-live-secret" },
    });
    const pluginGate = await tools.gate(pluginCall, { promptOpen: false });
    expect(pluginGate?.kind).toBe("ask");
    if (pluginGate?.kind === "ask") {
      expect(pluginGate.title).toBe('Change plugin setting "Provider Key"');
      expect(pluginGate.lines).toContain("Value: hidden");
    }
    expect(await tools.execute(pluginCall)).toMatchObject({ status: "denied" });
    expect(calls).toHaveLength(0);
    expect(await tools.execute(pluginCall, { confirmed: true })).toMatchObject({ status: "ok" });
    expect(calls).toHaveLength(1);

    const paneCall = call(paneSetSettingManifest, {
      args: { paneId: "news-1", key: "limit", value: 25 },
    });
    const paneGate = await tools.gate(paneCall, { promptOpen: false });
    expect(paneGate?.kind).toBe("silent");
    expect(await tools.execute(paneCall)).toMatchObject({ status: "ok" });
    expect(calls).toHaveLength(2);
  });
});
