import { reportDateLabel } from "../../../shared/earnings-report";
import type { CalendarReport } from "../../../shared/earnings-calendar";
import { forwardFiscalYear, forwardPEAsked, formatPriceEarnings, NOT_MEANINGFUL } from "../../../../../utils/price-earnings";
import { formatDay } from "../../../../../utils/day-format";
import { canonicalExchange, isUsListingExchange } from "../../../../../utils/exchanges";
import { type ViewMarketCapitalization, withheldMarketCap } from "../../../../../utils/market-capitalization";
import { appCrossRate, type AppFxRate } from "../../../../../utils/fundamentals";
import { heldCurrencyUnit } from "../../../../../utils/currency-units";
import { priceColor } from "../../../../../theme/colors";
import { collectionDisplayName } from "../../../../../i18n/workspace-names";
import { scopedText } from "../../../../../i18n/scoped-display";
import { getLanguage, tf, type AppLanguage } from "../../../../../i18n";
import { notMeaningfulColor } from "../../../../../components/ui/not-meaningful";
import type { CryptoMarketAsset } from "../../../../../api-client/crypto-markets";
import { NOT_MEANINGFUL_TEXT, revenueMargin } from "../../../../../utils/growth";
import type { ServedRate } from "../../../../../utils/served-rates";
import type { CedearRatio, CompanyProfile, DepositaryPair, NextEarnings, Quote, TickerFinancials } from "../../../../../types/financials";
import { adrRatioShortText, adrRatioText } from "../../../../../utils/depositary-receipt";
import { cedearRatioText, premiumText, ratioCount } from "../../../../../market-data/depositary-pair";
import { ADR_PAIR_TAB_ID, ADR_PAIR_TEMPLATE_ID } from "../adr-pair/model";
import { DEFAULT_RELATIONSHIP_RANGE, DEFAULT_RELATIONSHIP_SECOND_SYMBOL, relationshipBetaBasis, type RelationshipRegressionStats } from "../../../quant/correlation/relationship/model";
import { classifyInstrumentType, resolveTickerInstrumentKind } from "../../../../../tickers/instrument-kind";
import type { Portfolio, Watchlist, TickerPosition, TickerRecord } from "../../../../../types/ticker";
import type { BrokerInstanceConfig } from "../../../../../types/config";
import type { BrokerAccount } from "../../../../../types/trading";
import {
  MISSING_VALUE,
  formatCompact,
  formatCurrency,
  formatNumber,
  formatLevelPercent,
  formatPercent,
  formatPercentRaw,
} from "../../../../../utils/format";
import { formatPriceObservation, formatCompactMoney,
  formatMarketCostWithCurrency,
  formatMarketPriceWithCurrency,
  formatMarketQuantity,
  withCurrencyMinorDigits,
} from "../../../../../market-data/market/format";
import { quoteVolumeCurrency, reportedQuoteVolume } from "../../../../../market-data/market/index-level";
import { formatChartLegendValue } from "../../../../../components/chart/composite/format";
import type { OverviewFunctionLink, PositionTableRow, StatField } from "./types";
import type { OverviewDividendState } from "./dividend";
import type { CdsCoverage } from "../../../credit/cds/coverage";
import { formatQuoted, formatQuotedMove, quotedLevel } from "../../../credit/cds/model";
import { cdsText } from "../../../credit/cds/display";
import { forwardDividendNote, lapseValue, UNEVEN_REGULAR_PAYMENTS } from "../../../../../utils/forward-dividend";
import { readDividendDeclarations, scheduledDividend, SCHEDULED_DIVIDEND } from "../../../../../utils/declared-dividends";
import { getPortfolioPositionMetrics, getPortfolioQuoteDisplay, resolvePortfolioMarketValue, resolvePortfolioPositionPnl, portfolioPnlPercent, signedPositionDirection } from "../../../../../portfolio/position-metrics";
import { withPurchaseDateCostFx, type PurchaseDateCostFx } from "../../../../../portfolio/cost-fx";
import { listingCurrency, portfolioQuote } from "../../../../../portfolio/valuation-quote";
import { resolvePortfolioTotalsCurrency } from "../../../../../portfolio/totals-currency";
import { listingDividendYield, liveForwardPE, liveTrailingPE } from "../../../../../market-data/quotes/live-valuation";
import { atRegularSessionPrice, regularSessionMarketCapitalization, regularSessionValuationPrice } from "../../../../../market-data/quotes/regular-session-valuation";
import { listingEnterpriseValue, type ListingEnterpriseValue } from "../../../../../market-data/quotes/listing-enterprise-value";
import { formatReportedMoney, REPORTING_CURRENCY_NOT_SOURCED } from "../../../../../utils/reported-money";
import { enterpriseValueCheck, enterpriseValueComputed, fundamentalsCurrency, financialEnterpriseValue, fundamentalsEpsCurrency } from "../../../../../utils/fundamentals";
import { formatCountdown, formatShortDate } from "../../../../../utils/datetime-format";
import { safeExternalUrl } from "../../../../../utils/external-url";
import type { FundBondFacts } from "../../../../../api-client/fund-facts";
import { bondFigures, bondYieldLabel } from "../../../../../market-data/bond-funds";
import { quoteStatsBasisText } from "../../../../../market-data/quotes/export-identity";
import { burnsCash, formatRunwayMonths, type CashRunway, type RunwayEstimate } from "../../../../../utils/cash-runway";
import { listingOwnsSeries } from "../../../../../utils/statement-scope";
import { filedTrailingFreeCashFlow } from "../../../../../time-series/filed-trailing-free-cash-flow";

type CurrencyConverter = (value: number, fromCurrency: string) => number;

const RELATIONSHIP_GRAPH: OverviewFunctionLink = { name: "Relationship Graph", templateId: "relationship-graph-pane" };

// Require about 80% of a trading year for DES's 1Y label, allowing for unmatched holidays and missing sessions.
const MIN_OVERVIEW_BETA_RETURNS = 200;

const LOCAL_BENCHMARKS: Readonly<Record<string, string>> = {
  HKEX: "^HSI", JPX: "^N225", KRX: "^KS11", KOSDAQ: "^KQ11", TWSE: "^TWII",
  SSE: "000001.SS", SZSE: "399001.SZ", NSE: "^NSEI", BSE: "^BSESN",
  ASX: "^AXJO", NZX: "^NZ50", SGX: "^STI", LSE: "^FTSE", XETRA: "^GDAXI", FWB: "^GDAXI",
  EPA: "^FCHI", AMS: "^AEX", BRU: "^BFX", SWX: "^SSMI", VIE: "^ATX", SFB: "^OMX",
  HEL: "^OMXH25", CPH: "^OMXC25", LIS: "^PSI20", TSX: "^GSPTSE", TSXV: "^GSPTSE",
  BMV: "^MXX", B3: "^BVSP",
};

