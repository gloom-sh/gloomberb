import type { DataTableColumn } from "../../../../components";
import { getTableWidth, tableColumnWidth } from "../../../../components/ui/table-layout";
import type { PricePoint, Quote } from "../../../../types/financials";
import { compareSortValues, type SortDirection } from "../../../../utils/sort-values";
import { getPricePointTimestamp } from "../../../../utils/price-history";
import { periodBaseDay, periodBaseIndex } from "../../../../market-data/market/period-return";
import { mergePriceHistoryIntegrity, pricePointIntegrity, type PriceHistoryIntegrity } from "../../../../utils/price-history-integrity";
import {
  getCompletedRegularSessionDisplay,
  getExtendedSessionDisplay,
  getRegularSessionDisplay,
  extendedSessionStateLabel,
  regularSessionDisplayDate,
  type ExtendedSession,
} from "../../../../market-data/market/status";
import {
  getSectorCollection,
  type SectorCollectionId,
  type SectorDef,
} from "./sector-data";

export const DEFAULT_COLLECTION_ID: SectorCollectionId = "sectors";

/** The pre-market, after-hours or overnight print beside a row's regular close, measured from that close (getExtendedSessionDisplay). */
export interface SectorExtendedFields {
  extendedSession?: ExtendedSession | null;
  extendedPrice?: number | null;
  extendedChange?: number | null;
  extendedChangePercent?: number | null;
}

export interface SectorRow extends SectorDef, SectorExtendedFields {
  /** The regular session's price: its close once it is over, never an extended print. */
  price: number | null;
  /** The regular session's move, as `ticker` reports it. */
  changePercent: number | null;
  return1M: number | null;
  return1Y: number | null;
  currency: string;
  loading: boolean;
  quoteUnavailable?: boolean;
  quoteSessionDate?: string | null;
  quoteIssue?: string | null;
  lastReportedPrice?: number | null;
  /** When the snapshot quote behind `price` was stamped; a live quote must be at least as new. */
  quoteUpdatedAt?: number | null;
  /** Whether that quote is real-time or delayed, for the report's freshness line. */
  quoteDataSource?: Quote["dataSource"];
  returnIntegrity?: Partial<Record<SectorReturnRange, PriceHistoryIntegrity>>;
  returnAsOfDate?: string | null;
  return1MStartDate?: string | null;
  return1YStartDate?: string | null;
}

type SectorColumnId = "name" | "etf" | "price" | "changePercent" | "preMarket" | "afterHours" | "overnight" | "return1M" | "return1Y" | "bar";

const EXTENDED_COLUMN_SESSIONS = { preMarket: "PRE", afterHours: "POST", overnight: "OVERNIGHT" } as const satisfies Partial<Record<SectorColumnId, ExtendedSession>>;
const EXTENDED_SESSION_COLUMNS: Record<ExtendedSession, SectorColumnId> = { PRE: "preMarket", POST: "afterHours", OVERNIGHT: "overnight" };

/** The extended session a pre-market, after-hours or overnight column shows; null for any other column. */
export function sectorColumnExtendedSession(columnId: string): ExtendedSession | null {
  return EXTENDED_COLUMN_SESSIONS[columnId as keyof typeof EXTENDED_COLUMN_SESSIONS] ?? null;
}
export type SectorColumn = DataTableColumn & { id: SectorColumnId };
export type SectorRowsByCollection = Record<SectorCollectionId, SectorRow[]>;
export type SectorRefreshByCollection = Partial<Record<SectorCollectionId, number>>;

export interface SectorSortPreference {
  columnId: SectorColumnId;
  direction: SortDirection;
}

export const DEFAULT_SORT_PREFERENCE: SectorSortPreference = {
  columnId: "changePercent",
  direction: "desc",
};

const NO_EXTENDED_PRINT: Required<SectorExtendedFields> = {
  extendedSession: null,
  extendedPrice: null,
  extendedChange: null,
  extendedChangePercent: null,
};

/** A quote's pre-market, after-hours or overnight print, from the regular close a row shows, as row fields. */
export function sectorExtendedFields(quote: Quote | null | undefined): Required<SectorExtendedFields> {
  const extended = getExtendedSessionDisplay(quote);
  if (!extended || !Number.isFinite(extended.price)) return NO_EXTENDED_PRINT;
  return {
    extendedSession: extended.session,
    extendedPrice: extended.price,
    extendedChange: Number.isFinite(extended.change) ? extended.change! : null,
    extendedChangePercent: Number.isFinite(extended.changePercent) ? extended.changePercent! : null,
  };
}

