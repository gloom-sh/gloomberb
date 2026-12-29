import { createValuationCurrencyContext, type ValuationCurrencyContext } from "../../../../../time-series/valuation-currency";
import type { CompanyProfile, FinancialStatement, PricePoint, TickerFinancials } from "../../../../../types/financials";
import { MISSING_VALUE, chineseFinancialLocale, chineseFinancialUnit, formatChineseFinancialNumber, formatNumber, pickUnit } from "../../../../../utils/format";
import { getLanguage } from "../../../../../i18n";
import { pricePointIntegrity } from "../../../../../utils/price-history-integrity";
import { viewMarketCapitalization } from "../../../../../utils/market-capitalization";
import { resolveCurrencyUnit } from "../../../../../utils/currency-units";
import { regularSessionValuationPrice } from "../../../../../market-data/quotes/regular-session-valuation";
import { listingEnterpriseValue } from "../../../../../market-data/quotes/listing-enterprise-value";
import { formatPerShareNumber } from "../../../../../utils/reported-money";
import { normalizeLookupToken } from "../../../../../utils/lookup-token";
import { hasStatementGap } from "../../../../../utils/statement-gaps";
import { isEstimatedPerShare, withEstimateMark } from "../../../../../utils/estimated-per-share";
import { statementNopat } from "./nopat";
import { debtAndLeases, leaseBasis, leasesOutsideDebt, type LeaseBasis } from "../../../../../utils/lease-liabilities";
import { cashAndShortTermInvestments, cashFlowAfterCapex, excludesCashRunway, formatRunwayMonths, SHORT_RUNWAY_HISTORY, monthlyOperatingBurn, netProceedsAfter, QUARTER_MONTHS, reportsShortTermTotal, runwayMonths, YEAR_MONTHS, type OfferingFiling } from "../../../../../utils/cash-runway";
import {
  buildPreviousStatementMap,
  trailingFourQuarters,
  type FinancialPeriod,
  type FinancialTableStatement,
} from "./aggregation";
import {
  FINANCIAL_SUB_TABS,
  financialColumnLabel,
  resolveFinancialSubTabKey,
  selectFinancialStatements,
  type FinancialSubTab,
} from "./model";

/**
 * Why a ratio or one of its inputs has no number: a line the statements do not carry for the period,
 * an average with no opening balance sheet on file (the period before the column's), a ratio whose denominator makes it meaningless (a loss under P/E, negative equity under ROE), no close at the period end, a close still loading, a quarter with fewer than four quarters to sum for a trailing flow, or operations that brought cash in, where a runway has no burn to divide by.
 */
export type RatioGap = "not-reported" | "no-opening" | "short-history" | "no-burn" | "not-meaningful" | "no-price" | "loading";
export type RatioAmount = number | RatioGap;

export const RATIO_GAP_TEXT: Record<RatioGap, string> = {
  "not-reported": "not reported",
  // An average of the opening and closing balance with no opening balance sheet on file: the oldest column's, a year's
  // whose prior year is missing, a TTM column's without the quarter a year earlier.
  "no-opening": "needs prior period",
  "short-history": "< 4 quarters",
  "no-burn": "no burn",
  "not-meaningful": "N/M",
  "no-price": "no price",
  loading: MISSING_VALUE,
};

export type RatioFormat = "percent" | "multiple" | "days" | "months";
export type RatioInputFormat = "money" | "perShare" | "days";

/** One column of a ratio tab: a period's statement and what its ratios also need. */
export interface RatioPeriod {
  statement: FinancialTableStatement;
  /** The balance sheet at the start of the period, for averages. */
  opening: FinancialStatement | undefined;
  /** Flows cover one quarter and are annualized. */
  quarterly: boolean;
  /**
   * A quarterly column's trailing year, for inputs that read one: the fiscal year ending with the
   * quarter, or the four quarters to it summed; null when neither is on file.
   */
  trailing?: FinancialTableStatement | null;
  /** The close at the period end in the statement's currency; today's quote for the newest column (todaysRatioPricing). */
  price: RatioAmount;
  /** The newest column's market cap: today's, the one RV and the screener divide by (todaysRatioPricing). */
  marketCap?: RatioAmount;
  /** The newest column's enterprise value: the listing's today, the one DES and RV show (todaysRatioPricing). */
  enterpriseValue?: RatioAmount;
  /** The filer reports cash and short-term investments as a total in some period on file (utils/cash-runway). */
  shortTermTotalOnFile?: boolean;
  /** The filer reports receivables in some period on file, so a period without them is a missing line. */
  receivablesOnFile?: boolean;
  /** How net debt treats the lease liabilities the listing's balance sheets report; absent when none do. */
  leaseBasis?: LeaseBasis;
}

interface RatioInputDef {
  label: string;
  /** How the input joins the formula: `÷`, `+` or `−`. The first input has none. */
  operator?: "÷" | "+" | "−";
  format: RatioInputFormat;
  /** A flow over the period. Quarterly columns multiply it by four. */
  annualized?: boolean;
  /**
   * A flow over a year (leverage and valuation ratios): quarterly columns read the trailing four
   * quarters (TTM), and show "< 4 quarters" rather than annualize a short history.
   */
  trailing?: boolean;
  /** A shorter name for quarterly columns, so the label, TTM and its unit fit the label column. */
  trailingLabel?: string;
  /** Debt net of cash: where the listing reports lease liabilities, a row naming them follows it (withLeaseRow). */
  netDebt?: boolean;
  /** Not an operand: a line the input before it includes or leaves out, shown under it. */
  memo?: boolean;
  value: (period: RatioPeriod) => RatioAmount;
  /** Whether the figure `value` reads for the period is an estimate (utils/estimated-per-share). */
  estimated?: (period: RatioPeriod) => boolean;
}

export interface RatioDef {
  id: string;
  label: string;
  searchAliases?: readonly string[];
  format: RatioFormat;
  /** The sign carries meaning (a loss, a negative return), so the value takes the sign colour. */
  signed?: boolean;
  /** Read over one quarter, so the annual view, whose columns are years, leaves it out. */
  quarterlyOnly?: boolean;
  inputs: RatioInputDef[];
  /** From the inputs after annualization. */
  compute: (values: number[], period: RatioPeriod) => RatioAmount;
}

export interface RatioTabDef {
  name: string;
  key: string;
  aliases?: string[];
  ratios: RatioDef[];
}

