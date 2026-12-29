/**
 * How Gloom reads a company's statements and enterprise value (`gloomberb/fundamentals`), for a plugin that
 * values a company and has to show the figures `FA`, `DES` and `gloom fundamentals` show.
 */

// Fundamentals, statements, the close a foreign balance sheet converts at, and HKEX results announcements, in one read.
export { loadValuationInputs } from "../plugins/builtin/shared/valuation-inputs";
export type { ValuationInputs } from "../plugins/builtin/shared/valuation-inputs";

// The regular session price a listing is valued at, and when that price was.
export { atRegularSessionPrice, regularSessionValuationTime } from "../market-data/quotes/regular-session-valuation";
export { getCompletedRegularSessionDisplay } from "../market-data/market/status";

// Enterprise value: the served one, or market cap + debt - cash where it was withdrawn, and the note that says which.
export { balanceSheetDay, enterpriseValueBridgeNote, listingEnterpriseValue } from "../market-data/quotes/listing-enterprise-value";
export {
  enterpriseValueComputed, enterpriseValueReconciliationNote, isFinancialEnterpriseValueReason, withFinancialEnterpriseValue,
} from "../utils/fundamentals";

// Fiscal periods as issuers name them, and free cash flow over the four filed quarters.
export { fiscalPeriodLabel, fiscalYearEndMonth, statementPeriodLabel, ttmPeriodLabel } from "../utils/fiscal-period";
export { reportsHalfYearly } from "../utils/financial-statements";
export { filedTrailingFreeCashFlow } from "../time-series/filed-trailing-free-cash-flow";

export { exchangeResultsSource } from "../utils/exchange-results";
export type { ExchangeResults } from "../utils/exchange-results";