function extendedFieldsOf(row: SectorExtendedFields | undefined): Required<SectorExtendedFields> {
  return {
    extendedSession: row?.extendedSession ?? null,
    extendedPrice: row?.extendedPrice ?? null,
    extendedChange: row?.extendedChange ?? null,
    extendedChangePercent: row?.extendedChangePercent ?? null,
  };
}

function sameExtended(left: SectorExtendedFields, right: SectorExtendedFields): boolean {
  return (left.extendedSession ?? null) === (right.extendedSession ?? null)
    && (left.extendedPrice ?? null) === (right.extendedPrice ?? null)
    && (left.extendedChangePercent ?? null) === (right.extendedChangePercent ?? null);
}

/** The extended sessions some row has a print for, in the order their columns go. */
export function sectorExtendedSessions(rows: readonly SectorExtendedFields[]): ExtendedSession[] {
  return (["PRE", "POST", "OVERNIGHT"] as const).filter((session) => rows.some((row) => row.extendedSession === session));
}

/** Full length at a 5% session move, which covers all but crash days. */
const MOVE_BAR_FULL_SCALE_PERCENT = 5;

/** 0..1 length for a session move, monotonic in the size of the move. */
export function moveBarRatio(changePercent: number): number {
  return Math.min(1, Math.abs(changePercent) / MOVE_BAR_FULL_SCALE_PERCENT);
}

function createLoadingRows(sectors: readonly SectorDef[]): SectorRow[] {
  return sectors.map((sector) => ({
    ...sector,
    price: null,
    changePercent: null,
    return1M: null,
    return1Y: null,
    currency: "USD",
    loading: true,
  }));
}

function createRowsByCollection(): SectorRowsByCollection {
  return {
    sectors: createLoadingRows(getSectorCollection("sectors").items),
    industries: createLoadingRows(getSectorCollection("industries").items),
  };
}

export const INITIAL_ROWS_BY_COLLECTION = createRowsByCollection();
export const INITIAL_REFRESH_BY_COLLECTION: SectorRefreshByCollection = {};

export function normalizeRowsForCollection(
  rowsByCollection: SectorRowsByCollection,
  collectionId: SectorCollectionId,
  items: readonly SectorDef[] = getSectorCollection(collectionId).items,
): SectorRow[] {
  const rows = rowsByCollection[collectionId] ?? [];
  return items.map((sector) => {
    const existing = rows.find((row) => row.etf === sector.etf);
    return {
      ...sector,
      price: existing?.price ?? null,
      changePercent: existing?.changePercent ?? null,
      return1M: existing?.return1M ?? null,
      return1Y: existing?.return1Y ?? null,
      currency: existing?.currency ?? "USD",
      loading: existing?.loading ?? true,
      quoteUnavailable: existing?.quoteUnavailable ?? false,
      quoteSessionDate: existing?.quoteSessionDate ?? null,
      quoteIssue: existing?.quoteIssue ?? null,
      lastReportedPrice: existing?.lastReportedPrice ?? null,
      quoteUpdatedAt: existing?.quoteUpdatedAt ?? null,
      ...extendedFieldsOf(existing),
      returnIntegrity: existing?.returnIntegrity ?? {},
      returnAsOfDate: existing?.returnAsOfDate ?? null,
      return1MStartDate: existing?.return1MStartDate ?? null,
      return1YStartDate: existing?.return1YStartDate ?? null,
    };
  });
}

/** Apply an update to one collection's rows. */
export function updateRowsForCollection(
  rowsByCollection: SectorRowsByCollection,
  collectionId: SectorCollectionId,
  items: readonly SectorDef[],
  updater: (rows: SectorRow[]) => SectorRow[],
): SectorRowsByCollection {
  const rows = normalizeRowsForCollection(rowsByCollection, collectionId, items);
  const next = updater(rows);
  return next === rows ? rowsByCollection : { ...rowsByCollection, [collectionId]: next };
}

