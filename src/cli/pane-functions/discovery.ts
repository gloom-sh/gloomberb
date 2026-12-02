import { ConnectionHealthRegistry } from "../../core/connection-health";
import type { TickerRepository } from "../../data/ticker-repository";
import type { AppConfig } from "../../types/config";
import type { BrokerAdapter } from "../../types/broker";
import type { DataProvider } from "../../types/data-provider";
import type {
  GloomPlugin,
  GloomPluginContext,
  PaneDef,
  PaneTemplateDef,
} from "../../types/plugin";
import { createPluginTeamState } from "../../plugins/team-state";
import { bindPluginContextNamespaces } from "../../plugins/registry/plugin-state";
import { setDiscoveredResearchTabs, type KnownResearchTab } from "../../plugins/registry/shared";
import type { MarketContext } from "../types";
import { createCommandPluginPersistence } from "../saved-copy-persistence";
import type { PaneFunctionCatalog } from "./catalog";

interface PaneDiscoveryOptions {
  getConfig: () => AppConfig;
  marketData?: DataProvider;
  tickerRepository?: TickerRepository;
  panes?: Map<string, PaneDef>;
  paneTemplates?: Map<string, PaneTemplateDef>;
  brokers?: Map<string, BrokerAdapter>;
}

/** Throws only if a plugin actually reaches for a dependency discovery has no answer for. */
function unavailable<T>(name: string): T {
  return new Proxy({}, {
    get() {
      throw new Error(`${name} is unavailable during pane discovery.`);
    },
  }) as T;
}

/**
 * Context that collects `setup()`-registered panes and templates without
 * booting the real plugin runtime or its polling engines. Keep this object
 * exhaustively typed so additions to GloomPluginContext fail at compile time
 * instead of crashing `gloom catalog` at runtime.
 */
function createPaneDiscoveryContext(options: PaneDiscoveryOptions): GloomPluginContext & {
  panes: Map<string, PaneDef>;
  paneTemplates: Map<string, PaneTemplateDef>;
  researchTabs: Map<string, KnownResearchTab>;
} {
  const panes = options.panes ?? new Map<string, PaneDef>();
  const paneTemplates = options.paneTemplates ?? new Map<string, PaneTemplateDef>();
  const brokers = options.brokers ?? new Map<string, BrokerAdapter>();
  const researchTabs = new Map<string, KnownResearchTab>();
  return {
    ...buildDiscoveryContext({
      panes,
      paneTemplates,
      brokers,
      researchTabs,
      getConfig: options.getConfig,
      marketData: options.marketData ?? unavailable<DataProvider>("Market data"),
      tickerRepository: options.tickerRepository ?? unavailable<TickerRepository>("The ticker repository"),
      connectionHealth: new ConnectionHealthRegistry(),
    }),
    panes,
    paneTemplates,
    researchTabs,
  };
}

