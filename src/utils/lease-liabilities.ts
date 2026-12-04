import type { FinancialStatement } from "../types/financials";

/** How net debt treats the lease liabilities a listing's balance sheets report (docs/financial-ratios.md#leases). */
export type LeaseBasis = "included" | "excluded";

type LeaseLines = Pick<FinancialStatement, "capitalLeaseObligations" | "dateSource" | "accountingStandard">;
type DebtLines = Pick<FinancialStatement, "totalDebt" | "capitalLeaseObligations" | "longTermDebt" | "currentDebt"
  | "longTermDebtAndCapitalLeaseObligation" | "currentDebtAndCapitalLeaseObligation" | "longTermCapitalLeaseObligation">;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** The listing's lease basis, or undefined when no balance sheet on file reports lease liabilities. */
export function leaseBasis(statements: Iterable<LeaseLines>): LeaseBasis | undefined {
  let leases = false;
  let standard: FinancialStatement["accountingStandard"];
  let secDated = false;
  for (const statement of statements) {
    if (finite(statement.capitalLeaseObligations) && statement.capitalLeaseObligations > 0) leases = true;
    standard ??= statement.accountingStandard;
    if (statement.dateSource === "sec") secDated = true;
  }
  if (!leases) return undefined;
  return (standard ? standard === "us-gaap" : secDated) ? "excluded" : "included";
}

/** Amounts are whole units; some providers round a leg to the thousand. */
const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(1_000, Math.abs(a) * 1e-6);

/** A balance sheet's total debt and lease liabilities. */
export function debtAndLeases(
  statement: Pick<FinancialStatement, "totalDebt" | "capitalLeaseObligations" | "longTermDebt" | "currentDebt"
    | "longTermDebtAndCapitalLeaseObligation" | "currentDebtAndCapitalLeaseObligation">,
): { totalDebt: number; leases: number } | undefined {
  const leases = statement.capitalLeaseObligations;
  if (!finite(leases) || leases < 0) return undefined;
  const total = statement.totalDebt;
  if (!finite(total)) {
    const { longTermDebtAndCapitalLeaseObligation: longLines, currentDebtAndCapitalLeaseObligation: currentLines } = statement;
    if (!finite(longLines) || !finite(currentLines)) return undefined;
    const lines = longLines + currentLines;
    if (close(lines, leases)) return { totalDebt: 0, leases };
    return lines > leases ? { totalDebt: lines - leases, leases } : undefined;
  }
  const { longTermDebt: long, currentDebt: current } = statement;
  const holds = leases > 0 && (finite(long) || finite(current)) && close(total, (long ?? 0) + (current ?? 0) + leases);
  return { totalDebt: holds ? total - leases : total, leases };
}

/**
 * The lease liabilities net debt leaves out where a listing's are `excluded` (a US GAAP filer): the
 * lease line less the finance leases its total debt already holds, which are what that total holds over its borrowing lines (long-term and current debt).
 */
export function leasesOutsideDebt(statement: DebtLines): number | undefined {
  const { capitalLeaseObligations: leases, totalDebt: total, longTermDebt: long, currentDebt: current } = statement;
  if (!finite(leases) || leases < 0 || !finite(total) || (!finite(long) && !finite(current))) return undefined;
  const nonCurrent = statement.longTermCapitalLeaseObligation;
  if (leases > 0 && finite(nonCurrent) && close(nonCurrent, leases) && !finite(statement.currentDebtAndCapitalLeaseObligation)) return undefined;
  const finance = total - (finite(long) ? long : 0) - (finite(current) ? current : 0);
  if ((finance < 0 && !close(finance, 0)) || (finance > leases && !close(finance, leases))) return undefined;
  return Math.max(0, leases - Math.max(0, finance));
}