export function overviewBetaRequest(ticker: TickerRecord, financials: TickerFinancials | null) {
  const kind = resolveTickerInstrumentKind(ticker, financials);
  const symbol = ticker.metadata.ticker;
  const venue = canonicalExchange(ticker.metadata.exchange || financials?.quote?.listingExchangeName || financials?.quote?.exchangeName);
  const benchmark = isUsListingExchange(venue) ? DEFAULT_RELATIONSHIP_SECOND_SYMBOL : LOCAL_BENCHMARKS[venue];
  return benchmark && symbol !== benchmark && (kind === "equity" || kind === "fund")
    ? { pair: [symbol, benchmark] as [string, string], range: DEFAULT_RELATIONSHIP_RANGE }
    : null;
}

export function buildOverviewBeta(stats: Pick<RelationshipRegressionStats, "beta" | "sampleSize"> | null, benchmark: string) {
  if (!stats || stats.sampleSize < MIN_OVERVIEW_BETA_RETURNS || !finite(stats.beta)) return null;
  return {
    label: "Beta", value: formatNumber(stats.beta, 3),
    // A narrow column keeps the benchmark at least.
    detail: [relationshipBetaBasis(DEFAULT_RELATIONSHIP_RANGE, benchmark), `vs ${benchmark}`],
    link: { ...RELATIONSHIP_GRAPH, benchmark },
  };
}
export const HOLDERS: OverviewFunctionLink = { name: "Holders", tabId: "holders", templateId: "holders-pane" };
const SHORT_INTEREST: OverviewFunctionLink = { name: "Short Interest", tabId: "short-interest", templateId: "short-interest-pane" };
const EARNINGS: OverviewFunctionLink = { name: "Earnings", templateId: "earnings-calendar-pane" };
const DIVIDENDS: OverviewFunctionLink = { name: "Dividends", tabId: "dividend-yield", templateId: "dividend-yield-pane" };
const CDS: OverviewFunctionLink = { name: "CDS", tabId: "cds", templateId: "cds-pane" };
const FUND_FACTS: OverviewFunctionLink = { name: "Fund Facts", templateId: "sec-etf-pane" };
/** The company's statements: Financials' first view in this pane, otherwise FA. */
export const FINANCIALS: OverviewFunctionLink = { name: "Financials", tabId: "financials", templateId: "financial-analysis-pane" };
const ADR_PAIR: OverviewFunctionLink = { name: "Cross-Listings", tabId: ADR_PAIR_TAB_ID, templateId: ADR_PAIR_TEMPLATE_ID };

/** The latest 5Y CDS level as the CDS views quote it, in bp or points upfront, with its 1W move and its day. */
export function buildOverviewCds(coverage: CdsCoverage | null, language: AppLanguage = getLanguage()): StatField | null {
  if (!coverage?.level) return null;
  const { spreadBp, date, ...quote } = coverage.level;
  const { unit, level, change1w } = quotedLevel({ ...quote, spread5yBp: spreadBp });
  const day = formatDay(date, "no-year");
  const change = formatQuotedMove(unit, change1w);
  const move = change1w == null ? null : language === "zh-CN" ? `${cdsText("1W", language)} ${change}` : `${change} 1W`;
  return { label: "5Y CDS", value: formatQuoted(unit, level), detail: move ? [`${move} · ${day}`, move, day] : [day], link: CDS };
}

/** A bond fund's sponsor figures in a narrow grid: `SEC Yield 4.04% 2026-10-15`. */
const BOND_STAT_LABELS = { secYield: "SEC Yield" } as const;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const finite = (value: number | undefined): value is number => value != null && Number.isFinite(value);

/**
 * A float on another count than the shares outstanding beside it: above them by more than a count read a few days
 * apart explains, or under 1% of them, where a dual-class issuer's float can be one class's count (BRK.B's 1.23M
 * class A float beside 2.13B class B-equivalent shares). Under 1% may also be a free float that small: the two
 * figures cannot tell which, so neither Float nor Short Float, a percent of it, is shown.
 */
const FLOAT_ABOVE_SHARES = 1.05;
const FLOAT_BELOW_SHARES = 0.01;

/** A cross-listed company can report the same shares on several lines. Never infer class counts. */
export function listingCapNote(
  cap: ViewMarketCapitalization | null,
  financials: Pick<TickerFinancials, "quote" | "fundamentals"> | null | undefined,
  hasPeer: boolean,
): string | null {
  if (!hasPeer || !cap || cap.split || cap.computed || cap.otherBasis || cap.provenance.kind !== "quote") return null;
  const quote = financials?.quote;
  const stats = financials?.fundamentals;
  if (!quote || quote.currency !== cap.currency || quote.isDepositaryReceipt || stats?.isDepositaryReceipt
    || stats?.shareBasis === "depositary_receipt" || stats?.commonShareFiguresUnavailable) return null;
  const shares = stats?.sharesOutstanding;
  const price = regularSessionValuationPrice(quote);
  if (!shares || !Number.isSafeInteger(shares) || shares <= 0 || !price || Math.round(price * shares) !== cap.value) return null;
  return tf("Market cap uses this listing’s price of {price} {currency} × {shares} shares. Adding market caps across listings can double-count shares.", {
    price: formatPriceObservation(price), currency: cap.currency, shares: formatNumber(shares, 0),
  });
}

/**
 * Why Float and Short Float are left out beside the shares outstanding, or null when the two counts agree
 * (`FLOAT_ABOVE_SHARES`). Above them, the float is on another basis; under 1% of them, it may be one share class's
 * count or a free float that small, and the note says no more than that.
 */
export function implausibleFloatNote(
  fundamentals: { floatShares?: number; sharesOutstanding?: number } | null | undefined,
): string | null {
  const float = fundamentals?.floatShares;
  const shares = fundamentals?.sharesOutstanding;
  if (!finite(float) || float <= 0 || !finite(shares) || shares <= 0) return null;
  if (float <= shares * FLOAT_ABOVE_SHARES && float >= shares * FLOAT_BELOW_SHARES) return null;
  const lead = `Float and Short Float not shown: the ${formatCompact(float, { locale: getLanguage() })} float is`;
  return float > shares
    ? `${lead} more than the ${formatCompact(shares, { locale: getLanguage() })} shares outstanding, so the two counts are on different bases.`
    : `${lead} under 1% of the ${formatCompact(shares, { locale: getLanguage() })} shares outstanding and may count one share class only.`;
}

