import type { AppConfig, BrokerExcludedAccount, BrokerInstanceConfig } from "../types/config";
import type { Portfolio, TickerRecord } from "../types/ticker";
import { isRecord } from "../utils/guards";
import { readExcludedAccounts, sameExcludedAccounts } from "../brokers/account-choice";
import { brokerInstanceIdOfPortfolio, withoutBrokerIdentity } from "../brokers/broker-portfolio-sync";
import { hydratePosition } from "../tickers/metadata";

/**
 * The broker profile that currently owns `portfolio`: its local `brokerInstanceId`, or for a
 * sanitized broker portfolio (still carrying `brokerId`) the profile encoded in its `broker:<id>:` id.
 * Detached manual portfolios have neither `brokerInstanceId` nor `brokerId`, so they return undefined.
 */
export function brokerOwnedInstanceId(
  portfolio: Pick<Portfolio, "id" | "brokerId" | "brokerInstanceId">,
): string | undefined {
  if (portfolio.brokerInstanceId) return portfolio.brokerInstanceId;
  if (!portfolio.brokerId) return undefined;
  return brokerInstanceIdOfPortfolio(portfolio.id);
}

/** Strips broker connection metadata so a portfolio remains a stable manual portfolio. */
export function detachPortfolioFromBroker(portfolio: Portfolio): Portfolio {
  const {
    brokerId: _brokerId,
    brokerInstanceId: _brokerInstanceId,
    brokerAccountId: _brokerAccountId,
    cloudAccountId: _cloudAccountId,
    lastSyncedAt: _lastSyncedAt,
    ...manual
  } = portfolio;
  return manual;
}

function withExcludedAccounts(excludedAccounts: BrokerExcludedAccount[] | undefined): Pick<BrokerInstanceConfig, "excludedAccounts"> {
  return excludedAccounts ? { excludedAccounts } : {};
}

/** A profile's left-out accounts once a pull meets this device's, with `synced` the list this device last synced for it. */
function mergedExcludedAccounts(
  local: BrokerExcludedAccount[] | undefined,
  pulled: unknown,
  synced: unknown,
): BrokerExcludedAccount[] | undefined {
  const incoming = readExcludedAccounts(pulled);
  if (!incoming) return local;
  if (!local || sameExcludedAccounts(local, readExcludedAccounts(synced))) {
    return sameExcludedAccounts(local, incoming) && local ? local : incoming;
  }
  return local;
}

/** The entries of a pulled list that carry an id. */
export function idEntries(entries: unknown): Array<{ id: string }> {
  return Array.isArray(entries)
    ? entries.flatMap((entry) => (isRecord(entry) && typeof entry.id === "string" ? [{ id: entry.id }] : []))
    : [];
}

export function idsOf(entries: unknown[]): Set<string> {
  return new Set(entries.flatMap((entry) => (isRecord(entry) && typeof entry.id === "string" ? [entry.id] : [])));
}

/**
 * Takes the pulled profiles when this device has not changed its own since it last synced. One that never synced
 * (`synced` null) keeps every profile of both sides: nothing says any was removed.
 */