export interface RatioCell {
  value: RatioAmount;
  /** Each input as reported for the period (summed over four quarters when trailing), before annualization. */
  inputs: RatioAmount[];
  /** Which inputs are estimates, and whether the ratio is (an operand is); absent when none is. */
  estimated?: { inputs: boolean[]; value: boolean };
}

const QUARTERS_PER_YEAR = 4;
const DAYS_PER_YEAR = 365;
/** A close more than this many days before the period end is not its price. */
const MAX_PRICE_LAG_DAYS = 7;

const isGap = (amount: RatioAmount): amount is RatioGap => typeof amount === "string";
const finite = (value: unknown): number | undefined => (
  typeof value === "number" && Number.isFinite(value) ? value : undefined
);
const reported = (value: number | undefined): RatioAmount => value ?? "not-reported";

/** A ratio over a positive denominator; anything else is not meaningful. */
const over = (numerator: number, denominator: number): RatioAmount => (
  denominator > 0 ? numerator / denominator : "not-meaningful"
);

type BalanceLine = (statement: FinancialStatement) => number | undefined;

const line = (...keys: (keyof FinancialStatement)[]): BalanceLine => (statement) => {
  for (const key of keys) {
    const value = finite(statement[key]);
    if (value !== undefined) return value;
  }
  return undefined;
};

/** The opening and closing balance. */
const balanceEnds = (...lines: BalanceLine[]) => ({ statement, opening }: RatioPeriod): [number, number] | undefined => {
  if (!opening) return undefined;
  for (const read of lines) {
    const close = read(statement);
    const open = read(opening);
    if (close !== undefined && open !== undefined) return [open, close];
  }
  return undefined;
};

/** The mean of the opening and closing balance; a period with no opening balance sheet on file says it needs it. */
const average = (...lines: BalanceLine[]) => {
  const ends = balanceEnds(...lines);
  return (period: RatioPeriod): RatioAmount => {
    if (!period.opening) return "no-opening";
    const pair = ends(period);
    return pair ? (pair[0] + pair[1]) / 2 : "not-reported";
  };
};

const closing = (read: BalanceLine) => ({ statement }: RatioPeriod): RatioAmount => reported(read(statement));

const equity = line("totalEquity", "commonStockEquity");
/**
 * Book value as P/B reads it: the common shareholders' equity, without the preferred stock (and a bank's
 * perpetual bonds) that total equity holds, where it is positive; else total equity, as P/B read it before.
 * Return on equity keeps total equity, as the net income it divides still includes what is due to those holders.
 */
const commonEquity: BalanceLine = (statement) => {
  const common = finite(statement.commonStockEquity);
  return common !== undefined && common > 0 ? common : line("totalEquity", "commonStockEquity")(statement);
};
/** Total equity at both ends, or common equity at both, never one of each. */
const equityLines = [line("totalEquity"), line("commonStockEquity")];
const equityEnds = balanceEnds(...equityLines);

/** Beyond ±500%, average equity is under a fifth of a year's net income. */
const MAX_MEANINGFUL_ROE = 5;

/**
 * Net income over average equity, or N/M when that average says nothing about the capital: equity zero
 * or negative at either end, where an average across a sign change can land anywhere near zero (AbbVie's FY2025 went from 3.33bn to -3.27bn and read 15,367%), or a return beyond ±500% (Colgate's FY2025, 1,603% on 0.13bn).
 */
function returnOnEquity(income: number, [opening, closing]: [number, number]): RatioAmount {
  if (opening <= 0 || closing <= 0) return "not-meaningful";
  const value = income / ((opening + closing) / 2);
  return Math.abs(value) > MAX_MEANINGFUL_ROE ? "not-meaningful" : value;
}

const receivables = line("accountsReceivable", "receivables");
/**
 * Cash and short-term investments as the runway reads them (utils/cash-runway): cash alone for a filer that
 * reports no total with short-term investments, never for one missing it in a period, which is not reported.
 */
const runwayCash = ({ statement, shortTermTotalOnFile }: RatioPeriod): RatioAmount => (
  cashAndShortTermInvestments(statement, shortTermTotalOnFile)?.amount ?? "not-reported"
);
/** Total debt plus equity, the definition of reported invested capital. */
const debtPlusEquity: BalanceLine = (statement) => {
  const debt = finite(statement.totalDebt);
  const common = equity(statement);
  return debt !== undefined && common !== undefined ? debt + common : undefined;
};
/** Invested capital as ROIC reads it: the data vendor's line, else total debt plus equity. */
const investedCapital = line("investedCapital");

/**
 * Invested capital less cash and short-term investments, averaged as ROIC averages it (both ends from the same
 * line): the capital the operations use, so a debt-free company holding cash is not read as using it.
 */
function averageOperatingCapital(period: RatioPeriod): RatioAmount {
  const { statement, opening, shortTermTotalOnFile } = period;
  if (!opening) return "no-opening";
  const cash = (at: FinancialStatement) => cashAndShortTermInvestments(at, shortTermTotalOnFile)?.amount;
  const [closeCash, openCash] = [cash(statement), cash(opening)];
  if (closeCash === undefined || openCash === undefined) return "not-reported";
  const ends = balanceEnds(investedCapital, debtPlusEquity)(period);
  return ends ? (ends[0] - openCash + ends[1] - closeCash) / 2 : "not-reported";
}

const freeCashFlow: BalanceLine = (statement) => {
  const reportedFlow = finite(statement.freeCashFlow);
  if (reportedFlow !== undefined) return reportedFlow;
  const operating = finite(statement.operatingCashFlow);
  const capex = finite(statement.capitalExpenditure);
  return operating !== undefined && capex !== undefined ? operating + capex : undefined;
};

const periodDays = (period: RatioPeriod) => (period.quarterly ? DAYS_PER_YEAR / QUARTERS_PER_YEAR : DAYS_PER_YEAR);

const flow = (label: string, read: BalanceLine, operator?: RatioInputDef["operator"]): RatioInputDef => ({
  label, operator, format: "money", annualized: true, value: ({ statement }) => reported(read(statement)),
});

/** A flow a ratio reads over a year: the trailing four quarters in a quarterly column. */
const trailingFlow = (
  label: string,
  read: BalanceLine,
  operator?: RatioInputDef["operator"],
  trailingLabel?: string,
): RatioInputDef => ({
  label, operator, format: "money", trailing: true, ...(trailingLabel ? { trailingLabel } : {}),
  value: ({ statement }) => reported(read(statement)),
});

const perDay = (label: string, read: BalanceLine): RatioInputDef => ({
  label,
  operator: "÷",
  format: "money",
  value: (period) => {
    const value = read(period.statement);
    return value === undefined ? "not-reported" : value / periodDays(period);
  },
});

