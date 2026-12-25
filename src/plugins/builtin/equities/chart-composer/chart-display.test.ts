import { afterEach, expect, test } from "bun:test";
import { setLanguage, type AppLanguage } from "../../../../i18n";
import { listTimeSeriesFields } from "../../../../time-series/field-catalog";
import { validateChartSpec } from "../../../../time-series/spec";
import type { ChartSpec } from "../../../../time-series/types";
import { createDataTableCsv } from "../../../../components/data-table/export";
import type { DataTableColumn } from "../../../../components";
import type { SeriesCatalogSuggestion } from "./series-catalog";
import {
  chartAutoResolutionLabel,
  chartCandleColourLabel,
  chartCatalogEmptyCopy,
  chartCatalogFrequencyLabel,
  chartCatalogGroupLabel,
  chartErrorMessage,
  chartFieldLabel,
  chartFormulaDescription,
  chartFormulaLabel,
  chartPaletteDisplayName,
  chartPanelLabel,
  chartPeriodLabel,
  chartPeriodNoun,
  chartRvEstimatorLabel,
  chartScaleLabel,
  chartSeriesNameCell,
  chartSeriesDisplayLabel,
  chartSeriesSpecDisplayLabel,
  chartStyleLabel,
  chartSuggestionDisplay,
  chartTimingLabel,
  chartTransformLabel,
  chartVisibilityLabel,
  localizeChartCatalogColumns,
} from "./chart-display";
import { parseFormulaExpression } from "./formula";
import { buildPriceChartPreset } from "./presets";
import { parseChartExpression } from "./series-expression";
import { CHART_SPEC_SETTING_KEY } from "./chart-spec";
import {
  buildChartComposerPaneSettingsDef,
  chartFormulaOptions,
  chartStudyOptionsFor,
  chartStudyPeriodTitle,
  chartStudySettingLabel,
} from "./settings";

afterEach(() => setLanguage("en"));

test("localizes all time-series field labels without changing field ids", () => {
  const fields = listTimeSeriesFields();
  const byId = new Map(fields.map((field) => [field.id, field]));
  expect(chartFieldLabel(byId.get("market.open")!, "zh-CN")).toBe("开盘价");
  expect(chartFieldLabel(byId.get("market.close")!, "zh-CN")).toBe("收盘价");
  expect(chartFieldLabel(byId.get("fundamental.totalRevenue")!, "zh-CN")).toBe("营收");
  expect(chartFieldLabel(byId.get("fundamental.depreciationAndAmortization")!, "zh-CN", true)).toBe("D&A");
  expect(chartFieldLabel(byId.get("valuation.realizedNtmPE")!, "zh-CN")).toBe("已实现未来 12 个月市盈率");
  expect(chartFieldLabel(byId.get("market.open")!, "en")).toBe("Open");
  for (const field of fields) {
    expect(chartFieldLabel(field, "zh-CN")).not.toContain("chart:field:");
    expect(chartFieldLabel(field, "zh-TW")).toBe(field.label);
  }
});

test("localizes Data Catalog headers and cells while CSV keeps the raw values", () => {
  const columns: DataTableColumn[] = localizeChartCatalogColumns([
    { id: "series", label: "SERIES", width: 18, align: "left" },
    { id: "frequency", label: "FREQ", width: 9, align: "left" },
  ], "zh-CN");
  expect(columns.map((column) => column.displayLabel)).toEqual(["序列", "频率"]);
  const csv = createDataTableCsv({
    columns,
    items: [{ name: "AAPL · Revenue", frequency: "Daily" }],
    renderCell: (row, column) => column.id === "series"
      ? chartSeriesNameCell(row.name, "zh-CN")
      : {
        text: chartCatalogFrequencyLabel(row.frequency, "zh-CN"),
        value: row.frequency,
        reportText: row.frequency,
      },
  }).replace(/^\uFEFF/, "").trim().split(/\r?\n/);
  expect(csv).toEqual(["SERIES,FREQ", "AAPL · Revenue,Daily"]);
});

