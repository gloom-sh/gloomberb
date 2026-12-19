import { describe, expect, test } from "bun:test";
import { getLanguage, setLanguage, t } from "../../../../i18n";
import { createInitialState } from "../../../../state/app/context";
import { createTestTicker } from "../../../../test-support/ticker";
import { createDefaultConfig } from "../../../../types/config";
import type { PaneTemplateDef } from "../../../../types/plugin";
import type { CommandBarActionRuntime } from "../../action-runtime";
import type { ResultItem } from "../../list/model";
import {
  parseChineseRequest,
  parseChineseReadOnlyRequest,
  parseChineseWriteRequest,
  resolveChineseRequest,
  resolveChineseReadOnlyRequest,
  resolveChineseWriteRequest,
  type ChineseReadOnlyActionId,
  type ChineseWriteRequest,
} from "./chinese-request";
import {
  buildChineseReadOnlyActionItems,
  type ChineseReadOnlyActionTemplate,
} from "./chinese-request-items";
import {
  buildChineseWriteActionItems,
  chineseListingChoice,
  chineseWriteTargetPreview,
} from "./chinese-write-items";
import type { QuickAddListing } from "../../../../tickers/collection-listings";

const offlineSearch = async () => [];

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

  test("prefers a complete listing name and defers bare or unseparated action-like words", async () => {
    expect(parseChineseReadOnlyRequest("财报")).toBeNull();
    for (const query of ["财报日历", "港股分红", "央企分红"]) {
      const resolution = await resolveChineseReadOnlyRequest(parseChineseReadOnlyRequest(query)!, { search: offlineSearch });
      expect(resolution.kind, query).toBe("deferred");
    }
    expect((await resolved("港股分红 财报")).listings.map((listing) => listing.key)).toEqual(["513820:SSE"]);
    expect((await resolved("港股分红 分红")).listings.map((listing) => listing.key)).toEqual(["513820:SSE"]);

    // A complete published short name used as the security phrase still reaches the requested action.
    const scanned = await resolved("港股分红 财务报表");
    expect(scanned.listings.map((listing) => listing.key)).toEqual(["513820:SSE"]);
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
      name: "600519:SSE",
      disabled: false,
    });
    expect(items[0]?.label).toContain("贵州茅台");
    expect(opened).toEqual([]);
    items[0]!.action();
    expect(opened).toEqual([{ code: "FA", arg: "600519:SSE" }]);
    items[1]!.action();
    expect(opened.at(-1)).toEqual({ code: "ERN" });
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
        "股息率 · 腾讯控股",
        "股息率 · 腾讯控股-R",
      ]);
      expect(items.map((item) => item.name)).toEqual(["0700:HKEX", "80700:HKEX"]);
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
        lines: [{ segments: [{ text: "600519:SSE → 我的自选", emphasis: "muted" }] }],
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

      state.tickers.set("600519", createTestTicker("600519", "Kweichow Moutai", {
        exchange: "SSE", currency: "CNY", assetCategory: "EQUITY", watchlists: ["w1", "w2"],
      }));
      expect(chineseWriteTargetPreview(state, "main", "watchlist", listing)).toBe(t("Already on watchlist"));

      const threeConfig = { ...config, watchlists: [...config.watchlists, { id: "w3", name: "第三个列表" }] };
      const three = createInitialState(threeConfig);
      three.tickers.set("600519", createTestTicker("600519", "Kweichow Moutai", {
        exchange: "SSE", currency: "CNY", assetCategory: "EQUITY", watchlists: ["w1"],
      }));
      expect(chineseWriteTargetPreview(three, "main", "watchlist", listing)).toBe(t("Choose a watchlist"));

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
});
