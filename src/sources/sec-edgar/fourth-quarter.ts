import type { FinancialStatement, StatementGapField } from "../../types/financials";
import { areNearbyFinancialPeriodEnds } from "../../utils/financial-statements";
import { withStatementGaps } from "../../utils/statement-gaps";

/**
 * Fiscal fourth quarters are rarely filed on their own: a US filer's Q4 is the 10-K year less the Q3
 * 10-Q's nine months, and vendors derive it the same way.
 */

/** A company-facts duration observation of one line. */
export interface SecDurationFact {
  concept?: string;
  tagPriority?: number;
  start?: string;
  end?: string;
  val?: number;
  filed?: string;
  form?: string;
  accn?: string;
}

/** One fiscal year of an SEC line, as used to check fourth quarters. */
export interface SecFourthQuarter {
  /** Fiscal year end, which is also the fourth quarter's period end. */
  date: string;
  /** Statement lines the SEC line measures. */
  fields: StatementGapField[];
  annual: number;
  /** The reported fourth quarter, or the full year less nine months; absent when the restatement guard applies. */
  fourthQuarter?: number;
}

const DAY_MS = 86_400_000;
/** Largest vendor full-year difference that still counts as the same measure. */
const ANNUAL_TOLERANCE = 0.005;
/** Largest vendor fourth-quarter difference from SEC's that is accepted. */
const FOURTH_QUARTER_TOLERANCE = 0.05;
/** Filings up to the following year's 10-K, which carry this year's comparatives. */
const RESTATEMENT_WINDOW_DAYS = 460;

function days(start: string, end: string): number {
  return (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS;
}

type Fact = Required<Pick<SecDurationFact, "start" | "end" | "val" | "filed">> & SecDurationFact;

function isFact(fact: SecDurationFact): fact is Fact {
  return typeof fact.val === "number" && Number.isFinite(fact.val)
    && [fact.start, fact.end, fact.filed].every((date) => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date))
    && Number.isFinite(days(fact.start!, fact.end!));
}

function byFiled(left: Fact, right: Fact): number {
  return left.filed.localeCompare(right.filed);
}

/** The coarsest reporting unit either amount shows, up to millions. */
function roundingUnit(left: number, right: number): number {
  let unit = 1;
  for (const value of [left, right]) {
    let candidate = 1;
    while (candidate < 1_000_000 && value % (candidate * 10) === 0) candidate *= 10;
    unit = Math.max(unit, candidate);
  }
  return unit;
}

/**
 * A re-reported amount that differs beyond rounding: by more than the coarser
 * reporting unit (a filer that moves from thousands to millions re-rounds
 * every comparative) and by more than 0.05%.
 */
function isRevision(earlier: Fact, later: Fact): boolean {
  const difference = Math.abs(later.val - earlier.val);
  return difference > roundingUnit(earlier.val, later.val)
    && difference > 0.0005 * Math.max(Math.abs(earlier.val), Math.abs(later.val));
}

function filingKey(fact: Fact): string {
  return fact.accn ? `accn:${fact.accn}` : `filed:${fact.filed}`;
}

function sameFiling(left: Fact, right: Fact): boolean {
  return left.accn && right.accn ? left.accn === right.accn : left.filed === right.filed;
}

/**
 * Verifies that interim cumulative spans and standalone quarters filed from
 * `anchor.filed` through `nineMonths.filed` form one consistent presentation
 * (`Q1 + Q2 = 6M`, `6M + Q3 = 9M`) with no mid-year restatements between them.
 */
function interimChainAddsUp(within: readonly Fact[], anchor: Fact, nineMonths: Fact): boolean {
  const cumulative = within.filter((fact) =>
    fact.start === nineMonths.start
    && fact.end <= nineMonths.end
    && fact.filed >= anchor.filed
    && fact.filed <= nineMonths.filed);
  const ends = [...new Set(cumulative.map((fact) => fact.end))].sort();
  if (ends.length < 3 || ends.at(-1) !== nineMonths.end) return false;
  // Reject if any interim span within [anchor.filed, nineMonths.filed] was itself restated by another filing in the window.
  for (const fact of within) {
    if (fact.end > nineMonths.end || fact.filed < anchor.filed || fact.filed > nineMonths.filed) continue;
    if (within.some((later) =>
      later.start === fact.start
      && later.end === fact.end
      && later.filed > fact.filed
      && later.filed <= nineMonths.filed
      && isRevision(fact, later))) {
      return false;
    }
  }
  let before: Fact | undefined;
  for (const end of ends) {
    const toDate = end === nineMonths.end
      ? nineMonths
      : cumulative.filter((fact) => fact.end === end).sort(byFiled).at(-1);
    if (!toDate) return false;
    if (before) {
      const gapDays = days(before.end, end);
      if (gapDays < 70 || gapDays > 110) return false;
      const quarter = within.find((fact) =>
        sameFiling(fact, toDate)
        && fact.end === end
        && fact.start > before!.end
        && days(fact.start, end) >= 70
        && days(fact.start, end) <= 110);
      if (!quarter) return false;
      const diff = Math.abs(toDate.val - before.val - quarter.val);
      const tol = Math.max(roundingUnit(toDate.val, before.val) * 2, Math.abs(quarter.val) / 1000);
      if (diff > tol) return false;
    }
    before = toDate;
  }
  return true;
}

