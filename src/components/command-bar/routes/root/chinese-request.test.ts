import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { getLanguage, setLanguage, t } from "../../../../i18n";
import { createTestDataProvider } from "../../../../test-support/data-provider";
import type { PaneTemplateDef } from "../../../../types/plugin";
import { readListingNames, type ListingMatches } from "../../../../tickers/search/listing-names";
import type { CommandBarActionRuntime } from "../../action-runtime";
import type { ResultItem } from "../../list/model";
import {
  parseChineseReadOnlyRequest,
  resolveChineseReadOnlyRequest,
  useChineseReadOnlyRequest,
  type ChineseReadOnlyActionId,
  type ChineseReadOnlyRequestState,
} from "./chinese-request";
import {
  buildChineseReadOnlyActionItems,
  type ChineseReadOnlyActionTemplate,
} from "./chinese-request-items";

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
      const snapshots: ChineseReadOnlyRequestState[] = [];
      function Probe({ query, enabled }: { query: string; enabled: boolean }) {
        snapshots.push(useChineseReadOnlyRequest({ query, enabled, dataProvider, search, readNames }));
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
