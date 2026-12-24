// An IBKR Flex file can report one holding twice: as a summary and as its lots, under the same account,
// with the model, venue, ISIN or contract number missing from either. Added up, the holding would double.
// Anything that may be the same shares refuses the whole file; what the file proves apart imports.
import { expect, test } from "bun:test";
import { AppPersistence } from "../../data/app-persistence";
import { TickerRepository } from "../../data/ticker-repository";
import { importPositionsFileCommand } from "../../plugins/builtin/portfolio/portfolio-list/cli/import-positions";
import { lookUpFilePositions } from "../../plugins/builtin/portfolio/portfolio-list/positions-import/lookup";
import { createTestCliContext } from "../../test-support/cli-context";
import { cpuMs } from "../../test-support/cpu-time";
import { createTestDataProvider, createTestQuote } from "../../test-support/data-provider";
import { createTestTicker } from "../../test-support/ticker";
import { createDefaultConfig } from "../../types/config";
import type { DataProvider } from "../../types/data-provider";
import type { Portfolio, TickerRecord } from "../../types/ticker";
import { MAX_IBKR_SCOPE_ROWS, MAX_IBKR_ZERO_SUMMARY_LOOKUPS } from "./ibkr-rows";
import { parsePositionsFile } from "./parse";
import { applyPositionsImportPlan, buildPositionsImportPlan, replaceRefusal } from "./plan";

const NOW = new Date("2025-02-01T12:00:00Z");
const MODES = ["merge", "replace"] as const;
const portfolio: Portfolio = { id: "main", name: "Main", currency: "CNY" };
const config = { ...createDefaultConfig(":memory:"), portfolios: [portfolio] };

const OVERLAP = /summary and lot overlap.*Export one level of detail/i;
const VENUES = /conflicting listing venues/i;

const HEADER = "ClientAccountID,Model,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
const CONID = "ClientAccountID,Model,Symbol,ISIN,Conid,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
const BARE = "ClientAccountID,Model,Symbol,Position,LevelOfDetail";
const NO_VENUE = "ClientAccountID,Model,Symbol,ISIN,Position,CurrencyPrimary,LevelOfDetail";

type Listing = readonly [symbol: string, exchange: string, currency: string];

/** Search answers each query with its listings, an Error being a search that fails, and its listings have quotes. */
function market(answers: Record<string, readonly Listing[] | Error>): DataProvider {
  const listings = Object.values(answers).flatMap((answer) => (answer instanceof Error ? [] : answer));
  return createTestDataProvider({
    search: async (query) => {
      const answer = answers[query.toUpperCase()] ?? [];
      if (answer instanceof Error) throw answer;
      return answer.map(([symbol, exchange, currency]) => ({ providerId: "test", symbol, name: symbol, exchange, type: "EQUITY", currency }));
    },
    getQuote: async (symbol, exchange) => {
      const [base, suffix] = symbol.toUpperCase().split(":");
      const venue = (exchange ?? suffix)?.replace("XFRA", "FWB2").replace("XNYS", "NYSE");
      const known = listings.filter((listing) => listing[0] === base && (!suffix || listing[1] === venue));
      if (!known.length) throw new Error(`No quote for ${symbol}`);
      const [name, home, currency] = known.find((listing) => listing[1] === venue) ?? known.at(-1)!;
      return createTestQuote({ symbol: name, listingExchangeName: venue ?? home, currency });
    },
  });
}

const TENCENT: Listing = ["0700", "HKEX", "HKD"];
const XETRA: Listing = ["SAP", "XETRA", "EUR"];
const FRANKFURT: Listing = ["SAP", "FWB2", "EUR"];
const hongKong = { KYG875721634: [TENCENT], "700": [TENCENT], "0700": [TENCENT] };
const home = market({ ...hongKong, AAPL: [["AAPL", "NASDAQ", "USD"]], DE0007164600: [XETRA], SAP: [XETRA] });
/** Every search lists both German venues. */
const bothVenues = market({ DE0007164600: [XETRA, FRANKFURT], SAP: [XETRA, FRANKFURT] });
/** The ISIN leads to Frankfurt and the symbol to XETRA, so one holding can resolve to two listings. */
const twoAnswers = market({ DE0007164600: [FRANKFURT], SAP: [XETRA] });
const twoCurrencies = market({ DE0007164600: [FRANKFURT], SAP: [["SAP", "XETRA", "USD"]] });
const isinUnknown = market({ SAP: [XETRA] });
const isinFails = market({ SAP: [XETRA], DE0007164600: new Error("ISIN lookup unavailable"), US9999999991: new Error("ISIN lookup unavailable") });