const netIncome = flow("Net Income", line("netIncome"));
const revenue = line("totalRevenue");
const costOfRevenue = line("costOfRevenue");

/** Operating income after tax at the period's effective rate; a pretax loss pays no tax (statementNopat). */
function nopat({ statement }: RatioPeriod): RatioAmount {
  return reported(statementNopat(statement));
}

function dilutedEps({ statement }: RatioPeriod): RatioAmount {
  if (hasStatementGap(statement, "eps") || statement.epsBasis?.status === "unresolved") return "not-reported";
  return reported(finite(statement.eps));
}

const estimatedEps = ({ statement }: RatioPeriod) => isEstimatedPerShare(statement, "eps");

/** Period-end close times period-end shares outstanding, never weighted-average shares. */
function marketCap(period: RatioPeriod): RatioAmount {
  if (period.marketCap !== undefined) return period.marketCap;
  const shares = finite(period.statement.ordinarySharesNumber);
  if (shares === undefined) return "not-reported";
  if (isGap(period.price)) return period.price;
  return period.price * shares;
}

/**
 * Total debt less cash and short-term investments, with the balance sheet's lease liabilities where
 * the listing's are included (utils/lease-liabilities).
 */
function netDebt(period: RatioPeriod): RatioAmount {
  const { statement, leaseBasis: basis } = period;
  const cash = finite(runwayCash(period));
  if (basis === "included") {
    const lines = debtAndLeases(statement);
    return lines === undefined || cash === undefined ? "not-reported" : lines.totalDebt + lines.leases - cash;
  }
  const debt = finite(statement.totalDebt);
  return debt === undefined || cash === undefined ? "not-reported" : debt - cash;
}

function enterpriseValue(period: RatioPeriod): RatioAmount {
  if (period.enterpriseValue !== undefined) return period.enterpriseValue;
  const debt = netDebt(period);
  if (isGap(debt)) return debt;
  const cap = marketCap(period);
  return isGap(cap) ? cap : cap + debt;
}

/**
 * The lease liabilities net debt includes, or those a US GAAP filer's leaves out: its operating leases, the lease line
 * less the finance leases total debt holds already (leasesOutsideDebt), so none is counted twice.
 */
const LEASE_ROW_LABEL: Record<LeaseBasis, string> = { included: "of which leases", excluded: "leases not in debt" };

/** The ratio with a row naming the listing's lease liabilities under its net debt, when it reports any. */
function withLeaseRow(def: RatioDef, basis: LeaseBasis | undefined): RatioDef {
  const at = def.inputs.findIndex((input) => input.netDebt);
  if (!basis || at < 0) return def;
  const row: RatioInputDef = {
    label: LEASE_ROW_LABEL[basis],
    format: "money",
    memo: true,
    value: ({ statement }) => reported(basis === "included" ? finite(statement.capitalLeaseObligations) : leasesOutsideDebt(statement)),
  };
  return { ...def, inputs: [...def.inputs.slice(0, at + 1), row, ...def.inputs.slice(at + 1)] };
}

const DSO: RatioDef = {
  id: "dso",
  label: "DSO (days)",
  format: "days",
  inputs: [
    { label: "Avg Receivables", format: "money", value: average(line("accountsReceivable"), line("receivables")) },
    perDay("Revenue per Day", revenue),
  ],
  compute: ([balance, daily]) => over(balance!, daily!),
};
const DIO: RatioDef = {
  id: "dio",
  label: "DIO (days)",
  format: "days",
  inputs: [
    { label: "Avg Inventory", format: "money", value: average(line("inventory")) },
    perDay("COGS per Day", costOfRevenue),
  ],
  compute: ([balance, daily]) => over(balance!, daily!),
};
const DPO: RatioDef = {
  id: "dpo",
  label: "DPO (days)",
  format: "days",
  inputs: [
    { label: "Avg Payables", format: "money", value: average(line("accountsPayable"), line("payables")) },
    perDay("COGS per Day", costOfRevenue),
  ],
  compute: ([balance, daily]) => over(balance!, daily!),
};

/** Cash used by operations per month: a quarter's operating cash flow over 3 months, a year's over 12. */
const monthlyBurn = (months: number) => ({ statement }: RatioPeriod): RatioAmount => (
  monthlyOperatingBurn(cashFlowAfterCapex(statement), months) ?? "not-reported"
);


/** Months of cash and short-term investments at a monthly operating burn (utils/cash-runway, as `ticker` reads it). */
const runway = (id: string, label: string, burn: RatioInputDef, quarterlyOnly = false): RatioDef => ({
  id,
  label,
  format: "months",
  ...(quarterlyOnly ? { quarterlyOnly } : {}),
  inputs: [{ label: "Cash + ST Inv", format: "money", value: runwayCash }, burn],
  compute: ([cash, perMonth]) => runwayMonths(cash!, perMonth!),
});

const dayCount = (label: string, def: RatioDef, operator?: RatioInputDef["operator"]): RatioInputDef => ({
  label, operator, format: "days", value: (period) => evaluateRatio(def, period).value,
});

