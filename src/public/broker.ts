/** Broker plugin surface (`gloomberb/broker`). */
export { getBrokerRemoteClient, setBrokerRemoteClient } from "../brokers/remote-broker-adapter";
/** A broker connection held by the user's Gloom Cloud account, confined to `/brokers/{broker}`. */
export { cloudBrokerLink } from "../brokers/cloud-broker-link";
export type { CloudBrokerLink } from "../brokers/cloud-broker-link";
/** Placeholder a broker shows instead of a stored secret, so an edited profile can tell "unchanged" from "cleared". */
export { PRESERVED_PASSWORD_HINT } from "../brokers/profile-form";
export type { BrokerRemoteClient } from "../brokers/remote-broker-adapter";
export type { ResourceStore } from "../data/resource-store";
export { resolveTickerFinancialsForInstrument } from "../market-data/coordinator";

/** This host's Cloud sync honors `BrokerAdapter.localMarketData`. */
export const LOCAL_BROKER_MARKET_DATA = true;

/** The app's cached-resource store. */
let pluginResourceStore: import("../data/resource-store").ResourceStore | null = null;

/** @deprecated Host wiring for `getPluginResourceStore`; plugins never call it. */
export function setPluginResourceStore(
  store: import("../data/resource-store").ResourceStore | null,
): void {
  pluginResourceStore = store;
}

/**
 * @deprecated Use `createPluginCache` from `gloomberb/utils`, which keeps the
 * last good payload in the plugin's own persistence with a TTL.
 */
export function getPluginResourceStore(): import("../data/resource-store").ResourceStore | null {
  return pluginResourceStore;
}
