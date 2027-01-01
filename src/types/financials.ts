import type { CompanyFrom } from "./company-from";
import type { PerpBoardRow } from "../api-client/perps";
import type { PriceBasis } from "./instrument";

export type MarketState = "PRE" | "REGULAR" | "POST" | "PREPRE" | "POSTPOST" | "CLOSED";
export type SessionConfidence = "explicit" | "derived" | "unknown";
export type QuoteDataSource = "live" | "delayed" | "snapshot";
export type QuoteDelivery = "stream" | "poll";

/** Exchange regular sessions for an index quote (epoch ms). */
export interface QuoteIndexSession {
  timeZone: string;
  /** Active or next upcoming regular session. */
  current: { start: number; end: number };
  /** Recent regular sessions, oldest first. */
  regular: Array<{ start: number; end: number }>;
}

export interface QuoteFieldProvenance {
  providerId: string;
  dataSource?: QuoteDataSource;
}

export interface QuoteProvenance {
  price?: QuoteFieldProvenance;
  /** Price source's book time when the displayed bid and ask use a different clock. Null means no source book. */
  priceBookTime?: number | null;
  session?: QuoteFieldProvenance;
  listing?: QuoteFieldProvenance;
  routing?: QuoteFieldProvenance;
  descriptive?: QuoteFieldProvenance;
  fields?: Record<string, QuoteFieldProvenance>;
  rejectedPriceProviders?: string[];
}

/** Inactive/delisted US security record (New York trading dates `YYYY-MM-DD`). */
export interface ListingDelisting {
  status: "delisted" | "inactive";
  lastTradeDate: string;
  historyStart: string;
}

/** Exchange withdrawal/privatization notice when no source prices the listing anymore. */
export interface ListingWithdrawal {
  on: string | null;
  reason: string | null;
}

/** Static listing facts from a quote observation, without an investable price. */
export interface QuoteMetadataSource {
  providerId?: string;
  lastUpdated?: number;
  stale?: boolean;
  provenance?: QuoteProvenance;
}

export interface QuoteMetadata {
  symbol: string;
  currency?: string;
  instrumentType?: string;
  listingExchangeName?: string;
  source: QuoteMetadataSource;
  /** Overrides only when a missing field was supplied by another observation. */
  fieldSources?: Partial<Record<"currency" | "instrumentType", QuoteMetadataSource>>;
}

/** Share count basis when established by Gloom Cloud. */
export type ShareBasis = "depositary_receipt" | "ordinary";

/** Link between a US depositary receipt (`receipt`) and its underlying ordinary listings (`ordinary`, home line first) at `ratio` ordinary shares per receipt. */
export interface DepositaryPair {
  receipt: string;
  ratio: number;
  ordinary: string[];
}

/** BYMA CEDEAR conversion ratio (`receipts` CEDEARs = `shares` of `underlying`). */
export interface CedearRatio {
  listing: string;
  receipts: number;
  shares: number;
  company: string;
  underlying: string;
  listedAt: string;
}

interface DepositaryReceiptFacts {
  isDepositaryReceipt?: boolean;
  adrRatio?: number;
  depositaryPair?: DepositaryPair;
  cedearRatio?: CedearRatio;
}

/** Same-session split adjustment applied to `Quote.previousClose`. */
export interface QuoteSessionSplit {
  exDate: string;
  priceFactor: number;
  sourcePreviousClose: number;
}

export interface Quote extends DepositaryReceiptFacts {
  /** Applies to this price observation; a stored position cannot supply it. */
  priceBasis?: PriceBasis;
  /** Daily fund net asset value; independent of the units used to format its price. */
  priceObservation?: "nav";
  futuresPriceKind?: "settlement" | "last-trade";
  symbol: string;
  /** Provider-reported security type, independent of the company profile. */
  instrumentType?: string;
  providerId?: string;
  price: number;
  currency: string;
  /** Source units per `currency` unit when the venue quotes a sub-unit, such as 100 for a London line in pence. */
  providerPriceDivisor?: number;
  change: number;
  changePercent: number;
  /** Non-previousClose change baseline: `"24h"` (rolling crypto) or `"none"` (no valid reference). */
  changeBasis?: "24h" | "none";
  previousClose?: number;
  /** Present when a same-session split adjusted `previousClose` by `priceFactor` onto the current share basis. */
  sessionSplit?: QuoteSessionSplit;
  /** Exchange-local date of `previousClose`, resolved from daily closes when calendar dating is unavailable. */
  previousCloseDate?: string;
  /** Present when `previousClose` was repaired from settled daily history rather than the raw quote snapshot. */
  previousCloseSource?: "history";
  /** True for thin listings whose `previousClose` session date cannot be established (`PreviousCloseDates`). */
  previousCloseUndated?: boolean;
  /** Nominal venue price for an untraded session (`session` date and latest traded bar date `lastTraded`, while `lastUpdated` stays last print). */
  nominalPrice?: { session: string; lastTraded: string | null };
  /** Official close of a completed regular session, in this quote's currency. */
  regularClose?: number;
  /** Exchange-local date of regularClose; separate from the daily previous-close reference. */
  regularCloseSessionDate?: string;
  /** Move of that completed regular session from the one before it, in this quote's currency; set and cleared together with regularClose. */
  regularChange?: number;
  regularChangePercent?: number;
  /** Provider's exchange-local session date for the daily quote reference. */
  changeSessionDate?: string;
  /** Range from the listing's settled regular-session daily bar. */
  dayRangeBasis?: "daily-bar";
  /** Date belonging to both range endpoints, not to the last price; null after reconciliation if unknown. */
  dayRangeSessionDate?: string | null;
  high52w?: number;
  low52w?: number;
  /** Set when 52-week range fell back to stored daily bars because the provider range was unusable. */
  yearRangeBasis?: "daily-bars";
  /** Crypto day-range/volume scope: multi-exchange `"composite"` or single `"exchange"`. */
  statsBasis?: "composite" | "exchange";
  /** True when the composite day range was widened to include `priceVenue`'s price. */
  rangeWidened?: boolean;
  /** Fallback price from the latest stored daily bar (`session` exchange-local date) when no live quote exists. */
  dailyClose?: { session: string };
  marketCap?: number;
  volume?: number;
  name?: string;
  lastUpdated: number;
  receivedAt?: number;
  /** Upstream fetch epoch ms (preserved on cached copies so stale cache can be distinguished from a stalled feed). */
  retrievedAt?: number;
  delivery?: QuoteDelivery;
  stale?: boolean;
  /** FX fallback bar used when spot prints stalled; `lastUpdated` is bar end. */
  intradayBar?: QuoteIntradayBar;
  /** Reason a stale FX quote stands. */
  staleReason?: string;
  delisting?: ListingDelisting;
  exchangeName?: string;
  fullExchangeName?: string;
  listingExchangeName?: string;
  listingExchangeFullName?: string;
  /** Actual pricing venue when different from the requested listing venue (e.g., KOSDAQ quoted for a KRX code). */
  tradingExchangeName?: string;
  routingExchangeName?: string;
  routingExchangeFullName?: string;
  marketState?: MarketState;
  sessionConfidence?: SessionConfidence;
  indexSession?: QuoteIndexSession;
  preMarketPrice?: number;
  preMarketChange?: number;
  preMarketChangePercent?: number;
  postMarketPrice?: number;
  postMarketChange?: number;
  postMarketChangePercent?: number;
  /** In PRE/POST, false indicates no extended trade has printed yet (extended fields carry forward regular close). */
  extendedSessionPrint?: boolean;
  /** US overnight session (20:00-04:00 ET) price while exchange `marketState` is closed; regular close/change/range stay intact. */
  overnightPrice?: number;
  overnightChange?: number;
  overnightChangePercent?: number;
  overnightPriceKind?: "trade" | "mark";
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
  /** Book quote timestamp (epoch ms), kept separate from `lastUpdated`/`lastTradeTime` (`formatQuoteBookTime`). */
  bidAskTime?: number;
  open?: number;
  high?: number;
  low?: number;
  mark?: number;
  /** Executed trade, separate from a midpoint or indicative mark. */
  lastTradePrice?: number;
  lastTradeTime?: number;
  provenance?: QuoteProvenance;
  dataSource?: QuoteDataSource;
  /** Single spot exchange backing a crypto quote (`quoteSourceName`); absent on multi-exchange composites. */
  priceVenue?: string;
  /** Full perpetual contract snapshot (funding, open interest, premium) bundled with its quote. */
  perpetual?: PerpBoardRow;
}

