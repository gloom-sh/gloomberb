import { keepsAccountDataLocal } from "../../../../brokers/local-account-data";
import { SIGNED_IN_BROKER_TYPE } from "../../../../brokers/signed-in/profile";
import type { TickerRepository } from "../../../../data/ticker-repository";
import { isLocalOnlyPortfolio, localOnlyScope, type LocalOnlyScope } from "../../../../sync/local-only";
import type { AppConfig } from "../../../../types/config";
import type { TickerRecord } from "../../../../types/ticker";
import type { BrokerAccount } from "../../../../types/trading";
import { buildBrokerPortfolioId } from "../../../../utils/broker-instances";
import { isRecord } from "../../../../utils/guards";

/**
 * Broker profiles, portfolios and broker accounts that Ask Gloom leaves out:
 * device-only connections (`keepsAccountDataLocal`), signed-in exclusion choices, and
 * signed-in broker records owned by another Gloom Cloud account. Local
 * portfolios and unowned legacy records remain visible.
 */
export interface AskHiddenBrokerScope {
  /** Device-only broker instance ids (`keepsAccountDataLocal`). */
  instanceIds: ReadonlySet<string>;
  /** Signed-in broker instance ids (`brokerType === "signed-in"`), whose exclusion lists are omitted from Ask. */
  signedInInstanceIds: ReadonlySet<string>;
  /** Portfolio ids excluded from Ask (device-only, signed-in excluded, or owned by another Cloud account). */
  portfolioIds: ReadonlySet<string>;
  /** Broker account ids excluded from Ask (device-only, signed-in excluded, or owned by another Cloud account, unless also held visibly). */
  accountIds: ReadonlySet<string>;
  /** Current signed-in Cloud account id, when known. */
  accountId?: string;
}

type BrokerScopeConfig = Pick<AppConfig, "brokerInstances" | "portfolios">;

/** True when a record is unowned (local/legacy) or owned by the current signed-in account. */
function isOwnedByAccount(ownerAccountId: string | undefined, accountId: string | undefined): boolean {
  return !ownerAccountId || ownerAccountId === accountId;
}

function addConfigScope(
  config: Partial<BrokerScopeConfig>,
  accountId: string | undefined,
  instanceIds: Set<string>,
  signedInInstanceIds: Set<string>,
  portfolioIds: Set<string>,
  hiddenAccountIds: Set<string>,
  visibleAccountIds: Set<string>,
): void {
  const brokerInstances = Array.isArray(config.brokerInstances) ? config.brokerInstances : [];
  const portfolios = Array.isArray(config.portfolios) ? config.portfolios : [];
  const localOnly = localOnlyScope({ brokerInstances, portfolios });
  if (localOnly) {
    for (const id of localOnly.instanceIds) instanceIds.add(id);
    for (const id of localOnly.portfolioIds) portfolioIds.add(id);
  }
  const visiblePortfolioIds = new Set<string>();
  for (const portfolio of portfolios) {
    if (!portfolio || typeof portfolio !== "object" || typeof portfolio.id !== "string") continue;
    const hiddenByLocal = !!localOnly && isLocalOnlyPortfolio(portfolio, localOnly);
    const hiddenByOwner = !!portfolio.cloudAccountId && !isOwnedByAccount(portfolio.cloudAccountId, accountId);
    if (hiddenByLocal || hiddenByOwner) {
      portfolioIds.add(portfolio.id);
      if (typeof portfolio.brokerAccountId === "string" && portfolio.brokerAccountId) {
        hiddenAccountIds.add(portfolio.brokerAccountId);
      }
    } else {
      visiblePortfolioIds.add(portfolio.id);
      if (typeof portfolio.brokerAccountId === "string" && portfolio.brokerAccountId) {
        visibleAccountIds.add(portfolio.brokerAccountId);
      }
    }
  }
  for (const instance of brokerInstances) {
    if (!instance || typeof instance !== "object") continue;
    const signedIn = instance.brokerType === SIGNED_IN_BROKER_TYPE;
    if (signedIn && typeof instance.id === "string" && instance.id) {
      signedInInstanceIds.add(instance.id);
    }
    if (!keepsAccountDataLocal(instance) && !signedIn) continue;
    for (const excluded of instance.excludedAccounts ?? []) {
      if (typeof excluded?.accountId !== "string" || !excluded.accountId) continue;
      hiddenAccountIds.add(excluded.accountId);
      if (typeof instance.id === "string" && instance.id) {
        const excludedPortfolioId = buildBrokerPortfolioId(instance.id, excluded.accountId);
        if (!visiblePortfolioIds.has(excludedPortfolioId)) portfolioIds.add(excludedPortfolioId);
      }
    }
  }
}

