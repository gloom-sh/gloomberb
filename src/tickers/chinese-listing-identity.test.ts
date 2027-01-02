import { createTestTicker } from "../test-support/ticker";
import { describe, expect, test } from "bun:test";
import {
  chineseStockName,
  isCompleteLocalListingName,
  recheckFundAlternative,
  resolveChineseListingIdentity,
  type FundAlternative,
  type ChineseListingSearch,
} from "./chinese-listing-identity";
import {
  attachListingIndex,
  savedStockDisplay,
  isShippedListing,
  knownListings,
  resetListingIndexForTests,
  subscribeListingIndex,
} from "./search/listing-index";
import { readListingNames, type FundListing } from "./search/listing-names";

const noRelatedListings: ChineseListingSearch = async () => [];

async function listingKeys(query: string, search: ChineseListingSearch = noRelatedListings) {
  const result = await resolveChineseListingIdentity(query, { search });
  expect(result.kind, query).toBe("resolved");
  return result.kind === "resolved"
    ? result.listings.map((listing) => `${listing.key}/${listing.currency}`)
    : [];
}

describe("Chinese listing identity", () => {
  test("stock display names require the same code, venue, currency and type", async () => {
    const stock = { name: "Original", exchange: "XSHG", currency: "CNY", type: "Common Stock" };
    expect(await chineseStockName("600519", stock)).toBe("贵州茅台");
    const provider = { ...stock, type: "EQUITY" };
    expect(await chineseStockName("600519", provider)).toBe("贵州茅台");
    expect(await chineseStockName("510300", provider)).toBeUndefined();
    expect(await chineseStockName("000001", provider)).toBeUndefined();
    expect(await chineseStockName("600519", { ...provider, exchange: "XSHE" })).toBeUndefined();
    expect(await chineseStockName("000001", stock)).toBeUndefined();
    expect(await chineseStockName("000001", { ...stock, exchange: "XSHE" })).toBe("平安银行");
    const hk = { ...stock, exchange: "XHKG", currency: "HKD" };
    expect(await chineseStockName("0700", hk)).toBe("腾讯控股");
    expect(await chineseStockName("80700", hk)).toBeUndefined();
    expect(await chineseStockName("80700", { ...hk, currency: "CNY" })).toBe("腾讯控股-R");
    expect(await chineseStockName("00700", hk)).toBeUndefined();
    for (const change of [{ currency: "USD" }, { currency: undefined }, { type: "OPT" }, { exchange: "SMART" }]) {
      expect(await chineseStockName("600519", { ...stock, ...change })).toBeUndefined();
    }
    expect(await chineseStockName("510300", stock)).toBeUndefined();
  });

  test("shipped listing verification accepts matching cloud search answers and rejects renamed or non-cloud rows", async () => {
    resetListingIndexForTests();
    let resolveLoaded!: () => void;
    const loaded = new Promise<void>((resolve) => { resolveLoaded = resolve; });
    const unsubscribe = subscribeListingIndex(() => {
      if (knownListings("600519").length > 0) resolveLoaded();
    });
    const detach = attachListingIndex({
      pluginState: { get: () => null, set: () => {} },
      writable: false,
    });
    try {
      if (knownListings("600519").length === 0) await loaded;
      const [bundled] = knownListings("600519");
      expect(bundled).toBeDefined();

      // A picker opened without typing has no live name. Compare only with the shipped row for this venue.
      const { metadata } = createTestTicker("600036:XSHG", "China Merchants Bank", { exchange: "SSE", currency: "CNY", assetCategory: "EQUITY" });
      expect(savedStockDisplay(metadata)?.symbol).toBe("600036");
      for (const name of ["China Merchants Bank Inc.", "China Merchants", "我的招行", "Research"]) {
        expect(savedStockDisplay({ ...metadata, name })).toBeUndefined();
      }
      expect(savedStockDisplay({ ...metadata, currency: "USD" })).toBeUndefined();
      expect(savedStockDisplay({ ...metadata, exchange: "SZSE" })).toBeUndefined();
      expect(savedStockDisplay({ ...metadata, assetCategory: "INDEX" })).toBeUndefined();
      expect(savedStockDisplay(metadata, knownListings("600036")[0])).toBeUndefined();

      expect(isShippedListing(bundled!)).toBe(true);
      expect(isShippedListing({ ...bundled!, exchange: "XSHG" })).toBe(true);
      expect(isShippedListing({ ...bundled!, name: "Renamed Company Ltd." })).toBe(false);
      expect(isShippedListing({ ...bundled!, currency: "USD" })).toBe(false);
      expect(isShippedListing({ ...bundled!, exchange: "SZSE" })).toBe(false);
      expect(isShippedListing({ ...bundled!, providerId: "ibkr" })).toBe(false);
    } finally {
      unsubscribe();
      detach();
      resetListingIndexForTests();
    }
  });

  test("resolves official mainland, A/H and dual-counter listings from the local directories", async () => {
    const cases = [
      ["贵州茅台", ["600519:SSE/CNY"]],
      ["宁德时代", ["300750:SZSE/CNY", "3750:HKEX/HKD"]],
      ["中国平安", ["601318:SSE/CNY", "2318:HKEX/HKD", "82318:HKEX/CNY"]],
      ["招商银行", ["600036:SSE/CNY", "3968:HKEX/HKD"]],
      ["中国银行", ["601988:SSE/CNY", "3988:HKEX/HKD"]],
      ["腾讯控股", ["0700:HKEX/HKD", "80700:HKEX/CNY"]],
      ["腾讯控股-R", ["80700:HKEX/CNY"]],
      ["0700", ["0700:HKEX/HKD"]],
      ["80700", ["80700:HKEX/CNY"]],
      ["中国银行:HKEX", ["3988:HKEX/HKD"]],
      ["腾讯控股:HKEX", ["0700:HKEX/HKD", "80700:HKEX/CNY"]],
      ["沪深300ETF嘉实", ["159919:SZSE/CNY"]],
      ["恒生ETF华夏", ["513660:SSE/CNY", "159920:SZSE/CNY"]],
    ] as const;
    for (const [query, expected] of cases) expect(await listingKeys(query), query).toEqual(expected);
  });

  test("only the matching local ETF row can explain a name, even in an exact result set", async () => {
    const fund = {
      key: "510300:SSE", code: "510300", exchange: "SSE", type: "ETF",
      name: "沪深300ETF华泰柏瑞", shortName: "300ETF", manager: "",
    } as const;
    const reasons: string[] = [];
    const collect = (key: string, match: { source: string; name: string }) => {
      reasons.push(`${key}/${match.source}/${match.name}`);
    };
    for (const row of [
      { ...fund, exchange: "SZSE" as const }, { ...fund, code: "510301" },
      { ...fund, currency: "USD" }, { ...fund, name: "另一只基金" },
      { ...fund, type: "INDEX" as const }, { ...fund, shortName: "其他简称" },
    ]) {
      await resolveChineseListingIdentity("300ETF", {
        readNames: async () => ({ exact: true, listings: [row] }),
        onFundNameMatch: collect,
      });
    }
    await resolveChineseListingIdentity("沪深300ETF", {
      readNames: async () => ({ exact: true, listings: [fund] }),
      onFundNameMatch: collect,
    });
    expect(reasons).toEqual([]);

    const result = await resolveChineseListingIdentity("３００etf", {
      readNames: async () => ({ exact: true, listings: [fund] }),
      search: async () => [
        { ...fund, companyId: "same" },
        { ...fund, key: "159919:SZSE", code: "159919", exchange: "SZSE", companyId: "same" },
      ],
      onFundNameMatch: collect,
    });
    expect(result.kind === "resolved" && result.listings.map(row => row.key)).toEqual(["510300:SSE", "159919:SZSE"]);
    expect(reasons).toEqual(["510300:SSE/short/300ETF"]);
  });

  test("offers only verified local ETF rows in lookup order without changing the exact identity", async () => {
    const matches = await readListingNames("沪深300ETF", { required: true });
    const funds = matches!.listings.filter((row): row is FundListing => "type" in row && row.type === "ETF");
    const target = funds.find(row => row.key === "510300:SSE")!;
    const other = funds.find(row => row.key === "159919:SZSE")!;
    const shanghai = funds.find(row => row.exchange === "SSE" && row.key !== target.key)!;
    const wrongCurrency = { ...other, currency: "HKD" };
    const invalid = [
      { ...other, manager: "" }, { ...other, manager: target.manager }, wrongCurrency,
      { ...other, name: target.name }, { ...other, code: target.code },
      { ...other, exchange: "SSE" as const }, { ...other, type: "INDEX" as const },
    ];
    let reads = 0;
    const choices: FundAlternative[] = [];
    const identity = await resolveChineseListingIdentity("沪深300ETF", {
      readNames: async () => {
        reads++;
        return { exact: false, listings: [...invalid, shanghai, target, other, shanghai] };
      },
      onFundAlternatives: rows => choices.push(...rows),
    });
    expect(reads).toBe(1);
    expect(identity).toEqual(await resolveChineseListingIdentity(target.key));
    expect(choices.map(row => row.listing.key)).toEqual([shanghai.key, other.key]);
    expect(choices[1]!.manager).toBe(other.manager);

    for (const [query, anchor] of [
      ["沪深300ETF:SSE", target], ["沪深300ETF:SZSE", target],
      ["沪深300ETF", { ...target, manager: other.manager }],
    ] as const) {
      await resolveChineseListingIdentity(query, {
        readNames: async () => ({ exact: false, listings: [anchor, ...invalid, other] }),
        onFundAlternatives: () => { throw new Error("unverified alternative"); },
      });
    }
  });

  test("rechecks the full local ETF key and rejects changed listing or manager evidence", async () => {
    const choices: FundAlternative[] = [];
    await resolveChineseListingIdentity("沪深300ETF", { onFundAlternatives: rows => choices.push(...rows) });
    expect(choices).toHaveLength(24);
    const choice = choices.find(row => row.listing.key === "159919:SZSE")!;
    expect(await recheckFundAlternative(choice)).toEqual(choice.listing);
    expect(await recheckFundAlternative({ ...choice, manager: "其他管理人" })).toBeNull();
    for (const patch of [
      { key: "159919" }, { key: "159919.SZ" }, { code: "510300" }, { exchange: "SSE" },
      { currency: "HKD" }, { type: "INDEX" }, { name: "沪深300ETF" }, { kind: "equity" as const },
    ]) {
      expect(await recheckFundAlternative({ ...choice, listing: { ...choice.listing, ...patch } })).toBeNull();
    }
  });

  test("keeps a complete fund short name as one listing instead of a fuzzy prefix", async () => {
    expect(await listingKeys("港股分红")).toEqual(["513820:SSE/CNY"]);
    expect(await listingKeys("央企分红")).toEqual(["560070:SSE/CNY"]);
    expect(await isCompleteLocalListingName("港股分红")).toBe(true);
    expect(await isCompleteLocalListingName("央企分红")).toBe(true);
    expect(await isCompleteLocalListingName("港股分红 财报")).toBe(false);

    const prefix = await resolveChineseListingIdentity("恒生");
    expect(prefix).toMatchObject({ kind: "none", security: "恒生" });
  });

  test("market fallback rejects stale fund evidence and keeps only verified suggestions in order", async () => {
    const query = "嘉实沪深300ETF:SZSE";
    const match = (await readListingNames(query))!.listings[0] as FundListing;
    const invalid = [
      { ...match, key: "159300:SZSE" }, { ...match, manager: "其他管理人" },
      { ...match, currency: "USD" }, { ...match, name: "其他基金" },
    ];
    for (const listings of [invalid, [...invalid, match, match]]) {
      const choices: FundAlternative[] = [];
      const identity = await resolveChineseListingIdentity(query, {
        readNames: async () => ({ exact: false, listings }),
        onFundAlternatives: rows => choices.push(...rows),
      });
      expect(identity.kind).toBe("none");
      expect(choices.map(row => row.listing.key)).toEqual(listings === invalid ? [] : ["159919:SZSE"]);
    }
  });

  test("only published ETF names establish identity for Chinese actions", async () => {
    for (const query of ["300ETF", "沪深300ETF", "沪深300ETF华泰柏瑞"]) {
      expect(await isCompleteLocalListingName(query), query).toBe(true);
      expect(await listingKeys(query)).toEqual(["510300:SSE/CNY"]);
    }
    expect(await listingKeys("易方达货币ETF")).toEqual(["511800:SSE/CNY"]);
    for (const query of ["华夏科创50ETF", "华夏恒生ETF", "华夏恒生ETF.SZ", "易方达货币ETF.SZ",
      "华泰柏瑞沪深300ETF", "华夏沪深300ETF", "易方达沪深300ETF", "嘉实沪深300ETF",
      "华夏 沪深３００ＥＴＦ:SSE", "华泰柏瑞沪深300ETF.SH", "沪深300ETF:SZSE"]) {
      expect(await isCompleteLocalListingName(query), query).toBe(false);
      expect((await resolveChineseListingIdentity(query)).kind, query).toBe("none");
    }
  });

  test("supplements a confirmed listing only with evidence of the same issuer, not a shared query alias", async () => {
    const readNames = async (raw: string) => raw === "甲公司"
      ? {
        exact: true,
        listings: [{ code: "600001", exchange: "SSE" as const, key: "600001:SSE", name: "甲公司" }],
      }
      : null;
    const result = await resolveChineseListingIdentity("甲公司", {
      readNames,
      search: async () => [
        { key: "600001:SSE", code: "600001", exchange: "SSE", name: "Alpha Limited" },
        { key: "90001:HKEX", code: "90001", exchange: "HKEX", name: "Alpha Limited", currency: "HKD" },
        { key: "90002:HKEX", code: "90002", exchange: "HKEX", name: "Alpha Electronics", currency: "HKD" },
        { key: "90003:HKEX", code: "90003", exchange: "HKEX", name: "Beta Limited", currency: "HKD" },
      ],
    });
    expect(result.kind).toBe("resolved");
    if (result.kind === "resolved") {
      expect(result.listings.map((listing) => listing.key)).toEqual(["600001:SSE", "90001:HKEX"]);
    }
  });

  test("keeps local verified listings when the optional related-listing lookup is offline", async () => {
    const result = await resolveChineseListingIdentity("贵州茅台", {
      search: async () => {
        throw new Error("offline");
      },
    });
    expect(result.kind).toBe("resolved");
    if (result.kind === "resolved") expect(result.listings.map((listing) => listing.key)).toEqual(["600519:SSE"]);
  });

  test("never falls back to another venue for an explicit venue conflict", async () => {
    expect(await resolveChineseListingIdentity("贵州茅台:HKEX", { search: noRelatedListings })).toEqual({
      kind: "none",
      venue: "HKEX",
      security: "贵州茅台",
    });
    expect(await resolveChineseListingIdentity("600519:HKEX", { search: noRelatedListings })).toEqual({
      kind: "none",
      venue: "HKEX",
      security: "600519",
    });
  });
});
