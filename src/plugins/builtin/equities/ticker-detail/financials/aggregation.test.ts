import { expect, test } from "bun:test";
import { getLanguage, setLanguage } from "../../../../../i18n";
import { displayedPeriodEnd, financialLineLabel } from "./display";
import type { CorporateActionsData, FinancialStatement, Quote, SecEpsBasis, StatementPeriodFiling, TickerFinancials } from "../../../../../types/financials";
import type { HeadlessPaneContext } from "../../../../../types/headless";
import { createTestDataProvider } from "../../../../../test-support/data-provider";
import { computeTTM, trailingFourQuarters } from "./aggregation";
import type { RevenueBreakdownPayload } from "../../../../../api-client/revenue-breakdown";
import { salesGrowth } from "../overview/sales-growth";
import { annualRevenueMove, buildOverviewStats, buildPositionRows } from "../overview/model";
import { financialStatementsHeadless, newestFiledQuarter } from "../headless";
import type { Portfolio, TickerRecord } from "../../../../../types/ticker";
import { FINANCIAL_SUB_TABS, buildFinancialRows, buildFinancialTableModel, financialGrowthHeading, financialLabelWidth, financialPeriodWidth, financialReportHeader, financialReportFigure, quarterlyCoverage, shareFinancialUnit, type FinancialTableRow } from "./model";
import { createDataTableCsv } from "../../../../../components/data-table/export";
import type { DataTableColumn } from "../../../../../components/ui";
import { renderedRowTables } from "../../../../../cli/pane-functions/dom";
import { rowAndColumnUnits } from "../../../../../utils/display-number";

const dates = ["2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31"];
const filed = ["2025-05-01", "2025-08-01", "2025-11-01", "2026-02-01"];

test("the overview distinguishes an announced upcoming dividend from a forecast or missing declarations", () => {
  const exDate = "2026-12-07";
  const detail = (declaredDividends?: CorporateActionsData["declaredDividends"]) => buildOverviewStats({
    quote: undefined, fundamentals: { dividendYield: 0.02, dividendYieldBasis: "forward", exDividendDate: exDate },
    quoteCurrency: "USD", baseCurrency: "USD", toBase: (value) => value, today: "2026-12-02",
    dividend: { pending: false, lapse: null, actions: { symbol: "TEST", currency: "USD", dividends: [], splits: [], earnings: [], declaredDividends } },
  }).find((stat) => stat.label === "Ex-Dividend")?.detail;
  expect(detail()?.[0]).toBe("next distribution in 5d");
  expect(detail([])?.[0]).toBe("forecast in 5d");
  expect(detail([{ exDate, amount: 0.50 }])?.[0]).toBe("declared $0.50 in 5d");
});

test("TTM keeps quarter provenance and follows flow, opening, closing and average-share availability", () => {
  const quarters: FinancialStatement[] = dates.map((date, index) => ({
    date, currency: "USD", dateSource: "sec",
    dateEvidence: { startDate: ["2025-01-01", "2025-04-01", "2025-07-01", "2025-10-01"][index]!, filed: filed[index]!, accessionNumber: `controlled-${index}` },
    totalRevenue: (index + 1) * 10, netIncome: 0, basicEps: 0, eps: 0,
    beginningCashPosition: 100 + index * 10, endCashPosition: 110 + index * 10,
    totalAssets: 200 + index, basicShares: 100 - index * 10, availableAt: filed[index],
  }));
  const source = structuredClone(quarters);
  const ttm = computeTTM([...quarters].reverse())!;
  expect(ttm).toMatchObject({ totalRevenue: 100, netIncome: 0, basicEps: 0, eps: 0,
    beginningCashPosition: 100, endCashPosition: 140, totalAssets: 203, basicShares: 85,
    availableAt: "2026-02-01", aggregation: { kind: "trailing-four-quarters", periodEnd: "2025-12-31" } });
  expect(ttm.fieldAvailability).toMatchObject({ totalRevenue: "2026-02-01", netIncome: "2026-02-01",
    basicEps: "2026-02-01", eps: "2026-02-01", basicShares: "2026-02-01",
    beginningCashPosition: "2025-05-01", endCashPosition: "2026-02-01", totalAssets: "2026-02-01" });
  expect(ttm.aggregation!.sourcePeriods.map(({ date, dateEvidence }) => [date, dateEvidence]))
    .toEqual(source.map(({ date, dateEvidence }) => [date, dateEvidence]));
  ttm.aggregation!.sourcePeriods[0]!.dateEvidence!.filed = "changed export";
  expect(financialReportHeader(ttm, "USD", "annual", 12)).toEndWith("2025-12-31 USD (SEC date)");
  const unverified = computeTTM(quarters.map((row) => ({ ...row, dateSource: undefined })))!;
  expect(financialReportHeader(unverified, "USD", "annual", 12)).toEndWith("2025-12-31 USD (provider date)");
  expect(quarters).toEqual(source);
});

test("partial field availability cannot borrow row or period filing dates for a TTM field", () => {
  const quarters: FinancialStatement[] = dates.map((date, index) => ({
    date, currency: "USD", totalRevenue: 10, netIncome: 0, totalAssets: 100,
    availableAt: filed[index], fieldAvailability: { totalRevenue: filed[index]! },
  }));
  const ttm = computeTTM(quarters)!;
  expect(ttm).toMatchObject({ totalRevenue: 40, netIncome: 0, totalAssets: 100,
    fieldAvailability: { totalRevenue: "2026-02-01" } });
  expect(ttm.availableAt).toBeUndefined();
  expect(ttm.fieldAvailability?.netIncome).toBeUndefined();
  expect(ttm.fieldAvailability?.totalAssets).toBeUndefined();
  quarters[1]!.fieldAvailability!.totalRevenue = "invalid";
  expect(computeTTM(quarters)!.fieldAvailability?.totalRevenue).toBeUndefined();
});

test("growth needs established monetary units but preserves counts across currency changes", () => {
  const annualStatements: FinancialStatement[] = [
    { date: "2023-12-31", totalRevenue: 100, basicShares: 10, dilutedShares: 12 },
    { date: "2024-12-31", currency: "JPY", totalRevenue: 200, basicShares: 20, dilutedShares: 24 },
    { date: "2025-12-31", currency: "USD", totalRevenue: 300, basicShares: 30, dilutedShares: 36 },
  ];
  const table = buildFinancialTableModel({ annualStatements, quarterlyStatements: [], financialCurrency: "USD" }, { expandAll: true })!;
  expect(table.rows.find(({ summaryKey }) => summaryKey === "totalRevenue")!.cells.map(({ growth }) => growth))
    .toEqual([undefined, undefined, undefined]);
  for (const key of ["basicShares", "dilutedShares"]) {
    expect(table.rows.find((row) => row.key === key)!.cells.map(({ growth }) => growth)).toEqual([0.5, 1, undefined]);
  }
  expect(table.rows.find(({ summaryKey }) => summaryKey === "totalRevenue")!.cells.map(({ value }) => value)).toEqual([300, 200, 100]);
});

