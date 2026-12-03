import { logFailure } from "../../utils/log-failure";
import { estimatedPerShareNote, isEstimatedPerShare, withEstimateMark } from "../../utils/estimated-per-share";
import { ebitdaLacksDepreciation } from "../../utils/ebitda";
import { formatShortDate, parseDisplayDate } from "../../utils/datetime-format";
import { formatReportedMoney, REPORTING_CURRENCY_NOT_SOURCED } from "../../utils/reported-money";
import {
  appTtmRate, computedEnterpriseValueNote, convertedPriceEarningsNote, enterpriseValueCheck, enterpriseValueLabel,
  enterpriseValueReconciliationNote,
  epsConversionNote, financialEnterpriseValue, fundamentalsCurrency, isFinancialEnterpriseValueReason, reportedEnterpriseValue, trailingEpsFiscalYear, trailingEpsSourceNote, trailingPeriodNote, ttmAtAppRate, ttmConversionNote,
  withFinancialEnterpriseValue,
} from "../../utils/fundamentals";
import { latestFinancialPeriod } from "../../utils/latest-financial-period";
import { financialStatementBasisNote, halfYearGrowthPeriod } from "../../utils/financial-statements";
import { servedRatesNotMeaningful, type ServedRate } from "../../utils/served-rates";
import { NOT_MEANINGFUL_TEXT } from "../../utils/growth";
import { burnsCash, cashRunway, formatRunwayMonths, offeringsAfter, runwayMethod, runwayOfferingNote, type CashRunway, type OfferingFiling, type RunwayEstimate } from "../../utils/cash-runway";
import { exportedFundamentals, formatPriceEarnings, forwardFiscalYear, NOT_MEANINGFUL, priceEarningsOnEarnings } from "../../utils/price-earnings";
import { describeFundamentalMarketCap, marketCapBasisNote, selectMarketCapitalization, viewMarketCapitalization, withheldMarketCap } from "../../utils/market-capitalization";
import {
  formatCompact,
  formatCurrency,
  formatCurrencyCode,
  formatNumber,
  formatPercent,
  formatPercentRaw,
  MISSING_VALUE,
} from "../../utils/format";
import { formatMarketCostWithCurrency, formatMarketPriceWithCurrency, formatMarketQuantity, nearParCoinPriceDigits, quoteFormatOptions, withCurrencyMinorDigits, withStablePriceDigits, type MarketFormatOptions } from "../../market-data/market/format";
import {
  cliStyles,
  cliTerminalWidth,
  colorBySign,
  renderSection,
  renderStats,
  wrapText,
  wrapToTerminal,
  type CliStatEntry,
} from "../../utils/cli-output";
import {
  EXTENDED_SESSION_LABELS,
  exchangeShortName,
  extendedPrintTime,
  getExtendedSessionDisplay,
  getQuoteSessionFields,
  getRegularSessionDisplay,
  headlineCloseDate,
  quoteHeadlineTime,
  quoteMarketStateLabel,
} from "../../market-data/market/status";
import { asOfClock, formatQuoteBookTime } from "../../market-data/quotes/time";
import type { FuturesContractTermsPayload } from "../../api-client/futures-curve";
import { changeBasisJson, closeDayLabel, futuresQuoteFromSettle, quoteChangeBasis, quotePreviousCloseDate, quoteSettleText } from "../../market-data/market/change-basis";
import {
  futuresContractLines, futuresPricePer, futuresTickOption, isFuturesInstrument, loadFuturesContractTerms, loadUsdPerMmbtu, usdPerMmbtuText, type UsdPerMmbtu,
} from "../../market-data/futures-contract";
import { currencyCodeLabel, heldCurrencyUnit } from "../../utils/currency-units";
import { currencyPairSpelling, quotedFxPair } from "../../utils/currency-pair";
import type { AppConfig } from "../../types/config";
import { cleanFloat32Price, decimalPlaces } from "../../utils/float32-price";
import type { CompanyProfile, DeclaredDividendAction, FinancialStatement, Quote, TickerFinancials } from "../../types/financials";
import { apiClient } from "../../api-client";
import { withBalanceSheetRate } from "../../market-data/quotes/balance-sheet-rate";
import { enterpriseValueBridgeNote, listingEnterpriseValue } from "../../market-data/quotes/listing-enterprise-value";
import { regularSessionValuationPrice } from "../../market-data/quotes/regular-session-valuation";
import { quoteStatsBasisText } from "../../market-data/quotes/export-identity";
import { computeTickerPriceReturns } from "../../market-data/ticker-price-returns";
import { instrumentTypeLabel, resolveTickerInstrumentKind } from "../../tickers/instrument-kind";
import { INDEX_POINTS_LABEL, isIndexLevel, quoteVolumeCurrency, reportedQuoteVolume } from "../../market-data/market/index-level";
import { isYieldIndexSymbol } from "../../tickers/index-roots";
import { toBasisPoints } from "../../utils/basis-points";
import type { SecFilingItem } from "../../types/data-provider";
import type { NewsArticle } from "../../news/types";
import { summaryRestatesHeadline } from "../../news/news-model";
import type { TickerRecord } from "../../types/ticker";
import type { CliCommandContext } from "../../types/plugin";
import { getPortfolioPositionMetrics, getPortfolioQuoteDisplay, lotCostFxRate, resolvePortfolioMarketValue, resolvePortfolioPositionPnl } from "../../portfolio/position-metrics";
import { resolvePortfolioTotalsCurrency } from "../../portfolio/totals-currency";
import { isFuturesTicker } from "../../portfolio/futures-positions";
import { createBaseConverter, type BaseConverter } from "../base-converter";
import { formatFxRate } from "../fx-pair";
import { initMarketData, withMarketData } from "../context";
import { fail } from "../errors";
import type { MarketContext } from "../types";
import {
  formatBidAsk,
  formatFractionPercentCell,
  formatPriceRange,
  formatPortfolioNames,
  formatSignedCurrency,
  formatTimestamp,
  formatWatchlistNames,
  quoteChangeText,
} from "../helpers";
import { NotesFiles } from "../../plugins/builtin/notes/files";
import { getFormDescription } from "../../plugins/builtin/sec/model";
import { ownerNames, rowSummary, rowSummaryTarget } from "../../plugins/builtin/sec/row-summaries";
import { fundFactsAbroadKey, hasFundFactsAbroad, isKnownNonUsListing, secFilingItemCodes, US_FUND_FACTS_ONLY } from "../../utils/sec";
import { currentReportItemsLabel, form4TradeText, hiddenFilingsNote, loadLatestFilings, type HiddenFilings } from "../../utils/sec-filings";
import { canonicalExchange, exchangeLabel, isKnownExchangeCode, isUsListingExchange } from "../../utils/exchanges";
import { exchangeResultsNotes } from "../../utils/exchange-results";
import {
  coinListingNotes, failIfNotTraded, failMovedSymbol, failUnchosenListing, ListingArgError, listingChoiceNotes, listingFateLoader, listingIdentity, loadBareVenues,
  resolveCliListing, type CliListing, type ListingDataRequest,
} from "../listing-arg";
import { isUsSymbolVenue, movedAwayChange } from "../../tickers/ticker-changes";
import { listingChangeLine, loadNoQuoteLastTraded, noQuoteLastTradeNote, otherListingProfile, otherListingProfileNote } from "../../tickers/listing-fate";
import { companyMemberships, loadCompanyMemberships, type CompanyMemberships, type ListMembership } from "../issuer-membership";
import { isNotATickerMessage } from "../not-a-ticker";
import { sharesOutstandingInReceipts } from "../../utils/depositary-receipt";
import { cedearRatioText, depositaryPairText, isReceiptSide, listingCedearRatio, listingDepositaryPair } from "../../market-data/depositary-pair";
import { cliFreshnessFooter } from "../result";
import { providerMissReason } from "../../sources/provider-errors";
import { exportEntriesTable, reportFooterLines, type CliReportTables } from "../report-tables";
import type { ReportFreshness } from "../pane-functions/freshness";
import { fundamentalsFreshness, quotesFreshness } from "../freshness";
import { distributionHistory, forwardDividendBasis, forwardDividendMayHaveLapsed, forwardDistributionStatus, isFutureExDate, lapsedDividend, noCurrentDividend, TRAILING_DIVIDEND_BASIS, UNEVEN_REGULAR_PAYMENTS, type DistributionHistory, type DividendLapse } from "../../utils/forward-dividend";
import { readDividendDeclarations } from "../../utils/declared-dividends";
import { atLivePriceEarnings, historyTrailingDividendYield, liveFiftyTwoWeekRange, measuresTrailingYield } from "../../market-data/quotes/live-valuation";
import { loadOfferingFilings, loadStatementFilings, resultsReleaseText, statementPeriodText, type StatementFilingsReport } from "../statement-filings";
import type { BankFiguresPayload } from "../../api-client/bank-figures";
import { bankSection } from "../bank-section";
import type { FundBondFacts, FundFactsPayload } from "../../api-client/fund-facts";
import { bondFigures, durationDv01PerShare, formatDv01PerShare, NOT_SEC_YIELD } from "../../market-data/bond-funds";
import { readFundFacts } from "../../market-data/fund-facts";
import { taxEquivalentLines, type TaxEquivalentAnalysis } from "../../market-data/tax-equivalent";
import { isRoundTheClockCoin } from "../../utils/crypto-pair";
import { ipoDetailNotes, ipoMetricRows, loadTickerIpo, type TickerIpo } from "../../plugins/builtin/ipo-calendar/listing-ipo";
import { newsFallbackNotice } from "../../sources/gloomberb-cloud/news";

const NEWS_ITEM_LIMIT = 5;

export function selectRecentTickerNews<Article extends Pick<NewsArticle, "title" | "publishedAt">>(articles: readonly Article[], fxSymbol?: string): Article[] {
  const base = fxSymbol?.slice(0, 3);
  const quote = fxSymbol?.slice(3, 6);
  const separator = "(?:\\s*[/_-]\\s*)?";
  const pair = base && quote ? new RegExp(`\\b(?:${base}${separator}${quote}|${quote}${separator}${base})\\b`, "i") : null;
  const time = (item: Article) => parseDisplayDate(item.publishedAt)?.getTime() ?? Number.NEGATIVE_INFINITY;
  return articles.filter((item) => !pair || pair.test(item.title))
    .sort((left, right) => time(right) - time(left)).slice(0, NEWS_ITEM_LIMIT);
}
const SEC_FILING_LIMIT = 5;

const NOTHING_HIDDEN: HiddenFilings = { pricingSupplements: 0, ownershipReportsAboutOthers: 0 };

/**
 * The company's latest filings, as the report lists them: without a bank's
 * pricing supplements or the 13D/13G it filed as a holder of other
 * companies, unless `all`.
 */
async function loadRecentSecFilings(
  load: (count: number) => Promise<SecFilingItem[]>,
  all: boolean,
): Promise<{ filings: SecFilingItem[]; hidden: HiddenFilings }> {
  return all ? { filings: (await load(SEC_FILING_LIMIT)).slice(0, SEC_FILING_LIMIT), hidden: NOTHING_HIDDEN }
    : loadLatestFilings(load, SEC_FILING_LIMIT, { schedulesAboutOthers: true });
}
// Prose such as a company description stays readable on wide terminals.
const MAX_PROSE_WIDTH = 100;
const METADATA_SEPARATOR = "  ·  ";

interface TickerCommandDependencies {
  /** `--exchange`: the listing, for a symbol that trades in several places. */
  exchange?: string;
  /** A stock's IPO of the last year with its lock-up news; a failure leaves the IPO section out. */
  listingIpo?: (listing: { symbol: string; exchange?: string | null }) => Promise<TickerIpo | null>;
  readFundFacts?: (symbol: string) => Promise<FundFactsPayload>;
  initMarketData?: () => Promise<MarketContext>;
  fail?: (message: string, details?: string) => never;
  printResult?: CliCommandContext["printResult"];
  /** `--all`: the recent SEC filings keep a bank's pricing supplements and its 13D/13G about other companies. */
  allFilings?: boolean;
  /** A futures symbol's contract terms and settlement; a failure leaves them out of the report. */
  futuresContract?: (symbol: string) => Promise<FuturesContractTermsPayload | null>;
}

/**
 * A futures symbol's contract terms and latest confirmed settlement. Any other
 * symbol is not looked up, and a failed request leaves both out of the report.
 */
export async function cliFuturesContract(
  symbol: string,
  instrumentType: string | undefined,
  load: (symbol: string) => Promise<FuturesContractTermsPayload | null> = loadFuturesContractTerms,
): Promise<FuturesContractTermsPayload | null> {
  return isFuturesInstrument(symbol, instrumentType) ? load(symbol).catch(logFailure("cli.commands-ticker", "Read futures contract details failed", null)) : null;
}

/** The Contract block as `ticker` and `quote` print it; a contract past first notice is in the warning colour. */
export function futuresContractMetrics(terms: FuturesContractTermsPayload, symbol: string): Array<[string, string]> {
  return futuresContractLines(terms, symbol).map((line) => [line.label, line.warning ? cliStyles.warning(line.value) : line.value]);
}

function appendMetricSection(lines: string[], title: string, metrics: Array<[string, string]>) {
  const populated = metrics.filter(([, value]) => value !== "—");
  if (populated.length === 0) return;
  if (lines.length > 0) lines.push("");
  lines.push(renderSection(title));
  lines.push(renderStats(populated));
}

/**
 * Out of the regular session the bid and ask say whose book they are: the pre-market or after-hours book beside
 * Last and the extended print, or a closed market's last quote with its day (ITA's $202.00 against $208.74
 * around a $206.65 close is no open book).
 */
/**
 * The decimals a 52-week range prints at: the ones its own prices need once
 * read as the float32 they come from (CL=F's 54.97999954 is 54.98), padded to
 * the currency's minor unit and never past the instrument's stable decimals.
 * A JSE line served in cents read 650.5600 at the four decimals cents allow;
 * it reads 650.56, as Last and the day's range do, and a pence line's
 * 25.5377 keeps its four.
 */
function yearRangeOptions(quote: Quote, options: MarketFormatOptions, range: { low: number; high: number }): MarketFormatOptions {
  if (options.fixedFractionDigits !== undefined) return options;
  const stable = withStablePriceDigits(options, quote.currency, quote);
  if (stable.fixedFractionDigits === undefined) return stable;
  const written = [range.low, range.high].map((price) => decimalPlaces(cleanFloat32Price(price)));
  const digits = Math.max(options.minimumFractionDigits ?? 0, ...written);
  return { ...stable, fixedFractionDigits: Math.min(stable.fixedFractionDigits, digits) };
}

/**
 * The 52-week range, "—" when the quote states none that is one (an index's
 * that repeats its day's range, a bound at 0), and "(daily bars)" after one
 * the service read from the stored daily bars in place of its source's.
 */
function yearRangeText(quote: Quote, options: MarketFormatOptions): string {
  const range = liveFiftyTwoWeekRange(quote);
  if (!range) return "—";
  const text = formatPriceRange(range.low, range.high, quote.currency, yearRangeOptions(quote, options, range));
  return quote.yearRangeBasis === "daily-bars" ? `${text} (daily bars)` : text;
}