export function mergeBrokerInstances(
  local: BrokerInstanceConfig[],
  incoming: Array<Partial<BrokerInstanceConfig>>,
  localUnchanged: boolean,
  synced: readonly unknown[] | null,
  removalsCount: boolean,
): BrokerInstanceConfig[] {
  const localById = new Map(local.map((instance) => [instance.id, instance]));
  const fromIncoming = (instance: Partial<BrokerInstanceConfig>): BrokerInstanceConfig => {
    const current = instance.id ? localById.get(instance.id) : undefined;
    return {
      id: instance.id ?? current?.id ?? crypto.randomUUID(),
      brokerType: instance.brokerType ?? current?.brokerType ?? "",
      label: instance.label ?? current?.label ?? "",
      connectionMode: instance.connectionMode ?? current?.connectionMode,
      enabled: instance.enabled ?? current?.enabled,
      lastSyncedAt: instance.lastSyncedAt ?? current?.lastSyncedAt,
      // A device that predates the choice sends none: the one made here stays.
      ...withExcludedAccounts(readExcludedAccounts(instance.excludedAccounts) ?? current?.excludedAccounts),
      config: current?.config ?? {},
    };
  };
  const incomingIds = idsOf(incoming);
  if (localUnchanged) {
    const pulled = incoming.map(fromIncoming);
    return synced ? pulled : [...pulled, ...local.filter((instance) => !incomingIds.has(instance.id))];
  }

  const pulledById = new Map(incoming.flatMap((instance) => (
    typeof instance.id === "string" ? [[instance.id, instance] as const] : []
  )));
  const syncedById = new Map((synced ?? []).flatMap((entry) => (
    isRecord(entry) && typeof entry.id === "string" ? [[entry.id, entry] as const] : []
  )));
  let choiceMerged = false;
  const merged = local.map((instance) => {
    const pulled = pulledById.get(instance.id);
    if (!pulled) return instance;
    const excludedAccounts = mergedExcludedAccounts(
      instance.excludedAccounts,
      pulled.excludedAccounts,
      syncedById.get(instance.id)?.excludedAccounts,
    );
    if (excludedAccounts === instance.excludedAccounts) return instance;
    choiceMerged = true;
    return { ...instance, ...withExcludedAccounts(excludedAccounts) };
  });
  const current = choiceMerged ? merged : local;
  const kept = removalsCount && synced
    ? current.filter((instance) => incomingIds.has(instance.id) || !syncedById.has(instance.id))
    : current;
  const added = incoming.filter((instance) => (
    typeof instance.id === "string" && !localById.has(instance.id) && !syncedById.has(instance.id)
  ));
  return kept.length === current.length && added.length === 0 ? current : [...kept, ...added.map(fromIncoming)];
}

/**
 * A broker portfolio goes with a profile the pull removed, unless the pulled portfolios still list it:
 * another device handed it to a profile it kept.
 */
export function withoutRemovedBrokerPortfolios(
  config: AppConfig,
  next: AppConfig,
  syncedIds: ReadonlySet<string>,
  pulledPortfolios: unknown,
): Portfolio[] {
  const remaining = new Set(next.brokerInstances.map((instance) => instance.id));
  const removed = new Set(config.brokerInstances.flatMap((instance) => (
    syncedIds.has(instance.id) && !remaining.has(instance.id) ? [instance.id] : []
  )));
  if (removed.size === 0) return next.portfolios;
  const pulled = new Map((Array.isArray(pulledPortfolios) ? pulledPortfolios : [])
    .filter(isRecord).map((portfolio) => [portfolio.id, portfolio]));
  const portfolios = next.portfolios.flatMap((portfolio) => {
    const ownerId = brokerOwnedInstanceId(portfolio);
    if (!ownerId || !removed.has(ownerId)) return [portfolio];
    const incoming = pulled.get(portfolio.id);
    if (!incoming) return [];
    // Without a broker there it was kept for its manual lots alone, whatever connection or newer stamp is left here.
    return [typeof incoming.brokerId === "string" ? portfolio : detachPortfolioFromBroker(portfolio)];
  });
  return portfolios.length === next.portfolios.length && portfolios.every((portfolio, index) => portfolio === next.portfolios[index])
    ? next.portfolios
    : portfolios;
}

interface RemovedBrokerHoldings {
  instanceIds: ReadonlySet<string>;
  portfolioIds: ReadonlySet<string>;
  /** Portfolios kept for their manual lots alone: what a broker imported there goes. */
  detachedPortfolioIds: ReadonlySet<string>;
  keptPortfolioIds: ReadonlySet<string>;
}