export function askHiddenBrokerScope(
  config: Partial<BrokerScopeConfig> | undefined,
  options: {
    brokerAccounts?: Readonly<Record<string, readonly BrokerAccount[]>>;
    accountId?: string;
  } = {},
): AskHiddenBrokerScope | null {
  const { brokerAccounts, accountId } = options;
  const instanceIds = new Set<string>();
  const signedInInstanceIds = new Set<string>();
  const portfolioIds = new Set<string>();
  const hiddenAccountIds = new Set<string>();
  const visibleAccountIds = new Set<string>();

  if (config) {
    addConfigScope(config, accountId, instanceIds, signedInInstanceIds, portfolioIds, hiddenAccountIds, visibleAccountIds);
  }
  if (brokerAccounts) {
    for (const [instanceId, accounts] of Object.entries(brokerAccounts)) {
      for (const account of accounts) {
        if (!account?.accountId) continue;
        if (instanceIds.has(instanceId) || !isOwnedByAccount(account.cloudAccountId, accountId)) {
          hiddenAccountIds.add(account.accountId);
        } else {
          visibleAccountIds.add(account.accountId);
        }
      }
    }
  }

  const accountIds = new Set([...hiddenAccountIds].filter((id) => !visibleAccountIds.has(id)));
  if (
    instanceIds.size === 0
    && signedInInstanceIds.size === 0
    && portfolioIds.size === 0
    && accountIds.size === 0
    && accountId === undefined
  ) {
    return null;
  }
  return {
    instanceIds,
    signedInInstanceIds,
    portfolioIds,
    accountIds,
    ...(accountId !== undefined ? { accountId } : {}),
  };
}

export function isHiddenPortfolioId(
  id: unknown,
  scope: Pick<LocalOnlyScope, "instanceIds" | "portfolioIds">,
): boolean {
  if (typeof id !== "string" || !id) return false;
  return scope.portfolioIds.has(id)
    || [...scope.instanceIds].some((instanceId) => id.startsWith(`broker:${instanceId}:`));
}

/** Filters broker instances and portfolios Ask may see, by id and owner tag only. */
export function filterAskConfig<T extends BrokerScopeConfig>(
  config: T,
  scope: AskHiddenBrokerScope | null,
): T {
  if (!scope) return config;
  const brokerInstances = config.brokerInstances.filter((instance) => (
    !keepsAccountDataLocal(instance) && !scope.instanceIds.has(instance.id)
  ));
  const portfolios = config.portfolios.filter((portfolio) => (
    !isHiddenPortfolioId(portfolio.id, scope)
    && !(portfolio.brokerInstanceId && scope.instanceIds.has(portfolio.brokerInstanceId))
    && isOwnedByAccount(portfolio.cloudAccountId, scope.accountId)
  ));
  if (brokerInstances.length === config.brokerInstances.length && portfolios.length === config.portfolios.length) {
    return config;
  }
  return { ...config, brokerInstances, portfolios };
}

function filterAskTicker(ticker: TickerRecord, scope: AskHiddenBrokerScope): TickerRecord {
  const { metadata } = ticker;
  const positions = metadata.positions.filter((position) => (
    !isHiddenPortfolioId(position.portfolio, scope)
    && !(position.brokerInstanceId && scope.instanceIds.has(position.brokerInstanceId))
    && !(position.brokerAccountId && scope.accountIds.has(position.brokerAccountId))
  ));
  const portfolios = metadata.portfolios.filter((id) => !isHiddenPortfolioId(id, scope));
  const contracts = metadata.broker_contracts?.filter((contract) => (
    !(contract.brokerInstanceId && scope.instanceIds.has(contract.brokerInstanceId))
  ));
  if (
    positions.length === metadata.positions.length
    && portfolios.length === metadata.portfolios.length
    && contracts?.length === metadata.broker_contracts?.length
  ) {
    return ticker;
  }
  return {
    ...ticker,
    metadata: {
      ...metadata,
      positions,
      portfolios,
      ...(contracts ? { broker_contracts: contracts } : {}),
    },
  };
}