/**
 * The book, whose it is out of the regular session, and when it was quoted or
 * that its source sent no time. Never the trade's day or time.
 */
function bidAskText(quote: Quote, options: MarketFormatOptions): string {
  const text = formatBidAsk(quote.bid, quote.ask, quote.bidSize, quote.askSize, quote.currency, options);
  if (text === "—") return text;
  const time = formatQuoteBookTime(quote);
  return time ? `${text}  ${cliStyles.muted(`(${time})`)}` : text;
}

function wrapProse(text: string): string {
  return wrapText(text, Math.min(cliTerminalWidth() ?? MAX_PROSE_WIDTH, MAX_PROSE_WIDTH)).join("\n");
}

/** The runway row: months at the latest quarter's burn and at the trailing year's, each with the period it is read over. */
function cashRunwayText(runway: CashRunway): string {
  const { quarter, trailing, periodEnd } = runway;
  const part = (estimate: RunwayEstimate | null, period: string) => estimate?.kind === "months"
    ? `${formatRunwayMonths(estimate.months)} (${period} to ${periodEnd})` : null;
  return [part(quarter, "quarter"), part(trailing, "TTM")].filter((text): text is string => !!text).join(" \u00b7 ");
}

/** The balance sheet lines of a statement: a quarter that ends on the year's closing day shares them with the year. */
const BALANCE_SHEET_FIELDS = [
  "cashAndCashEquivalents", "cashCashEquivalentsAndShortTermInvestments", "totalAssets", "totalLiabilities", "totalDebt", "totalEquity",
] as const satisfies ReadonlyArray<keyof FinancialStatement>;

/**
 * A statement's lines. Income incl. NCI and Income Common print only where they read differently from Net Income,
 * and `sameDay`, the year a quarter closes with, leaves out the balance sheet lines it already shows with the same
 * figure: the two statements' balance sheets are one, on one date.
 */
function buildStatementMetrics(
  statement: FinancialStatement,
  currency?: string,
  codes = false,
  runway?: CashRunway | null,
  sameDay?: FinancialStatement | null,
): Array<[string, string]> {
  const money = (value: number | undefined, perShare = false) => formatReportedMoney(value, currency, perShare, codes);
  const netIncome = money(statement.netIncome);
  const income = (value: number | undefined) => (value != null && money(value) === netIncome ? "—" : money(value));
  const balance = (field: (typeof BALANCE_SHEET_FIELDS)[number]) => {
    const text = money(statement[field]);
    return sameDay?.date === statement.date && statement[field] != null && money(sameDay[field]) === text ? "—" : text;
  };
  return [
    ["Revenue", money(statement.totalRevenue)],
    ["Gross Profit", money(statement.grossProfit)],
    ["Operating Income", money(statement.operatingIncome)],
    ["Net Income", netIncome],
    ["Income incl. NCI", income(statement.netIncomeIncludingNoncontrollingInterests)],
    ["Income Common", income(statement.netIncomeCommonStockholders)],
    // Operating income plus D&A; without D&A there is none, and the line says why.
    ["EBITDA", ebitdaLacksDepreciation(statement) ? "no D&A" : money(statement.ebitda)],
    ["Operating Cash Flow", money(statement.operatingCashFlow)],
    ["Free Cash Flow", money(statement.freeCashFlow)],
    ["Cash", balance("cashAndCashEquivalents")],
    ["Cash + ST Inv", balance("cashCashEquivalentsAndShortTermInvestments")],
    // The latest quarter's only: months of cash at its burn and the trailing year's.
    ...burnsCash(runway) ? [["Cash Runway", cashRunwayText(runway)] as [string, string]] : [],
    ["Total Assets", balance("totalAssets")],
    ["Total Liabilities", balance("totalLiabilities")],
    ["Total Debt", balance("totalDebt")],
    ["Equity", balance("totalEquity")],
    // An EPS estimated where none was reported leads with ≈, said under the section (utils/estimated-per-share).
    ["Diluted EPS", withEstimateMark(money(statement.eps, true), isEstimatedPerShare(statement, "eps"))],
    // Labelled only when the service says the row counts receipts.
    ["Diluted Shares", statement.dilutedShares != null && statement.shareBasis === "depositary_receipt"
      ? `${formatCompact(statement.dilutedShares)} (ADR equivalent)`
      : formatCompact(statement.dilutedShares)],
  ];
}

/**
 * A receipt's count is its ordinary shares expressed in receipts, as its
 * market cap is; the ordinary count follows when the service gives it.
 */
/** `504.5M (as of 2026-09-03)`: a share count with the day it was counted, when that is known (a 10-K or 10-Q cover count). */
function datedCount(count: number, asOf: string | undefined): string {
  return asOf ? `${formatCompact(count)} (as of ${asOf})` : formatCompact(count);
}

function sharesOutstandingText(fundamentals: TickerFinancials["fundamentals"], inReceipts: boolean): string {
  const shares = fundamentals?.sharesOutstanding;
  if (shares == null) return formatCompact(shares);
  if (!inReceipts) return datedCount(shares, fundamentals?.sharesOutstandingAsOf);
  const ordinary = fundamentals?.shareBasis === "depositary_receipt" ? fundamentals.underlyingOrdinaryShares : undefined;
  return ordinary != null && Number.isFinite(ordinary) && ordinary > 0
    ? `${formatCompact(shares)} (ADR equivalent = ${formatCompact(ordinary)} ordinary shares)`
    : `${formatCompact(shares)} (ADR equivalent)`;
}

/** Provider prose is wrapped; `verbatim` keeps the user's own spacing, such as a table in a note. */
function appendTextSection(lines: string[], title: string, content: string | undefined, verbatim = false) {
  const text = content?.trim();
  if (!text) return;
  lines.push("");
  lines.push(renderSection(title));
  lines.push(verbatim ? text : wrapProse(text));
}

/** "Description from ChinaAMC (Hong Kong), Product Key Facts on HKEXnews: https://...": where a quoted description is from. */
function descriptionSourceLine(profile: CompanyProfile | undefined): string | null {
  const source = profile?.description?.trim() ? profile.descriptionSource : undefined;
  return source?.publisher && source.url ? `Description from ${source.publisher}: ${source.url}` : null;
}

/** The description with where it is from under it, when it is quoted. */
function appendDescription(lines: string[], profile: CompanyProfile | undefined) {
  appendTextSection(lines, "Description", profile?.description);
  const source = descriptionSourceLine(profile);
  if (source) lines.push(cliStyles.muted(source));
}

function appendFeedSection(
  lines: string[],
  title: string,
  entries: Array<{
    title: string;
    meta?: string[];
    body?: string;
    link?: string;
  }>,
  /** What the list leaves out, after its entries. */
  note?: string | null,
) {
  const populated = entries.filter((entry) => entry.title.trim().length > 0);
  if (populated.length === 0) {
    if (note) lines.push("", renderSection(title), cliStyles.muted(note));
    return;
  }

  lines.push("");
  lines.push(renderSection(title));

  for (const [index, entry] of populated.entries()) {
    lines.push(cliStyles.bold(entry.title.trim()));
    const meta = (entry.meta ?? []).filter((value) => value.trim().length > 0);
    if (meta.length > 0) {
      lines.push(cliStyles.muted(meta.join(METADATA_SEPARATOR)));
    }
    if (entry.body?.trim()) {
      lines.push(wrapProse(entry.body.trim()));
    }
    if (entry.link?.trim()) {
      lines.push(cliStyles.muted(entry.link.trim()));
    }
    if (index < populated.length - 1) {
      lines.push("");
    }
  }
  if (note) lines.push("", cliStyles.muted(note));
}

function filingItemsMeta(filing: SecFilingItem): string {
  const items = currentReportItemsLabel(filing.items);
  return items ? `Items ${items}` : "";
}

function normalizeComparable(value: string): string {
  return value.toUpperCase().replace(/\bFORM\b/g, "").replace(/[^A-Z0-9]+/g, "");
}

/** A recent filing with what an insider form's own XML says: who filed it and what it reports (`rowSummary`). */
type RecentFiling = SecFilingItem & { summary?: string };

/**
 * The recent filings, each insider form (3, 4, 5, 144) with its filer and what it reports, read from the
 * filing as fn SEC's rows read it: "Fred Thiel: sale of 50K shares". When its document cannot be read,
 * use the trade summary attached to that filing, if any, as `filings` does.
 */
async function withFilingSummaries(
  filings: readonly SecFilingItem[],
  dataProvider: { getSecFilingContent?(filing: SecFilingItem): Promise<string | null> },
): Promise<RecentFiling[]> {
  const read = dataProvider.getSecFilingContent?.bind(dataProvider);
  const contents = await Promise.all(filings.map(async (filing) => {
    const target = rowSummaryTarget(filing);
    if (!target || !read) return null;
    return Promise.resolve().then(() => read(target))
      .catch(logFailure("cli.commands-ticker", "Read an insider filing failed", null));
  }));
  // A Form 144 names its seller freely; the insider forms read beside it say which way round.
  const knownOwners = filings.flatMap((filing, index) => ownerNames(filing.form, contents[index]));
  return filings.map((filing, index) => {
    const summary = rowSummary(filing.form, contents[index], knownOwners)?.title ?? form4TradeText(filing);
    return summary ? { ...filing, summary } : filing;
  });
}

/** What the form is: the filing's own description, else the form's meaning ("Insider Transaction"); none beside an 8-K's items. */
function filingMeaning(filing: SecFilingItem): string {
  return getFilingDescription(filing) ?? (currentReportItemsLabel(filing.items) ? "" : getFormDescription(filing.form));
}

function getFilingDescription(filing: SecFilingItem): string | undefined {
  const description = filing.primaryDocDescription?.trim();
  if (!description) return undefined;
  if (normalizeComparable(description) === normalizeComparable(filing.form)) {
    return undefined;
  }
  return description;
}

/**
 * SEC filings are asked for unless the listing is known to be outside the US:
 * by the saved ticker, the requested venue, the quote, or the listing the
 * source still describes when it has no current quote. A symbol nothing is
 * known about yet is looked up as a US ticker.
 */
function shouldFetchSecFilings(
  symbol: string,
  exchange: string,
  tickerFile: TickerRecord | null,
  financials: TickerFinancials,
): boolean {
  const saved = tickerFile?.metadata;
  const { quote, quoteMetadata } = financials;
  return !isKnownNonUsListing({
    metadata: {
      ticker: saved?.ticker ?? symbol,
      exchange: saved?.exchange || exchange || quote?.listingExchangeName || quote?.exchangeName
        || quoteMetadata?.listingExchangeName || "",
      currency: saved?.currency || quote?.currency || quoteMetadata?.currency || "",
      name: saved?.name ?? symbol,
      broker_contracts: saved?.broker_contracts,
      portfolios: [],
      watchlists: [],
      positions: [],
      custom: {},
      tags: [],
    },
  });
}

async function appendTickerPositions(lines: string[], tickerFile: TickerRecord | null, quote: TickerFinancials["quote"],
  config: AppConfig, toBase: ReportBaseConverter, rates: ReportRateNotes, converterFor: (currency: string) => ReportBaseConverter): Promise<void> {
  const quoteCurrency = quote?.currency?.trim() || tickerFile?.metadata.currency?.trim() || "";
  const codes = writesCurrencyCodes(config);
  const money = codes ? formatCurrencyCode : formatCurrency;
  const conversions = new Map<string, { convert: ReportBaseConverter; currencies: Set<string> }>();
  if (tickerFile && tickerFile.metadata.positions.length > 0) {
    lines.push("");
    lines.push(renderSection("Positions"));
    const positions = tickerFile.metadata.positions.filter((position) => position.shares !== 0);

    for (const [index, position] of positions.entries()) {
      const portfolio = config.portfolios.find((portfolio) => portfolio.id === position.portfolio);
      const portfolioName = portfolio?.name ?? position.portfolio;
      const currency = resolvePortfolioTotalsCurrency(portfolio, config.baseCurrency);
      const valuation = conversions.get(currency) ?? { convert: currency === config.baseCurrency ? toBase : converterFor(currency), currencies: new Set<string>() };
      conversions.set(currency, valuation);
      const { convert, currencies: converted } = valuation;
      // A future counts contracts whether or not its lot states their size.
      const contracts = isFuturesTicker(tickerFile) || (position.multiplier ?? 1) > 1;
      const metrics = getPortfolioPositionMetrics({ ...tickerFile, metadata: { ...tickerFile.metadata, positions: [position] } }, undefined, quoteCurrency, undefined, quote);
      const positionCurrency = metrics.positionCurrency;
      const currentPrice = getPortfolioQuoteDisplay(metrics, quote)?.price ?? null;
      const currentPriceBase = currentPrice != null && quoteCurrency ? await convert(currentPrice, quoteCurrency) : null;
      const positionRate = positionCurrency ? await convert(1, positionCurrency) : Number.NaN;
      // By the major currency the converter states its rate in: pence (GBp, GBX) at GBP's.
      if (positionCurrency) converted.add(heldCurrencyUnit(positionCurrency).currency);
      if (quoteCurrency && currentPrice != null) converted.add(heldCurrencyUnit(quoteCurrency).currency);
      const baseMetrics = getPortfolioPositionMetrics({ ...tickerFile, metadata: { ...tickerFile.metadata, positions: [position] } }, undefined, quoteCurrency,
        { currency, convert: value => value * positionRate }, quote);
      // A cost bought at an entered rate into the base currency converts at it, as its P&L does, and says so; any other at today's.
      const boughtRate = positionCurrency ? lotCostFxRate(position, positionCurrency, currency) : null;
      const costBasisBase = !positionCurrency ? Number.NaN
        : boughtRate !== null ? baseMetrics.signedCost
        : await convert(metrics.signedCost, positionCurrency);
      const marketValueBase = resolvePortfolioMarketValue(baseMetrics, currentPriceBase)?.net ?? Number.NaN;
      const selectedPnl = resolvePortfolioPositionPnl(baseMetrics, currentPriceBase);
      const pnl = selectedPnl.value;

      lines.push(cliStyles.bold(`${portfolioName} (${position.broker})`));
      if (!positionCurrency) lines.push(cliStyles.muted("Currency unavailable."));
      const stats: CliStatEntry[] = [
        [
          "Position",
          `${formatMarketQuantity(metrics.totalShares, { assetCategory: tickerFile.metadata.assetCategory, multiplier: position.multiplier, priceBasis: metrics.priceBasis, quantityCurrency: positionCurrency })} ${metrics.priceBasis === "percent-of-par" ? "@" : `${tickerFile.metadata.assetCategory === "BOND" ? "units" : contracts ? "contracts" : "shares"} @`} ${positionCurrency ? formatMarketCostWithCurrency(position.avgCost, positionCurrency, { assetCategory: tickerFile.metadata.assetCategory, multiplier: position.multiplier, priceBasis: metrics.priceBasis, currencyCode: codes }) : "—"}`,
        ],
        ["Cost Basis", `${money(costBasisBase, currency)}${boughtRate !== null
          ? ` (${formatFxRate(boughtRate)} ${currency} per ${positionCurrency} when bought)` : ""}`],
        ["Market Value", money(marketValueBase, currency)],
        [
          selectedPnl.basis === "broker-snapshot" ? "Broker P&L" : "P&L",
          pnl === null ? "—" : colorBySign(formatSignedCurrency(pnl, currency, codes), pnl),
        ],
      ];
      if (position.markPrice != null) {
        stats.push(["Broker Mark", positionCurrency ? formatMarketPriceWithCurrency(position.markPrice, positionCurrency, { assetCategory: tickerFile.metadata.assetCategory, multiplier: position.multiplier, priceBasis: metrics.priceBasis, currencyCode: codes }) : "—"]);
      }
      lines.push(renderStats(stats));
      if (index < positions.length - 1) {
        lines.push("");
      }
    }
    for (const { convert, currencies } of conversions.values()) {
      for (const note of conversionNotes(convert, currencies, rates)) lines.push(cliStyles.muted(note));
    }
  }
}

