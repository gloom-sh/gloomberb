import { afterEach, expect, test } from "bun:test";
import { createDataTableCsv } from "../../../../components/data-table/export";
import { sortableColumnLabel } from "../../../../components/data-table/sort-menu";
import { getBasePaneDisplayTitle } from "../../../../components/layout/pane/title";
import type { DataTableColumn } from "../../../../components";
import { setLanguage, t, type AppLanguage } from "../../../../i18n";
import { createPaneInstance, type PaneInstanceConfig } from "../../../../types/config";
import type { PaneDef } from "../../../../types/plugin";
import { displayWidth } from "../../../../utils/format";
import { cdsText } from "../cds/display";
import { loadBondBenchmark } from "../bond-calculator/client";
import { bandScaleText } from "../debt-maturities/model";
import { buildBondColumns } from "../trace-bonds/model";
import { buildAuctionColumns } from "../treasury-auctions/model";
import { chartFormulaLabel } from "../../equities/chart-composer/chart-display";
import {
  fixedIncomeAuctionEmpty,
  fixedIncomeBondError,
  fixedIncomeCashLineLabel,
  fixedIncomeColumnLabel,
  fixedIncomeCountOfTotal,
  fixedIncomeDate,
  fixedIncomeDebtBandScale,
  fixedIncomeError,
  fixedIncomeHKDate,
  fixedIncomeNotice,
  fixedIncomePartialDay,
  fixedIncomeRecovery,
  fixedIncomeText,
  fixedIncomeTraceIssuerFallback,
  fixedIncomeTraceNoHistory,
  fixedIncomeTraceNoPrints,
  localizeFixedIncomeColumns,
} from "./display";
import { fixedIncomeSettings } from "./index";

afterEach(() => setLanguage("en"));

function paneDef(paneId: string, name: string): PaneDef {
  return { id: paneId, name, icon: "B" } as PaneDef;
}

function titleOf(instance: PaneInstanceConfig, def: PaneDef): string {
  return getBasePaneDisplayTitle({} as never, instance, def);
}

test("localizes Fixed Income headers while CSV keeps the raw columns", () => {
  const columns: DataTableColumn[] = [
    { id: "share", label: "% TOTAL", width: 8, align: "right" },
    { id: "stopOut", label: "VS MED", width: 8, align: "right" },
    { id: "principal", label: "PRINCIPAL USD", width: 14, align: "right" },
    { id: "size", label: "Size", width: 7, align: "right" },
  ];
  const localized = localizeFixedIncomeColumns(columns, "zh-CN");
  expect(localized.map((column) => column.displayLabel)).toEqual(["占比", "较中位数", "本金 USD", "规模"]);
  expect(localized.map((column) => column.label)).toEqual(["% TOTAL", "VS MED", "PRINCIPAL USD", "Size"]);
  expect(localized.map((column) => column.id)).toEqual(["share", "stopOut", "principal", "size"]);
  for (const column of localized) {
    expect(column.width).toBeGreaterThanOrEqual(displayWidth(column.displayLabel!));
  }

  const csv = createDataTableCsv({
    columns: localized,
    items: [1],
    renderCell: (_row, column) => ({ text: column.label }),
  }).replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  expect(csv[0]).toBe("% TOTAL,VS MED,PRINCIPAL USD,Size");
  expect(csv[1]).toBe("% TOTAL,VS MED,PRINCIPAL USD,Size");
});

test("keeps non-Chinese display columns untouched and never leaks context keys", () => {
  const columns: DataTableColumn[] = [
    { id: "share", label: "% TOTAL", width: 8, align: "right" },
    { id: "last", label: "LAST", width: 8, align: "right" },
  ];
  for (const language of ["en", "zh-TW", "es", "ja", "ko"] as const) {
    setLanguage(language);
    const localized = localizeFixedIncomeColumns(columns, language);
    expect(localized.map((column) => column.label)).toEqual(["% TOTAL", "LAST"]);
    expect(localized.every((column) => column.displayLabel === undefined)).toBe(true);
    expect(fixedIncomeText("Last", language)).toBe("Last");
    expect(fixedIncomeText("5Y spread", language)).toBe("5Y spread");
    expect(fixedIncomeText("5Y spread", language)).not.toContain("fixed-income:");
    expect(localizeFixedIncomeColumns(columns, language)).toHaveLength(2);
  }
});