/** Whole calendar days from `today` to `date`, both YYYY-MM-DD. */
function daysUntil(date: string, today: string): number {
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

/** "10 Sep 2026" for a calendar date (YYYY-MM-DD), always carrying the 4-digit year. */
function calendarDate(date: string, _today: string): string {
  return formatShortDate(`${date}T00:00:00Z`, { year: "numeric", utc: true });
}

/** "in 49d", then "49d" for a narrow column. */
function daysAhead(days: number, prefix?: string): string[] {
  const lead = prefix ? `${prefix} ` : "";
  const language = getLanguage();
  const chinese = language === "zh-CN" || language === "zh-TW";
  if (days === 0) return [lead + (chinese ? "今天" : "today")];
  return [lead + formatCountdown(days * 86_400_000), `${lead}${days}${chinese ? "天" : "d"}`];
}

/** What the Account column reads names from: the portfolios, the brokers' accounts and their profiles. */
export interface PositionAccountNames {
  portfolios: readonly Portfolio[];
  watchlists?: readonly Watchlist[];
  /** Accounts each broker profile reported, by profile id. */
  brokerAccounts?: Readonly<Record<string, readonly Pick<BrokerAccount, "accountId" | "name">[]>>;
  brokerInstances?: readonly Pick<BrokerInstanceConfig, "id" | "label">[];
}

const NO_ACCOUNT_NAMES: PositionAccountNames = { portfolios: [] };

/**
 * The account a position is held in, by the name the Portfolio pane gives its
 * portfolio ("Aries individual (simulation)"), never the broker's raw account
 * id: a portfolio still named by its id takes the name the broker reports for
 * the account, then the broker profile's.
 */
function positionAccountName(position: TickerPosition, names: PositionAccountNames): string {
  const portfolio = names.portfolios.find((entry) => entry.id === position.portfolio);
  const brokerPortfolio = position.portfolio.startsWith("broker:");
  const accountId = position.brokerAccountId || portfolio?.brokerAccountId
    || (brokerPortfolio ? position.portfolio.split(":").slice(2).join(":") : "");
  const named = (name: string | undefined) => {
    const text = name?.trim();
    return text && text !== accountId && text !== position.portfolio ? text : null;
  };
  if (portfolio?.id === "main" && getLanguage() === "zh-CN" && position.broker === "manual"
    && !accountId && !position.brokerInstanceId) {
    const displayName = collectionDisplayName(portfolio, {
      portfolios: [...names.portfolios],
      watchlists: [...(names.watchlists ?? [])],
    });
    if (displayName !== portfolio.name) return displayName;
  }
  const portfolioName = named(portfolio?.name);
  if (portfolioName) return portfolioName;
  const instanceId = position.brokerInstanceId || portfolio?.brokerInstanceId;
  if (!accountId && !brokerPortfolio && !instanceId) return portfolio?.name.trim() || position.portfolio;
  const accounts = instanceId ? names.brokerAccounts?.[instanceId] ?? [] : [];
  const accountName = named(accounts.find((account) => account.accountId === accountId)?.name);
  if (accountName) return accountName;
  const profileName = named(names.brokerInstances?.find((instance) => instance.id === instanceId)?.label);
  return profileName ?? position.broker;
}

function positionAccountLabel(position: TickerPosition, names: PositionAccountNames): string {
  const suffix = signedPositionDirection(position) < 0 ? " SHORT" : "";
  return `${positionAccountName(position, names)}${suffix}`;
}

/** A runway measure as the grid reads it: `12.0 mo`, or `no burn`. */
function runwayText(estimate: RunwayEstimate): string {
  return estimate.kind === "no-burn" ? "no burn" : formatRunwayMonths(estimate.months, "mo");
}

/**
 * Months of cash for a company that burns it, at the latest quarter's burn
 * with the trailing year's after it and the balance sheet's date where it
 * fits (`12.0 mo qtr to 06-30 · TTM 14.4 mo`). It opens Financials, whose
 * Liquidity rows show the cash and the monthly burn. A company whose
 * trailing operating cash flow is nonnegative or unavailable has no row.
 */
function runwayStat(runway: CashRunway | null | undefined): StatField | null {
  if (!burnsCash(runway)) return null;
  const { periodEnd } = runway;
  const quarter = runway.quarter?.kind === "months" ? runway.quarter : null;
  const trailing = runway.trailing?.kind === "months" ? runway.trailing : null;
  const dates = [formatDay(periodEnd), formatDay(periodEnd, "no-year")];
  if (!quarter) return trailing ? { label: "Runway", value: runwayText(trailing), detail: [...dates.map((date) => `TTM to ${date}`), "TTM"], link: FINANCIALS } : null;
  const ttm = trailing ? ` · TTM ${runwayText(trailing)}` : "";
  return {
    label: "Runway",
    value: runwayText(quarter),
    // "12.0 mo TTM 14.4 mo" would read as one figure: a narrow column keeps "qtr" alone.
    detail: [...dates.map((date) => `qtr to ${date}${ttm}`), `qtr${ttm}`, "qtr"],
    link: FINANCIALS,
  };
}

type OverviewStatements = Pick<TickerFinancials, "annualStatements" | "quarterlyStatements" | "financialCurrency" | "statementScope" | "trailingStatement">;

export function buildOverviewStats({
  quote,
  fundamentals,
  coin,
  financialCurrency,
  statementFinancials,
  quoteCurrency,
  baseCurrency,
  valuationFxRates = new Map(),
  enterpriseValue = listingEnterpriseValue({ quote, fundamentals, profile: undefined }),
  nextEarnings,
  depositaryReceipt = false,
  depositaryPair = null,
  ahPairs = [],
  cedearRatio = null,
  boardLot = null,
  today,
  dividend,
  isNote = false,
  bond = null,
  runway = null,
  trailingEpsYear,
  notMeaningful = {},
}: {
  quote: Quote | undefined;
  fundamentals: TickerFinancials["fundamentals"] | undefined;
  coin?: CryptoMarketAsset | null;
  /** The currency the statements report in, for fundamentals that declare none on a listing that trades in it. */
  financialCurrency?: TickerFinancials["financialCurrency"];
  statementFinancials?: OverviewStatements | null;
  quoteCurrency: string;
  baseCurrency: string;
  toBase: CurrencyConverter;
  valuationFxRates?: ReadonlyMap<string, AppFxRate>;
  enterpriseValue?: ListingEnterpriseValue;
  nextEarnings?: NextEarnings | CalendarReport;
  /** The share count is in depositary receipts, not ordinary shares. */
  depositaryReceipt?: boolean;
  /** The receipt pair the listing is a side of, as Gloom Cloud serves it; `receiptSide` when the listing is the receipt. */
  depositaryPair?: { pair: DepositaryPair; receiptSide: boolean } | null;
  /**
   * Peer share-class lines of a China multi-class issuer (`useAhPair`): A, H,
   * and CEINEX D shares with their spot premium/discount. Each row opens the
   * Cross-Listings tab (or that peer listing's DES).
   */
  ahPairs?: readonly { label: "A Share" | "H Share" | "D Share"; other: string; basis: "H" | "D"; premiumPercent: number | null }[];
  /** A Buenos Aires CEDEAR's ratio in its company's shares, as Gloom Cloud serves it. */
  cedearRatio?: CedearRatio | null;
  /** The shares one lot of the listing trades in, as its exchange states it (an HKEX or SGX line). */
  boardLot?: number | null;
  /** The listing's calendar day, YYYY-MM-DD; dates before it are left out. */
  today?: string;
  /** The history the dividend yield reads (useOverviewDividend): a trailing one is measured from its cash, a forward one stops with it; without it the yield stands. */
  dividend?: OverviewDividendState;
  isNote?: boolean;
  /**
   * A bond fund's SEC yield, yield to worst and duration: its yield is then a
   * distribution yield, not its SEC yield, which follows it with its date.
   */
  bond?: FundBondFacts | null;
  /** Months of cash at the latest balance sheet (utils/cash-runway); shown when the company burns cash. */
  runway?: CashRunway | null;
  /** The fiscal year the trailing EPS is ("FY Mar-26"), when it is a year's a quarter or more old (trailingEpsFiscalYear). */
  trailingEpsYear?: string;
  /** Why a served margin or revenue growth is N/M (servedRatesNotMeaningful): read N/M, as RV and `ticker` read it. */
  notMeaningful?: Partial<Record<ServedRate, string>>;
}): StatField[] {
  const stats: StatField[] = [];
  // Amounts no source names the currency of are bare; the first says so after it, once for all of them.
  let unsourcedSaid = false;
  const reported = (value: number, currency: string | undefined, perShare = false): Pick<StatField, "value" | "detail"> => {
    const text = perShare ? formatReportedMoney(value, currency, true) : formatCompactMoney(value, currency, { locale: getLanguage() });
    if (currency?.trim() || unsourcedSaid || !Number.isFinite(value)) return { value: text };
    unsourcedSaid = true;
    return { value: text, detail: [REPORTING_CURRENCY_NOT_SOURCED, "currency not sourced"] };
  };
  const incomeCurrency = fundamentalsCurrency({ fundamentals, financialCurrency, quote });
  const money = (value: number) => reported(value, incomeCurrency);

  // An index's 0 is volume nobody counts, not a quiet session: no Volume row.
  const quoteVolume = reportedQuoteVolume(quote);
  const volume = quoteVolume ?? coin?.volume24h;
  if (volume != null) {
    // Live figures keep their decimals (12.30M, not 12.3M) so the digits hold still.
    // A coin's volume is the value it traded in its quote currency, written as the chart's volume reads ($47.94B),
    // and the composite's or one exchange's own day, said beside it as its range's is.
    const basis = quoteVolume == null ? "24h" : quoteStatsBasisText(quote, false);
    const currency = quoteVolume == null ? "USD" : quoteVolumeCurrency(quote);
    const value = currency ? formatChartLegendValue(volume, currency, "volume") : formatCompact(volume, { fixedDecimals: true, locale: getLanguage() });
    stats.push({ label: "Volume", value, ...(basis ? { detail: basis } : {}) });
  }
  // Price-derived statistics follow the quote; see live-valuation for when a stored figure is kept.
  // Market cap and EV read in the currency they are reported in, as the revenue and income beside them do, with
  // the base currency's figure after them where it differs and a rate is held: ¥19.46T $123.05B.
  const inBase = (value: number, currency: string): StatField["conversion"] => {
    const from = heldCurrencyUnit(currency);
    if (!from.currency || (from.currency === baseCurrency && from.divisor === 1)) return undefined;
    const cross = appCrossRate(from.currency, baseCurrency, (code) => valuationFxRates.get(code));
    if (!cross) return undefined;
    const rate = cross.rate / from.divisor;
    return { nativeValue: value, nativeCurrency: currency, value: value * rate, currency: baseCurrency, fxRate: rate,
      fxTime: cross.asOf == null ? null : new Date(cross.asOf).toISOString() };
  };
  const convertedText = (conversion: StatField["conversion"]) => conversion
    ? formatCompactMoney(conversion.value, conversion.currency, { fixedDecimals: true, locale: getLanguage() }) : undefined;
  const capitalization = regularSessionMarketCapitalization({ quote, fundamentals })
    ?? (coin?.marketCap == null ? null : { value: coin.marketCap, currency: "USD" });
  if (capitalization) {
    const conversion = inBase(capitalization.value, capitalization.currency);
    stats.push({
      label: "Market Cap",
      value: formatCompactMoney(capitalization.value, capitalization.currency, { fixedDecimals: true, locale: getLanguage() }),
      detail: convertedText(conversion),
      conversion,
    });
  } else {
    // A cap Gloom Cloud withheld says why where it would be: a receipt priced as the company's ordinary shares.
    const withheld = withheldMarketCap(fundamentals);
    if (withheld) stats.push({ label: "Market Cap", value: "—", detail: withheld.gap });
  }
  if (coin?.circulatingSupply != null) stats.push({ label: "Circ Supply", value: formatCompact(coin.circulatingSupply, { locale: getLanguage() }) });
  if (coin?.maxSupply != null) stats.push({ label: "Max Supply", value: formatCompact(coin.maxSupply, { locale: getLanguage() }) });
  if (coin) stats.push({ label: "Rank", value: `#${coin.rank}`, detail: coin.kind === "stablecoin" ? "stablecoins" : ["by market cap", "mkt cap"] });
  // A count read off a 10-K or 10-Q cover says when it was counted; the source's own is undated.
  const counted = (asOf: string | undefined) => (asOf ? { detail: [`as of ${formatDay(asOf)}`, `as of ${formatDay(asOf, "no-year")}`] } : {});
  if (fundamentals?.sharesOutstanding) {
    stats.push({
      label: "Shares Out",
      value: formatCompact(fundamentals.sharesOutstanding, { locale: getLanguage() }),
      // A receipt's count is in receipts, unless its cap was withheld for being on the company's ordinary shares.
      ...(depositaryReceipt
        ? { detail: fundamentals.marketCapUnavailable === "receipt-priced-as-ordinary" ? ["ordinary shares", "ordinaries"] : ["ADR equivalent", "in ADRs"] }
        : counted(fundamentals.sharesOutstandingAsOf)),
    });
  }
  // A float on another count than the shares outstanding is left out, and Short Float with it (implausibleFloatNote).
  const floatShown = !implausibleFloatNote(fundamentals);
  if (finite(fundamentals?.floatShares) && fundamentals.floatShares > 0 && floatShown) {
    stats.push({ label: "Float", value: formatCompact(fundamentals.floatShares, { locale: getLanguage() }), ...counted(fundamentals.floatSharesAsOf) });
  }
  // The shares one lot trades in, which an order on the venue is sized by.
  if (boardLot != null && Number.isSafeInteger(boardLot) && boardLot > 0) {
    stats.push({ label: "Board Lot", value: boardLot.toLocaleString("en-US"), detail: ["shares", "sh"] });
  }
  // A receipt says how many shares it holds and a home line which receipt holds it, both opening ADR vs Home.
  if (depositaryPair) {
    const { pair, receiptSide } = depositaryPair;
    const count = ratioCount(pair.ratio);
    stats.push(receiptSide
      ? { label: "ADR Ratio", value: `1:${count}`, detail: [adrRatioText(pair.ratio, pair.ordinary[0])!, adrRatioShortText(pair.ratio, pair.ordinary[0])!], link: ADR_PAIR }
      : { label: "ADR", value: pair.receipt, detail: [`1 ADR = ${count} of these shares`, `1:${count}`], link: ADR_PAIR });
  }
  // Peer share classes of a China A/H/D issuer with spot discount/premium; each row opens that line's DES.
  for (const peer of ahPairs) {
    const premium = peer.premiumPercent == null ? null : premiumText(peer.premiumPercent);
    stats.push({
      label: peer.label,
      value: peer.other,
      ...(premium ? { detail: [`${peer.basis} ${premium} at spot`, `${peer.basis} ${premium.replace(/ (?:premium|discount|at par)$/, "")}`] } : {}),
      opens: peer.other,
    });
  }
  if (cedearRatio) {
    const receipts = ratioCount(cedearRatio.receipts);
    const shares = ratioCount(cedearRatio.shares);
    stats.push({ label: "CEDEAR Ratio", value: `${receipts}:${shares}`, detail: [cedearRatioText(cedearRatio), `${receipts} per ${shares} sh`] });
  }
  const epsPeriodEnd = fundamentals?.trailingEpsPeriodEnd?.slice(0, 10);
  const incomePeriodEnd = fundamentals?.trailingPeriodEnd?.slice(0, 10);
  const epsPeriodDiffers = !trailingEpsYear
    && !!epsPeriodEnd && ISO_DATE.test(epsPeriodEnd)
    && !!incomePeriodEnd && ISO_DATE.test(incomePeriodEnd)
    && Math.abs(Date.parse(incomePeriodEnd) - Date.parse(epsPeriodEnd)) > 45 * 86_400_000;
  const epsPeriodDetail = epsPeriodDiffers
    ? [`TTM to ${formatDay(epsPeriodEnd!)}`, `to ${formatDay(epsPeriodEnd!)}`, `to ${formatDay(epsPeriodEnd!, "no-year")}`]
    : undefined;
  const trailingPE = liveTrailingPE(quote, fundamentals);
  if (trailingPE != null) {
    const reason = fundamentals?.notMeaningful?.trailingPE;
    stats.push({ label: trailingEpsYear ? `P/E ${trailingEpsYear}` : "P/E (TTM)", value: formatPriceEarnings(trailingPE),
      ...(reason ? { detail: [reason, "basis unavailable"] } : epsPeriodDetail ? { detail: epsPeriodDetail } : {}) });
  }
  // Next fiscal year's consensus, and the year it is for: N/M over a loss, a dash when there is none.
  const forwardPE = liveForwardPE(quote, fundamentals);
  if (forwardPE != null || forwardPEAsked(fundamentals)) {
    const year = forwardFiscalYear(fundamentals?.forwardEpsPeriodEnd);
    stats.push({ label: year ? `Fwd P/E ${year}` : "Fwd P/E", value: formatPriceEarnings(forwardPE) });
  }
  if (fundamentals?.eps != null) {
    const epsField = reported(fundamentals.eps, fundamentalsEpsCurrency({ fundamentals, financialCurrency, quote }), true);
    stats.push({ label: trailingEpsYear ? `EPS ${trailingEpsYear}` : "EPS", ...epsField, ...(!epsField.detail && epsPeriodDetail ? { detail: epsPeriodDetail } : {}) });
  } else if (fundamentals?.notMeaningful?.eps) {
    stats.push({
      label: trailingEpsYear ? `EPS ${trailingEpsYear}` : "EPS",
      value: NOT_MEANINGFUL_TEXT,
      detail: [fundamentals.notMeaningful.eps, "basis unavailable"],
    });
  }
  if (fundamentals?.pegRatio != null) {
    stats.push({ label: "PEG", value: formatPriceEarnings(fundamentals.pegRatio, 2) });
  }
  // A report the payload still lists after its day has passed is not the next one.
  if (today && nextEarnings && ISO_DATE.test(nextEarnings.date) && nextEarnings.date >= today) {
    const timing = nextEarnings.timing?.toUpperCase();
    const status = "dateStatus" in nextEarnings ? reportDateLabel(nextEarnings)
      : nextEarnings.timingSource === "company" ? "confirmed" : "estimated";
    stats.push({
      label: "Earnings",
      value: calendarDate(nextEarnings.date, today),
      detail: [...daysAhead(daysUntil(nextEarnings.date, today), timing).map((text) => `${status} · ${text}`), status],
      keepDetail: true,
      link: EARNINGS,
    });
  }
  // A trailing yield as DVD measures it from the cash history, once that is read.
  const dividendYield = isNote ? null : listingDividendYield(quote, fundamentals, dividend?.actions);
  // A dividend that stopped has no forward yield, and its last ex-date is when it was last paid.
  const lapse = isNote ? null : dividend?.lapse ?? null;
  // A bond fund pays distributions, and its yield on them is not the SEC yield after it.
  const kind = bond ? "Dist" : "Div";
  const notSec = bond ? { detail: ["not SEC yield", "not SEC"] } : {};
  if (fundamentals && lapse) {
    // A monthly payer's history that ends early (MUB's at 2026-09-01) says so, beside the last ex-date it holds.
    stats.push({ label: `Fwd ${kind} Yld`, value: lapseValue(lapse) });
  } else if (fundamentals && dividendYield != null && !dividend?.pending) {
    const basis = fundamentals.dividendYieldBasis;
    const label = basis === "forward" ? `Fwd ${kind} Yld` : basis === "trailing" ? `TTM ${kind} Yld` : `${kind} Yield`;
    // A forward yield over the year's uneven regular payments (HSBC's interims beside its final) says so, as DVD does.
    const uneven = basis === "forward" && fundamentals.dividendRateBasis === "uneven-regular-payments"
      ? { detail: [UNEVEN_REGULAR_PAYMENTS, "uneven interims"] } : {};
    stats.push({ label, value: formatLevelPercent(dividendYield), ...notSec, ...uneven });
  }
  if (bond) {
    // Each dated, as the sponsor publishes it; the narrowest column drops the year.
    for (const figure of bondFigures(bond)) {
      const label = figure.key === "duration"
        ? (bond.duration?.measure === "average" ? "Avg Duration" : "Eff Duration")
        : figure.key === "yieldToWorst"
          ? bondYieldLabel(bond, true)
          : BOND_STAT_LABELS[figure.key];
      const forms = figure.date ? [...new Set([figure.date, figure.date.replace(/\b\d{4}-(\d{2}-\d{2})\b/, "$1")])] : undefined;
      stats.push({ label, value: figure.text, ...(forms ? { detail: forms } : {}), link: FUND_FACTS });
    }
  }
  const exDividendDate = lapse?.lastPaid ?? fundamentals?.exDividendDate;
  const scheduled = scheduledDividend(dividend?.actions, today);
  if (scheduled) {
    for (const [label, day] of [["Ex-Dividend", scheduled.exDate], ["Record date", scheduled.recordDate], ["Next pay", scheduled.payDate]] as const) {
      stats.push({ label, value: calendarDate(day, today ?? day), detail: [SCHEDULED_DIVIDEND, "Scheduled"], keepDetail: true, link: DIVIDENDS });
    }
  } else if (exDividendDate && ISO_DATE.test(exDividendDate)) {
    const days = today ? daysUntil(exDividendDate, today) : -1;
    const now = today ? new Date(`${today}T00:00:00Z`) : undefined;
    const next = days > 0 && !lapse ? forwardDividendNote(exDividendDate, {
      now, declared: readDividendDeclarations(dividend?.actions, now), currency: dividend?.actions?.currency,
    }) : null;
    const short = next?.startsWith("declared ") ? "declared" : next;
    stats.push({
      label: lapse ? (lapse.historyEnds ? "Last Ex" : "Last Paid") : "Ex-Dividend",
      value: calendarDate(exDividendDate, today ?? exDividendDate),
      detail: days < 0 ? undefined : [
        ...(next ? daysAhead(days, next) : []),
        ...(short && short !== next ? daysAhead(days, short) : []),
        ...daysAhead(days),
      ],
      link: DIVIDENDS,
    });
  }
  const revenueValue = fundamentals?.revenue;
  const netIncome = fundamentals?.netIncome;
  const end = fundamentals?.trailingPeriodEnd;
  if (revenueValue != null) {
    const revenue = money(revenueValue);
    const through = end && ISO_DATE.test(end) && !revenue.detail ? [formatDay(end), formatDay(end, "no-year")] : null;
    stats.push({ label: "Revenue", ...revenue, ...(through ? { detail: [`TTM to ${through[0]}`, ...through.map((day) => `to ${day}`)] }
      : !incomeCurrency && !end ? { detail: ["currency and period unsourced", "basis unsourced"] } : {}) });
  }
  if (netIncome != null) {
    const net = money(netIncome);
    const through = end && ISO_DATE.test(end) && !net.detail ? [formatDay(end), formatDay(end, "no-year")] : null;
    stats.push({ label: fundamentals?.netIncomeBasis === "common" ? "Income to Common Shareholders" : "Net Income", ...net,
      ...(through ? { detail: [`TTM to ${through[0]}`, ...through.map((day) => `to ${day}`)] }
        : !incomeCurrency && !end ? { detail: ["currency and period unsourced", "basis unsourced"] } : {}) });
  }
  // Filed cash flows can still be in the reporting currency after the trailing income block was converted.
  const filed = fundamentals?.freeCashFlow == null && statementFinancials && listingOwnsSeries(statementFinancials)
    ? filedTrailingFreeCashFlow(statementFinancials) : null;
  const cashFlow = filed?.value ?? fundamentals?.freeCashFlow;
  if (cashFlow != null) {
    const from = filed ? filed.currency?.trim()
      : (fundamentals?.freeCashFlowCurrency === undefined ? fundamentals?.financialCurrency : fundamentals.freeCashFlowCurrency)?.trim();
    const conversion = fundamentals?.ttmConversion;
    const rate = from && incomeCurrency && from !== incomeCurrency
      ? (conversion?.from === from && fundamentals?.financialCurrency === incomeCurrency
        ? conversion.rate : appCrossRate(from, incomeCurrency, (code) => valuationFxRates.get(code))?.rate)
      : undefined;
    const convert = rate != null && Number.isFinite(rate) && rate > 0;
    const compactMoney = (amount: number, currency?: string) => formatCompactMoney(amount, currency, { locale: getLanguage() });
    const value = convert ? compactMoney(cashFlow * rate, incomeCurrency) : compactMoney(cashFlow, from);
    const through = filed && [formatDay(filed.through), formatDay(filed.through, "no-year")];
    const native = convert ? compactMoney(cashFlow, from) : undefined;
    const detail = !from ? ["currency unknown"] : through
      ? [`TTM to ${through[0]}${native ? ` · ${native}` : ""}`, ...through.map((day) => `to ${day}`)]
      : native ? [native] : undefined;
    stats.push({ label: "FCF", value, detail });
  }
  const runwayField = runwayStat(runway);
  if (runwayField) stats.push(runwayField);
  // A margin over revenue at or below zero, and growth off it, read N/M in N/M's own colour, never a sign's.
  const notMeaningfulStat = (label: string): StatField => ({ label, value: NOT_MEANINGFUL_TEXT, valueColor: notMeaningfulColor() });
  const margin = (label: string, value: number | typeof NOT_MEANINGFUL | undefined) => {
    if (value == null) return;
    stats.push(value === NOT_MEANINGFUL ? notMeaningfulStat(label)
      : { label, value: formatLevelPercent(value) });
  };
  const operatingMargin = fundamentals?.operatingMargin;
  margin("Op Margin", operatingMargin != null && notMeaningful.operatingMargin ? NOT_MEANINGFUL : operatingMargin);
  const profitMargin = revenueValue != null
    ? revenueMargin(netIncome, revenueValue)
    : finite(fundamentals?.profitMargin) ? fundamentals.profitMargin : undefined;
  margin("Profit Marg", profitMargin);
  if (fundamentals?.revenueGrowth != null) {
    stats.push(notMeaningful.revenueGrowth ? notMeaningfulStat("Rev Growth") : {
      label: "Rev Growth",
      value: formatPercent(fundamentals.revenueGrowth),
      valueColor: priceColor(fundamentals.revenueGrowth),
    });
  }
  // At the regular session price, as the market cap above it is, with the check moved beside it.
  const priced = atRegularSessionPrice({ quote, fundamentals }).fundamentals;
  // At or below zero, N/M as a P/E over a loss reads, with why in the space a stat has; valuation gives the full reason.
  if (enterpriseValue.kind === "not-meaningful") {
    // A bank's deposits and an insurer's float are funding, not debt (withFinancialEnterpriseValue);
    // any other's cash exceeds the rest.
    const financial = financialEnterpriseValue(priced);
    stats.push({ label: "EV", value: formatPriceEarnings(NOT_MEANINGFUL),
      detail: financial ? financial.replace(/^n\/m /, "") : ["cash > cap + debt", "cash > cap"] });
  } else if (enterpriseValue.kind === "value") {
    // Market cap + debt - cash (+ minority interest) where the provider's is more than 5% from it, as every view
    // shows it; the notice under the pane gives its inputs where the provider's is far off (enterpriseValueGapIsLarge).
    const check = enterpriseValueCheck(priced);
    const minority = (check?.minorityAndPreferred ?? 0) > 0 ? " + minority" : "";
    const leases = enterpriseValue.bridge?.leases ?? check?.leases ?? 0;
    const computedDetail = leases > 0 ? "computed" : [`cap + debt - cash${minority}`, "computed"];
    // An insurer's: its investment book is not netted as cash.
    const reached = enterpriseValue.basis === "computed" || enterpriseValueComputed(priced)
      ? computedDetail
      : check?.investmentsKept ? ["investments in", "inv. in"] : undefined;
    const conversion = inBase(enterpriseValue.value, enterpriseValue.currency);
    const converted = convertedText(conversion);
    // The base currency's figure first, as Market Cap's beside it, then how it was reached: GOOGL for a EUR reader
    // read "$3.51T computed" with no EUR figure. Every form keeps the figure, so the rate note stays with it, and
    // "calc." keeps both in a 1280 px report's column.
    const reachedForms = typeof reached === "string" ? [reached] : reached ?? [];
    const besideBase = reachedForms.at(-1) === "computed" ? [...reachedForms, "calc."] : reachedForms;
    const detail = converted && besideBase.length
      ? [...besideBase.map((form) => `${converted}${form.includes(" ") ? " ·" : ""} ${form}`), converted]
      : converted ?? reached;
    stats.push({
      label: "EV",
      value: formatCompactMoney(enterpriseValue.value, enterpriseValue.currency, { locale: getLanguage() }),
      detail,
      conversion,
    });
  } else if (fundamentals?.unavailableFields?.includes("enterpriseValue")) {
    stats.push({ label: "EV", value: MISSING_VALUE });
  }
  if (finite(fundamentals?.shortPercentOfFloat) && floatShown) {
    stats.push({
      label: "Short Float",
      value: formatLevelPercent(fundamentals.shortPercentOfFloat),
      detail: finite(fundamentals.shortRatio) ? `${formatNumber(fundamentals.shortRatio, 1)}d to cover` : undefined,
      link: SHORT_INTEREST,
    });
  }
  if (finite(fundamentals?.institutionPercentHeld)) {
    stats.push({ label: "Inst Own", value: formatLevelPercent(fundamentals.institutionPercentHeld), link: HOLDERS });
  }
  if (finite(fundamentals?.insiderPercentHeld)) {
    stats.push({ label: "Insider Own", value: formatLevelPercent(fundamentals.insiderPercentHeld), link: HOLDERS });
  }

  return stats;
}

/** Who the company is: instrument type, classification, head count, site and identifiers. */
export function buildProfileFields({
  instrumentType,
  sector,
  industry,
  profile,
  isin,
}: {
  instrumentType?: string;
  sector?: string;
  industry?: string;
  profile?: CompanyProfile;
  isin?: string;
}): StatField[] {
  const fields: StatField[] = [];
  if (instrumentType) fields.push({ label: "Type", value: instrumentType });
  if (sector) fields.push({ label: "Sector", value: sector });
  if (industry) fields.push({ label: "Industry", value: industry });
  if (finite(profile?.employees) && profile.employees > 0) {
    fields.push({ label: "Employees", value: formatNumber(profile.employees, 0) });
  }
  const fiscalMonth = MONTHS[Number(/^(\d{2})-\d{2}$/.exec(profile?.fiscalYearEnd ?? "")?.[1]) - 1];
  if (fiscalMonth) fields.push({ label: "FY End", value: fiscalMonth });
  if (profile?.sic) fields.push({ label: "SIC", value: profile.sic, detail: profile.sicDescription, clipDetail: true });
  const website = profile?.website ? safeExternalUrl(profile.website) : null;
  if (website) {
    fields.push({ label: "Website", value: new URL(website).hostname.replace(/^www\./, ""), url: website });
  }
  if (isin) fields.push({ label: "ISIN", value: isin });
  return fields;
}

/** The cells Avg and Mark take in a positions table with no room for the whole prices. */
const COMPACT_PRICE_WIDTH = 9;

/** Shares count in 股 and fund units in 份. An unknown type, or a saved one the quote contradicts, keeps " sh". */
function positionCountUnit(ticker: TickerRecord, quote: Quote | undefined): string {
  if (getLanguage() !== "zh-CN") return " sh";
  const kind = resolveTickerInstrumentKind(ticker, { quote });
  const types = [ticker.metadata.assetCategory, quote?.instrumentType].filter((type) => type?.trim());
  if (!types.length || types.some((type) => classifyInstrumentType(type) !== kind)) return " sh";
  if (kind === "fund") return scopedText("overview:", "fund units");
  return kind === "equity" ? scopedText("overview:", "shares") : " sh";
}

export function buildPositionRows({
  ticker,
  quote: candidate,
  baseCurrency,
  convert,
  purchaseDateFx,
  accountNames = NO_ACCOUNT_NAMES,
}: {
  ticker: TickerRecord;
  quote: Quote | undefined;
  baseCurrency: string;
  convert: (value: number, from: string, into: string) => number;
  purchaseDateFx?: ReadonlyMap<string, PurchaseDateCostFx>;
  accountNames?: PositionAccountNames;
}): PositionTableRow[] {
  const portfolios = new Map(accountNames.portfolios?.map((portfolio) => [portfolio.id, portfolio]));
  return ticker.metadata.positions.filter((position) => position.shares !== 0).map((lot) => {
    const currency = resolvePortfolioTotalsCurrency(portfolios.get(lot.portfolio), baseCurrency);
    const quote = portfolioQuote(ticker, candidate, lot.portfolio);
    const quoteCurrency = listingCurrency(ticker, quote);
    const single = { ...ticker, metadata: { ...ticker.metadata, positions: [lot] } };
    const rates = purchaseDateFx?.get(currency);
    const valued = rates ? withPurchaseDateCostFx([single], rates, currency)[0]! : single;
    const position = valued.metadata.positions[0]!;
    const toPortfolio = (value: number, from: string) => convert(value, from, currency);
    const positionCurrency = getPortfolioPositionMetrics(
      valued, undefined, quoteCurrency, undefined, quote,
    ).positionCurrency;
    const metrics = getPortfolioPositionMetrics(
      valued,
      undefined,
      quoteCurrency,
      { currency, convert: toPortfolio },
      quote,
    );
    const activeQuote = getPortfolioQuoteDisplay(metrics, quote);
    const currentPrice = activeQuote?.price ?? null;
    const finiteValue = (value: number | null): number | null => value != null && Number.isFinite(value) ? value : null;
    const costBasisBase = finiteValue(metrics.totalCost);
    const hasBrokerMark = metrics.brokerMarkPrice != null && Number.isFinite(metrics.brokerMarkPrice);
    const fallbackMarkPrice = currentPrice ?? (hasBrokerMark ? position.markPrice : undefined);
    const fallbackMarkCurrency = currentPrice != null ? quoteCurrency : positionCurrency;
    const marketValueBase = resolvePortfolioMarketValue(metrics, currentPrice != null ? toPortfolio(currentPrice, quoteCurrency) : null)?.gross ?? null;
    const selectedPnl = resolvePortfolioPositionPnl(metrics,
      currentPrice != null ? toPortfolio(currentPrice, quoteCurrency) : null);
    const pnlValue = selectedPnl.value;
    const percent = portfolioPnlPercent(pnlValue, costBasisBase != null ? Math.abs(costBasisBase) : Number.NaN);
    const returnPercent = percent === null ? MISSING_VALUE : formatPercentRaw(percent);
    const unit = metrics.priceBasis === "percent-of-par" ? "" : ticker.metadata.assetCategory === "BOND" ? " units"
      : metrics.multiplierHint > 1 ? " ct" : positionCountUnit(ticker, quote);
    // Avg and Mark sit side by side, so both keep the currency's minor unit ($118.40 beside $224.36), whole as the
    // header prints the price (NGN1,323.00) unless fitted to `maxWidth`.
    const prices = (maxWidth: number | undefined) => ({
      avg: positionCurrency ? formatMarketCostWithCurrency(position.avgCost, positionCurrency, withCurrencyMinorDigits({
        assetCategory: ticker.metadata.assetCategory,
        multiplier: position.multiplier,
        priceBasis: metrics.priceBasis,
        maxWidth,
      }, positionCurrency)) : MISSING_VALUE,
      mark: fallbackMarkCurrency && fallbackMarkPrice != null && Number.isFinite(fallbackMarkPrice)
        ? formatMarketPriceWithCurrency(fallbackMarkPrice, fallbackMarkCurrency, withCurrencyMinorDigits({
            assetCategory: ticker.metadata.assetCategory,
            multiplier: position.multiplier,
            priceBasis: currentPrice != null ? quote?.priceBasis : metrics.priceBasis,
            maxWidth,
          }, fallbackMarkCurrency))
        : MISSING_VALUE,
    });

    return {
      account: positionAccountLabel(position, accountNames),
      qty: `${formatMarketQuantity(metrics.totalShares, { assetCategory: ticker.metadata.assetCategory, multiplier: position.multiplier, priceBasis: metrics.priceBasis, quantityCurrency: positionCurrency, maxWidth: metrics.priceBasis === "percent-of-par" ? 11 : undefined })}${unit}`,
      quantityUnit: metrics.priceBasis === "percent-of-par" ? "face" : undefined,
      ...prices(undefined),
      // Fitted to nine cells for a table with no room for the whole prices.
      compact: prices(COMPACT_PRICE_WIDTH),
      cost: costBasisBase != null ? formatCurrency(costBasisBase, currency) : MISSING_VALUE,
      value: marketValueBase != null ? formatCurrency(marketValueBase, currency) : MISSING_VALUE,
      pnl: pnlValue != null ? `${pnlValue >= 0 ? "+" : ""}${formatCurrency(pnlValue, currency)}` : MISSING_VALUE,
      ret: returnPercent,
      pnlValue,
      pnlBasis: selectedPnl.basis,
    };
  });
}

/** A comparison that can be checked in Statements. Do not jump a missing year,
 * join different reporting currencies or infer a currency from the trading venue. */
export function annualRevenueMove(statements: TickerFinancials["annualStatements"]) {
  const [last, before] = [...statements].sort((a, b) => b.date.localeCompare(a.date));
  if (!last || !before || !last.currency || last.currency !== before.currency || last.statementScope !== before.statementScope
    || last.unavailableFields?.includes("totalRevenue") || before.unavailableFields?.includes("totalRevenue")) return null;
  const days = (Date.parse(last.date) - Date.parse(before.date)) / 86_400_000;
  const current = last.totalRevenue;
  const prior = before.totalRevenue;
  if (!(days >= 350 && days <= 380) || current == null || prior == null || !Number.isFinite(current)
    || !Number.isFinite(prior) || current < 0 || prior <= 0) return null;
  const change = (current - prior) / prior * 100;
  if (!Number.isFinite(change) || Math.abs(change) < 0.05) return null;
  return { current, prior, change, from: before.date, to: last.date, currency: last.currency };
}
