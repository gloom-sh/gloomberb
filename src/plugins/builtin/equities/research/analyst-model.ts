import type { DataTableColumn, PaneFooterSegment } from "../../../../components";
import type { AnalystRatingRecord, AnalystResearchData, Quote } from "../../../../types/financials";
import { resolveCurrencyUnit } from "../../../../utils/currency-units";
import { MISSING_VALUE, displayWidth, formatCurrency, formatNumber, formatPercent } from "../../../../utils/format";
import { compareSortValues, type SortDirection } from "../../../../utils/sort-values";
import { loadingErrorFooterInfo } from "../../../../components/data-table/table-pane";
import { getTableWidth } from "../../../../components/ui/table-layout";
import { delayedFooterSegment } from "../../../../components/layout/pane/footer/model";
import { regularSessionValuationPrice, regularSessionValuationTime } from "../../../../market-data/quotes/regular-session-valuation";
import { getCompletedRegularSessionDisplay } from "../../../../market-data/market/status";
import { quoteFeedDelayMinutes } from "../../../../market-data/market/freshness";
import { CLOUD_QUOTE_DELAY_MINUTES } from "../../../../api-client/plan-rules";
import { formatReaderMoment, formatUtcDayTime, parseReportTime, type ReportTime } from "../../../../utils/utc-time";
import { t } from "../../../../i18n";
import { scopedText } from "../../../../i18n/scoped-display";

/** Translate only the pane's vocabulary. Firms, actions, ratings and reasons are provider data. */
export function analystText(text: string) {
  return scopedText("anr:", text);
}

function compactPeriod(period: string): string {
  return period
    .replace("current ", "")
    .replace("previous ", "prev ")
    .replace("next_", "next ")
    .replace(/_/g, " ");
}

/** Upside of the average target over `reference`, the provider's own reference price by default. */
export function targetUpside(
  target: AnalystResearchData["priceTarget"],
  reference: number | undefined = target?.current,
): number | undefined {
  if (target?.average == null || reference == null
    || !Number.isFinite(target.average) || !Number.isFinite(reference)
    || target.average < 0 || reference <= 0) return undefined;
  return (target.average - reference) / reference;
}

export interface AnalystReferencePrice {
  price: number | undefined;
  /** What the price is when it is the live quote, such as `real-time` or `15m delayed`. */
  freshness: string | null;
  live: boolean;
  /**
   * When the price is from: a live quote's regular session close once that session is over, else the quote's own
   * time (regularSessionValuationTime); the provider's reference from when the research was fetched. Null unknown.
   */
  time?: ReportTime | null;
  /** The live price is a completed session's close. */
  close?: boolean;
  /** The exchange-local date of that session, when the quote names it. */
  sessionDate?: string;
}

/** `real-time`, or `20m delayed` by the quote's own feed delay (the free tier's 15 when it states none), as its footer says. */
function quoteFreshness(quote: Quote): string | null {
  if (quote.dataSource === "live") return "real-time";
  if (quote.dataSource === "delayed") return `${quoteFeedDelayMinutes(quote) ?? CLOUD_QUOTE_DELAY_MINUTES}m delayed`;
  return null;
}

/**
 * The price the upside is measured against: the quote's regular session price
 * (live while it trades, the close after it, never an extended print) when it
 * is priced in the target's currency, otherwise the provider's reference from
 * when the research was fetched (an ADR or a pence line cannot be compared
 * directly).
 */
export function analystReferencePrice(
  data: AnalystResearchData | null,
  quote: Quote | null | undefined,
): AnalystReferencePrice {
  const fallback = { price: data?.priceTarget?.current, freshness: null, live: false, time: parseReportTime(data?.fetchedAt), close: false };
  const currency = analystTargetCurrency(data);
  const price = regularSessionValuationPrice(quote);
  if (!quote || quote.stale || !currency || price == null) return fallback;
  if (quote.currency?.trim() !== currency) return fallback;
  return {
    price, freshness: quoteFreshness(quote), live: true,
    time: regularSessionValuationTime(quote), close: getCompletedRegularSessionDisplay(quote) != null,
    ...(quote.regularCloseSessionDate ? { sessionDate: quote.regularCloseSessionDate } : {}),
  };
}