test("separates Fixed Income, CDS, and chart formula vocabulary", () => {
  setLanguage("zh-CN");
  expect(fixedIncomeText("Spread")).toBe("国债利差");
  expect(cdsText("SPREAD")).toBe("利差");
  expect(chartFormulaLabel("spread", "zh-CN")).toBe("差值");
  expect(fixedIncomeText("Last")).toBe("最新成交");
  expect(fixedIncomeText("Trades")).toBe("Trades");
  expect(fixedIncomeText("Coverage")).toBe("Coverage");

  for (const language of ["en", "zh-TW", "es", "ja", "ko"] as AppLanguage[]) {
    expect(fixedIncomeText("Spread", language)).toBe("Spread");
    expect(cdsText("SPREAD", language)).toBe("SPREAD");
    expect(chartFormulaLabel("spread", language)).toBe("Spread");
    expect(fixedIncomeText("Last", language)).toBe("Last");
  }
});

test("translates generated Fixed Income and catalog titles without changing persisted titles", () => {
  const fixedIncome = paneDef("fixed-income", "Fixed Income");
  const catalog = paneDef("data-catalog", "Data Catalog");
  const chart = paneDef("chart-composer", "Chart");

  setLanguage("zh-CN");
  const fixedInstance = createPaneInstance("fixed-income", { title: "Fixed Income AAPL" });
  const custom = createPaneInstance("fixed-income", { title: "AAPL desk notes" });
  const catalogInstance = createPaneInstance("data-catalog", { title: "Catalog · CPI" });
  const customChart = createPaneInstance("chart-composer", { title: "Custom Chart" });
  const customTitle = createPaneInstance("chart-composer", { title: "My AAPL Study" });
  const seriesChart = createPaneInstance("chart-composer", { title: "G AAPL 5Y CDS spread" });

  expect(titleOf(fixedInstance, fixedIncome)).toBe("固定收益 AAPL");
  expect(titleOf(custom, fixedIncome)).toBe("AAPL desk notes");
  expect(titleOf(catalogInstance, catalog)).toBe("目录 · CPI");
  expect(titleOf(customChart, chart)).toBe("自定义图表");
  expect(titleOf(customTitle, chart)).toBe("My AAPL Study");
  expect(titleOf(seriesChart, chart)).toBe("G AAPL 5年期 CDS 利差");
  expect(fixedInstance.title).toBe("Fixed Income AAPL");
  expect(catalogInstance.title).toBe("Catalog · CPI");

  setLanguage("en");
  expect(titleOf(fixedInstance, fixedIncome)).toBe("Fixed Income AAPL");
  expect(titleOf(catalogInstance, catalog)).toBe("Catalog · CPI");
  for (const language of ["zh-TW", "es", "ja", "ko"] as AppLanguage[]) {
    setLanguage(language);
    expect(titleOf(fixedInstance, fixedIncome)).toBe("Fixed Income AAPL");
    expect(titleOf(seriesChart, chart)).toBe("G AAPL 5Y CDS spread");
  }
});

