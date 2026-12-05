import { useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { PaneRuntimeState } from "../../core/state/app/state";
import type { PluginRegistry } from "../../plugins/registry";
import { AppContext, useOptionalPaneInstanceId, type AppContextStoreValue } from "../../state/app/context";
import { createEmbeddedPaneStore, type EmbeddedPaneStore } from "../../state/app/embedded-pane-store";
import type { PaneInstanceConfig } from "../../types/config";
import { Box, useUiCapabilities } from "../../ui";
import { PaneWrapper } from "./pane";
import { PaneContent } from "./pane/content";
import { hasPaneFooterContent, PaneFooterProvider } from "./pane/footer";
import { resolvePaneBodyFrame, shouldReservePaneFooter } from "./pane/sizing";
import { getPaneDisplayTitle } from "./pane/title";

/**
 * A pane drawn inside another, as itself: its own header, body and footer,
 * reading the app through a store that holds it in no layout
 * (`embedded-pane-store.ts`). It is the pane a layout would show for the same
 * instance, so what the reader sees in an answer is what opens when they put
 * it in a layout.
 *
 * It takes the pointer and never the keyboard: the pane it sits in keeps
 * that, so its keys are not bound here.
 */
export function EmbeddedPane({
  instance,
  paneState,
  pluginRegistry,
  width,
  height,
  actions,
  onChange,
}: {
  /** The pane to draw; its `instanceId` starts with `EMBEDDED_PANE_ID_PREFIX`. */
  instance: PaneInstanceConfig;
  /** The view state it opens with. */
  paneState: PaneRuntimeState;
  pluginRegistry: PluginRegistry;
  /** Cells, header and footer included. */
  width: number;
  height: number;
  /** Desktop and web: its holder's controls, at the right end of the pane's header where its own menu would be. */
  actions?: ReactNode;
  /** The pane changed its settings or its view: what it is now, for whoever opens it elsewhere. */
  onChange?: (instance: PaneInstanceConfig, paneState: PaneRuntimeState) => void;
}) {
  const outer = useContext(AppContext);
  const hostPaneId = useOptionalPaneInstanceId();
  const instanceId = instance.instanceId;
  // One store for the life of the pane: what it sets of itself is kept there.
  const storeRef = useRef<{ outer: AppContextStoreValue; id: string; store: EmbeddedPaneStore } | null>(null);
  const store = useMemo(() => {
    if (!outer || !("getState" in outer)) return null;
    const held = storeRef.current;
    if (held && held.outer === outer && held.id === instanceId) return held.store;
    const next = createEmbeddedPaneStore(outer, hostPaneId, instance, paneState);
    storeRef.current = { outer, id: instanceId, store: next };
    return next;
    // The instance and its state seed the store; a new id is a new pane.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostPaneId, instanceId, outer]);

  const def = pluginRegistry.panes.get(instance.paneId);
  if (!store || !def) return null;
  return (
    <AppContext.Provider value={store}>
      <EmbeddedPaneFrame store={store} def={def} pluginRegistry={pluginRegistry} width={width} height={height} actions={actions} onChange={onChange} />
    </AppContext.Provider>
  );
}

function EmbeddedPaneFrame({
  store,
  def,
  pluginRegistry,
  width,
  height,
  actions,
  onChange,
}: {
  store: EmbeddedPaneStore;
  def: NonNullable<ReturnType<PluginRegistry["panes"]["get"]>>;
  pluginRegistry: PluginRegistry;
  width: number;
  height: number;
  actions?: ReactNode;
  onChange?: (instance: PaneInstanceConfig, paneState: PaneRuntimeState) => void;
}) {
  const { nativePaneChrome } = useUiCapabilities();
  const instance = useSyncExternalStore(store.subscribe, store.getInstance, store.getInstance);
  const paneState = useSyncExternalStore(store.subscribe, store.getPaneState, store.getPaneState);
  const title = useSyncExternalStore(
    store.subscribe,
    () => getPaneDisplayTitle(store.getState(), store.getInstance(), def, pluginRegistry.panes),
    () => def.name,
  );
  const changeRef = useRef(onChange);
  changeRef.current = onChange;
  useEffect(() => {
    changeRef.current?.(instance, paneState);
  }, [instance, paneState]);

  return (
    <Box width={nativePaneChrome ? "100%" : width} height={height} flexShrink={0} data-gloom-role="embedded-pane">
      <PaneFooterProvider>
        {(footer) => {
          const showFooter = hasPaneFooterContent(footer);
          const reserveFooter = shouldReservePaneFooter(nativePaneChrome, showFooter);
          const body = resolvePaneBodyFrame({ width, height, nativePaneChrome, footerVisible: reserveFooter || showFooter, reserveFooter });
          return (
            <PaneWrapper
              paneId={instance.instanceId}
              title={title}
              focused={false}
              width={width}
              height={height}
              stretch={nativePaneChrome}
              footer={footer}
              showActions={false}
              trailing={actions}
            >
              <PaneContent
                component={def.component}
                paneId={instance.instanceId}
                paneType={instance.paneId}
                title={title}
                focused={false}
                width={body.width ?? 1}
                height={body.height ?? 1}
              />
            </PaneWrapper>
          );
        }}
      </PaneFooterProvider>
    </Box>
  );
}