/**
 * The upside and what it is measured from, as `analyst`, `fn ANR` and the ANR
 * pane read it: the average target over Last (the quote's regular session
 * price, as `valuation` and RV show it), or the provider's reference price when
 * no quote in the target's currency stands (analystReferencePrice).
 */
export function analystUpside(data: AnalystResearchData | null, quote: Quote | null | undefined) {
  const reference = analystReferencePrice(data, quote);
  return { upside: targetUpside(data?.priceTarget, reference.price), reference };
}

/** The reference an upside is measured from, for JSON: the price, when it is from, and whose it is. */
export function analystReferenceMetadata(reference: AnalystReferencePrice) {
  const time = reference.time;
  return {
    price: reference.price ?? null,
    asOf: time ? (time.dateOnly ? new Date(time.time).toISOString().slice(0, 10) : new Date(time.time).toISOString()) : null,
    basis: !reference.live ? "provider reference at retrieval" : reference.close ? "regular session close" : "regular session price",
    ...(reference.freshness ? { freshness: reference.freshness } : {}),
  };
}

/** When a reference price is from, in the words a change line uses: "Thu 22 Oct close" or a print's time. */
function analystReferenceWhen(reference: AnalystReferencePrice, now: number): string {
  const at = (time: ReportTime) => time.dateOnly ? formatUtcDayTime(time, now) : formatReaderMoment(time.time, now);
  if (reference.live && reference.close) {
    const day = reference.sessionDate ? { time: Date.parse(`${reference.sessionDate}T00:00:00Z`), dateOnly: true }
      : reference.time ? { ...reference.time, dateOnly: true } : null;
    return day ? `${at(day)} close` : "close";
  }
  return reference.time ? at(reference.time) : "";
}

/**
 * The price an upside is measured from and when it is from: "$141.39, Thu 22 Oct close", "$141.39, Fri 23 Oct
 * 14:05 UTC (15m delayed)" while the session trades, or the provider's reference, "$137.32, provider reference at
 * retrieval Wed 21 Oct 21:30 UTC".
 */
function formatAnalystReference(reference: AnalystReferencePrice, currency: string | undefined, now = Date.now()): string {
  if (reference.price == null || !Number.isFinite(reference.price)) return MISSING_VALUE;
  const price = formatAnalystPrice(reference.price, currency);
  const when = analystReferenceWhen(reference, now);
  if (!reference.live) return `${price}, provider reference${when ? ` at retrieval ${when}` : ""}`;
  return `${price}${when ? `, ${when}` : ""}${reference.freshness && !reference.close ? ` (${reference.freshness})` : ""}`;
}

function isCurrentMonthPeriod(period: string | undefined): boolean {
  return ["current month", "0m"].includes((period ?? "").trim().toLowerCase().replace(/_/g, " "));
}

function latestRecommendation(data: AnalystResearchData | null) {
  const rows = data?.recommendations ?? [];
  return rows.find((row) => isCurrentMonthPeriod(row.period)) ?? rows[0] ?? null;
}

