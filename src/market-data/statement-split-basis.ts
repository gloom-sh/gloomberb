import type { FinancialStatement, SplitAction, SplitShareBasis, StatementSplit, StatementTradingBasis, TickerFinancials } from "../types/financials";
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
 * price adjustment, moves no share count) and evidence the rows are from before it.
 *
 * The two kinds of figure are restated apart, so each is checked by its own count. EPS and the weighted counts it is
 * struck on are restated for a split before the figures are issued (IAS 33.64, ASC 260), and a data source often
 * restates them for a later one; the balance sheet's period-end count never is. A Hong Kong interim dated 30 Jun and
 * published after a 1-for-1 bonus issue of 10 Jul states EPS and diluted shares on the new basis beside the old
 * period-end count: its EPS stays, its count moves. A figure moves when its count sits from the served one by the
 * splits' ratio, or, in a row filed before the ex-date, when it sits by neither that nor 1; a filed row on the new
 * basis is withheld, and an undated row is never moved without its count saying so (kept when it sits by 1).
 */

const PER_SHARE = ["eps", "basicEps"] as const satisfies readonly (keyof FinancialStatement)[];
/** EPS and the counts it is struck on, restated together. */
const INCOME_FIELDS = [...PER_SHARE, "basicShares", "dilutedShares"] as const satisfies readonly (keyof FinancialStatement)[];
/** The balance sheet's period-end counts, which a market cap at a period end reads. */
const BALANCE_FIELDS = ["ordinarySharesNumber", "shareIssued", "treasurySharesNumber"] as const satisfies readonly (keyof FinancialStatement)[];
type FigureGroup = "income" | "balance";
const GROUPS = ["income", "balance"] as const satisfies readonly FigureGroup[];
type MovedField = (typeof INCOME_FIELDS)[number] | (typeof BALANCE_FIELDS)[number];
const GROUP_FIELDS: Record<FigureGroup, readonly MovedField[]> = { income: INCOME_FIELDS, balance: BALANCE_FIELDS };

/** A served share count this far from the statements' newest, either way, may be on another split basis: the splits are read. */
const MAY_DIFFER = Math.log(1.2);
/** This far, counts or EPS are on another basis: with no split history, both together withhold the rows (withoutSplitHistory). */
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

/**
 * The count a group of figures is checked by: basic shares first for EPS (the served count is the shares outstanding,
 * which diluted shares run above by convertibles and awards), the ordinary shares for the balance sheet's counts.
 * Berkshire's balance sheet counts its A shares (1.42M) beside 2.14B B-equivalent weighted shares and 2.13B served.
 */
const GROUP_SHARES: Record<FigureGroup, (row: FinancialStatement) => number | undefined> = {
  income: (row) => [row.basicShares, row.dilutedShares].find(positive),
  balance: (row) => (positive(row.ordinarySharesNumber) ? row.ordinarySharesNumber : undefined),
};

/** The day the row's figures were filed: the latest filing any of them comes from; undefined for a row no filing dates. */
function filedOn(row: FinancialStatement): string | undefined {
  const dates = [row.dateEvidence?.filed, row.availableAt, ...Object.values(row.fieldAvailability ?? {}),
    ...Object.values(row.fieldSources ?? {}).map((source) => source?.filed), ...row.epsBasis?.evidence.map((item) => item.filed) ?? []]
    .filter(isDay).map((day) => day.slice(0, 10));
  return dates.sort().at(-1);
}

/** The served share count over a group's count in the newest row that has one, or null without both. */
function servedOver(financials: Inputs, group: FigureGroup): number | null {
  const count = GROUP_SHARES[group];
  const newest = statementRows(financials).filter((row) => isDay(row.date) && count(row) !== undefined)
    .sort((a, b) => b.date.localeCompare(a.date))[0];
  const stated = newest && count(newest);
  const { quote, fundamentals } = financials;
  const served = positive(fundamentals?.sharesOutstanding) ? fundamentals.sharesOutstanding
    : positive(quote?.marketCap) && positive(quote?.price) ? quote.marketCap / quote.price : undefined;
  return stated && served ? served / stated : null;
}

/**
 * Whether the statements may be on an older share basis than the listing, which only its split history can say:
 * the server moved the listing's count across a recent split, or the served count sits from either kind of count by
 * a fifth or more either way. A receipt's statements are per ordinary share and are read apart (share-multiples).
 */
