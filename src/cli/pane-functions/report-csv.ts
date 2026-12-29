import type { HeadlessBundleResult, HeadlessPaneFreshness } from "../../types/headless";
import { exportRowsTable, renderReportCsv, reportFooterLines, type CliReportTable } from "../report-tables";
import { deriveHeadlessFreshness } from "./freshness";

/**
 * The file `gloom fn <CODE> <symbol> --csv` prints for a bundle report, so a pane's Export CSV can write the
 * same one: each section's rows under its unit and interval, closed by the source, warnings and notes.
 */
export function bundleReportCsv(
  report: HeadlessBundleResult,
  { symbol, freshness, now = Date.now() }: { symbol: string; freshness: HeadlessPaneFreshness; now?: number },
): string {
  const derived = deriveHeadlessFreshness({ shape: "bundle", freshness }, report, now);
  const tables = report.sections.flatMap((section): CliReportTable[] => section.rows ? [{
    ...exportRowsTable(section.title, section.columns ?? [], section.rows, { status: true, ...(section.rowUnitKey ? { rowUnitKey: section.rowUnitKey } : {}) }),
    identity: { ...(section.unit ? { currencyOrUnit: section.unit } : {}), ...(section.interval ? { interval: section.interval } : {}) },
  }] : []);
  const footer = reportFooterLines({ freshness: derived, notes: [...report.warnings ?? [], ...report.notes ?? []] });
  return `${renderReportCsv({ tables, identity: { symbolOrSeries: symbol }, footer }, derived)}\n`;
}