function recommendationCount(value: number | undefined): number | null {
  return value != null && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function recommendationMix(data: AnalystResearchData | null) {
  const rec = latestRecommendation(data);
  return rec ? {
    period: rec.period,
    strongBuy: recommendationCount(rec.strongBuy),
    buy: recommendationCount(rec.buy),
    hold: recommendationCount(rec.hold),
    sell: recommendationCount(rec.sell),
    strongSell: recommendationCount(rec.strongSell),
  } : null;
}

export function recommendationTotal(data: AnalystResearchData | null): number | null {
  const rec = recommendationMix(data);
  if (!rec) return null;
  const values = [rec.strongBuy, rec.buy, rec.hold, rec.sell, rec.strongSell];
  return values.every((value): value is number => value != null)
    ? values.reduce((sum, value) => sum + value, 0) : null;
}

/**
 * The latest recommendation mix as Buy, Hold and Sell, strong ratings folded in, with the period named
 * only when it is not the current month.
 */
export function ratingSplit(data: AnalystResearchData | null) {
  const rec = recommendationMix(data);
  if (!rec) return null;
  const { strongBuy, buy, hold, sell, strongSell } = rec;
  if (strongBuy == null || buy == null || hold == null || sell == null || strongSell == null) return null;
  const split = { buy: strongBuy + buy, hold, sell: sell + strongSell };
  if (split.buy + split.hold + split.sell === 0) return null;
  return { ...split, period: rec.period && !isCurrentMonthPeriod(rec.period) ? compactPeriod(rec.period) : null };
}

/**
 * The latest mix with each rating named, as the pane's Buy/Hold/Sell split names them: "4 Strong Buy ·
 * 9 Buy · 9 Hold · 4 Sell", strong sells in Sell.
 */
function formatRecommendationMix(data: AnalystResearchData | null): string {
  const rec = recommendationMix(data);
  if (!rec) return MISSING_VALUE;
  const sells = rec.sell != null && rec.strongSell != null ? rec.sell + rec.strongSell : null;
  return [[rec.strongBuy, "Strong Buy"], [rec.buy, "Buy"], [rec.hold, "Hold"], [sells, "Sell"]]
    .map(([count, label]) => `${count ?? MISSING_VALUE} ${label}`).join(" · ");
}

function formatRatingLabel(value: number | undefined): string {
  return value == null || !Number.isFinite(value) ? MISSING_VALUE : `${formatNumber(value, 1)}/10`;
}

export function formatRatingReason(reason: AnalystRatingRecord["reason"] | null | undefined): string | null {
  return reason ? `${reason.text} · ${reason.url}` : null;
}

/** Shared summary figures for `analyst` CLI and `fn ANR` headless reports. */
export function buildAnalystOverview(data: AnalystResearchData, quote: Quote | null) {
  const target = data.priceTarget;
  const currency = analystTargetCurrency(data);
  const { upside, reference } = analystUpside(data, quote);
  const analysts = recommendationTotal(data);
  const mix = recommendationMix(data);
  const hasRange = target != null && [target.low, target.median, target.high].some((value) => value != null);
  const rangeFormatted = target
    ? [target.low, target.median, target.high].map((value) => formatAnalystPrice(value, currency)).join(" / ")
    : MISSING_VALUE;
  return {
    target,
    currency,
    upside,
    reference,
    analysts,
    mix,
    averageFormatted: formatAnalystPrice(target?.average, currency),
    upsideFormatted: upside == null ? MISSING_VALUE : formatPercent(upside),
    referenceFormatted: formatAnalystReference(reference, currency),
    hasRange,
    rangeFormatted,
    ratingFormatted: formatRatingLabel(data.recommendationRating),
    mixFormatted: formatRecommendationMix(data),
  };
}

export function analystTargetCurrency(data: AnalystResearchData | null): string | undefined {
  return data?.priceTarget?.currency?.trim() || data?.currency?.trim() || undefined;
}

export function formatAnalystPrice(value: number | undefined, currency: string | undefined): string {
  if (value == null || !Number.isFinite(value)) return MISSING_VALUE;
  if (!currency?.trim()) return `${formatNumber(value)} (ccy?)`;
  const unit = resolveCurrencyUnit(currency);
  return formatCurrency(value / unit.divisor, unit.currency);
}

export function formatPriceTarget(value: number | undefined, currency: string | undefined): string {
  return formatAnalystPrice(value, currency)
    .replace(/\.00\b/, "")
    .replace(/(\.\d)0\b/, "$1");
}

const TARGET_SEPARATOR = " → ";

export interface RatingTargetColumnSizing {
  targetPriorWidth: number;
  targetCurrentWidth: number;
}

/**
 * A firm's first target can be reported with a 0 prior. The mapper drops it, but
 * entries cached before that still carry the 0, so read it as no prior here too.
 */
function priorRatingTarget(row: AnalystResearchData["ratings"][number]): number | undefined {
  const prior = row.priorPriceTarget;
  return prior === 0 && row.currentPriceTarget != null && row.currentPriceTarget > 0 ? undefined : prior;
}

export function formatRatingTarget(
  row: AnalystResearchData["ratings"][number],
  currency: string | undefined,
  sizing?: Partial<RatingTargetColumnSizing>,
): string {
  const current = row.currentPriceTarget;
  const prior = priorRatingTarget(row);
  if (current == null && prior == null) return MISSING_VALUE;
  if (current == null) return ` ${formatPriceTarget(prior, currency)}`;
  if (prior == null) return ` ${formatPriceTarget(current, currency)}`;

  const priorText = formatPriceTarget(prior, currency).padStart(sizing?.targetPriorWidth ?? 0);
  const currentText = formatPriceTarget(current, currency).padEnd(sizing?.targetCurrentWidth ?? 0);
  return ` ${priorText}${TARGET_SEPARATOR}${currentText}`;
}

export function ratingTargetDelta(row: AnalystResearchData["ratings"][number]): number | null {
  const prior = priorRatingTarget(row);
  if (row.currentPriceTarget == null || prior == null
    || !Number.isFinite(row.currentPriceTarget) || !Number.isFinite(prior)) return null;
  return row.currentPriceTarget - prior;
}

export type RatingColumnId = "date" | "firm" | "action" | "current" | "target" | "prior" | "reason";
export type RatingColumn = DataTableColumn & { id: RatingColumnId } & Partial<RatingTargetColumnSizing>;

export interface RatingSortPreference {
  columnId: RatingColumnId;
  direction: SortDirection;
}

export const DEFAULT_RATING_SORT: RatingSortPreference = {
  columnId: "date",
  direction: "desc",
};

const DEFAULT_RATING_SORT_DIRECTIONS: Record<RatingColumnId, SortDirection> = {
  date: "desc",
  firm: "asc",
  action: "asc",
  current: "asc",
  target: "desc",
  prior: "asc",
  reason: "asc",
};

const BASE_RATING_COLUMNS: RatingColumn[] = [
  { id: "date", label: "DATE", width: 11, align: "left" },
  { id: "firm", label: "FIRM", width: 20, align: "left" },
  { id: "action", label: "ACTION", width: 10, align: "left" },
  { id: "current", label: "RATING", width: 13, align: "left" },
  { id: "target", label: "TARGET", width: 13, align: "left" },
  { id: "prior", label: "PRIOR", width: 13, align: "left" },
];

/** The reason coverage gives for an action: last, taking the room the pane has left. */
const REASON_COLUMN: RatingColumn = { id: "reason", label: "REASON", width: 28, align: "left", flexGrow: 1 };

/**
 * What leaves a pane too narrow for every column, first to last: the reason, the rating before the action,
 * the action (the target's own arrow and color say raised or lowered), then the rating. The price target
 * stays beside the firm it belongs to.
 */
export const RATING_COLUMN_DROP_ORDER: readonly RatingColumnId[] = ["reason", "prior", "action", "current"];

/** The words a text column prints for a row; a missing one prints as a dash. */
const RATING_TEXT: Partial<Record<RatingColumnId, (row: AnalystRatingRecord) => string | undefined>> = {
  firm: (row) => row.firm,
  action: (row) => row.action,
  current: (row) => row.current,
  prior: (row) => row.prior,
};

/**
 * A text column as wide as the longest value it holds, never past the width it is set to: the cells a short
 * list of firms or ratings leaves over go to the columns after it instead of standing empty.
 */
function fittedTextWidth(column: RatingColumn, rows: readonly AnalystRatingRecord[]): number {
  const text = RATING_TEXT[column.id];
  if (!text || rows.length === 0) return column.width;
  const longest = rows.reduce((width, row) => Math.max(width, displayWidth(text(row)?.trim() || MISSING_VALUE)), 0);
  return Math.min(column.width, longest);
}

/** The line coverage of the action quotes, or null when none gives one. */
export function ratingReason(row: AnalystRatingRecord): AnalystRatingRecord["reason"] | null {
  const reason = row.reason;
  return reason?.text?.trim() && reason.url?.trim() ? reason : null;
}

/**
 * The status bar room the selected action's article takes: its `source`
 * link, the `o` hint that opens it and their separators. The consensus
 * context gives way to it rather than cut it.
 */
export function ratingReasonFooterWidth(reason: AnalystRatingRecord["reason"] | null): number {
  if (!reason) return 0;
  return displayWidth(`source ${ratingReasonSource(reason)}`) + displayWidth(" · ") + displayWidth("[o]pen") + 2;
}

/** Who published the reason: the publisher's name, else the article's site. */
export function ratingReasonSource(reason: NonNullable<AnalystRatingRecord["reason"]>): string {
  const named = reason.source?.trim();
  if (named) return named;
  try {
    return new URL(reason.url).hostname.replace(/^www\./, "");
  } catch {
    // Intentional ignore: a malformed link has no site to name, so it reads as source.
    return "source";
  }
}

export function buildRatingColumns(
  rows: readonly AnalystRatingRecord[],
  currency: string | undefined,
): RatingColumn[] {
  const targetSizing = rows.reduce<RatingTargetColumnSizing>(
    (sizing, row) => ({
      targetPriorWidth: Math.max(
        sizing.targetPriorWidth,
        priorRatingTarget(row) == null ? 0 : formatPriceTarget(priorRatingTarget(row), currency).length,
      ),
      targetCurrentWidth: Math.max(
        sizing.targetCurrentWidth,
        row.currentPriceTarget == null ? 0 : formatPriceTarget(row.currentPriceTarget, currency).length,
      ),
    }),
    { targetPriorWidth: 0, targetCurrentWidth: 0 },
  );
  // The widest target as it prints, with one cell after it so its fill does not end on the last digit.
  const targetWidth = rows.reduce(
    (width, row) => Math.max(width, formatRatingTarget(row, currency, targetSizing).length + 1),
    0,
  ) || (BASE_RATING_COLUMNS.find((column) => column.id === "target")?.width ?? 13);

  const columns = BASE_RATING_COLUMNS.map((column) => {
    return column.id === "target"
      ? { ...column, ...targetSizing, width: targetWidth }
      : { ...column, width: fittedTextWidth(column, rows) };
  });
  // A history with no reason anywhere keeps the table it always had.
  return rows.some((row) => ratingReason(row)) ? [...columns, REASON_COLUMN] : columns;
}

/** The fewest cells a firm's name narrows to; in a pane with less room than that the target leaves instead. */
const NARROW_FIRM_WIDTH = 10;

/**
 * The columns for a pane `width` cells wide that fits its columns to it (the web and the desktop app): where
 * the date, the firm and the target are wider than the pane together, the firm's name gives the cells they
 * are short, so a phone shows a four-figure target beside who set it rather than no target.
 */
export function fitRatingColumns(columns: readonly RatingColumn[], width: number): RatingColumn[] {
  const kept = columns.filter((column) => column.id === "date" || column.id === "firm" || column.id === "target");
  const firm = kept.find((column) => column.id === "firm");
  const short = getTableWidth(kept) - width;
  if (!firm || kept.length < 3 || width <= 0 || short <= 0 || firm.width - short < NARROW_FIRM_WIDTH) return [...columns];
  return columns.map((column) => column === firm ? { ...column, width: firm.width - short } : column);
}

function normalizedText(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.toLocaleLowerCase() : null;
}

function ratingTargetSortValue(row: AnalystRatingRecord): number | null {
  return row.currentPriceTarget ?? row.priorPriceTarget ?? null;
}

function ratingSortValue(row: AnalystRatingRecord, columnId: RatingColumnId): string | number | null {
  switch (columnId) {
    case "date":
      return normalizedText(row.date);
    case "firm":
      return normalizedText(row.firm);
    case "action":
      return normalizedText(row.action);
    case "current":
      return normalizedText(row.current);
    case "target":
      return ratingTargetSortValue(row);
    case "prior":
      return normalizedText(row.prior);
    case "reason":
      return normalizedText(ratingReason(row)?.text);
  }
}

export function sortRatingRows<T extends AnalystRatingRecord>(
  rows: readonly T[],
  preference: RatingSortPreference,
): T[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => {
      const primary = compareSortValues(
        ratingSortValue(left.row, preference.columnId),
        ratingSortValue(right.row, preference.columnId),
        preference.direction,
      );
      if (primary !== 0) return primary;

      const dateTieBreak = preference.columnId === "date"
        ? 0
        : compareSortValues(
          ratingSortValue(left.row, "date"),
          ratingSortValue(right.row, "date"),
          "desc",
        );
      if (dateTieBreak !== 0) return dateTieBreak;

      return left.index - right.index;
    })
    .map((entry) => entry.row);
}

