import type { HeadlessPaneColumn, HeadlessPaneRow } from "../../../types/headless";
import { EXTENDED_SESSION_LABELS, type ExtendedSession } from "../../../market-data/market/status";
import { formatDatedReaderClock } from "../../../market-data/quotes/time";
import { MISSING_VALUE } from "../../../utils/format";

/**
 * When a report row's pre-market, after-hours or overnight print was observed (`extendedUpdatedAt`,
 * epoch ms), as a card dates it on the reader's clock: `Sat 5 Dec 2026 08:34 SGT`.
 */
function extendedPrintTimeText(row: HeadlessPaneRow): string {
  const time = row.extendedUpdatedAt;
  return typeof time === "number" && Number.isFinite(time) && time > 0 ? formatDatedReaderClock(Math.min(time, Date.now())) : "";
}

/** An extended print column's text with its time after the figures (`$70.60 +1.35% Sat 5 Dec 2026 08:34 SGT`), as `quote` prints it. */
export function withExtendedPrintTime(figures: string, row: HeadlessPaneRow): string {
  return [figures, extendedPrintTimeText(row)].filter(Boolean).join(" ");
}

/**
 * When each row's extended print was observed, as `quote --csv`'s `After Hours Updated` dates it:
 * XYZ:NYSE's close at 21:00 UTC, its after-hours print at 00:34 UTC.
 */
export function extendedPrintTimeColumn(session: ExtendedSession): HeadlessPaneColumn {
  return {
    key: "extendedUpdatedAt", header: `${EXTENDED_SESSION_LABELS[session]} Updated`, exportLast: true,
    format: (value, row) => row.extendedSession === session && typeof value === "number" && Number.isFinite(value) && value > 0
      ? new Date(value).toISOString()
      : MISSING_VALUE,
  };
}

/** Pre-market, after-hours or overnight price column for headless quote tables. */
export function extendedPriceColumn(
  session: ExtendedSession,
  formatPrice: (price: number, row: HeadlessPaneRow) => string,
  options?: {
    empty?: (row: HeadlessPaneRow) => string;
    description?: string;
    withTimeInText?: boolean;
    header?: string;
    literalHeader?: boolean;
    /** A text column whose print times read on the reader's clock: its header names that zone (`After hours SGT`). */
    clockHeader?: string;
    /** Row value holding the instant behind `clockHeader` when `row[key]` is not the timestamp. */
    clockInstant?: (row: HeadlessPaneRow) => unknown;
  },
): HeadlessPaneColumn {
  const emptyText = (row: HeadlessPaneRow) => (options?.empty ? options.empty(row) : MISSING_VALUE);
  const render = (value: unknown, row: HeadlessPaneRow, withTime: boolean) => (
    row.extendedSession === session && typeof value === "number"
      ? (withTime ? withExtendedPrintTime(formatPrice(value, row), row) : formatPrice(value, row))
      : emptyText(row)
  );
  return {
    key: "extendedPrice",
    header: options?.header ?? EXTENDED_SESSION_LABELS[session],
    ...(options?.literalHeader ? { literalHeader: true } : {}),
    ...(options?.clockHeader ? { clockHeader: options.clockHeader } : {}),
    ...(options?.clockInstant ? { clockInstant: options.clockInstant } : {}),
    align: "right",
    format: (value, row) => render(value, row, false),
    ...(options?.withTimeInText ? { textFormat: (value, row) => render(value, row, true) } : {}),
    ...(options?.description ? { description: options.description } : {}),
  };
}
