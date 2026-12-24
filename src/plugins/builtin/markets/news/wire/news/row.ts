import { getLanguage, tf } from "../../../../../../i18n";
import { formatReaderClock, hasClockText, readerDate } from "../../../../../../utils/utc-time";
import { newsLabel } from "../news-labels";
import type { MarketNewsItem } from "../../../../../../types/news-source";
import { colors } from "../../../../../../theme/colors";
import { formatFeedTime, parseDisplayDate, localTimeZoneShortName, readerClockZone } from "../../../../../../utils/datetime-format";
import { MISSING_VALUE } from "../../../../../../utils/format";
import { listedHeadline, routineNoticeFields } from "../../../../../../news/news-model";

/**
 * How a story reads in a row wherever stories are listed (the news tables, a ticker overview's latest
 * news): when it came out, dim.
 */

/** "Mon 09:10", or "Sep 18, 25" for a story from another year. */
export const NEWS_TIME_WIDTH = 10;
/** "09:10", in a list whose day headers name the day. */
export const NEWS_CLOCK_WIDTH = 5;
/** Publishers and X handles: "GlobeNewswire", "@unusual_whales". */
export const NEWS_SOURCE_WIDTH = 15;
/** Most headlines read whole at this width: below it the columns that say least on a row give the headline their room. */
export const WHOLE_HEADLINE_WIDTH = 66;
/** Below this the headline takes room back from every other column. */
export const MIN_HEADLINE_WIDTH = 40;

export interface NewsRowCell {
  text: string;
  color: string;
  attributes?: number;
  reportText?: string;
  value?: string;
}

/** Keep the same day boundaries and clock as the feed when localizing archived rows. */
export function newsListTime(publishedAt: Date, now: number): string {
  const date = parseDisplayDate(publishedAt);
  if (!date) return MISSING_VALUE;
  const text = formatFeedTime(date, now, MISSING_VALUE, { timeZone: readerClockZone() });
  if (getLanguage() !== "zh-CN") return text;
  if (hasClockText(text)) return text.replace(/^[A-Z][a-z]{2}(?= )/, newsLabel);
  const day = readerDate(date.getTime());
  return day.slice(0, 4) === readerDate(now).slice(0, 4) ? day.slice(5) : day;
}

export function newsTimeCell(article: MarketNewsItem, now = Date.now()): NewsRowCell {
  return { text: newsListTime(article.publishedAt, now), color: colors.textDim };
}

/** A story's time under a header that names its day. */
export function newsClockCell(article: MarketNewsItem): NewsRowCell {
  return { text: formatReaderClock(article.publishedAt.getTime()) || MISSING_VALUE, color: colors.textDim };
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
  const raw = title ?? listedHeadline(article);
  let text = raw;
  if (title == null && article.routine && article.routine.notices >= 2 && getLanguage() === "zh-CN") {
    const count = article.routine.notices;
    const date = routineNoticeFields(article).routineSince?.slice(0, 10);
    const note = date ? tf("{count} notices since {date}", { count, date }) : tf("{count} notices", { count });
    text = article.title + "（" + note + "）";
  }
  return {
    text,
    ...(text !== raw ? { value: raw, reportText: raw } : {}),
    // Read by its colour, as an inbox does: a wall of bold headlines says nothing about any of them.
    color: read ? colors.textDim : colors.textBright,
  };
}
