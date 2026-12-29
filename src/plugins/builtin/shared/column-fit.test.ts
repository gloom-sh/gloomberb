import { describe, expect, test } from "bun:test";
import { createDataTableCsv } from "../../../components/data-table/export";
import { fitBoardColumns as marketBoardColumns } from "../../../components/market-board";
import { reportedRows, resolveDataTableReportedProps } from "../../../components/ui/data-table";
import type { DataTableProps } from "../../../components/ui/data-table/types";
import {
  dropColumnsToFit,
  fitColumnsToWidth,
  fitTableColumns,
  getTableWidth,
  unfittedTableColumns,
  type TableWidthColumn,
} from "../../../components/ui/table-layout";
import { orderColumns } from "../../../components/ui/data-table/column-order";
import { CUT_FIGURE, fitColumnCellText, fittedColumnIndexes } from "../../../components/ui/data-table/opentui/model";
import type { DataTableColumn } from "../../../components/ui/data-table/types";
import { QUOTE_EXPORT_IDENTITY_HEADERS, quoteExportIdentityCells } from "../../../market-data/quotes/export-identity";
import { createTestQuote } from "../../../test-support/data-provider";
import type { CatalystEvent } from "../../../api-client/catalysts";
import type { PerpLiquidationPrint } from "../../../api-client/perps";
import { setReaderClockZone } from "../../../utils/utc-time";
import { catalystColumns, catalystDateCell } from "../filings/catalysts/model";
import { letterColumns as secLetterColumns } from "../filings/comment-letters/pane";
import { companyColumns, fitCompanyColumns } from "../equities/company-kpis/model";
import { covenantColumns } from "../credit/credit-documents/model";
import { buildDefiColumns } from "../crypto/crypto-board/defi";
import { buildCryptoColumns } from "../crypto/crypto-board/model";
import { calendarColumns } from "../equities/earnings-calls/calendar";
import { secondHopLayout } from "../equities/earnings-ripple/pane";
import { getLanguage, setLanguage } from "../../../i18n";
import { DEFAULT_SCREEN } from "../markets/equity-screener/model";
import { resultColumns } from "../markets/equity-screener/pane";
import { buildIpoColumns } from "../markets/ipo-calendar/model";
import { changeColumns, memberColumns, stockFundColumns } from "../markets/members/model";
import { fitPutColumns } from "../derivatives/options-scenario/csp-screen-pane";
import { depthColumns, liquidationColumns, printCell, printColumns } from "../crypto/perps/cascade";
import { boardColumns, compareColumns, rankingColumns } from "../crypto/perps/model";
import { eligiblePortfolioColumns, fitPortfolioColumns } from "../portfolio/portfolio-list/table";
import { displayWidth } from "../../../utils/format";
import { conditionLabel, conditionText, DEFAULT_LIVE_SCAN, readLiveScan, toWireScan, universeOptions } from "../markets/scanner/live-model";
import { liveScanAlertText, liveScanFiredAlert } from "../markets/scanner/live-track";
import { liveScanColumns } from "../markets/scanner/live-pane";
import { tableColumns as supplyChainColumns } from "../alt-data/supply-chain/pane";
import { themeColumns } from "../markets/themes/model";
import { buildHkColumns } from "../credit/treasury-auctions/hk";
import { buildAuctionColumns } from "../credit/treasury-auctions/model";
import { fitBoardColumns as volatilityColumns } from "../macro/volatility/pane";
import { fitTickerColumn, TICKER_COLUMN_MAX, tickerCells } from "./column-fit";

type Column = TableWidthColumn & { id: string };
const widths = (columns: readonly Column[]) => Object.fromEntries(columns.map((column) => [column.id, column.width]));
const table = (name: Partial<Column> = {}): Column[] => [
  { id: "ticker", label: "Ticker", width: 8, align: "left" },
  { id: "name", label: "Name", width: 30, align: "left", flexGrow: 1, ...name },
  { id: "price", label: "Price", width: 10, align: "right" },
  { id: "return", label: "1D", width: 9, align: "right" },
];