/** A bar a quote's price is the close of: its start (epoch ms) and its length in minutes. */
export interface QuoteIntradayBar {
  start: number;
  minutes: number;
}

export interface QuoteContribution extends Quote {
  providerId: string;
}

export type QuoteContributionMap = Record<string, QuoteContribution>;

/** How a fundamentals block's trailing figures were converted from the currency the company reports in. */
export interface TtmConversion {
  /** The reporting currency the figures were converted from. */
  from: string;
  /** Units of `financialCurrency` per unit of `from` for revenue, income and cash flow; absent when not measured. */
  rate?: number;
  /** YYYY-MM-DD the converted figures were fetched; once the app converts them again at its own rate (ttmAtAppRate), the ISO time of that rate. */
  asOf?: string;
  /** EPS is converted at the rate of each report date, so a P/E on it divides a spot price by EPS at older rates. */
  eps?: "report_date";
}

/**
 * Reconciliation of provider EV against `marketCap + totalDebt + leases + minorityAndPreferred - cash`:
 * `matches` (<=5%), `differs` (0.7x-1.5x, labeled as provider's), `withdrawn` (outside band, EV omitted),
 * `unchecked` (missing balance sheet or `minorityUnreported`), `computed` (insurers/holding cos keeping investments),
 * `not-meaningful` (<=0, rendered N/M with `reason`).
 */
export interface EnterpriseValueCheck {
  status: "matches" | "differs" | "withdrawn" | "unchecked" | "computed" | "not-meaningful";
  source?: number;
  currency?: string;
  marketCap?: number;
  totalDebt?: number;
  leases?: number;
  cash?: number;
  balanceSheetDate?: string;
  /** `marketCap + totalDebt + leases - cash`. */
  computed?: number;
  /** Positive minority interest and preferred equity added to `computed` (`bridgeEnterpriseValue`). */
  minorityAndPreferred?: number;
  minorityFiled?: true;
  /** Prior-sheet minority interest explaining the gap on an `unchecked` check. */
  minorityUnreported?: { balanceSheetDate: string; value: number };
  /** True when `cash` excludes an insurer/holding company's investment book. */
  investmentsKept?: true;
  reason?: string;
  /** FX rate (`currency` per `from`) used to convert balance-sheet lines to market-cap currency. */
  fx?: { from: string; rate: number };
  convertedFrom?: string;
  /** True when provider EV was withdrawn for double-converting FX. */
  convertedTwice?: true;
}

/** How a trailing P/E converts the EPS it divides by, when that EPS is in another currency than the price. */
export interface TrailingPEConversion {
  /** The currency of the trailing EPS. */
  from: string;
  /** Units of the quote's (major) currency per unit of `from`. */
  rate: number;
}

/** How a share count and market cap were put on the basis after a split. */
export interface SplitShareBasis {
  /** The split's ex-date, YYYY-MM-DD. */
  exDate: string;
  /** What a price from before the split is multiplied by: 15 for a 1-for-15 reverse split, 0.1 for a 10-for-1 split. */
  priceFactor: number;
  /** `filing`: the count a filing reported as of `reportedAsOf`, moved by the split, the cap that count times the price. */
  method: "filing" | "provider_cap";
  reportedShares: number;
  reportedAsOf?: string;
  /** The provider's market cap the shown one replaced. */
  providerMarketCap?: number;
}