export const RATIO_TABS: RatioTabDef[] = [
  {
    name: "Profitability",
    key: "profitability",
    aliases: ["ratios", "returns", "profit"],
    ratios: [
      {
        id: "roe",
        label: "ROE",
        searchAliases: ["return on equity"],
        format: "percent",
        signed: true,
        inputs: [netIncome, { label: "Avg Equity", operator: "÷", format: "money", value: average(...equityLines) }],
        compute: ([income], period) => {
          const ends = equityEnds(period);
          return ends ? returnOnEquity(income!, ends) : period.opening ? "not-reported" : "no-opening";
        },
      },
      {
        id: "roa",
        label: "ROA",
        searchAliases: ["return on assets"],
        format: "percent",
        signed: true,
        inputs: [netIncome, { label: "Avg Total Assets", operator: "÷", format: "money", value: average(line("totalAssets")) }],
        compute: ([income, base]) => over(income!, base!),
      },
      {
        id: "roic",
        label: "ROIC",
        searchAliases: ["return on invested capital", "nopat"],
        format: "percent",
        signed: true,
        inputs: [
          { label: "NOPAT", format: "money", annualized: true, value: nopat },
          { label: "Avg Invested Capital", operator: "÷", format: "money", value: average(investedCapital, debtPlusEquity) },
        ],
        compute: ([income, base]) => over(income!, base!),
      },
      {
        // ROIC with cash and short-term investments taken out of invested capital: Copart, debt free with its
        // cash in its equity, reads its operations' return rather than one diluted by the cash.
        id: "roic-ex-cash",
        label: "ROIC ex Cash",
        format: "percent",
        signed: true,
        inputs: [
          { label: "NOPAT", format: "money", annualized: true, value: nopat },
          { label: "Avg IC less Cash", operator: "÷", format: "money", value: averageOperatingCapital },
        ],
        compute: ([income, base]) => over(income!, base!),
      },
      {
        id: "gross-margin",
        label: "Gross Margin",
        format: "percent",
        signed: true,
        inputs: [flow("Gross Profit", line("grossProfit")), flow("Revenue", revenue, "÷")],
        compute: ([profit, sales]) => over(profit!, sales!),
      },
      {
        id: "operating-margin",
        label: "Operating Margin",
        searchAliases: ["margins"],
        format: "percent",
        signed: true,
        inputs: [flow("Operating Income", line("operatingIncome")), flow("Revenue", revenue, "÷")],
        compute: ([profit, sales]) => over(profit!, sales!),
      },
      {
        id: "net-margin",
        label: "Net Margin",
        format: "percent",
        signed: true,
        inputs: [netIncome, flow("Revenue", revenue, "÷")],
        compute: ([profit, sales]) => over(profit!, sales!),
      },
    ],
  },
  {
    name: "Leverage",
    key: "leverage",
    aliases: ["coverage", "credit"],
    ratios: [
      {
        id: "net-debt-ebitda",
        label: "Net Debt / EBITDA",
        searchAliases: ["net debt to EBITDA"],
        format: "multiple",
        inputs: [
          { label: "Net Debt", format: "money", netDebt: true, value: netDebt },
          trailingFlow("EBITDA", line("ebitda"), "÷"),
        ],
        compute: ([debt, ebitda]) => over(debt!, ebitda!),
      },
      {
        id: "debt-equity",
        label: "Debt / Equity",
        format: "multiple",
        inputs: [
          { label: "Total Debt", format: "money", value: closing(line("totalDebt")) },
          { label: "Equity", operator: "÷", format: "money", value: closing(equity) },
        ],
        compute: ([debt, base]) => over(debt!, base!),
      },
      {
        id: "interest-coverage",
        label: "Interest Coverage",
        searchAliases: ["interest coverage ratio", "coverage ratio"],
        format: "multiple",
        // Both flows over the same trailing year, as a lender reads cover.
        inputs: [
          trailingFlow("EBIT", line("operatingIncome")),
          trailingFlow("Interest Expense", line("interestExpense"), "÷", "Interest Exp"),
        ],
        compute: ([ebit, interest]) => over(ebit!, interest!),
      },
      {
        id: "fcf-debt",
        label: "FCF / Debt",
        format: "percent",
        signed: true,
        inputs: [
          trailingFlow("Free Cash Flow", freeCashFlow),
          { label: "Total Debt", operator: "÷", format: "money", value: closing(line("totalDebt")) },
        ],
        compute: ([cash, debt]) => over(cash!, debt!),
      },
    ],
  },
  {
    name: "Liquidity",
    key: "liquidity",
    ratios: [
      {
        id: "current-ratio",
        label: "Current Ratio",
        format: "multiple",
        inputs: [
          { label: "Current Assets", format: "money", value: closing(line("currentAssets")) },
          { label: "Current Liab", operator: "÷", format: "money", value: closing(line("currentLiabilities")) },
        ],
        compute: ([assets, liabilities]) => over(assets!, liabilities!),
      },
      {
        id: "quick-ratio",
        label: "Quick Ratio",
        format: "multiple",
        inputs: [
          {
            label: "Cash + ST Inv + Rec",
            format: "money",
            // Cash and short-term investments as the runway reads them.
            value: (period) => {
              const cash = runwayCash(period);
              const owed = receivables(period.statement);
              if (isGap(cash)) return cash;
              if (owed === undefined) return period.receivablesOnFile ? "not-reported" : cash;
              return cash + owed;
            },
          },
          { label: "Receivables", format: "money", memo: true, value: ({ statement }) => reported(receivables(statement)) },
          { label: "Current Liab", operator: "÷", format: "money", value: closing(line("currentLiabilities")) },
        ],
        compute: ([assets, liabilities]) => over(assets!, liabilities!),
      },
      {
        id: "cash-ratio",
        label: "Cash Ratio",
        format: "multiple",
        inputs: [
          { label: "Cash + ST Inv", format: "money", value: runwayCash },
          { label: "Current Liab", operator: "÷", format: "money", value: closing(line("currentLiabilities")) },
        ],
        compute: ([cash, liabilities]) => over(cash!, liabilities!),
      },
      // Both burns, as a quarter swings for a company paid in lumps; the trailing one reads the year in annual columns.
      runway("runway-quarter", "Runway, Qtr Burn (mo)",
        { label: "Op Burn/Mo", operator: "÷", format: "money", value: monthlyBurn(QUARTER_MONTHS) }, true),
      runway("runway-ttm", "Runway, TTM Burn (mo)",
        { label: "Op Burn/Mo", operator: "÷", format: "money", trailing: true, value: monthlyBurn(YEAR_MONTHS) }),
    ],
  },
  {
    name: "Efficiency",
    key: "efficiency",
    aliases: ["working capital"],
    ratios: [
      DSO,
      DIO,
      DPO,
      {
        id: "cash-conversion",
        label: "Cash Conversion (days)",
        format: "days",
        inputs: [dayCount("DSO", DSO), dayCount("DIO", DIO, "+"), dayCount("DPO", DPO, "−")],
        compute: ([sales, inventory, payable]) => sales! + inventory! - payable!,
      },
      {
        id: "asset-turnover",
        label: "Asset Turnover",
        format: "multiple",
        inputs: [flow("Revenue", revenue), { label: "Avg Total Assets", operator: "÷", format: "money", value: average(line("totalAssets")) }],
        compute: ([sales, assets]) => over(sales!, assets!),
      },
    ],
  },
  {
    name: "Valuation",
    key: "valuation",
    aliases: ["multiples"],
    ratios: [
      {
        id: "pe",
        label: "P/E",
        searchAliases: ["P/E ratio", "price to earnings"],
        format: "multiple",
        inputs: [
          { label: "Price", format: "perShare", value: ({ price }) => price },
          // The summed quarters withhold EPS as a quarter does, when one has a gap or an unresolved basis.
          { label: "Diluted EPS", operator: "÷", format: "perShare", trailing: true, value: dilutedEps, estimated: estimatedEps },
        ],
        compute: ([price, eps]) => over(price!, eps!),
      },
      {
        id: "ev-ebitda",
        label: "EV / EBITDA",
        format: "multiple",
        inputs: [
          { label: "Enterprise Value", format: "money", netDebt: true, value: enterpriseValue },
          trailingFlow("EBITDA", line("ebitda"), "÷"),
        ],
        // A negative enterprise value makes the multiple meaningless too.
        compute: ([value, ebitda]) => (value! > 0 ? over(value!, ebitda!) : "not-meaningful"),
      },
      {
        id: "ps",
        label: "P/S",
        format: "multiple",
        inputs: [{ label: "Market Cap", format: "money", value: marketCap }, trailingFlow("Revenue", revenue, "÷")],
        compute: ([cap, sales]) => over(cap!, sales!),
      },
      {
        id: "pb",
        label: "P/B",
        format: "multiple",
        inputs: [
          { label: "Market Cap", format: "money", value: marketCap },
          { label: "Common Equity", operator: "÷", format: "money", value: closing(commonEquity) },
        ],
        compute: ([cap, book]) => over(cap!, book!),
      },
      {
        id: "fcf-yield",
        label: "FCF Yield",
        format: "percent",
        signed: true,
        inputs: [trailingFlow("Free Cash Flow", freeCashFlow), { label: "Market Cap", operator: "÷", format: "money", value: marketCap }],
        compute: ([cash, cap]) => over(cash!, cap!),
      },
    ],
  },
];

