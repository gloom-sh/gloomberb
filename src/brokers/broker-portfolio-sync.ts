import type { BrokerAdapter } from "../types/broker";
import type { AppConfig, BrokerInstanceConfig } from "../types/config";
import type { Portfolio, TickerPosition, TickerRecord } from "../types/ticker";
import type { BrokerAccount } from "../types/trading";
import { buildBrokerPortfolioId, getBrokerInstance, isBrokerPortfolioId } from "../utils/broker-instances";
import { isLocalOnlyPortfolio, localOnlyScope } from "../sync/local-only";
import { includedBrokerAccounts, isExcludedAccount } from "./account-choice";
import { isSignedInBrokerProfile, SIGNED_IN_BROKER_TYPE, signedInBrokerId } from "./signed-in/profile";

/** The broker a profile's portfolios belong to. */
export function resolvePortfolioBrokerId(instance: BrokerInstanceConfig, adapter?: BrokerAdapter | null): string {
  return adapter?.portfolioBrokerId?.(instance) ?? instance.brokerType;
}

function getInstanceMode(instance: BrokerInstanceConfig): string {
  return typeof instance.connectionMode === "string"
    ? instance.connectionMode
    : typeof instance.config.connectionMode === "string"
      ? instance.config.connectionMode
      : "";
}

/** A profile that reads the broker's end-of-day Flex statement. */
export function isFlexProfile(instance: BrokerInstanceConfig): boolean {
  return getInstanceMode(instance) === "flex";
}

function findBrokerInstanceMode(config: AppConfig, instanceId: string | undefined): string {
  const instance = config.brokerInstances.find((entry) => entry.id === instanceId);
  return instance ? getInstanceMode(instance) : "";
}

/**
 * Whether `next` takes the portfolio over: a live Gateway beats anything else, signing in replaces a
 * Flex statement, and a portfolio whose profile is gone goes to whoever syncs it. A Flex statement
 * takes one from a sign-in only once that has ended (`handPortfolioTo`).
 */
function shouldPreferBrokerInstance(config: AppConfig, current: Portfolio, next: BrokerInstanceConfig): boolean {
  if (current.brokerInstanceId === next.id) return false;
  if (!getBrokerInstance(config.brokerInstances, current.brokerInstanceId)) return true;
  const currentMode = findBrokerInstanceMode(config, current.brokerInstanceId);
  const nextMode = getInstanceMode(next);
  if (nextMode === "gateway" && currentMode !== "gateway") return true;
  return isSignedInBrokerProfile(next) && currentMode === "flex";
}

/** Whether a signed-in profile other than `instance` holds the portfolio. */
export function isHeldByOtherSignedInProfile(
  config: AppConfig,
  portfolioId: string,
  instance: BrokerInstanceConfig,
): boolean {
  const ownerId = config.portfolios.find((portfolio) => portfolio.id === portfolioId)?.brokerInstanceId;
  const owner = getBrokerInstance(config.brokerInstances, ownerId);
  return !!owner && owner.id !== instance.id && isSignedInBrokerProfile(owner);
}

/** Whether a broker wrote positions into the portfolio, by any of its profiles or one kind of them. */
export function hasBrokerPositions(tickers: Iterable<TickerRecord>, portfolioId: string, brokerType?: string): boolean {
  for (const ticker of tickers) {
    if (ticker.metadata.positions.some((position) => position.portfolio === portfolioId
      && (brokerType ? position.broker === brokerType : position.broker !== "manual"))) return true;
  }
  return false;
}

/**
 * The signed-in profile that holds the portfolio a Flex profile is about to write. A link here to a
 * sign-in or a Gateway settles it, and so does the id of a pulled one made for a sign-in. Flex linked
 * here, or named by the id, may have lost it to a sign-in on another device since: its positions tell.
 */