/** The ticker report's converter: what `createBaseConverter` makes, whose rates a report states; a plain function in tests. */
type ReportBaseConverter = ((value: number, fromCurrency: string) => Promise<number>) & Partial<Pick<BaseConverter, "conversions" | "usdRate">>;

/**
 * The financials with a converted TTM block at the rate the report converts everything else at, the one `fx`
 * reports (ttmAtAppRate), for the text and the JSON alike; as served when the converter has no rate for it.
 */
export async function atReportTtmRate(financials: TickerFinancials, toBase: Partial<Pick<BaseConverter, "usdRate">>): Promise<TickerFinancials> {
  const fundamentals = financials.fundamentals;
  const from = fundamentals?.ttmConversion?.from?.trim();
  const to = fundamentals?.financialCurrency?.trim();
  if (!fundamentals || !from || !to || from === to || !toBase.usdRate) return financials;
  const legs = new Map(await Promise.all([from, to].map(async (currency) =>
    [heldCurrencyUnit(currency).currency, await toBase.usdRate!(currency)] as const)));
  const shown = ttmAtAppRate(fundamentals, appTtmRate(fundamentals, (currency) => legs.get(currency)));
  return shown === fundamentals ? financials : { ...financials, fundamentals: shown };
}

/**
 * "TTM figures in ARS; the statements in USD.": a trailing block the source states in another currency than the
 * statements shown below it, which no conversion explains (YPFD on BYMA: ARS figures beside USD statements).
 */
function ttmCurrencySplitNote(fundamentals: TickerFinancials["fundamentals"], statementCurrencies: ReadonlyArray<string | undefined>): string | undefined {
  const ttm = fundamentals?.financialCurrency?.trim();
  const shown = new Set(statementCurrencies.map((currency) => currency?.trim()).filter((currency): currency is string => !!currency));
  if (!ttm || fundamentals?.ttmConversion || shown.size !== 1) return undefined;
  const [statements] = shown;
  return heldCurrencyUnit(statements).currency === heldCurrencyUnit(ttm).currency ? undefined : `TTM figures in ${ttm}; the statements in ${statements}.`;
}

/**
 * A base currency other than USD reads every amount with its code (259.36
 * USD, 878.15B CAD): $ alone is also the Canadian, Australian and other
 * dollars. A USD base keeps the signs it always had.
 */
export function writesCurrencyCodes(config: Pick<AppConfig, "baseCurrency"> | undefined): boolean {
  const base = config?.baseCurrency?.trim().toUpperCase();
  return !!base && base !== "USD";
}

/**
 * What the report's rate notes have said and must say: each currency's rate
 * is stated once, under the first section that converted it, and a lot whose
 * cost converts at the rate entered when it was bought is left out of it.
 */
interface ReportRateNotes {
  /** Currencies whose rate a note already gave. */
  noted: Set<string>;
  /** Currencies of lots whose Cost Basis is at their own entered rate. */
  boughtAt: ReadonlySet<string>;
}

/** The currencies of the shown lots whose cost converts into the base currency at the rate they were bought at, pence as GBP. */
function boughtRateCurrencies(tickerFile: TickerRecord | null, quoteCurrency: string, baseCurrency: string): Set<string> {
  return new Set((tickerFile?.metadata.positions ?? []).flatMap((position) => {
    const currency = (position.currency || quoteCurrency).trim();
    return position.shares !== 0 && currency && lotCostFxRate(position, currency, baseCurrency) !== null ? [heldCurrencyUnit(currency).currency] : [];
  }));
}

/**
 * "CAD figures at USD/CAD 1.40623, as of 2026-10-21 04:46 UTC.": the rate
 * and its date for each currency in `currencies` the report converted into
 * the base currency, as markets quote the pair (USD/JPY, not JPY/USD), so a
 * converted figure is never without what it was converted at. A rate already
 * stated is not repeated, and a cost basis at its own rate is excepted.
 */
function conversionNotes(toBase: ReportBaseConverter, currencies: ReadonlySet<string>, rates: ReportRateNotes): string[] {
  return (toBase.conversions?.() ?? [])
    .filter((conversion) => currencies.has(conversion.currency) && conversion.currency !== conversion.baseCurrency && !rates.noted.has(conversion.currency))
    .map(({ currency, baseCurrency, rate, asOf, stale }) => {
      rates.noted.add(currency);
      const quoted = quotedFxPair(currency, baseCurrency, rate);
      const except = rates.boughtAt.has(currency) ? ", except a cost basis at the rate it was bought at" : "";
      return `${baseCurrency} figures at ${quoted.pair} ${formatFxRate(quoted.rate)}${asOf != null ? `, as of ${formatTimestamp(asOf)}` : ", time unavailable"}${stale ? " (stale)" : ""}${except}.`;
    });
}

/** A source's enterprise value is in the units of the capitalization it reports beside it,
 * which without a declared unit is the listing's quote currency (as the overview labels it). */
function enterpriseValueCurrency(
  quote: TickerFinancials["quote"],
  fundamentals: TickerFinancials["fundamentals"],
): string | undefined {
  return fundamentals?.marketCapCurrency?.trim()
    || selectMarketCapitalization(quote, fundamentals)?.currency
    || quote?.currency?.trim()
    || undefined;
}

/** A fundamentals line: the text the report prints, and for CSV the figure behind it in `unit`. */
interface FundamentalsMetric {
  label: string;
  text: string;
  value?: number | string | null;
  unit?: string;
  /** A figure the text prints inside another line, which CSV gives a row of its own. */
  exportOnly?: boolean;
}

type MetricFigure = Omit<FundamentalsMetric, "label">;

/**
 * An amount in the currency the source reported it in. One it named none for
 * is bare, with no unit, and a note under the block says so
 * (unsourcedCurrencyNote). `codes`: per share too (6.54 USD).
 */
function reportedMoney(value: number | undefined, currency: string | undefined, perShare = false, codes = false): MetricFigure {
  const unit = currency?.trim();
  return { text: formatReportedMoney(value, currency, perShare, codes), value, ...(unit ? { unit } : {}) };
}

/**
 * What a US stock or fund line's day range from Gloom Cloud counts: its
 * regular session's prints on every US venue that set a price, odd lots
 * excluded, as GIP's bars and TAS's session range count them. Null for a
 * future, a coin, a listing abroad or another source's quote.
 */
function consolidatedRangeBasis(quote: Quote): string | null {
  const venue = quote.listingExchangeName || quote.exchangeName || "";
  if (quote.providerId !== "gloomberb-cloud" || !isUsListingExchange(venue) || quote.instrumentType === "FUTURE"
    || isRoundTheClockCoin(quote.symbol ?? "", venue)) return null;
  return "regular session, every US venue, odd lots excluded";
}

/** `Reporting currency not sourced for EPS (TTM) and Revenue (TTM).`: the trailing amounts shown bare. */
function unsourcedCurrencyNote(metrics: readonly FundamentalsMetric[]): string | undefined {
  const bare = metrics.filter((metric) => TRAILING_MONEY_METRICS.has(metricName(metric.label)) && metric.text !== "—" && !metric.unit)
    .map((metric) => metric.label);
  if (bare.length === 0) return undefined;
  const list = bare.length === 1 ? bare[0]! : `${bare.slice(0, -1).join(", ")} and ${bare.at(-1)}`;
  return `${REPORTING_CURRENCY_NOT_SOURCED[0]!.toUpperCase()}${REPORTING_CURRENCY_NOT_SOURCED.slice(1)} for ${list}.`;
}

/**
 * The EV line: the one every view shows (reportedEnterpriseValue, market cap + debt - cash where the provider's is
 * more than 5% from it, with its inputs in a note), "unavailable" when withdrawn, N/M at or below zero as a P/E over
 * a loss is.
 */
function enterpriseValueFigure(figure: MetricFigure, fundamentals: TickerFinancials["fundamentals"]): MetricFigure {
  // A bank's, an insurer's or a broker's: its deposits, float or repos are funding, not debt.
  const financial = financialEnterpriseValue(fundamentals);
  if (financial) return { text: financial, value: "N/M", unit: figure.unit };
  const label = enterpriseValueLabel(fundamentals);
  if (label === "not-meaningful") return { ...multipleFigure(NOT_MEANINGFUL), unit: figure.unit };
  // A withdrawn EV the bridge stands in for shows the bridge (listingEnterpriseView).
  if (label === "unavailable" && typeof figure.value !== "number") return { text: "unavailable", value: null, unit: figure.unit };
  return figure;
}

/**
 * The EV `fundamentals`, `valuation`, RV and the reverse DCF read (listingEnterpriseValue), where it is not the one
 * served: the bridge in place of a withdrawn figure, with the note that gives its inputs, or what a bridge lacks.
 */
function listingEnterpriseView(financials: Parameters<typeof listingEnterpriseValue>[0]): { figure?: MetricFigure; value?: number; currency?: string; note?: string } {
  const listing = listingEnterpriseValue(financials);
  if (listing.kind === "value" && listing.basis === "computed") {
    return { figure: { text: formatReportedMoney(listing.value, listing.currency), value: listing.value, unit: listing.currency },
      value: listing.value, currency: listing.currency, note: enterpriseValueBridgeNote(listing) ?? undefined };
  }
  return listing.kind === "unavailable" && listing.needs
    ? { note: `Market cap + total debt - cash in place of the withdrawn EV needs ${listing.needs}.` } : {};
}

function percentFigure(fraction: number | null | undefined, format: (value: number) => string): MetricFigure {
  return fraction != null ? { text: format(fraction), value: fraction * 100, unit: "%" } : { text: "—" };
}

/**
 * The listing's distributions a dividend yield is read with: the declared,
 * unpaid ones a forward yield dated ahead is named from, in their own
 * currency, the history that says whether the dividend is still paid, and the
 * trailing yield DVD reads from that history.
 */
export interface DividendDistributions {
  rows?: DeclaredDividendAction[];
  currency?: string;
  history: DistributionHistory | null;
  /**
   * A trailing yield as DVD measures it (historyTrailingDividendYield): the history's
   * trailing twelve-month cash over the quote's regular session price. Null
   * when the history is not whole or the price is in another currency, which
   * leaves the yield Gloom Cloud serves; absent for a forward yield.
   */
  trailingYield?: number | null;
}

/**
 * The listing's distributions, read for a trailing yield, which is measured
 * from them as DVD measures it, and for a forward yield whose ex-date is still
 * ahead or long enough past for its dividend
 * to have stopped; null otherwise, and when they cannot be read, which leaves
 * the trailing yield Gloom Cloud serves, the forward basis to its dates and
 * the lapse to Gloom Cloud's fifteen months.
 */
export async function loadDividendDistributions(
  dataProvider: Pick<MarketContext["dataProvider"], "getCorporateActions">,
  listing: { symbol: string; exchange: string },
  { quote, fundamentals }: Pick<TickerFinancials, "quote" | "fundamentals">,
  now = new Date(),
): Promise<DividendDistributions | null> {
  if (fundamentals?.dividendYield == null || !dataProvider.getCorporateActions) return null;
  const trailing = measuresTrailingYield(fundamentals);
  if (!trailing) {
    if (fundamentals.dividendYieldBasis !== "forward") return null;
    const exDate = fundamentals.exDividendDate;
    if (!isFutureExDate(exDate, now) && !forwardDividendMayHaveLapsed(exDate, now)) return null;
  }
  try {
    const actions = await dataProvider.getCorporateActions(listing.symbol, listing.exchange);
    return { rows: readDividendDeclarations(actions, now), ...(actions.currency ? { currency: actions.currency } : {}),
      history: distributionHistory(actions, now), ...(trailing ? { trailingYield: historyTrailingDividendYield(actions, quote, now) } : {}) };
  } catch (error) {
    logFailure("cli.commands-ticker", "Read dividend distributions failed")(error);
    return null;
  }
}

/** The stopped dividend behind a forward yield, if it has stopped (lapsedDividend); null for any other yield. */
function forwardYieldLapse(
  fundamentals: TickerFinancials["fundamentals"],
  distributions: DividendDistributions | null,
  now = new Date(),
): DividendLapse | null {
  return fundamentals?.dividendYieldBasis === "forward" && fundamentals.dividendYield != null
    ? lapsedDividend(fundamentals.exDividendDate, distributions?.history, now) : null;
}

/**
 * The dividend yield a report shows: a trailing one as DVD measures it from
 * the cash history (DividendDistributions.trailingYield), so `fundamentals`,
 * `ticker` and DVD print one figure; Gloom Cloud's when that cannot be read,
 * and a forward one as served.
 */
function reportedDividendYield(
  fundamentals: Pick<NonNullable<TickerFinancials["fundamentals"]>, "dividendYield" | "dividendYieldBasis"> | undefined,
  distributions: DividendDistributions | null,
): number | undefined {
  const measured = fundamentals?.dividendYieldBasis === "trailing" ? distributions?.trailingYield : null;
  return measured ?? fundamentals?.dividendYield;
}

/**
 * A dividend yield says its basis in the words DVD uses: a forward yield what
 * it annualizes and when (a declared distribution by its ex-date and stated
 * amount), and once its dividend has stopped, that there is none and when it
 * was last paid; a trailing one the twelve months it covers. A yield of no
 * stated basis is the figure alone.
 */
function forwardYieldFigure(
  fundamentals: TickerFinancials["fundamentals"],
  distributions: DividendDistributions | null,
  bond: FundBondFacts | null = null,
): MetricFigure {
  const lapse = forwardYieldLapse(fundamentals, distributions);
  if (lapse) return { text: noCurrentDividend(lapse), value: null };
  const figure = percentFigure(reportedDividendYield(fundamentals, distributions), formatFractionPercentCell);
  if (fundamentals?.dividendYield == null) return figure;
  const basis = fundamentals.dividendYieldBasis === "forward"
    ? fundamentals.dividendRateBasis === "uneven-regular-payments" ? UNEVEN_REGULAR_PAYMENTS
      : forwardDividendBasis(fundamentals.exDividendDate, { declared: distributions?.rows, currency: distributions?.currency })
    : fundamentals.dividendYieldBasis === "trailing" ? TRAILING_DIVIDEND_BASIS : null;
  // A bond fund's says first that it is not the SEC yield on the next line, which its label keeps short.
  const said = [bond ? NOT_SEC_YIELD : null, basis].filter(Boolean).join("; ");
  return said ? { ...figure, text: `${figure.text} (${said})` } : figure;
}