export function firstRatingSortDirection(columnId: RatingColumnId): SortDirection {
  return DEFAULT_RATING_SORT_DIRECTIONS[columnId] ?? "asc";
}

function footerSegmentWidth(segment: PaneFooterSegment): number {
  return segment.parts.reduce(
    (total, part, index) => total + displayWidth(part.text) + (index > 0 ? 1 : 0),
    0,
  );
}

/**
 * A status bar shrinks its segments into each other, which would leave a
 * reader with `rating 7.` and a label whose value never arrives. Keep whole
 * segments in falling order of worth instead, and drop the rest.
 */
function fitFooterSegments(segments: PaneFooterSegment[], availableWidth: number): PaneFooterSegment[] {
  const fitted: PaneFooterSegment[] = [];
  let used = 0;
  for (const segment of segments) {
    const width = footerSegmentWidth(segment) + (fitted.length > 0 ? 1 : 0);
    if (used + width > availableWidth) break;
    fitted.push(segment);
    used += width;
  }
  return fitted;
}

/** Show a marker only when the consensus can be placed on a real range. */
export function analystTargetRange(target: AnalystResearchData["priceTarget"]) {
  const { low, high, average } = target ?? {};
  if (low == null || high == null || average == null || low >= high ||
    ![low, high, average].every(Number.isFinite)) return null;
  return { low, high, position: (average - low) / (high - low) };
}