test("quarterly coverage separates gaps between rows from an earlier release and ignores cumulative rows", async () => {
  const filing = (periodEnd: string, periodMonths: number): StatementPeriodFiling => ({
    source: "hkex", periodEnd, periodMonths, title: "Results", url: "https://example.com/results",
    kind: periodMonths === 12 ? "annual_results" : periodMonths === 6 ? "interim_results" : "quarterly_results",
    publishedAt: periodEnd, fetchedAt: periodEnd,
  });
  const rows = (...dates: string[]) => dates.map(date => ({ date, totalRevenue: 100, netIncome: 10 }));
  const quarterlyStatements = rows("2026-09-30", "2025-06-30", "2026-06-30");
  const periodFilings = [
    filing("2025-03-31", 3), filing("2025-09-30", 9), filing("2025-09-30", 9),
    filing("2025-12-31", 12), filing("2026-03-31", 3), filing("2026-12-31", 3),
  ];
  const data = { annualStatements: [], quarterlyStatements, periodFilings, priceHistory: [] } as TickerFinancials;
  const read = (updates: Partial<TickerFinancials>) => quarterlyCoverage({ ...data, ...updates }, "quarterly");
  const previous = getLanguage();
  try {
    setLanguage("en");
    const { warning, earlier } = read({});
    expect(warning).toBe("No standalone quarterly data for periods ending 30 Sep 2025, 31 Dec 2025, 31 Mar 2026.");
    expect(earlier).toContain("31 Mar 2025");
    expect(quarterlyCoverage(data, "annual")).toEqual({});
    expect(read({ filedStatementsPending: true })).toEqual({});
    expect(read({ periodFilings: undefined })).toEqual({});
    expect(read({ quarterlyStatements: rows("2025-06-30", "2025-12-31", "2026-06-30") })).toEqual({});
    expect(read({ periodFilings: [filing("2025-12-31", 12), filing("2025-06-30", 6)] })).toEqual({});
    expect(read({ periodFilings: [filing("2025-09-30", 9), filing("2025-12-31", 12)] }).warning)
      .toBe("No standalone quarterly data for periods ending 30 Sep 2025.");
    expect(read({ periodFilings: [
      { ...filing("2025-09-30", 9), dateBasis: "catalogue" },
      { ...filing("2026-03-31", 3), accountingScope: "individual" },
      filing("2025-02-30", 3), filing("2026-12-31", 3),
    ] })).toEqual({});
    const extended = read({ quarterlyStatements: [...quarterlyStatements, ...rows("2024-12-31")] });
    expect(extended.warning).toContain("4");
    expect(extended.warning).not.toContain("31 Mar 2025");
    expect(extended.earlier).toBeUndefined();
    const filled = [...quarterlyStatements, ...rows("2025-09-28", "2025-12-31", "2026-03-31")];
    expect(read({ quarterlyStatements: filled })).toEqual({ earlier });
    expect(read({ quarterlyStatements: [...filled, ...rows("2025-03-31")] })).toEqual({});
    const half: FinancialStatement["filledFrom"] = { source: "results", periodMonths: 6, fields: [], documents: [], lines: {} };
    expect(read({ quarterlyStatements: [...quarterlyStatements, { date: "2025-12-31", filledFrom: half }] }).warning).toBe(warning);
    for (const statement of ["income", "profitability"]) {
      const report = await financialStatementsHeadless.load(
        { rawArgument: "TEST", argument: null, symbols: ["TEST"], options: { period: "quarterly", statement } },
        { signal: new AbortController().signal, marketData: createTestDataProvider({ getTickerFinancials: async () => data }) } as HeadlessPaneContext,
      );
      expect(report.metadata?.limitations).toContain(warning);
      expect(report.metadata?.limitations).not.toContain(earlier);
      expect(report.notes).toContain(earlier);
      expect(report.notes).toContain(warning);
    }
    setLanguage("zh-CN");
    expect(read({}).warning).toContain("缺少单季数据");
    expect(read({}).earlier).toContain("较早的报告期");
  } finally {
    setLanguage(previous);
  }
});

test("growth labels follow the comparison when quarterly data contains half years", () => {
  const half: FinancialStatement["filledFrom"] = { source: "results", periodMonths: 6, fields: [], documents: [], lines: {} };
  const quarterlyStatements: FinancialStatement[] = [
    { date: "2025-03-31", filledFrom: half, currency: "HKD", totalRevenue: 80 },
    { date: "2025-12-31", currency: "HKD", totalRevenue: 40 },
    { date: "2026-03-31", filledFrom: half, currency: "HKD", totalRevenue: 100 },
    { date: "2026-06-30", currency: "HKD", totalRevenue: 40 },
    { date: "2026-09-30", currency: "HKD", totalRevenue: 44 },
  ];
  const table = buildFinancialTableModel({ annualStatements: [], quarterlyStatements, financialCurrency: "HKD" }, { period: "quarterly" })!;
  const growth = table.rows.find(({ summaryKey }) => summaryKey === "totalRevenue")!.cells;
  expect(table.statements.map(({ date }, index) => [date, table.growthBases[index], growth[index]!.growth])).toEqual([
    ["2026-09-30", "QoQ", 0.1], ["2026-06-30", null, undefined], ["2026-03-31", "YoY", 0.25],
    ["2025-12-31", null, undefined], ["2025-03-31", null, undefined],
  ]);
});

test("growth every column shares is named once, so a phone still fits two periods", () => {
  const ends = ["2026-10-25", "2026-01-25", "2025-01-26", "2024-01-28"];
  const heading = financialGrowthHeading([null, "YoY", "YoY", null]);
  expect(heading).toEqual({ shared: "YoY", columns: [null, null, null, null] });
  const periodWidth = financialPeriodWidth(["361.8", "215.9"], ["TTM Q3 FY27", "FY2026"], ends.map((end, index) => displayedPeriodEnd(end, heading.columns[index])));
  const phone = 54;
  expect(Math.floor((phone - 5 - financialLabelWidth(phone, periodWidth, ends.length, true)) / (periodWidth + 1))).toBe(2);
  // A half beside quarters is against another period than they are: each column says its own.
  expect(financialGrowthHeading(["QoQ", null, "YoY"])).toEqual({ shared: null, columns: ["QoQ", null, "YoY"] });
  expect(financialGrowthHeading([null, null])).toEqual({ shared: null, columns: [null, null] });
});

test("an uncontradicted reporting currency supports known zero and loss comparisons without quote currency", () => {
  const table = buildFinancialTableModel({ financialCurrency: "GBP", annualStatements: [
    { date: "2024-12-31", totalRevenue: 100, netIncome: -10, basicEps: 1, eps: 0.8 },
    { date: "2025-12-31", totalRevenue: 0, netIncome: 0, basicEps: 0, eps: 0 },
  ], quarterlyStatements: [] }, { expandAll: true })!;
  expect(table.rows.find(({ summaryKey }) => summaryKey === "totalRevenue")!.cells[0]).toMatchObject({ value: 0, growth: -1 });
  // Off a loss, the change is not meaningful: no number, and the cell says so.
  const netIncome = table.rows.find(({ summaryKey }) => summaryKey === "netIncome")!.cells[0]!;
  expect(netIncome).toMatchObject({ value: 0, growth: undefined });
  expect(netIncome.growthText.trim()).toBe("N/M");
  expect(table.rows.find(({ key }) => key === "basicEps")!.cells[0]).toMatchObject({ value: 0, growth: -1 });
  expect(table.rows.find(({ key }) => key === "eps")!.cells[0]).toMatchObject({ value: 0, growth: -1 });
});