const portfolioColumns = [
  { id: "ticker", label: "Ticker", width: 10, align: "left" },
  { id: "mkt_value", label: "Value", width: 14, align: "right" },
  { id: "market_cap", label: "Market cap", width: 15, align: "right" },
  { id: "cost_basis", label: "Cost", width: 14, align: "right" },
  { id: "pe", label: "P/E", width: 8, align: "right" },
  { id: "forward_pe", label: "Forward P/E", width: 13, align: "right" },
] as const;
const portfolioRows = [{ cell: (column: DataTableColumn) => column.id === "pe" || column.id === "forward_pe" ? "—" : "52", settled: true }];

const fittedTables: [string, (width: number) => readonly DataTableColumn[]][] = [
  ["Catalysts", (width) => catalystColumns(width, false, false)],
  ["Company KPIs", (width) => fitCompanyColumns(companyColumns(true, false, true), width, true)],
  ["Credit documents", covenantColumns],
  ["Crypto board", buildCryptoColumns],
  ["DeFi board", (width) => buildDefiColumns(width, "chain")],
  ["Earnings calls", (width) => calendarColumns(width, { localClock: true })],
  ["Earnings ripple", (width) => secondHopLayout(width, []).columns],
  ["Equity screener", (width) => resultColumns(width, DEFAULT_SCREEN, "changePercent", true)],
  ["Fund members", memberColumns],
  ["Funds holding a stock", stockFundColumns],
  ["Fund changes", changeColumns],
  ["IPO calendar", buildIpoColumns],
  ["Options screener", fitPutColumns],
  ["Perps board", boardColumns],
  ["Perps compare", compareColumns],
  ["Perps ranking", rankingColumns],
  ["Perps liquidations", liquidationColumns],
  ["Perps prints", (width) => printColumns(width, "BTC")],
  ["Perps depth", depthColumns],
  ["Portfolio", (width) => fitPortfolioColumns(eligiblePortfolioColumns(portfolioColumns, portfolioRows), width)],
  ["Scanner", (width) => liveScanColumns(width, [], true)],
  ["SEC comment letters", (width) => secLetterColumns(width, false)],
  ["Supply chain", (width) => supplyChainColumns(width, false, false, 10, [[24, 13]])],
  ["Themes", (width) => themeColumns(width, [])],
  ["Treasury auctions", (width) => buildAuctionColumns({ width })],
  ["Hong Kong tenders", (width) => buildHkColumns({ width })],
  ["Volatility", volatilityColumns],
];

test("EQS localizes visible headers while keeping the same English export at both widths", () => {
  const previous = getLanguage();
  const columns = (width: number) => resultColumns(width, DEFAULT_SCREEN, "marketCap", true, [], "31 Dec", ["returnYtdPercent"]);
  const csv = (width: number) => createDataTableCsv({
    columns: columns(width), items: [1], renderCell: (_, column) => ({ text: column.id }),
  });
  try {
    setLanguage("en");
    const english = csv(220);
    expect(english).toContain("MKT CAP");
    setLanguage("zh-CN");
    expect(columns(220).find((column) => column.id === "m:marketCap")?.displayLabel).toBe("市值");
    expect(csv(220)).toBe(english);
    expect(csv(42)).toBe(english);
  } finally {
    setLanguage(previous);
  }
});