/** What a fund the reload could not load shows: no value is better than another session's. */
const UNAVAILABLE_SECTOR_ROW: Partial<SectorRow> = {
  price: null,
  changePercent: null,
  return1M: null,
  return1Y: null,
  returnAsOfDate: null,
  return1MStartDate: null,
  return1YStartDate: null,
  quoteUnavailable: true,
  quoteSessionDate: null,
  quoteIssue: "quote unavailable",
  lastReportedPrice: null,
  quoteUpdatedAt: null,
  returnIntegrity: {},
  ...NO_EXTENDED_PRINT,
};

function sameSectorRow(left: SectorRow, right: SectorRow): boolean {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)] as Array<keyof SectorRow>);
  for (const key of keys) {
    const a = left[key];
    const b = right[key];
    if (Object.is(a, b)) continue;
    if (a && b && typeof a === "object" && typeof b === "object" && JSON.stringify(a) === JSON.stringify(b)) continue;
    return false;
  }
  return true;
}

/** The rows after a reload. */
export function applySectorReload(
  rows: SectorRow[],
  loaded: ReadonlyMap<string, Partial<SectorRow> | null>,
  background: boolean,
): SectorRow[] {
  if (!background) {
    return rows.map((row) => ({ ...row, ...(loaded.get(row.etf) ?? UNAVAILABLE_SECTOR_ROW), loading: false }));
  }
  const session = [...loaded.values()].find((row) => row?.returnAsOfDate)?.returnAsOfDate;
  if (!session) return rows;
  let changed = false;
  const next = rows.map((row) => {
    const fields = loaded.get(row.etf) ?? (row.returnAsOfDate === session ? null : UNAVAILABLE_SECTOR_ROW);
    if (!fields) return row;
    const merged = { ...row, ...fields, loading: row.loading };
    if (sameSectorRow(merged, row)) return row;
    changed = true;
    return merged;
  });
  return changed ? next : rows;
}

function getSortedHistory(history: readonly PricePoint[]): Array<{ point: PricePoint; timestamp: number }> {
  // Later responses may correct a cached observation. Keep the last report at
  // each timestamp, including invalid closes, so they cannot expose an older one.
  const byTimestamp = new Map<number, PricePoint>();
  for (const point of history) {
    const timestamp = getPricePointTimestamp(point);
    if (Number.isFinite(timestamp)) byTimestamp.set(timestamp, point);
  }
  return [...byTimestamp].map(([timestamp, point]) => ({ point, timestamp }))
    .sort((left, right) => left.timestamp - right.timestamp);
}

export function latestHistoryDate(history: readonly PricePoint[]): string | null {
  const latest = getSortedHistory(history).at(-1);
  return latest ? new Date(latest.timestamp).toISOString().slice(0, 10) : null;
}

/** The last daily session dated before `beforeDate`, with the close that anchors its change. */
export function historySessionBefore(history: readonly PricePoint[], beforeDate: string): { date: string; close: number; changePercent: number } | null {
  const points = getSortedHistory(history)
    .filter(({ timestamp }) => new Date(timestamp).toISOString().slice(0, 10) < beforeDate);
  const [previous, latest] = points.slice(-2);
  if (!previous || !latest || pricePointIntegrity(previous.point) || pricePointIntegrity(latest.point)) return null;
  const close = latest.point.close;
  const changePercent = (close / previous.point.close - 1) * 100;
  if (!(close > 0) || !(previous.point.close > 0) || !Number.isFinite(changePercent)) return null;
  return { date: new Date(latest.timestamp).toISOString().slice(0, 10), close, changePercent };
}

export type SectorReturnRange = "1M" | "1Y";

/** The calendar date a sector's 1M or 1Y return is measured back to (periodBaseDay): 31 Mar's month is 28 Feb. */
export function sectorReturnTargetDate(asOfDate: string, range: SectorReturnRange): string {
  return periodBaseDay(asOfDate, range);
}

/** A sector's base close is at most a week before its target date; further back is a hole in the history. */
export const SECTOR_RETURN_BASE_MAX_GAP_DAYS = 7;

/** The close on or before that date, within a week of it (periodBaseIndex). */
function returnBaseline(history: readonly PricePoint[], asOfDate: string, range: SectorReturnRange) {
  const points = getSortedHistory(history);
  const days = points.map(({ timestamp }) => new Date(timestamp).toISOString().slice(0, 10));
  const index = periodBaseIndex(days, sectorReturnTargetDate(asOfDate, range), SECTOR_RETURN_BASE_MAX_GAP_DAYS);
  return index < 0 ? null : { ...points[index]!, startDate: days[index]! };
}