test("statement labels distinguish PPE spending from the asset and retain share units", () => {
  const statement: FinancialStatement = { date: "2026-03-31", netPPEPurchaseAndSale: -3e9, netPPE: 12e9, basicShares: 19e9 };
  const rows = FINANCIAL_SUB_TABS.flatMap((tab) => buildFinancialRows(tab.rows, [statement], new Set()));
  const lines = rows.filter((row) => row.label === "Net PPE");
  const shares = rows.find((row) => row.kind === "metric" && row.key === "basicShares")!;
  const language = getLanguage();
  try {
    setLanguage("zh-CN");
    expect(lines.map(financialLineLabel)).toEqual(["固定资产买卖净额 (bn)", "固定资产净值 (bn)"]);
    expect(financialLineLabel(shares)).toBe("基本加权平均股数 (bn)");
    setLanguage("en");
    expect(lines.map(financialLineLabel)).toEqual(["Net PPE (bn)", "Net PPE (bn)"]);
  } finally {
    setLanguage(language);
  }
});

test("Chinese statement tables keep one expanded money scale and leave share units independent", () => {
  const language = getLanguage();
  try {
    setLanguage("zh-CN");
    const income = buildFinancialTableModel({
      financialCurrency: "CNY",
      annualStatements: [
        { date: "2025-12-31", currency: "CNY", totalRevenue: 172_100_000_000 },
        { date: "2026-09-30", currency: "CNY", totalRevenue: 174_434_000_000 },
      ],
      quarterlyStatements: [],
    }, { expandAll: true, locale: "zh-CN" })!;
    const revenue = income.rows.find((row) => row.key === "totalRevenue" || row.summaryKey === "totalRevenue")!;
    expect(income.unit).toBe("亿");
    expect(revenue).toMatchObject({ divisor: 100_000_000, moneyUnit: "亿", unitLabel: "Revenue" });
    expect(revenue.cells.map((cell) => cell.valueText.trim())).toEqual(["1,744.34", "1,721.00"]);

    const balance = buildFinancialTableModel({
      financialCurrency: "CNY",
      annualStatements: [{ date: "2026-09-30", currency: "CNY", totalAssets: 13_760_456_000_000, ordinarySharesNumber: 12_345_678_901 }],
      quarterlyStatements: [],
    }, { expandAll: true, statement: "balance", locale: "zh-CN" })!;
    const assets = balance.rows.find((row) => row.summaryKey === "totalAssets")!;
    const shares = balance.rows.find((row) => row.key === "ordinarySharesNumber")!;
    expect(balance.unit).toBe("万亿");
    expect(assets).toMatchObject({ divisor: 1_000_000_000_000, moneyUnit: "万亿", unitLabel: "Total Assets" });
    expect(assets.cells[0]!.valueText.trim()).toBe("13.76");
    expect(shares).toMatchObject({ divisor: 100_000_000, moneyUnit: null, unitLabel: "Ordinary Shares (亿股)" });
    expect(shares.cells[0]!.valueText.trim()).toBe("123.46");

    const grouped = (collapsedGroupIds?: string[]) => buildFinancialTableModel({
      financialCurrency: "CNY",
      annualStatements: [{ date: "2026-09-30", currency: "CNY", totalRevenue: 2e10, operatingIncome: 1e8, researchAndDevelopment: 2e12 }],
      quarterlyStatements: [],
    }, { expandAll: collapsedGroupIds === undefined, ...(collapsedGroupIds ? { collapsedGroupIds } : {}), locale: "zh-CN" })!;
    const expanded = grouped();
    const collapsed = grouped(["income:operating"]);
    expect([expanded.unit, collapsed.unit]).toEqual(["万亿", "万亿"]);
    expect(expanded.rows.some((row) => row.key === "researchAndDevelopment")).toBe(true);
    expect(collapsed.rows.some((row) => row.key === "researchAndDevelopment")).toBe(false);
    expect(collapsed.rows.find((row) => row.id === "income:operating")?.summaryKey).toBe("operatingIncome");

    const gapped = buildFinancialTableModel({
      financialCurrency: "CNY",
      annualStatements: [{
        date: "2026-09-30", currency: "CNY", totalRevenue: 1e15,
        unavailableFields: ["totalRevenue"], grossProfit: 1e8,
      }],
      quarterlyStatements: [],
    }, { expandAll: true, statement: "income", locale: "zh-CN" })!;
    expect(gapped.rows.find((row) => row.summaryKey === "totalRevenue")?.cells[0]?.value).toBeUndefined();
    expect(gapped.rows.find((row) => row.summaryKey === "totalRevenue")?.cells[0]?.valueText.trim()).toBe("—");
    expect(gapped.unit).toBe("亿");

    const shareOnly = buildFinancialTableModel({
      financialCurrency: "CNY",
      annualStatements: [{ date: "2026-09-30", currency: "CNY", eps: 1.2, basicShares: 1_500 }],
      quarterlyStatements: [],
    }, { expandAll: true, locale: "zh-CN" })!;
    expect(shareOnly.unit).toBeUndefined();
    expect(shareOnly.rows.some((row) => row.moneyUnit !== null)).toBe(false);
    const basicShares = shareOnly.rows.find((row) => row.key === "basicShares")!;
    expect(basicShares).toMatchObject({ unitLabel: "Avg Basic Shares (股)", divisor: 1 });
    expect(basicShares.cells[0]!.valueText.trim()).toBe("1,500");
  } finally {
    setLanguage(language);
  }
});

test("FA text rows use Chinese statement units while exported rows keep the English machine model", async () => {
  const language = getLanguage();
  try {
    setLanguage("zh-CN");
    const financials: TickerFinancials = {
      financialCurrency: "CNY",
      annualStatements: [{ date: "2026-09-30", currency: "CNY", totalRevenue: 174_434_000_000 }],
      quarterlyStatements: [],
      priceHistory: [],
    };
    const result = await financialStatementsHeadless.load(
      { rawArgument: "TEST", argument: null, symbols: ["TEST"], options: { period: "annual", statement: "income" } },
      { signal: new AbortController().signal, marketData: createTestDataProvider({ getTickerFinancials: async () => financials }), config: {} } as HeadlessPaneContext,
    );
    const raw = result.rows![0] as { metric: string; divisor: number; unit: string; cells: Array<{ formatted: string }> };
    const text = result.textRows![0] as { metric: string; divisor: number; unit: string; cells: Array<{ formatted: string }> };
    expect(raw).toMatchObject({ metric: "Revenue", divisor: 1_000_000_000, unit: "CNY bn" });
    expect(raw.cells[0]!.formatted).toBe("174.4");
    expect(text).toMatchObject({ metric: "营业总收入", divisor: 100_000_000, unit: "CNY 亿" });
    expect(text.cells[0]!.formatted).toBe("1,744.34");
    expect(result.columns?.find((column) => column.key === "metric")?.header).toBe("Metric");
    expect(result.columns?.find((column) => column.key !== "metric" && !column.key.startsWith("growth:"))?.header).toContain("CNY bn");
    expect(result.textColumns?.find((column) => column.key === "metric")?.header).toBe("项目");
    expect(result.textColumns?.find((column) => column.key !== "metric")?.header).toContain("CNY 亿");
  } finally {
    setLanguage(language);
  }
});