describe("CSV from pane-fitted tables", () => {
  test("SCAN keeps report keys and watchlist names when the displayed conditions change language", () => {
    const previous = getLanguage();
    const conditions = DEFAULT_LIVE_SCAN.conditions;
    const csv = () => createDataTableCsv({
      columns: liveScanColumns(110, conditions, true),
      items: [1],
      renderCell: (_, column) => ({ text: column.id }),
    });
    try {
      setLanguage("en");
      const english = csv();
      setLanguage("zh-CN");
      const columns = liveScanColumns(110, conditions, true);
      expect(columns.find((column) => column.id === "c:0")?.displayLabel).toBe("5分钟涨跌");
      expect(columns.find((column) => column.id === "c:1")?.displayLabel).toBe("5分钟量比");
      expect(csv()).toBe(english);
      expect(conditionLabel(conditions[0]!)).toContain("1%");
      expect(conditionText(conditions[0]!)).toBe("Moved 1% or more in 5 min");
      const options = universeOptions([{ id: "test", name: "Technology" }]);
      expect(options.find((option) => option.value === "sector:Technology")?.label).toBe("科技");
      expect(options.find((option) => option.value === "watch:test")?.label).toBe("自选列表 · Technology");
      // Every visible SCAN header fits inside its column width in zh-CN (including optional GAP).
      for (const column of liveScanColumns(180, conditions, true)) {
        expect(column.width, column.id).toBeGreaterThanOrEqual(displayWidth(column.displayLabel ?? column.label));
      }
      // Persisted live scan configs and fired alert history stay canonical English while notifications localize.
      const saved = readLiveScan({ ...DEFAULT_LIVE_SCAN, universe: { kind: "sector", sector: "Technology" } });
      expect(toWireScan(saved, []).definition?.universe).toEqual({ kind: "sector", sector: "Technology" });
      const sampleMatch = {
        symbol: "NVDA", name: "NVIDIA", exchange: "NASDAQ", price: 150, changePercent: 3.5,
        volume: 10_000_000, relativeVolume: 2.5, vwapPercent: 1.2, gapPercent: 1.8,
        signalAt: Date.parse("2026-12-15T15:00:00Z"), at: Date.parse("2026-12-15T15:00:00Z"),
        values: [2.1, 3.2],
      };
      const matches = [
        sampleMatch,
        { ...sampleMatch, symbol: "AMD" },
        { ...sampleMatch, symbol: "AVGO" },
        { ...sampleMatch, symbol: "TSM" },
        { ...sampleMatch, symbol: "MSFT" },
      ] as const;
      const toast = liveScanAlertText("实时扫描", matches, conditions, 15);
      expect(toast.body).toContain("符合以下条件");
      expect(toast.body).toContain("延迟 15 分钟");
      const fired = liveScanFiredAlert(matches, {
        ruleId: "scan-1", rule: "Live scan · All US stocks", conditions, delayMinutes: 15, firedAt: Date.parse("2026-12-15T15:01:00Z"),
      });
      expect(fired.rule).toBe("NVDA, AMD, AVGO, TSM and 1 more · Live scan · All US stocks");
      expect(fired.detail).toBe("Moved 1% or more in 5 min; Volume 2x average in 5 min");
      expect(fired.rule).not.toMatch(/\p{Script=Han}/u);
      expect(fired.detail).not.toMatch(/\p{Script=Han}/u);
    } finally {
      setLanguage(previous);
    }
  });

  test.each(fittedTables)("%s retains the wide table's CSV when columns stop fitting", (_name, fit) => {
    const narrow = fit(32);
    const wide = fit(320);
    expect(narrow.length).toBeLessThan(wide.length);
    const csv = (columns: readonly DataTableColumn[]) => createDataTableCsv({
      columns, items: [1], renderCell: (row, column) => ({ text: `${column.id}-${row}` }),
    });
    expect(csv(narrow).split(/\r?\n/)[1]).toBe(csv(wide).split(/\r?\n/)[1]);
  });

  // WEI's session dot column has no label on screen: its CSV heading was blank over "CLOSED". It exports under its title.
  test("a column drawn without a label exports under its title, else its id", () => {
    const csv = createDataTableCsv({
      columns: [{ id: "symbol", label: "Index", width: 8, align: "left" }, { id: "status", label: "", title: "Session", width: 2, align: "left" },
        { id: "flag", label: " ", width: 2, align: "left" }],
      items: [1], renderCell: (_row, column) => ({ text: column.id === "status" ? "●" : "x", ...(column.id === "status" ? { value: "CLOSED" } : {}) }),
    });
    expect(csv.replace(/^\uFEFF/, "").split(/\r?\n/)).toEqual(["Index,Session,flag", "x,CLOSED,x"]);
  });

  test("a book writes configured figures in reader order and keeps listing identity while snapshots settle", () => {
    const configured = portfolioColumns.filter(({ id }) => id !== "forward_pe");
    const settled = eligiblePortfolioColumns(configured, portfolioRows);
    const pending = eligiblePortfolioColumns(configured, [...portfolioRows, { cell: () => "—", settled: false }], new Set(["pe"]));
    const saved = ["ticker", "cost_basis", "market_cap", "mkt_value"];
    const asOf = "2026-03-16T20:01:00.000Z";
    const quote = createTestQuote({ lastUpdated: Date.parse(asOf) });
    const identity = ["Long book", ...quoteExportIdentityCells("AAPL:NASDAQ", quote, Date.parse(asOf), undefined, asOf)];
    const headers = ["Group", ...QUOTE_EXPORT_IDENTITY_HEADERS];
    const csv = (columns: DataTableColumn[]) => createDataTableCsv({
      columns, unfittedColumns: orderColumns(unfittedTableColumns(columns), saved, 1), items: [1],
      renderCell: (_, column) => ({ text: column.id }),
      exportIdentity: { headers, cells: () => identity },
    });
    const wide = csv(fitPortfolioColumns(settled, 320));
    expect(wide).toBe(`\uFEFFTicker,Cost,Market cap,Value,${headers.join(",")}\n${[...saved, ...identity].join(",")}`);
    expect(csv(fitPortfolioColumns(pending, 32))).toBe(wide);
  });

  test("a board takes the room a longer localized day needs from the name, not from a column", () => {
    const board = (nameWidth: number) => ([["label", nameWidth], ["value", 12], ["change", 10], ["trades", 8], ["asOf", 16]] as const)
      .map(([id, width]): DataTableColumn => ({ id, label: id, width, align: "left" }));
    // " stale" adds five cells to the date. "24 Dec" is six, "12\u670824\u65e5" eight.
    const fit = (width: number, nameWidth: number, dayWidth: number) => marketBoardColumns(board(nameWidth), width, 5, dayWidth)
      .columns.map(({ id, width }) => `${id}:${width}`);
    expect(fit(66, 18, 6)).toEqual(["label:18", "value:12", "change:10", "trades:8", "asOf:11"]);
    expect(fit(66, 18, 8)).toEqual(["label:16", "value:12", "change:10", "trades:8", "asOf:13"]);
    // A name already at its narrowest has nothing to give, so the column goes and the date stays whole.
    expect(fit(58, 10, 8)).toEqual(["label:10", "value:12", "change:10", "asOf:16"]);
  });

  test("times drawn on a Singapore reader's clock export as the UTC instants their headers name", () => {
    setReaderClockZone("Asia/Singapore");
    const observed = catalystDateCell({ observedAt: "2026-12-04T20:00:00Z" } as CatalystEvent, "observed");
    const print = { marketId: "binance:BTCUSDT", venue: "binance", symbol: "BTCUSDT", dex: "", side: "long", priceKind: "fill", price: 85_900,
      quantity: 3, notionalUsd: 257_700, eventAt: "2026-12-04T20:00:00.000Z", receivedAt: "2026-12-04T20:00:01.000Z" } as PerpLiquidationPrint;
    const received = printCell(print, "receivedAt", { marketUp: "", marketDown: "", text: "", textBright: "", textMuted: "", textDim: "" });
    expect([observed.text, received.text]).toEqual(["05 Dec 2026 04:00", "04:00:01"]);
    const columns: DataTableColumn[] = [
      { id: "observed", label: "Observed (UTC)", clockLabel: "Observed", width: 17, align: "left" },
      { id: "received", label: "Received UTC", clockLabel: "Received", width: 12, align: "left" },
    ];
    const csv = createDataTableCsv({ columns, items: [1], renderCell: (_, column) => column.id === "observed" ? observed : received });
    expect(csv).toBe("\uFEFFObserved (UTC),Received UTC\n2026-12-04T20:00:00Z,2026-12-04T20:00:01.000Z");
  });
});