/**
 * Fundamentals as JSON exports them: a trailing yield as the text reads it
 * (reportedDividendYield), and a forward yield whose dividend has stopped
 * null, as is its rate, with the last ex-date under `dividendLapse`. An upcoming
 * ex-date carries `dividendDistributionStatus` separately from the yield basis.
 */
export function exportedDividendFundamentals<T extends object & Pick<NonNullable<TickerFinancials["fundamentals"]>, "dividendYield" | "dividendYieldBasis" | "dividendRateBasis" | "exDividendDate">>(
  fundamentals: T,
  distributions: DividendDistributions | null,
) {
  const lapse = forwardYieldLapse(fundamentals, distributions);
  if (lapse) return { ...fundamentals, dividendYield: null, dividendRate: null, dividendLapse: lapse };
  const dividendYield = reportedDividendYield(fundamentals, distributions);
  const dividendDistributionStatus = dividendYield != null && fundamentals.dividendYieldBasis === "forward"
    && fundamentals.dividendRateBasis !== "uneven-regular-payments"
    ? forwardDistributionStatus(fundamentals.exDividendDate, { declared: distributions?.rows }) : null;
  if (dividendDistributionStatus) return { ...fundamentals, dividendYield, dividendDistributionStatus };
  return dividendYield === fundamentals.dividendYield ? fundamentals : { ...fundamentals, dividendYield };
}

/**
 * `Dividend Yield (forward)`, or for a bond fund `Distribution Yield
 * (forward)`: the cash it paid, annualized, which its value says its SEC
 * yield (the line after it) is not.
 */
function dividendYieldLabel(basis: string | undefined, bond: FundBondFacts | null): string {
  return `${bond ? "Distribution" : "Dividend"} Yield${basis ? ` (${basis})` : ""}`;
}

/** The labels a bond fund's sponsor figures print under, after its distribution yield. */
const BOND_METRIC_LABELS = { secYield: "30-Day SEC Yield", yieldToWorst: "Yield to Worst" } as const;

/**
 * A bond fund's 30-day SEC yield, yield to worst and duration as its sponsor
 * publishes them, each dated: `4.04% (as of 2026-10-15)`, then the DV01 per
 * share its duration gives at the regular session price.
 */
function bondFundMetrics(bond: FundBondFacts | null, price: number | null): FundamentalsMetric[] {
  if (!bond) return [];
  const dv01 = durationDv01PerShare(price, bond);
  return [
    ...bondFigures(bond).map((figure) => ({
      label: figure.key === "duration" ? figure.label : BOND_METRIC_LABELS[figure.key],
      text: `${figure.text}${figure.date ? ` (as of ${figure.date})` : ""}`,
      value: figure.value,
      unit: figure.key === "duration" ? "years" : "%",
    })),
    ...dv01 == null ? [] : [{ label: "DV01", text: `${formatDv01PerShare(dv01)} (from duration)`, value: dv01, unit: "USD per bp" }],
  ];
}

/** Whether a metric is a yield line, which `valuation` keeps beside the multiples. */
function isYieldMetric(label: string): boolean {
  return label.startsWith("Dividend Yield") || label.startsWith("Distribution Yield") || label === BOND_METRIC_LABELS.secYield;
}

/**
 * A US-listed fund's facts for the report: the bond figures its yield lines
 * read, and whether `fn ETF` has figures to point to. Null for any other
 * listing, and when they cannot be read, which leaves the yield as it was
 * and points nowhere.
 */
export async function loadReportFundFacts(
  symbol: string,
  exchange: string | undefined,
  financials: Pick<TickerFinancials, "quote" | "quoteMetadata">,
  tickerFile: TickerRecord | null = null,
  load: (symbol: string) => Promise<FundFactsPayload> = (ticker) => readFundFacts(ticker),
): Promise<FundFactsPayload | null> {
  // A fund abroad has none, but for Hong Kong's spot coin funds, which the server answers for.
  if (resolveTickerInstrumentKind(tickerFile, financials) !== "fund"
    || (exchange && !isUsListingExchange(exchange) && !hasFundFactsAbroad(exchange))) return null;
  try {
    // Hong Kong's by its listing's key (3046:XHKG), so the server does not read a bare 3046 as a US ticker.
    return await load(exchange && hasFundFactsAbroad(exchange) ? fundFactsAbroadKey(symbol, exchange) : symbol);
  } catch (error) {
    logFailure("cli.commands-ticker", "Read fund facts failed")(error);
    return null;
  }
}

function multipleFigure(value: ReturnType<typeof priceEarningsOnEarnings> | number | undefined): MetricFigure {
  const text = formatPriceEarnings(value, 2);
  return { text, value: typeof value === "number" && Number.isFinite(value) && value > 0 ? value : text === "N/M" ? text : null };
}

function fundamentalsMetrics(
  quote: TickerFinancials["quote"],
  fundamentals: TickerFinancials["fundamentals"],
  profile: TickerFinancials["profile"],
  marketCap: MetricFigure,
  priceReturns: { return1Y?: number | null; return3Y?: number | null },
  reportingCurrency: string | undefined,
  enterpriseValue = reportedMoney(
    reportedEnterpriseValue(fundamentals, enterpriseValueCurrency(quote, fundamentals)),
    enterpriseValueCurrency(quote, fundamentals),
  ),
  distributions: DividendDistributions | null = null,
  bond: FundBondFacts | null = null,
  codes = false,
  /** The fiscal year the trailing EPS is (trailingEpsFiscalYear), named on the EPS and P/E lines in place of TTM. */
  epsYear?: string,
  /** A half-year reporter's latest period growth compares halves, not quarters: "H1 2026 vs H1 2025" (halfYearGrowthPeriod). */
  growthPeriod?: string | null,
  /** Why a served margin or revenue growth is N/M (servedRatesNotMeaningful), as DES and RV read it. */
  notMeaningful: Partial<Record<ServedRate, string>> = {},
): FundamentalsMetric[] {
  const signed = (value: number) => colorBySign(formatPercent(value), value);
  // N/M where the source's figure is a number that says nothing: a margin over revenue at or below zero, growth off it.
  // The value is null, as an export's column of figures holds only numbers; the text says N/M.
  const rate = (key: ServedRate, format: (value: number) => string): MetricFigure => notMeaningful[key] && fundamentals?.[key] != null
    ? { text: NOT_MEANINGFUL_TEXT, value: null, unit: "%" } : percentFigure(fundamentals?.[key], format);
  const receipt = fundamentals?.sharesOutstanding != null && sharesOutstandingInReceipts(quote, fundamentals, profile?.description);
  const withdrawn = fundamentals?.notMeaningful ?? {};
  return [
    { label: "Market Cap", ...marketCap },
    { label: "Enterprise Value", ...enterpriseValueFigure(enterpriseValue, withFinancialEnterpriseValue(fundamentals, profile)) },
    // A multiple over a loss is N/M, even beside a positive one the source served from an older period, and so is one
    // withdrawn as no multiple of the share (a warrant's, an EPS that is not net income over the shares; share-multiples).
    { label: epsYear ? `P/E ${epsYear}` : "P/E (TTM)", ...multipleFigure(withdrawn.trailingPE ? NOT_MEANINGFUL : priceEarningsOnEarnings(fundamentals?.trailingPE, fundamentals?.eps)) },
    // Next fiscal year's consensus, named by its year: `Forward P/E FY27`.
    {
      label: forwardLabel(fundamentals),
      ...multipleFigure(withdrawn.forwardPE ? NOT_MEANINGFUL : priceEarningsOnEarnings(fundamentals?.forwardPE, fundamentals?.forwardEps)),
    },
    { label: "PEG", ...multipleFigure(withdrawn.pegRatio ? NOT_MEANINGFUL : fundamentals?.pegRatio) },
    // EPS (TTM) is the last four filed quarters' (filed-trailing-eps), so its twelve months can end before those of
    // the flows below, Gloom Cloud's trailing block; Gloom Cloud's EPS standing in is noted (trailingEpsSourceNote).
    { label: epsYear ? `EPS ${epsYear}` : "EPS (TTM)", ...reportedMoney(fundamentals?.eps, fundamentals?.epsCurrency?.trim() || reportingCurrency, true, codes) },
    {
      label: dividendYieldLabel(fundamentals?.dividendYieldBasis, bond),
      ...forwardYieldFigure(fundamentals, distributions, bond),
    },
    ...bondFundMetrics(bond, regularSessionValuationPrice(quote)),
    { label: "Revenue (TTM)", ...reportedMoney(fundamentals?.revenue, reportingCurrency) },
    { label: "Net Income (TTM)", ...reportedMoney(fundamentals?.netIncome, reportingCurrency) },
    { label: "Operating Cash Flow (TTM)", ...reportedMoney(fundamentals?.operatingCashFlow, reportingCurrency) },
    { label: "Free Cash Flow (TTM)", ...reportedMoney(fundamentals?.freeCashFlow, reportingCurrency) },
    // Levels, not changes, so they carry no sign.
    { label: "Operating Margin", ...rate("operatingMargin", formatFractionPercentCell) },
    { label: "Profit Margin", ...rate("profitMargin", formatFractionPercentCell) },
    { label: "Revenue Growth", ...rate("revenueGrowth", signed) },
    { label: growthPeriod ? `Revenue ${growthPeriod}` : "Last Quarter Growth", ...rate("lastQuarterGrowth", signed) },
    { label: "1Y Return", ...percentFigure(priceReturns.return1Y, signed) },
    { label: "3Y Return", ...percentFigure(priceReturns.return3Y, signed) },
    {
      label: "Shares Outstanding",
      text: sharesOutstandingText(fundamentals, receipt),
      value: fundamentals?.sharesOutstanding,
      ...(receipt ? { unit: "ADR equivalent" } : {}),
    },
    ...(fundamentals?.sharesOutstanding != null && fundamentals.sharesOutstandingAsOf ? [{
      label: "Shares Outstanding As Of", text: fundamentals.sharesOutstandingAsOf, value: fundamentals.sharesOutstandingAsOf, exportOnly: true,
    }] : []),
  ];
}

/**
 * The float and the short interest `fundamentals` prints after the share count: the shares short, short % of float
 * and days to cover of one settlement, dated, as the JSON gives them and `SI` and `SIW` show them.
 */
function floatAndShortInterestMetrics(
  quote: TickerFinancials["quote"],
  fundamentals: TickerFinancials["fundamentals"],
  profile: TickerFinancials["profile"],
): FundamentalsMetric[] {
  const finite = (value: number | undefined): value is number => value != null && Number.isFinite(value);
  const float = fundamentals?.floatShares;
  const short = fundamentals?.sharesShort;
  const days = fundamentals?.shortRatio;
  const date = fundamentals?.shortInterestDate;
  const receipt = finite(float) && sharesOutstandingInReceipts(quote, fundamentals, profile?.description);
  const floatAsOf = finite(float) && float > 0 ? fundamentals?.floatSharesAsOf : undefined;
  return [
    finite(float) && float > 0
      ? { label: "Float", text: datedCount(float, floatAsOf), value: float, ...(receipt ? { unit: "ADR equivalent" } : {}) }
      : { label: "Float", text: "—" },
    ...floatAsOf ? [{ label: "Float As Of", text: floatAsOf, value: floatAsOf, exportOnly: true }] : [],
    finite(short)
      ? { label: "Short Interest", text: `${formatCompact(short)}${date ? ` (settled ${date})` : ""}`, value: short, unit: "shares" }
      : { label: "Short Interest", text: "—" },
    ...finite(short) && date ? [{ label: "Short Interest Settlement", text: date, value: date, exportOnly: true }] : [],
    { label: "Short % of Float", ...percentFigure(fundamentals?.shortPercentOfFloat, formatFractionPercentCell) },
    finite(days) ? { label: "Days to Cover", text: formatNumber(days, 2), value: days } : { label: "Days to Cover", text: "—" },
  ];
}

/** Rows a company's earnings and accounts fill: a fund's report never shows them, whatever a provider sends for it. */
const STOCK_ONLY_METRICS = new Set(["Enterprise Value", "P/E (TTM)", "Forward P/E", "PEG", "EPS (TTM)", "Revenue (TTM)", "Net Income (TTM)",
  "Operating Cash Flow (TTM)", "Free Cash Flow (TTM)", "Operating Margin", "Profit Margin", "Revenue Growth", "Last Quarter Growth"]);

function forwardLabel(fundamentals: TickerFinancials["fundamentals"]): string {
  const year = forwardFiscalYear(fundamentals?.forwardEpsPeriodEnd);
  return year ? `Forward P/E ${year}` : "Forward P/E";
}

/** A line's name without the fiscal year a forward figure names: `Forward P/E FY27` is Forward P/E. */
/** A metric's name whatever period its label names: `Forward P/E FY28` is Forward P/E, `EPS FY Mar-26` is EPS (TTM), `Revenue H1 2026 vs H1 2025` the latest period's growth. */
const metricName = (label: string) => label.replace(/ FY\d{2}$/, "").replace(/^(EPS|P\/E) FY [A-Z][a-z]{2}-\d{2}$/, "$1 (TTM)")
  .replace(/^Revenue H[12] .+ vs H[12] .+$/, "Last Quarter Growth");

function withoutStockRows<T extends { label: string }>(metrics: T[], fund: boolean): T[] {
  return fund ? metrics.filter((metric) => !STOCK_ONLY_METRICS.has(metricName(metric.label))) : metrics;
}

function metricLines(metrics: readonly FundamentalsMetric[]): Array<[string, string]> {
  return metrics.filter((metric) => !metric.exportOnly).map((metric) => [metric.label, metric.text]);
}

const TRAILING_MONEY_METRICS = new Set(["EPS (TTM)", "Revenue (TTM)", "Net Income (TTM)", "Operating Cash Flow (TTM)", "Free Cash Flow (TTM)"]);

/**
 * The notes under shown fundamentals: a market cap shown as the share count times the price and the provider's, how a labelled or
 * withdrawn EV compares with market cap + debt - cash, what a converted TTM block was converted from, an EPS in
 * another currency than the amounts beside it, and what a P/E on such an EPS divides. `priced` is the snapshot at
 * the regular session price with the P/E the Overview shows (atLivePriceEarnings), the figures the lines show, so
 * each note reads those.
 */
