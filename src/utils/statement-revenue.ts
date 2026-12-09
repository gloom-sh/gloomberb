import type { FinancialStatement } from "../types/financials";
import { hasStatementGap } from "./statement-gaps";

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * Fills `totalRevenue` from `operatingRevenue` when a statement source omits
 * `totalRevenue` while reporting `operatingRevenue`. Keeps existing
 * `totalRevenue` values, declared revenue gaps, results-omitted revenue, and
 * explicitly withheld revenue untouched.
 */
export function withStatementRevenue<T extends FinancialStatement>(row: T): T {
  if (finite(row.totalRevenue)) return row;
  if (!finite(row.operatingRevenue)) return row;
  if (hasStatementGap(row, "totalRevenue") || hasStatementGap(row, "operatingRevenue")) return row;
  if (Array.isArray(row.withdrawnObservations)
    && row.withdrawnObservations.some((id) => typeof id === "string" && id.endsWith("-revenue"))) return row;
  if (row.filledFrom?.source === "results" && row.filledFrom.omitted?.includes("totalRevenue")) return row;
  if ((row as { withheld?: Record<string, unknown> }).withheld?.totalRevenue) return row;
  const next: T = { ...row, totalRevenue: row.operatingRevenue };
  if (row.fieldAvailability) {
    const availableAt = row.fieldAvailability.operatingRevenue;
    if (availableAt) next.fieldAvailability = { ...row.fieldAvailability, totalRevenue: availableAt };
  }
  return next;
}
