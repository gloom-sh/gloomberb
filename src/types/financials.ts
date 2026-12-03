import type { CompanyFrom } from "./company-from";
import type { PerpBoardRow } from "../api-client/perps";
import type { PriceBasis } from "./instrument";

export type MarketState = "PRE" | "REGULAR" | "POST" | "PREPRE" | "POSTPOST" | "CLOSED";
export type SessionConfidence = "explicit" | "derived" | "unknown";
export type QuoteDataSource = "live" | "delayed" | "snapshot";
export type QuoteDelivery = "stream" | "poll";

/**
 * The regular sessions an index quote carries, dated by its source: the
 * calendar its publisher's name does not give (SNP, DJI, NASDAQ GIDS). Times
 * are ms.
 */
export interface QuoteIndexSession {
  /** The zone the sessions' dates are read in. */
  timeZone: string;
  /** The regular session the quote's day follows: today's, or the next one while it has not opened. */
  current: { start: number; end: number };
  /** The latest regular sessions, oldest first. */
  regular: Array<{ start: number; end: number }>;
}

export interface QuoteFieldProvenance {
  providerId: string;
  dataSource?: QuoteDataSource;
}

export interface QuoteProvenance {
  price?: QuoteFieldProvenance;
  session?: QuoteFieldProvenance;
  listing?: QuoteFieldProvenance;
  routing?: QuoteFieldProvenance;
  descriptive?: QuoteFieldProvenance;
  fields?: Record<string, QuoteFieldProvenance>;
  rejectedPriceProviders?: string[];
}

/**
 * A US listing that no longer trades, as Gloom Cloud states it: TWTR, last
 * traded 2022-10-27. Its daily history ends on that session; the last trade
 * date is not the effective delisting date. Dates are New York trading dates.
 */
export interface ListingDelisting {
  /** "delisted": the exchange's removal of the listing is on record; "inactive": only its last trade is known. */
  status: "delisted" | "inactive";
  /** The last session with a trade (YYYY-MM-DD). */
  lastTradeDate: string;
  /** The first session served (YYYY-MM-DD). */
  historyStart: string;
}

/**
 * A listing its exchange withdrew, as its company announced it: Hang Seng
 * Bank's 0011 left HKEX on 2026-01-27, privatised by HSBC. No source prices
 * it any more, so only this is known.
 */