function fundamentalsNotes(
  /** With the statements where the report has them: the balance sheet says what a bridge's cash holds. */
  priced: Pick<TickerFinancials, "quote" | "fundamentals"> & Partial<Pick<TickerFinancials, "annualStatements" | "quarterlyStatements">>,
  metrics: readonly FundamentalsMetric[],
  quoteCurrency: string | undefined,
  /** The bridge's inputs, or what it lacks, where the EV is not the one served (listingEnterpriseView). */
  listingNote?: string,
): string[] {
  const fundamentals = priced.fundamentals;
  const shown = (label: string) => metrics.some((metric) => metric.label === label && metric.text !== "—");
  // The cap shown is the share count times the price where the provider's sits more than 2% from it; the note names the provider's.
  const capitalization = shown("Market Cap") ? viewMarketCapitalization(priced.quote, fundamentals, regularSessionValuationPrice(priced.quote)) : null;
  const shareBasis = capitalization ? marketCapBasisNote(capitalization) : undefined;
  const conversion = [...TRAILING_MONEY_METRICS].some(shown) ? ttmConversionNote(fundamentals) : undefined;
  // Which twelve months the revenue, net income and margin are, as Financials' TTM column names them.
  const period = shown("Revenue (TTM)") || shown("Net Income (TTM)") ? trailingPeriodNote(fundamentals) : undefined;
  const eps = metrics.some((metric) => metricName(metric.label) === "EPS (TTM)" && metric.text !== "—") ? epsConversionNote(fundamentals) : undefined;
  const epsSource = trailingEpsSourceNote(fundamentals, { eps: shown("EPS (TTM)"), pe: shown("P/E (TTM)") });
  const priceEarnings = metrics.some((metric) => metricName(metric.label) === "P/E (TTM)" && typeof metric.value === "number")
    ? convertedPriceEarningsNote(fundamentals, quoteCurrency)
    : undefined;
  // Why the EV is labelled, withdrawn or N/M; for an insurer's, what Gloom Cloud computed it from.
  // A bank's EV line says why it is n/m.
  const bridged = metrics.some((metric) => metric.label === "Enterprise Value" && typeof metric.value === "number")
    && enterpriseValueLabel(fundamentals) === "unavailable";
  const enterpriseValueNote = shown("Enterprise Value") && !metrics.some((metric) => isFinancialEnterpriseValueReason(metric.text))
    ? bridged ? listingNote : [enterpriseValueReconciliationNote(fundamentals, enterpriseValueCurrency(priced.quote, fundamentals), priced)
      ?? computedEnterpriseValueNote(fundamentals), listingNote].filter(Boolean).join(" ") || undefined
    : undefined;
  // A bridge in another currency than the Market Cap row adds its own cap: said, so the two are not read as one figure.
  const bridgeCurrency = enterpriseValueCheck(fundamentals)?.currency;
  const enterpriseValue = enterpriseValueNote && capitalization && bridgeCurrency && capitalization.currency !== bridgeCurrency
    && /\bis market cap \d/.test(enterpriseValueNote)
    ? `${enterpriseValueNote} That market cap is in ${bridgeCurrency}, not the ${formatCompact(capitalization.value)} ${capitalization.currency} the Market Cap row shows.`
    : enterpriseValueNote;
  // A cap Gloom Cloud withheld says why, as RV and EQS do.
  const withheld = withheldMarketCap(fundamentals)?.note;
  return [withheld, shareBasis, enterpriseValue, conversion, period, eps, epsSource, priceEarnings, withdrawnMultiplesNote(fundamentals, metrics),
    unsourcedCurrencyNote(metrics)]
    .filter((note): note is string => !!note);
}

/**
 * Why the P/E lines shown N/M are withdrawn (utils/share-multiples): "P/E (TTM) and Forward P/E are N/M: a warrant is
 * not the share the EPS is per." One reason for every line it withdraws; a loss's N/M needs none.
 */
function withdrawnMultiplesNote(fundamentals: TickerFinancials["fundamentals"], metrics: readonly FundamentalsMetric[]): string | undefined {
  const reasons = fundamentals?.notMeaningful;
  if (!reasons) return undefined;
  const lines = metrics.filter((metric) => metric.text === "N/M" && !metric.exportOnly).flatMap((metric) => {
    const name = metricName(metric.label);
    const field = name === "P/E (TTM)" ? "trailingPE" : name === "Forward P/E" ? "forwardPE" : name === "PEG" ? "pegRatio" : undefined;
    const reason = field && reasons[field];
    return reason ? [{ label: metric.label, reason }] : [];
  });
  const groups = new Map<string, string[]>();
  for (const { label, reason } of lines) groups.set(reason, [...groups.get(reason) ?? [], label]);
  return [...groups].map(([reason, labels]) => {
    const named = labels.length === 1 ? labels[0] : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
    return `${named} ${labels.length === 1 ? "is" : "are"} N/M: ${reason}.`;
  }).join(" ") || undefined;
}

// The share count is the market cap's basis: the cap is the count times the price, or a note says why not.
const VALUATION_METRICS = new Set(["Market Cap", "Shares Outstanding", "Shares Outstanding As Of", "Enterprise Value", "P/E (TTM)", "Forward P/E", "PEG", "EPS (TTM)"]);

type FundamentalsReportData = TickerFinancials & {
  symbol: string;
  exchange?: string;
  distributions?: DividendDistributions | null;
  /** A bond fund's SEC yield, yield to worst and duration (loadReportFundFacts). */
  bondFund?: FundBondFacts | null;
  /** A US-listed fund's facts (loadReportFundFacts): the note points to `fn ETF` only when they cover it. */
  fundFacts?: FundFactsPayload | null;
  /** `fundamentals --tax-rate`: the tax-equivalent yield and muni/Treasury ratio. */
  taxEquivalent?: TaxEquivalentAnalysis | null;
  /** The filings behind the latest statements, and a newer quarter's results release. */
  statementFilings?: StatementFilingsReport | null;
  /** A bank holding company's deposits, uninsured share and CRE (`fundamentals` only). */
  bank?: BankFiguresPayload | null;
  /** In place of `bank`, for a bank whose figures could not be read. */
  bankNote?: string | null;
  /** A base currency other than USD: every amount reads with its code (`writesCurrencyCodes`). */
  currencyCodes?: boolean;
};

/** "Latest quarter 2026-06-30, 10-Q filed 2026-08-06." and the newer quarter's results release, for the lines under a report's figures. */
function statementFilingsNotes(report: StatementFilingsReport | null | undefined): string[] {
  if (!report) return [];
  const latest = report.latestQuarter ?? report.latestAnnual;
  return [
    ...latest ? [`Latest ${report.latestQuarter ? "quarter" : "annual period"} ${statementPeriodText(latest.date, latest)}.`] : [],
    ...report.resultsRelease ? [resultsReleaseText(report.resultsRelease)] : [],
    ...report.exchangeResults ? exchangeResultsNotes(report.exchangeResults) : [],
  ];
}

/**
 * Where a fund's facts are: for a US listing, the ETF function, naming the
 * figures it has (fee, NAV, premium, net assets), and only when it has some:
 * a fund it has none for, or whose facts could not be read, gets no pointer
 * to a pane that would only say why. A fund listed elsewhere has none yet.
 * Only for a fund: a stock's report says nothing of it.
 */
function fundFactsNote(
  symbol: string,
  exchange: string | undefined,
  financials: Pick<TickerFinancials, "quote" | "quoteMetadata">,
  tickerFile: TickerRecord | null = null,
  facts: FundFactsPayload | null = null,
): string | null {
  if (resolveTickerInstrumentKind(tickerFile, financials) !== "fund") return null;
  if (exchange && !isUsListingExchange(exchange) && !facts?.covered) return US_FUND_FACTS_ONLY;
  if (!facts?.covered) return null;
  const figures = [facts.expenseRatio && "fee", facts.nav && "NAV", facts.premiumDiscount && "premium", facts.netAssets && "net assets"]
    .filter((figure): figure is string => !!figure);
  return `Fund facts${figures.length ? ` (${figures.join(", ")})` : ""}: fn ETF ${symbol}.`;
}

/**
 * The price a valuation is measured at, as `quote` and `ticker` read it: Last
 * and Change are the regular session (after the close, its close and that
 * close's move), and a pre-market, after-hours or overnight print is a line
 * of its own, measured from that close.
 */
/** A coin near a dollar prints to four decimals, as `quote`, `G` and CRYP print it: $0.9989, not $0.99886. */
function withNearParCoinDigits(options: MarketFormatOptions, quote: Quote | null | undefined): MarketFormatOptions {
  const digits = nearParCoinPriceDigits(quote);
  return digits == null ? options : { ...options, fixedFractionDigits: digits };
}

function valuationPriceMetrics(financials: FundamentalsReportData): FundamentalsMetric[] {
  const quote = financials.quote;
  const session = getRegularSessionDisplay(quote);
  if (!quote || !session) return [];
  const options = withNearParCoinDigits(withCurrencyMinorDigits({
    ...quoteFormatOptions(quote, undefined, financials.quoteMetadata?.instrumentType),
    ...financials.currencyCodes ? { currencyCode: true } : {},
  }, quote.currency), quote);
  const price = (value: number) => formatMarketPriceWithCurrency(value, quote.currency, options);
  const extended = getExtendedSessionDisplay(quote);
  const extendedLabel = extended ? EXTENDED_SESSION_LABELS[extended.session] : "";
  const closeDate = extended ? headlineCloseDate(quote) : null;
  const printedAt = extendedPrintTime(quote);
  return [
    { label: "Last", text: `${price(session.price)}${closeDate ? cliStyles.muted(` (${closeDayLabel(closeDate)})`) : ""}`, value: session.price, unit: quote.currency },
    session.changePercent != null && Number.isFinite(session.changePercent)
      ? {
        label: "Change",
        // With what the move is measured from, as `ticker` and `quote` say it: "vs Fri 16 Oct close".
        text: quoteChangeText(quote, session, options),
        value: session.changePercent,
        unit: "%",
      }
      : { label: "Change", text: "—" },
    ...extended ? [
      {
        label: extendedLabel,
        // "mid" when the overnight price is the session's bid and ask midpoint, as `quote` marks it.
        text: colorBySign(`${price(extended.price)}${extended.mark ? " mid" : ""}${extended.changePercent != null ? ` (${formatPercentRaw(extended.changePercent)})` : ""}`, extended.change)
          + (printedAt == null ? "" : cliStyles.muted(` (${asOfClock(Math.min(printedAt, Date.now()))})`)),
        value: extended.price,
        unit: quote.currency,
      },
      extended.changePercent != null
        ? { label: `${extendedLabel} Change`, text: formatPercentRaw(extended.changePercent), value: extended.changePercent, unit: "%", exportOnly: true }
        : { label: `${extendedLabel} Change`, text: "—" },
    ] : [],
  ];
}

/**
 * The lines `fundamentals` or `valuation` reports, the ones with a value.
 * Market cap, the P/E multiples and the dividend yield are measured at the
 * regular session price, which `valuation` names in its first lines, and a P/E
 * is the one the Overview and EQS show for it (atLivePriceEarnings).
 */
function fundamentalsReportMetrics(snapshot: FundamentalsReportData, view: "fundamentals" | "valuation"): FundamentalsMetric[] {
  const financials = atLivePriceEarnings(snapshot);
  const quote = financials.quote;
  const fundamentals = financials.fundamentals;
  const capitalization = viewMarketCapitalization(quote, fundamentals, regularSessionValuationPrice(quote));
  const marketCap: MetricFigure = capitalization
    ? { text: `${formatCompact(capitalization.value)} ${capitalization.currency}`, value: capitalization.value, unit: capitalization.currency }
    : { text: "—" };
  const metrics = withoutStockRows(fundamentalsMetrics(quote, fundamentals, financials.profile, marketCap, computeTickerPriceReturns(financials),
    fundamentalsCurrency(financials), listingEnterpriseView(snapshot).figure, snapshot.distributions ?? null, snapshot.bondFund ?? null, snapshot.currencyCodes === true,
    trailingEpsFiscalYear(financials), halfYearGrowthPeriod(financials), servedRatesNotMeaningful(fundamentals, financials)),
  resolveTickerInstrumentKind(null, financials) === "fund");
  if (view === "fundamentals") {
    return [...metrics, ...floatAndShortInterestMetrics(quote, fundamentals, financials.profile)]
      .filter((metric) => metric.text !== "—");
  }
  const valued = metrics.filter(({ label, text }) => (VALUATION_METRICS.has(metricName(label)) || isYieldMetric(label)) && text !== MISSING_VALUE);
  // The share count follows the market cap it is the basis of.
  const isShares = (label: string) => label === "Shares Outstanding" || label === "Shares Outstanding As Of";
  const shares = valued.filter((metric) => isShares(metric.label));
  const valuation = valued.flatMap((metric) => isShares(metric.label) ? [] : metric.label === "Market Cap" ? [metric, ...shares] : [metric]);
  // A listing with no valuation (a fund) says so rather than printing its price alone.
  return valuation.length === 0 ? [] : [...valuationPriceMetrics(financials).filter((metric) => metric.text !== "—"), ...valuation];
}

/** Shared prepared figures and sections for `fundamentals` / `valuation` text and tabular exports. */
function prepareFundamentalsView(financials: FundamentalsReportData, view: "fundamentals" | "valuation") {
  const quote = financials.quote;
  const profile = financials.profile;
  const symbol = quote?.symbol ?? financials.symbol;
  const sectionTitle = view === "valuation" ? "Valuation" : "Fundamentals";
  const metrics = fundamentalsReportMetrics(financials, view);
  const fund = fundFactsNote(symbol, financials.exchange || quote?.exchangeName, financials, null, financials.fundFacts);
  const bank = view === "fundamentals" && financials.bank ? bankSection(financials.bank, symbol, bankSectionContext(financials)) : null;
  const notes = fundamentalsNotes(atLivePriceEarnings(financials), metrics, quote?.currency, listingEnterpriseView(financials).note);
  return { quote, profile, symbol, sectionTitle, metrics, fund, bank, notes };
}

/** Text for `gloom fundamentals` and `gloom valuation`: the ticker report's fundamentals without the rest. */
export function renderFundamentalsReport(
  financials: FundamentalsReportData,
  view: "fundamentals" | "valuation",
): string {
  const { quote, profile, symbol, sectionTitle, metrics, fund, bank, notes } = prepareFundamentalsView(financials, view);
  const name = quote?.name && quote.name !== symbol ? ` ${cliStyles.bold(quote.name)}` : "";
  const lines = [`${cliStyles.accent(symbol)}${name}`];
  const isFund = resolveTickerInstrumentKind(null, financials) === "fund";
  const profileParts = [
    financials.exchange ? exchangeLabel(financials.exchange) : undefined,
    !isFund && profile?.sector ? `Sector ${profile.sector}` : undefined,
    !isFund && profile?.industry ? `Industry ${profile.industry}` : undefined,
  ].filter((part): part is string => !!part);
  if (profileParts.length > 0) lines.push(cliStyles.muted(profileParts.join(METADATA_SEPARATOR)));

  const before = lines.length;
  appendMetricSection(lines, sectionTitle, metricLines(metrics));
  if (lines.length === before) lines.push("", cliStyles.muted([`No ${view} reported for ${financials.symbol}.`, fund].filter(Boolean).join(" ")));
  else if (fund) lines.push(cliStyles.muted(fund));
  for (const note of notes) lines.push(cliStyles.muted(note));
  if (view === "fundamentals") {
    if (financials.taxEquivalent) {
      appendMetricSection(lines, "Tax-Equivalent Yield", taxEquivalentLines(financials.taxEquivalent).map((line) => [line.label, line.text]));
    }
    for (const note of statementFilingsNotes(financials.statementFilings)) lines.push(cliStyles.muted(note));
    if (bank) {
      appendMetricSection(lines, "Bank", bank.lines);
      for (const note of bank.notes) lines.push(cliStyles.muted(note));
    } else if (financials.bankNote) {
      lines.push("", renderSection("Bank"), cliStyles.muted(financials.bankNote));
    }
    appendDescription(lines, profile);
  }
  // A line wider than the terminal (a heading's venue and state, a note) wraps at it, as the stat blocks do.
  return lines.map(wrapToTerminal).join("\n");
}