export const RATIO_TAB_KEYS = new Set(RATIO_TABS.map((tab) => tab.key));

/**
 * Which gap a ratio shows when inputs are missing: a line the filer did not report explains more than
 * a missing close, and a close still loading may yet arrive.
 */
const GAP_ORDER: RatioGap[] = ["not-reported", "no-opening", "short-history", "no-burn", "not-meaningful", "no-price", "loading"];

/** The period an input reads: a quarterly column's trailing four quarters for a flow over a year. */
function inputPeriod(input: RatioInputDef, period: RatioPeriod): RatioPeriod | null {
  if (!input.trailing || !period.quarterly) return period;
  return period.trailing ? { ...period, statement: period.trailing } : null;
}

function inputAmount(input: RatioInputDef, period: RatioPeriod): RatioAmount {
  const read = inputPeriod(input, period);
  return read ? input.value(read) : "short-history";
}

/** Which of a ratio's inputs read an estimated figure, and whether the ratio rests on one; null when none does. */
function estimatedInputs(def: RatioDef, period: RatioPeriod, inputs: readonly RatioAmount[]): RatioCell["estimated"] | null {
  const flags = def.inputs.map((input, index) => {
    const read = inputPeriod(input, period);
    return typeof inputs[index] === "number" && !!read && input.estimated?.(read) === true;
  });
  return flags.some(Boolean) ? { inputs: flags, value: flags.some((flag, index) => flag && !def.inputs[index]!.memo) } : null;
}

export function evaluateRatio(def: RatioDef, period: RatioPeriod): RatioCell {
  const inputs = def.inputs.map((input) => {
    const amount = inputAmount(input, period);
    return typeof amount === "number" && input.annualized && period.quarterly ? amount * QUARTERS_PER_YEAR : amount;
  });
  const estimated = estimatedInputs(def, period, inputs);
  const operands = inputs.filter((_, index) => !def.inputs[index]!.memo);
  const gap = GAP_ORDER.find((candidate) => operands.includes(candidate));
  if (gap) return { value: gap, inputs, ...(estimated ? { estimated: { ...estimated, value: false } } : {}) };
  const value = def.compute(operands as number[], period);
  const result = isGap(value) || Number.isFinite(value) ? value : "not-meaningful";
  return { value: result, inputs, ...(estimated ? { estimated: { ...estimated, value: estimated.value && typeof result === "number" } } : {}) };
}

/** Whether a ratio table cell shows an estimate: the ratio (`input` undefined) or one of its inputs. */
export function ratioCellEstimated(cell: RatioCell | undefined, input?: number): boolean {
  return input === undefined ? cell?.estimated?.value === true : cell?.estimated?.inputs[input] === true;
}

/** A ratio table cell's text, the ratio or one of its inputs, led by ≈ when it is an estimate: the pane, its report and its capture check read this. */
export function ratioCellText(row: RatioTableRow, cell: RatioCell, locale: string | null = "en"): string {
  return row.kind === "ratio"
    ? withEstimateMark(formatRatioValue(row.def.format, cell.value), ratioCellEstimated(cell))
    : withEstimateMark(formatRatioInput(row.def.inputs[row.index]!.format, cell.inputs[row.index]!, row.divisor, row.def.format, locale),
      ratioCellEstimated(cell, row.index));
}

/** The label an input row shows: the operator that joins it and a quarterly column's basis, ×4 or TTM. */
export function ratioInputLabel(input: RatioInputDef, quarterly: boolean, translate: (label: string) => string = (label) => label): string {
  const trailing = quarterly && input.trailing && !input.annualized;
  const name = translate(trailing ? input.trailingLabel ?? input.label : input.label);
  const label = quarterly && input.annualized ? `${name} × ${QUARTERS_PER_YEAR}` : trailing ? `${name} TTM` : name;
  return input.operator ? `${input.operator} ${label}` : label;
}

export function ratioGapText(gap: RatioGap, format?: RatioFormat): string {
  return gap === "short-history" && format === "months" ? SHORT_RUNWAY_HISTORY : RATIO_GAP_TEXT[gap];
}

export function formatRatioValue(format: RatioFormat, amount: RatioAmount): string {
  if (isGap(amount)) return ratioGapText(amount, format);
  if (format === "percent") return `${formatNumber(amount * 100, 1)}%`;
  if (format === "months") return formatRunwayMonths(amount, "");
  if (format === "days") return formatNumber(amount, 1);
  return `${formatNumber(amount, Math.abs(amount) < 10 ? 2 : 1)}x`;
}

export function formatRatioInput(
  format: RatioInputFormat,
  amount: RatioAmount,
  divisor: number,
  ratioFormat?: RatioFormat,
  locale: string | null = "en",
): string {
  if (isGap(amount)) return ratioGapText(amount, ratioFormat);
  if (format === "perShare") return formatPerShareNumber(amount);
  if (format === "days") return formatNumber(amount, 1);
  if (format === "money" && chineseFinancialLocale(locale)) return formatChineseFinancialNumber(amount, divisor);
  const scaled = amount / divisor;
  return scaled.toFixed(Math.abs(scaled) >= 100 ? 1 : 2);
}

