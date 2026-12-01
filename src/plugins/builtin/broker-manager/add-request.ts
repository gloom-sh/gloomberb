import { t } from "../../../i18n";
import { getSharedRegistry, type PluginRegistry } from "../../registry";
import { resolvePaneInstance } from "../../../types/config";

const BROKERS_PANE_ID = "brokers";

/**
 * Pane state that asks a Brokers pane to start adding a profile. The pane
 * clears it as it starts, so the add flow itself is never saved with the
 * layout. Unlike the in-memory pane request channel (shared/pane-request.ts),
 * pane state reaches the pane in a detached window too, and only the pane
 * that was shown.
 */
export const BROKER_ADD_REQUEST_KEY = "brokerAddRequest";

type BrokerAddLauncher = Pick<
  PluginRegistry,
  "panes" | "showPane" | "getLayout" | "updatePaneRuntimeState" | "notify"
>;

/**
 * Add Broker Account from the command bar or the application menu: shows the
 * Brokers pane, a new one when there is none, and starts its add flow.
 */
export function openBrokerAddFlow(registry: BrokerAddLauncher): void {
  if (!registry.panes.has(BROKERS_PANE_ID)) {
    registry.notify({ body: t("Broker plugin is not available."), type: "info" });
    return;
  }
  registry.showPane(BROKERS_PANE_ID);
  // The pane just shown: the layout is current the moment showPane placed it.
  const pane = resolvePaneInstance(registry.getLayout(), BROKERS_PANE_ID);
  if (pane) registry.updatePaneRuntimeState(pane.instanceId, { [BROKER_ADD_REQUEST_KEY]: Date.now() });
}

/**
 * Whether a pane that only suggests adding a broker (a manual PF, in its empty
 * state or its pane menu) should offer Add Broker Account: the app has the
 * Brokers pane it opens, which the web app ships without, and the Broker
 * plugin is on. With it off, the action would only offer to turn the plugin
 * back on.
 */
export function brokerAddOffered(
  disabledPlugins: readonly string[],
  registry: Pick<PluginRegistry, "panes" | "getDisabledPaneOwner"> | undefined = getSharedRegistry(),
): boolean {
  return !!registry?.panes.has(BROKERS_PANE_ID) && !registry.getDisabledPaneOwner(BROKERS_PANE_ID, disabledPlugins);
}

/**
 * Add Broker Account from another pane (the empty state of Orders, Portfolio
 * Analytics and an empty PF, and a manual PF's pane menu): the command bar's
 * own action, so a detached window says to open it from the main window, as
 * the command bar does there.
 */
export function startBrokerAdd(): void {
  getSharedRegistry()?.openBuiltInWorkflow("add-broker-account");
}