/** What the Bank section reads from the rest of the report: the newest statement period, and the annual report form. */
function bankSectionContext(financials: FundamentalsReportData) {
  return {
    latestStatementDate: [...financials.quarterlyStatements, ...financials.annualStatements].map((row) => row.date).sort().at(-1) ?? null,
    annualReportForm: financials.statementFilings?.annualReportForm ?? null,
  };
}

/**
 * `fundamentals` and `valuation` for `--csv` and `--ndjson`: the metrics as
 * `Metric,Value` with each unit in its label, and for `fundamentals` the
 * company profile the text prints around them.
 */
export function fundamentalsReportTables(
  financials: FundamentalsReportData,
  view: "fundamentals" | "valuation",
  freshness: ReportFreshness,
): CliReportTables {
  const { quote, profile, symbol, sectionTitle, metrics, fund, bank, notes } = prepareFundamentalsView(financials, view);
  const tables = [exportEntriesTable(
    sectionTitle,
    metrics.map((metric) => ({ label: metric.label, value: metric.value, formatted: metric.text, unit: metric.unit })),
  )];
  if (view === "fundamentals" && financials.taxEquivalent) {
    tables.push(exportEntriesTable("Tax-Equivalent Yield", taxEquivalentLines(financials.taxEquivalent)
      .map((line) => ({ label: line.label, value: line.value, formatted: line.text, unit: line.unit }))));
  }
  if (bank) tables.push(exportEntriesTable("Bank", bank.entries));
  if (view === "fundamentals") {
    tables.push(exportEntriesTable("Profile", [
      { label: "Symbol", value: symbol },
      { label: "Name", value: quote?.name },
      { label: "Exchange", value: financials.exchange ? exchangeLabel(financials.exchange) : undefined },
      { label: "Sector", value: profile?.sector },
      { label: "Industry", value: profile?.industry },
      { label: "Description", value: profile?.description?.trim() },
      ...profile?.description?.trim() && profile.descriptionSource ? [
        { label: "Description Source", value: profile.descriptionSource.publisher },
        { label: "Description URL", value: profile.descriptionSource.url },
      ] : [],
    ].filter((entry) => typeof entry.value === "string" && entry.value.trim().length > 0)));
  }
  return {
    tables,
    footer: reportFooterLines({
      freshness,
      notes: [
        ...metrics.length === 0 ? [`No ${view} reported for ${financials.symbol}.`] : notes,
        ...fund ? [fund] : [],
        ...view === "fundamentals" ? statementFilingsNotes(financials.statementFilings) : [],
        ...bank?.notes ?? [],
        ...!bank && view === "fundamentals" && financials.bankNote ? [financials.bankNote] : [],
      ],
    }),
  };
}

/** "Euronext Paris (EPA)": the venue the report is for, named in full when the app knows it. */
function listingVenueLabel(
  listingExchange: string | undefined,
  quote: TickerFinancials["quote"],
  financials: TickerFinancials,
  tickerFile: TickerRecord | null,
): string {
  const exchangeName = quote?.exchangeName ?? financials.quoteMetadata?.listingExchangeName ?? tickerFile?.metadata.exchange;
  // A KOSDAQ code saved on KRX is reported from KOSDAQ, where its quote is read.
  const venue = canonicalExchange(quote?.tradingExchangeName || listingExchange || quote?.listingExchangeName || exchangeName);
  return isKnownExchangeCode(venue) ? exchangeLabel(venue) : exchangeShortName(exchangeName, quote?.fullExchangeName);
}

interface TickerReportCommonInput {
  symbol: string;
  /** A stock's IPO of the last year, with its lock-up estimate and news (loadTickerIpo). */
  ipo?: TickerIpo | null;
  /** The lists holding the company, by any of its listings (loadCompanyMemberships); the saved listing's own lists when absent. */
  memberships?: CompanyMemberships;
  /** The filings behind the latest statements, and a newer quarter's results release. */
  statementFilings?: StatementFilingsReport | null;
  /** The company's latest offering prospectuses (424B5, 424B4); those after the latest balance sheet get a note. */
  offerings?: readonly OfferingFiling[];
  /** A bond fund's SEC yield, yield to worst and duration (loadReportFundFacts). */
  bondFund?: FundBondFacts | null;
  /** The distributions a dividend yield is read with (loadDividendDistributions). */
  distributions?: DividendDistributions | null;
  /** A futures symbol's contract terms and latest confirmed settlement. */
  futuresContract?: FuturesContractTermsPayload | null;
  /** A per-MWh gas price (Dutch TTF) in dollars per MMBtu, at the day's rate. */
  usdPerMmbtu?: UsdPerMmbtu | null;
  tickerFile: TickerRecord | null;
  financials: TickerFinancials;
  config: AppConfig;
  notes?: string;
  recentNews?: NewsArticle[];
  recentSecFilings?: RecentFiling[];
  /** What `recentSecFilings` left out. */
  hiddenSecFilings?: HiddenFilings;
}

