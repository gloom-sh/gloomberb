import { logFailure } from "../utils/log-failure";
import type { AppResourceStorePort, AppTickerRepositoryPort } from "../core/app-service-ports";
import { persistBrokerAccounts } from "./account-cache";
import type { BrokerAdapter, BrokerPosition } from "../types/broker";
import type { AppConfig, BrokerInstanceConfig } from "../types/config";
import type { BrokerAccount } from "../types/trading";
import type { TickerRecord } from "../types/ticker";
import { buildBrokerPortfolioId, getBrokerInstance } from "../utils/broker-instances";
import { excludedAccountIds } from "./account-choice";
import {
  accountsHeldUnderOwnNumber,
  clearBrokerInstanceTickerData,
  clearLeftoverBrokerHoldings,
  ensureBrokerPortfolio,
  excludedAccountPortfolioIds,
  findReusableBrokerPortfolioId,
  isHeldByOtherSignedInProfile,
  knownBrokerHoldings,
  removeStaleBrokerPortfolios,
  resolvePortfolioBrokerId,
  shouldPreferBrokerInstance,
} from "./broker-portfolio-sync";
import { isSignedInBrokerProfile } from "./signed-in/profile";
import { brokerPortfolioCloudOwnerKey, foreignSignedInPortfolio, signedInBrokerPortfolioId } from "./signed-in/portfolio-scope";
import {
  loadTickerMap,
  upsertBrokerPositionTicker,
} from "./broker-ticker-sync";

export { restoreBrokerPortfoliosFromTickerPositions } from "./broker-portfolio-sync";

export interface SyncBrokerInstanceArgs {
  config: AppConfig;
  instanceId: string;
  brokers: ReadonlyMap<string, BrokerAdapter>;
  tickerRepository: AppTickerRepositoryPort;
  existingTickers?: Map<string, TickerRecord>;
  resources?: AppResourceStorePort;
  signal?: AbortSignal;
  cloudAccountId?: string;
  deferPersistence?: boolean;
}

/** The app as it is when a sync commits, which may be seconds after the sync read it. */
interface BrokerSyncCommitTarget {
  tickers: ReadonlyMap<string, TickerRecord>;
  config: Pick<AppConfig, "portfolios" | "brokerInstances">;
}

export interface SyncBrokerInstanceResult {
  config: AppConfig;
  tickers: Map<string, TickerRecord>;
  brokerAccounts: BrokerAccount[];
  positions: BrokerPosition[];
  portfolioIds: string[];
  addedTickers: TickerRecord[];
  updatedTickers: TickerRecord[];
  /**
   * Carries the sync onto the app as it is now, which may be seconds after the sync read it, so what
   * changed while the broker answered (a pull from another device, an edit) stays; `tickers`, `addedTickers` and `updatedTickers` then hold the sync over it.
   */
  rebase(onto: BrokerSyncCommitTarget): void;
  /** Writes the sync's tickers and broker accounts. */
  commit(): Promise<void>;
}

export interface SyncBrokerInstancesArgs {
  config: AppConfig;
  brokers: ReadonlyMap<string, BrokerAdapter>;
  tickerRepository: AppTickerRepositoryPort;
  existingTickers: Map<string, TickerRecord>;
  resources?: AppResourceStorePort;
  /** Leave each result's ticker writes to `onResult`, which calls `result.commit()`. */
  deferPersistence?: boolean;
  onResult?: (result: SyncBrokerInstanceResult, instance: BrokerInstanceConfig, previousConfig: AppConfig) => void | Promise<void>;
}

export interface SyncBrokerInstancesResult {
  config: AppConfig;
  tickers: Map<string, TickerRecord>;
  results: SyncBrokerInstanceResult[];
  errors: Array<{ instanceId: string; error: unknown }>;
}

function markBrokerInstanceSynced(
  config: AppConfig,
  instanceId: string,
  syncedAt: number,
): AppConfig {
  return {
    ...config,
    brokerInstances: config.brokerInstances.map((entry) =>
      entry.id === instanceId ? { ...entry, lastSyncedAt: syncedAt } : entry
    ),
  };
}

export function throwIfBrokerImportCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error("Broker import was cancelled.");
  }
}