export function findSignedInHolder(
  config: Pick<AppConfig, "portfolios" | "brokerInstances">,
  tickers: Iterable<TickerRecord>,
  portfolioId: string,
): BrokerInstanceConfig | null {
  const portfolio = config.portfolios.find((entry) => entry.id === portfolioId);
  if (!portfolio) return null;
  const linked = getBrokerInstance(config.brokerInstances, portfolio.brokerInstanceId);
  if (linked && !isFlexProfile(linked)) return isSignedInBrokerProfile(linked) ? linked : null;
  const maker = portfolio.brokerInstanceId ? null : getBrokerInstance(config.brokerInstances, brokerInstanceIdOfPortfolio(portfolioId));
  if (maker && isSignedInBrokerProfile(maker)) return maker;
  if (!hasBrokerPositions(tickers, portfolioId, SIGNED_IN_BROKER_TYPE)) return null;
  return config.brokerInstances.find((entry) => (
    isSignedInBrokerProfile(entry) && signedInBrokerId(entry) === portfolio.brokerId
  )) ?? null;
}

/** The config with the portfolio held by `instance`, all else about it kept. */
export function handPortfolioTo(config: AppConfig, portfolioId: string, instance: BrokerInstanceConfig): AppConfig {
  return {
    ...config,
    portfolios: config.portfolios.map((portfolio) => {
      if (portfolio.id !== portfolioId) return portfolio;
      const { cloudAccountId: _owner, ...rest } = portfolio;
      return { ...rest, brokerInstanceId: instance.id };
    }),
  };
}

/**
 * Whether the portfolio stays where it is once `instance` holds it, in Gloom Cloud or on this device
 * only: leaving the cloud deletes it on the user's other devices, and joining it uploads it.
 */
export function keepsCloudPlace(config: AppConfig, portfolio: Portfolio, instance: BrokerInstanceConfig): boolean {
  const scope = localOnlyScope(config);
  return !scope || isLocalOnlyPortfolio(portfolio, scope)
    === isLocalOnlyPortfolio({ ...portfolio, brokerInstanceId: instance.id }, { ...scope, portfolioIds: new Set() });
}

/**
 * The accounts `instance` reports that another enabled profile already holds under the account's own
 * number, such as IBKR U1234567 synced on this device and linked through SnapTrade as well.
 */
export function accountsHeldUnderOwnNumber(
  config: AppConfig,
  instance: BrokerInstanceConfig,
  accounts: readonly BrokerAccount[],
): Set<string> {
  const held = new Set(config.portfolios.flatMap((portfolio) => {
    if (!portfolio.brokerAccountId || portfolio.brokerInstanceId === instance.id) return [];
    const owner = getBrokerInstance(config.brokerInstances, portfolio.brokerInstanceId);
    return owner && owner.enabled !== false ? [portfolio.brokerAccountId.trim().toUpperCase()] : [];
  }));
  return new Set(accounts.flatMap((account) => {
    const number = account.brokerageAccountId?.trim().toUpperCase();
    return number && held.has(number) ? [account.accountId] : [];
  }));
}

/**
 * The accounts of `instance` to list: without those the user left out of the profile, and without
 * those another enabled profile holds under their own number (`accountsHeldUnderOwnNumber`), so an account linked twice appears once wherever accounts are chosen or shown.
 */
export function accountsShownFor(
  config: AppConfig,
  instance: BrokerInstanceConfig,
  accounts: BrokerAccount[],
): BrokerAccount[] {
  const included = includedBrokerAccounts(instance, accounts);
  const held = accountsHeldUnderOwnNumber(config, instance, included);
  return held.size ? included.filter((account) => !held.has(account.accountId)) : included;
}

/** The portfolios `instance` holds for accounts the user left out of it. */
export function excludedAccountPortfolioIds(config: Pick<AppConfig, "portfolios">, instance: BrokerInstanceConfig): Set<string> {
  if (!instance.excludedAccounts?.length) return new Set();
  return new Set(config.portfolios.flatMap((portfolio) =>
    portfolio.brokerInstanceId === instance.id && isExcludedAccount(instance, portfolio.brokerAccountId) ? [portfolio.id] : []));
}

/**
 * The config without the portfolios of accounts the user left out of the
 * profile, so they go as soon as the choice is saved, before its next sync.
 */