describe("fitTickerColumn", () => {
  test("a ticker column grows to its longest listing, and never narrows", () => {
    expect(tickerCells(["SIE:XETRA", null, "MUV2:XETRA", undefined, "ALV"])).toBe(10);
    expect(tickerCells(["A-VERY-LONG-SYMBOL:VENUE"])).toBe(TICKER_COLUMN_MAX);
    const columns = table();
    // Tickers that fit leave the pane's own array as it was.
    expect(fitTickerColumn(columns, tickerCells(["AAPL", "BRK.B"]), 100)).toBe(columns);
    expect(fitTickerColumn(columns, 10, 100, "symbol")).toBe(columns);
  });

  test("the pane's spare cells go first, then the name's, and the figures keep theirs", () => {
    const columns = table();
    const set = getTableWidth(columns);
    // One spare cell past the set widths: the ticker takes it, and the second from the name.
    expect(widths(fitTickerColumn(columns, 10, set + 1))).toEqual({ ticker: 10, name: 29, price: 10, return: 9 });
    // No spare cell: both from the name, and the table is as wide as it was.
    const exact = fitTickerColumn(columns, 10, set);
    expect(widths(exact)).toEqual({ ticker: 10, name: 28, price: 10, return: 9 });
    expect(getTableWidth(exact)).toBe(set);
    // The name stops at the floor a fit narrows it to (half its width, never under 12): the ticker gets what is above it.
    expect(widths(fitTickerColumn(table({ width: 14 }), 14, getTableWidth(table({ width: 14 }))))).toEqual({ ticker: 10, name: 12, price: 10, return: 9 });
  });

  test("a pane too narrow for the table leaves every column to the existing drop order", () => {
    const columns = table();
    // The name's 15 cells above its floor are what an overflow of 15 already costs it.
    expect(fitTickerColumn(columns, 10, getTableWidth(columns) - 15)).toBe(columns);
    expect(widths(fitTickerColumn(columns, 10, getTableWidth(columns) - 14))).toEqual({ ticker: 9, name: 29, price: 10, return: 9 });
  });

  test("only text gives way: a growing figure column does not, a named column does", () => {
    const figures = table({ flexGrow: 0 }).map((column) => column.id === "price" ? { ...column, flexGrow: 1 } : column);
    expect(fitTickerColumn(figures, 10, getTableWidth(figures))).toBe(figures);
    expect(widths(fitTickerColumn(figures, 10, getTableWidth(figures), "ticker", "name"))).toEqual({ ticker: 10, name: 28, price: 10, return: 9 });
  });
});

