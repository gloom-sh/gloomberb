import { t, tf } from "../../../../../i18n";
import { localizedHistoryFailure } from "../../../../../utils/ui-error-text";
import { useAppLanguage } from "../../../../../i18n/react";
import { useReaderClockZone } from "../../../../../components/use-reader-clock-zone";
import {
  formingBarLabel, historyDisplayDate, historyGapLabels, historyIntegrityLabel, historyText, historyVolumeLabel,
} from "./history-display";
import { formatDayTime, formatDaysInText } from "../../../../../utils/day-format";
import { useCallback, useMemo } from "react";
import { TextAttributes } from "../../../../../ui";
import {
  DataTableView,
  PaneStatusBody,
  QueryBar,
  usePaneNoticeFooter,
  loadingText,
  unavailableText,
  usePaneStatusFooter,
  type DataTableCell,
  type DataTableColumn,
  type DataTableKeyEvent,
  type PaneFooterSegment,
} from "../../../../../components";
import { TIME_RANGES, type TimeRange } from "../../../../../time-series/range";
import type { PaneProps, TickerResearchTabProps } from "../../../../../types/plugin";
import type { PricePoint } from "../../../../../types/financials";
import { colors, priceColor } from "../../../../../theme/colors";
import { MISSING_VALUE, displayWidth, formatCompact, formatPercent } from "../../../../../utils/format";
import { getLanguage } from "../../../../../i18n";
import { isPlainKeyboardEvent } from "../../../../../utils/keyboard";
import { publicTickerKey } from "../../../../../utils/exchanges";
import { exportedListingSymbol } from "../../../../../portfolio/listed-symbol";
import { indexBarVolume } from "../../../../../market-data/market/index-level";
import { quoteExportUnit } from "../../../../../market-data/quotes/export-identity";
import { isPenceQuotedLine, penceFigure, quoteFormatOptions, type MarketFormatOptions } from "../../../../../market-data/market/format";
import {
  barPriceDecimals, formatBarPrice, historyAllStart, historyBarFlags, historyBarsAfterHole, historyChangeBaseNote,
  historyFlagNote, historyMissingPeriodsNote, quotedPriceDivisor,
} from "../../../../../cli/history-rows";
import {
  closeOnlyCount, MISSING_VOLUME_TEXT, missingVolumeBars, missingVolumeNotice, priceOnlyPoint, pricePointOpenWithheld, pricePointValues, pricePointWickFlags,
  priceHistoryOpenNotice, priceHistoryRescaleNotice, priceHistoryWickNotice, rescaledBarCount,
} from "../../../../../utils/price-history-integrity";
import {
  useAssetData,
  useDebouncedPluginPaneState,
  usePluginPaneState,
} from "../../../../runtime";
import { usePaneInstance, usePaneTicker } from "../../../../../state/app/context";
import { handleRefreshKey, useClampSelectedIndex } from "../../../../../components/data-table/table-pane";
import { useBoundTicker, useTickerRequest } from "../../../shared/ticker-request";
import { DAY_SO_FAR_TEXT, requestedSessionBarSize, withSessionBar } from "../../../../../time-series/session-bar";
import { RANGE_HISTORY_RESOLUTION, type ManualChartResolution } from "../../../../../time-series/resolution";
import {
  formingHistoryBar,
  formingHistoryBarText,
  HISTORY_DEFAULT_RANGE,
  historyBarDate,
  historyBarSize,
  historyBarSizeText,
  historyBarSizeWord,
  historyDateHeader,
  type HistoryBarSize,
} from "./history-bars";

type HistoryColumnId = "date" | "open" | "high" | "low" | "close" | "change" | "changePercent" | "volume";
type HistoryColumn = DataTableColumn & { id: HistoryColumnId };

export type HistoricalPriceRow = {
  key: string;
  point: ReturnType<typeof pricePointValues>;
  /** The bar's date as the table reads it: `2026-10 MTD` for a month still running, `16 Oct 2026 DTD` for today's session. */
  date: string;
  /** What a CSV export writes for the date: the bar's own date, whatever the table says of its period. */
  exportDate: string;
  /** The bar carries a time of day, so the table dates it with one. */
  timed: boolean;
  /** When the bar opens, or the time of the latest trade an intraday history can end with (priceOnlyPoint). */
  time: number;
  /** The bar's period had not ended: a week or month still running, or the day's session still trading. */
  partial: boolean;
  /** A coin's day Gloom Cloud rebuilt from hourly bars, which has no volume of its own. */
  filled: boolean;
  /** How the bar's prices contradict each other or a wick is withheld (`high<close`), as `history` flags it; null when they agree. */
  flag: string | null;
  change: number | null;
  changePercent: number | null;
  /** Periods without a bar lie between this bar and the one before, so its change spans them (marked `*`). */
  changeSpansGap: boolean;
};

