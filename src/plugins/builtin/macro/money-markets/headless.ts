import { MISSING_VALUE } from "../../../../utils/format";
import type { HeadlessPaneDefinition } from "../../../../types/plugin";
import type { HeadlessPaneFreshness } from "../../../../types/headless";
import type { MoneyMarketRow } from "../../../../api-client/money-markets";
import { savedCopyMark, unansweredRefreshError } from "../../../../data/saved-copies";
import { loadHongKongMoneyMarkets, loadMoneyMarkets } from "./client";
import { isHongKongTab, MONEY_MARKET_TABS, moneyMarketChange, moneyMarketRowErrors, moneyMarketRows, moneyMarketValue } from "./model";

const MONEY_MARKET_FRESHNESS = {
  source: "NY Fed and Federal Reserve Board via FRED",
  publisher: "NY Fed and Federal Reserve Board",
  status: "not-a-feed",
  basis: "published daily and weekly data",
  oldestAnyDay: true,
  citeOldest: true,
} as const;
const HONG_KONG_FRESHNESS = {
  ...MONEY_MARKET_FRESHNESS,
  source: "HKMA",
  publisher: "Hong Kong Monetary Authority",
  basis: "published Exchange Fund Bill closing yields",
} as const;

const TREASURY_BILL_FRESHNESS = {
  ...MONEY_MARKET_FRESHNESS,
  source: "U.S. Treasury",
  publisher: "U.S. Department of the Treasury",
  basis: "published daily bill rates",
} as const;

const FRED_SERIES_PUBLISHERS: Record<string, string> = {
  SOFR: "NY Fed",
  EFFR: "NY Fed",
  OBFR: "NY Fed",
  RRPONTSYD: "NY Fed",
  IORB: "Federal Reserve Board",
  WRESBAL: "Federal Reserve Board",
  WALCL: "Federal Reserve Board",
  WDTGAL: "U.S. Treasury",
};

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function moneyMarketFreshnessFor(rows: readonly MoneyMarketRow[], hongKong: boolean): HeadlessPaneFreshness {
  if (hongKong) return HONG_KONG_FRESHNESS;
  if (rows.length > 0 && rows.every((row) => row.sourceName === "U.S. Treasury")) return TREASURY_BILL_FRESHNESS;
  const publishers: string[] = [];
  const add = (name: string | undefined) => {
    const trimmed = name?.trim();
    if (trimmed && !publishers.includes(trimmed)) publishers.push(trimmed);
  };
  for (const row of rows) {
    if (row.sourceName) add(row.sourceName);
    for (const seriesId of row.sourceSeriesIds) add(FRED_SERIES_PUBLISHERS[seriesId]);
  }
  const viaFred = rows.some((row) => row.sourceUrl?.includes("fred.stlouisfed.org"));
  if (publishers.length === 0) {
    return viaFred
      ? { ...MONEY_MARKET_FRESHNESS, source: "FRED", publisher: "Federal Reserve Bank of St. Louis" }
      : MONEY_MARKET_FRESHNESS;
  }
  const publisher = joinNames(publishers);
  return {
    ...MONEY_MARKET_FRESHNESS,
    source: viaFred ? `${publisher} via FRED` : publisher,
    publisher,
  };
}

/** The rows a view reports, without their histories, and what the view declares about them beyond the definition. */
export function moneyMarketReport(rows: readonly MoneyMarketRow[], hongKong: boolean) {
  const freshness: HeadlessPaneFreshness = moneyMarketFreshnessFor(rows, hongKong);
  return {
    freshness,
    rows: rows.map(({ history: _history, ...row }) => ({ ...row, percentileValue: row.percentile.value })),
  } as { freshness?: HeadlessPaneFreshness; rows: Array<Omit<MoneyMarketRow, "history"> & { percentileValue: number | null }> };
}

/** A bill's coupon equivalent, the rate a money fund's yield compares with, beside its discount rate; never on other rows. */
const hasCouponEquivalent = (rows: readonly MoneyMarketRow[]) => rows.some((row) => row.couponEquivalent !== undefined);

export const moneyMarketsHeadless: HeadlessPaneDefinition<"bundle"> = {
  discovery: { aliases: ["BTMM"], dataRequirements: ["Gloom Cloud money-markets endpoint"],
    limitations: ["Published daily and weekly observations.", "Treasury bills: Treasury's daily closing bid as a discount rate with its coupon equivalent, not the yield curve's constant-maturity yield.", "Net liquidity is a same-date proxy.",
      "Hong Kong: HKMA's Exchange Fund Bill closing yields, a week or two after the day; each row is dated by its own day. HIBOR is not licensed for redistribution."] },
  shape: "bundle", argument: { kind: "none" },
  freshness: MONEY_MARKET_FRESHNESS,
  options: [{ key: "tab", type: "enum", description: "Money-market view: US rates, bills or liquidity, or Hong Kong's Exchange Fund Bill yields.",
    values: MONEY_MARKET_TABS.map(({ value, label }) => ({ value, label })), defaultValue: "rates" }],
  describe: (args) => isHongKongTab(args.options.tab) ? "Hong Kong money markets" : "US money markets",
  async load(args, ctx) {
    const hongKong = isHongKongTab(args.options.tab);
    const result = hongKong ? await loadHongKongMoneyMarkets(ctx.refresh, ctx.apiClient) : await loadMoneyMarkets(ctx.refresh, ctx.apiClient);
    const data = result.payload;
    const rows: MoneyMarketRow[] = "billsCurve" in data ? moneyMarketRows(data, String(args.options.tab)) : data.rows;
    const errors = moneyMarketRowErrors(rows);
    const refreshError = unansweredRefreshError(result);
    if (refreshError) errors.push(refreshError);
    const complete = rows.length > 0 && rows.every((row) => row.status !== "unavailable") && errors.length === 0;
    const report = moneyMarketReport(rows, hongKong);
    return { complete, ...report.freshness ? { freshness: report.freshness } : {},
      sections: [{ title: hongKong ? "Exchange Fund Bill yields" : "Observations", columns: [
      { key: "label", header: "Instrument" },
      { key: "value", header: hasCouponEquivalent(rows) ? "Discount" : "Level", align: "right", format: (value, row) => moneyMarketValue(value as number | null, row.unit as "percent" | "usd-billions") },
      ...hasCouponEquivalent(rows) ? [{ key: "couponEquivalent", header: "Coupon eq", align: "right" as const,
        format: (value: unknown) => moneyMarketValue((value as number | null | undefined) ?? null, "percent") }] : [],
      { key: "change", header: "Change", align: "right", format: (value, row) => moneyMarketChange(value as number | null, row.changeUnit as "basis-points" | "usd-billions") },
      // A narrow terminal moves the status, percentile and earlier date under each row first.
      { key: "previousAsOf", header: "Versus", shrink: false, stackPriority: 1 },
      { key: "percentileValue", header: "Pctl 1Y", align: "right", stackPriority: 2, format: (value) => value == null ? MISSING_VALUE : Number(value).toFixed(0) },
      { key: "asOf", header: "As of", shrink: false }, { key: "status", header: "Status", stackPriority: 3 },
    ], rows: report.rows }],
      errors, unavailableSymbols: rows.filter((row) => row.status === "unavailable").flatMap((row) => row.sourceSeriesIds.length ? row.sourceSeriesIds : [row.label]),
      metadata: { ...data, ...savedCopyMark(result), complete, selectedTab: args.options.tab } };
  },
};
