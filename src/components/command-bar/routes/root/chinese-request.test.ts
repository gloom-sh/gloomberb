import { includeSavedNames, savedNameMatches } from "./saved-name-choices";
import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { getLanguage, setLanguage, t } from "../../../../i18n";
import { createInitialState } from "../../../../state/app/context";
import { createTestTicker } from "../../../../test-support/ticker";
import { createDefaultConfig } from "../../../../types/config";
import { savedListingsForPreview, verifyCompanyPreview } from "./company-preview";
import { createTestQuote, createTestDataProvider } from "../../../../test-support/data-provider";
import type { PaneTemplateDef } from "../../../../types/plugin";
import { readListingNames, type ListingMatches } from "../../../../tickers/search/listing-names";
import type { CommandBarActionRuntime } from "../../action-runtime";
import type { ResultItem } from "../../list/model";
import { buildSections } from "../../view-model";
import {
  chineseWritePhrase,
  parseChineseRequest,
  parseChineseReadOnlyRequest,
  parseChineseWriteRequest,
  resolveChineseRequest,
  resolveChineseReadOnlyRequest,
  resolveChineseWriteRequest,
  type ChineseReadOnlyActionId,
  type ChineseWriteRequest,
  useChineseRequest,
  type ChineseRequestState,
} from "./chinese-request";
import {
  buildChineseReadOnlyActionItems,
  buildChineseReadOnlyErrorItem,
  chineseRequestRows,
  type ChineseReadOnlyActionTemplate,
} from "./chinese-request-items";
import {
  buildChineseWriteActionItems,
  chineseListingChoice,
  chineseWriteFallbackRows,
  chineseWriteTargetPreview,
  namedAddCandidates,
} from "./chinese-write-items";
import { counterConflictItem } from "../ticker-search/mainland";
import { buildFundChooser, createFundPages, fundPageFor, fundTargetKey } from "./fund-chooser";
import type { QuickAddListing } from "../../../../tickers/collection-listings";

const offlineSearch = async () => [];

test("price requests preserve the named listing and require a separated Chinese security", async () => {
  for (const [query, action, key] of [
    ["图表 贵州茅台", "GP", "600519:SSE"],
    ["贵州茅台 GP", "GP", "600519:SSE"],
    ["HP 腾讯控股-R", "HP", "80700:HKEX"],
    ["上证指数 历史价格", "HP", "000001:SSE"],
    ["平安银行 走势图", "GP", "000001:SZSE"],
  ] as const) {
    const request = parseChineseReadOnlyRequest(query);
    expect(request?.action).toBe(action);
    const answer = await resolveChineseReadOnlyRequest(request!, { search: offlineSearch });
    expect(answer.kind === "resolved" && answer.listings.map(row => row.key)).toEqual([key]);
  }
  for (const query of ["GP AAPL", "0700:HKEX HP", "图表", "历史行情", "贵州茅台图表", "图表 贵州茅台 加入自选"]) {
    expect(parseChineseRequest(query)).toBeNull();
  }
  const history = parseChineseReadOnlyRequest("沪深300ETF 历史行情")!;
  const funds = await resolveChineseReadOnlyRequest(history, { search: offlineSearch });
  expect(funds.kind === "resolved" && funds.listings.map(row => row.key)).toContain("159919:SZSE");
});

function paneTemplate(code: ChineseReadOnlyActionId): PaneTemplateDef {
  return {
    id: `${code.toLowerCase()}-pane`,
    paneId: `${code.toLowerCase()}-pane`,
    label: code,
    description: "",
    shortcut: code === "DISC"
      ? { prefix: code, argKind: "text", argPlaceholder: "market", argOptional: true }
      : { prefix: code, argKind: "ticker", argPlaceholder: "ticker" },
  };
}

function createItemSpy(opened: Array<{ code: string; arg?: string }>) {
  return ((template: PaneTemplateDef, options?: { createOptions?: { arg?: string } }) => {
    const code = template.shortcut?.prefix ?? "";
    const arg = options?.createOptions?.arg;
    return {
      id: `base:${template.id}:${arg ?? ""}`,
      label: template.label,
      detail: "",
      category: "Panes",
      kind: "action",
      right: code,
      shortcutQuery: code,
      action: () => {
        opened.push({ code, ...(arg ? { arg } : {}) });
      },
    };
  }) as CommandBarActionRuntime["createPaneTemplateItem"];
}

function calendarItem(code: string, opened: Array<{ code: string; arg?: string }>): ResultItem {
  return {
    id: `calendar:${code}`,
    label: code,
    detail: "",
    category: "Panes",
    kind: "action",
    right: code,
    shortcutQuery: code,
    action: () => {
      opened.push({ code });
    },
  };
}

async function resolved(query: string) {
  const request = parseChineseReadOnlyRequest(query);
  expect(request, query).not.toBeNull();
  const resolution = await resolveChineseReadOnlyRequest(request!, { search: offlineSearch });
  expect(resolution.kind, query).toBe("resolved");
  if (resolution.kind !== "resolved") throw new Error(`Expected a resolved request for ${query}`);
  return resolution;
}

async function resolvedWrite(query: string) {
  const request = parseChineseWriteRequest(query);
  expect(request, query).not.toBeNull();
  const resolution = await resolveChineseWriteRequest(request!, { search: offlineSearch });
  expect(resolution.kind, query).toBe("resolved");
  if (resolution.kind !== "resolved") throw new Error(`Expected a resolved write request for ${query}`);
  return resolution;
}