describe("columns shown only when they fit", () => {
  const base: Column[] = [
    { id: "ticker", label: "Ticker", width: 8, align: "left" },
    { id: "price", label: "Price", width: 10, align: "right" },
    { id: "change", label: "CHG", width: 8, align: "right" },
    { id: "as_of", label: "AS OF", width: 10, align: "right" },
  ];
  const optional: Column = { id: "name", label: "Name", width: 16, align: "left", showOnlyWhenItFits: true };
  const named: Column[] = [base[0]!, optional, ...base.slice(1)];
  const widths = (columns: readonly Column[]) => columns.map((column) => column.id);

  test("a supplemental column shows at full width and leaves the baseline fit untouched when space is short", () => {
    const fullWidth = getTableWidth(named);
    expect(widths(fitColumnsToWidth(named, fullWidth))).toEqual(["ticker", "name", "price", "change", "as_of"]);

    const narrow = getTableWidth(base) - 2;
    const baseline = widths(fitColumnsToWidth(base, narrow));
    expect(baseline).toEqual(["ticker", "price", "as_of"]);
    expect(widths(fitColumnsToWidth(named, narrow))).toEqual(baseline);
  });

  test("dropColumnsToFit gives up the supplemental column before any of the baseline columns", () => {
    const narrow = getTableWidth(base) - 2;
    const baseline = widths(dropColumnsToFit(base, narrow, ["change"], getTableWidth));
    const withName = widths(dropColumnsToFit(named, narrow, ["change"], getTableWidth));
    expect(baseline).toEqual(["ticker", "price", "as_of"]);
    expect(withName).toEqual(baseline);

    const tight: Column[] = [
      { id: "ticker", label: "Ticker", width: 8, align: "left" },
      { id: "wide", label: "Wide", width: 20, align: "right" },
      { id: "price", label: "Price", width: 10, align: "right" },
    ];
    const smallName: Column = { id: "name", label: "Name", width: 4, align: "left", showOnlyWhenItFits: true };
    const withSmallName = [tight[0]!, smallName, ...tight.slice(1)];
    const room = getTableWidth([tight[0]!, smallName, tight[2]!]);
    expect(widths(fitColumnsToWidth(withSmallName, room, { dropOrder: ["wide"] }))).toEqual(["ticker", "name", "price"]);
    expect(widths(dropColumnsToFit(withSmallName, room, ["wide"], getTableWidth))).toEqual(["ticker", "name", "price"]);
  });

  test("terminal fitting drops the supplemental column unless the baseline and with-name sets both fit whole", () => {
    const baseline = getTableWidth(base);
    const content = named.map((column) => column.width);
    expect(widths(fitTableColumns(named, content, getTableWidth(named)))).toEqual(["ticker", "name", "price", "change", "as_of"]);
    expect(widths(fitTableColumns(named, content, baseline + 4))).toEqual(["ticker", "price", "change", "as_of"]);
    expect(widths(fitTableColumns(named, content, baseline - 2))).toEqual(["ticker", "price", "change", "as_of"]);
  });

  test("an automatic name is dropped rather than narrowing or clipping a baseline figure", () => {
    const columnWidths = (columns: readonly Column[]) => Object.fromEntries(columns.map((column) => [column.id, column.width]));
    const terminalBase: Column[] = [
      { id: "ticker", label: "Ticker", width: 8, align: "left" },
      { id: "price", label: "Price", width: 10, align: "right" },
      { id: "change", label: "CHG", width: 8, align: "right" },
      { id: "pnl", label: "P&L", width: 10, align: "right" },
    ];
    const terminalName: Column = { id: "name", label: "Name", width: 16, align: "left", showOnlyWhenItFits: true };
    const terminalNamed = [terminalBase[0]!, terminalName, ...terminalBase.slice(1)];
    const baseline = fitTableColumns(terminalBase, [6, 8, 6, 12], 55);
    expect(columnWidths(baseline)).toEqual({ ticker: 8, price: 10, change: 8, pnl: 12 });
    const fitted = fitTableColumns(terminalNamed, [6, 16, 8, 6, 12], 55);
    expect(widths(fitted)).toEqual(widths(baseline));
    // Once the same room also shows every baseline figure whole, the name may join.
    expect(widths(fitTableColumns(terminalNamed, [6, 16, 8, 6, 12], 57)))
      .toEqual(["ticker", "name", "price", "change", "pnl"]);

    const desktopBase: Column[] = [
      { id: "ticker", label: "Ticker", width: 8, align: "left" },
      { id: "price", label: "Price", width: 20, align: "right", flexGrow: 1 },
    ];
    const desktopName: Column = { id: "name", label: "Name", width: 12, align: "left", showOnlyWhenItFits: true };
    const desktopNamed = [desktopBase[0]!, desktopName, desktopBase[1]!];
    const desktopBaseline = fitColumnsToWidth(desktopBase, 40, { identifier: ["ticker"] });
    expect(columnWidths(desktopBaseline)).toEqual({ ticker: 8, price: 20 });
    expect(widths(fitColumnsToWidth(desktopNamed, 40, { identifier: ["ticker"] }))).toEqual(widths(desktopBaseline));
  });

  test("an optional name cannot take the cell needed to show a complete percentage", () => {
    const columns = named.slice(0, 4).map((column, i) => ({
      ...column, label: ["TICKER", "NAME", "LAST", "CHG%"][i]!,
    }));
    const baseline = columns.filter((column) => !column.showOnlyWhenItFits);
    for (let width = 40; width <= 52; width++) {
      const expected = fitTableColumns(baseline, [8, 10, 9], width, 1, 1);
      const fitted = fitTableColumns(columns, [8, 8, 10, 9], width, 1, 1);
      const figure = fitted.find((column) => column.id === "change")!;
      expect(figure.width, String(width)).toBe(expected[2]!.width);
      expect(fitColumnCellText("+1234.56%", figure.width, "right", null).text.trim()).toBe("+1234.56%");
    }
  });

  test("a hidden automatic name leaves measurements and drag targets on their original columns", () => {
    const content = [10, 8, 8, 6, 4];
    const fitted = fitTableColumns(named, content, getTableWidth(base) - 2);
    const indexes = fittedColumnIndexes(named, fitted);
    expect(indexes).toEqual([0, 2, 3, 4]);
    // A second frame reports only drawn cells. LAST must not inherit the width of CHG%.
    const measured = [...content];
    for (const [index, width] of [10, 8, 6, 4].entries()) measured[indexes![index]!] = width;
    expect(measured).toEqual(content);
    expect(fittedColumnIndexes(named, named)).toBeUndefined();
  });

  test("automatic display-only name columns stay out of CSV and rendered reports; explicit names remain", () => {
    const displayColumns: DataTableColumn[] = [
      { id: "ticker", label: "Ticker", width: 8, align: "left" },
      { id: "name", label: "Name", width: 16, align: "left", displayOnly: true },
      { id: "price", label: "Price", width: 10, align: "right" },
    ];
    const renderCell = (_item: number, column: DataTableColumn) => ({ text: `${column.id}-1` });
    const csv = createDataTableCsv({
      columns: displayColumns,
      unfittedColumns: displayColumns,
      items: [1],
      renderCell,
    });
    expect(csv).toBe("\uFEFFTicker,Price\nticker-1,price-1");

    const explicit = displayColumns.map((column) => column.id === "name" ? { ...column, displayOnly: false } : column);
    expect(createDataTableCsv({
      columns: explicit,
      unfittedColumns: explicit,
      items: [1],
      renderCell,
    })).toContain("Ticker,Name,Price");

    const props = {
      columns: displayColumns,
      items: [1],
      renderCell,
      isSelected: () => false,
      getItemKey: () => "1",
      sortColumnId: "name",
      sortDirection: "desc",
    } as unknown as DataTableProps<number, DataTableColumn>;
    const reported = resolveDataTableReportedProps(props, displayColumns, [], displayColumns, new Set(), "UTC");
    expect(reported.columns.map((column) => column.id)).toEqual(["ticker", "price"]);
    expect(reported.reportProps.sortColumnId).toBeNull();
    expect(reported.sortMetadata).toEqual({});
    const narrowed = displayColumns.filter((column) => !column.displayOnly);
    const hidden = resolveDataTableReportedProps(
      { ...props, columns: narrowed, unfittedColumns: displayColumns }, narrowed, [displayColumns[1]!], narrowed, new Set(), "UTC",
    );
    expect(hidden.sortMetadata).toEqual({});
    expect(reportedRows(reported.reportProps)[0]!.cells.map((cell) => cell.columnId)).toEqual(["ticker", "price"]);
    expect(resolveDataTableReportedProps(
      { ...props, sortColumnId: "price" },
      displayColumns,
      [],
      displayColumns,
      new Set(),
      "UTC",
    ).reportProps.sortColumnId).toBe("price");

    const explicitReported = resolveDataTableReportedProps(props, explicit, [], explicit, new Set(), "UTC");
    expect(explicitReported.columns.map((column) => column.id)).toEqual(["ticker", "name", "price"]);
    expect(explicitReported.reportProps.sortColumnId).toBe("name");
    expect(explicitReported.sortMetadata).toEqual({ sortColumnId: "name", sortDirection: "desc" });
  });
});

