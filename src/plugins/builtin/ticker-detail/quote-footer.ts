import { savedCopyFooterSegment, type PaneFooterSegment } from "../../../components/layout/pane/footer";
import { savedCopyAt } from "../../../data/saved-copies";
import { t } from "../../../i18n";
import { isQuoteStaleForCurrentSession, noPrintsTodaySince } from "../../../market-data/quotes/freshness";
import { formatQuoteNavAsOf } from "../../../market-data/quotes/time";
import { delistingLabel } from "../../../market-data/quotes/delisting";
import type { Quote } from "../../../types/financials";
import { displayWidth } from "../../../utils/format";
import { quoteSourceFooterSegment } from "../shared/source-footer";

export function tickerQuoteFooterInfo(
  quote: Quote | undefined,
  access: PaneFooterSegment | null,
  width?: number,
): PaneFooterSegment[] {
  const info: PaneFooterSegment[] = [];
  const navAsOf = formatQuoteNavAsOf(quote);
  const savedAt = savedCopyAt(quote);
  if (quote?.delisting) {
    // A listing that no longer trades: its quote is its last trade, said once with its date.
    info.push({ id: "ticker-research-stale", parts: [{ text: delistingLabel(quote.delisting), tone: "warning" }] });
  } else if (savedAt != null) {
    // Offline: the quote is the copy saved when it last refreshed, and the footer says when that was.
    info.push(savedCopyFooterSegment("ticker-research-saved", savedAt));
  } else if (isQuoteStaleForCurrentSession(quote)) {
    // In a session the calendar has open with nothing printed in it, the warning says since when.
    const quiet = noPrintsTodaySince(quote) != null;
    const status: PaneFooterSegment = {
      id: "ticker-research-stale",
      parts: [{ text: quiet ? t("No prints today") : t("Stale quote"), tone: "warning" }],
    };
    const timestamp = new Date(quote!.lastUpdated);
    if (navAsOf) {
      status.parts.push({ text: navAsOf, tone: "muted" });
    } else if (width != null && quote!.lastUpdated > 0 && Number.isFinite(timestamp.getTime())) {
      const sourceTime = `${quiet ? "since " : ""}${timestamp.toISOString().slice(0, 16).replace("T", " ")}Z`;
      const accessWidth = access ? displayWidth(access.parts.map((part) => part.text).join(" ")) + 1 : 0;
      // Keep the warning and the existing entitlement action intact in narrow panes.
      if (displayWidth(status.parts[0]!.text) + 1 + sourceTime.length + accessWidth <= width - 2) {
        status.parts.push({ text: sourceTime, tone: "muted" });
      }
    }
    info.push(status);
  } else if (navAsOf) {
    info.push({ id: "ticker-research-nav", parts: [{ text: navAsOf, tone: "muted" }] });
  } else if (quote) {
    // The broker or exchange the quote is from when it is not Gloom Cloud's: the headline dates it, and the access
    // clock beside this says how late the feed is.
    const source = quoteSourceFooterSegment([quote], { id: "ticker-research-source", dated: false });
    if (source) info.push(source);
  }
  if (access) info.push(access);
  return info;
}