export function withoutExcludedAccountPortfolios<T extends Pick<AppConfig, "portfolios" | "brokerInstances">>(config: T, instanceId: string): T {
  const instance = getBrokerInstance(config.brokerInstances, instanceId);
  const leftOut = instance ? excludedAccountPortfolioIds(config, instance) : new Set<string>();
  return leftOut.size > 0 ? { ...config, portfolios: config.portfolios.filter((portfolio) => !leftOut.has(portfolio.id)) } : config;
}

/**
 * Where a portfolio ends up if `holder` keeps it once `removed` is gone, when that is not where it is now:
 * on this device only, which deletes it on the user's others, or in Gloom Cloud, which uploads it.
 */
export function placeChangeOnRemoval(
  config: Pick<AppConfig, "brokerInstances">,
  portfolio: Portfolio,
  removed: BrokerInstanceConfig,
  holder: BrokerInstanceConfig,
): "device" | "cloud" | null {
  const isLocalOnly = (brokerInstances: BrokerInstanceConfig[], entry: Portfolio) => (
    localOnlyScope({ brokerInstances, portfolios: [entry] })?.portfolioIds.has(entry.id) ?? false
  );
  const before = isLocalOnly(config.brokerInstances, portfolio);
  const after = isLocalOnly(config.brokerInstances.filter((entry) => entry.id !== removed.id), { ...portfolio, brokerInstanceId: holder.id });
  return before === after ? null : after ? "device" : "cloud";
}

/**
 * Who keeps a portfolio when the profile holding it is removed: another enabled profile of the same
 * broker that syncs the same account, one that leaves it where it is kept before one that does not.
 */
function findPortfolioHeir(
  { config, tickers, brokerAccounts }: BrokerRemovalState,
  removed: BrokerInstanceConfig,
  portfolio: Portfolio,
  accountId: string | undefined,
  brokers: BrokerAdapters,
): BrokerInstanceConfig | null {
  if (!accountId) return null;
  const brokerId = portfolio.brokerId ?? resolvePortfolioBrokerId(removed, brokers.get(removed.brokerType));
  const syncsAccount = (candidate: BrokerInstanceConfig) =>
    (brokerAccounts[candidate.id] ?? []).some((account) => account.accountId === accountId)
    || [...tickers.values()].some((ticker) => ticker.metadata.positions.some((position) =>
      position.brokerInstanceId === candidate.id && position.brokerAccountId === accountId));
  const candidates = config.brokerInstances.filter((candidate) =>
    candidate.id !== removed.id
    && candidate.enabled !== false
    && (isSignedInBrokerProfile(removed) || isSignedInBrokerProfile(candidate))
    && resolvePortfolioBrokerId(candidate, brokers.get(candidate.brokerType)) === brokerId
    && syncsAccount(candidate)
  );
  return candidates.find((candidate) => !placeChangeOnRemoval(config, portfolio, removed, candidate)) ?? candidates[0] ?? null;
}

/** A position its profile left behind, as another device's sync of it reads: no profile, account or contract of its own. */
export function withoutBrokerIdentity(position: TickerPosition): TickerPosition {
  const { brokerInstanceId: _profile, brokerAccountId: _account, brokerContractId: _contract, brokerContractIdentity: _identity, ...rest } = position;
  return rest;
}

/** The adapters by broker type, from the registry or a pane's own lookup. */
interface BrokerAdapters {
  get(brokerType: string): BrokerAdapter | null | undefined;
}

interface BrokerRemovalState {
  config: AppConfig;
  tickers: ReadonlyMap<string, TickerRecord>;
  brokerAccounts: Readonly<Record<string, readonly BrokerAccount[]>>;
}

/** A portfolio that outlasts a removed profile, as `holder` keeps it. */
interface KeptBrokerPortfolio {
  portfolio: Portfolio;
  holder: BrokerInstanceConfig;
  placeChange: ReturnType<typeof placeChangeOnRemoval>;
}

export interface BrokerRemovalOutcome {
  kept: KeptBrokerPortfolio[];
  gone: Portfolio[];
}

/**
 * What removing a profile does to the portfolios it holds: which another profile keeps, and which go with it.
 * One whose place in Gloom Cloud or on this device changes is kept too. Refusing would protect nothing: the
 * other profile syncs the account into a portfolio of its own, in its own place, and this one would be lost.
 */
