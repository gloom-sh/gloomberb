import type { FinancialStatement } from "../types/financials";

/**
 * How net debt treats the lease liabilities a listing's balance sheets report (docs/financial-ratios.md#leases):
 *
 * - `included`: added to total debt. IFRS 16 puts every lessee lease on the balance sheet and reports EBITDA before
 *   lease costs, so leverage with the leases in is like for like (IAG's June 2026 balance sheet: 6.96bn of
 *   borrowings, 6.91bn of leases, 9.18bn of cash).
 * - `excluded`: a company reporting under US GAAP, whatever form it files (a 10-K, or a 20-F as BABA, PDD and JD
 *   do). Its finance leases are already in total debt and its operating lease cost is in EBITDA, so its operating
 *   leases stay out.
 *
 * The standard is the one Gloom Cloud reads from the issuer's latest annual report to the SEC
 * (`accountingStandard`), the signal its enterprise value check bridges by. A listing abroad of such an issuer
 * states its US line's (9988 on HKEX, Alibaba's home line, states BABA's), so both listings net leases one way.
 * Where no row states it, a row dated by a 10-K or 10-Q (`dateSource: "sec"`) is US GAAP, and a company that files
 * none with the SEC is IFRS.
 */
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

/**
 * A balance sheet's total debt and lease liabilities. A total that already holds the lease line (long-term and
 * current debt plus leases) is read as the borrowings beside it, so the leases count once. A sheet with no total
 * but both debt-and-lease lines, which hold the leases, has borrowings of what is left of them (Pop Mart's June
 * 2026 sheet: 3.06bn and 0.67bn of lines, all 3.73bn of it leases). Undefined without the lines: a missing lease
 * line is never zero.
 */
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
 * The lease liabilities net debt leaves out where a listing's are `excluded` (a US GAAP filer): the lease line less the
 * finance leases its total debt already holds, which are what that total holds over its borrowing lines (long-term and
 * current debt). Teradata's 30 Sep 2026 sheet: 96M of leases, 89M of total debt over no borrowings, so 7M is left out,
 * not 96M beside a total debt that counts 89M of them; HF Sinclair's: 480M of leases, 2.864bn of debt over 2.774bn of
 * borrowings, so 390M. Undefined where that cannot be read: no borrowing line beside the total, a finance part outside
 * 0 to the lease line, or a lease line that is its non-current part alone (equal to the long-term lease line, with no
 * current line beside it: Sandisk's 178M of 201M).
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
