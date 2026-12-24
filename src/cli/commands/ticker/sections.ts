import { logFailure } from "../../../utils/log-failure";
import { withEstimateMark, isEstimatedPerShare } from "../../../utils/estimated-per-share";
import { ebitdaLacksDepreciation } from "../../../utils/ebitda";
import { parseDisplayDate } from "../../../utils/datetime-format";
import { formatReportedMoney } from "../../../utils/reported-money";
import { ttmAtAppRate, appTtmRate } from "../../../utils/fundamentals";
import { type CashRunway, type RunwayEstimate, formatRunwayMonths, burnsCash } from "../../../utils/cash-runway";
import { formatCompact, formatCurrencyCode, formatCurrency } from "../../../utils/format";
import { getLanguage } from "../../../i18n";
import { type MarketFormatOptions, withStablePriceDigits, formatMarketQuantity, formatMarketCostWithCurrency, formatMarketPriceWithCurrency } from "../../../market-data/market/format";
import { cliStyles, renderSection, renderStats, wrapText, cliTerminalWidth, type CliStatEntry, colorBySign } from "../../../utils/cli-output";
import { formatQuoteBookTime } from "../../../market-data/quotes/time";
import type { FuturesContractTermsPayload } from "../../../api-client/futures-curve";
import { loadFuturesContractTerms, isFuturesInstrument, futuresContractLines } from "../../../market-data/futures-contract";
import { heldCurrencyUnit } from "../../../utils/currency-units";
import { quotedFxPair } from "../../../utils/currency-pair";
import { controlledSpotRate } from "../../../market-data/depositary-pair";
import type { AppConfig } from "../../../types/config";
import { decimalPlaces, cleanFloat32Price } from "../../../utils/float32-price";
import type { Quote, FinancialStatement, TickerFinancials, CompanyProfile } from "../../../types/financials";
import type { SecFilingItem } from "../../../types/data-provider";
import type { NewsArticle } from "../../../news/types";
import type { TickerRecord } from "../../../types/ticker";
import type { CliCommandContext } from "../../../types/plugin";
import { getPortfolioPositionMetrics, getPortfolioQuoteDisplay, lotCostFxRate, resolvePortfolioMarketValue, resolvePortfolioPositionPnl } from "../../../portfolio/position-metrics";
import { listingCurrency, portfolioQuote } from "../../../portfolio/valuation-quote";
import { resolvePortfolioTotalsCurrency } from "../../../portfolio/totals-currency";
import { isFuturesTicker } from "../../../portfolio/futures-positions";
import { isOptionTicker, positionContractMultiplier } from "../../../portfolio/position-metrics";
import type { BaseConverter } from "../../base-converter";
import { formatFxRate } from "../../fx-pair";
import type { MarketContext } from "../../types";
import { formatPriceRange, formatBidAsk, formatSignedCurrency, formatTimestamp } from "../../helpers";
import { getFormDescription } from "../../../plugins/builtin/filings/sec/model";
import { rowSummaryTarget, ownerNames, rowSummary } from "../../../plugins/builtin/filings/sec/row-summaries";
import { formatInsiderName } from "../../../plugins/builtin/filings/insider/display";
import { isKnownNonUsListing } from "../../../utils/sec";
import { type HiddenFilings, loadLatestFilings, currentReportItemsLabel, form4TradeText } from "../../../utils/sec-filings";
import { liveFiftyTwoWeekRange } from "../../../market-data/quotes/live-valuation";
import type { FundFactsPayload } from "../../../api-client/fund-facts";
import type { TickerIpo } from "../../../plugins/builtin/markets/ipo-calendar/listing-ipo";

export const NEWS_ITEM_LIMIT = 5;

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

export const NOTHING_HIDDEN: HiddenFilings = { pricingSupplements: 0, ownershipReportsAboutOthers: 0 };

/**
 * The company's latest filings, as the report lists them: without a bank's
 * pricing supplements or the 13D/13G it filed as a holder of other
 * companies, unless `all`.
 */
