import { logFailure } from "../../../utils/log-failure";
import { formatReportedMoney, REPORTING_CURRENCY_NOT_SOURCED } from "../../../utils/reported-money";
import { financialEnterpriseValue, enterpriseValueLabel, reportedEnterpriseValue, withFinancialEnterpriseValue, ttmConversionNote, trailingPeriodNote, epsConversionNote, trailingEpsSourceNote, convertedPriceEarningsNote, isFinancialEnterpriseValueReason, enterpriseValueReconciliationNote, computedEnterpriseValueNote, enterpriseValueCheck, fundamentalsCurrency, trailingEpsFiscalYear } from "../../../utils/fundamentals";
import { halfYearGrowthPeriod } from "../../../utils/financial-statements";
import { type ServedRate, servedRatesNotMeaningful } from "../../../utils/served-rates";
import { NOT_MEANINGFUL_TEXT, revenueMargin } from "../../../utils/growth";
import { NOT_MEANINGFUL, priceEarningsOnEarnings, formatPriceEarnings, forwardFiscalYear } from "../../../utils/price-earnings";
import { selectMarketCapitalization, viewMarketCapitalization, marketCapBasisNote, withheldMarketCap } from "../../../utils/market-capitalization";
import { formatPercent, formatCompact, formatNumber, formatPercentRaw, MISSING_VALUE } from "../../../utils/format";
import { getLanguage } from "../../../i18n";
import { type MarketFormatOptions, nearParCoinPriceDigits, withCurrencyMinorDigits, quoteFormatOptions, formatMarketPriceWithCurrency } from "../../../market-data/market/format";
import { colorBySign, cliStyles, renderSection, wrapToTerminal } from "../../../utils/cli-output";
import { getRegularSessionDisplay, getExtendedSessionDisplay, EXTENDED_SESSION_LABELS, headlineCloseDate, regularSessionDisplayDate, extendedPrintTime } from "../../../market-data/market/status";
import { formatDatedReaderClock } from "../../../market-data/quotes/time";
import { closeDayLabel } from "../../../market-data/market/change-basis";
import type { TickerFinancials, Quote, DeclaredDividendAction } from "../../../types/financials";
import { listingEnterpriseValue, enterpriseValueBridgeNote } from "../../../market-data/quotes/listing-enterprise-value";
import { regularSessionValuationPrice } from "../../../market-data/quotes/regular-session-valuation";
import { computeTickerPriceReturns } from "../../../market-data/ticker-price-returns";
import { resolveTickerInstrumentKind } from "../../../tickers/instrument-kind";
import type { TickerRecord } from "../../../types/ticker";
import type { MarketContext } from "../../types";
import { formatFractionPercentCell, quoteChangeText } from "../../helpers";
import { hasFundFactsAbroad, fundFactsAbroadKey, US_FUND_FACTS_ONLY } from "../../../utils/sec";
import { isUsListingExchange, exchangeLabel } from "../../../utils/exchanges";
import { exchangeResultsNotes } from "../../../utils/exchange-results";
import { sharesOutstandingInReceipts } from "../../../utils/depositary-receipt";
import { type CliReportTables, exportEntriesTable, reportFooterLines } from "../../report-tables";
import type { ReportFreshness } from "../../pane-functions/freshness";
import { type DistributionHistory, isFutureExDate, forwardDividendMayHaveLapsed, distributionHistory, type DividendLapse, lapsedDividend, noCurrentDividend, UNEVEN_REGULAR_PAYMENTS, forwardDividendBasis, TRAILING_DIVIDEND_BASIS, forwardDistributionStatus } from "../../../utils/forward-dividend";
import { readDividendDeclarations } from "../../../utils/declared-dividends";
import { measuresTrailingYield, historyTrailingDividendYield, atLivePriceEarnings } from "../../../market-data/quotes/live-valuation";
import { type StatementFilingsReport, statementPeriodText, resultsReleaseText } from "../../statement-filings";
import type { BankFiguresPayload } from "../../../api-client/bank-figures";
import { bankSection } from "../../bank-section";
import type { FundBondFacts, FundFactsPayload } from "../../../api-client/fund-facts";
import { NOT_SEC_YIELD, durationDv01PerShare, bondFigures, bondYieldMetricLabel, formatDv01PerShare } from "../../../market-data/bond-funds";
import { readFundFacts } from "../../../market-data/fund-facts";
import { type TaxEquivalentAnalysis, taxEquivalentLines } from "../../../market-data/tax-equivalent";
import { isRoundTheClockCoin } from "../../../utils/crypto-pair";
import { METADATA_SEPARATOR, appendDescription, appendMetricSection, datedCount, sharesOutstandingText } from "./sections";

/** A source's enterprise value is in the units of the capitalization it reports beside it,
 * which without a declared unit is the listing's quote currency (as the overview labels it). */
