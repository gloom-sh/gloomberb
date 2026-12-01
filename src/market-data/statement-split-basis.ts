import type { FinancialStatement, SplitAction, StatementSplit, StatementTradingBasis, TickerFinancials } from "../types/financials";
import { splitShareTerms } from "./split-terms";

/**
 * Statement figures on the share basis the listing trades on.
 *
 * A filing states EPS and share counts on the basis of the day it was filed. A split that goes ex after the last
 * filing on file (Sandisk's 8-for-1 of 20 Nov 2026, after its 10-Q of 30 Oct) is in the listing's prices, its served
 * share count and its served EPS at once, and in none of the statements until the next filing restates them: a
 * 2026-07-03 close of 218.13 (1,745.04 before the split) over the 10-K's 73.76 of EPS read 2.96x, and times its 146M
 * shares a market cap of 31.85bn where the company was worth 255bn. Every view that sets a price beside a statement
 * (FA and DES Financials' valuation, PEB, GE, RV) reads the rows from here, so they read one basis.
 *
 * Splits between filings are the statements source's to restate (an SEC filing after a split restates the periods
 * before it, and the EPS basis check proves each figure, utils/sec-eps-basis); only splits after every filing on
 * file are moved here. Moving needs two things: the split's share terms (a factor in no share terms, a spin-off's
 * price adjustment, moves no share count) and evidence the rows are from before it: a filing date before the
 * ex-date, or a newest share count that sits from the served one by the split's ratio. Rows that sit from it by
 * neither, or by 1 (a source that already moved them), are withheld rather than guessed at.
 */

const PER_SHARE = ["eps", "basicEps"] as const satisfies readonly (keyof FinancialStatement)[];
const SHARE_COUNTS = ["basicShares", "dilutedShares", "ordinarySharesNumber", "shareIssued", "treasurySharesNumber"] as const satisfies readonly (keyof FinancialStatement)[];

/** A served share count this far from the statements' newest, either way, may be on another split basis: the splits are read. */
const MAY_DIFFER = Math.log(1.2);
/** This far, it is another basis: with no split history to say which, the statements' per-share figures are withheld. */
const DIFFERS = Math.log(1.4);
/** Two counts within 15% are on one basis (issuance, buybacks and the months between them). */
const SAME_BASIS = Math.log(1.15);

type Inputs = Pick<TickerFinancials, "annualStatements" | "quarterlyStatements" | "trailingStatement" | "fundamentals" | "quote">;

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
const isDay = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value);

function statementRows(financials: Pick<Inputs, "annualStatements" | "quarterlyStatements" | "trailingStatement">): FinancialStatement[] {
  return [...financials.annualStatements, ...financials.quarterlyStatements, ...financials.trailingStatement ? [financials.trailingStatement] : []];
}

const receipt = (financials: Pick<Inputs, "quote" | "fundamentals">) => !!(financials.quote?.isDepositaryReceipt
  || financials.fundamentals?.isDepositaryReceipt || financials.fundamentals?.shareBasis === "depositary_receipt"
  || financials.quote?.adrRatio || financials.fundamentals?.adrRatio);

const rowShares = (row: FinancialStatement) => [row.ordinarySharesNumber, row.dilutedShares, row.basicShares].find(positive);

/** The day the row's figures were filed: the latest filing any of them comes from; undefined for a row no filing dates. */
function filedOn(row: FinancialStatement): string | undefined {
  const dates = [row.dateEvidence?.filed, row.availableAt, ...Object.values(row.fieldAvailability ?? {}),
    ...Object.values(row.fieldSources ?? {}).map((source) => source?.filed), ...row.epsBasis?.evidence.map((item) => item.filed) ?? []]
    .filter(isDay).map((day) => day.slice(0, 10));
  return dates.sort().at(-1);
}

/** The served share count over the newest statement count, or null without both. */
function servedOverStated(financials: Inputs): number | null {
  const newest = statementRows(financials).filter((row) => isDay(row.date) && rowShares(row) !== undefined)
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  const stated = newest && rowShares(newest);
  const { quote, fundamentals } = financials;
  const served = positive(fundamentals?.sharesOutstanding) ? fundamentals.sharesOutstanding
    : positive(quote?.marketCap) && positive(quote?.price) ? quote.marketCap / quote.price : undefined;
  return stated && served ? served / stated : null;
}

/**
 * Whether the statements may be on an older share basis than the listing, which only its split history can say:
 * the server moved the listing's count across a recent split, or the served count sits from the statements' newest
 * by a fifth or more either way. A receipt's statements are per ordinary share and are read apart (share-multiples).
 */
export function mayPredateSplit(financials: Inputs): boolean {
  const rows = statementRows(financials);
  if (receipt(financials) || !rows.some((row) => PER_SHARE.some((key) => row[key] !== undefined) || rowShares(row) !== undefined)) return false;
  if (financials.fundamentals?.splitShareBasis) return true;
  const ratio = servedOverStated(financials);
  return ratio !== null && Math.abs(Math.log(ratio)) >= MAY_DIFFER;
}