/** The fields a sync changed, over an entry the user may have edited meanwhile (a rename, a disable). */
function rebaseFields<T extends object>(live: T, base: T, synced: T): T {
  const next = { ...live } as Record<string, unknown>;
  const before = base as Record<string, unknown>;
  const after = synced as Record<string, unknown>;
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (after[key] === before[key]) continue;
    if (key in after) next[key] = after[key];
    else delete next[key];
  }
  return next as T;
}

/** Applies the entries a sync added, changed or removed (by id) onto the live list. */
function rebaseEntriesById<T extends { id: string }>(live: T[], base: T[], synced: T[]): T[] {
  if (synced === base) return live;
  const baseById = new Map(base.map((entry) => [entry.id, entry]));
  const syncedById = new Map(synced.map((entry) => [entry.id, entry]));
  const liveIds = new Set(live.map((entry) => entry.id));
  let changed = false;
  const next: T[] = [];
  for (const entry of live) {
    const before = baseById.get(entry.id);
    const after = syncedById.get(entry.id);
    if (before && !after) {
      changed = true;
      continue;
    }
    if (after && after !== before) {
      changed = true;
      next.push(before ? rebaseFields(entry, before, after) : after);
      continue;
    }
    next.push(entry);
  }
  for (const entry of synced) {
    if (baseById.has(entry.id) || liveIds.has(entry.id)) continue;
    changed = true;
    next.push(entry);
  }
  return changed ? next : live;
}

/** A broker can take seconds to answer, and the app is usable meanwhile. */
export function rebaseBrokerSyncConfig(
  live: AppConfig,
  base: AppConfig,
  synced: AppConfig,
  instanceId: string,
): AppConfig {
  if (synced === base || !getBrokerInstance(live.brokerInstances, instanceId)) return live;
  const portfolios = rebaseEntriesById(live.portfolios, base.portfolios, synced.portfolios);
  const brokerInstances = rebaseEntriesById(live.brokerInstances, base.brokerInstances, synced.brokerInstances);
  return portfolios === live.portfolios && brokerInstances === live.brokerInstances
    ? live
    : { ...live, portfolios, brokerInstances };
}

async function maybePersistResolvedBrokerConfig(
  config: AppConfig,
  instance: BrokerInstanceConfig,
  broker: BrokerAdapter,
): Promise<AppConfig> {
  if (!broker.getPersistedConfigUpdate) {
    return config;
  }

  const nextConfig = await broker.getPersistedConfigUpdate(instance);
  if (!nextConfig) {
    return config;
  }

  return {
    ...config,
    brokerInstances: config.brokerInstances.map((entry) =>
      entry.id === instance.id
        ? {
          ...entry,
          connectionMode: typeof nextConfig.connectionMode === "string" ? nextConfig.connectionMode : entry.connectionMode,
          config: {
            ...entry.config,
            ...nextConfig,
          },
        }
        : entry,
    ),
  };
}