export function brokerRemovalOutcome(
  state: BrokerRemovalState,
  removed: BrokerInstanceConfig,
  brokers: BrokerAdapters,
): BrokerRemovalOutcome {
  const { config, tickers } = state;
  const kept: KeptBrokerPortfolio[] = [];
  const gone: Portfolio[] = [];
  for (const portfolio of config.portfolios) {
    const own = portfolio.brokerInstanceId === removed.id;
    const held = own || findSignedInHolder(config, tickers.values(), portfolio.id)?.id === removed.id;
    const makerId = brokerInstanceIdOfPortfolio(portfolio.id);
    const accountId = portfolio.brokerAccountId ?? (makerId ? accountIdInPortfolioId(portfolio.id, makerId) : undefined);
    const holder = (own ? null : getBrokerInstance(config.brokerInstances, portfolio.brokerInstanceId))
      ?? (held ? findPortfolioHeir(state, removed, portfolio, accountId, brokers) : null);
    if (!holder) {
      if (own) gone.push(portfolio);
      continue;
    }
    const placeChange = placeChangeOnRemoval(config, portfolio, removed, holder);
    if (held || placeChange) kept.push({ portfolio: { ...portfolio, brokerInstanceId: holder.id, brokerAccountId: accountId }, holder, placeChange });
  }
  return { kept, gone };
}

function updateBrokerPortfolioSource(
  config: AppConfig,
  portfolio: Portfolio,
  instance: BrokerInstanceConfig,
  brokerId: string,
  brokerAccountId?: string,
  syncedAt?: number,
  cloudAccountId?: string,
): Portfolio {
  const lastSyncedAt = syncedAt ?? portfolio.lastSyncedAt;
  const prefer = shouldPreferBrokerInstance(config, portfolio, instance);
  const nextInstanceId = prefer ? instance.id : portfolio.brokerInstanceId ?? instance.id;
  const nextCloudAccountId = nextInstanceId === instance.id
    ? (isSignedInBrokerProfile(instance) ? (cloudAccountId ?? portfolio.cloudAccountId) : undefined)
    : portfolio.cloudAccountId;
  if (
    !prefer
    && portfolio.brokerId
    && portfolio.brokerAccountId
    && portfolio.brokerInstanceId
    && portfolio.lastSyncedAt === lastSyncedAt
    && portfolio.cloudAccountId === nextCloudAccountId
  ) {
    return portfolio;
  }

  const next: Portfolio = {
    ...portfolio,
    brokerId: portfolio.brokerId ?? brokerId,
    brokerInstanceId: nextInstanceId,
    brokerAccountId: portfolio.brokerAccountId ?? brokerAccountId,
    lastSyncedAt,
  };
  if (nextCloudAccountId) next.cloudAccountId = nextCloudAccountId;
  else delete next.cloudAccountId;
  return next;
}

export function ensureBrokerPortfolio(
  config: AppConfig,
  instance: BrokerInstanceConfig,
  portfolioId: string,
  name: string,
  currency: string,
  brokerAccountId?: string,
  syncedAt?: number,
  brokerId = instance.brokerType,
  cloudAccountId?: string,
): AppConfig {
  const existing = config.portfolios.find((portfolio) => portfolio.id === portfolioId);
  if (existing) {
    const updated = updateBrokerPortfolioSource(config, existing, instance, brokerId, brokerAccountId, syncedAt, cloudAccountId);
    return updated === existing
      ? config
      : {
        ...config,
        portfolios: config.portfolios.map((portfolio) => portfolio.id === portfolioId ? updated : portfolio),
      };
  }

  return {
    ...config,
    portfolios: [
      ...config.portfolios,
      {
        id: portfolioId,
        name,
        currency,
        brokerId,
        brokerInstanceId: instance.id,
        brokerAccountId,
        ...(isSignedInBrokerProfile(instance) && cloudAccountId ? { cloudAccountId } : {}),
        lastSyncedAt: syncedAt,
      },
    ],
  };
}

/**
 * The portfolio of the account, whichever profile it was made for. One pulled from another device
 * carries no account number: its id names it.
 */
