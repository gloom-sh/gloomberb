import { apiClient } from "../../../api-client";
import type { HolderData, HolderRecord, ShareBasis } from "../../../types/financials";
import type { TickerHoldings } from "../thirteenf/signals";
import { logFailure } from "../../../utils/log-failure";
import { nonUsHolderCaveat } from "./report-header";

/**
 * A US listing's 13F holders from the SEC 13F holder index, the list `fn 13F`
 * pages through: every filer that reported the security for the latest
 * quarter, largest first. HDS shows them in the units of the
 * source's own short list (each position at the latest price), and keeps that short list for a
 * listing abroad and whenever the index cannot be read.
 */

/** The most holder rows `fn HDS` and `holders` print. */
export const HOLDER_ROWS_MAX = 200;

/** One filer's position in the security, summed over the ticker's CUSIPs. */
interface IndexedHolder {
  cik: string;
  name: string;
  shares: number;
  /** Shares at the prior quarter end: 0 for a new position, undefined when unknown. */
  previousShares?: number;
}

/** The index's holders loaded so far. */
export interface IndexedHolderList {
  rows: IndexedHolder[];
  /** The report period the positions are as of. */
  period: string;
  fallbackFromPeriod?: string;
  /** Every filer that holds the security at the period end. */
  holderCount: number;
  hasMore: boolean;
  nextOffset: number;
  /** A later page failed: the rows are the ones loaded before it, short of the limit asked. */
  partial?: boolean;
}

const usTicker = /^[A-Z0-9]{1,10}(\.[A-Z]{1,2})?$/;

/**
 * The ticker to ask the index for, or null when the listing is not a US
 * line: a venue abroad (typed `SAN:EPA` or given apart), another currency,
 * or a home line whose list the service priced from the filings.
 */
export function indexHolderTicker(
  symbol: string | null | undefined,
  exchange = "",
  data?: Pick<HolderData, "exchange" | "currency" | "valueBasis"> | null,
): string | null {
  const [bare = "", typed = ""] = (symbol ?? "").trim().toUpperCase().split(":");
  const ticker = bare.replace(/[/-]/g, ".");
  if (!usTicker.test(ticker)) return null;
  if (nonUsHolderCaveat(typed || exchange, null) != null) return null;
  if (data && (data.valueBasis === "period_end_price" || nonUsHolderCaveat(data.exchange, data.currency ?? "USD") != null)) return null;
  return ticker;
}

/**
 * One page of the index's holders. Rows that exited during the quarter, and
 * option or principal positions, are not holders of the shares; the pages
 * list the period's holders before its exits, so the list ends where the
 * holder count does.
 */
function indexedHolderPage(holdings: TickerHoldings): IndexedHolderList {
  const byCik = new Map<string, IndexedHolder & { previousKnown: boolean }>();
  for (const row of holdings.rows) {
    const type = row.type.trim().toUpperCase();
    if (row.action === "exit" || (type && type !== "SH")) continue;
    if (row.shares == null || !(row.shares > 0)) continue;
    const previous = typeof row.previousShares === "number" ? row.previousShares : null;
    const current = byCik.get(row.cik);
    if (!current) {
      byCik.set(row.cik, {
        cik: row.cik,
        name: row.fund,
        shares: row.shares,
        previousShares: previous ?? undefined,
        previousKnown: previous != null,
      });
      continue;
    }
    // Two CUSIPs under one ticker (a re-issued one) are one position.
    current.shares += row.shares;
    current.previousKnown &&= previous != null;
    current.previousShares = current.previousKnown ? (current.previousShares ?? 0) + previous! : undefined;
  }
  return {
    rows: [...byCik.values()].map(({ previousKnown: _known, ...row }) => row),
    period: holdings.period,
    ...(holdings.fallbackFromPeriod ? { fallbackFromPeriod: holdings.fallbackFromPeriod } : {}),
    holderCount: holdings.holderCount,
    hasMore: holdings.hasMore && holdings.nextOffset < holdings.holderCount,
    nextOffset: holdings.nextOffset,
  };
}

/**
 * Rows the pane asks a page for. The service reads a stored quarter's holders
 * by key and gives up to 200 a page; one that builds the page from the funds'
 * filings (an older one, or a quarter not stored yet) gives 25, and the next
 * page starts where it stopped.
 */