const lots = {
  tencent: [{ portfolio: "main", shares: 5, avgCost: 300, currency: "HKD", broker: "manual", dateAcquired: "2024-05-01", costFxRate: 0.91, costFxCurrency: "CNY", costFxSource: "manual" as const }],
  xiaomi: [
    { portfolio: "main", shares: 3, avgCost: 20, currency: "HKD", broker: "manual", dateAcquired: "2024-03-01", costFxRate: 0.92, costFxCurrency: "CNY", costFxSource: "manual" as const },
    { portfolio: "main", shares: 4, avgCost: 25, currency: "HKD", broker: "manual", dateAcquired: "2024-04-01", costFxRate: 0.9, costFxCurrency: "CNY", costFxSource: "close" as const, costFxDate: "2024-03-29" },
  ],
};

/** A portfolio holding Tencent and Xiaomi, and `more` tickers, in a store of its own. */
async function withStore(run: (store: TickerRepository, holdings: TickerRecord[], writes: () => unknown) => Promise<void>, more: TickerRecord[] = []) {
  const persistence = new AppPersistence(":memory:");
  try {
    const store = new TickerRepository(persistence.tickers);
    await store.saveTicker(createTestTicker("0700", "Tencent", { exchange: "HKEX", currency: "HKD", isin: "KYG875721634", portfolios: ["main"], positions: lots.tencent }));
    await store.saveTicker(createTestTicker("1810", "Xiaomi", { exchange: "HKEX", currency: "HKD", portfolios: ["main"], positions: lots.xiaomi }));
    for (const ticker of more) await store.saveTicker(structuredClone(ticker));
    await run(store, await store.loadAllTickers(), () => persistence.database.connection.query("SELECT total_changes()").get());
  } finally {
    persistence.close();
  }
}

interface Options {
  header?: string;
  provider?: DataProvider;
  /** Lines above the header, which make the file one of a table of its own. */
  above?: readonly string[];
  saved?: TickerRecord[];
  /** `--listing` for the command, and the same pick in the pane. */
  listings?: ReadonlyMap<string, string>;
}
type Case = readonly [rows: readonly string[], options?: Options];

const csvOf = (rows: readonly string[], { header = HEADER, above = [] }: Options) => [...above, header, ...rows].join("\n");
const eachOrder = (rows: readonly string[]) => [rows, rows.toReversed()];
const inMain = (holdings: TickerRecord[]) => holdings.filter((ticker) => ticker.metadata.portfolios.includes("main"));

async function planOf(csv: string, mode: (typeof MODES)[number], store: TickerRepository, all: TickerRecord[], { provider = home, listings }: Options, picks?: ReadonlyMap<string, TickerRecord | null>) {
  const file = parsePositionsFile(csv, NOW);
  const { resolutions } = await lookUpFilePositions(file.positions, {
    tickers: new Map(all.map((ticker) => [ticker.metadata.ticker, ticker])), store, dataProvider: provider, listings,
  });
  // A zero-share row is looked up to be checked, never to be imported.
  expect([...resolutions.keys()].sort()).toEqual([...new Set(file.positions.map((position) => position.lookupSymbol))].sort());
  return buildPositionsImportPlan({ file, portfolio, mode, holdings: inMain(all), resolutions, baseCurrency: "CNY", picks });
}

const runCommand = (csv: string, mode: (typeof MODES)[number], store: TickerRepository, { provider = home, listings }: Options, dryRun = false) =>
  importPositionsFileCommand({ path: "-", name: portfolio.name, mode, listings }, createTestCliContext({ config, store, dataProvider: provider }, { dryRun }).context,
    async () => new TextEncoder().encode(csv));

/** The pane and the command both refuse the file, in either row order and mode, and nothing is written. */
async function expectRefused([rows, options = {}]: Case, message: RegExp) {
  await withStore(async (store, all, writes) => {
    const before = writes();
    for (const mode of MODES) {
      for (const order of eachOrder(rows)) {
        const csv = csvOf(order, options);
        const refused = await planOf(csv, mode, store, all, options).catch((error: Error) => ({ error: error.message, rows: [] }));
        expect(refused.error, csv).toMatch(message);
        expect(refused.rows).toEqual([]);
        if ("mode" in refused) expect(() => applyPositionsImportPlan(refused, { portfolioId: "main", config, holdings: inMain(all), current: () => undefined })).toThrow(message);
        for (const dryRun of [true, false]) await expect(runCommand(csv, mode, store, options, dryRun), csv).rejects.toThrow(message);
      }
    }
    expect(writes()).toEqual(before);
    expect(await store.loadAllTickers()).toEqual(all);
  }, options.saved);
}

/** Shares by exchange, for the tickers the file is about. */
const sharesByVenue = (tickers: TickerRecord[]) => Object.fromEntries(tickers
  .filter((ticker) => ticker.metadata.ticker !== "1810" && ticker.metadata.positions.length > 0)
  .map((ticker) => [ticker.metadata.exchange, ticker.metadata.positions.reduce((sum, position) => sum + position.shares, 0)]));

