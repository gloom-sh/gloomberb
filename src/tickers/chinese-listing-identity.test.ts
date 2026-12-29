import { describe, expect, test } from "bun:test";
import {
  isCompleteLocalListingName,
  resolveChineseListingIdentity,
  type ChineseListingSearch,
} from "./chinese-listing-identity";

const noRelatedListings: ChineseListingSearch = async () => [];

async function listingKeys(query: string, search: ChineseListingSearch = noRelatedListings) {
  const result = await resolveChineseListingIdentity(query, { search });
  expect(result.kind, query).toBe("resolved");
  return result.kind === "resolved"
    ? result.listings.map((listing) => `${listing.key}/${listing.currency}`)
    : [];
}

describe("Chinese listing identity", () => {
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

  test("keeps a complete fund short name as one listing instead of a fuzzy prefix", async () => {
    expect(await listingKeys("港股分红")).toEqual(["513820:SSE/CNY"]);
    expect(await listingKeys("央企分红")).toEqual(["560070:SSE/CNY"]);
    expect(await isCompleteLocalListingName("港股分红")).toBe(true);
    expect(await isCompleteLocalListingName("央企分红")).toBe(true);
    expect(await isCompleteLocalListingName("港股分红 财报")).toBe(false);

    const prefix = await resolveChineseListingIdentity("恒生");
    expect(prefix).toMatchObject({ kind: "none", security: "恒生" });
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
