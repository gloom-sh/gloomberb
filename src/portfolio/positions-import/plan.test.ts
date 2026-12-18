import { describe, expect, setSystemTime, test } from "bun:test";
import counterPairs from "../../tickers/search/hk-counter-pairs.json";
import { AppPersistence } from "../../data/app-persistence";
import { hydrateTickerMetadata } from "../../tickers/metadata";
import { TickerRepository } from "../../data/ticker-repository";
import { createTestCliContext } from "../../test-support/cli-context";
import { importPositionsFileCommand } from "../../plugins/builtin/portfolio/portfolio-list/cli/import-positions";
import { lookUpFilePositions } from "../../plugins/builtin/portfolio/portfolio-list/positions-import/lookup";
import { createTestDataProvider, createTestQuote } from "../../test-support/data-provider";
import { createDefaultConfig } from "../../types/config";
import type { InstrumentSearchResult } from "../../types/instrument";
import type { Portfolio, TickerRecord } from "../../types/ticker";
import { createTestTicker } from "../../test-support/ticker";
import { parsePositionsFile } from "./parse";
import { positionsImportStatus } from "./describe";
import { brokerVenueCodes, chooseIsinListing, type IsinListingHints } from "./listing";
import { applyPositionsImportPlan, buildPositionsImportPlan, replaceRefusal, unmatchedListingKeys, type ImportSymbolResolution } from "./plan";

const NOW = new Date("2025-02-01T12:00:00Z");
const portfolio: Portfolio = { id: "main", name: "Main", currency: "USD" };

function lot(shares: number, avgCost: number, currency = "USD") {
  return { portfolio: "main", shares, avgCost, currency, broker: "manual" };
}

test("merge: the file sets its listings, keeps a holding's cost it gives none, and adds up two symbols of one listing", () => {
  const vti = createTestTicker("VTI", "Vanguard Total Stock Market ETF", { exchange: "NYSEARCA", portfolios: ["main"], positions: [lot(20, 210)] });
  const xom = createTestTicker("XOM", "Exxon Mobil", { exchange: "NYSE", portfolios: ["main"], positions: [lot(5, 100)] });
  const brk = createTestTicker("BRK-B", "Berkshire Hathaway", { exchange: "NYSE" });
  const file = parsePositionsFile("Symbol,Shares,Cost Basis\nVTI,30,\nBRK.B,4,1400\nBRK/B,1,500\nNOPE,3,30\n", NOW);
  const resolutions = new Map<string, ImportSymbolResolution>([
    ["VTI", { ticker: vti }],
    ["BRK.B", { ticker: brk, notes: ["BRK.B is BRK-B"] }],
    ["BRK-B", { ticker: brk }],
    ["NOPE", { error: "No ticker match found for \"NOPE\"." }],
  ]);
  const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [vti, xom], mode: "merge" });
  expect(plan.rows.map((row) => [row.ticker.metadata.ticker, row.shares, row.avgCost, row.heldShares, row.keptCost])).toEqual([
    ["VTI", 30, 210, 20, true],
    // 1,900 over 5 shares: BRK.B and BRK/B are the same listing.
    ["BRK-B", 5, 380, null, false],
  ]);
  expect(plan.skipped).toEqual([{ line: 5, label: "NOPE", reason: "No ticker match found for \"NOPE\".", kind: "lookup", symbol: "NOPE" }]);
  expect(plan.removed).toEqual([]);

  const applied = applyPositionsImportPlan(plan, { portfolioId: "main", config: createDefaultConfig("/tmp/x"), holdings: [vti, xom], current: (symbol) => symbol === "VTI" ? vti : undefined });
  expect(applied.tickers.map((ticker) => [ticker.metadata.ticker, ticker.metadata.portfolios, ticker.metadata.positions.map((position) => [position.shares, position.avgCost])]))
    .toEqual([["VTI", ["main"], [[30, 210]]], ["BRK-B", ["main"], [[5, 380]]]]);
  // The portfolio held positions already: its currency stays.
  expect(applied.config).toBeNull();
});

test("replace: holdings the file does not list go with their targets; a position without cost is saved without one", () => {
  const xom = createTestTicker("XOM", "Exxon Mobil", { exchange: "NYSE", portfolios: ["main"], positions: [lot(5, 100)] });
  const sap = createTestTicker("SAP", "SAP", { exchange: "XETRA", currency: "EUR" });
  const file = parsePositionsFile("Symbol,Shares,Purchase Date\nSAP,8,2021-06-01\n", NOW);
  const withTargets = { ...portfolio, targetWeights: { XOM: 40, SAP: 60 } };
  const config = { ...createDefaultConfig("/tmp/x"), portfolios: [withTargets] };
  const plan = buildPositionsImportPlan({ file, resolutions: new Map([["SAP", { ticker: sap }]]), portfolio: withTargets, holdings: [xom], mode: "replace" });
  expect(plan.removed.map((ticker) => ticker.metadata.ticker)).toEqual(["XOM"]);

  for (const changed of [undefined, { metadata: { ...xom.metadata, positions: [lot(10, 100)] } }]) {
    expect(() => applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings: [xom],
      current: (key) => key === "XOM" ? changed : undefined })).toThrow(/Preview/);
  }
  const applied = applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings: [xom], current: (key) => key === "XOM" ? xom : undefined });
  const [saved, removed] = applied.tickers;
  expect(saved!.metadata.positions).toEqual([{ portfolio: "main", shares: 8, currency: "EUR", broker: "manual", dateAcquired: "2021-06-01" }]);
  expect(removed!.metadata).toMatchObject({ ticker: "XOM", portfolios: [], positions: [] });
  expect(applied.config?.portfolios[0]?.targetWeights).toEqual({ SAP: 60 });
});

test("replace never removes a holding the file names on a row it skipped, and is refused while a stock or fund row failed", () => {
  const held = (symbol: string) => createTestTicker(symbol, symbol, { exchange: "NYSE", portfolios: ["main"], positions: [lot(5, 100)] });
  const [msft, brk, ko, spaxx, xom] = [held("MSFT"), held("BRK-B"), held("KO"), held("SPAXX"), held("XOM")];
  const aapl = createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ" });
  const holdings = [msft, brk, ko, spaxx, xom];
  const file = parsePositionsFile("Symbol,Quantity,Avg Cost\nAAPL,10,150\nMSFT,5,300\nBRK B,3,400\nKO,--,--\nSPAXX**,900,\n", NOW);
  const busy = new Map<string, ImportSymbolResolution>([["AAPL", { ticker: aapl }], ["MSFT", { error: "search was busy; import the file again" }]]);
  const plan = buildPositionsImportPlan({ file, resolutions: busy, portfolio, holdings, mode: "replace" });
  // MSFT failed to look up, BRK B is no ticker and KO has no share count: they stay, as does the cash the file lists.
  expect(plan.removed.map((ticker) => ticker.metadata.ticker)).toEqual(["XOM"]);
  expect(plan.kept.map((ticker) => ticker.metadata.ticker)).toEqual(["MSFT", "BRK-B", "KO", "SPAXX"]);
  expect(plan.replaceBlockers.map((row) => [row.label, row.kind])).toEqual([["MSFT", "lookup"], ["BRK B", "notSymbol"], ["KO", "noShares"]]);
  expect(replaceRefusal(plan)).toContain("3 of the file's positions could not be imported (MSFT, BRK B, KO)");
  expect(() => applyPositionsImportPlan(plan, { portfolioId: "main", config: createDefaultConfig("/tmp/x"), holdings, current: () => undefined }))
    .toThrow(/Replace needs every position/);

  // Cash is not a position a replace needs: it goes ahead, and the SPAXX holding stays.
  const cashOnly = parsePositionsFile("Symbol,Quantity,Avg Cost\nAAPL,10,150\nSPAXX**,900,\n", NOW);
  const clean = buildPositionsImportPlan({ file: cashOnly, resolutions: busy, portfolio, holdings, mode: "replace" });
  expect([replaceRefusal(clean), clean.kept.map((ticker) => ticker.metadata.ticker)]).toEqual([null, ["SPAXX"]]);
});