export function askAccountPortfolios(config: BrokerScopeConfig, scope: AskHiddenBrokerScope | null) {
  if (!scope?.accountId) return [];
  return filterAskConfig(config, scope).portfolios.filter((portfolio) => portfolio.cloudAccountId === scope.accountId);
}

/**
 * Whether what the workspace holds without a tag of its own (a manual
 * portfolio, an import, a watchlist, what was searched) is the signed-in
 * account's: it is where this device's workspace belongs to that account
 * (`workspaceOwner`, sync/account-workspace.ts). Signed out, before an account
 * took the workspace, or in a profile that keeps no owner, it is nobody's.
 */
export function askOwnsWorkspace(accountId: string | undefined, workspaceOwner: string | null | undefined): boolean {
  return !!accountId && workspaceOwner === accountId;
}

/**
 * The names of the signed-in account that the first look reads: what it
 * holds and what it watches. A portfolio is the account's when it carries
 * its tag, or carries none in a workspace that is the account's
 * (`askOwnsWorkspace`); a watchlist carries no tag and counts on that same
 * ground. A manager's filing imported as a portfolio and a team's paper
 * portfolio are nobody's holdings. What a hidden broker account or another
 * account's portfolio holds is taken out of each ticker first, and signed
 * out there are none.
 */
export function askAccountTickers(
  tickers: Iterable<TickerRecord>,
  config: BrokerScopeConfig,
  options: NonNullable<Parameters<typeof askHiddenBrokerScope>[1]> & { workspaceOwner?: string | null },
): TickerRecord[] {
  const scope = askHiddenBrokerScope(config, options);
  if (!scope?.accountId) return [];
  const mine = askOwnsWorkspace(scope.accountId, options.workspaceOwner);
  const owned = new Set(filterAskConfig(config, scope).portfolios
    .filter((portfolio) => portfolio.cloudAccountId === scope.accountId
      || (mine && !portfolio.cloudAccountId && !portfolio.importedFrom && !portfolio.teamId))
    .map((portfolio) => portfolio.id));
  if (owned.size === 0 && !mine) return [];
  return Array.from(tickers).flatMap((record) => {
    const ticker = filterAskTicker(record, scope);
    const positions = ticker.metadata.positions.filter((position) => owned.has(position.portfolio));
    const watchlists = mine ? ticker.metadata.watchlists : [];
    if (!positions.some((position) => position.shares !== 0) && watchlists.length === 0) return [];
    return [{ ...ticker, metadata: {
      ...ticker.metadata,
      positions,
      portfolios: ticker.metadata.portfolios.filter((id) => owned.has(id)),
      watchlists,
    } }];
  });
}

/** Wraps a ticker repository for Ask headless tools so hidden broker holdings are omitted. */
export function filterAskTickerStore(
  store: TickerRepository | undefined,
  scope: AskHiddenBrokerScope | null,
): TickerRepository | undefined {
  if (!store || !scope || (scope.instanceIds.size === 0 && scope.portfolioIds.size === 0 && scope.accountIds.size === 0)) {
    return store;
  }
  const overrides: Partial<TickerRepository> = {};
  if (typeof store.loadAllTickers === "function") {
    overrides.loadAllTickers = async () => (await store.loadAllTickers()).map((ticker) => filterAskTicker(ticker, scope));
  }
  if (typeof store.loadTicker === "function") {
    overrides.loadTicker = async (symbol: string) => {
      const ticker = await store.loadTicker(symbol);
      return ticker ? filterAskTicker(ticker, scope) : null;
    };
  }
  return Object.assign(Object.create(store), overrides) as TickerRepository;
}