test("a report reads each statement figure as the number its cell draws, in the unit it draws it in", () => {
  const statement: FinancialStatement = { date: "2026-03-31", currency: "CNY", totalRevenue: 996.35e9, grossProfit: 400e9, eps: 6.75, basicShares: 19.0e9 };
  const { rows } = shareFinancialUnit(buildFinancialRows(FINANCIAL_SUB_TABS[0]!.rows, [statement], new Set()));
  const figure = (key: string) => financialReportFigure(rows.find((row) => (row.kind === "group" ? row.summaryKey : row.key) === key)!, statement, "CNY");
  expect(figure("totalRevenue")).toEqual({ value: 996.35, unit: "CNY bn" });
  expect(figure("eps")).toEqual({ value: 6.75, unit: "CNY per share" });
  expect(figure("basicShares")).toEqual({ value: 19, unit: "bn shares" });
  // A margin draws a percent of a fraction: 40.1%, read as 40.15 in %.
  const margin = financialReportFigure(rows.find((row) => row.format === "percent")!, statement, "CNY");
  expect(margin.unit).toBe("%");
  expect(margin.value).toBeCloseTo(40.147, 3);

  // The pane's own Export CSV writes the same figures: each row's unit beside them, each period's growth after them.
  type Column = DataTableColumn & { kind: "line" | "period" | "growth" };
  const lines = [...rows.filter((row) => ["totalRevenue", "eps", "basicShares"].includes((row.kind === "group" ? row.summaryKey : row.key) ?? "")),
    rows.find((row) => row.format === "percent")!];
  const csv = createDataTableCsv<FinancialTableRow, Column>({
    columns: [{ id: "line", label: "Income Statement", width: 20, align: "left", kind: "line" }, { id: "period", label: "Q4 FY26", width: 12, align: "right", kind: "period" }],
    reportColumns: [{ id: "growth", label: "Q4 FY26 YoY", width: 8, align: "right", kind: "growth" }],
    items: lines,
    renderCell: (row, column) => {
      if (column.kind === "line") return { text: row.label };
      if (column.kind === "growth") return { text: "+13%", value: 13, reportValueUnit: "%" };
      const { value, unit } = financialReportFigure(row, statement, "CNY");
      // As the pane draws them: 996.4, 6.75, 40.1%, 19.0.
      return { text: unit === "%" ? `${value!.toFixed(1)}%` : value!.toFixed(value! < 10 ? 2 : 1), value, reportValueUnit: unit };
    },
    getExportMetadata: () => [["Currency", "CNY"]],
  });
  const [header, ...table] = csv.replace(/^\uFEFF/, "").split("\n").map((line) => line.split(","));
  expect(header).toEqual(["Income Statement", "Q4 FY26", "Q4 FY26 YoY (%)", "currency_or_unit"]);
  const byUnit = new Map(lines.map((row, index) => [financialReportFigure(row, statement, "CNY").unit, table[index]!]));
  expect(byUnit.get("CNY bn")!.slice(1)).toEqual(["996.35", "13", "CNY bn"]);
  expect(byUnit.get("CNY per share")!.slice(1)).toEqual(["6.75", "13", "CNY per share"]);
  expect(byUnit.get("bn shares")!.slice(1)).toEqual(["19", "13", "bn shares"]);
  expect(Number(byUnit.get("%")![1])).toBeCloseTo(40.147, 3);
  expect(byUnit.get("%")!.slice(2)).toEqual(["13", "%"]);

  // A currency per column (a filer that moved its reporting to USD): each period's header names its currency and the
  // row its unit without it, so a money row still says it is in billions.
  const earlier: FinancialStatement = { ...statement, date: "2025-03-31", currency: "USD", totalRevenue: 130e9, eps: 0.9 };
  const perColumn = createDataTableCsv<FinancialTableRow, Column>({
    columns: [{ id: "line", label: "Income Statement", width: 20, align: "left", kind: "line" },
      { id: "earlier", label: "Q4 FY25", width: 12, align: "right", kind: "period" }, { id: "period", label: "Q4 FY26", width: 12, align: "right", kind: "period" }],
    items: lines,
    renderCell: (row, column) => {
      if (column.kind === "line") return { text: row.label };
      const { value, unit } = column.id === "earlier" ? financialReportFigure(row, earlier, "USD") : financialReportFigure(row, statement, "CNY");
      return { text: String(value), value, reportValueUnit: unit };
    },
  });
  const [perColumnHeader, ...perColumnRows] = perColumn.replace(/^\uFEFF/, "").split("\n").map((line) => line.split(","));
  expect(perColumnHeader).toEqual(["Income Statement", "Q4 FY25 (USD)", "Q4 FY26 (CNY)", "currency_or_unit"]);
  // CNY bn and USD bn are bn, CNY and USD per share per share; bn shares and % as they were.
  const perColumnUnits = lines.map((row) => financialReportFigure(row, statement, "CNY").unit.replace(/^CNY /, ""));
  expect(perColumnRows.map((row) => row.at(-1))).toEqual(perColumnUnits);

  // `fn DES --tab financials --csv` reads the same table as the pane drew it, and names the same headers and units.
  const rendered = renderedRowTables(lines.map((row, rowIndex) => ({
    tableIndex: 0, rowIndex, selected: false,
    cells: [{ columnId: "line", columnLabel: "Income Statement", text: row.label },
      ...([["earlier", "Q4 FY25", earlier, "USD"], ["period", "Q4 FY26", statement, "CNY"]] as const).map(([columnId, columnLabel, period, currency]) => {
        const { value, unit } = financialReportFigure(row, period, currency);
        return { columnId, columnLabel, text: String(value), value, unit };
      })],
  })), "Financials")[0]!;
  expect(rendered.columns).toContain("Q4 FY25 (USD)");
  expect(rendered.columns).toContain("Q4 FY26 (CNY)");
  expect(rendered.rowIdentities?.map((identity) => identity?.currencyOrUnit ?? "")).toEqual(perColumnUnits);
});

test("a currency code alone is its column's currency, never a scale another column's figures are read in", () => {
  // A line not scaled (`USD`) under one period, scaled (`CNY k`) under the other, and lines in one unit across both.
  const split = rowAndColumnUnits([["USD", "CNY"], ["USD k", "CNY k"], ["USD", "CNY k"], ["%", "%"], ["USD per share", "CNY per share"]]);
  expect(split.columns).toEqual(["USD", "CNY"]);
  // The headers name each column's currency: a line not scaled says nothing more, and one scaled differently by
  // column says no one scale, never `k` for USD figures that are not in thousands.
  expect(split.rows).toEqual([undefined, "k", undefined, "%", "per share"]);
  // With the codes alone as each column's only currency, the columns still name theirs.
  expect(rowAndColumnUnits([["USD", "CNY"], ["%", "%"]])).toEqual({ rows: [undefined, "%"], columns: ["USD", "CNY"] });
  // Columns in one currency keep it on each row, as before.
  expect(rowAndColumnUnits([["USD", "USD"], ["USD bn", "USD bn"], ["", "%"]])).toEqual({ rows: ["USD", "USD bn", "%"], columns: [undefined, undefined] });
});

