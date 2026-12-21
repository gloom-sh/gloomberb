import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AppPersistence } from "../../data/app-persistence";
import { loadConfig, saveConfig } from "../../data/config/store";
import { TickerRepository } from "../../data/ticker-repository";
import { createTestCliContext } from "../../test-support/cli-context";
import { importPositionsFileCommand } from "../../plugins/builtin/portfolio/portfolio-list/cli/import-positions";
import { lookUpFilePositions } from "../../plugins/builtin/portfolio/portfolio-list/positions-import/lookup";
import { listingFields, savedListingName } from "../../cli/listing-arg";
import { hydrateTickerMetadata } from "../../tickers/metadata";
import { upsertTickerFromSearchResult } from "../../tickers/search/upsert";
import { createTestDataProvider, createTestQuote } from "../../test-support/data-provider";
import { createDefaultConfig } from "../../types/config";
import type { DataProvider } from "../../types/data-provider";
import type { InstrumentSearchResult } from "../../types/instrument";
import type { Portfolio, TickerRecord } from "../../types/ticker";
import { createTestTicker } from "../../test-support/ticker";
import { EXCHANGE_NOTATION } from "../../utils/exchange-notation.generated";
import { MAX_IBKR_SCOPE_ROWS, MAX_IBKR_ZERO_SUMMARY_LOOKUPS, parsePositionsFile } from "./parse";
import { positionsImportStatus } from "./describe";
import { brokerVenueCodes, chooseIsinListing, conflictingIbkrVenues, type IsinListingHints } from "./listing";
import { applyPositionsImportPlan, buildPositionsImportPlan, replaceRefusal, StalePositionsImportError, unmatchedListingKeys, type ImportSymbolResolution } from "./plan";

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

  const applied = applyPositionsImportPlan(plan, { portfolioId: "main", config: createDefaultConfig("/tmp/x"), holdings: [vti, xom], current: () => undefined });
  expect(applied.tickers.map((ticker) => [ticker.metadata.ticker, ticker.metadata.portfolios, ticker.metadata.positions.map((position) => [position.shares, position.avgCost])]))
    .toEqual([["VTI", ["main"], [[30, 210]]], ["BRK-B", ["main"], [[5, 380]]]]);
  // The portfolio held positions already: its currency stays.
  expect(applied.config).toBeNull();
});

test("Flex compares Asian venue aliases consistently before and after lot suppression", () => {
  const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
  for (const [symbol, isin, currency, alias, exchange] of [
    ["D05", "SG1L01001701", "SGD", "SG", "SGX"],
    ["0700", "KYG875721634", "HKD", "Hong Kong Stock Exchange", "HKEX"],
  ] as const) {
    const row = (venue: string, level: string) => ["A", symbol, isin, 7, currency, venue, level].join(",");
    const ticker = createTestTicker(symbol, symbol, { isin, currency, exchange });
    const resolutions = new Map([[isin, { ticker }]]);
    for (const [summary, lotVenue] of [[alias, alias], [alias, exchange], [exchange, alias]] as const) {
      const rows = [row(summary, "SUMMARY"), row(lotVenue, "LOT")];
      for (const order of [rows, rows.toReversed()]) {
        const file = parsePositionsFile([header, ...order].join("\n"), NOW);
        expect(file.positions).toMatchObject([{ shares: 7, ibkrLotVenues: [exchange] }]);
        for (const mode of ["merge", "replace"] as const) {
          const plan = buildPositionsImportPlan({ file, portfolio, mode, holdings: [], resolutions });
          expect(plan.rows).toMatchObject([{ shares: 7, ticker: { metadata: { ticker: symbol } } }]);
        }
      }
    }
    expect(() => parsePositionsFile([header, row(alias, "SUMMARY"), row("XETRA", "LOT")].join("\n"), NOW))
      .toThrow(/conflicting listing venues/i);
  }
});

test("Flex matches complete directory names to their codes and distinguishes venues sharing a prefix", () => {
  const entries = Object.entries(EXCHANGE_NOTATION.names);
  for (const [code, name] of entries) {
    if (entries.some(([other, label]) => other !== code && label === name)) continue;
    expect(conflictingIbkrVenues([code, name]), `${code} / ${name}`).toBe(false);
    for (const [other, label] of entries) {
      if (other !== code && label.split(" ")[0] === name.split(" ")[0]) {
        expect(conflictingIbkrVenues([name, label]), `${name} / ${label}`).toBe(true);
      }
    }
  }
  expect(conflictingIbkrVenues(["TSX", "TSX Venture Exchange"])).toBe(true);
  expect(conflictingIbkrVenues(["NASDAQ", "Nasdaq Stockholm"])).toBe(true);
  expect(conflictingIbkrVenues(["NASDAQ", "Nasdaq unknown"])).toBe(true);
});

test("Flex keeps Nordic venue evidence separate from quote hints through suppression and resolution", () => {
  const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
  const row = (venue: string, level = "LOT") => `A,ERIC,SE0000108656,7,SEK,${venue},${level}`;
  const read = (...rows: string[]) => parsePositionsFile([header, ...rows].join("\n"), NOW);
  const stockholm = row("Nasdaq Stockholm");
  const helsinki = row("Nasdaq Helsinki");
  const ticker = createTestTicker("ERIC", "Ericsson", { exchange: "SFB", currency: "SEK" });
  const other = createTestTicker("ERIC:XHEL", "Ericsson", { exchange: "HEL", currency: "EUR" });
  expect(brokerVenueCodes("Nasdaq Stockholm")).toEqual(["NASDAQ"]);
  expect(brokerVenueCodes("Nasdaq Helsinki")).toEqual(["NASDAQ"]);
  for (const flip of [false, true]) {
    const pair = (a: string, b: string) => flip ? [b, a] : [a, b];
    expect(read(...pair(row("SFB", "SUMMARY"), stockholm)).positions)
      .toMatchObject([{ shares: 7, exchange: "SFB", ibkrLotVenues: ["SFB"] }]);
    expect(read(...pair(row("Nasdaq Stockholm", "SUMMARY"), row("SFB"))).positions)
      .toMatchObject([{ shares: 7, exchange: "Nasdaq Stockholm", ibkrLotVenues: ["SFB"] }]);
    expect(() => read(...pair(row("Nasdaq Stockholm", "SUMMARY"), helsinki))).toThrow(/conflicting listing venues/i);
    const file = read(...pair(row("", "SUMMARY"), stockholm), header, helsinki);
    expect(file.positions).toMatchObject([{ exchange: "NASDAQ STOCKHOLM", ibkrLotVenues: ["SFB"] }, { exchange: "Nasdaq Helsinki" }]);
    const resolutions = (second: TickerRecord) => new Map(file.positions.map((p) =>
      [p.lookupSymbol, { ticker: p.exchange === "Nasdaq Helsinki" ? second : ticker }]));
    for (const mode of ["merge", "replace"] as const) {
      const plan = buildPositionsImportPlan({ file, portfolio, mode, holdings: [], resolutions: resolutions(ticker) });
      expect(plan.error).toMatch(/conflicting listing venues/i);
      expect(plan.rows).toEqual([]);
      const separate = buildPositionsImportPlan({ file, portfolio, mode, holdings: [], resolutions: resolutions(other) });
      expect(Object.fromEntries(separate.rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual({ SFB: 7, HEL: 7 });
    }
  }
});

test("Flex distinguishes German listing identities from their quote fallbacks", () => {
  const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
  const ticker = createTestTicker("SAP", "SAP", { exchange: "XETRA", currency: "EUR" });
  const resolutions = new Map([["DE0007164600", { ticker }]]);
  const row = (venue: string, level: string) => `A,SAP,DE0007164600,7,EUR,${venue},${level}`;
  const read = (...rows: string[]) => parsePositionsFile([header, ...rows].join("\n"), NOW);
  for (const [summary, lot, identity] of [
    ["TRADEGATE", "TRADEGATE EXCHANGE", "TRADEGATE"], ["TDG", "TGAT", "TRADEGATE"],
    ["Lang & Schwarz", "Lang und Schwarz", "L&S"], ["L&S", "Lang & Schwarz", "L&S"],
    ["LS Exchange", "LSX", "LSX"], ["München", "Munich", "MUNICH"],
    ["Börse Stuttgart", "Stuttgart", "XSTU"], ["Düsseldorf", "XDUS", "XDUS"],
    ["Hamburg", "HAM", "XHAM"], ["Hannover", "XHAN", "HANOVER"], ["Berlin", "BER", "XBER"],
  ] as const) {
    for (const [a, b] of [[summary, lot], [lot, summary]] as const) {
      const rows = [row(a, "SUMMARY"), row(b, "LOT")];
      for (const order of [rows, rows.toReversed()]) {
        const file = read(...order);
        expect(file.positions).toMatchObject([{ shares: 7, exchange: a, ibkrLotVenues: [identity] }]);
        for (const mode of ["merge", "replace"] as const) {
          const plan = buildPositionsImportPlan({ file, portfolio, mode, holdings: [], resolutions });
          expect(plan.rows).toMatchObject([{ shares: 7, ticker: { metadata: { ticker: "SAP" } } }]);
        }
      }
    }
  }
  for (const [a, b] of [
    ["TDG", "L&S"], ["LSX", "Quotrix"], ["Lang & Schwarz", "LS Exchange"],
    ["Baader", "Tradegate"], ["gettex", "München"],
  ] as const) {
    expect(brokerVenueCodes(a)).toEqual(brokerVenueCodes(b));
    expect(() => read(row(a, "SUMMARY"), row(b, "LOT"))).toThrow(/conflicting listing venues/i);
  }
  // The regional code identifies the lot, but only the original hint has the broker's search order.
  const split = read(row("", "SUMMARY"), row("Börse Stuttgart", "LOT"), header, row("TDG", "LOT"));
  expect(split.positions).toMatchObject([{ exchange: "BÖRSE STUTTGART", ibkrLotVenues: ["XSTU"] }, { exchange: "TDG" }]);
});

test("Flex checks suppressed lot venues when an ISIN and a symbol resolve to one ticker", () => {
  const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
  const summary = "A,SAP,DE0007164600,7,EUR,,SUMMARY";
  const lotRow = "A,SAP,DE0007164600,7,EUR,XETRA,LOT";
  const other = "B,SAP,DE0007164600,2,EUR,,SUMMARY";
  const repeated = [header, "A,SAP,,3,EUR,TRADEGATE,LOT"];
  const xetra = createTestTicker("SAP", "SAP", { exchange: "XETRA", currency: "EUR" });
  const tradegate = createTestTicker("SAP:TRADEGATE", "SAP", { exchange: "TRADEGATE", currency: "EUR" });
  for (const rows of [[summary, lotRow], [other, lotRow, summary]]) {
    const section = [header, ...rows];
    const shares = rows.includes(other) ? 9 : 7;
    for (const lines of [[...section, ...repeated], [...repeated, ...section]]) {
      const file = parsePositionsFile(lines.join("\n"), NOW);
      expect(file.positions.find((p) => p.isin)).toMatchObject({ exchange: null, shares });
      for (const mode of ["merge", "replace"] as const) {
        const plan = (destination: TickerRecord) => buildPositionsImportPlan({
          file, portfolio, mode, holdings: [], resolutions: new Map([
            ["DE0007164600", { ticker: xetra }], ["SAP", { ticker: destination }],
          ]),
        });
        expect(plan(xetra).error).toMatch(/Export one level of detail or split the file by listing venue/);
        const separate = plan(tradegate);
        expect(Object.fromEntries(separate.rows.map((row) => [row.ticker.metadata.ticker, row.shares])))
          .toEqual({ SAP: shares, "SAP:TRADEGATE": 3 });
      }
    }
  }
});

test("Flex preserves market and exchange constraints from suppressed lots, including within one aggregate", () => {
  const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
  const row = (shares: number, venue: string, level = "LOT", isin = "US0378331005", account = "A") =>
    [account, "AAPL", isin, shares, "USD", venue, level].join(",");
  for (const [market, first, second] of [["US", "NASDAQ", "NYSE"], ["CN", "SSE", "SZSE"]] as const) {
    const home = createTestTicker("AAPL", "Apple", { exchange: first });
    const other = createTestTicker(`AAPL:${second}`, "Apple", { exchange: second });
    const summary = [header, row(7, market, "SUMMARY"), row(3, market), row(4, first)];
    const bare = [header, row(7, "", "SUMMARY"), row(7, market)];
    const read = (lines: string[]) => parsePositionsFile(lines.join("\n"), NOW);
    expect(read(summary).positions).toMatchObject([{ shares: 7, exchange: market, ibkrLotVenues: [market, first] }]);
    expect(read(bare).positions).toMatchObject([{ shares: 7, exchange: null, ibkrLotVenues: [market] }]);
    expect(read([header, row(7, first, "SUMMARY"), row(7, market)]).positions)
      .toMatchObject([{ shares: 7, exchange: first, ibkrLotVenues: [market] }]);
    for (const mode of ["merge", "replace"] as const) {
      const plan = (lines: string[], split = false) => {
        const file = read(lines);
        const resolutions = new Map(file.positions.map((p) => [p.lookupSymbol, { ticker: split && p.exchange === second ? other : home }]));
        return buildPositionsImportPlan({ file, portfolio, mode, holdings: [], resolutions });
      };
      for (const flip of [false, true]) {
        const sections = (a: string[], b: string[]) => flip ? [...b, ...a] : [...a, ...b];
        const competing = sections(summary, [header, row(3, second)]);
        expect(plan(competing).error).toMatch(/conflicting listing venues/i);
        expect(Object.fromEntries(plan(competing, true).rows.map((r) => [r.ticker.metadata.exchange, r.shares])))
          .toEqual({ [first]: 7, [second]: 3 });
        const twoSummaries = sections(summary, [header, row(3, market, "SUMMARY"), row(3, second)]);
        expect(read(twoSummaries).positions).toHaveLength(1);
        expect(plan(twoSummaries).error).toMatch(/conflicting listing venues/i);
        expect(plan(sections(bare, [header, row(3, first, "LOT", "US0378331005", "B")])).rows).toMatchObject([{ shares: 10 }]);
        expect(() => read(sections(bare, [header, row(3, first)]))).toThrow(/summary and lot overlap/i);
        for (const isin of ["", "US0378331005"]) {
          const outside = sections(bare, [header, row(3, "TRADEGATE", "LOT", isin)]);
          expect(read(outside).positions).toHaveLength(isin ? 1 : 2);
          expect(plan(outside).error).toMatch(/conflicting listing venues/i);
        }
      }
    }
  }
});

test("Flex refuses the whole file before saving even a listing migration when venues collapse", async () => {
  const header = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
  const apple = "A,AAPL,US0378331005,8,USD,NASDAQ,SUMMARY";
  const summary = "A,SAP,DE0007164600,7,EUR,XETRA,SUMMARY";
  const lotRow = "A,SAP,DE0007164600,3,EUR,TRADEGATE,LOT";
  const guidance = /Export one level of detail or split the file by listing venue/;
  const config = { ...createDefaultConfig(":memory:"), portfolios: [portfolio] };
  const dataProvider = createTestDataProvider({
    search: async (isin) => isin === "US0378331005"
      ? [{ providerId: "test", symbol: "AAPL", name: "Apple", exchange: "NASDAQ", type: "EQUITY", currency: "USD" }]
      : ["XETRA", "FWB2"].map((exchange) => ({ providerId: "test", symbol: "SAP", name: "SAP", exchange, type: "EQUITY", currency: "EUR" })),
  });
  const persistence = new AppPersistence(":memory:");
  try {
    const store = new TickerRepository(persistence.tickers);
    await store.saveTicker(createTestTicker("SHOP.TO", "Shopify", { exchange: "TSX", portfolios: ["main"], positions: [lot(5, 100, "CAD")] }));
    const holdings = await store.loadAllTickers();
    const changes = () => persistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    for (const mode of ["merge", "replace"] as const) {
      for (const rows of [[apple, summary, header, lotRow], [lotRow, header, summary, apple]]) {
        const csv = [header, ...rows].join("\n");
        const file = parsePositionsFile(csv, NOW);
        const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
        const plan = buildPositionsImportPlan({ file, portfolio, mode, holdings, resolutions });
        expect(plan.error).toMatch(guidance);
        expect(plan.rows).toEqual([]);
        expect(() => applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings, current: () => undefined })).toThrow(guidance);
        for (const input of [csv, csv.replace("\n" + header, "")]) {
          const { context } = createTestCliContext({ config, store, dataProvider });
          await expect(importPositionsFileCommand({ path: "-", name: portfolio.name, mode }, context,
            async () => new TextEncoder().encode(input))).rejects.toThrow(guidance);
        }
        expect(changes()).toEqual(before);
        expect(await store.loadAllTickers()).toEqual(holdings);
      }
    }

    // An ordinary skipped row still allows Merge, including the pending listing migration.
    const csv = [header, summary, header, lotRow.replace("TRADEGATE", "FWB2"), "A,KO,,,USD,NYSE,LOT"].join("\n");
    const { context, printed } = createTestCliContext({ config, store, dataProvider });
    await importPositionsFileCommand({ path: "-", name: portfolio.name, mode: "merge" }, context, async () => new TextEncoder().encode(csv));
    expect(printed[0]!.result.data.skipped).toMatchObject([{ kind: "noShares" }]);
    expect((await store.loadTicker("SAP"))?.metadata.positions).toMatchObject([{ shares: 7 }]);
    expect((await store.loadTicker("SAP:XFRA"))?.metadata.positions).toMatchObject([{ shares: 3 }]);
    expect((await store.loadTicker("SHOP:XTSE"))?.metadata.positions).toEqual(holdings[0]!.metadata.positions);
    expect((await store.loadTicker("SHOP.TO"))?.metadata.positions).toEqual([]);
  } finally {
    persistence.close();
  }
});

