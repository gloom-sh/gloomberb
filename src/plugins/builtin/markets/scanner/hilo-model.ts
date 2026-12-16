import { t, tc, tf } from "../../../../i18n";
import { MISSING_VALUE, padTo } from "../../../../utils/format";
import type { ScannerHiloExtreme, ScannerHiloPayload, ScannerStatus } from "../../../../api-client";
import { venueMarketLine } from "../../../../cli/pane-functions/freshness";

export function hiloText(text: string): string {
  return tc("hilo:", text);
}

type HiloWindowKey = keyof ScannerHiloPayload["windows"];
export type HiloMinPrice = "off" | "1" | "5";
export type HiloSort = "recent" | "count";

/** Widest window first, so the dominant bar reads as the top of the funnel. */
const HILO_WINDOW_ROWS: ReadonlyArray<{ key: HiloWindowKey; label: string }> = [
  { key: "m5", label: "5 min" },
  { key: "m1", label: "1 min" },
  { key: "s30", label: "30 sec" },
];

/** Two decimals, four under a dollar, so a price column lines up. */
export function formatHiloPrice(price: number): string {
  if (!Number.isFinite(price)) return MISSING_VALUE;
  return price.toLocaleString("en-US", { minimumFractionDigits: price < 1 ? 4 : 2, maximumFractionDigits: price < 1 ? 4 : 2 });
}

export interface HiloBarRow {
  key: HiloWindowKey;
  label: string;
  highs: number;
  lows: number;
  /** 0..1 against the single scale shared by every row and both sides. */
  highRatio: number;
  lowRatio: number;
}

/** One scale across all six counts, so the 5 min row visibly dominates instead of every row saturating its own half. */
export function buildHiloBarRows(windows: ScannerHiloPayload["windows"] | null | undefined): HiloBarRow[] {
  const rows = HILO_WINDOW_ROWS.map(({ key, label }) => ({
    key,
    label,
    highs: Math.max(0, windows?.[key]?.highs ?? 0),
    lows: Math.max(0, windows?.[key]?.lows ?? 0),
  }));
  const scale = Math.max(0, ...rows.flatMap((row) => [row.highs, row.lows]));
  return rows.map((row) => ({
    ...row,
    highRatio: scale > 0 ? row.highs / scale : 0,
    lowRatio: scale > 0 ? row.lows / scale : 0,
  }));
}

/** Room for "30 sec" with two cells either side, so a count never runs into the window label. */
export const HILO_LABEL_WIDTH = 10;
/** "HIGHS" plus a cell of gap from the bar. */
const HILO_SIDE_NAME_WIDTH = 6;
/** The side names give way before they would squeeze a bar below this many cells. */
const MIN_NAMED_BAR_WIDTH = 10;
const MIN_HALF_WIDTH = 4;

/** The window label centred by padding, so both renderers leave the same gap to the counts. */
export function hiloWindowLabel(label: string): string {
  return padTo(hiloText(label), HILO_LABEL_WIDTH, "center");
}

export interface HiloBarLayout {
  /** Cells for one side's count and bar. */
  halfWidth: number;
  barWidth: number;
  /** Cells for "LOWS" and "HIGHS" at the ends of the top row; 0 when the pane is too narrow. */
  sideNameWidth: number;
}

/** Splits a bars row of `width` cells (one cell of padding each side) around the window label. */
export function hiloBarLayout(width: number, countWidth: number): HiloBarLayout {
  const available = Math.max(MIN_HALF_WIDTH, Math.floor((width - 2 - HILO_LABEL_WIDTH) / 2));
  const sideNameWidth = available - HILO_SIDE_NAME_WIDTH - countWidth >= MIN_NAMED_BAR_WIDTH ? HILO_SIDE_NAME_WIDTH : 0;
  const halfWidth = available - sideNameWidth;
  return { halfWidth, barWidth: Math.max(0, halfWidth - countWidth), sideNameWidth };
}

function hiloMinPriceValue(setting: HiloMinPrice): number {
  return setting === "1" ? 1 : setting === "5" ? 5 : 0;
}

export function filterHiloRows(
  rows: readonly ScannerHiloExtreme[] | undefined,
  minPrice: HiloMinPrice,
  sort: HiloSort,
): ScannerHiloExtreme[] {
  const floor = hiloMinPriceValue(minPrice);
  const filtered = (rows ?? []).filter((row) => row.price >= floor);
  return sort === "count"
    ? [...filtered].sort((left, right) => right.count - left.count || right.at - left.at)
    : [...filtered].sort((left, right) => right.at - left.at);
}

/** The shared message covers both lists when neither has a row. */
export function hiloEmptyState(
  { filtered, status, now, side }: { filtered: boolean; status: ScannerStatus | undefined; now: number; side?: "highs" | "lows" },
): { title: string; hint?: string } {
  if (filtered) return { title: t("Nothing above the price filter yet.") };
  if (status !== "closed") {
    if (!side) return { title: t("No new highs or lows yet.") };
    return { title: t(side === "highs" ? "No new highs yet." : "No new lows yet.") };
  }
  const line = venueMarketLine("NYSE", now, hiloText);
  return {
    title: line?.state !== "closed" ? hiloText("Market closed.") : line.reopens ? tf("Markets closed until {time}.", { time: line.reopens }) : hiloText("Markets closed."),
    hint: t("New highs and lows resume at the open."),
  };
}