export interface Fundamentals extends DepositaryReceiptFacts {
  /** Common-share figures do not apply to this listing, including those in older cached statements. */
  commonShareFiguresUnavailable?: true;
  /** Every share count here is on this basis, the basis of the listing's price and market cap; absent when unproven. */
  shareBasis?: ShareBasis;
  /** On a receipt, the ordinary shares behind `sharesOutstanding`. */
  underlyingOrdinaryShares?: number;
  source?: "gloom";
  fetchedAt?: string;
  stale?: boolean;
  /** Currency of the trailing revenue, income, cash flows and EPS (EPS unless `epsCurrency` says otherwise); may differ from the listing and the statements. */
  financialCurrency?: string;
  /** Set when the trailing figures were converted from the reporting currency into `financialCurrency`. */
  ttmConversion?: TtmConversion;
  /** Set when the trailing EPS is in another currency than `financialCurrency`: the listing's, converted from the reporting currency at each report date's rate. */
  epsCurrency?: string;
  /** Set when `trailingPE` divides the price by the trailing EPS converted from another currency. */
  trailingPEConversion?: TrailingPEConversion;
  /** Derivation source when Gloom Cloud replaced provider trailing EPS (`statements`, `home`, or `cpo`). */
  trailingEpsBasis?: "statements" | "home" | "cpo";
  /** Period end (`YYYY-MM-DD`) of the trailing figures, when supplied. */
  trailingPeriodEnd?: string;
  /** Set when the trailing net income is the amount available to common shareholders. */
  netIncomeBasis?: "common";
  /** Provider-reported issuer market cap; `marketCapCurrency` identifies its units when known. */
  marketCap?: number;
  marketCapCurrency?: string;
  trailingPE?: number;
  /** Price over next fiscal year's positive consensus EPS. */
  forwardPE?: number;
  /** Next fiscal year consensus EPS in the listing's price currency (may be negative while `forwardPE` is omitted). */
  forwardEps?: number;
  forwardEpsCurrency?: string;
  /** Fiscal year end (`YYYY-MM-DD`) for `forwardEps`, or `null` if unavailable/pre-split. */
  forwardEpsPeriodEnd?: string | null;
  forwardEpsObservedAt?: string;
  pegRatio?: number;
  enterpriseValue?: number;
  enterpriseToRevenue?: number;
  enterpriseValueCheck?: EnterpriseValueCheck;
  /** Explicit provider retractions; omitted fields alone remain eligible for fallback. */
  unavailableFields?: Array<"enterpriseValue" | "enterpriseToRevenue" | "marketCap">;
  /** Set when `marketCap` was retracted because the provider multiplied receipt price by ordinary shares without a ratio. */
  marketCapUnavailable?: "receipt-priced-as-ordinary";
  operatingCashFlow?: number;
  freeCashFlow?: number;
  freeCashFlowCurrency?: string | null;
  dividendYield?: number;
  dividendYieldBasis?: "forward" | "trailing";
  dividendYieldSource?: "gloom";
  /** Annual dividend per share in major listing currency matching `dividendYieldBasis` for live-quote repricing. */
  dividendRate?: number;
  /** `"uneven-regular-payments"` when forward `dividendRate` sums trailing regular payments instead of annualizing the latest. */
  dividendRateBasis?: "uneven-regular-payments";
  revenue?: number;
  netIncome?: number;
  eps?: number;
  /** `"filed-quarters"` when `eps`/`trailingPE` derive from the last 4 filed quarters (`trailingEpsPeriodEnd`), else `"served"`. */
  trailingEpsSource?: "filed-quarters" | "served";
  trailingEpsPeriodEnd?: string;
  scopedEarnings?: { eps: number; currency: string; periodEnd: string; epsAvailableAt: string; priced: boolean } | null;
  /** Reasons withdrawn valuation multiples (and bad trailing EPS) render as N/M (`utils/share-multiples`). */
  notMeaningful?: Partial<Record<"trailingPE" | "forwardPE" | "pegRatio" | "eps", string>>;
  operatingMargin?: number;
  profitMargin?: number;
  revenueGrowth?: number;
  return1Y?: number;
  return3Y?: number;
  lastQuarterGrowth?: number;
  sharesOutstanding?: number;
  /** Set when a recent split put `sharesOutstanding` and `marketCap` on the basis the listing trades on. */
  splitShareBasis?: SplitShareBasis;
  /** YYYY-MM-DD `sharesOutstanding` was counted, when it is a 10-K or 10-Q cover count; a source's own count is undated. */
  sharesOutstandingAsOf?: string;
  /** Free float: shares outstanding less insider and strategic holdings, never above `sharesOutstanding`. */
  floatShares?: number;
  /** YYYY-MM-DD `floatShares` was counted, when it is a dated count itself (held at a cover count); a source's own float is undated. */
  floatSharesAsOf?: string;
  beta?: number;
  /** Shares short at the latest FINRA settlement, the one `SI` and `SIW` show; dated by `shortInterestDate`. */
  sharesShort?: number;
  /** `sharesShort` over `floatShares`, as a fraction (0.0127 for 1.27%). */
  shortPercentOfFloat?: number;
  /** Days to cover as FINRA states it for the settlement: shares short over the period's average daily volume. */
  shortRatio?: number;
  /** The settlement date (YYYY-MM-DD) of `sharesShort`, `shortPercentOfFloat` and `shortRatio`. */
  shortInterestDate?: string;
  /** Fractions of shares outstanding. */
  insiderPercentHeld?: number;
  institutionPercentHeld?: number;
  /** The latest ex-dividend date (YYYY-MM-DD) while the dividend is being paid. */
  exDividendDate?: string;
}

type HolderOwnerType = "institution" | "fund" | "direct" | "insider";

export interface HolderPercentBasis {
  asOf: string;
  sharesOutstanding: number;
  shareBasis: ShareBasis;
  filingUrl: string;
}

export interface HolderRecord {
  providerId?: string;
  ownerType: HolderOwnerType;
  name: string;
  /** The 13F filer's CIK, on a row from the SEC 13F holder index. */
  cik?: string;
  reportDate?: string;
  shares?: number;
  value?: number;
  /** The stake as a fraction of the shares outstanding: 0.0519 is 5.19%. */
  percentHeld?: number;
  /** Filed share count for the position's date and security. */
  percentHeldBasis?: HolderPercentBasis;
  changeShares?: number;
  /** The quarter's change as a fraction of the prior position: 1.086 is +108.6%, -0.6 is -60%. */
  changePercent?: number;
  /** Set when the position's filing ties it to the receipts or to the ordinary shares. */
  shareBasis?: ShareBasis;
}

interface HolderSummary {
  insidersPercentHeld?: number;
  institutionsPercentHeld?: number;
  institutionsFloatPercentHeld?: number;
  institutionsCount?: number;
}

export interface HolderData extends DepositaryReceiptFacts {
  providerId?: string;
  symbol: string;
  name?: string;
  /** The listing's price currency. */
  currency?: string;
  /** The currency of `value`, which can differ from the listing's (USD on a London line priced from 13F filings). */
  valueCurrency?: string;
  /** Reported shares times the latest price, or times the price at the report date. */
  valueBasis?: "latest_price" | "period_end_price";
  /** Set when every row is on one basis. */
  shareBasis?: ShareBasis;
  exchange?: string;
  asOf?: string;
  summary?: HolderSummary;
  holders: HolderRecord[];
  /** By 13F quarter end, the issuer's filed share count a stake that quarter is read on. */
  percentHeldBases?: Record<string, HolderPercentBasis>;
  /** The company's home line the data is read from, when not the listing asked (a receipt, a foreign line). */
  companyFrom?: CompanyFrom;
}

interface AnalystPriceTarget {
  high?: number;
  median?: number;
  low?: number;
  average?: number;
  current?: number;
  currency?: string;
}

interface AnalystRecommendationTrend {
  period: string;
  strongBuy?: number;
  buy?: number;
  hold?: number;
  sell?: number;
  strongSell?: number;
}

/** Why a firm took an action, as public news coverage of it quotes the firm, word for word. */
export interface AnalystRatingReason {
  /** One line from the article, as it prints it. */
  text: string;
  /** The article. */
  url: string;
  /** Its publisher, when known. */
  source?: string;
  /** ISO time the article was published. */
  publishedAt?: string;
}

export interface AnalystRatingRecord {
  date: string;
  firm: string;
  action?: string;
  current?: string;
  prior?: string;
  currentPriceTarget?: number;
  priorPriceTarget?: number;
  /** Absent when no coverage of the action gives a reason. */
  reason?: AnalystRatingReason;
}

export interface AnalystEstimateRecord {
  epsBasis?: "gaap" | "adjusted" | "unknown";
  date: string;
  period: string;
  /** Explicit currency for these estimates; independent of the listing currency. */
  currency?: string;
  analysts?: number;
  average?: number;
  low?: number;
  high?: number;
  yearAgo?: number;
  growth?: number;
}

export interface AnalystResearchData {
  providerId?: string;
  fetchedAt?: string;
  stale?: boolean;
  symbol: string;
  name?: string;
  currency?: string;
  exchange?: string;
  micCode?: string;
  exchangeTimezone?: string;
  priceTarget?: AnalystPriceTarget;
  recommendationRating?: number;
  recommendations: AnalystRecommendationTrend[];
  ratings: AnalystRatingRecord[];
  earningsEstimates: AnalystEstimateRecord[];
  revenueEstimates: AnalystEstimateRecord[];
}