/** The fiscal years one SEC line can check, from its company-facts observations. */
export function secFourthQuarters(fields: StatementGapField[], observations: readonly SecDurationFact[]): SecFourthQuarter[] {
  const facts = observations.filter(isFact);
  const years = new Map<string, Fact>();
  for (const fact of facts) {
    const length = days(fact.start, fact.end);
    if (!/^10-K(?:\/A)?$/.test(fact.form ?? "") || length < 335 || length > 395) continue;
    // Tags are ordered fallbacks; within one tag the latest filing wins.
    const selected = years.get(fact.end);
    if (!selected || (fact.tagPriority ?? 0) < (selected.tagPriority ?? 0)
      || ((fact.tagPriority ?? 0) === (selected.tagPriority ?? 0) && fact.filed > selected.filed)) years.set(fact.end, fact);
  }
  const result: SecFourthQuarter[] = [];
  for (const year of years.values()) {
    const concept = facts.filter((fact) => fact.concept === year.concept);
    // A directly reported fourth quarter needs no arithmetic.
    const reported = concept.filter((fact) => {
      const length = days(fact.start, fact.end);
      return fact.end === year.end && length >= 60 && length <= 120;
    }).sort(byFiled).at(-1);
    if (reported) {
      result.push({ date: year.end, fields, annual: year.val, fourthQuarter: reported.val });
      continue;
    }
    const within = concept.filter((fact) => fact.start >= year.start && fact.end < year.end);
    const nineMonthFacts = within.filter((fact) => {
      const length = days(fact.start, fact.end);
      return fact.start === year.start && length >= 250 && length <= 290;
    }).sort(byFiled);
    if (nineMonthFacts.length === 0) continue;

    // Filings on which this concept revised an earlier report of the same span (e.g. discontinued operations).
    const restatingFilings = new Set<string>();
    for (const later of concept) {
      if (concept.some((earlier) => earlier.start === later.start && earlier.end === later.end
        && earlier.filed < later.filed && isRevision(earlier, later))) {
        restatingFilings.add(filingKey(later));
      }
    }
    // Whether `year` itself revised an earlier 10-K for the exact same annual span.
    const yearRevisedOwnSpan = concept.some((earlier) =>
      earlier.start === year.start
      && earlier.end === year.end
      && earlier.filed < year.filed
      && isRevision(earlier, year));
    // Whether the 10-K carrying `year` restated any comparative or revised `year` itself.
    const yearRestated = restatingFilings.has(filingKey(year)) || yearRevisedOwnSpan;

    const sameFilingNine = nineMonthFacts.find((fact) => sameFiling(fact, year));
    const onFile = nineMonthFacts.filter((fact) => fact.filed <= year.filed).at(-1);
    const postYearNine = nineMonthFacts.filter((fact) =>
      fact.filed > year.filed && !sameFiling(fact, year) && days(year.end, fact.filed) <= RESTATEMENT_WINDOW_DAYS);
    const firstPostYearNine = postYearNine[0];
    // Any revision of 9M after `firstPostYearNine` indicates a second, separate restatement.
    const laterSeparateNineRevision = firstPostYearNine != null && nineMonthFacts.some((later) =>
      later.filed > firstPostYearNine.filed && isRevision(firstPostYearNine, later));
    // Confirming later 10-K repeating `year` unchanged proves no restatement occurred between `year` and that later 10-K.
    const confirmedUnchangedAfter = (afterFiled: string) => concept.some((later) =>
      later.start === year.start
      && later.end === year.end
      && /^10-K(?:\/A)?$/.test(later.form ?? "")
      && later.filed > afterFiled
      && !isRevision(year, later));

    let matchedNine: Fact | undefined;
    if (sameFilingNine) {
      matchedNine = sameFilingNine;
    } else if (!yearRestated) {
      // Unrestated 10-K: pair with the unrestated 9M on file when the 10-K was filed,
      // unless an intervening restatement changed the interim spans before the 10-K.
      if (onFile && !restatingFilings.has(filingKey(onFile))) {
        const laterWithinBeforeYear = within.some((later) =>
          later.end <= onFile.end
          && later.filed > onFile.filed
          && later.filed <= year.filed
          && within.some((earlier) => earlier.start === later.start && earlier.end === later.end
            && earlier.filed < later.filed && isRevision(earlier, later)));
        const nineRestatedAfterYear = postYearNine.some((later) => isRevision(onFile, later));
        if (!laterWithinBeforeYear && !nineRestatedAfterYear) matchedNine = onFile;
      } else if (!onFile && firstPostYearNine && !restatingFilings.has(filingKey(firstPostYearNine)) && !laterSeparateNineRevision) {
        matchedNine = firstPostYearNine;
      }
    } else if (!yearRevisedOwnSpan) {
      // First 10-K for this fiscal year adopted a restatement (e.g. discontinued operations).
      const onFileRestated = onFile != null && restatingFilings.has(filingKey(onFile));
      const postRevisedOnFile = firstPostYearNine != null && (onFile == null || isRevision(onFile, firstPostYearNine));
      if (onFile && onFileRestated) {
        // Change already adopted during the year: accept `onFile` only if no later 9M revised it onto a second basis.
        if (!postRevisedOnFile && !postYearNine.some((later) => isRevision(onFile, later))) {
          matchedNine = onFile;
        }
      } else if (firstPostYearNine && !laterSeparateNineRevision && postRevisedOnFile) {
        // Restatement adopted at the 10-K: require positive evidence tying `firstPostYearNine`
        // to `year`'s presentation (full post-10-K interim arithmetic chain or a later 10-K
        // confirming `year` unchanged past `firstPostYearNine`), with no later restatement.
        if (interimChainAddsUp(within, year, firstPostYearNine) || confirmedUnchangedAfter(firstPostYearNine.filed)) {
          matchedNine = firstPostYearNine;
        }
      }
    } else if (firstPostYearNine && !laterSeparateNineRevision) {
      // `year` itself revised an earlier 10-K (successive restatement): never pair with pre-`year`
      // 9M facts; only accept a post-`year` comparative chain verified on `year`'s presentation.
      const revisedAfterPrev = onFile == null || isRevision(onFile, firstPostYearNine);
      if (revisedAfterPrev && (interimChainAddsUp(within, year, firstPostYearNine) || confirmedUnchangedAfter(firstPostYearNine.filed))) {
        matchedNine = firstPostYearNine;
      }
    }

    result.push({
      date: year.end,
      fields,
      annual: year.val,
      ...(matchedNine ? { fourthQuarter: year.val - matchedNine.val } : {}),
    });
  }
  return result.sort((left, right) => left.date.localeCompare(right.date));
}