export function findReusableBrokerPortfolioId(
  config: AppConfig,
  instance: BrokerInstanceConfig,
  accountId: string | undefined,
  brokerId = instance.brokerType,
): string {
  const ownId = buildBrokerPortfolioId(instance.id, accountId);
  if (!accountId) return ownId;
  const candidates = config.portfolios.filter((portfolio) => portfolio.brokerId === brokerId);
  const linked = candidates.find((portfolio) => portfolio.brokerAccountId === accountId);
  if (linked) return linked.id;
  if (candidates.some((portfolio) => portfolio.id === ownId)) return ownId;
  return candidates.find((portfolio) => !portfolio.brokerInstanceId && !portfolio.brokerAccountId
    && canReusePulledPortfolio(config, portfolio, accountId, instance))?.id ?? ownId;
}

function canReusePulledPortfolio(config: AppConfig, portfolio: Portfolio, accountId: string, instance: BrokerInstanceConfig): boolean {
  const makerId = brokerInstanceIdOfPortfolio(portfolio.id);
  if (!makerId || accountIdInPortfolioId(portfolio.id, makerId) !== accountId) return false;
  const maker = getBrokerInstance(config.brokerInstances, makerId);
  // Whether Flex may write it is settled when it syncs; a second portfolio of the account never helps.
  if (maker && isSignedInBrokerProfile(maker) && isFlexProfile(instance)) return true;
  // A live Gateway on another device keeps its own.
  if (maker && getInstanceMode(maker) === "gateway" && getInstanceMode(instance) !== "gateway") return false;
  return keepsCloudPlace(config, portfolio, instance);
}

export function removeStaleBrokerPortfolios(
  config: AppConfig,
  instanceId: string,
  currentPortfolioIds: Set<string>,
): AppConfig {
  const portfolios = config.portfolios.filter((portfolio) =>
    portfolio.brokerInstanceId !== instanceId || currentPortfolioIds.has(portfolio.id)
  );
  return portfolios.length === config.portfolios.length
    ? config
    : { ...config, portfolios };
}

export function clearBrokerInstanceTickerData(
  ticker: TickerRecord,
  instanceId: string,
  brokerPortfolioIds: Set<string>,
  /** Portfolios this profile just took over: whatever another profile imported there goes too. */
  takenOverPortfolioIds: ReadonlySet<string> = new Set(),
  /** Portfolios this sync writes. */
  syncedPortfolioIds: ReadonlySet<string> = new Set(),
): TickerRecord | null {
  const positions = ticker.metadata.positions.filter((position) =>
    position.brokerInstanceId !== instanceId
    && !(takenOverPortfolioIds.has(position.portfolio) && position.brokerInstanceId)
    && !(syncedPortfolioIds.has(position.portfolio) && !position.brokerInstanceId && position.broker !== "manual")
  );
  const remainingPositionPortfolios = new Set(positions.map((position) => position.portfolio));
  const portfolios = ticker.metadata.portfolios.filter((portfolioId) =>
    !brokerPortfolioIds.has(portfolioId) || remainingPositionPortfolios.has(portfolioId)
  );
  const brokerContracts = (ticker.metadata.broker_contracts ?? []).filter((contract) => contract.brokerInstanceId !== instanceId);

  if (
    positions.length === ticker.metadata.positions.length
    && portfolios.length === ticker.metadata.portfolios.length
    && brokerContracts.length === (ticker.metadata.broker_contracts ?? []).length
  ) {
    return null;
  }

  return {
    ...ticker,
    metadata: {
      ...ticker.metadata,
      positions,
      portfolios,
      broker_contracts: brokerContracts,
    },
  };
}

/** The profile a broker portfolio id was made for: `broker:<profile>:<account>`. */
export function brokerInstanceIdOfPortfolio(portfolioId: string): string | undefined {
  return isBrokerPortfolioId(portfolioId) ? portfolioId.split(":")[1] || undefined : undefined;
}

/** The broker portfolios and profiles that still exist somewhere this device knows of. */
export interface KnownBrokerHoldings {
  portfolioIds: ReadonlySet<string>;
  instanceIds: ReadonlySet<string>;
}

