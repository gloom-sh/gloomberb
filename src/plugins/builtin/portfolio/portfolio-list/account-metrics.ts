import type { BrokerAccount } from "../../../../types/trading";
import { isTimestampStaleForExchangeSession } from "../../../../market-data/market/freshness";
import type { PortfolioSummaryTotals } from "./metrics";
import { portfolioPnlPercent } from "../../../../portfolio/position-metrics";
import { isFiniteNumber } from "../../../../utils/guards";

export interface PortfolioAccountMetrics {
  dailyPnl: number;
  dailyPnlPct: number;
  /** The day is the broker's own, measured from its account's prior close rather than each quote's. */
  brokerDay?: true;
  unrealizedPnl: number;
  unrealizedPnlPct: number;
  realizedPnl?: number;
}

/**
 * When a broker account snapshot was taken, relative to the position marks. - "marks": in the same
 * import as the positions (a statement or a sync).
 */
export type BrokerSnapshotBasis = "marks" | "loaded";

/** Quote values first seen with each loaded snapshot, by lot, in the account's currency: its value and what it adds to equity. */
const loadedSnapshotBaselines = new WeakMap<BrokerAccount, Map<string, { value: number; equity: number }>>();

interface SnapshotDelta {
  /** Applies to market value. */
  gross: number;
  /** Signed by side; applies to P&L and net liquidation. */
  net: number;
}

function percentChange(value: number, previousValue: number): number {
  return previousValue !== 0 ? (value / previousValue) * 100 : Number.NaN;
}

/** Broker account figures are one-shot snapshots. */
function brokerSnapshotDelta(
  totals: PortfolioSummaryTotals,
  account: BrokerAccount,
  basis: BrokerSnapshotBasis,
  convertAccountValue: (value: number) => number,
): SnapshotDelta {
  const delta = { gross: 0, net: 0 };
  const lots = totals.pricedLots;
  if (!lots?.length) return delta;
  if (basis === "marks") {
    // The marks and the quotes are both converted at the current rate.
    for (const lot of lots) {
      if (lot.brokerValue === null) continue;
      const move = lot.value - lot.brokerValue;
      delta.gross += move;
      delta.net += lot.direction * move;
    }
    return delta;
  }
  // Base currency per unit of the account's currency; conversion is linear.
  const accountRate = convertAccountValue(1);
  // Without the rate the account figures are unavailable, and a baseline taken now would be wrong later.
  if (!Number.isFinite(accountRate) || accountRate <= 0) return delta;
  let baselines = loadedSnapshotBaselines.get(account);
  if (!baselines) {
    baselines = new Map();
    loadedSnapshotBaselines.set(account, baselines);
  }
  for (const lot of lots) {
    // A share is worth its value to the account, so its currency's move counts whole. A contract held for
    // its notional is worth its P&L: a dollar account short USD/JPY gains by the pair, not by the yen's rate.
    const equity = lot.equity ?? lot.direction * lot.value;
    let baseline = baselines.get(lot.key);
    if (baseline === undefined) {
      baseline = { value: lot.value / accountRate, equity: equity / accountRate };
      baselines.set(lot.key, baseline);
    }
    delta.gross += lot.value - baseline.value * accountRate;
    delta.net += equity - baseline.equity * accountRate;
  }
  return delta;
}

/** A broker's day P&L belongs to the session it was taken in. */
function isCurrentSessionSnapshot(account: BrokerAccount, now = Date.now()): boolean {
  const takenAt = account.dailyPnlAsOf ?? account.updatedAt;
  if (!isFiniteNumber(takenAt) || takenAt <= 0) return true;
  return !isTimestampStaleForExchangeSession(takenAt, "NYSE", now);
}

/** With a current real-time quote for every position, quote totals replace the broker snapshot. */
function liveTotal(totals: PortfolioSummaryTotals, value: number): number | null {
  return totals.livePriced === true && Number.isFinite(value) ? value : null;
}

function resolveBrokerPortfolioMarketValue(
  account?: BrokerAccount | null,
  convertAccountValue: (value: number) => number = (value) => value,
): number | null {
  if (isFiniteNumber(account?.grossPositionValue)) {
    return convertAccountValue(account.grossPositionValue);
  }
  return null;
}