const INDEX_PAGE_ROWS = 100;
/** Rows the service gives a page at most, as one that builds it from the funds' filings does. */
const INDEX_PAGE_ROWS_MIN = 25;
/**
 * Pages one list reads at most: twice what the most rows take at the
 * smallest page, for pages whose options and exits leave fewer holders, and
 * never without end.
 */
const INDEX_PAGES_MAX = Math.ceil(HOLDER_ROWS_MAX / INDEX_PAGE_ROWS_MIN) * 2;

/** The client the pages come through; headless reports pass their own. */
export type IndexedHolderClient = Pick<typeof apiClient, "getCloudSec13F">;

/** One page of the holders from `offset`, `rows` asked (the service may give fewer). */
export async function loadIndexedHolderPage(
  ticker: string,
  offset: number,
  signal?: AbortSignal,
  client: IndexedHolderClient = apiClient,
  rows = INDEX_PAGE_ROWS,
): Promise<IndexedHolderList> {
  signal?.throwIfAborted();
  const holdings = await client.getCloudSec13F("ticker-holdings", { tickers: ticker, offset, limit: rows }, { signal }) as TickerHoldings;
  signal?.throwIfAborted();
  if (!Array.isArray(holdings?.rows) || typeof holdings.period !== "string") throw new Error(`13F holders of ${ticker} are unreadable`);
  const page = indexedHolderPage(holdings);
  // A page that does not move the offset on ends the list, or it would be asked for again and again.
  return page.nextOffset > offset ? page : { ...page, hasMore: false };
}

/** Later pages after the first; a page of another period starts the list over. */
function appendIndexedHolders(current: IndexedHolderList, page: IndexedHolderList): IndexedHolderList {
  if (current.period !== page.period) return page;
  const seen = new Set(current.rows.map((row) => row.cik));
  return { ...page, rows: [...current.rows, ...page.rows.filter((row) => !seen.has(row.cik))] };
}

/**
 * The largest `limit` holders, paging as far as that takes, never more than
 * `INDEX_PAGES_MAX` pages: one request for a stored quarter. A later page
 * that fails keeps the holders already loaded, marked partial; only a first
 * page that fails leaves the source's list.
 */
export async function loadIndexedHolders(
  ticker: string,
  limit: number,
  signal?: AbortSignal,
  client: IndexedHolderClient = apiClient,
): Promise<IndexedHolderList> {
  // Asked for in full: exits and options can leave a page with fewer holders than rows.
  const rows = Math.min(HOLDER_ROWS_MAX, Math.max(limit, 1));
  let list = await loadIndexedHolderPage(ticker, 0, signal, client, rows);
  for (let pages = 1; list.hasMore && list.rows.length < limit && pages < INDEX_PAGES_MAX; pages += 1) {
    const offset = list.nextOffset;
    let page: IndexedHolderList;
    try {
      page = await loadIndexedHolderPage(ticker, offset, signal, client, rows);
    } catch (error) {
      if (signal?.aborted) throw error;
      logFailure("holders.index", "Read a later page of the 13F holder index failed", null)(error);
      return { ...list, partial: true };
    }
    list = appendIndexedHolders(list, page);
  }
  return list;
}

/** What a list cut short by a failed page says, when it holds fewer rows than were asked for. */
export function indexedHoldersPartialNote(list: IndexedHolderList | null | undefined, limit: number): string | null {
  if (!list?.partial || list.rows.length >= limit) return null;
  return `13F holders past the largest ${list.rows.length} could not be read this time.`;
}