export interface DividendNoticeSource {
  publisher: string;
  url: string;
  /** Original timetable when the final cash amount was published separately. */
  scheduleUrl?: string;
}

export interface DividendAction {
  exDate: string;
  amount: number;
  payDate?: string;
  recordDate?: string;
  /** Original notice or sponsor page, when it supplies facts for this row. */
  source?: DividendNoticeSource;
  /**
   * The dividends the row holds by the issuer's own dividend announcement forms (an HKEX listing's):
   * each in the row's currency, summing to its amount, a special marked, with the form's type and where it is published.
   */
  parts?: { amount: number; special: boolean; type: string; form: { url: string; publishedOn: string } }[];
}

/** Calendar dates only. The fund sponsor has not declared an amount. */
export interface ScheduledDividendAction {
  kind: "scheduled";
  exDate: string;
  recordDate: string;
  payDate: string;
}

/** A distribution the issuer has declared and not yet paid, as the source states it. */
export interface DeclaredDividendAction {
  exDate: string;
  /** Per share, in the listing's dividend currency (`currency`), when known or estimated; omitted when withheld. */
  amount?: number;
  cashEstimate?: DividendCashEstimate;
  declarationDate?: string;
  recordDate?: string;
  payDate?: string;
  source?: DividendNoticeSource;
  /** A one-off beside the regular payments (AIOK's $3.50), as the server marks it. */
  special?: true;
}

/** declaredAmount is in declaredCurrency's major unit; the enclosing amount keeps the history's currency/unit. */
export interface DividendCashEstimate {
  declaredCurrency: string;
  declaredAmount?: number;
  /** Ordinary shares one depositary receipt represents when declaredAmount is per ordinary share. */
  ordinarySharesPerReceipt?: number;
  fixingDate?: string;
  basis: string;
}

export interface SplitAction {
  date: string;
  description?: string;
  /** Provider adjustment ratio; may represent a split or a spinoff price adjustment, not verified share terms. */
  ratio?: number;
  /** Denominator of the provider adjustment factor. */
  fromFactor?: number;
  /** Numerator of the provider adjustment factor. */
  toFactor?: number;
}

/** A listing's share splits and nothing else of its corporate actions (`getSplitHistoryBatch`). */
export interface SplitHistory {
  symbol: string;
  splits: SplitAction[];
  /** `unavailable`: the splits could not be read, which says nothing about whether the listing split. */
  coverage: "available" | "unavailable";
}

interface SecEpsSplitEvidence {
  date: string;
  ratio: number;
  accessionNumber: string;
  filed: string;
  comparativePeriodEnd?: string;
  beforeAccessionNumber?: string;
  beforeEps?: number;
  afterEps?: number;
}

/** How Gloom Cloud put an SEC-reported EPS on the current share basis, with the filings that show the split. */
export interface SecEpsBasis {
  status: "split-adjusted" | "unresolved";
  source: "sec";
  originalValue: number;
  originalFiled?: string;
  basisDate: string;
  factor?: number;
  evidence: SecEpsSplitEvidence[];
}

/** How a reported EPS relates to the company's statements: `gaap` is the quarter's diluted EPS as the statements report it. */
export type EarningsEpsBasis = "gaap" | "adjusted" | "company-adjusted" | "street";

export interface FilingEpsDetails {
  gaapEps?: number;
  streetEps?: { actual: number; estimate: number | null; analysts: number | null; actualBasis: "including-stock-compensation" | "street" };
}

/** A report that is out, a date the company announced, or a date projected from its past reports. */
export type EarningsDateBasis = "board meeting" | "exchange" | "calendar" | "issuer calendar" | "events" | "history";
export type EarningsDateStatus = "reported" | "confirmed" | "projected";

export interface EarningsAction extends FilingEpsDetails {
  reportedRevenue?: { amount: number; currency: string; source: "press-release" | "statements"; periodKind: "quarter"; fiscalPeriod: string };
  date: string;
  /** Known release/acceptance timestamp, when the calendar has one. */
  reportedAt?: string;
  dateType?: "announcement" | "fiscal-period-end";
  currency?: string;
  time?: string;
  epsEstimate?: number;
  epsActual?: number;
  difference?: number;
  surprisePercent?: number;
  /** Fiscal quarter end month, YYYY-MM, when the report's quarter is known. */
  fiscalPeriod?: string;
  /** Analysts behind `epsEstimate`, when known. */
  epsAnalysts?: number;
  /** Null when the basis cannot be determined; absent from sources that do not say. */
  epsBasis?: EarningsEpsBasis | null;
  dateStatus?: EarningsDateStatus;
  dateBasis?: EarningsDateBasis;
  /** `press-release` when `epsActual` is the company's release's, provisional until the calendar has the quarter. */
  epsActualSource?: "press-release" | "filing";
}

export interface CorporateActionsData {
  providerId?: string;
  fetchedAt?: string;
  stale?: boolean;
  coverage?: Partial<Record<"dividends" | "splits" | "earnings", "available" | "unavailable">>;
  symbol: string;
  name?: string;
  currency?: string;
  exchange?: string;
  micCode?: string;
  exchangeTimezone?: string;
  dividends: DividendAction[];
  /** Declared and unpaid, for the listings Gloom Cloud has them for; absent elsewhere and from older servers. */
  declaredDividends?: DeclaredDividendAction[];
  scheduledDividends?: ScheduledDividendAction[];
  /**
   * What each paid row was declared as when the company declares in another currency than the listing
   * pays (BP's dollars beside its London pence), per ordinary share, keyed by the paid row's ex-date.
   */
  declaredCash?: DeclaredCash;
  /** Set when `dividends` is the last good history standing in for a refresh that could not read it: when that history was read. */
  dividendsAsOf?: string;
  splits: SplitAction[];
  earnings: EarningsAction[];
  /** Businesses demerged out of the listing into companies of their own; absent where none is on record and from older servers. */
  demergers?: DemergerAction[];
}

/**
 * A business demerged out of a listing (Tata Motors' commercial vehicles into TMCV): the listing's
 * price falls by that business's value on the ex-date, which is no market move.
 */
export interface DemergerAction {
  /** The first session the listing traded without the business, YYYY-MM-DD. */
  exDate: string;
  recordDate?: string;
  /** The company the business went to, as it lists, and the day it first traded (null until it lists). */
  successor: { symbol: string; exchange?: string; name?: string; listedOn?: string | null };
  /** What the business does: "commercial vehicles". */
  business?: string;
  /** Shares of the demerged company per share of the listing. */
  ratio?: number;
  source?: string;
}

/** Declaration amounts (rows and announced.amount) are in the major unit of `currency`.
 * announced.paidAmount uses the corporate-action history's currency/unit, like dividends. */
export interface DeclaredCash {
  currency: string;
  rows: DividendAction[];
  announced?: { exDate: string; payDate: string; amount: number; paidAmount?: number; fixingDate?: string };
  fetchedAt?: string;
  stale?: boolean;
  verification?: "unavailable";
}