function buildDiscoveryContext({
  panes,
  paneTemplates,
  brokers,
  researchTabs,
  getConfig,
  marketData,
  tickerRepository,
  connectionHealth,
}: {
  panes: Map<string, PaneDef>;
  paneTemplates: Map<string, PaneTemplateDef>;
  brokers: Map<string, BrokerAdapter>;
  researchTabs: Map<string, KnownResearchTab>;
  getConfig: () => AppConfig;
  marketData: DataProvider;
  tickerRepository: TickerRepository;
  connectionHealth: ConnectionHealthRegistry;
}): GloomPluginContext {
  const fakePersistence = createCommandPluginPersistence(null, "discovery");
  const discoveryContext: GloomPluginContext = {
    registerPane: (pane: PaneDef) => panes.set(pane.id, pane),
    registerPaneTemplate: (template: PaneTemplateDef) => {
      paneTemplates.set(template.id, template);
      return () => {
        if (paneTemplates.get(template.id) === template) paneTemplates.delete(template.id);
      };
    },
    registerCommand: () => {},
    registerCommandBarSearchProvider: () => () => {},
    registerColumn: () => {},
    registerBroker: (broker) => { brokers.set(broker.id, broker); },
    getBrokerAdapter: (brokerType) => brokers.get(brokerType) ?? null,
    registerCapability: () => {},
    // Kept by id and names only, so `--tab` is checked before a pane opens (knownResearchTabs).
    registerTickerResearchTab: (tab) => { researchTabs.set(tab.id, { id: tab.id, name: tab.name, otherNames: Object.values(tab.instrumentNames ?? {}) }); },
    registerShortcut: () => {},
    registerTickerAction: () => {},
    registerContextMenuProvider: () => {},
    registerSeries: () => () => {},
    registerSyncContributor: () => () => {},
    registerSyncTransport: () => () => {},
    watchNewsQuery: () => () => {},
    getData: () => null,
    getTicker: () => null,
    getConfig,
    getPaneDef: (paneId: string) => panes.get(paneId),
    marketData,
    connectionHealth,
    tickerRepository,
    persistence: fakePersistence,
    // A command's plugins start no pollers or streams.
    runtime: "command",
    log: {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    },
    resume: {
      getState: () => null,
      setState: () => {},
      deleteState: () => {},
      getPaneState: () => null,
      setPaneState: () => {},
      deletePaneState: () => {},
    },
    configState: {
      get: () => null,
      set: async () => {},
      delete: async () => {},
      keys: () => [],
    },
    paneSettings: {
      get: () => null,
      set: async () => {},
      delete: async () => {},
    },
    teamState: createPluginTeamState("discovery"),
    createBrokerInstance: async () => {
      throw new Error("Broker creation is unavailable during CLI pane discovery.");
    },
    updateBrokerInstance: async () => {},
    syncBrokerInstance: async () => {},
    removeBrokerInstance: async () => {},
    selectTicker: () => {},
    switchPanel: () => {},
    switchTab: () => {},
    openCommandBar: () => {},
    showPane: () => {},
    createPaneFromTemplate: () => {},
    hidePane: () => {},
    focusPane: () => {},
    pinTicker: () => {},
    navigateTicker: () => {},
    openPaneSettings: () => {},
    sharePane: () => {},
    on: () => () => {},
    emit: () => {},
    notify: () => {},
  };
  return discoveryContext;
}

export async function createPaneCatalog(context: MarketContext, plugins: GloomPlugin[]): Promise<PaneFunctionCatalog> {
  const setupPlugins: GloomPlugin[] = [];
  const brokers = new Map<string, BrokerAdapter>();
  const previousResolver = context.resolveBroker;
  const resolveBroker = (brokerType: string) => brokers.get(brokerType) ?? null;
  context.resolveBroker = resolveBroker;
  const { panes, paneTemplates, researchTabs, ...discoveryContext } = createPaneDiscoveryContext({
    getConfig: () => context.config,
    marketData: context.dataProvider,
    tickerRepository: context.store,
    brokers,
  });

  // Each plugin's caches save what a command fetches where the app keeps them, so a failed refresh answers from them.
  const resources = context.persistence?.resources;
  const persistences: Array<ReturnType<typeof createCommandPluginPersistence>> = [];
  const commandPersistence = (stateId: string) => {
    const persistence = createCommandPluginPersistence(resources, `plugin:${stateId}`);
    persistences.push(persistence);
    return persistence;
  };

  const destroy = () => {
    let failure: unknown;
    for (const plugin of setupPlugins.splice(0).reverse()) {
      try { plugin.dispose?.(); } catch (error) { failure ??= error; }
    }
    // A plugin that keeps its persistence past dispose must not reach a store the command closes.
    for (const persistence of persistences.splice(0)) persistence.release();
    brokers.clear();
    setDiscoveredResearchTabs([]);
    if (context.resolveBroker === resolveBroker) context.resolveBroker = previousResolver;
    if (failure) throw failure;
  };

  const namespaced = (stateId: string) => ({
    persistence: commandPersistence(stateId),
    resume: discoveryContext.resume,
    configState: discoveryContext.configState,
    teamState: discoveryContext.teamState,
  });
  try {
    for (const plugin of plugins) {
      for (const pane of plugin.panes ?? []) panes.set(pane.id, pane);
      for (const template of plugin.paneTemplates ?? []) paneTemplates.set(template.id, template);
      if (plugin.setup) {
        setupPlugins.push(plugin);
        const stateId = plugin.stateId ?? plugin.id;
        await plugin.setup(bindPluginContextNamespaces({ ...discoveryContext, ...namespaced(stateId) }, namespaced));
      }
    }
  } catch (error) {
    try { destroy(); } catch { /* Intentional ignore: Preserve the setup error after attempting every disposer. */ }
    throw error;
  }
  setDiscoveredResearchTabs([...researchTabs.values()]);
  return { panes, paneTemplates, destroy };
}
