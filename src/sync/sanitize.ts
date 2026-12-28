import type { AppConfig, BrokerInstanceConfig } from "../types/config";
import type { Portfolio, TickerPosition, Watchlist, WatchlistFormula } from "../types/ticker";
import { isFiniteNumber, isRecord, recordOrNull } from "../utils/guards";
import { normalizeWatchlistFormulas } from "../portfolio/watchlist-formulas";
import { normalizeWatchlistGroups } from "../portfolio/watchlist-groups";
import { normalizeWatchlistOrder } from "../portfolio/watchlist-order";
import { portfolioCashBalances, withKeptOtherCash } from "../portfolio/cash-balances";

const SENSITIVE_KEY_PATTERN = /(token|secret|password|credential|private|api[_-]?key|access[_-]?key|refresh[_-]?key|session|cookie|dataDir|path|directory|localPath|^askProfile$)/i;

/** Whether a key is named like a secret. A symbol can be: PATH is UiPath's. */
export const readsAsSecret = (key: string): boolean => SENSITIVE_KEY_PATTERN.test(key);

export function sanitizeUnknown(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeUnknown).filter((entry) => entry !== undefined);
  }
  if (!isRecord(value)) return value;

  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (readsAsSecret(key)) continue;
    const sanitized = sanitizeUnknown(child);
    if (sanitized !== undefined) output[key] = sanitized;
  }
  return output;
}

/** Puts back what `sanitizeUnknown` keeps off the wire. */
function withLocalSensitiveValues(
  pulled: Record<string, unknown>,
  local: Record<string, unknown>,
): Record<string, unknown> {
  const output: Record<string, unknown> = { ...pulled };
  for (const [key, localChild] of Object.entries(local)) {
    if (readsAsSecret(key)) {
      output[key] = localChild;
    } else if (isRecord(output[key]) && isRecord(localChild)) {
      output[key] = withLocalSensitiveValues(output[key] as Record<string, unknown>, localChild);
    }
  }
  return output;
}

export function withLocalPluginSecrets(
  pulled: AppConfig["pluginConfig"],
  local: AppConfig["pluginConfig"],
): AppConfig["pluginConfig"] {
  const next = { ...pulled };
  for (const [pluginId, localState] of Object.entries(local)) {
    if (!isRecord(localState)) continue;
    // A plugin the other device has no settings for still keeps its secrets here.
    const merged = withLocalSensitiveValues(next[pluginId] ?? {}, localState);
    if (pluginId in next || Object.keys(merged).length > 0) next[pluginId] = merged;
  }
  return next;
}

export function sanitizePortfolio(portfolio: Portfolio): Portfolio {
  const [cash, ...otherCash] = portfolioCashBalances(portfolio);
  return {
    id: portfolio.id,
    name: portfolio.name,
    description: portfolio.description,
    currency: portfolio.currency,
    // A team's paper portfolio says so, or a pull reads the copy as personal and the team's refresh adds it again.
    ...(portfolio.teamId ? { teamId: portfolio.teamId } : {}),
    ...(portfolio.fixedCurrency ? { fixedCurrency: true } : {}),
    brokerId: portfolio.brokerId,
    lastSyncedAt: portfolio.lastSyncedAt,
    // Cash and targets are the user's own entries: a pulled portfolio without them would erase them on this device.
    ...(cash ? { cash } : {}),
    ...(otherCash.length > 0 ? { otherCash } : {}),
    ...(portfolio.targetWeights ? { targetWeights: { ...portfolio.targetWeights } } : {}),
    ...(portfolio.importedFrom ? {
      importedFrom: {
        ...portfolio.importedFrom,
        ...(portfolio.importedFrom.weights ? { weights: { ...portfolio.importedFrom.weights } } : {}),
      },
    } : {}),
  };
}

/**
 * Set on every payload this build pushes with portfolios: they carry their cash in other currencies
 * (`otherCash`), so one without it holds cash in one currency at most.
 */
export const PORTFOLIOS_CARRY_OTHER_CASH = "portfoliosCarryOtherCash";

/**
 * Pulled portfolios, each one an older build pushed (no `PORTFOLIOS_CARRY_OTHER_CASH`) keeping the
 * other currencies' cash it holds here (`withKeptOtherCash`); a build that sends them is taken as it came, so a balance cleared there is cleared here.
 */
export function withLocalOtherCash(pulled: unknown[], local: readonly Portfolio[], carriesOtherCash: boolean): Portfolio[] {
  if (carriesOtherCash) return pulled as Portfolio[];
  return pulled.map((entry) => withKeptOtherCash(entry, isRecord(entry) ? local.find((portfolio) => portfolio.id === entry.id) : null) as Portfolio);
}

/** Set on every payload this build pushes with watchlists: its lists carry their groups, so one without `groups` has none. */
export const WATCHLISTS_CARRY_GROUPS = "watchlistsCarryGroups";