export interface CompanyProfile {
  /** Who the profile is of, as the source names it beside its facts: another listing's name where one took the symbol. */
  name?: string;
  /** Where its issuer is domiciled, as the source gives it (NL, US). */
  country?: string;
  description?: string;
  /**
   * Who published the description and where, when it is quoted from a document rather than the data
   * provider's own text: a fund's issuer page, or the key facts its exchange publishes.
   */
  descriptionSource?: { publisher: string; url: string };
  sector?: string;
  industry?: string;
  employees?: number;
  website?: string;
  /** SEC Standard Industrial Classification, four digits (US filers). */
  sic?: string;
  sicDescription?: string;
  /** Fiscal year end as MM-DD (US filers). */
  fiscalYearEnd?: string;
}

/** A company's next report from the earnings calendar. */
export interface NextEarnings {
  date: string;
  /** Before the open, during market hours, after the close. */
  timing: "bmo" | "dmh" | "amc" | null;
  /** "history" when the timing is predicted from the last two reports; "company" when the company announced the date itself. */
  timingSource: "filing" | "calendar" | "history" | "company" | null;
}

export type IncomeStatementField = "netIncome" | "netIncomeIncludingNoncontrollingInterests" | "netIncomeCommonStockholders";

export interface IncomeStatementSource {
  source: "sec";
  concept: string;
  accessionNumber?: string;
  filed?: string;
  startDate?: string;
  endDate: string;
  unit: string;
  basis: "parent" | "consolidated" | "common";
}

/** Statement lines a source can declare unavailable for one period. */
export type StatementGapField = IncomeStatementField | "totalRevenue" | "operatingRevenue" | "pretaxIncome" | "taxProvision";

/** Lines Gloom Cloud fills from a listing's exchange for a year the statements source does not have yet. */
export type StatementFillField = "totalRevenue" | "netIncome" | "totalAssets" | "totalLiabilities";

/** Where a row's filled lines came from: the exchange's figures, its page, and when they were read. */
export interface ExchangeStatisticsFill {
  source: "asx";
  page: string;
  retrievedAt: string;
  /** The lines taken from the exchange; the row's other figures are the statements source's. */
  fields: StatementFillField[];
}

/** Lines Gloom Cloud fills from a company's own results announcements and reports. */
export type ResultsFillField =
  | "totalRevenue" | "grossProfit" | "operatingIncome" | "netIncome" | "basicEps" | "eps"
  | "operatingCashFlow" | "capitalExpenditure" | "freeCashFlow"
  | "cashAndCashEquivalents" | "totalDebt" | "totalEquity" | "commonStockEquity" | "totalEquityGrossMinorityInterest"
  | "totalAssets" | "totalLiabilities";

export type StatementFilingKind = "annual_results" | "interim_results" | "quarterly_results" | "annual_report" | "interim_report";

/** An issuer's results announcement or report, with when it was published and read. */
export interface StatementFilingDocument {
  source: "hkex" | "sgx" | "lse" | "cninfo" | "idx" | "ir" | "mops" | "jpx" | "dart" | "nse";
  kind: StatementFilingKind;
  title: string;
  accountingScope?: "consolidated" | "individual";
  url: string;
  publishedAt: string;
  firstObserved?: true;
  fetchedAt: string;
  dateBasis?: "catalogue";
  dataUrl?: string;
}

/** The original report for a fiscal period, independent of the source of each normalized figure. */
export interface StatementPeriodFiling extends StatementFilingDocument {
  periodEnd: string;
  periodMonths: number;
}

/** A row's lines read from the company's results announcement or report, for a period the statements source lags on. */
export interface ResultsStatementFill {
  source: "results";
  /** The lines taken from the documents; the row's other figures are the statements source's. */
  fields: ResultsFillField[];
  /** The documents, the one each line was read from first: the row is dated by the earliest publication. */
  documents: StatementFilingDocument[];
  /**
   * Per line, its document index and location in the original document, and the figure as that document
   * gives it (`value`): a derived line's later year to date, with the earlier one subtracted from it (`subtract`, or `subtractDocument` alone from a server that does not give its page and figure).
   */
  lines: Partial<Record<ResultsFillField, {
    document: number;
    page: number | null;
    value?: number;
    subtract?: { document: number; page: number | null; value?: number };
    xbrl?: { concept: string; context: string };
    subtractDocument?: number;
    location?: { sheet: string; cell: string };
  }>>;
  /** The months the row's flows cover where the list's usual is another: 6 for a half in the quarterly list. */
  periodMonths?: number;
  /** A quarter derived as the difference of two year-to-date periods ("6 months to 2026-06-30 − 3 months to 2026-03-31"). */
  derived?: string;
  /** The lines `derived` gives, where the row's other flows are its own quarter's; absent when every filled flow is. */
  derivedFields?: ResultsFillField[];
  /**
   * Filled lines whose change over a year can be read against the statements source's row a year
   * earlier: the document restates that period's figure as the source has it.
   */
  comparable?: ResultsFillField[];
  /** Reported figures whose definitions differ from the statements provider. */
  definitions?: Array<{
    field: ResultsFillField;
    periodEnd: string;
    months: number;
    currency: string;
    announcements: number;
    source: number;
  }>;
  /**
   * A quarter's lines left blank because the announcements count them otherwise than the statements
   * source (HSBC's revenue): set beside the source's quarters around it, the change would measure that.
   */
  omitted?: ResultsFillField[];
}

export type StatementFill = ExchangeStatisticsFill | ResultsStatementFill;

/** How Gloom Cloud built a trailing twelve months the quarters do not give: the year plus the year to date since it, less a year earlier's. */
export interface StatementTrailing {
  method: "annual-plus-interim";
  annual: string;
  interim: { end: string; months: number };
  priorInterim: { end: string; months: number };
  /** "FY to 2025-12-31 + 6 months to 2026-06-30 − 6 months to 2025-06-30" */
  basis: string;
  /**
   * Why the four quarters to the same end must not stand in for this: the latest quarters come from the
   * company's announcements and the earlier ones from a source that defines a line otherwise.
   */
  overQuarters?: string;
}

/** Per-share earnings lines that can be declared unavailable. */
export type EarningsField = "basicEps" | "eps";

/** @deprecated Operating results no longer carry filing or provider provenance. */
export type ReportedOperatingField = "grossProfit" | "operatingExpense" | "operatingIncome";
/** @deprecated Operating results no longer carry filing or provider provenance. */
export type ProviderOperatingField = ReportedOperatingField | "totalExpenses" | "ebitda";

/** @deprecated No longer populated. Operating income follows the provider's as-reported figure. */
export interface ReportedOperatingCohort {
  cik: string;
  period: "annual" | "quarterly";
  startDate: string;
  endDate: string;
  currency: "USD";
  accessionNumber: string;
  filed: string;
  form: string;
  values: Record<ReportedOperatingField, number>;
  anchors?: { totalRevenue?: number; costOfRevenue?: number };
  origin: { kind: "companyfacts" } | {
    kind: "filing-table";
    documentUrl: string;
    documentSha256: string;
    table: "summary-quarterly-results";
    unitScale: 1000000;
  };
}