export function buildAnalystFooterInfo(
  data: AnalystResearchData | null,
  { width, loading, error, reference }: {
    width: number;
    loading: boolean;
    error: string | null;
    reference?: AnalystReferencePrice;
  },
): PaneFooterSegment[] {
  const lead = loadingErrorFooterInfo(loading, error);
  // A warning's words are in the ⚠, so they take no room from the rest.
  const leadWidth = lead.reduce((total, segment) => total + (segment.notice ? 0 : footerSegmentWidth(segment) + 1), 0);
  return [
    ...lead,
    ...fitFooterSegments(buildAnalystStatusSegments(data, reference), Math.max(0, width - 2 - leadWidth)),
  ];
}

function buildAnalystStatusSegments(
  data: AnalystResearchData | null,
  reference: AnalystReferencePrice = analystReferencePrice(data, null),
  now = Date.now(),
): PaneFooterSegment[] {
  if (!data) return [];

  const target = data.priceTarget;
  const currency = analystTargetCurrency(data);
  const price = (value: number | undefined) => formatAnalystPrice(value, currency);
  const segments: PaneFooterSegment[] = [];

  if (data.stale) segments.push({ id: "analyst-stale", notice: t("Analyst data is out of date."), parts: [{ text: "stale", tone: "warning" }] });

  // The range endpoints already flank the track when it can be drawn.
  if (analystTargetRange(target)) {
    if (target?.median != null) segments.push({
      id: "analyst-median",
      parts: [{ text: analystText("median target"), tone: "label" }, { text: price(target.median) }],
    });
  } else if (target && [target.low, target.median, target.high].some((value) => value != null)) {
    segments.push({
      id: "analyst-target-range",
      parts: [
        { text: analystText("low"), tone: "label" }, { text: price(target.low) },
        { text: analystText("med"), tone: "label" }, { text: price(target.median) },
        { text: analystText("high"), tone: "label" }, { text: price(target.high) },
      ],
    });
  }

  if (data.recommendationRating != null) {
    segments.push({
      id: "analyst-rating",
      parts: [{ text: analystText("rating"), tone: "label" }, { text: formatRatingLabel(data.recommendationRating) }],
    });
  }

  // The reference price is next to the upside. Keep its freshness in the footer.
  if (reference.live) {
    if (reference.close && (reference.sessionDate || reference.time)) {
      segments.push({ id: "analyst-close", parts: [{ text: analystReferenceWhen(reference, now), tone: "muted" }] });
    } else if (reference.freshness?.endsWith(" delayed")) {
      const delay = reference.freshness.slice(0, -" delayed".length);
      segments.unshift(delayedFooterSegment({ id: "analyst-reference-delay", detail: `Price ${reference.freshness}`, delay }));
    } else if (reference.freshness && !reference.close) {
      segments.push({ id: "analyst-reference-price", parts: [{ text: reference.freshness, tone: "muted" }] });
    }
  }

  return segments;
}

