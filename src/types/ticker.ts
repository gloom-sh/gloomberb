import type { BrokerContractRef, PriceBasis } from "./instrument";

export interface PositionCostFx {
  rate: number;
  currency: string;
  source?: "manual" | "close" | "blended";
  /** Actual UTC observation day for a close, which can precede the acquisition day. */
  date?: string;
}

export interface TickerPosition {
  portfolio: string;
  shares: number;
  /** Absent when the source did not provide a finite cost; explicit zero is retained. */
  avgCost?: number;
  priceBasis?: PriceBasis;
  currency?: string;
  dateAcquired?: string;
  /**
   * What one unit of the lot's `currency` cost in `costFxCurrency` when it was bought: entered with the
   * position, or the FX close of its purchase date.
   */
  costFxRate?: number;
  /** The currency `costFxRate` converts the cost into: the portfolio's when it was entered. */
  costFxCurrency?: string;
  /** An older saved rate can have no known source. */
  costFxSource?: PositionCostFx["source"];
  costFxDate?: string;
  broker: string; // "manual" | future broker plugin IDs
  side?: "long" | "short";
  marketValue?: number;
  unrealizedPnl?: number;
  /** Contract multiplier (e.g. 100 for options) */
  multiplier?: number;
  /** Last known mark price from broker snapshot */
  markPrice?: number;
  brokerInstanceId?: string;
  brokerAccountId?: string;
  brokerContractId?: number;
  /** Source-declared fallback contract identity when no canonical conId was supplied. */
  brokerContractIdentity?: string;
}

export interface TickerMetadata {
  ticker: string;
  exchange: string;
  currency: string;
  name: string;
  sector?: string;
  industry?: string;
  assetCategory?: string; // STK, ETF, OPT, FUT, BOND, etc.
  isin?: string;
  cusip?: string;
  portfolios: string[];
  watchlists: string[];
  positions: TickerPosition[];
  broker_contracts?: BrokerContractRef[];
  custom: Record<string, unknown>;
  tags: string[];
  /**
   * Lots this listing's row took from rows saved under a vendor's suffixed key (GARAN.IS:BIST into
   * GARAN:BIST), by that key, each as the fields sync keeps: a copy an older build or sync brings back is not counted twice.
   */
  mergedLots?: Record<string, string[]>;
}

export interface TickerRecord {
  metadata: TickerMetadata;
}

export interface Portfolio {
  id: string;
  name: string;
  description?: string;
  currency: string;
  /**
   * Set on a manual portfolio created in a currency (`portfolio create --currency`): it totals in
   * `currency` whatever the base currency, and its first holding does not change it.
   */
  fixedCurrency?: boolean;
  brokerId?: string;
  brokerInstanceId?: string;
  brokerAccountId?: string;
  /** Local owner tag for a portfolio synced from a signed-in Cloud broker; omitted on local and legacy portfolios. */
  cloudAccountId?: string;
  lastSyncedAt?: number;
  /** Set on paper portfolios shared with a team; the server holds the items. */
  teamId?: string;
  /** Cash held beside the positions, entered by hand: the first balance, in one currency. */
  cash?: PortfolioCash;
  /**
   * The cash entered by hand in other currencies than `cash`'s, one balance per currency, never `cash`'s
   * own: read them with `portfolioCashBalances` (portfolio/cash-balances.ts), which counts each once.
   */
  otherCash?: PortfolioCash[];
  /**
   * Target weights in percent of the total value, cash included, or of the gross exposure in a book that
   * holds a short (allocation.ts WeightBasis), keyed by ticker symbol; `CASH` is the cash line.
   */
  targetWeights?: Record<string, number>;
  /** Where the positions were imported from, such as a manager's 13F; they are not the user's own holdings. */
  importedFrom?: PortfolioImportSource;
}

/** A manager's 13F filing a portfolio was imported from (`portfolio import --13f`). */
export interface PortfolioImportSource {
  kind: "13f";
  /** The manager's SEC CIK and name as filed. */
  cik: string;
  name: string;
  /** The quarter end the filing reports, YYYY-MM-DD. */
  period: string;
  /** The day it was filed, YYYY-MM-DD: `PORT --since filed` measures from that day's close. */
  filed: string;
  /** The 13F's own weights of the imported holdings, by ticker: each line's reported value over the imported lines' total. */
  weights?: Record<string, number>;
}

export interface PortfolioCash {
  amount: number;
  currency: string;
}

/** A named section of a watchlist's tickers (`Watchlist.groups`). */
export interface WatchlistGroup {
  name: string;
  /** The tickers' keys (`TickerMetadata.ticker`); a ticker is in one group of a list at most. */
  symbols: string[];
}

/** One listing a watchlist's formula reads, as it resolved when the row was added, so the row never moves to another venue. */
export interface WatchlistFormulaLeg {
  symbol: string;
  /** Empty for a listing with no venue. */
  exchange: string;
}

/** A ratio, spread or formula of listings a watchlist holds as its own row (`Watchlist.formulas`): RSP/SPY. */
export interface WatchlistFormula {
  /** As the chart composer reads it: `RSP/SPY`, `CL=F - BZ=F`, `(42*HO=F - BZ=F)/EURUSD=X`. */
  expression: string;
  /** Its listings, in the order the chart's series come. */
  legs: WatchlistFormulaLeg[];
}

export interface Watchlist {
  id: string;
  /** False when a user recreates the starter list under its original name and id. */
  nameIsDefault?: boolean;
  name: string;
  description?: string;
  /** Set on watchlists shared with a team; the server holds the items. */
  teamId?: string;
  /** Sections the user put the list's tickers in, in the order they show; a ticker in none shows under Ungrouped. */
  groups?: WatchlistGroup[];
  /** The rows' keys in the order the user put them in; a row it does not name shows after them, and a list without one is alphabetical. */
  order?: string[];
  /** Rows computed from listings, by the key that names each in `groups` too; never a ticker record, which quotes and brokers would read as a listing. */
  formulas?: Record<string, WatchlistFormula>;
}