async function buildTickerReport({
  symbol,
  listingExchange,
  tickerFile,
  financials,
  config,
  toBase,
  converterFor,
  notes,
  quoteNote,
  listingNote,
  recentNews = [],
  recentSecFilings = [],
  hiddenSecFilings = NOTHING_HIDDEN,
  futuresContract = null,
  usdPerMmbtu = null,
  distributions = null,
  statementFilings = null,
  bondFund = null,
  fundFacts = null,
  memberships,
  offerings = [],
  ipo = null,
}: TickerReportCommonInput & {
  /** A US-listed fund's facts (loadReportFundFacts): the report points to `fn ETF` only when they cover it. */
  fundFacts?: FundFactsPayload | null;
  /** The exchange the command named, as a canonical code. */
  listingExchange?: string;
  toBase: ReportBaseConverter;
  converterFor: (currency: string) => ReportBaseConverter;
  /** Why there is no quote, when a source said; "Quote unavailable." otherwise. */
  quoteNote?: string;
  /** "CAR = Avis Budget Group, NASDAQ (different companies on XETRA, ASX)", for a bare symbol several companies list. */
  listingNote?: string;
}): Promise<string> {
  // A future's move that nothing confirms is measured from its last confirmed settlement, as `quote` reads it.
  const quote = futuresQuoteFromSettle(financials.quote, futuresContract);
  const yieldIndex = isYieldIndexSymbol(quote?.symbol ?? symbol);
  const fundamentals = financials.fundamentals;
  const priceReturns = computeTickerPriceReturns(financials, tickerFile?.metadata.assetCategory);
  const profile = financials.profile;
  const name = quote?.name || tickerFile?.metadata.name || symbol;
  // A contract prints to its tick, as `quote` prints it.
  const baseQuoteOptions = { ...quoteFormatOptions(quote, tickerFile?.metadata.assetCategory, financials.quoteMetadata?.instrumentType),
    ...futuresTickOption(futuresContract), yieldIndex };
  const baseCurrency = config.baseCurrency.trim().toUpperCase();
  const codes = writesCurrencyCodes(config);
  const pair = currencyPairSpelling(quote?.symbol ?? symbol, quote?.listingExchangeName || quote?.exchangeName || listingExchange);
  const rates: ReportRateNotes = {
    noted: new Set(),
    boughtAt: boughtRateCurrencies(tickerFile, quote?.currency?.trim() || tickerFile?.metadata.currency?.trim() || "", config.baseCurrency),
  };
  // Pad money prices to the currency's minor unit so a range reads £35.10 - £35.485, never past it (JPY has none).
  const quoteOptions = withNearParCoinDigits(
    withCurrencyMinorDigits(codes || (pair && !pair.ambiguous) ? { ...baseQuoteOptions, currencyCode: true } : baseQuoteOptions, quote?.currency),
    quote,
  );
  const lines: string[] = [];

  lines.push(`${cliStyles.accent(quote?.symbol ?? symbol)} ${cliStyles.bold(name)}`);
  if (!quote) lines.push(cliStyles.muted(quoteNote ?? QUOTE_UNAVAILABLE));

  const quoteCurrency = quote?.currency || financials.quoteMetadata?.currency || tickerFile?.metadata.currency;
  // An index's level is in points, as `history` heads its bars, not in the currency its members trade in.
  const indexLevel = isIndexLevel(quote?.instrumentType?.trim() || financials.quoteMetadata?.instrumentType?.trim() || tickerFile?.metadata.assetCategory);
  const summaryParts = [
    listingVenueLabel(listingExchange, quote, financials, tickerFile) || undefined,
    yieldIndex ? undefined : indexLevel ? INDEX_POINTS_LABEL : quoteCurrency ? `Currency ${currencyCodeLabel(quoteCurrency)}` : undefined,
    quoteMarketStateLabel(quote) ?? undefined,
    // A listing that no longer trades has no delay to speak of: its quote is its last session's close.
    quote?.dataSource && !quote.delisting ? `Source ${quote.dataSource.toUpperCase()}` : undefined,
  ].filter((part): part is string => !!part);
  if (summaryParts.length > 0) {
    lines.push(cliStyles.muted(summaryParts.join(METADATA_SEPARATOR)));
  }
  if (listingNote) lines.push(cliStyles.muted(listingNote));

  const instrumentType = instrumentTypeLabel(quote?.instrumentType?.trim()
    || financials.quoteMetadata?.instrumentType?.trim()
    || tickerFile?.metadata.assetCategory, name, { detail: true });
  // A fund has no sector or industry of its own, nor the earnings rows below.
  const isFund = resolveTickerInstrumentKind(tickerFile, financials) === "fund";
  const metadataParts = [
    instrumentType ? `Type ${instrumentType}` : undefined,
    !isFund && (tickerFile?.metadata.sector || profile?.sector) ? `Sector ${tickerFile?.metadata.sector || profile?.sector}` : undefined,
    !isFund && (tickerFile?.metadata.industry || profile?.industry) ? `Industry ${tickerFile?.metadata.industry || profile?.industry}` : undefined,
  ].filter((part): part is string => !!part);
  if (metadataParts.length > 0) {
    lines.push(cliStyles.muted(metadataParts.join(METADATA_SEPARATOR)));
  }
  // A receipt and its home line each state the ratio, and where the two are compared.
  const depositaryPair = listingDepositaryPair(financials);
  if (depositaryPair) {
    lines.push(cliStyles.muted(`ADR ratio ${depositaryPairText(depositaryPair, isReceiptSide(financials))}. Implied FX and premium: gloom fn ADR ${quote?.symbol ?? symbol}`));
  }
  // A CEDEAR states its ratio in its company's shares, as a receipt does.
  const cedearRatio = listingCedearRatio(financials);
  if (cedearRatio) lines.push(cliStyles.muted(`CEDEAR ratio ${cedearRatioText(cedearRatio)}.`));

  // A list that holds the company as another of its listings says which: "Watchlists R (as RCI.B:TSX)".
  const lists = memberships ?? companyMemberships(config, tickerFile, [], null);
  const listNames = (held: readonly ListMembership[]) => held.map((list) => list.via ? `${list.name} (as ${list.via})` : list.name).join(", ");
  const membershipParts = [
    lists.portfolios.length > 0
      ? `Portfolios ${listNames(lists.portfolios)}`
      : undefined,
    lists.watchlists.length > 0
      ? `Watchlists ${listNames(lists.watchlists)}`
      : undefined,
  ].filter((part): part is string => !!part);
  if (membershipParts.length > 0) {
    lines.push(cliStyles.muted(membershipParts.join(METADATA_SEPARATOR)));
  }

  // Market cap and the multiples are measured at the regular session price the Quote section heads with.
  const priced = atLivePriceEarnings(financials);
  const capitalization = viewMarketCapitalization(priced.quote, priced.fundamentals, regularSessionValuationPrice(priced.quote));
  // Market cap and EV read in the currency they are reported in, as the revenue and income beside them do,
  // with the base currency's figure after them when it differs: 627.2B USD (878.15B CAD).
  const convertedCurrencies = new Set<string>();
  const inBase = async (value: number, currency: string): Promise<string> => {
    // A minor unit converts as the hundredth of its currency it is: 2.75T GBp is 27.5B GBP, never 2.75T GBP.
    const unit = heldCurrencyUnit(currency);
    if (!unit.currency || (unit.currency === baseCurrency && unit.divisor === 1)) return "";
    const major = value / unit.divisor;
    const converted = unit.currency === baseCurrency ? major : await toBase(major, unit.currency);
    if (!Number.isFinite(converted)) return "";
    if (unit.currency !== baseCurrency) convertedCurrencies.add(unit.currency);
    return ` (${formatCompact(converted)} ${baseCurrency})`;
  };
  const marketCapText = capitalization
    ? `${formatCompact(capitalization.value)} ${capitalization.currency}${await inBase(capitalization.value, capitalization.currency)}`
    : "—";
  // Shown in the same currency as the market cap, so the two can be compared.
  const evCurrency = enterpriseValueCurrency(quote, fundamentals);
  // Not across currencies: a check in another currency than the EV shown describes another figure.
  // A withdrawn EV gives way to the bridge `fundamentals` shows (listingEnterpriseView).
  const listingEv = listingEnterpriseView(financials);
  const enterpriseValue = listingEv.value ?? reportedEnterpriseValue(priced.fundamentals, evCurrency);
  const enterpriseValueCode = listingEv.currency ?? evCurrency;
  const enterpriseValueText = `${formatReportedMoney(enterpriseValue, enterpriseValueCode)}${enterpriseValue != null && enterpriseValueCode
    ? await inBase(enterpriseValue, enterpriseValueCode) : ""}`;

  if (quote) {
    // As the Overview reads it: the regular session, then the extended-hours print against its close.
    const session = getRegularSessionDisplay(quote)!;
    const extended = yieldIndex ? null : getExtendedSessionDisplay(quote);
    // Each price says when it is from: Last a completed session's close by its day, the extended print by its time.
    const closeDate = futuresContract ? null : headlineCloseDate(quote);
    const extendedTime = extendedPrintTime(quote);
    const extendedRow = (kind: "PRE" | "POST") => extended?.session === kind
      ? `${colorBySign(
        `${formatMarketPriceWithCurrency(extended.price, quote.currency, quoteOptions)} (${formatPercentRaw(extended.changePercent)})`,
        extended.change,
      )}${extendedTime != null ? cliStyles.muted(` at ${formatTimestamp(extendedTime)}`) : ""}`
      : "—";
    const volume = reportedQuoteVolume(quote);
    // A coin's volume is traded value in its quote currency (BTC-USD: US dollars), not a count of coins, and its
    // range and volume say whose day they are (composite, 1 exchange), as the Overview's do.
    const volumeCurrency = quoteVolumeCurrency(quote, symbol);
    const coinBasis = (range: boolean) => {
      const basis = quoteStatsBasisText(quote, range);
      return basis ? ` (${basis})` : "";
    };
    const rangeBasis = consolidatedRangeBasis(quote);
    // A futures price is its latest trade; the exchange settlement is its own row, dated by its session.
    appendMetricSection(lines, "Quote", [
      // A price in cents says what it is per: 314.95¢/lb.
      [yieldIndex ? "Yield" : "Last", `${colorBySign(`${formatMarketPriceWithCurrency(session.price, quote.currency, quoteOptions)}${futuresPricePer(futuresContract, quote.currency)}`, session.change)}${closeDate ? cliStyles.muted(` (${closeDayLabel(closeDate)})`) : ""}`],
      ...futuresContract
        ? [["Settle", quoteSettleText(quote, futuresContract)] as [string, string]]
        : [],
      // The move says what it is measured from: "vs Fri 16 Oct close", a future's "vs Fri 16 Oct settle".
      ["Change", quoteChangeText(quote, session, quoteOptions, futuresContract)],
      // European gas beside Henry Hub: "≈ $30.832/MMBtu at EUR/USD 1.1650", a conversion that says so.
      ...usdPerMmbtu ? [["In USD", usdPerMmbtuText(usdPerMmbtu)] as [string, string]] : [],
      ["Open", quote.open != null ? formatMarketPriceWithCurrency(quote.open, quote.currency, quoteOptions) : "—"],
      // A listing that no longer trades: its last session's range, never today's. A US line's says what it counts,
      // the rule GIP and TAS read the session's low and high by.
      [quote.delisting ? "Last Session" : "Day Range", quote.low != null || quote.high != null
        ? `${formatPriceRange(quote.low, quote.high, quote.currency, quoteOptions)}${rangeBasis ? ` (${rangeBasis})` : coinBasis(true)}`
        : "—"],
      // The year's high and low come from bars (a continuous future's are float32, 54.97999954): they print at
      // the instrument's own decimals, as the Overview's ranges do, never at every digit the bars carry.
      // Only a range that is one; one read from the stored daily bars says so.
      ["52W Range", yearRangeText(quote, quoteOptions)],
      ["Bid / Ask", bidAskText(quote, quoteOptions)],
      // An index's and a perpetual's 0 means none is counted, not no trades: no Volume row.
      ["Volume", volume != null ? `${formatNumber(volume, 0)}${volumeCurrency ? ` ${volumeCurrency}` : ""}${coinBasis(false)}` : "—"],
      ["Updated", formatTimestamp(quoteHeadlineTime(quote))],
    ]);

    if (futuresContract) appendMetricSection(lines, "Contract", futuresContractMetrics(futuresContract, quote.symbol ?? symbol));

    appendMetricSection(lines, "Extended Hours", [
      [EXTENDED_SESSION_LABELS.PRE, extendedRow("PRE")],
      [EXTENDED_SESSION_LABELS.POST, extendedRow("POST")],
    ]);
  }

  // A stock that listed in the last year: its IPO, the move since, and when its lock-up is estimated to end.
  if (ipo) {
    appendMetricSection(lines, "IPO", ipoMetricRows(ipo.deal, quote ? getRegularSessionDisplay(quote)?.price : null));
    for (const note of ipoDetailNotes(ipo.deal, ipo.news)) lines.push(cliStyles.muted(note));
  }

  // A listing of the last year may have no statements yet: its IPO says how recent it is.
  const listing = { listedSince: ipo ? ipo.deal.listingDate ?? ipo.deal.firstDay?.session ?? null : null };
  const metrics = withoutStockRows(fundamentalsMetrics(quote, priced.fundamentals, profile, { text: marketCapText }, priceReturns,
    fundamentalsCurrency(financials, listing), { text: enterpriseValueText, ...listingEv.value != null ? { value: listingEv.value } : {} }, distributions, bondFund, codes, trailingEpsFiscalYear(financials),
    halfYearGrowthPeriod(financials), servedRatesNotMeaningful(priced.fundamentals, financials)), isFund);
  const reportedCurrency = financials.financialCurrency?.trim();
  const statements = [...financials.annualStatements, ...financials.quarterlyStatements];
  const fallbackCurrency = reportedCurrency && statements.every((row) => !row.currency?.trim() || row.currency.trim() === reportedCurrency)
    ? reportedCurrency : undefined;
  const statementCurrency = (row: FinancialStatement) => row.currency?.trim() || fallbackCurrency;
  const latestAnnual = latestFinancialPeriod(financials.annualStatements, row => row.date);
  const latestQuarter = latestFinancialPeriod(financials.quarterlyStatements, row => row.date);

  const beforeFundamentals = lines.length;
  appendMetricSection(lines, "Fundamentals", metricLines(metrics));
  for (const note of fundamentalsNotes(priced, metrics, quote?.currency, listingEv.note)) lines.push(cliStyles.muted(note));
  // The trailing block beside statements in another currency, when no conversion says why.
  const split = metrics.some((metric) => TRAILING_MONEY_METRICS.has(metricName(metric.label)) && metric.text !== "—")
    ? ttmCurrencySplitNote(priced.fundamentals, [latestAnnual, latestQuarter].flatMap((row) => row ? [statementCurrency(row)] : []))
    : undefined;
  if (split) lines.push(cliStyles.muted(split));
  if (lines.length > beforeFundamentals) for (const note of conversionNotes(toBase, convertedCurrencies, rates)) lines.push(cliStyles.muted(note));
  // Where a fund's facts would go: under its fundamentals, or in their place.
  const fund = fundFactsNote(quote?.symbol ?? symbol,
    quote?.tradingExchangeName || listingExchange || quote?.listingExchangeName || quote?.exchangeName || tickerFile?.metadata.exchange, financials, tickerFile,
    fundFacts);
  if (fund) lines.push(...lines.length === beforeFundamentals ? [""] : [], cliStyles.muted(fund));

  if (capitalization?.provenance.kind === "fundamentals") {
    lines.push(cliStyles.muted(`Market cap: ${describeFundamentalMarketCap(capitalization.provenance)}.`));
  }

  // A statement whose currency no source names reads bare, and says so once under its amounts.
  const unsourced = (row: FinancialStatement) => {
    if (!statementCurrency(row)) lines.push(cliStyles.muted(`${REPORTING_CURRENCY_NOT_SOURCED[0]!.toUpperCase()}${REPORTING_CURRENCY_NOT_SOURCED.slice(1)}.`));
  };
  if (latestAnnual) {
    appendMetricSection(lines, `Latest Annual (${statementPeriodText(latestAnnual.date, statementFilings?.latestAnnual ?? null)})`,
      buildStatementMetrics(latestAnnual, statementCurrency(latestAnnual), codes));
    unsourced(latestAnnual);
  }

  if (latestQuarter) {
    const runway = cashRunway(financials, offerings);
    appendMetricSection(lines, `Latest Quarter (${statementPeriodText(latestQuarter.date, statementFilings?.latestQuarter ?? null)})`,
      buildStatementMetrics(latestQuarter, statementCurrency(latestQuarter), codes, runway, latestAnnual));
    unsourced(latestQuarter);
    // How the months are counted, and an offering since the balance sheet that the cash does not include yet.
    if (burnsCash(runway)) lines.push(cliStyles.muted(runwayMethod(runway.includesShortTerm)));
    const offering = burnsCash(runway) ? runwayOfferingNote(offerings, runway.periodEnd, runway.currency) : null;
    if (offering) lines.push(cliStyles.muted(offering));
  }
  const basis = latestAnnual || latestQuarter ? financialStatementBasisNote(financials) : null;
  if (basis) lines.push(cliStyles.muted(basis));
  const estimated = estimatedPerShareNote([latestAnnual, latestQuarter], ["eps"]);
  if (estimated) lines.push(cliStyles.muted(estimated));
  // The statements stop a quarter short of the results the company has released.
  if (statementFilings?.resultsRelease && (latestAnnual || latestQuarter)) lines.push(cliStyles.muted(resultsReleaseText(statementFilings.resultsRelease)));

  appendDescription(lines, profile);

  appendTextSection(lines, "Notes", notes, true);

  appendFeedSection(lines, "Recent News", recentNews.map((item) => ({
    title: item.title,
    meta: [
      item.source,
      (() => {
        const publishedAt = parseDisplayDate(item.publishedAt as Date | string | number | undefined);
        return publishedAt ? formatTimestamp(publishedAt.getTime()) : "";
      })(),
    ],
    // A summary that only says the headline again is left out; JSON keeps it.
    body: item.summary && !summaryRestatesHeadline(item.title, item.summary) ? item.summary : undefined,
    link: item.url,
  })), recentNews[0]?.searchedFor ? newsFallbackNotice(symbol, recentNews[0].searchedFor) : null);

  appendFeedSection(lines, "Recent SEC Filings", recentSecFilings.map((filing) => ({
    title: (() => {
      const filingDate = formatShortDate(filing.filingDate as Date | string | number | undefined, { fallback: "" });
      return filingDate ? `Form ${filing.form}${METADATA_SEPARATOR}${filingDate}` : `Form ${filing.form}`;
    })(),
    meta: [
      // The items by number and name, so a results 8-K reads apart from another 8-K filed the same day.
      filingItemsMeta(filing),
      // What the form is, and below it who filed an insider form and what it reports: the file name said neither.
      filingMeaning(filing),
    ],
    body: filing.summary,
    link: filing.filingUrl,
  })), hiddenFilingsNote(hiddenSecFilings));

  await appendTickerPositions(lines, tickerFile, quote, config, toBase, rates, converterFor);

  // A line wider than the terminal (a heading's venue and state, a note) wraps at it, as the stat blocks do.
  return lines.map(wrapToTerminal).join("\n");
}

function buildTickerStructuredData({
  symbol,
  listing,
  tickerFile,
  financials,
  config,
  notes = "",
  recentNews = [],
  recentSecFilings = [],
  hiddenSecFilings = NOTHING_HIDDEN,
  futuresContract = null,
  usdPerMmbtu = null,
  distributions = null,
  statementFilings = null,
  bondFund = null,
  memberships,
  offerings = [],
  ipo = null,
}: TickerReportCommonInput & {
  listing: CliListing;
  memberships: CompanyMemberships;
}) {
  const quote = futuresQuoteFromSettle(financials.quote, futuresContract);
  const priceReturns = computeTickerPriceReturns(financials, tickerFile?.metadata.assetCategory);
  const identity = listingIdentity(listing, quote);
  // Market cap and the multiples at the regular session price, as the text report gives them.
  const priced = atLivePriceEarnings(financials);
  const computedRunway = cashRunway(financials, offerings);
  const runway = burnsCash(computedRunway) ? computedRunway : null;
  const latestAnnual = latestFinancialPeriod(financials.annualStatements, row => row.date) ?? null;
  const latestQuarter = latestFinancialPeriod(financials.quarterlyStatements, row => row.date) ?? null;
  const statementBasis = latestAnnual || latestQuarter ? financialStatementBasisNote(financials) : null;
  const yieldIndex = isYieldIndexSymbol(quote?.symbol ?? symbol);
  const session = getQuoteSessionFields(quote);
  const printedAt = session.extendedSession && quote ? extendedPrintTime(quote) : null;
  return {
    symbol,
    listing: { symbol: identity.symbol, exchange: identity.exchange || null, name: identity.name },
    quote: quote ? {
      symbol: quote.symbol,
      instrumentType: quote.instrumentType,
      name: quote.name,
      // Last and Change as the text report reads them, then the extended print from that close.
      ...session,
      ...(yieldIndex ? { unit: "percent", changePercent: null,
        changeBasisPoints: session.change == null ? null : toBasisPoints(session.change, 1) } : {}),
      // What Change is measured from ("vs Fri 16 Oct close"), and the quote's previous close with its exchange-local date.
      changeBasis: changeBasisJson(quoteChangeBasis(quote, { terms: futuresContract })),
      previousClose: quote.previousClose ?? null,
      previousCloseDate: quotePreviousCloseDate(quote),
      priceBasis: quote.priceBasis ?? null,
      currency: quote.currency,
      marketCap: priced.quote?.marketCap ?? null,
      volume: quote.volume ?? null,
      exchangeName: quote.exchangeName ?? "",
      fullExchangeName: quote.fullExchangeName ?? "",
      marketState: quote.marketState ?? "",
      dataSource: quote.dataSource ?? "",
      providerId: quote.providerId ?? "",
      // When Last was observed, as the text's Updated reads it: once the session is over, its close, never the print
      // after it, which `extendedUpdatedAt` dates.
      lastUpdated: quote.lastUpdated ? new Date(quoteHeadlineTime(quote)).toISOString() : "",
      extendedUpdatedAt: printedAt == null ? null : new Date(printedAt).toISOString(),
    } : null,
    quoteMetadata: financials.quoteMetadata,
    // The receipt pair the listing is a side of, and which side.
    ...depositaryPairJson(financials),
    // Only for futures: the contract the symbol prices, its terms and its latest confirmed settlement.
    ...futuresContract ? { futuresContract } : {},
    ...usdPerMmbtu ? { usdPerMmbtu } : {},
    ticker: tickerFile ? {
      ticker: tickerFile.metadata.ticker,
      name: tickerFile.metadata.name ?? "",
      exchange: tickerFile.metadata.exchange ?? "",
      assetCategory: tickerFile.metadata.assetCategory ?? "",
      sector: tickerFile.metadata.sector ?? "",
      industry: tickerFile.metadata.industry ?? "",
      portfolios: formatPortfolioNames(config, tickerFile.metadata.portfolios),
      watchlists: formatWatchlistNames(config, tickerFile.metadata.watchlists),
      positions: tickerFile.metadata.positions,
    } : null,
    // The lists holding the company by any of its listings; `via` names the other listing a list holds it as.
    memberships,
    fundamentals: financials.fundamentals || priceReturns.return1Y != null || priceReturns.return3Y != null ? exportedDividendFundamentals(exportedFundamentals({
      ...priced.fundamentals,
      ...priceReturns,
    })!, distributions) : undefined,
    // A bond fund's SEC yield, yield to worst and duration as its sponsor publishes them, each dated;
    // fundamentals.dividendYield is then its distribution yield, not its SEC yield.
    ...bondFund ? { bondFund } : {},
    profile: financials.profile,
    financialCurrency: financials.financialCurrency ?? null,
    latestAnnual,
    latestQuarter,
    annualStatementCount: financials.annualStatements.length,
    quarterlyStatementCount: financials.quarterlyStatements.length,
    // Months of cash at the latest quarter's balance sheet, at its operating burn and the trailing year's,
    // and the offering prospectuses filed since that the cash does not include.
    cashRunway: runway,
    offeringsAfterBalanceSheet: runway ? offeringsAfter(offerings, runway.periodEnd) : [],
    // A stock that listed in the last year: its IPO deal (offer price, first day, lock-up estimate) and lock-up news.
    ...ipo ? { ipo: { ...ipo.deal, lockupNews: ipo.news } } : {},
    // The form and filed date of the latest periods' filings, and a newer quarter's results released before its statements.
    statementFilings,
    ...(statementBasis ? { statementContext: {
      appliesTo: [...(latestAnnual ? ["latestAnnual"] : []), ...(latestQuarter ? ["latestQuarter"] : [])],
      statementBasis,
      statementScope: financials.statementScope,
      ...(financials.statementReview ? { statementReview: financials.statementReview } : {}),
    } } : {}),
    notes,
    recentNews: recentNews.map((item) => ({
      title: item.title,
      source: item.source,
      publishedAt: item.publishedAt instanceof Date ? item.publishedAt.toISOString() : item.publishedAt,
      url: item.url,
      summary: item.summary ?? "",
    })),
    recentSecFilings: recentSecFilings.map((filing) => ({
      form: filing.form,
      filingDate: filing.filingDate instanceof Date ? filing.filingDate.toISOString() : filing.filingDate,
      accessionNumber: filing.accessionNumber,
      filingUrl: filing.filingUrl,
      primaryDocumentUrl: filing.primaryDocumentUrl ?? "",
      description: getFilingDescription(filing) ?? "",
      // An insider form's filer and what it reports, as the text report shows it.
      summary: filing.summary ?? "",
      items: secFilingItemCodes(filing.items) ?? "",
      // The items by number and name, as the text report shows them.
      itemsLabel: currentReportItemsLabel(filing.items) ?? "",
    })),
    // Left out of recentSecFilings unless --all: the pricing supplements a bank files for its notes,
    // and the 13D/13G the company filed as a holder of other companies.
    recentSecFilingsHidden: hiddenSecFilings,
  };
}