function moveRow(row: FinancialStatement, basis: StatementTradingBasis): FinancialStatement {
  if (row.tradingBasis) return row;
  const shares = basis.splits.reduce((product, split) => product * split.shares, 1);
  const next: FinancialStatement = { ...row, tradingBasis: basis };
  for (const key of PER_SHARE) {
    const value = row[key];
    if (typeof value !== "number") continue;
    if (basis.status === "adjusted") next[key] = value / shares;
    else delete next[key];
  }
  for (const key of SHARE_COUNTS) {
    const value = row[key];
    if (typeof value !== "number") continue;
    if (basis.status === "adjusted") next[key] = value * shares;
    else delete next[key];
  }
  if (basis.status === "withheld") {
    next.unavailableEarnings = [...new Set([...row.unavailableEarnings ?? [], ...PER_SHARE])];
  }
  return next;
}

function withRows<T extends Inputs>(financials: T, move: (row: FinancialStatement) => FinancialStatement): T {
  const trailing = financials.trailingStatement;
  return {
    ...financials,
    annualStatements: financials.annualStatements.map(move),
    quarterlyStatements: financials.quarterlyStatements.map(move),
    // The row is spread whole, so the trailing block's own fields stay.
    ...trailing ? { trailingStatement: move(trailing) as typeof trailing } : {},
  };
}

/**
 * The financials with every statement row on the listing's trading basis (see above). `splits` is the listing's
 * split history, null when it could not be read: then rows whose newest count sits from the served one by 40% or
 * more are withheld, and others are left as they are. `today` (YYYY-MM-DD, UTC) bounds the splits already in the
 * prices; one announced for later is not.
 */
export function withStatementsOnTradingBasis<T extends Inputs>(
  financials: T,
  splits: readonly SplitAction[] | null,
  today = new Date().toISOString().slice(0, 10),
): T {
  const rows = statementRows(financials);
  if (rows.length === 0 || receipt(financials) || rows.some((row) => row.tradingBasis)) return financials;
  const ratio = servedOverStated(financials);
  if (splits === null) {
    return ratio !== null && Math.abs(Math.log(ratio)) >= DIFFERS
      ? withRows(financials, (row) => moveRow(row, { status: "withheld", splits: [] })) : financials;
  }
  const filed = rows.map(filedOn).filter(isDay).sort().at(-1);
  const after = filed ?? rows.map((row) => row.date).filter(isDay).sort().at(-1)?.slice(0, 10);
  if (!after) return financials;
  const pending: StatementSplit[] = splits.flatMap((split) => {
    const terms = splitShareTerms(split);
    const exDate = split.date?.slice(0, 10);
    if (!terms || !isDay(exDate) || exDate > today || exDate <= after) return [];
    return [{ exDate, terms, shares: split.toFactor! / split.fromFactor! }];
  }).sort((a, b) => a.exDate.localeCompare(b.exDate));
  if (pending.length === 0) return financials;
  const shares = pending.reduce((product, split) => product * split.shares, 1);
  const near = (value: number) => ratio !== null && Math.abs(Math.log(ratio / value)) < SAME_BASIS;
  // The newest count sits from the served one by the splits' ratio: the rows are from before them. By 1, a source
  // already moved them; a filing date before the ex-date says they cannot have been.
  const countsBefore = near(shares);
  const countsAfter = near(1);
  const adjusted: StatementTradingBasis = { status: "adjusted", splits: pending };
  const withheld: StatementTradingBasis = { status: "withheld", splits: pending };
  if (countsAfter && !countsBefore) {
    // Undated rows a source has moved already stand; a filed row says the figures could not be on the new basis.
    return filed ? withRows(financials, (row) => moveRow(row, withheld)) : financials;
  }
  return withRows(financials, (row) => moveRow(row, filedOn(row) || countsBefore ? adjusted : withheld));
}

/** The splits the rows were moved across, or withheld for, with how; null when none were. */
export function statementTradingBasis(statements: readonly Pick<FinancialStatement, "tradingBasis">[]): StatementTradingBasis | null {
  const withheld = statements.find((row) => row.tradingBasis?.status === "withheld")?.tradingBasis;
  return withheld ?? statements.find((row) => row.tradingBasis)?.tradingBasis ?? null;
}

const splitsText = (splits: readonly StatementSplit[]) => splits.map((split) => `the ${split.terms} split of ${split.exDate}`).join(" and ");

/**
 * What a view that sets prices beside the statements says of their basis: "EPS and share counts are moved onto the
 * basis of the 8-for-1 split of 2026-11-20, which no filing on file reflects yet." Null when nothing was moved.
 */
export function statementTradingBasisNote(statements: readonly Pick<FinancialStatement, "tradingBasis">[]): string | null {
  const basis = statementTradingBasis(statements);
  if (!basis) return null;
  if (basis.status === "adjusted") {
    return `EPS and share counts are moved onto the basis of ${splitsText(basis.splits)}, which no filing on file reflects yet.`;
  }
  return basis.splits.length
    ? `EPS and share counts are withheld: no filing on file reflects ${splitsText(basis.splits)}, and they cannot be told to be from before it.`
    : "EPS and share counts are withheld: they are on another share basis than the price, and the listing's splits could not be read.";
}

/** Whether the rows were moved across the split of this ex-date. */
export function statementsMovedAcross(statements: readonly Pick<FinancialStatement, "tradingBasis">[], exDate: string): boolean {
  return statements.some((row) => row.tradingBasis?.status === "adjusted" && row.tradingBasis.splits.some((split) => split.exDate === exDate));
}