export function resolvePortfolioMarketValue(
  totals: PortfolioSummaryTotals,
  account?: BrokerAccount | null,
  convertAccountValue: (value: number) => number = (value) => value,
  basis: BrokerSnapshotBasis = "loaded",
): number {
  const live = liveTotal(totals, totals.totalMktValue);
  if (live != null) return live;
  const broker = resolveBrokerPortfolioMarketValue(account, convertAccountValue);
  return broker != null && account
    ? broker + brokerSnapshotDelta(totals, account, basis, convertAccountValue).gross
    : totals.totalMktValue;
}

/** Net liquidation moves with the positions; cash and margin stay as the broker reported them. */
export function resolvePortfolioNetLiquidation(
  totals: PortfolioSummaryTotals,
  account?: BrokerAccount | null,
  convertAccountValue: (value: number) => number = (value) => value,
  basis: BrokerSnapshotBasis = "loaded",
): number | null {
  if (!account || !isFiniteNumber(account.netLiquidation)) return null;
  return convertAccountValue(account.netLiquidation) + brokerSnapshotDelta(totals, account, basis, convertAccountValue).net;
}

/** Gross exposure per unit of equity; above 1 the account borrows or is short. */
export function resolvePortfolioLeverage(grossValue: number, netLiquidation: number | null | undefined): number | null {
  return isFiniteNumber(netLiquidation) && netLiquidation > 0 && Number.isFinite(grossValue) && grossValue >= 0
    ? grossValue / netLiquidation
    : null;
}

export function resolvePortfolioAccountMetrics(
  totals: PortfolioSummaryTotals,
  account?: BrokerAccount | null,
  convertAccountValue: (value: number) => number = (value) => value,
  basis: BrokerSnapshotBasis = "loaded",
): PortfolioAccountMetrics {
  const delta = account ? brokerSnapshotDelta(totals, account, basis, convertAccountValue) : { gross: 0, net: 0 };

  // The broker's day P&L includes trades closed today, lots opened at their fill and fees, which quotes cannot see.
  const currentSession = !!account && isCurrentSessionSnapshot(account);
  const brokerDailyPnl = account && isFiniteNumber(account.dailyPnl) && (currentSession || !Number.isFinite(totals.dailyPnl))
    ? convertAccountValue(account.dailyPnl)
    : null;
  const dailyPnl = brokerDailyPnl != null
    ? brokerDailyPnl + (currentSession ? delta.net : 0)
    : totals.dailyPnl;
  // The prior close does not move intraday. A broker that reports it directly
  // is used as is; otherwise the snapshot's own pair defines it.
  const previousNetLiquidation = brokerDailyPnl == null
    ? null
    : isFiniteNumber(account?.previousNetLiquidation)
      ? convertAccountValue(account.previousNetLiquidation)
      : isFiniteNumber(account?.netLiquidation)
        ? convertAccountValue(account.netLiquidation) - brokerDailyPnl
        : null;
  // Without the broker's day, the quotes' day is still a move of the equity,
  // which margin puts below the positions the totals divide by.
  const quotedPreviousEquity = brokerDailyPnl == null && account && isFiniteNumber(account.netLiquidation)
    && Number.isFinite(dailyPnl)
    ? convertAccountValue(account.netLiquidation) + delta.net - dailyPnl
    : null;
  const dailyPnlPct = previousNetLiquidation != null
    ? percentChange(dailyPnl, previousNetLiquidation)
    : quotedPreviousEquity != null && quotedPreviousEquity > 0
      ? percentChange(dailyPnl, quotedPreviousEquity)
      : totals.dailyPnlPct;

  const liveUnrealizedPnl = liveTotal(totals, totals.unrealizedPnl);
  const brokerUnrealizedPnl = liveUnrealizedPnl == null && isFiniteNumber(account?.unrealizedPnl)
    ? convertAccountValue(account.unrealizedPnl) + delta.net
    : null;
  const unrealizedPnl = brokerUnrealizedPnl ?? totals.unrealizedPnl;
  const unrealizedPnlPct = portfolioPnlPercent(unrealizedPnl, totals.totalCostBasis) ?? Number.NaN;

  return {
    dailyPnl,
    dailyPnlPct,
    ...(brokerDailyPnl != null ? { brokerDay: true as const } : {}),
    unrealizedPnl,
    unrealizedPnlPct,
    realizedPnl: isFiniteNumber(account?.realizedPnl) ? convertAccountValue(account.realizedPnl) : undefined,
  };
}