export function mayPredateSplit(financials: Inputs): boolean {
  const rows = statementRows(financials);
  if (receipt(financials) || !rows.some((row) => PER_SHARE.some((key) => row[key] !== undefined)
    || GROUPS.some((group) => GROUP_SHARES[group](row) !== undefined))) return false;
  if (financials.fundamentals?.splitShareBasis) return true;
  const far = (ratio: number | null) => ratio !== null && Math.abs(Math.log(ratio)) >= MAY_DIFFER;
  const income = servedOver(financials, "income");
  if (far(income)) return true;
  // Filed weighted counts on the served basis leave no split to find: one after the filings would move the served count
  // from them. The balance sheet's count alone, a class counted apart (Berkshire's A shares), asks nothing then.
  if (income !== null && rows.some((row) => filedOn(row) !== undefined)) return false;
  return far(servedOver(financials, "balance"));
}

type Outcome = StatementTradingBasis["eps"];

/**
 * What a group's figures in one row get from its count against the served one (`ratio`): moved when it sits from it
 * by the splits' ratio (`shares`), kept when by 1 in an undated row (the filer or a source restated them), withheld
 * when by 1 in a row filed before the ex-date (it cannot be on the new basis). By neither, a filed row moves (its
 * filing predates the split) and an undated one is withheld, never moved on its period end alone.
 */
function outcome(ratio: number | null, shares: number, dated: boolean): Outcome {
  const near = (value: number) => ratio !== null && Math.abs(Math.log(ratio / value)) < SAME_BASIS;
  const before = near(shares), after = near(1);
  if (before && !after) return "adjusted";
  if (after && !before) return dated ? "withheld" : "kept";
  return dated ? "adjusted" : "withheld";
}

function moveRow(row: FinancialStatement, basis: StatementTradingBasis): FinancialStatement {
  if (row.tradingBasis || (basis.eps === "kept" && basis.counts === "kept")) return row;
  const shares = basis.splits.reduce((product, split) => product * split.shares, 1);
  const next: FinancialStatement = { ...row, tradingBasis: basis };
  for (const group of GROUPS) {
    const status = group === "income" ? basis.eps : basis.counts;
    if (status === "kept") continue;
    for (const key of GROUP_FIELDS[group]) {
      const value = row[key];
      if (typeof value !== "number") continue;
      if (status === "withheld") delete next[key];
      else next[key] = (PER_SHARE as readonly MovedField[]).includes(key) ? value / shares : value * shares;
    }
  }
  if (basis.eps === "withheld") {
    next.unavailableEarnings = [...new Set([...row.unavailableEarnings ?? [], ...PER_SHARE])];
  }
  return next;
}

/** The split the server moved the listing's count across (`splitShareBasis`), in whole share terms; null without one. */
function markedSplit(basis: SplitShareBasis | undefined): SplitAction | null {
  if (!basis || !isDay(basis.exDate) || !positive(basis.priceFactor)) return null;
  const shares = 1 / basis.priceFactor;
  for (let before = 1; before <= 20; before++) {
    const after = Math.round(shares * before);
    if (after > 0 && Math.abs(after / before / shares - 1) < 1e-4) return { date: basis.exDate.slice(0, 10), fromFactor: before, toFactor: after };
  }
  return null;
}

/** A quarter's length in days, with room for 52/53-week fiscal quarters. */
const QUARTER_DAYS = [80, 100] as const;

/**
 * The statements' EPS over the served one, both trailing: the newest four quarters' summed when they run back to back,
 * in the served EPS's currency. Null without both, or when either is not positive.
 */
function statedOverServedEps(financials: Inputs): number | null {
  const served = financials.fundamentals?.eps;
  if (!positive(served)) return null;
  const quarters = financials.quarterlyStatements.filter((row) => isDay(row.date) && typeof row.eps === "number" && Number.isFinite(row.eps))
    .sort((a, b) => b.date.localeCompare(a.date)).slice(0, 4);
  if (quarters.length < 4) return null;
  const days = (a: string, b: string) => (Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10))) / 86_400_000;
  if (quarters.slice(1).some((row, index) => {
    const gap = days(quarters[index]!.date, row.date);
    return gap < QUARTER_DAYS[0] || gap > QUARTER_DAYS[1];
  })) return null;
  const currency = financials.fundamentals?.epsCurrency?.trim().toUpperCase();
  if (currency && quarters.some((row) => row.currency && row.currency.trim().toUpperCase() !== currency)) return null;
  const stated = quarters.reduce((sum, row) => sum + row.eps!, 0);
  return positive(stated) ? stated / served : null;
}

/**
 * The financials when the split history could not be read and the server names no split: left as they are unless the
 * statements' EPS sits from the served one as far, and the same way, as their counts do, which only a split after
 * them does. A share class counted apart (Berkshire's A shares) or a line of H shares moves the count and not the EPS.
 */