test("localizes catalog groups, frequencies, and suggestion descriptions", () => {
  setLanguage("zh-CN");
  expect(chartCatalogGroupLabel("All", "zh-CN")).toBe("全部");
  expect(chartCatalogGroupLabel("Securities", "zh-CN")).toBe("证券");
  expect(chartCatalogGroupLabel("Defense & fiscal", "zh-CN")).toBe("国防与财政");
  expect(chartCatalogGroupLabel("Your series", "zh-CN")).toBe("自建序列");
  expect(chartCatalogFrequencyLabel("Intraday", "zh-CN")).toBe("日内");
  expect(chartCatalogFrequencyLabel("Quarterly", "zh-CN")).toBe("季频");
  expect(chartCatalogFrequencyLabel("Irregular", "zh-CN")).toBe("不定期");

  expect(chartCatalogEmptyCopy({ title: "Loading catalog…" }, "zh-CN")).toEqual({ title: "正在加载目录…" });
  expect(chartCatalogEmptyCopy({ title: 'No series matching "CPI"', hint: "Press / to search." }, "zh-CN")).toEqual({
    title: "没有与“CPI”匹配的序列",
    hint: "按 / 搜索。",
  });

  const suggestion = {
    id: "aapl:revenue",
    label: "AAPL · Revenue",
    description: "Apple Inc. · Fundamentals · Daily",
    detail: "Daily",
    expression: { kind: "security", symbol: "AAPL", fieldId: "fundamental.totalRevenue" },
  } as SeriesCatalogSuggestion;
  expect(chartSuggestionDisplay(suggestion, "zh-CN")).toEqual({
    label: "AAPL · 营收",
    description: "Apple Inc. · 基本面 · 日频",
    detail: "日频",
  });
  expect(chartSuggestionDisplay(suggestion, "en")).toEqual({
    label: "AAPL · Revenue",
    description: "Apple Inc. · Fundamentals · Daily",
    detail: "Daily",
  });
  expect(chartSuggestionDisplay({
    id: "plugin:test",
    label: "Macro series",
    description: "Plugin series from macro",
    detail: "Plugin",
    expression: { kind: "capability", capabilityId: "macro", seriesId: "test" },
  } as SeriesCatalogSuggestion, "zh-CN").description).toBe("来自 macro 的插件序列");
});

test("localizes series labels, formulas, styles, panels, and editor vocabulary", () => {
  expect(chartSeriesDisplayLabel("AAPL · Revenue", "zh-CN")).toBe("AAPL · 营收");
  expect(chartSeriesDisplayLabel("AAPL Price · Apple", "zh-CN")).toBe("AAPL 价格 · Apple");
  expect(chartSeriesDisplayLabel("5Y CDS spread", "zh-CN")).toBe("5年期 CDS 利差");
  expect(chartSeriesDisplayLabel("My Custom Study", "zh-CN")).toBe("My Custom Study");
  expect(chartSeriesDisplayLabel("5Y CDS spread", "en")).toBe("5Y CDS spread");
  expect(chartSeriesDisplayLabel("5Y CDS spread", "zh-TW")).toBe("5Y CDS spread");
  expect(chartSeriesSpecDisplayLabel({
    id: "cds-1",
    source: { kind: "capability", capabilityId: "credit", seriesId: "single-name-5y" },
    label: "5Y CDS spread",
    transform: "raw",
    axis: "auto",
    panelId: "main",
    style: "line",
    interpolation: "none",
  }, "zh-CN")).toBe("5年期 CDS 利差");

  const formula = chartFormulaOptions("zh-CN");
  expect(formula.map((option) => [option.value, option.label, option.description])).toEqual([
    ["ratio", "比率", "第一条序列除以第二条序列。"],
    ["spread", "差值", "第一条序列减去第二条序列。"],
    ["correlation", "20 期相关性", "在共同观测时点上计算 20 期滚动回报相关性。"],
  ]);
  expect(chartFormulaOptions("en").map((option) => option.label)).toEqual(["Ratio", "Spread", "Correlation 20"]);
  expect(chartFormulaLabel("spread", "zh-CN")).toBe("差值");
  expect(chartFormulaLabel("spread", "en")).toBe("Spread");
  expect(chartFormulaDescription("ratio", "zh-CN")).toBe("第一条序列除以第二条序列。");

  expect(chartStyleLabel("candles", "zh-CN")).toBe("K 线");
  expect(chartStyleLabel("hollow", "zh-CN")).toBe("空心 K 线");
  expect(chartStyleLabel("line", "zh-CN")).toBe("折线");
  expect(chartStyleLabel("candles", "en")).toBe("Candles");
  expect(chartTransformLabel("index100", "zh-CN")).toBe("指数化 100");
  expect(chartTransformLabel("yoy", "zh-CN")).toBe("同比");
  expect(chartPeriodLabel("daily", "zh-CN")).toBe("日");
  expect(chartPeriodNoun("quarterly", "zh-CN")).toBe("季度");
  expect(chartScaleLabel("log", "zh-CN")).toBe("对数");
  expect(chartVisibilityLabel("hidden", "zh-CN")).toBe("隐藏");
  expect(chartTimingLabel("available-at", "zh-CN")).toBe("发布日期");
  expect(chartPanelLabel({ id: "panel-2", label: "Panel 2" }, "zh-CN")).toBe("面板 2");
  expect(chartPanelLabel({ id: "formula", label: "Formula" }, "zh-CN")).toBe("公式");
  expect(chartPanelLabel({ id: "main" }, "zh-CN")).toBe("主图");
  expect(chartPanelLabel({ id: "volume", label: "Volume" }, "zh-CN")).toBe("成交量");
  expect(chartPaletteDisplayName("Orange", "zh-CN")).toBe("橙色");
  expect(chartPaletteDisplayName("#f5a524", "zh-CN")).toBe("#f5a524");
  expect(chartCandleColourLabel("change", "zh-CN")).toBe("按涨跌着色");
  expect(chartRvEstimatorLabel("close-to-close", "zh-CN")).toBe("收盘至收盘（Close-to-close）");
  expect(chartAutoResolutionLabel("1h", "zh-CN")).toBe("自动（1h）");
  expect(chartAutoResolutionLabel("1h", "en")).toBe("Auto (1h)");
});