/** @deprecated No longer populated. */
export interface ProviderOperatingObservation {
  provider: "gloom";
  sourceField: string;
  period: "annual" | "quarterly";
  endDate: string;
  currency: string;
  value: number;
}

/** @deprecated No longer populated. */
export interface OperatingResult {
  version: 1;
  reported?: ReportedOperatingCohort;
  provider?: Partial<Record<ProviderOperatingField, ProviderOperatingObservation>>;
  derived?: { ebitda?: DerivedOperatingObservation };
}

/** @deprecated No longer populated. */
export interface DerivedOperatingObservation {
  definition: "operating-income-plus-depreciation-amortization";
  period: "annual" | "quarterly";
  endDate: string;
  currency: string;
  value: number;
  inputs: { operatingIncome: number; depreciationAndAmortization: number };
}

/** @deprecated No longer populated. */
export interface OperatingResultAggregation {
  kind: "trailing-four-quarters";
  sourcePeriods: Array<Pick<FinancialStatement, "date" | "currency" | "operatingResult" | "depreciationAndAmortization" | ProviderOperatingField>>;
  unavailableFields: ProviderOperatingField[];
}

/** @deprecated No longer populated. EPS that disagrees with its row's income and shares is listed in `unavailableEarnings` instead. */
export interface ReportedEarningsCohort {
  cik: string;
  basis: "us-gaap";
  shareBasis: "ordinary";
  period: "annual";
  startDate: string;
  endDate: string;
  currency: "EUR";
  accessionNumber: string;
  filed: string;
  form: "20-F" | "20-F/A";
  values: Record<EarningsField, number>;
  anchors: Record<"netIncome" | "totalRevenue" | "operatingIncome" | "basicShares" | "dilutedShares", number> & { grossProfit?: number };
  concepts: Record<EarningsField | "netIncome" | "totalRevenue" | "operatingIncome" | "basicShares" | "dilutedShares", { concept: string; unit: string }>
    & { grossProfit?: { concept: string; unit: string } };
}

/** @deprecated No longer populated. */
export interface EarningsResultProvenance { version: 1; reported: ReportedEarningsCohort }

/** A share split a statement row's figures were moved across (FinancialStatement.tradingBasis). */
export interface StatementSplit {
  /** The split's ex-date, YYYY-MM-DD. */
  exDate: string;
  /** The split's share terms: "8-for-1", "1-for-10 reverse". */
  terms: string;
  /** Shares after the split per share before it: 8 for an 8-for-1 split, 0.1 for a 1-for-10 reverse one. */
  shares: number;
}

/**
 * What a statement row's figures got for the splits after them (market-data/statement-split-basis):
 * moved across them, withheld, or kept, already on their basis.
 */
export interface StatementTradingBasis {
  eps: "adjusted" | "withheld" | "kept";
  counts: "adjusted" | "withheld" | "kept";
  splits: StatementSplit[];
}

/**
 * EPS Gloom Cloud worked out for a period no EPS was reported for: its net income to common over the average of the
 * share counts at the period's start and end. `fields` names the lines that are estimates (utils/estimated-per-share).
 */
export interface StatementPerShareEstimate {
  method?: "net-income-over-average-shares";
  /** The net income to common the figure is struck on. */
  netIncomeCommonStockholders?: number;
  /** The share counts averaged: at the period's start (`from`) and at its end. */
  shares?: [number, number];
  /** The day the period started from: the end of the period before. */
  from?: string;
  fields: Array<"eps" | "basicEps" | "basicShares">;
}

export interface StatementScope {
  registrant: string;
  entity?: string;
  basis: "predecessor" | "carve-out" | "standalone";
  label: string;
}

