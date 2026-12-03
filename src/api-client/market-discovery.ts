import type { CloudCorporateActionsPayload, CloudMoverSessionFields, CloudQuotePayload } from "./types";

export interface ScreenerQuote {
  symbol: string;
  name: string;
  price: number | null;
  change: number | null;
  changePercent: number | null;
  volume: number | null;
  avgVolume: number | null;
  volumeRatio: number | null; // volume / avgVolume
  marketCap: number | undefined;
  currency: string;
  fiftyTwoWeekHigh: number | undefined;
  fiftyTwoWeekLow: number | undefined;
  dayHigh: number | undefined;
  dayLow: number | undefined;
  exchange: string;
  lastUpdated?: number;
  /** Session-fixed, so the price column reads its decimals from it rather than from each tick. */
  previousClose?: number;
  /** The quote's sessions beside the live print the server ranked the row by, when the server sends them. */
  sessions?: CloudMoverSessionFields;
  /** The listing's float as the equity screener serves it; absent where the server serves none or predates it. */
  floatShares?: number;
  /** Set with a float the source states no measurement date for: `partial`. */
  floatSharesState?: "partial";
  /** Why the float is partial, as the server says it. */
  floatSharesReason?: string;
}


export type MarketHeatmapUniverseId = "us-equity" | "us-etf";
type MarketHeatmapSource = "gloom";
type MarketHeatmapSizeKind = "market-cap" | "net-assets";
export interface MarketHeatmapAsset {
  symbol: string;
  name: string;
  price: number;
  /** Null once this client holds a tile by its delayed figures only (`delayedQuote`); the server sends a number. */
  change: number | null;
  /** Null once this client holds a tile by its delayed figures only (`delayedQuote`); the server sends a number. */
  changePercent: number | null;
  /**
   * Whether the source actually carried a session change. `changePercent` keeps
   * a numeric 0 for the shared screener row shape, so tiles must read this
   * before showing a flat session that was really missing data.
   */
  hasChange: boolean;
  size: number | null;
  sizeKind: MarketHeatmapSizeKind;
  volume: number | null;
  currency: string;
  exchange: string;
  sector: string | null;
  industry: string | null;
  marketState: string | null;
  source: MarketHeatmapSource;
  /**
   * The move of the last completed regular session, which `price`, `change`
   * and `changePercent` then are. Null while the regular session trades, and
   * for a name without that session's close.
   */
  regularChangePercent?: number | null;
  /**
   * On a real-time board while the session trades, a name the server's live
   * read did not price: the server sends its tile with no move and no price
   * (`hasChange` false, `changePercent` 0, `price` 0), as older clients draw
   * a blank tile, and these are the delayed figures it last had, as of
   * `printedAt` (epoch milliseconds, null when unknown). A client reads them
   * whatever `hasChange` says, shows them only as delayed, on that tile, and
   * its own live quote of the name replaces them (holdDelayedHeatmapTiles).
   * Absent on every other tile.
   */
  delayedQuote?: MarketHeatmapDelayedQuote | null;
}

/** A tile's delayed figures beside a real-time board (see `MarketHeatmapAsset.delayedQuote`). */
export interface MarketHeatmapDelayedQuote {
  price: number | null;
  changePercent: number | null;
  volume: number | null;
  printedAt: number | null;
}

export interface MarketHeatmapResult {
  /**
   * The board is not current: a real-time board whose last good live read
   * is old (its refreshes failed), and is dated by that read; or one served
   * from the delayed snapshot for want of any live read.
   */
  stale?: boolean;
  universe: MarketHeatmapUniverseId;
  source: MarketHeatmapSource;
  /**
   * Whose prices the board carries: `realtime` for a Pro account, priced
   * from a live read the server takes every 15 seconds; `delayed`, fifteen
   * minutes behind, otherwise. An older server leaves it out (delayed).
   */
  access?: "realtime" | "delayed";
  fetchedAt: number;
  /** The US market session the snapshot describes; null when the server cannot tell. */
  session?: "REGULAR" | "PRE" | "POST" | "CLOSED" | null;
  /** The completed regular session every stored tile describes outside the regular session, as a New York date; null while it trades. */
  regularSessionDate?: string | null;
  /**
   * When that session closed, in epoch milliseconds: its real close from the
   * exchange calendar, so an early close reads 13:00 New York. Null while a
   * session trades and when the snapshot names no session; an older server
   * leaves it out.
   */
  regularSessionClosedAt?: number | null;
  /**
   * When the prices the board's moves are read at were printed, in epoch
   * milliseconds, never later than any of them: on a delayed board the
   * oldest delayed print while the session trades, on a real-time board its
   * live read's time (a tile it did not price dates its own figures, in
   * `delayedQuote`), and outside the session that session's close.
   * `fetchedAt` is when the server put the board together. Null when a print
   * is unknown; an older server leaves it out.
   */
  pricesAsOf?: number | null;
  assets: MarketHeatmapAsset[];
}


export interface MarketMoversPayload {
  quotes: ScreenerQuote[];
  source: "gloom";
  stale: boolean;
  asOf: string;
}

export interface DividendSummary {
  trailingAnnualDividendRate: number | null;
  trailingAnnualDividendYield: number | null;
  /** The indicated annual rate fundamentals serve: the latest regular distribution annualized. */
  forwardAnnualDividendRate: number | null;
  /** The ex-date of the distribution that rate annualizes, YYYY-MM-DD. */
  forwardRateAsOf?: string | null;
  payoutRatio: number | null;
  /** End of the trailing EPS period used to calculate the payout ratio, if known. */
  payoutPeriodEnd?: string | null;
  /** The trailing EPS fundamentals serve for the listing; only its sign is read, since a payout over a loss is not meaningful. Absent from older servers. */
  trailingEps?: number | null;
  exDividendDate: number | null;
  dividendDate: number | null;
  /**
   * The company's other listing (SHEL:NYSE) dividendDate is from, where this
   * listing's sources state none: one distribution, paid on one day on every
   * line. Absent for a listing's own date and from older servers.
   */
  dividendDateListing?: string;
  /** The same for exDividendDate: a distribution another listing has declared ahead. */
  exDividendDateListing?: string;
  currency: string | null;
}

export interface MarketDividendsPayload {
  stale?: boolean;
  actions: CloudCorporateActionsPayload | null;
  quote: CloudQuotePayload | null;
  summary: DividendSummary | null;
  historyError?: string;
  summaryError?: string;
  /** When Gloom Cloud last asked for the history and the summary, ISO. Absent from older servers. */
  triedAt?: string;
}
