import { hydrateTickerMetadata } from "../tickers/metadata";
import { sanitizePosition } from "../sync/sanitize";
import { describe, expect, test } from "bun:test";
import { createDefaultConfig, type ColumnConfig } from "../types/config";
import type { TickerPosition, TickerRecord } from "../types/ticker";
import {
  adoptFirstPositionCurrency,
  clearPortfolioCash,
  createManualPortfolio,
  deleteManualPortfolio,
  deleteWatchlist,
  hasOpenPortfolioPositions,
  LotCostFxMergeError,
  positionQuantityLabel,
  removeTickerFromPortfolio,
  resolveManualPositionCurrency,
  setManualPortfolioPosition,
  setPortfolioCash,
  type SetManualPortfolioPositionInput,
  hundredthsCostSlip,
} from "./mutations";
import {
  defaultOptionContractMultiplier,
  getPortfolioPositionMetrics,
  hasUnknownOptionMultiplier,
  isOptionTicker,
  positionContractMultiplier,
  resolvePortfolioMarketValue,
  resolvePortfolioPositionPnl,
} from "./position-metrics";
import { getColumnValue, getSortValue, periodPnlFigure, type ColumnContext } from "./column-values";
import { colors } from "../theme/colors";
import { getLanguage, setLanguage } from "../i18n";
import { portfolioCashBalances } from "./cash-balances";
import { createTestTicker } from "../test-support/ticker";
import { MISSING_VALUE } from "../utils/format";
import { resolvePortfolioTotalsCurrency } from "./totals-currency";
import { createTestFinancials, createTestQuote } from "../test-support/data-provider";
import { formulaCell, formulaSortValue } from "./formula-rows/cells";
import { formulaRowRecord } from "./formula-rows/row";
import { formulaRowValue, legsNeedingCloses, type FormulaLegData } from "./formula-rows/value";
import type { Quote } from "../types/financials";
import { addWatchlistFormulas, removeWatchlistFormulas } from "./watchlist-formulas";
import { moveWatchlistSymbols, setWatchlistGroup, withoutStaleWatchlistSymbols } from "./watchlist-groups";
import { normalizeWatchlistOrder, placeWatchlistRows, setWatchlistOrder } from "./watchlist-order";

test("a watchlist's order keeps keys as they are, moves one row at a time and follows renames and tickers that left", () => {
  expect(normalizeWatchlistOrder([" NVDA ", 4, "", "RSP/SPY", null, "NVDA", "AAPL"])).toEqual(["NVDA", "RSP/SPY", "AAPL"]);
  expect([normalizeWatchlistOrder([]), normalizeWatchlistOrder("AAPL"), normalizeWatchlistOrder([" "])]).toEqual([undefined, undefined, undefined]);

  const base = createDefaultConfig("/tmp/gloomberb-order");
  const listId = base.watchlists[0]!.id;
  const rows = ["TSLA", "AAPL", "MSFT", "GARAN.IS"].map((symbol) => createTestTicker(symbol, symbol, { watchlists: [listId] }));
  const orderOf = (config: typeof base) => config.watchlists[0]!.order;
  // The first move writes every row's place down; one that changes nothing leaves the list alphabetical.
  expect(placeWatchlistRows(base, listId, rows, ["AAPL"], { anchor: "GARAN.IS", side: "before" })).toBe(base);
  const first = placeWatchlistRows(base, listId, rows, ["TSLA"], { anchor: "GARAN.IS", side: "before" });
  expect(orderOf(first)).toEqual(["AAPL", "TSLA", "GARAN.IS", "MSFT"]);
  // A key with no loaded row (a pair, a ticker a pull has not written yet) keeps its place among the others.
  const pair = setWatchlistOrder(first, listId, ["AAPL", "RSP/SPY", "TSLA", "GARAN.IS", "MSFT"]);
  expect(orderOf(placeWatchlistRows(pair, listId, rows, ["MSFT", "TSLA"], "first"))).toEqual(["MSFT", "TSLA", "AAPL", "RSP/SPY", "GARAN.IS"]);

  expect(orderOf(moveWatchlistSymbols(pair, new Map([["GARAN.IS", "GARAN:BIST"]])))).toEqual(["AAPL", "RSP/SPY", "TSLA", "GARAN:BIST", "MSFT"]);
  const left = rows.map((row) => (row.metadata.ticker === "TSLA" ? createTestTicker("TSLA") : row));
  expect(orderOf(withoutStaleWatchlistSymbols(pair, left))).toEqual(["AAPL", "RSP/SPY", "GARAN.IS", "MSFT"]);
  // Rows moved to another group come after the ones there, in the order they had; a list without an order gets none.
  expect(orderOf(setWatchlistGroup(pair, listId, ["TSLA", "AAPL"], "Big").config)).toEqual(["RSP/SPY", "GARAN.IS", "MSFT", "AAPL", "TSLA"]);
  expect(orderOf(setWatchlistGroup(base, listId, ["TSLA"], "Big").config)).toBeUndefined();
  expect(setWatchlistOrder(pair, listId, null).watchlists).toEqual(base.watchlists);

  // A ratio is a row like the others: it takes a place among the tickers, one added later goes to the end, and one removed gives its place up.
  const ratio = (over: string) => ({ [`${over}:ARCA/SPY:ARCA`]: { expression: `${over}/SPY`, legs: [{ symbol: over, exchange: "ARCA" }, { symbol: "SPY", exchange: "ARCA" }] } });
  const held = addWatchlistFormulas(base, listId, ratio("RSP"), rows);
  expect(orderOf(held)).toBeUndefined();
  const placed = placeWatchlistRows(held, listId, rows, ["RSP:ARCA/SPY:ARCA"], { anchor: "GARAN.IS", side: "before" });
  expect(orderOf(placed)).toEqual(["AAPL", "RSP:ARCA/SPY:ARCA", "GARAN.IS", "MSFT", "TSLA"]);
  const joined = addWatchlistFormulas(placed, listId, ratio("HYG"), rows);
  expect(orderOf(joined)).toEqual([...orderOf(placed)!, "HYG:ARCA/SPY:ARCA"]);
  expect(orderOf(removeWatchlistFormulas(joined, listId, ["RSP:ARCA/SPY:ARCA"]))).toEqual(["AAPL", "GARAN.IS", "MSFT", "TSLA", "HYG:ARCA/SPY:ARCA"]);
});

const makeTicker = (overrides: Partial<TickerRecord["metadata"]> = {}) => createTestTicker("AAPL", "Apple Inc.", overrides);