test("IBKR snapshots preserve legacy lots and cannot erase a partially known cost", () => {
  const held = (cost?: number) => ({ portfolio: "main", broker: "manual", shares: 4, avgCost: cost });
  const planFor = (positions: ReturnType<typeof held>[], shares: number, price: string) => {
    const ticker = createTestTicker("AAPL", "Apple", { portfolios: ["main"], positions });
    const file = parsePositionsFile([
      "CurrencyPrimary,Symbol,Position,CostBasisPrice,LevelOfDetail",
      `USD,AAPL,${shares},${price},SUMMARY`,
    ].join("\n"), NOW);
    expect(file.layout).toBe("ibkr");
    const plan = buildPositionsImportPlan({ file, resolutions: new Map([["AAPL", { ticker }]]),
      portfolio, holdings: [ticker], mode: "replace" });
    return { plan, apply: () => applyPositionsImportPlan(plan, {
      portfolioId: "main", config: createDefaultConfig(":memory:"), holdings: [ticker], current: () => ticker,
    }) };
  };
  expect(planFor([held(100), held(200)], 8, "150").apply().tickers).toEqual([]);
  expect(planFor([held(100), held()], 8, "").apply().tickers).toEqual([]);
  const changed = planFor([held(100), held()], 10, "");
  expect(changed.plan.replaceBlockers).toHaveLength(1);
  expect(changed.apply).toThrow();
});

test("resizing legacy lots keeps the listing currency and previews the purchase FX written on import", () => {
  const positions = [{ shares: 3, costFxRate: 0.8 }, { shares: 2, costFxRate: 0.9 }].map((lot) => ({
    ...lot, portfolio: "main", broker: "manual", avgCost: 100, costFxCurrency: "EUR",
  }));
  const ticker = createTestTicker("AAPL", "Apple", { currency: "USD", portfolios: ["main"], positions });
  for (const mode of ["merge", "replace"] as const) {
    for (const csv of ["Symbol,Shares\nAAPL,9", "Symbol,Shares,Currency\nAAPL,9,GBP", "Symbol,Shares,Currency\nAAPL,5,GBP"]) {
      const file = parsePositionsFile(csv, NOW);
      const plan = buildPositionsImportPlan({ file, resolutions: new Map([["AAPL", { ticker }]]),
        portfolio, holdings: [ticker], mode });
      const same = file.positions[0]!.shares === 5;
      expect(plan.rows[0]).toMatchObject({
        currency: "USD", avgCost: 100, keptCost: true, unchanged: same, costFxAction: same ? "keep" : "blend",
        costFx: same ? null : { rate: 0.84, currency: "EUR", source: "blended" },
      });
      const applied = applyPositionsImportPlan(plan, {
        portfolioId: "main", config: createDefaultConfig(":memory:"), holdings: [ticker], current: () => ticker,
      });
      if (same) expect(applied.tickers).toEqual([]);
      else expect(applied.tickers[0]!.metadata.positions).toEqual([{
        portfolio: "main", broker: "manual", shares: 9, avgCost: 100, currency: "USD",
        costFxRate: 0.84, costFxCurrency: "EUR", costFxSource: "blended",
      }]);
    }
  }
});

test("CLI dry runs show exactly the purchase FX saved by merge and replace", async () => {
  const config = { ...createDefaultConfig(":memory:"), portfolios: [portfolio] };
  const dataProvider = createTestDataProvider({
    search: async () => [],
    getQuote: async (symbol, exchange) => createTestQuote({ symbol, exchangeName: exchange, currency: "USD" }),
  });
  for (const mode of ["merge", "replace"] as const) {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const positions = [3, 2].map((shares, i) => ({
        portfolio: "main", broker: "manual", shares, avgCost: 100, costFxRate: i ? 0.9 : 0.8, costFxCurrency: "EUR",
      }));
      await store.saveTicker(createTestTicker("AAPL", "Apple", { currency: "USD", portfolios: ["main"], positions }));
      const original = await store.loadAllTickers();
      const run = async (shares: number, dryRun: boolean) => {
        const { context, printed } = createTestCliContext({ config, store, dataProvider }, { format: "json", dryRun });
        await importPositionsFileCommand({ path: "-", name: portfolio.name, mode }, context,
          async () => new TextEncoder().encode(`Symbol,Shares,Currency\nAAPL,${shares},GBP`));
        const { result, options } = printed[0]!;
        return { row: result.data.positions[0], text: options!.text!(result.data) };
      };
      for (const dryRun of [true, false]) {
        const same = await run(5, dryRun);
        expect(same.row).toMatchObject({ unchanged: true, costFxAction: "keep", costFxRate: null, costFxCurrency: null });
        expect(same.text).not.toContain("0.84 EUR per USD");
        expect(await store.loadAllTickers()).toEqual(original);
      }
      const preview = await run(9, true);
      expect(preview.row).toMatchObject({ status: "updated", currency: "USD", costFxAction: "blend", costFxRate: 0.84, costFxCurrency: "EUR" });
      expect(preview.text).toContain("0.84 EUR per USD");
      expect(await store.loadAllTickers()).toEqual(original);
      expect((await run(9, false)).row).toEqual(preview.row);
      expect((await store.loadAllTickers())[0]!.metadata.positions).toMatchObject([{
        shares: 9, currency: preview.row.currency, costFxRate: preview.row.costFxRate, costFxCurrency: preview.row.costFxCurrency,
      }]);
    } finally {
      persistence.close();
    }
  }
});

test("a trading currency without a replacement cost preserves partially costed foreign lots", () => {
  const positions = [
    { ...lot(4, 100, "EUR"), costFxRate: 1.1, costFxCurrency: "USD", costFxSource: "manual" as const },
    { portfolio: "main", shares: 4, currency: "EUR", broker: "manual" },
  ];
  const ticker = createTestTicker("AAPL", "Apple", { currency: "USD", portfolios: ["main"], positions });
  const original = structuredClone(positions);
  for (const mode of ["merge", "replace"] as const) {
    const file = parsePositionsFile("Symbol,Shares,Trading Currency\nAAPL,8,USD\n", NOW);
    const plan = buildPositionsImportPlan({ file, resolutions: new Map([["AAPL", { ticker }]]),
      portfolio, holdings: [ticker], mode });
    expect(plan.rows[0]).toMatchObject({ unchanged: true, costFxAction: "keep", currency: "EUR", keptCost: true });
    expect(applyPositionsImportPlan(plan, {
      portfolioId: "main", config: createDefaultConfig(":memory:"), holdings: [ticker], current: () => ticker,
    }).tickers).toEqual([]);
    expect(ticker.metadata.positions).toEqual(original);
  }
});

test("import JSON keeps the existing status for a no-op and reports it separately", async () => {
  const persistence = new AppPersistence(":memory:");
  try {
    const store = new TickerRepository(persistence.tickers);
    await store.saveTicker(createTestTicker("AAPL", "Apple", { portfolios: ["main"], positions: [lot(8, 100)] }));
    const config = { ...createDefaultConfig(":memory:"), portfolios: [portfolio] };
    const dataProvider = createTestDataProvider({
      search: async () => [],
      getQuote: async (symbol, exchange) => createTestQuote({ symbol, exchangeName: exchange, currency: "USD" }),
    });
    const { context, printed } = createTestCliContext({ config, store, dataProvider }, { format: "json", dryRun: true });
    await importPositionsFileCommand({ path: "-", name: portfolio.name, mode: "merge" }, context,
      async () => new TextEncoder().encode("Symbol,Shares,Avg Cost,Currency\nAAPL,8,100,USD\n"));
    expect(printed[0]?.result.data.positions[0]).toMatchObject({ status: "updated", unchanged: true });
  } finally {
    persistence.close();
  }
});

test("re-import preserves dated FX and original lots, and identifies a reset before writing", () => {
  const first = { ...lot(5, 301, "HKD"), dateAcquired: "2026-12-12", costFxRate: 0.905712345678912,
    costFxCurrency: "CNY", costFxSource: "manual" as const };
  const other = { ...first, shares: 7, costFxRate: 0.87, costFxSource: "close" as const, costFxDate: "2026-12-11" };
  const input = (lots: (typeof first | typeof other)[], row: string) => {
    const ticker = createTestTicker("0700", "Tencent", { exchange: "HKEX", currency: "HKD", portfolios: ["main"], positions: lots });
    const file = parsePositionsFile("Symbol,Shares,Avg Cost,Cost Currency,Purchase Date\n0700," + row + "\n", new Date("2026-12-17"));
    const plan = buildPositionsImportPlan({ file, resolutions: new Map([["0700", { ticker }]]),
      portfolio: { ...portfolio, currency: "CNY" }, holdings: [ticker], mode: "merge" });
    const result = applyPositionsImportPlan(plan, { portfolioId: "main", config: createDefaultConfig(":memory:"),
      holdings: [ticker], current: () => ticker });
    return { row: plan.rows[0]!, writes: result.tickers };
  };
  expect(input([first], "5,301,HKD,2026-12-12").writes).toEqual([]);
  const repeat = input([first, other], "12,301,HKD,2026-12-12");
  expect(repeat.writes).toEqual([]);
  expect(positionsImportStatus(repeat.row)).toBe("unchanged");
  const resized = input([other], "9,301,HKD,2026-12-12");
  expect(resized.writes[0]!.metadata.positions).toEqual([{ ...other, shares: 9 }]);
  expect(input([first], "8,,,").writes[0]!.metadata.positions).toEqual([{ ...first, shares: 8 }]);
  const moved = input([first], "5,301,HKD,2026-12-15");
  expect(moved.row.costFxAction).toBe("reset");
  expect(moved.writes[0]!.metadata.positions[0]!.costFxRate).toBeUndefined();
  const changed = input([first], "5,35,USD,");
  expect(changed.row.costFxAction).toBe("reset");
  expect(changed.writes[0]!.metadata.positions[0]!.costFxRate).toBeUndefined();
  const merged = input([first, other], "10,301,HKD,");
  expect(merged.row.costFxAction).toBe("blend");
  expect(merged.writes[0]!.metadata.positions[0]!.costFxSource).toBe("blended");
});

