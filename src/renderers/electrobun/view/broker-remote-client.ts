import {
  setBrokerRemoteClient,
  type BrokerRemoteClient,
} from "../../../brokers/remote-broker-adapter";
import {
  BROKER_CAPABILITY_ID,
  type BrokerQuoteEvent,
  type BrokerRemoteEvent,
  type BrokerStatusEvent,
} from "../../../capabilities";
import type { BrokerConnectionStatus } from "../../../types/broker";
import { backendRequest, subscribeBackendCapability } from "./backend-rpc";
import type { CapabilitySubscriptionOptions } from "./capability-subscription";
import { unpackQuoteEvents } from "../shared/quote-event-batch";

const statuses = new Map<string, BrokerConnectionStatus>();
const statusSubscriptions = new Map<string, StatusSubscription>();
const STATUS_SUBSCRIPTION_TEARDOWN_DELAY_MS = 250;
let nextSubscriptionId = 1;
let getSessionVersion: () => number | null;

type StatusSubscription = {
  listeners: Set<() => void>;
  dispose: () => void;
  teardownTimer: ReturnType<typeof setTimeout> | null;
};

function isBrokerStatusEvent(event: BrokerRemoteEvent): event is BrokerStatusEvent {
  return event.kind === "status";
}

function isBrokerQuoteEvent(event: BrokerRemoteEvent): event is BrokerQuoteEvent {
  return event.kind === "quote";
}

async function invokeBrokerCapability<T>(operationId: string, payload: object): Promise<T> {
  const cloudSessionVersion = getSessionVersion();
  const result = await backendRequest<T>("capability.invoke", {
    capabilityId: BROKER_CAPABILITY_ID,
    operationId,
    payload: { ...payload, cloudSessionVersion },
  });
  if (cloudSessionVersion !== getSessionVersion()) throw new Error("The broker session changed.");
  return result;
}

function subscribeBrokerCapability(options: CapabilitySubscriptionOptions & { payload: object }): () => void {
  const cloudSessionVersion = getSessionVersion();
  return subscribeBackendCapability({
    ...options,
    payload: { ...options.payload, cloudSessionVersion },
    onEvent: (event) => {
      if (cloudSessionVersion === getSessionVersion()) options.onEvent(event);
    },
  });
}

function disposeStatusSubscription(instanceId: string, entry: StatusSubscription): void {
  if (statusSubscriptions.get(instanceId) !== entry) return;
  entry.dispose();
  if (entry.teardownTimer) clearTimeout(entry.teardownTimer);
  statusSubscriptions.delete(instanceId);
}

function getStatusSubscription(instanceId: string): StatusSubscription {
  const key = `${getSessionVersion()}:${instanceId}`;
  const current = statusSubscriptions.get(key);
  if (current) return current;

  const entry: StatusSubscription = {
    listeners: new Set(),
    dispose: () => {},
    teardownTimer: null,
  };
  statusSubscriptions.set(key, entry);
  entry.dispose = subscribeBrokerCapability({
    subscriptionId: `broker-status:${instanceId}:${nextSubscriptionId++}`,
    capabilityId: BROKER_CAPABILITY_ID,
    operationId: "status",
    payload: { instanceId },
    onEvent: (message) => {
      const event = message as BrokerRemoteEvent;
      if (!isBrokerStatusEvent(event)) return;
      statuses.set(key, event.status);
      for (const listener of entry.listeners) {
        listener();
      }
    },
    onError: (error) => {
      disposeStatusSubscription(key, entry);
      console.error("Failed to subscribe to broker status", error);
    },
  });

  return entry;
}

const client: BrokerRemoteClient = {
  invoke(operationInstanceId, operation, args = []) {
    return invokeBrokerCapability("invoke", {
      instanceId: operationInstanceId,
      operation,
      args,
    });
  },

  getStatus(instanceId) {
    return statuses.get(`${getSessionVersion()}:${instanceId}`) ?? null;
  },

  subscribeStatus(instanceId, listener) {
    const key = `${getSessionVersion()}:${instanceId}`;
    const entry = getStatusSubscription(instanceId);
    if (entry.teardownTimer) {
      clearTimeout(entry.teardownTimer);
      entry.teardownTimer = null;
    }
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size > 0 || entry.teardownTimer) return;
      entry.teardownTimer = setTimeout(() => {
        entry.teardownTimer = null;
        if (entry.listeners.size === 0) {
          disposeStatusSubscription(key, entry);
        }
      }, STATUS_SUBSCRIPTION_TEARDOWN_DELAY_MS);
    };
  },

  subscribeQuotes(instanceId, targets, onQuote) {
    return subscribeBrokerCapability({
      subscriptionId: `broker-quotes:${instanceId}:${nextSubscriptionId++}`,
      capabilityId: BROKER_CAPABILITY_ID,
      operationId: "quotes",
      payload: { instanceId, targets },
      onEvent: (message) => {
        for (const event of unpackQuoteEvents(message).events as BrokerRemoteEvent[]) {
          if (isBrokerQuoteEvent(event)) onQuote(event.target, event.quote);
        }
      },
      onError: (error) => console.error("Failed to subscribe to broker quotes", error),
    });
  },

  subscribeOrders(instanceId, listener) {
    return subscribeBrokerCapability({
      subscriptionId: `broker-orders:${instanceId}:${nextSubscriptionId++}`,
      capabilityId: BROKER_CAPABILITY_ID,
      operationId: "orders",
      payload: { instanceId },
      onEvent: (message) => {
        const event = message as BrokerRemoteEvent;
        if (event.kind === "order") listener.order(event.order);
        else if (event.kind === "orders-live") listener.live?.(event.live);
      },
      // A stream that cannot open leaves the host polling open orders.
      onError: (error) => { listener.live?.(false); console.error("Failed to subscribe to broker orders", error); },
    });
  },

  async removeInstance(instanceId) {
    await invokeBrokerCapability("removeInstance", { instanceId });
    statuses.delete(`${getSessionVersion()}:${instanceId}`);
  },

  async destroyAll() {
    await invokeBrokerCapability("destroyAll", {});
    statuses.clear();
  },
};

export function installElectrobunBrokerRemoteClient(version: () => number | null): void {
  getSessionVersion = version;
  setBrokerRemoteClient(client);
}
