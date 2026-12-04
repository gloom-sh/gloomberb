import { describe, expect, test } from "bun:test";
import type { Portfolio, TickerRecord, Watchlist } from "../../../../types/ticker";
import { alertStarters } from "./starters";

function ticker(key: string, exchange: string, lists: { portfolios?: string[]; watchlists?: string[]; assetCategory?: string } = {}): TickerRecord {
  return {
    metadata: {
      ticker: key, exchange, currency: "USD", name: key, portfolios: lists.portfolios ?? [], watchlists: lists.watchlists ?? [],
      positions: [], custom: {}, tags: [], ...lists.assetCategory ? { assetCategory: lists.assetCategory } : {},
    },
  };
}

const portfolios: Portfolio[] = [
  { id: "main", name: "Main", currency: "USD" },
  { id: "brk", name: "Berkshire 13F", currency: "USD", importedFrom: { kind: "13f", cik: "1", name: "Berkshire", period: "2026-09-30", filed: "2026-11-14" } },
  { id: "ira", name: "IRA", currency: "USD" },
];
const watchlists: Watchlist[] = [{ id: "watch", name: "Watchlist" }];
const lists = { portfolios, watchlists };

describe("alertStarters", () => {
  test("offers holdings first, by list order then symbol, then watched names, then a 13F import, three at most", () => {
    const tickers = [
      ticker("TSLA", "NASDAQ", { watchlists: ["watch"] }),
      ticker("KO", "NYSE", { portfolios: ["brk"] }),
      ticker("MSFT", "NASDAQ", { portfolios: ["ira"] }),
      ticker("NVDA", "NASDAQ", { portfolios: ["main"] }),
      ticker("AAPL", "NASDAQ", { portfolios: ["main"] }),
      // On a list the config no longer has: followed by none.
      ticker("GONE", "NYSE", { portfolios: ["deleted"] }),
    ];
    expect(alertStarters("price", lists, tickers).map((starter) => starter.text)).toEqual(["AAPL", "NVDA", "MSFT"]);
    expect(alertStarters("price", lists, tickers, 10).map((starter) => starter.text)).toEqual(["AAPL", "NVDA", "MSFT", "TSLA", "KO"]);
    expect(alertStarters("price", lists, [])).toEqual([]);
  });

  test("fills each form with the row's exact listing, and earnings only on a US company's shares", () => {
    const tickers = [
      // As adding both saves them: BHP on ASX under the bare BHP, its NYSE receipt under the venue's code. And Sanofi in
      // Paris saved under the bare SAN, which is Santander's NYSE receipt.
      ticker("BHP", "ASX", { portfolios: ["main"] }),
      ticker("BHP:XNYS", "NYSE", { portfolios: ["main"] }),
      ticker("SAN", "EPA", { portfolios: ["main"] }),
      ticker("SPY", "ARCA", { watchlists: ["watch"], assetCategory: "ETF" }),
      ticker("AAPL", "NASDAQ", { watchlists: ["watch"] }),
    ];
    const price = alertStarters("price", lists, tickers, 10);
    expect(price.map(({ text, values }) => [text, values.symbol])).toEqual([
      ["BHP:ASX", "BHP:ASX"], ["BHP", "BHP:NYSE"], ["SAN:EPA", "SAN:EPA"], ["AAPL", "AAPL:NASDAQ"], ["SPY", "SPY:ARCA"],
    ]);
    expect(alertStarters("earnings", lists, tickers, 10).map((starter) => starter.values)).toEqual([
      { event: "earnings_date", "earnings_date:symbol": "BHP", "earnings_date:exchange": "NYSE", "earnings_date:when": "results" },
      { event: "earnings_date", "earnings_date:symbol": "AAPL", "earnings_date:exchange": "NASDAQ", "earnings_date:when": "results" },
    ]);
  });

  test("leaves out the watchlist the app seeds, and puts its names after the user's own on a list they changed", () => {
    const seeded = ["AAPL", "MSFT", "GOOGL", "AMZN", "NVDA", "TSLA", "META", "BRK.B", "JPM", "V"]
      .map((symbol) => ticker(symbol, "NASDAQ", { watchlists: ["watch"] }));
    expect(alertStarters("price", lists, seeded)).toEqual([]);
    const added = [...seeded, ticker("PLTR", "NASDAQ", { watchlists: ["watch"] })];
    expect(alertStarters("price", lists, added).map((starter) => starter.text)).toEqual(["PLTR", "AAPL", "AMZN"]);
  });
});