export function enterpriseValueCurrency(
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

/** An amount in the currency the source reported it in. */
function reportedMoney(value: number | undefined, currency: string | undefined, perShare = false, codes = false): MetricFigure {
  const unit = currency?.trim();
  return { text: formatReportedMoney(value, currency, perShare, codes), value, ...(unit ? { unit } : {}) };
}

/**
 * What a US stock or fund line's day range from Gloom Cloud counts: its regular session's prints on
 * every US venue that set a price, odd lots excluded, as GIP's bars and TAS's session range count them.
 */
export function consolidatedRangeBasis(quote: Quote): string | null {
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
export function listingEnterpriseView(financials: Parameters<typeof listingEnterpriseValue>[0]): { figure?: MetricFigure; value?: number; currency?: string; note?: string } {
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
      : forwardDividendBasis(fundamentals.exDividendDate, {
        declared: distributions?.rows, currency: distributions?.currency, annualRate: fundamentals.dividendRate,
      })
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
const BOND_METRIC_LABELS = { secYield: "30-Day SEC Yield" } as const;

/**
 * A bond fund's 30-day SEC yield, yield to worst and duration as its sponsor publishes them, each
 * dated: `4.04% (as of 2026-10-15)`, then the DV01 per share its duration gives at the regular session price.
 */
function bondFundMetrics(bond: FundBondFacts | null, price: number | null): FundamentalsMetric[] {
  if (!bond) return [];
  const dv01 = durationDv01PerShare(price, bond);
  return [
    ...bondFigures(bond).map((figure) => ({
      label: figure.key === "duration"
        ? figure.label
        : figure.key === "yieldToWorst"
          ? bondYieldMetricLabel(bond)
          : BOND_METRIC_LABELS[figure.key],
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

export function fundamentalsMetrics(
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
  const profitMargin = revenueMargin(fundamentals?.netIncome, fundamentals?.revenue);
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
    {
      label: epsYear ? `EPS ${epsYear}` : "EPS (TTM)",
      ...(withdrawn.eps
        ? { text: NOT_MEANINGFUL_TEXT, value: null }
        : reportedMoney(fundamentals?.eps, fundamentals?.epsCurrency?.trim() || reportingCurrency, true, codes)),
    },
    {
      label: dividendYieldLabel(fundamentals?.dividendYieldBasis, bond),
      ...forwardYieldFigure(fundamentals, distributions, bond),
    },
    ...bondFundMetrics(bond, regularSessionValuationPrice(quote)),
    { label: "Revenue (TTM)", ...reportedMoney(fundamentals?.revenue, reportingCurrency) },
    { label: fundamentals?.netIncomeBasis === "common" ? "Income to Common Shareholders (TTM)" : "Net Income (TTM)", ...reportedMoney(fundamentals?.netIncome, reportingCurrency) },
    { label: "Operating Cash Flow (TTM)", ...reportedMoney(fundamentals?.operatingCashFlow, reportingCurrency) },
    { label: "Free Cash Flow (TTM)", ...reportedMoney(fundamentals?.freeCashFlow, reportingCurrency) },
    // Levels, not changes, so they carry no sign.
    { label: "Operating Margin", ...rate("operatingMargin", formatFractionPercentCell) },
    { label: "Profit Margin", ...(profitMargin === NOT_MEANINGFUL
      ? { text: NOT_MEANINGFUL_TEXT, value: null, unit: "%" } : percentFigure(profitMargin, formatFractionPercentCell)) },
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
      ? { label: "Short Interest", text: `${formatCompact(short, { locale: getLanguage() })}${date ? ` (settled ${date})` : ""}`, value: short, unit: "shares" }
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
export const metricName = (label: string) => label.replace(/ FY\d{2}$/, "").replace(/^(EPS|P\/E) FY [A-Z][a-z]{2}-\d{2}$/, "$1 (TTM)")
  .replace(/^Revenue H[12] .+ vs H[12] .+$/, "Last Quarter Growth")
  .replace(/^Income to Common Shareholders \(TTM\)$/, "Net Income (TTM)");

export function withoutStockRows<T extends { label: string }>(metrics: T[], fund: boolean): T[] {
  return fund ? metrics.filter((metric) => !STOCK_ONLY_METRICS.has(metricName(metric.label))) : metrics;
}

export function metricLines(metrics: readonly FundamentalsMetric[]): Array<[string, string]> {
  return metrics.filter((metric) => !metric.exportOnly).map((metric) => [metric.label, metric.text]);
}

export const TRAILING_MONEY_METRICS = new Set(["EPS (TTM)", "Revenue (TTM)", "Net Income (TTM)", "Operating Cash Flow (TTM)", "Free Cash Flow (TTM)"]);

/**
 * The notes under shown fundamentals: a market cap shown as the share count times the price and the provider's, how a labelled or
 * withdrawn EV compares with market cap + debt - cash, what a converted TTM block was converted from, an EPS in
 * another currency than the amounts beside it, and what a P/E on such an EPS divides. `priced` is the snapshot at
 * the regular session price with the P/E the Overview shows (atLivePriceEarnings), the figures the lines show, so
 * each note reads those.
 */
export function fundamentalsNotes(
  /** With the statements where the report has them: the balance sheet says what a bridge's cash holds. */
  priced: Pick<TickerFinancials, "quote" | "fundamentals"> & Partial<Pick<TickerFinancials, "annualStatements" | "quarterlyStatements">>,
  metrics: readonly FundamentalsMetric[],
  quoteCurrency: string | undefined,
  /** The bridge's inputs, or what it lacks, where the EV is not the one served (listingEnterpriseView). */
  listingNote?: string,
): string[] {
  const fundamentals = priced.fundamentals;
  const shown = (label: string) => metrics.some((metric) => metric.label === label && metric.text !== "—");
  const trailingMoneyShown = (label: string) => metrics.some((metric) => metricName(metric.label) === label && metric.text !== "—");
  // The cap shown is the share count times the price where the provider's sits more than 2% from it; the note names the provider's.
  const capitalization = shown("Market Cap") ? viewMarketCapitalization(priced.quote, fundamentals, regularSessionValuationPrice(priced.quote)) : null;
  const shareBasis = capitalization ? marketCapBasisNote(capitalization) : undefined;
  const conversion = [...TRAILING_MONEY_METRICS].some(trailingMoneyShown) ? ttmConversionNote(fundamentals) : undefined;
  // Which twelve months the revenue, net income and margin are, as Financials' TTM column names them.
  const period = trailingMoneyShown("Revenue (TTM)") || trailingMoneyShown("Net Income (TTM)") ? trailingPeriodNote(fundamentals) : undefined;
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
    ? `${enterpriseValueNote} That market cap is in ${bridgeCurrency}, not the ${formatCompact(capitalization.value, { locale: getLanguage() })} ${capitalization.currency} the Market Cap row shows.`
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
    const field = name === "P/E (TTM)" ? "trailingPE" : name === "Forward P/E" ? "forwardPE" : name === "PEG" ? "pegRatio" : name === "EPS (TTM)" ? "eps" : undefined;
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
  /** Optional base-currency equivalents for Market Cap / Enterprise Value when `config.baseCurrency` differs from the listing's currency. */
  baseCurrencyDisplay?: {
    marketCap?: string;
    enterpriseValue?: string;
    fxNotes?: readonly string[];
  };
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
export function fundFactsNote(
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
export function withNearParCoinDigits(options: MarketFormatOptions, quote: Quote | null | undefined): MarketFormatOptions {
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
  const rawCloseDate = headlineCloseDate(quote)
    ?? (!quote.delisting && quote.marketState === "CLOSED" ? regularSessionDisplayDate(quote) : null);
  const closeDate = rawCloseDate && /^\d{4}-\d{2}-\d{2}$/.test(rawCloseDate) ? rawCloseDate : null;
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
          + (printedAt == null ? "" : cliStyles.muted(` (${formatDatedReaderClock(Math.min(printedAt, Date.now()))})`)),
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
  const marketCapBase = snapshot.baseCurrencyDisplay?.marketCap;
  const marketCap: MetricFigure = capitalization
    ? { text: `${formatCompact(capitalization.value, { locale: getLanguage() })} ${capitalization.currency}${marketCapBase ? ` (${marketCapBase})` : ""}`, value: capitalization.value, unit: capitalization.currency }
    : { text: "—" };
  const listingEv = listingEnterpriseView(snapshot);
  const evBase = snapshot.baseCurrencyDisplay?.enterpriseValue;
  const evFigure = listingEv.figure
    ? { ...listingEv.figure, text: `${listingEv.figure.text}${evBase ? ` (${evBase})` : ""}` }
    : evBase
      ? (() => {
        const currency = enterpriseValueCurrency(quote, fundamentals);
        const reported = reportedEnterpriseValue(fundamentals, currency);
        return reported != null ? { text: `${formatReportedMoney(reported, currency)} (${evBase})`, value: reported, unit: currency } : undefined;
      })()
      : undefined;
  const metrics = withoutStockRows(fundamentalsMetrics(quote, fundamentals, financials.profile, marketCap, computeTickerPriceReturns(financials),
    fundamentalsCurrency(financials), evFigure, snapshot.distributions ?? null, snapshot.bondFund ?? null, snapshot.currencyCodes === true,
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
  const notes = [
    ...fundamentalsNotes(atLivePriceEarnings(financials), metrics, quote?.currency, listingEnterpriseView(financials).note),
    ...(financials.baseCurrencyDisplay?.fxNotes ?? []),
  ];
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