/** A reported session establishes the calendar even when its price or the ending observation is unavailable. */
export function sectorReturnStartDate(history: readonly PricePoint[], range: SectorReturnRange, asOfDate: string | null): string | null {
  return asOfDate ? returnBaseline(history, asOfDate, range)?.startDate ?? null : null;
}

export function computeTrailingReturn(
  history: readonly PricePoint[],
  range: SectorReturnRange,
  latestPrice?: number | null,
  asOfDate = latestHistoryDate(history),
): { value: number | null; startDate: string; endDate: string; integrity?: PriceHistoryIntegrity } | null {
  if (!asOfDate) return null;
  const points = getSortedHistory(history);
  // Use the last close on/before the calendar boundary, allowing a weekend or
  // exchange holiday. A shorter history or a long source gap is not 1M/1Y.
  const baseline = returnBaseline(history, asOfDate, range);
  if (!baseline) return null;
  const { startDate } = baseline;
  const end = points.findLast(({ timestamp }) => new Date(timestamp).toISOString().slice(0, 10) === asOfDate);
  const integrity = [pricePointIntegrity(baseline.point), end && pricePointIntegrity(end.point)]
    .filter((entry): entry is PriceHistoryIntegrity => !!entry);
  if (integrity.length > 0) return {
    value: null, startDate, endDate: asOfDate, integrity: mergePriceHistoryIntegrity(...integrity),
  };
  const endPrice = latestPrice != null && Number.isFinite(latestPrice) && latestPrice > 0
    ? latestPrice
    : end?.point.close;
  if (endPrice == null || !Number.isFinite(endPrice) || endPrice <= 0
    || !Number.isFinite(baseline.point.close) || baseline.point.close <= 0) return null;
  const value = (endPrice / baseline.point.close - 1) * 100;
  return Number.isFinite(value) ? { value, startDate, endDate: asOfDate } : null;
}

export function sectorRowIssues(row: SectorRow): string[] {
  const issues: string[] = [];
  if (row.quoteIssue) issues.push(row.quoteIssue);
  else if (row.quoteUnavailable) issues.push("quote unavailable");
  for (const range of ["1M", "1Y"] as const) {
    if (row.returnIntegrity?.[range]) issues.push(`${range}: contradictory prices at the return's start or end`);
    else if (row[range === "1M" ? "return1M" : "return1Y"] == null) issues.push(`${range}: history does not cover the shared window`);
  }
  return issues;
}

const EXTENDED_COLUMN_WIDTH = 9;
/** The longest name in either collection ("Consumer Staples"), which a narrow pane keeps whole as long as it can. */
const FULL_NAME_WIDTH = 16;

/** The fewest cells the name column was ever drawn at; a pane too narrow for more keeps 1M beside it. */
const NAME_MIN_WIDTH = 10;

/**
 * The board's columns at `width`. A pre-market, after-hours or overnight column follows
 * 1D for each session in `extendedSessions`. A narrow pane gives up the move
 * bar first, then that column, then 1Y, before it cuts a sector's name: in a
 * pane 53 cells wide the six columns left the name ten cells, and two rows
 * both read "Consumer …". 1M never leaves for the name.
 *
 * - The terminal draws the columns that fit and scrolls to 1Y (`more ⇧→`).
 * - The desktop and the web leave 1Y out by the table's own fit
 *   (`fitFloor`), which names it above the header and draws it again at More.
 */