const dayOf = (value: Date | string) => {
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null;
};

/** The last close on or within a week before the period end, or none. */
export function periodEndClose(history: readonly PricePoint[], periodEnd: string): number | undefined {
  const end = periodEnd.slice(0, 10);
  const earliest = new Date(Date.parse(`${end}T00:00:00Z`) - MAX_PRICE_LAG_DAYS * 86_400_000).toISOString().slice(0, 10);
  let best: { day: string; point: PricePoint } | null = null;
  for (const point of history) {
    const day = dayOf(point.date);
    if (!day || day > end || day < earliest || (best && day <= best.day)) continue;
    best = { day, point };
  }
  if (!best || pricePointIntegrity(best.point)) return undefined;
  return finite(best.point.close) !== undefined && best.point.close > 0 ? best.point.close : undefined;
}

/** A column's period end: the statement date, or the last quarter a TTM column runs to. */
export function ratioPeriodEnd(statement: FinancialTableStatement): string {
  return statement.date === "TTM" ? statement.aggregation?.periodEnd ?? statement.date : statement.date.slice(0, 10);
}

/**
 * Opening balance sheets: the prior year for a year, the prior quarter for a
 * quarter, and for TTM the quarter a year before the last one it sums, which
 * need not be the latest on file (a newest quarter with only its EPS is left
 * out of the sum).
 */
export function ratioOpenings(
  period: FinancialPeriod,
  annualStatements: FinancialStatement[],
  quarterlyStatements: FinancialStatement[],
  /** The TTM column the openings are for, if any. */
  ttm?: FinancialTableStatement,
): Map<string, FinancialStatement> {
  const openings = buildPreviousStatementMap(period, annualStatements, quarterlyStatements, null);
  const end = ttm?.aggregation?.periodEnd;
  const latest = (end && quarterlyStatements.find((row) => row.date === end)) || quarterlyStatements.at(-1);
  // By date, not four rows back: a half-yearly reporter's rows are halves.
  const yearBefore = latest && quarterlyStatements.find((row) => {
    const days = (Date.parse(latest.date) - Date.parse(row.date)) / 86_400_000;
    return days >= 350 && days <= 380;
  });
  if (period === "annual" && yearBefore) openings.set("TTM", yearBefore);
  return openings;
}

/** Statements and ratio tabs in the order the section strip shows them. */
export type FinancialSection =
  | { kind: "statement"; name: string; key: string; tab: FinancialSubTab }
  | { kind: "ratio"; name: string; key: string; tab: RatioTabDef };

export const FINANCIAL_SECTIONS: FinancialSection[] = [
  ...FINANCIAL_SUB_TABS.map((tab): FinancialSection => ({ kind: "statement", name: tab.name, key: tab.key, tab })),
  ...RATIO_TABS.map((tab): FinancialSection => ({ kind: "ratio", name: tab.name, key: tab.key, tab })),
];

/** A statement or ratio tab key from a stored value or a report option. */
export function resolveFinancialSectionKey(value: string | undefined): string {
  const normalized = normalizeLookupToken(value ?? "");
  const ratio = RATIO_TABS.find((tab) => tab.key === normalized
    || tab.aliases?.some((alias) => normalizeLookupToken(alias) === normalized))?.key;
  return ratio ?? resolveFinancialSubTabKey(value);
}

/** A fiscal year ending within this many days of a quarter is that quarter's trailing year. */
const SAME_PERIOD_END_DAYS = 7;

/**
 * A quarterly column's trailing year: the reported fiscal year when one ends
 * with the quarter, as the annual view shows that year rather than a TTM of
 * the same months; otherwise the four quarters to it, summed. Null when
 * neither is on file.
 */
function trailingYear(
  statement: FinancialStatement,
  annualStatements: readonly FinancialStatement[],
  quarterlyStatements: readonly FinancialStatement[],
): FinancialTableStatement | null {
  const end = Date.parse(statement.date);
  const year = annualStatements.find((candidate) => (
    Math.abs(Date.parse(candidate.date) - end) <= SAME_PERIOD_END_DAYS * 86_400_000
    && (!candidate.currency || !statement.currency || candidate.currency === statement.currency)
  ));
  return year ?? trailingFourQuarters(quarterlyStatements, statement.date, annualStatements);
}

export function ratioPeriods(
  statements: readonly FinancialTableStatement[],
  openings: ReadonlyMap<string, FinancialStatement>,
  period: FinancialPeriod,
  price: (statement: FinancialTableStatement) => RatioAmount,
  /** Every statement on file, not only the columns shown, for quarterly columns' trailing years. */
  onFile: { annual: readonly FinancialStatement[]; quarterly: readonly FinancialStatement[] } = { annual: [], quarterly: [] },
  /** The newest column's price and cap today (todaysRatioPricing); older columns keep their period-end prices. */
  todays?: (statement: FinancialTableStatement) => TodaysRatioPricing | undefined,
): RatioPeriod[] {
  const shortTermTotalOnFile = reportsShortTermTotal([...onFile.annual, ...onFile.quarterly, ...statements]);
  const receivablesOnFile = [...onFile.annual, ...onFile.quarterly, ...statements].some((row) => receivables(row) !== undefined);
  const leases = leaseBasis([...onFile.annual, ...onFile.quarterly, ...statements]);
  return statements.map((statement, index) => {
    const quarterly = period === "quarterly" && statement.date !== "TTM";
    return {
      statement,
      opening: openings.get(statement.date),
      quarterly,
      ...(quarterly ? { trailing: trailingYear(statement, onFile.annual, onFile.quarterly) } : {}),
      ...((index === 0 ? todayPricing(todays?.(statement)) : undefined) ?? { price: price(statement) }),
      shortTermTotalOnFile,
      receivablesOnFile,
      ...(leases ? { leaseBasis: leases } : {}),
    };
  });
}

export type RatioTableRow =
  | {
    kind: "ratio";
    id: string;
    def: RatioDef;
    label: string;
    expanded: boolean;
  }
  | {
    kind: "input";
    id: string;
    def: RatioDef;
    index: number;
    label: string;
    quarterly: boolean;
    unitLabel: string;
    divisor: number;
  };

