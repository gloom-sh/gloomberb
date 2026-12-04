import { TextAttributes } from "../../../../../../ui";
import type { MarketNewsItem } from "../../../../../../types/news-source";
import { colors } from "../../../../../../theme/colors";
import { formatFeedTime, localTimeZoneShortName, readerClockZone } from "../../../../../../utils/datetime-format";
import { MISSING_VALUE } from "../../../../../../utils/format";
import { listedHeadline } from "../../../../../../news/news-model";

/**
 * How a story reads in a row wherever stories are listed (the news tables, a ticker overview's latest
 * news): when it came out, dim.
 */

/** "Mon 09:10", or "Sep 18, 25" for a story from another year. */
export const NEWS_TIME_WIDTH = 10;
/** Publishers and X handles: "GlobeNewswire", "@unusual_whales". */
export const NEWS_SOURCE_WIDTH = 15;
/** Below this the headline takes room back from the other columns. */
export const MIN_HEADLINE_WIDTH = 40;

export interface NewsRowCell {
  text: string;
  color: string;
  attributes?: number;
}

export function newsTimeCell(article: MarketNewsItem, now = Date.now()): NewsRowCell {
  return { text: formatFeedTime(article.publishedAt, now, MISSING_VALUE, { timeZone: readerClockZone() }), color: colors.textDim };
}

/** The zone news times read in, as a header over them names it: `HKT`, `PT`, `UTC`. */
export function newsTimeZoneLabel(now = Date.now()): string {
  return localTimeZoneShortName(now, readerClockZone());
}

export function newsSourceCell(article: MarketNewsItem): NewsRowCell {
  return { text: article.source, color: colors.textMuted };
}

export function newsHeadlineCell(
  article: MarketNewsItem,
  { read = false, title }: { read?: boolean; title?: string } = {},
): NewsRowCell {
  return {
    // A row standing for a run of routine notices says how many after its headline.
    text: title ?? listedHeadline(article),
    color: colors.text,
    attributes: read ? TextAttributes.NONE : TextAttributes.BOLD,
  };
}
