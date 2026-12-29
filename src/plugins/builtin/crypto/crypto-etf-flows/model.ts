import type { CryptoEtfFlowAsset, CryptoEtfFlowDay, CryptoEtfFlowsPayload } from "../../../../api-client/crypto-etf-flows";
import type { DataTableColumn } from "../../../../components";
import { calendarMonthsBefore } from "../../../../utils/calendar-date";
import { MISSING_VALUE, formatCompactAmount, formatNumber } from "../../../../utils/format";
import { getLanguage } from "../../../../i18n";

export const CRYPTO_ETF_FLOWS_PANE_ID = "crypto-etf-flows";

export const ETF_PRICE_BASIS = "median of the funds' close-to-close price changes, percent";
export const ETF_PRICE_NOTE = "Price %: derived median of fund close-to-close changes for the row's trading date. Price snapshot time and fund coverage are unknown; flow as-of and retrieval apply only to flows.";

export const CRYPTO_ETF_FLOW_ASSETS: ReadonlyArray<{ value: CryptoEtfFlowAsset; label: string }> = [
  { value: "BTC", label: "Bitcoin" },
  { value: "ETH", label: "Ether" },
];

export type CryptoEtfFlowRange = "1M" | "3M" | "1Y" | "ALL";

/** The range the chart and the table show; the figures always read the whole history. */
export const CRYPTO_ETF_FLOW_RANGES: ReadonlyArray<{ value: CryptoEtfFlowRange; label: string; hint: string }> = [
  { value: "1M", label: "1M", hint: "1" },
  { value: "3M", label: "3M", hint: "2" },
  { value: "1Y", label: "1Y", hint: "3" },
  { value: "ALL", label: "All", hint: "4" },
];

export function cryptoEtfFlowRange(value: unknown): CryptoEtfFlowRange {
  return CRYPTO_ETF_FLOW_RANGES.find((range) => range.value === value)?.value ?? "1Y";
}

const RANGE_MONTHS: Record<Exclude<CryptoEtfFlowRange, "ALL">, number> = { "1M": 1, "3M": 3, "1Y": 12 };

/** The days within a range of the newest one listed, newest first. */
export function daysInRange(days: readonly CryptoEtfFlowDay[], range: CryptoEtfFlowRange): CryptoEtfFlowDay[] {
  const newest = days[0]?.date;
  if (!newest || range === "ALL") return [...days];
  const start = calendarMonthsBefore(new Date(`${newest}T00:00:00Z`), RANGE_MONTHS[range]);
  const from = start.toISOString().slice(0, 10);
  return days.filter((day) => day.date > from);
}

/** `btc`, `bitcoin`, `ETH`, `ether`, `ethereum`: the asset a setting or option names; bitcoin otherwise. */
export function cryptoEtfFlowAsset(value: unknown): CryptoEtfFlowAsset {
  const text = typeof value === "string" ? value.trim().toUpperCase() : "";
  return text === "ETH" || text === "ETHER" || text === "ETHEREUM" ? "ETH" : "BTC";
}

export const cryptoEtfFlowAssetLabel = (asset: CryptoEtfFlowAsset) => asset === "ETH" ? "Ether" : "Bitcoin";

/** A day's flow in US$ millions as the table shows it: `+665.2`, `-83.6`, `0.0`, `—` for none. */
export function formatFlow(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  const text = formatNumber(Math.abs(value), 1);
  return value > 0 && text !== "0.0" ? `+${text}` : value < 0 && text !== "0.0" ? `-${text}` : text;
}

/** A sum of flows in US$ millions as a figure reads it: `+$526.7M`, `-$1.13B`, `$0`. */
export function formatFlowAmount(millions: number | null | undefined): string {
  if (millions == null || !Number.isFinite(millions)) return MISSING_VALUE;
  const text = formatCompactAmount(millions * 1_000_000, { signed: true, locale: getLanguage() });
  return text.replace(/^([+-]?)/, "$1$");
}