describe("period tables too narrow for their periods", () => {
  test("the oldest periods leave first, from the right with the newest first and from the left with it on the right", () => {
    const quarters = ["Q3 FY25", "Q4 FY25", "Q1 FY26", "Q2 FY26", "Q3 FY26", "Q4 FY26"];
    const table = (labels: readonly string[]) => [
      { id: "ratio", label: "Ratio", width: 24, align: "left" as const },
      ...labels.map((label) => ({ id: label, label, width: 12, align: "right" as const })),
    ];
    const width = getTableWidth(table(quarters.slice(0, 4)));
    const fit = (columns: ReturnType<typeof table>, fromStart: boolean) => fitColumnsToWidth(columns, width, { identifier: ["ratio"], fromStart })
      .map((column) => column.id);
    expect(fit(table([...quarters].reverse()), false)).toEqual(["ratio", "Q4 FY26", "Q3 FY26", "Q2 FY26", "Q1 FY26"]);
    expect(fit(table(quarters), true)).toEqual(["ratio", "Q1 FY26", "Q2 FY26", "Q3 FY26", "Q4 FY26"]);
  });
});

describe("MEMB columns", () => {
  test("a venue-qualified ticker shows whole at every width, and no other column moves or leaves", () => {
    for (let width = 30; width <= 240; width += 1) {
      for (const movers of [false, true]) {
        const before = memberColumns(width, movers);
        const after = memberColumns(width, movers, tickerCells(["SIE:XETRA", "MUV2:XETRA"]));
        const others = (columns: typeof before) => columns.filter((column) => column.id !== "symbol" && column.id !== "name").map((column) => [column.id, column.width]);
        expect(others(after)).toEqual(others(before));
        expect(getTableWidth(after)).toBe(getTableWidth(before));
        const name = after.find((column) => column.id === "name");
        // While the pane keeps a name column, the ticker has its ten cells and the name still grows.
        if (name) {
          expect(after.find((column) => column.id === "symbol")!.width).toBe(10);
          expect(name.flexGrow).toBe(1);
          expect(name.width).toBeGreaterThanOrEqual(12);
        }
      }
      const funds = stockFundColumns(width, tickerCells(["XDAX:XETRA"]));
      expect(funds.filter((column) => column.id !== "ticker" && column.id !== "name")).toEqual(stockFundColumns(width).filter((column) => column.id !== "ticker" && column.id !== "name"));
    }
    // US tickers: the table is what it always was.
    expect(memberColumns(187, false, tickerCells(["AAPL", "BRK.B"]))).toEqual(memberColumns(187));
  });
});

