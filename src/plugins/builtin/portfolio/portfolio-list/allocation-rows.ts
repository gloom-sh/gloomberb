import { getLanguage, t } from "../../../../i18n";
import { summaryRowKey, type TickerTableSummaryRow } from "../../../../components/ticker/list-table-view";
import {
  CASH_SYMBOL,
  cashLineLabel,
  formatAllocationDrift,
  formatAllocationWeight,
  type PortfolioAllocation,
} from "../../../../portfolio/allocation";
import { priceColor } from "../../../../theme/colors";
import { formatCompact, formatCompactAmount, formatPercentRaw } from "../../../../utils/format";
import type { PortfolioSummaryTotals } from "./summary/totals";

/** The cash line's row, which the cursor lands on so it takes a target like a holding. */
export const CASH_ROW_KEY = summaryRowKey("cash");

type SummaryCell = TickerTableSummaryRow["cells"][string];
type AllocationTotals = Pick<
  PortfolioSummaryTotals,
  "totalCostBasis" | "signedCostBasis" | "totalMktValue" | "netMktValue" | "hasShorts" | "dailyPnl" | "unrealizedPnl" | "unrealizedPnlPct" | "hasPositions"
>;

interface AllocationPeriodTotals {
  total: number | null;
  contribution: number | null;
}

/** A signed figure as the rows color one: the up or the down colour, none once it rounds to zero. */
function signed(text: string, value: number | null | undefined): SummaryCell {
  return value != null && Number.isFinite(value) && /[1-9]/.test(text) ? { text, color: priceColor(value), value } : { text, value: value ?? null };
}

/** Adds up the figures that are known; null when none is. */
function sumKnown(values: readonly (number | null | undefined)[]): number | null {
  let sum: number | null = null;
  for (const value of values) {
    if (value != null && Number.isFinite(value)) sum = (sum ?? 0) + value;
  }
  return sum;
}

/** The CASH and TOTAL rows under a book's holdings, as `portfolio show` prints them. */
export function allocationSummaryRows(
  allocation: Pick<PortfolioAllocation, "rows" | "cash" | "total" | "weightBasis" | "targetSum">,
  { currency, totals, period }: { currency: string; totals?: AllocationTotals | null; period?: AllocationPeriodTotals | null },
): TickerTableSummaryRow[] {
  const rows: TickerTableSummaryRow[] = [];
  const { cash } = allocation;
  const several = !!cash && cash.balances.length > 1;
  if (cash && several) {
    for (const balance of cash.balances) {
      rows.push({
        id: `cash:${balance.currency}`,
        cells: {
          ticker: { text: cashLineLabel(balance.currency, currency, true) },
          mkt_value: { text: formatCompactAmount(balance.value ?? undefined, { locale: getLanguage() }), value: balance.value },
          weight: { text: formatAllocationWeight(balance.weight), value: balance.weight },
        },
      });
    }
  }
  if (cash) {
    rows.push({
      id: "cash",
      selectable: true,
      cells: {
        ticker: { text: several ? CASH_SYMBOL : cashLineLabel(cash.balances[0]?.currency, currency) },
        mkt_value: { text: formatCompactAmount(cash.value ?? undefined, { locale: getLanguage() }), value: cash.value },
        weight: { text: formatAllocationWeight(cash.weight), value: cash.weight },
        target_weight: { text: formatAllocationWeight(cash.targetWeight), value: cash.targetWeight },
        drift: signed(formatAllocationDrift(cash.drift), cash.drift),
        trade_value: signed(formatCompactAmount(cash.tradeValue ?? undefined, { signed: true, locale: getLanguage() }), cash.tradeValue),
      },
    });
  }
  const weight = allocation.weightBasis === "total" && allocation.total != null && allocation.total > 0 ? 100 : null;
  // The whole cash line once, never each currency's row too.
  const lines = [...allocation.rows, ...(cash ? [cash] : [])];
  const drift = sumKnown(lines.map((line) => line.drift));
  const tradeValue = sumKnown(lines.map((line) => line.tradeValue));
  const partial = allocation.rows.some((row) => row.held && row.marketValue == null) || cash?.balances.some((balance) => balance.value == null);
  const totalMarketValue = allocation.total
    ?? (!partial && totals?.hasPositions ? (totals.netMktValue ?? (totals.hasShorts ? null : totals.totalMktValue)) : null);
  const rawSignedCost = totals?.hasPositions
    ? (totals.signedCostBasis !== undefined ? totals.signedCostBasis : (totals.hasShorts ? Number.NaN : totals.totalCostBasis))
    : Number.NaN;
  const totalCost = Number.isFinite(rawSignedCost)
    && (totals?.signedCostBasis !== undefined || rawSignedCost !== 0)
    ? rawSignedCost : null;
  const totalDayPnl = totals?.hasPositions && Number.isFinite(totals.dailyPnl) ? totals.dailyPnl : null;
  const totalPnl = period
    ? (period.total != null && Number.isFinite(period.total) ? period.total : null)
    : (totals?.hasPositions && Number.isFinite(totals.unrealizedPnl) ? totals.unrealizedPnl : null);
  const totalPnlPct = period
    ? (period.contribution != null && Number.isFinite(period.contribution) ? period.contribution : null)
    : (totals?.hasPositions && Number.isFinite(totals.unrealizedPnlPct) ? totals.unrealizedPnlPct : null);
  rows.push({
    id: "total",
    cells: {
      ticker: { text: partial ? t("SUBTOTAL") : "TOTAL" },
      ...(totalCost !== null ? { cost_basis: { text: formatCompact(totalCost, { locale: getLanguage() }), value: totalCost } } : {}),
      ...(totalMarketValue != null && Number.isFinite(totalMarketValue)
        ? { mkt_value: { text: formatCompactAmount(totalMarketValue, { locale: getLanguage() }), value: totalMarketValue } }
        : {}),
      ...(totalDayPnl !== null ? { day_pnl: signed(formatCompactAmount(totalDayPnl, { signed: true, locale: getLanguage() }), totalDayPnl) } : {}),
      ...(totalPnl !== null ? { pnl: signed(formatCompactAmount(totalPnl, { signed: true, locale: getLanguage() }), totalPnl) } : {}),
      ...(totalPnlPct !== null ? { pnl_pct: signed(formatPercentRaw(totalPnlPct), totalPnlPct) } : {}),
      weight: { text: formatAllocationWeight(weight), value: weight },
      target_weight: { text: formatAllocationWeight(allocation.targetSum), value: allocation.targetSum },
      drift: signed(formatAllocationDrift(drift), drift),
      trade_value: signed(formatCompactAmount(tradeValue ?? undefined, { signed: true, locale: getLanguage() }), tradeValue),
    },
  });
  return rows;
}