test("builds language-aware Chart Settings while preserving option values and spec values", () => {
  const spec = buildPriceChartPreset("AAPL");
  const zh = buildChartComposerPaneSettingsDef({ chartSpec: spec }, "AAPL", "zh-CN");
  const en = buildChartComposerPaneSettingsDef({ chartSpec: spec }, "AAPL", "en");
  expect(zh.title).toBe("图表设置");
  expect(en.title).toBe("Chart Settings");
  expect(zh.fields.map((field) => field.key)).toEqual(en.fields.map((field) => field.key));
  expect(zh.fields.find((field) => field.key === "chartSeries")?.label).toBe("序列");
  expect(zh.fields.find((field) => field.key === "chartSeries")?.description).toContain("按 S");
  const formulas = zh.fields.find((field) => field.key === "chartFormulas");
  expect(formulas?.type).toBe("multi-select");
  if (formulas?.type === "multi-select") {
    expect(formulas.options.map((option) => option.value)).toEqual(["ratio", "spread", "correlation"]);
    expect(formulas.options.map((option) => option.label)).toEqual(["比率", "差值", "20 期相关性"]);
  }
  const resolution = zh.fields.find((field) => field.key === "chartResolution");
  if (resolution?.type === "select") {
    expect(resolution.options.find((option) => option.value === "auto")?.label).toBe("自动");
    expect(resolution.options.some((option) => option.value === "1m")).toBe(true);
  }
  const candle = zh.fields.find((field) => field.key === "chartCandleColours");
  if (candle?.type === "select") {
    expect(candle.options.map((option) => option.label)).toEqual(["自动", "按序列着色", "按涨跌着色"]);
  }
  expect(zh.values?.chartSeries).toBe("AAPL:market.ohlcv");
  expect(en.values?.chartSeries).toBe("AAPL:market.ohlcv");

  const indicators = zh.fields.find((field) => field.key === "chartIndicators");
  if (indicators?.type === "multi-select") {
    expect(indicators.options.find((option) => option.value === "sma20")?.label).toBe("简单移动平均线（SMA 20）");
    expect(indicators.options.find((option) => option.value === "volume-profile")?.description).toContain("价值区");
  }
  expect(chartStudyPeriodTitle("sma20", "zh-CN")).toBe("简单移动平均线周期");
  expect(chartStudySettingLabel("anchored-vwap", null, "zh-CN")).toBe("锚定 VWAP");
  expect(chartStudyOptionsFor(spec, "zh-CN").find((option) => option.value === "rsi14")?.label)
    .toBe("相对强弱指标（RSI 14）");
});

