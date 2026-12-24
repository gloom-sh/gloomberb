import {
  createContext,
  createElement,
  useContext,
  useMemo,
  type ReactNode,
} from "react";
import type { BrokerAdapter } from "../../types/broker";
import type { ConnectionHealthRegistry } from "../../core/connection-health";
import type { CapabilityInvoker, PluginCapability } from "../../capabilities";
import type { DataProvider } from "../../types/data-provider";
import type { PluginRuntimeHostActions } from "../registry/host-actions";
import type { PaneInstanceConfig } from "../../types/config";

export interface PluginRuntimeAccess extends CapabilityInvoker, PluginRuntimeHostActions {
  getMarketData(): DataProvider | null;
  getConnectionHealth(): ConnectionHealthRegistry;
  getCapability(capabilityId: string): PluginCapability | null;
  getBrokerAdapter(brokerType: string): BrokerAdapter | null;
  /** Every broker adapter installed now, read when called: plugins come and go. */
  listBrokerAdapters(): BrokerAdapter[];
  /**
   * The logo of the plugin that registered a broker adapter, as an image URL
   * for the desktop and the web; null when it has none.
   */
  getBrokerLogo?(brokerType: string): string | null;
  /** The plugin that registered a broker adapter, whose switch in Plugins the adapter does not follow. */
  getBrokerPluginId?(brokerType: string): string | undefined;
  subscribeResumeState(pluginId: string, key: string, listener: () => void): () => void;
  getResumeState<T = unknown>(pluginId: string, key: string, schemaVersion?: number): T | null;
  setResumeState(pluginId: string, key: string, value: unknown, schemaVersion?: number): void;
  deleteResumeState(pluginId: string, key: string): void;
  /** @internal The built-in news lists' renderer-local warm copies, not layout state. */
  newsPaneSnapshots?: {
    read<T>(pane: PaneInstanceConfig, owner: string, key: string, scope: string | null): T[] | null;
    write(pane: PaneInstanceConfig, owner: string, key: string, scope: string, articles: unknown[]): void;
    clear?(pane: PaneInstanceConfig, owner: string, key: string, scope: string | null): void;
  };
  getConfigState<T = unknown>(pluginId: string, key: string): T | null;
  setConfigState(pluginId: string, key: string, value: unknown): Promise<void>;
  setConfigStates(pluginId: string, values: Record<string, unknown>): Promise<void>;
  deleteConfigState(pluginId: string, key: string): Promise<void>;
  getConfigStateKeys(pluginId: string): string[];
}

interface PluginRenderContextValue {
  pluginId: string;
  runtime: PluginRuntimeAccess;
}

const PluginRenderContext = createContext<PluginRenderContextValue | null>(null);

export function PluginRenderProvider({
  pluginId,
  runtime,
  children,
}: {
  pluginId: string;
  runtime: PluginRuntimeAccess;
  children: ReactNode;
}) {
  return (
    <PluginRenderContext value={{ pluginId, runtime }}>
      {children}
    </PluginRenderContext>
  );
}

/** Renders a plugin's pane, tab or slot inside its render context. */
export function withPluginRender<P>(
  pluginId: string,
  runtime: PluginRuntimeAccess,
  component: (props: P) => ReactNode,
): (props: P) => ReactNode {
  return (props) => (
    <PluginRenderProvider pluginId={pluginId} runtime={runtime}>
      {createElement(component as (props: any) => ReactNode, props)}
    </PluginRenderProvider>
  );
}

function PluginStateNamespace({ stateId, children }: { stateId: string; children: ReactNode }) {
  const outer = useContext(PluginRenderContext);
  const runtime = outer?.runtime;
  const value = useMemo(() => (runtime ? { pluginId: stateId, runtime } : null), [runtime, stateId]);
  if (!value) return children;
  return <PluginRenderContext value={value}>{children}</PluginRenderContext>;
}

/** Renders a component under another state namespace of the plugin render context it is already in. */
export function withPluginStateNamespace<P>(
  stateId: string,
  component: (props: P) => ReactNode,
): (props: P) => ReactNode {
  const scoped = (props: P) => (
    <PluginStateNamespace stateId={stateId}>
      {createElement(component as (props: any) => ReactNode, props)}
    </PluginStateNamespace>
  );
  // Names the namespace in React's tools, and to tests that check a moved
  // module still reads the state it had.
  scoped.displayName = `PluginStateNamespace(${stateId})`;
  return scoped;
}

export function usePluginRenderContext(): PluginRenderContextValue {
  const context = useContext(PluginRenderContext);
  if (!context) {
    throw new Error("Plugin runtime hooks must be used inside a plugin render context");
  }
  return context;
}