test("localizes Fixed Income errors, empty states, dates, and footer wording", () => {
  setLanguage("zh-CN");
  expect(fixedIncomeBondError("Coupon must be a number", "zh-CN")).toBe("票息必须为数字");
  expect(fixedIncomeBondError("Coupon must be a number; use a dot: 5,5", "zh-CN"))
    .toBe("票息必须为数字；请使用小数点：5,5");
  expect(fixedIncomeBondError("Yield must exceed -200%", "zh-CN")).toBe("收益率必须高于 -200%");
  expect(fixedIncomeBondError("Price is outside the supported numeric range", "en"))
    .toBe("Price is outside the supported numeric range");

  expect(fixedIncomeError("FRED: unexpected FRED metadata", "zh-CN")).toBe("FRED：FRED 元数据异常");
  expect(fixedIncomeError("ABC: no observations", "zh-CN")).toBe("ABC：没有可用观测");
  expect(fixedIncomeNotice("Issuer-name lookup failed.", "zh-CN")).toBe("发行人名称查询失败。");
  expect(fixedIncomeNotice("FRED coverage: 2025-01-01 to 2026-12-31. Earlier dates are unavailable from this source.", "zh-CN"))
    .toBe("FRED 覆盖范围：2025-01-01 至 2026-12-31。更早数据在该数据源不可用。");

  expect(fixedIncomeAuctionEmpty("us", true, "the last 120 days", true, "zh-CN").title).toBe("没有匹配的拍卖。");
  expect(fixedIncomeAuctionEmpty("us", true, "the last 120 days", true, "zh-CN").hint).toContain("历史窗口");
  expect(fixedIncomeAuctionEmpty("us", true, "the last 120 days", true, "zh-CN").hint).toContain("类型、基准（10Y）");
  expect(fixedIncomeAuctionEmpty(
    "us",
    true,
    "the last 120 days",
    true,
    "en",
    "announced auctions",
    "type, benchmark (10Y), term, CUSIP, or date (YYYY-MM-DD)",
  )).toEqual({
    title: "No matching announced auctions.",
    hint: "Searched the last 120 days; older announced auctions are in the History window setting. Search by type, benchmark (10Y), term, CUSIP, or date (YYYY-MM-DD).",
  });

  expect(fixedIncomeCashLineLabel("Opening balance", "zh-CN")).toBe("期初余额");
  expect(fixedIncomeCashLineLabel("Closing balance", "zh-CN")).toBe("期末余额");
  expect(fixedIncomeCashLineLabel("Deposits", "zh-CN")).toBe("存入");
  expect(fixedIncomeCashLineLabel("Withdrawals", "zh-CN")).toBe("提取");
  expect(fixedIncomeCashLineLabel("Opening balance", "en")).toBe("Opening balance");
  expect(fixedIncomeText("stale", "zh-CN")).toBe("已过期");
  expect(fixedIncomeText("stale", "en")).toBe("stale");
  expect(fixedIncomeCountOfTotal("3", "5", "zh-CN")).toBe("3 / 5");

  expect(fixedIncomeHKDate("2026-12-18", "zh-CN")).toBe("2026年12月18日");
  expect(fixedIncomeHKDate("2026-12", "zh-CN")).toBe("2026年12月");
  expect(fixedIncomeDate("2026-12-18", "zh-CN")).toBe("2026年12月18日");
  expect(fixedIncomeDate("2026-12-18", "en")).toBe("2026-12-18");
  expect(fixedIncomePartialDay(12, "last 10:30", "zh-CN")).toBe("截至目前，12 笔成交，最近成交 10:30");
  expect(fixedIncomePartialDay(12, "last 10:30", "en")).toBe("last 10:30");
  expect(fixedIncomeRecovery(40, "zh-CN")).toBe("回收率 40%");

  expect(fixedIncomeTraceNoHistory(null, true, "zh-CN")).toBe("尚无保留成交；正在读取来源更早的成交记录。");
  expect(fixedIncomeTraceNoHistory("2026-12-01", false, "zh-CN")).toBe("自 2026-12-01 起无保留成交。");
  expect(fixedIncomeTraceNoPrints({ text: "AAPL" }, "2026-12-18", null, "zh-CN"))
    .toBe("AAPL 在 2026年12月18日 暂无成交记录。");
  expect(fixedIncomeTraceNoPrints({ text: "AAPL" }, "2026-12-18", { name: "Apple" }, "en"))
    .toBe("No prints for AAPL or Apple on 2026-12-18.");
  expect(fixedIncomeTraceIssuerFallback(
    { text: "AAPL" },
    { linked: true, company: "Apple Inc.", name: "Apple" },
    "zh-CN",
  )).toBe("正在显示与 Apple Inc. 关联的债券。");
});

