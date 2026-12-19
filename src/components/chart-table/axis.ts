import { formatCompactChartNumber, type CompositeAxisValueFormatter } from "../chart/composite/format";
import type { CompositeAxisDomain } from "../chart/composite/types";
import { getLanguage } from "../../i18n";
import { compactUnits, formatCompactInUnit } from "../../utils/format";

/**
 * Decimals that keep neighbouring ticks apart: whole units across a wide
 * range, one or two decimals when the plotted range is narrow.
 */
export function spanDigits(domain: Pick<CompositeAxisDomain, "min" | "max">): number {
  const span = Math.abs(domain.max - domain.min);
  if (!Number.isFinite(span) || span >= 10) return 0;
  if (span >= 1) return 1;
  if (span >= 0.1) return 2;
  return 3;
}

/**
 * A tick formatter whose precision follows the plotted range, so a 2bp range reads 44.8bp / 45.5bp /
 * 46.2bp instead of 45bp / 45bp / 46bp.
 */
export function spanAxisFormatter(
  format: (value: number, digits: number) => string,
  valueDigits?: number | ((value: number) => number),
): CompositeAxisValueFormatter {
  const tick = (value: number, domain: CompositeAxisDomain) => format(value, spanDigits(domain));
  if (valueDigits === undefined) return tick;
  const ownDigits = typeof valueDigits === "number" ? () => valueDigits : valueDigits;
  return Object.assign(tick, {
    tag: (value: number, domain: CompositeAxisDomain) => format(value, Math.max(spanDigits(domain), ownDigits(value))),
  });
}

/** Basis points: `235bp` on the ticks, a tag to the tenth (`44.8bp`). */
export const formatBpAxis = spanAxisFormatter((value, digits) => `${value.toFixed(digits)}bp`, 1);

/** Percent values already in percent units: `4.5%` on the ticks, a tag to the bp (`4.25%`). */
export const formatPercentAxis = spanAxisFormatter((value, digits) => `${value.toFixed(digits)}%`, 2);

/**
 * Moves already in percent units, signed as a return reads: `+4%`, `0%`,
 * `-0.25%`, and the cursor's `+5.31%`. Two decimals at most, trailing zeros
 * dropped, so round ticks stay short.
 */
export function formatChangePercentAxis(value: number): string {
  const fixed = value.toFixed(2).replace(/\.?0+$/, "");
  if (!/[1-9]/.test(fixed)) return "0%";
  return `${value > 0 ? "+" : ""}${fixed}%`;
}

/**
 * Amounts and counts in one compact unit for the whole axis (`50B`, `91.25B`,
 * `600k`, or `91.25亿` in Chinese), with the decimals the plotted range needs
 * so ticks never repeat. English and other non-Chinese locales keep the
 * existing shared-unit output, including on logarithmic axes. Chinese
 * locales keep per-tick units on logarithmic axes, where a shared 亿/万 unit
 * would collapse the lower positive ticks to zero.
 */
export function formatCompactAxis(
  value: number,
  domain: CompositeAxisDomain,
  locale: string | null | undefined = getLanguage(),
): string {
  if (value === 0) return "0";
  const top = Math.max(Math.abs(domain.min), Math.abs(domain.max));
  const units = compactUnits(locale);
  // Preserve the existing English default path byte for byte: a shared unit
  // and the original `spanDigits` precision, including on log axes.
  if (units[0]?.suffix === "T") {
    const unit = units.find((entry) => top >= entry.divisor) ?? units.at(-1)!;
    const digits = spanDigits({ min: domain.min / unit.divisor, max: domain.max / unit.divisor });
    return `${(value / unit.divisor).toFixed(digits)}${unit.suffix}`;
  }
  if (domain.scale === "log") return formatCompactChartNumber(value, locale);
  const unit = units.find((entry) => top >= entry.divisor) ?? units.at(-1)!;
  const span = Math.abs(domain.max - domain.min) / unit.divisor;
  const digits = span > 0
    ? Math.min(12, Math.max(0, Math.ceil(-Math.log10(span)) + 1))
    : spanDigits({ min: domain.min / unit.divisor, max: domain.max / unit.divisor });
  return formatCompactInUnit(value, unit, digits, locale);
}
