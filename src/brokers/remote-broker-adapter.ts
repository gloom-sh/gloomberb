import type { TimeRange } from "../time-series/range";
import type { ManualChartResolution } from "../time-series/resolution";
import type { BrokerAdapter, BrokerConnectionStatus, BrokerHistoryOptions, BrokerOrderListener } from "../types/broker";
import type { BrokerInstanceConfig } from "../types/config";
import type { QuoteSubscriptionTarget } from "../types/data-provider";
import type { BrokerContractRef } from "../types/instrument";
import type { BrokerOrderRequest } from "../types/trading";

export interface BrokerRemoteClient {
  invoke<T = unknown>(instanceId: string, operation: string, args?: unknown[]): Promise<T>;
  getStatus(instanceId: string): BrokerConnectionStatus | null;
  subscribeStatus(instanceId: string, listener: () => void): () => void;
  subscribeQuotes(
    instanceId: string,
    targets: QuoteSubscriptionTarget[],
    onQuote: (target: QuoteSubscriptionTarget, quote: any) => void,
  ): () => void;
  subscribeOrders(instanceId: string, listener: BrokerOrderListener): () => void;
  removeInstance(instanceId: string): Promise<void>;
  destroyAll(): Promise<void>;
}

let brokerRemoteClient: BrokerRemoteClient | null = null;

export function setBrokerRemoteClient(client: BrokerRemoteClient | null): void {
  brokerRemoteClient = client;
}

export function getBrokerRemoteClient(): BrokerRemoteClient | null {
  return brokerRemoteClient;
}

function unreportedStatus(): BrokerConnectionStatus {
  return { state: "disconnected", reported: false, updatedAt: 0 };
}

export function createRemoteBrokerAdapter(adapter: BrokerAdapter): BrokerAdapter {
  const invoke = <T,>(instance: BrokerInstanceConfig, operation: string, args: unknown[] = []) => {
    const client = getBrokerRemoteClient();
    if (!client) throw new Error("Broker remote host is not available.");
    return client.invoke<T>(instance.id, operation, args);
  };

  const remote: BrokerAdapter = {
    ...adapter,
    validate: (instance) => invoke<boolean>(instance, "validate"),
    importPositions: (instance) => invoke(instance, "importPositions"),
    importPortfolioSnapshot: adapter.importPortfolioSnapshot
      ? (instance) => invoke(instance, "importPortfolioSnapshot")
      : undefined,
    connect: (instance) => invoke<void>(instance, "connect"),
    disconnect: (instance) => invoke<void>(instance, "disconnect"),
    getStatus: (instance) => getBrokerRemoteClient()?.getStatus(instance.id) ?? adapter.getStatus?.(instance) ?? unreportedStatus(),
    subscribeStatus: (instance, listener) => getBrokerRemoteClient()?.subscribeStatus(instance.id, listener) ?? (() => {}),
    // Run against the remote wrapper so status-derived capabilities (e.g. signed-in trading grants) read the backend's pushed status.
    getTradingCapabilities: adapter.getTradingCapabilities
      ? (instance, contract, orderType) => adapter.getTradingCapabilities!.call(remote, instance, contract, orderType)
      : undefined,
    // The Bun process refuses an operation its adapter lacks, so only offer what the adapter has.
    getPersistedConfigUpdate: adapter.getPersistedConfigUpdate
      ? (instance) => invoke<Record<string, unknown> | null>(instance, "getPersistedConfigUpdate")
      : undefined,
    listAccounts: (instance) => invoke(instance, "listAccounts"),
    getPortfolioPerformance: (instance, accountId: string) => invoke(instance, "getPortfolioPerformance", [accountId]),
    searchInstruments: (query, instance) => invoke(instance, "searchInstruments", [query]),
    getTickerFinancials: (ticker, instance, exchange?: string, instrument?: BrokerContractRef | null) =>
      invoke(instance, "getTickerFinancials", [ticker, exchange, instrument]),
    getQuote: adapter.getQuote
      ? (ticker, instance, exchange?: string, instrument?: BrokerContractRef | null) =>
        invoke(instance, "getQuote", [ticker, exchange, instrument])
      : undefined,
    getPriceHistory: (ticker, instance, exchange: string, range: TimeRange, instrument?: BrokerContractRef | null) =>
      invoke(instance, "getPriceHistory", [ticker, exchange, range, instrument]),
    getPriceHistoryForResolution: (
      ticker,
      instance,
      exchange: string,
      bufferRange: TimeRange,
      resolution: ManualChartResolution,
      instrument?: BrokerContractRef | null,
      options?: BrokerHistoryOptions,
    ) => invoke(instance, "getPriceHistoryForResolution", [ticker, exchange, bufferRange, resolution, instrument, ...(options ? [options] : [])]),
    getDetailedPriceHistory: (
      ticker,
      instance,
      exchange: string,
      startDate: Date,
      endDate: Date,
      barSize: string,
      instrument?: BrokerContractRef | null,
      options?: BrokerHistoryOptions,
    ) => invoke(instance, "getDetailedPriceHistory", [ticker, exchange, startDate, endDate, barSize, instrument, ...(options ? [options] : [])]),
    getChartResolutionSupport: (ticker, instance, exchange?: string, instrument?: BrokerContractRef | null) =>
      invoke(instance, "getChartResolutionSupport", [ticker, exchange, instrument]),
    getChartResolutionCapabilities: (ticker, instance, exchange?: string, instrument?: BrokerContractRef | null) =>
      invoke(instance, "getChartResolutionCapabilities", [ticker, exchange, instrument]),
    getOptionsChain: (ticker, instance, exchange?: string, expirationDate?: number, instrument?: BrokerContractRef | null) =>
      invoke(instance, "getOptionsChain", [ticker, exchange, expirationDate, instrument]),
    // Mirror the host adapter's quote capability: a wrapper that always
    // streams would claim quotes the backend broker cannot deliver.
    canStreamQuotes: adapter.canStreamQuotes ? (instance) => adapter.canStreamQuotes!(instance) : undefined,
    subscribeQuotes: adapter.subscribeQuotes
      ? (instance, targets, onQuote) => getBrokerRemoteClient()?.subscribeQuotes(instance.id, targets, onQuote) ?? (() => {})
      : undefined,
    subscribeOrders: adapter.subscribeOrders
      ? (instance, listener) => getBrokerRemoteClient()?.subscribeOrders(instance.id, listener) ?? (() => {})
      : undefined,
    listOpenOrders: (instance) => invoke(instance, "listOpenOrders"),
    // The view's own adapter has no session: a ticket confirming an order must ask the one that placed it.
    getOrderStatus: adapter.getOrderStatus
      ? (instance, orderId: number) => invoke(instance, "getOrderStatus", [orderId])
      : undefined,
    listExecutions: (instance) => invoke(instance, "listExecutions"),
    previewOrder: (instance, request: BrokerOrderRequest) => invoke(instance, "previewOrder", [request]),
    placeOrder: (instance, request: BrokerOrderRequest) => invoke(instance, "placeOrder", [request]),
    modifyOrder: (instance, orderId: number, request: BrokerOrderRequest) => invoke(instance, "modifyOrder", [orderId, request]),
    cancelOrder: (instance, orderId: number) => invoke<void>(instance, "cancelOrder", [orderId]),
  };
  return remote;
}
