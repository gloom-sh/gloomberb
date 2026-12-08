/** Connecting a signed-in broker from Add Broker, Brokers, offline footers, and onboarding. */
import { ApiRequestError } from "../../api-client/errors";
import { withDeadline } from "../../utils/async-deadline";
import { logFailure } from "../../utils/log-failure";
import type { AppConfig, BrokerInstanceConfig } from "../../types/config";
import { findSignedInBroker, refreshSignedInBrokersAndWait } from "./catalog";
import { disconnectSignedInBroker, type BrokerReplacePrompt, type SignedInBroker } from "./client";
import { SIGNED_IN_BROKER_TYPE, isSignedInBrokerProfile, signedInBrokerId } from "./profile";
import { requestBrokerSignIn } from "./sign-in-dialog";

function findSignedInBrokerProfile(
  instances: readonly BrokerInstanceConfig[],
  brokerId: string,
): BrokerInstanceConfig | undefined {
  return instances.find((instance) => isSignedInBrokerProfile(instance) && signedInBrokerId(instance) === brokerId);
}

/** The broker a signed-in profile connects, known or not to the last connector list. */
export function signedInBrokerForProfile(instance: BrokerInstanceConfig, fallbackName: string): SignedInBroker {
  const id = signedInBrokerId(instance);
  return findSignedInBroker(id) ?? {
    id,
    name: fallbackName,
    capabilities: { history: false, executions: false, orders: false, singleConnection: false },
  };
}

async function resolveSignedInBrokerForProfile(
  instance: BrokerInstanceConfig,
  fallbackName: string,
): Promise<SignedInBroker> {
  const id = signedInBrokerId(instance);
  if (id) {
    await refreshSignedInBrokersAndWait();
  }
  return signedInBrokerForProfile(instance, fallbackName);
}

export interface ConnectSignedInBrokerDeps<T> {
  getConfig(): AppConfig;
  createBrokerInstance(brokerType: string, label: string, values: Record<string, unknown>): Promise<BrokerInstanceConfig>;
  /** Turns a profile that was turned off back on. */
  enableBrokerInstance(instanceId: string): Promise<void>;
  /** Refreshes the newly connected profile's server grant and status before syncing. */
  connectBrokerProfile?(instance: BrokerInstanceConfig): Promise<void>;
  syncBrokerInstance(instanceId: string): Promise<T>;
  /** Asks the user to connect: a form's own connect step, or the connect dialog when missing. */
  requestSignIn?: (broker: SignedInBroker) => Promise<boolean>;
}

/** Asks the user to connect `broker`, refreshes its server grant, then syncs its profile, creating it the first time. */
export async function connectSignedInBrokerProfile<T>(
  broker: SignedInBroker,
  deps: ConnectSignedInBrokerDeps<T>,
): Promise<{ instance: BrokerInstanceConfig; synced: T } | null> {
  const connected = await (deps.requestSignIn ?? requestBrokerSignIn)(broker);
  if (!connected) return null;
  const existing = findSignedInBrokerProfile(deps.getConfig().brokerInstances, broker.id);
  if (existing?.enabled === false) await deps.enableBrokerInstance(existing.id);
  const instance = existing
    ? { ...existing, enabled: true }
    : await deps.createBrokerInstance(SIGNED_IN_BROKER_TYPE, broker.name, { connectionMode: broker.id, broker: broker.id });
  await deps.connectBrokerProfile?.(instance).catch(logFailure("broker-signin", "Refresh signed-in broker connection failed"));
  return { instance, synced: await deps.syncBrokerInstance(instance.id) };
}

export interface ReconnectSignedInBrokerDeps<T> {
  /** Resolves broker metadata before starting sign-in; defaults to refreshing the catalog if absent. */
  resolveBroker?: (instance: BrokerInstanceConfig, fallbackName: string) => Promise<SignedInBroker>;
  /** Runs the browser sign-in flow; defaults to the app's connect dialog. */
  requestSignIn?: (
    broker: SignedInBroker,
    options: { renew?: boolean; replace?: BrokerReplacePrompt | null },
  ) => Promise<boolean>;
  /** Refreshes the adapter's server grant and connection status right after sign-in. */
  connectBrokerProfile?(instance: BrokerInstanceConfig): Promise<void>;
  syncBrokerInstance(instanceId: string): Promise<T>;
  renew?: boolean;
  /** Server-reported replace prompt; when undefined, falls back to `"will"` for single-connection renewals. */
  replacePrompt?: BrokerReplacePrompt | null;
}

export type ReconnectSignedInBrokerResult<T> =
  | { outcome: "cancelled"; broker: SignedInBroker }
  | { outcome: "sign-in-failed"; broker: SignedInBroker; error: unknown }
  | { outcome: "sync-failed"; broker: SignedInBroker; error: unknown }
  | { outcome: "synced"; broker: SignedInBroker; synced: T };

/** Reconnects or renews an existing signed-in broker profile, refreshes its server grant, and syncs it. */
export async function reconnectSignedInBrokerProfile<T>(
  instance: BrokerInstanceConfig,
  fallbackName: string,
  deps: ReconnectSignedInBrokerDeps<T>,
): Promise<ReconnectSignedInBrokerResult<T>> {
  const broker = await (deps.resolveBroker ?? resolveSignedInBrokerForProfile)(instance, fallbackName);
  const renew = deps.renew === true;
  const replace = deps.replacePrompt !== undefined
    ? deps.replacePrompt
    : renew && broker.capabilities.singleConnection ? "will" : null;
  let signedIn: boolean;
  try {
    signedIn = await (deps.requestSignIn ?? requestBrokerSignIn)(broker, { renew, replace });
  } catch (error) {
    return { outcome: "sign-in-failed", broker, error };
  }
  if (!signedIn) return { outcome: "cancelled", broker };
  await deps.connectBrokerProfile?.(instance).catch(logFailure("broker-signin", "Refresh signed-in broker connection failed"));
  try {
    return { outcome: "synced", broker, synced: await deps.syncBrokerInstance(instance.id) };
  } catch (error) {
    return { outcome: "sync-failed", broker, error };
  }
}

/** Long enough for a slow answer, short enough that removing a profile never hangs on one. */
const DISCONNECT_TIMEOUT_MS = 10_000;

/** What became of the Gloom account's connection behind a profile being removed. */
export type SignedInProfileDisconnect =
  | { stillConnected: false }
  /** The account keeps the broker: signed out of Gloom, or Gloom did not do it. */
  | { stillConnected: true; signedOut: boolean };

/** Disconnects the Gloom account's connection behind a signed-in profile before the profile goes. */
export async function disconnectSignedInProfile(instance: BrokerInstanceConfig): Promise<SignedInProfileDisconnect> {
  if (!isSignedInBrokerProfile(instance)) return { stillConnected: false };
  try {
    await withDeadline(
      disconnectSignedInBroker(signedInBrokerId(instance)),
      DISCONNECT_TIMEOUT_MS,
      "Gloom did not answer the disconnect.",
    );
    return { stillConnected: false };
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return { stillConnected: false };
    return { stillConnected: true, signedOut: error instanceof ApiRequestError && error.status === 401 };
  }
}