/** SEC quarterly rows with a gap for each guarded fourth quarter SEC did not report directly. */
export function withGuardedFourthQuarters(rows: FinancialStatement[], checks: readonly SecFourthQuarter[]): FinancialStatement[] {
  const byDate = new Map(rows.map((row) => [row.date, row]));
  for (const check of checks) {
    if (check.fourthQuarter !== undefined) continue;
    const row = byDate.get(check.date) ?? { date: check.date, dateSource: "sec" as const, currency: "USD" };
    const fields = check.fields.filter((field) => typeof row[field] !== "number");
    if (fields.length) byDate.set(check.date, withStatementGaps(row, fields));
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
}

function sameUsdPeriod(row: FinancialStatement, date: string): boolean {
  return (row.currency === undefined || row.currency === "USD") && areNearbyFinancialPeriodEnds(row.date, date);
}

/** A vendor's quarterly rows with a gap for each fourth quarter SEC's filings contradict. */
function withCheckedFourthQuarters(
  vendor: { annualStatements: readonly FinancialStatement[]; quarterlyStatements: readonly FinancialStatement[] },
  checks: readonly SecFourthQuarter[],
): FinancialStatement[] {
  return vendor.quarterlyStatements.map((row) => {
    const gaps = new Set<StatementGapField>();
    for (const check of checks) {
      if (!sameUsdPeriod(row, check.date)) continue;
      const annual = vendor.annualStatements.find((candidate) => sameUsdPeriod(candidate, check.date));
      for (const field of check.fields) {
        const fourthQuarter = row[field];
        if (typeof fourthQuarter !== "number" || !Number.isFinite(fourthQuarter)) continue;
        if (check.fourthQuarter === undefined) {
          gaps.add(field);
          continue;
        }
        const vendorAnnual = annual?.[field];
        if (typeof vendorAnnual !== "number" || !Number.isFinite(vendorAnnual)
          || Math.abs(vendorAnnual - check.annual) > ANNUAL_TOLERANCE * Math.abs(check.annual)) continue;
        if (Math.abs(fourthQuarter - check.fourthQuarter) > FOURTH_QUARTER_TOLERANCE * Math.abs(check.fourthQuarter)) gaps.add(field);
      }
    }
    return withStatementGaps(row, [...gaps]);
  });
}
