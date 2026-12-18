import { describe, expect, test } from "bun:test";
import { AppPersistence } from "../../data/app-persistence";
import { TickerRepository } from "../../data/ticker-repository";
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

  const applied = applyPositionsImportPlan(plan, { portfolioId: "main", config: createDefaultConfig("/tmp/x"), holdings: [vti, xom], current: () => undefined });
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

test("merge says what it does to a holding: lots made one, a new cost, or nothing", () => {
  const lots = createTestTicker("AAPL", "Apple Inc.", { exchange: "NASDAQ", portfolios: ["main"], positions: [lot(20, 100), lot(15, 200)] });
  const one = createTestTicker("MSFT", "Microsoft", { exchange: "NASDAQ", portfolios: ["main"], positions: [lot(5, 300)] });
  const same = createTestTicker("KO", "Coca-Cola", { exchange: "NYSE", portfolios: ["main"], positions: [lot(60, 50)] });
  const file = parsePositionsFile("Symbol,Quantity,Avg Cost\nAAPL,35,150\nMSFT,5,310\nKO,60,50\n", NOW);
  const resolutions = new Map<string, ImportSymbolResolution>([["AAPL", { ticker: lots }], ["MSFT", { ticker: one }], ["KO", { ticker: same }]]);
  const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [lots, one, same], mode: "merge" });
  expect(plan.rows.map((row) => [row.ticker.metadata.ticker, positionsImportStatus(row), row.notes])).toEqual([
    ["AAPL", "2 lots → 1", ["its 2 lots become one position"]],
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

  test("HK counter padding preserves the held key and its target in merge and replace", async () => {
    for (const [saved, symbol, exchange, symbolOnly] of [
      ["HK.00700:XHKG", "0700", "HKEX", true],
      ["0700", "00700", "HKEX"], ["00700", "700", "HKG"], ["700:XHKG", "0700", "SEHK"],
      ["HK.00700:XHKG", "0700", "HKEX"], ["0700.HK:XHKG", "00700", "HKEX"],
      ["HK.700:HKG", "0700", "HKEX"], ["00700.HK:SEHK", "700", "HKEX"],
      ["HK.00700", "0700", "HKEX"], ["0700:HKG", "700", "XHKG"], ["0700.HK", "00700", "XHKG"], ["0700", "00700.HK", "HKEX"],
    ] as const) {
      const persistence = new AppPersistence(":memory:");
      try {
        const store = new TickerRepository(persistence.tickers);
        const isin = "KYG875721634";
        const holding = createTestTicker(saved, "Tencent", {
          exchange: "HKEX", currency: "HKD", isin, portfolios: ["main"], positions: [lot(8, 320, "HKD")],
        });
        await store.saveTicker(holding);
        await store.saveTicker(createTestTicker("80700", "Tencent RMB", { exchange: "HKEX", currency: "CNY", isin }));
        const file = parsePositionsFile(symbolOnly ? "Symbol,Exchange,Shares\n0700,HKEX,8"
          : `ISIN,Symbol,Exchange,Shares,Trading Currency\n${isin},0700,HKEX,8,HKD`, NOW);
        const dataProvider = createTestDataProvider(symbolOnly ? {
          getQuote: async () => createTestQuote({ symbol, listingExchangeName: exchange, name: "Tencent", currency: "HKD" }),
        } : { search: async () => [listing(symbol, exchange, "HKD", { type: "STK" })] });
        const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider, holdings: [holding] });
        const target = { ...portfolio, targetWeights: { [saved]: 20 } };
        for (const mode of ["merge", "replace"] as const) {
          const plan = buildPositionsImportPlan({ file, resolutions, portfolio: target, holdings: [holding], mode });
          expect(plan.rows.map((row) => [row.ticker.metadata.ticker, row.heldShares])).toEqual([[saved, 8]]);
          expect(plan.removed).toEqual([]);
          const config = { ...createDefaultConfig(":memory:"), portfolios: [target] };
          const applied = applyPositionsImportPlan(plan, { portfolioId: "main", config, holdings: [holding], current: () => holding });
          expect(applied.config).toBeNull();
          expect((applied.tickers[0] ?? holding).metadata.positions).toEqual(holding.metadata.positions);
        }
      } finally {
        persistence.close();
      }
    }
  });

  test.each([false, true])("previewing an HK counter preserves a discarded alias's concurrent purchase (pinned %s)", async (pinned) => {
    const persistence = new AppPersistence(":memory:");
    try {
      const app = new TickerRepository(persistence.tickers);
      const cli = new TickerRepository(persistence.tickers);
      const isin = "KYG875721634";
      const held = pinned ? "00700" : "0700";
      const alias = pinned ? "0700" : "00700";
      const here = createTestTicker(held, "Tencent", {
        exchange: "HKEX", currency: "HKD", isin, portfolios: ["main"], positions: [lot(8, 320, "HKD")],
      });
      await app.saveTickers([here, createTestTicker(alias, "Tencent", {
        exchange: "HKEX", currency: "HKD", isin, portfolios: ["other"],
        positions: [{ ...lot(3, 300, "HKD"), portfolio: "other" }],
      })]);
      const cached = (await app.loadTicker(alias))!;
      const updated = (await cli.loadTicker(alias))!;
      updated.metadata.positions.push({ ...lot(2, 310, "HKD"), portfolio: "other" });
      await cli.saveTicker(updated);

      const file = parsePositionsFile(`ISIN,Shares\n${isin},8`, NOW);
      const { resolutions } = await lookUpFilePositions(file.positions, {
        store: app, holdings: [here], tickers: new Map([[held, here], [alias, cached]]),
        listings: pinned ? new Map([[isin, "0700:HKEX"]]) : undefined,
        dataProvider: createTestDataProvider({ search: async () => [listing("0700", "HKEX", "HKD", { name: "Tencent" })] }),
      });
      const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [here], mode: "merge" });
      expect(plan.rows.map((row) => row.ticker.metadata.ticker)).toEqual([held]);
      cached.metadata.tags.push("reviewed");
      await app.saveTicker(cached);
      expect((await cli.loadTicker(alias))!.metadata).toMatchObject({
        tags: ["reviewed"], positions: updated.metadata.positions,
      });
    } finally {
      persistence.close();
    }
  });

  test("HK counter ambiguity is limited to the destination portfolio, including pinned listings", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const isin = "KYG875721634";
      const holding = (key: string, id: string) => createTestTicker(key, "Tencent", {
        exchange: "HKEX", currency: "HKD", isin, portfolios: [id],
        positions: [{ ...lot(8, 320, "HKD"), portfolio: id }],
      });
      const here = holding("0700", "main");
      const other = holding("00700", "other");
      other.metadata.positions[0]!.shares = 3;
      await store.saveTickers([here, other]);
      const target = { ...portfolio, targetWeights: { "0700": 20 } };
      const config = { ...createDefaultConfig(":memory:"), portfolios: [target] };
      const file = parsePositionsFile(`ISIN,Shares\n${isin},8`, NOW);
      const dataProvider = createTestDataProvider({
        search: async () => [listing("0700", "HKEX", "HKD", { name: "Tencent", type: "STK" })],
        getQuote: async (symbol) => createTestQuote({ symbol, listingExchangeName: "HKEX", name: "Tencent", currency: "HKD" }),
      });
      for (const pin of [null, "0700:HKEX", "00700:HKEX"]) {
        const { resolutions } = await lookUpFilePositions(file.positions, {
          store, holdings: [here], dataProvider, listings: pin ? new Map([[isin, pin]]) : undefined,
        });
        for (const mode of ["merge", "replace"] as const) {
          const plan = buildPositionsImportPlan({ file, resolutions, portfolio: target, holdings: [here], mode });
          expect(plan.skipped).toEqual([]);
          expect(plan.removed).toEqual([]);
          const applied = applyPositionsImportPlan(plan, {
            portfolioId: target.id, config, holdings: [here], current: (key) => key === "0700" ? here : other,
          });
          expect(applied.config).toBeNull();
          expect(applied.tickers.map((row) => row.metadata.ticker)).toEqual(["0700"]);
          expect(applied.tickers[0]!.metadata.positions).toEqual(here.metadata.positions);

          const ambiguous = buildPositionsImportPlan({
            file, resolutions, portfolio: target, holdings: [here, holding("00700", "main")], mode,
          });
          expect(ambiguous.rows).toEqual([]);
          expect(ambiguous.skipped[0]?.reason).toContain("HKEX");
          if (mode === "replace") expect(replaceRefusal(ambiguous)).toBeTruthy();
        }
      }
      expect((await store.loadTicker("00700"))!.metadata.positions).toEqual(other.metadata.positions);
    } finally {
      persistence.close();
    }
  });

  test.each([undefined, "isin:KYG875721634"])("a conflicting HK counter leaves other choices and rows available (companyId %s)", async (companyId) => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const holding = createTestTicker("0700", "Other security", {
        exchange: "HKEX", currency: "HKD", isin: "US0378331005", portfolios: ["main"], positions: [lot(8, 320, "HKD")],
      });
      await store.saveTicker(holding);
      const isin = "KYG875721634";
      const file = parsePositionsFile(`ISIN,Shares\n${isin},8`, NOW);
      const padded = listing("00700", "HKEX", "HKD", { type: "STK", companyId });
      const lookup = (rows: InstrumentSearchResult[]) => lookUpFilePositions(file.positions, {
        store, holdings: [holding], dataProvider: createTestDataProvider({ search: async () => rows }),
      });
      const { resolutions } = await lookup([padded]);
      for (const mode of ["merge", "replace"] as const) {
        const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [holding], mode });
        expect(plan.rows).toEqual([]);
        expect(plan.skipped).toMatchObject([{ kind: "lookup", symbol: isin }]);
        if (mode === "replace") expect(replaceRefusal(plan)).toBeTruthy();
      }
      const other = listing("TCEHY", "NYSE", "USD");
      const alternatives = await lookup([padded, other]);
      const offered = alternatives.resolutions.get(isin);
      if (!offered || !("choices" in offered)) throw new Error("Expected a valid alternative");
      expect(offered.choices.map(({ ticker }) => ticker.metadata.ticker)).toEqual(["TCEHY"]);
      const picked = offered.choices[0]!.ticker;
      const selected = buildPositionsImportPlan({
        file, resolutions: alternatives.resolutions, picks: new Map([[isin, picked]]), portfolio, holdings: [holding], mode: "merge",
      });
      expect(selected.rows.map((row) => row.ticker.metadata.ticker)).toEqual(["TCEHY"]);

      const mixed = parsePositionsFile("ISIN,Shares\nKYG875721634,8\nIE00B4L5Y983,2", NOW);
      for (const candidates of [[padded], [padded, { ...padded, symbol: "0700" }]]) {
        const { resolutions } = await lookUpFilePositions(mixed.positions, {
          store, holdings: [holding], dataProvider: createTestDataProvider({
            search: async (query) => query === isin ? candidates : [listing("IWDA", "LSE", "USD")],
          }),
        });
        expect(resolutions.get(isin)).toMatchObject({ error: expect.stringMatching(/HKEX|ISIN/) });
        const plan = buildPositionsImportPlan({ file: mixed, resolutions, portfolio, holdings: [holding], mode: "merge" });
        expect(plan.skipped).toMatchObject([{ kind: "lookup", symbol: isin }]);
        expect(plan.rows.map((row) => row.ticker.metadata.ticker)).toEqual(["IWDA"]);
      }
      expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(holding.metadata.positions);
      expect(await store.loadTicker("00700")).toBeNull();
    } finally {
      persistence.close();
    }
  });

  test("the RMB counter stays distinct when its HKD sibling is already held", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const store = new TickerRepository(persistence.tickers);
      const isin = "KYG875721634";
      const holding = createTestTicker("0700", "Tencent", {
        exchange: "HKEX", currency: "HKD", isin, portfolios: ["main"], positions: [lot(8, 320, "HKD")],
      });
      await store.saveTicker(holding);
      const file = parsePositionsFile(`ISIN,Symbol,Exchange,Shares,Trading Currency\n${isin},80700,HKEX,4,CNY`, NOW);
      const dataProvider = createTestDataProvider({ search: async () => [listing("80700", "HKEX", "CNY")] });
      const { resolutions } = await lookUpFilePositions(file.positions, { store, dataProvider });
      const plan = buildPositionsImportPlan({ file, resolutions, portfolio, holdings: [holding], mode: "merge" });
      expect(plan.rows.map((row) => [row.ticker.metadata.ticker, row.heldShares])).toEqual([["80700", null]]);
    } finally {
      persistence.close();
    }
  });

  test("a listing named for a key the file never mentions is reported, any case", () => {
    const file = parsePositionsFile("Ticker;ISIN;Quantity;Exchange\nIWDA;IE00B4L5Y983;10;AMS\nEUNL;IE00B4L5Y983;5;XETRA\nSAP;DE0007164600;3;\n", NOW);
    expect(unmatchedListingKeys(file.positions, ["ie00b4l5y983", "IE00B4L5Y983@eunl/xetra", "sap", "DE0007164601", "AAPL"])).toEqual(["DE0007164601", "AAPL"]);
  });
});