export interface FinancialStatement {
  statementScope?: StatementScope;
  /** The basis of this row's share counts and per-share earnings; absent when unproven. */
  shareBasis?: ShareBasis;
  /** @deprecated No longer populated. */
  earningsResult?: EarningsResultProvenance;
  /** EPS lines unavailable for this period, for example because they disagree with the row's own income and shares. */
  unavailableEarnings?: EarningsField[];
  /** @deprecated No longer populated. */
  operatingResult?: OperatingResult;
  /** @deprecated No longer populated. */
  operatingResultAggregation?: OperatingResultAggregation;
  /**
   * @deprecated No longer populated. Gloom Cloud withdrawal ids are read into
   * `unavailableFields` and `unavailableEarnings` when a response arrives.
   */
  withdrawnObservations?: string[];
  /** SEC EPS share basis; raw source values remain available in the evidence. */
  epsBasis?: SecEpsBasis;
  /** Post-filing share splits handled by `market-data/statement-split-basis` (`adjusted`, `withheld`, or `kept`). */
  tradingBasis?: StatementTradingBasis;
  date: string;
  /** Source of the fiscal period date; does not establish metric publication dates. */
  dateSource?: "sec" | "provider";
  /** Accounting taxonomy from the issuer's latest SEC annual report (`10-K`/`20-F`/`40-F`). */
  accountingStandard?: "us-gaap" | "ifrs";
  /** Original vendor period date when independent filing evidence changes it. */
  providerDate?: string;
  /** Filing evidence for the period identity only, not availability of every field. */
  dateEvidence?: {
    accessionNumber: string;
    filed: string;
    startDate: string;
  };
  /** Reporting currency for monetary statement fields (per-share values use reported shares). */
  currency?: string;
  /** Earliest date on which the complete row was publicly available, when known. */
  availableAt?: string;
  /** Per-field publication dates used by point-in-time charts and calculations. */
  fieldAvailability?: Record<string, string>;
  /** Income attribution belongs to each field, not to the row's date evidence. */
  fieldSources?: Partial<Record<IncomeStatementField, IncomeStatementSource>>;
  /** Lines unavailable for this period; another source or income basis must not fill them. */
  unavailableFields?: StatementGapField[];
  /** Lines filled from the listing's exchange for a year the statements source lacks. */
  filledFrom?: StatementFill;
  /** EPS and the share count it is struck on, estimated where none was reported (utils/estimated-per-share). */
  perShareDerived?: StatementPerShareEstimate;
  // Income Statement
  totalRevenue?: number;
  costOfRevenue?: number;
  grossProfit?: number;
  sellingGeneralAndAdministration?: number;
  researchAndDevelopment?: number;
  operatingExpense?: number;
  operatingIncome?: number;
  operatingRevenue?: number;
  totalExpenses?: number;
  pretaxIncome?: number;
  normalizedIncome?: number;
  netIncomeCommonStockholders?: number;
  netIncomeContinuousOperations?: number;
  otherIncomeExpense?: number;
  otherNonOperatingIncomeExpenses?: number;
  depreciationAmortizationDepletionIncomeStatement?: number;
  depreciationAndAmortizationInIncomeStatement?: number;
  interestExpense?: number;
  taxProvision?: number;
  netIncome?: number;
  netIncomeIncludingNoncontrollingInterests?: number;
  ebitda?: number;
  basicEps?: number;
  eps?: number; // diluted
  basicShares?: number;
  dilutedShares?: number;
  // Cash Flow
  operatingCashFlow?: number;
  depreciationAndAmortization?: number;
  depreciationAmortizationDepletion?: number;
  depreciation?: number;
  deferredIncomeTax?: number;
  deferredTax?: number;
  stockBasedCompensation?: number;
  otherNonCashItems?: number;
  changeInWorkingCapital?: number;
  changeInReceivables?: number;
  changeInInventory?: number;
  changeInPayable?: number;
  changeInAccountPayable?: number;
  changeInOtherWorkingCapital?: number;
  capitalExpenditure?: number;
  cashFlowFromContinuingOperatingActivities?: number;
  interestPaidSupplementalData?: number;
  incomeTaxPaidSupplementalData?: number;
  purchaseOfPPE?: number;
  saleOfPPE?: number;
  netPPEPurchaseAndSale?: number;
  freeCashFlow?: number;
  investingCashFlow?: number;
  cashFlowFromContinuingInvestingActivities?: number;
  purchaseOfBusiness?: number;
  saleOfBusiness?: number;
  netBusinessPurchaseAndSale?: number;
  purchaseOfInvestment?: number;
  saleOfInvestment?: number;
  netInvestmentPurchaseAndSale?: number;
  netOtherInvestingChanges?: number;
  financingCashFlow?: number;
  cashFlowFromContinuingFinancingActivities?: number;
  issuanceOfDebt?: number;
  repaymentOfDebt?: number;
  netIssuancePaymentsOfDebt?: number;
  longTermDebtIssuance?: number;
  longTermDebtPayments?: number;
  netLongTermDebtIssuance?: number;
  shortTermDebtIssuance?: number;
  shortTermDebtPayments?: number;
  netShortTermDebtIssuance?: number;
  repurchaseOfCapitalStock?: number;
  commonStockIssuance?: number;
  commonStockPayments?: number;
  netCommonStockIssuance?: number;
  cashDividendsPaid?: number;
  commonStockDividendPaid?: number;
  netOtherFinancingCharges?: number;
  beginningCashPosition?: number;
  endCashPosition?: number;
  changesInCash?: number;
  effectOfExchangeRateChanges?: number;
  // Balance Sheet
  totalAssets?: number;
  currentAssets?: number;
  cashAndCashEquivalents?: number;
  cashCashEquivalentsAndShortTermInvestments?: number;
  otherShortTermInvestments?: number;
  receivables?: number;
  accountsReceivable?: number;
  inventory?: number;
  prepaidAssets?: number;
  otherCurrentAssets?: number;
  totalNonCurrentAssets?: number;
  netPPE?: number;
  grossPPE?: number;
  accumulatedDepreciation?: number;
  goodwill?: number;
  otherIntangibleAssets?: number;
  goodwillAndOtherIntangibleAssets?: number;
  investmentsAndAdvances?: number;
  otherNonCurrentAssets?: number;
  totalLiabilities?: number;
  currentLiabilities?: number;
  currentDebt?: number;
  currentDebtAndCapitalLeaseObligation?: number;
  payablesAndAccruedExpenses?: number;
  currentAccruedExpenses?: number;
  payables?: number;
  accountsPayable?: number;
  currentDeferredRevenue?: number;
  currentDeferredLiabilities?: number;
  otherCurrentLiabilities?: number;
  totalNonCurrentLiabilities?: number;
  longTermDebt?: number;
  longTermDebtAndCapitalLeaseObligation?: number;
  longTermCapitalLeaseObligation?: number;
  nonCurrentDeferredLiabilities?: number;
  nonCurrentDeferredTaxesLiabilities?: number;
  otherNonCurrentLiabilities?: number;
  totalDebt?: number;
  capitalLeaseObligations?: number;
  financeLeaseLiabilities?: number;
  financeLeaseLiabilitiesCurrent?: number;
  financeLeaseLiabilitiesNoncurrent?: number;
  operatingLeaseLiabilities?: number;
  operatingLeaseLiabilitiesCurrent?: number;
  operatingLeaseLiabilitiesNoncurrent?: number;
  totalCapitalization?: number;
  totalEquity?: number;
  totalEquityGrossMinorityInterest?: number;
  commonStockEquity?: number;
  /**
   * Minority interest and preferred equity as the company's 10-K or 10-Q tags them for the date: on a quarter Gloom
   * Cloud reads from the filing alone, which has no equity lines.
   */
  minorityAndPreferredEquity?: number;
  commonStock?: number;
  capitalStock?: number;
  additionalPaidInCapital?: number;
  treasuryStock?: number;
  gainsLossesNotAffectingRetainedEarnings?: number;
  otherEquityAdjustments?: number;
  retainedEarnings?: number;
  longTermEquityInvestment?: number;
  workingCapital?: number;
  netTangibleAssets?: number;
  investedCapital?: number;
  tangibleBookValue?: number;
  shareIssued?: number;
  ordinarySharesNumber?: number;
  treasurySharesNumber?: number;
}

/**
 * Provider identity once attached to individual observations.
 * @deprecated No longer populated. A source's coverage boundary is the
 * `coverageStart` of the result `getPriceHistoryWithMetadata` and its
 * siblings return.
 */
export interface PriceHistorySource {
  provider: string;
  symbol: string;
  exchange: string;
  currency: string;
  /** Source coverage restriction, not security inception or an adjustment ratio. */
  verifiedLineageStart?: string;
}

export interface PricePoint {
  /** @deprecated No longer populated; read the history result's `coverageStart` instead. */
  historySource?: PriceHistorySource;
  date: Date;
  open?: number;
  high?: number;
  low?: number;
  close: number;
  priceVenue?: string;
  priceAsOf?: string;
  priceDelayMinutes?: number;
  volume?: number;
  /** Single-venue volume when consolidated volume is unavailable; kept separate from `volume`. */
  venueVolume?: { venue: string; volume: number };
  /** Volume scope label when provided (e.g., `aggregate`, `3 spot venues`). */
  volumeBasis?: string;
  /** In-progress bar whose close is the latest price and volume may still be missing. */
  partial?: boolean;
  quoteOnly?: true;
  quoteDerived?: true;
  /** Rebuilt from finer bars where the source left gaps or coarser data. */
  filled?: boolean;
  /** Closed futures session whose settlement is unconfirmed (close is last trade). */
  unsettled?: boolean;
  /** Separately dated closing observation, not an intraday bar. */
  sessionClose?: boolean;
  /** Final intraday index bar ending before official close. */
  beforeClose?: boolean;
  /** Scale factor applied to fix unit-mismatched source bars (prices multiplied, volume divided). */
  rescaled?: number;
  /** Active contract code on a continuous futures bar (`NGZ26`); changes denote a roll. */
  contract?: string;
  /** FX daily bar whose copied close was rebuilt from the next session's open. */
  closeRebuilt?: boolean;
  /** FX daily bar whose source repeated open as close with no valid replacement; excluded from returns (`pricePointCloseCopied`). */
  closeCopied?: boolean;
  /** US daily cash bar positively verified by the server as a finalized regular-session OHLCV bar. */
  regularSessionFinal?: boolean;
}