export interface IndexedHolderUnits {
  /** The price a position's shares are valued at. */
  price?: number;
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * The units of the source's list: its rows' price (shares times the latest
 * price), else the quote's.
 */
export function indexedHolderUnits(data: HolderData | null | undefined, quotePrice?: number | null): IndexedHolderUnits {
  const rows = (data?.holders ?? []).filter((row) => row.ownerType === "institution" && row.shares != null && row.shares > 0);
  const price = median(rows.flatMap((row) => (row.value != null && row.value > 0 ? [row.value / row.shares!] : [])))
    ?? (quotePrice != null && Number.isFinite(quotePrice) && quotePrice > 0 ? quotePrice : undefined);
  return { ...(price != null ? { price } : {}) };
}

/** The source's rows of the period by their shares, where only one row has that many. */
function sourceRowsByShares(source: readonly HolderRecord[], period: string): Map<number, HolderRecord> {
  const counts = new Map<number, number>();
  for (const row of source) if (row.reportDate === period && row.shares != null) counts.set(row.shares, (counts.get(row.shares) ?? 0) + 1);
  return new Map(source.flatMap((row) => row.reportDate === period && row.shares != null && counts.get(row.shares) === 1 ? [[row.shares, row]] : []));
}

/** A CIK as its digits without leading zeros (filings pad it to ten); null when it is none. */
function filerCik(cik: string | undefined): string | null {
  const digits = cik?.trim().replace(/^0+/, "");
  return digits && /^\d+$/.test(digits) ? digits : null;
}

/** The source's rows of the period that name their filer's CIK, by it, where only one row names it. */
function sourceRowsByFiler(source: readonly HolderRecord[], period: string): Map<string, HolderRecord> {
  const rows = new Map<string, HolderRecord | null>();
  for (const row of source) {
    const cik = row.reportDate === period ? filerCik(row.cik) : null;
    if (cik) rows.set(cik, rows.has(cik) ? null : row);
  }
  return new Map([...rows].flatMap(([cik, row]) => (row ? [[cik, row] as const] : [])));
}

/**
 * The index's filers as holder rows. A filer whose position is exactly one of
 * the source's rows keeps that row's value, so the largest holders read as
 * they did; the others are valued at the same price. A share count is no
 * filer: two filers can report the same one, and a name is no CIK. A row
 * takes the source's dated stake basis only when the source names the same
 * filer by CIK with the same position in the same security (`security`, the
 * unit of the listing both lists are of); otherwise its stake is left blank.
 */
function indexedHolderRecords(
  rows: readonly IndexedHolder[],
  period: string,
  units: IndexedHolderUnits,
  source: readonly HolderRecord[] = [],
  security: ShareBasis | null = null,
): HolderRecord[] {
  const known = sourceRowsByShares(source, period);
  const filers = security ? sourceRowsByFiler(source, period) : new Map<string, HolderRecord>();
  return rows.map((row) => {
    const change = row.previousShares == null ? undefined : row.shares - row.previousShares;
    const same = known.get(row.shares);
    const value = same?.value ?? (units.price != null ? Math.round(row.shares * units.price) : undefined);
    // The same filer's same position, in the listing's unit unless the row says another.
    const filed = filers.get(filerCik(row.cik) ?? "");
    const filer = filed && filed.shares === row.shares && (filed.shareBasis ?? security) === security ? filed : undefined;
    const basis = filer?.percentHeldBasis?.shareBasis === security ? filer.percentHeldBasis : undefined;
    return {
      ownerType: "institution",
      // The source's spelling of the same holder, not the filer's capitals.
      name: same?.name ?? row.name,
      cik: row.cik,
      reportDate: period,
      shares: row.shares,
      ...(value != null ? { value } : {}),
      ...(basis ? { shareBasis: basis.shareBasis, percentHeldBasis: basis } : {}),
      ...(change != null ? { changeShares: change } : {}),
      // A fraction of the prior position, as every holder record carries it; a new one has none.
      ...(change != null && row.previousShares! > 0
        ? { changePercent: Math.round((change / row.previousShares!) * 1e6) / 1e6 }
        : {}),
    };
  });
}

/**
 * The unit of the security both lists hold, when the source's list is of the
 * listing the index was read for (not its company's other line) and states
 * it: the index's rows are positions in that listing's own shares.
 */
function indexedSecurity(data: HolderData | null | undefined, symbol: string): ShareBasis | null {
  return data && !data.companyFrom && indexHolderTicker(data.symbol) === symbol ? data.shareBasis ?? null : null;
}

/**
 * The holder list with the index's filers in place of the source's few: the
 * listing's facts and units as the source gave them, the index's period and
 * count.
 */
export function withIndexedHolders(
  data: HolderData | null | undefined,
  symbol: string,
  list: IndexedHolderList,
  units: IndexedHolderUnits,
): HolderData {
  return {
    ...(data ?? { symbol, currency: "USD" }),
    asOf: list.period,
    holders: indexedHolderRecords(list.rows, list.period, units, data?.holders, indexedSecurity(data, symbol)),
    summary: { ...data?.summary, institutionsCount: list.holderCount },
    ...(units.price != null ? { valueBasis: "latest_price" as const } : {}),
  };
}