export function knownBrokerHoldings(
  ...sources: Array<{ portfolios?: ReadonlyArray<{ id: string }>; brokerInstances?: ReadonlyArray<{ id: string }> }>
): KnownBrokerHoldings {
  return {
    portfolioIds: new Set(sources.flatMap((source) => source.portfolios?.map((portfolio) => portfolio.id) ?? [])),
    instanceIds: new Set(sources.flatMap((source) => source.brokerInstances?.map((instance) => instance.id) ?? [])),
  };
}

/** A broker portfolio that is gone, along with the profile it was made for. */
function isGoneBrokerPortfolio(portfolioId: string, known: KnownBrokerHoldings): boolean {
  if (!isBrokerPortfolioId(portfolioId) || known.portfolioIds.has(portfolioId)) return false;
  const instanceId = brokerInstanceIdOfPortfolio(portfolioId);
  return !instanceId || !known.instanceIds.has(instanceId);
}

function isLeftoverBrokerPosition(position: TickerPosition, known: KnownBrokerHoldings): boolean {
  return isGoneBrokerPortfolio(position.portfolio, known)
    && !(position.brokerInstanceId && known.instanceIds.has(position.brokerInstanceId));
}

/**
 * The ticker without what removed broker profiles left on it: positions and links in portfolios that
 * are gone with their profile, and contracts of profiles that are gone.
 */
export function clearLeftoverBrokerHoldings(ticker: TickerRecord, known: KnownBrokerHoldings): TickerRecord | null {
  const { metadata } = ticker;
  const positions = metadata.positions.filter((position) => !isLeftoverBrokerPosition(position, known));
  const held = new Set(positions.map((position) => position.portfolio));
  const portfolios = metadata.portfolios.filter((portfolioId) => held.has(portfolioId) || !isGoneBrokerPortfolio(portfolioId, known));
  const contracts = metadata.broker_contracts ?? [];
  const brokerContracts = contracts.filter((contract) => !contract.brokerInstanceId || known.instanceIds.has(contract.brokerInstanceId));
  if (
    positions.length === metadata.positions.length
    && portfolios.length === metadata.portfolios.length
    && brokerContracts.length === contracts.length
  ) {
    return null;
  }
  return { ...ticker, metadata: { ...metadata, positions, portfolios, broker_contracts: brokerContracts } };
}

function inferBrokerAccountId(position: TickerPosition, portfolioId: string, instanceId: string): string | undefined {
  return position.brokerAccountId || accountIdInPortfolioId(portfolioId, instanceId);
}

function accountIdInPortfolioId(portfolioId: string, instanceId: string): string | undefined {
  const prefix = `broker:${instanceId}:`;
  if (!portfolioId.startsWith(prefix)) return undefined;
  const accountId = portfolioId.slice(prefix.length).trim();
  return accountId && accountId !== "default" ? accountId : undefined;
}

export function restoreBrokerPortfoliosFromTickerPositions(
  config: AppConfig,
  tickers: Iterable<TickerRecord>,
  brokers?: ReadonlyMap<string, BrokerAdapter>,
): AppConfig {
  let nextConfig = config;
  const knownPortfolioIds = new Set(config.portfolios.map((portfolio) => portfolio.id));

  for (const ticker of tickers) {
    for (const position of ticker.metadata.positions) {
      if (!position.brokerInstanceId || !isBrokerPortfolioId(position.portfolio)) continue;
      if (knownPortfolioIds.has(position.portfolio)) continue;

      const instance = getBrokerInstance(config.brokerInstances, position.brokerInstanceId);
      if (!instance) continue;

      const brokerAccountId = inferBrokerAccountId(position, position.portfolio, instance.id);
      // An account the user left out keeps no portfolio, whatever its last sync left behind.
      if (isExcludedAccount(instance, brokerAccountId)) continue;
      nextConfig = ensureBrokerPortfolio(
        nextConfig,
        instance,
        position.portfolio,
        brokerAccountId || instance.label || instance.brokerType,
        position.currency || config.baseCurrency,
        brokerAccountId,
        undefined,
        resolvePortfolioBrokerId(instance, brokers?.get(instance.brokerType)),
      );
      knownPortfolioIds.add(position.portfolio);
    }
  }

  return nextConfig;
}