export function buildSectorColumns(width: number, extendedSessions: readonly ExtendedSession[] = []): SectorColumn[] {
  const lead: SectorColumn[] = [
    { id: "etf", label: "ETF", width: 4, align: "left" },
    { id: "price", label: "LAST", width: 8, align: "right" },
    { id: "changePercent", label: "1D", width: 8, align: "right" },
  ];
  const returns: SectorColumn[] = [
    { id: "return1M", label: "1M", width: 8, align: "right" },
    { id: "return1Y", label: "1Y", width: 8, align: "right" },
  ];
  const extendedColumns = extendedSessions.map((session): SectorColumn => ({
    id: EXTENDED_SESSION_COLUMNS[session],
    // Named for the session it trades in, as the header labels it.
    label: extendedSessionStateLabel(session),
    width: EXTENDED_COLUMN_WIDTH,
    align: "right",
  }));
  // Measured the way the table draws them (a header and its sort mark widen a
  // column, gaps between them); the name adds its own width and a gap.
  const nameRoom = (columns: SectorColumn[]) => width - getTableWidth(columns) - 1;
  const shownExtended = extendedColumns.length > 0 && nameRoom([...lead, ...extendedColumns, ...returns]) >= FULL_NAME_WIDTH
    ? extendedColumns
    : [];
  const extendedWidth = shownExtended.reduce((total, column) => total + tableColumnWidth(column) + 1, 0);
  const barWidth = width - extendedWidth < 82 ? 6 : Math.max(8, Math.min(18, Math.floor(width * 0.16)));
  // Labelled with the window it encodes: it sits after 1Y but tracks 1D.
  const bar: SectorColumn = { id: "bar", label: "1D MOVE", width: barWidth, align: "left" };
  const withBar = [...lead, ...shownExtended, ...returns, bar];
  const showBar = width - extendedWidth >= 67 && nameRoom(withBar) >= FULL_NAME_WIDTH;
  const columns = showBar ? withBar : [...lead, ...shownExtended, ...returns];
  // What the name gets once 1Y is gone, up to the longest name: under it 1Y leaves, and 1M stays.
  const nameFloor = Math.max(NAME_MIN_WIDTH, Math.min(FULL_NAME_WIDTH, nameRoom([...lead, ...shownExtended, returns[0]!])));
  return [
    { id: "name", label: "SECTOR", width: Math.max(nameFloor, Math.min(22, nameRoom(columns))), align: "left", flexGrow: 1, fitFloor: nameFloor },
    ...columns,
  ];
}

function getSortValue(columnId: SectorColumnId, row: SectorRow): string | number | null {
  switch (columnId) {
    case "name":
      return row.name;
    case "etf":
      return row.etf;
    case "price":
      return row.price;
    case "changePercent":
      return row.changePercent;
    case "preMarket":
    case "afterHours":
    case "overnight":
      return row.extendedSession === sectorColumnExtendedSession(columnId) ? row.extendedChangePercent ?? null : null;
    case "return1M":
      return row.return1M;
    case "return1Y":
      return row.return1Y;
    case "bar":
      return row.changePercent;
  }
}

export function sortRows(rows: SectorRow[], sortPreference: SectorSortPreference): SectorRow[] {
  return [...rows].sort((left, right) => compareSortValues(
    getSortValue(sortPreference.columnId, left),
    getSortValue(sortPreference.columnId, right),
    sortPreference.direction,
  ));
}

export function nextSortPreference(current: SectorSortPreference, columnId: string): SectorSortPreference {
  const typedColumnId = columnId as SectorColumnId;
  if (current.columnId !== typedColumnId) {
    return {
      columnId: typedColumnId,
      direction: typedColumnId === "changePercent"
        || typedColumnId === "preMarket"
        || typedColumnId === "afterHours"
        || typedColumnId === "overnight"
        || typedColumnId === "return1M"
        || typedColumnId === "return1Y"
        || typedColumnId === "bar"
        ? "desc"
        : "asc",
    };
  }
  if (current.direction === "desc") {
    return { columnId: typedColumnId, direction: "asc" };
  }
  return DEFAULT_SORT_PREFERENCE;
}

const finitePositive = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

const validSessionDate = (value: string | undefined): string | null =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value ? value : null;

/**
 * The session a quote's regular price belongs to. Outside the regular session
 * that is the completed session whose close the quote carries
 * (getRegularSessionDisplay), not the session a later print is dated to: in
 * the pre-market a fund with a pre-market print and one still on its prior
 * close belong to the same session, and overnight a fund whose print a source
 * dated to the next session belongs to the one its peers report. Otherwise it
 * is the session the quote's change is declared against. Every instrument in
 * these collections is a US-listed ETF, so an undeclared session is the New
 * York date of the quote.
 */
const SECTOR_NY_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});