function depositaryPairJson(financials: TickerFinancials) {
  const cedear = listingCedearRatio(financials);
  if (cedear) return { cedearRatio: { ...cedear, text: cedearRatioText(cedear) } };
  const pair = listingDepositaryPair(financials);
  if (!pair) return {};
  const receipt = isReceiptSide(financials);
  return { depositaryPair: { ...pair, side: receipt ? "receipt" : "home", text: depositaryPairText(pair, receipt) } };
}

/** The research a stopped listing shows when what came under its symbol is another listing's: its quote data alone. */
function withoutResearch(financials: TickerFinancials): TickerFinancials {
  return { ...financials, profile: undefined, fundamentals: undefined, annualStatements: [], quarterlyStatements: [] };
}

const QUOTE_UNAVAILABLE = "Quote unavailable.";

/** Asks for the quote the report lacks once more, for the reason the data service gave when it had none. */
async function quoteUnavailableNote(dataProvider: MarketContext["dataProvider"], symbol: string, exchange: string): Promise<string> {
  try {
    await dataProvider.getQuote(symbol, exchange);
  } catch (error) {
    return providerMissReason(error) ?? QUOTE_UNAVAILABLE;
  }
  return QUOTE_UNAVAILABLE;
}

export async function ticker(symbol: string, dependencies: TickerCommandDependencies = {}) {
  const initMarketDataFn = dependencies.initMarketData ?? initMarketData;
  const failCommand = dependencies.fail ?? fail;
  await withMarketData(initMarketDataFn, async ({ config, store, dataProvider, dataDir, statementSources, fxHistory }) => {
    let listing: CliListing;
    try {
      listing = await resolveCliListing(symbol, dependencies.exchange, { store, dataProvider });
    } catch (error) {
      if (error instanceof ListingArgError) failCommand(error.message, error.details);
      throw error;
    }
    // A named listing goes by its key (SAN:EPA); a bare symbol by its saved listing, as before.
    const normalized = listing.key;
    const tickerFile = listing.saved;
    const { symbol: requestSymbol, exchange } = listing.request;
    const toBase = createBaseConverter(dataProvider, config.baseCurrency);
    // A bare symbol's venues load beside its research, to name the company it was read as when several list it.
    const venues = loadBareVenues(listing, { store, dataProvider });
    // So does what became of the symbol, read from the research's quote as `history` reads it: a
    // company that moved (HFC became DINO), with nothing new listed there, has no profile of its own.
    const researchQuote = Promise.withResolvers<Quote | null>();
    const fate = listingFateLoader(listing, { dataProvider }, researchQuote.promise, { successor: true });
    const request: ListingDataRequest = { command: "ticker", noun: "research", fate };
    /** Nothing to show: a company that moved is under its new symbol. */
    const failIfMovedAway = async () => {
      researchQuote.resolve(null);
      const moved = movedAwayChange((await fate()).change);
      if (moved) failMovedSymbol(moved, request);
    };

    let financials: TickerFinancials | null = null;
    try {
      // The Change line says what the move is from.
      financials = await dataProvider.getTickerFinancials(requestSymbol, exchange, { datesChangeBasis: true });
    } catch (error) {
      // A known exchange the symbol is not listed on: say where it is.
      await failIfNotTraded(listing, { store, dataProvider }, { fail: failCommand });
      await failIfMovedAway();
      // A bare code several companies list (3988 is Bank of China in Hong Kong and Sys Holdings in Tokyo) asks which, as `quote` does.
      await failUnchosenListing(listing, { store, dataProvider }, { fail: failCommand }, request, error);
      const reason = error instanceof Error ? error.message : String(error);
      // A symbol no listing carries is not a failed fetch, and the message already names it.
      if (isNotATickerMessage(reason)) failCommand(reason);
      failCommand(`Failed to fetch data for ${normalized}.`, reason);
    }

    const hasResearchData = financials && (
      financials.quote
      || Object.values(financials.profile ?? {}).some(value => value?.trim())
      || Object.entries(financials.fundamentals ?? {}).some(([key, value]) =>
        key !== "return1Y" && key !== "return3Y" && typeof value === "number" && Number.isFinite(value))
      || financials.quoteMetadata?.instrumentType?.trim()
      || financials.quoteMetadata?.currency?.trim()
      || financials.quoteMetadata?.listingExchangeName?.trim()
      || Object.values(computeTickerPriceReturns(financials, tickerFile?.metadata.assetCategory)).some(value => value != null)
      || financials.annualStatements.length > 0
      || financials.quarterlyStatements.length > 0
    );
    if (!financials || (!hasResearchData && !tickerFile?.metadata.positions.some((position) => position.shares !== 0))) {
      await failIfNotTraded(listing, { store, dataProvider }, { fail: failCommand });
      await failIfMovedAway();
      failCommand(`No research data available for ${normalized}.`);
    }
    const resolvedFinancials = financials as TickerFinancials;
    const quote = resolvedFinancials.quote;
    // The quote is the old line's (stopped, or named for the company that left): the profile and figures are another security's.
    researchQuote.resolve(quote ?? null);
    const researchFate = await fate();
    if (researchFate.moved) failMovedSymbol(researchFate.moved, request);

    const notesFiles = new NotesFiles(dataDir);
    const listingName = listingIdentity(listing, quote).name;
    // The yield's distributions, read beside the rest when a trailing yield, a forward basis or its lapse needs them; they never fail the report.
    const distributions = loadDividendDistributions(dataProvider, { symbol: requestSymbol, exchange }, resolvedFinancials);
    // A fund's facts: its bond figures beside its distribution yield, and whether fn ETF has any to point to.
    const fundFacts = loadReportFundFacts(requestSymbol,
      quote?.tradingExchangeName || exchange || quote?.listingExchangeName || quote?.exchangeName || tickerFile?.metadata.exchange,
      resolvedFinancials, tickerFile, dependencies.readFundFacts);
    const bondFund = fundFacts.then((facts) => facts?.bond ?? null);
    const statementFilings = loadStatementFilings(statementSources, { symbol: requestSymbol, exchange }, {
      quarter: latestFinancialPeriod(resolvedFinancials.quarterlyStatements, (row) => row.date),
      annual: latestFinancialPeriod(resolvedFinancials.annualStatements, (row) => row.date),
    });
    // A list holding the company as another of its listings counts (a list of RCI.B:TSX holds RCI); read beside the rest. It never fails.
    const membershipsLoad = loadCompanyMemberships({
      config,
      own: tickerFile,
      symbol: listing.symbol,
      exchange: canonicalExchange(listing.exchange || quote?.listingExchangeName || quote?.exchangeName || tickerFile?.metadata.exchange),
      loadTickers: () => store.loadAllTickers(),
      dataProvider,
    });
    // An offering since the latest balance sheet, read only when the report has a runway to flag.
    const runway = cashRunway(resolvedFinancials);
    const offerings = loadOfferingFilings(statementSources, { symbol: requestSymbol, exchange }, burnsCash(runway) && runway.periodEnd);
    // A stock's IPO of the last year, read beside the rest; it never fails the report.
    const ipoLoad = quote && resolveTickerInstrumentKind(tickerFile, resolvedFinancials) === "equity"
      ? (dependencies.listingIpo ?? loadTickerIpo)({ symbol: requestSymbol, exchange: exchange || quote.listingExchangeName || quote.exchangeName })
        .catch(logFailure("cli.commands-ticker", "Read a listing's IPO failed", null))
      : Promise.resolve(null);
    const pair = currencyPairSpelling(requestSymbol, exchange || quote?.listingExchangeName || quote?.exchangeName);
    const fxSymbol = pair && !pair.ambiguous ? pair.symbol : undefined;
    const [notesResult, newsResult, secFilingsResult] = await Promise.allSettled([
      notesFiles.load(tickerFile?.metadata.ticker ?? normalized),
      dataProvider.getNews({
        feed: "ticker",
        // Still set for news plugins that read the deprecated scope.
        scope: "ticker",
        ticker: requestSymbol,
        exchange: exchange || quote?.exchangeName || "",
        tickerTier: "primary",
        limit: fxSymbol ? NEWS_ITEM_LIMIT * 4 : NEWS_ITEM_LIMIT,
        // A coin pair with no story filed under it searches for the coin by this name.
        ...(isRoundTheClockCoin(requestSymbol, exchange || quote?.exchangeName) && (quote?.name || tickerFile?.metadata.name)
          ? { listingName: quote?.name || tickerFile?.metadata.name }
          : {}),
      }),
      // Outside the US the lookup checks the SEC registrant against the listing's company,
      // and refuses another company's filings.
      shouldFetchSecFilings(requestSymbol, exchange, tickerFile, resolvedFinancials) && dataProvider.getSecFilings
        ? loadRecentSecFilings((count) => dataProvider.getSecFilings!(requestSymbol, count, exchange || quote?.exchangeName || "",
          listingName ? { listingName } : undefined), dependencies.allFilings === true)
        : Promise.resolve({ filings: [], hidden: NOTHING_HIDDEN }),
    ]);

    const futuresContract = await cliFuturesContract(quote?.symbol ?? requestSymbol, quote?.instrumentType, dependencies.futuresContract);
    // A per-MWh gas price (TTF) adds its dollars per MMBtu at the day's rate, to read beside Henry Hub.
    const usdPerMmbtu = await loadUsdPerMmbtu(getRegularSessionDisplay(quote)?.price, futuresContract, quote?.currency,
      (currency) => dataProvider.getExchangeRate(currency));
    const notes = notesResult.status === "fulfilled" ? notesResult.value : "";
    const recentNews = newsResult.status === "fulfilled" ? selectRecentTickerNews(newsResult.value, fxSymbol) : [];
    const { filings: secFilings, hidden: hiddenSecFilings } = secFilingsResult.status === "fulfilled"
      ? secFilingsResult.value : { filings: [], hidden: NOTHING_HIDDEN };
    const recentSecFilings = await withFilingSummaries(secFilings, dataProvider);

    // The quote is the feed in this report; without one, the fundamentals date it.
    const freshness = quote ? quotesFreshness([quote], undefined, undefined, dataProvider.sourceNameOf) : fundamentalsFreshness(resolvedFinancials);
    // A listing with no quote and no bar in over a month stopped trading: the line under its name says when.
    const lastTraded = quote ? null : await loadNoQuoteLastTraded({ symbol: requestSymbol, exchange }, dataProvider);
    // The profile under its symbol is another listing's only on evidence: another issuer's name, or one abroad.
    const otherProfile = lastTraded ? otherListingProfile(resolvedFinancials.profile, {
      usLine: isUsSymbolVenue(exchange),
      issuerNames: [tickerFile?.metadata.name, researchFate.change?.issuer, researchFate.formerIssuer?.name],
    }) : null;
    const quoteNote = lastTraded
      ? [`${noQuoteLastTradeNote(requestSymbol, lastTraded)}.`, otherProfile ? otherListingProfileNote(requestSymbol, otherProfile) : null]
        .filter(Boolean).join("\n")
      : quote ? undefined : await quoteUnavailableNote(dataProvider, requestSymbol, exchange);
    // A bare coin ticker read as another listing says where the coin is, as `quote` does: from the quote, else from the saved listing.
    const successor = listingChangeLine(researchFate);
    const choiceNotes = [
      // What became of the company that had the symbol (GOGL), as `quote` says it, then the listing it was read as.
      ...successor ? [successor] : [],
      ...await listingChoiceNotes(listing, { store, dataProvider }, quote, venues),
      ...quote || !tickerFile ? [] : coinListingNotes(listing, { name: tickerFile.metadata.name, instrumentType: tickerFile.metadata.assetCategory }),
    ];
    const listingNote = choiceNotes.join("\n") || undefined;
    const memberships = await membershipsLoad;
    // A converted TTM block at the rate the rest of the report converts at, the one `fx` reports. A listing that
    // stopped trading shows none of the profile and figures another listing under its symbol was served with. A
    // withdrawn EV's bridge converts a balance sheet in another currency at our close on its date, as `fundamentals` does.
    const shownFinancials = await withBalanceSheetRate(
      await atReportTtmRate(otherProfile ? withoutResearch(resolvedFinancials) : resolvedFinancials, toBase), fxHistory ?? apiClient);
    const reportInput = {
      symbol: normalized,
      tickerFile,
      financials: shownFinancials,
      config,
      notes,
      recentNews,
      recentSecFilings,
      hiddenSecFilings,
      futuresContract,
      usdPerMmbtu,
      distributions: await distributions,
      statementFilings: await statementFilings,
      bondFund: await bondFund,
      memberships,
      offerings: await offerings,
      ipo: await ipoLoad,
    };
    if (dependencies.printResult) {
      const newsNote = recentNews[0]?.searchedFor ? newsFallbackNotice(requestSymbol, recentNews[0].searchedFor) : null;
      const warnings = [...choiceNotes, quoteNote, newsNote].filter((note): note is string => !!note);
      dependencies.printResult({
        freshness,
        warnings: warnings.length > 0 ? warnings : undefined,
        data: buildTickerStructuredData({ ...reportInput, listing }),
      });
      return;
    }

    console.log(await buildTickerReport({
      ...reportInput,
      listingExchange: listing.exchange,
      toBase,
      converterFor: (currency) => createBaseConverter(dataProvider, currency),
      quoteNote,
      listingNote,
      fundFacts: await fundFacts,
    }));
    if (freshness) console.log(`\n${cliFreshnessFooter(freshness, quote ?? resolvedFinancials)}`);
  });
}