describe("portfolio-list mutations", () => {
  test("rejects duplicate manual portfolio names", () => {
    const config = createDefaultConfig("/tmp/gloomberb-mutations");
    expect(() => createManualPortfolio(config, "Main Portfolio", config.baseCurrency)).toThrow('Portfolio "Main Portfolio" already exists.');
  });

  test("deletes a manual portfolio and cleans memberships plus positions", () => {
    const config = createDefaultConfig("/tmp/gloomberb-mutations");
    config.portfolios.push({ id: "research", name: "Research", currency: "USD" });

    const firstTicker = makeTicker({
      ticker: "AAPL",
      portfolios: ["research"],
      positions: [{
        portfolio: "research",
        shares: 10,
        avgCost: 180,
        currency: "USD",
        broker: "manual",
      }],
    });
    const secondTicker = makeTicker({
      ticker: "MSFT",
      portfolios: ["research", "main"],
      positions: [{
        portfolio: "research",
        shares: 5,
        avgCost: 300,
        currency: "USD",
        broker: "manual",
      }, {
        portfolio: "main",
        shares: 3,
        avgCost: 200,
        currency: "USD",
        broker: "manual",
      }],
    });

    const result = deleteManualPortfolio(config, [firstTicker, secondTicker], "research");

    expect(result.config.portfolios.map((portfolio) => portfolio.id)).toEqual(["main"]);
    expect(result.cleanedTickerCount).toBe(2);
    expect(result.removedPositionCount).toBe(2);
    expect(result.tickers).toEqual([
      makeTicker({
        ticker: "AAPL",
        portfolios: [],
      }),
      makeTicker({
        ticker: "MSFT",
        portfolios: ["main"],
        positions: [{
          portfolio: "main",
          shares: 3,
          avgCost: 200,
          currency: "USD",
          broker: "manual",
        }],
      }),
    ]);
  });

  test("deleting a watchlist takes its id off every ticker, and leaves other lists, portfolios and team lists alone", () => {
    const config = createDefaultConfig("/tmp/gloomberb-mutations");
    config.watchlists = [{ id: "watchlist", name: "Watchlist" }, { id: "tech", name: "Tech" }];
    const position = { portfolio: "main", shares: 3, avgCost: 200, currency: "USD", broker: "manual" };
    const held = makeTicker({ ticker: "AAPL", portfolios: ["main"], watchlists: ["tech", "watchlist"], positions: [position] });
    const shared = makeTicker({ ticker: "MSFT", watchlists: ["tech", "team:t1:w1"] });
    const untouched = makeTicker({ ticker: "NVDA", watchlists: ["watchlist"] });

    const result = deleteWatchlist(config, [held, shared, untouched], "tech");

    expect(result.config.watchlists.map((watchlist) => watchlist.id)).toEqual(["watchlist"]);
    expect(result.tickers).toEqual([
      makeTicker({ ticker: "AAPL", portfolios: ["main"], watchlists: ["watchlist"], positions: [position] }),
      makeTicker({ ticker: "MSFT", watchlists: ["team:t1:w1"] }),
    ]);
  });

  test("removing a ticker from a portfolio also removes its positions", () => {
    const ticker = makeTicker({
      portfolios: ["main", "research"],
      positions: [{
        portfolio: "research",
        shares: 4,
        avgCost: 100,
        currency: "USD",
        broker: "manual",
      }, {
        portfolio: "main",
        shares: 1,
        avgCost: 90,
        currency: "USD",
        broker: "manual",
      }],
    });

    const result = removeTickerFromPortfolio(ticker, "research");

    expect(result.changed).toBe(true);
    expect(result.removedPositionCount).toBe(1);
    expect(result.ticker.metadata.portfolios).toEqual(["main"]);
    expect(result.ticker.metadata.positions).toEqual([{
      portfolio: "main",
      shares: 1,
      avgCost: 90,
      currency: "USD",
      broker: "manual",
    }]);
  });

  test("setting a manual position replaces the aggregate entry for that portfolio", () => {
    const ticker = makeTicker({
      portfolios: ["main"],
      positions: [{
        portfolio: "main",
        shares: 1,
        avgCost: 100,
        currency: "USD",
        broker: "manual",
      }, {
        portfolio: "other",
        shares: 2,
        avgCost: 50,
        currency: "USD",
        broker: "manual",
      }],
    });

    const result = setManualPortfolioPosition(ticker, "main", {
      shares: 10,
      avgCost: 150,
      currency: "USD",
    });

    expect(result.addedMembership).toBe(false);
    expect(result.replacedPositionCount).toBe(1);
    expect(result.ticker.metadata.portfolios).toEqual(["main"]);
    expect(result.ticker.metadata.positions).toEqual([{
      portfolio: "other",
      shares: 2,
      avgCost: 50,
      currency: "USD",
      broker: "manual",
    }, {
      portfolio: "main",
      shares: 10,
      avgCost: 150,
      currency: "USD",
      broker: "manual",
    }]);
  });

  test("a manual position is signed: a short is a negative count, zero is refused, and a future keeps its contract size", () => {
    const ticker = makeTicker({ portfolios: ["main"], positions: [] });
    const short = setManualPortfolioPosition(ticker, "main", { shares: -1000, avgCost: 4216.30, currency: "USD", multiplier: 100 }).ticker;
    expect(short.metadata.positions).toEqual([{ portfolio: "main", shares: -1000, avgCost: 4216.30, currency: "USD", broker: "manual", multiplier: 100 }]);
    expect(() => setManualPortfolioPosition(ticker, "main", { shares: 0, avgCost: 1, currency: "USD" })).toThrow("Shares cannot be 0. Enter a negative number for a short.");
    expect(() => setManualPortfolioPosition(ticker, "main", { shares: Number.NaN, avgCost: 1, currency: "USD" })).toThrow("Shares must be a number.");
    // A new count without terms to read keeps the contract size the lot had.
    expect(setManualPortfolioPosition(short, "main", { shares: -500, avgCost: 4200, currency: "USD" }).ticker.metadata.positions[0]).toMatchObject({ shares: -500, multiplier: 100 });
    // A future counts contracts, and its refusal says so.
    const gold = { ...ticker, metadata: { ...ticker.metadata, ticker: "GC=F", assetCategory: "FUTURE" } };
    expect(() => setManualPortfolioPosition(gold, "main", { shares: 0, avgCost: 1, currency: "USD" })).toThrow("Contracts cannot be 0. Enter a negative number for a short.");
  });

  test("split reconciliation preserves a single acquisition date without retaining stale valuation", () => {
    const position = { portfolio: "main", shares: 10, avgCost: 500, currency: "USD", broker: "manual", dateAcquired: "2024-01-02", marketValue: 10000, markPrice: 1000 };
    const ticker = makeTicker({ portfolios: ["main"], positions: [position] });
    const input = { shares: 100, avgCost: 50, currency: "USD" };
    const reconciled = setManualPortfolioPosition(ticker, "main", input).ticker.metadata.positions[0]!;
    expect(reconciled.dateAcquired).toBe("2024-01-02");
    expect(reconciled.shares * reconciled.avgCost!).toBe(position.shares * position.avgCost);
    expect(reconciled.marketValue).toBeUndefined();
    expect(reconciled.markPrice).toBeUndefined();
  });

  test("several lots set as one keep their earliest purchase date and their FX rates weighted by cost, or refuse rates one position cannot keep", () => {
    const lot = (shares: number, avgCost: number, extra: Partial<TickerPosition> = {}): TickerPosition =>
      ({ portfolio: "main", shares, avgCost, currency: "USD", broker: "manual", ...extra });
    const set = (lots: TickerPosition[], input: Partial<SetManualPortfolioPositionInput> = {}) =>
      setManualPortfolioPosition(makeTicker({ portfolios: ["main"], positions: lots }), "main", { shares: 30, avgCost: 400, currency: "USD", ...input })
        .ticker.metadata.positions[0]!;
    // 10 × 410 at 31 TRY and 20 × 395 at 34 TRY: (4,100 × 31 + 7,900 × 34) / 12,000 TRY per USD, so the cost converts as the lots' did.
    const merged = set([
      lot(10, 410, { dateAcquired: "2024-03-01", costFxRate: 31, costFxCurrency: "TRY" }),
      lot(20, 395, { dateAcquired: "2023-11-15", costFxRate: 34, costFxCurrency: "TRY" }),
    ]);
    expect(merged).toMatchObject({ dateAcquired: "2023-11-15", costFxCurrency: "TRY", costFxSource: "blended" });
    expect(merged.costFxRate! * 12_000).toBeCloseTo(4_100 * 31 + 7_900 * 34, 6);
    // A lot without a date leaves the earliest known one; lots with no rate stay without one.
    expect(set([lot(10, 410), lot(20, 395, { dateAcquired: "2024-03-01" })])).toMatchObject({ dateAcquired: "2024-03-01" });
    expect(set([lot(10, 410), lot(20, 395)]).costFxRate).toBeUndefined();

    // One lot at the rate it was bought at and one at today's have no one rate: refused, not guessed or dropped.
    const mixed = [lot(10, 410, { costFxRate: 31, costFxCurrency: "TRY" }), lot(20, 395)];
    expect(() => set(mixed)).toThrow(LotCostFxMergeError);
    expect(() => set(mixed)).toThrow("Of the 2 lots, 1 converts its cost at the FX rate it was bought at and 1 at today's, so one position cannot keep their rates.");
    expect(() => set([lot(10, 410, { costFxRate: 31, costFxCurrency: "TRY" }), lot(5, 1, { costFxRate: 0.9, costFxCurrency: "EUR" })]))
      .toThrow("converted into different currencies");
    // The position's own rate, a cleared one, or a cost in another currency set it.
    expect(set(mixed, { costFx: { rate: 32, currency: "TRY" } }).costFxRate).toBe(32);
    expect(set(mixed, { costFx: null }).costFxRate).toBeUndefined();
    expect(set(mixed, { currency: "TRY", avgCost: 13_000 }).costFxRate).toBeUndefined();
  });

  test("legacy lots share the listing unit with explicitly denominated lots", () => {
    const legacy = { portfolio: "main", broker: "manual", shares: 3, avgCost: 100, costFxRate: 0.8, costFxCurrency: "EUR" };
    const ticker = makeTicker({ portfolios: ["main"], currency: "USD", positions: [
      legacy, { ...legacy, shares: 2, currency: "USD", costFxRate: 0.9 },
    ] });
    const input = { shares: 9, avgCost: 100, currency: "USD" };
    expect(setManualPortfolioPosition(ticker, "main", input).ticker.metadata.positions[0])
      .toMatchObject({ costFxRate: 0.84, costFxCurrency: "EUR", costFxSource: "blended" });
    expect(setManualPortfolioPosition(ticker, "main", { ...input, currency: "GBP" }).ticker.metadata.positions[0]!.costFxRate)
      .toBeUndefined();
  });

  test("the rate a cost was bought at stays with the lot while its currency does, and goes when the currency changes", () => {
    const position = { portfolio: "main", shares: 10, avgCost: 410, currency: "USD", broker: "manual", dateAcquired: "2024-03-01", costFxRate: 31.37, costFxCurrency: "TRY" };
    const ticker = makeTicker({ portfolios: ["main"], positions: [position] });
    const kept = setManualPortfolioPosition(ticker, "main", { shares: 12, avgCost: 400, currency: "usd" }).ticker.metadata.positions[0]!;
    expect(kept).toMatchObject({ dateAcquired: "2024-03-01", costFxRate: 31.37, costFxCurrency: "TRY" });
    // Entered in the portfolio's currency, the cost needs no rate.
    const lira = setManualPortfolioPosition(ticker, "main", { shares: 10, avgCost: 20310, currency: "TRY" }).ticker.metadata.positions[0]!;
    expect(lira.costFxRate).toBeUndefined();
    expect(setManualPortfolioPosition(ticker, "main", { shares: 10, avgCost: 410, currency: "USD", costFx: null }).ticker.metadata.positions[0]!.costFxRate).toBeUndefined();
    expect(setManualPortfolioPosition(ticker, "main", { shares: 10, avgCost: 410, currency: "USD", costFx: { rate: 32.15, currency: "try" } }).ticker.metadata.positions[0])
      .toMatchObject({ costFxRate: 32.15, costFxCurrency: "TRY" });
  });

  test("an observed FX close survives hydration, sync and quantity edits, and clears on a new rate", () => {
    const ticker = createTestTicker("0700", "Tencent", { exchange: "HKEX", currency: "HKD" });
    const input = { shares: 7, avgCost: 301, currency: "HKD" };
    const saved = setManualPortfolioPosition(ticker, "main", {
      ...input, dateAcquired: "2026-12-12",
      costFx: { rate: 0.8531579095244297, currency: "CNY", source: "close", date: "2026-12-11" },
    }).ticker;
    const lot = sanitizePosition(saved.metadata.positions[0]!);
    const reopened = { metadata: hydrateTickerMetadata({ ...saved.metadata, positions: [lot] }) };
    const changed = setManualPortfolioPosition(reopened, "main", { ...input, shares: 8 }).ticker;
    expect(changed.metadata.positions[0]).toMatchObject({ dateAcquired: "2026-12-12", costFxSource: "close", costFxDate: "2026-12-11" });
    const override = setManualPortfolioPosition(changed, "main", {
      ...input, costFx: { rate: 0.89, currency: "CNY", source: "manual" },
    }).ticker.metadata.positions[0]!;
    expect(override.costFxSource).toBe("manual");
    expect(override.costFxDate).toBeUndefined();
    const invalid = hydrateTickerMetadata({ positions: [{ ...lot, costFxDate: "2026-02-30" }] }).positions[0]!;
    expect(invalid.costFxRate).toBe(lot.costFxRate);
    expect(invalid.costFxSource).toBeUndefined();
  });

  test("resolves position currency from explicit, ticker, portfolio, or base currency defaults", () => {
    const portfolio = { id: "research", name: "Research", currency: "EUR" };

    expect(resolveManualPositionCurrency("jpy", makeTicker(), portfolio, "USD")).toBe("JPY");
    expect(resolveManualPositionCurrency("", makeTicker({ currency: "CAD" }), portfolio, "USD")).toBe("CAD");
    expect(resolveManualPositionCurrency("", makeTicker({ currency: "" }), portfolio, "USD")).toBe("EUR");
    expect(resolveManualPositionCurrency("", makeTicker({ currency: "" }), { ...portfolio, currency: "" }, "USD")).toBe("USD");
    // A corn future's cost is typed as corn is quoted, in US cents, unless a currency is typed.
    expect(resolveManualPositionCurrency("", makeTicker({ currency: "USD" }), portfolio, "USD", "USX")).toBe("USX");
    expect(resolveManualPositionCurrency("usd", makeTicker({ currency: "" }), portfolio, "USD", "USX")).toBe("USD");
  });

  test("a cost with no unit about a hundred times the last price of a line quoted in hundredths reads as those hundredths", () => {
    // `portfolio position set P SHEL:LSE 1850 3450` stored £3,450 a share beside a £37.38 last: a P&L of -8.2M.
    const shell = { price: 37.38, currency: "GBP", providerPriceDivisor: 100 };
    expect(hundredthsCostSlip(3450, "GBP", shell)).toEqual({ minor: "GBp", times: expect.closeTo(92.3, 1) });
    expect(hundredthsCostSlip(3450, "GBP", { price: 3738, currency: "GBp" })).toEqual({ minor: "GBp", times: expect.closeTo(92.3, 1) });
    expect(hundredthsCostSlip(125_000, "ZAR", { price: 1310.5, currency: "ZAR", providerPriceDivisor: 100 })?.minor).toBe("ZAc");
    // A cost near the price, one already in pence, a line quoted in whole pounds, a currency with no hundredths, no price.
    expect(hundredthsCostSlip(34.5, "GBP", shell)).toBeNull();
    expect(hundredthsCostSlip(3450, "GBp", shell)).toBeNull();
    expect(hundredthsCostSlip(3450, "GBP", { price: 37.38, currency: "GBP" })).toBeNull();
    expect(hundredthsCostSlip(32_500, "HKD", { price: 347, currency: "HKD", providerPriceDivisor: 100 })).toBeNull();
    expect(hundredthsCostSlip(3450, "GBP", null)).toBeNull();
  });

  test("the first position in an empty manual portfolio sets its currency, with the default USD base only", () => {
    const config = createDefaultConfig("/tmp/gloomberb-mutations");
    config.portfolios.push(
      { id: "asx", name: "ASX", currency: "USD" },
      { id: "team", name: "Team", currency: "USD", teamId: "t1" },
      { id: "broker:ibkr", name: "IBKR", currency: "USD", brokerId: "ibkr", brokerInstanceId: "ibkr-live" },
    );
    const bhp = makeTicker({ ticker: "BHP", currency: "AUD", portfolios: ["asx"], positions: [
      { portfolio: "asx", shares: 100, avgCost: 40, currency: "AUD", broker: "manual" },
    ] });
    expect(hasOpenPortfolioPositions("asx", [bhp])).toBe(true);
    expect(hasOpenPortfolioPositions("asx", [makeTicker({ portfolios: ["asx"] })])).toBe(false);

    expect(adoptFirstPositionCurrency(config, "asx", "AUD")?.portfolios.find((entry) => entry.id === "asx")?.currency).toBe("AUD");
    // Refilled with a USD holding, an emptied AUD portfolio goes back to USD.
    const audConfig = adoptFirstPositionCurrency(config, "asx", "AUD")!;
    expect(adoptFirstPositionCurrency(audConfig, "asx", "USD")?.portfolios.find((entry) => entry.id === "asx")?.currency).toBe("USD");
    expect(adoptFirstPositionCurrency(config, "asx", "USD")).toBeNull();
    // Pence, US cents and free text never become a portfolio currency; team and broker portfolios keep theirs.
    expect(adoptFirstPositionCurrency(config, "asx", "GBX")).toBeNull();
    expect(adoptFirstPositionCurrency(config, "asx", "USX")).toBeNull();
    expect(adoptFirstPositionCurrency(config, "asx", "Aussie")).toBeNull();
    expect(adoptFirstPositionCurrency(config, "team", "AUD")).toBeNull();
    expect(adoptFirstPositionCurrency(config, "broker:ibkr", "AUD")).toBeNull();
    // A base currency the user chose is what manual portfolios total in.
    expect(adoptFirstPositionCurrency({ ...config, baseCurrency: "EUR" }, "asx", "AUD")).toBeNull();
  });

  test("a portfolio created in a currency totals in it whatever the base currency, and its first holding does not change it", () => {
    const { config, portfolio } = createManualPortfolio(createDefaultConfig("/tmp/gloomberb-mutations"), "Baht", "USD", { fixedCurrency: "thb" });
    expect(portfolio).toEqual({ id: "baht", name: "Baht", currency: "THB", fixedCurrency: true });
    expect(adoptFirstPositionCurrency(config, "baht", "USD")).toBeNull();
    expect(resolvePortfolioTotalsCurrency(portfolio, "EUR")).toBe("THB");
    // Without one, a manual portfolio still totals in the base currency the user chose.
    expect(resolvePortfolioTotalsCurrency(createManualPortfolio(config, "Plain", "USD").portfolio, "EUR")).toBe("EUR");
  });

  test("cash set keeps every other currency's balance, and clear takes one currency or all of them", () => {
    let config = createDefaultConfig("/tmp/gloomberb-cash-currencies");
    config.portfolios = [{ id: "ist", name: "Istanbul", currency: "USD" }];
    const book = () => config.portfolios[0]!;
    const set = (amount: number, currency: string) => {
      const result = setPortfolioCash(config, "ist", { amount, currency });
      config = result.config;
      return result;
    };

    expect(set(250_000, "try")).toMatchObject({ replaced: null, balances: [{ amount: 250_000, currency: "TRY" }] });
    // A second currency sits beside the first, which stays where a build before several currencies reads it.
    expect(set(1_200, "USD")).toMatchObject({ replaced: null, balances: [{ amount: 250_000, currency: "TRY" }, { amount: 1_200, currency: "USD" }] });
    expect(book()).toMatchObject({ cash: { amount: 250_000, currency: "TRY" }, otherCash: [{ amount: 1_200, currency: "USD" }] });
    // Setting a currency held already replaces that balance alone, in its place; the same amount again replaces nothing.
    expect(set(300_000, "TRY")).toMatchObject({ replaced: { amount: 250_000, currency: "TRY" } });
    expect(set(300_000, "TRY").replaced).toBeNull();
    expect(portfolioCashBalances(book())).toEqual([{ amount: 300_000, currency: "TRY" }, { amount: 1_200, currency: "USD" }]);

    // Clearing the first currency moves the next into `cash`; clearing one not held changes nothing.
    const try_ = clearPortfolioCash(config, "ist", "try");
    expect(try_).toMatchObject({ removed: [{ amount: 300_000, currency: "TRY" }], balances: [{ amount: 1_200, currency: "USD" }] });
    expect(try_.config.portfolios[0]).toEqual({ id: "ist", name: "Istanbul", currency: "USD", cash: { amount: 1_200, currency: "USD" } });
    const none = clearPortfolioCash(try_.config, "ist", "HKD");
    expect(none.removed).toEqual([]);
    expect(none.config).toBe(try_.config);
    // No currency clears them all.
    const all = clearPortfolioCash(config, "ist");
    expect(all.removed.map((balance) => balance.currency)).toEqual(["TRY", "USD"]);
    expect(all.config.portfolios[0]).toEqual({ id: "ist", name: "Istanbul", currency: "USD" });
    expect(clearPortfolioCash(all.config, "ist").removed).toEqual([]);
  });

  test("a malformed saved exchange keeps the row visible without implying an option multiplier", () => {
    const saved = (ticker: string, exchange: unknown, assetCategory?: string, multiplier?: number) => ({
      metadata: hydrateTickerMetadata({
        ticker, exchange, assetCategory, currency: "USD", portfolios: ["main"],
        positions: [{ portfolio: "main", shares: 2, avgCost: 5, multiplier }],
      }),
    });
    const occ = "AVGO270319P00290000";
    const stock = saved("AAPL", ["OPRA"]);
    const option = saved(occ, 42);
    const rows = [stock, option, saved(occ, "OPRA"), saved("CONTRACT", {}, "OPT", 10)];
    expect(rows.map(row => {
      const { isOption, totalCost } = getPortfolioPositionMetrics(row, "main", "USD");
      return [isOption, totalCost];
    })).toEqual([[false, 10], [true, 10], [true, 1000], [true, 100]]);
    expect(defaultOptionContractMultiplier(option)).toBeNull();
    expect(hasUnknownOptionMultiplier(option, "main")).toBe(true);
    expect(isOptionTicker(saved("CONTRACT", " opr "))).toBe(true);
    expect(isOptionTicker(saved("CONTRACT:OPRA", 42))).toBe(true);
    expect(isOptionTicker(saved(occ, "OPRA", "STK"))).toBe(false);

    const ctx: ColumnContext = { activeTab: "main", baseCurrency: "USD", exchangeRates: new Map(), now: 1 };
    const column = (id: string): ColumnConfig => ({ id, label: id, width: 20, align: "left" });
    const cell = (id: string, row: TickerRecord) => getColumnValue(column(id), row, undefined, ctx).text;
    expect(cell("ticker", stock)).toContain("AAPL");
    expect(cell("exchange", stock)).toBe(MISSING_VALUE);
    expect(getSortValue(column("exchange"), stock, undefined, ctx)).toBeNull();
    const quote = { symbol: "AAPL", price: 12, currency: "USD", exchangeName: "NASDAQ", lastUpdated: 1 };
    const financials = { quote, annualStatements: [], quarterlyStatements: [], priceHistory: [] };
    expect(getColumnValue(column("exchange"), stock, financials, ctx).text).toBe("NASDAQ");
    expect(rows.map(row => cell("shares", row))).toEqual(["2", "2", "2 × 100 sh", "2 × 10 sh"]);
    expect(stock.metadata.exchange).toEqual(["OPRA"]);
  });

  test("standard OCC option legs count contracts with a 100x multiplier everywhere, while adjusted roots do not guess", () => {
    const put = createTestTicker("AVGO270319P00290000", "AVGO Mar 19 2027 290 Put", {
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 100, avgCost: 22, currency: "USD", broker: "manual" }],
    });
    const shortCall = createTestTicker("AVGO270319C00350000", "AVGO Mar 19 2027 350 Call", {
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: -100, avgCost: 24.62, currency: "USD", broker: "manual" }],
    });
    const adjusted = createTestTicker("AVGO1270319P00290000", "AVGO1 Adjusted Put", {
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 10, avgCost: 5, currency: "USD", broker: "manual" }],
    });

    expect(isOptionTicker(put)).toBe(true);
    expect(positionQuantityLabel(put)).toBe("Contracts");
    expect(defaultOptionContractMultiplier(put)).toBe(100);
    expect(positionContractMultiplier(put, put.metadata.positions[0]!)).toBe(100);
    expect(hasUnknownOptionMultiplier(put, "main")).toBe(false);
    expect(() => setManualPortfolioPosition(put, "main", { shares: 0, avgCost: 22, currency: "USD" }))
      .toThrow("Contracts cannot be 0. Enter a negative number for a short.");

    // Adjusted OCC roots (digit suffix) must not assume 100 shares per contract.
    expect(isOptionTicker(adjusted)).toBe(true);
    expect(defaultOptionContractMultiplier(adjusted)).toBeNull();
    expect(positionContractMultiplier(adjusted, adjusted.metadata.positions[0]!)).toBe(1);
    expect(hasUnknownOptionMultiplier(adjusted, "main")).toBe(true);

    // +100 contracts @ $22.00 cost / $24.50 mark (+$1.25 day move) values at $220,000 cost, $245,000 MV, +$12,500 day move.
    const putQuote = { symbol: "AVGO270319P00290000", price: 24.5, change: 1.25, changePercent: 5.38, currency: "USD", lastUpdated: 1 };
    const putMetrics = getPortfolioPositionMetrics(put, "main", "USD", undefined, putQuote);
    expect(putMetrics.isOption).toBe(true);
    expect(putMetrics.multiplierHint).toBe(100);
    expect(putMetrics.totalCost).toBeCloseTo(220_000, 6);
    expect(resolvePortfolioMarketValue(putMetrics, putQuote.price)?.net).toBeCloseTo(245_000, 6);
    const colCtx: ColumnContext = { activeTab: "main", baseCurrency: "USD", exchangeRates: new Map(), now: Date.parse("2026-12-05T15:00:00Z") };
    const putFin = { quote: putQuote, annualStatements: [], quarterlyStatements: [], priceHistory: [] };
    const col = (id: string, label: string): ColumnConfig => ({ id, label, width: 12, align: "right" });
    expect(getColumnValue(col("shares", "QTY"), put, putFin, colCtx).text).toBe("100 × 100 sh");
    expect(getSortValue(col("cost_basis", "COST"), put, putFin, colCtx)).toBeCloseTo(220_000, 6);
    expect(getSortValue(col("mkt_value", "MV"), put, putFin, colCtx)).toBeCloseTo(245_000, 6);
    expect(getSortValue(col("pnl", "P&L"), put, putFin, colCtx)).toBeCloseTo(25_000, 6);
    expect(getSortValue(col("day_pnl", "DAY"), put, putFin, colCtx)).toBeCloseTo(12_500, 6);

    const callQuote = { symbol: "AVGO270319C00350000", price: 24.62, change: -0.5, changePercent: -1.99, currency: "USD", lastUpdated: 1 };
    const callMetrics = getPortfolioPositionMetrics(shortCall, "main", "USD", undefined, callQuote);
    expect(callMetrics.totalCost).toBeCloseTo(246_200, 6);
    expect(resolvePortfolioMarketValue(callMetrics, callQuote.price)?.net).toBeCloseTo(-246_200, 6);
    const callFin = { quote: callQuote, annualStatements: [], quarterlyStatements: [], priceHistory: [] };
    expect(getColumnValue(col("shares", "QTY"), shortCall, callFin, colCtx).text).toBe("-100 × 100 sh");
    expect(getSortValue(col("mkt_value", "MV"), shortCall, callFin, colCtx)).toBeCloseTo(-246_200, 6);
    expect(getSortValue(col("day_pnl", "DAY"), shortCall, callFin, colCtx)).toBeCloseTo(5_000, 6);
  });

  test("FOP and non-US/non-USD OCC-shaped lots do not default to 100x, broker cost semantics stay intact, and explicit multiplier takes precedence", () => {
    // 1. Options on futures (FOP) and non-US/non-USD contracts must never infer a 100x equity-option multiplier.
    const fop = createTestTicker("AVGO270319P00290000", "Futures Option", {
      assetCategory: "FOP",
      exchange: "CME",
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 2, avgCost: 15, currency: "USD", broker: "manual" }],
    });
    const fopNoExchange = createTestTicker("AVGO270319P00290000", "FOP Without Venue", {
      assetCategory: "FOP",
      exchange: "",
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 2, avgCost: 15, currency: "USD", broker: "manual" }],
    });
    const foreignOpt = createTestTicker("AVGO270319P00290000", "Eurex Option", {
      assetCategory: "OPT",
      exchange: "XETRA",
      currency: "EUR",
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 2, avgCost: 15, currency: "EUR", broker: "manual" }],
    });
    for (const nonStandard of [fop, fopNoExchange, foreignOpt]) {
      expect(isOptionTicker(nonStandard)).toBe(true);
      expect(defaultOptionContractMultiplier(nonStandard)).toBeNull();
      expect(positionContractMultiplier(nonStandard, nonStandard.metadata.positions[0]!)).toBe(1);
      expect(hasUnknownOptionMultiplier(nonStandard, "main")).toBe(true);
    }

    // 2. Broker option lot with per-contract avgCost (400), broker marketValue (500), and no unrealizedPnl or multiplier
    // must keep cost at $400 and market value at $500 (never inflate cost to $40,000).
    for (const brokerPos of [
      { portfolio: "ibkr", shares: 1, avgCost: 400, marketValue: 500, currency: "USD", broker: "ibkr" },
      { portfolio: "ibkr", shares: 1, avgCost: 400, marketValue: 500, currency: "USD", broker: "" },
    ] satisfies TickerPosition[]) {
      const brokerOpt = createTestTicker("AVGO270319P00290000", "AVGO Put", {
        assetCategory: "OPT",
        exchange: "OPTIONS",
        portfolios: ["ibkr"],
        positions: [brokerPos],
      });
      expect(positionContractMultiplier(brokerOpt, brokerPos)).toBe(1);
      expect(hasUnknownOptionMultiplier(brokerOpt, "ibkr")).toBe(true);
      const metrics = getPortfolioPositionMetrics(brokerOpt, "ibkr", "USD");
      expect(metrics.totalCost).toBeCloseTo(400, 6);
      expect(metrics.brokerMktValue).toBeCloseTo(500, 6);
      expect(metrics.brokerPnl).toBeCloseTo(100, 6);
      // Even with a live $5 per-share quote, a broker option omitting its multiplier keeps its $500 broker snapshot.
      expect(resolvePortfolioMarketValue(metrics, 5)?.gross).toBeCloseTo(500, 6);
      expect(resolvePortfolioPositionPnl(metrics, 5)).toEqual({ value: 100, basis: "broker-snapshot" });
    }

    // 3. Explicit multiplier always takes precedence over the 100x default and over unknown defaults (adjusted/FOP/broker).
    const miniOcc = createTestTicker("AVGO270319P00290000", "AVGO Mini", {
      assetCategory: "OPT",
      exchange: "OPTIONS",
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 2, avgCost: 22, currency: "USD", broker: "manual", multiplier: 10 }],
    });
    expect(positionContractMultiplier(miniOcc, miniOcc.metadata.positions[0]!)).toBe(10);
    expect(hasUnknownOptionMultiplier(miniOcc, "main")).toBe(false);
    expect(getPortfolioPositionMetrics(miniOcc, "main", "USD").totalCost).toBeCloseTo(440, 6);

    const sizedFop = createTestTicker("AVGO270319P00290000", "Sized FOP", {
      assetCategory: "FOP",
      exchange: "CME",
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 2, avgCost: 15, currency: "USD", broker: "manual", multiplier: 50 }],
    });
    expect(positionContractMultiplier(sizedFop, sizedFop.metadata.positions[0]!)).toBe(50);
    expect(hasUnknownOptionMultiplier(sizedFop, "main")).toBe(false);
    expect(getPortfolioPositionMetrics(sizedFop, "main", "USD").totalCost).toBeCloseTo(1_500, 6);
  });

  test("display-rounded P&L cells stay neutral at zero while keeping their raw sort values", () => {
    for (const value of [-0.004, 0.004]) {
      const figure = periodPnlFigure(value, "pnl");
      expect(figure.text).toBe("0.00");
      expect(figure.color).toBe(colors.neutral);
      expect(figure.value).toBe(value);
    }
    expect(periodPnlFigure(0.005, "pnl").color).toBe(colors.positive);
    expect(periodPnlFigure(-0.005, "pnl").color).toBe(colors.negative);

    const col = (id: string, label: string): ColumnConfig => ({ id, label, width: 12, align: "right" });
    const ticker = createTestTicker("AAPL", "Apple Inc.", {
      portfolios: ["main"],
      positions: [{ portfolio: "main", shares: 1, avgCost: 100, currency: "USD", broker: "manual" }],
    });
    const ctx: ColumnContext = { activeTab: "main", baseCurrency: "USD", exchangeRates: new Map(), now: Date.parse("2026-12-05T15:00:00Z") };
    const positiveDay = { quote: { symbol: "AAPL", price: 100, change: 0.004, changePercent: 0.004, currency: "USD", lastUpdated: 1 }, annualStatements: [], quarterlyStatements: [], priceHistory: [] };
    const negativeDay = { ...positiveDay, quote: { ...positiveDay.quote, change: -0.004, changePercent: -0.004 } };
    expect(getColumnValue(col("day_pnl", "DAY"), ticker, positiveDay, ctx)).toMatchObject({ text: "0.00", color: colors.neutral });
    expect(getColumnValue(col("day_pnl", "DAY"), ticker, negativeDay, ctx)).toMatchObject({ text: "0.00", color: colors.neutral });
    expect(getSortValue(col("day_pnl", "DAY"), ticker, positiveDay, ctx)).toBeCloseTo(0.004, 8);
    expect(getSortValue(col("day_pnl", "DAY"), ticker, negativeDay, ctx)).toBeCloseTo(-0.004, 8);

    const positivePnl = { ...positiveDay, quote: { ...positiveDay.quote, price: 100.004 } };
    const negativePnl = { ...positiveDay, quote: { ...positiveDay.quote, price: 99.996 } };
    expect(getColumnValue(col("pnl", "P&L"), ticker, positivePnl, ctx)).toMatchObject({ text: "0.00", color: colors.neutral });
    expect(getColumnValue(col("pnl", "P&L"), ticker, negativePnl, ctx)).toMatchObject({ text: "0.00", color: colors.neutral });
    expect(getSortValue(col("pnl", "P&L"), ticker, positivePnl, ctx)).toBeCloseTo(0.004, 8);
    expect(getSortValue(col("pnl", "P&L"), ticker, negativePnl, ctx)).toBeCloseTo(-0.004, 8);
  });

  test("perpetual columns use their displayed precision and keep stale readings dimmed", () => {
    const ticker = createTestTicker("AAPL", "Apple Inc.");
    const premium: ColumnConfig = { id: "perp_premium", label: "PERP%", width: 10, align: "right" };
    const funding: ColumnConfig = { id: "perp_funding", label: "FUND 8H", width: 10, align: "right" };
    const reading = { marketId: "fixture", underlyingPremium: -0.00004, fundingRate8h: 0.0000006, stale: false };
    const perpetuals = new Map([["AAPL", reading]]);
    const ctx: ColumnContext = { activeTab: "main", baseCurrency: "USD", exchangeRates: new Map(), perpetuals };

    expect(getColumnValue(premium, ticker, undefined, ctx)).toMatchObject({ text: "0.00%", color: colors.neutral });
    expect(getColumnValue(funding, ticker, undefined, ctx)).toMatchObject({ text: "+0.0001%", color: colors.positive });
    expect(getSortValue(premium, ticker, undefined, ctx)).toBe(reading.underlyingPremium);
    expect(getSortValue(funding, ticker, undefined, ctx)).toBe(reading.fundingRate8h);

    perpetuals.set("AAPL", { ...reading, fundingRate8h: -0.0000004 });
    expect(getColumnValue(funding, ticker, undefined, ctx)).toMatchObject({ text: "0.0000%", color: colors.neutral });

    perpetuals.set("AAPL", { ...reading, stale: true });
    expect(getColumnValue(premium, ticker, undefined, ctx)).toMatchObject({ text: "0.00%", color: colors.textDim });
    expect(getColumnValue(funding, ticker, undefined, ctx)).toMatchObject({ text: "+0.0001%", color: colors.textDim });
  });

  test("Chinese display units localize compact portfolio text while raw values and sorting stay unchanged", () => {
    const previous = getLanguage();
    try {
      const ticker = createTestTicker("AAPL", "Apple Inc.", {
        portfolios: ["main"],
        positions: [{ portfolio: "main", shares: 100_000, avgCost: 1, currency: "USD", broker: "manual" }],
      });
      const quote = { symbol: "AAPL", price: 100, change: 0, changePercent: 0, currency: "USD", lastUpdated: 1 };
      const financials = { quote, annualStatements: [], quarterlyStatements: [], priceHistory: [] };
      const context: ColumnContext = { activeTab: "main", baseCurrency: "USD", exchangeRates: new Map(), now: 1 };
      const column = { id: "mkt_value", label: "MV", width: 12, align: "right" as const };

      // Exporters must not have to reconstruct amounts from rounded display text.
      const priced = { ...financials, quote: { ...quote, price: 1234.56, change: 12.34, volume: 233_445_566 } };
      const book = { ...context, portfolioWeightBase: 250_000_000, portfolioTargets: { AAPL: 0.4 } };
      for (const language of ["en", "zh-CN", "zh-TW"] as const) {
        setLanguage(language);
        for (const id of ["volume", "dollar_volume", "cost_basis", "mkt_value", "trade_value", "day_pnl", "pnl"]) {
          const field = { ...column, id };
          const raw = getSortValue(field, ticker, priced, book);
          expect(typeof raw, id).toBe("number");
          expect(getColumnValue(field, ticker, priced, book).value, id).toBe(raw);
        }
      }

      setLanguage("zh-CN");
      expect(periodPnlFigure(11_500, "pnl")).toMatchObject({ text: "+1.2万", value: 11_500 });
      expect(periodPnlFigure(100_500_000, "pnl")).toMatchObject({ text: "+1.01亿", value: 100_500_000 });
      expect(getColumnValue(column, ticker, financials, context).text).toBe("1000.0万");
      expect(getSortValue(column, ticker, financials, context)).toBeCloseTo(10_000_000, 6);

      setLanguage("zh-TW");
      expect(periodPnlFigure(11_500, "pnl")).toMatchObject({ text: "+1.2萬", value: 11_500 });
      expect(getColumnValue(column, ticker, financials, context).text).toBe("1000.0萬");
      expect(getSortValue(column, ticker, financials, context)).toBeCloseTo(10_000_000, 6);
    } finally {
      setLanguage(previous);
    }
  });
});

