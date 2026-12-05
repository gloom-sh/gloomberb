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
  unit?: string;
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
  /** Filing date of the latest filing used for fourthQuarter, when present. */
  filed?: string;
}

const DAY_MS = 86_400_000;
/** Largest vendor full-year difference that still counts as the same measure. */
const ANNUAL_TOLERANCE = 0.005;
/** Largest vendor fourth-quarter difference from SEC's that is accepted. */
const FOURTH_QUARTER_TOLERANCE = 0.05;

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

/**
 * The coarsest reporting unit either amount shows:
 * - per-share units (`.../shares`): $0.01 cent rounding;
 * - integer currency/share amounts: power-of-10 unit up to millions (ignoring 0);
 * - all other units or fractional values: 0.
 */
function roundingUnit(left: number, right: number, unit?: string): number {
  const normalizedUnit = unit ?? "USD";
  if (normalizedUnit.includes("/shares")) return 0.01;
  if (!(/^[A-Z]{3}$/.test(normalizedUnit) || normalizedUnit === "shares")
    || !Number.isInteger(left) || !Number.isInteger(right)) return 0;
  let precision = 1;
  for (const value of [left, right]) {
    if (value === 0) continue;
    let candidate = 1;
    while (candidate < 1_000_000 && value % (candidate * 10) === 0) candidate *= 10;
    precision = Math.max(precision, candidate);
  }
  return precision;
}

/**
 * A re-reported amount that differs beyond rounding: by more than the coarser
 * reporting unit (a filer that moves from thousands to millions re-rounds
 * every comparative) and by more than 0.05%.
 */
function isRevision(
  earlier: Pick<Fact, "val" | "unit">,
  later: Pick<Fact, "val" | "unit">,
): boolean {
  const difference = Math.abs(later.val - earlier.val);
  return difference > roundingUnit(earlier.val, later.val, later.unit ?? earlier.unit)
    && difference > 0.0005 * Math.max(Math.abs(earlier.val), Math.abs(later.val));
}

function sameFiling(left: Pick<SecDurationFact, "accn" | "filed">, right: Pick<SecDurationFact, "accn" | "filed">): boolean {
  return left.accn && right.accn ? left.accn === right.accn : left.filed === right.filed;
}

/** Filing dates on which any observation revised the latest prior report of any span. */
export function restatingFilingDates(
  observations: readonly SecDurationFact[],
  sameFigure?: (earlier: SecDurationFact, later: SecDurationFact) => boolean,
): Set<string> {
  const dated = observations.filter((fact): fact is Required<Pick<SecDurationFact, "end" | "val" | "filed">> & SecDurationFact =>
    typeof fact.val === "number" && Number.isFinite(fact.val)
    && typeof fact.end === "string" && /^\d{4}-\d{2}-\d{2}$/.test(fact.end)
    && typeof fact.filed === "string" && /^\d{4}-\d{2}-\d{2}$/.test(fact.filed)
    && (fact.start === undefined || /^\d{4}-\d{2}-\d{2}$/.test(fact.start)));
  const bySpan = new Map<string, Array<Required<Pick<SecDurationFact, "end" | "val" | "filed">> & SecDurationFact>>();
  for (const fact of dated) {
    const key = `${fact.concept ?? ""}:${fact.unit ?? "USD"}:${fact.start ?? ""}:${fact.end}`;
    bySpan.set(key, [...bySpan.get(key) ?? [], fact]);
  }
  const revised = (earlier: Required<Pick<SecDurationFact, "end" | "val" | "filed">> & SecDurationFact, later: Required<Pick<SecDurationFact, "end" | "val" | "filed">> & SecDurationFact) =>
    !sameFigure?.(earlier, later) && isRevision(earlier, later);
  const dates = new Set<string>();
  for (const sameSpan of bySpan.values()) {
    for (const later of sameSpan) {
      const prior = sameSpan.filter((other) => other.filed < later.filed).sort((a, b) => a.filed.localeCompare(b.filed)).at(-1);
      const sameDayConflict = sameSpan.some((other) =>
        other.filed === later.filed && !sameFiling(other, later) && revised(other, later));
      if ((prior && revised(prior, later)) || sameDayConflict) {
        dates.add(later.filed);
      }
    }
  }
  return dates;
}

