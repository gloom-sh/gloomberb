import type { AppConfig } from "../types/config";
import type { Portfolio } from "../types/ticker";
import { isFiniteNumber, isRecord, recordOrNull } from "../utils/guards";
import { isLocalOnlyPortfolio, type LocalOnlyScope } from "./local-only";
import type { SyncSnapshot } from "./types";

/**
 * The time of a broker sync says whose holdings are the latest, so a pulled one counts once the holdings it brings are
 * saved, which is after the settings. Taken with the settings, a save that stopped in between would leave the holdings
 * from before that sync under its time, for this device to keep and to send out as the latest.
 */
export function withSyncTimesHeldBack(merged: AppConfig, current: AppConfig, snapshot: SyncSnapshot | undefined): AppConfig {
  if (!Array.isArray(recordOrNull(snapshot?.contributors["core.collections"]?.payload)?.tickers)) return merged;
  const own = new Map(current.portfolios.map((portfolio) => [portfolio.id, portfolio.lastSyncedAt]));
  const portfolios = merged.portfolios.map((portfolio) => {
    const before = own.get(portfolio.id);
    if (!portfolio.brokerId || !isFiniteNumber(portfolio.lastSyncedAt) || portfolio.lastSyncedAt === before) return portfolio;
    // One that had no time gets the closest earlier one: without any, its holdings merge like hand-entered ones.
    return { ...portfolio, lastSyncedAt: isFiniteNumber(before) ? before : portfolio.lastSyncedAt - 1 };
  });
  return portfolios.some((portfolio, index) => portfolio !== merged.portfolios[index]) ? { ...merged, portfolios } : merged;
}

/** `config` with the later broker sync times of the pulled portfolios, now that their holdings are saved; `config` itself without any. */
export function withPulledSyncTimes(config: AppConfig, pulledPortfolios: unknown, scope: LocalOnlyScope | null): AppConfig {
  const pulled = new Map((Array.isArray(pulledPortfolios) ? pulledPortfolios : []).filter(isRecord)
    .map(({ id, lastSyncedAt }) => [id, lastSyncedAt]));
  const isLater = (portfolio: Portfolio) => {
    const time = pulled.get(portfolio.id);
    return !!portfolio.brokerId && isFiniteNumber(time) && time > (portfolio.lastSyncedAt ?? 0) && !(scope && isLocalOnlyPortfolio(portfolio, scope));
  };
  if (!config.portfolios.some(isLater)) return config;
  return { ...config, portfolios: config.portfolios.map((portfolio) => (isLater(portfolio) ? { ...portfolio, lastSyncedAt: pulled.get(portfolio.id) as number } : portfolio)) };
}