/** The profiles a pull removed, and the portfolios that went with them or lost their broker. */
export function removedBrokerHoldings(
  before: AppConfig,
  after: AppConfig,
  options?: {
    detachedPortfolioIds?: ReadonlySet<string>;
    extraRemovedPortfolioIds?: ReadonlySet<string>;
  },
): RemovedBrokerHoldings | null {
  const remaining = new Set(after.brokerInstances.map((instance) => instance.id));
  const instanceIds = new Set(before.brokerInstances.flatMap((instance) => (
    remaining.has(instance.id) ? [] : [instance.id]
  )));
  const keptPortfolios = new Map(after.portfolios.map((portfolio) => [portfolio.id, portfolio]));
  const detachedPortfolioIds = new Set<string>(
    [...(options?.detachedPortfolioIds ?? [])].filter((id) => keptPortfolios.has(id)),
  );
  const portfolioIds = new Set<string>();
  for (const portfolio of before.portfolios) {
    const ownerId = brokerOwnedInstanceId(portfolio);
    const ownerRemoved = !!ownerId && instanceIds.has(ownerId);
    const kept = keptPortfolios.get(portfolio.id);
    if (!kept) {
      if (ownerRemoved) portfolioIds.add(portfolio.id);
    } else if (portfolio.brokerId ? portfolio.brokerId !== kept.brokerId : ownerRemoved && !kept.brokerId) {
      // Sanitized positions have no instance id. Purge old imports by stable portfolio id
      // even on devices that missed the removal and first see a detached or relinked book.
      detachedPortfolioIds.add(portfolio.id);
    }
  }
  for (const id of options?.extraRemovedPortfolioIds ?? []) {
    if (!keptPortfolios.has(id)) portfolioIds.add(id);
  }
  if (instanceIds.size === 0 && portfolioIds.size === 0 && detachedPortfolioIds.size === 0) return null;
  return { instanceIds, portfolioIds, detachedPortfolioIds, keptPortfolioIds: new Set(keptPortfolios.keys()) };
}

/**
 * The ticker as the removal on the other device left it: without the removed profiles' contracts, or anything in
 * the portfolios that went with them. A detached portfolio keeps its manual lots and drops what a broker imported.
 * In one handed to another profile, the removed one's positions stay without a profile, for the pulled tickers to
 * say what it holds.
 */
export function withoutRemovedBrokerHoldings(ticker: TickerRecord, removed: RemovedBrokerHoldings): TickerRecord | null {
  const { metadata } = ticker;
  const positions = metadata.positions.flatMap((position) => {
    if (removed.portfolioIds.has(position.portfolio)) return [];
    const isManual = hydratePosition(position as unknown as Record<string, unknown>).broker === "manual";
    if (isManual) return [position];
    if (removed.detachedPortfolioIds.has(position.portfolio)) return [];
    if (!position.brokerInstanceId || !removed.instanceIds.has(position.brokerInstanceId)) return [position];
    return removed.keptPortfolioIds.has(position.portfolio) ? [withoutBrokerIdentity(position)] : [];
  });
  const heldPortfolios = new Set(positions.map((position) => position.portfolio));
  const portfolios = metadata.portfolios.filter((portfolioId) => {
    if (removed.portfolioIds.has(portfolioId)) return false;
    if (removed.detachedPortfolioIds.has(portfolioId)) return heldPortfolios.has(portfolioId);
    return true;
  });
  const contracts = (metadata.broker_contracts ?? []).filter((contract) => (
    !(contract.brokerInstanceId && removed.instanceIds.has(contract.brokerInstanceId))
  ));
  if (
    positions.every((position, index) => position === metadata.positions[index])
    && positions.length === metadata.positions.length
    && portfolios.length === metadata.portfolios.length
    && contracts.length === (metadata.broker_contracts ?? []).length
  ) {
    return ticker;
  }
  const empty = positions.length === 0
    && portfolios.length === 0
    && contracts.length === 0
    && metadata.watchlists.length === 0
    && metadata.tags.length === 0
    && Object.keys(metadata.custom).length === 0;
  if (empty) return null;
  return { ...ticker, metadata: { ...metadata, positions, portfolios, broker_contracts: contracts } };
}
