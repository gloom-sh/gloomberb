import { getVerifiedCloudSession } from "../api-client/verified-session";
import { logFailure } from "../utils/log-failure";
import type { AppResourceStorePort, AppTickerRepositoryPort } from "../core/app-service-ports";
import { t } from "../i18n";
import { persistBrokerAccounts } from "./account-cache";
import type { BrokerAdapter, BrokerPosition } from "../types/broker";
import type { AppConfig, BrokerInstanceConfig } from "../types/config";
import type { BrokerAccount } from "../types/trading";
import type { Portfolio, TickerRecord } from "../types/ticker";
import { buildBrokerPortfolioId, getBrokerInstance } from "../utils/broker-instances";
import { excludedAccountIds } from "./account-choice";
import {
  accountsHeldUnderOwnNumber,
  clearBrokerInstanceTickerData,
  clearLeftoverBrokerHoldings,
  ensureBrokerPortfolio,
  excludedAccountPortfolioIds,
  findReusableBrokerPortfolioId,
  findSignedInHolder,
  handPortfolioTo,
  hasBrokerPositions,
  isFlexProfile,
  isHeldByOtherSignedInProfile,
  keepsCloudPlace,
  knownBrokerHoldings,
  placeChangeOnRemoval,
  removeStaleBrokerPortfolios,
  resolvePortfolioBrokerId,
} from "./broker-portfolio-sync";
import { readSignIn as readCloudSignIn, signInCovers } from "./signed-in/ended";
import { assertBrokerAccountOwner, isSignedInBrokerProfile, signedInBrokerId } from "./signed-in/profile";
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
  deferPersistence?: boolean;
  /** Cloud account owning a signed-in broker sync; defaults to the active verified session. */
  cloudAccountId?: string;
  /** What is known of a broker's sign-in, asked only when a Flex sync meets a portfolio one holds. */
  readSignIn?: typeof readCloudSignIn;
}

