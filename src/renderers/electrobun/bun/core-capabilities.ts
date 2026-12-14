import {
  BROKER_CAPABILITY_ID,
  NOTES_FILES_CAPABILITY_ID,
  type CapabilityOperation,
  type PluginCapability,
} from "../../../capabilities";
import { BROKER_SIGN_IN_CAPABILITY_ID } from "../../../capabilities/service-capabilities";
import { localBrokerLoopbackHost } from "../../../brokers/signed-in/loopback";
import type { AppServices } from "../../../core/app-services";
import { diskNotesFilesIO, isNotesFile } from "../../../plugins/builtin/app/notes/files";
import type { BrokerAdapter } from "../../../types/broker";
import type { AppConfig, BrokerInstanceConfig } from "../../../types/config";
import { errorMessage } from "../../../utils/errors";

const DESKTOP_CORE_PLUGIN_ID = "desktop-core";
const DESKTOP_LOCAL_NEWS_CAPABILITY_ID = "desktop-news.local";

const BROKER_INVOKE_OPERATIONS = new Set([
  "validate",
  "importPositions",
  "importPortfolioSnapshot",
  "connect",
  "disconnect",
  "getPersistedConfigUpdate",
  "listAccounts",
  "getPortfolioPerformance",
  "searchInstruments",
  "getTickerFinancials",
  "getQuote",
  "getPriceHistory",
  "getPriceHistoryForResolution",
  "getDetailedPriceHistory",
  "getChartResolutionSupport",
  "getChartResolutionCapabilities",
  "getOptionsChain",
  "listOpenOrders",
  "getOrderStatus",
  "listExecutions",
  "previewOrder",
  "placeOrder",
  "modifyOrder",
  "cancelOrder",
]);

interface CoreCapabilityOptions {
  getConfig(): AppConfig;
  getServices(): AppServices;
  getCloudSessionVersion(): number | null;
}

function op(handler: CapabilityOperation["handler"], kind: CapabilityOperation["kind"] = "read"): CapabilityOperation {
  return { kind, rendererSafe: true, handler };
}