test("accepts the displayed zh-CN date examples through Chart Settings applyValue", async () => {
  const spec = buildPriceChartPreset("AAPL");
  const zh = buildChartComposerPaneSettingsDef({ chartSpec: spec }, "AAPL", "zh-CN");
  const zhDate = zh.fields.find((field) => field.key === "chartDateWindow");
  expect(zhDate?.type).toBe("text");
  if (zhDate?.type === "text") {
    expect(zhDate.placeholder).toBe("2025-01-01 至 2026-01-01");
    expect(zhDate.description).toContain("2026-10-01 至 2026-10-20");
    const cases = [
      [zhDate.placeholder!, "2025-01-01", "2026-01-01"],
      ["2026-10-01 至 2026-10-20", "2026-10-01", "2026-10-20"],
      ["2026-10-01至2026-10-20", "2026-10-01", "2026-10-20"],
      ["2026-10-01 to 2026-10-20", "2026-10-01", "2026-10-20"],
      ["2026-10-01 through 2026-10-20", "2026-10-01", "2026-10-20"],
      ["2026-10-01..2026-10-20", "2026-10-01", "2026-10-20"],
      ["2026-10-01 – 2026-10-20", "2026-10-01", "2026-10-20"],
      ["2026-10-01 — 2026-10-20", "2026-10-01", "2026-10-20"],
      ["2026-10-01, 2026-10-20", "2026-10-01", "2026-10-20"],
    ] as const;
    for (const [value, start, end] of cases) {
      const next = await zh.applyValue!({ chartSpec: spec }, zhDate, value, {} as never);
      expect((next[CHART_SPEC_SETTING_KEY] as ChartSpec).viewport.dateWindow).toEqual({ start, end });
    }
  }

  const en = buildChartComposerPaneSettingsDef({ chartSpec: spec }, "AAPL", "en");
  const enDate = en.fields.find((field) => field.key === "chartDateWindow");
  expect(enDate?.type).toBe("text");
  if (enDate?.type === "text") {
    expect(enDate.placeholder).toBe("2025-01-01 to 2026-01-01");
    const next = await en.applyValue!({ chartSpec: spec }, enDate, enDate.placeholder!, {} as never);
    expect((next[CHART_SPEC_SETTING_KEY] as ChartSpec).viewport.dateWindow)
      .toEqual({ start: "2025-01-01", end: "2026-01-01" });
  }
});

test("localizes validation errors raised through Chart Settings applyValue", () => {
  const spec = buildPriceChartPreset("AAPL");
  const def = buildChartComposerPaneSettingsDef({ chartSpec: spec }, "AAPL", "zh-CN");
  expect(() => def.applyValue?.(
    { chartSpec: spec },
    { key: "chartDateWindow", label: "日期区间", type: "text" } as never,
    "2026-01-01 to garbage",
    {} as never,
  )).toThrow("请使用日期格式为");
  expect(() => def.applyValue?.(
    { chartSpec: spec },
    { key: "chartFormulas", label: "公式", type: "multi-select" } as never,
    ["not-a-formula"],
    {} as never,
  )).toThrow("请选择有效的公式选项。");
  expect(() => def.applyValue?.(
    { chartSpec: spec },
    { key: "chartRange", label: "区间", type: "text" } as never,
    42,
    {} as never,
  )).toThrow("区间必须是文本。");
});