/** The fiscal years one SEC line can check, from its company-facts observations. */
export function secFourthQuarters(
  fields: StatementGapField[],
  observations: readonly SecDurationFact[],
  externalRestatingDates?: ReadonlySet<string>,
): SecFourthQuarter[] {
  const facts = observations.filter(isFact);
  const restatingDates = new Set<string>([
    ...restatingFilingDates(facts),
    ...(externalRestatingDates ?? []),
  ]);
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
    const yearUnit = year.unit ?? "USD";
    const concept = facts.filter((fact) => fact.concept === year.concept && (fact.unit ?? "USD") === yearUnit);
    // A directly reported fourth quarter needs no arithmetic.
    const reported = concept.filter((fact) => {
      const length = days(fact.start, fact.end);
      return fact.end === year.end && length >= 60 && length <= 120;
    }).sort(byFiled).at(-1);
    if (reported) {
      result.push({ date: year.end, fields, annual: year.val, fourthQuarter: reported.val, filed: reported.filed });
      continue;
    }
    const within = concept.filter((fact) => fact.start >= year.start && fact.end < year.end);
    const nineMonthFacts = within.filter((fact) => {
      const length = days(fact.start, fact.end);
      return fact.start === year.start && length >= 250 && length <= 290;
    }).sort(byFiled);
    if (nineMonthFacts.length === 0) continue;

    // Derive Q4 = FY - 9M only when both share concept and unit and either:
    // 1. Both come from the same filing; or
    // 2. Both values stay unchanged in every re-report, and no filing from the earlier of 9M's filing
    //    and FY's original 10-K through the latest filing reporting either value contains any restatement.
    let matchedNine: Fact | undefined;
    let derivedFiled: string | undefined;
    if (new Set(nineMonthFacts.map((fact) => fact.end)).size === 1) {
      const yearSpan = concept
        .filter((fact) =>
          fact.start === year.start
          && fact.end === year.end
          && /^10-K(?:\/A)?$/.test(fact.form ?? ""))
        .sort(byFiled);
      const sameFilingNines = nineMonthFacts.filter((fact) => sameFiling(fact, year));
      if (sameFilingNines.length > 0) {
        const sameFilingYears = yearSpan.filter((fact) => sameFiling(fact, year));
        if (sameFilingNines.every((fact) => !isRevision(sameFilingNines[0]!, fact))
          && sameFilingYears.every((fact) => !isRevision(year, fact))) {
          matchedNine = sameFilingNines[0];
          derivedFiled = year.filed;
        }
      } else if (yearSpan.length > 0
        && yearSpan.every((fact) => !isRevision(year, fact))
        && nineMonthFacts.every((fact) => !isRevision(nineMonthFacts[0]!, fact))) {
        const originalYear = yearSpan[0]!;
        const latestYearFiled = yearSpan.at(-1)!.filed;
        const earliestNineFiled = nineMonthFacts[0]!.filed;
        const latestNineFiled = nineMonthFacts.at(-1)!.filed;
        const windowStart = earliestNineFiled < originalYear.filed ? earliestNineFiled : originalYear.filed;
        const windowEnd = latestYearFiled > latestNineFiled ? latestYearFiled : latestNineFiled;
        const hasRestatement = [...restatingDates].some((filed) => filed >= windowStart && filed <= windowEnd);
        if (!hasRestatement) {
          const usedNine = nineMonthFacts.filter((fact) => fact.filed <= originalYear.filed).at(-1) ?? nineMonthFacts[0]!;
          matchedNine = usedNine;
          derivedFiled = year.filed >= usedNine.filed ? year.filed : usedNine.filed;
        }
      }
    }

    result.push({
      date: year.end,
      fields,
      annual: year.val,
      ...(matchedNine ? { fourthQuarter: year.val - matchedNine.val, filed: derivedFiled } : {}),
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