/**
 * The rows' saved order of each watchlist that has one, sent beside the lists on every payload this build pushes
 * with them: a payload that has it vouches for every list's order, so a list it does not name has none. Not on the
 * lists themselves: a build before orders strips what it does not know from a list it pulled, takes the difference
 * for an edit of its own and pushes, on every pull, for as long as both builds are open.
 */
export const WATCHLIST_ORDERS = "watchlistOrders";

export function collectWatchlistOrders(watchlists: readonly Watchlist[]): Array<{ id: string; order: string[] }> {
  return watchlists.flatMap(({ id, order }) => {
    const kept = normalizeWatchlistOrder(order);
    return kept ? [{ id, order: kept }] : [];
  });
}

/** The formula rows of each watchlist that has any (`Watchlist.formulas`), beside the lists as their orders are, and for the same reason. */
export const WATCHLIST_FORMULAS = "watchlistFormulas";

export function collectWatchlistFormulas(watchlists: readonly Watchlist[]): Array<{ id: string; formulas: Array<{ key: string } & WatchlistFormula> }> {
  return watchlists.flatMap(({ id, formulas }) => {
    // A row's key is a value here: as a field's name, one that reads as a secret's (PATH:NYSE/SPY:ARCA) is kept off the wire.
    // In one order whatever the device's own: two that hold the same rows must send the same list, or each takes the other's for an edit.
    const rows = Object.entries(normalizeWatchlistFormulas(formulas) ?? {}).map(([key, formula]) => ({ key, ...formula })).sort((left, right) => (left.key < right.key ? -1 : 1));
    return rows.length > 0 ? [{ id, formulas: rows }] : [];
  });
}

/** One list's formula rows as they were sent, or as they are saved here. */
function readWatchlistFormulas(value: unknown): Watchlist["formulas"] {
  return normalizeWatchlistFormulas(Array.isArray(value)
    ? Object.fromEntries(value.flatMap((row) => (isRecord(row) && typeof row.key === "string" ? [[row.key, row] as const] : [])))
    : value);
}

/** A config payload's lists with their orders and formula rows on them, as they are saved here: `kept`'s where the payload does not say. */
function withWatchlistRows<T extends Record<string, unknown>>(payload: T, kept: readonly Watchlist[] = []): T {
  const { watchlists, [WATCHLIST_ORDERS]: sentOrders, [WATCHLIST_FORMULAS]: sentFormulas } = payload;
  if (!Array.isArray(watchlists)) return payload;
  const orders = new Map((Array.isArray(sentOrders) ? sentOrders.filter(isRecord) : kept).map((entry) => [entry.id, normalizeWatchlistOrder(entry.order)]));
  const rows = new Map((Array.isArray(sentFormulas) ? sentFormulas.filter(isRecord) : kept).map((entry) => [entry.id, readWatchlistFormulas(entry.formulas)]));
  return {
    ...payload,
    watchlists: watchlists.map((entry: unknown) => {
      if (!isRecord(entry)) return entry;
      const { order: _order, formulas: _formulas, ...list } = entry;
      const order = orders.get(entry.id as string);
      const formulas = rows.get(entry.id as string);
      return { ...list, ...(order ? { order } : {}), ...(formulas ? { formulas } : {}) };
    }),
  };
}

/**
 * The weights of a portfolio's targets, and of the 13F it was imported from, whose symbol reads as a secret's name
 * (PATH): as a field's name there it is kept off the wire. Beside the portfolios, as a list's order is and for the same reason.
 */
export const PORTFOLIO_SYMBOL_WEIGHTS = "portfolioSymbolWeights";

interface SymbolWeight { symbol: string; weight: number }

/** Numbers only, so nothing filed under a secret's name by mistake goes out with them. */
function secretlyNamed(weights: Record<string, number> | undefined): SymbolWeight[] {
  return Object.entries(weights ?? {}).flatMap(([symbol, weight]) => (readsAsSecret(symbol) && isFiniteNumber(weight) ? [{ symbol, weight }] : []))
    .sort((left, right) => (left.symbol < right.symbol ? -1 : 1));
}

export function collectPortfolioSymbolWeights(portfolios: readonly Portfolio[]) {
  return portfolios.flatMap(({ id, targetWeights, importedFrom }) => {
    const [targets, imported] = [secretlyNamed(targetWeights), secretlyNamed(importedFrom?.weights)];
    return targets.length + imported.length === 0 ? [] : [{
      id, targets, ...(importedFrom && imported.length > 0 ? { filing: { cik: importedFrom.cik, period: importedFrom.period, weights: imported } } : {}),
    }];
  });
}

/** A config payload with those weights, but for a config without any: an app from before them then finds nothing it would leave out. */
export function withSymbolWeights<T extends Record<string, unknown>>(payload: T, portfolios: readonly Portfolio[]): T {
  const { [PORTFOLIO_SYMBOL_WEIGHTS]: _previous, ...rest } = payload;
  const weights = collectPortfolioSymbolWeights(portfolios);
  return { ...rest, ...(weights.length > 0 ? { [PORTFOLIO_SYMBOL_WEIGHTS]: weights } : {}) } as unknown as T;
}