describe("columns the viewport cuts", () => {
  // Eight-cell columns scrolled part out of view: `inset` cells hidden on the left, `width` showing.
  const cut = (text: string, align: string, inset: number, width: number) => fitColumnCellText(text, 8, align, { inset, width }).text;

  test("a right-aligned figure the edge cuts shows the cut mark, never its last digits or a blank", () => {
    // Cut on the right: the mark sits against the edge.
    expect(cut("+11.3%", "right", 0, 5)).toBe(`    ${CUT_FIGURE}`);
    // Cut on the left: the mark sits where the figure ends, not `1.3%`.
    expect(cut("+11.3%", "right", 4, 4)).toBe(`   ${CUT_FIGURE}`);
    // Not cut, though the column is: the figure shows whole.
    expect(cut("+11.3%", "right", 1, 7)).toBe(" +11.3%");
    // A dash for no value is cut like a figure; only an empty cell stays blank.
    expect(cut("\u2014", "right", 0, 5)).toBe(`    ${CUT_FIGURE}`);
    expect(cut("\u2014", "right", 1, 7)).toBe("      \u2014");
    expect(cut("", "right", 0, 5)).toBe("     ");
    expect(cut("+11.3%", "right", 0, 0)).toBe("");
  });

  test("left-aligned text the edge cuts ends in the cut mark", () => {
    expect(cut("Hang Seng", "left", 0, 6)).toBe(`Hang${CUT_FIGURE} `);
    expect(cut("Hang Seng", "left", 2, 6)).toBe(`Hang${CUT_FIGURE} `);
    expect(cut("HSTECH", "left", 0, 6)).toBe("HSTECH");
  });
});