test("TTM share growth survives different currency windows while monetary growth stays unavailable", () => {
  const quarterlyStatements: FinancialStatement[] = ["2024", "2025"].flatMap((year, index) => (
    dates.map((date) => ({ date: year + date.slice(4), currency: index ? "USD" : "JPY", totalRevenue: 100, basicShares: index ? 20 : 10 }))
  ));
  const table = buildFinancialTableModel({ annualStatements: [{ date: "2024-12-31", currency: "USD", totalRevenue: 400 }], quarterlyStatements }, { expandAll: true })!;
  expect(table.statements[0]!.date).toBe("TTM");
  expect(table.rows.find(({ summaryKey }) => summaryKey === "totalRevenue")!.cells[0]!.growth).toBeUndefined();
  expect(table.rows.find(({ key }) => key === "basicShares")!.cells[0]).toMatchObject({ value: 20, growth: 1 });
});

// Gloom Cloud estimates EPS from net income to common over the average share count where none was reported.
test("an estimated EPS and the share count it is struck on read ≈ in every column they reach, a TTM summing one included", () => {
  const perShareDerived = { fields: ["eps" as const, "basicEps" as const, "basicShares" as const] };
  const row = (date: string, estimated: boolean): FinancialStatement => ({ date, currency: "EUR", totalRevenue: 9e9,
    netIncomeCommonStockholders: 2e9, eps: 1.7, basicEps: 1.7, basicShares: 1.17e9, dilutedShares: 1.18e9,
    ...(estimated ? { perShareDerived } : {}) });
  const cell = (table: ReturnType<typeof buildFinancialTableModel>, key: string, column: number) =>
    table!.rows.find((line) => line.key === key || (line.kind === "group" && line.summaryKey === key))!.cells[column]!;
  const diluted = (table: ReturnType<typeof buildFinancialTableModel>) => table!.rows.find((line) => line.kind === "metric" && line.key === "eps")!;
  const marked = (table: ReturnType<typeof buildFinancialTableModel>, key: string) => table!.statements.map((_, column) => (
    cell(table, key, column).valueText.trim().startsWith("≈") && cell(table, key, column).estimated === true));
  // A reported year, then four quarters whose newest is estimated: the TTM column sums it, so it is an estimate too.
  const financials = { annualStatements: [row("2024-12-31", false)], quarterlyStatements: dates.map((date, index) => row(date, index === 3)) };
  const annual = buildFinancialTableModel(financials, { expandAll: true })!;
  expect(annual.statements.map(({ date }) => date)).toEqual(["TTM", "2024-12-31"]);
  const quarterly = buildFinancialTableModel(financials, { period: "quarterly", expandAll: true })!;
  expect(quarterly.rows.find(({ id }) => id === "income:per-share")!.cells.map(({ value }) => value))
    .toEqual([undefined, undefined, undefined, undefined]);
  // Diluted EPS (Basic EPS, the same figure, is folded into it) and the average count.
  for (const key of ["eps", "basicShares"]) {
    expect(marked(annual, key)).toEqual([true, false]);
    expect(marked(quarterly, key)).toEqual([true, false, false, false]);
  }
  expect(cell(annual, "eps", 0)).toMatchObject({ value: 6.8, valueText: expect.stringContaining("≈6.80") });
  expect(diluted(quarterly).cells.map((figure) => figure.valueText.trim())).toEqual(["≈1.70", "1.70", "1.70", "1.70"]);
  // The lines Gloom Cloud did not estimate stay as they were.
  for (const key of ["dilutedShares", "totalRevenue"]) expect(marked(quarterly, key)).toEqual([false, false, false, false]);
  // The Per Share group, folded, shows its EPS marked as well.
  const folded = buildFinancialTableModel({ annualStatements: [row("2025-12-31", true)], quarterlyStatements: [] })!;
  expect(cell(folded, "eps", 0).valueText.trim()).toBe("≈1.70");
});

test("TTM EPS is withheld when a quarter declares it unavailable or its share basis is unresolved", () => {
  const quarters = (override: Partial<FinancialStatement>): FinancialStatement[] => dates.map((date, index) => ({
    date, currency: "USD", totalRevenue: 10, eps: 1, basicEps: 1, ...(index === 3 ? override : {}),
  }));
  expect(computeTTM(quarters({}))).toMatchObject({ eps: 4, basicEps: 4 });
  // The quarter still carries a number; the year's EPS does not use it, and says so.
  const gap = computeTTM(quarters({ unavailableEarnings: ["eps"] }))!;
  expect(gap.eps).toBeUndefined();
  expect(gap).toMatchObject({ basicEps: 4, totalRevenue: 40, unavailableEarnings: ["eps"] });
  const basis: SecEpsBasis = { status: "unresolved", source: "sec", originalValue: 1, basisDate: dates[3]!, evidence: [] };
  const unresolved = computeTTM(quarters({ epsBasis: basis }))!;
  expect(unresolved.eps).toBeUndefined();
  expect(unresolved).toMatchObject({ basicEps: 4, epsBasis: { status: "unresolved" } });
});

test("a quarterly column's trailing EPS across a fiscal Q4 without EPS reads the year, unless an input is withheld", () => {
  // MSFT: the 10-K reports FY2023 (to June) but not its fourth quarter.
  const quarter = (date: string, eps: number, basicEps: number): FinancialStatement => ({ date, currency: "USD", eps, basicEps, availableAt: date });
  const quarters: FinancialStatement[] = [
    quarter("2022-09-30", 2.35, 2.35), quarter("2022-12-31", 2.2, 2.2), quarter("2023-03-31", 2.45, 2.46),
    { date: "2023-06-30", currency: "USD", operatingCashFlow: 28_771_000_000 },
    quarter("2023-09-30", 2.99, 3), quarter("2023-12-31", 2.93, 2.94),
  ];
  const year: FinancialStatement = { date: "2023-06-30", currency: "USD", eps: 9.68, basicEps: 9.72, availableAt: "2023-07-27" };
  // 9.68 + 2.99 + 2.93 - 2.35 - 2.2, known with the newest quarter.
  const ttm = trailingFourQuarters(quarters, "2023-12-31", [year])!;
  expect(ttm.eps).toBeCloseTo(11.05, 10);
  expect(ttm.basicEps).toBeCloseTo(11.11, 10);
  expect(ttm.fieldAvailability).toMatchObject({ eps: "2023-12-31", basicEps: "2023-12-31" });
  expect(trailingFourQuarters(quarters, "2023-12-31")!.eps).toBeUndefined();
  const basis: SecEpsBasis = { status: "unresolved", source: "sec", originalValue: 9.68, basisDate: "2023-07-27", evidence: [] };
  expect(trailingFourQuarters(quarters, "2023-12-31", [{ ...year, epsBasis: basis }])!.eps).toBeUndefined();
  const gap = quarters.map((row) => row.date === "2023-06-30" ? { ...row, unavailableEarnings: ["eps" as const] } : row);
  expect(trailingFourQuarters(gap, "2023-12-31", [year])).toMatchObject({ basicEps: expect.closeTo(11.11, 10), unavailableEarnings: ["eps"] });
  expect(trailingFourQuarters(gap, "2023-12-31", [year])!.eps).toBeUndefined();
});

