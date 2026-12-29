import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createTestTicker } from "../test-support/ticker";
import type { TickerPosition } from "../types/ticker";
import { AppPersistence } from "./app-persistence";
import { JsonTickerRepository } from "./json-ticker-repository";
import { TickerRepository } from "./ticker-repository";
import { TickerStore } from "./ticker-store";
import { createSqliteAccess } from "./sqlite/access";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("ticker rows shared with another program", () => {
  test("the app saving its copy of a row keeps what a command changed in it since", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      // Two programs on one profile: the app, and a `gloom watchlist add` beside it.
      const app = new TickerRepository(persistence.tickers);
      const command = new TickerRepository(persistence.tickers);
      await app.saveTicker(createTestTicker("Z74", "Singtel", { exchange: "SGX", watchlists: ["watchlist"] }));
      const [appCopy] = await app.loadAllTickers();
      const [commandCopy] = await command.loadAllTickers();

      await command.saveTicker({ metadata: { ...commandCopy!.metadata, watchlists: ["watchlist", "cli"] } });
      await app.saveTicker({ metadata: { ...appCopy!.metadata, portfolios: ["main"] } });
      expect((await command.loadTicker("Z74"))!.metadata).toMatchObject({ watchlists: ["watchlist", "cli"], portfolios: ["main"] });

      // Saved again from the same copy, which never read the command's change, the row still keeps it.
      await app.saveTicker({ metadata: { ...appCopy!.metadata, portfolios: ["main"], tags: ["core"] } });
      expect((await command.loadTicker("Z74"))!.metadata).toMatchObject({ watchlists: ["watchlist", "cli"], portfolios: ["main"], tags: ["core"] });
    } finally {
      persistence.close();
    }
  });

  test("lots keep their order, and an edit to one portfolio's keeps another's, beside lots in none", async () => {
    const lot = (portfolio: string | undefined, shares: number) => ({ portfolio, shares, avgCost: 1, broker: "manual" }) as TickerPosition;
    const start = [lot("p", 1), lot("q", 1), lot(undefined, 1), lot("p", 2)];
    const swapped = [start[1]!, start[0]!, ...start.slice(2)];
    // Each side's lots, and what is left of both.
    const cases: Array<[mine: TickerPosition[], theirs: TickerPosition[], merged: TickerPosition[]]> = [
      [start, start, start],
      [start.with(0, lot("p", 9)), start.with(1, lot("q", 8)), start.with(0, lot("p", 9)).with(1, lot("q", 8))],
      [start.with(1, lot("q", 8)), start.with(2, lot(undefined, 7)), start.with(1, lot("q", 8)).with(2, lot(undefined, 7))],
      [start.with(0, lot("p", 9)), start.with(3, lot("p", 5)), start.with(0, lot("p", 9))],
      [start.with(0, lot("p", 9)), start.toSpliced(2, 0, lot("q", 3)), start.with(0, lot("p", 9)).toSpliced(2, 0, lot("q", 3))],
      [[...start, lot("r", 4)], start.toSpliced(1, 1), [...start.toSpliced(1, 1), lot("r", 4)]],
      [swapped, start.with(3, lot("p", 5)), swapped.with(3, lot("p", 5))],
    ];
    for (const [index, [mine, theirs, merged]] of cases.entries()) {
      const persistence = new AppPersistence(":memory:");
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value); },
        removeItem: (key: string) => { values.delete(key); },
      };
      try {
        for (const [backend, open] of Object.entries({
          sqlite: () => new TickerRepository(persistence.tickers), browser: () => new JsonTickerRepository(storage),
        })) {
          const [app, other] = [open(), open()];
          await app.saveTicker(createTestTicker("Z74", "Singtel", { positions: start }));
          const { metadata } = (await app.loadTicker("Z74"))!;
          await other.loadTicker("Z74");
          await other.saveTicker({ metadata: { ...metadata, watchlists: ["theirs"], positions: theirs } });
          await app.saveTicker({ metadata: { ...metadata, tags: ["mine"], positions: mine } });
          const saved = (await open().loadTicker("Z74"))!.metadata;
          const drawn = (lots: TickerPosition[]) => lots.map(({ portfolio, shares }) => `${portfolio || "none"} ${shares}`);
          expect({ index, backend, lots: drawn(saved.positions) }).toEqual({ index, backend, lots: drawn(merged) });
          expect(saved).toMatchObject({ watchlists: ["theirs"], tags: ["mine"] });
        }
      } finally {
        persistence.close();
      }
    }
  });

  test.each(["{", "[]", "5", JSON.stringify({ ticker: "Z74", positions: "none" })])("a stored row that cannot be read is named and never written over: %s", async (damaged) => {
    const persistence = new AppPersistence(":memory:");
    const values = new Map<string, string>();
    try {
      const { db } = persistence.tickers as unknown as { db: Database };
      const stores = {
        sqlite: {
          open: () => new TickerRepository(persistence.tickers),
          damage: () => { db.query("UPDATE tickers SET metadata = ? WHERE symbol = 'Z74'").run(damaged); },
          stored: () => db.query<{ metadata: string }, []>("SELECT metadata FROM tickers WHERE symbol = 'Z74'").get()?.metadata,
        },
        browser: {
          open: () => new JsonTickerRepository({ getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }, removeItem: (key) => { values.delete(key); } }),
          damage: () => {
            const [[key, text]] = [...values] as [[string, string]];
            // A browser keeps every row in one document: text that is no JSON would damage them all.
            values.set(key, JSON.stringify({ ...JSON.parse(text), Z74: damaged === "{" ? damaged : JSON.parse(damaged) }));
          },
          stored: () => JSON.stringify(JSON.parse([...values.values()][0]!).Z74),
        },
      };
      for (const { open, damage, stored } of Object.values(stores)) {
        const before = open();
        for (const symbol of ["AAPL", "Z74"]) await before.saveTicker(createTestTicker(symbol));
        expect(await before.storedTickers()).toEqual({ symbols: ["AAPL", "Z74"], unread: {} });
        damage();
        const left = stored();
        const app = open();
        // Not read yet is no damage.
        expect(Object.keys((await app.storedTickers()).unread)).toEqual(["Z74"]);
        expect((await app.loadAllTickers()).map(({ metadata }) => metadata.ticker)).toEqual(["AAPL"]);
        expect(await app.storedTickers()).toEqual({ symbols: ["AAPL", "Z74"], unread: { Z74: left! } });
        await app.saveTicker(createTestTicker("Z74")).then(() => { throw new Error("written over"); }, (error: Error) => (
          expect(error.message).toContain("could not be read")
        ));
        await app.saveTicker(createTestTicker("AAPL", "Apple"));
        expect(stored()).toEqual(left);
        expect(app.takeRowsDeletedElsewhere()).toEqual([]);
        await app.deleteTicker("Z74");
        expect(await app.storedTickers()).toEqual({ symbols: ["AAPL"], unread: {} });
      }
    } finally {
      persistence.close();
    }
  });

  test("a batch saves every ticker but the one whose stored row cannot be read, or none when they go together", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      const { db } = persistence.tickers as unknown as { db: Database };
      await new TickerRepository(persistence.tickers).saveTicker(createTestTicker("Z74"));
      db.query("UPDATE tickers SET metadata = '{' WHERE symbol = 'Z74'").run();
      const command = new TickerRepository(persistence.tickers);
      const rows = ["AAPL", "Z74", "MSFT"].map((symbol) => createTestTicker(symbol));
      const refusal = (save: Promise<void>) => save.then(() => null, ({ message }: Error) => message);
      expect(await refusal(command.saveTickers(rows, { together: true }))).toContain("Z74 could not be read");
      expect((await command.storedTickers()).symbols).toEqual(["Z74"]);
      expect(await refusal(command.saveTickers(rows))).toContain("Z74 could not be read");
      expect(await command.storedTickers()).toEqual({ symbols: ["AAPL", "MSFT", "Z74"], unread: { Z74: "{" } });
      expect(await refusal(command.saveTickers([rows[0]!, rows[2]!]))).toBeNull();
    } finally {
      persistence.close();
    }
  });

  test("a row another program deletes stays deleted when the app saves its copy, until the app has taken in that it is gone", async () => {
    const persistence = new AppPersistence(":memory:");
    try {
      // The terminal app, and the desktop app beside it removing a broker profile's rows.
      const app = new TickerRepository(persistence.tickers);
      const other = new TickerRepository(persistence.tickers);
      await app.saveTicker(createTestTicker("Z74", "Singtel", { exchange: "SGX", watchlists: ["watchlist"] }));
      const [appCopy] = await app.loadAllTickers();
      await other.loadAllTickers();
      await other.deleteTicker("Z74");

      // Its copy saved unchanged, or changed: the row it holds is gone, and comes back neither way.
      await app.saveTicker(appCopy!);
      await app.saveTicker({ metadata: { ...appCopy!.metadata, tags: ["core"] } });
      expect(await other.loadTicker("Z74")).toBeNull();

      // A read of every row finds it gone and still holds the copy: a save of it stays dropped.
      expect(await app.loadAllTickers()).toEqual([]);
      await app.saveTicker(appCopy!);
      expect(await other.loadTicker("Z74")).toBeNull();
      // Once the app has taken that in, adding the ticker again is a new row.
      expect(app.takeRowsDeletedElsewhere()).toEqual(["Z74"]);
      expect(app.takeRowsDeletedElsewhere()).toEqual([]);
      await app.saveTicker(createTestTicker("Z74", "Singtel", { exchange: "SGX", portfolios: ["main"] }));
      expect((await other.loadTicker("Z74"))!.metadata).toMatchObject({ portfolios: ["main"], watchlists: [] });
    } finally {
      persistence.close();
    }
  });

  test("verification follows coalesced saves and deletes through a checkpoint hold", async () => {
    const persistence = new AppPersistence(":memory:");
    const db = persistence.database.connection;
    let held = false;
    const access = createSqliteAccess(db, { interactive: true, holdCommits: () => held });
    const app = new TickerRepository(new TickerStore(db, access));
    try {
      const row = createTestTicker("AAPL", "Apple", { portfolios: ["main"] });
      await app.saveTicker(row);
      held = true;
      await app.saveTicker({ metadata: { ...row.metadata, tags: ["preview"] } });
      const snapshot = app.loadAllTickers("snapshot");
      await app.deleteTicker("AAPL");
      await app.saveTicker(createTestTicker("MSFT", "Microsoft"));
      expect((await app.loadAllTickers()).map(item => item.metadata.ticker)).toEqual(["MSFT"]);
      expect(persistence.tickers.getAll().map(item => item.symbol)).toEqual(["AAPL"]);
      held = false;
      access.resume();
      expect((await snapshot).map(item => item.metadata.ticker)).toEqual(["MSFT"]);
      expect(persistence.tickers.getAll().map(item => item.symbol)).toEqual(["MSFT"]);
    } finally {
      access.close();
      persistence.close();
    }
  });

  test("a save held up by another program's lock folds in what that program committed meanwhile", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gloomberb-ticker-lock-"));
    tempDirs.push(dir);
    const path = join(dir, "profile.db");
    const persistence = new AppPersistence(path, { interactive: true });
    const command = new Database(path);
    try {
      const app = new TickerRepository(persistence.tickers);
      await app.saveTicker(createTestTicker("Z74", "Singtel", { exchange: "SGX", watchlists: ["watchlist"] }));
      const [copy] = await app.loadAllTickers();

      // A command holds the database while the app saves: the save waits in the app's queue.
      command.exec("BEGIN IMMEDIATE");
      await app.saveTicker({ metadata: { ...copy!.metadata, portfolios: ["main"] } });
      await app.saveTicker(createTestTicker("D05", "DBS", { exchange: "SGX" }));
      // Several rows in one read include what waits.
      expect((await app.loadTickers(["D05", "NONE", "Z74"])).map(({ metadata }) => [metadata.ticker, metadata.portfolios])).toEqual([["D05", []], ["Z74", ["main"]]]);
      const stored = JSON.parse(command.query<{ metadata: string }, []>("SELECT metadata FROM tickers WHERE symbol = 'Z74'").get()!.metadata);
      command.query("UPDATE tickers SET metadata = ? WHERE symbol = 'Z74'").run(JSON.stringify({ ...stored, watchlists: ["watchlist", "cli"] }));
      command.exec("COMMIT");

      // The queued save lands now, and keeps the command's commit beside its own change.
      expect(persistence.database.access.flush()).toBe(true);
      const row = JSON.parse(command.query<{ metadata: string }, []>("SELECT metadata FROM tickers WHERE symbol = 'Z74'").get()!.metadata);
      expect(row).toMatchObject({ watchlists: ["watchlist", "cli"], portfolios: ["main"] });
    } finally {
      command.close();
      persistence.close();
    }
  });
});