/** A sync that wrote nothing for a reason the user can act on; its message says which. */
export class BrokerHoldingsKeptError extends Error {
  /** `accounts` are those the broker reported: the profile covers them, though it wrote none. */
  constructor(message: string, readonly accounts: BrokerAccount[] = []) {
    super(message);
  }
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
  /** Why accounts it reported were left as they are, when only the user can change that. */
  keptReason: string | null;
  addedTickers: TickerRecord[];
  updatedTickers: TickerRecord[];
  /**
   * Carries the sync onto the app as it is now, which may be seconds after the sync read it, so what
   * changed while the broker answered (a pull from another device, an edit) stays; `tickers`, `addedTickers` and `updatedTickers`
   * then hold the sync over it, and `config` has any portfolio a sign-in synced meanwhile as it is now.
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

/** Whether the account's own figures say it holds cash and nothing else. */
function holdsOnlyCash(account: BrokerAccount | undefined): boolean {
  if (!account) return false;
  if (account.grossPositionValue === 0) return true;
  const { netLiquidation, totalCashValue } = account;
  return typeof netLiquidation === "number" && typeof totalCashValue === "number"
    && Math.abs(netLiquidation - totalCashValue) <= Math.max(1, Math.abs(netLiquidation) * 0.001);
}

/**
 * Sorts out the portfolios a Flex statement reports while a signed-in profile holds them: it takes one
 * over once that sign-in has ended, and leaves the rest exactly as they are.
 */
async function resolveSignedInHoldings({
  config, instance, portfolioBrokerId, tickers, accountIds, accounts, positions, readSignIn,
}: {
  config: AppConfig;
  instance: BrokerInstanceConfig;
  portfolioBrokerId: string;
  tickers: ReadonlyMap<string, TickerRecord>;
  accountIds: ReadonlySet<string>;
  accounts: readonly BrokerAccount[];
  positions: readonly BrokerPosition[];
  readSignIn: typeof readCloudSignIn;
}): Promise<{ held: Set<string>; handedOver: Set<string>; reason: string | null }> {
  const held = new Set<string>();
  const handedOver = new Set<string>();
  /** The portfolios that stay as they are until the user acts, by what to do. */
  const kept = new Map<string, string[]>();
  const reads = new Map<string, ReturnType<typeof readCloudSignIn>>();
  for (const accountId of accountIds) {
    const portfolioId = findReusableBrokerPortfolioId(config, instance, accountId, portfolioBrokerId);
    const portfolio = config.portfolios.find((entry) => entry.id === portfolioId);
    const holder = findSignedInHolder(config, tickers.values(), portfolioId);
    if (!portfolio || !holder) continue;
    held.add(portfolioId);
    const keep = (reason: string) => { kept.set(reason, [...kept.get(reason) ?? [], portfolio.name]); };
    const brokerId = signedInBrokerId(holder);
    const reading = reads.get(brokerId) ?? readSignIn(brokerId);
    reads.set(brokerId, reading);
    const read = await reading;
    // Not known yet: the next sync may tell.
    if (!read) continue;
    /** For advice to remove the sign-in, where that alone would take the portfolio off the user's other devices, or upload it. */
    const removeSafely = (advice: string) => (placeChangeOnRemoval(config, portfolio, holder, instance)
      ? `${advice} ${t("If you remove it, first change Account data in this profile, so that the portfolio stays where it is kept now.")}`
      : advice);
    if (read === "unverified-email") {
      keep(removeSafely(t("A broker sign-in still holds these positions, so Flex did not update them. Verify your email, or remove that sign-in in Brokers, then sync again.")));
      continue;
    }
    if (read === "signed-out") {
      keep(removeSafely(t("A broker sign-in still holds these positions, so Flex did not update them. Sign in to Gloom, or remove that sign-in in Brokers, then sync again.")));
      continue;
    }
    // It may be live for the Gloom account it belongs to, which this one cannot tell.
    if (!signInCovers(read, portfolio, accountId)) {
      keep(removeSafely(t("The broker sign-in that holds these positions is not connected to this Gloom account, so Flex did not update them. Remove that sign-in in Brokers, or use the Gloom account it belongs to, then sync again.")));
      continue;
    }
    if (!read.ended) continue;
    if (!keepsCloudPlace(config, portfolio, instance)) {
      keep(t("The account's portfolio is not kept where this profile keeps its data. Edit the profile and change Account data to take it over."));
      continue;
    }
    // A query without its positions section reports the account and nothing in it; one without the
    // section's account field reports positions that could be any account's.
    const unnamed = positions.some((position) => !position.accountId);
    if (!positions.some((position) => position.accountId === accountId)
      && hasBrokerPositions(tickers.values(), portfolioId)
      && (unnamed || !holdsOnlyCash(accounts.find((account) => account.accountId === accountId)))) {
      keep(unnamed
        ? t("The Flex statement's positions name no account, so your last holdings were kept. Add Account ID to Open Positions in the query.")
        : t("The Flex statement lists no positions, so your last holdings were kept. Add Open Positions to the query."));
      continue;
    }
    held.delete(portfolioId);
    handedOver.add(portfolioId);
  }
  const reasons = [...kept].map(([reason, names]) => (accountIds.size > 1 ? `${names.join(", ")}: ${reason}` : reason));
  return { held, handedOver, reason: reasons.join(" ") || null };
}

/**
 * The portfolios a sign-in took or synced, here or in a pull, since a Flex sync read them in `base`:
 * what it wrote is newer than the statement, and stays as it is.
 */
function signedInSince(base: AppConfig, live: BrokerSyncCommitTarget): Portfolio[] {
  return live.config.portfolios.filter((portfolio) => {
    const before = base.portfolios.find((entry) => entry.id === portfolio.id);
    return !!before
      && (before.lastSyncedAt !== portfolio.lastSyncedAt || before.brokerInstanceId !== portfolio.brokerInstanceId)
      && !!findSignedInHolder(live.config, live.tickers.values(), portfolio.id);
  });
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
  deferPersistence = false,
  cloudAccountId,
  readSignIn = readCloudSignIn,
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

  const ownerAccountId = isSignedInBrokerProfile(instance)
    ? (cloudAccountId ?? getVerifiedCloudSession()?.accountId ?? undefined)
    : undefined;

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

  if (ownerAccountId) assertBrokerAccountOwner(brokerAccounts, ownerAccountId);
  // A statement names its accounts even when they hold nothing: one without any is a failed read, not
  // accounts that closed.
  if (isFlexProfile(instance) && brokerAccounts.length === 0 && positions.length === 0) {
    throw new BrokerHoldingsKeptError(t("The Flex statement lists no accounts, so nothing was changed. Check the query at your broker."));
  }

  // An account the user left out of the profile gets no portfolio and no
  // positions, whatever the broker still reports for it.
  const excluded = excludedAccountIds(instance);
  if (excluded.size > 0) {
    brokerAccounts = brokerAccounts.filter((account) => !excluded.has(account.accountId));
    positions = positions.filter((position) => !position.accountId || !excluded.has(position.accountId));
  }

  // An account another profile holds under its own number stays with it.
  const heldUnderOwnNumber = accountsHeldUnderOwnNumber(config, instance, brokerAccounts);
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

  const signedInHoldings = isFlexProfile(instance)
    ? await resolveSignedInHoldings({
      config, instance, portfolioBrokerId, tickers, accountIds, accounts: brokerAccounts, positions, readSignIn,
    })
    : null;
  throwIfBrokerImportCancelled(signal);

  const portfolioIds: string[] = [];
  // Portfolios a signed-in profile holds: this profile writes nothing there.
  const heldElsewhere = new Set<string>(signedInHoldings?.held);
  const claimPortfolio = (portfolioId: string, name: string, currency: string, accountId: string | undefined) => {
    if (heldElsewhere.has(portfolioId)) return;
    const ensured = ensureBrokerPortfolio(
      signedInHoldings?.handedOver.has(portfolioId) ? handPortfolioTo(nextConfig, portfolioId, instance) : nextConfig,
      instance,
      portfolioId,
      name,
      currency,
      accountId,
      syncedAt,
      portfolioBrokerId,
      ownerAccountId,
    );
    if (isHeldByOtherSignedInProfile(ensured, portfolioId, instance)) {
      heldElsewhere.add(portfolioId);
      return;
    }
    nextConfig = ensured;
    portfolioIds.push(portfolioId);
  };
  if (accountIds.size > 0) {
    for (const accountId of accountIds) {
      const portfolioId = findReusableBrokerPortfolioId(nextConfig, instance, accountId, portfolioBrokerId);
      const account = accountMetadata.get(accountId);
      claimPortfolio(portfolioId, account?.name || accountId, account?.currency || "USD", accountId);
    }
  } else if (heldUnderOwnNumber.size === 0 && excluded.size === 0) {
    const defaultAccount = brokerAccounts[0];
    const portfolioId = findReusableBrokerPortfolioId(nextConfig, instance, defaultAccount?.accountId, portfolioBrokerId);
    const fallbackName = defaultAccount?.name || defaultAccount?.accountId || instance.label || broker.name;
    claimPortfolio(portfolioId, fallbackName, defaultAccount?.currency || "USD", defaultAccount?.accountId);
  }

  if (signedInHoldings?.reason && portfolioIds.length === 0) {
    throw new BrokerHoldingsKeptError(signedInHoldings.reason, brokerAccounts);
  }

  const currentPortfolioIds = new Set(portfolioIds);
  // The portfolios of the accounts left out, also once Brokers removed them
  // from the config: what any sync of those accounts put there goes.
  const leftOutPortfolioIds = new Set([
    ...excludedAccountPortfolioIds(config, instance),
    ...[...excluded].flatMap((accountId) => {
      const portfolioId = buildBrokerPortfolioId(instance.id, accountId);
      const owner = config.portfolios.find((portfolio) => portfolio.id === portfolioId)?.brokerInstanceId;
      return !owner || owner === instance.id ? [portfolioId] : [];
    }),
  ]);
  const brokerPortfolioIds = new Set([
    ...config.portfolios
      .filter((portfolio) => portfolio.brokerInstanceId === instance.id && !heldElsewhere.has(portfolio.id))
      .map((portfolio) => portfolio.id),
    ...portfolioIds,
    ...leftOutPortfolioIds,
  ]);
  const clearedPortfolioIds = leftOutPortfolioIds.size > 0
    ? new Set([...currentPortfolioIds, ...leftOutPortfolioIds])
    : currentPortfolioIds;

  // A portfolio a signed-in profile took from another (a Flex account now
  // signed in), or Flex took from a sign-in that ended, drops that profile's
  // positions, so nothing it no longer reports lingers. Other take-overs, such
  // as Gateway over Flex, keep them.
  const takenOverPortfolioIds = signedInHoldings?.handedOver ?? new Set(isSignedInBrokerProfile(instance)
    ? portfolioIds.filter((portfolioId) => {
      const before = config.portfolios.find((portfolio) => portfolio.id === portfolioId)?.brokerInstanceId;
      const after = nextConfig.portfolios.find((portfolio) => portfolio.id === portfolioId)?.brokerInstanceId;
      return !!before && before !== instance.id && after === instance.id;
    })
    : []);

  nextConfig = removeStaleBrokerPortfolios(nextConfig, instance.id, new Set([...currentPortfolioIds, ...heldElsewhere]));
  nextConfig = await maybePersistResolvedBrokerConfig(nextConfig, instance, broker);
  throwIfBrokerImportCancelled(signal);
  nextConfig = markBrokerInstanceSynced(nextConfig, instance.id, syncedAt);
  const syncedConfig = nextConfig;

  // What the sync does to the tickers, given them: it runs on the tickers it
  // read, and again on the live ones when it commits after the broker answered.
  const writeTickers = (
    source: ReadonlyMap<string, TickerRecord>,
    liveConfig?: BrokerSyncCommitTarget["config"],
    keptLive: ReadonlySet<string> = new Set(),
  ) => {
    const notKept = (portfolioIds: ReadonlySet<string>) => new Set([...portfolioIds].filter((id) => !keptLive.has(id)));
    const ownIds = notKept(brokerPortfolioIds);
    const takenOverIds = notKept(takenOverPortfolioIds);
    const clearedIds = notKept(clearedPortfolioIds);
    const tickers = new Map(source);
    // Only a portfolio and a profile gone everywhere this device knows of make a leftover.
    const known = knownBrokerHoldings(config, syncedConfig, ...(liveConfig ? [liveConfig] : []));
    const cleanedTickers = new Map<string, TickerRecord>();
    for (const ticker of tickers.values()) {
      const cleared = clearBrokerInstanceTickerData(
        ticker, instance.id, ownIds, takenOverIds, clearedIds,
      );
      const cleanedTicker = clearLeftoverBrokerHoldings(cleared ?? ticker, known) ?? cleared;
      if (!cleanedTicker) continue;
      tickers.set(cleanedTicker.metadata.ticker, cleanedTicker);
      cleanedTickers.set(cleanedTicker.metadata.ticker, cleanedTicker);
    }

    const addedTickers = new Map<string, TickerRecord>();
    const updatedTickers = new Map<string, TickerRecord>();

    for (const position of positions) {
      throwIfBrokerImportCancelled(signal);
      const portfolioId = findReusableBrokerPortfolioId(syncedConfig, instance, position.accountId, portfolioBrokerId);
      if (heldElsewhere.has(portfolioId) || keptLive.has(portfolioId)) continue;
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
    if (committed) return;
    const kept = new Map((isFlexProfile(instance) ? signedInSince(config, onto) : []).map((portfolio) => [portfolio.id, portfolio]));
    written = writeTickers(onto.tickers, onto.config, new Set(kept.keys()));
    const others = (portfolios: Portfolio[]) => portfolios.filter((portfolio) => !kept.has(portfolio.id));
    nextConfig = kept.size === 0 ? syncedConfig : {
      ...syncedConfig,
      portfolios: rebaseEntriesById(
        config.portfolios.map((portfolio) => kept.get(portfolio.id) ?? portfolio), others(config.portfolios), others(syncedConfig.portfolios),
      ),
    };
  };
  const commit = async () => {
    if (committed) return;
    throwIfBrokerImportCancelled(signal);
    if (resources) {
      persistBrokerAccounts(resources, instance, broker, brokerAccounts);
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
    get config() { return nextConfig; },
    get tickers() { return written.tickers; },
    brokerAccounts,
    positions,
    portfolioIds,
    keptReason: signedInHoldings?.reason ?? null,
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

      results.push(result);
      try {
        await onResult?.(result, instance, previousConfig);
      } finally {
        // Read once it is through: committing may have rebased both.
        nextConfig = result.config;
        nextTickers = result.tickers;
      }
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
