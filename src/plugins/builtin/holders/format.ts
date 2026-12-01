import type { HolderData, HolderRecord } from "../../../types/financials";
import { formatCompact, MISSING_VALUE } from "../../../utils/format";
import type { HolderRow } from "./types";

/**
 * A compact amount: dollars as "$3.31M", any other currency by its code. With
 * `code`, dollars too read "3.31M USD": values in dollars on a line priced in
 * another currency (Alibaba's 9988 in Hong Kong dollars) must not read as it.
 */
export function formatMoneyCompact(value: number | undefined, currency = "USD", { code = false }: { code?: boolean } = {}): string {
  if (value == null) return MISSING_VALUE;
  if (currency === "USD" && !code) {
    const sign = value < 0 ? "-" : "";
    return `${sign}$${formatCompact(Math.abs(value))}`;
  }
  return `${formatCompact(value)} ${currency}`;
}

/**
 * The currency holder values are in. Gloom Cloud names it when it differs
 * from the listing's (dollars from 13F filings on a London line); an older
 * service priced them in the listing's currency.
 */
export function holderValueCurrency(
  data: Pick<HolderData, "valueCurrency" | "currency"> | null | undefined,
  fallback?: string,
): string | undefined {
  return data?.valueCurrency?.trim() || data?.currency?.trim() || fallback;
}

/**
 * How far from a holding's report date its stake's share count may be
 * dated: half a quarter. The count is the issuer's own filed one nearest the
 * 13F date, which for a fiscal quarter ending days before it (Apple's ends
 * late September) is not of the date itself.
 */
export const HOLDER_BASIS_WINDOW_DAYS = 45;

const dayNumber = (date: string | undefined) =>
  date && /^\d{4}-\d{2}-\d{2}$/.test(date.slice(0, 10)) ? Date.parse(`${date.slice(0, 10)}T00:00:00Z`) / 86_400_000 : Number.NaN;

/** A stake only on a dated, filed count of the same security, counted near the holding's date. */
export function resolveHolderOwnershipPercent(row: HolderRecord): number | undefined {
  const { shares, percentHeldBasis: basis } = row;
  if (!basis || !basis.filingUrl || !(Math.abs(dayNumber(basis.asOf) - dayNumber(row.reportDate)) <= HOLDER_BASIS_WINDOW_DAYS)
    || basis.shareBasis !== row.shareBasis
    || shares == null || !Number.isSafeInteger(shares) || shares <= 0
    || !Number.isSafeInteger(basis.sharesOutstanding) || basis.sharesOutstanding < shares) return undefined;
  return shares / basis.sharesOutstanding;
}

/** Whether any row has a stake to show; with none, HELD is left out rather than drawn as dashes. */
export function holderStakesShown(rows: readonly HolderRecord[]): boolean {
  return rows.some((row) => resolveHolderOwnershipPercent(row) != null);
}

/**
 * What the pane says of HELD, once: why it is left out when no row has a
 * stake, and the count's date when a stake's count is not of its holding's
 * date. Nothing when every stake's count is of its holding's own date.
 */
export function holderStakeFooterText(rows: readonly HolderRecord[]): string | null {
  if (rows.length === 0) return null;
  const staked = rows.filter((row) => resolveHolderOwnershipPercent(row) != null);
  if (staked.length === 0) return "no HELD: no filed share count near the period";
  const moved = staked.filter((row) => row.percentHeldBasis!.asOf !== row.reportDate?.slice(0, 10));
  const dates = new Set(moved.map((row) => row.percentHeldBasis!.asOf));
  if (dates.size === 0) return null;
  return dates.size === 1 ? `HELD on shares out ${[...dates][0]}` : "HELD on shares out near each period";
}

/**
 * A holder's stake or quarter's change in percent, as the reports carry it.
 * Every holder record gives both as a fraction: 0.0059 is a 0.59% stake,
 * 1.086 a position that grew 108.6%, -0.6 one that fell 60%. Six significant
 * digits drop a source's float noise.
 */
export function holderPercent(fraction: number | null | undefined): number | null {
  if (fraction == null || !Number.isFinite(fraction)) return null;
  return Number((fraction * 100).toPrecision(6));
}

/** A stake in percent too small for two decimals reads "<0.01%", not a zero. */
export function formatPercentHeld(percent: number | null | undefined): string {
  if (percent == null) return MISSING_VALUE;
  if (percent > 0 && percent < 0.005) return "<0.01%";
  return `${percent.toFixed(2)}%`;
}

/**
 * A change in percent, signed, to two decimals; from 1000% on to none, so a
 * position that grew tenfold still fits its column.
 */
export function formatChangePercent(percent: number | null | undefined): string {
  if (percent == null || !Number.isFinite(percent)) return MISSING_VALUE;
  const fixed = Math.abs(percent).toFixed(Math.abs(percent) >= 1000 ? 0 : 2);
  if (!/[1-9]/.test(fixed)) return `${fixed}%`;
  return `${percent > 0 ? "+" : "-"}${fixed}%`;
}

/** A holder record's quarter's change, a fraction, as the pane shows it. */
export function formatHolderChangePercent(fraction: number | null | undefined): string {
  return formatChangePercent(holderPercent(fraction));
}

/** A stake too small for two decimals reads "<0.01%", not a zero. */
export function formatHolderOwnershipPercent(value: number | undefined): string {
  return formatPercentHeld(holderPercent(value));
}

export function formatHolderOwnershipLine(row: HolderRow): string | null {
  const ownership = resolveHolderOwnershipPercent(row);
  return ownership == null ? null : `${formatHolderOwnershipPercent(ownership)} held`;
}

export function formatSignedCompact(value: number | undefined): string {
  if (value == null) return MISSING_VALUE;
  const sign = value > 0 ? "+" : "";
  return `${sign}${formatCompact(value)}`;
}

export function displayDate(value: string | undefined): string {
  return value?.slice(0, 10) ?? MISSING_VALUE;
}