test("a TTM over complete quarters runs to the latest four that pass, past a newer quarter with only its EPS", () => {
  const quarters: FinancialStatement[] = [
    ...["2025-07-27", "2025-10-26", "2026-01-25", "2026-04-26", "2026-07-26"].map((date, index) => ({ date, totalRevenue: (index + 1) * 10, eps: 1 })),
    { date: "2026-10-31", eps: 2.7, dilutedShares: 24.19e9 },
  ];
  const complete = (quarter: FinancialStatement) => typeof quarter.totalRevenue === "number";
  const ttm = computeTTM(quarters, [], complete)!;
  expect(ttm.aggregation).toMatchObject({ kind: "trailing-four-quarters", periodEnd: "2026-07-26" });
  expect(ttm.totalRevenue).toBe(20 + 30 + 40 + 50);
  // Without the test, the latest four, as before: the EPS-only quarter leads and no revenue sums.
  expect(computeTTM(quarters)!.aggregation?.periodEnd).toBe("2026-10-31");
  expect(computeTTM(quarters)!.totalRevenue).toBeUndefined();
  // Fewer than four complete quarters make no TTM.
  expect(computeTTM(quarters.slice(2), [], complete)).toBeNull();
});

test("DES Overview keeps undated summary income separate from dated filed cash flow", () => {
  const quarterlyStatements: FinancialStatement[] = [
    ...["2025-07-27", "2025-10-26", "2026-01-25", "2026-04-26", "2026-07-26"].map((date, index) => ({
      date, currency: "USD", totalRevenue: (index + 1) * 10e9, netIncome: (index + 1) * 6e9, operatingIncome: (index + 1) * 7e9, eps: 1,
      freeCashFlow: (index + 1) * 5e9,
    })),
    { date: "2026-10-25", currency: "USD", eps: 2.7, dilutedShares: 24.19e9 },
  ];
  const annualStatements: FinancialStatement[] = [{ date: "2026-01-25", currency: "USD", totalRevenue: 100e9, netIncome: 60e9, operatingIncome: 70e9 }];
  const stats = buildOverviewStats({
    quote: undefined,
    fundamentals: { revenue: 361.81e9, netIncome: 226.26e9, financialCurrency: "USD" },
    statementFinancials: { annualStatements, quarterlyStatements, financialCurrency: "USD" },
    quoteCurrency: "USD", baseCurrency: "USD", toBase: (value) => value,
  });
  const stat = (label: string) => stats.find((field) => field.label === label);
  expect(stat("Revenue")?.value).toBe("$361.81B");
  expect(stat("Revenue")?.detail).toBeUndefined();
  expect(stat("Net Income")?.value).toBe("$226.26B");
  expect(stat("Profit Marg")?.value).toBe("62.54%");
  expect(stat("FCF")).toMatchObject({ value: "$70B", detail: ["TTM to 26 Jul 2026", "to 26 Jul 2026", "to 26 Jul"] });
  // FA's annual cash flow measures a newer release from the newest quarter with cash flow on file, as its quarterly view
  // does, not from the FY2026 column: the Q3 FY27 release (EPS only, 2026-10-25) is newer than it.
  expect(newestFiledQuarter({ quarterlyStatements }, new Set(["freeCashFlow"]), "2026-01-25")).toBe("2026-07-26");
  expect(newestFiledQuarter({ quarterlyStatements }, new Set(["eps"]), "2026-01-25")).toBe("2026-10-25");
  expect(newestFiledQuarter({ quarterlyStatements: [] }, new Set(["freeCashFlow"]), "2026-01-25")).toBe("2026-01-25");
  const served = buildOverviewStats({ quote: undefined, fundamentals: { revenue: 361.81e9, freeCashFlow: 96.68e9, financialCurrency: "USD" },
    statementFinancials: { annualStatements, quarterlyStatements, financialCurrency: "USD" }, quoteCurrency: "USD", baseCurrency: "USD", toBase: (value) => value });
  expect(served.find(({ label }) => label === "FCF")?.value).toBe("$96.68B");
  const converted = buildOverviewStats({
    quote: undefined, fundamentals: { revenue: 10, netIncome: 6, financialCurrency: "HKD", ttmConversion: { from: "USD", rate: 8 } },
    statementFinancials: { annualStatements, quarterlyStatements, financialCurrency: "USD" },
    quoteCurrency: "HKD", baseCurrency: "HKD", toBase: (value) => value,
  });
  expect(converted.find(({ label }) => label === "FCF")?.value).toBe("HK$560B");
  expect(converted.find(({ label }) => label === "Revenue")?.value).toBe("HK$10");
  expect(converted.find(({ label }) => label === "Net Income")?.value).toBe("HK$6");
});

test("overview localizes a starter account and counts without changing saved names or other instruments", () => {
  const language = getLanguage();
  const portfolio: Portfolio = { id: "main", name: "Main Portfolio", currency: "CNY" };
  const row = (assetCategory?: string, name = portfolio.name, multiplier?: number, quoteType?: string) => buildPositionRows({
    ticker: { metadata: {
      ticker: "510300:SSE", exchange: "SSE", currency: "CNY", name: "Test", assetCategory,
      portfolios: ["main"], watchlists: [], custom: {}, tags: [],
      positions: [{ portfolio: "main", shares: 10, avgCost: 1, currency: "CNY", broker: "manual", multiplier }],
    } },
    quote: quoteType ? { symbol: "510300", exchangeName: "SSE", price: 1, currency: "CNY", instrumentType: quoteType } as Quote : undefined,
    baseCurrency: "CNY", convert: value => value,
    accountNames: { portfolios: [{ ...portfolio, name }] },
  })[0]!;
  try {
    setLanguage("en");
    const contract = row("OPT", "Options", 100).qty;
    const bond = row("BOND").qty;
    setLanguage("zh-CN");
    expect(row("STK")).toMatchObject({ account: "主投资组合", qty: "10股" });
    for (const type of [
      "ETF", "EXCHANGETRADEDFUND", "Exchange Traded Fund", "Exchange-Traded Fund",
      "CEF", "Closed End Fund", "Mutual Fund", "MUTUAL_FUND", "ETN", "ETP", "Money Market Fund",
    ]) {
      expect(row(type, "Settings")).toMatchObject({ account: "Settings", qty: "10份" });
    }
    // With no saved type the quote's decides. An unknown type, or two that disagree, keeps the unit as it was.
    const typed = (saved?: string, quoted?: string) => row(saved, undefined, undefined, quoted).qty;
    expect([typed(undefined, "ETF"), typed("", "Common Stock"), typed("ETF", "ETF")]).toEqual(["10份", "10股", "10份"]);
    expect([typed(), typed("UNKNOWN"), typed("UNKNOWN", "ETF"), typed("STK", "ETF"), typed("ETF", "Common Stock")])
      .toEqual(Array(5).fill("10 sh"));
    expect(row("EQUITY", "个人账户")).toMatchObject({ account: "个人账户", qty: "10股" });
    expect(row("OPT", "Options", 100).qty).toBe(contract);
    expect(row("BOND").qty).toBe(bond);
    setLanguage("en");
    expect(row("ETF")).toMatchObject({ account: "Main Portfolio", qty: "10 sh" });
  } finally {
    setLanguage(language);
  }
});

