import { readListingNames } from "./tickers/search/listing-names";
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import { AppPersistence } from "./data/app-persistence";
import { loadConfig, saveConfig } from "./data/config/store";
import {
  buildSearchReport,
  runCli,
  searchCandidatesForCli,
} from "./cli/index";
import { search as searchCommand, searchCandidateRows } from "./cli/commands/search";
import { readMainlandNames } from "./tickers/search/mainland-names";
import { loadListingQuoteAnswer } from "./cli/listing-arg/parse";
import { resolveCliListing } from "./cli/listing-arg/resolve";
import { createDefaultConfig } from "./types/config";
import { TickerRepository } from "./data/ticker-repository";
import type { TickerRecord } from "./types/ticker";
import { createTestDataProvider, createTestQuote } from "./test-support/data-provider";
import { createTestCliContext } from "./test-support/cli-context";
import { NotesFiles } from "./plugins/builtin/app/notes/files";
import { showCollection } from "./plugins/builtin/portfolio/portfolio-list/cli/render";
import { serializeCliResult } from "./cli/result";
import { DEFAULT_CLI_OPTIONS } from "./cli/options";
import { createTestTicker } from "./test-support/ticker";
import { captureConsole } from "./test-support/console";
import { apiClient } from "./api-client";

const tempDirs: string[] = [];
const originalHome = process.env.HOME;

