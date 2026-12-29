import { footerTimeText, savedCopyFooterSegment, type PaneFooterSegment } from "../../../../components/layout/pane/footer/model";
import { footerStamp } from "../../../../components/layout/pane/footer/freshness";
import { savedCopiesRefreshing, savedCopyAt } from "../../../../data/saved-copies";
import { t, tf } from "../../../../i18n";
import type { NoQuoteLastTrade } from "../../../../tickers/listing-fate";
import { formatShortDate } from "../../../../utils/datetime-format";
import { isQuoteStaleForDisplay, noPrintsTodaySince } from "../../../../market-data/quotes/freshness";
import { formatQuoteNavAsOf } from "../../../../market-data/quotes/time";
import { delistingLabel, delistingWarning } from "../../../../market-data/quotes/delisting";
import type { Quote } from "../../../../types/financials";
import { canonicalTickerKey } from "../../../../utils/exchanges";
import { displayWidth } from "../../../../utils/format";
import { quoteSourceFooterSegment } from "../../shared/source-footer";

export function tickerQuoteFooterInfo(
  quote: Quote | undefined,
  access: PaneFooterSegment | null,
  width?: number,
  /** When a listing with no quote last traded (`loadNoQuoteEnding`): its last session stands in for the quote's. */
  ended?: NoQuoteLastTrade | null,
  /** The listing, as its pane names it: what is wrong with its quote is read for it alone. */
  about: string | undefined = quote && canonicalTickerKey(quote.symbol, quote.listingExchangeName || quote.exchangeName),
): PaneFooterSegment[] {
  const info: PaneFooterSegment[] = [];
  const navAsOf = formatQuoteNavAsOf(quote);
  const savedAt = savedCopyAt(quote);
  if (quote?.delisting) {
    // A listing that no longer trades: its quote is its last trade, said once with its date.
    info.push({ id: "ticker-research-stale", about, notice: delistingWarning(quote.delisting), parts: [{ text: delistingLabel(quote.delisting), tone: "warning" }] });
  } else if (!quote && ended) {
    // Nor one with no quote at all, whose last session is all there is to date it by; it has no delay to speak of.
    const date = formatShortDate(ended.date, { utc: true });
    info.push({ id: "ticker-research-stale", about, notice: tf("This listing has no quote: it last traded on {date}.", { date }),
      parts: [{ text: tf("Last traded {date}", { date }), tone: "warning" }] });
    return info;
  } else if (savedAt != null) {
    // Offline: the quote is the copy saved when it last refreshed, and the footer says when that was.
    info.push({ ...savedCopyFooterSegment("ticker-research-saved", savedAt, Date.now(), savedCopiesRefreshing([quote])), about });
  } else if (isQuoteStaleForDisplay(quote)) {
    // In a session the calendar has open with nothing printed in it, the warning says since when.
    const quiet = noPrintsTodaySince(quote) != null;
    // The quote's time as every footer dates data, when it is not today's: the headline gives today's.
    const stamp = quote!.lastUpdated > 0 ? footerStamp(quote!.lastUpdated) : null;
    const time = stamp?.full ?? (quote!.lastUpdated > 0 ? footerTimeText(quote!.lastUpdated) : null);
    const status: PaneFooterSegment = {
      id: "ticker-research-stale",
      about,
      notice: quiet ? time ? tf("Nothing has traded today: the last print is from {time}.", { time }) : t("Nothing has traded today.")
        : time ? tf("This quote is out of date: it is from {time}.", { time }) : t("This quote is out of date."),
      parts: [{ text: quiet ? t("No prints today") : t("Stale quote"), tone: "warning" }],
    };
    if (navAsOf) {
      status.parts.push({ text: navAsOf, tone: "muted" });
    } else if (width != null && stamp) {
      const accessWidth = access ? displayWidth(access.parts.map((part) => part.text).join(" ")) + 1 : 0;
      // The row keeps the quote's day; the ⚠ says what is wrong with it.
      status.row = { parts: [{ text: stamp.full, tone: "muted" }], variants: [[{ text: stamp.day, tone: "muted" }]] };
      // Keep the warning and the existing entitlement action intact in narrow panes: the day alone, or nothing.
      const sourceTime = [stamp.full, stamp.day].map((text) => `${quiet ? "since " : ""}${text}`)
        .find((text) => displayWidth(status.parts[0]!.text) + 1 + displayWidth(text) + accessWidth <= width - 2);
      if (sourceTime) status.parts.push({ text: sourceTime, tone: "muted" });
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