/** The pane and the command import the same shares by exchange, in either row order and mode. */
async function expectImported([rows, options = {}]: Case, expected: Record<string, number>) {
  for (const mode of MODES) {
    for (const order of eachOrder(rows)) {
      await withStore(async (store, all) => {
        const csv = csvOf(order, options);
        const plan = await planOf(csv, mode, store, all, options);
        expect(plan.error, csv).toBeUndefined();
        expect(Object.fromEntries(plan.rows.map((row) => [row.ticker.metadata.exchange, row.shares])), csv).toEqual(expected);
        if (rows.some((row) => row.includes(",-4,"))) expect(plan.skipped.map((row) => row.kind)).toContain("netZero");

        await runCommand(csv, mode, store, options);
        const saved = await store.loadAllTickers();
        const kept = mode === "merge" && !("HKEX" in expected) ? { HKEX: 5 } : {};
        expect(sharesByVenue(saved), csv).toEqual({ ...kept, ...expected });
        expect(saved.find((ticker) => ticker.metadata.ticker === "1810")!.metadata.positions).toEqual(mode === "merge" ? lots.xiaomi : []);
        // Only what the file imports is saved: no ticker for a zero, a net zero or a listing nobody picked.
        const before = new Set(all.map((ticker) => ticker.metadata.ticker));
        expect(saved.filter((ticker) => !before.has(ticker.metadata.ticker) && !ticker.metadata.positions.length)).toEqual([]);
      }, options.saved);
    }
  }
}