const INSTANCE_REF_KEYS = new Set(["brokerInstanceId", "selectedBrokerInstanceId"]);
const PORTFOLIO_REF_KEYS = new Set([
  "portfolioId",
  "portfolio",
  "collectionId",
  "selectedPortfolioId",
  "activeCollectionId",
  "portfolioSourceId",
]);
const ACCOUNT_REF_KEYS = new Set(["brokerAccountId", "accountId", "selectedAccountId"]);
const PORTFOLIO_LIST_KEYS = new Set(["visibleCollectionIds", "portfolioIds", "collectionIds", "portfolios"]);
const INSTANCE_LIST_KEYS = new Set(["brokerInstanceIds"]);
const ACCOUNT_LIST_KEYS = new Set(["accountIds"]);
const INSTANCE_MAP_KEYS = new Set(["brokerAccounts", "brokerSyncErrors"]);
const PORTFOLIO_MAP_KEYS = new Set(["collectionSorts"]);

function isContainerRecord(record: Record<string, unknown>): boolean {
  return (typeof record.paneId === "string" && typeof record.instanceId === "string")
    || isRecord(record.layout)
    || ("dockRoot" in record && Array.isArray(record.instances))
    || (typeof record.role === "string" && typeof record.id === "string")
    || (typeof record.title === "string" && (Array.isArray(record.rows) || Array.isArray(record.entries)));
}

function isHiddenDataRecord(
  record: Record<string, unknown>,
  scope: AskHiddenBrokerScope,
  parentKey?: string,
): boolean {
  if (isContainerRecord(record)) return false;
  if (record.localOnly === true) return true;
  if (typeof record.cloudAccountId === "string" && !isOwnedByAccount(record.cloudAccountId, scope.accountId)) return true;
  if (typeof record.brokerInstanceId === "string" && scope.instanceIds.has(record.brokerInstanceId)) return true;
  if (
    isHiddenPortfolioId(record.portfolioId, scope)
    || isHiddenPortfolioId(record.portfolio, scope)
    || isHiddenPortfolioId(record.collectionId, scope)
  ) {
    return true;
  }
  if (typeof record.brokerAccountId === "string" && scope.accountIds.has(record.brokerAccountId)) return true;
  if (typeof record.accountId === "string" && scope.accountIds.has(record.accountId)) return true;
  if (typeof record.id === "string" && (scope.instanceIds.has(record.id) || isHiddenPortfolioId(record.id, scope))) {
    return true;
  }
  if (
    isRecord(record.contract)
    && typeof record.contract.brokerInstanceId === "string"
    && scope.instanceIds.has(record.contract.brokerInstanceId)
  ) {
    return true;
  }
  if (
    parentKey === "options"
    && typeof record.value === "string"
    && (scope.instanceIds.has(record.value) || isHiddenPortfolioId(record.value, scope))
  ) {
    return true;
  }
  return false;
}

function isHiddenReferenceValue(key: string, value: unknown, scope: AskHiddenBrokerScope): boolean {
  if (INSTANCE_REF_KEYS.has(key)) return typeof value === "string" && scope.instanceIds.has(value);
  if (PORTFOLIO_REF_KEYS.has(key)) return isHiddenPortfolioId(value, scope) || (typeof value === "string" && scope.instanceIds.has(value));
  if (ACCOUNT_REF_KEYS.has(key)) return typeof value === "string" && scope.accountIds.has(value);
  if ((key === "instrument" || key === "contract") && isRecord(value)) {
    return typeof value.brokerInstanceId === "string" && scope.instanceIds.has(value.brokerInstanceId);
  }
  return false;
}

function isHiddenMapKey(parentKey: string | undefined, key: string, scope: AskHiddenBrokerScope): boolean {
  if (parentKey && INSTANCE_MAP_KEYS.has(parentKey) && scope.instanceIds.has(key)) return true;
  if (parentKey && PORTFOLIO_MAP_KEYS.has(parentKey) && isHiddenPortfolioId(key, scope)) return true;
  return [...scope.instanceIds].some((instanceId) => key.startsWith(`broker:${instanceId}:`));
}