test("keeps currency and acronym suffixes when localizing known Fixed Income labels", () => {
  setLanguage("zh-CN");
  expect(fixedIncomeColumnLabel("PRINCIPAL USD", "zh-CN")).toBe("本金 USD");
  expect(fixedIncomeColumnLabel("Outstanding EUR", "zh-CN")).toBe("未偿金额 EUR");
  expect(fixedIncomeColumnLabel("VS MED", "zh-CN")).toBe("较中位数");
  expect(fixedIncomeColumnLabel("VS AVG/MED", "zh-CN")).toBe("较均值/中位");
  expect(fixedIncomeColumnLabel("CUSIP", "zh-CN")).toBe("CUSIP");
  expect(fixedIncomeColumnLabel("PRINCIPAL USD", "en")).toBe("PRINCIPAL USD");
});

test("preserves standard column labels when no context translation exists", () => {
  const columns: DataTableColumn[] = [
    { id: "cusip", label: "CUSIP", width: 9, align: "left" },
    { id: "internalRef", label: "Custom Header", width: 13, align: "left" },
  ];
  const localized = localizeFixedIncomeColumns(columns, "zh-CN");
  expect(localized.map((column) => column.displayLabel)).toEqual([undefined, undefined]);
  expect(localized.map((column) => column.label)).toEqual(["CUSIP", "Custom Header"]);
  expect(localized.map((column) => sortableColumnLabel(column))).toEqual(["CUSIP", "Custom Header"]);
  expect(localized.map((column) => column.id)).toEqual(["cusip", "internalRef"]);
});

test("keeps CUSIP display names aligned across auctions, bond tape, and Sort by", () => {
  const rawColumns: DataTableColumn[][] = [
    buildAuctionColumns({ view: "results" }),
    buildAuctionColumns({ view: "after" }),
    buildBondColumns(260),
  ];
  for (const columns of rawColumns) {
    const rawCusip = columns.find((column) => column.id === "cusip");
    expect(rawCusip?.label).toBe("CUSIP");
    expect(rawCusip?.displayLabel).toBeUndefined();
    const localized = localizeFixedIncomeColumns(columns, "zh-CN");
    const cusip = localized.find((column) => column.id === "cusip")!;
    expect(cusip.label).toBe("CUSIP");
    expect(cusip.displayLabel ?? cusip.label).toBe("CUSIP");
    expect(sortableColumnLabel(cusip)).toBe("CUSIP");
    expect(localized.map((column) => column.id)).toEqual(columns.map((column) => column.id));
  }
});

test("localizes Debt Maturities band scales with stated and unstated scale", () => {
  for (const [scale, unit] of [[1e9, "十亿"], [1e6, "百万"], [1e3, "千"]] as const) {
    for (const stated of [true, false]) {
      const raw = bandScaleText("USD", scale, stated);
      const expected = `USD ${unit}${stated ? "" : "，未注明单位量级"}`;
      expect(fixedIncomeDebtBandScale(raw, "zh-CN")).toBe(expected);
      for (const language of ["en", "zh-TW", "es", "ja", "ko"] as AppLanguage[]) {
        expect(fixedIncomeDebtBandScale(raw, language)).toBe(raw);
      }
    }
  }
  expect(fixedIncomeDebtBandScale("HKD millions, scale not stated", "zh-CN"))
    .toBe("HKD 百万，未注明单位量级");
  expect(fixedIncomeDebtBandScale("USD, scale not stated", "zh-CN"))
    .toBe("USD，未注明单位量级");
});