test("a summary and lots that may be the same shares refuse the file, and nothing is written", async () => {
  const generic = ["Symbol,Quantity", "AAPL,1"];
  const conid = (provider: DataProvider): Options => ({ header: CONID, provider });
  const cases: readonly Case[] = [
    // Seen in the file alone: no model on the summary, lots above the total, a lot of the other direction.
    [["A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,Core,700,KYG875721634,7,HKD,HKEX,LOT"]],
    [["A,Core,700,KYG875721634,7,HKD,HKEX,SUMMARY", "A,Core,700,KYG875721634,4,HKD,HKEX,LOT", "A,Core,700,KYG875721634,4,HKD,HKEX,LOT"]],
    [["A,Core,700,KYG875721634,7,HKD,HKEX,SUMMARY", "A,Core,700,KYG875721634,-4,HKD,HKEX,LOT"]],
    // An account named only by its alias proves nothing about its models.
    [["Main,,700,KYG875721634,7,HKD,SMART,SUMMARY", "Main,,700,KYG875721634,4,HKD,HKEX,LOT"], { header: HEADER.replace("ClientAccountID", "AcctAlias") }],
    // Seen once both are looked up, also below another table.
    [["A,,0700,,7,HKD,SMART,SUMMARY", "A,Core,0700,KYG875721634,7,HKD,HKEX,LOT"], { above: generic }],
    [["A,,0700,,7,HKD,SMART,SUMMARY", "A,,0700,KYG875721634,7,HKD,HKEX,LOT"]],
    // A lot already inside its own summary still speaks against the other one.
    [["A,,0700,,7,HKD,SMART,SUMMARY", "A,Core,0700,KYG875721634,7,HKD,HKEX,SUMMARY", "A,Core,0700,KYG875721634,7,HKD,HKEX,LOT"]],
    // A summary of zero shares.
    [["A,Core,AAPL,0,SUMMARY", "A,Core,AAPL,4,LOT", "A,Core,0700,7,SUMMARY"], { header: BARE }],
    [["A,Core,0700,,0,HKD,SMART,SUMMARY", "A,Core,0700,KYG875721634,4,HKD,HKEX,LOT"]],
    [["A,Core,SAP.DE,,0,EUR,SMART,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"]],
    [["A,Core,,DE0007164600,0,EUR,XETRA,SUMMARY", "A,Core,SAP,,4,EUR,XETRA,LOT"]],
    // The ISIN has no answer, or the venue is one the app cannot quote: the file's own fields decide.
    [["A,Core,,DE0007164600,0,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"], { provider: isinUnknown }],
    [["A,Core,,DE0007164600,0,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"], { provider: isinFails }],
    [["A,Core,,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,TRADEGATE,LOT"]],
    // The two rows resolve to two listings, but name the same venue. A saved ISIN or a quote's currency is no proof.
    ...["SAP", ""].flatMap((symbol) => [0, 7].map((shares): Case =>
      [[`A,Core,${symbol},DE0007164600,${shares},EUR,TRADEGATE,SUMMARY`, "A,Core,SAP,,4,EUR,TRADEGATE,LOT"], { provider: twoAnswers }])),
    ...[0, 7].flatMap((shares): Case[] => [
      [[`A,Core,SAP,DE0007164600,${shares},EUR,TRADEGATE,SUMMARY`, "A,Core,SAP,,4,EUR,TRADEGATE,LOT"],
        { provider: twoAnswers, saved: [createTestTicker("SAP", "SAP", { exchange: "XETRA", currency: "EUR", isin: "US8030542042" })] }],
      [[`A,Core,SAP,DE0007164600,${shares},EUR,TRADEGATE,SUMMARY`, "A,Core,SAP,,4,,TRADEGATE,LOT"], { provider: twoCurrencies }],
      // What another account's lot says, its contract or its venue, is no proof about this account's.
      [[`A,Core,SAP,DE0007164600,111,${shares},EUR,TRADEGATE,SUMMARY`, "A,Core,SAP,,,4,EUR,TRADEGATE,LOT", "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT"], conid(twoAnswers)],
      [[`A,Core,SAP,DE0007164600,111,${shares},EUR,XETRA,SUMMARY`, "A,Core,SAP,,,4,EUR,,LOT", "B,Core,SAP,,222,2,EUR,FWB2,LOT"], conid(bothVenues)],
      // A lot inside its summary that names no contract, against a summary without a model.
      [["A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,DE0007164600,,4,EUR,TRADEGATE,LOT", `A,,SAP,,222,${shares},EUR,TRADEGATE,SUMMARY`], conid(twoAnswers)],
      // Lots of two accounts that cancel out.
      ...["SAP", ""].map((symbol): Case => [[`A,Core,${symbol},DE0007164600,111,${shares},EUR,TRADEGATE,SUMMARY`, "A,Core,SAP,,,4,EUR,TRADEGATE,LOT",
        "B,Core,SAP,,222,-4,EUR,TRADEGATE,LOT", "C,Core,SAP,DE0007164600,111,1,EUR,TRADEGATE,LOT"], conid(twoAnswers)]),
      [["A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,DE0007164600,,4,EUR,TRADEGATE,LOT", "B,Core,SAP,DE0007164600,222,-7,EUR,TRADEGATE,SUMMARY",
        `A,,SAP,,222,${shares},EUR,TRADEGATE,SUMMARY`, "C,Core,SAP,DE0007164600,111,1,EUR,TRADEGATE,LOT"], conid(twoAnswers)],
    ]),
    // The summary found no listing, or waits for one to be picked.
    [["A,Core,,DE0007164600,111,7,EUR,XETRA,SUMMARY", "A,Core,SAP,,111,4,EUR,XETRA,LOT"], conid(isinUnknown)],
    [["A,Core,,DE0007164600,111,7,EUR,XETRA,SUMMARY", "A,Core,SAP,,111,4,EUR,XETRA,LOT"], conid(isinFails)],
    [["A,Core,,DE0007164600,111,7,EUR,,SUMMARY", "A,Core,SAP,,111,4,EUR,XETRA,LOT"], conid(bothVenues)],
    [["A,Core,,DE0007164600,,7,EUR,,SUMMARY", "A,Core,SAP,,,4,EUR,XETRA,LOT"], conid(bothVenues)],
    [["B,Core,SAP,,,2,EUR,FWB2,LOT", "A,Core,SAP,,,4,EUR,XETRA,LOT", "A,Core,,DE0007164600,,7,EUR,,SUMMARY"], conid(bothVenues)],
  ];
  for (const each of cases) await expectRefused(each, OVERLAP);

  // Two venues that end up as one listing.
  const apple = market({ US0378331005: [["AAPL", "NASDAQ", "USD"]], AAPL: [["AAPL", "NASDAQ", "USD"]] });
  const moutai = market({ CNE0000018R8: [["600519", "SSE", "CNY"]], "600519": [["600519", "SSE", "CNY"]] });
  const venue = "ClientAccountID,Symbol,ISIN,Position,CurrencyPrimary,ListingExchange,LevelOfDetail";
  for (const each of [
    [["A,,SAP,DE0007164600,4,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,3,EUR,TRADEGATE,LOT"], { provider: bothVenues }],
    [["A,SAP,DE0007164600,7,EUR,XETRA,SUMMARY", venue, "A,SAP,DE0007164600,3,EUR,TRADEGATE,LOT"], { header: venue, above: generic }],
    [["A,Core,SAP.DE,DE0007164600,7,EUR,SUMMARY", "A,Core,SAP.AS,DE0007164600,4,EUR,LOT"], { header: NO_VENUE }],
    // "US" and "CN" are countries: the symbol says which exchange.
    [["A,Core,600519.SS,CNE0000018R8,7,CNY,CN,SUMMARY", "A,Growth,600519.SZ,CNE0000018R8,4,CNY,CN,LOT"], { provider: moutai }],
    [["A,Core,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY", "A,Growth,AAPL:NYSE,US0378331005,4,USD,US,LOT"], { provider: apple }],
    [["A,Core,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY", "A,Core,AAPL:NASDAQ,US0378331005,4,USD,US,LOT", "A,Growth,AAPL:NYSE,US0378331005,4,USD,US,LOT"], { provider: apple }],
  ] satisfies Case[]) await expectRefused(each, VENUES);
}, 30_000);

