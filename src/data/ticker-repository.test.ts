import { getLanguage, setLanguage } from "../i18n";
import { collectionListingName, loadCollectionNames, withCustomListingName } from "../tickers/collection-names";
import { createTestQuote } from "../test-support/data-provider";
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { createTestTicker } from "../test-support/ticker";
import { AppPersistence } from "./app-persistence";
import { TickerRepository } from "./ticker-repository";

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

test("a collection stores exchange names separately and personal labels survive fresh quotes and reopening", async () => {
  const dir = await mkdtemp(join(tmpdir(), "listing-names-"));
  tempDirs.push(dir);
  const path = join(dir, "tickers.db");
  const previous = getLanguage();
  let persistence = new AppPersistence(path);
  try {
    const store = new TickerRepository(persistence.tickers);
    const tencent = createTestTicker("00700.HK", "Tencent Holdings Limited", {
      exchange: "HKEX", currency: "HKD", portfolios: ["main"], watchlists: ["watchlist"], custom: { note: "keep" },
    });
    const yuan = createTestTicker("80700:XHKG", "Tencent", { exchange: "HKEX", currency: "CNY", portfolios: ["main"] });
    const fund = createTestTicker("510300.SS", "CSI 300", { exchange: "SSE", assetCategory: "ETF", currency: "CNY", watchlists: ["watchlist"] });
    await store.saveTickers([withCustomListingName(tencent, "我的核心仓"), yuan, fund]);
    persistence.close();
    persistence = new AppPersistence(path);
    const reopened = new TickerRepository(persistence.tickers);
    const saved = (await reopened.loadTicker("00700.HK"))!;
    expect(saved.metadata).toMatchObject({ name: "Tencent Holdings Limited", chineseName: { key: "0700:HKEX", cn: "腾讯控股" } });
    const fresh = createTestQuote({ symbol: "0700", currency: "HKD", exchangeName: "HKEX", name: "Tencent Holdings" });
    setLanguage("en");
    expect(collectionListingName(saved, fresh)).toBe("我的核心仓");
    const routed = { metadata: { ...saved.metadata, exchange: "SMART" } };
    expect(collectionListingName(routed)).toBe("我的核心仓");
    expect(collectionListingName({ metadata: { ...routed.metadata, ticker: "80700.HK", currency: "CNY" } })).not.toBe("我的核心仓");
    const automatic = withCustomListingName(saved, "");
    expect(automatic.metadata.custom).toEqual({ note: "keep" });
    expect(collectionListingName(automatic, fresh)).toBe("Tencent Holdings");
    expect(collectionListingName(automatic, { ...fresh, symbol: "80700", name: "Other line" })).toBe("Tencent Holdings Limited");
    setLanguage("zh-CN");
    expect(collectionListingName(saved, fresh)).toBe("我的核心仓");
    expect(collectionListingName(automatic)).toBe("腾讯控股");
    expect(collectionListingName(automatic, { ...fresh, name: "新名称" })).toBe("新名称");
    expect(collectionListingName((await reopened.loadTicker("80700:XHKG"))!)).toBe("腾讯控股-R");
    expect(collectionListingName((await reopened.loadTicker("510300.SS"))!)).toBe("沪深300ETF华泰柏瑞");
    const legacy = createTestTicker("600519.SH", "Kweichow Moutai", { exchange: "SSE", currency: "CNY" });
    await loadCollectionNames([legacy]);
    expect(collectionListingName(legacy)).toBe("贵州茅台");
    expect(collectionListingName({ metadata: { ...legacy.metadata, assetCategory: "INDEX" } })).toBe("Kweichow Moutai");
    expect(collectionListingName({ metadata: { ...legacy.metadata, exchange: "NYSE" } })).toBe("Kweichow Moutai");
    setLanguage("zh-TW");
    expect(collectionListingName(automatic)).toBe("騰訊控股");
    expect(collectionListingName({ metadata: { ...saved.metadata, exchange: "NYSE", ticker: "0700" } })).toBe("Tencent Holdings Limited");
  } finally {
    setLanguage(previous);
    persistence.close();
  }
});