export interface RatioTableModel {
  tab: RatioTabDef;
  /** The tab's ratios the period shows: a quarterly-only one is left out of years. */
  ratios: RatioDef[];
  periods: RatioPeriod[];
  /** Each ratio's cell per period, by ratio id. */
  cells: Map<string, RatioCell[]>;
  rows: RatioTableRow[];
  /** The newest of Income's periods the tab leaves out, having nothing for them (blankRatioPeriodsNote). */
  blank?: FinancialTableStatement[];
  /** The newest periods left out because they are not in yet (selectFinancialStatements), for notInYetNote. */
  notInYet?: FinancialTableStatement[];
  /** The newer quarters the TTM column passed over, not in yet, for trailingNotInYetNote. */
  trailingNotInYet?: FinancialStatement[];
}

export function latestRunwayPeriodEnd(table: RatioTableModel | null | undefined): string | null {
  const runway = table?.ratios.filter((def) => def.format === "months");
  if (!table || !runway?.length) return null;
  let newestColumn: string | null = null;
  let hasRunway = false;
  for (const [index, { statement }] of table.periods.entries()) {
    const date = ratioPeriodEnd(statement);
    if (date !== "TTM" && (!newestColumn || date > newestColumn)) newestColumn = date;
    if (runway.some((def) => typeof table.cells.get(def.id)?.[index]?.value === "number")) hasRunway = true;
  }
  return hasRunway ? newestColumn : null;
}

const UNIT_WORDS: Record<string, string> = { K: "k", M: "mn", B: "bn", T: "tn" };

/** The ratios a tab shows for quarterly or annual columns. */
export function visibleRatios(tab: RatioTabDef, quarterly: boolean): RatioDef[] {
  return quarterly ? tab.ratios : tab.ratios.filter((def) => !def.quarterlyOnly);
}

/**
 * Whether a ratio column shows anything: a figure in an input, or a ratio that is more than a line not
 * reported (a value, N/M, or a gap that says why, as "< 4 quarters" or "needs prior period" do).
 */
function showsAnything(cells: readonly RatioCell[]): boolean {
  return cells.some((cell) => cell.value !== "not-reported" || cell.inputs.some((amount) => typeof amount === "number"));
}

/**
 * A ratio tab's columns are Income's periods, left out where the tab has
 * nothing for one: every ratio's lines not reported and no input with a
 * figure, as a quarter's Liquidity before its balance sheet is filed, or the
 * oldest year's before the balance sheets on file begin. A tab with nothing
 * in any column keeps them all, each saying why.
 */
export function buildRatioTableModel(
  tab: RatioTabDef,
  allPeriods: RatioPeriod[],
  expandedRatioIds: ReadonlySet<string> | "all",
  profile?: CompanyProfile,
  proceeds?: { periodEnd: string; filings: readonly OfferingFiling[] },
  locale: string | null = getLanguage(),
  currency?: string,
): RatioTableModel {
  const quarterly = allPeriods.some((period) => period.quarterly);
  const totalOnFile = allPeriods.some((period) => period.shortTermTotalOnFile);
  const leases = allPeriods.find((period) => period.leaseBasis)?.leaseBasis;
  const ratios = visibleRatios(tab, quarterly)
    .filter((def) => def.format !== "months" || !excludesCashRunway(profile))
    .map((def) => def.format === "months"
      ? { ...def, inputs: def.inputs.map((input, index) => index === 0 ? { ...input, label: totalOnFile ? input.label : "Cash", value: (period: RatioPeriod) => {
        const cash = runwayCash(period);
        return proceeds && typeof cash === "number" && ratioPeriodEnd(period.statement) === proceeds.periodEnd
          ? cash + netProceedsAfter(proceeds.filings, proceeds.periodEnd, period.statement.currency) : cash;
      } } : input) }
      : withLeaseRow(def, leases));
  const evaluated = ratios.map((def) => allPeriods.map((period) => evaluateRatio(def, period)));
  const shown = allPeriods.map((_, index) => showsAnything(evaluated.map((row) => row[index]!)));
  const keep = (_: unknown, index: number) => shown[index] || !shown.some(Boolean);
  const periods = allPeriods.filter(keep);
  const cells = new Map(ratios.map((def, index) => [def.id, evaluated[index]!.filter(keep)]));
  // The newest periods left out, which the tab's notes name (blankRatioPeriodsNote).
  const firstShown = shown.indexOf(true);
  const blank = firstShown > 0 ? allPeriods.slice(0, firstShown).map(({ statement }) => statement) : [];
  const inputs = ratios.flatMap((def) => def.inputs.map((input, index) => {
    const values = cells.get(def.id)!.map((cell) => cell.inputs[index]).filter((value): value is number => (
      typeof value === "number" && Number.isFinite(value)
    ));
    const zhLocale = chineseFinancialLocale(locale);
    const { suffix, divisor } = input.format === "money"
      ? zhLocale ? chineseFinancialUnit(values, zhLocale) : pickUnit(values)
      : { suffix: "", divisor: 1 };
    const unit = UNIT_WORDS[suffix] ?? suffix;
    const label = ratioInputLabel(input, quarterly);
    const chineseUnit = input.format === "money" && zhLocale ? [currency, suffix].filter(Boolean).join(" ") : "";
    return {
      kind: "input" as const,
      id: `${def.id}:${index}`,
      def,
      index,
      label,
      quarterly,
      unitLabel: chineseUnit ? `${label} (${chineseUnit})` : unit ? `${label} (${unit})` : label,
      divisor,
    };
  }));
  // Each money input names its unit: a ratio tab has few of them, and a unit
  // stated once in the query bar is the first thing a narrow pane cuts.
  const rows: RatioTableRow[] = [];
  for (const def of ratios) {
    const expanded = expandedRatioIds === "all" || expandedRatioIds.has(def.id);
    rows.push({ kind: "ratio", id: def.id, def, label: def.label, expanded });
    if (expanded) rows.push(...inputs.filter((row) => row.def === def));
  }
  return { tab, ratios, periods, cells, rows, blank };
}

/**
 * "Q3 FY26 is not in Liquidity yet: none of the lines these ratios read are on file for it." for the newest
 * periods a ratio tab leaves out (buildRatioTableModel); null when it leaves none out.
 */