function stream(subscribe: CapabilityOperation["subscribe"]): CapabilityOperation {
  return { kind: "stream", rendererSafe: true, subscribe };
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function resolveBrokerInstance(
  options: CoreCapabilityOptions,
  instanceId: string | undefined,
): { instance: BrokerInstanceConfig; broker: BrokerAdapter } {
  if (!instanceId) throw new Error("Broker request requires an instance.");
  const instance = options.getConfig().brokerInstances.find((entry) => entry.id === instanceId);
  if (!instance) throw new Error(`Broker profile "${instanceId}" was not found.`);
  const broker = options.getServices().pluginRegistry.brokers.get(instance.brokerType);
  if (!broker) throw new Error(`Broker "${instance.brokerType}" is not available.`);
  return { instance, broker };
}

function brokerStatus(options: CoreCapabilityOptions, broker: BrokerAdapter, instanceId: string) {
  const instance = options.getConfig().brokerInstances.find((entry) => entry.id === instanceId);
  const status = instance ? broker.getStatus?.(instance) : undefined;
  return status ?? { state: "disconnected" as const, reported: false, updatedAt: 0 };
}

function invokeBrokerOperation(
  broker: BrokerAdapter,
  instance: BrokerInstanceConfig,
  operation: string,
  args: unknown[],
) {
  if (!BROKER_INVOKE_OPERATIONS.has(operation)) {
    throw new Error(`Broker operation "${operation}" is not supported.`);
  }

  switch (operation) {
    case "validate":
    case "importPositions":
    case "importPortfolioSnapshot":
    case "connect":
    case "disconnect":
    case "getPersistedConfigUpdate":
    case "listAccounts":
    case "listOpenOrders":
    case "listExecutions":
      return (broker[operation] as any)?.call(broker, instance);
    case "getPortfolioPerformance":
      return broker.getPortfolioPerformance?.(instance, args[0] as string);
    case "searchInstruments":
      return broker.searchInstruments?.(args[0] as string, instance);
    case "getTickerFinancials":
    case "getQuote":
    case "getPriceHistory":
    case "getPriceHistoryForResolution":
    case "getDetailedPriceHistory":
    case "getChartResolutionSupport":
    case "getChartResolutionCapabilities":
    case "getOptionsChain":
      return (broker[operation] as any)?.call(broker, args[0], instance, ...args.slice(1));
    case "previewOrder":
    case "placeOrder":
      return (broker[operation] as any)?.call(broker, instance, args[0]);
    case "getOrderStatus":
      return broker.getOrderStatus?.(instance, args[0] as number);
    case "modifyOrder":
      return broker.modifyOrder?.(instance, args[0] as number, args[1] as never);
    case "cancelOrder":
      return broker.cancelOrder?.(instance, args[0] as number);
    default:
      throw new Error(`Broker operation "${operation}" is not supported.`);
  }
}

function createBrokerCapability(options: CoreCapabilityOptions): PluginCapability {
  const requireCurrent = (input: { cloudSessionVersion?: number }) => {
    if (typeof input.cloudSessionVersion !== "number" || input.cloudSessionVersion !== options.getCloudSessionVersion()) {
      throw new Error("The broker session changed.");
    }
  };
  const brokerOp = (handler: (input: any) => Promise<unknown>) => op(async (input: any) => {
    requireCurrent(input);
    const result = await handler(input);
    requireCurrent(input);
    return result;
  }, "action");
  const brokerStream = (subscribe: NonNullable<CapabilityOperation["subscribe"]>) => stream((input: any, emit, context) => {
    requireCurrent(input);
    return subscribe(input, (event) => {
      if (input.cloudSessionVersion === options.getCloudSessionVersion()) emit(event);
    }, context);
  });
  return {
    id: BROKER_CAPABILITY_ID,
    kind: "broker",
    name: "Broker Service",
    operations: {
      invoke: brokerOp(async (input) => {
        const { instance, broker } = resolveBrokerInstance(options, input.instanceId);
        const operation = requireString(input.operation, "Broker operation");
        const args = Array.isArray(input.args) ? input.args : [];
        const result = await invokeBrokerOperation(broker, instance, operation, args);
        if (result === undefined && typeof (broker as any)[operation] !== "function") {
          throw new Error(`Broker operation "${operation}" is not available on "${broker.name}".`);
        }
        return result ?? null;
      }),
      status: brokerStream((input: any, emit) => {
        const instanceId = requireString(input.instanceId, "Broker instance");
        const { instance, broker } = resolveBrokerInstance(options, instanceId);
        const pushStatus = () => {
          emit({
            kind: "status",
            instanceId,
            status: brokerStatus(options, broker, instanceId),
          });
        };
        const unsubscribe = broker.subscribeStatus?.(instance, pushStatus) ?? (() => {});
        pushStatus();
        return unsubscribe;
      }),
      quotes: brokerStream((input: any, emit) => {
        const instanceId = requireString(input.instanceId, "Broker instance");
        const { instance, broker } = resolveBrokerInstance(options, instanceId);
        if (!broker.subscribeQuotes) throw new Error(`Broker "${broker.name}" does not support quote subscriptions.`);
        return broker.subscribeQuotes(
          instance,
          Array.isArray(input.targets) ? input.targets : [],
          (target, quote) => {
            emit({ kind: "quote", target, quote });
          },
        );
      }),
      orders: brokerStream((input: any, emit) => {
        const instanceId = requireString(input.instanceId, "Broker instance");
        const { instance, broker } = resolveBrokerInstance(options, instanceId);
        if (!broker.subscribeOrders) throw new Error(`Broker "${broker.name}" does not stream orders.`);
        return broker.subscribeOrders(instance, {
          order: (order) => emit({ kind: "order", order }),
          live: (live) => emit({ kind: "orders-live", live }),
        });
      }),
      removeInstance: brokerOp(async (input) => {
        const { instance, broker } = resolveBrokerInstance(options, input.instanceId);
        await broker.disconnect?.(instance);
        return null;
      }),
      destroyAll: brokerOp(async () => {
        const config = options.getConfig();
        await Promise.allSettled(config.brokerInstances.map(async (instance) => {
          const broker = options.getServices().pluginRegistry.brokers.get(instance.brokerType);
          await broker?.disconnect?.(instance);
        }));
        return null;
      }),
    },
  };
}

/**
 * The desktop view's notes: it runs `NotesFiles` over these operations, so
 * the files and their layout are the ones the terminal reads.
 */
function createNotesFilesCapability(options: CoreCapabilityOptions): PluginCapability {
  const io = () => diskNotesFilesIO(options.getConfig().dataDir);
  const file = (input: any) => {
    const name = requireString(input.file, "Notes file");
    if (!isNotesFile(name)) throw new Error(`"${name}" is not a notes file.`);
    return name;
  };
  return {
    id: NOTES_FILES_CAPABILITY_ID,
    kind: "notes-files",
    name: "Notes Files",
    operations: {
      read: op((input: any) => io().read(file(input))),
      write: op(async (input: any) => {
        await io().write(file(input), optionalString(input.text) ?? "");
        return null;
      }, "action"),
      delete: op(async (input: any) => {
        await io().delete(file(input));
        return null;
      }, "action"),
      listKeys: op(async (input: any) => {
        const skipped: Array<{ key: string; reason: string }> = [];
        const keys = await io().listKeys({
          strict: input.strict === true,
          ...(input.reportSkipped === true ? { skipped: (key: string, error: unknown) => skipped.push({ key, reason: errorMessage(error) }) } : {}),
        });
        return input.reportSkipped === true ? { keys, skipped } : keys;
      }),
    },
  };
}

/**
 * The desktop view's listener for a broker sign-in that comes back to this
 * device (Robinhood): only this process can listen on a port, so the view
 * asks it to, and takes the broker's answer from here.
 */
function createBrokerSignInCapability(): PluginCapability | null {
  const host = localBrokerLoopbackHost();
  if (!host) return null;
  return {
    id: BROKER_SIGN_IN_CAPABILITY_ID,
    kind: "broker-sign-in",
    name: "Broker Sign-In",
    operations: {
      listen: op(() => host.listen(), "action"),
      take: op((input: any) => host.take(
        requireString(input.id, "Listener id"),
        requireString(input.state, "Sign-in state"),
        typeof input.waitMs === "number" ? input.waitMs : 0,
      ), "action"),
      release: op(async (input: any) => {
        await host.release(requireString(input.id, "Listener id"), optionalString(input.url) ?? null);
        return null;
      }, "action"),
      close: op(async (input: any) => {
        await host.close(requireString(input.id, "Listener id"));
        return null;
      }, "action"),
    },
  };
}

/**
 * Non-Cloud news sources running in the Bun process (RSS and external news plugins), so the desktop
 * view can merge them with its own Gloom Cloud read without fetching Cloud twice.
 */
function createDesktopLocalNewsCapability(options: CoreCapabilityOptions): PluginCapability {
  return {
    id: DESKTOP_LOCAL_NEWS_CAPABILITY_ID,
    kind: "desktop-news",
    name: "Desktop Local News",
    operations: {
      fetchPage: op((input: any) => (
        options.getServices().newsService.fetchPageExcluding(input.query, ["gloomberb-cloud"])
      )),
    },
  };
}

export function registerElectrobunCoreCapabilities(options: CoreCapabilityOptions): void {
  const registry = options.getServices().pluginRegistry.capabilities;
  registry.register(DESKTOP_CORE_PLUGIN_ID, createBrokerCapability(options));
  registry.register(DESKTOP_CORE_PLUGIN_ID, createNotesFilesCapability(options));
  registry.register(DESKTOP_CORE_PLUGIN_ID, createDesktopLocalNewsCapability(options));
  const signIn = createBrokerSignInCapability();
  if (signIn) registry.register(DESKTOP_CORE_PLUGIN_ID, signIn);
}