test("positions use the portfolio's totals currency, not the app currency", () => {
  const ticker = { metadata: {
    ticker: "0700", exchange: "HKEX", currency: "HKD", name: "Tencent", portfolios: ["hk"], watchlists: [], custom: {}, tags: [],
    positions: [{ portfolio: "hk", shares: 3000, avgCost: 360, currency: "HKD", broker: "manual" }],
  } } satisfies TickerRecord;
  const portfolio = { id: "hk", name: "HK", currency: "HKD" } as Portfolio;
  const quote = { symbol: "0700", price: 342.2, currency: "HKD" } as Quote;
  for (const candidate of [quote, { ...quote, symbol: "0700.HK" }, { ...quote, exchangeName: "SMART" }]) {
    const rows = buildPositionRows({ ticker, quote: candidate, baseCurrency: "USD",
      convert: (value, from, into) => from === into ? value : Number.NaN, accountNames: { portfolios: [portfolio] } });
    expect(rows[0]).toMatchObject({ cost: "HK$1,080,000.00", value: "HK$1,026,600.00", pnl: "-HK$53,400.00", ret: "-4.94%" });
  }
  const wrong = buildPositionRows({ ticker, quote: { ...quote, symbol: "80700.HK", currency: "CNY" },
    baseCurrency: "HKD", convert: (value) => value });
  expect(wrong[0]).toMatchObject({ cost: "HK$1,080,000.00", mark: "—", value: "—", pnl: "—" });
});

test("DES Overview's computed EV keeps the base currency's figure beside how it was reached", () => {
  // GOOGL for a EUR reader read "EV $3.51T computed", with no EUR figure beside it as Market Cap has.
  const ev = (enterpriseValue: Parameters<typeof buildOverviewStats>[0]["enterpriseValue"], baseCurrency = "EUR") => buildOverviewStats({
    quote: undefined, fundamentals: {}, quoteCurrency: "USD", baseCurrency, toBase: (value) => value,
    valuationFxRates: new Map([["EUR", { rate: 1.09, asOf: null }]]), enterpriseValue,
  }).find((field) => field.label === "EV");
  expect(ev({ kind: "value", value: 3.51e12, currency: "USD", basis: "computed" })).toMatchObject({
    value: "$3.51T", detail: ["€3.22T · cap + debt - cash", "€3.22T computed", "€3.22T calc.", "€3.22T"], conversion: { currency: "EUR" },
  });
  expect(ev({ kind: "value", value: 3.51e12, currency: "USD", basis: "served" })).toMatchObject({ detail: "€3.22T", conversion: { currency: "EUR" } });
  // In the base currency already: how it was reached alone, nothing for the rate note to explain.
  const own = ev({ kind: "value", value: 3.51e12, currency: "USD", basis: "computed" }, "USD");
  expect(own).toMatchObject({ detail: ["cap + debt - cash", "computed"] });
  expect(own?.conversion).toBeUndefined();
});

test.each(["mops", "nse"] as const)("TTM skips a mix of %s and vendor quarters with different definitions", (source) => {
  const quarters: FinancialStatement[] = dates.map((date) => ({ date, currency: "TWD", netIncome: 100 }));
  expect(computeTTM(quarters)?.netIncome).toBe(400);
  quarters[3]!.filledFrom = {
    source: "results",
    fields: ["netIncome"],
    documents: [{
      source,
      kind: "annual_report",
      title: "Consolidated financial report",
      url: "https://mopsov.twse.com.tw",
      publishedAt: "2026-03-31T00:00:00Z",
      fetchedAt: "2026-03-31T00:00:00Z",
      firstObserved: true,
    }],
    lines: { netIncome: { document: 0, page: null } },
    comparable: [],
    definitions: [{
      field: "netIncome", periodEnd: dates[0]!, months: 3, currency: "TWD",
      announcements: 95, source: 100,
    }],
  };
  expect(computeTTM(quarters)).toBeNull();
});

test("TTM FCF stays unknown when any quarter lacks reported FCF or CapEx instead of treating missing CapEx as zero", () => {
  const partialCapex: FinancialStatement[] = [
    { date: "2025-12-31", currency: "USD", operatingCashFlow: 100, capitalExpenditure: -40, freeCashFlow: 60 },
    { date: "2026-03-31", currency: "USD", operatingCashFlow: 100 },
    { date: "2026-06-30", currency: "USD", operatingCashFlow: 100 },
    { date: "2026-09-30", currency: "USD", operatingCashFlow: 100 },
  ];
  const ttmPartial = computeTTM(partialCapex);
  expect(ttmPartial?.operatingCashFlow).toBe(400);
  expect(ttmPartial?.capitalExpenditure).toBeUndefined();
  expect(ttmPartial?.freeCashFlow).toBeUndefined();

  const reported: FinancialStatement[] = dates.map((date) => ({
    date, currency: "USD", operatingCashFlow: 100, capitalExpenditure: -10, freeCashFlow: 90,
  }));
  const ttmReported = computeTTM(reported);
  expect(ttmReported?.operatingCashFlow).toBe(400);
  expect(ttmReported?.capitalExpenditure).toBe(-40);
  expect(ttmReported?.freeCashFlow).toBe(360);
});

test("TTM bridges missing fiscal Q4 income lines from annual plus interims less prior-year interims", () => {
  const annual: FinancialStatement[] = [
    {
      date: "2026-01-31",
      currency: "USD",
      totalRevenue: 4_810e6,
      costOfRevenue: 1_210e6,
      grossProfit: 3_600e6,
      operatingIncome: -120e6,
      netIncome: -80e6,
    },
  ];
  const quarterly: FinancialStatement[] = [
    { date: "2025-04-30", currency: "USD", totalRevenue: 1_100e6, costOfRevenue: 280e6, grossProfit: 820e6, operatingIncome: -40e6, netIncome: -30e6 },
    { date: "2025-07-31", currency: "USD", totalRevenue: 1_170e6, costOfRevenue: 300e6, grossProfit: 870e6, operatingIncome: -35e6, netIncome: -25e6 },
    { date: "2025-10-31", currency: "USD", totalRevenue: 1_230e6, costOfRevenue: 310e6, grossProfit: 920e6, operatingIncome: -20e6, netIncome: -15e6 },
    // Fiscal Q4 omits income lines other than revenue
    { date: "2026-01-31", currency: "USD", totalRevenue: 1_310e6 },
    { date: "2026-04-30", currency: "USD", totalRevenue: 1_350e6, costOfRevenue: 340e6, grossProfit: 1_010e6, operatingIncome: 10e6, netIncome: 20e6 },
    { date: "2026-07-31", currency: "USD", totalRevenue: 1_420e6, costOfRevenue: 350e6, grossProfit: 1_070e6, operatingIncome: 30e6, netIncome: 35e6 },
    { date: "2026-10-31", currency: "USD", totalRevenue: 1_580e6, costOfRevenue: 390e6, grossProfit: 1_190e6, operatingIncome: 45e6, netIncome: 25e6 },
  ];
  const ttm = computeTTM(quarterly, annual);
  expect(ttm?.totalRevenue).toBe(5_660e6);
  expect(ttm?.costOfRevenue).toBe((1_210 + 1_080 - 890) * 1e6);
  expect(ttm?.grossProfit).toBe((3_600 + 3_270 - 2_610) * 1e6);
  expect(ttm?.operatingIncome).toBe((-120 + 85 - -95) * 1e6);
  expect(ttm?.netIncome).toBe((-80 + 80 - -70) * 1e6);
});