export interface ListingWithdrawal {
  /** The day the listing went (YYYY-MM-DD); null when the notice does not say. */
  on: string | null;
  /** Why, in words: "Privatised by The Hongkong and Shanghai Banking Corporation Limited". */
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

/**
 * What a record's share counts count: depositary receipts or the ordinary
 * shares behind them. Gloom Cloud states it only when it established it.
 */
export type ShareBasis = "depositary_receipt" | "ordinary";

/**
 * A depositary receipt and the listings of the ordinary shares it represents,
 * as Gloom Cloud serves it on both sides' records: GGAL with ratio 10 and
 * GGAL.BA, on GGAL's quote and on GGAL.BA's alike.
 */
export interface DepositaryPair {
  /** The receipt's US symbol. */
  receipt: string;
  /** Ordinary shares one receipt represents. */
  ratio: number;
  /** Listings of the ordinary shares (GGAL.BA), the home line first. */
  ordinary: string[];
}

/**
 * A Buenos Aires CEDEAR's ratio from BYMA's published list, as Gloom Cloud
 * serves it: 20 AAPL:BYMA are 1 Apple share. Its market cap is the company's,
 * in the currency of the listing it stands for.
 */
export interface CedearRatio {
  /** The CEDEAR's listing: AAPL:BYMA. */
  listing: string;
  /** CEDEARs that make `shares` of the company's shares: 20 for Apple. */
  receipts: number;
  /** The company's shares `receipts` CEDEARs stand for: 1 for Apple, 8 for BABA's 9 (one receipt of 8 shares). */
  shares: number;
  /** The company as the list names it: "Apple Inc.". */
  company: string;
  /** The listing it stands for, as a ticker: AAPL, VALE3.SA. */
  underlying: string;
  /** The date of BYMA's list. */
  listedAt: string;
}

/** How a depositary receipt relates to the ordinary shares, as Gloom Cloud states it. */
interface DepositaryReceiptFacts {
  /** Whether the listing is a depositary receipt; absent when unknown. */
  isDepositaryReceipt?: boolean;
  /** Ordinary shares per receipt, on a receipt's own records. */
  adrRatio?: number;
  /** The receipt and its home lines, on the receipt's records and each home line's. */
  depositaryPair?: DepositaryPair;
  /** A Buenos Aires CEDEAR's ratio, on its records. */
  cedearRatio?: CedearRatio;
}

/** A split in a quote's own session (Quote.sessionSplit). */
export interface QuoteSessionSplit {
  /** The first session on the new basis, YYYY-MM-DD. */
  exDate: string;
  /** What a price from before the split is multiplied by. */
  priceFactor: number;
  /** The previous close the source stated, on the old basis. */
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
  /**
   * What change and changePercent measure from when it is not previousClose,
   * as Gloom Cloud says of a coin whose previous close it cannot date to the
   * last two days: the last 24 hours ("24h", previousClose absent), or
   * nothing ("none", no move). A live US quote with no previous close also
   * has no move.
   */
  changeBasis?: "24h" | "none";
  previousClose?: number;
  /**
   * A split took effect in the quote's session, so the source's previous close
   * was on the old share basis: previousClose is the close before it on the
   * price's basis, the source's `sourcePreviousClose` times `priceFactor`
   * (1/3 for a 3-for-1 split, 10 for a 1-for-10 reverse one), and change is
   * measured from it. Gloom Cloud sets it; absent on any other quote.
   */
  sessionSplit?: QuoteSessionSplit;
  /**
   * Exchange-local date of previousClose. The app's quote router reads it
   * from the listing's own daily closes where the venue's calendar cannot
   * date the close (PreviousCloseDates); a source may set it too.
   */
  previousCloseDate?: string;
  /**
   * A thin listing that did not trade in the session its venue's calendar
   * puts before the move's, and whose daily closes do not say which day its
   * previousClose is from (PreviousCloseDates): its move names no day.
   */
  previousCloseUndated?: boolean;
  /**
   * A listing that did not trade in the session its price is from: the price
   * and previous close are the venue's nominal prices (an HKEX counter's
   * USD line, untraded for days), dated by its daily bars
   * (PreviousCloseDates). `session` is the venue date whose nominal price it
   * is; `lastTraded` the latest day its bars show a trade, null when they
   * reach back to none. `lastUpdated` stays the last print.
   */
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
  /**
   * The 52-week range is the high and low of the stored daily bars over 52
   * weeks, the source's own having been unusable (an index's that only
   * repeated the day's range, or reached zero): said beside it.
   */
  yearRangeBasis?: "daily-bars";
  /**
   * What a coin's day range and volume measure, as the service says: the
   * composite's across exchanges, or one exchange's own day (a real-time
   * crypto feed's). Said beside each, so a source switch is never silent.
   */
  statsBasis?: "composite" | "exchange";
  /** The composite's day range was widened to take in `priceVenue`'s price, which fell outside it. */
  rangeWidened?: boolean;
  /**
   * No live quote: the price is the close of the latest stored daily bar of
   * `session` (an exchange-local date), said beside the price.
   */
  dailyClose?: { session: string };
  marketCap?: number;
  volume?: number;
  name?: string;
  lastUpdated: number; // timestamp ms
  receivedAt?: number; // local receipt timestamp ms for streamed/display freshness
  /**
   * When Gloom fetched this quote from its source (epoch ms): Gloom Cloud's
   * own fetch time for a copy it kept, a stale one included, else when this
   * app read it. A quote served from a saved copy keeps the time that copy
   * was fetched, so a cached quote can be told from a feed that stopped:
   * `lastTradeTime` behind with `retrievedAt` recent is the feed,
   * `retrievedAt` old is the copy.
   */
  retrievedAt?: number;
  delivery?: QuoteDelivery;
  stale?: boolean;
  /**
   * The price is the close of this intraday bar of a currency pair's, not a
   * print: Gloom Cloud took the bar because the pair's print had stopped
   * behind it. lastUpdated is the bar's end.
   */
  intradayBar?: QuoteIntradayBar;
  /** Why a stale currency pair's price stands, in Gloom Cloud's words: its bars have nothing newer, or could not be read in time. */
  staleReason?: string;
  /** The listing no longer trades: the price is its last trade (ListingDelisting). */
  delisting?: ListingDelisting;
  exchangeName?: string;
  fullExchangeName?: string;
  listingExchangeName?: string;
  listingExchangeFullName?: string;
  /**
   * The board whose line priced the quote, when Gloom Cloud read another one
   * than the listing asked for: a KOSDAQ code saved as 247540:KRX is quoted
   * from KOSDAQ and still named KRX in the listing fields (quoteTradingExchange).
   */
  tradingExchangeName?: string;
  routingExchangeName?: string;
  routingExchangeFullName?: string;
  marketState?: MarketState;
  sessionConfidence?: SessionConfidence;
  /** An index's own regular sessions, for the open its pre-market waits for and the close its last print was. */
  indexSession?: QuoteIndexSession;
  preMarketPrice?: number;
  preMarketChange?: number;
  preMarketChangePercent?: number;
  postMarketPrice?: number;
  postMarketChange?: number;
  postMarketChangePercent?: number;
  /**
   * Whether the quote holds a trade from the pre-market or after-hours
   * session in progress (marketState PRE or POST). False when nothing has
   * traded in it yet: the extended fields, or the price, are then the regular
   * price carried forward, and their flat move is no move. Absent in the other
   * sessions and when the source does not say.
   */
  extendedSessionPrint?: boolean;
  /**
   * The overnight session's price (a US listing trading 20:00 to 04:00 New
   * York, Sunday night to Friday morning, while its exchange is closed): set
   * only while that session is in progress and `price` is an observation from
   * it, beside the closed exchange's marketState. Like an after-hours print,
   * the quote keeps the last regular session's close, move and range.
   */
  overnightPrice?: number;
  /** overnightPrice against the completed regular session's close, as postMarketChange is. */
  overnightChange?: number;
  overnightChangePercent?: number;
  /** A trade printed in the session, or the midpoint of its bid and ask while nothing has traded in it. */
  overnightPriceKind?: "trade" | "mark";
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
  /**
   * When the bid and ask were quoted, in milliseconds, as the source stamps
   * the book; absent when it sends a book without a time. A book can be hours
   * from the trade beside it (an after-hours quote left at 19:55 New York
   * against the 16:00 close), so it is never dated by lastUpdated or
   * lastTradeTime (formatQuoteBookTime).
   */
  bidAskTime?: number;
  open?: number;
  high?: number;
  low?: number;
  mark?: number;
  /** Executed trade, separate from a midpoint or indicative mark. */
  lastTradePrice?: number;
  /** Timestamp of that trade in milliseconds. */
  lastTradeTime?: number;
  provenance?: QuoteProvenance;
  /** Freshness class for the quote data. Provider identity lives in providerId/provenance. */
  dataSource?: QuoteDataSource;
  /**
   * The spot exchange whose own last trade the price is (Coinbase, Kraken), on a coin's quote; absent on the
   * composite price, which blends several exchanges. Sources name the quote by it (`quoteSourceName`).
   */
  priceVenue?: string;
  /**
   * A perpetual contract's whole market row as of this quote (funding, open
   * interest, premium), so every view of the contract reads the figures that
   * came with its price, streamed or fetched.
   */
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
 * How a served enterprise value ties to market cap + total debt (+ leases, `leases`) - cash from the latest balance sheet
 * served beside it.
 * `matches` within 5%; `differs` beyond it (or beyond 2% on the other side of the market cap from net debt), within
 * 0.7x to 1.5x, shown labelled as the provider's; `withdrawn` outside that band, with no EV or EV/revenue; `unchecked`
 * without a recent balance sheet carrying both lines, or where that balance sheet has no minority interest and an
 * earlier one's accounts for the gap (`minorityUnreported`): the provider's figure stands. `computed`: an insurer's or a holding company's EV, which is
 * `computed` itself, its investment book kept in (`investmentsKept`). `not-meaningful`: the EV comes out at or below
 * zero, served as no EV or EV/revenue, with `reason`; shown N/M.
 */
export interface EnterpriseValueCheck {
  status: "matches" | "differs" | "withdrawn" | "unchecked" | "computed" | "not-meaningful";
  /** The provider's enterprise value, served as `enterpriseValue` unless withdrawn, computed or not meaningful; absent when it served none. */
  source?: number;
  /** The currency of the EV and the market cap. Absent, with `marketCap`, only on a not-meaningful source EV the block names no currency for. */
  currency?: string;
  /** The market cap the EV is measured on; absent only on a not-meaningful source EV served without one. */
  marketCap?: number;
  totalDebt?: number;
  /** The balance sheet's lease liabilities the bridge adds to total debt, as FA's net debt does (utils/lease-liabilities); absent when none were added. */
  leases?: number;
  cash?: number;
  /** YYYY-MM-DD of the balance sheet the debt and cash come from. */
  balanceSheetDate?: string;
  /** marketCap + totalDebt + leases - cash. */
  computed?: number;
  /**
   * Minority interest and preferred equity on the same balance sheet (total equity including minority interest less
   * common equity, else what the company's filing tags for its date, `minorityFiled`), where it is positive.
   * `computed` plus this is the EV the provider's is checked against and that stands in for it (bridgeEnterpriseValue).
   */
  minorityAndPreferred?: number;
  /** `minorityAndPreferred` comes from the company's filing: the balance sheet has no equity lines. */
  minorityFiled?: true;
  /**
   * On an `unchecked` check: the balance sheet and its filing give no minority interest, and this earlier balance sheet's
   * accounts for the provider's EV above `computed`, so the provider's figure stands.
   */
  minorityUnreported?: { balanceSheetDate: string; value: number };
  /** `cash` is cash and equivalents alone: an insurer's or a holding company's investments stay in its EV. */
  investmentsKept?: true;
  /** Why the EV is not meaningful (`not-meaningful`), or why a withdrawn EV no balance sheet checked is withdrawn. */
  reason?: string;
  /** A balance sheet in another currency than the market cap: its currency and the rate at its date
   * (`currency` per unit of `from`) that `totalDebt`, `leases` and `cash` were converted at. */
  fx?: { from: string; rate: number };
  /** The provider converted its EV from the statements' currency. */
  convertedFrom?: string;
  /** Withdrawn because the provider applied that conversion twice: its EV over `computed` is the conversion rate. */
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
  /**
   * `filing`: the count a filing reported as of `reportedAsOf`, moved by the split, the cap that count times the price.
   * `provider_cap`: the provider's cap, its share count (`reportedShares`) being from before the split.
   */
  method: "filing" | "provider_cap";
  reportedShares: number;
  reportedAsOf?: string;
  /** The provider's market cap the shown one replaced. */
  providerMarketCap?: number;
}

export interface Fundamentals extends DepositaryReceiptFacts {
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
  /**
   * What the trailing EPS was worked out from where Gloom Cloud did not take
   * its source's: `statements` (net income over shares), `home` (a receipt's
   * home line, per receipt), `cpo` (a CPO line's company, per CPO).
   */
  trailingEpsBasis?: "statements" | "home" | "cpo";
  /**
   * `YYYY-MM-DD`, the last day of the twelve months `revenue`, `netIncome` and
   * `profitMargin` are: the statements' trailing window (Financials' TTM)
   * when they are its figures. Absent when Gloom Cloud cannot tie them to one.
   */
  trailingPeriodEnd?: string;
  /** `statements`: the trailing revenue, net income and margin are the statements' window, in place of figures on no twelve months the EPS is on. */
  trailingIncomeBasis?: "statements";
  /** Provider-reported issuer market cap; marketCapCurrency identifies its units when known. */
  marketCap?: number;
  marketCapCurrency?: string;
  trailingPE?: number;
  /** The price over next fiscal year's consensus EPS; absent when that EPS is not positive or there is none. */
  forwardPE?: number;
  /**
   * Next fiscal year's consensus EPS behind `forwardPE`, per share in the
   * unit of the multiple's price, so the multiple can be repriced from a live
   * quote. Served negative without a multiple (N/M); absent otherwise.
   */
  forwardEps?: number;
  /** The currency `forwardEps` is in. */
  forwardEpsCurrency?: string;
  /**
   * The end of the fiscal year the consensus is for (`2027-12-31` is FY27).
   * Null when the source was asked and had no consensus for next year, or
   * only one from before the listing's last split; absent from a block
   * served before Gloom Cloud read consensus.
   */
  forwardEpsPeriodEnd?: string | null;
  /** When the consensus was read. */
  forwardEpsObservedAt?: string;
  pegRatio?: number;
  enterpriseValue?: number;
  enterpriseToRevenue?: number;
  /** Set where Gloom Cloud checked `enterpriseValue` against market cap + total debt - cash; pairs with that value only. */
  enterpriseValueCheck?: EnterpriseValueCheck;
  /** Explicit provider retractions; omitted fields alone remain eligible for fallback. */
  unavailableFields?: Array<"enterpriseValue" | "enterpriseToRevenue" | "marketCap">;
  /**
   * Why `marketCap` is retracted, with "marketCap" in `unavailableFields`: a depositary receipt its source priced as
   * an ordinary share (the receipt's price times the company's ordinary shares), with no ratio to convert them.
   */
  marketCapUnavailable?: "receipt-priced-as-ordinary";
  operatingCashFlow?: number;
  freeCashFlow?: number;
  freeCashFlowCurrency?: string | null;
  dividendYield?: number;
  dividendYieldBasis?: "forward" | "trailing";
  dividendYieldSource?: "gloom";
  /**
   * Annual dividend per share behind `dividendYield`, in the listing's major
   * currency unit. Served only when its basis matches the yield, so the yield
   * can be repriced from a live quote; absent otherwise.
   */
  dividendRate?: number;
  /**
   * `uneven-regular-payments`: `dividendRate` (a forward one) is the trailing
   * year's regular payments summed, as DVD's forward rate reads a year whose
   * payments differ too widely for one to stand for it (HSBC's three interims
   * beside its final). Absent where the latest distribution is annualized.
   */
  dividendRateBasis?: "uneven-regular-payments";
  revenue?: number;
  netIncome?: number;
  eps?: number;
  /**
   * Where `eps` and `trailingPE` come from: `filed-quarters` when `eps` is the
   * diluted EPS of the last four filed quarters (or the fiscal year they end
   * with), as PEB and GE read the statements, its last period ending
   * `trailingEpsPeriodEnd`, and `trailingPE` the price over it; `served` when
   * those quarters give none (or one that cannot be priced: see
   * time-series/filed-trailing-eps) and both are Gloom Cloud's trailing
   * figures, including a P/E it serves with no EPS (a fund's). Absent when
   * there is neither an EPS nor a P/E.
   */
  trailingEpsSource?: "filed-quarters" | "served";
  trailingEpsPeriodEnd?: string;
  scopedEarnings?: { eps: number; currency: string; periodEnd: string; epsAvailableAt: string; priced: boolean } | null;
  /**
   * Why a multiple is withdrawn though its figures are numbers (utils/share-multiples): a warrant's price over its
   * company's EPS, a receipt's with no ratio on record, an EPS that is not net income over the shares. The multiple
   * itself is absent; every view reads it as N/M with this reason.
   */
  notMeaningful?: Partial<Record<"trailingPE" | "forwardPE" | "pegRatio", string>>;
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
   * The dividends the row holds by the issuer's own dividend announcement
   * forms (an HKEX listing's): each in the row's currency, summing to its
   * amount, a special marked, with the form's type and where it is published.
   * Absent where no form speaks for the row, and from older servers.
   */
  parts?: { amount: number; special: boolean; type: string; form: { url: string; publishedOn: string } }[];
}

/**
 * A distribution the issuer has declared and not yet paid, as the source
 * states it. Kept apart from paid `dividends`; issuer-confirmed declarations
 * enter ex-date-based cash figures once ex-dated, with any conversion estimate.
 */
export interface DeclaredDividendAction {
  exDate: string;
  /** Per share, in the listing's dividend currency (`currency`). */
  amount: number;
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

/**
 * How a reported EPS relates to the company's statements: `gaap` is the
 * quarter's diluted EPS as the statements report it; `adjusted` is the
 * consensus-basis figure, which leaves out items the statements include.
 */
export type EarningsEpsBasis = "gaap" | "adjusted" | "company-adjusted" | "street";

export interface FilingEpsDetails {
  gaapEps?: number;
  streetEps?: { actual: number; estimate: number | null; analysts: number | null; actualBasis: "including-stock-compensation" | "street" };
}

/** A report that is out, a date the company announced, or a date projected from its past reports. */
export type EarningsDateStatus = "reported" | "confirmed" | "projected";

export interface EarningsAction extends FilingEpsDetails {
  reportedRevenue?: { amount: number; currency: string; source: "press-release"; periodKind: "quarter"; fiscalPeriod: string };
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
  /**
   * What each paid row was declared as when the company declares in another
   * currency than the listing pays (BP's dollars beside its London pence), per
   * ordinary share, keyed by the paid row's ex-date. Absent elsewhere and from older servers.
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
 * A business demerged out of a listing (Tata Motors' commercial vehicles into
 * TMCV): the listing's price falls by that business's value on the ex-date,
 * which is no market move.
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
   * Who published the description and where, when it is quoted from a
   * document rather than the data provider's own text: a fund's issuer page,
   * or the key facts its exchange publishes.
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

/**
 * Statement lines a source can declare unavailable for one period. A declared
 * gap survives merges and caches, and charts never recompute it, for example
 * as the full year minus the other quarters.
 */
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
   * gives it (`value`): a derived line's later year to date, with the earlier one subtracted from it
   * (`subtract`, or `subtractDocument` alone from a server that does not give its page and figure).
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
   * company's announcements and the earlier ones from a source that defines a line otherwise. Absent where
   * the quarters may be summed.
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
 * What a statement row's figures got for the splits after them (market-data/statement-split-basis): moved across them,
 * withheld, or kept, already on their basis. EPS and the weighted counts it is struck on are one kind, the balance
 * sheet's period-end counts the other: a filer restates the first for a split before it issues its figures, never the
 * second.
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
  epsBasis?: import("../utils/sec-eps-basis").SecEpsBasis;
  /**
   * Share splits that went ex after every filing on file, so no figure here reflects them, while the listing's
   * prices and served share count do (market-data/statement-split-basis): `adjusted` when the row's EPS and share
   * counts were moved onto the basis the listing trades on, `withheld` when they could not be told to be from
   * before the splits and were left out.
   */
  tradingBasis?: StatementTradingBasis;
  date: string;
  /** Source of the fiscal period date; does not establish metric publication dates. */
  dateSource?: "sec" | "provider";
  /**
   * The accounting standard the issuer reports in, from the taxonomy of its latest annual report to the SEC (10-K,
   * 20-F or 40-F): BABA's 20-F is US GAAP, NVO's IFRS. Absent for a company that files none with the SEC.
   */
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
  /**
   * The trades of one venue alone, when the market's volume for the bar is unavailable: never its volume, so no sum
   * or comparison with a day's count takes it.
   */
  venueVolume?: { venue: string; volume: number };
  /**
   * What the bar's volume counts, when the source says: `aggregate` for a
   * total across venues (a coin's daily bar), `3 spot venues` for a sum over
   * those (a coin's intraday bar).
   */
  volumeBasis?: string;
  /** The bar's period had not ended when it was served: its close is the latest price, and it may have no volume yet. */
  partial?: boolean;
  quoteOnly?: true;
  quoteDerived?: true;
  /** The bar's prices were rebuilt from shorter bars where the source left it empty or too coarse. */
  filled?: boolean;
  /** A future's session that has closed but whose settlement is not confirmed yet: its close is the last trade. */
  unsettled?: boolean;
  /** A separately dated closing observation, not another intraday bar. */
  sessionClose?: boolean;
  /** An index session's last intraday bar, which ends before its close: its closing print was not at hand. */
  beforeClose?: boolean;
  /**
   * The source served the bar in the wrong unit (a tenth or a hundredth of its price, ten or a hundred times its
   * volume): the factor its prices were multiplied by to match the bars around it; its volume was divided by it.
   */
  rescaled?: number;
  /** A continuous future's bar (NG=F): the contract it closes on (NGZ26). A change from the bar before is a roll. */
  contract?: string;
  /** A currency pair's daily bar whose source repeated its open as its close: the close is the next session's open. */
  closeRebuilt?: boolean;
  /**
   * A currency pair's daily bar whose source repeated its open as its close, which no next open in its week rebuilds
   * (none, or one over 5% away): its close is no day's close, and returns leave the bar out
   * (pricePointCloseCopied).
   */
  closeCopied?: boolean;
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

/**
 * The inputs behind a forward multiple history. Providers only serve today's
 * consensus, so the past is the pre-report consensus per quarter plus whatever
 * the cloud has recorded day by day since it started observing the listing.
 */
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
   * Gloom Cloud reads this listing's statements from its SEC filings, which did not answer in time: the rows are
   * its other source's, on that source's definitions (a total debt with or without finance leases), and a read
   * minutes later serves the filed ones.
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
 * Units of `to` per unit of `from` at our daily FX closes on the balance sheet's `date`, or the last trading day
 * before it (`closeDate`): what the enterprise value bridge converts a balance sheet's debt and cash at, as Gloom
 * Cloud's bridge does (CNY/HKD 1.0921 for Pop Mart's June 2026 sheet).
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
  /**
   * The quote cannot be priced: it is from before the chain's session, or its
   * ask is under intrinsic value. Its bid and ask are shown, marked stale; no
   * implied volatility, greek or surface point is read from it.
   */
  quoteStale?: boolean;
  /**
   * The source's bid was above its ask, which no one can trade. After a
   * stock's options close at 16:00 New York some exchanges keep quoting while
   * the others' closing quotes stand, and a move after the close crosses the
   * two. Gloom Cloud serves such a quote with bid and ask 0, `quoteStale` set.
   */
  quoteCrossed?: boolean;
  /**
   * A contract adjusted for a corporate action (root ETHA1 beside ETHA): it
   * prices another deliverable, so a chain lists it only when asked to, with
   * what it delivers ("15 ETHA + 120.5 USD cash"; null when the source does not say).
   */
  adjusted?: { root: string; deliverable: string | null };
  /**
   * A venue's own mark, for a venue that marks every contract (Deribit): the
   * premium in `currency`, its implied volatility (a decimal) and Black-76
   * greeks at the expiry's forward (delta per 1.00, gamma per 1.00, vega per
   * volatility point, theta per calendar day). These replace the solved ones.
   */
  mark?: OptionMark;
  /**
   * The premiums in the coin a venue quotes them in (Deribit's BTC and ETH
   * options); null where there is none. The contract's own prices are these
   * at the expiry's forward.
   */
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
  /**
   * The rate the venue prices its premiums at (Deribit marks at zero); the
   * model rate when absent, as for US listed options.
   */
  rate?: number;
  /** The venue a chain is listed on when it is not a US options exchange (Deribit). */
  venue?: string;
  /**
   * The session the chain's open interest counts, YYYY-MM-DD, as Gloom Cloud
   * states it; null when none of its counts is dated. Absent from a source
   * that does not say (an older server, another provider).
   */
  openInterestAsOf?: string | null;
}