describe("Chinese read-only requests", () => {
  test("parses bounded action-first and action-last sentences without claiming extra words", () => {
    expect(parseChineseReadOnlyRequest("贵州茅台 财报")).toMatchObject({
      action: "FA", securityText: "贵州茅台", unseparated: false, keepCalendars: true,
    });
    expect(parseChineseReadOnlyRequest("财报 贵州茅台")).toMatchObject({
      action: "FA", securityText: "贵州茅台", keepCalendars: true,
    });
    expect(parseChineseReadOnlyRequest("贵州茅台的财报")).toMatchObject({
      action: "FA", securityText: "贵州茅台", unseparated: false,
    });
    expect(parseChineseReadOnlyRequest("贵州茅台，公司财报")).toMatchObject({
      action: "FA", securityText: "贵州茅台", keepCalendars: false,
    });
    expect(parseChineseReadOnlyRequest("贵州茅台财报")).toMatchObject({
      action: "FA", securityText: "贵州茅台", unseparated: true,
    });
    expect(parseChineseReadOnlyRequest("财务报表 贵州茅台")).toMatchObject({ action: "FA", securityText: "贵州茅台" });
    expect(parseChineseReadOnlyRequest("分红记录 腾讯控股")).toMatchObject({ action: "DVD", securityText: "腾讯控股" });
    expect(parseChineseReadOnlyRequest("信息披露 中国银行")).toMatchObject({ action: "DISC", securityText: "中国银行" });

    for (const query of [
      "财报", "贵州茅台", "贵州茅台 财报 2026", "贵州茅台 财报 分红", "贵州茅台 煮饭",
      "新闻发布会", "添加自选", "FA 贵州茅台",
    ]) {
      expect(parseChineseReadOnlyRequest(query), query).toBeNull();
    }
  });

  test("resolves verified listings and keeps explicit venue conflicts isolated", async () => {
    for (const query of [
      "贵州茅台 财报", "贵州茅台财报", "财报 贵州茅台", "贵州茅台的财报", "贵州茅台 财务报表", "贵州茅台 公司财报",
    ]) {
      const resolution = await resolved(query);
      expect(resolution.request.action, query).toBe("FA");
      expect(resolution.listings.map((listing) => `${listing.key}/${listing.currency}`), query).toEqual(["600519:SSE/CNY"]);
    }

    expect((await resolved("中国银行 公告")).listings.map((listing) => `${listing.key}/${listing.currency}`))
      .toEqual(["601988:SSE/CNY", "3988:HKEX/HKD"]);
    expect((await resolved("中国银行:HKEX 公告")).listings.map((listing) => listing.key)).toEqual(["3988:HKEX"]);
    expect((await resolved("贵州茅台 公告")).listings.map((listing) => listing.key)).toEqual(["600519:SSE"]);

    const venueConflict = await resolveChineseReadOnlyRequest(parseChineseReadOnlyRequest("贵州茅台:HKEX 财报")!, { search: offlineSearch });
    expect(venueConflict).toMatchObject({ kind: "error", error: { kind: "venue", venue: "HKEX" } });

    const misspelling = await resolveChineseReadOnlyRequest(parseChineseReadOnlyRequest("贵州毛台 财报")!, { search: offlineSearch });
    expect(misspelling).toMatchObject({ kind: "error", error: { kind: "no-listing", security: "贵州毛台" } });
  });

  test.each([
    "加入自选 腾讯控股-R", "添加持仓 不存在证券测试", "加入自选 腾讯控股R",
    "腾讯控股R分红", "公告 腾讯控股R", "腾讯控股R:SSE 财报",
    "腾讯控股财报", "腾讯控股-R公告", "贵州茅台财报",
  ])("a required directory failure offers a disabled retry explanation for %s", async (query) => {
    const result = await resolveChineseRequest(parseChineseRequest(query)!, {
      readNames: async () => { throw new Error("directory unavailable"); },
      search: offlineSearch,
    });
    if (result.kind !== "error") throw new Error("Expected a directory error");
    expect(result.error.kind).toBe("lookup");
    const previous = getLanguage();
    try {
      for (const language of ["zh-CN", "en", "zh-TW"] as const) {
        setLanguage(language);
        const item = buildChineseReadOnlyErrorItem(result);
        expect(item).toMatchObject({ disabled: true, defaultSelectable: false, kind: "info" });
        expect(item.label).toBe(t("Search failed"));
        expect(item.lines?.[0]?.segments[0]?.text).toBe(t("Try again in a moment"));
        expect(item.detail).toBe(t("Try again in a moment"));
      }
    } finally {
      setLanguage(previous);
    }
  });

  test("optional lookup failures retain local counters, venue conflicts and genuine misses", async () => {
    const search = async () => { throw new Error("related listings unavailable"); };
    const resolve = (query: string) => resolveChineseRequest(parseChineseRequest(query)!, { search });
    const dual = await resolve("加入自选 腾讯控股");
    if (dual.kind !== "resolved") throw new Error("Expected both local counters");
    expect(dual.listings.map(row => row.key)).toEqual(["0700:HKEX", "80700:HKEX"]);
    for (const [query, expected] of [
      ["贵州茅台:HKEX 财报", "HKEX"],
      ["添加持仓 不存在证券测试", "不存在证券测试"],
    ] as const) {
      const result = await resolve(query);
      if (result.kind !== "error") throw new Error("Expected an explanation");
      const item = buildChineseReadOnlyErrorItem(result);
      expect(item.label).toContain(expected);
      expect(item.label).not.toContain(t("Search failed"));
      expect(item.disabled).toBe(true);
    }
  });

  test("prefers a complete listing name and defers bare or unseparated action-like words", async () => {
    expect(parseChineseReadOnlyRequest("财报")).toBeNull();
    for (const query of ["财报日历", "港股分红", "央企分红"]) {
      const resolution = await resolveChineseReadOnlyRequest(parseChineseReadOnlyRequest(query)!, { search: offlineSearch });
      expect(resolution.kind, query).toBe("deferred");
    }
    expect((await resolved("港股分红 分红")).listings.map((listing) => listing.key)).toEqual(["513820:SSE"]);

    // A complete published short name used as the security phrase still reaches the requested action.
    const scanned = await resolved("港股分红 财务报表");
    expect(scanned.listings.map((listing) => listing.key)).toEqual(["513820:SSE"]);
  });

  test("an explicit action can flank an exact name containing another action", async () => {
    for (const query of ["财报 港股分红", "港股分红 财报", "财报，港股分红"]) {
      const result = await resolved(query);
      expect(result.request).toMatchObject({ action: "FA", securityText: "港股分红" });
      expect(result.listings.map((listing) => listing.key)).toEqual(["513820:SSE"]);
    }
    for (const query of ["财报 腾讯控股 分红", "财报腾讯控股分红", "财报 分红"]) {
      expect(parseChineseReadOnlyRequest(query), query).toBeNull();
    }
    for (const query of ["财报 腾讯控股分红", "财报腾讯控股 分红"]) {
      const request = parseChineseReadOnlyRequest(query)!;
      expect((await resolveChineseReadOnlyRequest(request, { search: offlineSearch })).kind, query).toBe("deferred");
    }
  });

  test("same-issuer search cannot restore the HKD counter excluded by an explicit RMB name", async () => {
    const search = async () => ["0700", "80700"].map((code) => ({
      code, key: code + ":HKEX", exchange: "HKEX", companyId: "tencent", name: "Tencent Holdings",
      currency: code === "0700" ? "HKD" : "CNY", type: "EQUITY",
    }));
    for (const [query, keys] of [
      ["腾讯控股-R 分红", ["80700:HKEX"]],
      ["腾讯控股 分红", ["0700:HKEX", "80700:HKEX"]],
    ] as const) {
      const result = await resolveChineseReadOnlyRequest(parseChineseReadOnlyRequest(query)!, { search });
      expect(result.kind).toBe("resolved");
      if (result.kind === "resolved") expect(result.listings.map((listing) => listing.key), query).toEqual(keys);
    }
  });

  test("a compact paired counter supports read-only actions without authorizing AW or AP", async () => {
    for (const [query, action] of [
      ["腾讯控股R财报", "FA"], ["财报 騰訊控股Ｒ:HKEX", "FA"],
      ["腾讯控股R分红", "DVD"], ["分红 騰訊控股Ｒ:HKEX", "DVD"],
      ["騰訊控股Ｒ公告", "DISC"], ["公告 腾讯控股R:HKEX", "DISC"],
    ] as const) {
      const result = await resolved(query);
      expect(result.request.action).toBe(action);
      expect(result.listings).toHaveLength(1);
      expect(result.listings).toMatchObject([{ key: "80700:HKEX", currency: "CNY" }]);
      // A saved row that disagrees leaves the action listed beside its note, and nothing opens it.
      for (const currency of ["CNY", "CNH", "HKD"]) {
        const opened: Array<{ code: string; arg?: string }> = [];
        const row = createTestTicker("80700:HKEX", "Tencent", { exchange: "HKEX", currency });
        const items = buildChineseReadOnlyActionItems({
          request: result.request, listings: result.listings, actionTemplate: { template: paneTemplate(action) },
          createPaneTemplateItem: createItemSpy(opened), isCurrent: () => true,
          conflict: counterConflictItem(result.listings, new Map([[row.metadata.ticker, row]])),
        });
        for (const item of items) { await item.action(); await item.secondaryAction?.(); }
        expect(items.map((item) => !!item.defaultSelectable), query).toEqual(currency === "HKD" ? [false, false] : [true]);
        expect(opened.length > 0, query).toBe(currency !== "HKD");
      }
    }
    for (const query of ["腾讯控股R:SSE 分红", "公告 腾讯控股R:SSE", "阿里巴巴SWR分红"]) {
      const request = parseChineseReadOnlyRequest(query)!;
      const result = await resolveChineseReadOnlyRequest(request, { search: offlineSearch });
      expect(result.kind, query).not.toBe("resolved");
    }
    for (const query of ["加入自选 腾讯控股R", "添加持仓 腾讯控股Ｒ:HKEX", "腾讯控股R 加入自选"]) {
      const request = parseChineseWriteRequest(query)!;
      expect(await resolveChineseRequest(request), query).toMatchObject({ kind: "error" });
    }
  });

  test("keeps every issuer listing and both HKEX counters without defaulting to the primary line", async () => {
    const cases = [
      ["中国平安 财报", ["601318:SSE/CNY", "2318:HKEX/HKD", "82318:HKEX/CNY"]],
      ["宁德时代 财报", ["300750:SZSE/CNY", "3750:HKEX/HKD"]],
      ["招商银行 财报", ["600036:SSE/CNY", "3968:HKEX/HKD"]],
      ["腾讯控股 分红", ["0700:HKEX/HKD", "80700:HKEX/CNY"]],
      ["腾讯控股:HKEX 分红", ["0700:HKEX/HKD", "80700:HKEX/CNY"]],
      ["腾讯控股-R 分红", ["80700:HKEX/CNY"]],
      ["80700 分红", ["80700:HKEX/CNY"]],
      ["沪深300ETF嘉实 财报", ["159919:SZSE/CNY"]],
      ["恒生ETF华夏 财报", ["513660:SSE/CNY", "159920:SZSE/CNY"]],
    ] as const;
    for (const [query, expected] of cases) {
      expect((await resolved(query)).listings.map((listing) => `${listing.key}/${listing.currency}`), query).toEqual(expected);
    }
  });

  test("a separated nickname needs an explicit, current choice even on a single venue", async () => {
    for (const query of [
      "财报 茅台", "茅台 财报", "招行:HKEX 公告", "分红 中移动", "中海油 财报",
      "茅台 走势图", "股价图 茅台", "招行:HKEX 价格图", "图表 中移动", "中海油 GP",
      "茅台 历史行情", "历史价格 招行", "中移动 历史数据", "HP 中海油",
    ]) {
      const resolution = await resolved(query);
      expect(resolution.requiresChoice).toBe(true);
      const opened: Array<{ code: string; arg?: string }> = [];
      let current = true;
      const items = buildChineseReadOnlyActionItems({
        ...resolution,
        actionTemplate: { template: paneTemplate(resolution.request.action) },
        createPaneTemplateItem: createItemSpy(opened),
        isCurrent: () => current,
      });
      expect(items.every(item => item.defaultSelectable === false)).toBe(true);
      items[0]!.action();
      current = false;
      items[0]!.action();
      expect(opened).toEqual([{ code: resolution.request.action, arg: resolution.listings[0]!.key }]);
    }
    expect((await resolved("贵州茅台 财报")).requiresChoice).toBeUndefined();
    expect((await resolved("贵州茅台 走势图")).requiresChoice).toBeUndefined();
    expect((await resolved("历史行情 招行:HKEX")).listings.map(row => row.key)).toEqual(["3968:HKEX"]);
    expect((await resolved("中海油 GP")).listings).toEqual((await resolved("中海油 财报")).listings);
    expect((await resolved("中海油 财报")).listings.map(row => row.key)).toEqual([
      "601808:SSE", "2883:HKEX", "600938:SSE", "0883:HKEX", "80883:HKEX",
    ]);
    for (const query of [
      "茅台:SZSE 财报", "加入自选 茅台", "添加持仓 中海油", "茅台财报", "maotai 财报",
      "茅台:SZSE 走势图", "HP 招行:SZSE", "茅台历史行情", "maotai 走势图", "GP AAPL",
    ]) {
      const request = parseChineseRequest(query);
      if (request) expect((await resolveChineseRequest(request, { search: offlineSearch })).kind).not.toBe("resolved");
    }
  });

  test("offers one resting default only for a unique listing and keeps earnings calendars beside 财报", async () => {
    const resolution = await resolved("贵州茅台 财报");
    const opened: Array<{ code: string; arg?: string }> = [];
    const items = buildChineseReadOnlyActionItems({
      request: resolution.request,
      listings: resolution.listings,
      actionTemplate: { template: paneTemplate("FA") },
      createPaneTemplateItem: createItemSpy(opened),
      calendarItems: [calendarItem("ERN", opened), calendarItem("EVTS", opened)],
      isCurrent: () => true,
    });

    expect(items.map((item) => item.shortcutQuery ?? item.badge ?? item.label)).toEqual([
      "FA", "ERN", "EVTS",
    ]);
    expect(items.map((item) => item.defaultSelectable)).toEqual([true, false, false]);
    expect(items[0]).toMatchObject({
      badge: "FA",
      right: "CNY",
      label: "600519:SSE · 贵州茅台",
      disabled: false,
    });
    expect(items[0]?.label).toContain("贵州茅台");
    expect(opened).toEqual([]);
    items[0]!.action();
    expect(opened).toEqual([{ code: "FA", arg: "600519:SSE" }]);
    items[1]!.action();
    expect(opened.at(-1)).toEqual({ code: "ERN" });
  });

  test("retained calendar actions expire on edit and dismissal, even when the same text returns", async () => {
    const opened: Array<{ code: string }> = [];
    const query = "贵州茅台 财报";
    let current: Awaited<ReturnType<typeof resolved>> | null = await resolved(query);
    const calendar = (answer: Awaited<ReturnType<typeof resolved>>) => buildChineseReadOnlyActionItems({
      request: answer.request,
      listings: answer.listings,
      actionTemplate: { template: paneTemplate("FA") },
      createPaneTemplateItem: createItemSpy(opened),
      calendarItems: [{ ...calendarItem("ERN", opened), secondaryAction: () => { opened.push({ code: "new" }); } }],
      isCurrent: () => current === answer,
    })[1]!;
    for (const next of [await resolved("腾讯控股 分红"), null]) {
      const retained = calendar(current);
      current = next;
      await retained.action();
      await retained.secondaryAction?.();
      current = await resolved(query);
      await retained.action();
      await retained.secondaryAction?.();
      expect(opened).toEqual([]);
    }
    const fresh = calendar(current);
    await fresh.action();
    await fresh.secondaryAction?.();
    expect(opened).toEqual([{ code: "ERN" }, { code: "new" }]);
  });

  test("requires an explicit listing choice when several counters or exchanges match", async () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      const resolution = await resolved("腾讯控股 分红");
      const opened: Array<{ code: string; arg?: string }> = [];
      let current = true;
      const items = buildChineseReadOnlyActionItems({
        request: resolution.request,
        listings: resolution.listings,
        actionTemplate: { template: paneTemplate("DVD") },
        createPaneTemplateItem: createItemSpy(opened),
        isCurrent: () => current,
      });
      expect(items).toHaveLength(2);
      expect(items.map((item) => item.defaultSelectable)).toEqual([false, false]);
      expect(items.map((item) => item.label)).toEqual([
        "0700:HKEX · 腾讯控股",
        "80700:HKEX · 腾讯控股-R",
      ]);
      expect(items.map((item) => item.name)).toEqual(["股息率", "股息率"]);
      expect(items.map((item) => item.right)).toEqual(["HKD", "CNY"]);

      items[1]!.action();
      expect(opened).toEqual([{ code: "DVD", arg: "80700:HKEX" }]);
      current = false;
      items[0]!.action();
      expect(opened).toEqual([{ code: "DVD", arg: "80700:HKEX" }]);
    } finally {
      setLanguage(previous);
    }
  });

  test("does not offer or run a substitute when an action is unavailable or unsupported", async () => {
    const resolution = await resolved("贵州茅台 财报");
    const opened: Array<{ code: string; arg?: string }> = [];
    const missing = buildChineseReadOnlyActionItems({
      request: resolution.request,
      listings: resolution.listings,
      actionTemplate: null,
      createPaneTemplateItem: createItemSpy(opened),
      calendarItems: [calendarItem("ERN", opened)],
      isCurrent: () => true,
    });
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ kind: "info", disabled: true, defaultSelectable: false });
    missing[0]!.action();
    expect(opened).toEqual([]);

    const fund = await resolved("沪深300ETF嘉实 财报");
    const unsupported = buildChineseReadOnlyActionItems({
      request: fund.request,
      listings: fund.listings,
      actionTemplate: { template: paneTemplate("FA"), instruments: ["equity"] },
      createPaneTemplateItem: createItemSpy(opened),
      isCurrent: () => true,
    });
    expect(unsupported[0]).toMatchObject({ disabled: true, defaultSelectable: false });
    unsupported[0]!.action();
    expect(opened).toEqual([]);
  });

  test("uses the interface language for action labels while keeping Chinese input executable", async () => {
    const previous = getLanguage();
    try {
      const resolution = await resolved("贵州茅台 公告");
      for (const language of ["zh-CN", "zh-TW", "en", "es", "ja", "ko"] as const) {
        setLanguage(language);
        const items = buildChineseReadOnlyActionItems({
          request: resolution.request,
          listings: resolution.listings,
          actionTemplate: { template: paneTemplate("DISC") },
          createPaneTemplateItem: createItemSpy([]),
          isCurrent: () => true,
        });
        expect(items[0]?.detail, language).toContain(t(resolution.request.actionLabelKey));
        expect(items[0]?.badge).toBe("DISC");
      }
      setLanguage("zh-CN");
      const items = buildChineseReadOnlyActionItems({
        request: resolution.request,
        listings: resolution.listings,
        actionTemplate: { template: paneTemplate("DISC") },
        createPaneTemplateItem: createItemSpy([]),
        isCurrent: () => true,
      });
      expect(items[0]?.detail).toContain("信息披露");
    } finally {
      setLanguage(previous);
    }
  });

  test("bare Chinese add phrases only complete text, with an explicit venue choice for a focused listing", async () => {
    const focused = createTestTicker("600519:SSE", "贵州茅台", { exchange: "SSE", currency: "CNY" });
    const edits: string[] = [];
    const fill = (text: string) => { edits.push(text); };
    for (const phrase of ["添加到自选列表", "添加自选", "加入自选", "添加到投资组合", "添加持仓", "加入持仓"]) {
      const query = ` ${phrase}　`;
      expect(chineseWritePhrase(query)).toBe(phrase);
      expect(parseChineseRequest(query)).toBeNull();
      const command = { ...calendarItem("AP", []), id: "add-portfolio", label: phrase };
      const items = chineseWriteFallbackRows(query, phrase, [command], focused, fill);
      expect(items.map(row => row.shortcutQuery)).toEqual([phrase, `${phrase} 600519:SSE`]);
      expect(items[1]?.defaultSelectable).toBe(false);
      await items[0]!.action();
      await items[1]!.action();
      expect(edits.splice(0)).toEqual([phrase + " ", `${phrase} 600519:SSE`]);
      expect(chineseWriteFallbackRows(query, phrase, [], null, fill)).toHaveLength(1);
    }
  });

  test("exact names retain precedence and malformed adds cannot borrow a focused command", () => {
    const phrase = "添加到投资组合";
    const plugin = { ...calendarItem("custom", []), kind: "command" as const, label: phrase };
    const ticker = { ...calendarItem("0700:HKEX", []), kind: "ticker" as const, name: phrase };
    const add = { ...calendarItem("AP", []), id: "add-portfolio" };
    const rows = [add, plugin, ticker];
    expect(chineseWriteFallbackRows(phrase, phrase, rows, null, () => {})).toEqual([plugin, ticker]);
    for (const query of [phrase + "，", phrase + "的", phrase + "！", phrase + "加入自选", "减仓 " + phrase]) {
      const match = chineseWritePhrase(query);
      expect(match).toBeTruthy();
      expect(chineseWriteFallbackRows(query, match!, [add], null, () => {})).toEqual([]);
    }
    for (const query of ["AW", "AP", "自选股", "删除自选", "减仓"]) expect(chineseWritePhrase(query)).toBeNull();
    // A question keeps the results and the AI's answer any other text gets. An add request keeps only answers that name a security.
    for (const query of ["怎么添加自选", "如何加入自选列表", "怎样添加持仓", "添加自选是什么意思", "可以加入持仓吗", "加入自选？"]) {
      expect(chineseWritePhrase(query), query).toBeNull();
    }
    expect(chineseWritePhrase("把茅台加入自选")).toBe("加入自选");
    expect(namedAddCandidates([{ input: "AW" }, { input: "ap " }, { input: "AW 600519" }, { input: "HELP" }]))
      .toEqual([{ input: "AW 600519" }, { input: "HELP" }]);
  });

  test("parses bounded add-to-watchlist and add-to-portfolio sentences without claiming ordinary searches", () => {
    expect(parseChineseWriteRequest("添加自选 贵州茅台")).toMatchObject({
      action: "AW", commandId: "add-watchlist", targetKind: "watchlist", securityText: "贵州茅台",
      phrase: "添加自选", unseparated: false,
    });
    expect(parseChineseWriteRequest("贵州茅台 添加到自选列表")).toMatchObject({
      action: "AW", securityText: "贵州茅台", phrase: "添加到自选列表",
    });
    expect(parseChineseWriteRequest("贵州茅台的加入自选")).toMatchObject({
      action: "AW", securityText: "贵州茅台", unseparated: false,
    });
    expect(parseChineseWriteRequest("加入自选贵州茅台")).toMatchObject({
      action: "AW", securityText: "贵州茅台", unseparated: true,
    });
    expect(parseChineseWriteRequest("添加持仓，腾讯控股")).toMatchObject({
      action: "AP", commandId: "add-portfolio", targetKind: "portfolio", securityText: "腾讯控股",
    });
    expect(parseChineseWriteRequest("添加到投资组合 腾讯控股")).toMatchObject({
      action: "AP", phrase: "添加到投资组合", securityText: "腾讯控股",
    });
    expect(parseChineseRequest("添加自选 贵州茅台")).toMatchObject({ action: "AW" });
    expect(parseChineseRequest("贵州茅台 财报")).toMatchObject({ action: "FA" });

    for (const query of [
      "添加自选", "添加持仓", "添加自选 贵州茅台 添加持仓",
      "贵州茅台 财报", "财报",
    ]) {
      expect(parseChineseWriteRequest(query), query).toBeNull();
    }
    expect(parseChineseRequest("添加自选")).toBeNull();
    expect(parseChineseRequest("添加持仓")).toBeNull();
  });

  test("resolves write listings with the same verified identities and rejects ambiguous extra names", async () => {
    expect((await resolvedWrite("添加自选 贵州茅台")).listings.map((row) => `${row.key}/${row.currency}`))
      .toEqual(["600519:SSE/CNY"]);
    expect((await resolvedWrite("贵州茅台 添加自选")).listings.map((row) => row.key)).toEqual(["600519:SSE"]);
    expect((await resolvedWrite("添加自选 腾讯控股")).listings.map((row) => `${row.key}/${row.currency}`))
      .toEqual(["0700:HKEX/HKD", "80700:HKEX/CNY"]);
    expect((await resolvedWrite("添加持仓 80700")).listings.map((row) => row.key)).toEqual(["80700:HKEX"]);
    expect((await resolvedWrite("添加持仓 腾讯控股-R")).listings.map((row) => row.key)).toEqual(["80700:HKEX"]);

    const extra = parseChineseWriteRequest("添加自选 贵州茅台 腾讯控股")!;
    expect(await resolveChineseWriteRequest(extra, { search: offlineSearch })).toMatchObject({
      kind: "error", error: { kind: "no-listing", security: "贵州茅台 腾讯控股" },
    });
    const unseparatedMiss = parseChineseWriteRequest("添加自选贵州毛台")!;
    expect(await resolveChineseRequest(unseparatedMiss, { search: offlineSearch })).toMatchObject({ kind: "deferred" });
  });

  test("ETF name evidence belongs to the current write preview, never the saved choice", async () => {
    const previous = getLanguage();
    try {
      const former = await resolvedWrite("加入自选 沪深300ETF");
      const short = await resolvedWrite("加入自选 300ETF");
      const current = await resolvedWrite("添加持仓 沪深300ETF华泰柏瑞");
      const code = await resolvedWrite("加入自选 510300:SSE");
      const calls: unknown[][] = [];
      let active = true;
      const item = (resolution: typeof former) => buildChineseWriteActionItems({
        ...resolution,
        targetPreview: () => "我的组合",
        executeCollectionCommand: (...args) => { calls.push(args); },
        isCurrent: () => active,
      })[0]!;
      setLanguage("zh-CN");
      const manager = "华泰柏瑞基金管理有限公司";
      expect(item(short).lines?.[1]?.segments[0]?.text).toBe(`正式简称 300ETF · ${manager}`);
      expect(item(current).lines?.[1]?.segments[0]?.text).toBe(`现名匹配 · ${manager}`);
      expect(item(code).lines).toHaveLength(1);
      expect((await resolved("沪深300ETF 财报")).fundMatches).toBeUndefined();
      const row = item(former);
      expect(row.lines?.[1]?.segments[0]?.text).toBe(`曾用名 沪深300ETF · ${manager}`);
      expect(row.lines?.[0]?.segments[0]?.text).toBe("ETF 510300:SSE → 我的组合");
      expect(row.searchText).not.toContain(manager);
      expect(row.detail).not.toContain("曾用名");
      expect(item({ ...short, fundMatches: new Map([["510300:SSE", { source: "short", name: "300ETF" }]]) })
        .lines?.[1]?.segments[0]?.text).toBe("正式简称 300ETF");
      expect((await resolvedWrite("添加持仓 机器人")).fundMatches?.size).toBe(1);
      expect(calls).toHaveLength(0);
      row.action();
      active = false;
      row.action();
      expect(calls).toEqual([["add-watchlist", "沪深300ETF", undefined, undefined, false, undefined, {
        key: "510300:SSE", name: "沪深300ETF华泰柏瑞", verify: { currency: "CNY", type: "ETF" },
      }]]);
      setLanguage("en");
      expect(item(former).lines).toHaveLength(1);
    } finally {
      setLanguage(previous);
    }
  });

  test("fund alternatives keep the original action and explicit destination until a separate confirmation", async () => {
    const config = createDefaultConfig(":memory:");
    config.watchlists = [{ id: "a", name: "同名" }, { id: "b", name: "同名" }];
    const state = createInitialState(config);
    const target = fundTargetKey(state, "watchlist", "a");
    expect(fundTargetKey(state, "watchlist", "b")).not.toBe(target);
    const remaining = createInitialState({ ...config, watchlists: [config.watchlists[1]!] });
    expect(fundTargetKey(remaining, "watchlist", "a")).not.toBe(target);

    for (const phrase of ["加入自选", "添加持仓"]) {
      const resolution = await resolvedWrite(phrase + " 沪深300ETF");
      expect(resolution.listings.map(row => row.key)).toEqual(["510300:SSE"]);
      expect(resolution.fundAlternatives).toHaveLength(24);
      const choice = resolution.fundAlternatives!.find(row => row.listing.key === "159919:SZSE")!;
      const calls: unknown[][] = [];
      let current = true;
      const [preview] = buildChineseWriteActionItems({
        request: { ...resolution.request, securityText: choice.listing.key },
        listings: [choice.listing],
        manualManager: choice.manager,
        targetPreview: () => "同名",
        isCurrent: () => current,
        executeCollectionCommand: (...args) => { calls.push(args); },
      });
      expect(preview!.lines?.[1]?.segments[0]?.text).toContain(choice.manager);
      expect(calls).toHaveLength(0);
      preview!.action();
      current = false;
      preview!.action();
      expect(calls).toEqual([[resolution.request.commandId, "159919:SZSE", undefined, undefined,
        false, undefined, chineseListingChoice(choice.listing)]]);
    }
    for (const text of ["银行", "恒生ETF华夏", "机器人", "沪深300", "510300:SSE"]) {
      expect((await resolvedWrite("加入自选 " + text)).fundAlternatives).toBeUndefined();
    }
  });

  test("the fund chooser answers a press after a space, drops a late check, and confirms once", async () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      const resolution = await resolvedWrite("加入自选 沪深300ETF");
      const state = createInitialState(createDefaultConfig(":memory:"));
      const targets = fundTargetKey(state, "watchlist", null);
      const visitRef = { current: 0 };
      const textRef = { current: resolution.query };
      const routeRef: Parameters<typeof buildFundChooser>[0]["routeRef"] = { current: null };
      let page: ReturnType<typeof fundPageFor> = null;
      const pages = createFundPages(visitRef, (next) => { page = next; });
      const answers: Array<(verified: boolean) => Promise<void>> = [];
      const confirmed: unknown[] = [];
      let finish = () => {};
      const draw = () => buildFundChooser({
        page, pages, resolution, state, textRef, routeRef,
        activeCollectionId: null,
        back: () => { pages.back(); },
        scrollTop: () => 7,
        recheck: ({ listing }) => new Promise((resolve) => {
          answers.push(async (verified) => { resolve(verified ? listing : null); await Bun.sleep(0); });
        }),
        execute: (...args) => { confirmed.push(args[6]); return new Promise((resolve) => { finish = resolve; }); },
      })!;
      // Every edit ends the visit after the rows were drawn, also one that leaves the request as it is.
      const type = (text: string) => { textRef.current = text; visitRef.current++; };
      const option = () => draw().items!.find((row) => row.id.endsWith("159919:SZSE"))!;

      for (const space of [" " + resolution.query, resolution.query + " "]) {
        const { entry } = draw();
        type(space);
        entry!.action();
        expect(draw().items).toHaveLength(24);

        const fund = option();
        type(resolution.query);
        void fund.action();
        void fund.action();
        expect(answers).toHaveLength(1);
        await answers.pop()!(true);
        const [preview] = draw().items!;
        type(space);
        void preview!.action();
        void preview!.action();
        expect(confirmed.splice(0)).toMatchObject([{ key: "159919:SZSE" }]);
        finish();
        await Bun.sleep(0);

        const { back } = draw();
        type(resolution.query);
        back!();
        const list = draw();
        expect(list.items![list.returnIndex!]!.id).toBe(option().id);
        expect(list.scrollTop).toBe(7);
        type(space);
        back!();
        expect(page).toBeNull();
      }

      const now = { text: resolution.query, resolution, targets, language: "zh-CN" };
      const openList = () => pages.show({ query: resolution.query, targets });
      for (const leave of [
        () => type(resolution.query + "增强"),
        () => { setLanguage("en"); },
        () => pages.show(fundPageFor(page, { ...now, targets: "other" })),
        () => { pages.back(); },
        () => { routeRef.current = { kind: "mode", screen: "themes", query: "", selectedIdx: 0, hoveredIdx: null }; },
      ]) {
        openList();
        void option().action();
        leave();
        const left = page;
        await answers.pop()!(true);
        expect(page).toBe(left);
        setLanguage("zh-CN");
        textRef.current = resolution.query;
        routeRef.current = null;
      }
      openList();
      void option().action();
      await answers.pop()!(false);
      expect(draw().items).toMatchObject([{ label: "无法核实证券身份", disabled: true }]);
      expect(confirmed).toEqual([]);
    } finally {
      setLanguage(previous);
    }
  });

  test("builds write rows with target preview, explicit disambiguation, and no write before action", async () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      const config = createDefaultConfig(":memory:");
      config.watchlists = [{ id: "mine", name: "我的自选" }, { id: "other", name: "观察列表" }];
      config.portfolios = [{ id: "long", name: "长期组合", currency: "CNY" }];
      const state = createInitialState(config);
      expect(chineseWriteTargetPreview(state, "mine", "watchlist")).toBe("我的自选");
      expect(chineseWriteTargetPreview(state, "long", "watchlist")).toBe(t("Choose a watchlist"));
      expect(chineseWriteTargetPreview(state, "long", "portfolio")).toBe("长期组合");
      expect(chineseWriteTargetPreview(createInitialState({ ...config, portfolios: [] }), null, "portfolio"))
        .toBe(t("No portfolios found."));

      const unique = await resolvedWrite("添加自选 贵州茅台");
      const calls: Array<{
        commandId: string; rawInput?: string; targetId?: string | null; ticker?: unknown;
        direct?: boolean; listingKey?: string; resolvedListing?: QuickAddListing;
      }> = [];
      let current = true;
      const executeCollectionCommand = (
        commandId: "add-watchlist" | "add-portfolio",
        rawInput?: string,
        targetId?: string | null,
        ticker?: unknown,
        direct?: boolean,
        listingKey?: string,
        resolvedListing?: QuickAddListing,
      ) => { calls.push({ commandId, rawInput, targetId, ticker, direct, listingKey, resolvedListing }); };
      const items = buildChineseWriteActionItems({
        request: unique.request,
        listings: unique.listings,
        targetPreview: () => "我的自选",
        executeCollectionCommand,
        isCurrent: () => current,
      });
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        label: "添加到自选列表 · 贵州茅台",
        detail: "添加到自选列表 · 贵州茅台 · 600519:SSE · CNY · 我的自选",
        name: "600519:SSE",
        lines: [{ segments: [{ text: "股票 600519:SSE → 我的自选", emphasis: "muted" }] }],
        badge: "AW",
        right: "CNY",
        defaultSelectable: true,
      });
      expect(calls).toEqual([]);
      items[0]!.action();
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        commandId: "add-watchlist",
        rawInput: "贵州茅台",
        resolvedListing: { key: "600519:SSE", name: "贵州茅台", verify: { currency: "CNY", type: "EQUITY" } },
      });

      current = false;
      items[0]!.action();
      expect(calls).toHaveLength(1);

      const ambiguous = await resolvedWrite("添加持仓 腾讯控股");
      const dual = buildChineseWriteActionItems({
        request: ambiguous.request,
        listings: ambiguous.listings,
        targetPreview: () => "长期组合",
        executeCollectionCommand: (commandId, rawInput, targetId, ticker, direct, listingKey, resolvedListing) => {
          calls.push({ commandId, rawInput, targetId, ticker, direct, listingKey, resolvedListing });
        },
        isCurrent: () => true,
      });
      expect(dual.map((item) => item.label)).toEqual(["添加到投资组合 · 腾讯控股", "添加到投资组合 · 腾讯控股-R"]);
      expect(dual.map((item) => item.right)).toEqual(["HKD", "CNY"]);
      expect(dual.map((item) => item.defaultSelectable)).toEqual([false, false]);
      expect(dual[1]!.detail).toContain("80700:HKEX");
      dual[1]!.action();
      expect(calls.at(-1)).toMatchObject({
        commandId: "add-portfolio",
        rawInput: "腾讯控股",
        resolvedListing: { key: "80700:HKEX", verify: { currency: "CNY", type: "EQUITY" } },
      });
    } finally {
      setLanguage(previous);
    }
  });

  test("a separated company nickname is preview evidence only, even for one listing", async () => {
    for (const query of ["加入自选 茅台", "茅台 添加持仓", "招行:HKEX 加入自选", "添加持仓 中移动", "中海油 加入自选"]) {
      const result = await resolveChineseWriteRequest(parseChineseWriteRequest(query)!, { search: offlineSearch });
      expect(result.kind).toBe("error");
      if (result.kind !== "error") throw new Error(query);
      const choices = result.companyChoices!;
      expect(choices.length).toBeGreaterThan(0);
      expect(choices.every(row => row.kind === "equity")).toBe(true);
      if (query.includes("中移动")) expect(choices.map(row => row.currency)).toEqual(["CNY", "HKD", "CNY"]);
      if (query.includes("中海油")) expect(choices).toHaveLength(5);
      if (query.includes("HKEX")) expect(choices.map(row => row.exchange)).toEqual(["HKEX"]);
    }
    for (const query of ["加入自选 茅台:SZSE", "添加持仓maotai", "茅台加入自选", "加入自选 贵州茅台"]) {
      const result = await resolveChineseWriteRequest(parseChineseWriteRequest(query)!, { search: offlineSearch });
      expect("companyChoices" in result).toBe(false);
    }
  });

  test("a preview needs current search and quote evidence and rejects a conflicting saved owner", async () => {
    const listing = (await resolved("贵州茅台 财报")).listings[0]!;
    let current = true;
    let quotes = 0;
    const provider = createTestDataProvider({
      search: async () => [{ providerId: "test", symbol: "600519", name: listing.name, type: "EQUITY", currency: "CNY", exchange: "SSE" }],
      getQuote: async (_symbol, _exchange, context) => {
        expect(context).toEqual({ instrument: null, cacheMode: "refresh", noFallback: true, isolated: true });
        quotes++;
        return createTestQuote({ symbol: "600519", exchangeName: "SSE", currency: "CNY", instrumentType: "EQUITY" });
      },
    });
    const check = () => current;
    const wrong = createTestTicker("600519:SSE", "茅台", { exchange: "SSE", currency: "USD" });
    expect(await verifyCompanyPreview(listing, [wrong], provider, check)).toBe(false);
    const pending = verifyCompanyPreview(listing, [], provider, check);
    current = false;
    expect(await pending).toBe(false);
    expect(quotes).toBe(0);
    current = true;
    expect(await verifyCompanyPreview(listing, [], provider, check)).toBe(true);
    expect(quotes).toBe(1);
    const legacy = createTestTicker("600519.SS", "我的茅台", { exchange: "SSE", currency: "CNH", assetCategory: "STK" });
    expect(await verifyCompanyPreview(listing, [legacy], provider, check)).toBe(true);
    expect(legacy.metadata).toMatchObject({ ticker: "600519.SS", currency: "CNH", name: "我的茅台" });

    // Chooser filtering must retain canonical HK aliases (03968.HK -> 3968:HKEX) and unresolved aliases for conflict checks.
    const hkResolution = await resolveChineseWriteRequest(parseChineseWriteRequest("招行:HKEX 加入自选")!, { search: offlineSearch });
    expect(hkResolution.kind).toBe("error");
    if (hkResolution.kind !== "error") throw new Error("expected nickname choices");
    const hkChoices = hkResolution.companyChoices!;
    const hkListing = hkChoices[0]!;
    const hkProvider = createTestDataProvider({
      search: async () => [{ providerId: "test", symbol: "3968", name: hkListing.name, type: "Common Stock", currency: "HKD", exchange: "HKEX" }],
      getQuote: async () => createTestQuote({ symbol: "3968", exchangeName: "HKEX", currency: "HKD", instrumentType: "EQUITY" }),
    });
    const wrongPadded = createTestTicker("03968.HK", "CMB USD", { exchange: "HKEX", currency: "USD" });
    const unresolvedPadded = createTestTicker("03968", "CMB Unresolved", { exchange: "", currency: "HKD" });
    const unrelated = createTestTicker("AAPL", "Apple", { exchange: "NASDAQ", currency: "USD" });
    const filteredWrong = savedListingsForPreview([wrongPadded, unrelated], hkChoices);
    expect(filteredWrong.map(row => row.metadata.ticker)).toEqual(["03968.HK"]);
    expect(await verifyCompanyPreview(hkListing, filteredWrong, hkProvider, check)).toBe(false);
    const filteredUnresolved = savedListingsForPreview([unresolvedPadded, unrelated], hkChoices);
    expect(filteredUnresolved.map(row => row.metadata.ticker)).toEqual(["03968"]);
    expect(await verifyCompanyPreview(hkListing, filteredUnresolved, hkProvider, check)).toBe(false);
    const validPadded = createTestTicker("03968.HK", "招商银行", { exchange: "HKEX", currency: "HKD" });
    const filteredValid = savedListingsForPreview([validPadded, unrelated], hkChoices);
    expect(await verifyCompanyPreview(hkListing, filteredValid, hkProvider, check)).toBe(true);
  });

  test("a venue-only ETF suggestion is a choice, never an exact write or a substitute for an index", async () => {
    const shenzhen = ["159300", "159330", "159393", "159673", "159919", "159925"].map(code => code + ":SZSE");
    for (const phrase of ["加入自选", "添加持仓"]) {
      const resolve = (text: string) => resolveChineseWriteRequest(parseChineseWriteRequest(phrase + " " + text)!);
      for (const [text, keys] of [
        ["沪深300ETF:XSHE", shenzhen], ["沪深300ETF.SZ", shenzhen],
        ["嘉实沪深300ETF：ＳＺＳＥ", ["159919:SZSE"]],
        ["华夏恒生ETF:SSE", ["513660:SSE"]], ["华夏恒生ETF:SZSE", ["159920:SZSE"]],
      ] as const) {
        const result = await resolve(text);
        if (result.kind !== "error") throw new Error(text);
        expect(result.fundAlternatives?.map(row => row.listing.key), text).toEqual([...keys]);
      }
      for (const text of ["华夏恒生ETF", "易方达货币ETF:SZSE", "沪深300:SZSE", "510300:SZSE",
        "沪深300ETF:HKEX", "沪深300ETF:SSE:SZSE"]) {
        const result = await resolve(text);
        expect(result.kind, text).toBe("error");
        expect(result, text).not.toHaveProperty("fundAlternatives");
      }
    }
    const read = parseChineseReadOnlyRequest("财报 沪深300ETF:SZSE")!;
    const readResult = await resolveChineseReadOnlyRequest(read, { search: offlineSearch });
    expect(readResult.kind).toBe("error");
    expect(readResult).not.toHaveProperty("fundAlternatives");
  });

  test("a request without a listing shows why wherever the fund chooser is closed", async () => {
    const previous = getLanguage();
    try {
      const state = createInitialState(createDefaultConfig(":memory:"));
      for (const phrase of ["加入自选", "添加持仓"]) {
        const request = parseChineseWriteRequest(phrase + " 沪深300ETF:SZSE")!;
        const resolution = await resolveChineseWriteRequest(request);
        const targets = fundTargetKey(state, request.targetKind, null);
        let page: ReturnType<typeof fundPageFor> = null;
        const pages = createFundPages({ current: 0 }, (next) => { page = next; });
        const rowsIn = (language: "en" | "zh-CN") => {
          setLanguage(language);
          const next = fundPageFor(page, { text: request.query, resolution, targets, language });
          if (next !== page) pages.show(next);
          return chineseRequestRows(resolution, buildFundChooser({
            page, pages, resolution, state,
            activeCollectionId: null,
            textRef: { current: request.query },
            routeRef: { current: null },
            scrollTop: () => 0,
            back: () => {},
            execute: () => {},
          }), () => []).map((row) => [row.label, row.disabled === true]);
        };
        const nothingMatched = [["No listing on SZSE", true]];
        expect(rowsIn("en")).toEqual(nothingMatched);
        expect(rowsIn("zh-CN")).toHaveLength(6);
        expect(rowsIn("en")).toEqual([["This choice is out of date. Choose again.", true]]);
        pages.back();
        expect(rowsIn("en")).toEqual(nothingMatched);
        expect(rowsIn("zh-CN")).toHaveLength(6);
      }
    } finally {
      setLanguage(previous);
    }
  });

  test("watchlist preview uses saved memberships so it matches the actual sole target or picker", async () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      const config = createDefaultConfig(":memory:");
      config.watchlists = [{ id: "w1", name: "我的自选" }, { id: "w2", name: "另一个列表" }];
      config.portfolios = [{ id: "main", name: "长期组合", currency: "CNY" }];
      const state = createInitialState(config);
      state.tickers.set("600519", createTestTicker("600519", "Kweichow Moutai", {
        exchange: "SSE", currency: "CNY", assetCategory: "EQUITY", watchlists: ["w1"],
      }));
      const resolution = await resolvedWrite("添加自选 贵州茅台");
      const listing = resolution.listings[0]!;

      expect(chineseWriteTargetPreview(state, "main", "watchlist", listing)).toBe("另一个列表");
      expect(chineseWriteTargetPreview(state, "main", "portfolio", listing)).toBe("长期组合");
      expect(chineseWriteTargetPreview(state, "w1", "watchlist", listing)).toBe("我的自选");
      const preview = { preview: true } as const;
      expect(chineseWriteTargetPreview(state, "w1", "watchlist", listing, preview)).toBe("另一个列表");

      state.tickers.set("600519", createTestTicker("600519", "Kweichow Moutai", {
        exchange: "SSE", currency: "CNY", assetCategory: "EQUITY", watchlists: ["w1", "w2"],
      }));
      expect(chineseWriteTargetPreview(state, "main", "watchlist", listing)).toBe(t("Already on watchlist"));
      expect(chineseWriteTargetPreview(state, "w1", "watchlist", listing, preview)).toBe(t("Already on watchlist"));

      const threeConfig = { ...config, watchlists: [...config.watchlists, { id: "w3", name: "第三个列表" }] };
      const three = createInitialState(threeConfig);
      three.tickers.set("600519", createTestTicker("600519", "Kweichow Moutai", {
        exchange: "SSE", currency: "CNY", assetCategory: "EQUITY", watchlists: ["w1"],
      }));
      expect(chineseWriteTargetPreview(three, "main", "watchlist", listing)).toBe(t("Choose a watchlist"));
      expect(chineseWriteTargetPreview(three, "w1", "watchlist", listing, preview)).toBe(t("Choose a watchlist"));
      expect(chineseWriteTargetPreview(three, "w3", "watchlist", listing, preview)).toBe("第三个列表");

      const dualState = createInitialState({ ...config, watchlists: [{ id: "w1", name: "我的自选" }, { id: "w2", name: "另一个列表" }] });
      dualState.tickers.set("0700", createTestTicker("0700", "Tencent", {
        exchange: "HKEX", currency: "HKD", assetCategory: "EQUITY", watchlists: ["w1"],
      }));
      const dual = await resolvedWrite("添加自选 腾讯控股");
      const targetFor = (entry: (typeof dual.listings)[number]) =>
        chineseWriteTargetPreview(dualState, "main", "watchlist", entry);
      expect(dual.listings.map(targetFor)).toEqual(["另一个列表", t("Choose a watchlist")]);
      const items = buildChineseWriteActionItems({
        request: dual.request,
        listings: dual.listings,
        targetPreview: targetFor,
        executeCollectionCommand: () => {},
        isCurrent: () => true,
      });
      expect(items.map((item) => item.lines?.[0]?.segments[0]?.text)).toEqual([
        `0700:HKEX → 另一个列表`,
        `80700:HKEX → ${t("Choose a watchlist")}`,
      ]);
    } finally {
      setLanguage(previous);
    }
  });

  test("preview prefixes use verified types and distinguish only same-name ETFs across mainland venues", async () => {
    const previous = getLanguage();
    try {
      const input = await resolvedWrite("加入自选 恒生ETF华夏");
      const [sh, sz] = input.listings;
      const labels = (listings: typeof input.listings) => buildChineseWriteActionItems({
        request: input.request, listings, targetPreview: () => "目标",
        executeCollectionCommand: () => {}, isCurrent: () => true,
      }).map(row => row.lines![0]!.segments[0]!.text);
      setLanguage("zh-CN");
      expect(labels([sz!, sh!])).toEqual(["深市 ETF 159920:SZSE → 目标", "沪市 ETF 513660:SSE → 目标"]);
      expect(labels([sh!, { ...sz!, name: "另一只基金" }])).toEqual(["ETF 513660:SSE → 目标", "ETF 159920:SZSE → 目标"]);
      expect(labels([{ ...sh!, type: "OTHER" }])).toEqual(["513660:SSE → 目标"]);
      setLanguage("en");
      expect(labels([sh!])).toEqual(["513660:SSE → 目标"]);
    } finally {
      setLanguage(previous);
    }
  });

  test("write rows label their command in the current interface language and preserve listing evidence", async () => {
    const previous = getLanguage();
    try {
      const resolution = await resolvedWrite("添加自选 贵州茅台");
      const request: ChineseWriteRequest = resolution.request;
      for (const language of ["zh-CN", "zh-TW", "en", "es", "ja", "ko"] as const) {
        setLanguage(language);
        const items = buildChineseWriteActionItems({
          request,
          listings: resolution.listings,
          targetPreview: () => t("Choose a watchlist"),
          executeCollectionCommand: () => {},
          isCurrent: () => true,
        });
        expect(items[0]?.detail, language).toContain(t(request.actionLabelKey));
        expect(items[0]?.detail, language).toContain(t("Choose a watchlist"));
        expect(items[0]?.lines?.[0]?.segments[0]?.text, language).toContain(t("Choose a watchlist"));
        expect(items[0]?.lines?.[0]?.segments[0]?.text, language).toContain(resolution.listings[0]!.key);
        expect(items[0]?.badge).toBe("AW");
      }
      const choice = chineseListingChoice({
        ...resolution.listings[0]!,
        companyId: "issuer:600519",
      });
      expect(choice).toMatchObject({
        key: "600519:SSE",
        verify: { currency: "CNY", companyId: "issuer:600519", type: "EQUITY" },
      });
    } finally {
      setLanguage(previous);
    }
  });

  test("only explicit market keys give a Chinese add request a mainland index", async () => {
    for (const verb of ["加入自选", "添加持仓"]) {
      for (const [input, key, name] of [
        ["000001:XSHG", "000001:SSE", "上证指数"], ["000300.SH", "000300:SSE", "沪深300"],
        ["399001.SZ", "399001:SZSE", "深证成指"], ["３９９００６：ＸＳＨＥ", "399006:SZSE", "创业板指"],
      ]) {
        const result = await resolvedWrite(verb + " " + input);
        expect(result.request.securityText).toBe(input);
        expect(result.listings).toMatchObject([{ key, name, type: "INDEX", currency: "CNY" }]);
      }
      for (const input of ["000001", "000001:SZSE"]) {
        expect((await resolvedWrite(verb + " " + input)).listings).toMatchObject([
          { key: "000001:SZSE", type: "EQUITY" },
        ]);
      }
      for (const input of ["000300", "000300:KRX", "1:SSE", "300:SSE", "399006:SSE", "SH000001", "000001:SZSE:SSE"]) {
        const result = await resolveChineseWriteRequest(parseChineseWriteRequest(verb + " " + input)!);
        expect(result.kind === "resolved" && result.listings.some(row => row.type === "INDEX"), input).toBe(false);
      }
    }
  });

  test("returning to the same request after an edit or dismissal waits for a fresh lookup", async () => {
    const testWindow = new Window({ url: "https://gloom.test/" });
    const prev = {
      window: globalThis.window,
      document: globalThis.document,
      HTMLElement: globalThis.HTMLElement,
      Node: globalThis.Node,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window: testWindow,
      document: testWindow.document,
      HTMLElement: testWindow.HTMLElement,
      Node: testWindow.Node,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const container = testWindow.document.createElement("div");
    testWindow.document.body.appendChild(container);
    let root: Root | null = null;
    try {
      const matches: ListingMatches = {
        exact: true,
        listings: [{ key: "600519:SSE", code: "600519", exchange: "SSE", name: "贵州茅台" }],
      };
      const pendingReads: Array<{ raw: string; resolve: (matches: ListingMatches | null) => void }> = [];
      const readNames = ((raw: string) => {
        if (raw !== "贵州茅台") throw new Error(`Unexpected lookup: ${raw}`);
        return new Promise<ListingMatches | null>((resolve) => pendingReads.push({ raw, resolve }));
      }) as unknown as typeof readListingNames;
      const search = async () => [];
      const dataProvider = createTestDataProvider({ id: "test" });
      const snapshots: ChineseRequestState[] = [];
      function Probe({ query, enabled }: { query: string; enabled: boolean }) {
        snapshots.push(useChineseRequest({ query, enabled, dataProvider, search, readNames }));
        return null;
      }
      const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      const waitFor = async (predicate: () => boolean) => {
        for (let attempt = 0; attempt < 80; attempt += 1) {
          if (predicate()) return;
          await tick();
        }
        throw new Error("Timed out waiting for the Chinese request lookup");
      };
      const render = (query: string, enabled = true) => act(async () => {
        root!.render(createElement(Probe, { query, enabled }));
      });
      const resolveRead = (index: number) => act(async () => {
        pendingReads[index]!.resolve(matches);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const original = "贵州茅台 财报";
      const edited = "贵州茅台 公告";
      await act(async () => {
        root = createRoot(container as unknown as Element);
        root.render(createElement(Probe, { query: original, enabled: true }));
      });
      await waitFor(() => pendingReads.length === 1);
      await resolveRead(0);
      await waitFor(() => snapshots.at(-1)?.pending === false && snapshots.at(-1)?.resolution?.kind === "resolved");

      await render(edited);
      await waitFor(() => pendingReads.length === 2);
      await render(original);
      await waitFor(() => pendingReads.length === 3);
      expect(snapshots.at(-1)?.pending).toBe(true);
      expect(snapshots.at(-1)?.resolution).toBeNull();

      // A late answer for the cancelled visit cannot settle the re-entered text.
      await act(async () => {
        pendingReads[1]!.resolve(matches);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(snapshots.at(-1)?.pending).toBe(true);
      expect(snapshots.at(-1)?.resolution).toBeNull();

      await resolveRead(2);
      await waitFor(() => snapshots.at(-1)?.pending === false && snapshots.at(-1)?.resolution?.kind === "resolved");

      await render(original, false);
      expect(snapshots.at(-1)?.active).toBe(false);
      await render(original, true);
      await waitFor(() => pendingReads.length === 4);
      expect(snapshots.at(-1)?.pending).toBe(true);
      expect(snapshots.at(-1)?.resolution).toBeNull();
      await resolveRead(3);
      await waitFor(() => snapshots.at(-1)?.pending === false && snapshots.at(-1)?.resolution?.kind === "resolved");
    } finally {
      if (root) await act(async () => root!.unmount());
      await testWindow.happyDOM.close();
      Object.assign(globalThis, prev);
    }
  });
});

describe("saved names beside Chinese commands", () => {
  function ticker(symbol: string, exchange: string, currency: string, assetCategory = "EQUITY", name = "平安银行") {
    return createTestTicker(symbol, name, { exchange, currency, assetCategory });
  }

  test("filter by venue and collapse only the same listing, type and counter", () => {
    const stocks = [
      ticker("600519:XSHG", "SSE", "CNY"), ticker("600519:SSE", "SSE", "CNY"),
      ticker("000001:SSE", "SSE", "CNY", "INDEX"), ticker("000001:SZSE", "SZSE", "CNY"),
      ticker("0700:HKEX", "HKEX", "HKD"), ticker("80700:HKEX", "HKEX", "CNY"),
    ];
    for (const order of [stocks, [...stocks].reverse()]) {
      const rows = new Map(order.map(row => [row.metadata.ticker, row]));
      expect(savedNameMatches("平安", rows).size).toBe(0);
      expect(savedNameMatches("平安银行", rows).size).toBe(5);
      expect(savedNameMatches("平安银行:XSHG", rows).size).toBe(2);
      expect(savedNameMatches("平安银行:HKEX", rows).size).toBe(2);
      expect(savedNameMatches("平安银行:SZSE", rows).size).toBe(1);
      expect(savedNameMatches("平安银行:NYSE", rows).size).toBe(0);
    }
  });

  test("an entire saved phrase competes with the action, but a second spelling of the same stock adds no choice", async () => {
    const request = parseChineseReadOnlyRequest("平安银行 财报")!;
    const answer = await resolveChineseRequest(request);
    const row: ResultItem = { id: "stock", kind: "action", label: "FA", detail: "", category: "Panes", action() {} };
    const saved = new Map([["000001:XSHE", ticker("000001:XSHE", "SZSE", "CNY")]]);
    const list = () => includeSavedNames(answer, [row], saved, () => ({ ...row, id: "open" }), () => row);
    expect(list()).toEqual([row]);
    saved.set("600519:SSE", ticker("600519:SSE", "SSE", "CNY", "EQUITY", request.query));
    expect(list().map(item => [item.id, item.defaultSelectable])).toEqual([["open", false], ["stock", false]]);
  });

  test("verified and unverified saved rows share one section below whole-query matches in zh-CN", async () => {
    const previous = getLanguage();
    try {
      setLanguage("zh-CN");
      const request = parseChineseReadOnlyRequest("平安银行 财报")!;
      const answer = await resolveChineseRequest(request);
      const commandRow: ResultItem = { id: "stock", kind: "action", label: "FA", badge: "FA", detail: "", category: "Panes", action() {} };
      const saved = new Map([
        ["000858:SSE", ticker("000858:SSE", "SSE", "CNY", "EQUITY", request.query)],
        ["600519:SSE", ticker("600519:SSE", "SSE", "CNY")],
        ["UNVERIFIED", ticker("UNVERIFIED", "", "")],
      ]);
      const items = includeSavedNames(answer, [commandRow], saved, () => ({ ...commandRow, id: "open" }), () => commandRow);
      const sections = buildSections(items);
      expect(sections.map(section => section.category)).toEqual([
        t("Open saved security"),
        t("Saved"),
        t("Command matches"),
      ]);
      expect(sections[1]!.items.map(item => item.id)).toEqual([
        "saved:stock:600519:SSE",
        "unverified:UNVERIFIED",
      ]);
    } finally {
      setLanguage(previous);
    }
  });
});

test("a separate year word belongs to a Chinese price view, never its ticker or a write", async () => {
  for (const [text, action, security] of [
    ["贵州茅台 走势图 1年", "GP", "贵州茅台"], ["历史行情 贵州茅台 1Y", "HP", "贵州茅台"],
    ["贵州茅台 近一年 股价图", "GP", "贵州茅台"], ["近一年 历史价格 招行:HKEX", "HP", "招行:HKEX"],
    ["GP 茅台 1Y", "GP", "茅台"], ["沪深300ETF，历史行情，1年", "HP", "沪深300ETF"],
  ] as const) {
    expect(parseChineseRequest(text)).toMatchObject({ query: text, action, securityText: security, range: "1Y" });
  }
  for (const text of ["GP AAPL 1Y", "茅台走势图 1年", "贵州茅台 近一年走势图", "贵州茅台 1年 走势图 1Y",
    "贵州茅台 财报 1年", "贵州茅台 走势图 加入自选", "加入自选 茅台 1年", "贵州茅台 走势图 3M"]) {
    expect(parseChineseRequest(text) ?? {}).not.toHaveProperty("range", "1Y");
  }
  expect((await resolved("茅台 走势图 1年")).requiresChoice).toBe(true);
  const funds = await resolved("沪深300ETF 历史行情 1Y");
  expect(funds.listings.map(row => row.key)).toContain("159919:SZSE");
  const counters = await resolved("腾讯控股 走势图 1年");
  expect(counters.listings.map(row => row.key).sort()).toEqual(["0700:HKEX", "80700:HKEX"]);
  expect((await resolved("招行:HKEX 历史行情 1Y")).listings.map(item => item.key)).toEqual(["3968:HKEX"]);
  const wrong = parseChineseReadOnlyRequest("贵州茅台:SZSE 走势图 1年")!;
  expect((await resolveChineseRequest(wrong, { search: offlineSearch })).kind).toBe("error");
});