export interface AnalystTargetHistoryPoint {
  /** Day a covered firm published, ISO `yyyy-mm-dd`. */
  date: string;
  average: number;
  firms: number;
}

const TARGET_HISTORY_WINDOW_DAYS = 365;
const TARGET_HISTORY_SPAN_DAYS = 730;
const TARGET_HISTORY_MIN_FIRMS = 3;
const DAY_MS = 86_400_000;

function ratingDayTimestamp(date: string | undefined): number | null {
  const parsed = Date.parse(`${date?.trim() ?? ""}T00:00:00Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

function publishedTarget(row: AnalystRatingRecord): number | null {
  const target = row.currentPriceTarget;
  return target != null && Number.isFinite(target) && target > 0 ? target : null;
}

/**
 * Rebuilds the target consensus out of the dated targets the ratings history
 * carries: on each day a firm publishes, the mean of every covered firm's most
 * recent target. Targets leave the window instead of anchoring the mean
 * forever, and the prior attached to a rating stays out because the source
 * never dates it. This is not the provider's own historical mean, which is
 * never served for a past day: firms absent from the ratings history cannot be
 * in it, so the last point and the reported average usually differ.
 *
 * Older days still build coverage, but only the recent span is returned: a
 * source that reaches back years on a handful of firms would otherwise spend
 * the whole chart on a decade nobody is reading it for.
 */
function buildAnalystTargetHistory(
  ratings: readonly AnalystRatingRecord[],
  options: { windowDays?: number; spanDays?: number; minFirms?: number } = {},
): AnalystTargetHistoryPoint[] {
  const windowMs = Math.max(1, options.windowDays ?? TARGET_HISTORY_WINDOW_DAYS) * DAY_MS;
  const spanMs = Math.max(1, options.spanDays ?? TARGET_HISTORY_SPAN_DAYS) * DAY_MS;
  const minFirms = Math.max(1, options.minFirms ?? TARGET_HISTORY_MIN_FIRMS);

  // The source lists the newest action first, so a firm's first entry on a day
  // is the one that stands for that day.
  const published = new Map<string, { day: number; firm: string; target: number }>();
  for (const row of ratings) {
    const firm = row.firm?.trim().toLocaleLowerCase();
    const day = ratingDayTimestamp(row.date);
    const target = publishedTarget(row);
    if (!firm || day == null || target == null) continue;
    const key = `${day}:${firm}`;
    if (!published.has(key)) published.set(key, { day, firm, target });
  }

  const observations = [...published.values()].sort((left, right) => left.day - right.day);
  const firstShownDay = (observations.at(-1)?.day ?? 0) - spanMs;
  const latestByFirm = new Map<string, { day: number; target: number }>();
  const history: AnalystTargetHistoryPoint[] = [];

  observations.forEach((observation, index) => {
    latestByFirm.set(observation.firm, { day: observation.day, target: observation.target });
    // One point per day, after every firm that published that day is in.
    if (observations[index + 1]?.day === observation.day) return;

    for (const [firm, entry] of latestByFirm) {
      if (observation.day - entry.day > windowMs) latestByFirm.delete(firm);
    }
    if (latestByFirm.size < minFirms || observation.day < firstShownDay) return;

    const total = [...latestByFirm.values()].reduce((sum, entry) => sum + entry.target, 0);
    history.push({
      date: new Date(observation.day).toISOString().slice(0, 10),
      average: total / latestByFirm.size,
      firms: latestByFirm.size,
    });
  });

  return history;
}

/** Firms the mean needs before the line starts, or every covered firm when fewer. */
const MEAN_TARGET_START_FIRMS = 5;

/**
 * The line the pane draws: the mean of each covered firm's latest target, from
 * the first day at least five firms (or all of them, when fewer cover the
 * stock) are in it, so the line does not open on one or two firms' targets.
 */
export function buildMeanTargetHistory(
  ratings: readonly AnalystRatingRecord[],
  options: { windowDays?: number; spanDays?: number } = {},
): AnalystTargetHistoryPoint[] {
  const finalFirms = buildAnalystTargetHistory(ratings, { ...options, minFirms: 1 }).at(-1)?.firms ?? 0;
  if (finalFirms === 0) return [];
  return buildAnalystTargetHistory(ratings, { ...options, minFirms: Math.min(MEAN_TARGET_START_FIRMS, finalFirms) });
}