describe("a watchlist's ratios and spreads", () => {
  // Wednesday 23 December 2026, 14:00 in New York.
  const now = Date.parse("2026-12-23T19:00:00Z");
  const formula = (expression: string, ...legs: Array<[symbol: string, exchange: string]>) => (
    { expression, legs: legs.map(([symbol, exchange]) => ({ symbol, exchange })) }
  );
  const leg = (symbol: string, price: number, change: number, quote: Partial<Quote> = {}, more: Partial<FormulaLegData> = {}): FormulaLegData => ({
    financials: createTestFinancials({ quote: createTestQuote({
      symbol, price, change, changePercent: (change / (price - change)) * 100, previousClose: price - change, instrumentType: "ETF",
      marketState: "REGULAR", exchangeName: "ARCA", listingExchangeName: "ARCA", lastUpdated: now - 60_000, ...quote,
    }) }),
    ...more,
  });
  const future = (symbol: string, price: number, change: number) => leg(symbol, price, change,
    { instrumentType: "FUTURE", exchangeName: "NYM", listingExchangeName: "NYM" }, { priceUnit: "USD / barrel" });
  const rspOverSpy = formula("RSP/SPY", ["RSP", "ARCA"], ["SPY", "ARCA"]);
  const wtiLessBrent = formula("CL=F - BZ=F", ["CL=F", "NYM"], ["BZ=F", "NYM"]);
  const valueOf = (row: ReturnType<typeof formula>, legs: FormulaLegData[], at = now) => formulaRowValue(row, legs, { now: at });

  test("the day's change is the formula now less the formula at the previous closes, never the listings' percents compared", () => {
    const ratio = valueOf(rspOverSpy, [leg("RSP", 216.06, 1.54), leg("SPY", 734.44, 5.74)]);
    const previous = 214.52 / 728.7;
    expect(ratio.value).toBeCloseTo(216.06 / 734.44, 12);
    expect(ratio.change).toBeCloseTo(216.06 / 734.44 - previous, 12);
    // +0.7179% over +0.7877% is a difference of -0.0698 points; the ratio itself fell 0.0693%.
    expect(ratio.changePercent).toBeCloseTo((216.06 / 734.44 / previous - 1) * 100, 10);
    expect(ratio.changePercent).toBeCloseTo(-0.0693, 4);
    expect(ratio).toMatchObject({ apart: false, note: null, asOf: now - 60_000 });
  });

  test("a spread at or below zero yesterday moves by an amount and has no percent, and one above zero has both", () => {
    const negative = valueOf(wtiLessBrent, [future("CL=F", 81.27, 1.1), future("BZ=F", 90.41, 0.88)]);
    expect(negative.value).toBeCloseTo(-9.14, 10);
    expect(negative.change).toBeCloseTo(0.22, 10);
    expect(negative.changePercent).toBeNull();
    const fromZero = valueOf(wtiLessBrent, [future("CL=F", 81.27, 1.27), future("BZ=F", 80, 0)]);
    expect([fromZero.change?.toFixed(2), fromZero.changePercent]).toEqual(["1.27", null]);
    const positive = valueOf(wtiLessBrent, [future("CL=F", 90, 2), future("BZ=F", 80, 0)]);
    expect(positive.changePercent).toBeCloseTo(25, 10);
    // The chart draws no spread of two currencies, and neither does the row.
    const mixed = valueOf(formula("SPY - 7203:JPX", ["SPY", "ARCA"], ["7203", "JPX"]), [leg("SPY", 734.44, 5.74), leg("7203", 3600, 20, { currency: "JPY" })]);
    expect(mixed.value).toBeNull();
    expect(mixed.note).toContain("a spread does not convert currencies");
  });

  test("a listing with no price blanks the row, and one that is stale or closed dates it and leaves no move", () => {
    const rsp = leg("RSP", 216.06, 1.54);
    for (const missing of [{ financials: undefined }, leg("SPY", Number.NaN, 0), leg("SPY", 734.44, 5.74, { delisting: { date: "2026-12-01" } } as Partial<Quote>)]) {
      expect(valueOf(rspOverSpy, [rsp, missing])).toMatchObject({ value: null, change: null, changePercent: null, note: "No price for SPY:ARCA." });
    }
    // SPY's last price is Tuesday's close: so is RSP's then, not Wednesday's over Tuesday's.
    const tuesday = Date.parse("2026-12-22T21:00:00Z");
    const behind = valueOf(rspOverSpy, [rsp, leg("SPY", 728.7, 3, { marketState: "CLOSED", lastUpdated: tuesday })]);
    expect(behind.value).toBeCloseTo(214.52 / 728.7, 12);
    expect(behind).toMatchObject({ change: null, changePercent: null, apart: true, asOf: tuesday });
    // Same session, but SPY has said nothing for two hours: the price stands with SPY's age and no move.
    const quiet = valueOf(rspOverSpy, [rsp, leg("SPY", 734.44, 5.74, { lastUpdated: now - 2 * 3_600_000, stale: true })]);
    expect(quiet.value).toBeCloseTo(216.06 / 734.44, 12);
    expect(quiet).toMatchObject({ change: null, changePercent: null, apart: true, asOf: now - 2 * 3_600_000 });
  });

  test("listings of different sessions are valued at the last one they share, from a daily close where no quote has it", () => {
    const row = formula("7203:JPX/SPY", ["7203", "JPX"], ["SPY", "ARCA"]);
    const spy = leg("SPY", 734.44, 5.74, { marketState: "CLOSED", lastUpdated: Date.parse("2026-12-23T21:00:00Z") });
    const tokyo = (day: string, closes?: FormulaLegData["closes"]) => leg("7203", 3600, 20, {
      currency: "JPY", instrumentType: "EQUITY", exchangeName: "JPX", listingExchangeName: "JPX", marketState: "CLOSED", lastUpdated: Date.parse(`${day}T06:30:00Z`),
    }, { closes });
    // Tokyo closed Thursday before New York opened: Wednesday's closes, Tokyo's being its quote's previous one.
    const at = Date.parse("2026-12-24T07:00:00Z");
    expect(legsNeedingCloses([tokyo("2026-12-24"), spy])).toEqual([]);
    const wednesday = valueOf(row, [tokyo("2026-12-24"), spy], at);
    expect(wednesday.value).toBeCloseTo(3580 / 734.44, 12);
    expect(wednesday).toMatchObject({ change: null, apart: true, series: { unit: "JPY/USD" } });
    // A session further on, no quote has Tokyo's Wednesday: its daily bars do, and without them the row is blank.
    expect(legsNeedingCloses([tokyo("2026-12-25"), spy])).toEqual([0]);
    const bars = [{ date: new Date("2026-12-23T00:00:00Z"), close: 3550 }, { date: new Date("2026-12-24T00:00:00Z"), close: 3580 }];
    expect(valueOf(row, [tokyo("2026-12-25", bars), spy], at).value).toBeCloseTo(3550 / 734.44, 12);
    expect(valueOf(row, [tokyo("2026-12-25"), spy], at)).toMatchObject({ value: null, note: expect.stringContaining("not of one session") });
  });

  test("a coin beside a share is priced now while both trade, and at the share's session once it has closed", () => {
    const row = formula("MSTR/BTC-USD", ["MSTR", "NASDAQ"], ["BTC-USD", "CCC"]);
    const at = (iso: string) => Date.parse(iso);
    const share = (now: number, quote: Partial<Quote> = {}) => leg("MSTR", 65.9, 4.49, {
      instrumentType: "EQUITY", exchangeName: "NASDAQ", listingExchangeName: "NASDAQ", lastUpdated: now - 60_000, ...quote,
    });
    const coin = (now: number, closes?: FormulaLegData["closes"], quote: Partial<Quote> = {}) => leg("BTC-USD", 48_420, 1_420, {
      instrumentType: "CRYPTOCURRENCY", exchangeName: "CCC", listingExchangeName: "CCC", lastUpdated: now - 60_000, ...quote,
    }, { closes });
    const perpetual = (now: number, closes?: FormulaLegData["closes"]) => coin(now, closes, { instrumentType: "PERP", exchangeName: "HYPERLIQUID", listingExchangeName: "HYPERLIQUID" });
    const values = (legs: FormulaLegData[], now: number) => valueOf(row, legs, now);

    // Wednesday: both move from Tuesday, the chart's two dates. A perpetual moves from 24 hours ago, which is no close.
    expect(values([share(now), coin(now)], now)).toMatchObject({ value: 65.9 / 48_420, change: 65.9 / 48_420 - 61.41 / 47_000, apart: false, note: null });
    for (const rolling of [perpetual(now), coin(now, undefined, { changeBasis: "24h" })]) {
      expect(values([share(now), rolling], now)).toMatchObject({ value: 65.9 / 48_420, change: null, changePercent: null, apart: false });
    }
    // Monday: the share moves from Thursday, the last session before Christmas, and the coin from Sunday.
    const monday = at("2026-12-28T19:00:00Z");
    expect(values([share(monday), coin(monday)], monday)).toMatchObject({ value: 65.9 / 48_420, change: null, apart: false });
    // Two that move over 24 hours are of one basis.
    expect(valueOf(formula("BTC:HYPERLIQUID/BTC-USD", ["BTC", "HYPERLIQUID"], ["BTC-USD", "CCC"]), [perpetual(now), coin(now, undefined, { changeBasis: "24h" })]).change).toBe(0);

    // The share closed Thursday at 13:00 New York. On Saturday the coin's Thursday is in its daily bars alone.
    const closed = { marketState: "CLOSED", lastUpdated: at("2026-12-24T18:00:00Z") } as const;
    const saturday = at("2026-12-26T12:00:00Z");
    const bars = [["2026-12-23", 46_998], ["2026-12-24", 48_100], ["2026-12-25", 48_300], ["2026-12-26", 48_419]]
      .map(([day, close], index) => ({ date: new Date(`${day}T00:00:00Z`), close: Number(close), ...index === 3 ? { partial: true } : {} }));
    for (const other of [coin, perpetual]) {
      expect(legsNeedingCloses([share(saturday, closed), other(saturday)], saturday)).toEqual([1]);
      expect(values([share(saturday, closed), other(saturday, bars)], saturday)).toMatchObject({ value: 65.9 / 48_100, change: null, apart: true, asOf: closed.lastUpdated });
      for (const missing of [undefined, [], bars.filter(({ date }) => date.getUTCDate() !== 24), [{ ...bars[1]!, partial: true }]]) {
        expect(values([share(saturday, closed), other(saturday, missing)], saturday)).toMatchObject({
          value: null, change: null, apart: true, asOf: closed.lastUpdated, note: "Its listings' prices are not of one session: 2026-12-24, 2026-12-26.",
        });
      }
    }
    // A day later the coin's quote has its price at Thursday's end too, for when no bar does.
    const friday = at("2026-12-25T12:00:00Z");
    expect(legsNeedingCloses([share(friday, closed), coin(friday)], friday)).toEqual([1]);
    expect(values([share(friday, closed), coin(friday, bars)], friday).value).toBe(65.9 / 48_100);
    expect(values([share(friday, closed), coin(friday)], friday).value).toBe(65.9 / 47_000);
    // Until the coin's Thursday ends, the chart's bar of that day holds its price now: dated by the share, and said.
    const evening = at("2026-12-24T22:00:00Z");
    expect(values([share(evening, closed), coin(evening)], evening)).toMatchObject({
      value: 65.9 / 48_420, apart: true, asOf: closed.lastUpdated, note: "Moves with BTC-USD after the MSTR close.",
    });
  });

  test("columns about one company are blank and sort last, and the others sort by the exact figure", () => {
    const row = { key: "RSP:ARCA/SPY:ARCA", formula: rspOverSpy, value: valueOf(rspOverSpy, [leg("RSP", 216.06, 1.54), leg("SPY", 734.44, 5.74)]), history: [] };
    const record = formulaRowRecord(row.key, row.formula);
    const ctx: ColumnContext = { now, activeTab: undefined, baseCurrency: "USD", exchangeRates: new Map([["USD", 1]]) };
    const column = (id: string): ColumnConfig => ({ id, label: id, width: 10, align: "right" });
    for (const id of ["market_cap", "pe", "forward_pe", "volume", "bid", "ask", "sector", "next_earnings", "shares", "mkt_value", "pnl"]) {
      expect([id, formulaCell(column(id), record, row, ctx).text, formulaSortValue(column(id), record, row, ctx)]).toEqual([id, "", null]);
    }
    expect(formulaCell(column("price"), record, row, ctx).text).toBe("0.2942");
    expect(formulaCell(column("change_pct"), record, row, ctx).text).toBe("-0.07%");
    expect(formulaSortValue(column("price"), record, row, ctx)).toBe(row.value.value);
    // No symbol a source, a follower or a plugin would take for a listing.
    expect(record.metadata.ticker.startsWith("\u0000")).toBe(true);
  });
});