function withoutSplitHistory<T extends Inputs>(financials: T): T {
  const counts = servedOver(financials, "income");
  const eps = statedOverServedEps(financials);
  const apart = (ratio: number | null): ratio is number => ratio !== null && Math.abs(Math.log(ratio)) >= DIFFERS;
  if (!apart(counts) || !apart(eps) || Math.sign(Math.log(counts)) !== Math.sign(Math.log(eps))) return financials;
  return withRows(financials, (row) => moveRow(row, { eps: "withheld", counts: "withheld", splits: [] }));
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
 * split history, null when it could not be read (or not in time): then the split the server says it moved the
 * listing's count across stands in for it, and without one the rows are withheld only on an EPS that moved with the
 * counts (withoutSplitHistory). `today` (YYYY-MM-DD, UTC) bounds the splits already in the prices; one announced for
 * later is not.
 */
export function withStatementsOnTradingBasis<T extends Inputs>(
  financials: T,
  splits: readonly SplitAction[] | null,
  today = new Date().toISOString().slice(0, 10),
): T {
  const rows = statementRows(financials);
  if (rows.length === 0 || receipt(financials) || rows.some((row) => row.tradingBasis)) return financials;
  if (splits === null) {
    const marked = markedSplit(financials.fundamentals?.splitShareBasis);
    if (!marked) return withoutSplitHistory(financials);
    splits = [marked];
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
  // Each kind of figure by its own count in the newest row that has one: EPS by the weighted counts restated with it,
  // the period-end counts by the balance sheet's, never one by the other.
  const income = servedOver(financials, "income");
  const balance = servedOver(financials, "balance");
  return withRows(financials, (row) => {
    const dated = filedOn(row) !== undefined;
    return moveRow(row, { eps: outcome(income, shares, dated), counts: outcome(balance, shares, dated), splits: pending });
  });
}

const splitsText = (splits: readonly StatementSplit[]) => splits.map((split) => `the ${split.terms} split of ${split.exDate}`).join(" and ");
const sentenceCase = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/**
 * What a view that sets prices beside the statements says of their basis: "EPS and share counts are moved onto the
 * basis of the 8-for-1 split of 2026-11-20, which no filing on file reflects yet." Null when nothing was moved or
 * withheld. A row that withheld a kind of figure speaks for it over one that moved it.
 */
export function statementTradingBasisNote(statements: readonly Pick<FinancialStatement, "tradingBasis">[]): string | null {
  const bases = statements.flatMap((row) => (row.tradingBasis ? [row.tradingBasis] : []));
  if (bases.length === 0) return null;
  const rank: Record<Outcome, number> = { withheld: 2, adjusted: 1, kept: 0 };
  const worst = (pick: (basis: StatementTradingBasis) => Outcome) => bases.map(pick).sort((a, b) => rank[b] - rank[a])[0]!;
  const eps = worst((basis) => basis.eps);
  const counts = worst((basis) => basis.counts);
  const splits = bases.find((basis) => basis.splits.length)?.splits ?? [];
  const subject = (status: Outcome) => [eps === status ? "EPS" : "", counts === status ? (eps === status ? "share counts" : "period-end share counts") : ""]
    .filter(Boolean).join(" and ");
  const verb = (status: Outcome) => (eps === status && counts !== status ? "is" : "are");
  const sentences: string[] = [];
  if (eps === "adjusted" || counts === "adjusted") {
    // EPS restated for a split after the period end beside a period-end count, which never is.
    const reason = eps === "kept" ? "which came after their period end; EPS already reflects it" : "which no filing on file reflects yet";
    sentences.push(`${sentenceCase(subject("adjusted"))} ${verb("adjusted")} moved onto the basis of ${splitsText(splits)}, ${reason}.`);
  }
  if (eps === "withheld" || counts === "withheld") {
    sentences.push(splits.length
      ? `${sentenceCase(subject("withheld"))} ${verb("withheld")} withheld: no filing on file reflects ${splitsText(splits)}, and they cannot be told to be from before it.`
      : `${sentenceCase(subject("withheld"))} ${verb("withheld")} withheld: they are on another share basis than the price, and the listing's splits could not be read.`);
  }
  return sentences.length ? sentences.join(" ") : null;
}

/** Whether the rows' EPS is on the basis of the split of this ex-date: moved across it, or restated for it already. */
export function statementsMovedAcross(statements: readonly Pick<FinancialStatement, "tradingBasis">[], exDate: string): boolean {
  return statements.some((row) => row.tradingBasis && row.tradingBasis.eps !== "withheld"
    && row.tradingBasis.splits.some((split) => split.exDate === exDate));
}