test("Flex account/model summary/lot overlap refuses atomically without writes or migrations, while proven rollups and distinct scopes import cleanly", async () => {
  const header = "ClientAccountID,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
  const guidance = /summary and lot overlap.*Export one level of detail/i;
  const hkPortfolio: Portfolio = { id: "main", name: "Main", currency: "CNY" };
  const config = { ...createDefaultConfig(":memory:"), portfolios: [hkPortfolio] };
  const dataProvider = createTestDataProvider({
    search: async (query) => {
      const upper = query.toUpperCase();
      if (query === "KYG875721634" || upper === "700" || upper === "0700") {
        return [{ providerId: "test", symbol: "0700", name: "Tencent", exchange: "HKEX", type: "EQUITY", currency: "HKD" }];
      }
      if (upper === "AAPL") {
        return [{ providerId: "test", symbol: "AAPL", name: "Apple", exchange: "NASDAQ", type: "EQUITY", currency: "USD" }];
      }
      if (query === "DE0007164600" || upper === "SAP") {
        return [{ providerId: "test", symbol: "SAP", name: "SAP", exchange: "XETRA", type: "EQUITY", currency: "EUR" }];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      const upper = symbol.toUpperCase();
      if (upper === "0700") return createTestQuote({ symbol: "0700", listingExchangeName: exchange ?? "HKEX", currency: "HKD" });
      if (upper === "AAPL") return createTestQuote({ symbol: "AAPL", listingExchangeName: exchange ?? "NASDAQ", currency: "USD" });
      if (upper === "SAP") return createTestQuote({ symbol: "SAP", listingExchangeName: exchange ?? "XETRA", currency: "EUR" });
      throw new Error(`No quote for ${symbol}`);
    },
  });

  const seed = async (persistence: AppPersistence, tencentLots = [
    { portfolio: "main", shares: 5, avgCost: 300, currency: "HKD", broker: "manual", dateAcquired: "2024-05-01", costFxRate: 0.91, costFxCurrency: "CNY", costFxSource: "manual" as const },
  ]) => {
    const store = new TickerRepository(persistence.tickers);
    await store.saveTicker(createTestTicker("0700", "Tencent", {
      exchange: "HKEX", currency: "HKD", isin: "KYG875721634", portfolios: ["main"], positions: tencentLots,
    }));
    await store.saveTicker(createTestTicker("1810", "Xiaomi", {
      exchange: "HKEX", currency: "HKD", portfolios: ["main"],
      positions: [
        { portfolio: "main", shares: 3, avgCost: 20, currency: "HKD", broker: "manual", dateAcquired: "2024-03-01", costFxRate: 0.92, costFxCurrency: "CNY", costFxSource: "manual" as const },
        { portfolio: "main", shares: 4, avgCost: 25, currency: "HKD", broker: "manual", dateAcquired: "2024-04-01", costFxRate: 0.90, costFxCurrency: "CNY", costFxSource: "close" as const, costFxDate: "2024-03-29" },
      ],
    }));
    await store.saveTicker(createTestTicker("SHOP.TO", "Shopify", {
      exchange: "TSX", currency: "CAD", portfolios: ["main"], positions: [lot(5, 100, "CAD")],
    }));
    return store;
  };

  // 1. Pre-lookup refusals (reproduction, contradictory totals/directions, equal alias-only labels)
  // and post-lookup refusals (bare 0700 + ISIN 0700, including covered-lot scope evidence when Core SUMMARY
  // suppresses Core LOT, and mixed-header files where a generic table precedes the IBKR section).
  const preLookupCases = [
    [header, "A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,Core,700,KYG875721634,7,HKD,HKEX,LOT"],
    [header, "A,Core,700,KYG875721634,7,HKD,HKEX,SUMMARY", "A,Core,700,KYG875721634,4,HKD,HKEX,LOT", "A,Core,700,KYG875721634,4,HKD,HKEX,LOT"],
    [header, "A,Core,700,KYG875721634,7,HKD,HKEX,SUMMARY", "A,Core,700,KYG875721634,-4,HKD,HKEX,LOT"],
    [
      "AcctAlias,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail",
      "Main,,700,KYG875721634,7,HKD,SMART,SUMMARY",
      "Main,,700,KYG875721634,4,HKD,HKEX,LOT",
    ],
  ];
  const postLookupPairs = [
    [
      "A,,0700,,7,HKD,SMART,SUMMARY",
      "A,Core,0700,KYG875721634,7,HKD,HKEX,LOT",
    ],
    [
      "A,,0700,,7,HKD,SMART,SUMMARY",
      "A,,0700,KYG875721634,7,HKD,HKEX,LOT",
    ],
    // Covered Core LOT suppressed before lookup must still carry scope evidence to reject blank SUMMARY after resolution.
    [
      "A,,0700,,7,HKD,SMART,SUMMARY",
      "A,Core,0700,KYG875721634,7,HKD,HKEX,SUMMARY",
      "A,Core,0700,KYG875721634,7,HKD,HKEX,LOT",
    ],
  ];
  const genericPrefix = ["Symbol,Quantity", "AAPL,1"];
  const persistence = new AppPersistence(":memory:");
  try {
    const store = await seed(persistence);
    const holdings = await store.loadAllTickers();
    const changes = () => persistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();

    for (const mode of ["merge", "replace"] as const) {
      for (const [hdr, ...rows] of preLookupCases) {
        for (const order of [rows, rows.toReversed()]) {
          const csv = [hdr, ...order].join("\n");
          expect(() => parsePositionsFile(csv, NOW)).toThrow(guidance);
          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider }, { dryRun });
            await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
              async () => new TextEncoder().encode(csv))).rejects.toThrow(guidance);
          }
        }
      }
      for (const pair of postLookupPairs) {
        for (const prefix of [[], genericPrefix]) {
          for (const rows of [pair, pair.toReversed()]) {
            const csv = [...prefix, header, ...rows].join("\n");
            const file = parsePositionsFile(csv, NOW);
            if (prefix.length) expect(file.layout).toBe("generic");
            const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
            const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode, holdings, resolutions, baseCurrency: "CNY" });
            expect(plan.error).toMatch(guidance);
            expect(plan.rows).toEqual([]);
            expect(() => applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k) })).toThrow(guidance);
            for (const dryRun of [true, false]) {
              const { context } = createTestCliContext({ config, store, dataProvider }, { dryRun });
              await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
                async () => new TextEncoder().encode(csv))).rejects.toThrow(guidance);
            }
          }
        }
      }
      // Mixed-header venue conflict (non-IBKR section first) must also trigger the venue guard with zero writes/migrations.
      const venueHeader = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
      const venueRows = [
        [...genericPrefix, venueHeader, "A,SAP,DE0007164600,7,EUR,XETRA,SUMMARY", venueHeader, "A,SAP,DE0007164600,3,EUR,TRADEGATE,LOT"],
        [...genericPrefix, venueHeader, "A,SAP,DE0007164600,3,EUR,TRADEGATE,LOT", venueHeader, "A,SAP,DE0007164600,7,EUR,XETRA,SUMMARY"],
      ];
      for (const lines of venueRows) {
        const csv = lines.join("\n");
        const file = parsePositionsFile(csv, NOW);
        expect(file.layout).toBe("generic");
        const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
        const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode, holdings, resolutions, baseCurrency: "CNY" });
        expect(plan.error).toMatch(/conflicting listing venues/i);
        expect(plan.rows).toEqual([]);
        const { context } = createTestCliContext({ config, store, dataProvider });
        await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
          async () => new TextEncoder().encode(csv))).rejects.toThrow(/conflicting listing venues/i);
      }
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
  } finally {
    persistence.close();
  }

  // 2. Proven rollups (equal blank models = 7; partial 4-share lot = 7; distinct models/accounts,
  // including post-lookup resolution where a reconciled rollup excludes only itself) in both row orders and modes.
  const cases: readonly { label: string; rows: readonly string[]; expectedShares: number }[] = [
    { label: "equal blank models", rows: ["A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,,700,KYG875721634,7,HKD,HKEX,LOT"], expectedShares: 7 },
    { label: "partial 4-share blank lot", rows: ["A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,,700,KYG875721634,4,HKD,HKEX,LOT"], expectedShares: 7 },
    { label: "partial 4-share Core lot", rows: ["A,Core,700,KYG875721634,7,HKD,HKEX,SUMMARY", "A,Core,700,KYG875721634,4,HKD,HKEX,LOT"], expectedShares: 7 },
    { label: "distinct named models", rows: ["A,Core,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,Growth,700,KYG875721634,5,HKD,HKEX,LOT"], expectedShares: 12 },
    {
      label: "distinct models post-lookup with covered Growth lot",
      rows: ["A,Core,0700,,7,HKD,SMART,SUMMARY", "A,Growth,0700,KYG875721634,5,HKD,HKEX,SUMMARY", "A,Growth,0700,KYG875721634,5,HKD,HKEX,LOT"],
      expectedShares: 12,
    },
    { label: "distinct accounts", rows: ["A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "B,Core,700,KYG875721634,5,HKD,HKEX,LOT"], expectedShares: 12 },
  ];
  for (const { rows, expectedShares } of cases) {
    for (const mode of ["merge", "replace"] as const) {
      for (const order of [rows, [...rows].toReversed()]) {
        const csv = [header, ...order].join("\n");
        const runPersistence = new AppPersistence(":memory:");
        try {
          const store = await seed(runPersistence);
          const holdings = await store.loadAllTickers();
          const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);

          const file = parsePositionsFile(csv, NOW);
          const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
          const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode, holdings, resolutions, baseCurrency: "CNY" });
          expect(plan.error).toBeUndefined();
          expect(plan.rows).toMatchObject([{
            ticker: { metadata: { ticker: "0700", exchange: "HKEX" } },
            shares: expectedShares,
            keptCost: true,
            costFxAction: "keep",
            costFx: { rate: 0.91, currency: "CNY", source: "manual" },
          }]);
          const applied = applyPositionsImportPlan(plan, {
            portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
          });
          expect(applied.tickers.find((t) => t.metadata.ticker === "0700")?.metadata.positions).toMatchObject([{
            shares: expectedShares, avgCost: 300, currency: "HKD", costFxRate: 0.91, costFxCurrency: "CNY",
          }]);
          if (mode === "merge") expect(applied.tickers.find((t) => t.metadata.ticker === "1810")).toBeUndefined();
          else expect(plan.removed.map((t) => t.metadata.ticker).sort()).toEqual(["1810", "SHOP.TO"]);

          const { context } = createTestCliContext({ config, store, dataProvider });
          await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
            async () => new TextEncoder().encode(csv));
          expect((await store.loadTicker("0700"))?.metadata.positions).toMatchObject([{
            shares: expectedShares, avgCost: 300, currency: "HKD", costFxRate: 0.91, costFxCurrency: "CNY",
          }]);
          if (mode === "merge") {
            expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
          } else {
            expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
          }
        } finally {
          runPersistence.close();
        }
      }
    }
  }

  // 3. Unchanged 7-share multi-lot holding keeps all individual lots and purchase FX untouched on equal blank rollup.
  const multiLotPersistence = new AppPersistence(":memory:");
  try {
    const twoLots = [
      { portfolio: "main", shares: 3, avgCost: 300, currency: "HKD", broker: "manual", dateAcquired: "2024-05-01", costFxRate: 0.91, costFxCurrency: "CNY", costFxSource: "manual" as const },
      { portfolio: "main", shares: 4, avgCost: 300, currency: "HKD", broker: "manual", dateAcquired: "2024-05-01", costFxRate: 0.89, costFxCurrency: "CNY", costFxSource: "close" as const, costFxDate: "2024-04-30" },
    ];
    const store = await seed(multiLotPersistence, twoLots);
    const holdings = await store.loadAllTickers();
    const csv = [header, "A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,,700,KYG875721634,4,HKD,HKEX,LOT"].join("\n");
    const file = parsePositionsFile(csv, NOW);
    const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
    const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode: "merge", holdings, resolutions, baseCurrency: "CNY" });
    expect(plan.rows[0]).toMatchObject({ shares: 7, unchanged: true, costFxAction: "keep" });
    expect(applyPositionsImportPlan(plan, {
      portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
    }).tickers).toEqual([]);
    const { context } = createTestCliContext({ config, store, dataProvider });
    await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode: "merge" }, context,
      async () => new TextEncoder().encode(csv));
    expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(twoLots);
  } finally {
    multiLotPersistence.close();
  }

  // 4. Venue, issuer, and currency controls stay distinct across blank vs named Model, while collapsed venues keep the venue error.
  const controlProvider = createTestDataProvider({
    search: async (query) => {
      if (query === "KYG875721634") {
        return [
          { providerId: "test", symbol: "0700", name: "Tencent", exchange: "HKEX", type: "EQUITY", currency: "HKD" },
          { providerId: "test", symbol: "80700", name: "Tencent-R", exchange: "HKEX", type: "EQUITY", currency: "CNY" },
        ];
      }
      if (query === "DE0007164600") {
        return [
          { providerId: "test", symbol: "SAP", name: "SAP", exchange: "XETRA", type: "EQUITY", currency: "EUR" },
          { providerId: "test", symbol: "SAP", name: "SAP", exchange: "FWB2", type: "EQUITY", currency: "EUR" },
        ];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => createTestQuote({ symbol, listingExchangeName: exchange, currency: symbol === "80700" ? "CNY" : symbol === "SAP" ? "EUR" : "HKD" }),
  });
  const controlPersistence = new AppPersistence(":memory:");
  try {
    const store = new TickerRepository(controlPersistence.tickers);
    const controlCsv = [
      header,
      "A,,700,KYG875721634,7,HKD,SMART,SUMMARY",
      "A,Core,80700,KYG875721634,9,CNY,HKEX,LOT",
      "A,,SAP,DE0007164600,4,EUR,XETRA,SUMMARY",
      "A,Core,SAP,DE0007164600,3,EUR,FWB2,LOT",
    ].join("\n");
    const file = parsePositionsFile(controlCsv, NOW);
    const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider: controlProvider });
    const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode: "merge", holdings: [], resolutions, baseCurrency: "CNY" });
    expect(plan.error).toBeUndefined();
    expect(Object.fromEntries(plan.rows.map((row) => [row.ticker.metadata.ticker, row.shares]))).toEqual({
      "0700": 7, "80700": 9, SAP: 4, "SAP:XFRA": 3,
    });
    // Conflicting venues collapsing to one listing still trigger the #3506 venue-only guard.
    const collapsedVenueFile = parsePositionsFile([
      header, "A,,SAP,DE0007164600,4,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,3,EUR,TRADEGATE,LOT",
    ].join("\n"), NOW);
    const collapsed = await lookUpFilePositions(collapsedVenueFile.positions, { store, dataProvider: controlProvider });
    expect(buildPositionsImportPlan({
      file: collapsedVenueFile, portfolio: hkPortfolio, mode: "merge", holdings: [], resolutions: collapsed.resolutions, baseCurrency: "CNY",
    }).error).toMatch(/conflicting listing venues/i);
  } finally {
    controlPersistence.close();
  }

  // 5. Explicit symbol venue qualifiers (ABC.HK vs ABC.SI) stay distinct through PF plan and CLI SQLite when resolved separately,
  // and refuse with venue conflict (zero writes/migrations) if collapsed to one ticker.
  const qualHeader = "ClientAccountID,Model,Symbol,Position,LevelOfDetail";
  const qualRows = ["A,Core,ABC.HK,7,SUMMARY", "A,Core,ABC.SI,4,LOT"];
  const qualProvider = createTestDataProvider({
    search: async (query) => {
      const upper = query.toUpperCase();
      if (upper === "ABC") {
        return [
          { providerId: "test", symbol: "ABC", name: "ABC HK", exchange: "HKEX", type: "EQUITY", currency: "HKD" },
          { providerId: "test", symbol: "ABC", name: "ABC SG", exchange: "SGX", type: "EQUITY", currency: "SGD" },
        ];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      const base = symbol.toUpperCase().split(":")[0];
      const ex = (exchange ?? symbol.split(":")[1] ?? "").toUpperCase();
      if (base === "ABC" && (ex === "SGX" || ex === "XSES")) {
        return createTestQuote({ symbol: "ABC", listingExchangeName: "SGX", currency: "SGD" });
      }
      if (base === "ABC" && (ex === "HKEX" || ex === "XHKG" || ex === "HKG")) {
        return createTestQuote({ symbol: "ABC", listingExchangeName: "HKEX", currency: "HKD" });
      }
      throw new Error(`No quote for ${symbol}`);
    },
  });
  for (const mode of ["merge", "replace"] as const) {
    for (const order of [qualRows, qualRows.toReversed()]) {
      const csv = [qualHeader, ...order].join("\n");
      const qualPersistence = new AppPersistence(":memory:");
      try {
        const store = await seed(qualPersistence);
        const holdings = await store.loadAllTickers();
        const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);

        const file = parsePositionsFile(csv, NOW);
        const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider: qualProvider });
        const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode, holdings, resolutions, baseCurrency: "CNY" });
        expect(plan.error).toBeUndefined();
        expect(Object.fromEntries(plan.rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual({ HKEX: 7, SGX: 4 });

        const { context } = createTestCliContext({ config, store, dataProvider: qualProvider });
        await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
          async () => new TextEncoder().encode(csv));
        const saved = await store.loadAllTickers();
        const abcPositions = Object.fromEntries(saved
          .filter((t) => t.metadata.ticker.startsWith("ABC") && t.metadata.positions.length > 0)
          .map((t) => [t.metadata.exchange, t.metadata.positions.reduce((s, p) => s + p.shares, 0)]));
        expect(abcPositions).toEqual({ HKEX: 7, SGX: 4 });
        if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
        else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);

        // If both explicit symbol qualifiers collapse onto one ticker, refuse with venue conflict and zero writes.
        const collapsedTickers = createTestTicker("ABC", "ABC", { exchange: "HKEX", currency: "HKD" });
        const collapsedPlan = buildPositionsImportPlan({
          file, portfolio: hkPortfolio, mode, holdings, baseCurrency: "CNY",
          resolutions: new Map(file.positions.map((p) => [p.lookupSymbol, { ticker: collapsedTickers }])),
        });
        expect(collapsedPlan.error).toMatch(/conflicting listing venues/i);
        expect(collapsedPlan.rows).toEqual([]);
        expect(() => applyPositionsImportPlan(collapsedPlan, { portfolioId: "main", config, holdings, current: () => undefined }))
          .toThrow(/conflicting listing venues/i);
      } finally {
        qualPersistence.close();
      }
    }
  }
  // Non-Asian explicit symbol suffix evidence (SAP.DE vs SAP.AS) keeps exchange: null, resolves separately cleanly,
  // and refuses with venue conflict and zero writes/migrations in CLI SQLite when collapsed to one ticker.
  const euroHeader = "ClientAccountID,Model,Symbol,ISIN,Position,CurrencyPrimary,LevelOfDetail";
  const euroRows = ["A,Core,SAP.DE,DE0007164600,7,EUR,SUMMARY", "A,Core,SAP.AS,DE0007164600,4,EUR,LOT"];
  const euroFile = parsePositionsFile([qualHeader, "A,Core,SAP.DE,7,SUMMARY", "A,Core,SAP.AS,4,LOT"].join("\n"), NOW);
  expect(euroFile.positions.map((p) => [p.symbol, p.exchange, p.ibkrSymbolVenues])).toEqual([
    ["SAP.DE", null, ["XETRA"]],
    ["SAP.AS", null, ["AMS"]],
  ]);
  const sapShared = createTestTicker("SAP", "SAP", { exchange: "XETRA", currency: "EUR" });
  const sapAms = createTestTicker("SAP:XAMS", "SAP", { exchange: "AMS", currency: "EUR" });
  expect(buildPositionsImportPlan({
    file: euroFile, portfolio: hkPortfolio, mode: "merge", holdings: [], baseCurrency: "CNY",
    resolutions: new Map([["SAP.DE", { ticker: sapShared }], ["SAP.AS", { ticker: sapShared }]]),
  }).error).toMatch(/conflicting listing venues/i);
  expect(Object.fromEntries(buildPositionsImportPlan({
    file: euroFile, portfolio: hkPortfolio, mode: "merge", holdings: [], baseCurrency: "CNY",
    resolutions: new Map([["SAP.DE", { ticker: sapShared }], ["SAP.AS", { ticker: sapAms }]]),
  }).rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual({ XETRA: 7, AMS: 4 });
  const euroCollapsePersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(euroCollapsePersistence);
    const holdings = await store.loadAllTickers();
    const changes = () => euroCollapsePersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    for (const mode of ["merge", "replace"] as const) {
      for (const order of [euroRows, euroRows.toReversed()]) {
        const csv = [euroHeader, ...order].join("\n");
        const { context } = createTestCliContext({ config, store, dataProvider });
        await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
          async () => new TextEncoder().encode(csv))).rejects.toThrow(/conflicting listing venues/i);
      }
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
  } finally {
    euroCollapsePersistence.close();
  }

  // 6. Zero-share SUMMARY rows use the same read-only listing resolution as nonzero rows for overlap refusal
  // without ever creating an import position, staging writes/migrations for a zero, or blocking standalone zeros / separate venues.
  const zeroSummaryHeader = "ClientAccountID,Model,Symbol,Position,LevelOfDetail";
  const zeroOverlapRows = ["A,Core,AAPL,0,SUMMARY", "A,Core,AAPL,4,LOT"];
  const zeroPostLookupCases = [
    ["A,Core,0700,,0,HKD,SMART,SUMMARY", "A,Core,0700,KYG875721634,4,HKD,HKEX,LOT"],
    ["A,Core,SAP.DE,,0,EUR,SMART,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"],
    ["A,Core,,DE0007164600,0,EUR,XETRA,SUMMARY", "A,Core,SAP,,4,EUR,XETRA,LOT"],
  ];
  const zeroRefusalPersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(zeroRefusalPersistence);
    const holdings = await store.loadAllTickers();
    const tencentBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "0700")!.metadata.positions);
    const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
    const changes = () => zeroRefusalPersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    for (const mode of ["merge", "replace"] as const) {
      for (const order of [
        [...zeroOverlapRows, "A,Core,0700,7,SUMMARY"],
        ["A,Core,0700,7,SUMMARY", ...zeroOverlapRows.toReversed()],
      ]) {
        const csv = [zeroSummaryHeader, ...order].join("\n");
        expect(() => parsePositionsFile(csv, NOW)).toThrow(guidance);
        for (const dryRun of [true, false]) {
          const { context } = createTestCliContext({ config, store, dataProvider }, { dryRun });
          await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
            async () => new TextEncoder().encode(csv))).rejects.toThrow(guidance);
        }
      }
      for (const pair of zeroPostLookupCases) {
        for (const order of [pair, pair.toReversed()]) {
          const csv = [header, ...order].join("\n");
          const file = parsePositionsFile(csv, NOW);
          expect(file.positions).toHaveLength(1);
          expect(file.skipped).toMatchObject([{ kind: "zero" }]);
          const lookup = await lookUpFilePositions(file.positions, {
            tickers: new Map(holdings.map((h) => [h.metadata.ticker, h])),
            store,
            dataProvider,
          });
          expect([...lookup.resolutions.keys()]).toEqual([file.positions[0]!.lookupSymbol]);
          const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY" });
          expect(plan.error).toMatch(guidance);
          expect(plan.rows).toEqual([]);
          expect(() => applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k) })).toThrow(guidance);
          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider }, { dryRun });
            await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
              async () => new TextEncoder().encode(csv))).rejects.toThrow(guidance);
          }
        }
      }
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
    expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(tencentBefore);
    expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
    expect(await store.loadTicker("SAP")).toBeNull();
  } finally {
    zeroRefusalPersistence.close();
  }
  // Standalone zero-share SUMMARY rows (resolvable or unresolvable) stay skipped without creating positions or writes.
  const standaloneZeroCases = [
    { hdr: zeroSummaryHeader, rows: ["A,Core,AAPL,0,SUMMARY", "A,Core,0700,7,SUMMARY"], zeroTicker: "AAPL", skippedLabel: "AAPL" },
    { hdr: header, rows: ["A,Core,SAP.DE,,0,EUR,SMART,SUMMARY", "A,Core,0700,KYG875721634,7,HKD,HKEX,SUMMARY"], zeroTicker: "SAP", skippedLabel: "SAP.DE" },
    { hdr: header, rows: ["A,Core,UNKNOWNZERO,,0,EUR,SMART,SUMMARY", "A,Core,0700,KYG875721634,7,HKD,HKEX,SUMMARY"], zeroTicker: "UNKNOWNZERO", skippedLabel: "UNKNOWNZERO" },
  ];
  for (const { hdr, rows, zeroTicker, skippedLabel } of standaloneZeroCases) {
    for (const mode of ["merge", "replace"] as const) {
      for (const order of [rows, rows.toReversed()]) {
        const csv = [hdr, ...order].join("\n");
        const zeroRunPersistence = new AppPersistence(":memory:");
        try {
          const store = await seed(zeroRunPersistence);
          const holdings = await store.loadAllTickers();
          const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);

          const file = parsePositionsFile(csv, NOW);
          expect(file.positions).toHaveLength(1);
          expect(file.skipped).toMatchObject([{ label: skippedLabel, kind: "zero" }]);
          const lookup = await lookUpFilePositions(file.positions, {
            tickers: new Map(holdings.map((h) => [h.metadata.ticker, h])),
            store,
            dataProvider,
          });
          expect(lookup.unsaved.has(zeroTicker)).toBe(false);
          const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY" });
          expect(plan.error).toBeUndefined();
          expect(plan.rows.map((r) => [r.ticker.metadata.ticker, r.shares])).toEqual([["0700", 7]]);

          const { context } = createTestCliContext({ config, store, dataProvider });
          await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
            async () => new TextEncoder().encode(csv));
          expect((await store.loadTicker("0700"))?.metadata.positions).toMatchObject([{ shares: 7 }]);
          expect(await store.loadTicker(zeroTicker)).toBeNull();
          if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
          else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
        } finally {
          zeroRunPersistence.close();
        }
      }
    }
  }
  // A file containing only a standalone zero SUMMARY never looks up, stages migrations, or writes to SQLite.
  const onlyZeroPersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(onlyZeroPersistence);
    const holdings = await store.loadAllTickers();
    const changes = () => onlyZeroPersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    let providerCalls = 0;
    const unusedProvider = createTestDataProvider({
      search: async () => { providerCalls += 1; return []; },
      getQuote: async () => { providerCalls += 1; throw new Error("unexpected"); },
    });
    const csv = [header, "A,Core,SAP.DE,,0,EUR,SMART,SUMMARY"].join("\n");
    for (const mode of ["merge", "replace"] as const) {
      const { context } = createTestCliContext({ config, store, dataProvider: unusedProvider });
      await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
        async () => new TextEncoder().encode(csv))).rejects.toThrow(/None of the positions/i);
    }
    expect(providerCalls).toBe(0);
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
  } finally {
    onlyZeroPersistence.close();
  }
  // Verified separate venues stay importable when a zero SUMMARY resolves to a different venue than the nonzero LOT.
  const dualSapProvider = createTestDataProvider({
    search: async (query) => {
      const upper = query.toUpperCase();
      if (query === "DE0007164600" || upper === "SAP") {
        return [
          { providerId: "test", symbol: "SAP", name: "SAP", exchange: "XETRA", type: "EQUITY", currency: "EUR" },
          { providerId: "test", symbol: "SAP", name: "SAP", exchange: "FWB2", type: "EQUITY", currency: "EUR" },
        ];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      const base = symbol.toUpperCase().split(":")[0];
      const ex = (exchange ?? symbol.split(":")[1] ?? "XETRA").toUpperCase();
      if (base === "SAP") return createTestQuote({ symbol: "SAP", listingExchangeName: ex === "XFRA" ? "FWB2" : ex, currency: "EUR" });
      throw new Error(`No quote for ${symbol}`);
    },
  });
  const separateVenueZeroCases = [
    { rows: ["A,Core,SAP.DE,,0,EUR,SMART,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,FWB2,LOT"], expectedExchange: "FWB2" },
    { rows: ["A,Core,,DE0007164600,0,EUR,FWB2,SUMMARY", "A,Core,SAP,,4,EUR,XETRA,LOT"], expectedExchange: "XETRA" },
  ];
  for (const { rows, expectedExchange } of separateVenueZeroCases) {
    for (const mode of ["merge", "replace"] as const) {
      for (const order of [rows, rows.toReversed()]) {
        const csv = [header, ...order].join("\n");
        const sepPersistence = new AppPersistence(":memory:");
        try {
          const store = await seed(sepPersistence);
          const holdings = await store.loadAllTickers();
          const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);

          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: dualSapProvider });
          const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY" });
          expect(plan.error).toBeUndefined();
          expect(plan.rows).toMatchObject([{ ticker: { metadata: { exchange: expectedExchange } }, shares: 4 }]);

          const { context } = createTestCliContext({ config, store, dataProvider: dualSapProvider });
          await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
            async () => new TextEncoder().encode(csv));
          const savedSap = (await store.loadAllTickers()).filter((t) => t.metadata.ticker.startsWith("SAP"));
          expect(savedSap.map((t) => [t.metadata.exchange, t.metadata.positions.reduce((s, p) => s + p.shares, 0)]))
            .toEqual([[expectedExchange, 4]]);
          if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
          else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
        } finally {
          sepPersistence.close();
        }
      }
    }
  }
  // Unresolved ISIN fallback (ISIN search returns [] or throws while SAP:XETRA resolves by symbol) still refuses
  // matching file ISIN/venue evidence, without blocking unrelated unresolved zeros or distinct file venues;
  // matching TRADEGATE input venues still refuse even when ISIN quote lookup falls back to SAP/XETRA,
  // while genuinely distinct file venues (TRADEGATE vs XETRA) stay importable.
  const isinEmptyProvider = createTestDataProvider({
    search: async (query) => {
      if (query.toUpperCase() === "SAP") {
        return [{ providerId: "test", symbol: "SAP", name: "SAP", exchange: "XETRA", type: "EQUITY", currency: "EUR" }];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      if (symbol.toUpperCase().split(":")[0] === "SAP") {
        return createTestQuote({ symbol: "SAP", listingExchangeName: exchange ?? "XETRA", currency: "EUR" });
      }
      throw new Error(`No quote for ${symbol}`);
    },
  });
  const isinErrorProvider = createTestDataProvider({
    search: async (query) => {
      if (query === "DE0007164600" || query === "US9999999991") throw new Error("ISIN lookup unavailable");
      if (query.toUpperCase() === "SAP") {
        return [{ providerId: "test", symbol: "SAP", name: "SAP", exchange: "XETRA", type: "EQUITY", currency: "EUR" }];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      if (symbol.toUpperCase().split(":")[0] === "SAP") {
        return createTestQuote({ symbol: "SAP", listingExchangeName: exchange ?? "XETRA", currency: "EUR" });
      }
      throw new Error(`No quote for ${symbol}`);
    },
  });
  const fallbackAndTradegateRefusals = [
    {
      rows: ["A,Core,,DE0007164600,0,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"],
      providers: [isinEmptyProvider, isinErrorProvider],
    },
    {
      rows: ["A,Core,,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,TRADEGATE,LOT"],
      providers: [dataProvider, isinEmptyProvider],
    },
  ];
  const zeroFallbackPersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(zeroFallbackPersistence);
    const holdings = await store.loadAllTickers();
    const tencentBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "0700")!.metadata.positions);
    const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
    const changes = () => zeroFallbackPersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    for (const { rows, providers } of fallbackAndTradegateRefusals) {
      for (const provider of providers) {
        for (const mode of ["merge", "replace"] as const) {
          for (const order of [rows, rows.toReversed()]) {
            const csv = [header, ...order].join("\n");
            const file = parsePositionsFile(csv, NOW);
            const lookup = await lookUpFilePositions(file.positions, {
              tickers: new Map(holdings.map((h) => [h.metadata.ticker, h])),
              store,
              dataProvider: provider,
            });
            expect([...lookup.resolutions.keys()]).toEqual([file.positions[0]!.lookupSymbol]);
            const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY" });
            expect(plan.error).toMatch(guidance);
            expect(plan.rows).toEqual([]);
            expect(() => applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k) })).toThrow(guidance);
            for (const dryRun of [true, false]) {
              const { context } = createTestCliContext({ config, store, dataProvider: provider }, { dryRun });
              await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
                async () => new TextEncoder().encode(csv))).rejects.toThrow(guidance);
            }
          }
        }
      }
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
    expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(tencentBefore);
    expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
    expect(await store.loadTicker("SAP")).toBeNull();
  } finally {
    zeroFallbackPersistence.close();
  }
  const fallbackAndTradegateControls = [
    // Unrelated unresolved ISIN zero does not block symbol-resolved SAP.
    { rows: ["A,Core,,US9999999991,0,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"], provider: isinEmptyProvider },
    { rows: ["A,Core,,US9999999991,0,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"], provider: isinErrorProvider },
    // Distinct file venue (FWB2 vs XETRA) under unresolved ISIN does not block SAP on XETRA.
    { rows: ["A,Core,,DE0007164600,0,EUR,FWB2,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"], provider: isinEmptyProvider },
    // Distinct file venues (TRADEGATE vs XETRA) both falling back to SAP/XETRA quote destination remain importable.
    { rows: ["A,Core,,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"], provider: dataProvider },
    { rows: ["A,Core,,DE0007164600,0,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,TRADEGATE,LOT"], provider: dataProvider },
  ];
  for (const { rows, provider } of fallbackAndTradegateControls) {
    for (const mode of ["merge", "replace"] as const) {
      for (const order of [rows, rows.toReversed()]) {
        const csv = [header, ...order].join("\n");
        const ctrlPersistence = new AppPersistence(":memory:");
        try {
          const store = await seed(ctrlPersistence);
          const holdings = await store.loadAllTickers();
          const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);

          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: provider });
          const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY" });
          expect(plan.error).toBeUndefined();
          expect(plan.rows).toMatchObject([{ ticker: { metadata: { ticker: "SAP", exchange: "XETRA" } }, shares: 4 }]);

          const { context } = createTestCliContext({ config, store, dataProvider: provider });
          await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
            async () => new TextEncoder().encode(csv));
          expect((await store.loadTicker("SAP"))?.metadata.positions).toMatchObject([{ shares: 4 }]);
          expect(await store.loadTicker("US9999999991")).toBeNull();
          if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
          else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
        } finally {
          ctrlPersistence.close();
        }
      }
    }
  }
  // Split quote-fallback destinations (ISIN -> SAP/FWB2, symbol -> SAP/XETRA) must not veto matching
  // TRADEGATE file evidence for either zero or nonzero summaries, while genuinely distinct file venues
  // (FWB2 vs XETRA, TRADEGATE vs XETRA), distinct models, and proven rollups remain intact.
  const splitTradegateProvider = createTestDataProvider({
    search: async (query) => {
      const upper = query.toUpperCase();
      if (query === "DE0007164600") {
        return [{ providerId: "test", symbol: "SAP", name: "SAP", exchange: "FWB2", type: "EQUITY", currency: "EUR" }];
      }
      if (upper === "SAP") {
        return [{ providerId: "test", symbol: "SAP", name: "SAP", exchange: "XETRA", type: "EQUITY", currency: "EUR" }];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      const base = symbol.toUpperCase().split(":")[0];
      const ex = (exchange ?? symbol.split(":")[1] ?? "XETRA").toUpperCase();
      if (base === "SAP") return createTestQuote({ symbol: "SAP", listingExchangeName: ex === "XFRA" ? "FWB2" : ex, currency: "EUR" });
      throw new Error(`No quote for ${symbol}`);
    },
  });
  const splitTradegateRefusals = [
    ["A,Core,SAP,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,EUR,TRADEGATE,LOT"],
    ["A,Core,SAP,DE0007164600,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,EUR,TRADEGATE,LOT"],
    ["A,Core,,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,EUR,TRADEGATE,LOT"],
    ["A,Core,,DE0007164600,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,EUR,TRADEGATE,LOT"],
  ];
  const splitRefusalPersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(splitRefusalPersistence);
    const holdings = await store.loadAllTickers();
    const tencentBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "0700")!.metadata.positions);
    const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
    const changes = () => splitRefusalPersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    for (const rows of splitTradegateRefusals) {
      for (const mode of ["merge", "replace"] as const) {
        for (const order of [rows, rows.toReversed()]) {
          const csv = [header, ...order].join("\n");
          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, {
            tickers: new Map(holdings.map((h) => [h.metadata.ticker, h])),
            store,
            dataProvider: splitTradegateProvider,
          });
          const plan = buildPositionsImportPlan({
            file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
          });
          expect(plan.error).toMatch(guidance);
          expect(plan.rows).toEqual([]);
          expect(() => applyPositionsImportPlan(plan, {
            portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
          })).toThrow(guidance);
          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider: splitTradegateProvider }, { dryRun });
            await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
              async () => new TextEncoder().encode(csv))).rejects.toThrow(guidance);
          }
        }
      }
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
    expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(tencentBefore);
    expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
    expect(await store.loadTicker("SAP")).toBeNull();
  } finally {
    splitRefusalPersistence.close();
  }
  const splitTradegateControls: readonly { rows: readonly string[]; expected: Record<string, number> }[] = [
    { rows: ["A,Core,SAP,DE0007164600,0,EUR,FWB2,SUMMARY", "A,Core,SAP,,4,EUR,XETRA,LOT"], expected: { XETRA: 4 } },
    { rows: ["A,Core,SAP,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,EUR,XETRA,LOT"], expected: { XETRA: 4 } },
    { rows: ["A,Core,SAP,DE0007164600,7,EUR,FWB2,SUMMARY", "A,Core,SAP,,4,EUR,XETRA,LOT"], expected: { FWB2: 7, XETRA: 4 } },
    { rows: ["A,Core,SAP,DE0007164600,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,EUR,XETRA,LOT"], expected: { FWB2: 7, XETRA: 4 } },
    { rows: ["A,Core,SAP,DE0007164600,7,EUR,TRADEGATE,SUMMARY", "A,Growth,SAP,,4,EUR,TRADEGATE,LOT"], expected: { FWB2: 7, XETRA: 4 } },
    { rows: ["A,Core,SAP,DE0007164600,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,TRADEGATE,LOT"], expected: { FWB2: 7 } },
  ];
  for (const { rows, expected } of splitTradegateControls) {
    for (const mode of ["merge", "replace"] as const) {
      for (const order of [rows, [...rows].toReversed()]) {
        const csv = [header, ...order].join("\n");
        const splitCtrlPersistence = new AppPersistence(":memory:");
        try {
          const store = await seed(splitCtrlPersistence);
          const holdings = await store.loadAllTickers();
          const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);

          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: splitTradegateProvider });
          const plan = buildPositionsImportPlan({
            file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
          });
          expect(plan.error).toBeUndefined();
          expect(Object.fromEntries(plan.rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual(expected);

          const { context } = createTestCliContext({ config, store, dataProvider: splitTradegateProvider });
          await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
            async () => new TextEncoder().encode(csv));
          const savedSap = Object.fromEntries((await store.loadAllTickers())
            .filter((t) => t.metadata.ticker.startsWith("SAP") && t.metadata.positions.length > 0)
            .map((t) => [t.metadata.exchange, t.metadata.positions.reduce((s, p) => s + p.shares, 0)]));
          expect(savedSap).toEqual(expected);
          if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
          else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
        } finally {
          splitCtrlPersistence.close();
        }
      }
    }
  }
  // Saved/resolved ticker ISIN and quote currency must never veto affirmative matching CSV evidence
  // (both zero and 7-share Tradegate summaries), while genuine conflicting CSV fields still distinguish listings.
  const splitUsdQuoteProvider = createTestDataProvider({
    search: async (query) => {
      const upper = query.toUpperCase();
      if (query === "DE0007164600") {
        return [{ providerId: "test", symbol: "SAP", name: "SAP", exchange: "FWB2", type: "EQUITY", currency: "EUR" }];
      }
      if (upper === "SAP") {
        return [{ providerId: "test", symbol: "SAP", name: "SAP", exchange: "XETRA", type: "EQUITY", currency: "USD" }];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      const base = symbol.toUpperCase().split(":")[0];
      const ex = (exchange ?? symbol.split(":")[1] ?? "XETRA").toUpperCase();
      if (base === "SAP") {
        const isFwb = ex === "FWB2" || ex === "XFRA";
        return createTestQuote({ symbol: "SAP", listingExchangeName: isFwb ? "FWB2" : "XETRA", currency: isFwb ? "EUR" : "USD" });
      }
      throw new Error(`No quote for ${symbol}`);
    },
  });
  const savedIsinCases = [
    ["A,Core,SAP,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,EUR,TRADEGATE,LOT"],
    ["A,Core,SAP,DE0007164600,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,EUR,TRADEGATE,LOT"],
  ];
  const savedIsinPersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(savedIsinPersistence);
    // Seed a saved SAP/XETRA ticker carrying a different saved ISIN (e.g. stale ADR ISIN).
    await store.saveTicker(createTestTicker("SAP", "SAP", { exchange: "XETRA", currency: "EUR", isin: "US8030542042" }));
    const holdings = await store.loadAllTickers();
    const tencentBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "0700")!.metadata.positions);
    const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
    const changes = () => savedIsinPersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    for (const rows of savedIsinCases) {
      for (const mode of ["merge", "replace"] as const) {
        for (const order of [rows, rows.toReversed()]) {
          const csv = [header, ...order].join("\n");
          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: splitTradegateProvider });
          const plan = buildPositionsImportPlan({
            file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
          });
          expect(plan.error).toMatch(guidance);
          expect(plan.rows).toEqual([]);
          expect(() => applyPositionsImportPlan(plan, {
            portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
          })).toThrow(guidance);
          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider: splitTradegateProvider }, { dryRun });
            await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
              async () => new TextEncoder().encode(csv))).rejects.toThrow(guidance);
          }
        }
      }
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
    expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(tencentBefore);
    expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
  } finally {
    savedIsinPersistence.close();
  }
  const blankCurrencyCases = [
    ["A,Core,SAP,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,,TRADEGATE,LOT"],
    ["A,Core,SAP,DE0007164600,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,,TRADEGATE,LOT"],
  ];
  const blankCcyPersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(blankCcyPersistence);
    const holdings = await store.loadAllTickers();
    const changes = () => blankCcyPersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    for (const rows of blankCurrencyCases) {
      for (const mode of ["merge", "replace"] as const) {
        for (const order of [rows, rows.toReversed()]) {
          const csv = [header, ...order].join("\n");
          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: splitUsdQuoteProvider });
          const plan = buildPositionsImportPlan({
            file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
          });
          expect(plan.error).toMatch(guidance);
          expect(plan.rows).toEqual([]);
          expect(() => applyPositionsImportPlan(plan, {
            portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
          })).toThrow(guidance);
          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider: splitUsdQuoteProvider }, { dryRun });
            await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
              async () => new TextEncoder().encode(csv))).rejects.toThrow(guidance);
          }
        }
      }
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
    expect(await store.loadTicker("SAP")).toBeNull();
  } finally {
    blankCcyPersistence.close();
  }
  // Genuine conflicting file fields (different CSV currency EUR vs USD, or different CSV ISINs) still distinguish listings.
  const csvFieldControls: readonly { rows: readonly string[]; expected: Record<string, number> }[] = [
    { rows: ["A,Core,SAP,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,USD,TRADEGATE,LOT"], expected: { XETRA: 4 } },
    { rows: ["A,Core,SAP,DE0007164600,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,,4,USD,TRADEGATE,LOT"], expected: { FWB2: 7, XETRA: 4 } },
    { rows: ["A,Core,SAP,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,US8030542042,4,EUR,TRADEGATE,LOT"], expected: { XETRA: 4 } },
    { rows: ["A,Core,SAP,DE0007164600,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,US8030542042,4,EUR,TRADEGATE,LOT"], expected: { FWB2: 7, XETRA: 4 } },
  ];
  for (const { rows, expected } of csvFieldControls) {
    for (const mode of ["merge", "replace"] as const) {
      for (const order of [rows, [...rows].toReversed()]) {
        const csv = [header, ...order].join("\n");
        const ctrlPersistence = new AppPersistence(":memory:");
        try {
          const store = await seed(ctrlPersistence);
          const holdings = await store.loadAllTickers();
          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: splitUsdQuoteProvider });
          const plan = buildPositionsImportPlan({
            file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
          });
          expect(plan.error).toBeUndefined();
          expect(Object.fromEntries(plan.rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual(expected);
          const { context } = createTestCliContext({ config, store, dataProvider: splitUsdQuoteProvider });
          await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
            async () => new TextEncoder().encode(csv));
          const savedSap = Object.fromEntries((await store.loadAllTickers())
            .filter((t) => t.metadata.ticker.startsWith("SAP") && t.metadata.positions.length > 0)
            .map((t) => [t.metadata.exchange, t.metadata.positions.reduce((s, p) => s + p.shares, 0)]));
          expect(savedSap).toEqual(expected);
        } finally {
          ctrlPersistence.close();
        }
      }
    }
  }

  // 8. Work-bound regressions: oversized raw IBKR rows and uncapped distinct zero-summary lookups refuse explicitly
  // before any lookup or SQLite write, while repeated zero summaries deduplicate lookups cleanly.
  const boundPersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(boundPersistence);
    const holdings = await store.loadAllTickers();
    const changes = () => boundPersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    let boundProviderCalls = 0;
    const countingProvider = createTestDataProvider({
      search: async (query) => {
        boundProviderCalls += 1;
        if (query.toUpperCase() === "AAPL") {
          return [{ providerId: "test", symbol: "AAPL", name: "Apple", exchange: "NASDAQ", type: "EQUITY", currency: "USD" }];
        }
        return [];
      },
      getQuote: async (symbol, exchange) => {
        boundProviderCalls += 1;
        if (symbol.toUpperCase().split(":")[0] === "AAPL") {
          return createTestQuote({ symbol: "AAPL", listingExchangeName: exchange ?? "NASDAQ", currency: "USD" });
        }
        throw new Error(`No quote for ${symbol}`);
      },
    });
    const tooManyZeroLines = [header, "A,Core,AAPL,US0378331005,4,USD,NASDAQ,LOT"];
    for (let i = 0; i <= MAX_IBKR_ZERO_SUMMARY_LOOKUPS; i += 1) {
      tooManyZeroLines.push(`A,Core,ZERO${i},,0,USD,NASDAQ,SUMMARY`);
    }
    const tooManyRawLines = [header];
    for (let i = 0; i <= MAX_IBKR_SCOPE_ROWS; i += 1) {
      tooManyRawLines.push("A,Core,AAPL,US0378331005,1,USD,NASDAQ,LOT");
    }
    for (const mode of ["merge", "replace"] as const) {
      for (const [csv, pattern] of [
        [tooManyZeroLines.join("\n"), /distinct zero-share summary listings/i],
        [tooManyRawLines.join("\n"), /more than 25,000 position rows/i],
      ] as const) {
        const { context } = createTestCliContext({ config, store, dataProvider: countingProvider });
        await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
          async () => new TextEncoder().encode(csv))).rejects.toThrow(pattern);
      }
    }
    expect(boundProviderCalls).toBe(0);
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);

    // Deduplicated zero lookups: 500 distinct-account zeros for 1 symbol trigger only 1 zero lookup query, not 500.
    const dupZeroLines = [header, "A,Core,0700,KYG875721634,7,HKD,HKEX,SUMMARY"];
    for (let i = 0; i < 500; i += 1) dupZeroLines.push(`Z${i},Core,AAPL,,0,USD,NASDAQ,SUMMARY`);
    const dupFile = parsePositionsFile(dupZeroLines.join("\n"), NOW);
    const searched = new Map<string, number>();
    const dedupeProvider = createTestDataProvider({
      search: async (query) => {
        const key = query.toUpperCase();
        searched.set(key, (searched.get(key) ?? 0) + 1);
        if (key === "KYG875721634" || key === "0700") {
          return [{ providerId: "test", symbol: "0700", name: "Tencent", exchange: "HKEX", type: "EQUITY", currency: "HKD" }];
        }
        if (key === "AAPL") {
          return [{ providerId: "test", symbol: "AAPL", name: "Apple", exchange: "NASDAQ", type: "EQUITY", currency: "USD" }];
        }
        return [];
      },
      getQuote: async (symbol, exchange) => {
        const base = symbol.toUpperCase().split(":")[0]!;
        return createTestQuote({ symbol: base, listingExchangeName: exchange ?? (base === "AAPL" ? "NASDAQ" : "HKEX"), currency: base === "AAPL" ? "USD" : "HKD" });
      },
    });
    const dupLookup = await lookUpFilePositions(dupFile.positions, { store, dataProvider: dedupeProvider });
    const dupPlan = buildPositionsImportPlan({
      file: dupFile, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: dupLookup.resolutions, baseCurrency: "CNY",
    });
    expect(dupPlan.error).toBeUndefined();
    expect(dupPlan.rows).toMatchObject([{ ticker: { metadata: { ticker: "0700" } }, shares: 7 }]);
    expect(searched.get("AAPL") ?? 0).toBeLessThanOrEqual(2);

    // Concentrated busy-symbol plan checks: 1,000 open accounts x (1 SUMMARY + 2 LOTs) merged into ONE FilePosition
    // alongside 4,000 distinct-account external zeros must not rescan internal scope pairs for every zero,
    // and appending a single conflicting zero for A42 must still refuse atomically without truncating evidence.
    const busyAcctLines = [header];
    for (let a = 0; a < 1_000; a += 1) {
      busyAcctLines.push(`A${a},Core,AAPL,US0378331005,2,USD,NASDAQ,SUMMARY`);
      busyAcctLines.push(`A${a},Core,AAPL,US0378331005,1,USD,NASDAQ,LOT`);
      busyAcctLines.push(`A${a},Core,AAPL,US0378331005,1,USD,NASDAQ,LOT`);
    }
    for (let z = 0; z < 4_000; z += 1) busyAcctLines.push(`Z${z},Core,AAPL,,0,USD,NASDAQ,SUMMARY`);
    const busyAaplProvider = createTestDataProvider({
      search: async (query) => {
        const key = query.toUpperCase();
        if (key === "US0378331005" || key === "AAPL") {
          return [{ providerId: "test", symbol: "AAPL", name: "Apple", exchange: "NASDAQ", type: "EQUITY", currency: "USD" }];
        }
        return [];
      },
      getQuote: async (symbol, exchange) => createTestQuote({ symbol: symbol.split(":")[0]!, listingExchangeName: exchange ?? "NASDAQ", currency: "USD" }),
    });
    const busyAcctStarted = performance.now();
    const busyAcctFile = parsePositionsFile(busyAcctLines.join("\n"), NOW);
    const busyAcctLookup = await lookUpFilePositions(busyAcctFile.positions, { store, dataProvider: busyAaplProvider });
    const busyAcctPlan = buildPositionsImportPlan({
      file: busyAcctFile, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: busyAcctLookup.resolutions, baseCurrency: "CNY",
    });
    expect(performance.now() - busyAcctStarted).toBeLessThan(2_000);
    expect(busyAcctPlan.error).toBeUndefined();
    expect(busyAcctPlan.rows).toMatchObject([{ ticker: { metadata: { ticker: "AAPL" } }, shares: 2_000 }]);

    const busyAcctConflictCsv = [...busyAcctLines, "A42,Core,AAPL,,0,USD,NASDAQ,SUMMARY"].join("\n");
    const busyAcctConflictFile = parsePositionsFile(busyAcctConflictCsv, NOW);
    const busyAcctConflictLookup = await lookUpFilePositions(busyAcctConflictFile.positions, { store, dataProvider: busyAaplProvider });
    const busyAcctConflictPlan = buildPositionsImportPlan({
      file: busyAcctConflictFile, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: busyAcctConflictLookup.resolutions, baseCurrency: "CNY",
    });
    expect(busyAcctConflictPlan.error).toMatch(guidance);
    expect(busyAcctConflictPlan.rows).toEqual([]);
    for (const mode of ["merge", "replace"] as const) {
      const { context } = createTestCliContext({ config, store, dataProvider: busyAaplProvider });
      await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
        async () => new TextEncoder().encode(busyAcctConflictCsv))).rejects.toThrow(guidance);
    }

    // Same concentrated busy-symbol check across 1,000 named models + 4,000 distinct-model zeros on ONE account A.
    const busyModelLines = [header];
    for (let m = 0; m < 1_000; m += 1) {
      busyModelLines.push(`A,M${m},AAPL,US0378331005,2,USD,NASDAQ,SUMMARY`);
      busyModelLines.push(`A,M${m},AAPL,US0378331005,1,USD,NASDAQ,LOT`);
      busyModelLines.push(`A,M${m},AAPL,US0378331005,1,USD,NASDAQ,LOT`);
    }
    for (let z = 0; z < 4_000; z += 1) busyModelLines.push(`A,ZM${z},AAPL,,0,USD,NASDAQ,SUMMARY`);
    const busyModelStarted = performance.now();
    const busyModelFile = parsePositionsFile(busyModelLines.join("\n"), NOW);
    const busyModelLookup = await lookUpFilePositions(busyModelFile.positions, { store, dataProvider: busyAaplProvider });
    const busyModelPlan = buildPositionsImportPlan({
      file: busyModelFile, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: busyModelLookup.resolutions, baseCurrency: "CNY",
    });
    expect(performance.now() - busyModelStarted).toBeLessThan(2_000);
    expect(busyModelPlan.error).toBeUndefined();
    expect(busyModelPlan.rows).toMatchObject([{ ticker: { metadata: { ticker: "AAPL" } }, shares: 2_000 }]);

    const busyModelConflictFile = parsePositionsFile([...busyModelLines, "A,M42,AAPL,,0,USD,NASDAQ,SUMMARY"].join("\n"), NOW);
    const busyModelConflictLookup = await lookUpFilePositions(busyModelConflictFile.positions, { store, dataProvider: busyAaplProvider });
    expect(buildPositionsImportPlan({
      file: busyModelConflictFile, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: busyModelConflictLookup.resolutions, baseCurrency: "CNY",
    }).error).toMatch(guidance);

    // Deterministic plan work-ceiling refusal: 750 distinct valid ISINs sharing bare symbol AAPL under one scope
    // exceed the safe pair-check ceiling and refuse atomically with actionable guidance and zero SQLite writes.
    const makeValidIsin = (index: number): string => {
      const body = `XX${String(index).padStart(9, "0")}`;
      const digits = [...body].map((ch) => /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55)).join("");
      let sum = 0;
      for (let k = 0; k < digits.length; k += 1) {
        const d = Number(digits[digits.length - 1 - k]) * (k % 2 === 0 ? 2 : 1);
        sum += d > 9 ? d - 9 : d;
      }
      return `${body}${(10 - (sum % 10)) % 10}`;
    };
    const ceilingLines = [header];
    const ceilingResolutions = new Map<string, ImportSymbolResolution>();
    const ceilingByIsin = new Map<string, InstrumentSearchResult[]>();
    for (let i = 0; i < 750; i += 1) {
      const isin = makeValidIsin(i);
      ceilingLines.push(`A,Core,AAPL,${isin},1,USD,SMART,SUMMARY`);
      ceilingResolutions.set(isin, { ticker: createTestTicker(`AAPL${i}`, `Apple ${i}`, { exchange: "NASDAQ", currency: "USD", isin }) });
      ceilingByIsin.set(isin, [{ providerId: "test", symbol: `AAPL${i}`, name: `Apple ${i}`, exchange: "NASDAQ", type: "EQUITY", currency: "USD" }]);
    }
    const ceilingCsv = ceilingLines.join("\n");
    const ceilingFile = parsePositionsFile(ceilingCsv, NOW);
    const ceilingStarted = performance.now();
    const ceilingPlan = buildPositionsImportPlan({
      file: ceilingFile, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: ceilingResolutions, baseCurrency: "CNY",
    });
    expect(performance.now() - ceilingStarted).toBeLessThan(2_000);
    expect(ceilingPlan.error).toMatch(/too many overlapping.*Export one level of detail/i);
    expect(ceilingPlan.rows).toEqual([]);
    expect(() => applyPositionsImportPlan(ceilingPlan, {
      portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
    })).toThrow(/too many overlapping/i);
    const ceilingProvider = createTestDataProvider({
      searchBatch: async (queries) => new Map(queries.map((q) => [q, ceilingByIsin.get(q.toUpperCase()) ?? []])),
      search: async (query) => ceilingByIsin.get(query.toUpperCase()) ?? [],
      getQuote: async (symbol, exchange) => createTestQuote({ symbol: symbol.split(":")[0]!, listingExchangeName: exchange ?? "NASDAQ", currency: "USD" }),
    });
    for (const mode of ["merge", "replace"] as const) {
      const { context } = createTestCliContext({ config, store, dataProvider: ceilingProvider });
      await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
        async () => new TextEncoder().encode(ceilingCsv))).rejects.toThrow(/too many overlapping.*Export one level of detail/i);
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
  } finally {
    boundPersistence.close();
  }

  // 9. Per-scope identity evidence (including missing fields) through merged positions and suppressed lots:
  // in the split Tradegate fixture with Conid added, aggregating A/Core LOT (no ISIN/Conid) with B/Core LOT (Conid 222)
  // must not let B's Conid veto comparison with A's lot against A/Core SUMMARY (ISIN DE0007164600, Conid 111, qty 0 or 7).
  const conidHeader = "ClientAccountID,Model,Symbol,ISIN,Conid,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
  const perScopeRefusals: readonly { rows: readonly string[]; provider: DataProvider }[] = [
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,0,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT",
      ],
      provider: splitTradegateProvider,
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT",
      ],
      provider: splitTradegateProvider,
    },
    // Missing venue on A's lot merged with B's FWB2 + Conid 222 lot must not let B's venue or Conid veto A's lot
    // even when DE0007164600 resolves to SAP/XETRA and merged SAP resolves to SAP/FWB2.
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,0,EUR,XETRA,SUMMARY",
        "A,Core,SAP,,,4,EUR,,LOT",
        "B,Core,SAP,,222,2,EUR,FWB2,LOT",
      ],
      provider: dualSapProvider,
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,XETRA,SUMMARY",
        "A,Core,SAP,,,4,EUR,,LOT",
        "B,Core,SAP,,222,2,EUR,FWB2,LOT",
      ],
      provider: dualSapProvider,
    },
    // Suppressed lot with missing Conid under A/Core SUMMARY (Conid 111) still preserves missing Conid against A/blank SUMMARY (Conid 222).
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,DE0007164600,,4,EUR,TRADEGATE,LOT",
        "A,,SAP,,222,0,EUR,TRADEGATE,SUMMARY",
      ],
      provider: splitTradegateProvider,
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,DE0007164600,,4,EUR,TRADEGATE,LOT",
        "A,,SAP,,222,7,EUR,TRADEGATE,SUMMARY",
      ],
      provider: splitTradegateProvider,
    },
    // Netted-to-zero lots (A +4 and B -4) must preserve A's missing-Conid evidence against A's split-destination
    // 7-share or 0-share summary (with writable distinct account C lot for the zero-summary variant).
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,-4,EUR,TRADEGATE,LOT",
      ],
      provider: splitTradegateProvider,
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,0,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,-4,EUR,TRADEGATE,LOT",
        "C,Core,SAP,DE0007164600,111,1,EUR,TRADEGATE,LOT",
      ],
      provider: splitTradegateProvider,
    },
    // ISIN-only summary against symbol-only netted lots links via read-only validation lookup.
    {
      rows: [
        "A,Core,,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,-4,EUR,TRADEGATE,LOT",
      ],
      provider: splitTradegateProvider,
    },
    {
      rows: [
        "A,Core,,DE0007164600,111,0,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,-4,EUR,TRADEGATE,LOT",
        "C,Core,SAP,DE0007164600,111,1,EUR,TRADEGATE,LOT",
      ],
      provider: splitTradegateProvider,
    },
    // Netted rolled-up SUMMARY (+7 and -7) still preserves covered lot's missing Conid against A/blank SUMMARY (Conid 222).
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,DE0007164600,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,DE0007164600,222,-7,EUR,TRADEGATE,SUMMARY",
        "A,,SAP,,222,7,EUR,TRADEGATE,SUMMARY",
      ],
      provider: splitTradegateProvider,
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,DE0007164600,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,DE0007164600,222,-7,EUR,TRADEGATE,SUMMARY",
        "A,,SAP,,222,0,EUR,TRADEGATE,SUMMARY",
        "C,Core,SAP,DE0007164600,111,1,EUR,TRADEGATE,LOT",
      ],
      provider: splitTradegateProvider,
    },
  ];
  const perScopeRefusalPersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(perScopeRefusalPersistence);
    const holdings = await store.loadAllTickers();
    const tencentBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "0700")!.metadata.positions);
    const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
    const changes = () => perScopeRefusalPersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    for (const { rows, provider } of perScopeRefusals) {
      for (const mode of ["merge", "replace"] as const) {
        for (const order of [rows, [...rows].toReversed()]) {
          const csv = [conidHeader, ...order].join("\n");
          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, {
            tickers: new Map(holdings.map((h) => [h.metadata.ticker, h])),
            store,
            dataProvider: provider,
          });
          const plan = buildPositionsImportPlan({
            file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
          });
          expect(plan.error).toMatch(guidance);
          expect(plan.rows).toEqual([]);
          expect(() => applyPositionsImportPlan(plan, {
            portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
          })).toThrow(guidance);
          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider: provider }, { dryRun });
            await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
              async () => new TextEncoder().encode(csv))).rejects.toThrow(guidance);
          }
        }
      }
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
    expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(tencentBefore);
    expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
    expect(await store.loadTicker("SAP")).toBeNull();
  } finally {
    perScopeRefusalPersistence.close();
  }
  const perScopeControls: readonly { rows: readonly string[]; expected: Record<string, number> }[] = [
    // Distinct account + Conid (no A/Core LOT): retains distinct B/Core LOT alongside qty 0 or 7 A/Core SUMMARY.
    {
      rows: ["A,Core,SAP,DE0007164600,111,0,EUR,TRADEGATE,SUMMARY", "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT"],
      expected: { XETRA: 2 },
    },
    {
      rows: ["A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY", "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT"],
      expected: { FWB2: 7, XETRA: 2 },
    },
    // Distinct named model on A's lot (merged with B's lot): retains both destinations cleanly.
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,0,EUR,TRADEGATE,SUMMARY",
        "A,Growth,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT",
      ],
      expected: { XETRA: 6 },
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Growth,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT",
      ],
      expected: { FWB2: 7, XETRA: 6 },
    },
    // Explicit conflicting Conid 222 on A's own lot (genuinely distinct contract from Conid 111).
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,0,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,,222,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT",
      ],
      expected: { XETRA: 6 },
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,,222,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT",
      ],
      expected: { FWB2: 7, XETRA: 6 },
    },
    // Proven same-scope rollup on A/Core (Conid 111) + distinct B/Core lot (Conid 222).
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,DE0007164600,111,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT",
      ],
      expected: { FWB2: 7, XETRA: 2 },
    },
    // Suppressed lot explicitly carrying Conid 111 stays distinct from A/blank SUMMARY carrying Conid 222.
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,DE0007164600,111,4,EUR,TRADEGATE,LOT",
        "A,,SAP,,222,0,EUR,TRADEGATE,SUMMARY",
      ],
      expected: { FWB2: 7 },
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,DE0007164600,111,4,EUR,TRADEGATE,LOT",
        "A,,SAP,,222,7,EUR,TRADEGATE,SUMMARY",
      ],
      expected: { FWB2: 7, XETRA: 7 },
    },
    // Unrelated net-zero group stays skipped without blocking a writable position or saving a ticker.
    {
      rows: [
        "C,Core,SAP,DE0007164600,111,1,EUR,TRADEGATE,LOT",
        "A,Core,MSFT,,,4,USD,NASDAQ,LOT",
        "B,Core,MSFT,,,-4,USD,NASDAQ,LOT",
      ],
      expected: { FWB2: 1 },
    },
    // Distinct-model and distinct-Conid netted lots stay skipped alongside A/Core 7-share or 0-share summary + C lot.
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Growth,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,-4,EUR,TRADEGATE,LOT",
      ],
      expected: { FWB2: 7 },
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,0,EUR,TRADEGATE,SUMMARY",
        "A,Growth,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,-4,EUR,TRADEGATE,LOT",
        "C,Core,SAP,DE0007164600,111,1,EUR,TRADEGATE,LOT",
      ],
      expected: { FWB2: 1 },
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,,222,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,-4,EUR,TRADEGATE,LOT",
      ],
      expected: { FWB2: 7 },
    },
    {
      rows: [
        "A,Core,SAP,DE0007164600,111,0,EUR,TRADEGATE,SUMMARY",
        "A,Core,SAP,,222,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,-4,EUR,TRADEGATE,LOT",
        "C,Core,SAP,DE0007164600,111,1,EUR,TRADEGATE,LOT",
      ],
      expected: { FWB2: 1 },
    },
  ];
  for (const { rows, expected } of perScopeControls) {
    for (const mode of ["merge", "replace"] as const) {
      for (const order of [rows, [...rows].toReversed()]) {
        const csv = [conidHeader, ...order].join("\n");
        const ctrlPersistence = new AppPersistence(":memory:");
        try {
          const store = await seed(ctrlPersistence);
          const holdings = await store.loadAllTickers();
          const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);

          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: splitTradegateProvider });
          const plan = buildPositionsImportPlan({
            file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
          });
          expect(plan.error).toBeUndefined();
          if (rows.some((r) => r.includes(",-4,"))) expect(plan.skipped.some((s) => s.kind === "netZero")).toBe(true);
          expect(Object.fromEntries(plan.rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual(expected);

          const { context } = createTestCliContext({ config, store, dataProvider: splitTradegateProvider });
          await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
            async () => new TextEncoder().encode(csv));
          const savedSap = Object.fromEntries((await store.loadAllTickers())
            .filter((t) => t.metadata.ticker.startsWith("SAP") && t.metadata.positions.length > 0)
            .map((t) => [t.metadata.exchange, t.metadata.positions.reduce((s, p) => s + p.shares, 0)]));
          expect(savedSap).toEqual(expected);
          expect(await store.loadTicker("MSFT")).toBeNull();
          if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
          else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
        } finally {
          ctrlPersistence.close();
        }
      }
    }
  }

  // 10. Failed lookup or an unpicked listing choice must preserve CSV scope evidence for validation
  // without ever making the failed/unpicked position writable, while unrelated lookup/choice skips stay intact.
  const unresolvedScopeRefusals: readonly { rows: readonly string[]; provider: DataProvider; unpickedKey?: string }[] = [
    // Unresolved ISIN-only SUMMARY shares Conid 111 with resolved SAP/XETRA LOT (search returns [] or throws).
    {
      rows: [
        "A,Core,,DE0007164600,111,7,EUR,XETRA,SUMMARY",
        "A,Core,SAP,,111,4,EUR,XETRA,LOT",
      ],
      provider: isinEmptyProvider,
    },
    {
      rows: [
        "A,Core,,DE0007164600,111,7,EUR,XETRA,SUMMARY",
        "A,Core,SAP,,111,4,EUR,XETRA,LOT",
      ],
      provider: isinErrorProvider,
    },
    // Unpicked listing choice (2 EUR listings for DE0007164600) sharing Conid 111 with resolved SAP/XETRA LOT.
    {
      rows: [
        "A,Core,,DE0007164600,111,7,EUR,,SUMMARY",
        "A,Core,SAP,,111,4,EUR,XETRA,LOT",
      ],
      provider: dualSapProvider,
      unpickedKey: "DE0007164600",
    },
    // Unpicked listing choice without Conid whose candidates include SAP/XETRA also refuses until resolved separately.
    {
      rows: [
        "A,Core,,DE0007164600,,7,EUR,,SUMMARY",
        "A,Core,SAP,,,4,EUR,XETRA,LOT",
      ],
      provider: dualSapProvider,
      unpickedKey: "DE0007164600",
    },
    // Fresh store: staging B's FWB2 2-share lot before A's XETRA 4-share lot gives A's lot provisional key SAP:XETR
    // while isolated choice lookup gives XETRA bare key SAP; A's overlapping 7-share summary must still refuse when
    // unpicked or explicitly skipped.
    {
      rows: [
        "B,Core,SAP,,,2,EUR,FWB2,LOT",
        "A,Core,SAP,,,4,EUR,XETRA,LOT",
        "A,Core,,DE0007164600,,7,EUR,,SUMMARY",
      ],
      provider: dualSapProvider,
      unpickedKey: "DE0007164600",
    },
  ];
  const unresolvedPersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(unresolvedPersistence);
    const holdings = await store.loadAllTickers();
    const tencentBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "0700")!.metadata.positions);
    const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
    const changes = () => unresolvedPersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    for (const { rows, provider, unpickedKey } of unresolvedScopeRefusals) {
      for (const mode of ["merge", "replace"] as const) {
        for (const order of [rows, [...rows].toReversed()]) {
          const csv = [conidHeader, ...order].join("\n");
          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, {
            tickers: new Map(holdings.map((h) => [h.metadata.ticker, h])),
            store,
            dataProvider: provider,
          });
          // Verify differing provisional keys on the fresh-store FWB2-before-XETRA case (B=SAP/FWB2, A=SAP:XETR/XETRA, choice=SAP/XETRA).
          if (order[0] === "B,Core,SAP,,,2,EUR,FWB2,LOT") {
            const fwbPos = file.positions.find((p) => p.exchange === "FWB2")!;
            const xetraPos = file.positions.find((p) => p.exchange === "XETRA")!;
            const fwbRes = lookup.resolutions.get(fwbPos.lookupSymbol);
            const xetraRes = lookup.resolutions.get(xetraPos.lookupSymbol);
            const sumRes = lookup.resolutions.get("DE0007164600");
            expect(fwbRes && "ticker" in fwbRes ? [fwbRes.ticker.metadata.ticker, fwbRes.ticker.metadata.exchange] : null).toEqual(["SAP", "FWB2"]);
            expect(xetraRes && "ticker" in xetraRes ? [xetraRes.ticker.metadata.ticker, xetraRes.ticker.metadata.exchange] : null).toEqual(["SAP:XETR", "XETRA"]);
            const xetraChoice = sumRes && "choices" in sumRes ? sumRes.choices.find((o) => o.ticker.metadata.exchange === "XETRA")?.ticker : null;
            expect(xetraChoice ? [xetraChoice.metadata.ticker, xetraChoice.metadata.exchange] : null).toEqual(["SAP", "XETRA"]);
          }
          // Test unpicked (undefined) and explicitly skipped (null) paths for listing choices.
          const pickVariants: (ReadonlyMap<string, TickerRecord | null> | undefined)[] = unpickedKey
            ? [undefined, new Map([[unpickedKey, null]])]
            : [undefined];
          for (const picks of pickVariants) {
            const plan = buildPositionsImportPlan({
              file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY", picks,
            });
            expect(plan.error).toMatch(guidance);
            expect(plan.rows).toEqual([]);
            expect(() => applyPositionsImportPlan(plan, {
              portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
            })).toThrow(guidance);
          }
          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider: provider }, { dryRun });
            await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
              async () => new TextEncoder().encode(csv))).rejects.toThrow(guidance);
          }
        }
      }
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
    expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(tencentBefore);
    expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
    expect((await store.loadAllTickers()).filter((t) => t.metadata.ticker.startsWith("SAP"))).toEqual([]);
  } finally {
    unresolvedPersistence.close();
  }
  // Unrelated failed lookups and unpicked choices stay skipped (never writable), Merge imports the resolved lot,
  // Replace refuses cleanly via replaceBlocker (not IBKR_SCOPE_CONFLICT) with zero writes, and picking a distinct
  // venue for an unpicked no-Conid choice resolves both destinations cleanly.
  const unrelatedUnresolvedCases: readonly { rows: readonly string[]; provider: DataProvider; skipKind: "lookup" | "choose" }[] = [
    {
      rows: [
        "A,Core,,US9999999991,999,7,EUR,XETRA,SUMMARY",
        "A,Core,SAP,,111,4,EUR,XETRA,LOT",
      ],
      provider: isinEmptyProvider,
      skipKind: "lookup",
    },
    {
      rows: [
        "A,Core,,US9999999991,,7,EUR,XETRA,SUMMARY",
        "A,Core,SAP,,111,4,EUR,XETRA,LOT",
      ],
      provider: isinEmptyProvider,
      skipKind: "lookup",
    },
    {
      rows: [
        "A,Core,,DE0007164600,999,7,EUR,,SUMMARY",
        "A,Core,SAP,,111,4,EUR,XETRA,LOT",
      ],
      provider: dualSapProvider,
      skipKind: "choose",
    },
  ];
  for (const { rows, provider, skipKind } of unrelatedUnresolvedCases) {
    for (const order of [rows, [...rows].toReversed()]) {
      const csv = [conidHeader, ...order].join("\n");
      // Merge: unrelated failed/unpicked row stays skipped (never writable); SAP/XETRA = 4 imports cleanly.
      const mergePersistence = new AppPersistence(":memory:");
      try {
        const store = await seed(mergePersistence);
        const holdings = await store.loadAllTickers();
        const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
        const file = parsePositionsFile(csv, NOW);
        const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: provider });
        const plan = buildPositionsImportPlan({
          file, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
        });
        expect(plan.error).toBeUndefined();
        expect(plan.rows).toMatchObject([{ ticker: { metadata: { ticker: "SAP", exchange: "XETRA" } }, shares: 4 }]);
        expect(plan.skipped).toMatchObject([{ kind: skipKind }]);
        const { context } = createTestCliContext({ config, store, dataProvider: provider });
        await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode: "merge" }, context,
          async () => new TextEncoder().encode(csv));
        expect((await store.loadTicker("SAP"))?.metadata.positions).toMatchObject([{ shares: 4 }]);
        expect(await store.loadTicker("US9999999991")).toBeNull();
        expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
      } finally {
        mergePersistence.close();
      }
      // Replace: refused via replaceBlocker (not scope conflict) with zero SQLite writes or migrations.
      const replacePersistence = new AppPersistence(":memory:");
      try {
        const store = await seed(replacePersistence);
        const holdings = await store.loadAllTickers();
        const changes = () => replacePersistence.database.connection.query("SELECT total_changes()").get();
        const before = changes();
        const file = parsePositionsFile(csv, NOW);
        const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: provider });
        const plan = buildPositionsImportPlan({
          file, portfolio: hkPortfolio, mode: "replace", holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
        });
        expect(plan.error).toBeUndefined();
        expect(plan.replaceBlockers).toMatchObject([{ kind: skipKind }]);
        expect(replaceRefusal(plan)).toMatch(/Replace needs every position/);
        const { context } = createTestCliContext({ config, store, dataProvider: provider });
        await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode: "replace" }, context,
          async () => new TextEncoder().encode(csv))).rejects.toThrow(/Replace needs every position/);
        expect(changes()).toEqual(before);
        expect(await store.loadAllTickers()).toEqual(holdings);
      } finally {
        replacePersistence.close();
      }
    }
  }
  // Fresh store (no preseeded SAP): picking FWB2 for A's DE0007164600 summary alongside B's XETRA lot must
  // keep different venues separate even when both provisionally claim bare `SAP`, persisting 7 FWB2 and 4 XETRA
  // under distinct keys without persisting or mutating live staging with unpicked or losing candidates.
  const freshPickRows = [
    "A,Core,,DE0007164600,,7,EUR,,SUMMARY",
    "B,Core,SAP,,,4,EUR,XETRA,LOT",
  ];
  for (const mode of ["merge", "replace"] as const) {
    for (const order of [freshPickRows, [...freshPickRows].toReversed()]) {
      const pickCsv = [conidHeader, ...order].join("\n");
      // Shared PF + SQLite persistence on a fresh store (no preseeded SAP).
      const pickPersistence = new AppPersistence(":memory:");
      try {
        const store = await seed(pickPersistence);
        const holdings = await store.loadAllTickers();
        const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
        const changes = () => pickPersistence.database.connection.query("SELECT total_changes()").get();
        const beforeLookup = changes();
        const file = parsePositionsFile(pickCsv, NOW);
        const lookup = await lookUpFilePositions(file.positions, {
          tickers: new Map(holdings.map((h) => [h.metadata.ticker, h])),
          store,
          dataProvider: dualSapProvider,
        });
        expect(changes()).toEqual(beforeLookup);
        const choice = lookup.resolutions.get("DE0007164600");
        const lotRes = lookup.resolutions.get("SAP");
        expect(choice && "choices" in choice).toBe(true);
        expect(lotRes && "ticker" in lotRes).toBe(true);
        const opts = choice && "choices" in choice ? choice.choices : [];
        const fwbTicker = opts.find((o) => o.ticker.metadata.exchange === "FWB2")!.ticker;
        const xetraChoiceTicker = opts.find((o) => o.ticker.metadata.exchange === "XETRA")!.ticker;
        // Both isolated FWB2 choice and shared XETRA lot provisionally claim bare `SAP` on a fresh store.
        expect(fwbTicker.metadata.ticker).toBe("SAP");
        expect(lotRes && "ticker" in lotRes ? lotRes.ticker.metadata.ticker : null).toBe("SAP");
        // Unpicked/losing choice candidates never mutate live store or leak into persisted tickers.
        expect((await store.loadAllTickers()).filter((t) => t.metadata.ticker.startsWith("SAP"))).toEqual([]);
        expect(xetraChoiceTicker.metadata.isin).toBe("DE0007164600");
        expect(lotRes && "ticker" in lotRes ? lotRes.ticker.metadata.isin : undefined).toBeUndefined();

        const pickedFwb = buildPositionsImportPlan({
          file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
          picks: new Map([["DE0007164600", fwbTicker]]),
        });
        expect(pickedFwb.error).toBeUndefined();
        expect(pickedFwb.rows).toHaveLength(2);
        expect(new Set(pickedFwb.rows.map((r) => r.ticker.metadata.ticker)).size).toBe(2);
        expect(Object.fromEntries(pickedFwb.rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual({ FWB2: 7, XETRA: 4 });
        const applied = applyPositionsImportPlan(pickedFwb, {
          portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
        });
        await store.saveTickers(applied.tickers);
        const persistedSap = (await store.loadAllTickers()).filter((t) => t.metadata.ticker.startsWith("SAP"));
        expect(persistedSap).toHaveLength(2);
        expect(Object.fromEntries(persistedSap.map((t) => [t.metadata.exchange, t.metadata.positions.reduce((s, p) => s + p.shares, 0)])))
          .toEqual({ FWB2: 7, XETRA: 4 });
        expect(persistedSap.find((t) => t.metadata.exchange === "XETRA")?.metadata.isin).toBeUndefined();
        expect(persistedSap.find((t) => t.metadata.exchange === "FWB2")?.metadata.isin).toBe("DE0007164600");
        if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
        else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
      } finally {
        pickPersistence.close();
      }
      // Unpicked/skipped distinct-account choice: Merge persists only B's XETRA lot (never unpicked FWB2);
      // Replace refuses cleanly with zero SQLite writes or migrations.
      const unpickedDistinctPersistence = new AppPersistence(":memory:");
      try {
        const store = await seed(unpickedDistinctPersistence);
        const holdings = await store.loadAllTickers();
        const changes = () => unpickedDistinctPersistence.database.connection.query("SELECT total_changes()").get();
        const before = changes();
        const file = parsePositionsFile(pickCsv, NOW);
        const lookup = await lookUpFilePositions(file.positions, {
          tickers: new Map(holdings.map((h) => [h.metadata.ticker, h])),
          store,
          dataProvider: dualSapProvider,
        });
        for (const picks of [undefined, new Map<string, TickerRecord | null>([["DE0007164600", null]])]) {
          const plan = buildPositionsImportPlan({
            file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY", picks,
          });
          expect(plan.error).toBeUndefined();
          expect(plan.rows).toMatchObject([{ ticker: { metadata: { exchange: "XETRA" } }, shares: 4 }]);
          if (mode === "replace") {
            expect(replaceRefusal(plan)).toMatch(/Replace needs every position/);
            expect(() => applyPositionsImportPlan(plan, {
              portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
            })).toThrow(/Replace needs every position/);
          }
        }
        const { context } = createTestCliContext({ config, store, dataProvider: dualSapProvider });
        if (mode === "merge") {
          await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
            async () => new TextEncoder().encode(pickCsv));
          const persistedSap = (await store.loadAllTickers()).filter((t) => t.metadata.ticker.startsWith("SAP"));
          expect(persistedSap.map((t) => [t.metadata.exchange, t.metadata.positions.reduce((s, p) => s + p.shares, 0)]))
            .toEqual([["XETRA", 4]]);
        } else {
          await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
            async () => new TextEncoder().encode(pickCsv))).rejects.toThrow(/Replace needs every position/);
          expect(changes()).toEqual(before);
          expect(await store.loadAllTickers()).toEqual(holdings);
        }
      } finally {
        unpickedDistinctPersistence.close();
      }
      // Disposable CLI SQLite with --listing picking FWB2 persists 7 FWB2 and 4 XETRA separately in both orders and modes.
      const cliPickPersistence = new AppPersistence(":memory:");
      try {
        const store = await seed(cliPickPersistence);
        const holdings = await store.loadAllTickers();
        const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
        const { context } = createTestCliContext({ config, store, dataProvider: dualSapProvider });
        await importPositionsFileCommand(
          { path: "-", name: hkPortfolio.name, mode, listings: new Map([["DE0007164600", "SAP:FWB2"]]) },
          context,
          async () => new TextEncoder().encode(pickCsv),
        );
        const persistedSap = (await store.loadAllTickers()).filter((t) => t.metadata.ticker.startsWith("SAP"));
        expect(persistedSap).toHaveLength(2);
        expect(Object.fromEntries(persistedSap.map((t) => [t.metadata.exchange, t.metadata.positions.reduce((s, p) => s + p.shares, 0)])))
          .toEqual({ FWB2: 7, XETRA: 4 });
        if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
        else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
      } finally {
        cliPickPersistence.close();
      }
    }
  }
  // Same-account fresh-store pick check: picking FWB2 separates both venues; picking XETRA keeps the scope refusal,
  // and choice lookup never mutates a live staged ticker in place.
  const sameAcctPickPersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(sameAcctPickPersistence);
    const liveStagedSap = createTestTicker("SAP", "Existing Staged", { exchange: "XETRA", currency: "EUR" });
    const stagedBefore = structuredClone(liveStagedSap);
    const holdings = await store.loadAllTickers();
    const sameAcctCsv = [
      conidHeader,
      "A,Core,,DE0007164600,,7,EUR,,SUMMARY",
      "A,Core,SAP,,,4,EUR,XETRA,LOT",
    ].join("\n");
    const file = parsePositionsFile(sameAcctCsv, NOW);
    const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: dualSapProvider });
    const choice = lookup.resolutions.get("DE0007164600");
    const opts = choice && "choices" in choice ? choice.choices : [];
    const fwbTicker = opts.find((o) => o.ticker.metadata.exchange === "FWB2")!.ticker;
    const xetraTicker = opts.find((o) => o.ticker.metadata.exchange === "XETRA")!.ticker;
    const pickedFwb = buildPositionsImportPlan({
      file, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
      picks: new Map([["DE0007164600", fwbTicker]]),
    });
    expect(pickedFwb.error).toBeUndefined();
    expect(Object.fromEntries(pickedFwb.rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual({ FWB2: 7, XETRA: 4 });
    const pickedXetra = buildPositionsImportPlan({
      file, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
      picks: new Map([["DE0007164600", xetraTicker]]),
    });
    expect(pickedXetra.error).toMatch(guidance);
    expect(pickedXetra.rows).toEqual([]);
    // Passing a live staged repository into lookUpFilePositions must not mutate existing staged records during choice lookup.
    const liveStagingStore = {
      ...store,
      loadTicker: async (symbol: string) => symbol === "SAP" ? liveStagedSap : await store.loadTicker(symbol),
      loadAllTickers: async () => [...(await store.loadAllTickers()), liveStagedSap],
      saveTicker: async () => { throw new Error("lookup must not save to live store"); },
      createTicker: async () => { throw new Error("lookup must not create in live store"); },
    } as unknown as TickerRepository;
    await lookUpFilePositions(file.positions, { store: liveStagingStore, dataProvider: dualSapProvider });
    expect(liveStagedSap).toEqual(stagedBefore);
  } finally {
    sameAcctPickPersistence.close();
  }

  // 11. Legacy saved bare SAP with blank exchange (inside target OR in another portfolio only):
  // distinct FWB2 and XETRA import groups cannot prove ownership of bare SAP, so both shared PF
  // and disposable CLI SQLite refuse atomically before any writes or staged migrations without
  // cloning other-portfolio lots/memberships/watchlists or writing two destinations to one key.
  const ownershipGuidance = /has no listing exchange.*cannot tell which SAP listing \(FWB2, XETRA\) owns it/i;
  const otherPortfolioLot = {
    portfolio: "other",
    shares: 10,
    avgCost: 120,
    currency: "EUR",
    broker: "manual" as const,
    dateAcquired: "2024-03-10",
    costFxRate: 1.08,
    costFxCurrency: "USD",
    costFxSource: "manual" as const,
  };
  const targetLegacyLots = [
    {
      portfolio: "main",
      shares: 2,
      avgCost: 115,
      currency: "EUR",
      broker: "manual" as const,
      dateAcquired: "2024-02-01",
      costFxRate: 0.91,
      costFxCurrency: "CNY",
      costFxSource: "manual" as const,
    },
    {
      portfolio: "main",
      shares: 3,
      avgCost: 125,
      currency: "EUR",
      broker: "manual" as const,
      dateAcquired: "2024-04-01",
      costFxRate: 0.89,
      costFxCurrency: "CNY",
      costFxSource: "close" as const,
      costFxDate: "2024-03-29",
    },
  ];
  const legacySapSeeds: readonly { label: string; sap: TickerRecord }[] = [
    {
      label: "outside-target",
      sap: createTestTicker("SAP", "SAP Legacy", {
        exchange: "",
        currency: "EUR",
        portfolios: ["other"],
        watchlists: ["watch-1"],
        tags: ["core"],
        custom: { note: "keep" },
        positions: [otherPortfolioLot],
      }),
    },
    {
      label: "inside-target",
      sap: createTestTicker("SAP", "SAP Legacy", {
        exchange: "",
        currency: "EUR",
        portfolios: ["main"],
        watchlists: ["watch-1"],
        tags: ["core"],
        custom: { note: "keep" },
        positions: targetLegacyLots,
      }),
    },
  ];
  for (const { label, sap } of legacySapSeeds) {
    const legacyPersistence = new AppPersistence(":memory:");
    try {
      const store = await seed(legacyPersistence);
      await store.saveTicker(structuredClone(sap));
      const allBefore = await store.loadAllTickers();
      const targetHoldings = allBefore.filter((t) => t.metadata.portfolios.includes("main"));
      const tencentBefore = structuredClone(allBefore.find((h) => h.metadata.ticker === "0700")!.metadata.positions);
      const xiaomiBefore = structuredClone(allBefore.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
      const sapBefore = structuredClone(allBefore.find((h) => h.metadata.ticker === "SAP")!);
      const changes = () => legacyPersistence.database.connection.query("SELECT total_changes()").get();
      const before = changes();
      for (const mode of ["merge", "replace"] as const) {
        for (const order of [freshPickRows, [...freshPickRows].toReversed()]) {
          const csv = [conidHeader, ...order].join("\n");
          const file = parsePositionsFile(csv, NOW);
          const lookup = await lookUpFilePositions(file.positions, {
            tickers: new Map(allBefore.map((t) => [t.metadata.ticker, t])),
            store,
            dataProvider: dualSapProvider,
          });
          const choice = lookup.resolutions.get("DE0007164600");
          expect(choice && "choices" in choice, label).toBe(true);
          const fwbTicker = choice && "choices" in choice
            ? choice.choices.find((o) => o.ticker.metadata.exchange === "FWB2")!.ticker
            : null;
          expect(fwbTicker, label).not.toBeNull();
          const plan = buildPositionsImportPlan({
            file,
            portfolio: hkPortfolio,
            mode,
            holdings: targetHoldings,
            resolutions: lookup.resolutions,
            baseCurrency: "CNY",
            picks: new Map([["DE0007164600", fwbTicker!]]),
          });
          expect(plan.error, `${label} ${mode}`).toMatch(ownershipGuidance);
          expect(plan.rows).toEqual([]);
          expect(() => applyPositionsImportPlan(plan, {
            portfolioId: "main", config, holdings: targetHoldings, current: (k) => targetHoldings.find((h) => h.metadata.ticker === k),
          })).toThrow(ownershipGuidance);
          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider: dualSapProvider }, { dryRun });
            await expect(importPositionsFileCommand(
              { path: "-", name: hkPortfolio.name, mode, listings: new Map([["DE0007164600", "SAP:FWB2"]]) },
              context,
              async () => new TextEncoder().encode(csv),
            )).rejects.toThrow(ownershipGuidance);
          }
        }
      }
      expect(changes()).toEqual(before);
      expect(await store.loadAllTickers()).toEqual(allBefore);
      expect(await store.loadTicker("SAP")).toEqual(sapBefore);
      expect(await store.loadTicker("SAP:XFRA")).toBeNull();
      expect(await store.loadTicker("SAP:XETR")).toBeNull();
      expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(tencentBefore);
      expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
      expect(await store.loadTicker("SHOP.TO")).not.toBeNull();
    } finally {
      legacyPersistence.close();
    }
  }
  // Positive control: when saved SAP in another portfolio has a concrete exchange (XETRA),
  // ownership is proven: FWB2 gets a clean new SAP:XFRA without cloning other-portfolio lots,
  // memberships, watchlists, or tags, while XETRA updates SAP preserving the other portfolio intact.
  const concreteOtherSap = createTestTicker("SAP", "SAP XETRA", {
    exchange: "XETRA",
    currency: "EUR",
    portfolios: ["other"],
    watchlists: ["watch-1"],
    tags: ["core"],
    custom: { note: "keep" },
    positions: [otherPortfolioLot],
  });
  for (const mode of ["merge", "replace"] as const) {
    for (const order of [freshPickRows, [...freshPickRows].toReversed()]) {
      const csv = [conidHeader, ...order].join("\n");
      // Shared PF + SQLite persistence
      const pfCtrlPersistence = new AppPersistence(":memory:");
      try {
        const store = await seed(pfCtrlPersistence);
        await store.saveTicker(structuredClone(concreteOtherSap));
        const allBefore = await store.loadAllTickers();
        const targetHoldings = allBefore.filter((t) => t.metadata.portfolios.includes("main"));
        const xiaomiBefore = structuredClone(targetHoldings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);
        const file = parsePositionsFile(csv, NOW);
        const lookup = await lookUpFilePositions(file.positions, {
          tickers: new Map(allBefore.map((t) => [t.metadata.ticker, t])),
          store,
          dataProvider: dualSapProvider,
        });
        const choice = lookup.resolutions.get("DE0007164600");
        const fwbTicker = choice && "choices" in choice
          ? choice.choices.find((o) => o.ticker.metadata.exchange === "FWB2")!.ticker
          : null;
        const plan = buildPositionsImportPlan({
          file,
          portfolio: hkPortfolio,
          mode,
          holdings: targetHoldings,
          resolutions: lookup.resolutions,
          baseCurrency: "CNY",
          picks: new Map([["DE0007164600", fwbTicker!]]),
        });
        expect(plan.error).toBeUndefined();
        expect(Object.fromEntries(plan.rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual({ FWB2: 7, XETRA: 4 });
        const applied = applyPositionsImportPlan(plan, {
          portfolioId: "main", config, holdings: targetHoldings, current: (k) => targetHoldings.find((h) => h.metadata.ticker === k),
        });
        await store.saveTickers(applied.tickers);
        const savedXetra = await store.loadTicker("SAP");
        const savedFwb = await store.loadTicker("SAP:XFRA");
        expect(savedFwb?.metadata).toMatchObject({
          ticker: "SAP:XFRA",
          exchange: "FWB2",
          isin: "DE0007164600",
          portfolios: ["main"],
          watchlists: [],
          tags: [],
          custom: {},
        });
        expect(savedFwb?.metadata.positions).toMatchObject([{ portfolio: "main", shares: 7 }]);
        expect(savedXetra?.metadata).toMatchObject({
          ticker: "SAP",
          exchange: "XETRA",
          watchlists: ["watch-1"],
          tags: ["core"],
          custom: { note: "keep" },
        });
        expect(savedXetra?.metadata.portfolios.sort()).toEqual(["main", "other"]);
        expect(savedXetra?.metadata.positions.filter((p) => p.portfolio === "other")).toEqual([otherPortfolioLot]);
        expect(savedXetra?.metadata.positions.filter((p) => p.portfolio === "main")).toMatchObject([{ portfolio: "main", shares: 4 }]);
        if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
        else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
      } finally {
        pfCtrlPersistence.close();
      }
      // Disposable CLI SQLite with --listing DE0007164600=SAP:FWB2
      const cliCtrlPersistence = new AppPersistence(":memory:");
      try {
        const store = await seed(cliCtrlPersistence);
        await store.saveTicker(structuredClone(concreteOtherSap));
        const xiaomiBefore = structuredClone((await store.loadTicker("1810"))!.metadata.positions);
        const { context } = createTestCliContext({ config, store, dataProvider: dualSapProvider });
        await importPositionsFileCommand(
          { path: "-", name: hkPortfolio.name, mode, listings: new Map([["DE0007164600", "SAP:FWB2"]]) },
          context,
          async () => new TextEncoder().encode(csv),
        );
        const savedXetra = await store.loadTicker("SAP");
        const savedFwb = await store.loadTicker("SAP:XFRA");
        expect(savedFwb?.metadata).toMatchObject({
          ticker: "SAP:XFRA",
          exchange: "FWB2",
          portfolios: ["main"],
          watchlists: [],
          tags: [],
          custom: {},
        });
        expect(savedFwb?.metadata.positions).toMatchObject([{ portfolio: "main", shares: 7 }]);
        expect(savedXetra?.metadata.positions.filter((p) => p.portfolio === "other")).toEqual([otherPortfolioLot]);
        expect(savedXetra?.metadata.positions.filter((p) => p.portfolio === "main")).toMatchObject([{ portfolio: "main", shares: 4 }]);
        expect(savedXetra?.metadata.watchlists).toEqual(["watch-1"]);
        expect(savedXetra?.metadata.tags).toEqual(["core"]);
        expect(savedXetra?.metadata.custom).toEqual({ note: "keep" });
        if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
        else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
      } finally {
        cliCtrlPersistence.close();
      }
    }
  }
  // Direct buildPositionsImportPlan guard: even if a picked FWB2 TickerRecord provisionally carries
  // bare `SAP` plus another portfolio's saved state, qualifying it to SAP:XFRA never clones that state.
  const directFile = parsePositionsFile([conidHeader, ...freshPickRows].join("\n"), NOW);
  const contaminatedFwb = {
    ...structuredClone(concreteOtherSap),
    metadata: { ...structuredClone(concreteOtherSap.metadata), exchange: "FWB2", isin: "DE0007164600" },
  };
  const directPlan = buildPositionsImportPlan({
    file: directFile,
    portfolio: hkPortfolio,
    mode: "merge",
    holdings: [],
    savedTickers: [concreteOtherSap],
    resolutions: new Map<string, ImportSymbolResolution>([
      ["DE0007164600", { choices: [{ ticker: contaminatedFwb, detail: "FWB2 · EUR" }], reason: "choose" }],
      ["SAP", { ticker: structuredClone(concreteOtherSap) }],
    ]),
    picks: new Map([["DE0007164600", contaminatedFwb]]),
    baseCurrency: "CNY",
  });
  expect(directPlan.error).toBeUndefined();
  const directFwbRow = directPlan.rows.find((r) => r.ticker.metadata.exchange === "FWB2")!;
  expect(directFwbRow.ticker.metadata).toMatchObject({
    ticker: "SAP:XFRA",
    exchange: "FWB2",
    isin: "DE0007164600",
    portfolios: [],
    watchlists: [],
    tags: [],
    custom: {},
    positions: [],
  });

  // 7. Market-wide US/CN labels preserve explicit symbol venues through aggregation and suppressed lots
  // without changing quote hints: collapsed NASDAQ answer refuses atomically, while separate destinations import cleanly.
  const usMarketRows = [
    "A,Core,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY",
    "A,Growth,AAPL:NYSE,US0378331005,4,USD,US,LOT",
  ];
  const usMarketWithSuppressedLot = [
    "A,Core,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY",
    "A,Core,AAPL:NASDAQ,US0378331005,4,USD,US,LOT",
    "A,Growth,AAPL:NYSE,US0378331005,4,USD,US,LOT",
  ];
  const singleNasdaqProvider = createTestDataProvider({
    search: async (query) => query === "US0378331005" || query.toUpperCase() === "AAPL"
      ? [{ providerId: "test", symbol: "AAPL", name: "Apple", exchange: "NASDAQ", type: "EQUITY", currency: "USD" }]
      : [],
    getQuote: async (symbol, exchange) => createTestQuote({ symbol: symbol.split(":")[0]!, listingExchangeName: exchange ?? "NASDAQ", currency: "USD" }),
  });
  const dualUsProvider = createTestDataProvider({
    search: async (query) => query === "US0378331005" || query.toUpperCase() === "AAPL"
      ? [
          { providerId: "test", symbol: "AAPL", name: "Apple NASDAQ", exchange: "NASDAQ", type: "EQUITY", currency: "USD" },
          { providerId: "test", symbol: "AAPL", name: "Apple NYSE", exchange: "NYSE", type: "EQUITY", currency: "USD" },
        ]
      : [],
    getQuote: async (symbol, exchange) => {
      const ex = (exchange ?? symbol.split(":")[1] ?? "NASDAQ").toUpperCase();
      return createTestQuote({ symbol: "AAPL", listingExchangeName: ex === "XNYS" ? "NYSE" : ex, currency: "USD" });
    },
  });
  // Collapsed refusal in both orders and modes (including suppressed-lot variant) with zero SQLite changes.
  const usCollapsePersistence = new AppPersistence(":memory:");
  try {
    const store = await seed(usCollapsePersistence);
    const holdings = await store.loadAllTickers();
    const changes = () => usCollapsePersistence.database.connection.query("SELECT total_changes()").get();
    const before = changes();
    for (const rows of [usMarketRows, usMarketWithSuppressedLot]) {
      for (const mode of ["merge", "replace"] as const) {
        for (const order of [rows, rows.toReversed()]) {
          const csv = [header, ...order].join("\n");
          const file = parsePositionsFile(csv, NOW);
          expect(file.positions.every((p) => p.exchange === "US")).toBe(true);
          const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider: singleNasdaqProvider });
          const plan = buildPositionsImportPlan({ file, portfolio: hkPortfolio, mode, holdings, resolutions, baseCurrency: "CNY" });
          expect(plan.error).toMatch(/conflicting listing venues/i);
          expect(plan.rows).toEqual([]);
          expect(() => applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k) }))
            .toThrow(/conflicting listing venues/i);
          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider: singleNasdaqProvider }, { dryRun });
            await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
              async () => new TextEncoder().encode(csv))).rejects.toThrow(/conflicting listing venues/i);
          }
        }
      }
    }
    expect(changes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(holdings);
  } finally {
    usCollapsePersistence.close();
  }
  // Retained separate destinations (NASDAQ = 7, NYSE = 4) in both row orders and modes through PF plan and CLI SQLite.
  const aaplNasdaq = createTestTicker("AAPL", "Apple NASDAQ", { exchange: "NASDAQ", currency: "USD" });
  const aaplNyse = createTestTicker("AAPL:XNYS", "Apple NYSE", { exchange: "NYSE", currency: "USD" });
  for (const mode of ["merge", "replace"] as const) {
    for (const order of [usMarketRows, usMarketRows.toReversed()]) {
      const csv = [header, ...order].join("\n");
      const usSeparatePersistence = new AppPersistence(":memory:");
      try {
        const store = await seed(usSeparatePersistence);
        const holdings = await store.loadAllTickers();
        const xiaomiBefore = structuredClone(holdings.find((h) => h.metadata.ticker === "1810")!.metadata.positions);

        const file = parsePositionsFile(csv, NOW);
        const nasdaqPos = file.positions.find((p) => p.symbol === "AAPL:NASDAQ")!;
        const nysePos = file.positions.find((p) => p.symbol === "AAPL:NYSE")!;
        const plan = buildPositionsImportPlan({
          file, portfolio: hkPortfolio, mode, holdings, baseCurrency: "CNY",
          resolutions: new Map([[nasdaqPos.lookupSymbol, { ticker: aaplNasdaq }], [nysePos.lookupSymbol, { ticker: aaplNyse }]]),
        });
        expect(plan.error).toBeUndefined();
        expect(Object.fromEntries(plan.rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual({ NASDAQ: 7, NYSE: 4 });

        const listings = new Map([
          [nasdaqPos.lookupSymbol, "AAPL:NASDAQ"],
          [nysePos.lookupSymbol, "AAPL:NYSE"],
        ]);
        const { context } = createTestCliContext({ config, store, dataProvider: dualUsProvider });
        await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode, listings }, context,
          async () => new TextEncoder().encode(csv));
        const saved = await store.loadAllTickers();
        const aaplPositions = Object.fromEntries(saved
          .filter((t) => t.metadata.ticker.startsWith("AAPL") && t.metadata.positions.length > 0)
          .map((t) => [t.metadata.exchange, t.metadata.positions.reduce((s, p) => s + p.shares, 0)]));
        expect(aaplPositions).toEqual({ NASDAQ: 7, NYSE: 4 });
        if (mode === "merge") expect((await store.loadTicker("1810"))?.metadata.positions).toEqual(xiaomiBefore);
        else expect((await store.loadTicker("1810"))?.metadata.positions).toEqual([]);
      } finally {
        usSeparatePersistence.close();
      }
    }
  }
  // CN market-wide label likewise preserves SSE vs SZSE symbol constraints through PF plan.
  const cnFile = parsePositionsFile([
    header,
    "A,Core,600519.SS,CNE0000018R8,7,CNY,CN,SUMMARY",
    "A,Growth,600519.SZ,CNE0000018R8,4,CNY,CN,LOT",
  ].join("\n"), NOW);
  const sseTicker = createTestTicker("600519", "Moutai SSE", { exchange: "SSE", currency: "CNY" });
  const szseTicker = createTestTicker("600519:XSHE", "Moutai SZSE", { exchange: "SZSE", currency: "CNY" });
  expect(buildPositionsImportPlan({
    file: cnFile, portfolio: hkPortfolio, mode: "merge", holdings: [], baseCurrency: "CNY",
    resolutions: new Map(cnFile.positions.map((p) => [p.lookupSymbol, { ticker: sseTicker }])),
  }).error).toMatch(/conflicting listing venues/i);
  expect(Object.fromEntries(buildPositionsImportPlan({
    file: cnFile, portfolio: hkPortfolio, mode: "merge", holdings: [], baseCurrency: "CNY",
    resolutions: new Map(cnFile.positions.map((p) => [p.lookupSymbol, { ticker: p.symbol.endsWith(".SZ") ? szseTicker : sseTicker }])),
  }).rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual({ SSE: 7, SZSE: 4 });
});

