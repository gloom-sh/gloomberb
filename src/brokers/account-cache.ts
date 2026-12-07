import type { AppResourceStorePort } from "../core/app-service-ports";
import type { CachedResourceRecord, ResourceCacheKey } from "../data/resource-store";
import type { BrokerAdapter } from "../types/broker";
import type { BrokerInstanceConfig } from "../types/config";
import type { CachePolicy } from "../types/persistence";
import type { BrokerAccount } from "../types/trading";
import { fnv1aHashString } from "../utils/hash";
import { includedBrokerAccounts } from "./account-choice";
import { isSignedInBrokerProfile } from "./signed-in/profile";

const BROKER_ACCOUNT_SNAPSHOT_KIND = "account-snapshot";
const BROKER_ACCOUNT_SNAPSHOT_SCHEMA_VERSION = 1;
const DEFAULT_BROKER_ACCOUNT_CACHE_POLICY = {
  staleMs: 6 * 60 * 60 * 1000,
  expireMs: 30 * 24 * 60 * 60 * 1000,
} as const satisfies CachePolicy;

interface PersistedBrokerAccountSnapshot {
  accounts: BrokerAccount[];
  brokerType?: string;
}

function snapshotFilter(instance: BrokerInstanceConfig) {
  return {
    namespace: `plugin:${instance.brokerType}`,
    kind: BROKER_ACCOUNT_SNAPSHOT_KIND,
    entityKey: instance.id,
  };
}

function snapshotVariant(instance: BrokerInstanceConfig, cloudAccountId?: string): string | null {
  return isSignedInBrokerProfile(instance) ? cloudAccountId || null : "";
}

function readableSnapshotVariants(instance: BrokerInstanceConfig, cloudAccountId?: string): string[] {
  const owner = snapshotVariant(instance, cloudAccountId);
  return owner ? [owner, ""] : [""];
}

function listInstanceSnapshots(
  resources: Pick<AppResourceStorePort, "list">,
  instance: BrokerInstanceConfig,
  options: { allowExpired?: boolean; touch?: boolean; variantKeys?: string[] } = {},
) {
  return resources.list<PersistedBrokerAccountSnapshot>(snapshotFilter(instance), {
    schemaVersion: BROKER_ACCOUNT_SNAPSHOT_SCHEMA_VERSION,
    ...options,
  });
}

function deleteInstanceSnapshots(
  resources: AppResourceStorePort,
  instance: BrokerInstanceConfig,
  variantKey: string,
  keepSourceKey?: string,
): void {
  const filter = snapshotFilter(instance);
  for (const record of listInstanceSnapshots(resources, instance, { allowExpired: true, variantKeys: [variantKey] })) {
    if (record.sourceKey === keepSourceKey) continue;
    resources.delete({ ...filter, variantKey, sourceKey: record.sourceKey });
  }
}

/** A saved account snapshot, which a renderer without the cache database has to keep elsewhere. */
export function isBrokerAccountSnapshotKey(key: Pick<ResourceCacheKey, "namespace" | "kind">): boolean {
  return key.kind === BROKER_ACCOUNT_SNAPSHOT_KIND && key.namespace.startsWith("plugin:");
}

/** Every unexpired account snapshot saved for these profiles, as stored. */
export function listPersistedBrokerAccountRecords(
  resources: Pick<AppResourceStorePort, "list">,
  brokerInstances: readonly BrokerInstanceConfig[],
): CachedResourceRecord[] {
  return brokerInstances.flatMap((instance) => listInstanceSnapshots(resources, instance, { touch: false }));
}

export function getBrokerAccountCacheSourceKey(
  instance: BrokerInstanceConfig,
  broker?: BrokerAdapter | null,
): string {
  if (broker?.getAccountCacheSourceKey) {
    return broker.getAccountCacheSourceKey(instance);
  }
  return fnv1aHashString(JSON.stringify({
    brokerType: instance.brokerType,
    config: broker?.toConfigValues?.(instance) ?? instance.config,
  }));
}