test("localizes Bond Calculator benchmark errors and notices at the UI boundary", async () => {
  const benchmark = await loadBondBenchmark(async () => [
    { maturityYears: 0, yield: 1 },
    { maturityYears: 1, yield: 4, asOf: "not-a-date", stale: true, error: true },
  ]);
  expect(benchmark.notices).toEqual([
    "Some Treasury points have an invalid response shape.",
    "Treasury curve includes cached observations after a source failure.",
    "Some Treasury observations are unavailable.",
    "Some Treasury observation dates are missing or invalid.",
  ]);
  await expect(loadBondBenchmark(async () => ({}))).rejects.toThrow("Treasury curve response is unavailable");
  const expected = new Map([
    ["Treasury curve response is unavailable", "美国国债收益率曲线响应不可用"],
    ["Some Treasury points have an invalid response shape.", "部分美国国债收益率数据点的响应结构无效。"],
    ["Treasury curve includes cached observations after a source failure.", "数据源失败后，美国国债收益率曲线包含缓存观测值。"],
    ["Some Treasury observations are unavailable.", "部分美国国债收益率观测数据不可用。"],
    ["Some Treasury observation dates are missing or invalid.", "部分美国国债收益率观测日期缺失或无效。"],
  ]);
  for (const [message, translation] of expected) {
    expect(fixedIncomeNotice(message, "zh-CN")).toBe(translation);
    for (const language of ["en", "zh-TW", "es", "ja", "ko"] as AppLanguage[]) {
      expect(fixedIncomeNotice(message, language)).toBe(message);
    }
  }
  expect(fixedIncomeError("Treasury curve response is unavailable", "zh-CN"))
    .toBe("美国国债收益率曲线响应不可用");
  expect(fixedIncomeError("Treasury curve response is unavailable", "en"))
    .toBe("Treasury curve response is unavailable");
});

test("localizes Fixed Income column tooltips without rewriting raw export columns", () => {
  const columns: DataTableColumn[] = [
    {
      id: "stopOut",
      label: "VS MED",
      title: "Stop-out vs median yield (average before November 1998), bp",
      width: 8,
      align: "right",
    },
    {
      id: "btcPctl",
      label: "B/C PCTL",
      title: "Bid-to-cover percentile against the tenor's last 24 auctions",
      width: 8,
      align: "right",
    },
  ];
  const localized = localizeFixedIncomeColumns(columns, "zh-CN");
  expect(localized.map((column) => column.title)).toEqual([
    "最高中标收益率较中位数（1998 年 11 月前为平均值），bp",
    "认购倍数：相对该期限最近 24 次拍卖的百分位",
  ]);
  expect(localized.map((column) => column.label)).toEqual(["VS MED", "B/C PCTL"]);
  expect(localizeFixedIncomeColumns(columns, "en").map((column) => column.title))
    .toEqual(columns.map((column) => column.title));
});

test("localizes Fixed Income settings without polluting shared short words in other panes", () => {
  setLanguage("zh-CN");
  const settings = fixedIncomeSettings("zh-CN");
  expect(settings.title).toBe("固定收益设置");
  const region = settings.fields.find((field) => field.key === "region");
  expect(region?.label).toBe("信用利差地区");
  if (region?.type === "select") {
    expect(region.options.map((option) => option.label)).toEqual(["全部", "美国", "欧元区", "新兴市场", "亚洲"]);
  }
  const history = settings.fields.find((field) => field.key === "historyDays");
  expect(history?.label).toBe("历史窗口");
  if (history?.type === "select") {
    expect(history.options.map((option) => option.label)).toEqual([
      "30 天",
      "90 天",
      "120 天（默认）",
      "1 年",
      "5 年",
      "10 年",
      "自 1979 年以来的全部",
    ]);
  }
  expect(t("US")).toBe("US");
  expect(t("Asia")).toBe("Asia");
  expect(t("30 days")).toBe("30 days");

  for (const language of ["en", "zh-TW", "es", "ja", "ko"] as AppLanguage[]) {
    expect(fixedIncomeSettings(language).title).toBe("Fixed Income Settings");
  }
});
