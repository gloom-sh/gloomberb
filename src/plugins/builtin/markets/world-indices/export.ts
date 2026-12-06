import type { Quote } from "../../../../types/financials";
import type { HeadlessPaneRow } from "../../../../types/headless";
import { EXCEL_CSV_BOM } from "../../../../utils/csv";
import { exportRowsTable, renderReportCsv } from "../../../../cli/report-tables";
import { portableCsv } from "../../../../cli/csv-export";
import { deriveHeadlessFreshness } from "../../../../cli/pane-functions/freshness";
import type { BoardQuoteMap } from "../../shared/use-quote-board";
import { isFeedGap } from "./client";
import { projectWorldIndicesHeadless, worldIndicesHeadless } from "./headless";
import type { IndexEntry } from "./indices";

/** An exported row's ISO time from its epoch-ms field; null without one. */
function instant(value: unknown): string | null {
  return typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : null;
}

const text = (value: unknown) => typeof value === "string" ? value : null;

/**
 * The board's Export CSV, the file `fn WEI --csv` writes for the same indices:
 * one header (Session named, never a blank heading over the session dot), each
 * region in the section column, and each row its own index, unit and as_of,
 * the time of its own price.
 */
export function worldIndicesCsv(entries: readonly IndexEntry[], board: BoardQuoteMap, now = Date.now()): string {
  const quotes = new Map<string, Quote | null>();
  const gaps = new Set<string>();
  const errors: string[] = [];
  for (const entry of entries) {
    const state = board.get(entry.symbol);
    quotes.set(entry.symbol, state?.quote ?? null);
    if (state?.quote || !state?.error) continue;
    if (isFeedGap(state.error)) gaps.add(entry.symbol);
    else errors.push(`${entry.symbol}: ${state.error}`);
  }
  const result = projectWorldIndicesHeadless(entries, { quotes, errors, gaps });
  const tables = result.sections.map((section) => {
    const rows = ("rows" in section ? section.rows : undefined) ?? [];
    // The board's headers are written as shown (Last, Change %), as `fn WEI` prints them.
    const columns = ("columns" in section ? section.columns : undefined) ?? [];
    return {
      ...exportRowsTable(section.title, columns, rows, { status: true }),
      rowIdentities: rows.map((row: HeadlessPaneRow) => ({
        symbolOrSeries: text(row.symbol), currencyOrUnit: text(row.unit), asOf: instant(row.lastUpdated),
      })),
    };
  });
  const freshness = deriveHeadlessFreshness(worldIndicesHeadless, result, now);
  return `${EXCEL_CSV_BOM}${portableCsv(renderReportCsv({ tables, footer: [] }, freshness))}`;
}
