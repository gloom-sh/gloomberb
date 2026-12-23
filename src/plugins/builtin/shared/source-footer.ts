import { delayedFooterSegment, type PaneFooterSegment } from "../../../components/layout/pane/footer";
import { deriveHeadlessFreshness, paneFooterDelay, paneFooterLineVariants, type ReportFreshness } from "../../../cli/pane-functions/freshness";
import { quotesFreshness } from "../../../cli/freshness";
import type { BrokerNameOf } from "../../../market-data/quotes/export-identity";
import type { Quote } from "../../../types/financials";
import type { HeadlessPaneDefinition, HeadlessPaneFreshness, HeadlessPaneResult } from "../../../types/headless";
import { getSharedRegistry } from "../../registry";
import { useRemoteUiNode } from "../../../remote/semantic-tree";
import { getLanguage } from "../../../i18n";
import { formatDetailTime, formatWeekdayDay } from "../../../utils/datetime-format";
import { parseReportTime } from "../../../utils/utc-time";
import { footerDateText } from "../../../cli/pane-functions/freshness";

function localizedFooterDate(freshness: ReportFreshness): string | null {
  if (getLanguage() !== "zh-CN") return null;
  const raw = footerDateText(freshness);
  if (!raw) return null;
  if (freshness.sources?.length || freshness.periodicity || freshness.asOfClose || freshness.asOfLabel
    || freshness.venueSessions?.length || freshness.observation || freshness.periodToDate || freshness.referencePeriod
    || freshness.asOfLastPrint || freshness.barStampedAfterClose || freshness.barMinutes || freshness.asOfTradeDate) return null;
  const parsed = parseReportTime(freshness.asOf);
  if (!parsed) return null;
  if (parsed.dateOnly) return formatWeekdayDay(parsed.time, { timeZone: "UTC", year: true });
  return `${formatWeekdayDay(parsed.time, { year: true })} ${formatDetailTime(parsed.time)}`;
}

function footerLineVariants(freshness: ReportFreshness, localizeDate: boolean): string[] {
  const lines = paneFooterLineVariants(freshness);
  if (!localizeDate) return lines;
  const rawDate = footerDateText(freshness);
  const localizedDate = localizedFooterDate(freshness);
  return rawDate && localizedDate
    ? lines.map((line) => line.includes(rawDate) ? line.replace(rawDate, localizedDate) : line)
    : lines;
}

/**
 * The footer's one form for a pane's data, the line paneFooterLineVariants builds: whose it is when it
 * is not Gloom Cloud's, its date when it is not today's and what is wrong with it (`DTCC · Mon 9 Nov`, `Fri 27 Nov close`).
 */
function sourceFooterSegment(freshness: ReportFreshness, { id = "source", localizeDate = false }: { id?: string; localizeDate?: boolean } = {}): PaneFooterSegment {
  const [line, ...shorter] = footerLineVariants(freshness, localizeDate).map((text) => [{ text, tone: "muted" as const }]);
  return { id, asOf: true, parts: line ?? [], ...(shorter.length ? { variants: shorter } : {}) };
}

/**
 * The footer for a pane's data read as its report reads it (the definition's freshness over `result`):
 * {@link sourceFooterSegment}'s line, then the footer's clock (`◷15m`) when the report reads the data as delayed, which the line never says in words (paneFooterDelay).
 */
export function reportFooterInfo(
  definition: Pick<HeadlessPaneDefinition, "shape" | "freshness">,
  result: HeadlessPaneResult,
  { id = "source", now, localizeDate = true }: { id?: string; now?: number; localizeDate?: boolean } = {},
): PaneFooterSegment[] {
  const freshness = deriveHeadlessFreshness(definition, result, now);
  const delay = paneFooterDelay(freshness);
  return [sourceFooterSegment(freshness, { id, localizeDate }), ...(delay ? [delayedFooterSegment({ id: `${id}-delay`, quoteStatus: true, ...delay })] : [])];
}

const registeredBrokerName: BrokerNameOf = (providerId) => getSharedRegistry()?.getBrokerAdapter(providerId)?.name;

/**
 * {@link sourceFooterSegment} for the quotes a pane shows: the broker or
 * exchange they are from when they are not Gloom Cloud's, and their shared
 * session when it is not today's and all the quotes have the same timestamp.
 * Their delay is left to the pane's clock. `dated: false` leaves the session
 * out too, for a pane whose body already dates the quote (a quote headline).
 * Null with no quote.
 */
export function quoteSourceFooterSegment(
  quotes: Iterable<Quote | null | undefined>,
  { id = "source", now = Date.now(), brokerName = registeredBrokerName, dated = true }: {
    id?: string; now?: number; brokerName?: BrokerNameOf; dated?: boolean;
  } = {},
): PaneFooterSegment | null {
  const shown = [...quotes].filter((quote): quote is Quote => quote != null && quote.lastUpdated > 0);
  const freshness = quotesFreshness(shown, undefined, now, brokerName);
  if (!freshness) return null;
  return sourceFooterSegment(dated && !freshness.asOfLabel ? freshness : { ...freshness, asOf: null }, { id });
}

/**
 * A pane that shows a stored, past or dated observation in place of its live
 * data (OVDV's stored close) dates that observation once for every reader, as
 * its report declares it (`{ status: "not-a-feed", basis, asOf }`): the
 * footer's source line, the `report-freshness` a capture's status line and a
 * rendered report read, and the report `options` that print the same view
 * (`report-options`, read by `shot` for what the capture covers). None of them
 * is dated by the live quote of the underlying beside it. Null while the pane
 * shows its live data, which dates itself.
 */
export function useShownObservationFooter(
  shown: { freshness: HeadlessPaneFreshness; options?: Readonly<Record<string, string>> } | null,
  { id = "source" }: { id?: string } = {},
): PaneFooterSegment | null {
  useRemoteUiNode(shown ? { role: "report-freshness", label: "Shown observation", getMetadata: () => ({ ...shown.freshness }) } : null);
  useRemoteUiNode(shown?.options ? { role: "report-options", label: "Shown view", getMetadata: () => ({ options: { ...shown.options } }) } : null);
  return shown ? sourceFooterSegment(deriveHeadlessFreshness({ shape: "bundle", freshness: shown.freshness }, { sections: [] }), { id }) : null;
}
