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

    // Filings on which this concept revised the latest prior report of the exact same span (e.g. discontinued operations).
    const restatingFilings = new Set<string>();
    const revisedWithin = new Set<Fact>();
    for (const later of concept) {
      const sameSpan = concept.filter((other) => other.start === later.start && other.end === later.end);
      const prior = sameSpan.filter((other) => other.filed < later.filed).sort(byFiled).at(-1);
      const sameDayConflict = sameSpan.some((other) =>
        other.filed === later.filed && !sameFiling(other, later) && isRevision(other, later));
      if ((prior && isRevision(prior, later)) || sameDayConflict) {
        restatingFilings.add(filingKey(later));
        if (later.start >= year.start && later.end <= year.end) revisedWithin.add(later);
      }
    }

    // Derive Q4 = FY - 9M only with positive evidence that both figures are on one presentation:
    // 1. Both come from the same filing;
    // 2. Both come from the same un-restated filing sequence with no restatement on either filing or between them; or
    // 3. The comparative 9M is bracketed by an un-restated confirming 10-K repeating `year` unchanged,
    //    with no intervening revision of FY or 9M.
    let matchedNine: Fact | undefined;
    if (new Set(nineMonthFacts.map((fact) => fact.end)).size === 1) {
      const sameFilingNines = nineMonthFacts.filter((fact) => sameFiling(fact, year));
      if (sameFilingNines.length > 0) {
        if (sameFilingNines.every((fact) => !isRevision(sameFilingNines[0]!, fact))) {
          matchedNine = sameFilingNines[0];
        }
      } else {
        if (!restatingFilings.has(filingKey(year))) {
          const onFileCandidates = nineMonthFacts.filter((fact) => fact.filed <= year.filed);
          const onFile = onFileCandidates.at(-1);
          const onFileUnique = onFile != null && onFileCandidates
            .filter((fact) => fact.filed === onFile.filed)
            .every((fact) => !isRevision(onFile, fact));
          const restatedBetween = onFile != null && [...revisedWithin].some((fact) =>
            fact.filed > onFile.filed && fact.filed <= year.filed);
          if (onFile && onFileUnique && !restatingFilings.has(filingKey(onFile)) && !restatedBetween) {
            matchedNine = onFile;
          }
        }
        if (!matchedNine) {
          const annualSpan = concept
            .filter((fact) =>
              fact.start === year.start
              && fact.end === year.end
              && /^10-K(?:\/A)?$/.test(fact.form ?? ""))
            .sort(byFiled);
          const yearIndex = annualSpan.lastIndexOf(year);
          if (yearIndex >= 0) {
            let earliestIndex = yearIndex;
            while (earliestIndex > 0 && !isRevision(year, annualSpan[earliestIndex - 1]!)) earliestIndex -= 1;
            let latestIndex = yearIndex;
            while (latestIndex + 1 < annualSpan.length && !isRevision(year, annualSpan[latestIndex + 1]!)) latestIndex += 1;
            const earliestSame = annualSpan[earliestIndex]!;
            for (let i = earliestIndex + 1; i <= latestIndex; i += 1) {
              const confirming = annualSpan[i]!;
              if (sameFiling(confirming, earliestSame) || confirming.filed <= earliestSame.filed) continue;
              if (restatingFilings.has(filingKey(confirming))) continue;
              const annualUnchangedThroughout = annualSpan
                .filter((fact) => fact.filed >= earliestSame.filed && fact.filed <= confirming.filed)
                .every((fact) => !isRevision(year, fact));
              if (!annualUnchangedThroughout) continue;
              const bracketed = nineMonthFacts.filter((fact) =>
                fact.filed > earliestSame.filed
                && fact.filed <= confirming.filed
                && days(year.end, fact.filed) <= RESTATEMENT_WINDOW_DAYS);
              if (bracketed.length === 0) continue;
              const first = bracketed[0]!;
              const allAgree = bracketed.every((fact) => !isRevision(first, fact));
              const restatedAfter = [...revisedWithin].some((fact) =>
                fact.filed > first.filed && fact.filed <= confirming.filed);
              if (allAgree && !restatedAfter) {
                matchedNine = first;
                break;
              }
            }
          }
        }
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
