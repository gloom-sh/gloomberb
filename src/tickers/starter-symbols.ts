import type { TickerMetadata } from "../types/ticker";

const DEFAULT_WATCHLIST_TICKERS: ReadonlyArray<Pick<TickerMetadata, "ticker" | "exchange" | "currency" | "name">> = [
  { ticker: "AAPL", exchange: "NASDAQ", currency: "USD", name: "Apple Inc." },
  { ticker: "MSFT", exchange: "NASDAQ", currency: "USD", name: "Microsoft Corporation" },
  { ticker: "GOOGL", exchange: "NASDAQ", currency: "USD", name: "Alphabet Inc." },
  { ticker: "AMZN", exchange: "NASDAQ", currency: "USD", name: "Amazon.com Inc." },
  { ticker: "NVDA", exchange: "NASDAQ", currency: "USD", name: "NVIDIA Corporation" },
  { ticker: "TSLA", exchange: "NASDAQ", currency: "USD", name: "Tesla Inc." },
  { ticker: "META", exchange: "NASDAQ", currency: "USD", name: "Meta Platforms Inc." },
  { ticker: "BRK.B", exchange: "NYSE", currency: "USD", name: "Berkshire Hathaway Inc." },
  { ticker: "JPM", exchange: "NYSE", currency: "USD", name: "JPMorgan Chase & Co." },
  { ticker: "V", exchange: "NYSE", currency: "USD", name: "Visa Inc." },
  { ticker: "BTC-USD", exchange: "CCC", currency: "USD", name: "Bitcoin USD" },
  { ticker: "ETH-USD", exchange: "CCC", currency: "USD", name: "Ethereum USD" },
];

/** What a new visitor's watchlist starts with. */
export function defaultWatchlistTickers(watchlistId: string): TickerMetadata[] {
  return DEFAULT_WATCHLIST_TICKERS.map((entry) => ({
    ...entry, portfolios: [], watchlists: [watchlistId], positions: [], broker_contracts: [], custom: {}, tags: [],
  }));
}

/**
 * Every ticker the app seeds: `DEFAULT_WATCHLIST_TICKERS` above and
 * `FIRST_RUN_WATCHLIST` in src/components/onboarding/first-run-workspace.ts.
 */
export const STARTER_SYMBOLS: ReadonlySet<string> = new Set([
  "AAPL", "MSFT", "GOOGL", "AMZN", "NVDA", "TSLA", "META", "BRK.B", "JPM", "V", "BTC-USD", "ETH-USD", "SPY", "QQQ",
]);

/**
 * The seeded lists hold 7 (the first run) or 12 (startup) starter tickers, so a list with fewer was
 * trimmed or built by hand: the server, the Monday brief and the company picker take it as the user's own.
 */
export const SEEDED_LIST_MIN_STARTERS = 7;

/** A separate personal list for the companies someone explicitly follows on Overview. */
export const FOLLOWING = { id: "following", name: "Following" } as const;

/** The list a profile starts with (`createDefaultConfig`), which the first run fills when it holds nothing. */
export const STOCK_WATCHLIST = { id: "watchlist", name: "Watchlist" } as const;
