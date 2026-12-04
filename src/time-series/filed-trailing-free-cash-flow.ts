import type { TickerFinancials } from "../types/financials";
import { sourceStatements } from "./fundamentals/source-statements";

/** How far before the latest quarter a trailing free cash flow may end and still stand for today's. */
const FILED_FCF_MAX_LAG_DAYS = 100;

const finiteNumber = (value: number | null | undefined): value is number => value != null && Number.isFinite(value);

/**
 * The trailing twelve months of free cash flow the filed quarters sum, for a
 * listing whose served trailing block has none (Tokyo's trading houses on 9
 * Nov 2026; NVDA on 4 Dec 2026, its Q3 FY27 income in before its cash flow):
 * the newest four quarters that all carry it, in the statements' currency,
 * ending no more than a quarter before the latest one (a quarter reported
 * with its income ahead of its cash flow). `through` is the last quarter's
 * period end (YYYY-MM-DD) and `revenue` the same four quarters' revenue,
 * for a margin of one period (null where they lack it). Null otherwise. RV's
 * FCF yield, RDCF's base and DES's FCF all read this one figure.
 */
export function filedTrailingFreeCashFlow(financials: Pick<TickerFinancials, "annualStatements" | "quarterlyStatements" | "financialCurrency">):
  { value: number; currency: string | undefined; through: string; revenue: number | null } | null {
  const trailing = sourceStatements(financials, "ttm").statements;
  const latest = financials.quarterlyStatements.map((row) => Date.parse(row.date)).filter(Number.isFinite).reduce((max, time) => Math.max(max, time), -Infinity);
  const statement = trailing.findLast((row) => finiteNumber(row.freeCashFlow));
  if (!statement || !Number.isFinite(latest) || latest - Date.parse(statement.date) > FILED_FCF_MAX_LAG_DAYS * 86_400_000) return null;
  return { value: statement.freeCashFlow!, currency: statement.currency ?? financials.financialCurrency, through: statement.date.slice(0, 10),
    revenue: finiteNumber(statement.totalRevenue) ? statement.totalRevenue : null };
}
