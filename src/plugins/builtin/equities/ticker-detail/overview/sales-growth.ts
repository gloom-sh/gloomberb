import type { RevenueBreakdownPayload } from "../../../../../api-client/revenue-breakdown";
import type { annualRevenueMove } from "./model";

export type SalesMove = NonNullable<ReturnType<typeof annualRevenueMove>>;

interface SalesLine {
  label: string;
  prior: number;
  current: number;
}

function sumQuarterly(values: readonly (number | null)[], indices: number[]): number | null {
  let total = 0;
  for (const index of indices) {
    const value = values[index];
    if (value == null || !Number.isFinite(value) || value < 0) return null;
    total += value;
  }
  return total;
}

// The SEC series dates each quarter at month end, including for 52/53-week reporters.
function fiscalYear(data: RevenueBreakdownPayload, date: string) {
  const end = data.periods.findIndex((period) => "fiscalQuarter" in period && period.fiscalQuarter === 4
    && Math.abs(Date.parse(period.end) - Date.parse(date)) <= 7 * 86_400_000);
  const last = data.periods[end];
  if (!last || !("fiscalYear" in last) || end < 3) return null;
  const indices = [end - 3, end - 2, end - 1, end];
  return indices.every((index, i) => {
    const period = data.periods[index]!;
    const previous = data.periods[index - 1];
    const days = previous ? (Date.parse(period.end) - Date.parse(previous.end)) / 86_400_000 : 0;
    return "fiscalYear" in period && period.fiscalYear === last.fiscalYear && period.fiscalQuarter === i + 1
      && (i === 0 || (days >= 75 && days <= 105));
  }) ? { indices, year: last.fiscalYear } : null;
}

/** Attribute the *change*, never the share of sales. Only compare complete years
 * on the annual statements' basis. A preview contributes only the lines supplied. */
export function salesGrowth(move: SalesMove, data: RevenueBreakdownPayload) {
  if (move.currency !== data.currency || data.view === "region" || !data.cik) return null;
  const before = fiscalYear(data, move.from);
  const after = fiscalYear(data, move.to);
  if (!before || !after || after.year !== before.year + 1 || after.indices[0] !== before.indices[3]! + 1) return null;
  const matches = (indices: number[], total: number) => {
    const sum = sumQuarterly(data.total, indices);
    return sum != null && Math.abs(sum - total) <= total * 0.00005;
  };
  if (!matches(before.indices, move.prior) || !matches(after.indices, move.current)) return null;

  const change = move.current - move.prior;
  const labels = new Set<string>();
  const lines: SalesLine[] = [];
  for (const row of data.rows) {
    const prior = sumQuarterly(row.values, before.indices);
    const current = sumQuarterly(row.values, after.indices);
    const label = row.label.trim();
    if (prior === null || current === null || !label || /^others?$/i.test(label)) continue;
    if (labels.has(label)) return null;
    labels.add(label);
    if ((current - prior) / change > 0) lines.push({ label, prior, current });
  }
  const share = (line: SalesLine) => (line.current - line.prior) / change;
  lines.sort((a, b) => share(b) - share(a));
  const top = lines.slice(0, 2);
  if (!top.length || share(top[0]!) < 0.01) return null;
  const other = top.reduce((rest, line) => ({
    label: "Other", prior: rest.prior - line.prior, current: rest.current - line.current,
  }), { label: "Other", prior: move.prior, current: move.current });
  // Offsetting losses can put a contribution above 100%. A part-to-whole
  // bar would misrepresent them. Leave the statement comparison in place.
  if (other.current < 0 || other.prior < 0 || share(other) < 0) return null;
  if (share(other) > 0) top.push(other);
  const parts = top.map((line) => ({ ...line, share: share(line), percent: Math.floor(100 * share(line)) }));
  // Allocate the leftover points to the largest remainders so the labels sum to 100.
  const remainder = (line: typeof parts[number]) => line.share * 100 - line.percent;
  const missing = parts.reduce((rest, part) => rest - part.percent, 100);
  for (const part of [...parts].sort((a, b) => remainder(b) - remainder(a)).slice(0, missing)) part.percent++;
  return { parts, year: after.year, cik: data.cik };
}
