import type { SpeedometerSegment } from "../../../../components";
import { getLanguage } from "../../../../i18n";
import { scopedTemplate, scopedText } from "../../../../i18n/scoped-display";
import { colors, type ThemeColors } from "../../../../theme/colors";
import { formatZonedMoment } from "../../../../utils/datetime-format";
import { MISSING_VALUE, formatNumber } from "../../../../utils/format";
import type {
  FearGreedRating,
  FearGreedValueFormat,
} from "./data";
import { readerClockZone, readerZoneLabel } from "../../../../utils/utc-time";

export const fearGreedGaugeSegments = (colors: ThemeColors): SpeedometerSegment[] => [
  { from: 0, to: 24.999, label: "EXTREME FEAR", shortLabel: "FEAR", color: colors.marketDown },
  { from: 25, to: 44.999, label: "FEAR", color: colors.warning },
  { from: 45, to: 55, label: "NEUTRAL", color: colors.neutral },
  { from: 55.001, to: 75, label: "GREED", color: colors.marketUp },
  { from: 75.001, to: 100, label: "EXTREME GREED", shortLabel: "GREED", color: colors.marketUp },
];

export function ratingLabel(rating: FearGreedRating): string {
  return rating.toUpperCase();
}

export function ratingColor(rating: FearGreedRating, palette = colors): string {
  switch (rating) {
    case "extreme fear":
      return palette.marketDown;
    case "fear":
      return palette.warning;
    case "neutral":
      return palette.neutral;
    case "greed":
    case "extreme greed":
      return palette.marketUp;
  }
}

export function ratingTrend(rating: FearGreedRating): "positive" | "negative" | "neutral" {
  switch (rating) {
    case "extreme fear":
    case "fear":
      return "negative";
    case "neutral":
      return "neutral";
    case "greed":
    case "extreme greed":
      return "positive";
  }
}

export function formatScore(score: number | null | undefined): string {
  if (score == null || Number.isNaN(score)) return MISSING_VALUE;
  return String(Math.round(score));
}

export function formatIndicatorValue(value: number | null | undefined, format: FearGreedValueFormat): string {
  if (value == null || Number.isNaN(value)) return MISSING_VALUE;
  switch (format) {
    case "score":
      return formatScore(value);
    case "percent":
      return `${formatNumber(value, 2)}%`;
    case "ratio":
      return value.toFixed(2);
    case "number": {
      const abs = Math.abs(value);
      if (abs >= 1000) return formatNumber(value, 0);
      if (abs >= 100) return formatNumber(value, 1);
      return formatNumber(value, 2);
    }
  }
}

export function formatAxisValue(format: FearGreedValueFormat): (value: number) => string {
  return (value) => formatIndicatorValue(value, format);
}

const updatedAtFormatters = new Map<string, Intl.DateTimeFormat>();

function updatedAtFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = updatedAtFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    updatedAtFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/** `Last updated 5 Dec at 07:59 SGT`: when the index was published, on the reader's clock. */
export function formatUpdatedAt(date: Date | null): string {
  if (getLanguage() === "zh-CN") return scopedTemplate("fng:", "Last updated {when}", { when: formatZonedMoment(date) });
  if (!date || !Number.isFinite(date.getTime())) return `Last updated ${MISSING_VALUE}`;
  const parts = updatedAtFormatter(readerClockZone()).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `Last updated ${part("day")} ${part("month")} at ${part("hour")}:${part("minute")} ${readerZoneLabel(date.getTime())}`;
}

/** Only the pane calls this; reports keep the data source's labels. */
export function sentimentText(text: string): string {
  return scopedText("fng:", text);
}