test("fn FA lays its periods out newest first, or oldest first with the newest on the right, each column over its own period", async () => {
  const quarters = ["2025-06-30", "2025-09-30", "2025-12-31", "2026-03-31", "2026-06-30"];
  const quarterlyStatements: FinancialStatement[] = quarters.map((date, index) => ({
    date, currency: "USD", totalRevenue: (100 + index * 10) * 1e6, grossProfit: (40 + index * 5) * 1e6,
    operatingIncome: (20 + index * 3) * 1e6, netIncome: (10 + index * 2) * 1e6,
  }));
  const financials = { annualStatements: [], quarterlyStatements, priceHistory: [] } as TickerFinancials;
  const read = async (statement: string, newestPeriod?: "right") => financialStatementsHeadless.load(
    { rawArgument: "TEST", argument: null, symbols: ["TEST"], options: { period: "quarterly", statement } },
    { signal: new AbortController().signal, marketData: createTestDataProvider({ getTickerFinancials: async () => financials }), config: { newestPeriod } } as HeadlessPaneContext,
  );
  for (const statement of ["income", "profitability"]) {
    const left = await read(statement);
    const right = await read(statement, "right");
    const periods = (result: typeof left) => result.columns!.filter((column) => column.key !== "metric" && !column.key.startsWith("growth:"));
    // The pane's order: newest first, or oldest first with the newest on the right.
    expect(periods(left).map((column) => column.key)).toEqual([...quarters].reverse());
    expect(periods(right).map((column) => column.header)).toEqual(periods(left).map((column) => column.header).reverse());
    expect(right.columns!.filter((column) => column.key.startsWith("growth:")).map((column) => column.key))
      .toEqual(left.columns!.filter((column) => column.key.startsWith("growth:")).map((column) => column.key).reverse());
    // Each column draws its own period's figure and growth in the text table (the oldest's `needs prior period`
    // included); JSON's cells stay newest first.
    for (const result of [left, right]) {
      for (const row of result.rows as Array<Record<string, unknown> & { cells: Array<{ date: string; formatted: string; growthFormatted?: string }> }>) {
        expect(row.cells.map((cell) => cell.date)).toEqual(periods(left).map((column) => column.key));
        for (const column of periods(result)) {
          const cell = row.cells.find((candidate) => candidate.date === column.key)!;
          expect((column.textFormat ?? column.format)!(row[column.key], row)).toBe([cell.formatted, cell.growthFormatted].filter(Boolean).join(" "));
        }
      }
    }
  }
});

test("the Overview revenue comparison uses the latest two comparable annual reports", () => {
  const a = { date: "2025-12-27", totalRevenue: 400, currency: "USD" };
  const b = { date: "2026-12-26", totalRevenue: 300, currency: "USD" };
  expect(annualRevenueMove([a, b])).toMatchObject({ change: -25, prior: 400, current: 300 });
  for (const gap of [{ date: "2023-12-27" }, { currency: "EUR" }, { totalRevenue: 0 }, { totalRevenue: NaN }]) {
    expect(annualRevenueMove([b, { ...a, ...gap }])).toBeNull();
  }
  expect(annualRevenueMove([b, { ...a, unavailableFields: ["totalRevenue"] }])).toBeNull();
});

test("sales contributions reconcile two fiscal years including the net change outside a preview", () => {
  const move = { prior: 400, current: 460, change: 15, from: "2025-12-27", to: "2026-12-26", currency: "USD" };
  const periods = [2025, 2026].flatMap((fiscalYear) => dates.map((date, i) => ({
    end: date.replace("2025", String(fiscalYear)), fiscalYear, fiscalQuarter: i + 1,
  })));
  const line = (label: string, last: number | null) => ({
    key: label, label, values: [30, 30, 30, 30, 30, 30, 30, last], ttm: null, yoy: null, share: null,
  });
  const series: RevenueBreakdownPayload = {
    symbol: "TEST", cik: "123", currency: "USD", view: "product", views: ["product"], filed: null,
    access: "preview", lockedRows: 2, periods, total: [100, 100, 100, 100, 115, 115, 115, 115],
    rows: [line("Apps", 44), line("Hardware", 73), line("Incomplete", null)],
  };
  const growth = salesGrowth(move, series);
  expect(growth?.parts.map(({ label, percent }) => [label, percent])).toEqual([["Hardware", 72], ["Apps", 23], ["Other", 5]]);
  expect(growth?.parts[2]).toMatchObject({ prior: 160, current: 163 });
  for (const gap of [
    { currency: "EUR" }, { total: [...series.total.slice(0, 7), null] }, { total: [...series.total.slice(0, 7), 100] },
    { periods: periods.slice(1) }, { periods: [periods[1]!, ...periods.slice(1)] },
    { rows: [line("Missing", null)] }, { rows: [line("Apps", 51), line("Apps", 50)] },
    { rows: [line("More than the entire increase", 91)] },
  ]) expect(salesGrowth(move, { ...series, ...gap })).toBeNull();
  const decline = salesGrowth({ ...move, current: 380, change: -5 }, {
    ...series, view: "segment", total: [100, 100, 100, 100, 95, 95, 95, 95], rows: [line("Hardware", 15)],
  });
  expect(decline?.parts.map(({ percent }) => percent)).toEqual([75, 25]);
});

test("long ratio inputs leave the scale and currency to Unit across tickers and FX", async () => {
  const language = getLanguage();
  try {
    const marketData = createTestDataProvider({
      getTickerFinancials: async (symbol) => ({
        financialCurrency: "USD", quarterlyStatements: [], priceHistory: [],
        annualStatements: [{ date: "2025-12-31", currency: "USD", totalRevenue: symbol === "BIG" ? 4e12 : 5e6,
          netIncome: symbol === "BIG" ? 3e12 : 1e6, grossProfit: 2e6 }],
      }),
      getExchangeRate: async () => 2,
    });
    for (const locale of ["zh-CN", "zh-TW"] as const) {
      setLanguage(locale);
      for (const currency of [undefined, "EUR"]) {
        const result = await financialStatementsHeadless.load({
          rawArgument: "BIG,SMALL", argument: null, symbols: ["BIG", "SMALL"],
          options: { statement: "profitability", layout: "long", ...(currency ? { currency } : {}) },
        }, { marketData, signal: new AbortController().signal, config: {} } as HeadlessPaneContext);
        const inputs = result.textRows!.filter((row) => String(row.unit).startsWith(currency ?? "USD"));
        expect(new Set(inputs.map((row) => row.ticker))).toEqual(new Set(["BIG", "SMALL"]));
        const scale = locale === "zh-CN" ? "万亿" : "萬億";
        expect(new Set(inputs.map((row) => row.unit))).toEqual(new Set([`${currency ?? "USD"} ${scale}`]));
        const income = inputs.find((row) => row.ticker === "BIG" && row.metric === (locale === "zh-CN" ? "净利润" : "淨利"));
        expect(income?.value).toBe(currency ? 1.5 : 3);
        for (const row of inputs) {
          expect(String(row.metric)).not.toMatch(/USD|EUR|亿|億|万|萬/);
          if (currency && row.value != null) expect(row.nativeUnit).toContain("USD");
        }
      }
    }
  } finally {
    setLanguage(language);
  }
});
