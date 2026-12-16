import { getLanguage, tc, tf } from "../../../../../i18n";
import { historyFlagSummary, historyGapDetails } from "../../../../../cli/history-rows";
import { isoFromDayText } from "../../../../../utils/day-format";
import type { BarPeriodToDate } from "../../../../../market-data/market/bar-period";
import type { HistoryBarSize } from "./history-bars";
import type { HistoricalPriceRow } from "./historical-prices";

export const historyText = (label: string) => tc("history:", label);
const listSeparator = () => (getLanguage() === "zh-CN" ? "、" : ", ");

/** Session dates stay on the exchange calendar. Timed bars already use the reader's clock. */
export function historyDisplayDate(row: Pick<HistoricalPriceRow, "timed" | "date" | "exportDate" | "partial">, size: HistoryBarSize): string {
  if (row.timed) return isoFromDayText(row.date) ?? row.date;
  const date = size === "1mo" ? row.exportDate.slice(0, 7) : row.exportDate;
  return row.partial ? tf("{date} so far", { date }) : date;
}

export function formingBarLabel(forming: BarPeriodToDate, date: string): string {
  const month = forming.period === "month";
  if (forming.through) {
    return tf(month ? "Month through {date}" : "Week through {date}", { date: forming.through });
  }
  return month ? tf("{month} to date", { month: date.slice(0, 7) }) : tf("Week of {date} to date", { date });
}

export function historyGapLabels(times: number[], size: HistoryBarSize, rolls: string[]): string[] {
  const holes = size === "intraday" ? [] : historyGapDetails(times, size);
  const notes: string[] = [];
  if (holes.length) {
    const ranges = holes.map(({ first, last, periods }) => {
      if (periods === 1 && size === "1mo") return first;
      if (periods === 1 && size === "1wk") return tf("Week of {date}", { date: first });
      return tf(size === "1mo" ? "{from} to {to} ({count} months)" : "{from} to {to} ({count} weeks)", {
        from: first, to: last, count: periods,
      });
    });
    const changes = holes.map(({ before, after }) => tf("{after} vs {before}", { after, before }));
    const sep = listSeparator();
    notes.push(tf("Missing bars for {ranges}", { ranges: ranges.join(sep) }));
    notes.push(tf("Changes marked * span missing bars: {changes}", { changes: changes.join(sep) }));
  }
  if (rolls.length) notes.push(tf("No change calculated on contract rolls: {rolls}", { rolls: rolls.join(listSeparator()) }));
  return notes;
}

export function historyIntegrityLabel(rows: Parameters<typeof historyFlagSummary>[0]): string | null {
  const summary = historyFlagSummary(rows);
  if (!summary) return null;
  const { flagged, kept, kinds } = summary;
  return tf("{count} of {total} bars have inconsistent source prices ({issues}). Open, high and low are blank. {kept} retain a close.", {
    count: flagged.length, total: rows.length, issues: kinds.map(historyText).join(listSeparator()), kept: kept.length,
  });
}

export function historyVolumeLabel(missing: number, total: number, closeOnly: number): string {
  if (closeOnly === missing) return tf("{missing} of {total} bars report only a close, without volume.", { missing, total });
  const note = tf("{missing} of {total} bars have no reported volume (—).", { missing, total });
  const spacer = getLanguage() === "zh-CN" ? "" : " ";
  return closeOnly ? `${note}${spacer}${tf("{count} of these also lack open, high and low.", { count: closeOnly })}` : note;
}