/** A config payload's portfolios with those weights on them, as they are saved here: `kept`'s where the payload does not say. */
function withPortfolioSymbolWeights<T extends Record<string, unknown>>(payload: T, kept: readonly Portfolio[] = []): T {
  const { portfolios, [PORTFOLIO_SYMBOL_WEIGHTS]: sent } = payload;
  if (!Array.isArray(portfolios)) return payload;
  const byId = new Map((Array.isArray(sent) ? sent.filter(isRecord) : collectPortfolioSymbolWeights(kept)).map((entry) => [entry.id, entry]));
  if (byId.size === 0) return payload;
  const joined = (weights: unknown, named: unknown) => ({
    ...recordOrNull(weights),
    ...Object.fromEntries((Array.isArray(named) ? named : []).flatMap((entry) => (
      isRecord(entry) && typeof entry.symbol === "string" && isFiniteNumber(entry.weight) ? [[entry.symbol, entry.weight] as const] : []
    ))),
  });
  return {
    ...payload,
    portfolios: portfolios.map((entry: unknown) => {
      const own = isRecord(entry) ? byId.get(entry.id as string) : undefined;
      if (!own || !isRecord(entry)) return entry;
      const [targetWeights, filing, source] = [joined(entry.targetWeights, own.targets), recordOrNull(own.filing), recordOrNull(entry.importedFrom)];
      const isSameFiling = filing && source && filing.cik === source.cik && filing.period === source.period;
      return {
        ...entry,
        ...(Object.keys(targetWeights).length > 0 ? { targetWeights } : {}),
        ...(isSameFiling ? { importedFrom: { ...source, weights: joined(source.weights, filing.weights) } } : {}),
      };
    }),
  };
}

/** A config payload with what goes beside its lists and portfolios put on them (`withWatchlistRows`, `withPortfolioSymbolWeights`). */
export function withListParts<T extends Record<string, unknown>>(payload: T, kept?: { watchlists: readonly Watchlist[]; portfolios: readonly Portfolio[] }): T {
  return withPortfolioSymbolWeights(withWatchlistRows(payload, kept?.watchlists), kept?.portfolios);
}

/** Older builds may know about groups but still omit the origin of a list's name. */
export function withLocalWatchlistFields(pulled: Watchlist[], local: readonly Watchlist[], carriesGroups: boolean): Watchlist[] {
  const localById = new Map(local.map((list) => [list.id, list]));
  return pulled.map((entry) => {
    const source = localById.get(entry.id);
    if (!source) return entry;
    const groups = !carriesGroups && entry.groups === undefined ? source.groups : undefined;
    const nameIsDefault = entry.nameIsDefault === undefined && entry.name === source.name ? source.nameIsDefault : undefined;
    return {
      ...entry,
      ...(groups ? { groups } : {}),
      ...(nameIsDefault !== undefined ? { nameIsDefault } : {}),
    };
  });
}

/** A list as it is sent; its rows' order and its formula rows go beside it (`WATCHLIST_ORDERS`, `WATCHLIST_FORMULAS`). */
export function sanitizeWatchlist(watchlist: Watchlist): Watchlist {
  // The user's own sections: a pulled list without them would erase them on this device.
  const groups = normalizeWatchlistGroups(watchlist.groups);
  return {
    id: watchlist.id,
    name: watchlist.name,
    ...(typeof watchlist.nameIsDefault === "boolean" ? { nameIsDefault: watchlist.nameIsDefault } : {}),
    description: watchlist.description,
    // A team's list says so: without it a pull reads the copy as personal and the team's refresh adds the list again, once per sync.
    ...(watchlist.teamId ? { teamId: watchlist.teamId } : {}),
    ...(groups ? { groups } : {}),
  };
}

export function sanitizeBrokerInstance(instance: BrokerInstanceConfig): Omit<BrokerInstanceConfig, "config"> {
  return {
    id: instance.id,
    brokerType: instance.brokerType,
    label: instance.label,
    connectionMode: instance.connectionMode,
    enabled: instance.enabled,
    lastSyncedAt: instance.lastSyncedAt,
    // Which accounts the user keeps follows the profile to every device.
    excludedAccounts: instance.excludedAccounts,
  };
}

export function sanitizePosition(position: TickerPosition): TickerPosition {
  return {
    portfolio: position.portfolio,
    shares: position.shares,
    avgCost: position.avgCost,
    ...(position.priceBasis ? { priceBasis: position.priceBasis } : {}),
    currency: position.currency,
    dateAcquired: position.dateAcquired,
    ...(position.costFxRate != null && position.costFxCurrency ? {
      costFxRate: position.costFxRate, costFxCurrency: position.costFxCurrency,
      ...(position.costFxSource ? { costFxSource: position.costFxSource } : {}),
      ...(position.costFxSource === "close" && position.costFxDate ? { costFxDate: position.costFxDate } : {}),
    } : {}),
    broker: position.broker,
    side: position.side,
    marketValue: position.marketValue,
    unrealizedPnl: position.unrealizedPnl,
    multiplier: position.multiplier,
    markPrice: position.markPrice,
  };
}
