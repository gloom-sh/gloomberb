import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { AppPersistence } from "../../data/app-persistence";
import { loadConfig, saveConfig } from "../../data/config/store";
import { TickerRepository } from "../../data/ticker-repository";
import { createTestCliContext } from "../../test-support/cli-context";
import { importPositionsFileCommand } from "../../plugins/builtin/portfolio/portfolio-list/cli/import-positions";
import { portfolioCliCommand } from "../../plugins/builtin/portfolio/portfolio-list/cli/portfolio-command";
import { removeTickerFromCollection } from "../../plugins/builtin/portfolio/portfolio-list/pane/remove-ticker";
import { lookUpFilePositions } from "../../plugins/builtin/portfolio/portfolio-list/positions-import/lookup";
import { resolveCollectionTicker } from "../../components/command-bar/workflow/collection-ticker";
import { listingFields, savedListingName } from "../../cli/listing-arg";
import { tickerListing } from "../../tickers/listing-identity";
import { hydrateTickerMetadata } from "../../tickers/metadata";
import { upsertTickerFromSearchResult } from "../../tickers/search/upsert";
import { createTestDataProvider, createTestQuote } from "../../test-support/data-provider";
import { createDefaultConfig } from "../../types/config";
import type { DataProvider } from "../../types/data-provider";
import type { InstrumentSearchResult } from "../../types/instrument";
import type { Portfolio, TickerRecord } from "../../types/ticker";
import { cpuMs } from "../../test-support/cpu-time";
import { createTestTicker } from "../../test-support/ticker";
import { EXCHANGE_NOTATION } from "../../utils/exchange-notation.generated";
import { parsePositionsFile, } from "./parse";
import { MALFORMED_EXCHANGE_KEPT_REASON, malformedKeptLine, partitionKeptHoldings, positionsImportStatus } from "./describe";
import { brokerVenueCodes, chooseIsinListing, conflictingIbkrVenues, type IsinListingHints } from "./listing";
import { applyPositionsImportPlan, buildPositionsImportPlan, replaceRefusal, StalePositionsImportError, unmatchedListingKeys, type ImportSymbolResolution } from "./plan";
import { MAX_IBKR_SCOPE_ROWS, MAX_IBKR_ZERO_SUMMARY_LOOKUPS } from "./ibkr-rows";
import type { SkipKind } from "./rows";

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
  expect(plan.skipped).toEqual([{ setId: 5, line: 5, label: "NOPE", reason: "No ticker match found for \"NOPE\".", kind: "lookup", symbol: "NOPE" }]);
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
          expect(read(outside).positions.map((p) => p.exchange)).toEqual(flip ? ["TRADEGATE", null] : [null, "TRADEGATE"]);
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
          // A saved match verifies SAP even when ISIN search has no coverage.
          await store.saveTicker(createTestTicker("SAP", "SAP", { exchange: "XETRA", currency: "EUR", isin: "DE0007164600" }));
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
          // Only the German ISIN has search coverage. Confirm the US listing explicitly.
          const listings = file.positions.some((p) => p.isin === "US8030542042")
            ? new Map([["US8030542042", "SAP:XETRA"]]) : undefined;
          const lookup = await lookUpFilePositions(file.positions, { store, dataProvider: splitUsdQuoteProvider, listings });
          const plan = buildPositionsImportPlan({
            file, portfolio: hkPortfolio, mode, holdings, resolutions: lookup.resolutions, baseCurrency: "CNY",
          });
          expect(plan.error).toBeUndefined();
          expect(Object.fromEntries(plan.rows.map((r) => [r.ticker.metadata.exchange, r.shares]))).toEqual(expected);
          const { context } = createTestCliContext({ config, store, dataProvider: splitUsdQuoteProvider });
          await importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode, listings }, context,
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
    const busyAcctStarted = process.cpuUsage();
    const busyAcctFile = parsePositionsFile(busyAcctLines.join("\n"), NOW);
    const busyAcctLookup = await lookUpFilePositions(busyAcctFile.positions, { store, dataProvider: busyAaplProvider });
    const busyAcctPlan = buildPositionsImportPlan({
      file: busyAcctFile, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: busyAcctLookup.resolutions, baseCurrency: "CNY",
    });
    expect(cpuMs(busyAcctStarted)).toBeLessThan(2_000);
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
    const busyModelStarted = process.cpuUsage();
    const busyModelFile = parsePositionsFile(busyModelLines.join("\n"), NOW);
    const busyModelLookup = await lookUpFilePositions(busyModelFile.positions, { store, dataProvider: busyAaplProvider });
    const busyModelPlan = buildPositionsImportPlan({
      file: busyModelFile, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: busyModelLookup.resolutions, baseCurrency: "CNY",
    });
    expect(cpuMs(busyModelStarted)).toBeLessThan(2_000);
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
    const ceilingStarted = process.cpuUsage();
    const ceilingPlan = buildPositionsImportPlan({
      file: ceilingFile, portfolio: hkPortfolio, mode: "merge", holdings, resolutions: ceilingResolutions, baseCurrency: "CNY",
    });
    expect(cpuMs(ceilingStarted)).toBeLessThan(2_000);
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
    // Both venues provisionally use SAP on a fresh store. A's overlapping summary must
    // still refuse when unpicked or explicitly skipped, regardless of B's separate lot.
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
          // Neither symbol query sees a bare key claimed by the other.
          if (order.includes("B,Core,SAP,,,2,EUR,FWB2,LOT")) {
            const fwbPos = file.positions.find((p) => p.exchange === "FWB2")!;
            const xetraPos = file.positions.find((p) => p.exchange === "XETRA")!;
            const fwbRes = lookup.resolutions.get(fwbPos.lookupSymbol);
            const xetraRes = lookup.resolutions.get(xetraPos.lookupSymbol);
            const sumRes = lookup.resolutions.get("DE0007164600");
            expect(fwbRes && "ticker" in fwbRes ? [fwbRes.ticker.metadata.ticker, fwbRes.ticker.metadata.exchange] : null).toEqual(["SAP", "FWB2"]);
            expect(xetraRes && "ticker" in xetraRes ? [xetraRes.ticker.metadata.ticker, xetraRes.ticker.metadata.exchange] : null).toEqual(["SAP", "XETRA"]);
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
        // Both the FWB2 choice and XETRA lot provisionally claim bare `SAP` on a fresh store.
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
      // Both accounts could contribute to XETRA. Until the listing is chosen
      // neither mode can write a total, even if the user skips the choice.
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
          if (mode === "merge") {
            expect(plan.rows).toEqual([]);
            expect(plan.skipped.some((row) => row.reason.includes("could affect its total"))).toBe(true);
          } else {
            expect(plan.rows).toMatchObject([{ ticker: { metadata: { exchange: "XETRA" } }, shares: 4 }]);
            expect(replaceRefusal(plan)).toMatch(/Replace needs every position/);
            expect(() => applyPositionsImportPlan(plan, {
              portfolioId: "main", config, holdings, current: (k) => holdings.find((h) => h.metadata.ticker === k),
            })).toThrow(/Replace needs every position/);
          }
        }
        const { context } = createTestCliContext({ config, store, dataProvider: dualSapProvider });
        await expect(importPositionsFileCommand({ path: "-", name: hkPortfolio.name, mode }, context,
          async () => new TextEncoder().encode(pickCsv))).rejects.toThrow(
          mode === "merge" ? /None of the positions/ : /Replace needs every position/);
        expect(changes()).toEqual(before);
        expect(await store.loadAllTickers()).toEqual(holdings);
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

  // A blank saved key in the target cannot be assigned to either venue. A key held
  // only elsewhere stays untouched while the target gets two qualified keys.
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
          if (label === "outside-target") {
            expect(plan.error).toBeUndefined();
            expect(plan.rows.map((row) => row.ticker.metadata.ticker).sort()).toEqual(["SAP:XETR", "SAP:XFRA"]);
            for (const row of plan.rows) expect(row.ticker.metadata).toMatchObject({ portfolios: [], positions: [], watchlists: [] });
            const { context, printed } = createTestCliContext({ config, store, dataProvider: dualSapProvider }, { dryRun: true });
            await importPositionsFileCommand(
              { path: "-", name: hkPortfolio.name, mode, listings: new Map([["DE0007164600", "SAP:FWB2"]]) },
              context, async () => new TextEncoder().encode(csv),
            );
            expect(printed[0]!.result.data.positions).toHaveLength(2);
            continue;
          }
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
          portfolioId: "main", config, holdings: targetHoldings, current: (k) => allBefore.find((h) => h.metadata.ticker === k),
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
}, 30_000);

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

  test("a fractional edit hidden by the exported total still invalidates a preview", () => {
    const aapl = held("AAPL", [lot(1_000_000, 100), lot(0.123456789, 100)]);
    const csv = "Symbol,Shares,Avg Cost,Cost Currency\nAAPL,1000000.12345679,100,USD";
    for (const mode of ["merge", "replace"] as const) {
      const plan = planFor(csv, [aapl], mode);
      expect(plan.rows[0]!.unchanged).toBe(true);
      expect(applyNow(plan, [aapl]).tickers).toEqual([]);
      const edited = structuredClone(aapl);
      edited.metadata.positions[1]!.shares = 0.123456788;
      expect(staleTickers(() => applyNow(plan, [edited]))).toEqual(["AAPL"]);
      expect(staleTickers(() => applyPositionsImportPlan(plan, {
        portfolioId: portfolio.id, config: createDefaultConfig(":memory:"), holdings: [aapl],
        current: () => aapl, persisted: new Map([["AAPL", edited]]),
      }))).toEqual(["AAPL"]);
    }
  });

  test("apply rechecks a listing even when its lots and membership have not changed", () => {
    for (const mode of ["merge", "replace"] as const) {
      const aapl = held("AAPL", [lot(2, 30), lot(3, 40)], { isin: "US0378331005", currency: "USD" });
      const msft = held("MSFT", [lot(4, 70)]);
      const plan = planFor(AAPL_8, [aapl, msft], mode);
      for (const edit of [{ exchange: "NYSE" }, { exchange: "" }, { isin: "US5949181045" }, { currency: "CAD" }]) {
        const changed = { metadata: { ...aapl.metadata, ...edit } };
        expect(staleTickers(() => applyNow(plan, [changed, msft]))).toEqual(["AAPL"]);
        // A position already at the proposed size is only a retry on the same listing.
        expect(staleTickers(() => applyNow(plan, [resized(changed, 8), msft]))).toEqual(["AAPL"]);
      }
      msft.metadata.exchange = "LSE";
      expect(staleTickers(() => applyNow(plan, [aapl, msft]))).toEqual(mode === "replace" ? ["MSFT"] : null);
      expect(aapl.metadata.positions).toEqual([lot(2, 30), lot(3, 40)]);
      expect(msft.metadata.positions).toEqual([lot(4, 70)]);
    }
  });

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
    expect(applyNow(plan, [aapl, ko]).tickers.map((row) => row.metadata.ticker)).toEqual(["AAPL"]);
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
        // A stale import must also leave pending listing migrations untouched.
        if (edit === "touched") await store.saveTicker(held("SHOP.TO", [lot(3, 50, "CAD")], { exchange: "TSX", currency: "CAD" }));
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
          expect(await shares()).toEqual({ AAPL: 6, MSFT: 2, "SHOP.TO": 3 });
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
    const germany = [listing("SAP", "XETRA", "EUR"), listing("SAP", "FWB2", "EUR")];
    const broker = hints({ exchange: "Tradegate" });
    expect(picked(chooseIsinListing("DE0007164600", germany, broker))).toBe("SAP:XETRA");
    // Two lines on one venue: the listing currency tells them apart.
    expect(picked(chooseIsinListing(WORLD, world, hints({ exchange: "London Stock Exchange", listingCurrency: "GBP" })))).toBe("SWDA:LSE");
  });

  test("the ticker and listing currency identify a listing, cost currency only orders choices", () => {
    expect(picked(chooseIsinListing(WORLD, world, hints({ ticker: "SWDA" })))).toBe("SWDA:LSE");
    expect(picked(chooseIsinListing(WORLD, world, hints({ listingCurrency: "EUR" })))).toBe("EUNL:XETRA");
    const cost = chooseIsinListing(WORLD, world, hints({ costCurrency: "GBP" }));
    expect(cost.kind === "choose" && cost.results[0]!.symbol).toBe("SWDA");
    const usd = chooseIsinListing(WORLD, world, hints({ listingCurrency: "USD" }));
    expect(usd.kind === "choose" && [usd.reason, usd.results.map((row) => row.exchange)]).toEqual(["2 listings in USD: choose one", ["AMS", "LSE"]]);
    const none = chooseIsinListing(WORLD, world, hints({}));
    expect(none.kind === "choose" && none.reason).toBe("4 listings for ISIN IE00B4L5Y983: choose one");

    // A company's home listing when the file says nothing; a US over-the-counter copy only when the file names that market.
    const apple = [
      listing("AAPL", "NASDAQ", "USD", { homeListing: true }), listing("APC", "XETRA", "EUR"), listing("AAPL", "OTC", "USD"),
    ];
    expect(picked(chooseIsinListing("US0378331005", apple, hints({})))).toBe("AAPL:NASDAQ");
    const shared = hints({ listingCurrency: "CNY", sharedCurrency: true, costCurrency: "CNY" });
    expect(chooseIsinListing("US0378331005", apple, shared).kind).toBe("choose");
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

  const tencent = "KYG875721634";
  const apple = "US0378331005";
  const header = "ISIN,Symbol,Exchange,Price,Price Currency,Avg Cost,Cost Currency,Shares";
  const rmb = `${tencent},80700,HKEX,293,CNY,35,USD,8`;
  const hkd = `${tencent},00700,HKEX,320,HKD,35,USD,8`;
  const costOnly = `ISIN,Avg Cost,Cost Currency,Shares\n${tencent},35,CNY,8`;
  const sharedUnit = `ISIN,Shares,Currency,Avg Cost\n${tencent},5,CNY,35`;
  const counters = [
    listing("0700", "HKEX", "HKD", { name: "Tencent", homeListing: true }),
    listing("80700", "HKEX", "CNY", { name: "Tencent" }),
  ];
  const aapl = listing("AAPL", "NASDAQ", "USD");
  const msft = listing("MSFT", "NASDAQ", "USD");
  const provider = (offered = counters) => createTestDataProvider({
    search: async (query) => query === tencent ? offered : query === apple ? [aapl]
      : [...offered, aapl, msft].filter((row) => row.symbol === query.split(":")[0]),
    getQuote: async (symbol, exchange) => createTestQuote({
      symbol, listingExchangeName: exchange, currency: counters.find((row) => row.symbol === symbol)?.currency ?? "USD",
    }),
  });
  const heldCounter = (symbol: string, exchange = "HKEX", owner = "main") => createTestTicker(symbol, "Tencent", {
    exchange, currency: symbol === "80700" ? "CNY" : "HKD", isin: exchange ? tencent : undefined, portfolios: [owner],
    positions: [3, 5].map((shares, i) => ({
      ...lot(shares, 35), portfolio: owner, costFxCurrency: "CNY", costFxRate: i ? 7.1 : 7.2, costFxSource: "manual" as const,
    })),
  });
  const config = { ...createDefaultConfig(":memory:"), portfolios: [portfolio] };
  async function run(store: TickerRepository, csv: string, mode: "merge" | "replace", dryRun: boolean,
    pick?: [string, string], dataProvider = provider()) {
    const { context, printed } = createTestCliContext({ config, store, dataProvider }, { format: "json", dryRun });
    await importPositionsFileCommand({ path: "-", name: portfolio.name, mode, listings: pick && new Map([pick]) },
      context, async () => new TextEncoder().encode(csv));
    return printed[0]!.result.data;
  }

  const nintendo = "JP3756600007";
  const otc = listing("NTDOF", "OTC", "USD");
  const tokyo = listing("7974", "JPX", "JPY", { homeListing: true });
  const appleListings = [listing("APC", "XETRA", "EUR"), { ...aapl, homeListing: true }];
  const listingProvider = (isin: string, hits: InstrumentSearchResult[]) => createTestDataProvider({
    search: async (query) => query === isin ? hits : [...hits, msft].filter((row) => row.symbol === query.split(":")[0]),
    getQuote: async (symbol, exchange) => createTestQuote({
      symbol, listingExchangeName: exchange, currency: hits.find((hit) => hit.symbol === symbol)?.currency ?? "USD",
    }),
  });
  const appleProvider = listingProvider(apple, appleListings);
  const heldListing = (isin: string, hit: InstrumentSearchResult) => createTestTicker(hit.symbol, hit.name, {
    exchange: hit.exchange, currency: hit.currency, isin, portfolios: ["main"],
    positions: [5, 3].map((shares, i) => ({
      ...lot(shares, i ? 110 : 90, hit.currency), costFxCurrency: hit.currency === "USD" ? "EUR" : "USD",
      costFxRate: i ? 1.1 : 1.2, costFxSource: "manual" as const,
    })),
  });

  for (const [isin, named, home] of [
    [apple, appleListings[0]!, appleListings[1]!],
    [nintendo, otc, tokyo],
  ] as const) {
    test(`a bare ISIN cannot split a holding on ${named.exchange} across two listings`, async () => {
      const { symbol, exchange } = named;
      const dataProvider = listingProvider(isin, [named, home]);
      const known = `${symbol},${isin},${exchange},5`;
      for (const shares of [3, -5]) {
        const bare = `,${isin},,${shares}`;
        for (const order of [[known, bare], [bare, known]]) {
          const csv = ["Symbol,ISIN,Exchange,Shares", ...order, "MSFT,,NASDAQ,2"].join("\n");
          for (const mode of ["merge", "replace"] as const) {
            const persistence = new AppPersistence(":memory:");
            try {
              const store = new TickerRepository(persistence.tickers);
              await store.saveTicker(heldListing(isin, named));
              const original = (await store.loadTicker(symbol))!;
              expect(original.metadata.positions.map((lot) => [lot.shares, lot.costFxRate])).toEqual([[5, 1.2], [3, 1.1]]);
              const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
              const before = writes();

              // The app can confirm the listing without repeating lookup.
              const file = parsePositionsFile(csv, NOW);
              const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
              const plan = (picks?: Map<string, TickerRecord>) => buildPositionsImportPlan({
                file, portfolio, holdings: [original], mode, resolutions, picks,
              });
              const pending = plan();
              expect(pending.choices).toHaveLength(1);
              const choice = pending.choices[0]!;
              expect(choice.shares).toBe(shares);
              expect(choice.options.map(({ ticker }) => ticker.metadata.ticker).sort()).toEqual([home.symbol, symbol].sort());
              const picked = choice.options.find(({ ticker }) => ticker.metadata.exchange === exchange)!.ticker;
              const confirmed = plan(new Map([[choice.key, picked]]));
              expect(confirmed.rows.find((row) => row.ticker.metadata.ticker === symbol)?.shares).toBe(shares === 3 ? 8 : undefined);
              expect(confirmed.removed).toEqual([]);

              for (const dryRun of [true, false]) {
                if (mode === "replace") {
                  await expect(run(store, csv, mode, dryRun, undefined, dataProvider)).rejects.toThrow(/Replace needs/);
                  expect(writes()).toEqual(before);
                } else {
                  const result = await run(store, csv, mode, dryRun, undefined, dataProvider);
                  expect(result.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
                  expect(result.choices).toHaveLength(1);
                  if (dryRun) expect(writes()).toEqual(before);
                  else expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 2 }]);
                }
                expect(await store.loadTicker(home.symbol)).toBeNull();
                expect(await store.loadTicker(symbol)).toEqual(original);
              }
              const result = await run(store, csv, mode, false, [isin, `${symbol}:${exchange}`], dataProvider);
              expect(result.choices).toEqual([]);
              if (shares === 3) {
                expect(result.positions).toContainEqual(expect.objectContaining({ symbol, shares: 8, unchanged: true, costFxAction: "keep" }));
              } else {
                expect(result.skipped).toMatchObject([{ kind: "netZero" }, { kind: "netZero" }]);
              }
              expect(await store.loadTicker(symbol)).toEqual(original);
              expect(await store.loadTicker(home.symbol)).toBeNull();
              expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 2 }]);
            } finally {
              persistence.close();
            }
          }
        }
      }
    });
  }

  test("the lookup checks the file after every automatic selection", async () => {
    const xetra = appleListings[0]!;
    const home = appleListings[1]!;
    const frankfurt = listing("APC", "FWB2", "EUR");
    const withdrawn = { ...xetra, withdrawal: { on: "2025-01-01", reason: null } };
    const delisted = { ...xetra, delisting: { status: "delisted" as const, lastTradeDate: "2024-12-31", historyStart: "2000-01-01" } };
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      for (const [filter, hits, named, bare, expected] of [
        ["OTC", [otc, tokyo], { exchange: "OTC" }, {}, ["JPX", "OTC"]],
        ["only OTC", [otc], { ticker: "NTDOF" }, {}, ["OTC"]],
        ["OTC alongside an existing choice", [otc, { ...tokyo, homeListing: false }, xetra], { ticker: "NTDOF" }, {}, ["JPX", "OTC", "XETRA"]],
        ["home", appleListings, { ticker: "APC" }, {}, ["NASDAQ", "XETRA"]],
        ["venue", appleListings, { exchange: "XETRA" }, {}, ["NASDAQ", "XETRA"]],
        ["price currency", appleListings, { listingCurrency: "EUR" }, {}, ["NASDAQ", "XETRA"]],
        ["cost currency order", appleListings, { ticker: "APC" }, { costCurrency: "USD" }, ["NASDAQ", "XETRA"]],
        ["broker venue order", [xetra, frankfurt], { exchange: "FWB2" }, { exchange: "Tradegate" }, ["FWB2", "XETRA"]],
        ["broker fallback and home", [xetra, { ...frankfurt, homeListing: true }], { exchange: "Tradegate" }, {}, ["FWB2", "XETRA"]],
        ["primary exchange", [{ ...xetra, exchange: "SMART", primaryExchange: "XETRA" }, home], { exchange: "XETRA" }, {}, ["NASDAQ", "XETRA"]],
        ["duplicate hit", [home, home, xetra], { ticker: "APC" }, {}, ["NASDAQ", "XETRA"]],
        ["withdrawal", [withdrawn, home], { ticker: "APC" }, {}, ["NASDAQ"]],
        ["delisting", [delisted, home], { ticker: "APC" }, {}, ["NASDAQ"]],
      ] as const) {
        const isin = hits.some((hit) => hit === otc) ? nintendo : apple;
        const line = ({ ticker, exchange, listingCurrency, costCurrency }: IsinListingHints, shares: number) =>
          [ticker, isin, exchange, shares, listingCurrency, costCurrency].join(",");
        const file = parsePositionsFile(["Symbol,ISIN,Exchange,Shares,Price Currency,Cost Currency",
          line(hints(named), 5), line(hints(bare), 3)].join("\n"), NOW);
        const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider: listingProvider(isin, [...hits]) });
        const result = resolutions.get(file.positions[1]!.lookupSymbol)!;
        const venues = "choices" in result && result.choices.map(({ ticker }) => ticker.metadata.exchange).sort();
        expect({ filter, venues }).toEqual({ filter, venues: expected });
      }
    } finally {
      persistence.close();
    }
    expect(picked(chooseIsinListing(nintendo, [otc, tokyo], hints({})))).toBe("7974:JPX");
    expect(chooseIsinListing(nintendo, [otc], hints({})).kind).toBe("none");
  });

  test("a named listing missing from both search and storage still constrains the other rows", async () => {
    const london = world[3]!;
    const fallback = createTestDataProvider({
      search: async (query) => query === WORLD ? [] : query.startsWith("MSFT") ? [msft] : [london],
    });
    for (const [isin, held, named, partial, dataProvider] of [
      [nintendo, tokyo, `NTDOF,${nintendo},OTC,5`, `,${nintendo},,`, listingProvider(nintendo, [tokyo])],
      [WORLD, london, `,${WORLD},AMS,5`, `IWDA,${WORLD},,`, fallback],
    ] as const) {
      for (const shares of [3, -5]) {
        const other = partial + shares;
        for (const order of [[named, other], [other, named]]) {
          const csv = ["Symbol,ISIN,Exchange,Shares", ...order, "MSFT,,NASDAQ,2"].join("\n");
          for (const mode of ["merge", "replace"] as const) {
            const persistence = new AppPersistence(":memory:");
            try {
              const store = new TickerRepository(persistence.tickers);
              await store.saveTicker(heldListing(isin, held));
              const original = await store.loadTicker(held.symbol);
              const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
              const before = writes();
              for (const dryRun of [true, false]) {
                if (mode === "replace") {
                  await expect(run(store, csv, mode, dryRun, undefined, dataProvider)).rejects.toThrow(/Replace needs/);
                  expect(writes()).toEqual(before);
                } else {
                  const result = await run(store, csv, mode, dryRun, undefined, dataProvider);
                  expect(result.choices).toHaveLength(1);
                  expect(result.choices[0].listings).toMatchObject([{ symbol: held.symbol, exchange: held.exchange }]);
                  expect(result.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
                  if (dryRun) expect(writes()).toEqual(before);
                  else expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 2 }]);
                }
                expect(await store.loadTicker(held.symbol)).toEqual(original);
              }
            } finally {
              persistence.close();
            }
          }
        }
      }
    }
  });

  test("a failed symbol lookup cannot leave a new short from the bare half of an offsetting pair", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const dataProvider = createTestDataProvider({
        search: async (query) => query === WORLD ? [world[0]!] : query.startsWith("MSFT") ? [msft] : [],
      });
      const csv = ["Symbol,ISIN,Exchange,Shares", "IWDA,,AMS,5", `,${WORLD},,-5`, "MSFT,,NASDAQ,2"].join("\n");
      const result = await run(store, csv, "merge", false, undefined, dataProvider);
      expect(result.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
      expect(result.choices).toHaveLength(1);
      expect((await store.loadAllTickers()).map((ticker) => ticker.metadata.ticker)).toEqual(["MSFT"]);
    } finally {
      persistence.close();
    }
  });

  test("a net-zero ISIN still protects a second holding when another lookup contributes shares", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTickers([heldListing(nintendo, otc), heldListing(nintendo, tokyo)]);
      const original = await store.loadTicker("NTDOF");
      const csv = [
        "Symbol,ISIN,Exchange,Shares", `,${nintendo},JPX,-5`, "7974,,,4", `7974,${nintendo},,5`, "MSFT,,NASDAQ,2",
      ].join("\n");
      const result = await run(store, csv, "replace", false, undefined, listingProvider(nintendo, [tokyo, otc]));
      expect(result.removed).toEqual([]);
      expect(await store.loadTicker("NTDOF")).toEqual(original);
      expect((await store.loadTicker("7974"))!.metadata.positions).toMatchObject([{ shares: 4 }]);
    } finally {
      persistence.close();
    }
  });

  test("a saved listing outside the ISIN results can prevent a split without becoming a live option", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      for (const [savedIsin, named] of [
        [nintendo, `NTDOF,${nintendo},OTC,5`],
        [nintendo, "NTDOF,,OTC,5"],
        [undefined, `NTDOF,${nintendo},OTC,5`],
      ] as const) {
        const held = heldListing(nintendo, otc);
        held.metadata.isin = savedIsin;
        await store.saveTicker(held);
        const original = await store.loadTicker("NTDOF");
        const csv = ["Symbol,ISIN,Exchange,Shares", named, `,${nintendo},,3`, "MSFT,,NASDAQ,2"].join("\n");
        const dataProvider = listingProvider(nintendo, [tokyo]);
        const merged = await run(store, csv, "merge", false, undefined, dataProvider);
        expect(merged.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
        // The row that names it can confirm it when no saved ISIN does. The bare one is only offered Tokyo.
        expect(merged.choices.map(({ listings }: { listings: { listing: string }[] }) => listings.map((option) => option.listing)))
          .toEqual([...savedIsin ? [] : [["NTDOF:OTC"]], ["7974:JPX"]]);
        await expect(run(store, csv, "replace", false, undefined, dataProvider)).rejects.toThrow(/Replace needs/);
        expect(await store.loadTicker("7974")).toBeNull();
        expect(await store.loadTicker("NTDOF")).toEqual(original);
      }
    } finally {
      persistence.close();
    }
  });

  test("home selection still works when every row is bare, names the home listing or rules out the other venue", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(heldListing(apple, appleListings[0]!));
      const symbolOnly = ["Symbol,ISIN,Exchange,Shares", "APC,,XETRA,5", `,${apple},,3`, "MSFT,,NASDAQ,2"].join("\n");
      const mixed = await run(store, symbolOnly, "merge", true, undefined, appleProvider);
      expect(mixed.choices).toHaveLength(1);
      expect(mixed.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
      for (const [first, second, shares] of [
        [`,${apple},,5,`, `,${apple},,3,`, 8],
        [`AAPL,${apple},NASDAQ,5,`, `,${apple},,3,`, 8],
        [`APC,${apple},XETRA,5,EUR`, `,${apple},,3,USD`, 3],
      ] as const) {
        const csv = ["Symbol,ISIN,Exchange,Shares,Price Currency", first, second].join("\n");
        const result = await run(store, csv, "merge", true, undefined, appleProvider);
        expect(result.choices).toEqual([]);
        expect(result.positions).toContainEqual(expect.objectContaining({ symbol: "AAPL", shares }));
      }
    } finally {
      persistence.close();
    }
  });

  test("a bare symbol cannot silently take a saved venue when another row specifies a compatible venue", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const held = (ticker: string, exchange: string) => createTestTicker(ticker, world[0]!.name, {
        exchange, currency: "USD", isin: WORLD, portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
      });
      await store.saveTickers([held("IWDA", "LSE"), held("IWDA:AMS", "AMS")]);
      const before = await store.loadAllTickers();
      const dataProvider = createTestDataProvider({
        search: async (query) => query === WORLD ? [] : query.startsWith("MSFT") ? [msft] : world.filter((row) => row.symbol === "IWDA"),
      });
      for (const isin of ["", WORLD]) {
        const csv = [
          "Symbol,ISIN,Exchange,Shares", `IWDA,${isin},AMS,5`, `IWDA,${isin},,3`, "MSFT,,NASDAQ,2",
        ].join("\n");
        const preview = await run(store, csv, "merge", true, undefined, dataProvider);
        expect(preview.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
        expect(preview.choices).toHaveLength(1);
        expect(preview.choices[0].listings).toHaveLength(2);
        await expect(run(store, csv, "replace", false, undefined, dataProvider)).rejects.toThrow(/Replace needs/);
        expect(await store.loadAllTickers()).toEqual(before);
        const confirmed = await run(store, csv, "merge", true, [isin || "IWDA", "IWDA:AMS"], dataProvider);
        expect(confirmed.choices).toEqual([]);
        expect(confirmed.positions).toContainEqual(expect.objectContaining({ exchange: "AMS", shares: 8 }));
      }
      // Even if search has dropped Amsterdam, its saved listing is still
      // evidence against silently sending the bare symbol to London.
      const missing = listingProvider(WORLD, [world[3]!]);
      const csv = ["Symbol,ISIN,Exchange,Shares", `IWDA,${WORLD},AMS,5`, "IWDA,,,3", "MSFT,,NASDAQ,2"].join("\n");
      const partial = await run(store, csv, "merge", false, undefined, missing);
      expect(partial.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
      expect(partial.choices).toHaveLength(1);
      expect(partial.choices[0].listings).toMatchObject([{ exchange: "LSE" }, { exchange: "AMS" }]);
      for (const ticker of before) expect(await store.loadTicker(ticker.metadata.ticker)).toEqual(ticker);
    } finally {
      persistence.close();
    }
  });

  const costHeader = "Symbol,ISIN,Exchange,Shares,Avg Cost,Cost Currency";
  const appleLots = () => createTestTicker("AAPL", aapl.name, {
    exchange: "NASDAQ", isin: apple, portfolios: ["main"], positions: [lot(5, 100), lot(5, 150)],
  });

  test("a single saved lot keeps its precision when compared with a rounded file quantity", async () => {
    for (const mode of ["merge", "replace"] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        const ticker = heldListing(apple, aapl);
        const original = { ...ticker.metadata.positions[0]!, shares: 1_000_000.000000001, avgCost: 100 };
        ticker.metadata.positions = [original];
        await store.saveTicker(ticker);
        const csv = "Symbol,Shares,Avg Cost,Cost Currency\nAAPL,1000000,100,USD";
        const result = await run(store, csv, mode, false);
        expect(result.positions).toMatchObject([{
          unchanged: false, shares: 1_000_000, heldShares: original.shares, costFxAction: "keep",
        }]);
        expect((await store.loadTicker("AAPL"))!.metadata.positions).toEqual([{ ...original, shares: 1_000_000 }]);
      } finally {
        persistence.close();
      }
    }
  });

  test("a multi-lot file and the saved prefill round the same sum with full or partial cost", async () => {
    const quantities = ["9000000.000000001", "0.500000001"];
    for (const mode of ["merge", "replace"] as const) {
      for (const partial of [false, true]) {
        const persistence = new AppPersistence(":memory:");
        try {
          const store = new TickerRepository(persistence.tickers);
          const ticker = heldListing(apple, aapl);
          ticker.metadata.positions.forEach((position, i) => {
            position.shares = Number(quantities[i]);
            if (partial && i) delete position.avgCost;
            else position.avgCost = 100;
          });
          await store.saveTicker(ticker);
          const original = await store.loadTicker("AAPL");
          const csv = [
            "Symbol,Shares,Avg Cost,Cost Currency",
            ...quantities.map((shares) => `AAPL,${shares},${partial ? "" : "100"},USD`),
          ].join("\n");
          const result = await run(store, csv, mode, false);
          expect(result.positions).toMatchObject([{
            unchanged: true, shares: 9_000_000.5, heldLots: 2, costKept: partial, costFxAction: "keep",
          }]);
          expect(await store.loadTicker("AAPL")).toEqual(original);
        } finally {
          persistence.close();
        }
      }
    }
  });

  test("reimporting large and fractional lots preserves purchase FX at the file precision", async () => {
    const exact = 1_000_000.123456789;
    const exported = 1_000_000.12345679;
    const changed = 1_000_000.12345678;
    const csv = (shares: number[], cost = "100") => [
      "Symbol,Exchange,Shares,Avg Cost,Cost Currency",
      ...shares.map((amount) => `AAPL,NASDAQ,${amount},${cost},USD`),
    ].join("\n");
    for (const mode of ["merge", "replace"] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        const ticker = heldListing(apple, aapl);
        const quantities = [1_000_000, 0.123456789];
        ticker.metadata.positions.forEach((position, i) => {
          position.shares = quantities[i]!;
          position.avgCost = 100;
        });
        await store.saveTicker(ticker);
        const original = await store.loadTicker("AAPL");
        for (const amounts of [quantities, [exact], [exported], [1_000_000.123456788]]) {
          const result = await run(store, csv(amounts), mode, false);
          expect(result.positions).toMatchObject([{
            unchanged: true, shares: exported, heldShares: exact, heldLots: 2, avgCost: 100, costFxAction: "keep",
          }]);
          expect(await store.loadTicker("AAPL")).toEqual(original);
        }

        const result = await run(store, csv([changed]), mode, false);
        expect(result.positions).toMatchObject([{ unchanged: false, shares: changed, costFxAction: "blend" }]);
        const saved = (await store.loadTicker("AAPL"))!.metadata.positions;
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({
          shares: changed, avgCost: 100, currency: "USD", costFxCurrency: "EUR", costFxSource: "blended",
          costFxRate: result.positions[0].costFxRate,
        });
        expect(saved[0]!.costFxRate).toBeCloseTo((1_000_000 * 1.2 + 0.123456789 * 1.1) / exact, 12);

        delete ticker.metadata.positions[1]!.avgCost;
        await store.saveTicker(ticker);
        const partial = await store.loadTicker("AAPL");
        for (const amount of [exact, exported]) {
          const same = await run(store, csv([amount], ""), mode, false);
          expect(same.positions).toMatchObject([{ unchanged: true, costKept: true }]);
          expect(await store.loadTicker("AAPL")).toEqual(partial);
        }
        await expect(run(store, csv([changed], ""), mode, false)).rejects.toMatchObject({
          details: expect.stringContaining("cannot share one cost"),
        });
        expect(await store.loadTicker("AAPL")).toEqual(partial);
      } finally {
        persistence.close();
      }
    }
  });

  for (const [first, middle, last, expected] of [
    ["1000000", "0.1", "-1000000", 0.1],
    ["0.6", "-0.700000000000000001", "0.1", 0],
  ] as const) {
    test(`interleaved symbol and ISIN sets total ${expected} shares in parser order`, async () => {
      const csv = [
        costHeader, `AAPL,${apple},NASDAQ,${first},100,USD`, `AAPL,,NASDAQ,${middle},100,USD`,
        `AAPL,${apple},NDQ,${last},100,USD`, "MSFT,,NASDAQ,2,50,USD",
      ].join("\n");
      for (const mode of ["merge", "replace"] as const) {
        const persistence = new AppPersistence(":memory:");
        try {
          const store = new TickerRepository(persistence.tickers);
          const ticker = heldListing(apple, aapl);
          ticker.metadata.positions.forEach((position, i) => {
            position.shares = i ? 0.06 : 0.04;
            position.avgCost = 100;
          });
          await store.saveTicker(ticker);
          const original = await store.loadTicker("AAPL");
          const result = await run(store, csv, mode, false);
          if (expected === 0) {
            expect(result.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
            expect(result.skipped.map((row: { kind: string }) => row.kind)).toEqual(["netZero", "netZero", "netZero"]);
          } else {
            expect(result.positions).toContainEqual(expect.objectContaining({
              symbol: "AAPL", shares: expected, unchanged: true, heldLots: 2, costFxAction: "keep",
            }));
          }
          expect(await store.loadTicker("AAPL")).toEqual(original);
          expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 2 }]);
        } finally {
          persistence.close();
        }
      }
    });
  }

  test("fractional shares cancel exactly across lookups in every order without changing lots or FX", async () => {
    const rows = [
      `AAPL,${apple},NASDAQ,0.1,100,USD`,
      `AAPL,${apple},NASDAQ,0.2,100,USD`,
      "AAPL,,NASDAQ,-0.3,100,USD",
    ];
    for (const mode of ["merge", "replace"] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(heldListing(apple, aapl));
        const original = await store.loadTicker("AAPL");
        for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
          const csv = [costHeader, ...order.map((i) => rows[i]), "MSFT,,NASDAQ,2,50,USD"].join("\n");
          const result = await run(store, csv, mode, false);
          expect(result.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
          expect(result.skipped.map((row: { kind: string }) => row.kind)).toEqual(["netZero", "netZero", "netZero"]);
          expect(await store.loadTicker("AAPL")).toEqual(original);
          expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 2 }]);
        }
      } finally {
        persistence.close();
      }
    }
  });

  test("a tiny decimal residue cannot open a position when the rounded set totals cancel", async () => {
    for (const mode of ["merge", "replace"] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(heldListing(apple, aapl));
        const original = await store.loadTicker("AAPL");
        const csv = [
          costHeader, `AAPL,${apple},NASDAQ,0.100000000000000001,100,USD`,
          "AAPL,,NASDAQ,-0.3,200,USD", `AAPL,${apple},NASDAQ,0.2,100,USD`, "MSFT,,NASDAQ,2,50,USD",
        ].join("\n");
        const result = await run(store, csv, mode, false);
        expect(result.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
        expect(result.skipped.map((row: { kind: string }) => row.kind)).toEqual(["netZero", "netZero", "netZero"]);
        expect(await store.loadTicker("AAPL")).toEqual(original);

        const tiny = await run(store, [costHeader, "AAPL,,NASDAQ,0.000000000000000001,100,USD"].join("\n"), mode, false);
        expect(tiny.positions).toMatchObject([{ shares: 1e-18, avgCost: 100 }]);
        expect((await store.loadTicker("AAPL"))!.metadata.positions).toMatchObject([{ shares: 1e-18, avgCost: 100 }]);
      } finally {
        persistence.close();
      }
    }
  });

  test("the position limit counts compatible sets and identical symbol queries run once", async () => {
    const header = "Symbol,Exchange,Shares,Price Currency,Cost Currency,Avg Cost";
    const csv = (count: number) => [header, ...Array.from({ length: count }, (_, i) =>
      `S${i + 1},NASDAQ,1,USD,USD,100\nS${i + 1},NASDAQ,2,,USD,100`)].join("\n");
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const dataProvider = createTestDataProvider({
        search: async (query) => [listing(query.split(":")[0]!, "NASDAQ", "USD")],
        getQuote: async (symbol, exchange) => createTestQuote({ symbol, listingExchangeName: exchange, currency: "USD" }),
      });
      for (const count of [501, 1000]) {
        const file = parsePositionsFile(csv(count), NOW);
        expect(file.positions).toHaveLength(count * 2);
        let queries = 0;
        const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider }, {
          onProgress: (done, total) => { if (!done) queries += total; },
        });
        expect(queries).toBe(count);
        const plan = buildPositionsImportPlan({ file, portfolio, mode: "merge", holdings: [], resolutions });
        expect(plan.skipped.slice(0, 1)).toEqual([]);
        expect(plan.rows).toHaveLength(count);
        expect(plan.rows.every((row) => row.shares === 3 && row.avgCost === 100)).toBe(true);
      }
      expect(() => parsePositionsFile(csv(1001), NOW)).toThrow(/at most 1,000/);
    } finally {
      persistence.close();
    }
  });

  test("closed IBKR sets share an ISIN search even with more than 1,000 validation variants", async () => {
    const header = "ClientAccountID,Symbol,ISIN,ListingExchange,Position,Price Currency,Cost Currency,LevelOfDetail";
    const lines = Array.from({ length: 501 }, (_, i) => ["USD", ""].flatMap((price, j) =>
      [1, -1].map((shares) => `A${i}-${j}-${shares},S${i},${apple},NASDAQ,${shares},${price},USD,SUMMARY`)));
    const file = parsePositionsFile([header, ...lines.flat()].join("\n"), NOW);
    expect(file.ibkrSkippedGroups).toHaveLength(1002);
    const persistence = new AppPersistence(":memory:");
    try {
      const queries: string[] = [];
      const dataProvider = createTestDataProvider({
        search: async (query) => { queries.push(query); return [aapl]; },
      });
      const { zeroSummaryResolutions } = await lookUpFilePositions(file.positions, {
        store: new TickerRepository(persistence.tickers), dataProvider, skippedGroups: file.ibkrSkippedGroups,
      });
      expect(queries).toEqual([apple]);
      expect(zeroSummaryResolutions?.keys().filter((key) => !key.startsWith("code:")).toArray()).toHaveLength(1002);
    } finally {
      persistence.close();
    }
  });

  test("a separate net-zero set with missing cost keeps the open position's known cost", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(appleLots());
      const csv = [
        costHeader, `AAPL,${apple},NASDAQ,5,,USD`, "AAPL,,NASDAQ,4,100,USD", `AAPL,${apple},,-5,150,USD`,
      ].join("\n");
      for (const mode of ["merge", "replace"] as const) {
        const result = await run(store, csv, mode, true);
        expect(result.positions).toMatchObject([{ shares: 4, avgCost: 100, lines: [3] }]);
        expect(result.skipped).toMatchObject([{ kind: "netZero" }, { kind: "netZero" }]);
      }
    } finally {
      persistence.close();
    }
  });

  test("a missing venue preserves the absolute cost weights and both unchanged lots", async () => {
    const full = [
      costHeader, `AAPL,${apple},NASDAQ,10,100,USD`, `AAPL,${apple},NASDAQ,-5,100,USD`, `AAPL,${apple},NASDAQ,5,200,USD`,
    ].join("\n");
    const split = full.replace("NASDAQ,5,200", ",5,200");
    for (const mode of ["merge", "replace"] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(appleLots());
        const original = await store.loadTicker("AAPL");
        const expected = await run(store, full, mode, true);
        expect(expected.positions).toMatchObject([{
          symbol: "AAPL", shares: 10, avgCost: 125, currency: "USD", heldLots: 2, unchanged: true, lotsCombined: false,
        }]);
        for (const dryRun of [true, false]) {
          const result = await run(store, split, mode, dryRun);
          expect(result.skipped).toEqual([]);
          expect(result.positions).toEqual(expected.positions);
          expect(await store.loadTicker("AAPL")).toEqual(original);
        }
      } finally {
        persistence.close();
      }
    }
  });

  test("one listing has the same cost and lots in every row order with partial identifiers", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(appleLots());
      const original = await store.loadTicker("AAPL");
      const amounts = ["10,100,USD", "-5,100,USD", "5,200,USD"];
      const full = `AAPL,${apple},NASDAQ`;
      const noSymbol = `,${apple},NASDAQ`;
      const noIsin = "AAPL,,NASDAQ";
      const partial = [noSymbol, noIsin, `AAPL,${apple},`];
      for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
        const csv = (ids: string[]) => [costHeader, ...order.map((index, i) => `${ids[i]},${amounts[index]}`)].join("\n");
        const expected = await run(store, csv([full, full, full]), "merge", true);
        const { shares, avgCost, currency, heldLots, unchanged, lines } = expected.positions[0];
        // The two equally identified rows can even cancel before the third is added.
        for (const ids of [
          partial, [noSymbol, noIsin, noIsin], [noIsin, noSymbol, noSymbol],
          ...partial.flatMap((id) => [[id, full, full], [id, id, full]]),
        ]) {
          const input = csv(ids);
          const result = await run(store, input, "merge", false);
          expect(result.skipped, input).toEqual([]);
          expect(result.positions, input).toMatchObject([{ shares, avgCost, currency, heldLots, unchanged, lines }]);
          expect(await store.loadTicker("AAPL"), input).toEqual(original);
        }
      }
    } finally {
      persistence.close();
    }
  });

  test("interleaved Flex accounts keep the earliest purchase date and the lots' purchase FX", async () => {
    const columns = "ClientAccountID,Symbol,ISIN,ListingExchange,Position,Avg Cost,Cost Currency,Price,Price Currency,Date Acquired,Description";
    const csv = (venue: string) => [
      columns,
      `A,AAPL,${apple},NASDAQ,10,100,USD,195,USD,2024-06-01,`,
      `B,AAPL,${apple},${venue},5,200,USD,196,USD,2024-01-01,Apple Inc.`,
      `C,AAPL,${apple},NASDAQ,-5,100,USD,197,USD,2024-05-01,Apple`,
    ].join("\n");
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const ticker = appleLots();
      ticker.metadata.positions = ticker.metadata.positions.map((position, index) => ({
        ...position, dateAcquired: index ? "2024-02-01" : "2024-01-01",
        costFxRate: index ? 0.9 : 0.8, costFxCurrency: "EUR", costFxSource: "manual",
      }));
      await store.saveTicker(ticker);
      const original = await store.loadTicker("AAPL");
      const expected = await run(store, csv("NASDAQ"), "replace", true);
      expect(expected.positions).toMatchObject([{
        shares: 10, avgCost: 125, currency: "USD", dateAcquired: "2024-01-01", costFxAction: "keep", unchanged: true,
      }]);
      const result = await run(store, csv(""), "replace", false);
      expect(result.positions).toEqual(expected.positions);
      expect(await store.loadTicker("AAPL")).toEqual(original);
    } finally {
      persistence.close();
    }
  });

  test("symbol fallback and explicit picks cannot contradict a saved ISIN when search has no live listings", async () => {
    const csv = `Symbol,ISIN,Shares\nMSFT,${apple},8`;
    for (const owner of ["main", "other"]) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTickers([
          createTestTicker("AAPL", aapl.name, {
            exchange: "NASDAQ", isin: apple, portfolios: [owner],
            positions: [lot(2, 30), lot(3, 40)].map((entry) => ({ ...entry, portfolio: owner })),
          }),
          heldCounter("0700"),
        ]);
        const before = await store.loadAllTickers();
        const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
        const initial = writes();
        for (const coverage of ["empty", "error", "withdrawn"]) {
          const dataProvider = createTestDataProvider({
            search: async (query) => {
              if (query !== apple) return query.split(":")[0] === "MSFT" ? [msft] : [];
              if (coverage === "error") throw new Error("ISIN search unavailable");
              return coverage === "empty" ? [] : [{ ...aapl, withdrawal: { on: "2025-01-01", reason: null } }];
            },
          });
          for (const mode of ["merge", "replace"] as const) {
            for (const pick of [undefined, [apple, "MSFT:NASDAQ"] as [string, string]]) {
              await expect(run(store, csv, mode, false, pick, dataProvider)).rejects.toThrow(/None of the positions/);
            }
          }
          const mixed = await run(store, `${csv}\n0700,,8`, "merge", true, undefined, dataProvider);
          expect(mixed.skipped).toMatchObject([{ kind: "lookup", reason: expect.stringContaining(apple) }]);
          expect(mixed.choices).toEqual([]);
          expect(mixed.positions).toMatchObject([{ symbol: "0700", shares: 8 }]);
        }
        expect(writes()).toEqual(initial);
        expect(await store.loadAllTickers()).toEqual(before);
      } finally {
        persistence.close();
      }
    }
  });

  test("a symbol without ISIN evidence needs confirmation, while a saved ISIN match resolves directly", async () => {
    const csv = `Symbol,ISIN,Shares\nAAPL,${apple},8\nMSFT,,3`;
    const dataProvider = createTestDataProvider({
      search: async (query) => [aapl, msft].filter((row) => row.symbol === query.split(":")[0]),
    });
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(heldCounter("0700"));
      const before = await store.loadAllTickers();
      const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
      const initial = writes();
      const preview = await run(store, csv, "merge", true, undefined, dataProvider);
      expect(preview.positions).toMatchObject([{ symbol: "MSFT", shares: 3 }]);
      expect(preview.skipped).toMatchObject([{ kind: "choose", reason: expect.stringContaining(`Could not verify ISIN ${apple}`) }]);
      expect(preview.choices[0].listings).toMatchObject([{ symbol: "AAPL", exchange: "NASDAQ" }]);
      await expect(run(store, csv, "replace", false, undefined, dataProvider)).rejects.toThrow(/Replace needs/);
      expect(writes()).toEqual(initial);
      expect(await store.loadAllTickers()).toEqual(before);

      const file = parsePositionsFile(csv, NOW);
      const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
      const plan = (picks?: Map<string, TickerRecord>) => buildPositionsImportPlan({
        file, portfolio, mode: "merge", holdings: before, resolutions, picks,
      });
      const option = plan().choices[0]!.options[0]!.ticker;
      expect(plan(new Map([[apple, option]])).rows.map((row) => row.shares)).toEqual([8, 3]);
      const confirmed = await run(store, csv, "merge", false, [apple, "AAPL:NASDAQ"], dataProvider);
      expect(confirmed.positions).toMatchObject([{ symbol: "AAPL", shares: 8 }, { symbol: "MSFT", shares: 3 }]);
      const saved = (await store.loadTicker("AAPL"))!;
      await store.saveTicker({ metadata: { ...saved.metadata, isin: apple } });
      const verified = await run(store, csv, "merge", true, undefined, dataProvider);
      expect(verified.skipped).toEqual([]);
      expect(verified.positions).toMatchObject([{ symbol: "AAPL", shares: 8 }, { symbol: "MSFT", shares: 3 }]);
    } finally {
      persistence.close();
    }
  });

  test("CLI refuses contradictory listings and ambiguous costs without touching holdings, FX or pending migrations", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTickers([heldCounter("80700"), heldCounter("0700"),
        createTestTicker("SHOP.TO", "Shopify", { exchange: "TSX", portfolios: ["main"], positions: [lot(2, 50)] })]);
      const before = await store.loadAllTickers();
      const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
      const initial = writes();
      const csv = `${header}\n${rmb}`;
      for (const mode of ["merge", "replace"] as const) {
        for (const dryRun of [true, false]) {
          const refusal = /None of the positions/;
          await expect(run(store, csv, mode, dryRun, undefined, provider(counters.slice(0, 1)))).rejects.toThrow(refusal);
          await expect(run(store, csv, mode, dryRun, [tencent, "0700:HKEX"])).rejects.toThrow(refusal);
          await expect(run(store, costOnly, mode, dryRun)).rejects.toThrow(refusal);
          await expect(run(store, sharedUnit, mode, dryRun)).rejects.toThrow(refusal);
          await expect(run(store, `ISIN,Shares\n${apple},2`, mode, dryRun, [apple, "MSFT:NASDAQ"])).rejects.toThrow(refusal);
          await expect(run(store, "Symbol,Shares\nAAPL,2", mode, dryRun, ["AAPL", "MSFT:NASDAQ"])).rejects.toThrow(refusal);
          await expect(run(store, "Symbol,Exchange,Shares\nAAPL,NYSE,2", mode, dryRun, ["AAPL", "AAPL:NASDAQ"])).rejects.toThrow(refusal);
        }
      }
      expect(writes()).toEqual(initial);
      expect(await store.loadAllTickers()).toEqual(before);
    } finally {
      persistence.close();
    }
  });

  test("the app checks venue, symbol, price currency and saved ISIN before accepting a pick", () => {
    const ticker = createTestTicker("80700", "Tencent", { exchange: "HKEX", currency: "CNY", isin: tencent });
    for (const [row, pick] of [
      [rmb.replace("HKEX", "NYSE"), ticker],
      [rmb.replace("80700,HKEX", "80700.HK,NYSE"), ticker],
      [rmb.replace("80700", "0700"), ticker],
      [rmb.replace("CNY", "HKD"), ticker],
      [rmb, createTestTicker("80700", "Tencent", { exchange: "HKEX", currency: "CNY", isin: apple })],
    ] as const) {
      const file = parsePositionsFile(`${header}\n${row}`, NOW);
      const resolutions = new Map([[tencent, { choices: [{ ticker: pick, detail: "HKEX" }], reason: "choose" }]]);
      const plan = buildPositionsImportPlan({ file, portfolio, mode: "replace", holdings: [heldCounter("80700")],
        resolutions, picks: new Map([[tencent, pick]]) });
      expect(plan.rows).toHaveLength(0);
      expect(plan.replaceBlockers).toMatchObject([{ kind: "lookup" }]);
    }
  });

  test("app choices require a matching listing and preserve the cost unit after confirmation", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const holdings = [heldCounter("0700")];
      await store.saveTickers(holdings);
      const file = parsePositionsFile(costOnly, NOW);
      const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider: provider() });
      for (const mode of ["merge", "replace"] as const) {
        const plan = (pick?: TickerRecord) => buildPositionsImportPlan({ file, portfolio, mode, holdings, resolutions,
          picks: pick && new Map([[tencent, pick]]) });
        const open = plan();
        expect(open.rows).toHaveLength(0);
        const options = open.choices[0]!.options;
        expect(options.map(({ ticker }) => ticker.metadata.ticker).sort()).toEqual(["0700", "80700"]);
        const wrong = plan(createTestTicker("MSFT", "Microsoft", { isin: "US5949181045" }));
        expect(wrong.rows).toHaveLength(0);
        if (mode === "replace") {
          expect(wrong.kept).toEqual(holdings);
          expect(() => applyPositionsImportPlan(wrong, { portfolioId: portfolio.id, config, holdings, current: () => null })).toThrow(/Replace needs/);
        }
        const chosen = plan(options.find(({ ticker }) => ticker.metadata.ticker === "0700")!.ticker);
        expect(chosen.rows).toMatchObject([{ shares: 8, currency: "CNY", avgCost: 35, heldLots: 2, costFxAction: "reset" }]);
        expect(chosen.removed).toEqual([]);
      }
    } finally {
      persistence.close();
    }
  });

  test("HK padding reuses verified target lots, preserves the fifth digit and isolates blank keys in other portfolios", async () => {
    for (const mode of ["merge", "replace"] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(heldCounter("00700", ""));
        const before = await store.loadAllTickers();
        for (const dryRun of [true, false]) {
          await expect(run(store, `${header}\n${hkd}`, mode, dryRun)).rejects.toThrow(/None of the positions/);
        }
        expect(await store.loadAllTickers()).toEqual(before);
        await store.saveTickers([heldCounter("00700"), heldCounter("80700"), heldCounter("700", "", "other")]);
        const original = await store.loadAllTickers();
        const csv = [header, rmb, hkd].join("\n");
        const preview = await run(store, csv, mode, true);
        expect(preview.positions).toMatchObject(["80700", "00700"].map((symbol) => ({
          symbol, shares: 8, heldLots: 2, unchanged: true, costFxAction: "keep", currency: "USD",
        })));
        expect((await run(store, csv, mode, false)).positions).toEqual(preview.positions);
        expect(await store.loadAllTickers()).toEqual(original);
        const picked = await run(store, costOnly, mode, false, [tencent, "0700:HKEX"]);
        expect(picked.positions).toMatchObject([{ symbol: "00700", currency: "CNY", costFxAction: "reset" }]);
        expect((await store.loadTicker("00700"))!.metadata.positions).toMatchObject([{ shares: 8, avgCost: 35, currency: "CNY" }]);
        expect(await store.loadTicker("700")).toEqual(original.find((row) => row.metadata.ticker === "700"));
      } finally {
        persistence.close();
      }
    }
  });

  test("only the target's duplicate or unverified keys block a listing", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const elsewhere = heldCounter("00700", "", "other");
      await store.saveTicker(elsewhere);
      const csv = `${header}\n${hkd}`;
      expect((await run(store, csv, "merge", false)).positions).toMatchObject([{ symbol: "0700", heldLots: 0 }]);
      expect((await store.loadTicker("00700"))!.metadata.positions).toEqual(elsewhere.metadata.positions);
      await store.saveTicker(heldCounter("00700"));
      const both = await store.loadAllTickers();
      for (const mode of ["merge", "replace"] as const) {
        await expect(run(store, csv, mode, false)).rejects.toThrow(/None of the positions/);
      }
      expect(await store.loadAllTickers()).toEqual(both);
    } finally {
      persistence.close();
    }
  });

  test("a cost-only row cannot inherit a neighbouring counter, in either file order", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const unconfirmed = `${tencent},,,,,35,CNY,5`;
      for (const pair of [[rmb, unconfirmed], [unconfirmed, rmb]]) {
        const csv = [header, ...pair].join("\n");
        await expect(run(store, csv, "merge", true)).rejects.toMatchObject({
          details: expect.stringContaining("could affect its total"),
        });
        expect(await store.loadAllTickers()).toEqual([]);
        const confirmed = await run(store, csv, "merge", true, [tencent, "0700:HKEX"]);
        expect(confirmed.positions.map((row: { symbol: string }) => row.symbol).sort()).toEqual(["0700", "80700"]);
      }
      await expect(run(store, [header, unconfirmed, rmb].join("\n"), "merge", false)).rejects.toThrow(/None of the positions/);
      expect(await store.loadAllTickers()).toEqual([]);
    } finally {
      persistence.close();
    }
  });

  test("only the explicit price currency selects a counter when both sections say CNY", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const priced = `ISIN,Shares,Price Currency,Avg Cost\n${tencent},8,CNY,35`;
      for (const csv of [[sharedUnit, priced], [priced, sharedUnit]]) {
        const preview = await run(store, [...csv, "ISIN,Shares", `${apple},3`].join("\n"), "merge", true);
        expect(preview.positions).toMatchObject([{ symbol: "AAPL", shares: 3 }]);
        expect(preview.skipped.map((row: { kind: string }) => row.kind).sort()).toEqual(["choose", "lookup"]);
        expect(preview.choices[0].listings.map((row: { symbol: string }) => row.symbol).sort()).toEqual(["0700", "80700"]);
      }
      const confirmed = await run(store, sharedUnit, "merge", false, [tencent, "0700:HKEX"]);
      expect(confirmed.positions).toMatchObject([{ symbol: "0700", shares: 5, currency: "CNY", avgCost: 35 }]);
    } finally {
      persistence.close();
    }
  });

  test("a free destination claimed by another listing invalidates app and CLI imports before any write", async () => {
    const csv = `Symbol,ISIN,Exchange,Shares\nIWDA,${WORLD},AMS,8\nAAPL,${apple},NASDAQ,4`;
    const file = parsePositionsFile(csv, NOW);
    const results = (query: string) => query === WORLD ? world : query === apple ? [aapl] : [];
    for (const mode of ["merge", "replace"] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTickers([heldCounter("0700"), createTestTicker("SHOP.TO", "Shopify", {
          exchange: "TSX", portfolios: ["main"], positions: [lot(2, 50)],
        })]);
        const before = await store.loadAllTickers();
        const { resolutions } = await lookUpFilePositions(file.positions, {
          store, dataProvider: createTestDataProvider({ search: async (query) => results(query) }),
        });
        const plan = buildPositionsImportPlan({ file, portfolio, mode, holdings: before, resolutions });
        expect(plan.rows[0]!.ticker.metadata).toMatchObject({ ticker: "IWDA", exchange: "AMS" });
        if (mode === "replace") expect(plan.removed).toHaveLength(2);
        const london = createTestTicker("IWDA", world[0]!.name, {
          exchange: "LSE", currency: "USD", isin: WORLD, portfolios: ["other"],
          positions: [{ ...lot(2, 30), portfolio: "other" }],
        });
        const persisted = new Map([...before, london].map((row) => [row.metadata.ticker, row]));
        for (const synced of [true, false]) {
          expect(() => applyPositionsImportPlan(plan, {
            portfolioId: portfolio.id, config, holdings: before,
            current: (key) => synced ? persisted.get(key) : before.find((row) => row.metadata.ticker === key),
            persisted: synced ? undefined : persisted,
          })).toThrow(/changed since the preview \(IWDA\)/);
        }

        const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
        const other = new TickerRepository(persistence.tickers);
        let afterEdit: unknown;
        const dataProvider = createTestDataProvider({
          search: async (query) => {
            if (query === WORLD) {
              await other.saveTicker(london);
              afterEdit = writes();
            }
            return results(query);
          },
        });
        await expect(run(store, csv, mode, false, undefined, dataProvider)).rejects.toThrow(/changed .*\(IWDA\)/);
        expect(writes()).toEqual(afterEdit);
        expect(await store.loadTicker("IWDA")).toMatchObject(london);
        expect(await store.loadTicker("AAPL")).toBeNull();
        for (const ticker of before) expect(await store.loadTicker(ticker.metadata.ticker)).toEqual(ticker);
      } finally {
        persistence.close();
      }
    }
  });

  for (const [kind, type, description] of [
    ["cash", "Cash", ""], ["bond", "Bond", ""], ["option", "Option", ""],
    ["pending", "", "Pending Activity"], ["noTicker", "Stock", ""],
  ] as const) {
    test(`an identifier-free ${kind} row leaves absent holdings removable only in Replace`, async () => {
      const csv = description
        ? `Symbol,Shares,Description\nMSFT,3,Microsoft\n,100,${description}`
        : `Symbol,Shares,Security Type\nMSFT,3,Stock\n,100,${type}`;
      for (const mode of ["merge", "replace"] as const) {
        const persistence = new AppPersistence(":memory:");
        try {
          const store = new TickerRepository(persistence.tickers);
          await store.saveTicker(createTestTicker("AAPL", aapl.name, {
            exchange: "NASDAQ", isin: apple, cusip: "037833100", portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
          }));
          const original = await store.loadTicker("AAPL");
          for (const dryRun of [true, false]) {
            const result = await run(store, csv, mode, dryRun);
            expect(result.skipped).toMatchObject([{ kind }]);
            expect(result.positions).toMatchObject([{ symbol: "MSFT", shares: 3 }]);
            expect(result.removed).toMatchObject(mode === "replace" ? [{ symbol: "AAPL" }] : []);
            if (dryRun) expect(await store.loadAllTickers()).toEqual([original!]);
          }
          const saved = await store.loadTicker("AAPL");
          if (mode === "replace") expect(saved!.metadata).toMatchObject({ portfolios: [], positions: [] });
          else expect(saved).toEqual(original);
          expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 3 }]);
        } finally {
          persistence.close();
        }
      }
    });
  }

  test("a live ISIN match supplies an empty saved quote currency and preserves the lots", async () => {
    const csv = `ISIN,Price Currency,Shares\n${apple},USD,5`;
    for (const mode of ["merge", "replace"] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(createTestTicker("AAPL", aapl.name, {
          exchange: "NASDAQ", currency: "", isin: apple, portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
        }));
        const original = await store.loadTicker("AAPL");
        expect(original!.metadata.currency).toBe("");
        for (const dryRun of [true, false]) {
          const result = await run(store, csv, mode, dryRun);
          expect(result.skipped).toEqual([]);
          expect(result.positions).toMatchObject([{ symbol: "AAPL", exchange: "NASDAQ", shares: 5, heldLots: 2, unchanged: true }]);
          expect(await store.loadTicker("AAPL")).toEqual(original);
        }
      } finally {
        persistence.close();
      }
    }
  });

  test("a live ISIN match cannot override a conflicting saved quote currency", async () => {
    const csv = `ISIN,Price Currency,Shares\n${apple},USD,5`;
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(createTestTicker("AAPL", aapl.name, {
        exchange: "NASDAQ", currency: "EUR", isin: apple, portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
      }));
      const original = await store.loadTicker("AAPL");
      const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
      const before = writes();
      for (const mode of ["merge", "replace"] as const) {
        await expect(run(store, csv, mode, false)).rejects.toThrow(/None of the positions/);
        expect(writes()).toEqual(before);
        expect(await store.loadTicker("AAPL")).toEqual(original);
      }
    } finally {
      persistence.close();
    }
  });

  // What live search answered for an ISIN whose home line it missed on 2026-12-23: the German and Vienna lines only.
  const abroad = (symbol: string, name: string, vienna = symbol) => ["FWB2", "HANOVER", "MUNICH", "VIE", "XDUS", "XSTU"]
    .map((exchange) => listing(exchange === "VIE" ? vienna : symbol, exchange, "EUR", { name }));
  const tencentAbroad = abroad("NNND", "Tencent Holdings Limited");
  const appleAbroad = abroad("APC", "Apple Inc.");
  const pingAn = "Ping An Insurance Group Co. of China Ltd.";
  const atHome = [
    { isin: tencent, venue: "HKEX", home: listing("80700", "HKEX", "CNY", { name: "Tencent Holdings Limited" }), lines: tencentAbroad },
    { isin: tencent, venue: "HKEX", home: listing("0700", "HKEX", "HKD", { name: "Tencent Holdings Limited" }), lines: tencentAbroad },
    { isin: "HK0000069689", venue: "SEHK", home: listing("1299", "HKEX", "HKD", { name: "AIA Group Limited" }), lines: abroad("7A2", "AIA Group Limited", "AIAG") },
    // Ping An's Hong Kong and Shanghai shares are two securities, each with its own ISIN.
    { isin: "CNE1000003X6", venue: "HKEX", home: listing("2318", "HKEX", "HKD", { name: pingAn }), lines: abroad("PZX", pingAn) },
    { isin: "CNE000001R84", venue: "SSE", home: listing("601318", "SSE", "CNY", { name: pingAn }), lines: abroad("PZX", pingAn) },
  ];
  const homeRow = ({ isin, venue, home }: typeof atHome[number], shares = 8, price = home.currency) =>
    `${isin},${home.symbol},${venue},50,${price},35,USD,${shares}`;
  /** Every home listing answers to its own symbol, and each ISIN only to the lines given for it. */
  function homelessSearch(answers: Record<string, InstrumentSearchResult[]> = {}) {
    const known = [...atHome.map(({ home }) => home), ...tencentAbroad, ...appleAbroad, aapl, msft, listing("KO", "NYSE", "USD")];
    const byIsin: Record<string, InstrumentSearchResult[]> = { ...Object.fromEntries(atHome.map(({ isin, lines }) => [isin, lines])), ...answers };
    return createTestDataProvider({
      search: async (query) => byIsin[query] ?? known.filter((row) => row.symbol === query.split(":")[0]),
      getQuote: async (symbol, exchange) => {
        const row = known.find((item) => item.symbol === symbol && (!exchange || item.exchange === exchange));
        if (!row) throw new Error(`No quote for ${symbol}:${exchange}`);
        return createTestQuote({ symbol, listingExchangeName: row.exchange, currency: row.currency });
      },
    });
  }
  const heldHome = (home: InstrumentSearchResult, isin?: string) => createTestTicker(home.symbol, home.name, {
    exchange: home.exchange, currency: home.currency, isin, portfolios: ["main"],
    positions: [3, 5].map((shares, i) => ({ ...lot(shares, 35), costFxCurrency: "CNY", costFxRate: i ? 7.1 : 7.2, costFxSource: "manual" as const })),
  });
  async function withHoldings(saved: TickerRecord[], check: (store: TickerRepository, writes: () => unknown) => Promise<void>) {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTickers(saved);
      await check(store, () => persistence.database.connection.query("SELECT total_changes()").get());
    } finally {
      persistence.close();
    }
  }

  for (const row of atHome) {
    const { isin, home } = row;
    const key = `${home.symbol}:${home.exchange}`;
    test(`an ISIN answer with no ${home.exchange} line offers ${key} to confirm, and --listing imports it`, async () => {
      const dataProvider = homelessSearch();
      const csv = `${header}\n${homeRow(row)}\n,MSFT,NASDAQ,300,USD,200,USD,2`;
      const ko = createTestTicker("KO", "Coca-Cola", { exchange: "NYSE", currency: "USD", portfolios: ["main"], positions: [lot(4, 60)] });
      for (const mode of ["merge", "replace"] as const) {
        for (const held of [true, false]) {
          await withHoldings([...held ? [heldHome(home)] : [], ko], async (store, writes) => {
            const original = await store.loadTicker(home.symbol);
            const initial = writes();
            const preview = await run(store, csv, "merge", true, undefined, dataProvider);
            expect(preview.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
            expect(preview.skipped).toMatchObject([{ kind: "choose", reason: expect.stringContaining(`Could not verify ISIN ${isin}`) }]);
            expect(preview.choices).toMatchObject([{ listings: [{ symbol: home.symbol, exchange: home.exchange }] }]);
            if (mode === "replace") {
              await expect(run(store, csv, mode, false, undefined, dataProvider)).rejects.toThrow(/Replace needs.*choose its listing/);
            }

            // The app confirms the same listing on the lookup it already has.
            const file = parsePositionsFile(csv, NOW);
            const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
            const holdings = await store.loadAllTickers();
            const plan = (picks?: Map<string, TickerRecord | null>) => buildPositionsImportPlan({ file, portfolio, mode, holdings, resolutions, picks });
            const [choice] = plan().choices;
            expect(choice!.options.map(({ ticker, detail }) => [ticker.metadata.ticker, detail])).toEqual([[home.symbol, expect.stringContaining(home.currency!)]]);
            expect(plan(new Map([[choice!.key, choice!.options[0]!.ticker]])).rows).toMatchObject([
              { ticker: { metadata: { ticker: home.symbol, exchange: home.exchange } }, shares: 8, heldLots: held ? 2 : 0 }, { shares: 2 },
            ]);
            expect(plan(new Map([[choice!.key, null]])).rows).toHaveLength(1);

            const pick: [string, string] = [isin, key];
            const dry = await run(store, csv, mode, true, pick, dataProvider);
            expect(writes()).toEqual(initial);
            const done = await run(store, csv, mode, false, pick, dataProvider);
            for (const { positions, skipped, choices } of [dry, done]) {
              expect([skipped, choices]).toEqual([[], []]);
              expect(positions).toMatchObject([
                { symbol: home.symbol, exchange: home.exchange, shares: 8, avgCost: 35, currency: "USD", unchanged: held, costFxAction: held ? "keep" : null },
                { symbol: "MSFT", shares: 2 },
              ]);
            }
            const after = (await store.loadTicker(home.symbol))!;
            if (held) expect(after).toEqual(original);
            else expect(after.metadata.positions).toMatchObject([{ shares: 8, avgCost: 35, currency: "USD" }]);
            expect((await store.loadTicker("KO"))!.metadata.portfolios).toEqual(mode === "merge" ? ["main"] : []);

            // A new count at the same cost becomes one lot and keeps the purchase FX the two had, blended.
            if (!held) return;
            const changed = await run(store, csv.replace(homeRow(row), homeRow(row, 10)), mode, false, pick, dataProvider);
            expect(changed.positions[0]).toMatchObject({ shares: 10, heldLots: 2, costFxAction: "blend", costFxCurrency: "CNY" });
          });
        }
      }
    });
  }

  test("an incomplete ISIN answer never excuses a listing the file, the saved listing or the answer contradicts", async () => {
    const [rmbHome, hkdHome] = [atHome[0]!, atHome[1]!];
    const kept = createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ", currency: "USD", isin: apple, portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)] });
    const appleRow = (symbol: string) => `${apple},${symbol},NASDAQ,300,USD,150,USD,5`;
    const gone = { delisting: { status: "delisted" as const, lastTradeDate: "2024-12-31", historyStart: "2000-01-01" } };
    for (const [reason, csv, pick, answers, saved] of [
      ["the other counter", homeRow(rmbHome), "0700:HKEX", {}, heldHome(rmbHome.home)],
      ["a line abroad", homeRow(rmbHome), "NNND:FWB2", {}, heldHome(rmbHome.home)],
      ["another company", appleRow("AAPL"), "MSFT:NASDAQ", { [apple]: [aapl, ...appleAbroad] }, kept],
      ["another company, with no US line", appleRow("AAPL"), "MSFT:NASDAQ", { [apple]: appleAbroad }, kept],
      ["the price currency", homeRow(rmbHome, 8, "HKD"), "80700:HKEX", {}, heldHome(rmbHome.home)],
      ["the exchange", homeRow(rmbHome).replace("HKEX", "NYSE"), "80700:HKEX", {}, heldHome(rmbHome.home)],
      ["no exchange in the file", homeRow(rmbHome).replace("HKEX", ""), "80700:HKEX", {}, heldHome(rmbHome.home)],
      ["the saved ISIN", homeRow(rmbHome), "80700:HKEX", {}, heldHome(rmbHome.home, apple)],
      ["the saved price currency", homeRow(rmbHome), "80700:HKEX", {}, heldHome({ ...rmbHome.home, currency: "HKD" })],
      ["a line of the ISIN there", homeRow(rmbHome), "80700:HKEX", { [tencent]: [...tencentAbroad, hkdHome.home] }, heldHome(rmbHome.home)],
      ["an ended line of the ISIN there", homeRow(rmbHome), "80700:HKEX", { [tencent]: [...tencentAbroad, { ...hkdHome.home, ...gone }] }, heldHome(rmbHome.home)],
      ["a holding of the ISIN there", appleRow("MSFT"), "MSFT:NASDAQ", { [apple]: appleAbroad }, kept],
    ] as const) {
      const isin = csv.split(",")[0]!;
      const dataProvider = homelessSearch(answers);
      await withHoldings([saved], async (store, writes) => {
        const [before, initial] = [await store.loadAllTickers(), writes()];
        for (const mode of ["merge", "replace"] as const) {
          for (const dryRun of [true, false]) {
            await expect(run(store, `${header}\n${csv}`, mode, dryRun, [isin, pick], dataProvider), reason).rejects.toThrow(/None of the positions/);
            // Beside a position that imports, the contradiction still keeps Replace from writing anything.
            if (mode === "replace") {
              await expect(run(store, `${header}\n${csv}\n,KO,NYSE,60,USD,50,USD,1`, mode, dryRun, [isin, pick], dataProvider), reason).rejects.toThrow(/Replace needs/);
            }
          }
        }
        expect(writes(), reason).toEqual(initial);
        expect(await store.loadAllTickers(), reason).toEqual(before);
      });
    }
  });

  test("two counters of an ISIN with no line at home are confirmed one at a time, whichever is already saved with it", async () => {
    const [rmbHome, hkdHome] = [atHome[0]!, atHome[1]!];
    const csv = `${header}\n${homeRow(rmbHome)}\n${homeRow(hkdHome, 9)}`;
    const dataProvider = homelessSearch();
    const german = heldHome(tencentAbroad[0]!, tencent);
    for (const mode of ["merge", "replace"] as const) {
      await withHoldings([german], async (store, writes) => {
        const initial = writes();
        // Neither is known, so the bare ISIN could mean either.
        await expect(run(store, csv, mode, false, [tencent, "0700:HKEX"], dataProvider)).rejects.toThrow(/could be any of 2 positions waiting for a listing/);
        expect(writes()).toEqual(initial);
      });
      await withHoldings([heldHome(rmbHome.home, tencent)], async (store) => {
        const preview = await run(store, csv, "merge", true, undefined, dataProvider);
        expect(preview.positions).toMatchObject([{ symbol: "80700", shares: 8, unchanged: true }]);
        expect(preview.choices).toMatchObject([{ listings: [{ symbol: "0700", exchange: "HKEX" }] }]);
        const original = await store.loadTicker("80700");
        const done = await run(store, csv, mode, false, [tencent, "0700:HKEX"], dataProvider);
        expect(done.positions).toMatchObject([{ symbol: "80700", unchanged: true }, { symbol: "0700", shares: 9, status: "new" }]);
        expect(await store.loadTicker("80700")).toEqual(original);
      });
    }
  });

  function appleWithFx() {
    const ticker = appleLots();
    ticker.metadata.positions = ticker.metadata.positions.map((position, index) => ({
      ...position, costFxRate: index ? 0.9 : 0.8, costFxCurrency: "EUR", costFxSource: "manual",
    }));
    return ticker;
  }

  const pricedApple = `AAPL,${apple},NASDAQ`;
  async function checkRefusedAppleSet(lines: string[]) {
    const orders = lines.length === 2 ? [[0, 1], [1, 0]] : [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
    for (const order of orders) {
      const csv = [
        "Symbol,ISIN,Exchange,Shares,Price Currency,Cost Currency,Avg Cost",
        ...order.map((i) => lines[i]), "MSFT,,NASDAQ,2,USD,USD,50",
      ].join("\n");
      const file = parsePositionsFile(csv, NOW);
      expect(file.positions.map((row) => row.setId)).toEqual([2, 2, lines.length + 2]);
      for (const held of [false, true]) {
        const persistence = new AppPersistence(":memory:");
        try {
          const store = new TickerRepository(persistence.tickers);
          // Keep the portfolio nonempty so the CLI exercises Replace even for new AAPL.
          await store.saveTicker(createTestTicker("MSFT", msft.name, {
            exchange: "NASDAQ", portfolios: ["main"], positions: [lot(1, 40)],
          }));
          if (held) await store.saveTicker(heldListing(apple, aapl));
          const before = await store.loadAllTickers();
          const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
          const initial = writes();
          for (const dryRun of [true, false]) {
            await expect(run(store, csv, "replace", dryRun)).rejects.toThrow(/Replace needs/);
            expect(writes()).toEqual(initial);
            expect(await store.loadAllTickers()).toEqual(before);
          }
          for (const dryRun of [true, false]) {
            const result = await run(store, csv, "merge", dryRun);
            expect(result.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
            expect(result.skipped).toHaveLength(lines.length);
            expect(result.skipped.every((row: { setId: number }) => row.setId === 2)).toBe(true);
            expect(result.skipped.some((row: { reason: string }) => row.reason.includes("EUR"))).toBe(true);
            expect(await store.loadTicker("AAPL")).toEqual(before.find((item) => item.metadata.ticker === "AAPL") ?? null);
            if (dryRun) expect(writes()).toEqual(initial);
          }
          expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 2 }]);
        } finally {
          persistence.close();
        }
      }
    }
  }

  test("a blank price currency cannot bypass a refused row on the same named listing", async () => {
    for (const shares of [-5, 3]) {
      await checkRefusedAppleSet([`${pricedApple},5,EUR,USD,`, `${pricedApple},${shares},,USD,`]);
    }
  });

  test("a rejected net-zero subgroup cannot drop its cost weights from an open set", async () => {
    for (const shares of [5, -5]) {
      await checkRefusedAppleSet([`${pricedApple},5,EUR,USD,200`, `${pricedApple},-5,EUR,USD,200`, `${pricedApple},${shares},,USD,100`]);
    }
  });

  test("Merge rejects every row of a listing with conflicting cost currencies in either group order", async () => {
    const conflict = [`AAPL,${apple},NASDAQ,5,100,USD`, `AAPL,${apple},NASDAQ,3,90,EUR`];
    const other = `AAPL,${apple},,2,120,USD`;
    for (const lines of [[...conflict, other], [other, ...conflict]]) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(appleWithFx());
        const original = await store.loadTicker("AAPL");
        const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
        const before = writes();
        const csv = [costHeader, ...lines].join("\n");
        for (const dryRun of [true, false]) {
          await expect(run(store, csv, "merge", dryRun)).rejects.toThrow(/None of the positions/);
          expect(writes()).toEqual(before);
        }
        const result = await run(store, csv + "\nMSFT,,NASDAQ,3,50,USD", "merge", false);
        expect(result.positions).toMatchObject([{ symbol: "MSFT", shares: 3 }]);
        expect(result.skipped.map((row: { kind: string }) => row.kind)).toEqual(["currencies", "currencies", "currencies"]);
        expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 3 }]);
        expect(await store.loadTicker("AAPL")).toEqual(original);
      } finally {
        persistence.close();
      }
    }
  });

  test("Merge limits a currency conflict to its resolved venue, even for a new listing", async () => {
    const dataProvider = createTestDataProvider({ search: async (query) => query === WORLD ? world : [] });
    const csv = [
      costHeader + ",Price Currency", `IWDA,${WORLD},LSE,5,100,USD,USD`, `IWDA,${WORLD},LSE,3,90,EUR,USD`,
      `,${WORLD},LSE,2,120,USD,USD`, `IWDA,${WORLD},AMS,8,35,USD,USD`,
    ].join("\n");
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(createTestTicker("IWDA", world[0]!.name, {
        exchange: "AMS", currency: "USD", isin: WORLD, portfolios: ["main"], positions: [lot(2, 30)],
      }));
      const result = await run(store, csv, "merge", false, undefined, dataProvider);
      expect(result.positions).toMatchObject([{ symbol: "IWDA", exchange: "AMS", shares: 8 }]);
      expect(result.choices).toEqual([]);
      expect(result.skipped.map((row: { kind: string }) => row.kind)).toEqual(["currencies", "currencies", "currencies"]);
      expect(await store.loadAllTickers()).toMatchObject([{ metadata: { exchange: "AMS", positions: [{ shares: 8 }] } }]);
    } finally {
      persistence.close();
    }
  });

  test("Merge waits for the full total before opening a new position, including an offsetting pair", async () => {
    const dataProvider = listingProvider(WORLD, [world[0]!, world[3]!]);
    for (const [venue, shares] of [["AMS", 8], ["LSE", -5]] as const) {
      const named = `IWDA,${WORLD},${venue},${shares}`;
      const bare = `,${WORLD},,5`;
      for (const order of [[named, bare], [bare, named]]) {
        const csv = ["Symbol,ISIN,Exchange,Shares", ...order, "MSFT,,NASDAQ,2"].join("\n");
        const persistence = new AppPersistence(":memory:");
        try {
          const store = new TickerRepository(persistence.tickers);
          const pending = await run(store, csv, "merge", false, undefined, dataProvider);
          expect(pending.choices).toHaveLength(1);
          expect(pending.skipped[order.indexOf(named)].reason).toContain(`line ${order.indexOf(bare) + 2}`);
          expect(await store.loadAllTickers()).toMatchObject([{ metadata: { ticker: "MSFT", positions: [{ shares: 2 }] } }]);

          const confirmed = await run(store, csv, "merge", false, [WORLD, `IWDA:${venue}`], dataProvider);
          expect(confirmed.choices).toEqual([]);
          if (venue === "AMS") {
            expect(confirmed.skipped).toEqual([]);
            expect((await store.loadTicker("IWDA"))!.metadata.positions).toMatchObject([{ shares: 13 }]);
          } else {
            expect(confirmed.skipped).toMatchObject([{ kind: "netZero" }, { kind: "netZero" }]);
            expect(await store.loadTicker("IWDA")).toBeNull();
          }
        } finally {
          persistence.close();
        }
      }
    }
  });

  test("an independent net-zero skip leaves the usable total intact even if its lookup failed", () => {
    const ticker = createTestTicker("AAPL", aapl.name, { exchange: "NASDAQ", isin: apple });
    for (const isin of ["", apple]) {
      const file = parsePositionsFile([
        costHeader, `AAPL,${isin},NASDAQ,4,100,USD`, `AAPL,${apple},,5,120,USD`, `AAPL,${apple},,-5,120,USD`,
      ].join("\n"), NOW);
      const resolutions = new Map(file.positions.map((row) => [
        row.lookupSymbol, row.exchange ? { ticker } : { error: "search unavailable" },
      ] as const));
      const plan = buildPositionsImportPlan({ file, portfolio, mode: "merge", holdings: [], resolutions });
      if (isin) {
        // With the same lookup identifier the pair contributes to average cost.
        expect(plan.rows).toEqual([]);
      } else {
        expect(plan.rows).toMatchObject([{ shares: 4, avgCost: 100 }]);
        expect(plan.skipped).toMatchObject([{ kind: "netZero" }, { kind: "netZero" }]);
      }
    }
  });

  test("a failed ISIN lookup still protects a new symbol linked by another venue", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const dataProvider = createTestDataProvider({
        search: async (query) => query === WORLD ? [world[0]!] : query.startsWith("MSFT") ? [msft] : [world[3]!],
      });
      const csv = ["Symbol,ISIN,Exchange,Shares", `,${WORLD},LSE,5`, "IWDA,,LSE,-5", "MSFT,,NASDAQ,2"].join("\n");
      const result = await run(store, csv, "merge", false, undefined, dataProvider);
      expect(result.skipped).toMatchObject([{ kind: "lookup" }, { kind: "lookup" }]);
      expect(result.skipped[1].reason).toContain("line 2");
      expect(await store.loadAllTickers()).toMatchObject([{ metadata: { ticker: "MSFT", positions: [{ shares: 2 }] } }]);
    } finally {
      persistence.close();
    }
  });

  test("Merge leaves a held listing unchanged until a possible additional row is resolved", async () => {
    const columns = "Symbol,ISIN,Exchange,Shares,Price Currency,Avg Cost,Cost Currency";
    const csv = [columns, `IWDA,${WORLD},AMS,8,USD,35,USD`, `,${WORLD},,5,USD,35,USD`, "MSFT,,NASDAQ,3,USD,20,USD"].join("\n");
    const dataProvider = createTestDataProvider({
      search: async (query) => query === WORLD ? world : query.startsWith("MSFT") ? [msft] : [],
    });
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(createTestTicker("IWDA", world[0]!.name, {
        exchange: "AMS", currency: "USD", isin: WORLD, portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
      }));
      const before = await store.loadTicker("IWDA");
      const result = await run(store, csv, "merge", false, undefined, dataProvider);
      expect(result.positions).toMatchObject([{ symbol: "MSFT", shares: 3 }]);
      expect(result.skipped).toMatchObject([{ line: 2, kind: "lookup" }, { line: 3, kind: "choose" }]);
      expect(result.skipped[0].reason).toContain("line 3");
      expect(result.choices).toHaveLength(1);
      expect(await store.loadTicker("IWDA")).toEqual(before);
      const confirmed = await run(store, csv, "merge", false, [WORLD, "IWDA:AMS"], dataProvider);
      expect(confirmed.skipped).toEqual([]);
      expect((await store.loadTicker("IWDA"))!.metadata.positions).toMatchObject([{ shares: 13 }]);
    } finally {
      persistence.close();
    }
  });

  test("a rejected hit cannot rule out the holding the row names or block the hit's own venue", () => {
    const held = (exchange: string) => createTestTicker(`IWDA:${exchange}`, world[0]!.name, {
      exchange, currency: "USD", isin: WORLD, portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
    });
    const amsterdam = held("AMS");
    const london = held("LSE");
    const file = parsePositionsFile([
      costHeader, `IWDA,${WORLD},AMS,8,35,USD`, `IWDA,${WORLD},LSE,9,37,USD`, "IWDA,,AMS,4,36,USD",
    ].join("\n"), NOW);
    for (const failed of [{ error: "search unavailable" }, { error: "wrong venue", evidence: london }, { ticker: london }]) {
      const resolutions = new Map(file.positions.map((position) => [
        position.lookupSymbol, position.isin ? { ticker: position.exchange === "AMS" ? amsterdam : london } : failed,
      ] as const));
      const plan = buildPositionsImportPlan({ file, resolutions, portfolio, mode: "merge", holdings: [amsterdam, london] });
      expect(plan.rows.map((row) => [row.ticker.metadata.exchange, row.shares])).toEqual([["LSE", 9]]);
      expect(plan.skipped).toMatchObject([{ line: 2, kind: "lookup" }, { line: 4, kind: "lookup" }]);
      expect(plan.skipped[0]!.reason).toContain("line 4");
    }
  });

  const skipColumns = "Symbol,ISIN,Exchange,Shares,Security Type,Cost Currency,WKN,CUSIP";
  const skipCases: Record<SkipKind, string[]> = {
    cash: [`AAPL,${apple},NASDAQ,5,Cash`],
    pending: [`Pending Activity,${apple},NASDAQ,5`],
    option: [`AAPL,${apple},NASDAQ,5,Option`],
    bond: [`037833100,${apple},NASDAQ,5`],
    unsupported: ["Symbol,ISIN,ListingExchange,Position,AssetCategory", `AAPL,${apple},NASDAQ,5,FUT`],
    noTicker: [",,NASDAQ,5,,,,037833100"],
    wknOnly: [",,NASDAQ,5,,,865985"],
    notSymbol: ["AA PL,,NASDAQ,5"],
    badIsin: [",US0378331006,NASDAQ,5"],
    noShares: [`AAPL,${apple},NASDAQ,--`],
    zero: [`,${apple},NASDAQ,0`],
    netZero: [`,${apple},NASDAQ,5`, `,${apple},NASDAQ,-5`],
    currencies: [`AAPL,${apple},NASDAQ,3,,USD`, `AAPL,${apple},NASDAQ,2,,EUR`],
    lookup: [`,${apple},NASDAQ,5`],
    choose: [`,${apple},NASDAQ,5`],
    skipChoice: [`,${apple},NASDAQ,5`],
  };

  test.each([true, false])("Merge skips partial totals and accepts independent skips (held = %s)", async (held) => {
    for (const [kind, lines] of Object.entries(skipCases)) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        if (held) await store.saveTicker(appleWithFx());
        const before = await store.loadTicker("AAPL");
        const ticker = before ?? createTestTicker("AAPL", aapl.name, { exchange: "NASDAQ", isin: apple });
        const holdings = before ? [before] : [];
        const usable = kind === "currencies" ? `AAPL,${apple},,2,,USD` : "AAPL,,NASDAQ,2";
        const csv = [skipColumns, usable, "MSFT,,NASDAQ,3", ...lines].join("\n");
        const file = parsePositionsFile(csv, NOW);
        const resolutions = new Map<string, ImportSymbolResolution>(file.positions.map((position) => [
          position.lookupSymbol, position.symbol === "MSFT" ? { ticker: createTestTicker("MSFT", msft.name) }
            : position.isin && kind === "lookup" ? { error: "search unavailable" }
            : position.isin && (kind === "choose" || kind === "skipChoice")
              ? { choices: [{ ticker, detail: "NASDAQ" }], reason: "confirm listing" }
              : { ticker },
        ]));
        const plan = buildPositionsImportPlan({
          file, resolutions, portfolio, mode: "merge", holdings,
          picks: kind === "skipChoice" ? new Map([[apple, null]]) : undefined,
        });
        expect(plan.error, csv).toBeUndefined();
        const applied = applyPositionsImportPlan(plan, {
          portfolioId: portfolio.id, config, holdings, current: (key) => key === "AAPL" ? before ?? undefined : undefined,
        });
        await store.saveTickers(applied.tickers);
        expect((await store.loadTicker("MSFT"))!.metadata.positions, csv).toMatchObject([{ shares: 3 }]);
        const saved = await store.loadTicker("AAPL");
        // Each of these is more of AAPL by its symbol, ISIN or CUSIP. A WKN alone does not say of what.
        if (["currencies", "lookup", "choose", "skipChoice", "noShares", "noTicker", "notSymbol", "badIsin", "bond"].includes(kind)) {
          expect(plan.skipped.some((row) => row.kind === kind), csv).toBe(true);
          expect(plan.rows.map((row) => row.ticker.metadata.ticker), csv).toEqual(["MSFT"]);
          expect(saved, csv).toEqual(before);
        } else {
          // Non-position rows are independent. Offsetting shares contribute zero to the total.
          if (kind !== "netZero") expect(plan.skipped[0]?.kind, csv).toBe(kind);
          expect(saved!.metadata.positions, csv).toMatchObject([{ shares: 2 }]);
        }
      } finally {
        persistence.close();
      }
    }
  });

  test("Replace protects a two-lot holding for every skipped or refused row, with and without a saved ISIN", async () => {
    for (const isin of [apple, undefined]) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(createTestTicker("AAPL", aapl.name, {
          exchange: "NASDAQ", isin, portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
        }));
        const original = await store.loadTicker("AAPL");
        const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
        for (const [kind, lines] of Object.entries(skipCases)) {
          const csv = [skipColumns, "MSFT,,NASDAQ,3", ...lines].join("\n");
          const file = parsePositionsFile(csv, NOW);
          const holdings = await store.loadAllTickers();
          const resolutions = new Map<string, ImportSymbolResolution>([
            ["MSFT", { ticker: createTestTicker("MSFT", msft.name) }],
            [apple, kind === "lookup" ? { error: "search unavailable" } : {
              choices: [{ ticker: createTestTicker("AAPL", aapl.name), detail: "NASDAQ" }], reason: "confirm listing",
            }],
          ]);
          const plan = buildPositionsImportPlan({
            file, resolutions, portfolio, mode: "replace", holdings,
            picks: kind === "skipChoice" ? new Map([[apple, null]]) : undefined,
          });
          expect(plan.skipped[0]?.kind, csv).toBe(kind);
          expect(plan.rows.map((row) => row.ticker.metadata.ticker), csv).toEqual(["MSFT"]);
          expect(plan.removed, csv).toEqual([]);
          const apply = () => applyPositionsImportPlan(plan, {
            portfolioId: portfolio.id, config, holdings, current: (key) => holdings.find((row) => row.metadata.ticker === key),
          });
          const before = writes();
          if (plan.replaceBlockers.length) {
            expect(apply).toThrow(/Replace needs/);
            expect(writes()).toEqual(before);
          } else {
            expect(plan.kept, csv).toEqual([original!]);
            await store.saveTickers(apply().tickers);
          }
          expect(await store.loadTicker("AAPL"), csv).toEqual(original);
        }
      } finally {
        persistence.close();
      }
    }
  });

  test("a CUSIP in the symbol column cannot hide the skipped row's ISIN from Replace", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(createTestTicker("AAPL", aapl.name, {
        exchange: "NASDAQ", isin: apple, portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
      }));
      const original = await store.loadTicker("AAPL");
      const csv = `Symbol/CUSIP,ISIN,Shares\n037833100,${apple},5\nMSFT,,3`;
      const saved = await run(store, csv, "replace", false);
      expect(saved.skipped).toMatchObject([{ kind: "bond", isin: apple, cusip: "037833100" }]);
      expect(saved.kept).toMatchObject([{ symbol: "AAPL" }]);
      expect(await store.loadTicker("AAPL")).toEqual(original);
      expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 3 }]);
    } finally {
      persistence.close();
    }
  });

  test("a literal zero with only an ISIN and venue cannot remove an unidentified holding", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(createTestTicker("IWDA", world[0]!.name, {
        exchange: "AMS", currency: "USD", portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
      }));
      const original = await store.loadAllTickers();
      const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
      const initial = writes();
      const csv = `ISIN,Exchange,Shares\n${WORLD},AMS,0\n${apple},NASDAQ,8`;
      for (const dryRun of [true, false]) {
        await expect(run(store, csv, "replace", dryRun)).rejects.toThrow(/Replace needs/);
      }
      expect(writes()).toEqual(initial);
      expect(await store.loadAllTickers()).toEqual(original);
      // A distinct venue rules out the unidentified holding.
      const other = await run(store, csv.replace("AMS", "LSE"), "replace", true);
      expect(other.removed).toMatchObject([{ symbol: "IWDA", exchange: "AMS" }]);
    } finally {
      persistence.close();
    }
  });

  test("a verified Flex zero protects its own listing and leaves an unrelated holding removable", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const holding = (symbol: string) => createTestTicker(symbol, symbol, {
        exchange: "NASDAQ", portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
      });
      await store.saveTickers([holding("AAPL"), holding("NVDA")]);
      const original = await store.loadTicker("AAPL");
      const csv = [
        "ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
        `A,,${apple},NASDAQ,0,SUMMARY`,
        "B,MSFT,,NASDAQ,3,SUMMARY",
      ].join("\n");
      const saved = await run(store, csv, "replace", false);
      expect(saved.kept).toMatchObject([{ symbol: "AAPL" }]);
      expect(saved.removed).toMatchObject([{ symbol: "NVDA" }]);
      expect(await store.loadTicker("AAPL")).toEqual(original);
      expect((await store.loadTicker("NVDA"))!.metadata.positions).toEqual([]);
      expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 3 }]);
    } finally {
      persistence.close();
    }
  });

  /** Imports a file for real, after a dry run and any refusal are seen to write nothing, and returns what is held after it. */
  async function heldAfter(csv: string, mode: "merge" | "replace", saved: TickerRecord[], expected: "saved" | RegExp, dataProvider = provider()) {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTickers(saved);
      const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
      const holdings = async () => (await store.loadAllTickers()).filter((ticker) => ticker.metadata.portfolios.includes("main"))
        .flatMap(({ metadata: m }) => m.positions.map((lot) => [m.ticker, m.exchange, lot.shares, lot.avgCost, lot.currency,
          ...lot.costFxRate ? [lot.costFxRate, lot.costFxCurrency, lot.costFxSource] : []].join(" "))).sort();
      const initial = writes();
      const before = await holdings();
      const data = [];
      for (const dryRun of [true, false]) {
        if (expected === "saved") data.push(await run(store, csv, mode, dryRun, undefined, dataProvider));
        else await expect(run(store, csv, mode, dryRun, undefined, dataProvider), csv).rejects.toThrow(expected);
        if (dryRun || expected !== "saved") {
          expect(writes(), csv).toEqual(initial);
          expect(await holdings(), csv).toEqual(before);
        }
      }
      return { held: await holdings(), result: data[1] };
    } finally {
      persistence.close();
    }
  }
  const twoLots = (ticker: string, exchange: string, extra: Partial<TickerRecord["metadata"]> = {}) => createTestTicker(ticker, ticker === "AAPL" ? aapl.name : ticker, {
    exchange, portfolios: ["main"], ...extra, positions: [[2, 30, 0.8], [3, 40, 0.9]].map(([shares, cost, rate]) => ({
      ...lot(shares!, cost!, extra.currency ?? "USD"), costFxRate: rate, costFxCurrency: "GBP", costFxSource: "manual" as const,
    })),
  });
  const lotsOf = (ticker: string, exchange: string, currency = "USD") =>
    [`${ticker} ${exchange} 2 30 ${currency} 0.8 GBP manual`, `${ticker} ${exchange} 3 40 ${currency} 0.9 GBP manual`];
  // A changed total keeps the purchase rate of the two lots, weighted by their cost.
  const blended = "0.866666666666667 GBP blended";

  const berkshireB = "US0846707026";
  const brkB = listing("BRK.B", "NYSE", "USD", { name: "Berkshire Hathaway" });

  test("a Flex zero keeps a holding saved without a venue that could be the security it resolved to", async () => {
    const csv = ["ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
      `A,,${apple},NASDAQ,0,SUMMARY`, "B,MSFT,,NASDAQ,3,SUMMARY"].join("\n");
    for (const exchange of ["", "SMART", "US"]) {
      const kept = await heldAfter(csv, "replace", [twoLots("AAPL", exchange), twoLots("NVDA", exchange)], "saved");
      expect(kept.held).toEqual([...lotsOf("AAPL", exchange), "MSFT NASDAQ 3  USD"]);
      expect(kept.result.kept).toMatchObject([{ symbol: "AAPL" }]);
      expect(kept.result.removed).toMatchObject([{ symbol: "NVDA" }]);
    }
    // The saved ISIN, or a market the listing is not in, shows it is another security.
    for (const other of [twoLots("AAPL", "", { isin: "US5949181045" }), twoLots("AAPL", "LSE")]) {
      expect((await heldAfter(csv, "replace", [other], "saved")).held).toEqual(["MSFT NASDAQ 3  USD"]);
    }
  });

  test("a Flex zero on an exchange the app cannot place keeps the listing its ISIN names, and only that", async () => {
    const enel = "IT0003128367";
    const milan = listing("ENEL", "BIT", "EUR", { name: "Enel SpA", homeListing: true });
    const xetra = listing("ENL", "XETRA", "EUR", { name: "Enel SpA" });
    const csv = ["ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
      `A,,${enel},BVME,0,SUMMARY`, "B,MSFT,,NASDAQ,3,SUMMARY"].join("\n");
    for (const hits of [[milan], [milan, xetra]]) {
      const search = listingProvider(enel, hits);
      const { held, result } = await heldAfter(csv, "replace", [twoLots("ENEL", "BIT", { currency: "EUR" }), twoLots("NVDA", "NASDAQ")], "saved", search);
      expect(held).toEqual([...lotsOf("ENEL", "BIT", "EUR"), "MSFT NASDAQ 3  USD"]);
      expect(result.removed).toMatchObject([{ symbol: "NVDA" }]);
    }
    // With no answer from search it could be any holding without an ISIN.
    await heldAfter(csv, "replace", [twoLots("ENEL", "BIT", { currency: "EUR" })], /Replace needs.*IT0003128367/, listingProvider(enel, []));
    // Without a venue to go by, the zero is as likely the listing abroad as the home one.
    for (const venue of ["BVME", "Chi-X", ""]) {
      for (const [ticker, exchange] of [["ENEL", "BIT"], ["ENL", "XETRA"]] as const) {
        const { held, result } = await heldAfter(csv.replace("BVME", venue), "replace",
          [twoLots(ticker, exchange, { currency: "EUR" }), twoLots("NVDA", "NASDAQ")], "saved", listingProvider(enel, [milan, xetra]));
        expect(held, `${ticker} for ${venue}`).toEqual([...lotsOf(ticker, exchange, "EUR"), "MSFT NASDAQ 3  USD"]);
        expect(result.removed).toMatchObject([{ symbol: "NVDA" }]);
      }
    }
    // An answer without the company's line abroad does not show it is another security. A venue or an ISIN does.
    const abroad = (extra = {}) => [twoLots("ENL", "XETRA", { currency: "EUR", name: "Enel SpA", ...extra })];
    for (const venue of ["BVME", "Chi-X", ""]) {
      await heldAfter(csv.replace("BVME", venue), "replace", abroad(), /Replace needs.*IT0003128367/, listingProvider(enel, [milan]));
    }
    for (const [venue, extra] of [["BIT", {}], ["Chi-X", { isin: "US5949181045" }]] as const) {
      expect((await heldAfter(csv.replace("BVME", venue), "replace", abroad(extra), "saved", listingProvider(enel, [milan]))).held).toEqual(["MSFT NASDAQ 3  USD"]);
    }
  });

  test("a Flex zero of one share class keeps every spelling of it, and never the other class", async () => {
    const csv = ["ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
      `A,,${berkshireB},NYSE,0,SUMMARY`, "B,MSFT,,NASDAQ,3,SUMMARY"].join("\n");
    const search = createTestDataProvider({ search: async (query) => query === berkshireB ? [brkB] : query.startsWith("MSFT") ? [msft] : [] });
    for (const exchange of ["", "SMART", "US"]) {
      for (const spelling of ["BRK.B", "BRK-B", "BRK/B", "BRK B", "BRKB"]) {
        const saved = [twoLots(spelling, exchange), twoLots("BRK.A", exchange)];
        const { held, result } = await heldAfter(csv, "replace", saved, "saved", search);
        expect(held, `${spelling} on ${exchange}`).toEqual([...lotsOf(spelling, exchange), "MSFT NASDAQ 3  USD"].sort());
        expect(result.removed).toMatchObject([{ symbol: "BRK.A" }]);
        expect((await heldAfter(csv, "merge", saved, "saved", search)).held)
          .toEqual([...lotsOf(spelling, exchange), ...lotsOf("BRK.A", exchange), "MSFT NASDAQ 3  USD"].sort());
      }
    }
    // A listing suffix names the venue, and is no class.
    const amsterdam = createTestDataProvider({
      search: async (query) => query === "NL0010273215" ? [listing("ASML", "AMS", "EUR")] : query.startsWith("MSFT") ? [msft] : [],
    });
    const asml = csv.replace(`${berkshireB},NYSE`, "NL0010273215,AMS");
    for (const [spelling, lots] of [["ASML.AS", lotsOf("ASML:XAMS", "AMS")], ["ASML", lotsOf("ASML", "")]] as const) {
      expect((await heldAfter(asml, "replace", [twoLots(spelling, "")], "saved", amsterdam)).held).toEqual([...lots, "MSFT NASDAQ 3  USD"]);
    }
  });

  test("a row that names its exchange cannot leave behind the lots saved under only a market", async () => {
    const csv = "Symbol,Exchange,Shares\nAAPL,NASDAQ,8\nMSFT,NASDAQ,3";
    await heldAfter(csv, "replace", [twoLots("AAPL", "US")], /Replace needs/);
    const merged = await heldAfter(csv, "merge", [twoLots("AAPL", "US")], "saved");
    expect(merged.held).toEqual([...lotsOf("AAPL", "US"), "MSFT NASDAQ 3  USD"]);
    // The market still identifies its own row, and still rules out a listing abroad.
    expect((await heldAfter("Symbol,Shares,Avg Cost\nAAPL,8,50", "replace", [twoLots("AAPL", "US")], "saved")).held).toEqual([`AAPL US 8 50 USD ${blended}`]);
    // A share class has several spellings, and IBKR's own is BRK B.
    const berkshire = "Symbol,Exchange,Shares\nBRK.B,NYSE,8\nMSFT,NASDAQ,3";
    const search = createTestDataProvider({ search: async (query) => query.startsWith("BRK") ? [brkB] : query.startsWith("MSFT") ? [msft] : [] });
    const named = (ticker: string, exchange: string) => [twoLots(ticker, exchange, { name: brkB.name })];
    for (const spelling of ["BRK.B", "BRK-B", "BRK/B", "BRK B"]) {
      await heldAfter(berkshire, "replace", named(spelling, ""), /Replace needs/, search);
      expect((await heldAfter(berkshire, "merge", named(spelling, ""), "saved", search)).held).toEqual([...lotsOf(spelling, ""), "MSFT NASDAQ 3  USD"]);
      expect((await heldAfter(berkshire, "replace", named(spelling, "NYSE"), "saved", search)).held).toEqual([`${spelling} NYSE 8 36 USD ${blended}`, "MSFT NASDAQ 3  USD"]);
    }
  });

  test("a zero in what may be the account's currency keeps every counter of its ISIN, and only those", async () => {
    const zero = (column: string, rows = [`A,,${tencent},HKEX,0,CNY,SUMMARY`]) =>
      [`ClientAccountID,Symbol,ISIN,ListingExchange,Position,${column},LevelOfDetail`, ...rows, "B,MSFT,,NASDAQ,3,USD,SUMMARY"].join("\n");
    const saved = () => [twoLots("0700", "HKEX", { currency: "HKD" }), twoLots("80700", "HKEX", { currency: "CNY" }), twoLots("0005", "HKEX", { currency: "HKD" })];
    const shared = await heldAfter(zero("Currency"), "replace", saved(), "saved");
    expect(shared.held).toEqual([...lotsOf("0700", "HKEX", "HKD"), ...lotsOf("80700", "HKEX", "CNY"), "MSFT NASDAQ 3  USD"]);
    expect(shared.result.removed).toMatchObject([{ symbol: "0005" }]);
    // A price currency still names one counter.
    const priced = await heldAfter(zero("PriceCurrency"), "replace", saved(), "saved");
    expect(priced.held).toEqual([...lotsOf("80700", "HKEX", "CNY"), "MSFT NASDAQ 3  USD"]);
    // Lines of two accounts that cancel are validated the same way.
    const pair = await heldAfter(zero("Currency", [`A,,${tencent},HKEX,5,CNY,SUMMARY`, `B,,${tencent},HKEX,-5,CNY,SUMMARY`]), "replace", saved().slice(0, 1), "saved");
    expect(pair.held).toEqual([...lotsOf("0700", "HKEX", "HKD"), "MSFT NASDAQ 3  USD"]);
  });

  test("an identifier with no readable count blocks Replace, while footers and totals do not", async () => {
    const dollars = lotsOf("AAPL", "NASDAQ");
    for (const isin of [apple, undefined]) {
      for (const row of [`${apple},--`, `${apple},`, `${apple},-`]) {
        const csv = `ISIN,Shares\nUS5949181045,3\n${row}`;
        const search = createTestDataProvider({ search: async (query) => query === apple ? [aapl] : query === "US5949181045" ? [msft] : [] });
        await heldAfter(csv, "replace", [twoLots("AAPL", "NASDAQ", { isin })], /Replace needs.*US0378331005/, search);
        const merged = await heldAfter(csv, "merge", [twoLots("AAPL", "NASDAQ", { isin })], "saved", search);
        expect(merged.held).toEqual([...dollars, "MSFT NASDAQ 3  USD"]);
        expect(merged.result.skipped).toMatchObject([{ line: 3, kind: "noShares", isin: apple }]);
      }
    }
    // A mistyped ISIN names a holding too, though not which.
    await heldAfter("ISIN,Symbol,Shares\n,MSFT,3\nUS0378331006,,5", "replace", [twoLots("AAPL", "NASDAQ")], /Replace needs/);
    for (const footer of ["Total,,", "Positions Total,--,--", "Figures are delayed.,,", "Notes,--,--", "2025-01-31,,", "12,,", "2025,,", "004512,,", "10:30,,"]) {
      const csv = `Symbol,ISIN,Shares\nMSFT,,3\n${footer}`;
      expect((await heldAfter(csv, "replace", [twoLots("AAPL", "NASDAQ", { isin: apple })], "saved")).held, footer).toEqual(["MSFT NASDAQ 3  USD"]);
    }
  });

  test("a row that cannot be counted withholds the total of the security it names", async () => {
    const microsoft = "US5949181045";
    const sap = "DE0007164600";
    const appleCusip = "037833100";
    const hits = new Map([[apple, [aapl]], [microsoft, [msft]], [sap, [listing("SAP", "XETRA", "EUR")]]]);
    const search = (isins = hits) => createTestDataProvider({
      search: async (query) => isins.get(query) ?? [...hits.values()].flat().filter((hit) => hit.symbol === query.split(":")[0]),
    });
    const files: [columns: string, counted: string, uncounted: string, msft: string][] = [
      ["ISIN,Shares", `${apple},2`, `${apple},--`, `${microsoft},3`],
      ["ISIN,Shares", `${apple},2`, `${apple},`, `${microsoft},3`],
      ["Symbol,ISIN,Shares", `AAPL,${apple},2`, `AAPL,${apple},--`, `MSFT,${microsoft},3`],
      ["Symbol,ISIN,Shares", `,${apple},2`, "AAPL,,--", "MSFT,,3"],
      ["Symbol,ISIN,Shares", `,${apple},2`, `AAPL,${apple},n/a`, "MSFT,,3"],
      ["Symbol,Exchange,Shares", "AAPL,NASDAQ,2", "AAPL,,--", "MSFT,NASDAQ,3"],
      // Neither row has the other's identifier. Search knows which listing the ISIN, or the CUSIP inside one, belongs to.
      ["Symbol,ISIN,Shares", "AAPL,,2", `,${apple},--`, "MSFT,,3"],
      ["Symbol,CUSIP,Shares", "AAPL,,2", `,${appleCusip},--`, "MSFT,,3"],
      ["Symbol,CUSIP,Shares", `AAPL,${appleCusip},2`, `,${appleCusip},--`, "MSFT,594918104,3"],
      ["ISIN,CUSIP,Shares", `${apple},,2`, `,${appleCusip},--`, `${microsoft},,3`],
      ["ISIN,WKN,Shares", `${apple},865985,2`, ",865985,--", `${microsoft},870747,3`],
      ["Name,ISIN,WKN,Shares", `Apple Inc.,${apple},,2`, "Apple Inc.,,865985,--", `Microsoft Corp.,${microsoft},,3`],
      // The count is there, but nothing says of which listing.
      ["Name,Symbol,CUSIP,Shares", `Apple,AAPL,${appleCusip},2`, `Apple,,${appleCusip},3`, "Microsoft,MSFT,594918104,3"],
      ["ISIN,WKN,Shares", `${apple},865985,2`, ",865985,3", `${microsoft},870747,3`],
      ["ISIN,Shares", `${apple},2`, "US0378331006,3", `${microsoft},3`],
      // An exchange the app cannot place rules nothing out, nor does a ticker search does not know.
      ["ISIN,Exchange,Shares", `${apple},NASDAQ,2`, `${apple},Chi-X,--`, `${microsoft},NASDAQ,3`],
      ["ISIN,Exchange,Shares", `${apple},NASDAQ,2`, `${apple},Chi-X,3`, `${microsoft},NASDAQ,3`],
      ["Symbol,CUSIP,Shares", `AAPL,${appleCusip},2`, `APPL,${appleCusip},3`, "MSFT,594918104,3"],
      ["Symbol,ISIN,Shares", `AAPL,${apple},2`, `APPL,${apple},3`, `MSFT,${microsoft},3`],
    ];
    const orders = (rows: string[]) => [[0, 1, 2], [1, 0, 2], [2, 1, 0], [1, 2, 0]].map((order) => order.map((i) => rows[i]));
    for (const [columns, ...rows] of files) {
      for (const order of orders(rows)) {
        const csv = [columns, ...order].join("\n");
        for (const [exchange, isin] of [["NASDAQ", apple], ["NASDAQ"], ["", apple], [""], ["US"]] as const) {
          const saved = [twoLots("AAPL", exchange, { isin })];
          const { held, result } = await heldAfter(csv, "merge", saved, "saved", search());
          expect(held, `${csv} on ${exchange}`).toEqual([...lotsOf("AAPL", exchange), "MSFT NASDAQ 3  USD"]);
          expect(result.skipped.map((row: { line: number }) => row.line), csv).toEqual([order.indexOf(rows[0]) + 2, order.indexOf(rows[1]) + 2].sort());
          await heldAfter(csv, "replace", saved, /Replace needs/, search());
        }
        // A partial total does not open a position either.
        expect((await heldAfter(csv, "merge", [twoLots("NVDA", "NASDAQ")], "saved", search())).held, csv)
          .toEqual(["MSFT NASDAQ 3  USD", ...lotsOf("NVDA", "NASDAQ")]);
      }
    }
    // A name beside the code changes nothing: the count is what cannot be read.
    for (const count of ["--", "n/a", ""]) {
      const csv = `Name,Symbol,CUSIP,Shares\nApple,AAPL,,2\nApple,,${appleCusip},${count}\nMicrosoft,MSFT,,3`;
      const { held, result } = await heldAfter(csv, "merge", [twoLots("AAPL", "NASDAQ")], "saved", search());
      expect(held, csv).toEqual([...lotsOf("AAPL", "NASDAQ"), "MSFT NASDAQ 3  USD"]);
      expect(result.skipped.map((row: { reason: string }) => row.reason)).toEqual([expect.stringContaining("line 3 could affect"), "no share count"]);
      await heldAfter(csv, "replace", [twoLots("AAPL", "NASDAQ")], /Replace needs/, search());
    }
    // A German ISIN is made of the WKN.
    const german = await heldAfter(`ISIN,WKN,Shares\n${sap},,2\n,716460,--\n${microsoft},870747,3`, "merge", [twoLots("SAP", "XETRA", { currency: "EUR" })], "saved", search());
    expect(german.held).toEqual(["MSFT NASDAQ 3  USD", ...lotsOf("SAP", "XETRA", "EUR")]);
    // Without an answer from search the code could be either holding's, and no total is written.
    const offline = await heldAfter(`Symbol,ISIN,Shares\nAAPL,,2\n,${apple},--\n0700,,8`, "merge",
      [twoLots("AAPL", "NASDAQ"), twoLots("MSFT", "NASDAQ", { isin: microsoft })], "saved", createTestDataProvider({
        search: async (query) => { if (query === apple) throw new Error("search unavailable"); return [aapl, ...counters].filter((hit) => hit.symbol === query); },
      }));
    expect(offline.held).toEqual(["0700 HKEX 8  HKD", ...lotsOf("AAPL", "NASDAQ"), ...lotsOf("MSFT", "NASDAQ")]);
  });

  test("a row that cannot be counted leaves other listings, securities and instruments importable", async () => {
    const search = createTestDataProvider({
      search: async (query) => [aapl, msft].filter((hit) => query === (hit === aapl ? apple : "US5949181045") || hit.symbol === query.split(":")[0]),
    });
    // The file says whose WKN it is, so the row is no other holding's.
    const tied = await heldAfter(`ISIN,WKN,Shares\n${apple},865985,2\n,865985,--\nUS5949181045,,3`, "merge",
      [twoLots("AAPL", "NASDAQ"), twoLots("MSFT", "NASDAQ")], "saved", search);
    expect(tied.held).toEqual([...lotsOf("AAPL", "NASDAQ"), `MSFT NASDAQ 3 36 USD ${blended}`]);
    const line = (exchange: string, count: number | string) => `IWDA,${WORLD},${exchange},${count}`;
    const amsterdam = await heldAfter(["Symbol,ISIN,Exchange,Shares", line("AMS", "--"), line("LSE", 8)].join("\n"), "merge",
      [twoLots("IWDA", "AMS", { isin: WORLD, name: world[0]!.name })], "saved", listingProvider(WORLD, world));
    expect(amsterdam.held).toEqual([...lotsOf("IWDA", "AMS"), "IWDA:XLON LSE 8  USD"]);
    // Their own currency, type or identifier says these are something else.
    for (const row of [`AAPL,${apple},,5,Option,`, `AAPL,${apple},,5,Cash,`, "AAPL,,,5,Bond,", ",,,5,,A0RPWH", "NVDA,,,--,,", `,US67066G1040,,--,,`, "2025,,,,,", `AAPL,${apple},,0,,`]) {
      const csv = ["Symbol,ISIN,Exchange,Shares,Security Type,WKN", `AAPL,${apple},NASDAQ,8,,`, row].join("\n");
      expect((await heldAfter(csv, "merge", [twoLots("AAPL", "NASDAQ")], "saved")).held, row).toEqual([`AAPL NASDAQ 8 36 USD ${blended}`]);
    }
  });

  test("a CUSIP saved for another security refuses its row before any total is written", async () => {
    const codes = { AAPL: "037833100", MSFT: "594918104" };
    const isins = { AAPL: apple, MSFT: "US5949181045" };
    const row = (symbol: string, cusip: string, shares: number) => `${symbol},${cusip},NASDAQ,${shares},50,USD`;
    const file = (...rows: string[]) => ["Symbol,CUSIP,Exchange,Shares,Avg Cost,Cost Currency", ...rows, "0700,,HKEX,8,35,HKD"].join("\n");
    const kept = [...lotsOf("AAPL", "NASDAQ"), ...lotsOf("MSFT", "NASDAQ")];
    const id = (symbol: "AAPL" | "MSFT", kind: string) => kind === "cusip" ? { cusip: codes[symbol] } : kind === "isin" ? { isin: isins[symbol] } : {};
    // The app saves ISINs, and a US one is made of the CUSIP. Either security's own code is enough to tell.
    for (const [a, m] of [["cusip", "cusip"], ["isin", "isin"], ["cusip", ""], ["", "isin"]] as const) {
      const saved = () => [twoLots("AAPL", "NASDAQ", id("AAPL", a)), twoLots("MSFT", "NASDAQ", id("MSFT", m))];
      for (const rows of [
        [row("MSFT", codes.AAPL, 8)], [row("MSFT", "37833100", 8)], [row("MSFT", codes.MSFT, 5), row("MSFT", codes.AAPL, 3)],
        [row("MSFT", "", 5), row("MSFT", "037833 10 0", 3)],
        // A row of either security has a total the refused one could belong to.
        [row("MSFT", codes.AAPL, 8), row("AAPL", codes.AAPL, 4)], [row("MSFT", codes.AAPL, 8), row("AAPL", "", 4)],
      ]) {
        await heldAfter(file(...rows), "replace", saved(), /Replace needs/);
        const merged = await heldAfter(file(...rows), "merge", saved(), "saved");
        expect(merged.held, rows.join()).toEqual(["0700 HKEX 8 35 HKD", ...kept].sort());
        expect(merged.result.skipped[0].reason).toMatch(/CUSIP 037833100/);
      }
      // The right CUSIP, none, or an empty placeholder imports as before.
      for (const cusip of [codes.MSFT, "", "--", "000000000"]) {
        const replaced = await heldAfter(file(row("MSFT", cusip, 8)), "replace", saved(), "saved");
        expect(replaced.held).toEqual(["0700 HKEX 8 35 HKD", `MSFT NASDAQ 8 50 USD ${blended}`]);
      }
    }
    // One company's line abroad has the same CUSIP, so a saved German one refuses another company but not its US listing.
    const german = createTestTicker("APC", "Apple Inc.", { exchange: "XETRA", isin: apple, portfolios: ["main"], positions: [lot(2, 30, "EUR")] });
    const search = createTestDataProvider({
      search: async (query) => [{ ...aapl, name: "Apple Inc" }, { ...msft, name: "Microsoft Corp" }, ...counters].filter((hit) => hit.symbol === query.split(":")[0]),
    });
    const abroad = await heldAfter(file(row("AAPL", codes.AAPL, 4)), "merge", [german], "saved", search);
    expect(abroad.held).toEqual(["0700 HKEX 8 35 HKD", "AAPL NASDAQ 4 50 USD", "APC XETRA 2 30 EUR"]);
    await heldAfter(file(row("MSFT", codes.AAPL, 4)), "replace", [german], /Replace needs/, search);
  });

  test("a CUSIP of another share class is another security, whatever the company's name", async () => {
    const alphabet = (symbol: string, exchange: string, currency = "USD") => listing(symbol, exchange, currency, { name: "Alphabet Inc." });
    const rogers = (symbol: string) => listing(symbol, "TSX", "CAD", { name: "Rogers Communications" });
    const classes = [alphabet("GOOG", "NASDAQ"), alphabet("GOOGL", "NASDAQ"), alphabet("ABEA", "XETRA", "EUR"), alphabet("ABEC", "XETRA", "EUR")];
    const google = { GOOGL: "02079K305", GOOG: "02079K107" };
    const isins = new Map([["US02079K3059", [classes[1]!, classes[2]!]], ["US02079K1079", [classes[0]!, classes[3]!]]]);
    for (const answers of [isins, new Map<string, InstrumentSearchResult[]>()]) {
      const search = createTestDataProvider({
        search: async (query) => answers.get(query) ?? [...classes, rogers("RCI.A"), rogers("RCI.B"), msft].filter((hit) => hit.symbol === query.split(":")[0]),
      });
      const check = async (row: string, saved: TickerRecord, lots: string[]) => {
        const csv = `Symbol,CUSIP,Exchange,Shares\n${row}\nMSFT,,NASDAQ,3`;
        await heldAfter(csv, "replace", [saved], /Replace needs/, search);
        expect((await heldAfter(csv, "merge", [saved], "saved", search)).held, row).toEqual([...lots, "MSFT NASDAQ 3  USD"].sort());
      };
      const name = "Alphabet Inc.";
      for (const exchange of ["SMART", "", "US", "NASDAQ"]) {
        for (const id of [{ cusip: google.GOOGL }, { isin: "US02079K3059" }]) {
          await check(`GOOG,${google.GOOGL},NASDAQ,8`, twoLots("GOOGL", exchange, { name, ...id }), lotsOf("GOOGL", exchange));
        }
      }
      await check("RCI.B,775109101,TSX,8", twoLots("RCI.A", "TSX", { name: "Rogers Communications", cusip: "775109101", currency: "CAD" }), lotsOf("RCI.A", "TSX", "CAD"));
      // Each class has its own line abroad. Only search can tell whose this is.
      const german = twoLots("ABEA", "XETRA", { name, isin: "US02079K3059", currency: "EUR" });
      if (answers.size) await check(`GOOG,${google.GOOGL},NASDAQ,8`, german, lotsOf("ABEA", "XETRA", "EUR"));
      // Search tells that a listing saved without its venue goes by its own CUSIP. Without an answer, nothing proves the two are one security.
      for (const exchange of ["", "US"]) {
        const saved = [twoLots("GOOGL", exchange, { name }), twoLots("ABEA", "XETRA", { name, isin: "US02079K3059", currency: "EUR", portfolios: ["other"] })];
        const own = await heldAfter(`Symbol,CUSIP,Shares\nGOOGL,${google.GOOGL},8\nMSFT,,3`, "merge", saved, "saved", search);
        expect(own.held, exchange).toEqual([...answers.size || exchange ? [`GOOGL ${exchange} 8 36 USD ${blended}`] : lotsOf("GOOGL", exchange), "MSFT NASDAQ 3  USD"]);
      }
      const line = await heldAfter(`Symbol,CUSIP,Exchange,Shares\nGOOGL,${google.GOOGL},NASDAQ,8\nMSFT,,NASDAQ,3`, "merge", [german], "saved", search);
      expect(line.held).toEqual([...lotsOf("ABEA", "XETRA", "EUR"), "GOOGL NASDAQ 8  USD", "MSFT NASDAQ 3  USD"]);
    }
  });

  test("routed search hits use the primary exchange and keep the original AAPL lots", async () => {
    const routed = { ...aapl, exchange: "SMART", primaryExchange: "NASDAQ" };
    const dataProvider = createTestDataProvider({ search: async (query) => query === apple ? [routed] : [] });
    for (const mode of ["merge", "replace"] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(createTestTicker("AAPL", aapl.name, {
          exchange: "NASDAQ", portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
        }));
        const before = await store.loadTicker("AAPL");
        for (const csv of [
          `Symbol,ISIN,Exchange,Shares\nAAPL,${apple},NASDAQ,5`,
          `Symbol,ISIN,Shares\nAAPL,${apple},5`,
          `ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail\nA,AAPL,${apple},NASDAQ,5,SUMMARY`,
        ]) {
          for (const dryRun of [true, false]) {
            const result = await run(store, csv, mode, dryRun, undefined, dataProvider);
            expect(result.positions).toMatchObject([{ symbol: "AAPL", exchange: "NASDAQ", heldLots: 2, unchanged: true }]);
            expect(result.skipped).toEqual([]);
            expect(await store.loadTicker("AAPL")).toEqual(before);
          }
        }
        expect(routed.exchange).toBe("SMART");
      } finally {
        persistence.close();
      }
    }
  });

  test("routed venues survive listing choices and Flex validation without changing the provider's hit", async () => {
    const routed = { ...aapl, exchange: "SMART", primaryExchange: "NASDAQ" };
    const dataProvider = createTestDataProvider({
      search: async (query) => query === apple ? [routed, listing("APC", "XETRA", "EUR")] : query === WORLD ? world : [],
    });
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const file = parsePositionsFile([
        "ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
        `A,,${apple},,5,SUMMARY`,
        `B,AAPL,${apple},NASDAQ,0,SUMMARY`,
        `C,IWDA,${WORLD},AMS,1,SUMMARY`,
      ].join("\n"), NOW);
      const lookup = await lookUpFilePositions(file.positions, { store, dataProvider });
      const open = buildPositionsImportPlan({ file, portfolio, mode: "merge", holdings: [], resolutions: lookup.resolutions });
      expect(open.choices[0]!.options.map((option) => option.ticker.metadata.exchange)).toEqual(["NASDAQ", "XETRA"]);
      expect(lookup.zeroSummaryResolutions?.get(file.ibkrZeroSummaries![0]!.lookupSymbol)).toMatchObject([
        { metadata: { ticker: "AAPL", exchange: "NASDAQ" } },
      ]);
      expect(routed.exchange).toBe("SMART");
      expect(await store.loadAllTickers()).toEqual([]);
    } finally {
      persistence.close();
    }
  });

  test("a result without a listing venue cannot take a saved key as a new position", () => {
    const file = parsePositionsFile("Symbol,Shares\nAAPL,5\nMSFT,3", NOW);
    for (const exchange of ["SMART", ""]) {
      const resolutions = new Map([
        ["AAPL", { ticker: createTestTicker("AAPL", aapl.name, { exchange }) }],
        ["MSFT", { ticker: createTestTicker("MSFT", msft.name) }],
      ]);
      for (const key of ["AAPL", "AAPL:NASDAQ"]) {
        const held = createTestTicker(key, aapl.name, { portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)] });
        const plan = (mode: "merge" | "replace") => buildPositionsImportPlan({ file, portfolio, mode, holdings: [held], resolutions });
        expect(plan("merge").rows.map((row) => row.ticker.metadata.ticker)).toEqual(["MSFT"]);
        expect(plan("replace").replaceBlockers).toMatchObject([{ symbol: "AAPL", kind: "lookup" }]);
        expect(plan("replace").removed).toEqual([]);
      }
    }
  });

  test("rows skipped before lookup protect a holding named by the ISIN beside a different symbol", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(createTestTicker("AAPL", aapl.name, {
        exchange: "NASDAQ", isin: apple, portfolios: ["main"], positions: [lot(2, 30), lot(3, 40)],
      }));
      const before = await store.loadTicker("AAPL");
      for (const shares of [[0], [5, -5]]) {
        const csv = ["Symbol,ISIN,Shares", ...shares.map((n) => `MSFT,${apple},${n}`), "80700,,8"].join("\n");
        const saved = await run(store, csv, "replace", false);
        expect(saved.kept).toMatchObject([{ symbol: "AAPL" }]);
        expect(await store.loadTicker("AAPL")).toEqual(before);
        expect(await store.loadTicker("MSFT")).toBeNull();
      }
    } finally {
      persistence.close();
    }
  });

  test("Replace protects lots when ISIN-only rows net to zero before or after lookup", async () => {
    const columns = "ISIN,Exchange,Shares,Price Currency,Avg Cost,Cost Currency";
    const plus = `${WORLD},AMS,5,USD,35,USD`;
    const minus = `${WORLD},AMS,-5,,35,USD`;
    const unrelated = `${apple},NASDAQ,8,USD,35,USD`;
    const dataProvider = createTestDataProvider({ search: async (query) => query === WORLD ? world : query === apple ? [aapl] : [] });
    for (const order of [[plus, minus], [minus, plus]]) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        await store.saveTicker(createTestTicker("IWDA", world[0]!.name, {
          exchange: "AMS", currency: "USD", portfolios: ["main"],
          positions: [lot(2, 30), lot(3, 40)],
        }));
        const before = await store.loadTicker("IWDA");
        const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
        const initial = writes();
        const csv = [columns, ...order, unrelated].join("\n");
        const preview = await run(store, csv, "replace", true, undefined, dataProvider);
        expect(preview.kept).toMatchObject([{ symbol: "IWDA", exchange: "AMS" }]);
        expect(preview.removed).toEqual([]);
        expect(preview.skipped).toMatchObject([{ kind: "netZero" }, { kind: "netZero" }]);
        const identical = csv.replace(minus, plus.replace(",5,", ",-5,"));
        await expect(run(store, identical, "replace", false, undefined, dataProvider)).rejects.toThrow(/Replace needs/);
        expect(writes()).toEqual(initial);
        const saved = await run(store, csv, "replace", false, undefined, dataProvider);
        expect(saved.positions).toMatchObject([{ symbol: "AAPL", shares: 8 }]);
        expect(await store.loadTicker("IWDA")).toEqual(before);
      } finally {
        persistence.close();
      }
    }
  });

  test("a USD row without a venue cannot borrow Amsterdam or replace the London lots", async () => {
    const columns = "Symbol,ISIN,Listing Exchange,Position,Price Currency,Avg Cost,Cost Currency";
    const amsterdam = `IWDA,${WORLD},AMS,8,USD,35,USD`;
    const dataProvider = createTestDataProvider({
      search: async (query) => query === WORLD ? world : query.startsWith("MSFT") ? [msft] : [],
    });
    for (const [waiting, kind] of [
      [`,${WORLD},,5,USD,35,USD`, "choose"],
      [`IWDA,${WORLD},,5,USD,35,USD`, "choose"],
      ["IWDA,,,5,USD,35,USD", "lookup"],
    ] as const) {
      for (const rows of [[amsterdam, waiting], [waiting, amsterdam]]) {
        const csv = [columns, ...rows, "MSFT,,NASDAQ,2,USD,50,USD"].join("\n");
        const persistence = new AppPersistence(":memory:");
        try {
          const store = new TickerRepository(persistence.tickers);
          await store.saveTicker(createTestTicker("IWDA:LSE", world[0]!.name, {
            exchange: "LSE", currency: "USD", isin: WORLD, portfolios: ["main"],
            positions: [lot(2, 30), lot(3, 40)],
          }));
          const before = await store.loadTicker("IWDA:LSE");
          const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
          const initial = writes();
          const preview = await run(store, csv, "merge", true, undefined, dataProvider);
          expect(preview.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
          const waitingLine = rows.indexOf(waiting) + 2;
          expect(preview.skipped[rows.indexOf(waiting)]).toMatchObject({ kind, line: waitingLine });
          expect(preview.skipped[rows.indexOf(amsterdam)].reason).toContain(`line ${waitingLine}`);
          if (kind === "choose") {
            expect(preview.choices[0].listings).toMatchObject([{ exchange: "AMS" }, { exchange: "LSE" }]);
          }
          for (const dryRun of [true, false]) {
            await expect(run(store, csv, "replace", dryRun, undefined, dataProvider)).rejects.toThrow(/Replace needs/);
          }
          expect(writes()).toEqual(initial);
          expect(await store.loadTicker("IWDA:LSE")).toEqual(before);
          const saved = await run(store, csv, "merge", false, undefined, dataProvider);
          expect(saved.positions).toEqual(preview.positions);
          expect(saved.skipped).toEqual(preview.skipped);
          expect(await store.loadTicker("IWDA")).toBeNull();
          expect((await store.loadTicker("MSFT"))!.metadata.positions).toMatchObject([{ shares: 2 }]);
          expect(await store.loadTicker("IWDA:LSE")).toEqual(before);
        } finally {
          persistence.close();
        }
      }
    }
  });

  test("Flex validation cannot take a bare symbol's venue from an open or zero-share row", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const dataProvider = createTestDataProvider({ search: async (query) => query === WORLD ? world : [] });
      for (const shares of [8, 0]) {
        const file = parsePositionsFile([
          "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail",
          "A,AAPL,,1,USD,NASDAQ,SUMMARY",
          `B,IWDA,${WORLD},${shares},USD,AMS,SUMMARY`,
          "C,IWDA,,0,USD,,SUMMARY",
        ].join("\n"), NOW);
        const { zeroSummaryResolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
        const bare = file.ibkrZeroSummaries!.find((row) => !row.isin)!;
        expect(zeroSummaryResolutions?.get(bare.lookupSymbol)).toEqual([]);
        if (!shares) {
          const named = file.ibkrZeroSummaries!.find((row) => row.isin === WORLD)!;
          expect(zeroSummaryResolutions?.get(named.lookupSymbol)).toMatchObject([{ metadata: { exchange: "AMS" } }]);
        }
      }
      expect(await store.loadAllTickers()).toEqual([]);
    } finally {
      persistence.close();
    }
  });

  test("different listing constraints combine only after independently resolving to the same listing", async () => {
    const file = parsePositionsFile([
      "Symbol,ISIN,Exchange,Shares,Price Currency,Avg Cost,Cost Currency",
      `IWDA,${WORLD},AMS,8,USD,35,USD`,
      `,${WORLD},AMS,5,USD,35,USD`,
      `IWDA,${WORLD},AMS,2,,35,USD`,
    ].join("\n"), NOW);
    expect(file.positions.map((row) => row.shares)).toEqual([8, 5, 2]);
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const dataProvider = createTestDataProvider({ search: async () => world });
      const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
      const plan = buildPositionsImportPlan({ file, portfolio, mode: "merge", holdings: [], resolutions });
      expect(plan.rows).toMatchObject([{ ticker: { metadata: { exchange: "AMS" } }, shares: 15, lines: [2, 3, 4] }]);
    } finally {
      persistence.close();
    }
  });

  test("Flex and mixed sections keep a cost-only row waiting in either order", async () => {
    const flex = "Symbol,ISIN,Listing Exchange,Position,Avg Cost,Cost Currency";
    const generic = "Symbol,ISIN,Exchange,Shares,Avg Cost,Cost Currency";
    const known = `80700,${tencent},HKEX,8,35,USD`;
    const waiting = `,${tencent},HKEX,5,35,USD`;
    for (const [first, second] of [[known, waiting], [waiting, known]]) {
      for (const lines of [[flex, first, second], [generic, first, flex, second], [flex, first, generic, second]]) {
        const csv = [...lines, "MSFT,,NASDAQ,2,50,USD"].join("\n");
        const persistence = new AppPersistence(":memory:");
        try {
          const store = new TickerRepository(persistence.tickers);
          await store.saveTicker(heldCounter("0700"));
          const before = await store.loadTicker("0700");
          const writes = () => persistence.database.connection.query("SELECT total_changes()").get();
          const initial = writes();
          const preview = await run(store, csv, "merge", true);
          expect(preview.positions).toMatchObject([{ symbol: "MSFT", shares: 2 }]);
          expect(preview.skipped.map((row: { kind: string }) => row.kind).sort()).toEqual(["choose", "lookup"]);
          expect(preview.choices[0].listings.map((row: { symbol: string }) => row.symbol).sort()).toEqual(["0700", "80700"]);
          await expect(run(store, csv, "replace", false)).rejects.toThrow(/Replace needs/);
          expect(writes()).toEqual(initial);
          expect((await run(store, csv, "merge", false)).positions).toEqual(preview.positions);
          expect(await store.loadTicker("80700")).toBeNull();
          expect(await store.loadTicker("0700")).toEqual(before);
          const confirmed = await run(store, csv, "merge", false, [tencent, "0700:HKEX"]);
          expect(confirmed.skipped, csv).toEqual([]);
          expect((await store.loadTicker("80700"))!.metadata.positions).toMatchObject([{ shares: 8, currency: "USD" }]);
          expect((await store.loadTicker("0700"))!.metadata.positions).toMatchObject([{ shares: 5, currency: "USD" }]);
        } finally {
          persistence.close();
        }
      }
    }
  });

  test("a conflicting price currency blocks Replace while Merge writes only the consistent rows", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      await store.saveTicker(heldCounter("80700"));
      const before = await store.loadAllTickers();
      const csv = [header, rmb.replace("CNY", "HKD"), `${apple},AAPL,NASDAQ,200,USD,150,USD,3`].join("\n");
      await expect(run(store, csv, "replace", false)).rejects.toThrow(/Replace needs/);
      const preview = await run(store, csv, "merge", true);
      expect(preview.skipped).toMatchObject([{ line: 2, kind: "lookup" }]);
      expect(preview.positions).toMatchObject([{ symbol: "AAPL", shares: 3 }]);
      expect(await store.loadAllTickers()).toEqual(before);
      expect((await run(store, csv, "merge", false)).positions).toEqual(preview.positions);
      expect(await store.loadTicker("80700")).toEqual(before[0]!);
      expect(await store.loadTicker("0700")).toBeNull();
      expect((await store.loadTicker("AAPL"))!.metadata.positions).toMatchObject([{ shares: 3, avgCost: 150 }]);
    } finally {
      persistence.close();
    }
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

      // A shared account currency leaves all three lines waiting, even for the only GBP listing.
      const threeWaiting = parsePositionsFile("ISIN,Quantity,Currency\nIE00B4L5Y983,10,GBP\nIE00B4L5Y983,5,EUR\nIE00B4L5Y983,1,CHF\n", NOW);
      expect((await lookUp(threeWaiting, { [WORLD]: "EUNL:XETRA" })).conflicts)
        .toEqual([{ key: WORLD, listing: "EUNL:XETRA", keys: [`${WORLD}@GBP`, `${WORLD}@EUR`, `${WORLD}@CHF`], waiting: true }]);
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

  test("unrelated malformed saved venues survive Merge and stay kept in Replace with distinct wording while well-formed absent holdings are removed", async () => {
    const aaplLot = {
      portfolio: "main", shares: 5, avgCost: 150, currency: "USD", broker: "manual",
      dateAcquired: "2024-05-01", costFxRate: 0.91, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const nvdaLot = {
      portfolio: "main", shares: 3, avgCost: 120, currency: "USD", broker: "manual",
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
        const mainPf: Portfolio = { id: "main", name: "Main", currency: "USD", targetWeights: { AAPL: 50, NVDA: 20, OTHER: 30 } };
        const reservePf: Portfolio = { id: "reserve", name: "Reserve", currency: "USD", targetWeights: { OTHER: 25 } };
        const config = { ...createDefaultConfig(dir), portfolios: [mainPf, reservePf] };
        await saveConfig(config);

        const seededAapl = createTestTicker("AAPL", "Apple Inc.", {
          exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [aaplLot],
        });
        const seededNvda = createTestTicker("NVDA", "NVIDIA Corp.", {
          exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [nvdaLot],
        });
        const seededOther = malformedRecord("OTHER", badVenue, {
          portfolios: ["main", "reserve"],
          watchlists: ["wl1"],
          positions: [otherMainLot, otherReserveLot],
        });
        await store.saveTickers([seededAapl, seededNvda, seededOther]);
        const storedNvda = (await store.loadTicker("NVDA"))!;

        // Receipt formatting tolerates malformed venues without claiming an exchange or mutating the record.
        expect(listingFields(savedListingName(seededOther))).toEqual({
          listing: "OTHER", symbol: "OTHER", exchange: null, name: "Other Corp",
        });
        expect(seededOther.metadata.exchange).toEqual(badVenue);

        // Shared store / app preview path: Merge updates AAPL/adds MSFT; Replace keeps malformed OTHER and removes well-formed NVDA with its target.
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
        expect(replacePlan.removed.map((t) => t.metadata.ticker)).toEqual(["NVDA"]);
        expect(replacePlan.kept.map((t) => t.metadata.ticker)).toEqual(["OTHER"]);
        const partitioned = partitionKeptHoldings(replacePlan.kept);
        expect(partitioned.skipped).toEqual([]);
        expect(partitioned.malformed.map((t) => t.metadata.ticker)).toEqual(["OTHER"]);
        expect(malformedKeptLine(["OTHER"], "Keeps")).toBe(
          "Keeps OTHER: its saved exchange can't be read, so the import can't tell whether the file lists it. Remove it by hand if you no longer hold it.",
        );
        const replaceApplied = applyPositionsImportPlan(replacePlan, {
          portfolioId: "main", config, holdings: holdingsBefore, current: (k) => holdingsBefore.find((h) => h.metadata.ticker === k),
        });
        expect(replaceApplied.tickers.some((t) => t.metadata.ticker === "OTHER")).toBe(false);
        const removedNvda = replaceApplied.tickers.find((t) => t.metadata.ticker === "NVDA")!;
        expect(removedNvda.metadata.portfolios).toEqual([]);
        expect(removedNvda.metadata.positions).toEqual([]);
        expect(replaceApplied.config?.portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ AAPL: 50, OTHER: 30 });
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

        // CLI Merge write: updates AAPL and leaves OTHER and NVDA byte-for-byte untouched.
        {
          const { context, printed } = createTestCliContext({ config, store, dataProvider: fixtureProvider }, { format: "json", dryRun: false });
          await importPositionsFileCommand({ path: "-", name: "Main", mode: "merge" }, context, async () => new TextEncoder().encode(csv));
          const { result, options } = printed[0]!;
          expect(result.data.changed).toBe(true);
          expect(options!.text!(result.data)).toContain("Imported");
        }
        expect((await store.loadTicker("AAPL"))?.metadata.positions).toEqual([{ ...aaplLot, shares: 8 }]);
        expect(await store.loadTicker("OTHER")).toEqual(seededOther);
        expect(await store.loadTicker("NVDA")).toEqual(storedNvda);
        expect((await loadConfig(dir)).portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ AAPL: 50, NVDA: 20, OTHER: 30 });

        // CLI Replace preview (dryRun): lists NVDA as removed, OTHER as kept with malformed reason, zero writes.
        const beforeReplaceDry = changes();
        {
          const { context, printed } = createTestCliContext({ config: await loadConfig(dir), store, dataProvider: fixtureProvider }, { format: "json", dryRun: true });
          await importPositionsFileCommand({ path: "-", name: "Main", mode: "replace" }, context, async () => new TextEncoder().encode(csv));
          const { result, options } = printed[0]!;
          expect(result.data.removed).toEqual([{ listing: "NVDA:NASDAQ", symbol: "NVDA", exchange: "NASDAQ", name: "NVIDIA Corp." }]);
          expect(result.data.kept).toEqual([{
            listing: "OTHER", symbol: "OTHER", exchange: null, name: "Other Corp", reason: MALFORMED_EXCHANGE_KEPT_REASON,
          }]);
          const text = options!.text!(result.data);
          expect(text).toContain("Would remove NVDA:NASDAQ");
          expect(text).toContain("Would keep OTHER: its saved exchange can't be read, so the import can't tell whether the file lists it. Remove it by hand if you no longer hold it.");
          expect(text).not.toContain("the file lists it on a skipped row");
        }
        expect(changes()).toEqual(beforeReplaceDry);
        expect(await store.loadTicker("OTHER")).toEqual(seededOther);
        expect(await store.loadTicker("NVDA")).toEqual(storedNvda);

        // CLI Replace write: removes well-formed NVDA with its target, leaves malformed OTHER (lots, FX, exchange, target) completely untouched.
        {
          const { context, printed } = createTestCliContext({ config: await loadConfig(dir), store, dataProvider: fixtureProvider }, { format: "json", dryRun: false });
          await importPositionsFileCommand({ path: "-", name: "Main", mode: "replace" }, context, async () => new TextEncoder().encode(csv));
          const { result, options } = printed[0]!;
          expect(result.data.changed).toBe(true);
          expect(result.data.removed).toEqual([{ listing: "NVDA:NASDAQ", symbol: "NVDA", exchange: "NASDAQ", name: "NVIDIA Corp." }]);
          expect(result.data.kept).toEqual([{
            listing: "OTHER", symbol: "OTHER", exchange: null, name: "Other Corp", reason: MALFORMED_EXCHANGE_KEPT_REASON,
          }]);
          const text = options!.text!(result.data);
          expect(text).toContain("Removed NVDA:NASDAQ");
          expect(text).toContain("Kept OTHER: its saved exchange can't be read, so the import can't tell whether the file lists it. Remove it by hand if you no longer hold it.");
          expect(text).not.toContain("the file lists it on a skipped row");
        }
        expect((await store.loadTicker("AAPL"))?.metadata.positions).toEqual([{ ...aaplLot, shares: 8 }]);
        expect(await store.loadTicker("OTHER")).toEqual(seededOther);
        const afterReplaceNvda = (await store.loadTicker("NVDA"))!;
        expect(afterReplaceNvda.metadata.portfolios).toEqual([]);
        expect(afterReplaceNvda.metadata.positions).toEqual([]);
        const savedCfg = await loadConfig(dir);
        expect(savedCfg.portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ AAPL: 50, OTHER: 30 });
        expect(savedCfg.portfolios.find((p) => p.id === "reserve")?.targetWeights).toEqual({ OTHER: 25 });
      } finally {
        persistence.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // Qualified malformed row (OTHER:XNAS with exchange 42) alongside a normal skipped-row holding (SPAXX)
    // and a well-formed absent holding (NVDA) gets each kept group's own distinct wording in Replace.
    const qualDir = mkdtempSync(join(tmpdir(), "gloom-malformed-qual-"));
    const qualPersistence = new AppPersistence(join(qualDir, "gloom.db"));
    try {
      const store = new TickerRepository(qualPersistence.tickers);
      const mainPf: Portfolio = {
        id: "main", name: "Main", currency: "USD",
        targetWeights: { AAPL: 40, SPAXX: 10, NVDA: 20, "OTHER:XNAS": 30 },
      };
      const config = { ...createDefaultConfig(qualDir), portfolios: [mainPf] };
      await saveConfig(config);
      const spaxxLot = { portfolio: "main", shares: 100, avgCost: 1, currency: "USD", broker: "manual" };
      const seededQualOther = malformedRecord("OTHER:XNAS", 42, { portfolios: ["main"], positions: [otherMainLot] });
      await store.saveTickers([
        createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [aaplLot] }),
        createTestTicker("SPAXX", "Fidelity Money Market", { exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [spaxxLot] }),
        createTestTicker("NVDA", "NVIDIA Corp.", { exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [nvdaLot] }),
        seededQualOther,
      ]);
      const mixedCsv = "Symbol,Shares,Currency\nAAPL,8,USD\nSPAXX,0,USD\n";
      for (const dryRun of [true, false]) {
        const { context, printed } = createTestCliContext({ config, store, dataProvider: fixtureProvider }, { format: "json", dryRun });
        await importPositionsFileCommand({ path: "-", name: "Main", mode: "replace" }, context, async () => new TextEncoder().encode(mixedCsv));
        const { result, options } = printed[0]!;
        expect(result.data.removed).toEqual([{ listing: "NVDA:NASDAQ", symbol: "NVDA", exchange: "NASDAQ", name: "NVIDIA Corp." }]);
        expect(result.data.kept).toEqual([
          { listing: "OTHER:NASDAQ", symbol: "OTHER", exchange: null, name: "Other Corp", reason: MALFORMED_EXCHANGE_KEPT_REASON },
          { listing: "SPAXX:NASDAQ", symbol: "SPAXX", exchange: "NASDAQ", name: "Fidelity Money Market" },
        ]);
        const text = options!.text!(result.data);
        const verb = dryRun ? "Would keep" : "Kept";
        expect(text).toContain(`${verb} SPAXX:NASDAQ: the file lists it on a skipped row.`);
        expect(text).toContain(`${verb} OTHER:NASDAQ: its saved exchange can't be read, so the import can't tell whether the file lists it. Remove it by hand if you no longer hold it.`);
      }
      expect(await store.loadTicker("OTHER:XNAS")).toEqual(seededQualOther);
      expect((await store.loadTicker("NVDA"))?.metadata.portfolios).toEqual([]);
      expect((await loadConfig(qualDir)).portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({
        AAPL: 40, SPAXX: 10, "OTHER:XNAS": 30,
      });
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
    // does not block importing SHOP on TSX in either Merge or Replace (and Replace keeps SHOP:XNAS while removing well-formed absent holdings).
    for (const mode of ["merge", "replace"] as const) {
      const distinctDir = mkdtempSync(join(tmpdir(), "gloom-malformed-distinct-"));
      const distinctPersistence = new AppPersistence(join(distinctDir, "gloom.db"));
      try {
        const store = new TickerRepository(distinctPersistence.tickers);
        const nvdaLot = { portfolio: "main", shares: 2, avgCost: 120, currency: "USD", broker: "manual" };
        const mainPf: Portfolio = { id: "main", name: "Main", currency: "CAD", targetWeights: { "SHOP:XNAS": 50, NVDA: 50 } };
        const config = { ...createDefaultConfig(distinctDir), portfolios: [mainPf] };
        await saveConfig(config);
        const seededShopXnas = malformedRecord("SHOP:XNAS", 42, { portfolios: ["main"], positions: [badLot] });
        await store.saveTickers([
          seededShopXnas,
          createTestTicker("NVDA", "NVIDIA Corp.", { exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [nvdaLot] }),
        ]);
        const shopCsv = "Symbol,Shares,Exchange,Currency\nSHOP,9,TSX,CAD\n";
        const { context, printed } = createTestCliContext({ config, store, dataProvider: fixtureProvider }, { format: "json", dryRun: false });
        await importPositionsFileCommand({ path: "-", name: "Main", mode }, context, async () => new TextEncoder().encode(shopCsv));
        expect((await store.loadTicker("SHOP"))?.metadata).toMatchObject({ exchange: "TSX", positions: [{ shares: 9 }] });
        expect(await store.loadTicker("SHOP:XNAS")).toEqual(seededShopXnas);
        if (mode === "merge") {
          expect((await store.loadTicker("NVDA"))?.metadata.positions).toEqual([nvdaLot]);
          expect((await loadConfig(distinctDir)).portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ "SHOP:XNAS": 50, NVDA: 50 });
        } else {
          expect(printed[0]!.result.data.kept).toEqual([
            { listing: "SHOP:NASDAQ", symbol: "SHOP", exchange: null, name: null, reason: MALFORMED_EXCHANGE_KEPT_REASON },
          ]);
          expect((await store.loadTicker("NVDA"))?.metadata.portfolios).toEqual([]);
          expect((await loadConfig(distinctDir)).portfolios.find((p) => p.id === "main")?.targetWeights).toEqual({ "SHOP:XNAS": 50 });
        }
      } finally {
        distinctPersistence.close();
        rmSync(distinctDir, { recursive: true, force: true });
      }
    }
  });

  test("malformed suffixed aliases (VOD.L, 700.HK), preferreds (BAC.PR.L vs BACpL), spaced share classes (BRK B) and SMART-routed AAPL refuse on nonzero rows while distinct controls import", async () => {
    const msftLot = {
      portfolio: "main", shares: 10, avgCost: 300, currency: "USD", broker: "manual",
      dateAcquired: "2024-02-01", costFxRate: 0.90, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const badLot = {
      portfolio: "main", shares: 5, avgCost: 150, currency: "GBP", broker: "manual",
      dateAcquired: "2024-05-01", costFxRate: 1.15, costFxCurrency: "EUR", costFxSource: "manual" as const,
    };
    const nvdaLot = { portfolio: "main", shares: 2, avgCost: 120, currency: "USD", broker: "manual" };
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
        if (upper === "US0846707026" || upper === "BRK.B" || upper === "BRK.B:NYSE") {
          return [{ providerId: "fixture", symbol: "BRK.B", name: "Berkshire Hathaway", exchange: "NYSE", type: "EQUITY", currency: "USD", homeListing: true }];
        }
        if (upper === "BACPL" || upper === "BACPL:NYSE" || upper === "BAC-PL" || upper === "BAC-PL:NYSE") {
          return [{ providerId: "fixture", symbol: "BACPL", name: "Bank of America Preferred L", exchange: "NYSE", type: "EQUITY", currency: "USD", homeListing: true }];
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
        if (base === "BRK.B") return createTestQuote({ symbol: "BRK.B", name: "Berkshire Hathaway", listingExchangeName: ex || "NYSE", currency: "USD" });
        if (base === "BAC-PL" || base === "BACPL") return createTestQuote({ symbol: "BACPL", name: "Bank of America Preferred L", listingExchangeName: ex || "NYSE", currency: "USD" });
        throw new Error(`No quote for ${symbol}`);
      },
    });

    const refusalCases: readonly {
      label: string;
      badKey: string;
      csv: string;
      expectedResolvedKey: string;
      expectedResolvedExchange: string;
    }[] = [
      {
        label: "parsed mixed-case preferred BACpL (uppercased BACPL) vs malformed BAC.PR.L",
        badKey: "BAC.PR.L",
        csv: "Symbol,Shares,Exchange,Currency\nMSFT,12,NASDAQ,USD\nBACpL,8,NYSE,USD\n",
        expectedResolvedKey: "BACPL",
        expectedResolvedExchange: "NYSE",
      },
      {
        label: "spaced share class BRK B vs ISIN BRK.B on NYSE",
        badKey: "BRK B",
        csv: "Symbol,ISIN,Shares,Exchange,Currency\nMSFT,,12,NASDAQ,USD\n,US0846707026,8,NYSE,USD\n",
        expectedResolvedKey: "BRK.B",
        expectedResolvedExchange: "NYSE",
      },
      {
        label: "one-letter suffix VOD.L vs ISIN VOD on LSE",
        badKey: "VOD.L",
        csv: "Symbol,ISIN,Shares,Currency\nMSFT,,12,USD\n,GB00BH4HKS39,8,GBP\n",
        expectedResolvedKey: "VOD",
        expectedResolvedExchange: "LSE",
      },
      {
        label: "HK suffixed short code 700.HK vs ISIN 0700 on HKEX",
        badKey: "700.HK",
        csv: "Symbol,ISIN,Shares,Currency\nMSFT,,12,USD\n,KYG875721634,8,HKD\n",
        expectedResolvedKey: "0700",
        expectedResolvedExchange: "HKEX",
      },
      {
        label: "malformed AAPL:XNAS vs SMART-routed ISIN AAPL with primaryExchange NASDAQ",
        badKey: "AAPL:XNAS",
        csv: "Symbol,ISIN,Shares,Currency\nMSFT,,12,USD\n,US0378331005,8,USD\n",
        expectedResolvedKey: "AAPL",
        expectedResolvedExchange: "NASDAQ",
      },
    ];

    for (const { label, badKey, csv, expectedResolvedKey, expectedResolvedExchange } of refusalCases) {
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
        const targetPos = file.positions.find((p) => p.symbol !== "MSFT")!;
        const resolved = lookup.resolutions.get(targetPos.lookupSymbol);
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

    // Direct plan checks:
    // 1. Raw SMART-routed resolution without primaryExchange refuses against malformed AAPL:XNAS.
    // 2. Unresolved parsed BACpL (BACPL) row also refuses against malformed BAC.PR.L via lookupFailures.
    const rawSmartFile = parsePositionsFile("Symbol,ISIN,Shares,Currency\n,US0378331005,8,USD\n", NOW);
    const rawSmartAapl = createTestTicker("AAPL", "Apple Inc.", { exchange: "SMART", currency: "USD" });
    const badAaplXnas = malformedRecord("AAPL:XNAS", 42, { portfolios: ["main"], positions: [badLot] });
    const bacplFile = parsePositionsFile("Symbol,Shares,Exchange,Currency\nBACpL,8,NYSE,USD\n", NOW);
    const badBacPrL = malformedRecord("BAC.PR.L", 42, { portfolios: ["main"], positions: [badLot] });
    for (const mode of ["merge", "replace"] as const) {
      const smartPlan = buildPositionsImportPlan({
        file: rawSmartFile,
        resolutions: new Map([["US0378331005", { ticker: rawSmartAapl }]]),
        portfolio,
        holdings: [badAaplXnas],
        mode,
      });
      expect(smartPlan.error, `raw SMART ${mode}`).toMatch(/malformed listing exchange/i);
      expect(smartPlan.rows, `raw SMART ${mode}`).toEqual([]);

      const unresolvedBacplPlan = buildPositionsImportPlan({
        file: bacplFile,
        resolutions: new Map([[bacplFile.positions[0]!.lookupSymbol, { error: 'No ticker match found for "BACPL".' }]]),
        portfolio,
        holdings: [badBacPrL],
        mode,
      });
      expect(unresolvedBacplPlan.error, `unresolved BACpL ${mode}`).toMatch(/malformed listing exchange/i);
      expect(unresolvedBacplPlan.rows, `unresolved BACpL ${mode}`).toEqual([]);
    }

    // Distinct controls: different class (BRK.A vs BRK.B), different preferred series (BAC-PK vs BACpL),
    // distinct HK RMB counter (80700 / 80700.HK vs 0700), and genuinely different venue (VOD.L vs VOD on NASDAQ)
    // all import cleanly in Merge and Replace, while Replace keeps the malformed distinct control and removes well-formed NVDA.
    const distinctControls: readonly {
      label: string;
      malformedKeys: readonly string[];
      csv: string;
      importedKey: string;
      importedExchange: string;
      importedShares: number;
    }[] = [
      {
        label: "different US share class BRK.A vs BRK.B",
        malformedKeys: ["BRK.A"],
        csv: "Symbol,ISIN,Shares,Exchange,Currency\n,US0846707026,8,NYSE,USD\n",
        importedKey: "BRK.B",
        importedExchange: "NYSE",
        importedShares: 8,
      },
      {
        label: "different preferred series BAC.PR.K vs parsed BACpL",
        malformedKeys: ["BAC.PR.K"],
        csv: "Symbol,Shares,Exchange,Currency\nBACpL,8,NYSE,USD\n",
        importedKey: "BACPL",
        importedExchange: "NYSE",
        importedShares: 8,
      },
      {
        label: "HK RMB counter 80700 and 80700.HK vs 0700",
        malformedKeys: ["80700", "80700.HK"],
        csv: "Symbol,ISIN,Shares,Currency\n,KYG875721634,8,HKD\n",
        importedKey: "0700",
        importedExchange: "HKEX",
        importedShares: 8,
      },
      {
        label: "genuinely different venue VOD.L vs VOD on NASDAQ",
        malformedKeys: ["VOD.L"],
        csv: "Symbol,Shares,Exchange,Currency\nVOD,9,NASDAQ,USD\n",
        importedKey: "VOD",
        importedExchange: "NASDAQ",
        importedShares: 9,
      },
    ];

    for (const { label, malformedKeys, csv, importedKey, importedExchange, importedShares } of distinctControls) {
      for (const mode of ["merge", "replace"] as const) {
        const dir = mkdtempSync(join(tmpdir(), "gloom-malformed-ctrl-"));
        const persistence = new AppPersistence(join(dir, "gloom.db"));
        try {
          const store = new TickerRepository(persistence.tickers);
          const targetWeights: Record<string, number> = {
            NVDA: 20,
            ...Object.fromEntries(malformedKeys.map((key) => [key, 40])),
          };
          const mainPf: Portfolio = { id: "main", name: "Main", currency: "USD", targetWeights };
          const config = { ...createDefaultConfig(dir), portfolios: [mainPf] };
          await saveConfig(config);
          const seededBad = malformedKeys.map((key) => malformedRecord(key, 42, { portfolios: ["main"], positions: [badLot] }));
          await store.saveTickers([
            ...seededBad,
            createTestTicker("NVDA", "NVIDIA Corp.", { exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [nvdaLot] }),
          ]);
          const { context, printed } = createTestCliContext({ config, store, dataProvider: isinVenueProvider }, { format: "json", dryRun: false });
          await importPositionsFileCommand({ path: "-", name: "Main", mode }, context, async () => new TextEncoder().encode(csv));
          expect((await store.loadTicker(importedKey))?.metadata, `${label} ${mode}`)
            .toMatchObject({ exchange: importedExchange, positions: [{ shares: importedShares }] });
          for (const bad of seededBad) {
            expect(await store.loadTicker(bad.metadata.ticker), `${label} ${mode} ${bad.metadata.ticker}`).toEqual(bad);
          }
          if (mode === "merge") {
            expect((await store.loadTicker("NVDA"))?.metadata.positions, `${label} merge NVDA`).toEqual([nvdaLot]);
            expect((await loadConfig(dir)).portfolios.find((p) => p.id === "main")?.targetWeights, `${label} merge targets`).toEqual(targetWeights);
          } else {
            expect(printed[0]!.result.data.removed.map((entry: { symbol: string }) => entry.symbol), `${label} replace removed`).toEqual(["NVDA"]);
            expect(printed[0]!.result.data.kept.map((entry: { symbol: string; reason?: string }) => [entry.symbol, entry.reason]), `${label} replace kept`)
              .toEqual(malformedKeys.map((key) => [key, MALFORMED_EXCHANGE_KEPT_REASON]));
            expect((await store.loadTicker("NVDA"))?.metadata.portfolios, `${label} replace NVDA gone`).toEqual([]);
            const expectedTargets = Object.fromEntries(malformedKeys.map((key) => [key, 40]));
            expect((await loadConfig(dir)).portfolios.find((p) => p.id === "main")?.targetWeights, `${label} replace targets`).toEqual(expectedTargets);
          }
        } finally {
          persistence.close();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    }
  });

  test("Replace never removes malformed holdings whether named, unnamed, or differently spelled (including BACpL and BRK B), while removing well-formed absent holdings", async () => {
    const twoLots = [
      {
        portfolio: "main", shares: 2, avgCost: 30, currency: "USD", broker: "manual",
        dateAcquired: "2024-03-01", costFxRate: 0.90, costFxCurrency: "EUR", costFxSource: "manual" as const,
      },
      {
        portfolio: "main", shares: 3, avgCost: 40, currency: "USD", broker: "manual",
        dateAcquired: "2024-05-01", costFxRate: 0.92, costFxCurrency: "EUR", costFxSource: "manual" as const,
      },
    ];
    const nvdaLot = { portfolio: "main", shares: 4, avgCost: 120, currency: "USD", broker: "manual" };

    const zeroProvider = (appleResult: InstrumentSearchResult) => createTestDataProvider({
      search: async (query) => {
        const upper = query.toUpperCase();
        if (upper === "MSFT" || upper === "MSFT:NASDAQ") {
          return [{ providerId: "fixture", symbol: "MSFT", name: "Microsoft Corp.", exchange: "NASDAQ", type: "EQUITY", currency: "USD", homeListing: true }];
        }
        if (upper === "US0378331005") return [appleResult];
        if (upper === "US0846707026") {
          return [{ providerId: "fixture", symbol: "BRK.B", name: "Berkshire Hathaway", exchange: "NYSE", type: "EQUITY", currency: "USD", homeListing: true }];
        }
        if (upper === "GB00BH4HKS39") {
          return [{ providerId: "fixture", symbol: "VOD", name: "Vodafone Group", exchange: "LSE", type: "EQUITY", currency: "GBP", homeListing: true }];
        }
        if (upper === "KYG875721634") {
          return [{ providerId: "fixture", symbol: "0700", name: "Tencent Holdings", exchange: "HKEX", type: "EQUITY", currency: "HKD", homeListing: true }];
        }
        return [];
      },
      getQuote: async (symbol, exchange) => {
        const base = symbol.toUpperCase().split(":")[0]!;
        const ex = (exchange || symbol.split(":")[1] || "").toUpperCase();
        if (base === "MSFT") return createTestQuote({ symbol: "MSFT", name: "Microsoft Corp.", listingExchangeName: ex || "NASDAQ", currency: "USD" });
        if (base === "AAPL") return createTestQuote({ symbol: "AAPL", name: "Apple Inc.", listingExchangeName: ex || "NASDAQ", currency: "USD" });
        if (base === "BRK.B") return createTestQuote({ symbol: "BRK.B", name: "Berkshire Hathaway", listingExchangeName: ex || "NYSE", currency: "USD" });
        if (base === "VOD") return createTestQuote({ symbol: "VOD", name: "Vodafone Group", listingExchangeName: ex || "LSE", currency: "GBP" });
        if (base === "0700") return createTestQuote({ symbol: "0700", name: "Tencent Holdings", listingExchangeName: ex || "HKEX", currency: "HKD" });
        throw new Error(`No quote for ${symbol}`);
      },
    });

    const directApple: InstrumentSearchResult = {
      providerId: "fixture", symbol: "AAPL", name: "Apple Inc.", exchange: "NASDAQ", type: "EQUITY", currency: "USD", homeListing: true,
    };
    const smartApple: InstrumentSearchResult = {
      providerId: "fixture", symbol: "AAPL", name: "Apple Inc.", exchange: "SMART", primaryExchange: "NASDAQ", type: "EQUITY", currency: "USD", homeListing: true,
    };

    const replaceCases: readonly {
      label: string;
      malformedHoldings: readonly { key: string; venue: unknown; listing: string }[];
      csv: string;
      provider: ReturnType<typeof createTestDataProvider>;
    }[] = [
      {
        label: "parsed CSV zero BACpL,0,NYSE vs malformed BAC.PR.L (42) and unnamed OTHER (42)",
        malformedHoldings: [
          { key: "BAC.PR.L", venue: 42, listing: "BAC.PR.L" },
          { key: "OTHER", venue: 42, listing: "OTHER" },
        ],
        csv: "Symbol,Shares,Exchange,Currency\nBACpL,0,NYSE,USD\nMSFT,3,NASDAQ,USD\n",
        provider: zeroProvider(directApple),
      },
      {
        label: "Flex zero US0846707026 (BRK.B) vs malformed spaced BRK B (42) and unnamed OTHER (42)",
        malformedHoldings: [
          { key: "BRK B", venue: 42, listing: "BRK B" },
          { key: "OTHER", venue: 42, listing: "OTHER" },
        ],
        csv: [
          "ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
          "A,,US0846707026,NYSE,0,SUMMARY",
          "B,MSFT,,NASDAQ,3,SUMMARY",
        ].join("\n"),
        provider: zeroProvider(directApple),
      },
      {
        label: "Flex zero NASDAQ US0378331005 vs malformed AAPL:XNAS (42)",
        malformedHoldings: [{ key: "AAPL:XNAS", venue: 42, listing: "AAPL:NASDAQ" }],
        csv: [
          "ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
          "A,,US0378331005,NASDAQ,0,SUMMARY",
          "B,MSFT,,NASDAQ,3,SUMMARY",
        ].join("\n"),
        provider: zeroProvider(directApple),
      },
      {
        label: "Flex zero NASDAQ US0378331005 vs malformed AAPL:XNAS (NASDAQ:NYSE)",
        malformedHoldings: [{ key: "AAPL:XNAS", venue: "NASDAQ:NYSE", listing: "AAPL:NASDAQ" }],
        csv: [
          "ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
          "A,,US0378331005,NASDAQ,0,SUMMARY",
          "B,MSFT,,NASDAQ,3,SUMMARY",
        ].join("\n"),
        provider: zeroProvider(directApple),
      },
      {
        label: "Flex zero LSE GB00BH4HKS39 vs malformed VOD.L (42)",
        malformedHoldings: [{ key: "VOD.L", venue: 42, listing: "VOD.L" }],
        csv: [
          "ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
          "A,,GB00BH4HKS39,LSE,0,SUMMARY",
          "B,MSFT,,NASDAQ,3,SUMMARY",
        ].join("\n"),
        provider: zeroProvider(directApple),
      },
      {
        label: "Flex zero HKEX KYG875721634 vs malformed 700.HK and 80700.HK (42)",
        malformedHoldings: [
          { key: "700.HK", venue: 42, listing: "700.HK" },
          { key: "80700.HK", venue: 42, listing: "80700.HK" },
        ],
        csv: [
          "ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
          "A,,KYG875721634,HKEX,0,SUMMARY",
          "B,MSFT,,NASDAQ,3,SUMMARY",
        ].join("\n"),
        provider: zeroProvider(directApple),
      },
      {
        label: "Flex zero SMART-routed US0378331005 (primaryExchange NASDAQ) vs malformed AAPL:XNAS (42)",
        malformedHoldings: [{ key: "AAPL:XNAS", venue: 42, listing: "AAPL:NASDAQ" }],
        csv: [
          "ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
          "A,,US0378331005,SMART,0,SUMMARY",
          "B,MSFT,,NASDAQ,3,SUMMARY",
        ].join("\n"),
        provider: zeroProvider(smartApple),
      },
    ];

    for (const { label, malformedHoldings, csv, provider } of replaceCases) {
      const dir = mkdtempSync(join(tmpdir(), "gloom-malformed-keep-replace-"));
      const persistence = new AppPersistence(join(dir, "gloom.db"));
      try {
        const store = new TickerRepository(persistence.tickers);
        const targetWeights: Record<string, number> = {
          NVDA: 20,
          ...Object.fromEntries(malformedHoldings.map((item) => [item.key, 35])),
        };
        const mainPf: Portfolio = { id: "main", name: "Main", currency: "USD", targetWeights };
        const config = { ...createDefaultConfig(dir), portfolios: [mainPf] };
        await saveConfig(config);

        const seededMalformed = malformedHoldings.map((item) => malformedRecord(item.key, item.venue, { portfolios: ["main"], positions: twoLots }));
        const seededNvda = createTestTicker("NVDA", "NVIDIA Corp.", { exchange: "NASDAQ", currency: "USD", portfolios: ["main"], positions: [nvdaLot] });
        await store.saveTickers([...seededMalformed, seededNvda]);
        const allBefore = await store.loadAllTickers();
        const holdingsBefore = allBefore.filter((t) => t.metadata.portfolios.includes("main"));
        const changes = () => persistence.database.connection.query("SELECT total_changes()").get();

        // Shared store / app preview path: Replace keeps every malformed holding and removes well-formed NVDA with its target.
        const parsedFile = parsePositionsFile(csv, NOW);
        const sharedLookup = await lookUpFilePositions(parsedFile.positions, {
          store,
          dataProvider: provider,
          zeroSummaries: parsedFile.ibkrZeroSummaries,
          skippedGroups: parsedFile.ibkrSkippedGroups,
        });
        const sharedPlan = buildPositionsImportPlan({
          file: parsedFile,
          resolutions: sharedLookup.resolutions,
          zeroSummaryResolutions: sharedLookup.zeroSummaryResolutions,
          portfolio: mainPf,
          holdings: holdingsBefore,
          mode: "replace",
        });
        expect(sharedPlan.error, `${label} shared error`).toBeUndefined();
        expect(sharedPlan.kept.map((t) => t.metadata.ticker), `${label} shared kept`).toEqual(malformedHoldings.map((item) => item.key));
        expect(sharedPlan.removed.map((t) => t.metadata.ticker), `${label} shared removed`).toEqual(["NVDA"]);
        const sharedApplied = applyPositionsImportPlan(sharedPlan, {
          portfolioId: "main",
          config,
          holdings: holdingsBefore,
          current: (key) => holdingsBefore.find((h) => h.metadata.ticker === key),
        });
        for (const item of malformedHoldings) {
          expect(sharedApplied.tickers.some((t) => t.metadata.ticker === item.key), `${label} shared untouched ${item.key}`).toBe(false);
        }
        expect(sharedApplied.config?.portfolios.find((p) => p.id === "main")?.targetWeights, `${label} shared targets`)
          .toEqual(Object.fromEntries(malformedHoldings.map((item) => [item.key, 35])));

        // CLI dry-run Replace: lists malformed holdings as kept with distinct wording, NVDA as removed, zero writes.
        const expectedListings = malformedHoldings.map((item) => item.listing);
        const beforeDry = changes();
        {
          const { context, printed } = createTestCliContext({ config, store, dataProvider: provider }, { format: "json", dryRun: true });
          await importPositionsFileCommand({ path: "-", name: "Main", mode: "replace" }, context, async () => new TextEncoder().encode(csv));
          const { result, options } = printed[0]!;
          expect(result.data.kept.map((entry: { listing: string; reason?: string }) => [entry.listing, entry.reason]), `${label} dry kept`)
            .toEqual(expectedListings.map((listing) => [listing, MALFORMED_EXCHANGE_KEPT_REASON]));
          expect(result.data.removed.map((entry: { listing: string }) => entry.listing), `${label} dry removed`).toEqual(["NVDA:NASDAQ"]);
          const text = options!.text!(result.data);
          expect(text, `${label} dry text`).toContain(malformedKeptLine(expectedListings, "Would keep"));
          expect(text, `${label} dry no skipped wording`).not.toContain("the file lists it on a skipped row");
          expect(text, `${label} dry no skipped plural wording`).not.toContain("the file lists them on a skipped row");
        }
        expect(changes(), `${label} dry zero writes`).toEqual(beforeDry);
        expect(await store.loadAllTickers(), `${label} dry unchanged`).toEqual(allBefore);
        expect((await loadConfig(dir)).portfolios.find((p) => p.id === "main")?.targetWeights, `${label} dry targets`).toEqual(targetWeights);

        // CLI real Replace: imports MSFT, keeps every malformed holding untouched, removes well-formed NVDA with its target.
        {
          const { context, printed } = createTestCliContext({ config, store, dataProvider: provider }, { format: "json", dryRun: false });
          await importPositionsFileCommand({ path: "-", name: "Main", mode: "replace" }, context, async () => new TextEncoder().encode(csv));
          const { result, options } = printed[0]!;
          expect(result.data.changed, `${label} real changed`).toBe(true);
          expect(result.data.kept.map((entry: { listing: string; reason?: string }) => [entry.listing, entry.reason]), `${label} real kept`)
            .toEqual(expectedListings.map((listing) => [listing, MALFORMED_EXCHANGE_KEPT_REASON]));
          expect(result.data.removed.map((entry: { listing: string }) => entry.listing), `${label} real removed`).toEqual(["NVDA:NASDAQ"]);
          const text = options!.text!(result.data);
          expect(text, `${label} real text`).toContain(malformedKeptLine(expectedListings, "Kept"));
          expect(text, `${label} real no skipped wording`).not.toContain("the file lists it on a skipped row");
          expect(text, `${label} real no skipped plural wording`).not.toContain("the file lists them on a skipped row");
        }
        expect((await store.loadTicker("MSFT"))?.metadata.positions, `${label} MSFT imported`).toMatchObject([{ portfolio: "main", shares: 3 }]);
        for (const seeded of seededMalformed) {
          expect(await store.loadTicker(seeded.metadata.ticker), `${label} kept ${seeded.metadata.ticker} intact`).toEqual(seeded);
        }
        const afterNvda = (await store.loadTicker("NVDA"))!;
        expect(afterNvda.metadata.portfolios, `${label} NVDA removed`).toEqual([]);
        expect(afterNvda.metadata.positions, `${label} NVDA lots removed`).toEqual([]);
        expect((await loadConfig(dir)).portfolios.find((p) => p.id === "main")?.targetWeights, `${label} targets after`)
          .toEqual(Object.fromEntries(malformedHoldings.map((item) => [item.key, 35])));
      } finally {
        persistence.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test("nonzero malformed holding matcher covers share classes, preferreds, warrants, units, HK padding, exchange suffixes, case and stray spaces in both directions", () => {
    const twoLots = [
      {
        portfolio: "main", shares: 2, avgCost: 300, currency: "USD", broker: "manual",
        dateAcquired: "2024-03-01", costFxRate: 0.90, costFxCurrency: "EUR", costFxSource: "manual" as const,
      },
      {
        portfolio: "main", shares: 3, avgCost: 400, currency: "USD", broker: "manual",
        dateAcquired: "2024-05-01", costFxRate: 0.92, costFxCurrency: "EUR", costFxSource: "manual" as const,
      },
    ];
    const controlLot = { portfolio: "main", shares: 1, avgCost: 50, currency: "USD", broker: "manual" };

    const BRK_ISIN = "US0846707026";
    const AAPL_ISIN = "US0378331005";
    const VOD_ISIN = "GB00BH4HKS39";
    const HK700_ISIN = "KYG875721634";
    const BAC_PR_ISIN = "US0605051046";
    const PSA_PR_ISIN = "US74460D1090";
    const NWAX_ISIN = "US6700024010";
    const ABC_ISIN = "US03073E1055";
    const RCI_ISIN = "CA7751092007";
    const BT_ISIN = "GB0030913577";
    const BP_ISIN = "GB0007980591";
    const D05_ISIN = "SG1L01001701";

    const spellingTable: readonly {
      label: string;
      left: string;
      right: string;
      exchange: string;
      currency: string;
      isin: string;
      distinctKey: string;
    }[] = [
      { label: "spaced US share class (BRK B <-> BRK.B)", left: "BRK B", right: "BRK.B", exchange: "NYSE", currency: "USD", isin: BRK_ISIN, distinctKey: "BRK A" },
      { label: "slashed vs hyphenated US share class (BRK/B <-> BRK-B)", left: "BRK/B", right: "BRK-B", exchange: "NYSE", currency: "USD", isin: BRK_ISIN, distinctKey: "BRK.A" },
      { label: "compact US share class (BRKB <-> BRK.B)", left: "BRKB", right: "BRK.B", exchange: "NYSE", currency: "USD", isin: BRK_ISIN, distinctKey: "BRKA" },
      { label: "lowercase & stray spaces US share class", left: "  brk   b  ", right: "BRK.B", exchange: "NYSE", currency: "USD", isin: BRK_ISIN, distinctKey: "  brk  a  " },
      { label: "stray spaces around venue qualifier", left: " aapl : xnas ", right: "AAPL", exchange: "NASDAQ", currency: "USD", isin: AAPL_ISIN, distinctKey: "AAPL:XNYS" },
      { label: "preferred IBKR space vs Yahoo dash (BAC PR L <-> BAC-PL)", left: "BAC PR L", right: "BAC-PL", exchange: "NYSE", currency: "USD", isin: BAC_PR_ISIN, distinctKey: "BAC-PK" },
      { label: "preferred dotted vs uppercased BACPL (BAC.PR.L <-> BACPL)", left: "BAC.PR.L", right: "BACPL", exchange: "NYSE", currency: "USD", isin: BAC_PR_ISIN, distinctKey: "BAC" },
      { label: "preferred Series U vs unit control (PSA.PR.U <-> PSA-PU)", left: "PSA.PR.U", right: "PSA-PU", exchange: "NYSE", currency: "USD", isin: PSA_PR_ISIN, distinctKey: "PSA.U" },
      { label: "warrant WS space vs WT dash (NWAX WS <-> NWAX-WT)", left: "NWAX WS", right: "NWAX-WT", exchange: "NYSE", currency: "USD", isin: NWAX_ISIN, distinctKey: "NWAX" },
      { label: "warrant series dotted vs compact (NWAX.WS.A <-> NWAX-WTA)", left: "NWAX.WS.A", right: "NWAX-WTA", exchange: "NYSE", currency: "USD", isin: NWAX_ISIN, distinctKey: "NWAX.WS.B" },
      { label: "unit spaced vs dotted (ABC U <-> ABC.U)", left: "ABC U", right: "ABC.U", exchange: "NYSE", currency: "USD", isin: ABC_ISIN, distinctKey: "ABC" },
      { label: "TSX trust unit with suffix (U.UN.TO <-> U-UN)", left: "U.UN.TO", right: "U-UN", exchange: "TSX", currency: "CAD", isin: RCI_ISIN, distinctKey: "U.U.TO" },
      { label: "LSE share class with suffix (BT-A.L <-> BT A)", left: "BT-A.L", right: "BT A", exchange: "LSE", currency: "GBP", isin: BT_ISIN, distinctKey: "BT-B.L" },
      { label: "TSX share class with suffix (RCI-B.TO <-> RCI B)", left: "RCI-B.TO", right: "RCI B", exchange: "TSX", currency: "CAD", isin: RCI_ISIN, distinctKey: "RCI-A.TO" },
      { label: "HK over-padded suffixed (00700.HK <-> 0700)", left: "00700.HK", right: "0700", exchange: "HKEX", currency: "HKD", isin: HK700_ISIN, distinctKey: "80700.HK" },
      { label: "HK broker prefix (HK.700 <-> 0700)", left: "HK.700", right: "0700", exchange: "HKEX", currency: "HKD", isin: HK700_ISIN, distinctKey: "HK.80700" },
      { label: "HK spaced broker suffix (700 HK <-> 0700)", left: "700 HK", right: "0700", exchange: "HKEX", currency: "HKD", isin: HK700_ISIN, distinctKey: "80700" },
      { label: "lowercase exchange suffix (vod.l <-> VOD)", left: "vod.l", right: "VOD", exchange: "LSE", currency: "GBP", isin: VOD_ISIN, distinctKey: "VOD:XNAS" },
      { label: "London trailing dot (BP. <-> BP)", left: "BP.", right: "BP", exchange: "LSE", currency: "GBP", isin: BP_ISIN, distinctKey: "BP:XNYS" },
      { label: "SG spaced broker suffix (D05 SG <-> D05)", left: "D05 SG", right: "D05", exchange: "SGX", currency: "SGD", isin: D05_ISIN, distinctKey: "D05:XNAS" },
    ];

    const msftTicker = createTestTicker("MSFT", "Microsoft Corp.", { exchange: "NASDAQ", currency: "USD" });

    for (const entry of spellingTable) {
      for (const [dirLabel, savedKey, resolvedKey] of [
        ["left->right", entry.left, entry.right],
        ["right->left", entry.right, entry.left],
      ] as const) {
        const tag = `${entry.label} [${dirLabel}]`;
        const badHolding = malformedRecord(savedKey, 42, { currency: entry.currency, portfolios: ["main"], positions: twoLots });
        const distinctControl = malformedRecord(entry.distinctKey, 42, { currency: entry.currency, portfolios: ["main"], positions: [controlLot] });
        const resolvedTicker = createTestTicker(resolvedKey, "Resolved Security", { exchange: entry.exchange, currency: entry.currency, isin: entry.isin });
        const openFile = parsePositionsFile([
          "ClientAccountID,Symbol,ISIN,ListingExchange,Position,LevelOfDetail",
          `A,,${entry.isin},${entry.exchange},8,SUMMARY`,
          "B,MSFT,,NASDAQ,3,SUMMARY",
        ].join("\n"), NOW);
        const openResolutions = new Map<string, ImportSymbolResolution>([
          [openFile.positions.find((p) => p.isin === entry.isin)!.lookupSymbol, { ticker: resolvedTicker }],
          [openFile.positions.find((p) => p.symbol === "MSFT")!.lookupSymbol, { ticker: msftTicker }],
        ]);

        // Matching malformed holding refuses atomically in Merge and Replace.
        for (const mode of ["merge", "replace"] as const) {
          const openPlan = buildPositionsImportPlan({
            file: openFile, resolutions: openResolutions, portfolio, holdings: [badHolding, distinctControl], mode,
          });
          expect(openPlan.error, `${tag} open ${mode}`).toMatch(/malformed listing exchange/i);
          expect(openPlan.rows, `${tag} open ${mode} rows`).toEqual([]);
          expect(openPlan.removed, `${tag} open ${mode} removed`).toEqual([]);
        }

        // Distinct malformed control alone does not block importing the target listing (and stays kept in Replace).
        for (const mode of ["merge", "replace"] as const) {
          const ctrlPlan = buildPositionsImportPlan({
            file: openFile, resolutions: openResolutions, portfolio, holdings: [distinctControl], mode,
          });
          expect(ctrlPlan.error, `${tag} distinct control ${mode}`).toBeUndefined();
          expect(ctrlPlan.rows.length, `${tag} distinct control ${mode} rows`).toBe(2);
          expect(ctrlPlan.kept.map((t) => t.metadata.ticker), `${tag} distinct control ${mode} kept`)
            .toEqual(mode === "replace" ? [entry.distinctKey] : []);
          expect(ctrlPlan.removed, `${tag} distinct control ${mode} removed`).toEqual([]);
        }
      }
    }
  });

  test("users can remove malformed holdings by hand via CLI portfolio remove and app collection helpers without crashing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gloom-malformed-manual-remove-"));
    const persistence = new AppPersistence(join(dir, "gloom.db"));
    try {
      const store = new TickerRepository(persistence.tickers);
      const lotInMain = { portfolio: "main", shares: 2, avgCost: 50, currency: "USD", broker: "manual" };
      const lotInReserve = { portfolio: "reserve", shares: 5, avgCost: 40, currency: "USD", broker: "manual" };
      const mainPf: Portfolio = {
        id: "main", name: "Main", currency: "USD",
        targetWeights: { OTHER: 20, "OTHER:XNAS": 20, "BRK B": 20, "BAC.PR.L": 20, "AAPL:XNAS": 20 },
      };
      const reservePf: Portfolio = { id: "reserve", name: "Reserve", currency: "USD", targetWeights: { OTHER: 50 } };
      const config = { ...createDefaultConfig(dir), portfolios: [mainPf, reservePf] };
      await saveConfig(config);

      const seeded = [
        malformedRecord("OTHER", 42, { portfolios: ["main", "reserve"], watchlists: ["wl1"], positions: [lotInMain, lotInReserve] }),
        malformedRecord("OTHER:XNAS", 42, { portfolios: ["main"], positions: [lotInMain] }),
        malformedRecord("BRK B", 42, { portfolios: ["main"], positions: [lotInMain] }),
        malformedRecord("BAC.PR.L", "NASDAQ:NYSE", { portfolios: ["main"], positions: [lotInMain] }),
        malformedRecord("AAPL:XNAS", 42, { portfolios: ["main"], positions: [lotInMain] }),
      ];
      await store.saveTickers(seeded);

      // App helpers: command-bar collection resolver, listing identity, and PF pane removal tolerate malformed exchanges.
      const tickersMap = new Map(seeded.map((t) => [t.metadata.ticker, t] as const));
      for (const record of seeded) {
        expect(resolveCollectionTicker(record, tickersMap, "portfolio", "main")).toBe(record);
        expect(tickerListing(record)).toMatchObject({ key: null, conflict: true });
        const removed = removeTickerFromCollection(record, { kind: "portfolio", id: "main", name: "Main" });
        expect(removed.changed).toBe(true);
        expect(removed.ticker.metadata.portfolios.includes("main")).toBe(false);
        expect(removed.ticker.metadata.exchange).toEqual(record.metadata.exchange);
      }

      // CLI single removal: bare OTHER, qualified OTHER:NASDAQ (matches stored OTHER:XNAS), spaced BRK B, preferred BAC.PR.L.
      for (const [arg, storedKey] of [
        ["OTHER", "OTHER"],
        ["OTHER:NASDAQ", "OTHER:XNAS"],
        ["BRK B", "BRK B"],
        ["BAC.PR.L", "BAC.PR.L"],
      ] as const) {
        const currentConfig = await loadConfig(dir);
        const { context, printed } = createTestCliContext({ config: currentConfig, store, dataProvider: fixtureProvider }, { format: "json" });
        await portfolioCliCommand.execute(["remove", "Main", arg], context);
        expect(printed[0]!.result.data.changed, `remove ${arg}`).toBe(true);
        const after = (await store.loadTicker(storedKey))!;
        expect(after.metadata.portfolios.includes("main"), `removed ${storedKey} from main`).toBe(false);
        expect(after.metadata.positions.some((p) => p.portfolio === "main"), `removed ${storedKey} lots`).toBe(false);
      }
      // OTHER kept its reserve membership, reserve lot, watchlist and malformed exchange.
      const afterOther = (await store.loadTicker("OTHER"))!;
      expect(afterOther.metadata.exchange).toBe(42);
      expect(afterOther.metadata.portfolios).toEqual(["reserve"]);
      expect(afterOther.metadata.watchlists).toEqual(["wl1"]);
      expect(afterOther.metadata.positions).toEqual([lotInReserve]);

      // CLI bulk removal: qualified AAPL:XNAS (stored under exact key) alongside a well-formed holding.
      const cleanNvda = createTestTicker("NVDA", "NVIDIA Corp.", { exchange: "NASDAQ", portfolios: ["main"], positions: [lotInMain] });
      await store.saveTicker(cleanNvda);
      {
        const currentConfig = await loadConfig(dir);
        const { context, printed } = createTestCliContext({ config: currentConfig, store, dataProvider: fixtureProvider }, { format: "json" });
        await portfolioCliCommand.execute(["remove", "Main", "AAPL:XNAS", "NVDA"], context);
        expect(printed[0]!.result.data.map((row: { status: string }) => row.status)).toEqual(["removed", "removed"]);
      }
      const afterAaplXnas = (await store.loadTicker("AAPL:XNAS"))!;
      expect(afterAaplXnas.metadata.exchange).toBe(42);
      expect(afterAaplXnas.metadata.portfolios).toEqual([]);
      expect(afterAaplXnas.metadata.positions).toEqual([]);
      expect((await store.loadTicker("NVDA"))?.metadata.portfolios).toEqual([]);
      expect((await loadConfig(dir)).portfolios.find((p) => p.id === "main")?.targetWeights).toBeUndefined();
      expect((await loadConfig(dir)).portfolios.find((p) => p.id === "reserve")?.targetWeights).toEqual({ OTHER: 50 });
    } finally {
      persistence.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