afterEach(async () => {
  mock.restore();
  process.env.HOME = originalHome;
  process.exitCode = 0;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createCliFixture({
  portfolios,
  watchlists,
  tickers = [],
  baseCurrency,
}: {
  portfolios?: Array<{ id: string; name: string; currency: string; brokerId?: string; brokerInstanceId?: string; brokerAccountId?: string }>;
  watchlists: Array<{ id: string; name: string }>;
  tickers?: TickerRecord[];
  baseCurrency?: string;
}) {
  const homeDir = await createTempDir("gloomberb-cli-home-");
  const dataDir = await createTempDir("gloomberb-cli-data-");
  process.env.HOME = homeDir;

  await mkdir(join(homeDir, ".gloomberb"), { recursive: true });
  await writeFile(join(homeDir, ".gloomberb", "config.json"), JSON.stringify({ dataDir }), "utf-8");

  const config = createDefaultConfig(dataDir);
  if (baseCurrency) {
    config.baseCurrency = baseCurrency;
  }
  config.disabledPlugins = [...new Set([...(config.disabledPlugins ?? []), "gloomberb-cloud"])];
  if (portfolios) {
    config.portfolios = portfolios;
  }
  config.watchlists = watchlists;
  await saveConfig(config);

  const persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
  const store = new TickerRepository(persistence.tickers);
  for (const ticker of tickers) {
    await store.saveTicker(ticker);
  }
  persistence.close();

  return { dataDir };
}

const makeTicker = (overrides: Partial<TickerRecord["metadata"]> = {}) => createTestTicker("NVDA", "NVIDIA Corporation", overrides);

describe("CLI watchlist commands", () => {
  test("a help flag prints the command's help instead of running it", async () => {
    const { dataDir } = await createCliFixture({ watchlists: [] });

    const { result, stdout } = await captureConsole(() => runCli(["watchlist", "create", "--help"]));
    const config = await loadConfig(dataDir);

    expect(result).toBe(true);
    expect(config.watchlists).toEqual([]);
    expect(stdout).toContain("gloom watchlist create <name>");
  });

  test("a help flag after a function prints that function's options, not fn's", async () => {
    await createCliFixture({ watchlists: [] });
    spyOn(apiClient, "geo").mockResolvedValue({ series: [] });

    const own = await captureConsole(() => runCli(["fn", "SEAS", "--tab", "overlay", "--help"]));
    expect(own.stdout).toContain("--lookback-years <integer>");
    expect(own.stdout).toContain("gloom fn SEAS <ticker>");
    expect(own.stdout).not.toContain("Run a market function");
    // A pane id runs the function, so it is helped like one.
    expect((await captureConsole(() => runCli(["fn", "seasonality", "--help"]))).stdout).toContain("--lookback-years <integer>");
    // Without a function, or with a word that names none, the command's own help stands.
    for (const args of [["fn", "--help"], ["fn", "NOTAFUNCTION", "--help"]]) {
      expect((await captureConsole(() => runCli(args))).stdout).toContain("Run a market function and print its report");
    }
  });

  test("creates a watchlist and persists the generated id", async () => {
    const { dataDir } = await createCliFixture({ watchlists: [] });

    const { stdout } = await captureConsole(() => runCli(["watchlist", "create", "Growth Radar"]));
    const config = await loadConfig(dataDir);

    expect(config.watchlists).toEqual([{ id: "growth-radar", name: "Growth Radar" }]);
    expect(stdout).toContain('Created watchlist "Growth Radar".');
    expect(stdout).toContain("growth-radar");
  });

  test("adds a local ticker to a watchlist and cleans memberships on delete", async () => {
    const { dataDir } = await createCliFixture({
      watchlists: [{ id: "growth", name: "Growth" }],
      tickers: [makeTicker()],
    });

    const addResult = await captureConsole(() => runCli(["watchlist", "add", "Growth", "NVDA"]));
    expect(addResult.stdout).toContain('Added NVDA:NASDAQ (NVIDIA Corporation) to "Growth".');

    let persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
    let store = new TickerRepository(persistence.tickers);
    let savedTicker = await store.loadTicker("NVDA");
    persistence.close();

    expect(savedTicker?.metadata.watchlists).toEqual(["growth"]);

    const deleteResult = await captureConsole(() => runCli(["watchlist", "delete", "Growth"]));
    expect(deleteResult.stdout).toContain('Deleted watchlist "Growth".');
    expect(deleteResult.stdout).toContain("Cleaned Tickers");

    const config = await loadConfig(dataDir);
    expect(config.watchlists).toEqual([]);

    persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
    store = new TickerRepository(persistence.tickers);
    savedTicker = await store.loadTicker("NVDA");
    persistence.close();

    expect(savedTicker?.metadata.watchlists).toEqual([]);
  });
});

describe("CLI saved listing keys", () => {
  const keys = ["600519:SSE", "600519:XSHG"] as const;
  const run = (...args: string[]) => captureConsole(() => runCli(args));
  async function fixture(saved: readonly string[] = keys, exchange = "SSE") {
    const { dataDir } = await createCliFixture({
      baseCurrency: "CNY",
      portfolios: [{ id: "main", name: "Main", currency: "CNY" }],
      watchlists: [{ id: "list", name: "List" }],
      tickers: saved.map((key, index) => createTestTicker(key, "Kweichow Moutai Co., Ltd.", {
        exchange, currency: "CNY", assetCategory: "EQUITY", portfolios: ["main"], watchlists: ["list"],
        positions: [{ portfolio: "main", broker: "manual", shares: index ? 83 : 37, avgCost: 12, currency: "CNY" }],
      })),
    });
    return {
      file: join(dataDir, "symbols.txt"),
      config: () => loadConfig(dataDir),
      rows: async () => {
        const db = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
        try {
          return Object.fromEntries((await new TickerRepository(db.tickers).loadAllTickers()).map(({ metadata }) => [metadata.ticker, metadata]));
        } finally {
          db.close();
        }
      },
    };
  }

  for (const [key, other] of [keys, [keys[1], keys[0]]] as const) {
    test(`position and targets use the stored key from portfolio show: ${key}`, async () => {
      const { config, rows } = await fixture();
      const before = await rows();
      const shown = JSON.parse((await run("portfolio", "show", "Main", "--json")).stdout);
      const { symbol } = shown.data.find((row: { shares: number }) => row.shares === before[key]!.positions[0]!.shares);
      expect(symbol).toBe(key);
      expect((await run("portfolio", "position", "set", "Main", symbol, "100", "12", "CNY")).stdout).toContain(key);
      expect((await rows())[key]!.positions[0]!.shares).toBe(100);
      expect((await rows())[other]).toEqual(before[other]);
      expect((await run("portfolio", "target", "set", "Main", key, "25")).stdout).toContain(key);
      expect((await config()).portfolios[0]!.targetWeights).toEqual({ [key]: 25 });
      await run("portfolio", "target", "set", "Main", other, "10");
      expect((await run("portfolio", "target", "clear", "Main", key)).stdout).toContain(key);
      expect((await config()).portfolios[0]!.targetWeights).toEqual({ [other]: 10 });
    });

    for (const [command, name, field] of [["portfolio", "Main", "portfolios"], ["watchlist", "List", "watchlists"]] as const) {
      test(`${command} remove and add use ${key} alone and in a file`, async () => {
        const { rows, file } = await fixture();
        await writeFile(file, key + "\n");
        const before = await rows();
        for (const args of [[key], ["--file", file]]) {
          expect((await run(command, "remove", name, ...args)).stdout).toContain(key);
          const removed = await rows();
          expect(removed[key]![field]).toEqual([]);
          expect(removed[key]!.watchlists).toEqual(command === "portfolio" ? ["list"] : []);
          expect(removed[other]).toEqual(before[other]);
          const again = await run(command, "remove", name, ...args);
          expect(again.stdout + again.stderr).toContain(key);
          expect((await rows())[other]).toEqual(before[other]);
          expect((await run(command, "add", name, ...args)).stdout).toContain(key);
          expect((await rows())[key]![field]).toEqual(before[key]![field]);
        }
      });
    }

    test(`watchlist groups and order keep ${key} separate`, async () => {
      const { config } = await fixture();
      await run("watchlist", "move", "List", key, "--group", "China");
      expect((await config()).watchlists[0]!.groups?.[0]?.symbols).toEqual([key]);
      expect((await run("watchlist", "ungroup", "List", key)).stdout).toContain(key);
      expect((await config()).watchlists[0]!.groups ?? []).toEqual([]);
      await run("watchlist", "move", "List", key, "--before", other);
      await run("watchlist", "move", "List", key, "--after", other);
      expect((await config()).watchlists[0]!.order).toEqual([other, key]);
    });

    test(`ticker notes keep ${key} separate`, async () => {
      await fixture();
      await run("notes", "set", other, "keep");
      expect((await run("notes", "set", key, "mine")).stdout).toContain(key);
      expect((await run("notes", "show", key)).stdout).toBe("mine");
      await run("notes", "delete", key);
      expect((await run("notes", "show", other)).stdout).toBe("keep");
    });

    test(`a file can name both keys starting with ${key}`, async () => {
      const { file, rows, config } = await fixture();
      await writeFile(file, [key, other].join("\n"));
      for (const [command, name, field] of [["portfolio", "Main", "portfolios"], ["watchlist", "List", "watchlists"]] as const) {
        const before = await rows();
        await run(command, "remove", name, "--file", file);
        const removed = await rows();
        for (const id of keys) expect(removed[id]![field]).toEqual([]);
        const group = command === "watchlist" ? ["--group", "China"] : [];
        await run(command, "add", name, "--file", file, ...group);
        const added = await rows();
        for (const id of keys) expect(added[id]![field]).toEqual(before[id]![field]);
      }
      expect((await config()).watchlists[0]!.groups?.[0]?.symbols.sort()).toEqual([...keys].sort());
    });

    test(`the only saved spelling still answers to ${key}`, async () => {
      const { rows } = await fixture([other]);
      await run("portfolio", "position", "set", "Main", key, "100", "12", "CNY");
      await run("watchlist", "remove", "List", key);
      expect(await rows()).toEqual({ [other]: expect.objectContaining({ watchlists: [], positions: [expect.objectContaining({ shares: 100 })] }) });
    });
  }

  test("the skipped import includes stored records even when no row can be imported", async () => {
    const { file, rows } = await fixture();
    const before = await rows();
    await writeFile(file, "Symbol,Exchange,Currency,Shares,Cost Basis\n600519,SSE,CNY,50,600\n");
    for (const mode of ["--merge", "--replace"]) {
      const args = ["portfolio", "import", file, "--name", "Main", mode, "--dry-run"];
      const text = await run(...args);
      for (const key of keys) expect(text.stderr).toContain(key);
      const json = await run(...args, "--json");
      const { error } = JSON.parse(json.stderr);
      expect(error.skipped[0].comparison.records).toEqual(expect.arrayContaining([
        expect.objectContaining({ key: keys[0], shares: 37, watchlists: ["List"] }),
        expect.objectContaining({ key: keys[1], shares: 83, watchlists: ["List"] }),
      ]));
    }
    expect(await rows()).toEqual(before);
  });

  for (const [symbol, exchange, first, second, venue] of [
    ["600519", "SSE", "600519", "600519:XSHG", "SSE"],
    ["7203", "TSE", "7203:TSE", "7203:JPX", "JPX"],
    ["7203", "TSE", "7203:XTKS", "7203:JPX", "JPX"],
  ] as const) {
    test(`indirect removals refuse both ${first} and ${second}`, async () => {
      const { rows } = await fixture([first, second], venue);
      const before = await rows();
      for (const args of [
        ["watchlist", "remove", "List", symbol, "--exchange", exchange],
        ["portfolio", "remove", "Main", symbol, "--exchange", exchange],
        ["portfolio", "position", "set", "Main", symbol, "100", "12", "CNY", "--exchange", exchange],
        ...(symbol === "600519" ? [["portfolio", "remove", "Main", "600519.SS"]] : []),
        ...(first === "7203:XTKS" ? [["watchlist", "remove", "List", "7203:TSE"]] : []),
      ]) {
        const result = await run(...args, "--json");
        expect(result.exitCode, args.join(" ")).toBe(1);
        const { error } = JSON.parse(result.stderr);
        expect(error.code).toBe("ambiguous_saved_listing");
        expect(error.keys.sort()).toEqual([first, second].sort());
        expect(await rows()).toEqual(before);
      }
    });

    test(`literal removal selects ${first} beside ${second}`, async () => {
      const { rows } = await fixture([first, second], venue);
      const before = await rows();
      const result = await run("watchlist", "remove", "List", first);
      expect(result.exitCode).toBe(0);
      expect((await rows())[first]!.watchlists).toEqual([]);
      expect((await rows())[second]).toEqual(before[second]);
      expect((await run("watchlist", "remove", "List", first)).exitCode).toBe(1);
      expect((await run("portfolio", "position", "set", "Main", first, "100", "12", "CNY")).exitCode).toBe(0);
      expect((await rows())[first]!.positions[0]!.shares).toBe(100);
      expect((await rows())[second]).toEqual(before[second]);
    });
  }

  async function parisNotes() {
    const { dataDir } = await createCliFixture({
      watchlists: [], tickers: [createTestTicker("SAN", "Sanofi", { exchange: "EPA" })],
    });
    const notes = new NotesFiles(dataDir);
    await notes.save("SAN", "bare");
    return notes;
  }

  test("a first venue-qualified note leaves the bare holding's note intact", async () => {
    const notes = await parisNotes();
    expect((await run("notes", "set", "SAN:EPA", "Paris")).stdout).toContain("SAN:EPA");
    expect(await notes.load("SAN:EPA")).toBe("Paris");
    expect(await notes.load("SAN")).toBe("bare");
  });

  test("a venue suffix cannot redirect a missing note to the bare symbol", async () => {
    const notes = await parisNotes();
    await run("notes", "delete", "SAN.PA");
    expect(await notes.load("SAN")).toBe("bare");
    await run("notes", "set", "SAN.PA", "Paris");
    expect(await notes.load("SAN:EPA")).toBe("Paris");
    expect(await notes.load("SAN")).toBe("bare");
  });

  test("venue-qualified notes remain separate from a bare Paris holding's note", async () => {
    const notes = await parisNotes();
    await notes.save("SAN:EPA", "Paris");
    expect((await run("notes", "show", "SAN:EPA")).stdout).toBe("Paris");
    expect((await run("notes", "show", "SAN", "--exchange", "EPA")).stdout).toBe("Paris");
    expect((await run("notes", "set", "SAN:EPA", "updated")).stdout).toContain("SAN:EPA");
    expect(await notes.load("SAN:EPA")).toBe("updated");
    expect(await notes.load("SAN")).toBe("bare");
    expect((await run("notes", "delete", "SAN:EPA")).stdout).toContain("SAN:EPA");
    expect(await notes.load("SAN:EPA")).toBe("");
    expect(await notes.load("SAN")).toBe("bare");
    expect((await run("notes", "delete", "SAN:EPA")).stdout).toContain("No note for SAN:EPA");
    expect(await notes.load("SAN")).toBe("bare");
    expect((await run("notes", "show", "SAN:EPA")).stdout).toContain("No note for SAN:EPA");
  });

  test("an indirect listing must identify one saved row before a write", async () => {
    const { rows, config, file } = await fixture();
    const before = await rows();
    await writeFile(file, "600519:XSHG\n600519.SS\n");
    for (const args of [
      ["portfolio", "position", "set", "Main", "600519", "100", "12", "CNY", "--exchange", "SSE"],
      ["portfolio", "target", "set", "Main", "600519.SS", "25"],
      ["portfolio", "target", "clear", "Main", "600519.SS"],
      ["watchlist", "move", "List", "600519.SS", "--group", "China"],
      ["notes", "set", "600519.SS", "test"],
      ["notes", "delete", "600519", "--exchange", "SSE"],
      ...["add", "remove"].flatMap((verb) => [["portfolio", verb, "Main"], ["watchlist", verb, "List"]]
        .flatMap((prefix) => [[...prefix, "600519.SS"], [...prefix, "600519", "--exchange", "XSHG"], [...prefix, "--file", file]])),
    ]) {
      const { stdout, stderr, exitCode } = await run(...args);
      expect(exitCode, args.join(" ")).toBe(1);
      for (const key of keys) expect(stdout + stderr, args.join(" ")).toContain(key);
    }
    expect(await rows()).toEqual(before);
    expect((await config()).portfolios[0]!.targetWeights).toBeUndefined();
    expect((await config()).watchlists[0]!.groups).toBeUndefined();
  });
});

describe("CLI collection lists", () => {
  test("watchlist add takes many symbols: one line each, a summary, and never a symbol read into the list's name", async () => {
    const { dataDir } = await createCliFixture({
      watchlists: [{ id: "growth", name: "Growth" }],
      tickers: [makeTicker(), makeTicker({ ticker: "MSFT", name: "Microsoft Corporation" }), makeTicker({ ticker: "XOM", name: "Exxon Mobil", exchange: "NYSE", watchlists: ["growth"] })],
    });

    const added = await captureConsole(() => runCli(["watchlist", "add", "Growth", "nvda", "msft ,XXXXX", "xom ", "NVDA"]));
    expect(added.exitCode).not.toBe(1);
    expect(added.stdout).toContain("Added NVDA:NASDAQ (NVIDIA Corporation)");
    expect(added.stdout).toContain("Already in the list: XOM:NYSE (Exxon Mobil)");
    expect(added.stdout).toContain("Not found: XXXXX");
    expect(added.stdout).toContain('Watchlist "Growth": 2 added, 1 already in the list, 1 not found: XXXXX; 1 repeat skipped.');
    const persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
    const store = new TickerRepository(persistence.tickers);
    expect((await store.loadAllTickers()).filter((ticker) => ticker.metadata.watchlists.includes("growth")).map((ticker) => ticker.metadata.ticker).sort())
      .toEqual(["MSFT", "NVDA", "XOM"]);
    persistence.close();

    const again = await captureConsole(() => runCli(["watchlist", "add", "Growth", "NVDA,MSFT", "--json"]));
    const json = JSON.parse(again.stdout);
    expect(json.data.map((row: { status: string; listing: string }) => [row.status, row.listing])).toEqual([["already_listed", "NVDA:NASDAQ"], ["already_listed", "MSFT:NASDAQ"]]);
    expect(json.metadata).toMatchObject({ watchlist: "Growth", added: 0, alreadyListed: 2, notFound: 0 });

    // Nothing resolving is a failure; so is a list name nothing matches, named as typed.
    const none = await captureConsole(() => runCli(["watchlist", "add", "Growth", "FAKE1", "FAKE2"]));
    expect(none.exitCode).toBe(1);
    expect(none.stdout).toContain('Watchlist "Growth": 0 added, 2 not found: FAKE1, FAKE2.');
    const glued = await captureConsole(() => runCli(["watchlist", "add", "Groth", "nvda", "xom "]));
    expect(glued.exitCode).toBe(1);
    expect(glued.stderr).toContain('Watchlist "Groth" was not found.');
    expect(glued.stderr).toContain("Watchlists: Growth");

    const removed = await captureConsole(() => runCli(["watchlist", "remove", "Growth", "NVDA", "MSFT", "AAPL"]));
    expect(removed.stdout).toContain('Watchlist "Growth": 2 removed, 1 not found: AAPL.');

    const shown = await captureConsole(() => runCli(["watchlist", "show", "Growth", "--csv"]));
    const [header, ...rows] = shown.stdout.split("\n");
    expect(header!.split(",").slice(0, 5)).toEqual(["symbol", "listing", "name", "exchange", "kind"]);
    expect(rows.map((row) => row.split(",")[1])).toEqual(["XOM:NYSE"]);
    // Each move says what it is measured from, as `quote --csv` does, beside the time its price was observed.
    expect(header!.split(",")).toEqual(expect.arrayContaining(["changePercent", "changeBasis", "quoteAsOf"]));
  });

  test("portfolio add and remove take many symbols, and an unquoted name with spaces still names the portfolio", async () => {
    const { dataDir } = await createCliFixture({
      portfolios: [{ id: "research", name: "Research Book", currency: "USD" }],
      watchlists: [],
      tickers: [makeTicker(), makeTicker({ ticker: "MSFT", name: "Microsoft Corporation" })],
    });

    const added = await captureConsole(() => runCli(["portfolio", "add", "Research", "Book", "NVDA", "MSFT", "CASH"]));
    expect(added.stdout).toContain("Added MSFT:NASDAQ (Microsoft Corporation)");
    expect(added.stdout).toContain("Not added: CASH (CASH is the portfolio's cash line, not a ticker)");
    expect(added.stdout).toContain('Portfolio "Research Book": 2 added; 1 not added: CASH.');

    const removed = await captureConsole(() => runCli(["portfolio", "remove", "Research Book", "NVDA", "MSFT"]));
    expect(removed.stdout).toContain('Portfolio "Research Book": 2 removed.');
    const persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
    expect((await new TickerRepository(persistence.tickers).loadAllTickers()).some((ticker) => ticker.metadata.portfolios.includes("research"))).toBe(false);
    persistence.close();

    const glued = await captureConsole(() => runCli(["portfolio", "add", "Books", "NVDA", "MSFT"]));
    expect(glued.stderr).toContain('Portfolio "Books" was not found.');
  });

  // A reader of these exports parses quoteAsOf and extendedUpdatedAt as epoch ms; the ISO instant is in as_of, beside them.
  test("a book's and a list's exports keep quoteAsOf and extendedUpdatedAt in epoch ms, and date the row in ISO in as_of", async () => {
    const lmt = createTestTicker("LMT", "Lockheed Martin", { exchange: "NYSE", portfolios: ["main"], watchlists: ["shock"],
      positions: [{ portfolio: "main", shares: 10, avgCost: 500, currency: "USD", broker: "manual" }] });
    const quote = createTestQuote({ symbol: "LMT", exchangeName: "NYSE", listingExchangeName: "NYSE", price: 627.11, change: 8.81, changePercent: 1.425,
      previousClose: 618.3, marketState: "POST", postMarketPrice: 626.2, postMarketChange: -0.91, postMarketChangePercent: -0.145,
      lastUpdated: Date.parse("2026-12-04T23:30:00Z") });
    const config = { ...createDefaultConfig("/unused-collection-times"), portfolios: [{ id: "main", name: "Main", currency: "USD" }],
      watchlists: [{ id: "shock", name: "Shock" }] };
    for (const name of ["Main", "Shock"]) {
      const cli = createTestCliContext({ config, store: { loadTicker: async () => lmt, loadAllTickers: async () => [lmt] },
        dataProvider: createTestDataProvider({ getQuote: async () => quote }) }, { format: "json" });
      await showCollection(name, cli.context);
      const { result, options } = cli.printed[0]!;
      const row = (result.data as Array<Record<string, unknown>>)[0]!;
      expect(typeof row.quoteAsOf, name).toBe("number");
      expect(row.extendedUpdatedAt, name).toBe(quote.lastUpdated);
      const [header, line] = serializeCliResult(result, { ...DEFAULT_CLI_OPTIONS, format: "csv" }, options).replace(/^\uFEFF/, "").split("\n");
      const columns = header!.split(",");
      const cells = line!.split(",");
      expect(cells[columns.indexOf("quoteAsOf")], name).toBe(String(row.quoteAsOf));
      expect(cells[columns.indexOf("extendedUpdatedAt")], name).toBe(String(quote.lastUpdated));
      // A list's as_of is its Last's time; a book's the time of the price it is valued at (here the after-hours print).
      expect(cells[columns.indexOf("as_of")], name).toBe(name === "Main" ? row.valuationAsOf : new Date(row.quoteAsOf as number).toISOString());
      if (name === "Main") expect(row.valuationAsOf).toBe(new Date(quote.lastUpdated).toISOString());
    }
  });
});

describe("CLI portfolio commands", () => {
  test("CSV and NDJSON keep the TOTAL key and flag partial portfolio values", async () => {
    const config = { ...createDefaultConfig("/unused-book"), portfolios: [{ id: "main", name: "Main", currency: "USD" }] };
    for (const partial of [false, true]) {
      const ticker = createTestTicker("ABC", "ABC", { currency: "", portfolios: ["main"],
        positions: [{ portfolio: "main", shares: 1, broker: "manual" }] });
      const quote = createTestQuote({ symbol: "ABC", currency: partial ? "" : "USD" });
      const cli = createTestCliContext({ config, store: { loadTicker: async () => ticker, loadAllTickers: async () => [ticker] },
        dataProvider: createTestDataProvider({ getQuote: async () => quote }) }, { format: "csv" });
      await showCollection("Main", cli.context);
      const { result, options } = cli.printed[0]!;
      const csv = serializeCliResult(result, { ...DEFAULT_CLI_OPTIONS, format: "csv" }, options).trim().split("\n");
      const total = csv.find((line) => line.startsWith("TOTAL,"))!.split(",");
      expect(total[0]).toBe("TOTAL");
      expect(total[csv[0]!.split(",").indexOf("partial")]).toBe(String(partial));
      const ndjson = serializeCliResult(result, { ...DEFAULT_CLI_OPTIONS, format: "ndjson" }, options);
      expect(JSON.parse(ndjson.trim().split("\n").at(-1)!)).toMatchObject({ symbol: "TOTAL", partial });
    }
  });

  test("creates a manual portfolio and persists the generated id", async () => {
    const { dataDir } = await createCliFixture({
      portfolios: [{ id: "main", name: "Main Portfolio", currency: "USD" }],
      watchlists: [],
    });

    const { stdout } = await captureConsole(() => runCli(["portfolio", "create", "Research"]));
    const config = await loadConfig(dataDir);

    expect(config.portfolios).toEqual([
      { id: "main", name: "Main Portfolio", currency: "USD" },
      { id: "research", name: "Research", currency: "USD" },
    ]);
    expect(stdout).toContain('Created portfolio "Research".');
    expect(stdout).toContain("research");

    // A capital ISO code ending the name is its currency, said so; quoted as one argument it stays in the name.
    const baht = await captureConsole(() => runCli(["portfolio", "create", "Baht", "Book", "THB"]));
    expect(baht.stdout).toContain('Created portfolio "Baht Book" in THB (read THB as its currency; quote "Baht Book THB" to keep it in the name).');
    await captureConsole(() => runCli(["portfolio", "create", "Fund THB"]));
    await captureConsole(() => runCli(["portfolio", "create", "Growth", "top"]));
    const euro = await captureConsole(() => runCli(["portfolio", "create", "Euro", "--currency", "eur"]));
    expect(euro.stdout).toContain('Created portfolio "Euro" in EUR.');
    expect((await loadConfig(dataDir)).portfolios.slice(2)).toEqual([
      { id: "baht-book", name: "Baht Book", currency: "THB", fixedCurrency: true },
      { id: "fund-thb", name: "Fund THB", currency: "USD" },
      { id: "growth-top", name: "Growth top", currency: "USD" },
      { id: "euro", name: "Euro", currency: "EUR", fixedCurrency: true },
    ]);

    const pence = await captureConsole(() => runCli(["portfolio", "create", "Pence", "--currency", "GBp"]));
    expect(pence.exitCode).toBe(1);
    expect(pence.stderr).toContain("--currency GBp is a minor unit; a portfolio totals in GBP, so give --currency GBP.");
    const elsewhere = await captureConsole(() => runCli(["portfolio", "cash", "set", "Euro", "100", "--currency", "EUR"]));
    expect(elsewhere.stderr).toContain("--currency is an option of portfolio create, not portfolio cash.");
  });

  // A USD balance set beside a TRY one used to replace it: a portfolio now holds one balance per currency.
  test("cash set keeps the other currencies' balances and names what it replaced; cash clear takes one currency or all", async () => {
    const { dataDir } = await createCliFixture({ portfolios: [{ id: "istanbul", name: "Istanbul Book", currency: "USD" }], watchlists: [] });
    const run = (...args: string[]) => captureConsole(() => runCli(["portfolio", "cash", ...args]));
    const first = await run("set", "Istanbul Book", "250.000,00", "try");
    expect(first.stdout).toContain('Set cash in "Istanbul Book" to TRY250,000.00.');
    const second = await run("set", "Istanbul Book", "1.200", "usd");
    expect(second.stdout).toContain('Set USD cash in "Istanbul Book" to $1,200.00.');
    expect(second.stdout).toContain('"Istanbul Book" holds cash in 2 currencies, TRY250,000.00 and $1,200.00; reports convert each into USD.');
    expect((await loadConfig(dataDir)).portfolios[0]).toMatchObject({ cash: { amount: 250_000, currency: "TRY" }, otherCash: [{ amount: 1_200, currency: "USD" }] });
    // A currency held already: that balance alone is replaced, and said; the same amount again replaces nothing.
    const third = await run("set", "Istanbul Book", "1500", "USD");
    expect(third.stdout).toContain('Set USD cash in "Istanbul Book" to $1,500.00, replacing $1,200.00.');
    expect((await run("set", "Istanbul Book", "1500", "USD")).stdout).not.toContain("replacing");

    const notHeld = await run("clear", "Istanbul Book", "HKD");
    expect(notHeld.stdout).toContain('"Istanbul Book" has no HKD cash recorded. It holds TRY and USD.');
    const one = await run("clear", "Istanbul Book", "try");
    expect(one.stdout).toContain('Cleared the TRY cash in "Istanbul Book" (TRY250,000.00); $1,500.00 stays.');
    expect((await loadConfig(dataDir)).portfolios[0]!.cash).toEqual({ amount: 1_500, currency: "USD" });
    await run("set", "Istanbul Book", "39000", "HKD");
    const all = await run("clear", "Istanbul Book");
    expect(all.stdout).toContain('Cleared the cash in "Istanbul Book": $1,500.00 and HK$39,000.00.');
    const saved = (await loadConfig(dataDir)).portfolios[0]!;
    expect(saved.cash).toBeUndefined();
    expect(saved.otherCash).toBeUndefined();
  });

  test("rejects duplicate manual portfolio names", async () => {
    await createCliFixture({
      portfolios: [{ id: "research", name: "Research", currency: "USD" }],
      watchlists: [],
    });

    const result = await captureConsole(() => runCli(["portfolio", "create", "Research"]));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Portfolio "Research" already exists.');
  });

  test("adds a ticker to a manual portfolio and supports legacy show", async () => {
    const { dataDir } = await createCliFixture({
      portfolios: [{ id: "research", name: "Research", currency: "USD" }],
      watchlists: [],
      tickers: [makeTicker()],
    });

    const addResult = await captureConsole(() => runCli(["portfolio", "add", "Research", "NVDA"]));
    expect(addResult.stdout).toContain('Added NVDA:NASDAQ (NVIDIA Corporation) to "Research".');

    let persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
    let store = new TickerRepository(persistence.tickers);
    let savedTicker = await store.loadTicker("NVDA");
    persistence.close();

    expect(savedTicker?.metadata.portfolios).toEqual(["research"]);

    const showResult = await captureConsole(() => runCli(["portfolio", "Research"]));
    expect(showResult.stdout).toContain("Research (USD)");
    expect(showResult.stdout).toContain("NVDA");
  });

  test("sets and replaces a manual position for a portfolio ticker", async () => {
    const { dataDir } = await createCliFixture({
      portfolios: [{ id: "research", name: "Research", currency: "USD" }],
      watchlists: [],
      tickers: [makeTicker()],
      baseCurrency: "USD",
    });

    const first = await captureConsole(() => runCli(["portfolio", "position", "set", "Research", "NVDA", "10", "400"]));
    expect(first.stdout).toContain('Set position for NVDA:NASDAQ (NVIDIA Corporation) in "Research".');
    expect(first.stdout).toContain("Shares");
    expect(first.stdout).toContain("10");

    const second = await captureConsole(() => runCli(["portfolio", "position", "set", "Research", "NVDA", "12", "405", "EUR"]));
    expect(second.stdout).toContain("EUR");

    const persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
    const store = new TickerRepository(persistence.tickers);
    const savedTicker = await store.loadTicker("NVDA");
    persistence.close();

    expect(savedTicker?.metadata.portfolios).toEqual(["research"]);
    expect(savedTicker?.metadata.positions).toEqual([{
      portfolio: "research",
      shares: 12,
      avgCost: 405,
      currency: "EUR",
      broker: "manual",
    }]);
  });

  test("CLI position set never stores an inferred OCC option multiplier and preserves an explicit stored multiplier on edits", async () => {
    const standardPut = createTestTicker("AVGO270319P00290000", "AVGO 290 Put", {
      exchange: "OPTIONS",
      currency: "USD",
      assetCategory: "OPT",
    });
    const explicitMiniPut = createTestTicker("SPY270319P00500000", "SPY Mini Put", {
      exchange: "OPTIONS",
      currency: "USD",
      assetCategory: "OPT",
      portfolios: ["collar"],
      positions: [{
        portfolio: "collar",
        shares: 10,
        avgCost: 12,
        currency: "USD",
        broker: "manual",
        multiplier: 10,
      }],
    });
    const { dataDir } = await createCliFixture({
      portfolios: [{ id: "collar", name: "Collar", currency: "USD" }],
      watchlists: [],
      tickers: [standardPut, explicitMiniPut],
      baseCurrency: "USD",
    });

    // 1. Fresh standard OCC option displays 100 sh at valuation/output time without persisting multiplier: 100.
    const added = await captureConsole(() => runCli(["portfolio", "position", "set", "Collar", "AVGO270319P00290000", "100", "22", "USD"]));
    expect(added.exitCode).toBe(0);
    expect(added.stdout).toContain("Contracts");
    expect(added.stdout).toContain("100 × 100 sh");

    // 2. Quantity-only edit on an explicit 10x lot keeps stored multiplier: 10 instead of overwriting with 100.
    const edited = await captureConsole(() => runCli(["portfolio", "position", "set", "Collar", "SPY270319P00500000", "20", "12", "USD"]));
    expect(edited.exitCode).toBe(0);
    expect(edited.stdout).toContain("20 × 10 sh");

    const persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
    const store = new TickerRepository(persistence.tickers);
    const savedStandard = await store.loadTicker("AVGO270319P00290000");
    const savedMini = await store.loadTicker("SPY270319P00500000");
    persistence.close();

    expect(savedStandard?.metadata.positions[0]?.multiplier).toBeUndefined();
    expect(savedMini?.metadata.positions[0]).toMatchObject({ shares: 20, avgCost: 12, multiplier: 10 });
  });

  test("a size of 1.250 or 1.000 asks which was meant, as 1,250 does, on a US listing as on one held in whole lots", async () => {
    const { dataDir } = await createCliFixture({
      portfolios: [{ id: "lira", name: "Lira", currency: "TRY" }],
      watchlists: [],
      tickers: [
        createTestTicker("THYAO.IS", "Turk Hava Yollari", { exchange: "BIST", currency: "TRY", assetCategory: "STK" }),
        makeTicker({ assetCategory: "STK" }),
      ],
    });

    const lots = await captureConsole(() => runCli(["portfolio", "position", "set", "Lira", "THYAO.IS:BIST", "1.250", "312,50", "TRY"]));
    expect(lots.exitCode).toBe(1);
    expect(lots.stderr).toContain("Shares 1.250 could be 1250 (thousands) or 1.25 (decimal point), and THYAO.IS:BIST trades in whole shares; type 1250 or 1.25.");

    // A US listing may be held in fractions, but 1.000 reads as cash reads it just as likely: it asks.
    const thousand = await captureConsole(() => runCli(["portfolio", "position", "set", "Lira", "NVDA", "1.000", "180", "USD"]));
    expect(thousand.exitCode).toBe(1);
    expect(thousand.stderr).toContain("Shares 1.000 could be 1000 (thousands) or 1 (decimal point); type 1000 or 1.");
    // A fraction that would read two ways is asked back as one that does not.
    const fraction = await captureConsole(() => runCli(["portfolio", "position", "set", "Lira", "NVDA", "1.234", "180", "USD"]));
    expect(fraction.exitCode).toBe(1);
    expect(fraction.stderr).toContain("Shares 1.234 could be 1234 (thousands) or 1.234 (decimal point); type 1234 or 1.2340.");
    const persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
    const store = new TickerRepository(persistence.tickers);
    expect((await store.loadTicker("NVDA"))?.metadata.positions).toEqual([]);
    expect((await store.loadTicker("THYAO.IS"))?.metadata.positions).toEqual([]);
    persistence.close();

    // Either answer is stored as typed.
    for (const [size, shares] of [["1000", 1000], ["1.0", 1], ["1.2340", 1.234], ["0.500", 0.5]] as const) {
      const stored = await captureConsole(() => runCli(["portfolio", "position", "set", "Lira", "NVDA", size, "180", "USD"]));
      expect(stored.exitCode, size).toBe(0);
      const reread = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
      expect((await new TickerRepository(reread.tickers).loadTicker("NVDA"))?.metadata.positions[0]?.shares, size).toBe(shares);
      reread.close();
    }
  });

  test("removes portfolio membership and positions, then cleans all references on delete", async () => {
    const { dataDir } = await createCliFixture({
      portfolios: [
        { id: "main", name: "Main Portfolio", currency: "USD" },
        { id: "research", name: "Research", currency: "USD" },
      ],
      watchlists: [],
      tickers: [
        makeTicker({
          ticker: "NVDA",
          portfolios: ["research"],
          positions: [{
            portfolio: "research",
            shares: 5,
            avgCost: 350,
            currency: "USD",
            broker: "manual",
          }],
        }),
        makeTicker({
          ticker: "ASML",
          portfolios: ["research", "main"],
          positions: [{
            portfolio: "research",
            shares: 3,
            avgCost: 700,
            currency: "USD",
            broker: "manual",
          }, {
            portfolio: "main",
            shares: 1,
            avgCost: 650,
            currency: "USD",
            broker: "manual",
          }],
        }),
      ],
    });

    const removeResult = await captureConsole(() => runCli(["portfolio", "remove", "Research", "NVDA"]));
    expect(removeResult.stdout).toContain('Removed NVDA:NASDAQ (NVIDIA Corporation) from "Research".');
    expect(removeResult.stdout).toContain("Removed Positions");

    let persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
    let store = new TickerRepository(persistence.tickers);
    let savedTicker = await store.loadTicker("NVDA");
    persistence.close();

    expect(savedTicker?.metadata.portfolios).toEqual([]);
    expect(savedTicker?.metadata.positions).toEqual([]);

    const deleteResult = await captureConsole(() => runCli(["portfolio", "delete", "Research"]));
    expect(deleteResult.stdout).toContain('Deleted portfolio "Research".');
    expect(deleteResult.stdout).toContain("Removed Positions");

    const config = await loadConfig(dataDir);
    expect(config.portfolios).toEqual([{ id: "main", name: "Main Portfolio", currency: "USD" }]);

    persistence = new AppPersistence(join(dataDir, ".gloomberb-cache.db"));
    store = new TickerRepository(persistence.tickers);
    savedTicker = await store.loadTicker("ASML");
    persistence.close();

    expect(savedTicker?.metadata.portfolios).toEqual(["main"]);
    expect(savedTicker?.metadata.positions).toEqual([{
      portfolio: "main",
      shares: 1,
      avgCost: 650,
      currency: "USD",
      broker: "manual",
    }]);
  });

  test("rejects broker-managed portfolio mutations", async () => {
    await createCliFixture({
      portfolios: [{
        id: "broker:ibkr:acct",
        name: "IBKR Account",
        currency: "USD",
        brokerId: "ibkr",
        brokerInstanceId: "ibkr-live",
      }],
      watchlists: [],
      tickers: [makeTicker()],
    });

    const result = await captureConsole(() => runCli(["portfolio", "add", "IBKR Account", "NVDA"]));
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Portfolio "IBKR Account" is broker-managed and cannot be modified manually.');
  });
});

// Run before other searches load the exchange directory.
test("search --json keeps the entire TXKG response identical on cold and warm lookups", async () => {
  const dataProvider = createTestDataProvider({
    search: async (query) => query === "TXKG"
      ? [{ symbol: "TXKG", exchange: "NYSE", name: "Literal", type: "Common Stock", providerId: "fixture" }]
      : [],
  });
  const { context, printed } = createTestCliContext({ dataProvider }, { format: "json" });
  const lookup = async () => {
    await searchCommand("TXKG", { ...context, limit: 2 });
    const { result, options } = printed.shift()!;
    return serializeCliResult(result, context.cliOptions, options);
  };
  const cold = await lookup();
  await readListingNames("TXKG"); // A regression could let the first search return before the import settles.
  expect(await lookup()).toBe(cold);
  expect(JSON.parse(cold)).toMatchObject({
    data: [{ symbol: "TXKG" }, { symbol: "0700:HKEX", currency: "HKD" }],
    metadata: { localMatchCount: 2 },
    warnings: [expect.stringContaining("2 local listings match")],
  });
});

test("fund search counts before limiting rows and only enriches an exact exchange identity", async () => {
  const dataProvider = createTestDataProvider({
    search: async (query) => query === "300ETF" ? [
      { symbol: "159300", exchange: "SZSE", type: "EQUITY", name: "300ETF", providerId: "test" },
    ] : [],
  });
  const { context, printed } = createTestCliContext({ dataProvider });
  await searchCommand("300ETF", { ...context, limit: 1 });
  expect(printed[0]?.result.metadata?.etfMatchCount).toBeGreaterThan(10);
  expect(printed[0]?.result.data).toMatchObject([
    { symbol: "159300:SZSE", type: "ETF", currency: "CNY", manager: "富国基金管理有限公司" },
  ]);
  await searchCommand("沪深300", { ...context, limit: 2 });
  expect(printed[1]?.result.data).toMatchObject([
    { symbol: "000300:SSE", type: "INDEX" }, { type: "ETF", manager: expect.any(String) },
  ]);
  await searchCommand("沪深300ETF", { ...context, limit: 1 });
  expect(printed[2]?.result.data[0]).toMatchObject({ symbol: "510300:SSE", formerName: "沪深300ETF" });
});

test("search counts Hong Kong counters before the limit and filters the RMB counter", async () => {
  const provider = createTestDataProvider({
    search: async () => [{ symbol: "0700", exchange: "HKEX", name: "Tencent", searchAliases: ["腾讯控股", "腾讯控股-R", "腾讯控股R"], type: "Common Stock", providerId: "fixture" }],
  });
  const { context, printed } = createTestCliContext({ dataProvider: provider });
  await searchCommand("腾讯控股-R", { ...context, limit: 1 });
  expect(printed[0]?.result.data).toMatchObject([{ symbol: "80700:HKEX", currency: "CNY" }]);
  await searchCommand("腾讯控股", { ...context, limit: 1 });
  expect(printed[1]?.result.metadata?.localMatchCount).toBe(2);
  expect(printed[1]?.result.data).toMatchObject([{ name: "Tencent" }]);
  await searchCommand("腾讯控股R", { ...context, limit: 1 });
  expect(printed[2]?.result.data).toMatchObject([{ symbol: "80700:HKEX", currency: "CNY" }]);
  const empty = createTestCliContext({ dataProvider: createTestDataProvider({ search: async () => [] }) });
  await searchCommand("中国银行", { ...empty.context, limit: 1 });
  expect(empty.printed[0]?.result.metadata?.localMatchCount).toBe(2);
  expect(empty.printed[0]?.result.data).toHaveLength(1);
});

test("search reports mainland ambiguity before limiting rows and preserves literal ticker priority", async () => {
  const dataProvider = createTestDataProvider({
    search: async (query) => query === "PAYH"
      ? [{ symbol: "PAYH", exchange: "BATS", name: "Literal ETF", type: "ETF", providerId: "test" }] : [],
  });
  const { context, printed } = createTestCliContext({ dataProvider });
  await searchCommand("ylgf", { ...context, limit: 1 });
  expect(printed[0]?.result.data).toHaveLength(1);
  expect(printed[0]?.result.metadata?.mainlandMatchCount).toBeGreaterThan(5);
  await searchCommand("PAYH", context);
  expect(printed[1]?.result.data.map((row: { symbol: string }) => row.symbol)).toEqual(["PAYH", "000001:SZSE"]);
});

test("search leaves provider rows and a full literal answer as the provider gave them", async () => {
  const row = (symbol: string, exchange: string, name: string) => ({ symbol, exchange, name, type: "ETF", providerId: "test" });
  const dataProvider = createTestDataProvider({
    search: async (query) => query === "GLD" ? [row("GLD", "ARCA", "SPDR Gold Shares"), row("GLD", "BMV", "SPDR Gold Shares")]
      : query === "BYD" ? [{ ...row("002594", "SZSE", "BYD Company Limited"), type: "EQUITY" }] : [],
  });
  const { context, printed } = createTestCliContext({ dataProvider });
  // A loaded chunk answers before the provider, as it does in a real run.
  expect((await readMainlandNames("gld"))?.listings.length).toBe(2);
  await searchCommand("GLD", { ...context, limit: 2 });
  expect(printed[0]?.result.data).toHaveLength(2);
  expect(printed[0]?.result.metadata?.mainlandMatchCount).toBeUndefined();
  expect(printed[0]?.result.warnings ?? []).toEqual([]);
  await searchCommand("BYD", context);
  expect(printed[1]?.result.data.map((entry: { name: string }) => entry.name)).toEqual(["BYD Company Limited"]);
  expect(printed[1]?.result.metadata?.mainlandMatchCount).toBeUndefined();
});

describe("CLI search helpers", () => {
  test("a much larger company named BYD is visible beside the unchanged NYSE ticker", async () => {
    const listing = (symbol: string, name: string, exchange: string) => ({ providerId: "test", symbol, name, exchange, type: "Common Stock" });
    const boyd = listing("BYD", "Boyd Gaming Corporation", "NYSE");
    const candidates = await searchCandidatesForCli({
      query: "BYD",
      tickers: [],
      totalLimit: 4,
      dataProvider: createTestDataProvider({
        search: async () => [boyd, { ...boyd, exchange: "IEX" }, listing("BYD", "Boyd Group Services Inc.", "TSX"),
          { ...listing("1211", "BYD Company Limited", "HKEX"), popularity: 30 },
          listing("002594", "BYD Company Limited", "SZSE"), listing("0285", "BYD Electronic", "HKEX")],
        getQuote: async (key) => key.startsWith("1211:")
          ? createTestQuote({ symbol: "1211", listingExchangeName: "HKEX", currency: "HKD", marketCap: 500e9 })
          : createTestQuote({ symbol: "BYD", listingExchangeName: "NYSE", name: boyd.name, marketCap: 5e9 }),
        getExchangeRate: async () => 0.128,
      }),
    });
    expect(searchCandidateRows(candidates).slice(0, 3).map(({ symbol, category }) => [symbol, category])).toEqual([
      ["BYD", "Primary Listing"], ["1211:HKEX", "Name Match"], ["002594:SZSE", "Name Match"],
    ]);
    expect(candidates[0]?.nameCollisionHint).toContain("1211:HKEX, 002594:SZSE");
    const report = buildSearchReport({ query: "BYD", candidates });
    expect(report.indexOf("Name Match")).toBeGreaterThan(report.indexOf(boyd.name));
    expect(report.indexOf("1211:HKEX")).toBeLessThan(report.indexOf("Other Listings"));
  });

  test("merges local ticker matches with provider company search results", async () => {
    const candidates = await searchCandidatesForCli({
      query: "micro",
      tickers: [
        makeTicker({
          ticker: "MSFT",
          name: "Microsoft Corporation",
          exchange: "NASDAQ",
          assetCategory: "STK",
        }),
      ],
      dataProvider: createTestDataProvider({
        search: async () => [{
          providerId: "gloom",
          symbol: "MSTR",
          name: "MicroStrategy Incorporated",
          exchange: "NASDAQ",
          type: "EQUITY",
          currency: "USD",
        }],
      }),
    });

    expect(candidates.some((candidate) => candidate.label === "MSFT")).toBe(true);
    expect(candidates.some((candidate) => candidate.label === "MSTR")).toBe(true);

    const report = buildSearchReport({
      query: "micro",
      candidates,
    });

    expect(report).toContain("Search: micro");
    expect(report).toContain("MSFT");
    expect(report).toContain("Microsoft Corporation");
    expect(report).toContain("MSTR");
    expect(report).toContain("MicroStrategy Incorporated");
    expect(report).toContain("Saved");
    // Where a row came from is a saved ticker or a broker, never the data service's internal id.
    expect(report).not.toContain("gloom");
  });

  test("a bare symbol's listings go by the name its quote gives, as quote names them; another company keeps its own", async () => {
    const listing = (exchange: string, name: string) => ({ providerId: "gloom", symbol: "VTI", name, exchange, type: "ETF", currency: "USD" });
    const candidates = await searchCandidatesForCli({
      query: "vti",
      tickers: [],
      dataProvider: createTestDataProvider({
        // The catalogue still files VTI under its name from before the July 2026 rename.
        search: async () => [listing("ARCA", "Vanguard Total Stock Market ETF"), listing("BMV", "Vanguard Total Stock Market ETF"), listing("TSX", "Vitality Products Inc")],
        getQuote: async () => ({ symbol: "VTI", name: "Vanguard Morningstar Total Stock Market ETF", listingExchangeName: "ARCA", price: 381.94, currency: "USD", change: 0, changePercent: 0, lastUpdated: 0 }),
      }),
    });
    const names = Object.fromEntries(candidates.map((candidate) => [candidate.result?.exchange, candidate.detail.split(" | ")[0]]));
    expect(names).toEqual({
      ARCA: "Vanguard Morningstar Total Stock Market ETF",
      BMV: "Vanguard Morningstar Total Stock Market ETF",
      TSX: "Vitality Products Inc",
    });
  });

  test("an index code lists the index first as the primary listing, not behind the funds named for it", async () => {
    const funds = ["159100", "SPVT11", "HIGH11", "LVOL11", "NSDV11", "NDIV11", "NBOV11", "SPUB11", "IBOVX", "BOVV11", "BOVB11"]
      .map((symbol) => ({ providerId: "gloom", symbol, name: `${symbol} IBOV ETF`, exchange: "B3", type: "ETF" }));
    const search = async () => [
      { providerId: "gloom", symbol: "^BVSP", name: "Ibovespa", exchange: "B3", type: "INDEX", searchAliases: ["IBOV", "IBOV Index"] },
      { providerId: "gloom", symbol: "IBOV11", name: "IBOV11 Fund", exchange: "B3", type: "Common Stock" },
      ...funds,
    ];
    const candidates = await searchCandidatesForCli({ query: "IBOV", tickers: [], dataProvider: createTestDataProvider({ search }) });

    expect(candidates).toHaveLength(10);
    expect(candidates[0]).toMatchObject({ label: "^BVSP", category: "Primary Listing" });
    const headings = buildSearchReport({ query: "IBOV", candidates }).split("\n").filter((line) => /^(Primary Listing|Other Listings|Funds & Derivatives)/.test(line));
    expect(headings[0]).toContain("Primary Listing");
  });

  test("a company searched by name lists its home line as the primary listing, not a one-off cross-listing with its short name", async () => {
    const line = (symbol: string, exchange: string, name: string, extra: Record<string, unknown> = {}) =>
      ({ providerId: "gloom", symbol, name, exchange, type: "Common Stock", currency: "EUR", ...extra });
    const search = async () => [
      line("LHAB", "XSTU", "Lufthansa AG Sponsored ADR", { type: "American Depositary Receipt", popularity: 20005 }),
      line("LUFTH", "BUD", "LUFTHANSA", { currency: "HUF" }),
      line("LHA", "FWB2", "Deutsche Lufthansa AG", { popularity: 20050 }),
      line("LHA", "XETRA", "Deutsche Lufthansa AG", { popularity: 21027 }),
    ];
    const candidates = await searchCandidatesForCli({ query: "lufthansa", tickers: [], dataProvider: createTestDataProvider({ search }) });

    expect(candidates[0]).toMatchObject({ label: "LHA", category: "Primary Listing", result: { exchange: "XETRA" } });
    expect(candidates.filter((candidate) => candidate.category === "Primary Listing")).toHaveLength(1);
    expect(candidates.find((candidate) => candidate.label === "LUFTH")?.category).toBe("Other Listings");

    // A line that is already the most searched of its company stays, unless the service marks another as its home.
    const deutsche = [
      line("DB", "NYSE", "Deutsche Bank AG", { currency: "USD", popularity: 21718 }),
      line("DBK", "XETRA", "Deutsche Bank AG", { popularity: 20718 }),
    ];
    const scored = await searchCandidatesForCli({ query: "deutsche bank", tickers: [], dataProvider: createTestDataProvider({ search: async () => deutsche }) });
    expect(scored[0]).toMatchObject({ label: "DB", category: "Primary Listing" });
    const marked = await searchCandidatesForCli({ query: "deutsche bank", tickers: [], dataProvider: createTestDataProvider({
      search: async () => deutsche.map((row) => row.symbol === "DBK" ? { ...row, homeListing: true } : row),
    }) });
    expect(marked[0]).toMatchObject({ label: "DBK", category: "Primary Listing", result: { exchange: "XETRA" } });
  });

  test("a company whose home is abroad lists its US line of the same symbol right after it, the one a bare symbol quotes", async () => {
    // `search shell` as the service answers it: the London home line, the NYSE ADR, then Shell's lines on a dozen venues.
    const line = (symbol: string, exchange: string, name: string, extra: Record<string, unknown> = {}) =>
      ({ providerId: "gloom", symbol, name, exchange, type: "Common Stock", currency: "EUR", ...extra });
    const search = async () => [
      line("SHEL", "LSE", "Shell plc", { currency: "GBp", homeListing: true, popularity: 20562 }),
      line("SHEL", "NYSE", "Shell PLC ADR", { type: "American Depositary Receipt", currency: "USD", popularity: 25607 }),
      line("SHELL", "AMS", "Shell plc", { popularity: 20697 }),
      line("RYDAF", "OTC", "Shell plc", { currency: "USD", popularity: 20070 }),
      ...["XETRA", "FWB2", "XSTU", "MUNICH", "HANOVER", "XDUS"].map((exchange) => line("R6C0", exchange, "Shell plc")),
      line("SHELL", "PSE", "Shell plc", { currency: "CZK" }),
      line("SHELL", "CBOE", "Shell plc", { currency: "GBX" }),
      line("SHELN", "BMV", "Shell plc", { currency: "MXN" }),
      line("SHEL", "PSX", "Shell Pakistan Ltd.", { currency: "PKR" }),
    ];
    const candidates = await searchCandidatesForCli({ query: "shell", tickers: [], dataProvider: createTestDataProvider({ search }) });
    expect(candidates.slice(0, 2).map((candidate) => [candidate.label, candidate.category, candidate.result?.exchange])).toEqual([
      ["SHEL", "Primary Listing", "LSE"],
      ["SHEL", "Other Listings", "NYSE"],
    ]);
    // Another company's SHEL is no line of Shell's.
    const pakistan = await searchCandidatesForCli({ query: "shell", tickers: [], dataProvider: createTestDataProvider({
      search: async () => (await search()).filter((row) => row.exchange !== "NYSE"),
    }) });
    expect(pakistan[1]?.result?.exchange).not.toBe("PSX");
  });

  test("renders an empty state when no search results match", () => {
    const report = buildSearchReport({
      query: "zzzz",
      candidates: [],
    });

    expect(report).toContain("Search: zzzz");
    expect(report).toContain("No matches found.");
  });

  test("an empty search points at the catalog, which holds functions and terms rather than tickers", () => {
    const report = buildSearchReport({ query: "rolling correlation", candidates: [] });

    expect(report).toContain('Try: gloom catalog "rolling correlation"');
  });

  test("exchange-qualified search queries return round-trippable exchange-qualified symbols for non-US listings", async () => {
    const tsxv = {
      providerId: "test",
      symbol: "TLT",
      name: "Theralase Technologies Inc.",
      exchange: "TSXV",
      type: "Common Stock",
      currency: "CAD",
    };
    const tsxvWarrant = {
      providerId: "test",
      symbol: "TLT.WT",
      name: "Theralase Technologies Inc. Warrant",
      exchange: "TSXV",
      type: "Warrant",
      currency: "CAD",
    };
    const usEtf = {
      providerId: "test",
      symbol: "TLT",
      name: "20+ Year Treasury Bond ETF",
      exchange: "NASDAQ",
      type: "ETF",
      currency: "USD",
    };

    const dotV = await searchCandidatesForCli({
      query: "TLT.V",
      tickers: [],
      dataProvider: createTestDataProvider({ search: async () => [tsxv] }),
    });
    expect(searchCandidateRows(dotV, { exchangeQualified: true }).map((row) => row.symbol)).toEqual(["TLT:TSXV"]);
    expect(buildSearchReport({ query: "TLT.V", candidates: dotV })).toContain("TLT:TSXV");

    const colonTsxv = await searchCandidatesForCli({
      query: "TLT:TSXV",
      tickers: [],
      dataProvider: createTestDataProvider({ search: async () => [tsxv, tsxvWarrant] }),
    });
    expect(searchCandidateRows(colonTsxv, { exchangeQualified: true }).map((row) => row.symbol)).toEqual(
      colonTsxv.map((candidate) => `${candidate.label}:TSXV`),
    );
    expect(searchCandidateRows(colonTsxv, { exchangeQualified: true })[0]?.symbol).toBe("TLT:TSXV");
    expect(buildSearchReport({ query: "TLT:TSXV", candidates: colonTsxv })).toContain("TLT:TSXV");

    // Multi-row TSXV results (e.g. common + warrant returned for TLT:TSXV) qualify every non-US symbol.
    const multiRows = searchCandidateRows(
      [
        { ...dotV[0]!, label: "TLT", symbol: "TLT", result: tsxv },
        { ...dotV[0]!, label: "TLT.WT", symbol: "TLT.WT", category: "Other Listings", result: tsxvWarrant },
      ],
      { exchangeQualified: true },
    );
    expect(multiRows.map((row) => row.symbol)).toEqual(["TLT:TSXV", "TLT.WT:TSXV"]);

    // Bare query with US + non-US listings keeps US bare and qualifies non-US.
    const bare = await searchCandidatesForCli({
      query: "TLT",
      tickers: [],
      dataProvider: createTestDataProvider({ search: async () => [usEtf, tsxv] }),
    });
    expect(searchCandidateRows(bare).map((row) => row.symbol)).toEqual(["TLT", "TLT:TSXV"]);

    // US exchange-qualified query stays bare since bare symbols resolve to the US listing.
    const usQualified = await searchCandidatesForCli({
      query: "TLT:NASDAQ",
      tickers: [],
      dataProvider: createTestDataProvider({ search: async () => [usEtf] }),
    });
    expect(searchCandidateRows(usQualified, { exchangeQualified: true }).map((row) => row.symbol)).toEqual(["TLT"]);

    // Round-trip: feeding the emitted TLT:TSXV search symbol back into quote resolution resolves the Canadian listing.
    const emittedSymbol = searchCandidateRows(dotV, { exchangeQualified: true })[0]!.symbol;
    expect(emittedSymbol).toBe("TLT:TSXV");
    const quoteCalls: Array<{ symbol: string; exchange: string }> = [];
    const quoteProvider = createTestDataProvider({
      getQuote: async (symbol, exchange) => {
        quoteCalls.push({ symbol, exchange });
        if ((symbol === "TLT:TSXV" || symbol === "TLT") && exchange === "TSXV") {
          return {
            symbol: "TLT", name: "Theralase Technologies Inc.", price: 0.255, currency: "CAD",
            change: 0, changePercent: 0, lastUpdated: Date.parse("2026-12-04T21:00:00Z"),
            exchangeName: "TSXV", listingExchangeName: "TSXV",
          };
        }
        return {
          symbol: "TLT", name: "20+ Year Treasury Bond ETF", price: 87.9, currency: "USD",
          change: 0, changePercent: 0, lastUpdated: Date.parse("2026-12-04T21:00:00Z"),
          exchangeName: "NASDAQ", listingExchangeName: "NASDAQ",
        };
      },
    });
    const emptyStore = { loadTicker: async () => null, loadAllTickers: async () => [] };
    const resolvedCanadian = await resolveCliListing(emittedSymbol, null, { store: emptyStore, dataProvider: quoteProvider });
    expect(resolvedCanadian.symbol).toBe("TLT");
    expect(resolvedCanadian.exchange).toBe("TSXV");
    const canadianQuote = await loadListingQuoteAnswer(quoteProvider, resolvedCanadian);
    expect(canadianQuote.quote?.currency).toBe("CAD");
    expect(canadianQuote.quote?.listingExchangeName).toBe("TSXV");
    expect(quoteCalls[0]).toEqual({ symbol: "TLT:TSXV", exchange: "TSXV" });

    const resolvedUs = await resolveCliListing("TLT", null, { store: emptyStore, dataProvider: quoteProvider });
    const usQuote = await loadListingQuoteAnswer(quoteProvider, resolvedUs);
    expect(usQuote.quote?.currency).toBe("USD");
    expect(usQuote.quote?.listingExchangeName).toBe("NASDAQ");
  });

  test("explicit-venue CLI search separates off-venue alternatives from matches in text and JSON output", async () => {
    const tencent = {
      providerId: "test", symbol: "0700", name: "Tencent Holdings Limited", exchange: "HKEX", type: "Common Stock", currency: "HKD",
      homeListing: true, searchAliases: ["腾讯控股"],
    };
    const bocHk = {
      providerId: "test", symbol: "3988", name: "Bank of China Limited", exchange: "HKEX", type: "Common Stock", currency: "HKD",
      searchAliases: ["中国银行"],
    };
    const tencentOtc = {
      providerId: "test", symbol: "TCEHY", name: "Tencent Holdings Limited", exchange: "OTC", type: "Common Stock", currency: "USD",
      searchAliases: ["腾讯控股"],
    };
    const spyArca = { providerId: "test", symbol: "SPY", name: "SPDR S&P 500 ETF Trust", exchange: "ARCA", type: "ETF", currency: "USD" };
    const spyAsx = { providerId: "test", symbol: "SPY", name: "SPDR S&P 500 ETF Trust", exchange: "ASX", type: "ETF", currency: "AUD" };
    const qqqNasdaq = { providerId: "test", symbol: "QQQ", name: "Invesco QQQ Trust", exchange: "NASDAQ", type: "ETF", currency: "USD" };
    const qqqByma = { providerId: "test", symbol: "QQQ", name: "Invesco QQQ Trust", exchange: "BYMA", type: "ETF", currency: "ARS" };
    const arkkBats = { providerId: "test", symbol: "ARKK", name: "ARK Innovation ETF", exchange: "BATS", type: "ETF", currency: "USD" };
    const arkkKuwait = { providerId: "test", symbol: "ARKK", name: "Arkan Al-Kuwait Real Estate", exchange: "KUWAIT", type: "Common Stock", currency: "KWD" };
    const brkNyse = { providerId: "test", symbol: "BRK.B", name: "Berkshire Hathaway Inc.", exchange: "NYSE", type: "Common Stock", currency: "USD" };
    const bocSh = {
      providerId: "test", symbol: "601988", name: "Bank of China Limited", exchange: "SSE", type: "Common Stock", currency: "CNY",
      homeListing: true, searchAliases: ["中国银行", "中国银行:HKEX"],
    };
    const csi300 = {
      providerId: "test", symbol: "510300", name: "Huatai-PB CSI 300 ETF", exchange: "SSE", type: "ETF", currency: "CNY",
    };
    const appleUs = {
      providerId: "test", symbol: "AAPL", name: "Apple Inc.", exchange: "NASDAQ", type: "Common Stock", currency: "USD",
      homeListing: true, popularity: 1000,
    };
    const appleLse = {
      providerId: "test", symbol: "0R2V", name: "Apple Inc.", exchange: "LSE", type: "Common Stock", currency: "USD",
      popularity: 10,
    };
    const dataProvider = createTestDataProvider({
      search: async (query) => {
        if (query.includes("腾讯控股")) return [tencent, tencentOtc];
        if (query.toUpperCase().startsWith("SPY")) return [spyArca, spyAsx];
        if (query.toUpperCase().startsWith("QQQ")) return [qqqNasdaq, qqqByma];
        if (query.toUpperCase().startsWith("ARKK")) return [arkkKuwait, arkkBats];
        if (query.toUpperCase().startsWith("BRK.B")) return [brkNyse];
        if (query.includes("中国银行")) return [bocSh, bocHk];
        if (query.includes("510300")) return [csi300];
        if (query.toLowerCase().includes("apple")) return [appleUs, appleLse];
        return [];
      },
    });
    const runJson = async (query: string) => {
      process.exitCode = 0;
      const { context, printed } = createTestCliContext({ dataProvider });
      await searchCommand(query, context);
      return { printed: printed[0]!.result, exitCode: process.exitCode };
    };

    const tencentNyse = await runJson("腾讯控股:NYSE");
    expect(tencentNyse.exitCode).toBe(1);
    expect(tencentNyse.printed.data).toEqual([]);
    expect(tencentNyse.printed.warnings).toContain("No listing on NYSE.");
    expect(tencentNyse.printed.metadata).toMatchObject({
      query: "腾讯控股:NYSE",
      requestedExchange: "NYSE",
      otherVenues: expect.arrayContaining([
        expect.objectContaining({ category: "Other Venues", symbol: "0700:HKEX", exchange: "HKEX" }),
        expect.objectContaining({ category: "Other Venues", symbol: "TCEHY", exchange: "OTC" }),
      ]),
    });
    const tencentCandidates = await searchCandidatesForCli({ query: "腾讯控股:NYSE", tickers: [], dataProvider });
    const tencentText = buildSearchReport({ query: "腾讯控股:NYSE", candidates: tencentCandidates });
    expect(tencentText).toContain("No listing on NYSE.");
    expect(tencentText).toContain("Other Venues");
    expect(tencentText).toContain("0700:HKEX");
    expect(tencentText).not.toContain("Primary Listing");

    const bocHkex = await runJson("中国银行:HKEX");
    expect(bocHkex.exitCode).toBe(0);
    expect(bocHkex.printed.data).toEqual([expect.objectContaining({ category: "Primary Listing", symbol: "3988:HKEX", exchange: "HKEX" })]);
    expect(bocHkex.printed.metadata).toMatchObject({
      requestedExchange: "HKEX",
      otherVenues: [expect.objectContaining({ category: "Other Venues", symbol: "601988:SSE", exchange: "SSE" })],
    });
    const bocCandidates = await searchCandidatesForCli({ query: "中国银行:HKEX", tickers: [], dataProvider });
    const bocText = buildSearchReport({ query: "中国银行:HKEX", candidates: bocCandidates });
    expect(bocText.indexOf("3988:HKEX")).toBeGreaterThan(-1);
    expect(bocText.indexOf("Other Venues")).toBeGreaterThan(bocText.indexOf("3988:HKEX"));
    expect(bocText.indexOf("601988:SSE")).toBeGreaterThan(bocText.indexOf("Other Venues"));

    const csiHkex = await runJson("510300:HKEX");
    expect(csiHkex.exitCode).toBe(1);
    expect(csiHkex.printed.data).toEqual([]);
    expect(csiHkex.printed.warnings).toContain("No listing on HKEX.");

    const csiSse = await runJson("510300:SSE");
    expect(csiSse.exitCode).toBe(0);
    expect(csiSse.printed.data).toEqual([expect.objectContaining({ symbol: "510300:SSE", exchange: "SSE" })]);

    const appleLondon = await runJson("Apple:LSE");
    expect(appleLondon.exitCode).toBe(0);
    expect(appleLondon.printed.data).toEqual([expect.objectContaining({ symbol: "0R2V:LSE", exchange: "LSE" })]);
    expect(appleLondon.printed.metadata).toMatchObject({
      otherVenues: [expect.objectContaining({ symbol: "AAPL", exchange: "NASDAQ" })],
    });

    const bareTencent = await runJson("腾讯控股");
    expect(bareTencent.exitCode).toBe(0);
    expect(bareTencent.printed.data[0]).toEqual(expect.objectContaining({ symbol: "0700:HKEX", exchange: "HKEX" }));

    for (const [query, symbol, exchange, otherExchange] of [
      ["SPY:NYSE", "SPY", "ARCA", "ASX"],
      ["SPY:AMEX", "SPY", "ARCA", "ASX"],
      ["QQQ:NYSE", "QQQ", "NASDAQ", "BYMA"],
      ["ARKK:NYSE", "ARKK", "BATS", "KUWAIT"],
      ["BRK.B:NYSE", "BRK.B", "NYSE", null],
    ] as const) {
      const result = await runJson(query);
      expect(result.exitCode, query).toBe(0);
      expect(result.printed.data, query).toEqual([expect.objectContaining({ symbol, exchange })]);
      if (otherExchange) {
        expect(result.printed.metadata, query).toMatchObject({
          otherVenues: [expect.objectContaining({ category: "Other Venues", exchange: otherExchange })],
        });
      }
    }
  });
});