test("replace: holdings the file does not list go with their targets; a position without cost is saved without one", () => {
  const xom = createTestTicker("XOM", "Exxon Mobil", { exchange: "NYSE", portfolios: ["main"], positions: [lot(5, 100)] });
  const sap = createTestTicker("SAP", "SAP", { exchange: "XETRA", currency: "EUR" });
  const file = parsePositionsFile("Symbol,Shares,Purchase Date\nSAP,8,2021-06-01\n", NOW);
  const withTargets = { ...portfolio, targetWeights: { XOM: 40, SAP: 60 } };
  const config = { ...createDefaultConfig("/tmp/x"), portfolios: [withTargets] };
  const plan = buildPositionsImportPlan({ file, resolutions: new Map([["SAP", { ticker: sap }]]), portfolio: withTargets, holdings: [xom], mode: "replace" });
  expect(plan.removed.map((ticker) => ticker.metadata.ticker)).toEqual(["XOM"]);

  const applied = applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings: [xom], current: () => undefined });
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

describe("a plan applied after the holdings it was built on moved", () => {
  const held = (symbol: string, positions: TickerRecord["metadata"]["positions"], extra: Partial<TickerRecord["metadata"]> = {}) =>
    createTestTicker(symbol, symbol, { exchange: "NASDAQ", portfolios: ["main"], positions, ...extra });
  /** The holding with its lot in "main" resized, as an edit in the app makes it. */
  const resized = (ticker: TickerRecord, shares: number): TickerRecord => ({
    metadata: { ...ticker.metadata, positions: ticker.metadata.positions.map((position) => position.portfolio === "main" ? { ...position, shares } : position) },
  });
  const planFor = (csv: string, holdings: TickerRecord[], mode: "merge" | "replace") => {
    const file = parsePositionsFile(csv, NOW);
    const bySymbol = new Map(holdings.map((ticker) => [ticker.metadata.ticker, ticker] as const));
    const resolutions = new Map(file.positions.map((position) => [position.lookupSymbol, { ticker: bySymbol.get(position.symbol)! }] as const));
    return buildPositionsImportPlan({ file, resolutions, portfolio, holdings, mode });
  };
  /** Applied as the PF pane commits: on the saved tickers as they are now. */
  const applyNow = (plan: ReturnType<typeof planFor>, saved: TickerRecord[], config = createDefaultConfig(":memory:")) => {
    const byKey = new Map(saved.map((ticker) => [ticker.metadata.ticker, ticker] as const));
    return applyPositionsImportPlan(plan, {
      portfolioId: "main", config, holdings: saved.filter((ticker) => ticker.metadata.portfolios.includes("main")), current: (key) => byKey.get(key),
    });
  };
  const staleTickers = (apply: () => unknown) => {
    try {
      apply();
    } catch (error) {
      if (error instanceof StalePositionsImportError) return error.tickers;
      throw error;
    }
    return null;
  };
  const AAPL_8 = "Symbol,Shares,Exchange\nAAPL,8,NASDAQ\n";

  test("merge refuses a holding it sets that changed since the preview, and leaves others free to change", () => {
    const [aapl, msft] = [held("AAPL", [lot(5, 100)]), held("MSFT", [lot(2, 300)])];
    const plan = planFor(AAPL_8, [aapl, msft], "merge");
    expect(() => applyNow(plan, [resized(aapl, 6), resized(msft, 9)])).toThrow("Holdings changed since the preview (AAPL). Nothing was imported: run the import again.");
    expect(staleTickers(() => applyNow(plan, [aapl, resized(msft, 9)]))).toBeNull();
    // Removed from the portfolio since, or never saved again: the file's 8 would bring it back unseen.
    expect(staleTickers(() => applyNow(plan, [{ metadata: { ...aapl.metadata, portfolios: [], positions: [] } }, msft]))).toEqual(["AAPL"]);
    expect(staleTickers(() => applyNow(plan, [msft]))).toEqual(["AAPL"]);
  });

  test("replace refuses a changed holding, a changed removal and a holding added or removed since the preview", () => {
    const [aapl, msft, ko] = [held("AAPL", [lot(5, 100)]), held("MSFT", [lot(2, 300)]), held("KO", [lot(4, 60)])];
    const plan = planFor(`${AAPL_8}KO,4,NASDAQ\n`, [aapl, msft, ko], "replace");
    expect(plan.removed.map((ticker) => ticker.metadata.ticker)).toEqual(["MSFT"]);
    expect(staleTickers(() => applyNow(plan, [resized(aapl, 6), resized(msft, 9), ko]))).toEqual(["AAPL", "MSFT"]);
    expect(staleTickers(() => applyNow(plan, [aapl, resized(msft, 9), ko]))).toEqual(["MSFT"]);
    // KO is unchanged in the file: a replace that left it at 7 would not hold what the preview showed.
    expect(staleTickers(() => applyNow(plan, [aapl, msft, resized(ko, 7)]))).toEqual(["KO"]);
    expect(staleTickers(() => applyNow(plan, [aapl, msft, ko, held("NVDA", [lot(1, 500)])]))).toEqual(["NVDA"]);
    expect(staleTickers(() => applyNow(plan, [aapl, msft]))).toEqual(["KO"]);
    // A holding the replace removes anyway, gone already: nothing the preview showed is lost.
    expect(staleTickers(() => applyNow(plan, [aapl, ko]))).toBeNull();
  });

  test("an unchanged plan applies on the holdings as they are now, keeping edits it does not touch, lots, purchase FX and targets", () => {
    const fxLots = [{ shares: 3, costFxRate: 0.8 }, { shares: 2, costFxRate: 0.9 }].map((entry) => ({
      ...entry, portfolio: "main", broker: "manual", avgCost: 100, currency: "USD", costFxCurrency: "EUR",
    }));
    const [aapl, msft, ko] = [held("AAPL", [lot(5, 100)]), held("MSFT", fxLots), held("KO", [lot(4, 60)])];
    const withTargets = { ...portfolio, targetWeights: { AAPL: 40, MSFT: 40, KO: 20 } };
    for (const mode of ["merge", "replace"] as const) {
      const plan = planFor("Symbol,Shares\nAAPL,8\nMSFT,5\n", [aapl, msft, ko], mode);
      expect(plan.rows.map((row) => [row.ticker.metadata.ticker, row.unchanged])).toEqual([["AAPL", false], ["MSFT", true]]);
      // Since the preview: AAPL joined a watchlist and another portfolio, KO grew in a merge, and a target moved.
      const elsewhere = { ...aapl.metadata, watchlists: ["tech"], portfolios: ["main", "other"], positions: [...aapl.metadata.positions, { ...lot(1, 90), portfolio: "other" }] };
      const config = { ...createDefaultConfig(":memory:"), portfolios: [{ ...withTargets, targetWeights: { AAPL: 45, MSFT: 35, KO: 20 } }] };
      const saved = [{ metadata: elsewhere }, msft, mode === "merge" ? resized(ko, 7) : ko];
      const applied = applyNow(plan, saved, config);
      expect(applied.tickers.map((ticker) => ticker.metadata.ticker)).toEqual(mode === "merge" ? ["AAPL"] : ["AAPL", "KO"]);
      expect(applied.tickers[0]!.metadata).toMatchObject({
        watchlists: ["tech"], portfolios: ["main", "other"],
        positions: [{ ...lot(1, 90), portfolio: "other" }, { portfolio: "main", shares: 8, avgCost: 100, currency: "USD", broker: "manual" }],
      });
      // MSFT's two lots and their purchase FX are left as they are.
      expect(msft.metadata.positions).toEqual(fxLots);
      expect(applied.config?.portfolios[0]?.targetWeights ?? null).toEqual(mode === "merge" ? null : { AAPL: 45, MSFT: 35 });
      // Applied again over its own result, as after a save that failed part way: nothing it would overwrite.
      const written = new Map(applied.tickers.map((ticker) => [ticker.metadata.ticker, ticker] as const));
      expect(staleTickers(() => applyNow(plan, saved.map((ticker) => written.get(ticker.metadata.ticker) ?? ticker), config))).toBeNull();
    }
  });

  test("a no-op plan writes nothing, and still refuses once its holdings changed", () => {
    const [aapl, msft] = [held("AAPL", [lot(5, 100)]), held("MSFT", [lot(2, 300)])];
    for (const mode of ["merge", "replace"] as const) {
      const plan = planFor("Symbol,Shares\nAAPL,5\nMSFT,2\n", [aapl, msft], mode);
      expect(plan.rows.every((row) => row.unchanged) && plan.removed.length === 0).toBe(true);
      expect(applyNow(plan, [aapl, msft])).toEqual({ tickers: [], config: null });
      expect(applyNow(plan, [{ metadata: { ...aapl.metadata, watchlists: ["tech"] } }, msft])).toEqual({ tickers: [], config: null });
      expect(staleTickers(() => applyNow(plan, [aapl, resized(msft, 9)]))).toEqual(["MSFT"]);
    }
  });

  test("the CLI checks the holdings again after its lookup, refusing a changed one and keeping a change it does not touch", async () => {
    const config = { ...createDefaultConfig(":memory:"), portfolios: [portfolio] };
    for (const edit of ["touched", "untouched"] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTickers([held("AAPL", [lot(5, 100)]), held("MSFT", [lot(2, 300)])]);
        // The app, sharing the database, edits the portfolio while the command looks the file's symbols up.
        const app = new TickerRepository(persistence.tickers);
        let edited = false;
        const editInApp = async () => {
          if (edited) return;
          edited = true;
          const [aapl, msft] = [(await app.loadTicker("AAPL"))!, (await app.loadTicker("MSFT"))!];
          await app.saveTickers(edit === "touched"
            ? [resized(aapl, 6)]
            : [resized(msft, 9), { metadata: { ...aapl.metadata, watchlists: ["tech"] } }]);
        };
        const dataProvider = createTestDataProvider({
          search: async () => { await editInApp(); return []; },
          getQuote: async (symbol, exchange) => { await editInApp(); return createTestQuote({ symbol, exchangeName: exchange, currency: "USD" }); },
        });
        const { context } = createTestCliContext({ config, store, dataProvider }, { format: "json" });
        const run = importPositionsFileCommand({ path: "-", name: portfolio.name, mode: "merge" }, context,
          async () => new TextEncoder().encode(AAPL_8));
        const shares = async () => Object.fromEntries((await app.loadAllTickers()).map((ticker) => [ticker.metadata.ticker, ticker.metadata.positions[0]?.shares]));
        if (edit === "touched") {
          await expect(run).rejects.toThrow("The holdings of \"Main\" changed while the import looked up its positions (AAPL).");
          expect(await shares()).toEqual({ AAPL: 6, MSFT: 2 });
        } else {
          await run;
          expect(await shares()).toEqual({ AAPL: 8, MSFT: 9 });
          expect((await app.loadTicker("AAPL"))!.metadata.watchlists).toEqual(["tech"]);
        }
        expect(edited).toBe(true);
      } finally {
        persistence.close();
      }
    }
  });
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
        "US.AAPL250117C00200000,1,1.3,USD",
      ].join("\n"), NOW);
      const listed = [listing("0700", "HKEX", "HKD"), listing("D05", "SGX", "SGD")];
      const dataProvider = createTestDataProvider({
        search: async (query) => listed.filter((row) => row.symbol === query.toUpperCase()),
        getQuote: async (symbol, exchange) => createTestQuote({ symbol, listingExchangeName: exchange, currency: listed.find((row) => row.symbol === symbol)?.currency }),
      });
      const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
      const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [], mode: "merge" });
      expect(plan.rows.map((row) => [row.ticker.metadata.exchange, row.shares, row.avgCost, row.currency])).toEqual([
        ["HKEX", 25, 320, "HKD"], ["SGX", 20, 31.25, "SGD"],
      ]);
      expect(plan.skipped.map(({ label, reason }) => [label, reason])).toEqual([["US.AAPL250117C00200000", "option"]]);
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

