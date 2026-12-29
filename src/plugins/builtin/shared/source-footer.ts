import { delayedFooterSegment, footerTimeText, savedCopyNotice, type PaneFooterPart, type PaneFooterSegment } from "../../../components/layout/pane/footer/model";
import { ageText, deriveHeadlessFreshness, paneFooterDelay, paneFooterLineVariants, type FooterDate, type ReportFreshness } from "../../../cli/pane-functions/freshness";
import { quotesFreshness } from "../../../cli/freshness";
import type { BrokerNameOf } from "../../../market-data/quotes/export-identity";
import type { Quote } from "../../../types/financials";
import type { HeadlessPaneDefinition, HeadlessPaneFreshness, HeadlessPaneResult } from "../../../types/headless";
import { getSharedRegistry } from "../../registry";
import { useRemoteUiNode } from "../../../remote/semantic-tree";
import { getLanguage, t, tf } from "../../../i18n";
import { formatDetailTime, formatWeekdayDay } from "../../../utils/datetime-format";

/** `周五 2026年12月18日`, with ` 20:00 上海` where the data states a time. */
function chineseFooterDate({ day, at }: FooterDate): string {
  const text = formatWeekdayDay(`${day}T00:00:00Z`, { timeZone: "UTC", year: true });
  return at === undefined ? text : `${text} ${formatDetailTime(at)}`;
}

/** What is wrong with the data a source line dates (`2 of 16 stale`, `nominal`), as the sentence the footer's ⚠ says; null when nothing is. */
function freshnessNotice(freshness: ReportFreshness): string | null {
  if (freshness.savedAt) return savedCopyNotice(footerTimeText(Date.parse(freshness.savedAt)));
  const { staleCount: stale, staleSymbol: symbol, nominalCount: nominal, observationCount: total, ageMinutes: age } = freshness;
  const notices: string[] = [];
  if (freshness.status === "stale") {
    if (stale == null || total == null) {
      notices.push(age != null && age > 0
        ? tf("This pane's data is out of date: it is {age} old.", { age: ageText(age) })
        : t("This pane's data is out of date."));
    } else if (stale === 1 && symbol) notices.push(tf("{symbol}'s data is out of date.", { symbol }));
    else notices.push(tf("Out of date rows: {count} of {total}.", { count: stale, total }));
  }
  if (nominal && total != null) {
    notices.push(nominal >= total ? t("The prices are nominal: the venue's own quote, not a trade.")
      : tf("Nominal prices (the venue's own quote, not a trade): {count} of {total} rows.", { count: nominal, total }));
  }
  return notices.join(" ") || null;
}

/**
 * The footer's one form for a pane's data, the line paneFooterLineVariants builds: whose it is when it
 * is not Gloom Cloud's and its date when it is not today's (`DTCC · Mon 9 Nov`, `Fri 27 Nov close`). What is wrong
 * with it is the footer ⚠'s to say; a picture of the pane prints it in the line. In zh-CN a plain date is in Chinese
 * with `localized`; a session's, a period's or a labelled date, and a report's and a capture's own lines, stay English.
 */
export function freshnessFooterSegment(
  freshness: ReportFreshness,
  { id = "source", localized = false, tone = "muted" }: { id?: string; localized?: boolean; tone?: PaneFooterPart["tone"] } = {},
): PaneFooterSegment {
  const dateText = localized && getLanguage() === "zh-CN" ? { dateText: chineseFooterDate } : {};
  const form = (state: boolean, partTone: PaneFooterPart["tone"]) => {
    const [line, ...shorter] = paneFooterLineVariants(freshness, { ...dateText, state }).map((text) => [{ text, tone: partTone }]);
    return { parts: line ?? [], ...(shorter.length ? { variants: shorter } : {}) };
  };
  const notice = freshnessNotice(freshness);
  // Old data is a warning; nominal prices alone are how to read the pane.
  const warns = !!freshness.savedAt || freshness.status === "stale";
  return { id, asOf: true, ...form(true, tone), ...(notice ? { notice, row: form(false, "muted"), ...(warns ? { warns } : {}) } : {}) };
}

/**
 * The footer for a pane's data read as its report reads it (the definition's freshness over `result`):
 * {@link freshnessFooterSegment}'s line, then the footer's clock (`◷15m`) when the report reads the data as delayed, which the line never says in words (paneFooterDelay).
 */
export function reportFooterInfo(
  definition: Pick<HeadlessPaneDefinition, "shape" | "freshness">,
  result: HeadlessPaneResult,
  { id = "source", now }: { id?: string; now?: number } = {},
): PaneFooterSegment[] {
  const freshness = deriveHeadlessFreshness(definition, result, now);
  const delay = paneFooterDelay(freshness);
  return [freshnessFooterSegment(freshness, { id, localized: true }), ...(delay ? [delayedFooterSegment({ id: `${id}-delay`, quoteStatus: true, ...delay })] : [])];
}

const registeredBrokerName: BrokerNameOf = (providerId) => getSharedRegistry()?.getBrokerAdapter(providerId)?.name;

/**
 * {@link freshnessFooterSegment} for the quotes a pane shows: the broker or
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
  return freshnessFooterSegment(dated && !freshness.asOfLabel ? freshness : { ...freshness, asOf: null }, { id });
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
  return shown ? freshnessFooterSegment(deriveHeadlessFreshness({ shape: "bundle", freshness: shown.freshness }, { sections: [] }), { id }) : null;
}
