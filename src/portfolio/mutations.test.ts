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
import { getColumnValue, getSortValue, type ColumnContext } from "./column-values";
import { portfolioCashBalances } from "./cash-balances";
import { savedListingIdentity } from "./listing-groups";
import { mergeSavedSuffixedListings, mergeSuffixedListings } from "./suffixed-listings";
import { createTestTicker } from "../test-support/ticker";
import { resolvePortfolioTotalsCurrency } from "./totals-currency";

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
});

describe("legacy listing identity", () => {
  const lot: TickerPosition = {
    portfolio: "main", broker: "manual", shares: 8, avgCost: 35, currency: "USD",
    costFxRate: 7.013, costFxCurrency: "CNY", dateAcquired: "2026-12-12",
  };
  const hk = (ticker: string, extra: Partial<TickerRecord["metadata"]> = {}) =>
    createTestTicker(ticker, "Tencent", { exchange: "HKEX", currency: "HKD", assetCategory: "STK", ...extra });

  test("equivalent spellings share a read-only key without guessing a market from digits", () => {
    const key = (ticker: string, exchange: string) => savedListingIdentity(hk(ticker, { exchange }).metadata);
    for (const symbol of ["700", "00700.HK", "0700:XHKG"]) {
      expect(key(symbol, "SEHK")).toMatchObject({ key: "0700:HKEX", conflict: false });
    }
    expect(key("80700.HK", "SMART")?.key).toBe("80700:HKEX");
    expect(key("0700.HK", "NYSE")?.conflict).toBe(true);
    for (const [symbol, market] of [["000001.SZ", "CN"], ["600519:XSHG", "CN"], ["0700.HK", "HK"], ["0700:XHKG", "SMART"]] as const) {
      expect(savedListingIdentity(hk(symbol, { exchange: market, currency: "" }).metadata)?.conflict).toBe(false);
    }
    expect(key("000001", "")).toBeNull();
    expect(key("000001.SZ", "XSHG")?.conflict).toBe(true);
    for (const symbol of ["600519.SH", "600519.SS", "SH600519", "SH.600519", "600519:XSHG"]) {
      expect(key(symbol, "SSE")?.key).toBe("600519:SSE");
    }
  });

  test("conflicting identities cannot move lots, targets or groups, even when the source is first", async () => {
    const source = hk("0700.HK", {
      exchange: "SMART", isin: "KYG875721634", portfolios: ["main"], positions: [lot, { ...lot }],
      watchlists: ["saved"], custom: { collectionDisplayName: { key: "0700:HKEX", name: "我的腾讯" } },
    });
    const config = createDefaultConfig(":memory:");
    config.portfolios = [{ id: "main", name: "Main", currency: "CNY", targetWeights: { "0700.HK": 10 } }];
    config.watchlists = [{ id: "saved", name: "Saved", groups: [{ name: "科技", symbols: ["0700.HK"] }] }];
    for (const target of [
      hk("0700", { currency: "CNY" }), hk("0700", { isin: "US0378331005" }),
      hk("0700", { assetCategory: "ETF" }), hk("0700", { assetCategory: "INDEX" }),
      hk("0700", { broker_contracts: [{ brokerId: "ibkr", symbol: "700", exchange: "SMART", conId: 1 }] }),
      hk("0700", { custom: { collectionDisplayName: { key: "0700:HKEX", name: "旧名称" } } }),
    ]) {
      for (const rows of [[source, target], [target, source]]) {
        const before = structuredClone({ rows, config });
        const writes: unknown[] = [];
        const merged = await mergeSavedSuffixedListings(rows, config, {
          tickers: async (value) => { writes.push(value); },
          config: async (value) => { writes.push(value); },
        });
        expect(merged).toBeNull();
        expect(writes).toEqual([]);
        expect({ rows, config }).toEqual(before);
      }
    }
  });

  test("a restart after moving a target or watchlist group finishes the move exactly once", async () => {
    for (const positions of [[lot], []]) {
      const source = hk("0700.HK", { positions, portfolios: positions.length ? ["main"] : [], watchlists: ["saved"] });
      const disk = new Map([[source.metadata.ticker, source]]);
      let config = createDefaultConfig(":memory:");
      if (positions.length) config.portfolios = [{ id: "main", name: "Main", currency: "CNY", targetWeights: { "0700.HK": 5 } }];
      config.watchlists = [{ id: "saved", name: "Saved", groups: [{ name: "Tech", symbols: ["0700.HK"] }] }];
      let moved = false;
      const run = () => mergeSavedSuffixedListings([...disk.values()], config, {
        config: async (value) => { config = value; moved = true; },
        tickers: async (rows) => {
          if (moved) throw new Error("interrupted");
          for (const row of rows) disk.set(row.metadata.ticker, row);
        },
      });
      await expect(run()).rejects.toThrow("interrupted");
      moved = false;
      await run();
      expect(disk.get("0700.HK")?.metadata).toMatchObject({ positions: [], watchlists: [] });
      expect(disk.get("0700:XHKG")?.metadata).toMatchObject({ positions, watchlists: ["saved"] });
      expect(config.watchlists[0]?.groups?.[0]?.symbols).toEqual(["0700:XHKG"]);
      if (positions.length) expect(config.portfolios[0]?.targetWeights).toEqual({ "0700:XHKG": 5 });
      expect(await run()).toBeNull();
    }
  });

  test("a receipt wins beside a watchlist row and repairs repeated stale configs without moving more lots", async () => {
    const alias = hk("0700.HK", { positions: [lot], portfolios: ["main"], watchlists: ["saved"] });
    const destination = mergeSuffixedListings([alias])!.saves[0]!;
    const watch = hk("700:HKEX", { watchlists: ["saved"] });
    const config = createDefaultConfig(":memory:");
    config.portfolios = [{ id: "main", name: "Main", currency: "HKD", targetWeights: { "0700.HK": 5 } }];
    config.watchlists = [{ id: "saved", name: "Saved", groups: [{ name: "Tech", symbols: ["0700.HK"] }] }];
    let rows = [watch, alias, destination];
    for (let attempt = 0; attempt < 3; attempt++) {
      const writes: TickerRecord[] = [];
      const after = await mergeSavedSuffixedListings(rows, config, {
        config: async () => {}, tickers: async (batch) => { writes.push(...batch); },
      });
      expect(after!.config.portfolios[0]!.targetWeights).toEqual({ "0700:XHKG": 5 });
      expect(after!.config.watchlists[0]!.groups![0]!.symbols).toEqual(["0700:XHKG"]);
      rows = after!.tickers;
      expect(rows.flatMap((row) => row.metadata.positions)).toEqual([lot]);
      expect(rows[0]).toBe(watch);
      if (attempt) expect(writes).toEqual([]);
    }
  });

  test("configuration alone can own an otherwise empty destination", () => {
    const source = hk("0700.HK", { portfolios: ["main"], positions: [lot] });
    const config = createDefaultConfig(":memory:");
    config.portfolios = [{ id: "main", name: "Main", currency: "CNY", targetWeights: { "0700.HK": 5, "0700:XHKG": 7 } }];
    expect(mergeSuffixedListings([source], config)).toBeNull();
    config.portfolios[0]!.targetWeights = { "0700.HK": 5 };
    config.watchlists = [{ id: "saved", name: "Saved", groups: [{ name: "Other", symbols: ["0700"] }] }];
    expect(mergeSuffixedListings([source, hk("0700")], config)).toBeNull();
  });

  test("a bare search result cannot intercept a replay or override a conflicting venue", () => {
    const source = hk("0700.HK", { portfolios: ["main"], positions: [lot] });
    const destination = mergeSuffixedListings([source])!.saves[0]!;
    for (const rows of [[hk("0700"), source, destination], [destination, source, hk("0700")]]) {
      const replay = mergeSuffixedListings(rows)!;
      expect(replay.moved.get("0700.HK")).toBe("0700:XHKG");
      expect(replay.saves.flatMap((row) => row.metadata.positions)).toEqual([lot]);
    }
    expect(mergeSuffixedListings([source, hk("0700:NYSE")])).toBeNull();
    expect(mergeSuffixedListings([source, hk("0700", { exchange: "SMART", positions: [lot] })])!.moved.get("0700.HK")).toBe("0700:XHKG");
  });

  test("separate counters and mainland venues stay independent on repeated loads", () => {
    const source = hk("0700.HK", { exchange: "SEHK", portfolios: ["main"], positions: [lot, { ...lot }] });
    const other = hk("80700", { currency: "CNY", portfolios: ["main"], positions: [lot] });
    const sz = hk("000001.SZ", { exchange: "XSHE", currency: "CNY", portfolios: ["main"] });
    const sh = hk("000001", { exchange: "SSE", assetCategory: "INDEX", currency: "CNY", watchlists: ["saved"] });
    const merged = mergeSuffixedListings([source, other, sz, sh])!;
    expect(merged.moved.get("0700.HK")).toBe("0700:XHKG");
    expect(merged.moved.get("000001.SZ")).toBe("000001:XSHE");
    const target = merged.saves.find((row) => row.metadata.ticker === "0700:XHKG")!;
    expect(target.metadata.positions).toEqual([lot, lot]);
    const replay = mergeSuffixedListings([target, source, other])!;
    expect(replay.saves.find((row) => row.metadata.ticker === "0700:XHKG")?.metadata.positions).toEqual([lot, lot]);
  });
});