test("localizes formula and chart-spec errors while preserving expressions and field ids", () => {
  setLanguage("en");
  const invalidBloomberg = (() => {
    try { parseChartExpression("AAPL US Equity"); return ""; } catch (error) { return (error as Error).message; }
  })();
  expect(chartErrorMessage(invalidBloomberg, "zh-CN")).toContain("Bloomberg");
  expect(chartErrorMessage(invalidBloomberg, "zh-CN")).toContain("请使用 SYMBOL");
  expect(chartErrorMessage(invalidBloomberg, "zh-CN")).not.toContain("Use SYMBOL");
  expect(chartErrorMessage(invalidBloomberg, "en")).toBe(invalidBloomberg);

  const pair = (() => {
    try { parseChartExpression("EUR USD"); return ""; } catch (error) { return (error as Error).message; }
  })();
  expect(chartErrorMessage(pair, "zh-CN")).toContain("货币对");
  expect(chartErrorMessage(pair, "zh-CN")).toContain("EUR/USD");

  const formulaError = (() => {
    try { parseFormulaExpression("(42*HO=F"); return ""; } catch (error) { return (error as Error).message; }
  })();
  expect(chartErrorMessage(formulaError, "zh-CN")).toBe("“(42*HO=F”中的括号不配对。");
  expect(chartErrorMessage("A formula cannot be divided by 0.", "zh-CN")).toBe("公式不能除以 0。");
  expect(chartErrorMessage("A leverage factor is a nonzero multiple of at most 5, such as 3 or -3.", "zh-CN"))
    .toBe("杠杆倍数必须是不超过 5 的非零倍数，例如 3 或 -3。");
  expect(chartErrorMessage("Divide the whole formula by a number or a series, such as /3 or /EURUSD=X.", "zh-CN"))
    .toBe("请将整个公式除以数字或序列，例如 /3 或 /EURUSD=X。");
  const bracketsError = (() => {
    try { parseFormulaExpression("(42*HO=F / 2)"); return ""; } catch (error) { return (error as Error).message; }
  })();
  expect(chartErrorMessage(bracketsError, "zh-CN"))
    .toBe("请用括号括住整个公式再除以数字或序列，例如 (42*HO=F - BZ=F)/EURUSD=X。");

  expect(chartErrorMessage("Date window must be text.", "zh-CN")).toBe("日期区间必须是文本。");
  expect(chartErrorMessage("Choose valid formula options.", "zh-CN")).toBe("请选择有效的公式选项。");
  expect(chartErrorMessage("Chart has no data series.", "zh-CN")).toBe("图表没有数据序列。");
  expect(chartErrorMessage("Unknown field foo.", "zh-CN")).toBe("未知字段 foo。");
  expect(chartErrorMessage("AAPL Price: no observations in the selected date range.", "zh-CN"))
    .toBe("AAPL 价格：所选日期范围内无观测数据。");
  expect(chartErrorMessage("Ratio: ratio inputs use different currencies (USD and EUR); raw values are not FX-converted.", "zh-CN"))
    .toBe("比率：比率输入使用不同货币（USD 和 EUR）；原始数值未做汇率换算。");

  const badSpec = { ...buildPriceChartPreset("AAPL"), version: 99 } as unknown as ChartSpec;
  expect(validateChartSpec(badSpec).errors.map((issue) => chartErrorMessage(issue.message, "zh-CN")))
    .toContain("图表规格版本 99 不受支持。");

  const price = buildPriceChartPreset("AAPL");
  const first = price.series[0]!;
  const security = first.source.kind === "security" ? first.source.instrument : { symbol: "AAPL" };
  const doubleLog = {
    ...price,
    panels: price.panels.map((panel) => panel.id === "main" ? { ...panel, scale: "log" as const } : panel),
    series: price.series.map((series) => ({ ...series, transform: "log" as const })),
  };
  expect(validateChartSpec(doubleLog).errors.map((issue) => chartErrorMessage(issue.message, "zh-CN")))
    .toContain("请只选择对数变换或对数面板刻度之一，不要同时使用。");
  const coarseDaily = {
    ...price,
    viewport: { ...price.viewport, resolution: "1wk" as const },
    series: [{
      ...first,
      style: "line" as const,
      source: { kind: "security" as const, instrument: security, fieldId: "market.open", period: "daily" as const },
    }],
  };
  expect(validateChartSpec(coarseDaily).errors.map((issue) => chartErrorMessage(issue.message, "zh-CN")))
    .toContain("日频市场序列不能使用较粗的 1W 时间粒度。请选择“自动”或 1D（或更细粒度）。");
  expect(chartErrorMessage("candles is not valid for an economic scalar series.", "zh-CN"))
    .toBe("K 线不适用于经济标量序列。");
  expect(chartErrorMessage("log is not valid for Revenue.", "zh-CN")).toBe("对数不适用于营收。");
  expect(chartErrorMessage("sma requires 1 input series.", "zh-CN")).toBe("简单移动平均线需要 1 条输入序列。");
});

test("does not leak scoped keys in non-Chinese languages or depend on a frozen language", () => {
  for (const language of ["en", "zh-TW", "es", "ja", "ko"] as AppLanguage[]) {
    expect(chartSeriesDisplayLabel("AAPL · Revenue", language)).toBe("AAPL · Revenue");
    expect(chartFieldLabel({ id: "market.open", label: "Open", shortLabel: "Open" }, language)).toBe("Open");
    expect(chartCatalogGroupLabel("Securities", language)).toBe("Securities");
    expect(chartErrorMessage("Chart has no data series.", language)).toBe("Chart has no data series.");
    expect(chartErrorMessage("Chart has no data series.", language)).not.toContain("chart:");
  }
  setLanguage("en");
  expect(chartSeriesDisplayLabel("AAPL · Revenue", "zh-CN")).toBe("AAPL · 营收");
  expect(chartErrorMessage("Charts support up to 8 base series.", "zh-CN")).toBe("最多支持 8 条基础序列。");
});