/** Inflows in the up colour, outflows in the down one; a day with no flow recedes, so the funds that moved stand out in a wide table. */
export const flowColor = (value: number | null | undefined, colors: { marketUp: string; marketDown: string; textMuted: string }) =>
  value == null || value === 0 ? colors.textMuted : value > 0 ? colors.marketUp : colors.marketDown;

export interface CryptoEtfFlowSummary {
  latest: CryptoEtfFlowDay | null;
  /**
   * Sums of the published daily totals over the newest days, from the newest complete one: a day at the
   * newest end still waiting on a fund is left out; an older day still waiting on one is counted as published.
   */
  week: number | null;
  month: number | null;
  /** The day those sums end on when newer days are still pending, which they leave out; null when they end on the newest. */
  through: string | null;
  /** Every listed day's total: the net flow since the first fund launched. */
  sinceLaunch: number | null;
  firstDate: string | null;
}

const sumTotals = (days: readonly CryptoEtfFlowDay[]) => days.some((day) => day.total != null)
  ? days.reduce((sum, day) => sum + (day.total ?? 0), 0)
  : null;

/** The figures over the table: the newest day, the last 5 and 20 trading days, and since launch. */
export function cryptoEtfFlowSummary(payload: CryptoEtfFlowsPayload): CryptoEtfFlowSummary {
  const days = payload.days;
  // The newest days a fund has not reported yet are not complete days' flows: the rolling sums start at the newest
  // complete day. An older day a fund never reported stays counted, as published, so the window stays 5 and 20 days.
  const first = days.findIndex((day) => day.pending.length === 0);
  const complete = first < 0 ? [] : days.slice(first);
  return {
    latest: days[0] ?? null,
    week: complete.length >= 5 ? sumTotals(complete.slice(0, 5)) : null,
    month: complete.length >= 20 ? sumTotals(complete.slice(0, 20)) : null,
    through: complete[0] && complete[0] !== days[0] ? complete[0].date : null,
    sinceLaunch: sumTotals(days),
    firstDate: days.at(-1)?.date ?? null,
  };
}

/** The running sum of the daily totals, oldest first: what the chart draws. */
export function cumulativeFlows(payload: CryptoEtfFlowsPayload): Array<{ date: string; value: number }> {
  let running = 0;
  return payload.days.toReversed().map((day) => {
    running += day.total ?? 0;
    return { date: day.date, value: running };
  });
}

/** "IBIT pending" or "IBIT, ETHB pending": the funds a day still waits on. */
export function pendingText(day: CryptoEtfFlowDay | null | undefined): string | null {
  return day?.pending.length ? `${day.pending.join(", ")} pending` : null;
}

export type CryptoEtfFlowColumn = Omit<DataTableColumn, "id"> & { id: string };

/** Whether the server sent the funds' daily price move beside the flows. */
export const hasFundPriceChanges = (payload: CryptoEtfFlowsPayload | null | undefined) =>
  !!payload?.days.some((day) => day.priceChangePct !== undefined);

/** A day's price move as the table shows it: `+2.15%`, `-0.40%`, `—` for none. */
export function formatPriceChange(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  return `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;
}

/** Date, the day's total and the funds' price move that day, then each fund in the publisher's order. */
export function cryptoEtfFlowColumns(payload: CryptoEtfFlowsPayload | null | undefined): CryptoEtfFlowColumn[] {
  return [
    { id: "date", label: "Date", width: 12, align: "left" },
    { id: "total", label: "Total", width: 9, align: "right", title: "The day's net flow across the funds, US$ millions" },
    ...hasFundPriceChanges(payload)
      ? [{ id: "price", label: "Price %", width: 9, align: "right" as const, title: ETF_PRICE_NOTE }]
      : [],
    ...(payload?.funds ?? []).map((fund): CryptoEtfFlowColumn => ({
      id: `fund:${fund.ticker}`,
      label: fund.ticker,
      width: Math.max(8, fund.ticker.length + 2),
      align: "right",
      ...(fund.name ? { title: fund.issuer ? `${fund.name} (${fund.issuer})` : fund.name } : {}),
    })),
  ];
}

export const fundTickerOfColumn = (columnId: string) => columnId.startsWith("fund:") ? columnId.slice(5) : null;