export async function loadRecentSecFilings(
  load: (count: number) => Promise<SecFilingItem[]>,
  all: boolean,
): Promise<{ filings: SecFilingItem[]; hidden: HiddenFilings }> {
  return all ? { filings: (await load(SEC_FILING_LIMIT)).slice(0, SEC_FILING_LIMIT), hidden: NOTHING_HIDDEN }
    : loadLatestFilings(load, SEC_FILING_LIMIT, { schedulesAboutOthers: true });
}

// Prose such as a company description stays readable on wide terminals.
const MAX_PROSE_WIDTH = 100;

export const METADATA_SEPARATOR = "  ·  ";

export interface TickerCommandDependencies {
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

export function appendMetricSection(lines: string[], title: string, metrics: Array<[string, string]>) {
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
export function yearRangeText(quote: Quote, options: MarketFormatOptions): string {
  const range = liveFiftyTwoWeekRange(quote);
  if (!range) return "—";
  const text = formatPriceRange(range.low, range.high, quote.currency, yearRangeOptions(quote, options, range));
  return quote.yearRangeBasis === "daily-bars" ? `${text} (daily bars)` : text;
}

/**
 * The book, whose it is out of the regular session, and when it was quoted or
 * that its source sent no time. Never the trade's day or time.
 */
export function bidAskText(quote: Quote, options: MarketFormatOptions): string {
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
export function buildStatementMetrics(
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
      ? `${formatCompact(statement.dilutedShares, { locale: getLanguage() })} (ADR equivalent)`
      : formatCompact(statement.dilutedShares, { locale: getLanguage() })],
  ];
}

/**
 * A receipt's count is its ordinary shares expressed in receipts, as its
 * market cap is; the ordinary count follows when the service gives it.
 */
/** `504.5M (as of 2026-09-03)`: a share count with the day it was counted, when that is known (a 10-K or 10-Q cover count). */
export function datedCount(count: number, asOf: string | undefined): string {
  return asOf ? `${formatCompact(count, { locale: getLanguage() })} (as of ${asOf})` : formatCompact(count, { locale: getLanguage() });
}

export function sharesOutstandingText(fundamentals: TickerFinancials["fundamentals"], inReceipts: boolean): string {
  const shares = fundamentals?.sharesOutstanding;
  if (shares == null) return formatCompact(shares, { locale: getLanguage() });
  if (!inReceipts) {
    if (fundamentals?.isDepositaryReceipt && fundamentals.marketCapUnavailable === "receipt-priced-as-ordinary") {
      return `${formatCompact(shares, { locale: getLanguage() })} (ordinary shares)`;
    }
    return datedCount(shares, fundamentals?.sharesOutstandingAsOf);
  }
  const ordinary = fundamentals?.shareBasis === "depositary_receipt" ? fundamentals.underlyingOrdinaryShares : undefined;
  return ordinary != null && Number.isFinite(ordinary) && ordinary > 0
    ? `${formatCompact(shares, { locale: getLanguage() })} (ADR equivalent = ${formatCompact(ordinary, { locale: getLanguage() })} ordinary shares)`
    : `${formatCompact(shares, { locale: getLanguage() })} (ADR equivalent)`;
}

/** Provider prose is wrapped; `verbatim` keeps the user's own spacing, such as a table in a note. */
export function appendTextSection(lines: string[], title: string, content: string | undefined, verbatim = false) {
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
export function appendDescription(lines: string[], profile: CompanyProfile | undefined) {
  appendTextSection(lines, "Description", profile?.description);
  const source = descriptionSourceLine(profile);
  if (source) lines.push(cliStyles.muted(source));
}

export function appendFeedSection(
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

export function filingItemsMeta(filing: SecFilingItem): string {
  const items = currentReportItemsLabel(filing.items);
  return items ? `Items ${items}` : "";
}

function normalizeComparable(value: string): string {
  return value.toUpperCase().replace(/\bFORM\b/g, "").replace(/[^A-Z0-9]+/g, "");
}

/** A recent filing with what an insider form's own XML says: who filed it and what it reports (`rowSummary`). */
export type RecentFiling = SecFilingItem & { summary?: string };

/**
 * The recent filings, each insider form (3, 4, 5, 144) with its filer and what it reports, read from the
 * filing as fn SEC's rows read it: "Fred Thiel: sale of 50K shares". When its document cannot be read,
 * use the trade summary attached to that filing, if any, as `filings` does.
 */
export async function withFilingSummaries(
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
    const summary = rowSummary(filing.form, contents[index], knownOwners)?.title ?? form4TradeText(filing, formatInsiderName);
    return summary ? { ...filing, summary } : filing;
  });
}

/** What the form is: the filing's own description, else the form's meaning ("Insider Transaction"); none beside an 8-K's items. */
export function filingMeaning(filing: SecFilingItem): string {
  return getFilingDescription(filing) ?? (currentReportItemsLabel(filing.items) ? "" : getFormDescription(filing.form));
}

export function getFilingDescription(filing: SecFilingItem): string | undefined {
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
export function shouldFetchSecFilings(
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

export async function appendTickerPositions(lines: string[], tickerFile: TickerRecord | null, candidate: TickerFinancials["quote"],
  config: AppConfig, toBase: ReportBaseConverter, rates: ReportRateNotes, converterFor: (currency: string) => ReportBaseConverter): Promise<void> {
  const codes = writesCurrencyCodes(config);
  const money = codes ? formatCurrencyCode : formatCurrency;
  const conversions = new Map<string, { convert: ReportBaseConverter; currencies: Set<string> }>();
  if (tickerFile && tickerFile.metadata.positions.length > 0) {
    lines.push("");
    lines.push(renderSection("Positions"));
    const positions = tickerFile.metadata.positions.filter((position) => position.shares !== 0);

    for (const [index, position] of positions.entries()) {
      const quote = portfolioQuote(tickerFile, candidate, position.portfolio);
      const quoteCurrency = listingCurrency(tickerFile, quote);
      const portfolio = config.portfolios.find((portfolio) => portfolio.id === position.portfolio);
      const portfolioName = portfolio?.name ?? position.portfolio;
      const currency = resolvePortfolioTotalsCurrency(portfolio, config.baseCurrency);
      const valuation = conversions.get(currency) ?? { convert: currency === config.baseCurrency ? toBase : converterFor(currency), currencies: new Set<string>() };
      conversions.set(currency, valuation);
      const { convert, currencies: converted } = valuation;
      // A future counts contracts whether or not its lot states their size.
      const effectiveMultiplier = positionContractMultiplier(tickerFile, position);
      const contracts = isFuturesTicker(tickerFile) || isOptionTicker(tickerFile) || (effectiveMultiplier ?? 1) > 1;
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
export type ReportBaseConverter = ((value: number, fromCurrency: string) => Promise<number>) & Partial<Pick<BaseConverter, "conversions" | "usdRate">>;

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
export function ttmCurrencySplitNote(fundamentals: TickerFinancials["fundamentals"], statementCurrencies: ReadonlyArray<string | undefined>): string | undefined {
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
export interface ReportRateNotes {
  /** Currencies whose rate a note already gave. */
  noted: Set<string>;
  /** Currencies of lots whose Cost Basis is at their own entered rate. */
  boughtAt: ReadonlySet<string>;
}

/** The currencies of the shown lots whose cost converts into the base currency at the rate they were bought at, pence as GBP. */
export function boughtRateCurrencies(tickerFile: TickerRecord | null, quoteCurrency: string, baseCurrency: string): Set<string> {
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
export function conversionNotes(toBase: ReportBaseConverter, currencies: ReadonlySet<string>, rates: ReportRateNotes): string[] {
  return (toBase.conversions?.() ?? [])
    .filter((conversion) => currencies.has(conversion.currency) && conversion.currency !== conversion.baseCurrency && !rates.noted.has(conversion.currency))
    .map(({ currency, baseCurrency, rate, asOf, stale }) => {
      rates.noted.add(currency);
      const quoted = quotedFxPair(currency, baseCurrency, rate);
      const control = controlledSpotRate([currency, baseCurrency]);
      const rateKind = control ? ` (${control.kind})` : "";
      const except = rates.boughtAt.has(currency) ? ", except a cost basis at the rate it was bought at" : "";
      return `${baseCurrency} figures at ${quoted.pair} ${formatFxRate(quoted.rate)}${rateKind}${asOf != null ? `, as of ${formatTimestamp(asOf)}` : ", time unavailable"}${stale ? " (stale)" : ""}${except}.`;
    });
}