test("lots proven to be inside a summary count once, and other accounts, models, venues, currencies and contracts add up", async () => {
  const conid: Options = { header: CONID, provider: twoAnswers };
  const german: Options = { provider: twoAnswers };
  const saved = [createTestTicker("SAP", "SAP", { exchange: "XETRA", currency: "EUR", isin: "DE0007164600" })];
  const cases: readonly (readonly [...Case, Record<string, number>])[] = [
    [["A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,,700,KYG875721634,7,HKD,HKEX,LOT"], {}, { HKEX: 7 }],
    [["A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,,700,KYG875721634,4,HKD,HKEX,LOT"], {}, { HKEX: 7 }],
    [["A,Core,700,KYG875721634,7,HKD,HKEX,SUMMARY", "A,Core,700,KYG875721634,4,HKD,HKEX,LOT"], {}, { HKEX: 7 }],
    [["A,Core,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,Growth,700,KYG875721634,5,HKD,HKEX,LOT"], {}, { HKEX: 12 }],
    [["A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "B,Core,700,KYG875721634,5,HKD,HKEX,LOT"], {}, { HKEX: 12 }],
    [["A,Core,0700,,7,HKD,SMART,SUMMARY", "A,Growth,0700,KYG875721634,5,HKD,HKEX,SUMMARY", "A,Growth,0700,KYG875721634,5,HKD,HKEX,LOT"], {}, { HKEX: 12 }],
    // The symbol says the exchange.
    [["A,Core,ABC.HK,7,SUMMARY", "A,Core,ABC.SI,4,LOT"], { header: BARE, provider: market({ ABC: [["ABC", "HKEX", "HKD"], ["ABC", "SGX", "SGD"]] }) }, { HKEX: 7, SGX: 4 }],
    [["A,,SAP,DE0007164600,4,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,3,EUR,FWB2,LOT"], { provider: bothVenues }, { XETRA: 4, FWB2: 3 }],
    // A summary of zero shares is skipped, whether or not anything answers to it.
    [["A,Core,AAPL,0,SUMMARY", "A,Core,0700,7,SUMMARY"], { header: BARE }, { HKEX: 7 }],
    [["A,Core,SAP.DE,,0,EUR,SMART,SUMMARY", "A,Core,0700,KYG875721634,7,HKD,HKEX,SUMMARY"], {}, { HKEX: 7 }],
    [["A,Core,UNKNOWNZERO,,0,EUR,SMART,SUMMARY", "A,Core,0700,KYG875721634,7,HKD,HKEX,SUMMARY"], {}, { HKEX: 7 }],
    [["A,Core,SAP.DE,,0,EUR,SMART,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,FWB2,LOT"], { provider: bothVenues }, { FWB2: 4 }],
    [["A,Core,,DE0007164600,0,EUR,FWB2,SUMMARY", "A,Core,SAP,,4,EUR,XETRA,LOT"], { provider: bothVenues }, { XETRA: 4 }],
    // Its ISIN or venue is another, even where the search has no answer.
    [["A,Core,,US9999999991,0,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"], { provider: isinUnknown, saved }, { XETRA: 4 }],
    [["A,Core,,US9999999991,0,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"], { provider: isinFails, saved }, { XETRA: 4 }],
    [["A,Core,,DE0007164600,0,EUR,FWB2,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"], { provider: isinUnknown, saved }, { XETRA: 4 }],
    [["A,Core,,DE0007164600,0,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,XETRA,LOT"], { saved }, { XETRA: 4 }],
    [["A,Core,,DE0007164600,0,EUR,XETRA,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,TRADEGATE,LOT"], { saved }, { XETRA: 4 }],
    // With seven shares in place of zero the summary imports beside the lot.
    ...([[0, {}], [7, { FWB2: 7 }]] as const).flatMap(([shares, summary]): (readonly [...Case, Record<string, number>])[] => [
      [[`A,Core,SAP,DE0007164600,${shares},EUR,FWB2,SUMMARY`, "A,Core,SAP,,4,EUR,XETRA,LOT"], german, { ...summary, XETRA: 4 }],
      [[`A,Core,SAP,DE0007164600,${shares},EUR,TRADEGATE,SUMMARY`, "A,Core,SAP,,4,EUR,XETRA,LOT"], german, { ...summary, XETRA: 4 }],
      [[`A,Core,SAP,DE0007164600,${shares},EUR,TRADEGATE,SUMMARY`, "A,Core,SAP,,4,USD,TRADEGATE,LOT"], { provider: twoCurrencies }, { ...summary, XETRA: 4 }],
      [[`A,Core,SAP,DE0007164600,${shares},EUR,TRADEGATE,SUMMARY`, "A,Core,SAP,US8030542042,4,EUR,TRADEGATE,LOT"],
        { provider: twoCurrencies, listings: new Map([["US8030542042", "SAP:XETRA"]]) }, { ...summary, XETRA: 4 }],
      // Another account, model or contract.
      [[`A,Core,SAP,DE0007164600,111,${shares},EUR,TRADEGATE,SUMMARY`, "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT"], conid, { ...summary, XETRA: 2 }],
      [[`A,Core,SAP,DE0007164600,111,${shares},EUR,TRADEGATE,SUMMARY`, "A,Growth,SAP,,,4,EUR,TRADEGATE,LOT", "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT"], conid, { ...summary, XETRA: 6 }],
      [[`A,Core,SAP,DE0007164600,111,${shares},EUR,TRADEGATE,SUMMARY`, "A,Core,SAP,,222,4,EUR,TRADEGATE,LOT", "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT"], conid, { ...summary, XETRA: 6 }],
      [["A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,DE0007164600,111,4,EUR,TRADEGATE,LOT", `A,,SAP,,222,${shares},EUR,TRADEGATE,SUMMARY`], conid,
        shares ? { FWB2: 7, XETRA: 7 } : { FWB2: 7 }],
      // The same, with lots that cancel out and are skipped.
      ...["A,Growth,SAP,,,4,EUR,TRADEGATE,LOT", "A,Core,SAP,,222,4,EUR,TRADEGATE,LOT"].map((lot): readonly [...Case, Record<string, number>] =>
        [[`A,Core,SAP,DE0007164600,111,${shares},EUR,TRADEGATE,SUMMARY`, lot, "B,Core,SAP,,222,-4,EUR,TRADEGATE,LOT", "C,Core,SAP,DE0007164600,111,1,EUR,TRADEGATE,LOT"], conid, { FWB2: shares + 1 }]),
    ]),
    [["A,Core,SAP,DE0007164600,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,DE0007164600,4,EUR,TRADEGATE,LOT"], german, { FWB2: 7 }],
    [["A,Core,SAP,DE0007164600,111,7,EUR,TRADEGATE,SUMMARY", "A,Core,SAP,DE0007164600,111,4,EUR,TRADEGATE,LOT", "B,Core,SAP,,222,2,EUR,TRADEGATE,LOT"], conid, { FWB2: 7, XETRA: 2 }],
    [["C,Core,SAP,DE0007164600,111,1,EUR,TRADEGATE,LOT", "A,Core,MSFT,,,4,USD,NASDAQ,LOT", "B,Core,MSFT,,,-4,USD,NASDAQ,LOT"], conid, { FWB2: 1 }],
    [["A,Core,AAPL:NASDAQ,US0378331005,7,USD,US,SUMMARY", "A,Growth,AAPL:NYSE,US0378331005,4,USD,US,LOT"],
      { provider: market({ US0378331005: [["AAPL", "NASDAQ", "USD"], ["AAPL", "NYSE", "USD"]], AAPL: [["AAPL", "NASDAQ", "USD"], ["AAPL", "NYSE", "USD"]] }) }, { NASDAQ: 7, NYSE: 4 }],
  ];
  for (const [rows, options, expected] of cases) await expectImported([rows, options], expected);
}, 30_000);

test("a rollup keeps the holding's cost and purchase rate, and one that changes nothing keeps its lots", async () => {
  const csv = csvOf(["A,,700,KYG875721634,7,HKD,SMART,SUMMARY", "A,,700,KYG875721634,4,HKD,HKEX,LOT"], {});
  await withStore(async (store) => {
    await runCommand(csv, "merge", store, {});
    expect((await store.loadTicker("0700"))?.metadata.positions).toMatchObject([{ shares: 7, avgCost: 300, currency: "HKD", costFxRate: 0.91, costFxCurrency: "CNY" }]);
  });
  const held = [{ ...lots.tencent[0]!, shares: 3 }, { ...lots.tencent[0]!, shares: 4, costFxRate: 0.89 }];
  const tencent = createTestTicker("0700", "Tencent", { exchange: "HKEX", currency: "HKD", isin: "KYG875721634", portfolios: ["main"], positions: held });
  await withStore(async (store, all) => {
    expect((await planOf(csv, "merge", store, all, {})).rows).toMatchObject([{ shares: 7, unchanged: true, costFxAction: "keep" }]);
    await runCommand(csv, "merge", store, {});
    expect((await store.loadTicker("0700"))?.metadata.positions).toEqual(held);
  }, [tencent]);
});

test("a row without a listing is skipped beside another contract's lots, and stops a replace", async () => {
  for (const [summary, provider, kind] of [
    ["A,Core,,US9999999991,999,7,EUR,XETRA,SUMMARY", isinUnknown, "lookup"],
    ["A,Core,,US9999999991,,7,EUR,XETRA,SUMMARY", isinUnknown, "lookup"],
    ["A,Core,,DE0007164600,999,7,EUR,,SUMMARY", bothVenues, "choose"],
  ] as const) {
    for (const rows of eachOrder([summary, "A,Core,SAP,,111,4,EUR,XETRA,LOT"])) {
      const options: Options = { header: CONID, provider };
      const csv = csvOf(rows, options);
      await withStore(async (store, all, writes) => {
        const before = writes();
        const replace = await planOf(csv, "replace", store, all, options);
        expect([replace.error, replace.replaceBlockers.map((row) => row.kind)]).toEqual([undefined, [kind]]);
        expect(replaceRefusal(replace)).toMatch(/Replace needs every position/);
        await expect(runCommand(csv, "replace", store, options)).rejects.toThrow(/Replace needs every position/);
        expect(writes()).toEqual(before);

        const merge = await planOf(csv, "merge", store, all, options);
        expect([merge.error, merge.skipped.map((row) => row.kind)]).toEqual([undefined, [kind]]);
        await runCommand(csv, "merge", store, options);
        expect(sharesByVenue(await store.loadAllTickers())).toEqual({ HKEX: 5, XETRA: 4 });
      });
    }
  }
});

test("picking a listing separates two venues under keys of their own, and leaves another portfolio's lots alone", async () => {
  const options: Options = { header: CONID, provider: bothVenues, listings: new Map([["DE0007164600", "SAP:FWB2"]]) };
  const rows = ["A,Core,,DE0007164600,,7,EUR,,SUMMARY", "B,Core,SAP,,,4,EUR,XETRA,LOT"];
  const other = { portfolio: "other", shares: 10, avgCost: 120, currency: "EUR", broker: "manual", dateAcquired: "2024-03-10", costFxRate: 1.08, costFxCurrency: "USD", costFxSource: "manual" as const };
  const elsewhere = (exchange: string) => createTestTicker("SAP", "SAP", { exchange, currency: "EUR", portfolios: ["other"], watchlists: ["watch-1"], tags: ["core"], custom: { note: "keep" }, positions: [other] });

  await expectImported([rows, options], { FWB2: 7, XETRA: 4 });
  // A listing offered for an ISIN is saved with it, so the next import finds the holding again.
  await withStore(async (store) => {
    const { resolutions } = await lookUpFilePositions(parsePositionsFile(csvOf(rows, options), NOW).positions, { store, dataProvider: bothVenues });
    const choice = resolutions.get("DE0007164600");
    expect(choice && "choices" in choice ? choice.choices.map((option) => option.ticker.metadata.isin) : null).toEqual(["DE0007164600", "DE0007164600"]);
  });
  await expectImported([["A,Core,,DE0007164600,,7,EUR,,SUMMARY", "A,Core,SAP,,,4,EUR,XETRA,LOT"], options], { FWB2: 7, XETRA: 4 });
  await expectRefused([["A,Core,,DE0007164600,,7,EUR,,SUMMARY", "A,Core,SAP,,,4,EUR,XETRA,LOT"], { ...options, listings: new Map([["DE0007164600", "SAP:XETRA"]]) }], OVERLAP);

  for (const mode of MODES) {
    for (const order of eachOrder(rows)) {
      const csv = csvOf(order, options);
      // The saved SAP is XETRA's: Frankfurt gets a clean ticker beside it.
      await withStore(async (store) => {
        await runCommand(csv, mode, store, options);
        const [xetra, frankfurt] = [(await store.loadTicker("SAP"))!.metadata, (await store.loadTicker("SAP:XFRA"))!.metadata];
        expect(frankfurt).toMatchObject({ exchange: "FWB2", portfolios: ["main"], watchlists: [], tags: [], custom: {}, positions: [{ portfolio: "main", shares: 7 }] });
        expect(xetra).toMatchObject({ exchange: "XETRA", watchlists: ["watch-1"], tags: ["core"], custom: { note: "keep" } });
        expect(xetra.positions.find((position) => position.portfolio === "other")).toEqual(other);
        expect(xetra.positions.filter((position) => position.portfolio === "main")).toMatchObject([{ shares: 4 }]);
      }, [elsewhere("XETRA")]);
      // Saved without an exchange in another portfolio: it stays as it is, and both venues get keys of their own.
      await withStore(async (store) => {
        await runCommand(csv, mode, store, options);
        expect((await store.loadTicker("SAP"))?.metadata).toMatchObject(elsewhere("").metadata);
        expect((await store.loadTicker("SAP:XFRA"))?.metadata).toMatchObject({ watchlists: [], tags: [], positions: [{ shares: 7 }] });
        expect((await store.loadTicker("SAP:XETR"))?.metadata).toMatchObject({ watchlists: [], tags: [], positions: [{ shares: 4 }] });
      }, [elsewhere("")]);
      // Not picked, or skipped: either account could hold XETRA, so no total is sure.
      await withStore(async (store, all, writes) => {
        const before = writes();
        const unpicked: Options = { ...options, listings: undefined };
        for (const picks of [undefined, new Map([["DE0007164600", null]])]) {
          const plan = await planOf(csv, mode, store, all, unpicked, picks);
          expect(plan.error).toBeUndefined();
          if (mode === "merge") expect([plan.rows, plan.skipped.some((row) => row.reason.includes("could affect its total"))]).toEqual([[], true]);
          else expect(replaceRefusal(plan)).toMatch(/Replace needs every position/);
        }
        await expect(runCommand(csv, mode, store, unpicked)).rejects.toThrow(mode === "merge" ? /None of the positions/ : /Replace needs every position/);
        expect(writes()).toEqual(before);
      });
    }
  }
  // Held in this portfolio without an exchange: nobody can tell which venue those lots are.
  const mine = createTestTicker("SAP", "SAP", { exchange: "", currency: "EUR", portfolios: ["main"], positions: [{ ...other, portfolio: "main" }, { ...other, portfolio: "main", shares: 3 }] });
  await expectRefused([rows, { ...options, saved: [mine] }], /has no listing exchange.*cannot tell which SAP listing \(FWB2, XETRA\) owns it/i);
}, 30_000);

test("a file too large to check is refused before any lookup, and a large one is checked quickly", async () => {
  const lines = (count: number, line: (index: number) => string) => Array.from({ length: count }, (_, index) => line(index));
  let calls = 0;
  const counting = createTestDataProvider({ search: async () => { calls += 1; return []; }, getQuote: async () => { calls += 1; throw new Error("unexpected"); } });
  const zeros = ["A,Core,AAPL,US0378331005,4,USD,NASDAQ,LOT", ...lines(MAX_IBKR_ZERO_SUMMARY_LOOKUPS + 1, (index) => `A,Core,ZERO${index},,0,USD,NASDAQ,SUMMARY`)];
  const long = lines(MAX_IBKR_SCOPE_ROWS + 1, () => "A,Core,AAPL,US0378331005,1,USD,NASDAQ,LOT");
  await withStore(async (store, all, writes) => {
    const before = writes();
    for (const [rows, message] of [
      [zeros, /distinct zero-share summary listings/i],
      [long, /more than 25,000 position rows/i],
      [["A,Core,SAP.DE,,0,EUR,SMART,SUMMARY"], /None of the positions/i],
    ] as const) await expect(runCommand(csvOf(rows, {}), "merge", store, { provider: counting })).rejects.toThrow(message);
    expect([calls, writes()]).toEqual([0, before]);

    // A thousand accounts, or a thousand models, with two lots each, beside four thousand closed positions.
    const apple = market({ US0378331005: [["AAPL", "NASDAQ", "USD"]], AAPL: [["AAPL", "NASDAQ", "USD"]] });
    for (const scope of [(index: number, kind = "") => `A${kind}${index},Core`, (index: number, kind = "") => `A,M${kind}${index}`]) {
      const rows = [
        ...lines(1_000, (index) => [2, 1, 1].map((shares, part) => `${scope(index)},AAPL,US0378331005,${shares},USD,NASDAQ,${part ? "LOT" : "SUMMARY"}`).join("\n")),
        ...lines(4_000, (index) => `${scope(index, "Z")},AAPL,,0,USD,NASDAQ,SUMMARY`),
      ];
      const started = process.cpuUsage();
      const plan = await planOf(csvOf(rows, {}), "merge", store, all, { provider: apple });
      expect(cpuMs(started)).toBeLessThan(2_000);
      expect([plan.error, plan.rows.map((row) => row.shares)]).toEqual([undefined, [2_000]]);
      expect((await planOf(csvOf([...rows, `${scope(42)},AAPL,,0,USD,NASDAQ,SUMMARY`], {}), "merge", store, all, { provider: apple })).error).toMatch(OVERLAP);
    }

    // Many ISINs under one symbol: every pair would have to be compared.
    const isins = lines(750, (index) => validIsin(index));
    const many = market(Object.fromEntries(isins.map((isin, index) => [isin, [[`AAPL${index}`, "NASDAQ", "USD"]]] as const)));
    const started = process.cpuUsage();
    const plan = await planOf(csvOf(isins.map((isin) => `A,Core,AAPL,${isin},1,USD,SMART,SUMMARY`), {}), "merge", store, all, { provider: many });
    expect(cpuMs(started)).toBeLessThan(4_000);
    expect(plan.error).toMatch(/too many overlapping.*Export one level of detail/i);
    expect(writes()).toEqual(before);
  });
}, 30_000);

function validIsin(index: number): string {
  const body = `XX${String(index).padStart(9, "0")}`;
  const digits = [...body].map((char) => (/\d/.test(char) ? char : String(char.charCodeAt(0) - 55))).join("");
  const sum = [...digits].reverse().reduce((total, digit, place) => total + [...String(Number(digit) * (place % 2 ? 1 : 2))].reduce((part, each) => part + Number(each), 0), 0);
  return `${body}${(10 - (sum % 10)) % 10}`;
}
