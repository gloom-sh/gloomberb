import type { BrokerAdapter } from "../types/broker";
import type { BrokerInstanceConfig } from "../types/config";

/**
 * The brokers whose account data stays on this device (`BrokerAdapter.localAccountData`), by broker id.
 * One stays in when its plugin is turned off: its accounts are still in the app.
 */
const localAccountBrokers = new Set<string>();

/** Called with every broker as it registers. */
export function noteLocalAccountBroker(broker: Pick<BrokerAdapter, "id" | "localAccountData">): void {
  if (broker.localAccountData === true) localAccountBrokers.add(broker.id);
}

/** Whether a connection's account data stays on this device: its broker says so, or the user chose it. */
export function keepsAccountDataLocal(instance: Pick<BrokerInstanceConfig, "brokerType" | "localOnly">): boolean {
  return instance.localOnly === true || localAccountBrokers.has(instance.brokerType);
}