describe("malformed saved exchange tolerance during portfolio CSV import", () => {
  const fixtureProvider = createTestDataProvider({
    search: async (query) => {
      const upper = query.toUpperCase();
      if (upper === "AAPL" || upper === "AAPL:NASDAQ" || upper === "US0378331005") {
        return [{ providerId: "fixture", symbol: "AAPL", name: "Apple Inc.", exchange: "NASDAQ", type: "EQUITY", currency: "USD", homeListing: true }];
      }
      if (upper === "MSFT" || upper === "MSFT:NASDAQ") {
        return [{ providerId: "fixture", symbol: "MSFT", name: "Microsoft Corp.", exchange: "NASDAQ", type: "EQUITY", currency: "USD", homeListing: true }];
      }
      if (upper === "SHOP" || upper === "SHOP:TSX") {
        return [{ providerId: "fixture", symbol: "SHOP", name: "Shopify Inc.", exchange: "TSX", type: "EQUITY", currency: "CAD", homeListing: true }];
      }
      return [];
    },
    getQuote: async (symbol, exchange) => {
      const base = symbol.toUpperCase().split(":")[0]!;
      const ex = (exchange || symbol.split(":")[1] || "").toUpperCase();
      if (base === "AAPL") return createTestQuote({ symbol: "AAPL", name: "Apple Inc.", listingExchangeName: ex || "NASDAQ", currency: "USD" });
      if (base === "MSFT") return createTestQuote({ symbol: "MSFT", name: "Microsoft Corp.", listingExchangeName: ex || "NASDAQ", currency: "USD" });
      if (base === "SHOP") return createTestQuote({ symbol: "SHOP", name: "Shopify Inc.", listingExchangeName: ex || "TSX", currency: "CAD" });
      throw new Error(`No quote for ${symbol}`);
    },
  });

  function malformedRecord(
    ticker: string,
    exchange: unknown,
    overrides: Partial<TickerRecord["metadata"]> = {},
  ): TickerRecord {
    return {
      metadata: hydrateTickerMetadata({
        ticker,
        exchange,
        currency: "USD",
        name: ticker === "OTHER" || ticker.startsWith("OTHER:") ? "Other Corp" : ticker,
        ...overrides,
      }),
    };
  }

  test("unrelated malformed saved venues survive Merge and are cleanly removed in Replace across CLI, preview and shared store paths", async () => {
    const aaplLot = {
      portfolio: "main", shares: 5, avgCost: 150, currency: "USD", broker: "manual",
      dateAcquired: "2024-05-01", costFxRate: 0.91, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const otherMainLot = {
      portfolio: "main", shares: 2, avgCost: 50, currency: "USD", broker: "manual",
      dateAcquired: "2024-04-01", costFxRate: 0.88, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const otherReserveLot = {
      portfolio: "reserve", shares: 10, avgCost: 40, currency: "USD", broker: "manual",
      dateAcquired: "2024-03-01", costFxRate: 0.85, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const csv = "Symbol,Shares,Currency\nAAPL,8,USD\n";
    const malformedVenues: readonly unknown[] = [42, 0, false, ["NASDAQ"], { code: "NASDAQ" }, "NASDAQ:NYSE"];

    for (const badVenue of malformedVenues) {
      const dir = mkdtempSync(join(tmpdir(), "gloom-malformed-venue-"));
      const persistence = new AppPersistence(join(dir, "gloom.db"));
      try {
        const store = new TickerRepository(persistence.tickers);
        const mainPf: Portfolio = { id: "main", name: "Main", currency: "USD", targetWeights: { AAPL: 60, OTHER: 40 } };
        const reservePf: Portfolio = { id: "reserve", name: "Reserve", currency: "USD", targetWeights: { OTHER: 25 } };
        const config = { ...createDefaultConfig(dir), portfolios: [mainPf, reservePf] };
        await saveConfig(config);

        const seededAapl = createTestTicker("AAPL", "Apple Inc.", {
          exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [aaplLot],
        });
        const seededOther = malformedRecord("OTHER", badVenue, {
          portfolios: ["main", "reserve"],
          watchlists: ["wl1"],
          positions: [otherMainLot, otherReserveLot],
        });
        await store.saveTickers([seededAapl, seededOther]);

        // Receipt formatting tolerates malformed venues without claiming an exchange or mutating the record.
        expect(listingFields(savedListingName(seededOther))).toEqual({
          listing: "OTHER", symbol: "OTHER", exchange: null, name: "Other Corp",
        });
        expect(seededOther.metadata.exchange).toEqual(badVenue);

        // Shared store / app preview path: Merge and Replace (plus an unsaved new ticker so local search candidates visit OTHER).
        const withNewFile = parsePositionsFile("Symbol,Shares,Currency\nAAPL,8,USD\nMSFT,3,USD\n", NOW);
        const holdingsBefore = (await store.loadAllTickers()).filter((t) => t.metadata.portfolios.includes("main"));
        const sharedLookup = await lookUpFilePositions(withNewFile.positions, { store, dataProvider: fixtureProvider });
        const mergePlan = buildPositionsImportPlan({
          file: withNewFile, resolutions: sharedLookup.resolutions, portfolio: mainPf, holdings: holdingsBefore, mode: "merge",
        });
        expect(mergePlan.error).toBeUndefined();
        expect(mergePlan.rows.map((r) => [r.ticker.metadata.ticker, r.shares])).toEqual([["AAPL", 8], ["MSFT", 3]]);
        expect(mergePlan.removed).toEqual([]);
        const mergeApplied = applyPositionsImportPlan(mergePlan, {
          portfolioId: "main", config, holdings: holdingsBefore, current: (k) => holdingsBefore.find((h) => h.metadata.ticker === k),
        });
        expect(mergeApplied.tickers.some((t) => t.metadata.ticker === "OTHER")).toBe(false);
        expect(mergeApplied.config).toBeNull();

        const replacePlan = buildPositionsImportPlan({
          file: parsePositionsFile(csv, NOW), resolutions: sharedLookup.resolutions, portfolio: mainPf, holdings: holdingsBefore, mode: "replace",
        });
        expect(replacePlan.error).toBeUndefined();
        expect(replacePlan.removed.map((t) => t.metadata.ticker)).toEqual(["OTHER"]);
        const replaceApplied = applyPositionsImportPlan(replacePlan, {
          portfolioId: "main", config, holdings: holdingsBefore, current: (k) => holdingsBefore.find((h) => h.metadata.ticker === k),
        });
        const removedOther = replaceApplied.tickers.find((t) => t.metadata.ticker === "OTHER")!;
        expect(removedOther.metadata.exchange).toEqual(badVenue);
        expect(removedOther.metadata.portfolios).toEqual(["reserve"]);
        expect(removedOther.metadata.watchlists).toEqual(["wl1"]);
        expect(removedOther.metadata.positions).toEqual([otherReserveLot]);
        expect(replaceApplied.config?.portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ AAPL: 60 });
        expect(replaceApplied.config?.portfolios.find((p) => p.id === "reserve")?.targetWeights).toEqual({ OTHER: 25 });

        // CLI Merge preview (dryRun): no crash, zero SQLite writes, config unchanged.
        const changes = () => persistence.database.connection.query("SELECT total_changes()").get();
        const beforeMergeDry = changes();
        {
          const { context, printed } = createTestCliContext({ config, store, dataProvider: fixtureProvider }, { format: "json", dryRun: true });
          await importPositionsFileCommand({ path: "-", name: "Main", mode: "merge" }, context, async () => new TextEncoder().encode(csv));
          const { result, options } = printed[0]!;
          expect(result.data.positions).toMatchObject([{ listing: "AAPL:NASDAQ", shares: 8, costFxRate: 0.91, costFxCurrency: "EUR" }]);
          expect(result.data.removed).toEqual([]);
          expect(options!.text!(result.data)).toContain("Would import");
        }
        expect(changes()).toEqual(beforeMergeDry);

        // CLI Merge write: updates AAPL and leaves OTHER byte-for-byte untouched.
        {
          const { context, printed } = createTestCliContext({ config, store, dataProvider: fixtureProvider }, { format: "json", dryRun: false });
          await importPositionsFileCommand({ path: "-", name: "Main", mode: "merge" }, context, async () => new TextEncoder().encode(csv));
          const { result, options } = printed[0]!;
          expect(result.data.changed).toBe(true);
          expect(options!.text!(result.data)).toContain("Imported");
        }
        expect((await store.loadTicker("AAPL"))?.metadata.positions).toEqual([{ ...aaplLot, shares: 8 }]);
        expect(await store.loadTicker("OTHER")).toEqual(seededOther);
        expect((await loadConfig(dir)).portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ AAPL: 60, OTHER: 40 });

        // CLI Replace preview (dryRun): lists OTHER as removed, zero writes.
        const beforeReplaceDry = changes();
        {
          const { context, printed } = createTestCliContext({ config: await loadConfig(dir), store, dataProvider: fixtureProvider }, { format: "json", dryRun: true });
          await importPositionsFileCommand({ path: "-", name: "Main", mode: "replace" }, context, async () => new TextEncoder().encode(csv));
          const { result, options } = printed[0]!;
          expect(result.data.removed).toEqual([{ listing: "OTHER", symbol: "OTHER", exchange: null, name: "Other Corp" }]);
          expect(options!.text!(result.data)).toContain("Would remove OTHER");
        }
        expect(changes()).toEqual(beforeReplaceDry);
        expect(await store.loadTicker("OTHER")).toEqual(seededOther);

        // CLI Replace write: removes only OTHER's main membership, lot, and target without rewriting exchange or failing after commit.
        {
          const { context, printed } = createTestCliContext({ config: await loadConfig(dir), store, dataProvider: fixtureProvider }, { format: "json", dryRun: false });
          await importPositionsFileCommand({ path: "-", name: "Main", mode: "replace" }, context, async () => new TextEncoder().encode(csv));
          const { result, options } = printed[0]!;
          expect(result.data.changed).toBe(true);
          expect(result.data.removed).toEqual([{ listing: "OTHER", symbol: "OTHER", exchange: null, name: "Other Corp" }]);
          expect(options!.text!(result.data)).toContain("Removed OTHER");
        }
        expect((await store.loadTicker("AAPL"))?.metadata.positions).toEqual([{ ...aaplLot, shares: 8 }]);
        const afterReplaceOther = (await store.loadTicker("OTHER"))!;
        expect(afterReplaceOther.metadata.exchange).toEqual(badVenue);
        expect(afterReplaceOther.metadata.portfolios).toEqual(["reserve"]);
        expect(afterReplaceOther.metadata.watchlists).toEqual(["wl1"]);
        expect(afterReplaceOther.metadata.positions).toEqual([otherReserveLot]);
        const savedCfg = await loadConfig(dir);
        expect(savedCfg.portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ AAPL: 60 });
        expect(savedCfg.portfolios.find((p) => p.id === "reserve")?.targetWeights).toEqual({ OTHER: 25 });
      } finally {
        persistence.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // Qualified malformed row (OTHER:XNAS with exchange 42) and skipped zero-share row formatting stay safe in Replace.
    const qualDir = mkdtempSync(join(tmpdir(), "gloom-malformed-qual-"));
    const qualPersistence = new AppPersistence(join(qualDir, "gloom.db"));
    try {
      const store = new TickerRepository(qualPersistence.tickers);
      const mainPf: Portfolio = { id: "main", name: "Main", currency: "USD", targetWeights: { AAPL: 50, "OTHER:XNAS": 50 } };
      const config = { ...createDefaultConfig(qualDir), portfolios: [mainPf] };
      await saveConfig(config);
      await store.saveTickers([
        createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [aaplLot] }),
        malformedRecord("OTHER:XNAS", 42, { portfolios: ["main"], positions: [otherMainLot] }),
      ]);
      // Skipped zero-share row keeps OTHER:XNAS and formats kept safely.
      const keepCsv = "Symbol,Shares,Currency\nAAPL,8,USD\nOTHER,0,USD\n";
      {
        const { context, printed } = createTestCliContext({ config, store, dataProvider: fixtureProvider }, { format: "json", dryRun: true });
        await importPositionsFileCommand({ path: "-", name: "Main", mode: "replace" }, context, async () => new TextEncoder().encode(keepCsv));
        const { result, options } = printed[0]!;
        expect(result.data.kept).toEqual([{ listing: "OTHER:NASDAQ", symbol: "OTHER", exchange: null, name: "Other Corp" }]);
        expect(result.data.removed).toEqual([]);
        expect(options!.text!(result.data)).toContain("Would keep OTHER:NASDAQ");
      }
      // Replace without OTHER removes OTHER:XNAS cleanly and leaves its malformed exchange intact.
      {
        const { context, printed } = createTestCliContext({ config, store, dataProvider: fixtureProvider }, { format: "json", dryRun: false });
        await importPositionsFileCommand({ path: "-", name: "Main", mode: "replace" }, context, async () => new TextEncoder().encode(csv));
        const { result, options } = printed[0]!;
        expect(result.data.removed).toEqual([{ listing: "OTHER:NASDAQ", symbol: "OTHER", exchange: null, name: "Other Corp" }]);
        expect(options!.text!(result.data)).toContain("Removed OTHER:NASDAQ");
      }
      const after = (await store.loadTicker("OTHER:XNAS"))!;
      expect(after.metadata.exchange).toBe(42);
      expect(after.metadata.portfolios).toEqual([]);
      expect(after.metadata.positions).toEqual([]);
      expect((await loadConfig(qualDir)).portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ AAPL: 50 });
    } finally {
      qualPersistence.close();
      rmSync(qualDir, { recursive: true, force: true });
    }
  });

  test("a row matching a holding with a malformed venue refuses atomically without silent merge, repair, or partial writes", async () => {
    const msftLot = {
      portfolio: "main", shares: 10, avgCost: 300, currency: "USD", broker: "manual",
      dateAcquired: "2024-02-01", costFxRate: 0.90, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const badLot = {
      portfolio: "main", shares: 5, avgCost: 150, currency: "USD", broker: "manual",
      dateAcquired: "2024-05-01", costFxRate: 0.91, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const shopLot = { portfolio: "main", shares: 3, avgCost: 100, currency: "CAD", broker: "manual" };

    const refusalCases: readonly { label: string; badKey: string; badVenue: unknown; csv: string }[] = [
      { label: "bare AAPL number venue (bare CSV)", badKey: "AAPL", badVenue: 42, csv: "Symbol,Shares,Currency\nMSFT,12,USD\nAAPL,8,USD\n" },
      { label: "bare AAPL falsy 0 venue (explicit exchange CSV)", badKey: "AAPL", badVenue: 0, csv: "Symbol,Shares,Exchange,Currency\nMSFT,12,NASDAQ,USD\nAAPL,8,NASDAQ,USD\n" },
      { label: "bare AAPL false venue (ISIN CSV)", badKey: "AAPL", badVenue: false, csv: "Symbol,ISIN,Shares,Currency\nMSFT,,12,USD\n,US0378331005,8,USD\n" },
      { label: "bare AAPL array venue", badKey: "AAPL", badVenue: ["NASDAQ"], csv: "Symbol,Shares,Currency\nMSFT,12,USD\nAAPL,8,USD\n" },
      { label: "qualified AAPL:XNAS number venue", badKey: "AAPL:XNAS", badVenue: 42, csv: "Symbol,Shares,Currency\nMSFT,12,USD\nAAPL,8,USD\n" },
      { label: "qualified AAPL:XNAS falsy 0 venue", badKey: "AAPL:XNAS", badVenue: 0, csv: "Symbol,Shares,Exchange,Currency\nMSFT,12,NASDAQ,USD\nAAPL,8,NASDAQ,USD\n" },
      { label: "unlisted OTHER malformed venue", badKey: "OTHER", badVenue: 42, csv: "Symbol,Shares,Currency\nMSFT,12,USD\nOTHER,9,USD\n" },
      { label: "ambiguous shared qualifier SHOP:TSE", badKey: "SHOP:TSE", badVenue: 42, csv: "Symbol,Shares,Exchange,Currency\nMSFT,12,NASDAQ,USD\nSHOP,9,TSX,CAD\n" },
    ];

    for (const { label, badKey, badVenue, csv } of refusalCases) {
      const dir = mkdtempSync(join(tmpdir(), "gloom-malformed-refuse-"));
      const persistence = new AppPersistence(join(dir, "gloom.db"));
      try {
        const store = new TickerRepository(persistence.tickers);
        const mainPf: Portfolio = { id: "main", name: "Main", currency: "USD", targetWeights: { MSFT: 50, [badKey]: 50 } };
        const config = { ...createDefaultConfig(dir), portfolios: [mainPf] };
        await saveConfig(config);

        const seededMsft = createTestTicker("MSFT", "Microsoft Corp.", {
          exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [msftLot],
        });
        const seededBad = malformedRecord(badKey, badVenue, {
          portfolios: ["main"], positions: [badLot],
        });
        // Pending suffixed migration verifies non-Flex refusals commit zero writes before validation.
        const seededShopAlias = createTestTicker("SHOP.TO", "Shopify Inc.", {
          exchange: "TSX", currency: "CAD", portfolios: ["main"], positions: [shopLot],
        });
        await store.saveTickers([seededMsft, seededBad, seededShopAlias]);
        const allBefore = await store.loadAllTickers();
        const holdingsBefore = allBefore.filter((t) => t.metadata.portfolios.includes("main"));
        const changes = () => persistence.database.connection.query("SELECT total_changes()").get();
        const before = changes();

        const file = parsePositionsFile(csv, NOW);
        const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: fixtureProvider });
        for (const mode of ["merge", "replace"] as const) {
          const plan = buildPositionsImportPlan({
            file, resolutions: lookup.resolutions, portfolio: mainPf, holdings: holdingsBefore, mode,
          });
          expect(plan.error, `${label} ${mode}`).toMatch(/malformed listing exchange/i);
          expect(plan.rows, `${label} ${mode}`).toEqual([]);
          expect(() => applyPositionsImportPlan(plan, {
            portfolioId: "main", config, holdings: holdingsBefore, current: (k) => holdingsBefore.find((h) => h.metadata.ticker === k),
          }), `${label} ${mode}`).toThrow(/malformed listing exchange/i);

          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider: fixtureProvider }, { format: "json", dryRun });
            await expect(importPositionsFileCommand({ path: "-", name: "Main", mode }, context,
              async () => new TextEncoder().encode(csv)), `${label} ${mode} dryRun=${dryRun}`)
              .rejects.toThrow(/malformed listing exchange/i);
          }
        }
        // Zero SQLite writes, zero config writes, and malformed holding + lots + FX + targets + SHOP.TO stay intact.
        expect(changes(), label).toEqual(before);
        expect(await store.loadAllTickers(), label).toEqual(allBefore);
        expect((await store.loadTicker(badKey))?.metadata.exchange, label).toEqual(badVenue);
        expect((await store.loadTicker("MSFT"))?.metadata.positions, label).toEqual([msftLot]);
        expect((await store.loadTicker("SHOP.TO"))?.metadata.positions, label).toEqual([shopLot]);
        expect((await loadConfig(dir)).portfolios.find((p) => p.id === "main")?.targetWeights, label)
          .toEqual({ MSFT: 50, [badKey]: 50 });
      } finally {
        persistence.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // Direct shared plan and upsert paths also refuse malformed venues and never rewrite stored values.
    const directMalformed = malformedRecord("AAPL", 42, { portfolios: ["main"], positions: [badLot] });
    const cleanAapl = createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ", currency: "USD" });
    const singleFile = parsePositionsFile("Symbol,Shares,Currency\nAAPL,8,USD\n", NOW);
    for (const mode of ["merge", "replace"] as const) {
      for (const resolved of [directMalformed, cleanAapl]) {
        const plan = buildPositionsImportPlan({
          file: singleFile, resolutions: new Map([["AAPL", { ticker: resolved }]]), portfolio, holdings: [directMalformed], mode,
        });
        expect(plan.error).toMatch(/malformed listing exchange/i);
        expect(plan.rows).toEqual([]);
      }
    }
    const upsertPersistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(upsertPersistence.tickers);
      await store.saveTickers([
        malformedRecord("AAPL", 42, { portfolios: ["main"], positions: [badLot] }),
        malformedRecord("AAPL:XNAS", 0, { portfolios: ["main"], positions: [badLot] }),
      ]);
      const searchRow: InstrumentSearchResult = {
        providerId: "fixture", symbol: "AAPL", name: "Apple Inc.", exchange: "NASDAQ", type: "EQUITY", currency: "USD",
      };
      await upsertTickerFromSearchResult(store, searchRow);
      expect((await store.loadTicker("AAPL"))?.metadata.exchange).toBe(42);
      expect((await store.loadTicker("AAPL:XNAS"))?.metadata.exchange).toBe(0);
    } finally {
      upsertPersistence.close();
    }

    // Positive control: a malformed row whose stored key unambiguously names a different venue (SHOP:XNAS)
    // does not block importing SHOP on TSX in either Merge or Replace.
    for (const mode of ["merge", "replace"] as const) {
      const distinctDir = mkdtempSync(join(tmpdir(), "gloom-malformed-distinct-"));
      const distinctPersistence = new AppPersistence(join(distinctDir, "gloom.db"));
      try {
        const store = new TickerRepository(distinctPersistence.tickers);
        const mainPf: Portfolio = { id: "main", name: "Main", currency: "CAD", targetWeights: { "SHOP:XNAS": 50 } };
        const config = { ...createDefaultConfig(distinctDir), portfolios: [mainPf] };
        await saveConfig(config);
        await store.saveTicker(malformedRecord("SHOP:XNAS", 42, { portfolios: ["main"], positions: [badLot] }));
        const shopCsv = "Symbol,Shares,Exchange,Currency\nSHOP,9,TSX,CAD\n";
        const { context } = createTestCliContext({ config, store, dataProvider: fixtureProvider }, { format: "json", dryRun: false });
        await importPositionsFileCommand({ path: "-", name: "Main", mode }, context, async () => new TextEncoder().encode(shopCsv));
        expect((await store.loadTicker("SHOP"))?.metadata).toMatchObject({ exchange: "TSX", positions: [{ shares: 9 }] });
        const afterShopXnas = (await store.loadTicker("SHOP:XNAS"))!;
        expect(afterShopXnas.metadata.exchange).toBe(42);
        if (mode === "merge") {
          expect(afterShopXnas.metadata.positions).toEqual([badLot]);
          expect((await loadConfig(distinctDir)).portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ "SHOP:XNAS": 50 });
        } else {
          expect(afterShopXnas.metadata.portfolios).toEqual([]);
          expect(afterShopXnas.metadata.positions).toEqual([]);
          expect((await loadConfig(distinctDir)).portfolios.find((p) => p.id === "main")?.targetWeights).toBeUndefined();
        }
      } finally {
        distinctPersistence.close();
        rmSync(distinctDir, { recursive: true, force: true });
      }
    }
  });

  test("malformed suffixed aliases (VOD.L, 700.HK) and SMART-routed ISIN lookups refuse atomically while distinct venues and 80700 proceed", async () => {
    const msftLot = {
      portfolio: "main", shares: 10, avgCost: 300, currency: "USD", broker: "manual",
      dateAcquired: "2024-02-01", costFxRate: 0.90, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const badLot = {
      portfolio: "main", shares: 5, avgCost: 150, currency: "GBP", broker: "manual",
      dateAcquired: "2024-05-01", costFxRate: 1.15, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const isinVenueProvider = createTestDataProvider({
      search: async (query) => {
        const upper = query.toUpperCase();
        if (upper === "MSFT" || upper === "MSFT:NASDAQ") {
          return [{ providerId: "fixture", symbol: "MSFT", name: "Microsoft Corp.", exchange: "NASDAQ", type: "EQUITY", currency: "USD", homeListing: true }];
        }
        if (upper === "GB00BH4HKS39") {
          return [{ providerId: "fixture", symbol: "VOD", name: "Vodafone Group", exchange: "LSE", type: "EQUITY", currency: "GBP", homeListing: true }];
        }
        if (upper === "KYG875721634") {
          return [{ providerId: "fixture", symbol: "0700", name: "Tencent Holdings", exchange: "HKEX", type: "EQUITY", currency: "HKD", homeListing: true }];
        }
        if (upper === "US0378331005") {
          return [{
            providerId: "fixture", symbol: "AAPL", name: "Apple Inc.",
            exchange: "SMART", primaryExchange: "NASDAQ", type: "EQUITY", currency: "USD", homeListing: true,
          }];
        }
        if (upper === "VOD" || upper === "VOD:NASDAQ") {
          return [{ providerId: "fixture", symbol: "VOD", name: "Vodafone ADR", exchange: "NASDAQ", type: "EQUITY", currency: "USD", homeListing: true }];
        }
        return [];
      },
      getQuote: async (symbol, exchange) => {
        const base = symbol.toUpperCase().split(":")[0]!;
        const ex = (exchange || symbol.split(":")[1] || "").toUpperCase();
        if (base === "MSFT") return createTestQuote({ symbol: "MSFT", name: "Microsoft Corp.", listingExchangeName: ex || "NASDAQ", currency: "USD" });
        if (base === "VOD") return createTestQuote({ symbol: "VOD", name: "Vodafone", listingExchangeName: ex || "NASDAQ", currency: ex === "LSE" ? "GBP" : "USD" });
        if (base === "0700") return createTestQuote({ symbol: "0700", name: "Tencent Holdings", listingExchangeName: ex || "HKEX", currency: "HKD" });
        if (base === "AAPL") return createTestQuote({ symbol: "AAPL", name: "Apple Inc.", listingExchangeName: ex || "NASDAQ", currency: "USD" });
        throw new Error(`No quote for ${symbol}`);
      },
    });

    const refusalCases: readonly {
      label: string;
      badKey: string;
      csv: string;
      lookupKey: string;
      expectedResolvedKey: string;
      expectedResolvedExchange: string;
    }[] = [
      {
        label: "one-letter suffix VOD.L vs ISIN VOD on LSE",
        badKey: "VOD.L",
        csv: "Symbol,ISIN,Shares,Currency\nMSFT,,12,USD\n,GB00BH4HKS39,8,GBP\n",
        lookupKey: "GB00BH4HKS39",
        expectedResolvedKey: "VOD",
        expectedResolvedExchange: "LSE",
      },
      {
        label: "HK suffixed short code 700.HK vs ISIN 0700 on HKEX",
        badKey: "700.HK",
        csv: "Symbol,ISIN,Shares,Currency\nMSFT,,12,USD\n,KYG875721634,8,HKD\n",
        lookupKey: "KYG875721634",
        expectedResolvedKey: "0700",
        expectedResolvedExchange: "HKEX",
      },
      {
        label: "malformed AAPL:XNAS vs SMART-routed ISIN AAPL with primaryExchange NASDAQ",
        badKey: "AAPL:XNAS",
        csv: "Symbol,ISIN,Shares,Currency\nMSFT,,12,USD\n,US0378331005,8,USD\n",
        lookupKey: "US0378331005",
        expectedResolvedKey: "AAPL",
        expectedResolvedExchange: "SMART",
      },
    ];

    for (const { label, badKey, csv, lookupKey, expectedResolvedKey, expectedResolvedExchange } of refusalCases) {
      const dir = mkdtempSync(join(tmpdir(), "gloom-malformed-review-refuse-"));
      const persistence = new AppPersistence(join(dir, "gloom.db"));
      try {
        const store = new TickerRepository(persistence.tickers);
        const mainPf: Portfolio = { id: "main", name: "Main", currency: "USD", targetWeights: { MSFT: 50, [badKey]: 50 } };
        const config = { ...createDefaultConfig(dir), portfolios: [mainPf] };
        await saveConfig(config);

        await store.saveTickers([
          createTestTicker("MSFT", "Microsoft Corp.", { exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [msftLot] }),
          malformedRecord(badKey, 42, { portfolios: ["main"], positions: [badLot] }),
        ]);
        const allBefore = await store.loadAllTickers();
        const holdingsBefore = allBefore.filter((t) => t.metadata.portfolios.includes("main"));
        const changes = () => persistence.database.connection.query("SELECT total_changes()").get();
        const before = changes();

        const file = parsePositionsFile(csv, NOW);
        const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: isinVenueProvider });
        const resolved = lookup.resolutions.get(lookupKey);
        expect(resolved && "ticker" in resolved ? [resolved.ticker.metadata.ticker, resolved.ticker.metadata.exchange] : null, label)
          .toEqual([expectedResolvedKey, expectedResolvedExchange]);

        for (const mode of ["merge", "replace"] as const) {
          const plan = buildPositionsImportPlan({
            file, resolutions: lookup.resolutions, portfolio: mainPf, holdings: holdingsBefore, mode,
          });
          expect(plan.error, `${label} ${mode}`).toMatch(/malformed listing exchange/i);
          expect(plan.rows, `${label} ${mode}`).toEqual([]);
          expect(plan.removed, `${label} ${mode}`).toEqual([]);
          expect(() => applyPositionsImportPlan(plan, {
            portfolioId: "main", config, holdings: holdingsBefore, current: (k) => holdingsBefore.find((h) => h.metadata.ticker === k),
          }), `${label} ${mode}`).toThrow(/malformed listing exchange/i);

          for (const dryRun of [true, false]) {
            const { context } = createTestCliContext({ config, store, dataProvider: isinVenueProvider }, { format: "json", dryRun });
            await expect(importPositionsFileCommand({ path: "-", name: "Main", mode }, context,
              async () => new TextEncoder().encode(csv)), `${label} ${mode} dryRun=${dryRun}`)
              .rejects.toThrow(/malformed listing exchange/i);
          }
        }
        // Zero writes: original holding, lots, cost FX, targets and MSFT stay untouched; no duplicate bare row saved.
        expect(changes(), label).toEqual(before);
        expect(await store.loadAllTickers(), label).toEqual(allBefore);
        expect(await store.loadTicker(expectedResolvedKey), label).toBeNull();
        expect((await store.loadTicker(badKey))?.metadata.exchange, label).toBe(42);
        expect((await store.loadTicker(badKey))?.metadata.positions, label).toEqual([badLot]);
        expect((await store.loadTicker("MSFT"))?.metadata.positions, label).toEqual([msftLot]);
        expect((await loadConfig(dir)).portfolios.find((p) => p.id === "main")?.targetWeights, label)
          .toEqual({ MSFT: 50, [badKey]: 50 });
      } finally {
        persistence.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // Control 1: 80700 and 80700.HK (RMB counter) remain distinct from 0700 on HKEX in both Merge and Replace.
    for (const mode of ["merge", "replace"] as const) {
      const hkDir = mkdtempSync(join(tmpdir(), "gloom-malformed-80700-ctrl-"));
      const hkPersistence = new AppPersistence(join(hkDir, "gloom.db"));
      try {
        const store = new TickerRepository(hkPersistence.tickers);
        const mainPf: Portfolio = { id: "main", name: "Main", currency: "HKD", targetWeights: { "80700.HK": 60, "80700": 40 } };
        const config = { ...createDefaultConfig(hkDir), portfolios: [mainPf] };
        await saveConfig(config);
        const rmbLot = { portfolio: "main", shares: 4, avgCost: 300, currency: "CNY", broker: "manual" };
        await store.saveTickers([
          malformedRecord("80700.HK", 42, { currency: "CNY", portfolios: ["main"], positions: [rmbLot] }),
          malformedRecord("80700", 42, { currency: "CNY", portfolios: ["main"], positions: [rmbLot] }),
        ]);
        const csv = "Symbol,ISIN,Shares,Currency\n,KYG875721634,8,HKD\n";
        const { context } = createTestCliContext({ config, store, dataProvider: isinVenueProvider }, { format: "json", dryRun: false });
        await importPositionsFileCommand({ path: "-", name: "Main", mode }, context, async () => new TextEncoder().encode(csv));
        expect((await store.loadTicker("0700"))?.metadata).toMatchObject({ exchange: "HKEX", positions: [{ shares: 8 }] });
        for (const counterKey of ["80700.HK", "80700"]) {
          const counter = (await store.loadTicker(counterKey))!;
          expect(counter.metadata.exchange).toBe(42);
          if (mode === "merge") {
            expect(counter.metadata.portfolios).toEqual(["main"]);
            expect(counter.metadata.positions).toEqual([rmbLot]);
          } else {
            expect(counter.metadata.portfolios).toEqual([]);
            expect(counter.metadata.positions).toEqual([]);
          }
        }
        expect((await loadConfig(hkDir)).portfolios.find((p) => p.id === "main")?.targetWeights)
          .toEqual(mode === "merge" ? { "80700.HK": 60, "80700": 40 } : undefined);
      } finally {
        hkPersistence.close();
        rmSync(hkDir, { recursive: true, force: true });
      }
    }

    // Control 2: genuinely different venue (malformed VOD.L vs VOD on NASDAQ) proceeds in both Merge and Replace.
    for (const mode of ["merge", "replace"] as const) {
      const vodDir = mkdtempSync(join(tmpdir(), "gloom-malformed-vod-ctrl-"));
      const vodPersistence = new AppPersistence(join(vodDir, "gloom.db"));
      try {
        const store = new TickerRepository(vodPersistence.tickers);
        const mainPf: Portfolio = { id: "main", name: "Main", currency: "USD", targetWeights: { "VOD.L": 50 } };
        const config = { ...createDefaultConfig(vodDir), portfolios: [mainPf] };
        await saveConfig(config);
        await store.saveTicker(malformedRecord("VOD.L", 42, { currency: "GBP", portfolios: ["main"], positions: [badLot] }));
        const csv = "Symbol,Shares,Exchange,Currency\nVOD,9,NASDAQ,USD\n";
        const { context } = createTestCliContext({ config, store, dataProvider: isinVenueProvider }, { format: "json", dryRun: false });
        await importPositionsFileCommand({ path: "-", name: "Main", mode }, context, async () => new TextEncoder().encode(csv));
        expect((await store.loadTicker("VOD"))?.metadata).toMatchObject({ exchange: "NASDAQ", positions: [{ shares: 9 }] });
        const vodL = (await store.loadTicker("VOD.L"))!;
        expect(vodL.metadata.exchange).toBe(42);
        if (mode === "merge") {
          expect(vodL.metadata.portfolios).toEqual(["main"]);
          expect(vodL.metadata.positions).toEqual([badLot]);
          expect((await loadConfig(vodDir)).portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ "VOD.L": 50 });
        } else {
          expect(vodL.metadata.portfolios).toEqual([]);
          expect(vodL.metadata.positions).toEqual([]);
          expect((await loadConfig(vodDir)).portfolios.find((p) => p.id === "main")?.targetWeights).toBeUndefined();
        }
      } finally {
        vodPersistence.close();
        rmSync(vodDir, { recursive: true, force: true });
      }
    }
  });
});