function isHiddenExcludedAccountsField(
  record: Record<string, unknown>,
  key: string,
  scope: AskHiddenBrokerScope,
): boolean {
  if (key !== "excludedAccounts") return false;
  if (record.localOnly === true || record.brokerType === SIGNED_IN_BROKER_TYPE) return true;
  const id = typeof record.id === "string"
    ? record.id
    : typeof record.brokerInstanceId === "string"
      ? record.brokerInstanceId
      : undefined;
  return !!id && (scope.instanceIds.has(id) || scope.signedInInstanceIds.has(id));
}

function scopeFromPayload(value: unknown, base: AskHiddenBrokerScope | null): AskHiddenBrokerScope | null {
  if (!isRecord(value)) return base;
  const candidate = Array.isArray(value.brokerInstances) || Array.isArray(value.portfolios)
    ? value
    : isRecord(value.config) && (Array.isArray(value.config.brokerInstances) || Array.isArray(value.config.portfolios))
      ? value.config
      : null;
  if (!candidate) return base;

  const instanceIds = new Set(base?.instanceIds ?? []);
  const signedInInstanceIds = new Set(base?.signedInInstanceIds ?? []);
  const portfolioIds = new Set(base?.portfolioIds ?? []);
  const hiddenAccountIds = new Set(base?.accountIds ?? []);
  const visibleAccountIds = new Set<string>();
  addConfigScope(
    candidate as Partial<BrokerScopeConfig>,
    base?.accountId,
    instanceIds,
    signedInInstanceIds,
    portfolioIds,
    hiddenAccountIds,
    visibleAccountIds,
  );
  const accountIds = new Set([...hiddenAccountIds].filter((id) => !visibleAccountIds.has(id)));
  if (
    instanceIds.size === 0
    && signedInInstanceIds.size === 0
    && portfolioIds.size === 0
    && accountIds.size === 0
    && base?.accountId === undefined
  ) {
    return null;
  }
  return {
    instanceIds,
    signedInInstanceIds,
    portfolioIds,
    accountIds,
    ...(base?.accountId !== undefined ? { accountId: base.accountId } : {}),
  };
}

/**
 * Filters device-only and other-account broker records and reference fields out
 * of Ask resources and tool results, strictly by ids and reference fields
 * (never by display name) and without refusing a whole resource.
 */
export function filterAskValue<T>(value: T, baseScope: AskHiddenBrokerScope | null): T {
  const scope = scopeFromPayload(value, baseScope);
  if (!scope) return value;

  const walk = (node: unknown, parentKey: string | undefined, depth: number): unknown => {
    if (depth > 32 || node === null || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      let changed = false;
      const next: unknown[] = [];
      for (const item of node) {
        if (typeof item === "string") {
          const drop = (parentKey && PORTFOLIO_LIST_KEYS.has(parentKey) && (isHiddenPortfolioId(item, scope) || scope.instanceIds.has(item)))
            || (parentKey && INSTANCE_LIST_KEYS.has(parentKey) && scope.instanceIds.has(item))
            || (parentKey && ACCOUNT_LIST_KEYS.has(parentKey) && scope.accountIds.has(item));
          if (drop) {
            changed = true;
            continue;
          }
          next.push(item);
          continue;
        }
        if (isRecord(item) && isHiddenDataRecord(item, scope, parentKey)) {
          changed = true;
          continue;
        }
        const filtered = walk(item, parentKey, depth + 1);
        if (filtered !== item) changed = true;
        next.push(filtered);
      }
      return changed ? next : node;
    }

    const record = node as Record<string, unknown>;
    let changed = false;
    const output: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(record)) {
      if (
        isHiddenExcludedAccountsField(record, key, scope)
        || isHiddenMapKey(parentKey, key, scope)
        || isHiddenReferenceValue(key, child, scope)
      ) {
        changed = true;
        continue;
      }
      const filtered = walk(child, key, depth + 1);
      if (filtered !== child) changed = true;
      output[key] = filtered;
    }
    return changed ? output : node;
  };

  return walk(value, undefined, 0) as T;
}