export interface StatementHistoryAttempt {
  mode: "extended";
  source: "sec";
  status: "available" | "unsupported" | "retryable-failure";
  fetchedAt: string;
  attemptedAt?: string;
  cik?: string;
  reason?: string;
}

/** Consensus EPS for one reported quarter as it stood at the report. */
export interface ReportedEpsEstimate {
  /** Announcement date. A row without an actual is an upcoming report. */
  date: string;
  epsEstimate?: number;
  epsActual?: number;
}

export type ConsensusPeriod = "current quarter" | "next quarter" | "current year" | "next year";

/** Today's consensus for a period still open. */
export interface ConsensusEpsEstimate {
  period: ConsensusPeriod | string;
  /** Fiscal period end. */
  date: string;
  average?: number;
  analysts?: number;
  currency?: string;
}

/** One day's observation of the consensus for a period, recorded by the cloud. */
export interface ConsensusEpsSnapshot {
  observedOn: string;
  period: ConsensusPeriod | string;
  periodEnd?: string;
  epsAverage?: number;
  analysts?: number;
  source: string;
}

/** The inputs behind a forward multiple history. */
export interface EpsEstimateHistory {
  fetchedAt?: string;
  currency?: string;
  reported: ReportedEpsEstimate[];
  consensus: ConsensusEpsEstimate[];
  snapshots: ConsensusEpsSnapshot[];
}

export interface TaiwanExchangeStatement {
  kind: "income" | "balance";
  periodEnd: string;
  months: number;
  currency: "TWD";
  figures: { label: string; sourceLabel: string; value: number; perShare?: true }[];
  source: { venue: "TWSE" | "TPEX"; url: string; snapshotDate: string; observedAt: string };
}

export interface TickerFinancials {
  statementScope?: StatementScope;
  statementReview?: { status: "reviewed" | "pending" | "index-unavailable"; reviewedThrough: string };
  /** Reported earnings-release events retained with daily valuation snapshots. */
  earningsReleases?: EarningsAction[];
  statementHistory?: StatementHistoryAttempt;
  /**
   * Gloom Cloud reads this listing's statements from its SEC filings, which did not answer in time: the
   * rows are its other source's, on that source's definitions (a total debt with or without finance leases), and a read minutes later serves the filed ones.
   */
  filedStatementsPending?: true;
  /** @deprecated No longer populated. */
  operatingHistoryRetryAt?: number;
  /** @deprecated No longer populated. */
  earningsHistoryRetryAt?: number;
  financialCurrency?: string;
  quote?: Quote;
  quoteMetadata?: QuoteMetadata;
  quoteContributions?: QuoteContributionMap;
  fundamentals?: Fundamentals;
  profile?: CompanyProfile;
  nextEarnings?: NextEarnings;
  annualStatements: FinancialStatement[];
  quarterlyStatements: FinancialStatement[];
  periodFilings?: StatementPeriodFiling[];
  /** Exchange summaries have their own reporting basis and do not enter the normalized statements. */
  taiwanExchangeStatements?: TaiwanExchangeStatement[];
  /** Twelve months to the latest half or quarter where the quarters do not give them (a half-yearly reporter). */
  trailingStatement?: FinancialStatement & { trailing: StatementTrailing };
  priceHistory: PricePoint[];
  /** Acquired history cadence. Null explicitly marks an opaque provider default; absent on legacy snapshots. */
  priceHistoryResolution?: import("../time-series/resolution").ManualChartResolution | null;
  /** Stable original acquisition identity, used to replay distinct opaque history windows. */
  priceHistoryRequestKey?: string;
  priceHistorySession?: import("./price-history").HistorySession;
  priceHistorySourceKey?: string;
  /** Present on extended statement history from the cloud. */
  epsEstimates?: EpsEstimateHistory;
  /** The close a balance sheet in another currency than the market cap converts at, where the EV is bridged here (withBalanceSheetRate). */
  balanceSheetRate?: BalanceSheetRate;
}

/**
 * Units of `to` per unit of `from` at our daily FX closes on the balance sheet's `date`, or the last
 * trading day before it (`closeDate`): what the enterprise value bridge converts a balance sheet's debt and cash at, as Gloom Cloud's bridge does (CNY/HKD 1.0921 for Pop Mart's June 2026 sheet).
 */
export interface BalanceSheetRate {
  from: string;
  to: string;
  /** YYYY-MM-DD of the balance sheet. */
  date: string;
  rate: number;
  /** YYYY-MM-DD of the close read: `date`, or the trading day before it. */
  closeDate: string;
}

export interface OptionContract {
  contractSymbol: string;
  strike: number;
  currency: string;
  lastPrice: number;
  change: number;
  percentChange: number;
  /** Missing activity is unknown; an explicitly reported zero remains zero. */
  volume?: number;
  openInterest?: number;
  bid: number;
  ask: number;
  impliedVolatility: number;
  inTheMoney: boolean;
  expiration: number;
  lastTradeDate: number;
  /** Millisecond timestamp for the latest streamed quote applied to this snapshot. */
  lastUpdated?: number;
  /** Unpriceable quote (pre-session or ask below intrinsic): shown marked stale and excluded from IV/greeks/surface. */
  quoteStale?: boolean;
  /** Crossed bid > ask quote (typically post-16:00 ET); served with 0 bid/ask and `quoteStale`. */
  quoteCrossed?: boolean;
  /** Non-standard corporate-action-adjusted contract (e.g., `ETHA1`) and its deliverable terms. */
  adjusted?: { root: string; deliverable: string | null };
  /** Venue-supplied mark price, IV (decimal), and Black-76 greeks (e.g., Deribit), overriding local solver output. */
  mark?: OptionMark;
  /** Coin-denominated option quotes (e.g., Deribit BTC/ETH). */
  coin?: { currency: string; bid: number | null; ask: number | null; mark: number; last: number | null };
}

export interface OptionMark {
  price: number;
  iv: number;
  delta: number;
  gamma: number;
  vega: number;
  theta: number;
  forward: number;
}

export interface OptionsChain {
  underlyingSymbol: string;
  expirationDates: number[];
  calls: OptionContract[];
  puts: OptionContract[];
  providerId?: string;
  dataSource?: "live" | "delayed";
  feed?: "opra" | "gloom" | "deribit";
  delayMinutes?: number;
  realtimeEligible?: boolean;
  /** ISO timestamp for the upstream options snapshot. */
  asOf?: string;
  /** The rate the venue prices its premiums at (Deribit marks at zero); the model rate when absent, as for US listed options. */
  rate?: number;
  /** The venue a chain is listed on when it is not a US options exchange (Deribit). */
  venue?: string;
  /**
   * The session the chain's open interest counts, YYYY-MM-DD, as Gloom Cloud states it; null when none
   * of its counts is dated.
   */
  openInterestAsOf?: string | null;
}