export function blankRatioPeriodsNote(
  table: Pick<RatioTableModel, "tab" | "blank">,
  kind: FinancialPeriod,
  yearEndMonth: number | null,
  format?: (periods: string[], tab: string) => string,
): string | null {
  if (!table.blank?.length) return null;
  const periods = table.blank.map((statement) => financialColumnLabel(statement, kind, yearEndMonth)).reverse();
  if (format) return format(periods, table.tab.name);
  const names = periods.length === 1 ? periods[0]! : `${periods.slice(0, -1).join(", ")} and ${periods.at(-1)}`;
  return `${names} ${periods.length === 1 ? "is" : "are"} not in ${table.tab.name} yet: none of the lines these ratios read are on file for ${periods.length === 1 ? "it" : "them"}.`;
}

export const findRatioTab = (key: string) => RATIO_TABS.find((tab) => tab.key === key);

const byDate = (statements: readonly FinancialStatement[]) => [...statements].sort((a, b) => a.date.localeCompare(b.date));

/** A ratio tab's columns: Income's periods, with TTM, newest first. */
export function ratioStatements(financials: TickerFinancials, period: FinancialPeriod): FinancialTableStatement[] {
  return selectFinancialStatements(
    period, "income", byDate(financials.annualStatements), byDate(financials.quarterlyStatements), undefined, financials.trailingStatement,
  ).statements;
}

/**
 * The period end of a ratio tab's oldest column: how far back Valuation needs
 * daily closes. The pane, reports and screenshots load the same span.
 */
export function oldestRatioPeriodEnd(statements: readonly FinancialTableStatement[]): string | undefined {
  const oldest = statements.at(-1);
  return oldest ? ratioPeriodEnd(oldest) : undefined;
}

export interface TodaysRatioPricing {
  /** Today's regular-session price in the statement's units. */
  price: number;
  /** Today's market cap in the statement's units. */
  marketCap: number;
  /** The listing's enterprise value today in the statement's units (listingEnterpriseValue), where it has one; N/M where it says so. */
  enterpriseValue?: number | "not-meaningful";
}

const todayPricing = (pricing: TodaysRatioPricing | undefined) => pricing && {
  price: pricing.price, marketCap: pricing.marketCap, ...pricing.enterpriseValue !== undefined ? { enterpriseValue: pricing.enterpriseValue } : {},
};

/**
 * The newest column's price and market cap (TTM, else the latest year or quarter with its trailing year): today's
 * quote and the cap RV and the screener's earnings and FCF yields divide by (viewMarketCapitalization), so its P/E,
 * EV/EBITDA, P/S, P/B and FCF yield read as theirs do: Dynatrace's TTM FCF yield is its 578.7M over today's cap, not
 * over its 30 Sep close times its 30 Sep shares. Older columns stay priced at their period ends.
 *
 * Both or neither: undefined, so the whole column keeps its period end's close, unless the price and the cap are each
 * usable in the statement's units. A receipt's cap served in its home currency is read in that currency; a quote in a
 * sub-unit (GBp, ZAc) is scaled to the statement's unit; a cap under a sub-unit's code (GBX, ILA) may be served in the
 * major unit, so it is not read. While the FX closes a cross-currency column needs are loading, the period-end price
 * reads loading for the column, as every other column does.
 */
export function todaysRatioPricing(
  financials: Pick<TickerFinancials, "quote" | "fundamentals"> & Partial<Pick<TickerFinancials, "profile" | "annualStatements" | "quarterlyStatements" | "balanceSheetRate">>,
  currencies: ValuationCurrencyContext,
  statement: FinancialTableStatement,
  today = new Date().toISOString().slice(0, 10),
): TodaysRatioPricing | undefined {
  // RV's price: the regular session's, never an after-hours print, and none from a stale quote.
  const quote = financials.quote?.stale === true ? undefined : financials.quote;
  const quoted = regularSessionValuationPrice(quote);
  if (!positive(quoted)) return undefined;
  const cap = viewMarketCapitalization(quote, financials.fundamentals, quoted);
  if (!cap || !positive(cap.value) || resolveCurrencyUnit(cap.currency).divisor !== 1) return undefined;
  const price = currencies.priceInStatementUnits(statement, quoted, today);
  const marketCap = currencies.amountInStatementUnits(statement, cap.value, cap.currency, today);
  if (!positive(price) || !positive(marketCap)) return undefined;
  // One EV for the listing today: the one DES, RV and the reverse DCF show, on the cap above (listingEnterpriseValue).
  const listing = listingEnterpriseValue({ profile: undefined, ...financials, quote });
  // N/M for the listing (a bank's, or one at or below zero on the cap shown) is N/M here too, never cap plus net debt.
  if (listing.kind === "not-meaningful") return { price, marketCap, enterpriseValue: "not-meaningful" };
  const enterpriseValue = listing.kind === "value" && resolveCurrencyUnit(listing.currency).divisor === 1
    ? currencies.amountInStatementUnits(statement, listing.value, listing.currency, today) : null;
  return { price, marketCap, ...positive(enterpriseValue) ? { enterpriseValue } : {} };
}

const positive = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * A ratio tab for reports: the pane's columns and math, every ratio expanded.
 * Without a price history, valuation ratios read "no price".
 */
export function ratioTableForFinancials(
  financials: TickerFinancials,
  tab: RatioTabDef,
  period: FinancialPeriod,
  history?: readonly PricePoint[] | null,
  proceeds?: { periodEnd: string; filings: readonly OfferingFiling[] },
  currencies: ValuationCurrencyContext = createValuationCurrencyContext(financials),
  locale: string | null = "en",
): RatioTableModel & { sourceStatements: FinancialTableStatement[] } {
  const annual = byDate(financials.annualStatements);
  const quarterly = byDate(financials.quarterlyStatements);
  const { statements, notInYet, trailingNotInYet } = selectFinancialStatements(period, "income", annual, quarterly, undefined, financials.trailingStatement);
  const price = (statement: FinancialTableStatement): RatioAmount => {
    const date = ratioPeriodEnd(statement);
    const close = history ? periodEndClose(history, date) : undefined;
    return (close === undefined ? null : currencies.priceInStatementUnits(statement, close, date)) ?? "no-price";
  };
  const openings = ratioOpenings(period, annual, quarterly, statements.find((statement) => statement.date === "TTM"));
  const currenciesSeen = [...new Set(statements.map((statement) => statement.currency ?? financials.financialCurrency).filter((code): code is string => !!code))];
  const currency = currenciesSeen.length === 1 ? currenciesSeen[0] : undefined;
  return {
    ...buildRatioTableModel(tab, ratioPeriods(statements, openings, period, price, { annual, quarterly },
      (statement) => todaysRatioPricing(financials, currencies, statement)), "all", financials.profile, proceeds, locale, currency),
    sourceStatements: statements,
    notInYet,
    trailingNotInYet,
  };
}