test("a mixed import writes only the changed holding and preserves other purchase rates", () => {
  const first = { ...lot(5, 300, "HKD"), dateAcquired: "2026-12-12", costFxCurrency: "CNY",
    costFxRate: 0.91, costFxSource: "manual" as const };
  const second = { ...first, shares: 7, costFxRate: 0.87, costFxSource: "close" as const, costFxDate: "2026-12-11" };
  const holdings = [
    createTestTicker("0700", "Tencent", { currency: "HKD", portfolios: ["main"], positions: [first, second] }),
    createTestTicker("1810", "Xiaomi", { currency: "HKD", portfolios: ["main"], positions: [first] }),
  ];
  const resolutions = new Map(holdings.map((ticker) => [ticker.metadata.ticker, { ticker }]));
  const file = parsePositionsFile([
    "Symbol,Shares,Avg Cost,Cost Currency,Purchase Date",
    "0700,12,300,HKD,2026-12-12",
    "1810,9,300,HKD,2026-12-12",
  ].join("\n"), new Date("2026-12-17"));
  for (const mode of ["merge", "replace"] as const) {
    const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings, mode });
    const applied = applyPositionsImportPlan(plan, {
      portfolioId: "main", config: createDefaultConfig(":memory:"), holdings,
      current: (key) => resolutions.get(key)?.ticker,
    });
    expect(applied.tickers.map((ticker) => ticker.metadata.ticker)).toEqual(["1810"]);
    expect(applied.tickers[0]!.metadata.positions).toEqual([{ ...first, shares: 9 }]);
  }
});

test("merge says what it does to a holding: lots made one, a new cost, or nothing", () => {
  const lots = createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ", portfolios: ["main"], positions: [lot(20, 100), lot(15, 200)] });
  const one = createTestTicker("MSFT", "Microsoft", { exchange: "NASDAQ", portfolios: ["main"], positions: [lot(5, 300)] });
  const same = createTestTicker("KO", "Coca-Cola", { exchange: "NYSE", portfolios: ["main"], positions: [lot(60, 50)] });
  const file = parsePositionsFile("Symbol,Quantity,Avg Cost\nAAPL,35,150\nMSFT,5,310\nKO,60,50\n", NOW);
  const resolutions = new Map<string, ImportSymbolResolution>([["AAPL", { ticker: lots }], ["MSFT", { ticker: one }], ["KO", { ticker: same }]]);
  const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [lots, one, same], mode: "merge" });
  expect(plan.rows.map((row) => [row.ticker.metadata.ticker, positionsImportStatus(row), row.notes])).toEqual([
    ["AAPL", "2 lots → 1", []],
    ["MSFT", "new cost", []],
    ["KO", "unchanged", []],
  ]);
});

