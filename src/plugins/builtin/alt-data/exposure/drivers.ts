import { formatDay, isoDay } from "../../../../utils/day-format";
import type { ExposureExtensionObservation, ExposurePayload } from "../../../../api-client/exposure";
import { formatCompact, formatNumber } from "../../../../utils/format";
import type { ExposureRow } from "./model";

export function driverUnits(row: ExposureExtensionObservation): string {
  const currency = row.currency ?? "Currency";
  return ({ currency, currency_per_share: `${currency}/share`, currency_per_unit: `${currency}/${row.dimensions?.unit ?? "unit"}`,
    percent: "%", basis_points: "bp", ratio: "x", volume: row.dimensions?.unit ?? "Volume" } as Record<string, string>)[row.units] ?? row.units;
}
export function driverValue(row: ExposureExtensionObservation): string {
  const number = (value: number) => Math.abs(value) >= 10_000 ? formatCompact(value, { fixedDecimals: true }) : formatNumber(value, Number.isInteger(value) ? 0 : 2);
  const qualifier = ({ approximately: "≈ ", at_least: "≥ ", at_most: "≤ ", greater_than: "> ", less_than: "< " } as Record<string, string>)[row.qualifier ?? "exact"] ?? "";
  if (row.value !== null) return `${qualifier}${number(row.value)}`;
  if (row.range?.low != null && row.range.high != null) return `${qualifier}${number(row.range.low)} to ${number(row.range.high)}`;
  if (row.range?.low != null) return `${row.qualifier === "greater_than" ? ">" : "≥"} ${number(row.range.low)}`;
  if (row.range?.high != null) return `${row.qualifier === "less_than" ? "<" : "≤"} ${number(row.range.high)}`;
  // A date the filing states (a maturity) reads day first, as every table writes a day.
  if (row.valueText != null) return isoDay(row.valueText) === row.valueText ? formatDay(row.valueText) : row.valueText;
  return (row.status ? row.status.charAt(0).toUpperCase() + row.status.slice(1) : "Unknown");
}
/** The value with its unit in one cell, as the report prints it: 201.18B USD, ≈ 70%. Wording without a number stands alone. */
export function driverAmount(row: ExposureExtensionObservation): string {
  const value = driverValue(row);
  if (row.value === null && row.range?.low == null && row.range?.high == null) return value;
  const units = driverUnits(row);
  return units === "%" || units === "x" ? `${value}${units}` : `${value} ${units}`;
}
const NAMED_DIMENSIONS = ["segment", "product", "geography", "region", "cohort"];
/** What a figure covers, in words, the segment, product or geography it names first: Americas · geographic segment. */
export function driverScope(row: ExposureExtensionObservation): string {
  const rank = (key: string) => NAMED_DIMENSIONS.includes(key) ? 0 : key === "comparison" ? 2 : 1;
  return Object.entries(row.dimensions ?? {}).sort(([a], [b]) => rank(a) - rank(b)).map(([, value]) => /^\d{4}-\d{2}-\d{2}$/.test(value) ? formatDay(value) : value.replaceAll("_", " ")).join(" · ");
}
export function driverRows(data: ExposurePayload): ExposureRow[] {
  return data.holdings.flatMap(holding => (holding.extensions ?? []).map(driver => ({
    id: `${holding.symbol}:${driver.id}`, symbol: holding.symbol, shockId: "", label: driver.label,
    basis: null, period: driver.period ?? null, exposure: null, impact: null,
    weight: holding.weight, classification: "unknown" as const, incomplete: true,
    driver, unknowns: driver.notes ?? [],
    components: [{ id: driver.id, shockId: "", label: driver.label, channel: "extension" as const,
      order: 0, basis: null, period: driver.period ?? null, classification: "unknown" as const,
      exposurePct: null, impactPct: null, evidence: driver.evidence, path: [], unknowns: driver.notes ?? [] }],
  })));
}