function pricePointDate(point: PricePoint): Date | null {
  const value = point.date as Date | string | number;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function formatDateTime(date: Date): string {
  const iso = date.toISOString();
  const hasTime = date.getUTCHours() !== 0 || date.getUTCMinutes() !== 0 || date.getUTCSeconds() !== 0;
  return hasTime ? iso.slice(0, 16).replace("T", " ") : iso.slice(0, 10);
}

/** Every price in the table at one decimal count, so the columns line up. */
function formatMaybePrice(value: number | null | undefined, decimals: number, width: number): string {
  return value == null || !Number.isFinite(value) ? MISSING_VALUE : formatBarPrice(value, decimals, width);
}

/** A price's move, its sign before it as the percent beside it has: `+0.22`, `-6.51`. */
function formatMaybeMove(value: number | null, decimals: number, width: number): string {
  const rises = value != null && value > 0;
  const text = formatMaybePrice(value, decimals, rises ? width - 1 : width);
  return rises && /[1-9]/.test(text) ? `+${text}` : text;
}

/** The decimals the table's prices need: the one rule `history` and `fn HP` print by (barPriceDecimals). */
function historicalPriceDecimals(
  rows: readonly HistoricalPriceRow[],
  { assetCategory, listingTickTable }: Pick<MarketFormatOptions, "assetCategory" | "listingTickTable">,
  priceDivisor = 1,
): number {
  return barPriceDecimals(rows.map(({ point }) => point), assetCategory, priceDivisor, listingTickTable);
}

/** The exported price: the digits the table shows, without the width limit. */
function exportPrice(value: number | null | undefined, decimals: number): number | null {
  return value == null || !Number.isFinite(value) ? null : Number(value.toFixed(Math.min(20, decimals)));
}

function formatMaybePercent(value: number | null): string {
  return value == null ? MISSING_VALUE : formatPercent(value);
}

/** A change across periods without a bar, marked `*`: its base is the bar before them, which the gap notice names. */
function spanMark(text: string, row: Pick<HistoricalPriceRow, "changeSpansGap">, value: number | null): string {
  return row.changeSpansGap && value != null ? `${text}*` : text;
}

/** Volume as the table shows it; missing reads as missing (`volumeMissing`) in a history that reports volume, never 0. */
function formatVolume(value: number | null | undefined, volumeMissing: boolean): string {
  return value == null ? volumeMissing ? MISSING_VOLUME_TEXT : MISSING_VALUE : formatCompact(value, { locale: getLanguage() });
}

interface HistoricalPriceTable {
  /** Newest first. */
  rows: HistoricalPriceRow[];
  size: HistoryBarSize;
  /** The newest bar's week or month had not ended, and how far into it the bar runs. */
  forming: ReturnType<typeof formingHistoryBar>;
  /** The newest bar is a day whose session is still trading. */
  dayToDate: boolean;
  /** The newest bar's day, `YYYY-MM-DD`. */
  newestDate: string | undefined;
  /** The months or weeks without a bar, named (historyMissingPeriodsNote), and what each change after them is from. */
  gapNotices: string[];
  displayGaps: string[];
}

function buildHistoricalPriceRows(points: PricePoint[], venue: string | undefined, now: number, requested: ManualChartResolution, clockZone: string, chinese: boolean): HistoricalPriceTable {
  const dated = points.flatMap((point, sourceIndex) => {
    const date = pricePointDate(point);
    return date ? [{ source: point, date, sourceIndex }] : [];
  });
  const size = historyBarSize(dated.map((entry) => entry.date.getTime()), requested);
  const sorted = dated
    .map(({ source, date, sourceIndex }) => ({
      point: pricePointValues(source), date, sourceIndex,
      partial: source.partial === true, filled: source.filled === true, contract: source.contract,
      flag: historyBarFlags(source).join(",") || null,
    }))
    .sort((left, right) => left.date.getTime() - right.date.getTime());
  const newestDate = sorted.at(-1)?.date.toISOString().slice(0, 10);
  const forming = formingHistoryBar(size, newestDate, venue, now);
  const dayToDate = size === "1d" && sorted.at(-1)?.partial === true;
  // A month or week without a bar, or a break in daily bars, is named; the change after it is from the bar before it.
  const times = sorted.map((entry) => entry.date.getTime());
  const interval = size === "intraday" ? null : size;
  const afterGap = historyBarsAfterHole(times, interval);
  // A continuous future's bar on another contract than the bar before has no change: two months' prices are no move.
  let held: string | undefined;
  const rolled = sorted.map((entry) => {
    const roll = !!entry.contract && !!held && held !== entry.contract;
    held = entry.contract ?? held;
    return roll;
  });
  const rolls = sorted.flatMap((entry, index) => rolled[index] ? [`${entry.date.toISOString().slice(0, 10)} (${entry.contract})`] : []);
  const gapNotices = [
    historyMissingPeriodsNote(times, interval),
    historyChangeBaseNote(times, interval),
    rolls.length > 0 ? `No CHG at ${rolls.length === 1 ? "the roll" : "each roll"} to a new contract: ${rolls.join(", ")}` : null,
  ].filter((notice): notice is string => notice != null);
  // A price on its own after intraday bars (a closing auction's price) has no volume of its own, never 0.
  const priceOnly = priceOnlyPoint(sorted.map((entry) => ({ ...entry.point, date: entry.date })))?.index;
  const rows = sorted.map((entry, index) => {
    const previous = rolled[index] ? undefined : sorted[index - 1]?.point;
    const { date, sourceIndex, filled, flag } = entry;
    const point = index === priceOnly && entry.point.volume === 0 ? { ...entry.point, volume: null } : entry.point;
    const newest = index === sorted.length - 1;
    const partial = newest && (!!forming || dayToDate);
    const change = previous?.close != null && point.close != null ? point.close - previous.close : null;
    const shown = formatDateTime(date);
    const timed = shown.length > 10;
    return {
      key: `${date.toISOString()}:${sourceIndex}`,
      point,
      date: timed ? formatDayTime(date, clockZone) : historyBarDate(shown, size, partial),
      exportDate: shown,
      timed,
      time: date.getTime(),
      partial,
      filled,
      flag,
      change,
      changePercent: previous?.close && change !== null ? change / previous.close : null,
      changeSpansGap: afterGap[index] === true,
    };
  }).reverse();
  const displayGaps = chinese && gapNotices.length
    ? historyGapLabels(times, size, rolls)
    : gapNotices.map((notice) => formatDaysInText(notice));
  return { rows, size, forming, dayToDate, newestDate, gapNotices, displayGaps };
}

const HISTORY_PRICE_WIDTH = 10;
const HISTORY_PERCENT_WIDTH = 9;
const HISTORY_NUMERIC_MIN_WIDTH = 8;
const HISTORY_VOLUME_WIDTH = 10;
/** Six numeric columns share any width left after the date and volume. */
const HISTORY_NUMERIC_IDS = ["open", "high", "low", "close", "change", "changePercent"] as const;

/**
 * Fixed date and volume columns; the price columns take the rest of the pane
 * evenly, and give up cells down to a floor when it is narrow, so the volume
 * stays on screen. A close with a note beside it (a London line's pence) asks
 * for `closeWidth`, the widest close and note: the other columns give way to
 * it first, down to their minimum, before it gives up its note.
 */
function buildHistoryColumns(width: number, intraday: boolean, size: HistoryBarSize, newestDate: string, closeWidth = 0): HistoryColumn[] {
  // A month reads as `2026-10`; the newest bar, when its week or month runs on, adds `MTD` or `WTD`.
  const dateWidth = Math.max(intraday ? 17 : size === "1mo" ? 7 : 11, displayWidth(newestDate));
  const numeric: number[] = HISTORY_NUMERIC_IDS.map((id) => id === "changePercent" ? HISTORY_PERCENT_WIDTH
    : id === "close" ? Math.max(HISTORY_PRICE_WIDTH, closeWidth) : HISTORY_PRICE_WIDTH);
  // One gap per column plus the table's inset on both sides.
  const available = width - dateWidth - HISTORY_VOLUME_WIDTH - 8 - 2;
  let spare = available - numeric.reduce((sum, value) => sum + value, 0);
  // The close keeps the width its note asks for while another column can give way, then gives it up too.
  const closeAt = HISTORY_NUMERIC_IDS.indexOf("close");
  for (const closeFloor of [Math.max(HISTORY_NUMERIC_MIN_WIDTH, closeWidth), HISTORY_NUMERIC_MIN_WIDTH]) {
    const floor = (index: number) => index === closeAt ? closeFloor : HISTORY_NUMERIC_MIN_WIDTH;
    for (let index = 0; spare < 0 && numeric.some((value, at) => value > floor(at)); index = (index + 1) % numeric.length) {
      if (numeric[index]! > floor(index)) {
        numeric[index]! -= 1;
        spare += 1;
      }
    }
  }
  if (spare > 0) {
    const share = Math.floor(spare / numeric.length);
    numeric.forEach((value, index) => { numeric[index] = value + share + (index < spare % numeric.length ? 1 : 0); });
  }
  const [open, high, low, close, change, changePercent] = numeric as [number, number, number, number, number, number];
  return [
    { id: "date", label: intraday ? "DATE/TIME" : historyDateHeader(size)?.toUpperCase() ?? "DATE", ...(intraday ? { clockLabel: "DATE/TIME" } : {}), width: dateWidth, align: "left" },
    { id: "open", label: "OPEN", width: open, align: "right", flexGrow: 1 },
    { id: "high", label: "HIGH", width: high, align: "right", flexGrow: 1 },
    { id: "low", label: "LOW", width: low, align: "right", flexGrow: 1 },
    { id: "close", label: "CLOSE", width: close, align: "right", flexGrow: 1 },
    { id: "change", label: "CHG", width: change, align: "right", flexGrow: 1 },
    { id: "changePercent", label: "CHG %", width: changePercent, align: "right", flexGrow: 1 },
    { id: "volume", label: "VOLUME", width: HISTORY_VOLUME_WIDTH, align: "right" },
  ];
}

function nextHistoryRange(current: TimeRange): TimeRange {
  const index = TIME_RANGES.indexOf(current);
  return TIME_RANGES[(index + 1) % TIME_RANGES.length] ?? "1Y";
}

/** The columns each exported bar ends with, as `fn HP --csv` ends a row. */
const HISTORY_EXPORT_IDENTITY_HEADERS = ["status", "symbol_or_series", "currency_or_unit", "interval", "source", "as_of"] as const;

export function HistoricalPricesPane(props: PaneProps | TickerResearchTabProps) {
  const { focused, width, height } = props;
  const language = useAppLanguage();
  const chinese = language === "zh-CN";
  const clockZone = useReaderClockZone();
  const rangeOptions = useMemo(() => TIME_RANGES.map((value, index) => ({
    label: historyText(value), value, hint: String(index + 1),
  })), [language]);
  const scope = "paneId" in props ? "" : "prices:";
  const dataProvider = useAssetData();
  const { symbol, exchange, ticker } = useBoundTicker();
  const initialRange = usePaneInstance()?.settings?.initialRange;
  const [range, setRange] = usePluginPaneState<TimeRange>(scope + "range",
    !scope && initialRange === "1Y" ? initialRange : HISTORY_DEFAULT_RANGE);
  const [selectedIdx, setSelectedIdx] = useDebouncedPluginPaneState<number>(scope + "selectedIdx", 0);
  const loader = useCallback((nextSymbol: string, nextExchange: string, forceRefresh: boolean) => {
    if (!dataProvider) throw new Error("Market data unavailable");
    return dataProvider.getPriceHistory(
      nextSymbol,
      nextExchange,
      range,
      forceRefresh ? { cacheMode: "refresh" } : undefined,
    );
  }, [dataProvider, range]);
  const { data, loading, error, reload } = useTickerRequest<PricePoint[]>(loader, symbol, exchange,
    dataProvider ? ["historical-prices", dataProvider.id, range] : undefined);
  // The quote knows the instrument type even when the saved ticker does not;
  // resolve it the way every quote display does. It also names the venue
  // whose sessions say whether a week or month is still running.
  const { financials } = usePaneTicker();
  const venue = exchange || financials?.quote?.listingExchangeName || financials?.quote?.exchangeName || undefined;
  // While the session trades the day's bar is the quote's: the history keeps a
  // snapshot of it from whenever it was last fetched (withSessionBar).
  const quote = financials?.quote;
  // An index's uncounted 0 volume (^HSI's day built from its quote) is no volume, as `history` and HP's CSV leave it.
  const instrumentType = quote?.instrumentType ?? financials?.quoteMetadata?.instrumentType;
  const points = useMemo(
    () => withSessionBar(data ?? [], quote, { now: Date.now(), venue, ...requestedSessionBarSize(data ?? [], RANGE_HISTORY_RESOLUTION[range]) }).map((point) => {
      if (point.volume == null) return point;
      const volume = indexBarVolume(point.volume, instrumentType);
      return volume === point.volume ? point : { ...point, volume: undefined };
    }),
    [data, instrumentType, quote, range, venue],
  );
  const { rows, size, forming, dayToDate, newestDate, gapNotices, displayGaps } = useMemo(
    () => buildHistoricalPriceRows(points, venue, Date.now(), RANGE_HISTORY_RESOLUTION[range], clockZone, chinese),
    [points, range, venue, clockZone, chinese],
  );
  // A month that keeps its close is said as `history` says it.
  const flags = useMemo(() => rows.map((row) => ({ flag: row.flag, close: row.point.close })), [rows]);
  const integrityNotice = useMemo(() => historyFlagNote(flags), [flags]);
  const wickCount = useMemo(() => points.filter((point) => pricePointWickFlags(point).length > 0).length, [points]);
  const openCount = useMemo(() => points.filter(pricePointOpenWithheld).length, [points]);
  const wickNotice = priceHistoryWickNotice(wickCount);
  const openNotice = priceHistoryOpenNotice(openCount);
  const rescaleNotice = useMemo(() => priceHistoryRescaleNotice(points), [points]);
  const withoutVolume = useMemo(() => missingVolumeBars(rows.map((row) => ({
    ...row.point, date: row.time, partial: row.partial, filled: row.filled,
  }))), [rows]);
  const volumeMissing = withoutVolume.length;
  // A bar with its close alone says so, as `history` says it.
  const closeOnly = closeOnlyCount(withoutVolume);
  const volumeNotice = missingVolumeNotice(volumeMissing, rows.length, closeOnly);
  const displayError = error === "No ticker selected" || error === "Market data unavailable"
    ? historyText(error)
    : error && (localizedHistoryFailure(error) ?? error);
  // Daily and longer bars are dates; only intraday bars carry a time.
  const intraday = rows.length > 0 ? rows.some((row) => row.timed) : range === "1D" || range === "1W";
  const newestRowDate = chinese && rows[0] ? historyDisplayDate(rows[0], size) : rows[0]?.date ?? "";
  const { assetCategory, listingTickTable } = quoteFormatOptions(
    financials?.quote,
    ticker?.metadata.assetCategory,
    financials?.quoteMetadata?.instrumentType,
  );
  const priceDivisor = quotedPriceDivisor(quote);
  const priceDecimals = useMemo(
    () => historicalPriceDecimals(rows, { assetCategory, listingTickTable }, priceDivisor),
    [assetCategory, listingTickTable, priceDivisor, rows],
  );
  // A London line's close reads in pence too (6.385 638.5p): the close column asks for room for the widest.
  const pence = isPenceQuotedLine(quote);
  const closeWidth = useMemo(() => !pence ? 0 : rows.reduce((widest, row) => {
    const close = row.point.close;
    const pence = penceFigure(exportPrice(close, priceDecimals), quote, priceDecimals);
    // A cell more than the text, so the close never runs into the low before it.
    return pence ? Math.max(widest, displayWidth(` ${formatMaybePrice(close, priceDecimals, Infinity)} ${pence}`)) : widest;
  }, 0), [pence, priceDecimals, quote, rows]);
  const columns = useMemo(
    () => buildHistoryColumns(width, intraday, size, newestRowDate, closeWidth).map((column) => ({
      ...column, displayLabel: historyText(column.label),
    })),
    [closeWidth, intraday, newestRowDate, size, width, language],
  );
  const boundedSelectedIdx = rows.length > 0 ? Math.min(selectedIdx, rows.length - 1) : -1;
  const cycleRange = useCallback(() => setRange((current) => nextHistoryRange(current)), [setRange]);

  useClampSelectedIndex(rows.length, selectedIdx, setSelectedIdx);

  const handleKeyDown = useCallback((event: DataTableKeyEvent) => {
    // A modified key is an app chord (Cmd/Ctrl+Shift+R resizes the pane).
    if (!isPlainKeyboardEvent(event)) return false;
    if (handleRefreshKey(event, reload)) return true;
    if (event.name === "t") {
      event.preventDefault?.();
      cycleRange();
      return true;
    }
    const rangeIndex = /^[1-8]$/.test(event.name ?? "") ? Number(event.name) - 1 : -1;
    if (rangeIndex >= 0 && TIME_RANGES[rangeIndex]) {
      event.preventDefault?.();
      setRange(TIME_RANGES[rangeIndex]!);
      return true;
    }
    return false;
  }, [cycleRange, reload, setRange]);

  const renderCell = useCallback((
    row: HistoricalPriceRow,
    column: HistoryColumn,
  ): DataTableCell => {
    switch (column.id) {
      case "date":
        return { text: chinese ? historyDisplayDate(row, size) : row.date, reportText: row.date, value: row.exportDate, color: colors.textDim };
      case "open":
      case "high":
      case "low":
      case "close": {
        const value = row.point[column.id];
        // A London line's close also reads in the pence it trades in, where the column has room: 6.385 638.5p.
        const pence = column.id === "close" ? penceFigure(exportPrice(value, priceDecimals), quote, priceDecimals) : null;
        return {
          text: formatMaybePrice(value, priceDecimals, column.width),
          value: exportPrice(value, priceDecimals),
          ...(pence ? { note: pence } : {}),
          ...(column.id === "close" ? { color: colors.textBright, attributes: TextAttributes.BOLD } : { color: colors.text }),
        };
      }
      case "change":
        return { text: spanMark(formatMaybeMove(row.change, priceDecimals, column.width - (row.changeSpansGap ? 1 : 0)), row, row.change),
          value: exportPrice(row.change, priceDecimals), color: priceColor(row.change ?? 0) };
      case "changePercent":
        return { text: spanMark(formatMaybePercent(row.changePercent), row, row.changePercent),
          value: row.changePercent == null ? null : row.changePercent * 100, color: priceColor(row.changePercent ?? 0) };
      case "volume":
        return { text: formatVolume(row.point.volume, volumeMissing > 0), value: row.point.volume ?? null, color: colors.textDim };
    }
  }, [priceDecimals, quote, volumeMissing, chinese, size]);

  // ALL starts where the source's bars do, when that is well inside the window (BTC-USD's in 2014-09).
  const oldestDate = rows.at(-1)?.exportDate;
  const allStart = historyAllStart(range, size === "intraday" ? null : size, oldestDate);

  // The range is picked in the query bar; t still steps through it. The range
  // sets the bar size, which the footer says, and a week or month still
  // running says how far the newest bar goes.
  const listing = symbol ? exportedListingSymbol(symbol, exchange, instrumentType) : "";
  const priceUnit = listing && quote ? quoteExportUnit(listing, quote) : null;
  const exportIdentityCells = [
    "", listing, priceUnit ?? "", rows.length > 0 && size !== "intraday" ? size : "",
    // The export's as_of is the newest bar's own day, as its DATE cells write it, not the day-first text the table shows.
    quote && (!quote.providerId || quote.providerId === "gloomberb-cloud") ? "Gloom Cloud" : "", (rows[0]?.exportDate ?? "").slice(0, 10),
  ];
  const barInfo = useMemo<PaneFooterSegment[]>(() => {
    const bars = historyText(historyBarSizeText(size));
    const info: PaneFooterSegment[] = [];
    // A list of days is plain from its dates.
    if (rows.length && (size !== "1d" || allStart)) {
      const text = allStart ? tf("{bars} from {start}", { bars, start: chinese ? allStart : formatDaysInText(allStart) }) : bars;
      info.push({ id: "bars", parts: [{ text, tone: "muted" }] });
    }
    if (forming && newestDate) {
      const text = chinese ? formingBarLabel(forming, newestDate) : formingHistoryBarText(forming, newestDate);
      info.push({ id: "forming", parts: [{ text, tone: "muted" }] });
    }
    if (dayToDate) info.push({ id: "forming", parts: [{ text: historyText(DAY_SO_FAR_TEXT), tone: "muted" }] });
    return info;
  }, [allStart, chinese, dayToDate, forming, newestDate, rows.length, size, language]);
  usePaneStatusFooter({ registrationId: "historical-prices", loading, error: displayError, info: barInfo });

  // The CSV metadata below keeps the original notices and the source dates.
  const notices = chinese ? [
    integrityNotice && historyIntegrityLabel(flags),
    openNotice && tf("{count} bars have opens outside the trading range. Only the opens are withheld.", { count: openCount }),
    wickNotice && tf("{count} bars have extreme highs or lows excluded from ranges.", { count: wickCount }),
    rescaleNotice && tf("{count} bars were rescaled to match the surrounding price units.", { count: rescaledBarCount(points) }),
    volumeNotice && historyVolumeLabel(volumeMissing, rows.length, closeOnly),
  ] : [integrityNotice, openNotice, wickNotice, rescaleNotice, volumeNotice];
  usePaneNoticeFooter({
    registrationId: "historical-prices:integrity",
    notices: [...notices, ...displayGaps].filter((notice): notice is string => !!notice),
    states: [...notices, ...displayGaps],
    focused,
    title: historyText("Price history data"),
  });

  if (!symbol) return <PaneStatusBody empty emptyTitle="Select a ticker." />;
  return (
    <DataTableView<HistoricalPriceRow, HistoryColumn>
      focused={focused}
      selection={{
        kind: "index",
        selectedIndex: boundedSelectedIdx,
        onChange: (index) => setSelectedIdx(index),
      }}
      onRootKeyDown={handleKeyDown}
      rootWidth={width}
      rootHeight={height}
      columns={columns}
      items={rows}
      sortColumnId={null}
      sortDirection="desc"
      getItemKey={(row) => row.key}
      rootBefore={(
        <QueryBar
          width={width}
          filters={[{
            id: "range",
            label: t("Range"),
            inline: true,
            value: range,
            options: rangeOptions,
            onChange: (value: string) => setRange(value as TimeRange),
          }]}
        />
      )}
      renderCell={renderCell}
      selectedTextOverridesCellColor
      // Each bar says what it is a bar of, as `fn HP --csv` and `history --csv` end a row, so it survives a paste.
      exportIdentity={{ headers: HISTORY_EXPORT_IDENTITY_HEADERS, cells: () => exportIdentityCells }}
      getExportMetadata={() => [
        ["Ticker", symbol ? publicTickerKey(symbol, exchange) : ""],
        ["Requested range", range],
        ...(rows.length > 0 ? [["Bar size", historyBarSizeWord(size)]] : []),
        ["Time zone", "UTC"],
        // The partial bar's own day, as its DATE cell exports it, then what it is in words.
        ...(forming && newestDate ? [["Partial bar", newestDate, formingHistoryBarText(forming, newestDate)]] : []),
        ...(dayToDate && newestDate ? [["Partial bar", newestDate, DAY_SO_FAR_TEXT]] : []),
        ["Price units", priceUnit ?? "As served in the history; currency and price-basis metadata are unavailable"],
        ["Status", error ? (rows.length ? "Retained after refresh failure" : "Unavailable")
          : loading ? (rows.length ? "Refreshing" : "Loading") : rows.length ? "Available" : "Empty"],
        ...(allStart ? [["Source starts", allStart]] : []),
        ...(integrityNotice ? [["Warning", integrityNotice]] : []),
        ...(openNotice ? [["Warning", openNotice]] : []),
        ...(wickNotice ? [["Warning", wickNotice]] : []),
        ...(rescaleNotice ? [["Warning", rescaleNotice]] : []),
        ...gapNotices.map((notice) => ["Gap note", notice]),
        ...(volumeNotice ? [["Volume note", volumeNotice]] : []),
        ...(error ? [["Error", error]] : []),
      ]}
      emptyStateTitle={error
        ? unavailableText(historyText("Historical prices"))
        : loading
          ? loadingText(historyText("historical prices"))
          : historyText("No historical prices")}
      emptyStateHint={displayError ?? undefined}
    />
  );
}