describe("the listing of a position named by ISIN", () => {
  const WORLD = "IE00B4L5Y983";
  const listing = (symbol: string, exchange: string, currency: string, extra: Partial<InstrumentSearchResult> = {}): InstrumentSearchResult => ({
    providerId: "test", symbol, name: "iShares Core MSCI World UCITS ETF", exchange, type: "ETF", currency, ...extra,
  });
  const world = [listing("IWDA", "AMS", "USD"), listing("EUNL", "XETRA", "EUR"), listing("SWDA", "LSE", "GBp"), listing("IWDA", "LSE", "USD")];
  const hints = (given: Partial<IsinListingHints>): IsinListingHints => ({ exchange: null, listingCurrency: null, costCurrency: null, ticker: null, ...given });
  const picked = (result: ReturnType<typeof chooseIsinListing>) => result.kind === "listing" ? `${result.result.symbol}:${result.result.exchange}` : result;

  test("NYSE voting shares keep their class even when the class letter is a foreign suffix", () => {
    const choose = (symbol: string, ticker: string, exchange = "NYSE") =>
      chooseIsinListing("US5797802064", [listing(symbol, exchange, "USD")], hints({ exchange: "NYSE", ticker })).kind;
    expect(choose("MKC.V", "MKC.V")).toBe("listing");
    expect(choose("MKC.V", "MKC-V")).toBe("listing");
    expect(choose("MKC-V", "MKC.V:NYSE")).toBe("listing");
    expect(choose("MKC", "MKC.V")).toBe("none");
    expect(choose("MKC.V", "MKC.V:TSXV")).toBe("none");
    expect(choose("MKC.V", "MKC.V", "TSXV")).toBe("none");
    expect(choose("MKC.HK", "MKC.HK")).toBe("none");
  });

  const TENCENT = "KYG875721634";

  test("a verified HKEX counter uses its unique saved key and keeps other portfolios intact", async () => {
    const file = parsePositionsFile("ISIN,Quantity,Trading Currency,Exchange\nKYG875721634,9,HKD,HKEX", NOW);
    const dataProvider = createTestDataProvider({
      search: async () => [listing("80700", "HKEX", "CNY"), listing("0700", "HKEX", "HKD")],
    });
    const other = { ...lot(13, 30, "HKD"), portfolio: "other" };
    for (const conflict of [null, "duplicate", "isin", "currency"]) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(createTestTicker("00700", "Tencent", {
          exchange: "HKEX", currency: conflict === "currency" ? "CNY" : "HKD", isin: conflict === "isin" ? WORLD : TENCENT,
          portfolios: ["main", "other"], positions: [lot(3, 100, "HKD"), other],
        }));
        await store.saveTicker(createTestTicker("80700", "Tencent RMB", {
          exchange: "HKEX", currency: "CNY", isin: TENCENT, portfolios: ["other"], positions: [{ ...other, currency: "CNY" }],
        }));
        if (conflict === "duplicate") await store.saveTicker(createTestTicker("0700", "Tencent", {
          exchange: "HKEX", currency: "HKD", isin: TENCENT,
        }));
        const before = await store.loadAllTickers();
        const current = new Map(before.map((ticker) => [ticker.metadata.ticker, ticker]));
        const { resolutions, unsaved } = await lookUpFilePositions(file.positions, { store, tickers: current, dataProvider });
        expect(unsaved.size).toBe(0);
        for (const mode of ["merge", "replace"] as const) {
          const holdings = [current.get("00700")!];
          const plan = buildPositionsImportPlan({ file, resolutions, holdings, portfolio, mode });
          const apply = () => applyPositionsImportPlan(plan, {
            portfolioId: "main", config: createDefaultConfig(":memory:"), holdings, current: (key) => current.get(key),
          });
          if (conflict) {
            expect(plan.rows).toHaveLength(0);
            if (mode === "replace") expect(apply).toThrow(/Replace needs/);
            else expect(apply().tickers).toHaveLength(0);
          } else {
            expect(plan.removed).toHaveLength(0);
            expect(apply().tickers).toMatchObject([{ metadata: {
              ticker: "00700", positions: [other, { portfolio: "main", shares: 9, avgCost: 100, currency: "HKD" }],
            } }]);
          }
        }
        expect(await store.loadAllTickers()).toEqual(before);
      } finally {
        persistence.close();
      }
    }
  });

  test("an unreadable saved exchange only blocks a possible owner of the imported counter", async () => {
    const file = parsePositionsFile("ISIN,Quantity,Trading Currency,Exchange\nKYG875721634,9,HKD,HKEX", NOW);
    const dataProvider = createTestDataProvider({ search: async () => [listing("0700", "HKEX", "HKD")] });
    for (const ticker of ["OTHER", "00700:NYSE", "00700", "0700"]) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker({ metadata: hydrateTickerMetadata({ ticker, exchange: 42 }) });
        const before = await store.loadAllTickers();
        const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
        if (ticker === "0700" || ticker === "00700") {
          expect(resolutions.get(TENCENT)).toHaveProperty("error");
        } else {
          expect(resolutions.get(TENCENT)).toMatchObject({ ticker: { metadata: { ticker: "0700" } } });
        }
        expect(await store.loadAllTickers()).toEqual(before);
      } finally {
        persistence.close();
      }
    }
  });

  test("a SMART-routed Flex summary reconciles with its HKEX lot in merge and replace", async () => {
    const file = parsePositionsFile([
      "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail",
      `A,00700,KYG875721634,7,HKD,SMART,SUMMARY`,
      `A,700,KYG875721634,7,HKD,HKEX,LOT`,
    ].join("\n"), NOW);
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const dataProvider = createTestDataProvider({
        search: async () => [listing("0700", "HKEX", "HKD", { name: "Tencent", type: "STK" })],
      });
      const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
      for (const mode of ["merge", "replace"] as const) {
        const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [], mode });
        expect(plan.rows).toMatchObject([{ shares: 7, ticker: { metadata: { ticker: "0700", exchange: "HKEX" } } }]);
        expect(plan.skipped).toEqual([]);
        const applied = applyPositionsImportPlan(plan, {
          portfolioId: "main", config: createDefaultConfig(":memory:"), holdings: [], current: () => undefined,
        });
        expect(applied.tickers[0]?.metadata.positions).toMatchObject([{ portfolio: "main", shares: 7, currency: "HKD" }]);
      }
    } finally {
      persistence.close();
    }
  });

  test("symbol-only imports check the verified counter ISIN on the saved key and its padded alias", async () => {
    const file = parsePositionsFile("Symbol,Shares,Exchange,Trading Currency\n700,9,HKEX,HKD", NOW);
    setSystemTime(new Date(counterPairs.asOf + "T12:00:00+08:00"));
    try {
      for (const key of ["00700", "0700"]) {
        const persistence = new AppPersistence(":memory:");
        try {
          const store = new TickerRepository(persistence.tickers);
          for (const [isin, liveIsin] of [
            [WORLD, ""], [TENCENT, ""], ["", ""], ["", TENCENT], ["", "US0378331005"],
          ] as const) {
            const dataProvider = createTestDataProvider({
              search: async () => [
                listing("80700", "HKEX", "CNY", { name: "Tencent", companyId: "isin:US0378331005" }),
                listing("0700", "HKEX", "HKD", { name: "Tencent", companyId: liveIsin ? `isin:${liveIsin}` : undefined }),
              ],
              getQuote: async () => createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "HKD", name: "Tencent" }),
            });
            await store.saveTicker(createTestTicker(key, "Tencent", {
              exchange: "HKEX", currency: "HKD", isin, portfolios: ["main"], positions: [lot(3, 100, "HKD")],
            }));
            const holdings = await store.loadAllTickers();
            const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
            for (const mode of ["merge", "replace"] as const) {
              const plan = buildPositionsImportPlan({ file, resolutions, holdings, portfolio, mode });
              if (isin === WORLD || liveIsin === "US0378331005") {
                expect(plan.rows).toHaveLength(0);
                expect(plan.replaceBlockers).toHaveLength(1);
                const apply = () => applyPositionsImportPlan(plan, {
                  portfolioId: "main", config: createDefaultConfig(":memory:"), holdings, current: () => holdings[0],
                });
                if (mode === "replace") expect(apply).toThrow(/Replace needs/);
                else expect(apply().tickers).toHaveLength(0);
              } else {
                expect(plan.rows).toMatchObject([{ shares: 9, ticker: { metadata: { ticker: key } } }]);
              }
            }
            expect(await store.loadAllTickers()).toEqual(holdings);
          }
        } finally {
          persistence.close();
        }
      }
    } finally {
      setSystemTime();
    }
  });

  test("Hong Kong alias keys stay owners when verified, and an unverified alias is never duplicated or replaced", async () => {
    const file = parsePositionsFile("Symbol,Shares,Exchange,Currency\n700,8,HKEX,HKD", NOW);
    const dataProvider = createTestDataProvider({
      search: async () => [listing("0700", "HKEX", "HKD", { name: "Tencent" })],
      getQuote: async () => createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "HKD", name: "Tencent" }),
    });
    for (const [key, exchange, accepted, resultingExchange] of [
      ["0700.HK", "HKEX", true, "HKEX"],
      ["HK.00700", "HKEX", true, "HKEX"],
      ["00700.HK", undefined, true, "HKEX"],
      ["700", "HKEX", true, "HKEX"],
      ["0700.HK", "NYSE", false, "NYSE"],
      ["0700", "", false, null],
      ["0700", "SMART", false, null],
      ["00700", "SMART", false, null],
      ["00700", undefined, false, null],
      ["700", undefined, false, null],
    ] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(createTestTicker(key, "Tencent", {
          exchange: exchange as string, currency: "HKD", assetCategory: "EQUITY",
          portfolios: ["main"], positions: [lot(5, 100, "HKD")],
        }));
        const before = await store.loadAllTickers();
        const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
        const resolution = resolutions.get(file.positions[0]!.lookupSymbol);
        if (!accepted) {
          expect(resolution, key).toHaveProperty("error");
          const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: before, mode: "replace" });
          expect(plan.rows).toHaveLength(0);
          expect(replaceRefusal(plan)).toContain("Replace needs");
          expect(await store.loadAllTickers()).toEqual(before);
          continue;
        }
        expect(resolution, key).toMatchObject({ ticker: { metadata: { ticker: key, exchange: resultingExchange } } });
        const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: before, mode: "replace" });
        expect(plan.rows.map((row) => [row.ticker.metadata.ticker, row.ticker.metadata.exchange, row.shares])).toEqual([[key, resultingExchange, 8]]);
        expect(plan.removed).toHaveLength(0);
        const current = new Map(before.map((ticker) => [ticker.metadata.ticker, ticker]));
        const applied = applyPositionsImportPlan(plan, {
          portfolioId: "main", config: createDefaultConfig(":memory:"), holdings: before, current: (symbol) => current.get(symbol),
        });
        expect(applied.tickers).toMatchObject([{ metadata: { ticker: key, exchange: resultingExchange, positions: [{ shares: 8 }] } }]);
        expect(await store.loadTicker("0700")).toBeNull();
      } finally {
        persistence.close();
      }
    }
  });

  test("CLI import preserves a verified numeric suffix and refuses conflicting live evidence before saving", async () => {
    setSystemTime(new Date(counterPairs.asOf + "T12:00:00+08:00"));
    try {
      for (const mode of ["merge", "replace"] as const) {
        const persistence = new AppPersistence(":memory:");
        try {
          const store = new TickerRepository(persistence.tickers);
          const other = { ...lot(2, 90, "HKD"), portfolio: "other" };
          const held = { ...lot(3, 100, "HKD"), costFxRate: 0.13, costFxCurrency: "USD" };
          await store.saveTicker(createTestTicker("00700.HK", "Tencent", {
            exchange: "HKEX", currency: "HKD", portfolios: ["main", "other"], positions: [other, held],
          }));
          const before = await store.loadAllTickers();
          const config = { ...createDefaultConfig(":memory:"), portfolios: [portfolio] };
          const run = async (isin: string) => {
            const dataProvider = createTestDataProvider({
              search: async () => [listing("0700", "HKEX", "HKD", { name: "Tencent", companyId: `isin:${isin}` })],
              getQuote: async () => createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "HKD", name: "Tencent" }),
            });
            const { context } = createTestCliContext({ config, store, dataProvider }, { format: "json" });
            await importPositionsFileCommand({ path: "-", name: portfolio.name, mode }, context,
              async () => new TextEncoder().encode("Symbol,Shares,Exchange,Trading Currency\n700,9,HKEX,HKD"));
          };
          await expect(run("US0378331005")).rejects.toThrow(/None of the positions/);
          expect(await store.loadAllTickers()).toEqual(before);
          await run(TENCENT);
          expect(await store.loadAllTickers()).toMatchObject([{ metadata: {
            ticker: "00700.HK", positions: [other, { ...held, shares: 9 }],
          } }]);
        } finally {
          persistence.close();
        }
      }
    } finally {
      setSystemTime();
    }
  });

  test("an unverified numeric HKEX alias still conflicts when another verified owner exists", async () => {
    const file = parsePositionsFile("Symbol,Shares,Exchange,Currency\n700,8,HKEX,HKD", NOW);
    const dataProvider = createTestDataProvider({
      search: async () => [listing("0700", "HKEX", "HKD", { name: "Tencent" })],
      getQuote: async () => createTestQuote({ symbol: "0700", exchangeName: "HKEX", currency: "HKD", name: "Tencent" }),
    });
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(createTestTicker("0700.HK", "Tencent", {
        exchange: "HKEX", currency: "HKD", assetCategory: "EQUITY", portfolios: ["main"], positions: [lot(5, 100, "HKD")],
      }));
      await store.saveTicker(createTestTicker("00700", "Unverified numeric namesake", {
        exchange: undefined as unknown as string, currency: "USD", assetCategory: "EQUITY", portfolios: ["main"], positions: [lot(2, 10, "USD")],
      }));
      const before = await store.loadAllTickers();
      const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
      expect(resolutions.get(file.positions[0]!.lookupSymbol)).toHaveProperty("error");
      const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: before, mode: "replace" });
      expect(plan.rows).toHaveLength(0);
      expect(replaceRefusal(plan)).toContain("Replace needs");
      expect(await store.loadAllTickers()).toEqual(before);
    } finally {
      persistence.close();
    }
  });

  test("Replace removes an unrelated holding with malformed venue metadata without touching its venue", () => {
    const aapl = createTestTicker("AAPL", "Apple", { exchange: "NASDAQ", currency: "USD", assetCategory: "EQUITY", portfolios: ["main"], positions: [lot(5, 100)] });
    const other = { metadata: hydrateTickerMetadata({
      ticker: "OTHER", name: "Other", exchange: 42 as unknown as string, currency: "USD", assetCategory: "EQUITY",
      portfolios: ["main"], positions: [lot(2, 10)], watchlists: [], custom: {}, tags: [], broker_contracts: [],
    }) };
    const file = parsePositionsFile("Symbol,Shares,Avg Cost,Exchange,Currency\nAAPL,8,150,NASDAQ,USD", NOW);
    const plan = buildPositionsImportPlan({
      file, resolutions: new Map([["AAPL", { ticker: aapl }]]), portfolio, holdings: [aapl, other], mode: "replace",
    });
    expect(plan.rows.map((row) => [row.ticker.metadata.ticker, row.shares])).toEqual([["AAPL", 8]]);
    expect(plan.removed.map((ticker) => ticker.metadata.ticker)).toEqual(["OTHER"]);
    expect(replaceRefusal(plan)).toBeNull();
    const applied = applyPositionsImportPlan(plan, {
      portfolioId: "main", config: createDefaultConfig(":memory:"), holdings: [aapl, other],
      current: (key) => key === "AAPL" ? aapl : key === "OTHER" ? other : undefined,
    });
    expect(applied.tickers.map((ticker) => ticker.metadata.ticker)).toEqual(["AAPL", "OTHER"]);
    expect(applied.tickers[0]!.metadata.positions).toMatchObject([{ shares: 8 }]);
    expect(applied.tickers[1]!.metadata.exchange).toBe(42);
    expect(applied.tickers[1]!.metadata.portfolios).toEqual([]);
    expect(applied.tickers[1]!.metadata.positions).toEqual([]);
    const changed = { metadata: hydrateTickerMetadata({ ...other.metadata, exchange: 43 }) };
    expect(() => applyPositionsImportPlan(plan, {
      portfolioId: "main", config: createDefaultConfig(":memory:"), holdings: [aapl, changed],
      current: (key) => key === "AAPL" ? aapl : changed,
    })).toThrow(/Preview the file again/);
  });

  test("CLI replace survives an unrelated malformed venue in preview and reports its removal", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const config = { ...createDefaultConfig(":memory:"), portfolios: [portfolio] };
      const store = new TickerRepository(persistence.tickers);
      const aapl = createTestTicker("AAPL", "Apple", {
        exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [lot(5, 100)],
      });
      const other = { metadata: hydrateTickerMetadata({
        ticker: "OTHER", name: "Other", exchange: 42, currency: "USD", portfolios: ["main"], positions: [lot(2, 10)],
      }) };
      await store.saveTicker(aapl);
      await store.saveTicker(other);
      const original = await store.loadAllTickers();
      const dataProvider = createTestDataProvider({
        getQuote: async (symbol, exchange) => createTestQuote({ symbol, exchangeName: exchange, currency: "USD" }),
      });
      const run = async (dryRun: boolean) => {
        const { context, printed } = createTestCliContext({ config, store, dataProvider }, { format: "json", dryRun });
        await importPositionsFileCommand({ path: "-", name: portfolio.name, mode: "replace" }, context,
          async () => new TextEncoder().encode("Symbol,Shares,Currency\nAAPL,8,USD\n"));
        return printed[0]!;
      };
      const preview = await run(true);
      expect(preview.result.data.removed).toEqual([{ listing: "OTHER", symbol: "OTHER", exchange: null, name: "Other" }]);
      expect(await store.loadAllTickers()).toEqual(original);
      const write = await run(false);
      expect(write.result.data.positions).toMatchObject([{ symbol: "AAPL", shares: 8 }]);
      expect(write.result.data.removed).toEqual(preview.result.data.removed);
      const saved = await store.loadAllTickers();
      expect(saved.find((ticker) => ticker.metadata.ticker === "AAPL")!.metadata.positions).toMatchObject([{ shares: 8 }]);
      expect(saved.find((ticker) => ticker.metadata.ticker === "OTHER")!.metadata).toMatchObject({
        exchange: 42, portfolios: [], positions: [],
      });
    } finally {
      persistence.close();
    }
  });

  test.each(["single", "repeated"])("Flex keeps both SAP venues and guards replacement with a %s header", async (layout) => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(createTestTicker("SAP:TRADEGATE", "SAP", {
        exchange: "TRADEGATE", currency: "EUR", isin: "DE0007164600", portfolios: ["main"], positions: [lot(6, 100, "EUR")],
      }));
      const holdings = await store.loadAllTickers();
      const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
      const file = parsePositionsFile([
        header, "A,SAP,DE0007164600,7,EUR,XETRA,SUMMARY",
        ...(layout === "repeated" ? [header] : []), "A,SAP,DE0007164600,3,EUR,TRADEGATE,LOT",
      ].join("\n"), NOW);
      const xetra = listing("SAP", "XETRA", "EUR");
      const tradegate = listing("SAP", "TRADEGATE", "EUR");
      for (const rows of [[xetra, tradegate], [tradegate, xetra], [xetra]]) {
        const dataProvider = createTestDataProvider({ search: async () => rows });
        const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
        for (const mode of ["merge", "replace"] as const) {
          const plan = buildPositionsImportPlan({ file, resolutions, holdings, portfolio, mode });
          if (rows.length === 1) {
            expect(plan.rows).toHaveLength(0);
            expect(plan.replaceBlockers).toHaveLength(2);
            if (mode === "replace") expect(() => applyPositionsImportPlan(plan, {
              portfolioId: "main", config: createDefaultConfig(":memory:"), holdings, current: () => holdings[0],
            })).toThrow(/Replace needs/);
          } else {
            expect(plan.rows.map((row) => [row.ticker.metadata.exchange, row.shares])).toEqual([["XETRA", 7], ["TRADEGATE", 3]]);
            expect(plan.removed).toEqual([]);
          }
        }
      }
      const malformed = parsePositionsFile([
        header, "A,SAP,DE0007164600,,EUR,TRADEGATE,SUMMARY", "A,SAP,DE0007164600,3,EUR,TRADEGATE,LOT",
      ].join("\n"), NOW);
      const dataProvider = createTestDataProvider({ search: async () => [tradegate] });
      const { resolutions } = await lookUpFilePositions(malformed.positions, { store, dataProvider });
      const plan = buildPositionsImportPlan({ file: malformed, resolutions, holdings, portfolio, mode: "replace" });
      expect(plan.rows.map((row) => row.shares)).toEqual([3]);
      expect(replaceRefusal(plan)).toContain("Replace needs");
      expect(await store.loadAllTickers()).toEqual(holdings);
    } finally {
      persistence.close();
    }
  });

  test("an ISIN override must identify the same counter as every explicit field", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const hkd = listing("0700", "HKEX", "HKD");
      const cny = listing("80700", "HKEX", "CNY");
      const file = parsePositionsFile([
        "ISIN,Symbol,Exchange,Price,Price Currency,Avg Cost,Cost Currency,Shares",
        [TENCENT, "80700", "HKEX", 293, "CNY", 35, "USD", 8].join(","),
      ].join("\n"), NOW);
      const lookup = async (rows: InstrumentSearchResult[], pin?: string) => {
        const dataProvider = createTestDataProvider({ search: async () => rows });
        const { resolutions } = await lookUpFilePositions(file.positions, {
          store, dataProvider, listings: pin ? new Map([[TENCENT, pin]]) : undefined,
        });
        return buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [], mode: "replace" });
      };
      for (const plan of [
        await lookup([hkd]), await lookup([cny, hkd], "0700:HKEX"),
        await lookup([cny], "1810:HKEX"), await lookup([]),
        await lookup([{ ...cny, companyId: "isin:US0378331005" }]),
      ]) {
        expect(plan.rows).toHaveLength(0);
        expect(replaceRefusal(plan)).toBeTruthy();
      }
      const good = await lookup([hkd, cny], "80700:XHKG");
      expect(good.rows[0]).toMatchObject({ currency: "USD", ticker: { metadata: { ticker: "80700", currency: "CNY" } } });
      const changed = createTestTicker("80700", "Changed", { exchange: "HKEX", currency: "HKD" });
      expect(() => applyPositionsImportPlan(good, {
        portfolioId: "main", config: createDefaultConfig(":memory:"), holdings: [], current: () => changed,
      })).toThrow(/changed/);
      expect(await store.loadAllTickers()).toEqual([]);
      await store.saveTicker(createTestTicker("80700", "Other security", {
        exchange: "HKEX", currency: "CNY", isin: "US0378331005",
      }));
      expect((await lookup([cny])).rows).toHaveLength(0);
    } finally {
      persistence.close();
    }
  });

  test("a cost currency cannot choose a counter or override conflicting listing evidence", () => {
    const rows = [listing("0700", "HKEX", "HKD"), listing("80700", "HKEX", "CNY")];
    expect(chooseIsinListing(TENCENT, rows.slice(0, 1), hints({ exchange: "HKEX", costCurrency: "CNY" })).kind).toBe("choose");
    expect(chooseIsinListing(TENCENT, rows, hints({ costCurrency: "CNY" })).kind).toBe("choose");
    expect(chooseIsinListing(TENCENT, rows, hints({ exchange: "NYSE" })).kind).toBe("none");
    expect(chooseIsinListing(TENCENT, rows, hints({ ticker: "0700", listingCurrency: "CNY" })).kind).toBe("none");
    for (const ticker of ["00700.HK", "HK.00700", "700:SEHK"]) {
      expect(picked(chooseIsinListing(TENCENT, rows, hints({ ticker, listingCurrency: "HKD" })))).toBe("0700:HKEX");
    }
  });

  test("the venue the file names, by a broker's own code or name; a venue no listing is on stands for the next", () => {
    expect(brokerVenueCodes("EAM")).toEqual(["AMS"]);
    expect(brokerVenueCodes("NDQ")).toEqual(["NASDAQ"]);
    expect(brokerVenueCodes("Börse Stuttgart")).toEqual(["XSTU", "XETRA", "FWB2"]);
    expect(brokerVenueCodes("NASDAQ GS")).toEqual(["NASDAQ"]);
    expect(brokerVenueCodes("Mars")).toEqual([]);

    const amsterdam = chooseIsinListing(WORLD, world, hints({ exchange: "EAM" }));
    expect(picked(amsterdam)).toBe("IWDA:AMS");
    expect(amsterdam.kind === "listing" && amsterdam.note).toBe("from ISIN IE00B4L5Y983, on Euronext Amsterdam, as the file says (4 listings)");
    const tradegate = chooseIsinListing(WORLD, world, hints({ exchange: "Tradegate" }));
    expect(picked(tradegate)).toBe("EUNL:XETRA");
    expect(tradegate.kind === "listing" && tradegate.note).toContain("on Xetra for the file's Tradegate");
    // Two lines on one venue: the listing currency tells them apart.
    expect(picked(chooseIsinListing(WORLD, world, hints({ exchange: "London Stock Exchange", listingCurrency: "GBP" })))).toBe("SWDA:LSE");
  });

  test("else the ticker, the listing's currency, the cost's currency, the home listing; else a choice, never a guess", () => {
    expect(picked(chooseIsinListing(WORLD, world, hints({ ticker: "SWDA" })))).toBe("SWDA:LSE");
    expect(picked(chooseIsinListing(WORLD, world, hints({ listingCurrency: "EUR" })))).toBe("EUNL:XETRA");
    // Pence are the pound's: a cost in GBP is the London line in GBp.
    expect(picked(chooseIsinListing(WORLD, world, hints({ costCurrency: "GBP" })))).toBe("SWDA:LSE");
    const usd = chooseIsinListing(WORLD, world, hints({ listingCurrency: "USD" }));
    expect(usd.kind === "choose" && [usd.reason, usd.results.map((row) => row.exchange)]).toEqual(["2 listings in USD: choose one", ["AMS", "LSE"]]);
    const none = chooseIsinListing(WORLD, world, hints({}));
    expect(none.kind === "choose" && none.reason).toBe("4 listings for ISIN IE00B4L5Y983: choose one");

    // A company's home listing when the file says nothing; a US over-the-counter copy only when the file names that market.
    const apple = [
      listing("AAPL", "NASDAQ", "USD", { homeListing: true }), listing("APC", "XETRA", "EUR"), listing("AAPL", "OTC", "USD"),
    ];
    expect(picked(chooseIsinListing("US0378331005", apple, hints({})))).toBe("AAPL:NASDAQ");
    expect(picked(chooseIsinListing("US0378331005", apple, hints({ exchange: "Tradegate", costCurrency: "EUR" })))).toBe("APC:XETRA");
    // The one listing search knows needs no note.
    expect(chooseIsinListing("FR0000120271", [listing("TTE", "EPA", "EUR")], hints({}))).toMatchObject({ kind: "listing", note: null });
    expect(chooseIsinListing("FR0000120271", [], hints({}))).toEqual({ kind: "none" });
  });

  test("a position waiting on its listing is skipped until one is picked, and a replace keeps the holding its ISIN names", () => {
    const iwda = createTestTicker("IWDA", "iShares Core MSCI World", { exchange: "AMS", currency: "USD", isin: WORLD });
    const eunl = createTestTicker("EUNL", "iShares Core MSCI World", { exchange: "XETRA", currency: "EUR", isin: WORLD });
    const sap = createTestTicker("SAP", "SAP SE", { exchange: "XETRA", currency: "EUR" });
    const file = parsePositionsFile("Bezeichnung;ISIN;Stück;Kaufkurs in EUR\niShares Core MSCI World;IE00B4L5Y983;10;80,10\nSAP SE;DE0007164600;5;118,45\n", NOW);
    const resolutions = new Map<string, ImportSymbolResolution>([
      [WORLD, { choices: [{ ticker: iwda, detail: "Euronext Amsterdam · USD" }, { ticker: eunl, detail: "Xetra · EUR" }], reason: "2 listings for ISIN IE00B4L5Y983: choose one" }],
      ["DE0007164600", { ticker: sap }],
    ]);
    const open = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [], mode: "merge" });
    expect(open.rows.map((row) => row.ticker.metadata.ticker)).toEqual(["SAP"]);
    expect(open.choices.map((choice) => [choice.key, choice.label, choice.shares, choice.picked])).toEqual([[WORLD, WORLD, 10, undefined]]);
    expect(open.skipped.map((row) => [row.label, row.kind, row.reason])).toEqual([[WORLD, "choose", "2 listings for ISIN IE00B4L5Y983: choose one"]]);

    const chosen = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [], mode: "merge", picks: new Map([[WORLD, eunl]]) });
    expect(chosen.rows.map((row) => [row.ticker.metadata.ticker, row.shares, row.avgCost, row.currency])).toEqual([["EUNL", 10, 80.1, "EUR"], ["SAP", 5, 118.45, "EUR"]]);
    expect(chosen.choices[0]!.picked).toBe(eunl);
    const left = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [], mode: "merge", picks: new Map([[WORLD, null]]) });
    expect(left.skipped.map((row) => row.reason)).toEqual(["no listing chosen"]);

    // Replacing a portfolio that holds the fund under another line keeps it while its listing is not chosen.
    const held = createTestTicker("SWDA", "iShares Core MSCI World", { exchange: "LSE", currency: "GBp", isin: WORLD, portfolios: ["main"], positions: [lot(3, 70, "GBP")] });
    const replace = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [held], mode: "replace" });
    expect([replace.kept.map((ticker) => ticker.metadata.ticker), replace.removed]).toEqual([["SWDA"], []]);
    expect(replaceRefusal(replace)).toBe("Replace needs every position in the file, and 1 of the file's positions could not be imported (IE00B4L5Y983). Merge instead, or choose its listing.");
    // Skipped on purpose, it still blocks a replace, which then asks for a listing rather than a choice already made.
    const skippedIt = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [held], mode: "replace", picks: new Map([[WORLD, null]]) });
    expect(skippedIt.skipped.map((row) => [row.kind, row.reason])).toEqual([["skipChoice", "no listing chosen"]]);
    expect(replaceRefusal(skippedIt)).toBe("Replace needs every position in the file, and 1 of the file's positions could not be imported (IE00B4L5Y983). Merge instead, or choose a listing for it rather than skip it.");
  });

  test("a broker's HK and SG holdings resolve on the named exchange and keep their cost currency in the preview", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const file = parsePositionsFile([
        "Symbol,Quantity,Diluted Cost,Currency",
        "700,25,320,HKD",
        "D05.SG,20,31.25,SGD",
        "7203.T,100,2150,JPY",
        "US.AAPL250117C00200000,1,1.3,USD",
      ].join("\n"), NOW);
      const listed = [listing("0700", "HKEX", "HKD"), listing("D05", "SGX", "SGD"), listing("7203", "JPX", "JPY")];
      const dataProvider = createTestDataProvider({
        search: async (query) => listed.filter((row) => row.symbol === query.toUpperCase()),
        getQuote: async (symbol, exchange) => createTestQuote({ symbol, listingExchangeName: exchange, currency: listed.find((row) => row.symbol === symbol)?.currency }),
      });
      const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
      const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [], mode: "merge" });
      expect(plan.rows.map((row) => [row.ticker.metadata.exchange, row.shares, row.avgCost, row.currency])).toEqual([
        ["HKEX", 25, 320, "HKD"], ["SGX", 20, 31.25, "SGD"], ["JPX", 100, 2150, "JPY"],
      ]);
      expect(plan.skipped.map(({ label, reason }) => [label, reason])).toEqual([["US.AAPL250117C00200000", "option"]]);
    } finally {
      persistence.close();
    }
  });

  test("legacy holdings and watchlist rows accept missing listing details without weakening preview checks", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const file = parsePositionsFile("ISIN,Symbol,Trading Currency,Shares\nUS0378331005,AAPL,USD,8", NOW);
      const dataProvider = createTestDataProvider({
        search: async () => [listing("AAPL", "NASDAQ", "USD", { type: "STK" })],
      });
      for (const exchange of ["NASDAQ", "US", "SMART", ""]) {
        for (const held of [true, false]) {
          await store.saveTicker(createTestTicker("AAPL", "Apple", {
            exchange, currency: "", watchlists: ["saved"], portfolios: held ? ["main"] : [], positions: held ? [lot(8, 100)] : [],
          }));
          const original = (await store.loadTicker("AAPL"))!;
          const holdings = held ? [original] : [];
          const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
          for (const mode of ["merge", "replace"] as const) {
            const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings, mode });
            expect(plan.skipped).toEqual([]);
            expect(plan.removed).toEqual([]);
            expect(plan.rows[0]!.ticker.metadata).toMatchObject({ ticker: "AAPL", currency: "USD", exchange: "NASDAQ" });
            const apply = (current: TickerRecord) => applyPositionsImportPlan(plan, {
              config: createDefaultConfig(":memory:"), portfolioId: "main", holdings, current: () => current,
            });
            const saved = apply(original).tickers[0] ?? original;
            expect(saved.metadata.positions).toMatchObject([{ shares: 8, currency: "USD" }]);
            expect(saved.metadata.watchlists).toEqual(["saved"]);
            if (!held) expect(saved.metadata.currency).toBe("USD");
            for (const change of [{ currency: "CAD" }, { exchange: "NYSE" }, { isin: WORLD }, { positions: [lot(9, 100)] }]) {
              expect(() => apply({ metadata: { ...original.metadata, ...change } })).toThrow(/changed/);
            }
          }
          expect((await store.loadTicker("AAPL"))!.metadata.currency).toBe("");
        }
      }
    } finally {
      persistence.close();
    }
  });

  test("broker markets and routes constrain lookup only where the listing is known", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const longbridge = parsePositionsFile([
        "equity_type,market,currency,code,name,begin_quantity,change_quantity,ledger_quantity,close_price,market_value,margin_rate,margin_value,cost_price,income_amount",
        "Stock,US,USD,AAPL,Apple,0,2,2,240,480,0,0,220,40",
      ].join("\n"), NOW);
      for (const venue of ["NASDAQ", "NYSE", "TSX"]) {
        const dataProvider = createTestDataProvider({
          search: async () => [listing("AAPL", venue, "USD", { type: "STK" })],
          getQuote: async (symbol) => createTestQuote({ symbol, listingExchangeName: venue, currency: "USD" }),
        });
        const { resolutions } = await lookUpFilePositions(longbridge.positions, { store, dataProvider });
        const plan = buildPositionsImportPlan({ file: longbridge, resolutions, portfolio, holdings: [], mode: "replace" });
        expect(plan.rows.map((row) => row.shares)).toEqual(venue === "TSX" ? [] : [2]);
        expect(plan.replaceBlockers).toHaveLength(venue === "TSX" ? 1 : 0);
      }
      for (const route of ["SMART", "AUTO", "BEST", "US", ""]) {
        const file = parsePositionsFile("ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail\nA,AAPL,US0378331005,2,USD," + route + ",SUMMARY", NOW);
        const dataProvider = createTestDataProvider({
          search: async () => [listing("AAPL", "SMART", "USD", { primaryExchange: "NASDAQ", type: "STK" })],
        });
        const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
        expect(resolutions.get(file.positions[0]!.lookupSymbol)).toMatchObject({ ticker: { metadata: { exchange: "NASDAQ" } } });
      }
    } finally {
      persistence.close();
    }
  });

  test("market labels allow compatible exchange and vendor spellings without mixing counters", () => {
    for (const [market, venue, ticker, code] of [
      ["CN", "SSE", "600519.SH", "600519"], ["CN", "SZSE", "SZ.000001", "000001"],
      ["HK", "HKEX", "00700.HK", "0700"], ["US", "NYSE", "MKC.V", "MKC-V"],
    ] as const) {
      expect(chooseIsinListing(WORLD, [listing(code, venue, "")], hints({ exchange: market, ticker })).kind).toBe("listing");
      expect(chooseIsinListing(WORLD, [listing(code, "TSX", "")], hints({ exchange: market, ticker })).kind).toBe("none");
    }
  });

  test("SMART routing uses the primary venue for automatic and selected ISIN listings", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const file = parsePositionsFile("ISIN,Symbol,Exchange,Shares,Trading Currency\nUS0378331005,AAPL,NASDAQ,8,USD", NOW);
      const key = file.positions[0]!.lookupSymbol;
      for (const primaryExchange of ["NASDAQ", "XNAS", "NYSE", undefined]) {
        const dataProvider = createTestDataProvider({
          search: async () => [listing("AAPL", "SMART", "USD", { primaryExchange, type: "STK" })],
        });
        for (const listings of [undefined, new Map([[key, "AAPL:NASDAQ"]])]) {
          const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider, listings });
          const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [], mode: "replace" });
          if (primaryExchange === "NASDAQ" || primaryExchange === "XNAS") {
            expect(plan.rows[0]?.ticker.metadata).toMatchObject({ ticker: "AAPL", exchange: "NASDAQ" });
            expect(plan.skipped).toEqual([]);
          } else {
            expect(plan.rows).toEqual([]);
            expect(plan.replaceBlockers).toHaveLength(1);
          }
        }
      }
    } finally {
      persistence.close();
    }
  });

  test("resolved ISIN siblings reuse a legacy holding and reserve distinct venues in either order", async () => {
    for (const currency of ["USD", ""]) for (const savedSibling of [true, false]) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(createTestTicker("IWDA", "World", {
          exchange: "", currency, isin: WORLD, portfolios: ["main"], positions: [lot(8, 40)],
        }));
        if (savedSibling) await store.saveTicker(createTestTicker("IWDA:XAMS", "World", {
          exchange: "AMS", currency: "EUR", isin: WORLD, portfolios: ["main"], positions: [lot(2, 60, "EUR")],
        }));
        const holdings = await store.loadAllTickers();
        const dataProvider = createTestDataProvider({
          search: async () => [listing("IWDA", "AMS", "EUR"), listing("IWDA", "LSE", "USD")],
        });
        const rows = [WORLD + ",LSE,USD,8", WORLD + ",AMS,EUR,2"];
        for (const order of [rows, [...rows].reverse()]) {
          const file = parsePositionsFile(["ISIN,Exchange,Trading Currency,Shares", ...order].join("\n"), NOW);
          const pins = new Map(file.positions.map((row) => [row.lookupSymbol, "IWDA:" + row.exchange]));
          for (const listings of [undefined, pins]) {
            const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider, listings });
            for (const mode of ["merge", "replace"] as const) {
              const plan = buildPositionsImportPlan({ file, resolutions, holdings, portfolio, mode });
              expect(plan.skipped).toEqual([]);
              expect(plan.removed).toEqual([]);
              const keys = new Map(plan.rows.map(({ ticker }) => [ticker.metadata.exchange, ticker.metadata.ticker]));
              expect(new Set(keys.values()).size).toBe(2);
              if (savedSibling || currency) {
                expect(keys.get("LSE")).toBe("IWDA");
                expect(keys.get("AMS")).toBe("IWDA:XAMS");
              }
            }
          }
        }
        expect(await store.loadAllTickers()).toEqual(holdings);
      } finally {
        persistence.close();
      }
    }
  });

  test.each(["pins", "choices"])("rejected and unselected ISIN results leave the held key available for %s", async (selection) => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(createTestTicker("IWDA", "World", {
        exchange: "", currency: "USD", isin: WORLD, portfolios: ["main"], positions: [lot(3, 40), lot(5, 70)],
      }));
      const holding = (await store.loadTicker("IWDA"))!;
      const file = parsePositionsFile("ISIN,Shares\nIE00B4L5Y983,8", NOW);
      for (const currency of ["EUR", "USD"]) {
        const results = [listing("IWDA", "AMS", currency), listing("IWDA", "LSE", "USD")];
        for (const order of [results, [...results].reverse()]) {
          const dataProvider = createTestDataProvider({ search: async () => order });
          const listings = selection === "pins" ? new Map([[WORLD, "IWDA:LSE"]]) : undefined;
          const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider, listings });
          const picks = new Map<string, TickerRecord>();
          if (!listings) {
            const result = resolutions.get(WORLD)!;
            if (!("choices" in result)) throw new Error("Expected a choice of listings");
            const option = result.choices.find(({ ticker }) => ticker.metadata.exchange === "LSE")!;
            picks.set(WORLD, option.ticker);
          }
          for (const mode of ["merge", "replace"] as const) {
            const plan = buildPositionsImportPlan({ file, resolutions, picks, holdings: [holding], portfolio, mode });
            expect(plan.removed).toEqual([]);
            expect(plan.skipped).toEqual([]);
            expect(plan.rows).toMatchObject([{ heldShares: 8, heldLots: 2, ticker: { metadata: {
              ticker: "IWDA", exchange: "LSE", positions: holding.metadata.positions,
            } } }]);
          }
        }
      }
      expect(await store.loadAllTickers()).toEqual([holding]);
    } finally {
      persistence.close();
    }
  });

  test.each(["pins", "choices"])("same-symbol ISIN siblings get distinct keys through %s", async (selection) => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const file = parsePositionsFile(`ISIN,Exchange,Shares\n${WORLD},AMS,1\n${WORLD},LSE,2\n`, NOW);
      const listings = new Map(file.positions.map((row) => [row.lookupSymbol, `IWDA:${row.exchange}`]));
      const dataProvider = createTestDataProvider({ search: async () => [...world, listing("ALT", "AMS", "EUR")] });
      const { resolutions } = await lookUpFilePositions(file.positions, {
        store, dataProvider, listings: selection === "pins" ? listings : undefined,
      });
      const picks = new Map<string, TickerRecord>();
      if (selection === "choices") {
        for (const [key, result] of resolutions) {
          if (!("choices" in result)) throw new Error("Expected a choice of listings");
          const option = result.choices.find(({ ticker }) => ticker.metadata.ticker.split(":")[0] === "IWDA")!;
          picks.set(key, option.ticker);
        }
        expect(picks.size).toBe(2);
      }
      const plan = buildPositionsImportPlan({ file, resolutions, picks, portfolio, holdings: [], mode: "replace" });
      expect(plan.skipped).toEqual([]);
      const applied = applyPositionsImportPlan(plan, {
        portfolioId: portfolio.id, config: createDefaultConfig(":memory:"), holdings: [], current: () => undefined,
      });
      expect(new Set(applied.tickers.map(({ metadata }) => metadata.ticker)).size).toBe(2);
      expect(applied.tickers.map(({ metadata }) => [metadata.exchange, metadata.positions[0]?.shares]))
        .toEqual([["AMS", 1], ["LSE", 2]]);
      expect(await store.loadAllTickers()).toEqual([]);
    } finally {
      persistence.close();
    }
  });

  test("one ISIN on two listings stays two positions through lookup, merge and replace; a bare --listing goes only to the one waiting", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const listed = [listing("SWDA", "LSE", "GBP"), listing("IWDA", "AMS", "EUR"), listing("EUNL", "XETRA", "EUR")];
      const dataProvider = createTestDataProvider({
        search: async (query) => query === WORLD ? listed
          : listed.filter((row) => [row.symbol, `${row.symbol}:${row.exchange}`].includes(query.toUpperCase())),
        getQuote: async (symbol, exchange) => createTestQuote({ symbol, listingExchangeName: exchange, currency: listed.find((row) => row.symbol === symbol)?.currency }),
      });
      const lookUp = (file: ReturnType<typeof parsePositionsFile>, listings: Record<string, string>) =>
        lookUpFilePositions(file.positions, { store, dataProvider, listings: new Map(Object.entries(listings)) });

      // SWDA in pounds resolves by its ticker; the euro line could be IWDA or EUNL, so it waits.
      const file = parsePositionsFile("Symbol,ISIN,Quantity,Currency,Avg Cost\nSWDA,IE00B4L5Y983,10,GBP,60\n,IE00B4L5Y983,5,EUR,70\n", NOW);
      expect(file.positions.map((position) => position.lookupSymbol)).toEqual([`${WORLD}@SWDA/GBP`, `${WORLD}@EUR`]);
      const waiting = buildPositionsImportPlan({ file, resolutions: (await lookUp(file, {})).resolutions, portfolio, holdings: [], mode: "merge" });
      expect(waiting.choices.map((choice) => [choice.key, choice.label])).toEqual([[`${WORLD}@EUR`, `${WORLD}@EUR`]]);

      const swda = createTestTicker("SWDA.L", "iShares Core MSCI World", { exchange: "LSE", currency: "GBP", isin: WORLD, portfolios: ["main"], positions: [lot(10, 60, "GBP")] });
      for (const key of [WORLD, `${WORLD}@eur`]) {
        const { resolutions, conflicts } = await lookUp(file, { [key]: "EUNL:XETRA" });
        expect(conflicts).toEqual([]);
        const listingOf = (lookupSymbol: string) => {
          const resolution = resolutions.get(lookupSymbol);
          return resolution && "ticker" in resolution ? resolution.ticker.metadata.exchange : resolution;
        };
        expect(file.positions.map((position) => listingOf(position.lookupSymbol))).toEqual(["LSE", "XETRA"]);
        const held = [{ ...swda, metadata: { ...swda.metadata, ticker: (resolutions.get(`${WORLD}@SWDA/GBP`) as { ticker: TickerRecord }).ticker.metadata.ticker } }];
        for (const mode of ["merge", "replace"] as const) {
          const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: held, mode });
          expect(plan.rows.map((row) => [row.ticker.metadata.exchange, row.shares, row.avgCost, row.heldShares])).toEqual([["LSE", 10, 60, 10], ["XETRA", 5, 70, null]]);
          expect([plan.removed, replaceRefusal(plan)]).toEqual([[], null]);
        }
      }

      // Two lines waiting (euros and francs, which no listing trades in), or none (a symbol on two venues): refused, naming each one's key.
      const twoWaiting = parsePositionsFile("ISIN,Quantity,Currency\nIE00B4L5Y983,10,GBP\nIE00B4L5Y983,5,EUR\nIE00B4L5Y983,1,CHF\n", NOW);
      expect((await lookUp(twoWaiting, { [WORLD]: "EUNL:XETRA" })).conflicts)
        .toEqual([{ key: WORLD, listing: "EUNL:XETRA", keys: [`${WORLD}@EUR`, `${WORLD}@CHF`], waiting: true }]);
      const twoVenues = parsePositionsFile("Symbol,Quantity,Exchange\nSWDA,10,LSE\nSWDA,4,Xetra\n", NOW);
      expect((await lookUp(twoVenues, { SWDA: "SWDA:LSE" })).conflicts)
        .toEqual([{ key: "SWDA", listing: "SWDA:LSE", keys: ["SWDA@SWDA/LSE", "SWDA@SWDA/XETRA"], waiting: false }]);
    } finally {
      persistence.close();
    }
  });

  test("a listing named for a key the file never mentions is reported, any case", () => {
    const file = parsePositionsFile("Ticker;ISIN;Quantity;Exchange\nIWDA;IE00B4L5Y983;10;AMS\nEUNL;IE00B4L5Y983;5;XETRA\nSAP;DE0007164600;3;\n", NOW);
    expect(unmatchedListingKeys(file.positions, ["ie00b4l5y983", "IE00B4L5Y983@eunl/xetra", "sap", "DE0007164601", "AAPL"])).toEqual(["DE0007164601", "AAPL"]);
  });
});