function getBrokerAccountCachePolicy(
  instance: BrokerInstanceConfig,
  broker?: BrokerAdapter | null,
): CachePolicy {
  return broker?.getAccountCachePolicy?.(instance) ?? DEFAULT_BROKER_ACCOUNT_CACHE_POLICY;
}

export function loadPersistedBrokerAccounts(
  resources: AppResourceStorePort,
  instance: BrokerInstanceConfig,
  broker?: BrokerAdapter | null,
  cloudAccountId?: string,
): BrokerAccount[] | null {
  const sourceKey = getBrokerAccountCacheSourceKey(instance, broker);
  for (const variantKey of readableSnapshotVariants(instance, cloudAccountId)) {
    deleteInstanceSnapshots(resources, instance, variantKey, sourceKey);
    const record = resources.get<PersistedBrokerAccountSnapshot>(
      { ...snapshotFilter(instance), variantKey, sourceKey },
      { schemaVersion: BROKER_ACCOUNT_SNAPSHOT_SCHEMA_VERSION },
    );
    if (record) return record.value.accounts;
  }
  return null;
}

/**
 * The newest saved account snapshot of a profile, for readers without its
 * adapter such as the CLI. Read only: without the adapter the current source
 * key is unknown, so nothing is pruned.
 */
export function peekPersistedBrokerAccounts(
  resources: Pick<AppResourceStorePort, "list">,
  instance: BrokerInstanceConfig,
  cloudAccountId?: string,
): BrokerAccount[] | null {
  for (const variantKey of readableSnapshotVariants(instance, cloudAccountId)) {
    const records = listInstanceSnapshots(resources, instance, { allowExpired: true, variantKeys: [variantKey] });
    const newest = records.reduce<(typeof records)[number] | null>(
      (latest, record) => (!latest || record.fetchedAt > latest.fetchedAt ? record : latest),
      null,
    );
    if (newest) return newest.value.accounts;
  }
  return null;
}

export function persistBrokerAccounts(
  resources: AppResourceStorePort,
  instance: BrokerInstanceConfig,
  broker: BrokerAdapter,
  accounts: BrokerAccount[],
  cloudAccountId?: string,
): void {
  const variantKey = snapshotVariant(instance, cloudAccountId);
  if (variantKey === null) return;
  const sourceKey = getBrokerAccountCacheSourceKey(instance, broker);
  deleteInstanceSnapshots(resources, instance, variantKey, sourceKey);

  resources.set<PersistedBrokerAccountSnapshot>(
    { ...snapshotFilter(instance), variantKey, sourceKey },
    { brokerType: instance.brokerType, accounts },
    {
      schemaVersion: BROKER_ACCOUNT_SNAPSHOT_SCHEMA_VERSION,
      cachePolicy: getBrokerAccountCachePolicy(instance, broker),
    },
  );
  if (variantKey) deleteInstanceSnapshots(resources, instance, "");
}

export function loadPersistedBrokerAccountMap(
  resources: AppResourceStorePort,
  brokerInstances: BrokerInstanceConfig[],
  brokers: ReadonlyMap<string, BrokerAdapter>,
  cloudAccountId?: string,
): Record<string, BrokerAccount[]> {
  const accountMap: Record<string, BrokerAccount[]> = {};

  for (const instance of brokerInstances) {
    const broker = brokers.get(instance.brokerType);
    if (!broker?.listAccounts && !broker?.importPortfolioSnapshot) continue;
    const accounts = loadPersistedBrokerAccounts(resources, instance, broker, cloudAccountId);
    if (!accounts || accounts.length === 0) continue;
    accountMap[instance.id] = includedBrokerAccounts(instance, accounts);
  }

  return accountMap;
}

export function clearPersistedBrokerAccounts(
  resources: AppResourceStorePort,
  instance: BrokerInstanceConfig,
  cloudAccountId?: string,
): void {
  for (const variantKey of readableSnapshotVariants(instance, cloudAccountId)) {
    deleteInstanceSnapshots(resources, instance, variantKey);
  }
}
