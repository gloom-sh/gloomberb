import type { TickerRecord } from "../../../../types/ticker";

/**
 * The names a first look reads for everybody: the main markets and the
 * largest listed companies. A profile with no names of its own sees what is
 * unusual in these, and its own names take their place as it gets them
 * (signals.ts). The list is the same for every person, so asking about it
 * says nothing about anyone.
 *
 * Each is named as the app names a listing, so its price and its signals
 * are found the way a watchlist's are.
 */
const MARKETS: ReadonlyArray<readonly [symbol: string, exchange: string, name: string, category: string]> = [
  ["ES=F", "CME", "S&P 500 futures", "FUTURE"],
  ["NQ=F", "CME", "Nasdaq 100 futures", "FUTURE"],
  ["ZN=F", "CBT", "10-year Treasury futures", "FUTURE"],
  ["GC=F", "CMX", "Gold", "FUTURE"],
  ["CL=F", "NYM", "Crude oil", "FUTURE"],
  ["NG=F", "NYM", "Natural gas", "FUTURE"],
  ["BTC-USD", "CCC", "Bitcoin", "CRYPTOCURRENCY"],
  ["ETH-USD", "CCC", "Ether", "CRYPTOCURRENCY"],
];

const COMPANIES: ReadonlyArray<readonly [symbol: string, exchange: string, name: string, currency: string]> = [
  ["NVDA", "NASDAQ", "NVIDIA", "USD"],
  ["AAPL", "NASDAQ", "Apple", "USD"],
  ["MSFT", "NASDAQ", "Microsoft", "USD"],
  ["GOOGL", "NASDAQ", "Alphabet", "USD"],
  ["AMZN", "NASDAQ", "Amazon", "USD"],
  ["META", "NASDAQ", "Meta Platforms", "USD"],
  ["AVGO", "NASDAQ", "Broadcom", "USD"],
  ["TSLA", "NASDAQ", "Tesla", "USD"],
  ["2330", "TWSE", "TSMC", "TWD"],
  ["LLY", "NYSE", "Eli Lilly", "USD"],
  ["JPM", "NYSE", "JPMorgan Chase", "USD"],
  ["0700", "HKEX", "Tencent", "HKD"],
  ["V", "NYSE", "Visa", "USD"],
  ["XOM", "NYSE", "Exxon Mobil", "USD"],
  ["ORCL", "NYSE", "Oracle", "USD"],
  ["005930", "KRX", "Samsung Electronics", "KRW"],
  ["NFLX", "NASDAQ", "Netflix", "USD"],
  ["COST", "NASDAQ", "Costco", "USD"],
  ["ASML", "AMS", "ASML", "EUR"],
  ["AMD", "NASDAQ", "AMD", "USD"],
  ["PLTR", "NASDAQ", "Palantir", "USD"],
  ["7203", "JPX", "Toyota", "JPY"],
  ["MC", "EPA", "LVMH", "EUR"],
  ["NOVO-B", "CPH", "Novo Nordisk", "DKK"],
  ["9988", "HKEX", "Alibaba", "HKD"],
];

function record(symbol: string, exchange: string, name: string, currency: string, assetCategory: string): TickerRecord {
  return { metadata: { ticker: symbol, exchange, currency, name, assetCategory, portfolios: [], watchlists: [], positions: [], custom: {}, tags: [] } };
}

export const ASK_MARKET_NAMES: readonly TickerRecord[] = [
  ...MARKETS.map(([symbol, exchange, name, category]) => record(symbol, exchange, name, "USD", category)),
  ...COMPANIES.map(([symbol, exchange, name, currency]) => record(symbol, exchange, name, currency, "STK")),
];

/** The market a question about "the market" is about, as the list names it. */
export const ASK_MARKET_INDEX = ASK_MARKET_NAMES[0]!;