export function sectorQuoteSessionDate(quote: Quote): string | null {
  if (quote.marketState === "PRE" && getCompletedRegularSessionDisplay(quote)) {
    return validSessionDate(quote.regularCloseSessionDate);
  }
  const completed = quote.marketState && quote.marketState !== "REGULAR" && getCompletedRegularSessionDisplay(quote)
    ? validSessionDate(regularSessionDisplayDate(quote) ?? undefined)
    : null;
  if (completed) return completed;
  const declared = quote.changeSessionDate;
  const declaredDate = validSessionDate(declared);
  if (declaredDate) return declaredDate;
  if (declared != null) return null;
  if (!Number.isFinite(quote.lastUpdated) || quote.lastUpdated <= 0) return null;
  return SECTOR_NY_DATE.format(new Date(quote.lastUpdated));
}

/**
 * A live quote extends a loaded row only inside the session its returns are
 * measured to. Every fund shares that session, so a pre-market quote that
 * does not carry the last close (its price is the next session's) or a quote
 * older than the snapshot leaves the row's price alone and the board keeps
 * ranking on one completed session. The 1M and 1Y returns keep their
 * baselines: the row's own return and price imply the start close.
 */
function isLiveSectorQuote(row: SectorRow, quote: Quote | null | undefined): quote is Quote {
  if (!isCurrentSectorQuote(row, quote) || !finitePositive(getRegularSessionDisplay(quote)?.price)) return false;
  return sectorQuoteSessionDate(quote) === row.returnAsOfDate;
}

/** A usable quote no older than the snapshot behind a loaded row. */
function isCurrentSectorQuote(row: SectorRow, quote: Quote | null | undefined): quote is Quote {
  if (!quote || quote.stale === true) return false;
  if (!finitePositive(row.price) || !row.returnAsOfDate) return false;
  return row.quoteUpdatedAt == null || quote.lastUpdated >= row.quoteUpdatedAt;
}

/** A pre-market print of the session after the row's, which moves only the extended column. */
function isNextPreMarketQuote(row: SectorRow, quote: Quote): boolean {
  if (quote.marketState !== "PRE" && quote.marketState !== "PREPRE") return false;
  const session = sectorQuoteSessionDate(quote);
  return !!session && !!row.returnAsOfDate && session > row.returnAsOfDate;
}

/**
 * Whether the feed keeps a loaded row as current as a snapshot reload would,
 * given a quote the feed is carrying. It does when the quote belongs to the
 * row's session (the overlay extends it) or an older one (the fund has not
 * printed since), and for a pre-market print of the next session, which the
 * board leaves on the completed one until the open. A regular print of a
 * newer session is what rolls the board forward, and only a reload can. A
 * fund with no snapshot price is left to the research reload or a manual
 * one: the feed cannot extend it, so it must not hold the whole board on a
 * one-minute reload.
 */
export function sectorRowFollowsQuote(row: SectorRow, quote: Quote): boolean {
  if (!finitePositive(row.price) || !row.returnAsOfDate) return true;
  const session = sectorQuoteSessionDate(quote);
  if (!session || session <= row.returnAsOfDate) return true;
  return quote.marketState === "PRE" || quote.marketState === "PREPRE";
}

/**
 * A row with the feed's quote on it. Price and 1D are the regular session,
 * as `ticker` reads them, so they hold at the close; a pre-market or
 * after-hours print moves only the extended column, measured from that close.
 */
export function overlayLiveSectorQuote(row: SectorRow, quote: Quote | null | undefined): SectorRow {
  if (!isCurrentSectorQuote(row, quote) || row.price == null) return row;
  if (!isLiveSectorQuote(row, quote)) {
    if (!isNextPreMarketQuote(row, quote)) return row;
    const extended = sectorExtendedFields(quote);
    return sameExtended(extended, row) ? row : { ...row, ...extended };
  }
  const headline = getRegularSessionDisplay(quote)!;
  const extended = sectorExtendedFields(quote);
  const changePercent = Number.isFinite(headline.changePercent) ? headline.changePercent! : row.changePercent;
  if (!row.quoteIssue && headline.price === row.price && changePercent === row.changePercent && sameExtended(extended, row)) return row;
  const scale = headline.price / row.price;
  // A held close leaves the returns exactly as they were.
  const rescale = (value: number | null) => (value == null || scale === 1 ? value : ((1 + value / 100) * scale - 1) * 100);
  return {
    ...row,
    price: headline.price,
    lastReportedPrice: headline.price,
    quoteIssue: null,
    changePercent,
    return1M: rescale(row.return1M),
    return1Y: rescale(row.return1Y),
    ...extended,
  };
}
