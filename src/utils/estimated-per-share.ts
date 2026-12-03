import type { FinancialStatement, StatementPerShareEstimate } from "../types/financials";
import { MISSING_VALUE } from "./format";

/**
 * EPS Gloom Cloud estimated for a period no EPS was reported for: the period's
 * net income to common over the average of its share counts at start and end
 * (`perShareDerived` on a statement row). Every view shows such a figure as an
 * estimate, the way the app marks other worked-out figures: it leads with
 * ESTIMATE_MARK, and the view says once what the mark means
 * (ESTIMATED_PER_SHARE_NOTE). A chart point says `Estimated` (its provenance
 * quality). A figure worked out from an estimated one (a TTM sum, a P/E on it)
 * is an estimate too.
 */
const ESTIMATE_MARK = "≈";
export const ESTIMATED_PER_SHARE_NOTE = "≈ Estimated from net income and shares.";

/** The lines a row's estimate can cover. */
const ESTIMATED_PER_SHARE_FIELDS = ["eps", "basicEps", "basicShares"] as const;
export type EstimatedPerShareField = (typeof ESTIMATED_PER_SHARE_FIELDS)[number];

type EstimateRow = Pick<FinancialStatement, "perShareDerived"> & Partial<Record<EstimatedPerShareField, number>>;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Whether a row's `field` (diluted EPS by default) holds a figure that is an estimate. */
export function isEstimatedPerShare(row: EstimateRow | null | undefined, field: string = "eps"): boolean {
  const fields = row?.perShareDerived?.fields;
  return Array.isArray(fields) && fields.includes(field as EstimatedPerShareField)
    && finite((row as Record<string, unknown>)[field]);
}

/** A figure's text, led by the estimate mark when it is one; a missing figure, or one marked already, stays as it is. */
export function withEstimateMark(text: string, estimated: boolean): string {
  const shown = text.trim();
  return estimated && shown && shown !== MISSING_VALUE && !shown.startsWith(ESTIMATE_MARK) ? `${ESTIMATE_MARK}${text}` : text;
}

/** The note for a view whose rows show an estimated figure among `fields`; null when none does. */
export function estimatedPerShareNote(
  rows: ReadonlyArray<EstimateRow | null | undefined>,
  fields: Iterable<string> = ESTIMATED_PER_SHARE_FIELDS,
): string | null {
  const shown = [...fields];
  return rows.some((row) => shown.some((field) => isEstimatedPerShare(row, field))) ? ESTIMATED_PER_SHARE_NOTE : null;
}

/**
 * Marks `target` (a row merged from two, or a sum of periods) as an estimate
 * for each line whose figure came from an estimated one in `sourcesOf(field)`,
 * and clears a marker no figure of it bears out. A merged row keeps what its
 * one estimated row says it was worked out from; a sum (`sum`) is worked out
 * from several, so it names only its lines. Mutates and returns `target`.
 */
export function carryPerShareEstimate<T extends EstimateRow>(
  target: T,
  sourcesOf: (field: EstimatedPerShareField) => ReadonlyArray<EstimateRow | null | undefined>,
  sum = false,
): T {
  const owners = new Set<StatementPerShareEstimate>();
  const fields = ESTIMATED_PER_SHARE_FIELDS.filter((field) => {
    if (!finite(target[field])) return false;
    const sources = sourcesOf(field).filter((row) => isEstimatedPerShare(row, field));
    for (const row of sources) owners.add(row!.perShareDerived!);
    return sources.length > 0;
  });
  const [owner] = owners;
  if (!fields.length || !owner) delete target.perShareDerived;
  else target.perShareDerived = !sum && owners.size === 1 ? { ...owner, fields } : { fields };
  return target;
}