export async function syncBrokerInstance({
  config,
  instanceId,
  brokers,
  tickerRepository,
  existingTickers,
  resources,
  signal,
  cloudAccountId,
  deferPersistence = false,
}: SyncBrokerInstanceArgs): Promise<SyncBrokerInstanceResult> {
  const instance = getBrokerInstance(config.brokerInstances, instanceId);
  if (!instance) {
    throw new Error(`Broker instance "${instanceId}" was not found.`);
  }
  if (instance.enabled === false) {
    throw new Error(`Broker instance "${instance.label}" is disabled.`);
  }

  const broker = brokers.get(instance.brokerType);
  if (!broker) {
    throw new Error(`Broker "${instance.brokerType}" is not available.`);
  }

  const valid = await broker.validate(instance).catch(logFailure("broker-sync", "Broker validation failed", false));
  throwIfBrokerImportCancelled(signal);
  if (!valid) {
    throw new Error(`${broker.name} setup is incomplete.`);
  }

  const tickers = await loadTickerMap(tickerRepository, existingTickers);
  throwIfBrokerImportCancelled(signal);

  let brokerAccounts: BrokerAccount[] = [];
  let positions: BrokerPosition[];
  if (broker.importPortfolioSnapshot) {
    const snapshot = await broker.importPortfolioSnapshot(instance);
    throwIfBrokerImportCancelled(signal);
    brokerAccounts = snapshot.accounts;
    positions = snapshot.positions;
  } else {
    if (broker.listAccounts) {
      try {
        brokerAccounts = await broker.listAccounts(instance);
        throwIfBrokerImportCancelled(signal);
      } catch (error) {
        throw error;
      }
    }
    positions = await broker.importPositions(instance);
    throwIfBrokerImportCancelled(signal);
  }

  // An account the user left out of the profile gets no portfolio and no
  // positions, whatever the broker still reports for it.
  const excluded = excludedAccountIds(instance);
  if (excluded.size > 0) {
    brokerAccounts = brokerAccounts.filter((account) => !excluded.has(account.accountId));
    positions = positions.filter((position) => !position.accountId || !excluded.has(position.accountId));
  }

  // An account another profile holds under its own number stays with it.
  const outsideAccount = cloudAccountId ? foreignSignedInPortfolio(config.brokerInstances, cloudAccountId) : null;
  const workingConfig = outsideAccount ? { ...config, portfolios: config.portfolios.filter((portfolio) => !outsideAccount(portfolio)) } : config;
  const heldUnderOwnNumber = accountsHeldUnderOwnNumber(workingConfig, instance, brokerAccounts);
  if (heldUnderOwnNumber.size > 0) {
    brokerAccounts = brokerAccounts.filter((account) => !heldUnderOwnNumber.has(account.accountId));
    positions = positions.filter((position) => !position.accountId || !heldUnderOwnNumber.has(position.accountId));
  }

  const accountMetadata = new Map(
    brokerAccounts.map((account) => [
      account.accountId,
      {
        name: account.name || account.accountId,
        currency: account.currency || "USD",
      },
    ]),
  );

  const syncedAt = Date.now();
  const portfolioBrokerId = resolvePortfolioBrokerId(instance, broker);
  const resolvePortfolioId = (current: AppConfig, accountId?: string) => {
    if (!cloudAccountId) return findReusableBrokerPortfolioId(current, instance, accountId, portfolioBrokerId);
    const scopedId = signedInBrokerPortfolioId(instance.id, cloudAccountId, accountId);
    if (!accountId || current.portfolios.some(({ id }) => id === scopedId)) return scopedId;
    return current.portfolios.find((portfolio) => portfolio.brokerId === portfolioBrokerId
      && portfolio.brokerAccountId === accountId && !outsideAccount?.(portfolio)
      && (brokerPortfolioCloudOwnerKey(portfolio.id) !== undefined || shouldPreferBrokerInstance(current, portfolio, instance)))?.id ?? scopedId;
  };

  let nextConfig = config;
  const accountIds = new Set<string>();
  for (const account of brokerAccounts) {
    if (account.accountId) {
      accountIds.add(account.accountId);
    }
  }
  for (const position of positions) {
    if (position.accountId) {
      accountIds.add(position.accountId);
    }
  }

  const portfolioIds: string[] = [];
  const claimedPortfolioIds = new Map<string, string>();
  const takenOverPortfolioIds = new Set<string>();
  // Portfolios a signed-in profile holds: this profile writes nothing there.
  const heldElsewhere = new Set<string>();
  const claimPortfolio = (portfolioId: string, name: string, currency: string, accountId: string | undefined) => {
    const ensured = ensureBrokerPortfolio(
      nextConfig,
      instance,
      portfolioId,
      name,
      currency,
      accountId,
      syncedAt,
      portfolioBrokerId,
    );
    if (isHeldByOtherSignedInProfile(ensured, portfolioId, instance)) {
      heldElsewhere.add(portfolioId);
      return;
    }
    nextConfig = ensured;
    const before = config.portfolios.find(({ id }) => id === portfolioId);
    const after = ensured.portfolios.find(({ id }) => id === portfolioId);
    if (isSignedInBrokerProfile(instance) && before && before.brokerInstanceId !== instance.id && after?.brokerInstanceId === instance.id) {
      takenOverPortfolioIds.add(portfolioId);
    }
    const ownedId = cloudAccountId && brokerPortfolioCloudOwnerKey(portfolioId) === undefined
      ? signedInBrokerPortfolioId(instance.id, cloudAccountId, accountId) : portfolioId;
    if (ownedId !== portfolioId) {
      claimedPortfolioIds.set(portfolioId, ownedId);
      nextConfig = { ...ensured, portfolios: ensured.portfolios.map((portfolio) =>
        portfolio.id === portfolioId ? { ...portfolio, id: ownedId } : portfolio) };
    }
    portfolioIds.push(ownedId);
  };
  if (accountIds.size > 0) {
    for (const accountId of accountIds) {
      const portfolioId = resolvePortfolioId(nextConfig, accountId);
      const account = accountMetadata.get(accountId);
      claimPortfolio(portfolioId, account?.name || accountId, account?.currency || "USD", accountId);
    }
  } else if (heldUnderOwnNumber.size === 0 && excluded.size === 0) {
    const defaultAccount = brokerAccounts[0];
    const portfolioId = resolvePortfolioId(nextConfig, defaultAccount?.accountId);
    const fallbackName = defaultAccount?.name || defaultAccount?.accountId || instance.label || broker.name;
    claimPortfolio(portfolioId, fallbackName, defaultAccount?.currency || "USD", defaultAccount?.accountId);
  }

  const currentPortfolioIds = new Set(portfolioIds);
  // The portfolios of the accounts left out, also once Brokers removed them
  // from the config: what any sync of those accounts put there goes.
  const leftOutPortfolioIds = new Set([
    ...excludedAccountPortfolioIds(workingConfig, instance),
    ...[...excluded].flatMap((accountId) => {
      const portfolioId = cloudAccountId ? signedInBrokerPortfolioId(instance.id, cloudAccountId, accountId) : buildBrokerPortfolioId(instance.id, accountId);
      const owner = config.portfolios.find((portfolio) => portfolio.id === portfolioId)?.brokerInstanceId;
      return !owner || owner === instance.id ? [portfolioId] : [];
    }),
  ]);
  const brokerPortfolioIds = new Set([
    ...workingConfig.portfolios
      .filter((portfolio) => portfolio.brokerInstanceId === instance.id)
      .map((portfolio) => portfolio.id),
    ...portfolioIds,
    ...claimedPortfolioIds.keys(),
    ...leftOutPortfolioIds,
  ]);
  const clearedPortfolioIds = new Set([...currentPortfolioIds, ...claimedPortfolioIds.keys(), ...leftOutPortfolioIds]);

  const retainedPortfolioIds = new Set([...currentPortfolioIds, ...config.portfolios.filter((portfolio) => outsideAccount?.(portfolio)).map(({ id }) => id)]);
  nextConfig = removeStaleBrokerPortfolios(nextConfig, instance.id, retainedPortfolioIds);
  nextConfig = await maybePersistResolvedBrokerConfig(nextConfig, instance, broker);
  throwIfBrokerImportCancelled(signal);
  nextConfig = markBrokerInstanceSynced(nextConfig, instance.id, syncedAt);
  const syncedConfig = nextConfig;

  // What the sync does to the tickers, given them: it runs on the tickers it
  // read, and again on the live ones when it commits after the broker answered.
  const writeTickers = (source: ReadonlyMap<string, TickerRecord>, liveConfig?: BrokerSyncCommitTarget["config"]) => {
    const tickers = new Map(source);
    // Only a portfolio and a profile gone everywhere this device knows of make a leftover.
    const known = knownBrokerHoldings(config, syncedConfig, ...(liveConfig ? [liveConfig] : []));
    const cleanedTickers = new Map<string, TickerRecord>();
    for (const ticker of tickers.values()) {
      const cleared = clearBrokerInstanceTickerData(
        ticker, instance.id, brokerPortfolioIds, takenOverPortfolioIds, clearedPortfolioIds, outsideAccount,
      );
      const cleaned = clearLeftoverBrokerHoldings(cleared ?? ticker, known) ?? cleared ?? ticker;
      const { metadata } = cleaned;
      const cleanedTicker = metadata.portfolios.some((id) => claimedPortfolioIds.has(id))
        || metadata.positions.some(({ portfolio }) => claimedPortfolioIds.has(portfolio)) ? {
          ...cleaned,
          metadata: {
            ...metadata,
            portfolios: [...new Set(metadata.portfolios.map((id) => claimedPortfolioIds.get(id) ?? id))],
            positions: metadata.positions.map((position) => {
              const portfolio = claimedPortfolioIds.get(position.portfolio);
              return portfolio ? { ...position, portfolio } : position;
            }),
          },
        } : cleaned;
      if (cleanedTicker === ticker) continue;
      tickers.set(cleanedTicker.metadata.ticker, cleanedTicker);
      cleanedTickers.set(cleanedTicker.metadata.ticker, cleanedTicker);
    }

    const addedTickers = new Map<string, TickerRecord>();
    const updatedTickers = new Map<string, TickerRecord>();

    for (const position of positions) {
      throwIfBrokerImportCancelled(signal);
      const portfolioId = resolvePortfolioId(syncedConfig, position.accountId);
      if (heldElsewhere.has(portfolioId)) continue;
      const { ticker, created } = upsertBrokerPositionTicker({
        tickers,
        instance,
        portfolioId,
        position,
      });
      if (created) {
        addedTickers.set(position.ticker, ticker);
      } else {
        cleanedTickers.delete(ticker.metadata.ticker);
        if (!addedTickers.has(position.ticker)) {
          updatedTickers.set(position.ticker, ticker);
        }
      }

      tickers.set(position.ticker, ticker);
      if (addedTickers.has(position.ticker)) {
        addedTickers.set(position.ticker, ticker);
      } else {
        updatedTickers.set(position.ticker, ticker);
      }
    }

    for (const ticker of cleanedTickers.values()) {
      if (!addedTickers.has(ticker.metadata.ticker) && !updatedTickers.has(ticker.metadata.ticker)) {
        updatedTickers.set(ticker.metadata.ticker, ticker);
      }
    }
    return { tickers, addedTickers: [...addedTickers.values()], updatedTickers: [...updatedTickers.values()] };
  };

  let written = writeTickers(tickers);
  let committed = false;
  const rebase = (onto: BrokerSyncCommitTarget) => {
    if (!committed) written = writeTickers(onto.tickers, onto.config);
  };
  const commit = async () => {
    if (committed) return;
    throwIfBrokerImportCancelled(signal);
    if (resources) {
      persistBrokerAccounts(resources, instance, broker, brokerAccounts, cloudAccountId);
    }
    await Promise.all([...written.addedTickers, ...written.updatedTickers].map((ticker) => (
      tickerRepository.saveTicker(ticker)
    )));
    committed = true;
  };

  if (!deferPersistence) {
    await commit();
  }

  return {
    config: nextConfig,
    get tickers() { return written.tickers; },
    brokerAccounts,
    positions,
    portfolioIds,
    get addedTickers() { return written.addedTickers; },
    get updatedTickers() { return written.updatedTickers; },
    rebase,
    commit,
  };
}

export async function syncBrokerInstances({
  config,
  brokers,
  tickerRepository,
  existingTickers,
  resources,
  deferPersistence = false,
  onResult,
}: SyncBrokerInstancesArgs): Promise<SyncBrokerInstancesResult> {
  let nextConfig = config;
  let nextTickers = new Map(existingTickers);
  const results: SyncBrokerInstanceResult[] = [];
  const errors: SyncBrokerInstancesResult["errors"] = [];

  for (const instance of config.brokerInstances) {
    if (instance.enabled === false) continue;

    const previousConfig = nextConfig;
    try {
      const result = await syncBrokerInstance({
        config: previousConfig,
        instanceId: instance.id,
        brokers,
        tickerRepository,
        existingTickers: nextTickers,
        resources,
        deferPersistence,
      });

      nextConfig = result.config;
      nextTickers = result.tickers;
      results.push(result);
      await onResult?.(result, instance, previousConfig);
    } catch (error) {
      errors.push({ instanceId: instance.id, error });
    }
  }

  return {
    config: nextConfig,
    tickers: nextTickers,
    results,
    errors,
  };
}
