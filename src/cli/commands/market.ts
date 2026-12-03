import { splitShareTerms } from "../../market-data/split-terms";
import { ESTIMATED_PER_SHARE_NOTE, isEstimatedPerShare, withEstimateMark } from "../../utils/estimated-per-share";
import {
  adjustedForText, adjustmentsAfter, demergerSuccessor, priceAdjustment, priceAdjustments, publishedDividend, publishedEps, withPriceAdjustmentKinds,
} from "../../market-data/price-adjustments";
import { logFailure } from "../../utils/log-failure";
import { optionsChainSymbol } from "../../utils/options";
import { isTransientFailure } from "../../api-client/errors";
import { normalizeTickerSymbol } from "../../tickers/search/ranking";
import type { CliCommandDef } from "../../types/plugin";
import { TIME_RANGES, type TimeRange } from "../../time-series/range";
import { CHART_RESOLUTION_STEP_MS, isIntradayResolution, RANGE_HISTORY_RESOLUTION } from "../../time-series/resolution";
import { yearToDateStartIndex } from "../../market-data/market/year-to-date";
import { barCloseSession } from "../../market-data/market/bar-period";
import { regularSessionCloseOn } from "../../market-data/market/freshness";
import type { EarningsEvent, MarketDataRequestContext, QuoteBatchResult, QuoteSubscriptionTarget, SecFilingItem } from "../../types/data-provider";
import { companyDataNotes, type CompanyFrom } from "../../types/company-from";
import type { NewsArticle, NewsFeed, NewsQuery } from "../../news/types";
import { listedRowHeadline, newsSummaryLine, routineNoticeFields } from "../../news/news-model";
import { shortStoryId } from "../../news/story-id";
import type {
  AnalystResearchData,
  CorporateActionsData,
  DemergerAction,
  HolderData,
  PricePoint,
  Quote,
  SplitAction,
  TickerFinancials,
} from "../../types/financials";
import { currencyPriceMinDigits, formatMarketPrice, formatMarketPriceWithCurrency, nearParCoinPriceDigits, penceFigure, quoteFormatOptions, withCurrencyMinorDigits } from "../../market-data/market/format";
import { INDEX_POINTS_EXPORT_UNIT, indexBarVolume, isIndexLevel, quoteVolumeCurrency, reportedQuoteVolume, YIELD_INDEX_EXPORT_UNIT } from "../../market-data/market/index-level";
import { calendarVenue, changeBasisJson, changeBasisLabel, changeBasisNote, closeDayLabel, futuresQuoteFromSettle, printPredatesChangeBasis, quoteChangeBasis, quotePreviousCloseDate, quoteSettleText } from "../../market-data/market/change-basis";
import { asOfClock } from "../../market-data/quotes/time";
import {
  EXTENDED_SESSION_LABELS,
  extendedPrintTime,
  getExtendedSessionDisplay,
  getQuoteSessionFields,
  getRegularSessionDisplay,
  headlineCloseDate,
  quoteHeadlineTime,
  quoteSessionLabel,
  quoteSessionStateLabel,
  type ExtendedSession,
} from "../../market-data/market/status";
import { MISSING_VALUE, formatCompact, formatCurrency, formatDistributionAmount, formatNumber } from "../../utils/format";
import { withCliServices, withMarketData } from "../context";
import { isoDate, parsePositiveInt, requireOneArg, takeFlag, takeFlagOption, takeOption, typedCompanyName } from "./command-utils";
import type { BuiltinCliCommandDef } from "../command-options";
import { CLI_COMMAND_GROUPS, TABLE_SECTION_OPTION } from "../help";
import { CLI_EXIT_CODES } from "../exit-codes";
import {
  formatChangePercentCell,
  formatCountCell,
  formatFractionPercentCell,
  formatPriceRange,
  quoteChangeText,
  roundedPercent,
} from "../helpers";
import { cliArrow, cliStyles, colorBySign, renderSection, renderStats } from "../../utils/cli-output";
import { filledPeriodsNote, financialStatementBasisNote, stalePeriodNote, statementHistoryNotes } from "../../utils/financial-statements";
import { hasEarlierGfRevenue } from "../../time-series/fundamentals/history-link";
import { priceBasisBreaks, priceBasisDrawdownNotice } from "../../market-data/market/split-price-basis";
import { formatPerShareNumber } from "../../utils/reported-money";
import { isCurrencyPairListing } from "../../utils/fx-market-hours";
import {
  analystReferenceMetadata,
  analystUpside,
  buildAnalystOverview,
  formatRatingReason,
  ratingReason,
} from "../../plugins/builtin/research/analyst-model";
import { hasAnalystCoverage, loadAnalystResearch, noAnalystCoverageText } from "../../plugins/builtin/research/client";
import { optionExpiryFacts, optionSnapshotFreshness } from "../../plugins/builtin/shared/volatility/option-snapshot";
import {
  awaitingFirstDelayedPrint, dailyCloseSessionLabel, dailyCloseText, isQuoteStaleForCurrentSession, noPrintsTodayText, nominalPriceText,
  nominalSessionLabel,
} from "../../market-data/quotes/freshness";
import {
  coinOptionsAlternativesText, isCoinWithoutOptions, isOptionsUnavailableError, optionsListingCoverageTitle, optionsUnavailableDetails, optionsUnavailableTitle,
} from "../../market-data/options-alternatives";
import {
  atReportTtmRate, cliFuturesContract, futuresContractMetrics, exportedDividendFundamentals, fundamentalsReportTables, loadDividendDistributions,
  loadReportFundFacts, renderFundamentalsReport, writesCurrencyCodes,
} from "./ticker";
import { createBaseConverter } from "../base-converter";
import { loadStatementFilings } from "../statement-filings";
import { loadBankFigures } from "../bank-section";
import { latestFinancialPeriod } from "../../utils/latest-financial-period";
import { commandWord } from "../../utils/shell-word";
import type { FuturesContractTermsPayload } from "../../api-client/futures-curve";
import { currencyCodeLabel, currencyUnitLabel, resolveCurrencyUnit } from "../../utils/currency-units";
import { fxRateDigits, quotedFxPair } from "../../utils/currency-pair";
import {
  futuresContractLines, futuresPricePer, futuresPriceUnit, futuresPriceUnitLabel, futuresRollLines, futuresTickOption, isFuturesInstrument, loadFuturesContractTerms, loadFuturesPriceUnit, loadUsdPerMmbtu,
  usdPerMmbtuText, type UsdPerMmbtu,
} from "../../market-data/futures-contract";
import { isContinuousFuture } from "../../market-data/futures-roll-returns";
import {
  chainHasExpiry,
  formatExpiryList,
  loadOptionModelInputs,
  loadOptionsChainOpenInterest,
  chainCoinCurrency,
  chainHasFilledIv, chainHasSolvedIv,
  formatCoinPremiumCell,
  formatOptionDeltaCell,
  formatOptionDollarCell,
  formatOptionGammaCell,
  formatOptionIvCell,
  formatOptionLastCell,
  formatOptionQuoteCell,
  isMarkedChain,
  MARKED_OPTION_FIELDS,
  OPTION_MODEL_RATE,
  OPTION_VOLATILITY_FIELDS,
  OPTIONS_USAGE,
  optionRows,
  optionsBasisFields,
  optionsBasisFootnote,
  optionsChainExport,
  parseOptionExpiration,
  takeExpirationOption,
  valueChainAtModelSpot,
  type OptionsChainBasis,
} from "./options-chain";
import { optionExpiryClock } from "../../plugins/builtin/shared/volatility/option-export";
import { optionQuoteSession } from "../../plugins/builtin/shared/volatility/quote-session";
import {
  expirationHint, expiredExpiryText, expiryIsoDate, isLiveOptionExpiry, liveDefaultExpiry, liveOptionExpiries, missingExpiryMessage,
  OPTION_EXPIRATION_FORMAT, OPTION_EXPIRATION_PLACEHOLDER, optionExpiryVenue, withLiveExpiryList,
} from "../../utils/option-expiry";
import { calendarMonthsBefore, DATE_OPTION_EXAMPLES, isoDateOption, isoDateToday } from "../../utils/calendar-date";
import { apiClient } from "../../api-client";
import { CLOUD_QUOTE_DELAY_MINUTES } from "../../api-client/plan-rules";
import { exchangeReleaseDate, type ExchangeAnnouncementsPayload } from "../../api-client/exchange-announcements";
import {
  listingAnnouncementsPage, exchangeAnnouncementsPublisher, formatExchangeReleaseDate, isRoutineReturn, listsExchangeAnnouncements, type ExchangeAnnouncementsPage,
} from "../../utils/exchange-announcements";
import { dailyFxLeg, fxCloseOnDate, fxCloseOnOrBefore, loadDailyFxCloses, type FxCloseReading } from "../../market-data/fx-closes";
import { zonedDateTimeParts } from "../../utils/zoned-date-time";
import { declaredDividendCash, declaredDividends } from "../../utils/declared-dividends";
import {
  DEFAULT_LEAPS_CRITERIA, LEAPS_EXTRA_COLUMNS, LEAPS_USAGE, parseLeapsCriteria, runLeapsScreen, takeLeapsOptions,
} from "./options-leaps";
import type { CliResultColumn } from "../result";
import type { PriceHistoryResult } from "../../types/price-history";
import {
  exportNumber,
  exportRowsTable,
  reportFooterLines,
  selectReportTables,
  type CliReportTables,
} from "../report-tables";
import { historyCoverageNotice, WindowBeforeFirstBarError } from "../../sources/history-coverage";
import { fetchHistoryResult } from "../../sources/history-result";
import { settleWithin } from "../../utils/async-deadline";
import { demergerRuns, hasPriceBreak, historyAdjustmentNote, historyDemergerNote, SPLIT_FLAG, withDemergerFlags, withPriceAdjustmentFlags, withSplitFlags } from "../history-demergers";
import type { FxInterventionsPayload } from "../../api-client/fx-interventions";
import {
  fxInterventionLatestNote, fxInterventionPair, fxInterventionWindowNote, loadFxInterventions, type FxInterventionPair,
} from "../../market-data/fx-interventions";
import { maxDrawdownText, maxRunUp, maxRunUpText, measuredUntil } from "../../utils/max-drawdown";
import { ALL_HISTORY_REACH_MONTHS, subtractTimeRange } from "../../time-series/date-window";
import { historyFirstBarDay, isPastPriceWindow, loadPriceWindowHistory, PRICE_WINDOW_FORMATS, PRICE_WINDOW_FROM_HELP, PRICE_WINDOW_TO_HELP, priceWindowInterval, priceWindowText, readPriceWindow, type PriceWindow } from "../../utils/price-window";
import {
  BAR_INTERVAL_LABELS,
  closedPeriodBarDay,
  formingPeriodBar,
  historyBarStatusNote,
  venueTradingDay,
  historyCoverageWarning,
  historyExportUnit,
  historyFacts,
  historyFlagNote,
  historyOpenNote,
  historyCopiedCloseNote,
  historyWickNote,
  historyContractDrawdown,
  historyRollNote,
  historyThinNote,
  historyGapNote,
  historyJumpNote,
  historyRescaleNote,
  historyUnbrokenFrom,
  dailyRebuildSpans,
  historyIntervalsByRange,
  historyMissingVolumeNote,
  historyVenueVolumeNote,
  historyNotes,
  historyReportsVolume,
  historyPriceDecimals,
  historyRolls,
  historyRows,
  historyTextVolumes,
  historyUnit,
  quotedPriceDivisor,
  withDailyRebuiltBars,
  historyVolume,
  historyVolumeBasis,
  historyVolumeNote,
  type HistoryRow,
  type HistoryUnit,
  type HistoryVolume,
} from "../history-rows";
import { backAdjustedDrawdown, backAdjustHistory, contractCloses, stitchedRollsNote, type BackAdjustMethod } from "../history-back-adjust";
import {
  historyExportColumns,
  historyExportStatus,
  historyFailureRow,
  oneLineFailure,
  symbolListNotes,
  type HistoryListRow,
} from "../history-export";
import { catalogSeriesId, loadCatalogSeriesHistory, type CatalogSeriesHistory } from "../history-catalog-series";
import { fail, failWithError, isCliFailure, NO_DATA_CODE } from "../errors";
import { createConcurrencyLimiter, mapWithConcurrency } from "../../utils/concurrency";
import { CLOSE_COPIED_FLAG, MISSING_VOLUME_TEXT } from "../../utils/price-history-integrity";
import { CRYPTO_BOARD_HINT, quoteNotes } from "./crypto-hints";
import { bareFuturesCode, futuresBoardContract, futuresContractByCode, tickDecimals, treasuryFuturesTick } from "../../market-data/futures-board";
import { futuresListingVenue } from "../../utils/futures-generic";
import { commodityNamedIn, commoditySearchName } from "../../market-data/commodity-names";
import { newsEmptyMessage } from "./news-hints";
import { centralBankInNews, centralBankShortNamed } from "../../utils/central-banks";
import {
  closestStoriesReason,
  commodityNewsRoute,
  commonWordCandidate,
  metalCodeNewsRoute,
  type MetalNewsRoute,
  isTypedNewsWord,
  metalNewsHeading,
  metalNewsRoute,
  newsFallbackText,
  newsSearchHeading,
  newsSearchText,
  newsSearchTextProblem,
  newestFirst,
  noMetalStoriesMessage,
  searchCentralBankStories,
  centralBankNewsReason,
  noStoriesMessage,
  quotedSearchCommand,
  searchClosestNewsStories,
  searchNewsStories,
  wordMeansMore,
} from "./news-search";
import { displayTimeZone, formatUtcDayTime, formatUtcTime, localTimeSuffix, parseReportTime } from "../../utils/utc-time";
import { localReportTiming } from "../../utils/report-timing";
import { DAY_SO_FAR_TEXT, dailyOrLongerBarSize, reconcileUsDailyClose, withSessionBar } from "../../time-series/session-bar";
import { requestedBarSize } from "../../time-series/bar-spacing";
import { isFiniteNumber } from "../../utils/guards";
import { exportedFundamentals } from "../../utils/price-earnings";
import { withFinancialEnterpriseValue } from "../../utils/fundamentals";
import { fundamentalsFreshness, quotesFreshness, rowsFreshness, valuationFreshness } from "../freshness";
import { fxPairListing, fxQuoteRateMove, fxQuoteRateObservation, METAL_NAMES, readFxQuoteRate } from "../fx-quote-rate";
import { quoteBarNotes } from "../../market-data/quotes/intraday-bar";
import { cedearRatioText, depositaryPairText, isReceiptSide, listingCedearRatio, listingDepositaryPair } from "../../market-data/depositary-pair";
import { isPesoDollarPair, loadPesoDollarRates, pesoDollarRateLines, pesoDollarRatesJson } from "../peso-dollar-rates";
import { withBalanceSheetRate } from "../../market-data/quotes/balance-sheet-rate";
import { regularSessionMarketCapitalization, regularSessionValuationPrice } from "../../market-data/quotes/regular-session-valuation";
import { atLivePriceEarnings } from "../../market-data/quotes/live-valuation";
import { quoteSourceName } from "../../market-data/quotes/export-identity";
import { viewMarketCapitalization } from "../../utils/market-capitalization";
import {
  barHistoryFreshness,
  barResolutionFromDates,
  cloudNewsFreshness,
  cloudRealtimeAccess,
  REPORTED_DATA,
  SEC_FILING_ROWS,
  SEC_FILINGS,
} from "../../plugins/builtin/shared/report-freshness";
import {
  displayEarningsEpsBasis,
  earningsActionForReport,
  earningsDateStatus,
  earningsDetailParts,
  epsBasisName,
  isProvisionalActual,
  quarterLabel,
  showsEpsBasis,
  unconfirmedAdjustedEps,
} from "../../plugins/builtin/shared/earnings-report";
import {
  calendarEventOf,
  listingDay,
  newYorkDay,
  resolveCalendarEvent,
  resolveListingEvents,
  withResolvedEarnings,
  type ResolvedEarningsEvent,
} from "../../plugins/builtin/shared/earnings-calendar";
import {
  coinListingNotes,
  EXCHANGE_OPTION,
  listingHeading,
  listingIdentity,
  listingTitle,
  listingVenues,
  listingChoiceNotes,
  listingReadNotes,
  failUnchosenListing,
  futureByWordLine,
  loadBareVenues,
  isMovedSymbolFailure,
  loadForListing,
  ownedCodeNotes,
  loadListingQuote,
  loadListingQuoteAnswer,
  listingFateLoader,
  meantQuestion,
  movedSymbolLine,
  ListingArgError,
  isNoProviderError,
  isTitleCaseWord,
  requireCliListing,
  resolveCliListing,
  joinCompanyNameWords,
  resolveNamedListing,
  MAX_CHOICE_LOOKUPS,
  type CliListing,
  type ListingIdentity,
} from "../listing-arg";
import { currencyNameMiss, currencyNameStop } from "../currency-name-hint";
import { liveCompanyQuestion } from "../company-name-hint";
import { bareListingNote, listingFateNotes, loadNoQuoteLastTraded, noLongerTradingNote, noQuoteLastTraded, noQuoteLastTradeNote, searchRecordedListingEnd, SUCCESSOR_CHANGE_WAIT_MS, tradingListing, usVenueOf, type NoQuoteLastTrade } from "../../tickers/listing-fate";
import { isYieldIndexSymbol } from "../../tickers/index-roots";
import {
  analyzeTaxEquivalent, distributionBasis, loadTreasuryTenors, noBondFigures, parseTaxRates, TAX_RATE_HELP_OPTIONS, taxEquivalentJson, type TaxRates,
} from "../../market-data/tax-equivalent";
import { CBOE_YIELD_INDEX_CLOSE } from "../../plugins/builtin/shared/treasury-cutoffs";
import { earningsCalendarFailure, earningsChoiceNote, earningsDateLabel, undatedListingNote } from "../earnings-calendar";
import { formatBasisPoints, toBasisPoints } from "../../utils/basis-points";
import { isUnservedWithoutReason, notATickerSymbol, providerMissReason } from "../../sources/provider-errors";
import { isNetworkFailure } from "../../utils/network-failure";
import { withSavedCopy, type ReportFreshness } from "../pane-functions/freshness";
import { isNotATickerMessage } from "../not-a-ticker";
import { useKnownCoins } from "../board-coins";
import { suggestUsTicker, type ListingSuggestion } from "../listing-suggestion";
import { quotedPhrase, sameListingKey, securityInputKey, splitSymbolArgs, symbolInputKey, uniqueSecuritySymbols } from "../symbol-args";
import { isCompanyNameInput } from "../../tickers/company-name-listing";
import { readNameEntries, readNameEntryGroups, readPhraseArgument } from "../name-entries";
import { readSymbolList, SymbolListError, type TypedForm } from "../symbol-list";
import { notASymbolError, type NotASymbolError } from "../symbol-cells";
import { cliPerpetualContract, perpetualContractStats, type PerpetualContractPayload } from "../perpetual-contract";
import { isSubMinuteInterval, knownGapMessage, subMinuteDataMessage } from "../known-gaps";
import { phraseSearchReport } from "./search";
import { secRegistrantMismatchMessage, SecRegistrantMismatchError, areDifferentCompanies } from "../../sources/sec-registrant";
import { isCryptoPairSymbol, isRoundTheClockCoin } from "../../utils/crypto-pair";
import { canonicalExchange, isUsEquityExchange, isUsListingExchange } from "../../utils/exchanges";
import { listingSuffixVenue } from "../../sources/listing-symbols";
import { classifyInstrumentType, resolveTickerInstrumentKind } from "../../tickers/instrument-kind";
import { fundCorporateActions, INCOMPLETE_DISTRIBUTIONS, isIndianEtfListing } from "../../market-data/fund-actions";
import {
  describeFormerIssuer, describeTickerChange, movedAwayChange, startTickerChangeLookup, tickerChangeLine, type FormerIssuer, type TickerChange,
} from "../../tickers/ticker-changes";
import { noSecReportsNotice, nonUsSecListingVenue, secFilingItemCodes } from "../../utils/sec";
import type { MarketContext } from "../types";
import { windowRows } from "../row-window";
import { answerQuote, errorMessage, indexFormRead, notUsTickerSentence, withJoinedCompanyNames, type QuoteAnswer } from "../quote-answer";
import { QUOTE_PROGRESS_MIN_SYMBOLS, quotesWithRetries } from "../quote-list-reads";
import { listProgressNotice } from "../list-progress";
import { crossRate, describeFxConversion, describeFxLegs, describeFxRate, formatFxAmount, formatFxRate, FX_USAGE, fxSideCode, fxSubUnit, fxUnitRate, parseFxArgs, type FxQuotedFigure, type FxRequest } from "../fx-pair";
import {
  describeCarrySides,
  describeShortRate,
  forwardCarry,
  shortRateGrowthText,
  formatForwardPoints,
  formatSignedPercent,
  IMPLIED_FORWARD_LABEL,
  impliedForward,
  parseForwardTenor,
  shortRateFor,
} from "../fx-forward";
import { unavailableOnServer } from "../../plugins/builtin/shared/cloud-resource";

/** `08:00`: an instant's UTC clock. */
const utcClock = (time: number) => new Date(time).toISOString().slice(11, 16);

/** `fx`'s forward form, for its usage line. */
const FX_FORWARD_USAGE = "fx [amount] <base>/<quote> --forward <tenor>";
import {
  holderListFacts,
  holderListPeriod,
  holderShareBasisMarker,
  holderShareBasisNote,
  holderValueBasis,
  moneyColumnHeader,
  nonUsHolderCaveat,
  sharedReportDate,
} from "../../plugins/builtin/holders/report-header";
import { formatPercentHeld, holderValueCurrency } from "../../plugins/builtin/holders/format";
import {
  holderReportColumns,
  holderReportDates,
  holderReportNotices,
  holderPercentBasisNotes,
  holderStakesReported,
  holderReportRows,
  holderReportUnits,
  unvaluedHoldersNote,
} from "../../plugins/builtin/holders/report-rows";
import { fetchBeneficialOwners } from "../../plugins/builtin/holders/beneficial-client";
import { noHoldersAnswer } from "../../plugins/builtin/holders/fund-holders";
import { centralBankEventsMessage } from "../central-bank-events";
import { classSharesAsOf, classSharesToday } from "../../plugins/builtin/holders/client";
import {
  HOLDER_ROWS_MAX,
  indexedHoldersPartialNote,
  indexedHolderUnits,
  indexHolderTicker,
  loadIndexedHolders,
  withIndexedHolders,
} from "../../plugins/builtin/holders/index-holders";
import { loadShownSecFilings } from "../../plugins/builtin/sec/forms";
import { currentReportItemsLabel, form4TradeText, hiddenFilingsMetadata, hiddenFilingsNote, type HiddenFilings } from "../../utils/sec-filings";
import { INSIDER_REPORT_FILINGS, loadParsedInsiderFilings } from "../../plugins/builtin/insider/client";
import { insiderEmptyNotice, loadHomeInsiderReportsNote } from "../../plugins/builtin/insider/issuer";
import { buildInsiderSummary } from "../../plugins/builtin/insider/model";
import {
  BENEFICIAL_REPORT_COLUMNS,
  beneficialCoverageNotices,
  beneficialListComplete,
  beneficialListFacts,
  beneficialListUnreadable,
  beneficialReportLegend,
  beneficialRouteForm,
  buildBeneficialReportRows,
  HOLDER_FORMS,
  parseHolderForm,
  type HolderForm,
} from "../../plugins/builtin/holders/beneficial-report";

/** The ranges `history` takes: the chart ranges, and YTD, which runs from the prior year's last close. */
type HistoryRange = TimeRange | "YTD";
const HISTORY_RANGES: HistoryRange[] = [...TIME_RANGES.slice(0, TIME_RANGES.indexOf("1Y")), "YTD", ...TIME_RANGES.slice(TIME_RANGES.indexOf("1Y"))];
const VALID_RANGES = new Set<HistoryRange>(HISTORY_RANGES);
const VALID_NEWS_FEEDS = new Set<NewsFeed>(["latest", "top", "breaking", "ticker", "sector", "topic"]);

type QuoteCliRecord = Omit<QuoteBatchResult, "error"> & {
  error: string | null;
  /** The listing the row is, named from its saved ticker when the quote names nothing. */
  listing?: { name: string | null };
  listingEnd?: "DELISTED" | "INACTIVE";
  /** A futures row's contract, terms and latest confirmed settlement, as `ticker` reads them. */
  futuresContract?: FuturesContractTermsPayload;
  priceUnit?: string;
  /** The quote of the root's front contract, for a futures row that prices another one (NGF27, NG2). */
  futuresFront?: Quote;
  /**
   * A per-MWh gas price (Dutch TTF) in dollars per MMBtu, the unit Henry Hub
   * trades in, converted at the day's rate: one unit of the quote's currency in dollars.
   */
  usdPerMmbtu?: UsdPerMmbtu;
  /** A perpetual row's market, funding per eight hours and open interest. */
  perpetualContract?: PerpetualContractPayload;
  /** The symbol changed: its issuer moved to another symbol, or its holder had another before. */
  tickerChange?: TickerChange;
  /** The company that last held the symbol merged into another, which trades under its own symbol now (GOGL, CMBT). */
  formerIssuer?: FormerIssuer;
  /** A bare symbol read on a listing abroad that is one slip from a US ticker: the US ticker it was most likely typed for. */
  usSuggestion?: ListingSuggestion;
  /** A list's entry the row is for, as typed (`USDJPY Curncy`, `ＵＳＤＪＰＹ`). */
  input?: string;
  /** The entry of an earlier row of the list that is the same listing, which this row repeats. */
  duplicateOf?: string;
};
type FinancialsCliData = TickerFinancials & {
  symbol: string;
  exchange: string;
  providerId: string | null;
};

/** The ranges as other tools spell them, which `--range` reads too: a week of sessions is 5d. */
const HISTORY_RANGE_ALIASES = "5d, 1mo, 3mo, 6mo, 1y, 5y and max";

/**
 * A range as typed, in any case and as other tools spell it: `1mo`, `1m` and
 * `1 month` are 1M, `1wk` and `5d` (a week's five sessions) 1W, `5yr` 5Y,
 * `max` ALL.
 */
function readHistoryRange(value: string): HistoryRange | null {
  const typed = value.trim().toUpperCase().replace(/\s+/g, "");
  if (typed === "MAX") return "ALL";
  const spelled = /^(\d+)(D|DAYS?|W|WKS?|WEEKS?|M|MOS?|MONTHS?|Y|YRS?|YEARS?)$/.exec(typed);
  const range = (spelled ? `${spelled[1]}${spelled[2]![0]}` : typed) as HistoryRange;
  if (range === "5D" as HistoryRange || range === "7D" as HistoryRange) return "1W";
  return VALID_RANGES.has(range) ? range : null;
}

/**
 * The range a symbol's place holds, typed as a count and a unit (`1mo`, `3m`,
 * `5 days`), or null. `history CC=F 1mo` loaded 1MO, a Milan listing, beside
 * cocoa. A bare word stays a symbol: ALL and MAX are listings, and YTD only
 * means a range after --range.
 */
function rangeTypedAsSymbol(entry: string): HistoryRange | null {
  return /^\s*\d+\s*[a-z]+\s*$/i.test(entry) ? readHistoryRange(entry) : null;
}

function parseRange(value: string | undefined, ctx: Parameters<CliCommandDef["execute"]>[1]): HistoryRange {
  const range = readHistoryRange(value ?? "1Y");
  // A date (2026/08/01, 2026-08-01, 2026) is where bars start, which --from takes; --range is a span back from now.
  const from = range ? null : rangeTypedAsDate(value ?? "");
  if (from) {
    ctx.fail(`--range takes a span back from now, such as 3M or 1Y; ${value} is a date.`,
      `For the bars from ${from}: --from ${from}${from.length > 4 ? "" : " (a year alone is from its first day)"}, with --to for an end.`);
  }
  if (!range) ctx.fail(`Unknown range "${value}".`, `Use one of ${HISTORY_RANGES.join(", ")}, or ${HISTORY_RANGE_ALIASES}.`);
  return range!;
}

/** A date typed for --range, as --from takes it (2026-08-01 for 2026/08/01 or 2026.08.01, a year as is); null for anything else. */
function rangeTypedAsDate(value: string): string | null {
  const typed = value.trim();
  if (/^(?:19|20)\d{2}$/.test(typed)) return typed;
  const date = /^((?:19|20)\d{2})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(typed);
  if (!date) return null;
  const iso = `${date[1]}-${date[2]!.padStart(2, "0")}-${date[3]!.padStart(2, "0")}`;
  return Number.isNaN(Date.parse(`${iso}T00:00:00Z`)) ? null : iso;
}

function parseNewsFeed(value: string | undefined): NewsQuery["feed"] | undefined {
  return value && VALID_NEWS_FEEDS.has(value as NewsFeed) ? value as NewsQuery["feed"] : undefined;
}

/**
 * The entries of a command's arguments (`splitSymbolArgs`), each once however
 * its case or share class was written: `AAPL aapl BRK.B BRK-B` is AAPL and
 * BRK.B. An entry with a space, from a comma list or pasted lines, keeps its
 * case: it may be a company's name, which `readSymbols` says.
 */
function normalizeSymbols(args: string[]): string[] {
  return uniqueEntries(splitSymbolArgs(args));
}

/**
 * Each entry once, a symbol upper-cased and a company's name in its typed case, a word written as a name
 * (`Aeon`) too: it may be a company's name as much as a ticker (`titleCaseCompanyName`).
 */
function uniqueEntries(entries: readonly string[]): string[] {
  // A catalog series' id keeps the case its source names it in (CAP:bond-yield:jp-10y).
  return uniqueSecuritySymbols(entries.map((entry) => catalogSeriesId(entry)
    ?? (isCompanyNameInput(entry) || isTitleCaseWord(entry) ? entry : entry.toUpperCase())));
}

/**
 * The symbols to resolve: each entry with a space read as a company's name
 * when search finds one, else as its words when they are symbols
 * (`readNameEntries`), with the repeats that leaves dropped. A name stays whole.
 */
async function readSymbols(symbols: readonly string[], dataProvider: Parameters<typeof readNameEntries>[1]): Promise<string[]> {
  return uniqueEntries(await readNameEntries(symbols, dataProvider));
}

/**
 * The symbols typed, of `--file <path>` and of standard input (`-`), read by
 * the reader `watchlist add` uses, and its notes on what it left out (a
 * stray separator, the prices beside the symbols, in one line). Standard
 * input is read only when asked for, so a script that pipes in nothing never
 * waits on it.
 */
async function readListedSymbols(
  args: readonly string[],
  file: string | undefined,
  market: MarketContext,
  ctx: Parameters<CliCommandDef["execute"]>[1],
  usage: string,
): Promise<{ symbols: string[]; notes: string[]; typedForms: TypedForm[]; byLine: boolean }> {
  try {
    const typedForms: TypedForm[] = [];
    const list = await readSymbolList({
      args, file, stdinPiped: false, readEntryGroups: (entries) => readNameEntryGroups(entries, market.dataProvider), typedForms,
    });
    // Only numbers, or nothing: the message says what was left out (`Ignored 1.899, a number, not a symbol.`).
    if (list.symbols.length === 0) {
      const where = file && file !== "-" ? file : args.includes("-") ? "standard input" : "what was given";
      ctx.fail([`No symbols in ${where}.`, ...list.notes].join(" "), usage);
    }
    // A list of one entry a line from a file or standard input has a row for each of its lines (`listRows`), however
    // many entries they read as: AAPL, a blank line and AAPL again are three rows. Typed arguments, a comma list and a
    // table with a header keep a row per entry.
    const byLine = typedForms.filter((form) => form.ownRow).length > 1;
    return { symbols: uniqueEntries(list.symbols), notes: list.notes, typedForms, byLine };
  } catch (error) {
    if (error instanceof SymbolListError) ctx.fail(error.message, usage);
    throw error;
  }
}

/** What `quote --csv` and `compare --csv` write, for `help quote` and `help compare`. */
const QUOTE_CSV_SECTION = {
  title: "CSV",
  lines: [
    "Last, Chg%, Prev Close and each extended print are plain numbers. Cur is the currency; currency_or_unit is the unit: the currency, a pair's quote currency per base (JPY per USD for USDJPY=X), index points or pct for a yield. A pre-market, after-hours or overnight print's move is in Pre-Market Chg%, After Hours Chg% or Overnight Chg%, and compare's day range in Day Low and Day High, after the columns the export already had. Updated is when Last was observed (a close beside an extended print, at the venue's close), and each print's own time is in Pre-Market Updated, After Hours Updated or Overnight Updated, last of all.",
    "A row with no figure says why in its status column, never NaN; a symbol with no quote is also named on standard error.",
    "A list from --file or standard input has a row for every line, in its order, one that names no listing with its reason in status; its export adds input, the line as typed, and duplicate_of, the input of an earlier row that is the same listing.",
  ],
};

/** `--file` of quote and compare, as `watchlist add` takes it. */
const LIST_FILE_OPTION = {
  flags: "--file <path>",
  description: "Read the symbols from a CSV or text file, as watchlist add does (- reads standard input)",
};

/** What JSON metadata says about the listing a command resolved. */
function listingMetadata(identity: ListingIdentity) {
  return { symbol: identity.symbol, exchange: identity.exchange || null, name: identity.name };
}

// Fitted to a narrow width, quote's Updated, Feed, Cur, Chg Basis and session prints move to labelled lines under
// their row, in that order, before Name wraps: quote never drops a column. What a user types or reads the price by stays whole.
const QUOTE_LEAD_COLUMNS = [
  { key: "symbol", header: "Symbol", shrink: false },
  { key: "name", header: "Name" },
  {
    key: "price",
    header: "Last",
    align: "right" as const,
    // An export writes the number; the row's Cur and currency_or_unit name what it is in.
    value: (row: QuoteRow) => exportFigure(row.rawPrice),
    format: (_value: unknown, row: QuoteRow) => (
      row.error && !row.price
        // A typo is not an outage: say what is wrong with the symbol itself.
        ? isNotATickerMessage(row.error) ? cliStyles.warning("not a ticker") : cliStyles.danger("unavailable")
        // A London line adds the pence it trades in, as the exchange and RNS write it, muted as a table cell's note is: £6.308 630.8p.
        : `${yieldLevelCell(row.price, row)}${row.pence ? ` ${cliStyles.muted(row.pence)}` : ""}`
    ),
  },
  {
    key: "changePercent",
    header: "Chg%",
    align: "right" as const,
    format: (value: unknown, row: QuoteRow) => {
      // A print older than what the move is from has no move as of now.
      if (row.predatesChangeBasis) return "—";
      const move = row.yieldIndex ? yieldChangeCell(row) : formatChangePercentCell(value);
      // Keep a rolling move's short label with the value when narrow tables drop Chg Basis.
      return move && row.changeBasis === "24h" ? `${move} ${cliStyles.muted("24h")}` : move;
    },
  },
  // Text drops a column no row fills, so a table without an extended print stays as narrow as before.
  extendedColumn("PRE"),
  extendedColumn("POST"),
  extendedColumn("OVERNIGHT"),
  // An export keeps the market state (PRE-MKT); the table names the close a pre-market with no trade stands at (Thu close).
  // A print older than its move's basis has no session of its own either.
  { key: "session", header: "Session", shrink: false, format: (_value: unknown, row: QuoteRow) => row.predatesChangeBasis ? "—" : row.sessionLabel },
];

type QuoteRow = ReturnType<typeof quoteRows>[number];

/**
 * What Chg% is measured from, as every change line says it ("vs Fri 16 Oct
 * close", "since 00:00 UTC"): the table sets it after Chg% and names the
 * venue's holidays under it; an export adds it, and the holiday note, after
 * its existing columns, so a column read by position stays where it was.
 */
const CHANGE_BASIS_COLUMN = {
  key: "changeBasis", header: "Chg Basis", shrink: false, stackPriority: 2,
  format: (value: unknown) => value === "24h" ? "" : cliStyles.muted(String(value ?? "")),
};
const CHANGE_BASIS_EXPORT_COLUMNS = [
  { key: "changeBasis", header: "Chg Basis" },
  { key: "changeBasisNote", header: "Chg Basis Note" },
];

/**
 * The table's columns: Chg Basis follows Chg%, and the note is a line under
 * the table. The figures an export adds (an extended print's move, the day's
 * low and high) are already in the table's own cells.
 */
function quoteTextColumns<Column extends { key: string }>(columns: Column[]): Array<Column | typeof CHANGE_BASIS_COLUMN> {
  const exported = new Set([...CHANGE_BASIS_EXPORT_COLUMNS, ...EXTENDED_CHANGE_EXPORT_COLUMNS, ...DAY_RANGE_EXPORT_COLUMNS, CHANGE_BP_EXPORT_COLUMN,
    ...LIST_INPUT_EXPORT_COLUMNS, ...EXTENDED_TIME_EXPORT_COLUMNS, VOLUME_UNIT_EXPORT_COLUMN].map((column) => column.key));
  const kept = columns.filter((column) => !exported.has(column.key));
  const at = kept.findIndex((column) => column.key === "changePercent") + 1;
  return [...kept.slice(0, at), CHANGE_BASIS_COLUMN, ...kept.slice(at)];
}

/** A Cboe yield index level is a yield: `5.24%`, not a price. */
function yieldLevelCell(value: unknown, row: QuoteRow): string {
  const text = String(value ?? "");
  return row.yieldIndex && text ? `${text}%` : text;
}

/** A yield index moves in basis points: `+1.3bp`, from the real previous close, not a percent of a percent. */
function yieldChangeCell(row: QuoteRow): string {
  return row.changeBasisPoints == null ? "" : colorBySign(formatBasisPoints(row.changeBasisPoints / 100, 1), row.changeBasisPoints);
}

/** A figure as an export writes it: the number without float noise, nothing for none. */
function exportFigure(value: number | null | undefined): number | null {
  return value == null ? null : Number.isFinite(value) ? exportNumber(value) : value;
}

const EXTENDED_SESSIONS = ["PRE", "POST", "OVERNIGHT"] as const satisfies readonly ExtendedSession[];

function extendedKey(session: ExtendedSession): string {
  return session === "PRE" ? "preMarket" : session === "POST" ? "afterHours" : "overnight";
}

/**
 * The pre-market, after-hours or overnight print and its move from the
 * regular close, in its own column; "mid" when it is a bid and ask midpoint.
 * An export writes the price alone, its move going to `<session> Chg%`
 * (EXTENDED_CHANGE_EXPORT_COLUMNS) and a midpoint to a closing note.
 */
function extendedColumn(session: ExtendedSession) {
  const price = (row: QuoteRow) => row.extendedMark ? `${row.extendedPrice} mid` : row.extendedPrice;
  return {
    key: extendedKey(session),
    header: EXTENDED_SESSION_LABELS[session],
    align: "right" as const,
    value: (row: QuoteRow) => row.extendedSession === session ? exportFigure(row.rawExtendedPrice) : null,
    // Beside a close, the print says when it was observed (`$161.72 +4.02% 00:10 UTC`), Updated dating the close.
    format: (_value: unknown, row: QuoteRow) => (
      row.extendedSession === session && row.extendedPrice
        ? [price(row), formatChangePercentCell(row.extendedChangePercent), row.extendedAt ? cliStyles.muted(row.extendedAt) : ""].join(" ").trim()
        : ""
    ),
  };
}

/**
 * Each extended print's move from the regular close, as a number: the
 * columns an export adds after those it had, so a column read by position
 * stays where it was. The table keeps the move beside the price.
 */
const EXTENDED_CHANGE_EXPORT_COLUMNS = EXTENDED_SESSIONS.map((session) => ({
  key: `${extendedKey(session)}ChangePercent`,
  header: `${EXTENDED_SESSION_LABELS[session]} Chg%`,
  value: (row: QuoteRow) => row.extendedSession === session ? row.extendedChangePercent : null,
}));

/**
 * When each extended print was observed, as Updated dates Last: SHEL:NYSE's
 * after-hours print at 00:04 UTC beside its 21:00 UTC close. Last of all an
 * export's columns, so one read by position stays where it was; the table
 * puts the time beside the print.
 */
const EXTENDED_TIME_EXPORT_COLUMNS = EXTENDED_SESSIONS.map((session) => ({
  key: `${extendedKey(session)}UpdatedAt`,
  header: `${EXTENDED_SESSION_LABELS[session]} Updated`,
  value: (row: QuoteRow) => row.extendedSession === session && row.extendedUpdatedAt ? row.extendedUpdatedAt : null,
}));

/**
 * Why an exported quote row's figures are empty, for its status column: the
 * symbol's failure as the warning says it, or the figure it has no value for.
 */
/** A pair's rate unit for an export (`JPY per USD` for USDJPY=X) when its quote is in the counter currency; null otherwise. */
function pairExportUnit(symbol: string, currency: string): string | null {
  const unit = historyUnit(symbol, { currency });
  return unit.kind === "pair" && unit.currency === currency ? unit.unit : null;
}

function quoteExportStatus(row: QuoteRow): string {
  if (row.rawPrice == null || !Number.isFinite(row.rawPrice)) return row.error || "Last: no price";
  if (row.predatesChangeBasis) return row.predatesChangeBasis;
  if (row.changePercent == null || !Number.isFinite(row.changePercent)) return "Chg%: no previous close";
  return "";
}

/** The closing note of an export with an extended price that is a bid and ask midpoint: the cell holds the bare number. */
function extendedMidNotes(data: readonly QuoteCliRecord[]): string[] {
  return data.flatMap((row) => {
    const extended = getExtendedSessionDisplay(row.quote);
    return extended?.mark ? [`${row.target.symbol} ${EXTENDED_SESSION_LABELS[extended.session]} is the bid and ask midpoint; nothing has traded in that session`] : [];
  });
}

/** The quote's currency code, US cents as US¢; an export keeps the code (USX). */
function currencyCell(value: unknown): string {
  return currencyCodeLabel(typeof value === "string" ? value : "");
}

/** The session prints of a narrow quote table move under their row after its other columns, before the name. */
const EXTENDED_KEYS = new Set(["preMarket", "afterHours", "overnight"]);

function quoteColumns() {
  return [
    ...QUOTE_LEAD_COLUMNS.map((column) => EXTENDED_KEYS.has(column.key) ? { ...column, stackPriority: 1 } : column),
    { key: "currency", header: "Cur", shrink: false, stackPriority: 3, format: currencyCell },
    ...FEED_COLUMNS,
    ...CHANGE_BASIS_EXPORT_COLUMNS,
    ...EXTENDED_CHANGE_EXPORT_COLUMNS,
  ];
}

/**
 * Whether the price is real-time, delayed, stale or nominal: a feed state, not where it came from. A stale or
 * nominal row says so here, so the closing line's "N of M stale" or "N of M nominal" always points at rows the
 * table marks, in `quote` and in `compare`.
 */
const FEED_COLUMNS = [
  {
    key: "feed",
    header: "Feed",
    shrink: false,
    stackPriority: 4,
    // A coin priced by one exchange's own trade names it on its row: `live · Coinbase`.
    format: (value: unknown, row: QuoteRow) => value === "stale" || value === "nominal" ? cliStyles.warning(value)
      : `${String(value ?? "")}${row.priceVenue ? ` · ${row.priceVenue}` : ""}`,
  },
  // A nominal price names the session it is from ("6 Nov close"), not the last print; JSON keeps both.
  { key: "updatedAt", header: "Updated", shrink: false, stackPriority: 5,
    format: (value: unknown, row: QuoteRow) => {
      if (row.nominalLabel) return row.nominalLabel;
      const time = typeof value === "string" ? parseReportTime(value) : null;
      return time ? formatUtcDayTime(time) + (time.dateOnly ? "" : ` UTC${localTimeSuffix(time.time)}`) : "";
    } },
];

/**
 * A yield index's move in basis points, the move the table shows (`+2.2bp`), which an export of a table holding a
 * yield adds after its other columns; Chg% keeps the percent change it always held, blank for no yield.
 */
const CHANGE_BP_EXPORT_COLUMN = {
  key: "changeBasisPoints", header: "Chg bp", value: (row: QuoteRow) => row.yieldIndex ? row.changeBasisPoints : null,
};

/**
 * A list's export names each row's entry as typed, so a row finds its line of the sheet again when several lines
 * read as one listing (`USDJPY Curncy`, `ＵＳＤＪＰＹ`, `usdjpy`, `USD/JPY` are all USDJPY=X), and marks a row
 * that repeats an earlier row's listing with that row's entry. After the columns an export already had.
 */
const LIST_INPUT_EXPORT_COLUMNS: CliResultColumn<Record<string, unknown>>[] = [
  { key: "input", header: "input", value: (row) => row.input || null },
  { key: "duplicateOf", header: "duplicate_of", value: (row) => row.duplicateOf || null },
];

/** The day's low and high as numbers, after the columns an export already had. */
const DAY_RANGE_EXPORT_COLUMNS = [
  { key: "dayLow", header: "Day Low", value: (row: QuoteRow) => exportFigure(row.rawDayLow) },
  { key: "dayHigh", header: "Day High", value: (row: QuoteRow) => exportFigure(row.rawDayHigh) },
];

/** What an exported row's Volume counts, after every column compare's export already had, so one read by position stays where it was. */
const VOLUME_UNIT_EXPORT_COLUMN = { key: "volumeUnit", header: "Volume unit", value: (row: QuoteRow) => row.volume == null ? null : row.volumeUnit || null };

function compareColumns() {
  return [
    ...QUOTE_LEAD_COLUMNS,
    {
      key: "previousClose", header: "Prev Close", align: "right" as const,
      value: (row: QuoteRow) => exportFigure(row.rawPreviousClose),
      format: (_value: unknown, row: QuoteRow) => yieldLevelCell(row.previousClose, row),
    },
    // A narrow terminal moves these under their row, as the quote table does, before it cuts the names short.
    // An export writes the range as plain numbers (12.5-13.1), and each end as a number in Day Low and Day High.
    {
      key: "dayRange", header: "Day Range", align: "right" as const, stackPriority: 1,
      value: (row: QuoteRow) => row.rawDayLow != null && row.rawDayHigh != null ? `${exportFigure(row.rawDayLow)}-${exportFigure(row.rawDayHigh)}` : "",
      format: (_value: unknown, row: QuoteRow) => row.dayRange,
    },
    // A coin's volume is the value it traded, a stock's the shares: each cell says which, as one column holds both.
    {
      key: "volume", header: "Volume", align: "right" as const, stackPriority: 2,
      format: (value: unknown, row: QuoteRow) => {
        const count = formatCountCell(value);
        return value == null || !row.volumeUnit ? count : `${count} ${row.volumeUnit}`;
      },
    },
    { key: "currency", header: "Cur", shrink: false, stackPriority: 3, format: currencyCell },
    ...CHANGE_BASIS_EXPORT_COLUMNS,
    ...EXTENDED_CHANGE_EXPORT_COLUMNS,
    ...DAY_RANGE_EXPORT_COLUMNS,
    // After the columns an export already had, so one read by position stays where it was; the table shows them after Cur.
    ...FEED_COLUMNS,
  ];
}

/**
 * What a quote's volume counts: a coin's traded value in its quote currency
 * (`USD`, quoteVolumeCurrency), a future's or option's contracts, a stock's or
 * fund's shares. Empty where it is not known (an index, a perpetual).
 */
function quoteVolumeUnit(quote: QuoteCliRecord["quote"]): string {
  if (!quote) return "";
  const currency = quoteVolumeCurrency(quote);
  if (currency) return currency;
  const kind = classifyInstrumentType(quote.instrumentType);
  return kind === "future" || kind === "option" ? "contracts" : kind === "equity" || kind === "fund" ? "shares" : "";
}

/**
 * What the Feed cell says: nominal for a price nothing traded at (Quote.nominalPrice), then stale, over the feed's
 * own live or delayed, as the closing line counts them.
 */
function quoteFeedState(quote: QuoteCliRecord["quote"], now: number): "nominal" | "stale" | "live" | "delayed" | "" {
  if (!quote) return "";
  if (quote.nominalPrice) return "nominal";
  if (isQuoteStaleForCurrentSession(quote, now)) return "stale";
  return quote.dataSource === "live" || quote.dataSource === "delayed" ? quote.dataSource : "";
}

/** What a row's move is measured from, worded as its Chg Basis cell: empty without a move. */
function rowChangeBasis(result: Pick<QuoteCliRecord, "quote" | "futuresContract">) {
  return quoteChangeBasis(result.quote, { terms: result.futuresContract });
}

function basisLabel(result: Pick<QuoteCliRecord, "quote" | "futuresContract">, now: number): string {
  const basis = rowChangeBasis(result);
  return basis ? changeBasisLabel(basis, now) : "";
}

/**
 * The lines under the table naming the days a row's venue was closed since
 * the close its move is from ("HKEX closed Mon 19 Oct, holiday"), once each.
 */
function changeBasisNotes(results: QuoteCliRecord[], now = Date.now()): string[] {
  return [...new Set(results.flatMap((result) => changeBasisNote(rowChangeBasis(result), now) ?? []))];
}

/** How long `quote --json` waits for the share counts its market caps are put on; a row without one keeps its source's cap. */
const QUOTE_MARKET_CAP_WAIT_MS = 4_000;

/**
 * Each quote's market cap on the basis valuation and RV show it
 * (viewMarketCapitalization): the share count they show times the regular
 * session's price, the source's own figure where the count is not the cap's.
 * NPN:JSE read 568.36B ZAR in `quote --json` beside 579.69B in `valuation`
 * and RV on 11 Nov 2026, on the source's count. Read in one batch, waited for
 * briefly; null where no count came in time.
 */
async function quoteViewMarketCaps(results: readonly QuoteBatchResult[], market: MarketContext): Promise<Array<number | null> | null> {
  const asked = results.flatMap((result, index) => result.quote?.marketCap != null && result.quote.instrumentType !== "INDEX" ? [index] : []);
  if (asked.length === 0 || !market.dataProvider.getTickerFinancialsBatch) return null;
  const read = await settleWithin(market.dataProvider.getTickerFinancialsBatch(asked.map((index) => ({
    symbol: results[index]!.target.symbol, exchange: results[index]!.target.exchange,
  }))), QUOTE_MARKET_CAP_WAIT_MS).catch(logFailure("cli.commands-market", "Read share counts for quote market caps failed", null));
  if (!read) return null;
  return results.map((result, index) => {
    const at = asked.indexOf(index);
    const fundamentals = at < 0 ? undefined : read[at]?.financials?.fundamentals;
    if (!result.quote || !fundamentals) return null;
    const cap = viewMarketCapitalization(result.quote, fundamentals, regularSessionValuationPrice(result.quote));
    return cap && cap.currency === result.quote.currency ? cap.value : null;
  });
}

/** A quote with the market cap valuation and RV show for it, where one was read. */
function withViewMarketCap(quote: Quote | null | undefined, marketCap: number | null | undefined): Quote | null | undefined {
  return quote && marketCap != null && marketCap !== quote.marketCap ? { ...quote, marketCap } : quote;
}

/** The quote as `--json` gives it: `previousCloseDate`, the exchange-local date of its previous close, follows `previousClose`. */
function withPreviousCloseDate(quote: Quote | null | undefined): (Quote & { previousCloseDate?: string | null }) | null {
  if (!quote) return null;
  const previousCloseDate = quotePreviousCloseDate(quote);
  const entries = Object.entries(quote).filter(([key]) => key !== "previousCloseDate");
  const at = entries.findIndex(([key]) => key === "previousClose");
  entries.splice(at < 0 ? entries.length : at + 1, 0, ["previousCloseDate", previousCloseDate]);
  return Object.fromEntries(entries) as Quote & { previousCloseDate?: string | null };
}

/** An explicit missing comparison wins over any leftover numeric move in a CLI quote. */
function quoteSessionFields(quote: Quote | null | undefined) {
  const fields = getQuoteSessionFields(quote);
  return quote?.changeBasis === "none" ? { ...fields, change: null, changePercent: null } : fields;
}

/**
 * The listing a row names: a vendor's suffixed symbol as the listing its
 * quote confirms (2330.TW as 2330:TWSE), as RV, the portfolios and the panes
 * name it; any other as asked.
 */
function quoteRowSymbol(result: Pick<QuoteCliRecord, "target" | "quote">): string {
  const venue = listingSuffixVenue(result.target.symbol, canonicalExchange(result.quote?.listingExchangeName || result.quote?.exchangeName) || undefined);
  return venue ? `${venue.symbol}:${venue.exchange}` : result.target.symbol;
}

function quoteRows(results: QuoteCliRecord[], now = Date.now()) {
  return results.map((result) => {
    const quote = result.quote;
    // A print older than what its move is from (a coin's last trade before 00:00 UTC) has no move as of now,
    // and the session the market is in is not its own: both read "—", and the Feed cell says it is stale.
    const basis = rowChangeBasis(result);
    const predates = printPredatesChangeBasis(quote, basis, now);
    // Last and Chg% are the regular session, as `ticker` and the quote monitor read it; a
    // pre-market or after-hours print is its own column, measured from that session's close.
    const display = quoteSessionFields(quote);
    const extended = getExtendedSessionDisplay(quote);
    const yieldIndex = isYieldIndexSymbol(result.target.symbol);
    // An index level is in points, not in the currency its members trade in.
    const indexPoints = isIndexLevel(quote?.instrumentType);
    // Pad to two decimals so a column lines up, but never past the currency's minor unit (JPY has none).
    // Points have no minor unit, so a yen-listed index still pads to two.
    const nearParDigits = nearParCoinPriceDigits(quote);
    const options = {
      ...quoteFormatOptions(quote),
      // A contract prints to its tick: the yen's 0.0063270, the euro's 1.11570.
      ...futuresTickOption(result.futuresContract),
      minimumFractionDigits: indexPoints ? 2 : currencyPriceMinDigits(quote?.currency),
      // A coin near a dollar prints to four decimals, as `ticker`, `G` and CRYP print it.
      ...nearParDigits != null ? { fixedFractionDigits: nearParDigits } : {},
    };
    const price = (value: number | null | undefined) => (
      quote && value != null
        ? indexPoints ? formatMarketPrice(value, options) : formatMarketPriceWithCurrency(value, quote.currency, options)
        : ""
    );
    // A price in cents says what it is per, as the contract terms word it: 314.95¢/lb.
    const per = display.price != null ? futuresPricePer(result.futuresContract, quote?.currency) : "";
    const previousClose = display.price != null && display.change != null ? display.price - display.change : quote?.previousClose;
    const last = price(display.price);
    // A completed session's close shown beside a later extended print: two prices, two times.
    const closeDate = extended && !result.futuresContract && !quote?.nominalPrice && !quote?.dailyClose ? headlineCloseDate(quote) : null;
    const printedAt = closeDate ? extendedPrintTime(quote) : null;
    const closeBesidePrint = closeDate && printedAt != null ? { date: closeDate, printedAt } : null;
    // Last and an extended print are two observations: a close beside a print is dated by the venue's close, the print by its own time.
    const closedAt = closeBesidePrint ? regularSessionCloseOn(quote?.listingExchangeName || quote?.exchangeName, closeBesidePrint.date) : null;
    const extendedAt = extended ? extendedPrintTime(quote) : null;
    return {
      symbol: quoteRowSymbol(result),
      name: quote?.name || result.listing?.name || "",
      price: `${last}${per}`,
      pence: penceFigure(display.price, quote, /\.(\d+)/.exec(last)?.[1]?.length ?? 0),
      rawPrice: display.price,
      priceBasis: quote?.priceBasis ?? null,
      instrumentType: quote?.instrumentType ?? null,
      change: predates ? null : display.change,
      changePercent: predates ? null : roundedPercent(display.changePercent ?? undefined),
      // Why Chg% is empty when it is for that reason, for an export's status column.
      predatesChangeBasis: !predates ? "" : basis?.kind === "24h" ? "Chg%: last print over 24h old" : "Chg%: last print before 00:00 UTC",
      // A Cboe yield index is read as a yield in percent and moves in basis points.
      yieldIndex,
      changeBasisPoints: yieldIndex && display.change != null ? toBasisPoints(display.change, 1) : null,
      extendedSession: extended?.session ?? null,
      extendedPrice: price(extended?.price),
      rawExtendedPrice: extended?.price ?? null,
      extendedChange: extended?.change ?? null,
      extendedChangePercent: roundedPercent(extended?.changePercent),
      // The extended price is the session's bid and ask midpoint, nothing having traded in it.
      extendedMark: extended?.mark === true,
      session: predates ? "" : quoteSessionStateLabel(quote, now) ?? result.listingEnd ?? "",
      sessionLabel: predates ? "" : quoteSessionLabel(quote, now) ?? result.listingEnd ?? "",
      // The close the shown move is measured from: the one before the session Last is.
      previousClose: price(previousClose),
      rawPreviousClose: previousClose ?? null,
      rawDayLow: quote?.low != null && quote.high != null ? quote.low : null,
      rawDayHigh: quote?.low != null && quote.high != null ? quote.high : null,
      dayRange: quote?.low != null && quote.high != null
        ? indexPoints ? `${price(quote.low)}-${price(quote.high)}` : formatPriceRange(quote.low, quote.high, quote.currency, options, "-")
        : "",
      // An index's 0 is volume nobody counts.
      volume: reportedQuoteVolume(quote),
      volumeUnit: quoteVolumeUnit(quote),
      // The currency the service gives, an index's too (^MERV's ARS, ^N225's JPY), whether the row is current or
      // stale: its level stays in points, and the export's currency_or_unit says so.
      currency: quote?.currency ?? "",
      priceUnit: result.priceUnit,
      providerId: quote?.providerId ?? "",
      source: quote?.dataSource ?? quote?.providerId ?? "",
      feed: quoteFeedState(quote, now),
      ...quote?.priceVenue ? { priceVenue: quote.priceVenue } : {},
      // When the price Last shows was observed: in a pre-market nothing has traded in, the close it stands at; beside an
      // extended print, the close it is, the print keeping its own time in its session's Updated column.
      updatedAt: closedAt != null ? new Date(closedAt).toISOString() : quote?.lastUpdated ? new Date(quoteHeadlineTime(quote)).toISOString() : "",
      input: result.input ?? "",
      duplicateOf: result.duplicateOf ?? "",
      error: result.error ?? "",
      // Last, so a row read by position keeps every field where it was.
      changeBasis: predates ? "" : basisLabel(result, now),
      changeBasisNote: changeBasisNote(rowChangeBasis(result), now) ?? "",
      // When the extended print was observed, which Updated (Last's time) is not beside a close.
      extendedUpdatedAt: extendedAt != null ? new Date(extendedAt).toISOString() : "",
      // A price nothing traded at names the venue session it is the nominal close of; the quote keeps its last trade.
      ...quote?.nominalPrice ? { nominalLabel: nominalSessionLabel(quote) ?? undefined } : {},
      // A price with no live quote behind it, the close of the latest daily bar, names that session.
      ...quote?.dailyClose ? { nominalLabel: dailyCloseSessionLabel(quote) ?? undefined } : {},
      // Last as a completed session's close beside an extended print: Updated names the close's day (Tue 17 Nov
      // close), the print its own time, so neither price reads as the other's. JSON keeps updatedAt as it was.
      ...closeBesidePrint ? { nominalLabel: closeDayLabel(closeBesidePrint.date, now), extendedAt: asOfClock(Math.min(closeBesidePrint.printedAt, now), now) } : {},
    };
  });
}

function financialStatementRows(financials: FinancialsCliData) {
  return financials.annualStatements.map((statement) => ({
    date: statement.date,
    revenue: statement.totalRevenue ?? statement.operatingRevenue ?? null,
    grossProfit: statement.grossProfit ?? null,
    operatingIncome: statement.operatingIncome ?? null,
    netIncome: statement.netIncome ?? statement.netIncomeCommonStockholders ?? null,
    eps: statement.eps ?? statement.basicEps ?? null,
    // An EPS estimated where none was reported (utils/estimated-per-share), marked ≈ in the text.
    epsEstimated: isEstimatedPerShare(statement, statement.eps != null ? "eps" : "basicEps"),
    currency: statement.currency?.trim() || financials.financialCurrency?.trim() || "",
  }))
    // A provider row holding only balance-sheet remnants has nothing for these columns.
    .filter((row) => [row.revenue, row.grossProfit, row.operatingIncome, row.netIncome, row.eps].some((value) => value != null))
    .slice(0, 8);
}

function newsRows(articles: NewsArticle[]) {
  return articles.map((article) => ({
    id: article.id,
    title: article.title,
    // Whole, as exports write it; the text table's line under the row (newsRowNote) runs it together.
    summary: article.summary ?? null,
    source: article.source,
    // Its first publication; the service's other times for it kept beside it, as sent.
    publishedAt: isoDate(article.publishedAt),
    lastPublishedAt: article.times?.lastPublishedAt ?? null,
    firstSeenAt: article.times?.firstSeenAt ?? null,
    lastSeenAt: article.times?.lastSeenAt ?? null,
    topic: article.topic,
    tickers: article.tickers.join(","),
    url: article.url,
    importance: article.importance,
    breaking: article.isBreaking,
    // A row standing for a company's routine notices (a buy-back's daily ones): how many, since when.
    ...routineNoticeFields(article),
  }));
}

function filingRows(filings: SecFilingItem[]) {
  return filings.map((filing) => ({
    form: filing.form,
    filingDate: isoDate(filing.filingDate).slice(0, 10),
    companyName: filing.companyName ?? "",
    accessionNumber: filing.accessionNumber,
    url: filing.primaryDocumentUrl ?? filing.filingUrl,
    // A current report's press release exhibit, where its index names one: the figures, not the cover page.
    pressReleaseUrl: filing.pressReleaseUrl ?? "",
    items: secFilingItemCodes(filing.items) ?? "",
    // A current report's items by number and name: the results 8-K reads apart from another filed that day.
    itemsLabel: currentReportItemsLabel(filing.items) ?? "",
    // A Form 4's trade: whose shares, which way, how many and at what price.
    trade: form4TradeText(filing) ?? "",
  }));
}

/** The filings as JSON gives them, with a current report's items named beside their codes. */
function filingsWithItemLabels(filings: SecFilingItem[]) {
  return filings.map((filing) => {
    const itemsLabel = currentReportItemsLabel(filing.items);
    return itemsLabel ? { ...filing, itemsLabel } : filing;
  });
}

/** The summary over the ratings: the upside from Last, and the price and time it is measured from, as `fn ANR` gives them. */
function analystSummary(data: AnalystResearchData, quote: Quote | null): string {
  const s = buildAnalystOverview(data, quote);
  const entries: Array<[string, string]> = [
    ["Average Target", s.averageFormatted],
    ["Upside", s.upsideFormatted],
    ["Upside vs", s.upside == null ? MISSING_VALUE : s.referenceFormatted],
    ["Low / Median / High", s.hasRange ? s.rangeFormatted : MISSING_VALUE],
    ["Rating", s.ratingFormatted],
    ["Analysts", s.analysts == null ? MISSING_VALUE : String(s.analysts)],
    ["Mix", s.mixFormatted],
  ];
  const populated = entries.filter(([, value]) => value !== MISSING_VALUE);
  return populated.length > 0 ? renderStats(populated) : "";
}

function analystRows(data: AnalystResearchData) {
  return data.ratings.map((rating) => ({
    date: rating.date,
    firm: rating.firm,
    action: rating.action ?? "",
    current: rating.current ?? "",
    prior: rating.prior ?? "",
    target: rating.currentPriceTarget ?? null,
    ...(ratingReason(rating) ? { reason: rating.reason } : {}),
  }));
}

/** The reason coverage of an action gave, under its row with the article. */
function analystRowNote(row: { reason?: AnalystResearchData["ratings"][number]["reason"] }): string | null {
  return formatRatingReason(row.reason);
}

/** Provider values carry binary floating-point noise such as 0.26940000000000003. */
function cleanDecimal(value: number | undefined): string {
  return value == null || !Number.isFinite(value) ? "" : String(Number(value.toFixed(6)));
}

/** "commercial vehicles business into TMCV:NSE (Tata Motors Limited), 1 share per share, listed 2025-11-12". */
function demergerDetail(event: DemergerAction): string {
  return [`${event.business ? `${event.business} business ` : ""}into ${demergerSuccessor(event)}`,
    event.ratio ? `${cleanDecimal(event.ratio)} share per share` : null,
    event.successor.listedOn ? `listed ${event.successor.listedOn}` : "not yet listed"].filter(Boolean).join(", ");
}

function corporateActionRows(data: CorporateActionsData) {
  const currency = /^[A-Z]{3}$/.test(data.currency ?? "") ? data.currency! : null;
  // EPS is in the reporting currency, which can differ from the listing's dividends (Tencent: CNY vs HKD).
  // An upcoming estimate carries no unit of its own; it shares the one every reported quarter states.
  const reportedCurrencies = new Set(data.earnings.map((event) => event.currency?.trim()).filter(Boolean));
  const earningsCurrency = reportedCurrencies.size === 1 ? [...reportedCurrencies][0] : undefined;
  // To the cent, as ERN and EE show it; a consensus average carries more digits.
  const eps = (value: number | undefined, unit: string | undefined) => (
    value == null || !Number.isFinite(value) ? MISSING_VALUE
      : !unit ? formatNumber(value, 2)
        : /^[A-Z]{3}$/.test(unit) ? formatCurrency(value, unit, 2) : `${formatNumber(value, 2)} ${unit}`
  );
  // CTVA's 6665:1000 of 2026-10-01 is the VYLR spin-off's price adjustment: the history's EPS and dividends before it
  // say they are adjusted for it, as any factor in no share terms says it adjusts them. A figure the company published
  // (a release's EPS, a dividend its own forms state) is as published, whatever its date.
  const adjustments = priceAdjustments(data.splits, data.demergers);
  const amount = (value: number) => (currency ? formatDistributionAmount(value, currency) : cleanDecimal(value));
  return [
    ...data.earnings.map((event) => {
      const unit = event.currency?.trim() || (unconfirmedAdjustedEps(event) ? undefined : earningsCurrency);
      const quarter = quarterLabel(event.fiscalPeriod);
      const basis = displayEarningsEpsBasis(event);
      const { difference, surprisePercent, surpriseNotMeaningful } = earningsActionForReport(event);
      // History rows are keyed by fiscal quarter end, upcoming ones by announcement date.
      const note = [event.dateType === "fiscal-period-end" ? "period end" : null, quarter === MISSING_VALUE ? null : quarter].filter(Boolean).join(", ");
      const adjustedFor = (event.epsActual == null && event.epsEstimate == null) || publishedEps(event) ? ""
        : adjustedForText(adjustmentsAfter(adjustments, event.date));
      return {
        type: "earnings",
        date: event.date,
        // The basis, beat, date status and analysts are the words EE uses for the same row.
        detail: [event.epsActual == null ? `est ${eps(event.epsEstimate, unit)}` : `eps ${eps(event.epsActual, unit)}`,
          ...earningsDetailParts(event)].join(", ") + (note ? ` (${note})` : "")
          + (adjustedFor ? `, EPS ${adjustedFor}` : ""),
        epsActual: event.epsActual,
        ...(event.streetEps ? { streetEps: event.streetEps, gaapEps: event.gaapEps } : {}),
        epsEstimate: event.epsEstimate,
        ...(difference == null ? {} : { difference }),
        ...(surprisePercent == null ? {} : { surprisePercent }),
        ...(surpriseNotMeaningful ? { surpriseNotMeaningful } : {}),
        epsBasis: showsEpsBasis({ epsActual: event.epsActual, epsBasis: basis }) ? epsBasisName(basis) : undefined,
        ...(isProvisionalActual(event) ? { epsProvisional: true } : {}),
        epsAnalysts: event.epsAnalysts,
        dateStatus: earningsDateStatus(event.dateStatus) ?? undefined,
        fiscalPeriod: event.fiscalPeriod,
      };
    }),
    // As the history states it, labelled where a later price adjustment changed it; a published row stands as published.
    ...data.dividends.map((event) => {
      const adjustedFor = publishedDividend(event) ? "" : adjustedForText(adjustmentsAfter(adjustments, event.exDate));
      return { type: "dividend", date: event.exDate, detail: [amount(event.amount), adjustedFor].filter(Boolean).join(", ") };
    }),
    // Declared and unpaid, at its ex-date beside the paid rows, never one of them.
    ...declaredDividends(data).map((event) => {
      const cash = declaredDividendCash(event, currency);
      return {
        type: "dividend",
        date: event.exDate,
        detail: `declared ${event.special ? "special " : ""}${currency || event.cashEstimate ? cash.amount : cleanDecimal(event.amount)}${cash.estimate ? `, ${cash.estimate}` : ""}`
          + (event.payDate ? `, payable ${event.payDate}` : ""),
        ...(event.cashEstimate ? { cashEstimate: event.cashEstimate } : {}),
      };
    }),
    // In share terms where the factor states them (11-for-10, 1 new share for every 10 held), a split whatever its date.
    // One in no share terms on a demerger's ex-date is that spin-off's price adjustment, one row for both; any other in
    // no share terms is a factor, no more.
    ...data.splits.map((event) => {
      const adjustment = priceAdjustment(event, data.demergers ?? []);
      if (adjustment?.demerger) {
        return { type: "spin-off", date: event.date, detail: `${demergerDetail(adjustment.demerger)}; price adjustment ${adjustment.terms}` };
      }
      if (adjustment) return { type: "adjustment", date: event.date, detail: `factor ${adjustment.terms}, in no share terms` };
      return {
        type: "split",
        date: event.date,
        detail: splitShareTerms(event) ?? event.description ?? `${event.toFactor ?? ""}:${event.fromFactor ?? ""}`,
      };
    }),
    // A business demerged out of the listing: its price fell by that business's value on the day, no market move.
    ...(data.demergers ?? []).filter((event) => !adjustments.some((adjustment) => adjustment.demerger === event)).map((event) => ({
      type: "demerger",
      date: event.exDate,
      detail: demergerDetail(event),
    })),
  ].sort((left, right) => right.date.localeCompare(left.date));
}

/** Per-share earnings to the cent, as reported; consensus averages carry more digits. */
function formatEpsCell(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? value.toFixed(2) : "";
}

function earningsRows(events: ResolvedEarningsEvent[]) {
  return events.map((event) => ({
    symbol: event.symbol,
    name: event.name,
    date: isoDate(event.earningsDate).slice(0, 10),
    // Out, announced by the company, or projected from its past reports.
    status: earningsDateLabel(event.dateStatus),
    timing: event.timing,
    // The company's own time when it announced one ("at 21:00 SGT Sat 7 Nov"), else with a
    // timezone set the session on the reader's clock: "after close, about 05:05 SGT Tue 10 Nov".
    localTiming: localReportTiming(isoDate(event.earningsDate).slice(0, 10),
      event.timing === "AMC" ? "amc" : event.timing === "BMO" ? "bmo" : null, displayTimeZone(), event.releaseAt) ?? "",
    epsEstimate: event.epsEstimate,
    epsActual: event.epsActual,
    ...(event.difference == null ? {} : { difference: event.difference }),
    ...(event.surprise == null ? {} : { surprise: event.surprise }),
    ...(event.surpriseNotMeaningful ? { surpriseNotMeaningful: event.surpriseNotMeaningful } : {}),
    revenueEstimate: event.revenueEstimate,
    epsBasis: event.epsBasis,
    ...(event.streetEps ? { streetEps: event.streetEps } : {}),
    ...(event.gaapEps != null ? { gaapEps: event.gaapEps } : {}),
    revenueActual: event.revenueActual,
  }));
}


/**
 * The line `quote` prints beside a symbol that changed, as `history` and
 * `ticker` word it: a company that moved, with nothing new listed there,
 * names the quote of its new symbol ("HFC became DINO on 2022-03-15:
 * `gloom quote DINO`"); its old line's last price stays in the row.
 */
function quoteChangeLine(change: TickerChange | null | undefined, formerIssuer?: FormerIssuer | null): string | null {
  const moved = movedAwayChange(change);
  // One line per symbol: a company that left it, else the company that merged away from it (GOGL).
  return (moved ? movedSymbolLine(moved, `gloom quote ${moved.tradesAs}`) : tickerChangeLine(change)) ?? formerIssuer?.note ?? null;
}

async function runQuote(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1], commandName: "quote" | "compare") {
  const args = [...rawArgs];
  const usage = `Usage: gloom ${commandName} <symbol...> [--file <path>]`;
  const exchange = takeOption(args, "--exchange") ?? "";
  // A list from a file or standard input (`-`), read as `watchlist add` reads one.
  const fileOpt = takeFlagOption(args, "--file");
  const file = fileOpt.given ? fileOpt.value ?? "" : undefined;
  const listed = file != null || args.includes("-");
  const entries = normalizeSymbols(args);
  if (entries.length === 0 && !listed) ctx.fail(usage);
  // A currency's name in words (`quote japanese yen`) is its pair, not a symbol a word.
  const currency = exchange || listed ? null : currencyNameStop(args, commandName);
  if (currency) ctx.fail(currency.message, currency.details);
  // One quoted argument with spaces is a company's name, a pasted line of tickers, or a phrase to search for.
  const phrase = exchange || listed ? null : quotedPhrase(args);

  await withMarketData(ctx, async (market) => {
    const read = phrase ? await readPhraseArgument(phrase, market.dataProvider) : null;
    if (read?.kind === "phrase") return answerPhrase(read.phrase, market, ctx);
    // Typed or from a file, one reader names what it left out: a stray separator, the prices beside the symbols.
    const list = read ? null : await readListedSymbols(args, file, market, ctx, usage);
    const symbols = read?.kind === "name" ? [read.name]
      : read?.kind === "symbols" ? uniqueEntries(read.symbols)
      : list!.symbols;
    // A long paste says how far it has got on stderr ("Quoted 120/307 symbols."), so it never looks stuck.
    const progress = symbols.length > QUOTE_PROGRESS_MIN_SYMBOLS
      ? listProgressNotice(ctx, (settled, total, told) => told || settled > 0 ? `Quoted ${settled}/${total} symbols.` : `Quoting ${total} symbols.`)
      : null;
    progress?.(0, symbols.length);
    // What cannot be a symbol (N/A, $$$, a price alone) is never looked up; one line names it.
    const refused = symbols.flatMap((symbol) => notASymbolError(symbol) ?? []);
    if (refused.length === symbols.length) {
      ctx.fail(refused.length === 1 ? refused[0]!.message : `Nothing to quote: ${refusedList(refused)} are not symbols.`, usage);
    }
    // With several symbols, --exchange is for the ones that name no exchange of their own, and one that names no
    // listing (EQT:NYSE:US) is named in a line while the others are quoted.
    // A word that names a company, and a code no source quotes, are read once its quote says no listing trades as it (answerQuote).
    const resolvedListings = await Promise.all(symbols.filter((symbol) => !notASymbolError(symbol)).map(async (symbol) => {
      if (symbols.length === 1) return { symbol, listing: await requireCliListing(symbol, exchange, market, ctx, { companyWord: false, listingAbroad: false }) };
      try {
        return { symbol, listing: await resolveCliListing(symbol, exchange, market, { ownExchangeWins: true, companyWord: false, listingAbroad: false }) };
      } catch (error) {
        if (error instanceof ListingArgError) return { symbol, error };
        throw error;
      }
    }));
    const unread = resolvedListings.flatMap((entry) => "error" in entry && entry.error ? [{ symbol: entry.symbol, error: entry.error }] : []);
    // One listing typed in two notations (D05.SI and D05:SGX) is asked once; the later entry repeats the first.
    const repeatedListings = listingRepeats(resolvedListings);
    const listings = resolvedListings.flatMap((entry) => "listing" in entry && entry.listing && !repeatedListings.has(entry) ? [entry.listing] : []);
    if (listings.length === 0) {
      const [first] = unread;
      ctx.fail(first!.error.message, [...unread.slice(1).map(unreadLine), ...refused.length > 0 ? [refusedLine(refused)] : []].join("\n") || first!.error.details);
    }
    const targets: QuoteSubscriptionTarget[] = listings.map((listing) => ({ symbol: listing.request.symbol, exchange: listing.request.exchange }));
    // A bare symbol's venues load beside its quote, to name the company it was read as when several list it.
    // Each costs a search, so a long list (a portfolio check, not a lookup) names none.
    const venues = new Map(listings.length > MAX_CHOICE_LOOKUPS ? []
      : listings.map((listing) => [listing, loadBareVenues(listing, market)] as const));
    // So is whether a symbol changed (FB is now META), for the same lists.
    const changes = new Map(listings.length > MAX_CHOICE_LOOKUPS ? []
      : listings.map((listing) => [listing, startTickerChangeLookup(market.dataProvider, listing.symbol, listing.exchange)] as const));
    // And the index form of a symbol no venue lists (GSPC, ^GSPC): its answer, when the symbol is no ticker, is waiting on it.
    const indexForms = new Map(listings.length > MAX_CHOICE_LOOKUPS ? []
      : listings.map((listing) => [listing, indexFormRead(listing, market, venues.get(listing) ?? null)] as const));
    // The service's quote of the moment, not each form's local copy from whenever it was last asked for:
    // BRK.B saved on NYSE, BRK-B and BRK.B:NYSE print one quote. A local copy answers only offline.
    // Each row prints what its move is from (Chg Basis).
    // A row of a list that failed for a reason that says nothing of its symbol (a busy moment, the request limit) is
    // asked for again before it is given a status.
    const ask = (asked: QuoteSubscriptionTarget[]) => market.dataProvider.getQuotesBatch(asked, { forceRefresh: ctx.cliOptions.refresh, revalidate: true, datesChangeBasis: true });
    const listingOf = (result: QuoteBatchResult, index: number) => listings[targets.indexOf(result.target)] ?? listings[index]!;
    const request = { command: commandName, noun: "quote" };
    // Entries no listing was read for are settled already; each row is read as soon as its ask comes back final, and
    // counts once it has been, so a long list's progress moves as each batch is answered.
    let settled = symbols.length - targets.length;
    const answering = new Map<QuoteBatchResult, Promise<QuoteAnswer>>();
    const answer = (result: QuoteBatchResult, index: number) => {
      const listing = listingOf(result, index);
      const answered = answerQuote(result, listing, market, request, ctx.cliOptions.refresh, venues.get(listing) ?? null, { datesChangeBasis: true, indexForm: indexForms.get(listing) ?? null })
        .then((done) => { progress?.(++settled, symbols.length); return done; });
      answered.catch(() => {
        // Intentional ignore: awaited with the others below, where its failure fails the command.
      });
      return answered;
    };
    const results = targets.length > 1
      ? await quotesWithRetries(targets, ask, {
        onRetry: quoteRetryNotice(ctx),
        onSettled: (final) => { for (const { result, index } of final) answering.set(result, answer(result, index)); },
      })
      : await ask(targets);
    const quoted = await Promise.all(results.map((result, index) => answering.get(result) ?? answer(result, index)));
    progress?.(symbols.length, symbols.length);
    // "MTN Group" typed apart is MTN Group, one row, where "Group" alone would read as UnitedHealth Group.
    const quotedListings = results.map(listingOf);
    const joined = listed ? { answers: quoted, asked: quotedListings }
      : await withJoinedCompanyNames(quoted, quotedListings, market, request, ctx.cliOptions.refresh, true);
    // A repeat of an entry the words beside it then made a company's name (MTN in `MTN Group`) repeats no row: it
    // keeps a row of its own, with the quote its listing was asked for under that entry. No repeat is ever dropped.
    const ownRows = [...repeatedListings].filter(([, first]) => !joined.asked.includes(first.listing));
    for (const [entry] of ownRows) repeatedListings.delete(entry);
    const { answers, asked } = ownRows.length === 0 ? joined : {
      answers: [...joined.answers, ...ownRows.map(([entry, first]) => ({ ...quoted[quotedListings.indexOf(first.listing)]!, listing: entry.listing! }))],
      asked: [...joined.asked, ...ownRows.map(([entry]) => entry.listing!)],
    };
    const now = Date.now();
    const symbolChanges = await Promise.all(answers.map(async ({ result }, index) => {
      const listing = asked[index]!;
      // A bare symbol read on a listing abroad (SXR8 -> XETRA) is not the US symbol the changes are of.
      if (result.quote && bareListingNote(listing, result.quote)) return { change: null, formerIssuer: null };
      const payload = await changes.get(listing)?.settle(SUCCESSOR_CHANGE_WAIT_MS) ?? null;
      const current = tradingListing(result.quote, now);
      return { change: describeTickerChange(listing.symbol, payload, current), formerIssuer: describeFormerIssuer(listing.symbol, payload, current) };
    }));
    const tickerChanges = symbolChanges.map(({ change }) => change);
    // Every entry that repeats an earlier one: the same spelling again (AAPL, aapl), a share class written another
    // way (BRK-B for BRK.B), the same listing in another notation (D05.SI for D05:SGX). Each is quoted once; a line
    // names the repeats, and an export has a row for each with duplicate_of.
    const typedEntries = listed ? (list?.typedForms ?? []).map((form) => form.typed).filter(Boolean) : splitSymbolArgs(args);
    const repeats = [
      ...typedRepeats(typedEntries, symbols),
      ...[...repeatedListings].map(([entry, first]) => ({ input: entry.symbol, of: first.symbol })),
    ];
    // A list's rows name the entry each is for, and mark one that is the same listing as an earlier row.
    const listInputs = (listed && (symbols.length > 1 || !!list?.byLine)) || repeats.length > 0
      ? quoteListInputs(asked, resolvedListings.filter((entry) => !repeatedListings.has(entry))) : null;
    const formerIssuers = symbolChanges.map(({ formerIssuer }) => formerIssuer);
    // A symbol with no quote whose bars stopped over a month ago says when it last traded, in place of why no quote
    // came: no longer listed on the service's record (FLAT, a retired ETN), else no trades since. Each costs a history
    // read, so a long list says only why. A quote the service did not answer is asked after too: a dead listing's
    // quote can fail where its history still says when it stopped (FRC), and an unreachable service fails it at once.
    // The service's "not a ticker" for a bare symbol says no listing anywhere carries it, so no bars or search row
    // would say it stopped: a symbol it knows from before answers its last quote or no data, never that.
    // A symbol several companies list asks which, whatever line of it once stopped (MBG: Mercedes-Benz on Xetra, MB Gold on ASX).
    const lastTraded = await Promise.all(answers.map(async ({ result, listing, failure }) => !result.quote && !failure?.choose
      && answers.length <= MAX_CHOICE_LOOKUPS
      && (listing.exchange || !isNotATickerMessage(errorMessage(result.error)))
      ? await loadNoQuoteLastTraded(listing.request, market.dataProvider, now) ?? await searchedDelisting(listing, market)
      : null));
    const recordedEnds = await Promise.all(answers.map(({ result, listing }) => !result.quote && listing.exchange === "HKEX"
      && answers.length <= MAX_CHOICE_LOOKUPS ? searchRecordedListingEnd(listing, market.dataProvider) : null));
    const endedNotes = answers.map(({ listing }, index) => recordedEnds[index] ? `${listing.key}: ${recordedEnds[index]!.notice}.`
      : lastTraded[index] ? `${noQuoteLastTradeNote(listing.symbol, lastTraded[index]!)}.` : null);
    // A bare symbol whose listing stopped asks after the company by that name that still trades (DBS: D05 on SGX).
    const liveCompanies = await Promise.all(answers.map(({ result, listing }) => result.quote && !listing.exchange
      && answers.length <= MAX_CHOICE_LOOKUPS && noLongerTradingNote(listing.symbol, result.quote, now)
      ? liveCompanyQuestion(listing.typed ?? listing.symbol, market, now) : null));
    if (symbols.length === 1 && endedNotes[0] && !recordedEnds[0]) ctx.fail(endedNotes[0], quoteChangeLine(tickerChanges[0], formerIssuers[0]) || undefined);
    const failed = answers[0]?.failure;
    if (symbols.length === 1 && failed && !recordedEnds[0]) {
      ctx.fail(failed.message, [quoteChangeLine(tickerChanges[0], formerIssuers[0]), failed.details].filter(Boolean).join("\n") || undefined);
    }
    // A futures quote adds its dated settlement and contract terms, as `ticker` prints them; `compare` stays a table, whose
    // future still prints to its tick and measures its move from the settle, as `quote` does.
    const contracts = await Promise.all(answers.map(({ result }) => result.quote
      ? cliFuturesContract(result.quote.symbol || result.target.symbol, result.quote.instrumentType)
      : null));
    // A future's move the source measured from something other than the session before's settlement of the same contract is measured from it, in the row and in every line.
    const sourceMoves = answers.map((answer, index) => {
      const sent = answer.result.quote;
      const quote = futuresQuoteFromSettle(sent, contracts[index]);
      if (!sent || quote === sent) return null;
      answers[index] = { ...answer, result: { ...answer.result, quote } };
      return { change: sent.change, changePercent: sent.changePercent, previousClose: sent.previousClose };
    });
    // A contract that is not its root's front (NGF27, NG2) prints the front's own price beside it, read in one batch.
    // Both go in the contract block, which `compare` does not print.
    const fronts = commandName === "quote" ? await loadFuturesFrontQuotes(contracts, market.dataProvider) : contracts.map(() => null);
    // A per-MWh gas price (TTF) adds its dollars per MMBtu at the day's rate, to read beside Henry Hub.
    const gasInUsd = await Promise.all(answers.map(({ result }, index) => commandName === "quote" ? loadUsdPerMmbtu(
      getRegularSessionDisplay(result.quote)?.price, contracts[index], result.quote?.currency, (currency) => market.dataProvider.getExchangeRate(currency)) : null));
    // A perpetual adds its funding per eight hours and open interest, the figures PERP lists beside its mark.
    const perpetualContracts = await Promise.all(answers.map(({ result }) => commandName === "quote" && result.quote
      ? cliPerpetualContract(result.quote)
      : null));
    // A bare symbol quoted on a listing abroad (APPL, Aptus Pharma on BSE) that is one slip from a US ticker (AAPL) says so.
    const usSuggestions = await Promise.all(answers.map(({ result, listing, notes }) => {
      const venue = result.quote && !listing.saved ? bareListingNote(listing, result.quote) : null;
      return venue && notes.includes(venue) ? suggestUsTicker(listing.symbol, market) : null;
    }));
    // JSON's market cap is the one valuation and RV show, on the share count they show (viewMarketCapitalization).
    const viewCaps = ctx.cliOptions.format === "json" ? await quoteViewMarketCaps(answers.map(({ result }) => result), market) : null;
    // Each row names its listing by key (SAN:EPA) and company, so the table needs no line above it.
    const priceUnits = answers.map(({ result }, index) => {
      if (!isFuturesInstrument(result.target.symbol, result.quote?.instrumentType)) return null;
      const terms = contracts[index];
      const contract = futuresContractByCode(terms?.root ?? futuresListingVenue(result.target.symbol, result.target.exchange)?.root)
        ?? futuresBoardContract(result.target.symbol);
      return contract?.sector === "currencies" ? futuresPriceUnitLabel(contract, terms) : null;
    });
    const displayContracts = contracts.map((terms, index) => {
      const unit = priceUnits[index];
      return terms?.spec && unit ? { ...terms, spec: { ...terms.spec, unit } } : terms;
    });
    const data = answers.map(({ result, listing, failure }, index) => ({
      target: result.target,
      listing: listingMetadata((() => {
        const identity = listingIdentity(listing, result.quote);
        return { ...identity, name: identity.name || recordedEnds[index]?.name || tickerChanges[index]?.issuer || null };
      })()),
      ...recordedEnds[index] ? { listingEnd: recordedEnds[index]!.state } : {},
      // The figures the table shows, beside the quote they come from: a future's move as the table measures it, and the source's own beside it when that differs.
      ...quoteSessionFields(result.quote),
      // What `change` is measured from, with the label and holiday note the table shows.
      changeBasis: changeBasisJson(quoteChangeBasis(result.quote, { terms: contracts[index] }), now),
      quote: withPreviousCloseDate(withViewMarketCap(result.quote, viewCaps?.[index])),
      ...sourceMoves[index] ? { sourceMove: sourceMoves[index] } : {},
      ...displayContracts[index] ? { futuresContract: displayContracts[index] } : {},
      ...priceUnits[index] ? { priceUnit: priceUnits[index]! } : {},
      ...fronts[index] ? { futuresFront: fronts[index] } : {},
      ...gasInUsd[index] ? { usdPerMmbtu: gasInUsd[index] } : {},
      ...perpetualContracts[index] ? { perpetualContract: perpetualContracts[index] } : {},
      ...usSuggestions[index] ? { usSuggestion: usSuggestions[index] } : {},
      error: failure?.oneLine ?? errorMessage(result.error),
      ...yieldIndexFields(result),
      ...tickerChanges[index] ? { tickerChange: tickerChanges[index] } : {},
      ...formerIssuers[index] ? { formerIssuer: formerIssuers[index] } : {},
      // The day it last traded, and whether the service's record says it no longer trades (else only old bars say it).
      ...lastTraded[index] ? { lastTraded: lastTraded[index]!.date, noLongerListed: lastTraded[index]!.recorded } : {},
      ...listInputs ? listInputs[index]! : {},
    }));
    const notes = [
      ...list?.notes ?? [],
      ...repeats.length > 0 ? [repeatsLine(repeats)] : [],
      ...refused.length > 0 ? [refusedLine(refused)] : [],
      ...unread.map(unreadLine),
      // FB now lists another security; the company that was FB trades as META. A symbol a
      // company renamed into (META) is what was typed: its change is in the row, not here.
      // GOGL was Golden Ocean, which merged into CMB.Tech; a fund lists there now.
      ...tickerChanges.flatMap((change, index) => quoteChangeLine(change, formerIssuers[index]) ?? []),
      // Which listing a bare symbol was read as, and the index a bare root is not, are in no row.
      ...answers.flatMap((answer) => answer.notes),
      // A row that stopped trading long ago reads as a quote that is merely stale, and one with
      // nothing printed in a session the calendar has open (a feed that stalled, a typhoon day) says since when.
      ...data.flatMap((row, index) => {
        if (!row.quote) return [];
        const label = `${row.target.symbol}${row.listing.name ? ` (${row.listing.name})` : ""}`;
        const stopped = noLongerTradingNote(label, row.quote, now);
        const ended = stopped && liveCompanies[index] ? `${stopped}. ${liveCompanies[index]}` : stopped;
        // Open by its venue's calendar, before the delayed feed's first print: Last is the previous close until then.
        const awaiting = ended ? null : awaitingFirstDelayedPrint(row.quote, now);
        const quiet = ended || awaiting ? null : nominalPriceText(row.quote) ?? dailyCloseText(row.quote) ?? noPrintsTodayText(row.quote, now);
        const waiting = awaiting && row.quote
          ? `${label}: open since ${utcClock(awaiting.open)} UTC; Last is the previous close until the first delayed print, about ${utcClock(awaiting.expected)} UTC`
          : null;
        return [ended ?? (quiet ? `${label}: ${quiet}` : waiting ?? []), quoteBarNotes(label, row.quote, now)].flat();
      }),
      // A receipt says the ratio, as `ticker` does, and its home line too when the receipt is in the table; a CEDEAR names itself
      // in its own. A plain RHM.DE or BA.L quote involves no ADR, so it says nothing of one.
      ...data.flatMap((row) => {
        const cedear = listingCedearRatio({ quote: row.quote });
        if (cedear) return [`${cedearRatioText(cedear)}.`];
        const pair = listingDepositaryPair({ quote: row.quote });
        if (!pair) return [];
        const receiptSide = isReceiptSide({ quote: row.quote });
        const receipt = receiptSide ? null : data.find((other) => other !== row && isReceiptSide({ quote: other.quote })
          && listingDepositaryPair({ quote: other.quote })?.receipt === pair.receipt);
        // Each line by its venue, as the table names it (SHEL:LSE, SHEL:NYSE).
        const receiptVenue = receipt ? receipt.target.exchange || receipt.quote?.listingExchangeName || receipt.quote?.exchangeName : null;
        return receiptSide || receipt ? [`${row.target.symbol}: ${depositaryPairText(pair, receiptSide, receiptVenue)}.`] : [];
      }),
      ...endedNotes.flatMap((note) => note ?? []),
      // A commodity's word read as a security's ticker (WTI is W&T Offshore, GOLD is Gold.com) names the future it may have meant.
      ...data.flatMap((row, index) => {
        const listing = asked[index]!;
        const line = listing.exchange || !row.quote || isFuturesInstrument(row.target.symbol, row.quote.instrumentType)
          ? null : futureByWordLine(row.target.symbol, row.listing.name, commandName);
        return line ? [line] : [];
      }),
      // A cell shows only "unavailable", and an exported row only its status, so stderr names each failure; the JSON rows carry each reason.
      ...ctx.cliOptions.format !== "json" ? quoteNotes(data.filter((_row, index) => !endedNotes[index])) : [],
    ];
    const holdsYield = data.some((row) => isYieldIndexSymbol(row.target.symbol));
    const columns = [...commandName === "compare" ? compareColumns() : quoteColumns(), ...holdsYield ? [CHANGE_BP_EXPORT_COLUMN] : [],
      ...listInputs ? LIST_INPUT_EXPORT_COLUMNS : [], ...EXTENDED_TIME_EXPORT_COLUMNS, ...commandName === "compare" ? [VOLUME_UNIT_EXPORT_COLUMN] : []];
    // An export of a list read from a file or standard input has a row for every line, in its order: one no listing was
    // read for says why in its status, as its line on stderr does. The table keeps a row per listing.
    // A listing typed in a second notation has its row too, the first one's figures under its own input: every
    // repeat left names a listing a row was asked for (a repeat of none has its own row above).
    const repeatRows = [...repeatedListings].map(([entry, first]) => ({ ...data[asked.indexOf(first.listing)]!, input: entry.symbol }));
    const rows = listInputs && ctx.cliOptions.format !== "text"
      ? listRows([...data, ...repeatRows, ...unread.map(unreadRow), ...list?.byLine ? refused.map((error) => unlistedQuoteRow(error.input)) : []],
        symbols, listed ? list?.typedForms ?? [] : typedEntries.map((typed): TypedForm => ({ typed, key: symbolInputKey(typed) })), unlistedQuoteRow)
      : data;
    const basisNotes = changeBasisNotes(data, now);
    const midNotes = extendedMidNotes(data);
    // Another listing a row's code names (00700 on TWSE is 700.HK on HKEX) is said under the table, not as a warning on the row.
    const listingNotes = answers.flatMap((answer) => answer.footnotes ?? []);
    const exportNotes = [...midNotes, ...listingNotes];
    const footnotes = [...basisNotes, ...listingNotes];
    // JSON has no table to put them under: they stay with its warnings.
    const warnings = [...notes, ...ctx.cliOptions.format === "json" ? listingNotes : []];
    // The hint for a word that is a coin's name comes from the coins this build knows: the board is a read after the rest.
    if (ctx.cliOptions.format !== "json") useKnownCoins();
    // Only yield indices: their change is in bp, so the text header drops the percent sign (CSV keeps the percent it holds).
    const yieldsOnly = data.length > 0 && data.every((row) => isYieldIndexSymbol(row.target.symbol));
    const sourceNameOf = market.dataProvider.sourceNameOf;
    // Each quoted row cites its own source, blank when it has no name to give, so a row never takes another's.
    const rowSources = new Map(data.flatMap((row) => row.quote ? [[quoteRowSymbol(row), quoteSourceName(row.quote, sourceNameOf)] as const] : []));
    const allUnavailable = data.every((row) => !row.quote);
    ctx.printResult({
      data: rows,
      ...(allUnavailable ? { failure: { code: "quotes_unavailable", message: "No quotes were available." } } : {}),
      warnings: warnings.length > 0 ? warnings : undefined,
      // A Cboe yield index stops at its 15:00 ET close, before the Treasury's curve is taken: the line says so, so its
      // close does not read as a contradiction of DGS10 or GC for the same day.
      // Dated by the quotes as served, which say whether one is the saved copy.
      freshness: withSavedCopy(
        // A table across markets (US and London lines) dates each market's session and says when each opens.
        quotesFreshness(data.map((row) => row.quote), { datesEachVenue: true, ...yieldsOnly ? { schedule: `Cboe close ${CBOE_YIELD_INDEX_CLOSE}` } : {} }, undefined, sourceNameOf),
        answers.map(({ result }) => result.quote),
      ),
    }, {
      rows: quoteRows,
      // An index row's Cur is the index's currency, but its level is in points (or a yield in percent): the export names that.
      exportIdentity: (row) => ({
        symbolOrSeries: row.symbol,
        // A pair's rate is its quote currency per base: JPY per USD, as `history` and `fx` export it.
        currencyOrUnit: isIndexLevel(row.instrumentType) ? row.yieldIndex ? YIELD_INDEX_EXPORT_UNIT : INDEX_POINTS_EXPORT_UNIT
          : row.priceUnit || (row.currency && pairExportUnit(row.symbol, row.currency)) || row.currency || (row.yieldIndex ? YIELD_INDEX_EXPORT_UNIT : null),
        // Each row as of its own price (^TNX's 19:59 beside ^VIX's 21:15), as Updated says; a row with none is blank.
        asOf: row.updatedAt || null,
        source: rowSources.get(row.symbol),
      }),
      // A row with no price or move says why in its status column, as the warnings do.
      exportStatus: quoteExportStatus,
      ...(exportNotes.length > 0 ? { exportNotes } : {}),
      // `compare` is the table alone: no contract block under it.
      details: commandName === "quote" ? quoteDetailsText : compareDetailsText,
      ...(footnotes.length ? { footnote: footnotes.join("\n") } : {}),
      columns,
      textColumns: quoteTextColumns(yieldsOnly
        ? columns.map((column) => column.key === "changePercent" ? { ...column, header: "Chg" } : column)
        : columns),
    });
    // The table and the warnings name each symbol it found nothing for; with none found, the exit status says so too.
    if (allUnavailable) process.exitCode = CLI_EXIT_CODES.error;
  });
}

/** Each row's entry of the list, as the list was read. */
function quoteListInputs(
  asked: readonly CliListing[],
  resolved: ReadonlyArray<{ symbol: string; listing?: CliListing }>,
): Array<{ input: string }> {
  const entryOf = new Map(resolved.flatMap((entry) => entry.listing ? [[entry.listing, entry.symbol] as const] : []));
  return asked.map((listing) => ({ input: entryOf.get(listing) ?? listing.typed ?? listing.symbol }));
}

/** The row of a list's entry no listing was read for (`GTJPY10Y Govt`), its reason in the status column. */
function unreadRow({ symbol, error }: { symbol: string; error: ListingArgError }): QuoteCliRecord & { listing: ReturnType<typeof listingMetadata> } {
  return { target: { symbol }, listing: { symbol, exchange: null, name: null }, quote: null, error: error.message, input: symbol };
}

/**
 * Why a list's line names no listing, before any lookup: "blank line", or what it is
 * (`N/A` is "not a symbol", `1.899` "a number, not a symbol").
 */
function unlistedLineStatus(typed: string): string {
  return typed.trim() ? notASymbolError(typed)?.reason ?? "not a symbol" : "blank line";
}

/** The row of a list's line that names no listing (a blank line, `N/A`), its reason in the status column. */
function unlistedQuoteRow(typed: string): QuoteCliRecord & { listing: ReturnType<typeof listingMetadata> } {
  return { target: { symbol: typed }, listing: { symbol: typed, exchange: null, name: null }, quote: null, error: unlistedLineStatus(typed), input: typed };
}

/**
 * The entries read as a listing an earlier entry was read as (D05.SI after D05:SGX), each with the first one's
 * entry: asked once, quoted once.
 */
function listingRepeats<Entry extends { symbol: string; listing?: CliListing }>(
  entries: readonly Entry[],
): Map<Entry, { symbol: string; listing: CliListing }> {
  const first = new Map<string, { symbol: string; listing: CliListing }>();
  const repeats = new Map<Entry, { symbol: string; listing: CliListing }>();
  for (const entry of entries) {
    if (!entry.listing) continue;
    const key = sameListingKey(entry.listing.request.symbol, entry.listing.request.exchange || entry.listing.exchange);
    const earlier = first.get(key);
    if (!earlier) first.set(key, { symbol: entry.symbol, listing: entry.listing });
    else repeats.set(entry, earlier);
  }
  return repeats;
}

/**
 * The typed entries a symbol list read once as an earlier one (`uniqueEntries`): the same spelling again (`AAPL aapl`)
 * or a share class written another way (BRK-B for BRK.B), each with the entry kept.
 */
function typedRepeats(typed: readonly string[], kept: readonly string[]): Array<{ input: string; of: string }> {
  const seen = new Set<string>();
  return typed.flatMap((input) => {
    const of = kept.find((entry) => securityInputKey(entry) === securityInputKey(input));
    if (!of) return [];
    const key = securityInputKey(input);
    if (!seen.has(key) && symbolInputKey(of) === symbolInputKey(input)) {
      seen.add(key);
      return [];
    }
    seen.add(key);
    return [{ input: input.trim(), of }];
  });
}

/** The one line a quote prints for the entries it quoted once: `D05.SI is D05:SGX, BRK-B is BRK.B: each quoted once.` */
function repeatsLine(repeats: ReadonlyArray<{ input: string; of: string }>): string {
  const named = repeats.map(({ input, of }) => symbolInputKey(input) === symbolInputKey(of) ? `${of} twice` : `${input} is ${of}`);
  return `${named.join(", ")}: ${repeats.length === 1 ? "quoted once" : "each quoted once"}.`;
}

type ListRow = Pick<QuoteCliRecord, "input" | "duplicateOf" | "quote"> & { listing: { symbol: string; exchange: string | null } };

/**
 * A list's rows, one for each line of its text as typed where several were read as one entry (`ＵＳＤＪＰＹ` and
 * `usdjpy` are both USDJPY, BRK.B and BRK-B one share class), in the order of the lines, else of the entries; a row
 * that is the same listing as an earlier row names that row's entry in `duplicateOf`. In a list of one entry a line,
 * a line no entry was read from (a blank line, `N/A`, a number) has its row too, from `unlisted`, so the rows line
 * up with the sheet's lines.
 */
function listRows<Row extends ListRow>(
  rows: readonly Row[],
  entries: readonly string[],
  forms: readonly TypedForm[],
  unlisted: (typed: string) => Row,
): Row[] {
  // The entry each line reads as: its own, else the entry that is the same security spelled another way (BRK-B, BRK/B
  // for BRK.B), which the list read once.
  const keys = new Set(entries.map(symbolInputKey));
  const bySecurity = new Map<string, string>();
  for (const key of keys) if (!bySecurity.has(securityInputKey(key))) bySecurity.set(securityInputKey(key), key);
  const lineKey = (form: TypedForm) => keys.has(form.key) ? form.key : bySecurity.get(securityInputKey(form.key)) ?? form.key;
  // An entry read from no line of its own (a name read as its words) goes after the line before it.
  let last = -1;
  const entryAt = new Map(entries.map((entry, index) => {
    const at = forms.findIndex((form) => lineKey(form) === symbolInputKey(entry));
    if (at >= 0) last = at;
    return [entry, { at: at >= 0 ? at : last + 0.5, index }] as const;
  }));
  const used = new Set<number>();
  const placed = rows.flatMap((row, index) => {
    const typed = forms.flatMap((form, at) => lineKey(form) === symbolInputKey(row.input ?? "") ? [{ form, at }] : []);
    typed.forEach(({ at }) => used.add(at));
    const place = entryAt.get(row.input ?? "") ?? { at: forms.length, index: entries.length + index };
    return typed.length > 1 || (typed.length === 1 && typed[0]!.form.typed !== row.input)
      ? typed.map(({ form, at }) => ({ row: { ...row, input: form.typed }, at, index: place.index }))
      : [{ row, ...place }];
  });
  // A line of words read as several symbols (`AAPL MSFT`) has their rows.
  const readAsWords = (form: TypedForm) => !!form.typed && form.key.split(/\s+/).every((word) => keys.has(word) || bySecurity.has(securityInputKey(word)));
  const lines = forms.flatMap((form, at) => form.ownRow && !used.has(at) && !readAsWords(form)
    ? [{ row: unlisted(form.typed), at, index: -1 }] : []);
  const first = new Map<string, string>();
  return [...placed, ...lines].sort((a, b) => a.at - b.at || a.index - b.index).map(({ row }) => {
    // A line that names no listing is no other line's repeat.
    if (!row.input?.trim() || notASymbolError(row.input)) return row;
    const key = sameListingKey(row.quote?.symbol || row.listing.symbol,
      canonicalExchange(row.quote?.listingExchangeName || row.quote?.exchangeName) || row.listing.exchange);
    const earlier = first.get(key);
    if (earlier === undefined) first.set(key, row.input ?? "");
    return earlier === undefined ? row : { ...row, duplicateOf: earlier };
  });
}

/** The line a list's quote prints before asking again for the rows that failed for the moment. */
function quoteRetryNotice(ctx: Parameters<CliCommandDef["execute"]>[1]): (count: number, waitMs: number) => void {
  return (count, waitMs) => {
    if (ctx.cliOptions.quiet) return;
    console.error(cliStyles.muted(`Gloom Cloud did not answer for ${count} symbol${count === 1 ? "" : "s"}; asking again in ${Math.round(waitMs / 1000)} s.`));
  };
}

/** The entries refused before any lookup, named as written: `$$$, N/A`, split by semicolons when one has a comma. */
function refusedList(refused: ReadonlyArray<{ input: string }>): string {
  const inputs = refused.map((error) => error.input.trim());
  return inputs.join(inputs.some((input) => input.includes(",")) ? "; " : ", ");
}

/** The one line a quote prints for what it did not look up: `Not a symbol, not quoted: $$$, N/A.` */
function refusedLine(refused: ReadonlyArray<{ input: string }>): string {
  return `Not ${refused.length === 1 ? "a symbol" : "symbols"}, not quoted: ${refusedList(refused)}.`;
}

/**
 * A symbol of a list that names no listing: `Not quoted: EQT:NYSE:US (Unknown exchange US for EQT:NYSE).`, or
 * after it a reason of several sentences: `Not quoted: iron ore. Iron ore: no live price (...). ...`.
 */
function unreadLine({ symbol, error }: { symbol: string; error: ListingArgError }): string {
  // A reason that names the line itself ("GTJPY10Y Govt is Bloomberg's code for a government bond...") says it once.
  if (error.message.startsWith(`${symbol} `) || error.message.startsWith(`${symbol}:`)) return error.message;
  const reason = error.message.replace(/\.$/, "");
  return reason.includes(". ") ? `Not quoted: ${symbol}. ${reason}.` : `Not quoted: ${symbol} (${reason}).`;
}

/**
 * `quote "10 year yield"`: a phrase that is no ticker and no company's name
 * is answered with what search finds for it and the catalog, never quoted
 * word by word (10, YEAR, YIELD). A script asked for a quote, so structured
 * output fails with where to look instead.
 */
async function answerPhrase(phrase: string, market: MarketContext, ctx: Parameters<CliCommandDef["execute"]>[1]): Promise<void> {
  const said = `"${phrase}" is not a ticker or a company's name.`;
  if (ctx.cliOptions.format !== "text") {
    ctx.fail(said, [knownGapMessage(phrase), `Search for it: gloom search "${phrase}"`, `Functions and data: gloom catalog "${phrase}"`]
      .filter(Boolean).join("\n"));
  }
  process.exitCode = CLI_EXIT_CODES.error;
  if (ctx.cliOptions.quiet) return;
  // Searched first: a busy search fails on its own, without the line saying the phrase names nothing.
  const report = await phraseSearchReport(phrase, market, ctx.plugins);
  console.error(`${cliStyles.warning("warning:")} ${said} What search finds for it:`);
  console.log(report);
}

/**
 * Under the table: each futures row's Settle line and Contract block, then the
 * line for a symbol that is not a US ticker though it is one slip from one.
 */
function quoteDetailsText(data: QuoteCliRecord[]): string {
  return [quoteFuturesContractText(data), compareDetailsText(data)].filter(Boolean).join("\n\n");
}

function compareDetailsText(data: QuoteCliRecord[]): string {
  return data.flatMap((row) => notUsTickerLine(row) ?? []).join("\n\n");
}

/**
 * "APPL is not a US ticker: it is Aptus Pharma Limited on BSE (INR). Did you
 * mean AAPL (Apple Inc.)?" in the warning colour, for a row that has one.
 */
function notUsTickerLine(row: QuoteCliRecord): string | null {
  const sentence = notUsTickerSentence(row);
  return sentence && cliStyles.warning(sentence);
}

/** Each futures row's front contract quote, when its terms name a front other than its own contract; null otherwise. */
async function loadFuturesFrontQuotes(
  contracts: ReadonlyArray<FuturesContractTermsPayload | null>,
  provider: Pick<MarketContext["dataProvider"], "getQuotesBatch">,
): Promise<Array<Quote | null>> {
  const symbols = [...new Set(contracts.flatMap((terms) => terms?.front?.contractSymbol ?? []))];
  if (symbols.length === 0) return contracts.map(() => null);
  const results = await provider.getQuotesBatch(symbols.map((symbol) => ({ symbol, exchange: "" })))
    .catch(logFailure("cli.commands-market", "Read futures front quotes failed", []));
  const quotes = new Map(results.flatMap((result) => result.quote ? [[result.target.symbol, result.quote] as const] : []));
  return contracts.map((terms) => terms?.front ? quotes.get(terms.front.contractSymbol) ?? null : null);
}

/**
 * Each futures row's Settle line and Contract block, worded as `ticker`
 * words them, with how a continuous symbol or a generic rolls, the front it
 * is not and the day's most active contract after the contract it prices.
 * Several symbols name theirs in the block's title.
 */
function quoteFuturesContractText(data: QuoteCliRecord[]): string {
  return data.flatMap((row) => {
    if (row.perpetualContract) {
      const stats = perpetualContractStats(row.perpetualContract);
      return [data.length > 1 ? `${renderSection(`${row.target.symbol} Contract`)}\n${renderStats(stats)}` : `${renderSection("Contract")}\n${renderStats(stats)}`];
    }
    const terms = row.futuresContract;
    if (!terms || !row.quote) return [];
    const settle: [string, string] = ["Settle", quoteSettleText(row.quote, terms)];
    // The move Chg% gives, in the quote's money and with what it is measured from: "vs Fri settle".
    const session = getRegularSessionDisplay(row.quote);
    const change: Array<[string, string]> = session?.change != null && Number.isFinite(session.change)
      ? [["Change", quoteChangeText(row.quote, session, { ...withCurrencyMinorDigits(quoteFormatOptions(row.quote, "FUTURE"), row.quote.currency),
        ...futuresTickOption(terms) }, terms)]]
      : [];
    // European gas beside Henry Hub: "≈ $30.832/MMBtu at EUR/USD 1.1650", a conversion that says so.
    const inUsd = row.usdPerMmbtu;
    if (inUsd) change.push(["In USD", usdPerMmbtuText(inUsd)]);
    const metrics = futuresContractMetrics(terms, row.quote.symbol || row.target.symbol);
    const rolls = futuresRollLines(terms, row.futuresFront).map((line): [string, string] => [line.label, line.value]);
    const at = futuresContractLines(terms, row.quote.symbol || row.target.symbol)[0]?.key === "contract" ? 1 : 0;
    const contract = [...metrics.slice(0, at), ...rolls, ...metrics.slice(at)];
    if (data.length > 1) return [`${renderSection(`${row.target.symbol} Contract`)}\n${renderStats([settle, ...change, ...contract])}`];
    return [[renderStats([settle, ...change]), ...contract.length ? ["", renderSection("Contract"), renderStats(contract)] : []].join("\n")];
  }).join("\n\n");
}

/**
 * What a Cboe yield index adds to its JSON row: the level is a yield in percent
 * and its change since the previous close is in basis points (the quote's own
 * `change` is the same move in percentage points).
 */
function yieldIndexFields(result: QuoteBatchResult): { unit?: "percent"; changeBasisPoints?: number } {
  if (!isYieldIndexSymbol(result.target.symbol)) return {};
  const change = getRegularSessionDisplay(result.quote)?.change;
  return { unit: "percent", ...(change == null ? {} : { changeBasisPoints: toBasisPoints(change, 1) }) };
}

/**
 * A crypto pair that will not load points at the crypto board. Structured
 * formats keep the error as thrown, and so does no connection at all, which
 * the board cannot get past either.
 */
function failHistory(error: unknown, symbol: string, ctx: Parameters<CliCommandDef["execute"]>[1], range?: TimeRange): never {
  // A window before the listing's first bar has none to give, asked now or later: "No bars before 2014-09-17 for BTC-USD."
  if (error instanceof WindowBeforeFirstBarError) failWithError({ code: NO_DATA_CODE, message: error.message, retryable: false });
  // A range of intraday bars no source has current bars for (a venue with daily bars only, or bars behind its last
  // session) says so and offers the daily view, never that no provider is available. A coin keeps the crypto board's
  // pointer below: its bars trade around the clock, so a miss is the feed's, not a venue's hours.
  const resolution = range ? RANGE_HISTORY_RESOLUTION[range] : null;
  if (range && resolution && isIntradayResolution(resolution) && !isCryptoPairSymbol(symbol) && isUnservedWithoutReason(error)) {
    failWithError({
      code: NO_DATA_CODE,
      message: `No current ${BAR_INTERVAL_LABELS[resolution]} bars for ${symbol}.`,
      details: `For daily bars: gloom history ${symbol} --range 1M`,
      retryable: true,
    });
  }
  if (ctx.cliOptions.format !== "text" || !isCryptoPairSymbol(symbol) || isNetworkFailure(error)) throw error;
  return ctx.fail(errorMessage(error) ?? `No history available for ${symbol}`, CRYPTO_BOARD_HINT);
}

const HISTORY_USAGE = "history <symbol...> [--range <range> | --from <year|date> [--to <year|date>]]";
const HISTORY_ALL_RANGE = "ALL gives the whole history the source keeps, from its first bar, and says where that is";
const HISTORY_YTD_RANGE = "YTD starts at the prior year's last close, the one year-to-date returns are measured from";
/** Options people reach for to ask for dates, which history answers with --from and --to (or --start and --end). */
const DATE_WINDOW_OPTIONS = new Set(["--since", "--until", "--date", "--start-date", "--end-date"]);
/** Options people reach for to pick a bar size, which history takes as --interval. */
const BAR_SIZE_OPTIONS = new Set(["--resolution", "--bar", "--bars", "--bar-size", "--granularity", "--timeframe", "--frequency", "--freq", "--tick", "--ticks"]);

/** The symbol `history` was given: the first word that is not an option or the value after one. */
function historySymbolArg(args: readonly string[]): string | undefined {
  return args.find((arg, index) => !arg.startsWith("-")
    && !(index > 0 && args[index - 1]!.startsWith("--") && !args[index - 1]!.includes("=")));
}

/** What people type for quarterly figures, which `financials` (fiscal years) does not take. */
const QUARTERLY_OPTIONS = new Set(["--quarterly", "--quarter", "--quarters", "--qtr", "--period", "--periods", "--frequency", "--freq", "--interval"]);

/** Options before the symbol whose next word is their value: `financials`'s own, and the quarterly ones that take one. */
const FINANCIALS_VALUE_OPTIONS = new Set(["--exchange", "--section", "--period", "--periods", "--frequency", "--freq", "--interval"]);

/** The symbol `financials` was given, wherever it sits: `--quarterly WFC` is WFC, `--period quarterly WFC` too. */
function financialsSymbolArg(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("-")) return arg;
    if (!arg.includes("=") && FINANCIALS_VALUE_OPTIONS.has(arg)) index += 1;
  }
  return undefined;
}

/** `financials --quarterly` points at the functions that show quarters: GF a metric over time, FA the statements. */
function financialsOptionHint(flag: string, args: readonly string[]): string | null {
  if (!QUARTERLY_OPTIONS.has(flag)) return null;
  const symbol = financialsSymbolArg(args) ?? "<symbol>";
  return `financials lists fiscal years. For quarters: gloom fn GF ${symbol} --period quarterly --periods 40 (one metric at a time), `
    + `or gloom fn FA ${symbol} --period quarterly (the statements).`;
}

/**
 * What `financials` says when it has no fiscal year to list, in place of a
 * bare "No results.": a listing with quarters but no full year reported
 * (O8A:FWB2) names its latest quarter and the command that lists them, as
 * `financials --quarterly` points to it; one whose years carry only balance
 * sheet figures points at those; one with nothing says so.
 */
function noFiscalYearsNote(key: string, financials: Pick<TickerFinancials, "annualStatements" | "quarterlyStatements">): string {
  const symbol = commandWord(key);
  if (financials.annualStatements.length > 0) {
    return `No fiscal-year revenue, income or EPS on record for ${key}. Its balance sheets: gloom fn FA ${symbol} --statement balance`;
  }
  const quarter = latestFinancialPeriod(financials.quarterlyStatements, (row) => row.date)?.date;
  if (!quarter) return `No fiscal-year or quarterly statements on record for ${key}.`;
  return `No fiscal-year statements on record for ${key}; its quarterly statements run to ${quarter}: gloom fn FA ${symbol} --period quarterly`;
}

function historyOptionHint(flag: string, args: readonly string[]): string | null {
  if (DATE_WINDOW_OPTIONS.has(flag)) {
    return `history takes dates as --from and --to (or --start and --end), each a year or a date (--from 2007 --to 2009), or a --range: ${HISTORY_RANGES.join(", ")}.`;
  }
  if (BAR_SIZE_OPTIONS.has(flag)) return historyBarSizeHint(historySymbolArg(args));
  return null;
}

/** What `history` says to a bar size asked for, as an option or in a symbol's place: it picks one per range, and where finer bars are. */
function historyBarSizeHint(symbol: string | undefined): string {
  return `history serves each --range in one bar size; --interval daily, weekly or monthly picks one. ${subMinuteDataMessage(symbol)}`;
}

/** The bar sizes `--interval` takes, by the words people write them in. */
const HISTORY_INTERVALS: Readonly<Record<string, HistoryInterval>> = {
  daily: "1d", day: "1d", "1d": "1d", d: "1d",
  weekly: "1wk", week: "1wk", "1wk": "1wk", "1w": "1wk", w: "1wk",
  monthly: "1mo", month: "1mo", "1mo": "1mo", mo: "1mo",
};

/** A bar size `--interval` picks in place of the one the range or window comes in. */
type HistoryInterval = "1d" | "1wk" | "1mo";

/** `--interval daily|weekly|monthly`, the bar size every range and window is read in; null without it. */
function takeHistoryInterval(args: string[], ctx: Parameters<CliCommandDef["execute"]>[1]): HistoryInterval | null {
  const typed = takeOption(args, "--interval");
  if (typed == null) return null;
  const interval = HISTORY_INTERVALS[typed.trim().toLowerCase()];
  // An intraday size says where intraday bars are, as one typed in a symbol's place does.
  if (!interval) ctx.fail(`--interval is daily, weekly or monthly, not "${typed}".`, historyBarSizeHint(historySymbolArg(args)));
  return interval!;
}

/** The window a range reaches back over, ending today: what `--interval` reads it as, ALL over every year a source keeps. */
function rangePriceWindow(range: TimeRange, now = new Date()): PriceWindow {
  const from = range === "ALL" ? calendarMonthsBefore(now, ALL_HISTORY_REACH_MONTHS) : subtractTimeRange(now, range);
  return { from: from.toISOString().slice(0, 10), to: now.toISOString().slice(0, 10) };
}

/**
 * A bar size typed in a symbol's place (`history GC=F 1s`, `30s`, `1m`,
 * `4h`, `tick`), which no listing is: `history GC=F 1s` printed a year of
 * daily bars and a row for a ticker 1S. False for any other word.
 */
function barSizeTypedAsSymbol(entry: string): boolean {
  return isSubMinuteInterval(entry) || /^\s*\d+\s*(m|mins?|minutes?|h|hrs?|hours?)\s*$/i.test(entry);
}

/**
 * Fails `history` on a bar size typed in a symbol's place, with where finer
 * bars are; `1m`, which also reads as a month, names that range too.
 */
function failHistoryBarSize(entry: string, args: readonly string[], ctx: Parameters<CliCommandDef["execute"]>[1]): never {
  const symbol = args.find((arg) => arg !== entry && !barSizeTypedAsSymbol(arg) && !rangeTypedAsSymbol(arg));
  const range = rangeTypedAsSymbol(entry);
  const what = range ? `reads as a bar size or a range, not a symbol (a range is --range ${range})` : "is a bar size, not a symbol";
  return ctx.fail(`"${entry}" ${what}.`, historyBarSizeHint(symbol));
}

/** "Asked from 1990-01-01, data starts 1995-01-03 (first available bar)" when the bars start over a week into the window. */
function windowHistoryNotes(window: PriceWindow, rows: readonly { date: string }[]): string[] {
  const first = rows[0]?.date.slice(0, 10);
  if (!first) return [];
  return Date.parse(`${first}T00:00:00Z`) - Date.parse(`${window.from}T00:00:00Z`) > 7 * 86_400_000
    ? [`Asked from ${window.from}, data starts ${first} (first available bar)`] : [];
}

/** "Asked YTD, data starts 2026-03-05 (first available bar)" when no bar reaches the prior year's last close. */
function ytdHistoryNotes(rows: readonly { date: string }[]): string[] {
  const first = rows[0]?.date.slice(0, 10);
  const last = rows.at(-1)?.date.slice(0, 10);
  return first && last && first > `${Number(last.slice(0, 4)) - 1}-12-31` ? [`Asked YTD, data starts ${first} (first available bar)`] : [];
}

/** What `history` was asked for: a range, or a window of dates in its place, and the bar size `--interval` picked. */
interface HistoryAsk {
  range: HistoryRange;
  window: PriceWindow | null;
  interval: HistoryInterval | null;
}

/** One listing's bars as `history` prints them, with what its heading, warnings and closing line say. */
interface ListingHistory {
  listing: CliListing;
  identity: ListingIdentity;
  unit: HistoryUnit;
  data: HistoryRow[];
  resolution: PriceHistoryResult["resolution"];
  interval: HistoryRow["interval"];
  decimals: number;
  /** Intraday bars, which print in UTC as times. */
  intraday: boolean;
  volume: HistoryVolume | null;
  freshness: ReportFreshness | undefined;
  notes: string[];
  /** A continuous future that follows the most traded month (GC=F), as its contract terms say: its bars are that month's. */
  mostTraded: boolean;
  futuresTick?: number;
  /** `--currency`: what the prices were converted from and into, and the daily FX series read. */
  fx?: HistoryConversion;
  /** A catalog series (`CAP:bond-yield:jp-10y`) read beside listings: its values are in `close`, and are no price. */
  catalogSeries?: true;
  /** The bars a business was demerged out of the listing at (flag `demerger`): a drawdown is measured within the runs between them. */
  demergers?: Array<{ date: string; action: DemergerAction }>;
  unverifiedPriceBasis?: boolean;
}

/**
 * A catalog series' values as a list's history, each date's value its close:
 * dated, in the unit the catalog names (`%` as pct), with its name.
 */
function catalogListingHistory(series: CatalogSeriesHistory): ListingHistory {
  const unit = series.unit === "%" ? "pct" : series.unit;
  const decimals = Math.min(6, Math.max(2, ...series.points.map(({ value }) => (String(value).split(".")[1] ?? "").length)));
  return {
    listing: { symbol: series.id, exchange: "", key: series.id, saved: null, request: { symbol: series.id, exchange: "" } },
    identity: { symbol: series.id, exchange: "", name: series.label },
    unit: { kind: "unknown", currency: null, unit },
    data: series.points.map(({ date, value }) => ({
      date, open: null, high: null, low: null, close: value, volume: null, currency: null, unit, interval: "1d", flag: null,
    })),
    resolution: "1d", interval: "1d", decimals, intraday: false, volume: null, freshness: undefined,
    notes: series.notes, mostTraded: false, catalogSeries: true,
  };
}

/** A history's prices converted into another currency at each bar's daily FX close (`convertListingHistory`). */
interface HistoryConversion {
  /** The codes as the prices are written, a minor unit as such (GBp, ZAc). */
  from: string;
  to: string;
  /** The pairs whose daily closes were read, as `fx` names them (USD/ZAR), with the symbol they are read under (ZAR=X). */
  series: Array<{ pair: string; symbol: string }>;
  /** The first and last FX close read. */
  firstDate: string | null;
  lastDate: string | null;
}

/**
 * `history --currency`'s code: three letters, the currency the prices are
 * converted into; null without the option. A minor unit (GBp, GBX, ZAc, ILA)
 * is that unit, as `fx` reads it, never upper-cased into a currency: GBp is
 * pence, GBP pounds.
 */
function takeHistoryCurrency(args: string[], ctx: Parameters<CliCommandDef["execute"]>[1]): string | null {
  const typed = takeOption(args, "--currency");
  if (typed == null) return null;
  const minor = fxSubUnit(typed);
  const code = minor?.code ?? typed.trim().toUpperCase();
  const major = minor?.currency ?? code;
  if (!dailyFxLeg(major) && major !== "USD") ctx.fail(`--currency takes a currency's code, such as USD: "${typed}" is none.`);
  return code;
}

/**
 * `history --currency USD`: each bar's prices converted from the listing's
 * currency at the daily FX close of its date, the close before it on a day
 * with none (a Sunday bar on Tadawul), never a rate of another week. A price
 * in a minor unit (pence, GBp or GBX; cents, ZAc; agorot, ILA) is read as its
 * fraction of the major currency, whose closes are read, and a minor unit
 * converted into is the same fraction: 115.8 GBp is £1.158, never 115.8
 * pounds, and GBp into GBP is no FX at all. A bar
 * still forming is converted at the latest close. Each row keeps its rate,
 * that close's date and its own close in `fxRate`, `fxDate` and
 * `localClose`, and a warning names the FX series read. Volume stays in
 * shares. Daily, weekly and monthly bars of a listing priced in a currency
 * only: index points, a pair's rate and intraday bars are refused. A history
 * already in the currency is as served.
 */
async function convertListingHistory(
  history: ListingHistory,
  to: string,
  market: MarketContext,
  ctx: Parameters<CliCommandDef["execute"]>[1],
): Promise<ListingHistory> {
  const { unit } = history;
  const from = unit.kind === "currency" ? unit.currency : null;
  if (!from) {
    ctx.fail(`--currency converts prices in a currency; ${history.listing.key} is in ${unit.unit ?? "no stated unit"}.`);
  }
  if (history.intraday) ctx.fail("--currency converts daily, weekly and monthly bars at each date's daily FX close: give a range of a month or longer.");
  // Each side as its major currency and how many of its unit make one (GBp: GBP, 100).
  const fromUnit = resolveCurrencyUnit(from), toUnit = resolveCurrencyUnit(to);
  if ((fromUnit.currency === toUnit.currency && fromUnit.divisor === toUnit.divisor) || history.data.length === 0) return history;
  const client = market.fxHistory ?? apiClient;
  const since = history.data[0]!.date.slice(0, 10);
  // Pence into pounds is no FX: the same currency's closes cancel.
  const sameCurrency = fromUnit.currency === toUnit.currency;
  const codes = sameCurrency ? [] : [...new Set([fromUnit.currency, toUnit.currency].filter((code) => code !== "USD"))];
  const unread = codes.filter((code) => !dailyFxLeg(code));
  if (unread.length > 0) ctx.fail(`No daily FX closes for ${unread.join(" or ")} to convert ${history.listing.key} into ${to}.`);
  const legs = await Promise.all(codes.map(async (code) => {
    try {
      return [code, await loadDailyFxCloses(code, since, client)] as const;
    } catch (error) {
      return ctx.fail(`The daily ${code} FX closes could not be read to convert ${history.listing.key} into ${to}.`, errorMessage(error) ?? undefined);
    }
  }));
  const closes = new Map(legs);
  const venue = history.identity.exchange || undefined;
  const now = Date.now();
  const usdPer = (code: string, date: string) => code === "USD" || sameCurrency ? { date, rate: 1 } : fxCloseOnOrBefore(closes.get(code)!, date);
  // A minor unit is its fraction of the major currency's rate: a price in pence is a hundredth of one in pounds.
  const units = toUnit.divisor / fromUnit.divisor;
  const used: string[] = [];
  const data = history.data.map((row): HistoryRow => {
    // A week's or month's close is its last session's.
    const day = barCloseSession(row.interval, row.date, venue, now);
    const fromRate = usdPer(fromUnit.currency, day), toRate = usdPer(toUnit.currency, day);
    const fxDate = codes.length === 0 ? null : fromRate && toRate ? [fromRate.date, toRate.date].sort()[0]! : null;
    const rate = fromRate && toRate ? fromRate.rate / toRate.rate * units : null;
    if (fxDate) used.push(fxDate);
    // To a millionth: past it a product of two prices is float noise.
    const convert = (value: number | null) => value == null || rate == null ? null : Math.round(value * rate * 1e6) / 1e6;
    return {
      ...row, open: convert(row.open), high: convert(row.high), low: convert(row.low), close: convert(row.close),
      currency: to, unit: to, fxRate: rate, fxDate, localClose: row.close,
    };
  });
  const series = codes.map((code) => {
    const leg = dailyFxLeg(code)!;
    return { pair: leg.invert ? `USD/${code}` : `${code}/USD`, symbol: leg.instrument.symbol };
  });
  const sorted = [...used].sort();
  const fx: HistoryConversion = { from: from!, to, series, firstDate: sorted[0] ?? null, lastDate: sorted.at(-1) ?? null };
  return {
    ...history, data, fx,
    unit: { kind: "currency", currency: to, unit: currencyUnitLabel(to, { ofMajor: true }) },
    // Printed as prices in the currency are: cents, and four places under one unit.
    decimals: Math.max(...data.map((row) => row.close ?? 0)) >= 1 ? 2 : 4,
    notes: [historyConversionNote(fx, data), ...history.notes],
  };
}

/**
 * The line a converted history says first: "Prices in USD, converted from ZAR
 * at each date's daily close of USD/ZAR (ZAR=X), 2026-10-12 to 2026-11-10;
 * the 2026-11-11 bar at the 2026-11-10 close." A bar no close was found for
 * is said too.
 */
function historyConversionNote(fx: HistoryConversion, rows: readonly HistoryRow[]): string {
  const to = currencyUnitLabel(fx.to, { ofMajor: true }), from = currencyUnitLabel(fx.from, { ofMajor: true });
  // A minor unit of the same currency (GBp into GBP) is its fraction, read at no FX close.
  if (fx.series.length === 0) {
    const [fromUnit, toUnit] = [resolveCurrencyUnit(fx.from), resolveCurrencyUnit(fx.to)];
    const [many, one] = fromUnit.divisor > toUnit.divisor ? [fx.from, fx.to] : [fx.to, fx.from];
    return `Prices in ${to}, converted from ${from} at ${Math.max(fromUnit.divisor, toUnit.divisor) / Math.min(fromUnit.divisor, toUnit.divisor)} ${many} to 1 ${one}.`;
  }
  const pairs = fx.series.map(({ pair, symbol }) => `${pair} (${symbol})`).join(" and ");
  const span = fx.firstDate && fx.lastDate ? `, ${fx.firstDate === fx.lastDate ? fx.firstDate : `${fx.firstDate} to ${fx.lastDate}`}` : "";
  const last = rows.at(-1);
  const lastDay = last?.date.slice(0, 10);
  const latest = last?.interval === "1d" && last.fxDate && lastDay && last.fxDate < lastDay && last.partial
    ? `; the ${lastDay} bar, still forming, at the ${last.fxDate} close` : "";
  const missing = rows.filter((row) => row.fxRate == null).length;
  const blank = missing > 0 ? `; ${missing} ${missing === 1 ? "bar" : "bars"} with no FX close in the week before left blank` : "";
  return `Prices in ${to}, converted from ${from} at each date's daily close of ${pairs}${span}${latest}${blank}.`;
}

/** The command a listing that cannot be served is pointed back at: `history`, `history --range 5Y`. */
function historyCommand({ range, window, interval }: HistoryAsk): string {
  // A window that runs to today retries to the day it is run on, not the one it was first run on.
  const asked = window ? `history --from ${window.from}${isPastPriceWindow(window) ? ` --to ${window.to}` : ""}` : range === "1Y" ? "history" : `history --range ${range}`;
  return interval ? `${asked} --interval ${BAR_INTERVAL_LABELS[interval]}` : asked;
}

/** How long `history` waits for a future's contract terms (its unit, how it rolls) before using the catalog's unit alone. */
const HISTORY_PRICE_UNIT_WAIT_MS = 1_500;
/** How long a yen pair's answer waits for Japan's intervention record, read beside it; the note is left out after. */
const INTERVENTION_NOTE_WAIT_MS = 3_000;

/** Japan's intervention record for a yen pair, read beside its rate or bars; null for any other pair, or none in time. */
function loadInterventionsFor(pair: FxInterventionPair | null, market: MarketContext): Promise<FxInterventionsPayload | null> {
  return pair ? settleWithin((market.fxInterventions ?? (() => loadFxInterventions()))(), INTERVENTION_NOTE_WAIT_MS) : Promise.resolve(null);
}

/** The last day a bar's period covers: a weekly bar's Sunday, a monthly bar's month end, else its own day. */
function barPeriodEnd(date: string, interval: string | null | undefined): string {
  const start = Date.parse(`${date}T00:00:00Z`);
  if (interval === "1wk") return new Date(start + 6 * 86_400_000).toISOString().slice(0, 10);
  if (interval !== "1mo") return date;
  const day = new Date(start);
  return new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
}

/** The interventions from the first bar shown to the end of the last one's period. */
async function interventionWindowNote(
  record: Promise<FxInterventionsPayload | null>,
  pair: FxInterventionPair | null,
  rows: readonly { date: string; interval?: string | null }[],
): Promise<string | null> {
  const first = rows[0]?.date.slice(0, 10), lastRow = rows.at(-1);
  const last = lastRow ? barPeriodEnd(lastRow.date.slice(0, 10), lastRow.interval) : undefined;
  if (!pair || !first || !last) return null;
  const payload = await record;
  return payload ? fxInterventionWindowNote(payload, pair, first, last) : null;
}

/** How long `history` waits for the daily bars that rebuild contradictory monthly bars before printing them with blanks. */
const MONTHLY_REBUILD_WAIT_MS = 8_000;
/** Reads of daily bars in flight at once to rebuild them. */
const MONTHLY_REBUILD_CONCURRENCY = 3;

/**
 * Monthly bars whose prices contradict each other, rebuilt from the daily
 * bars of the months they span (dailyRebuildSpans, withDailyRebuiltBars),
 * each day the one `venue` trades it on. Any other history, and months
 * whose daily bars fail or do not answer in time, come back as they are.
 */
async function withMonthlyBarsRebuilt(
  rows: HistoryRow[], market: MarketContext, symbol: string, exchange: string,
  context: MarketDataRequestContext, priceDivisor: number, venue: string,
): Promise<HistoryRow[]> {
  const flagged = rows.filter((row) => row.interval === "1mo" && row.close != null && row.open == null && row.flag
    && row.flag.split(",").some((code) => /^(high<|low>)/.test(code)));
  if (flagged.length === 0) return rows;
  // Neighbouring months share a read, a few reads at a time; what has come by the deadline is used, and no read starts after it.
  const spans = dailyRebuildSpans(flagged.map((row) => row.date.slice(0, 7)));
  const points: PricePoint[] = [];
  let reading = true;
  await settleWithin(mapWithConcurrency(spans, MONTHLY_REBUILD_CONCURRENCY, async ({ from, to }) => {
    if (!reading) return;
    const start = new Date(`${from}-01T00:00:00Z`);
    const end = new Date(Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)), 0, 23, 59, 59));
    const result = await fetchHistoryResult(market.dataProvider, symbol, exchange, { kind: "detail", start, end, interval: "1d" }, context)
      .catch(logFailure("cli.commands-market", "Daily bars to rebuild a monthly bar failed", null));
    if (reading && result?.points) points.push(...result.points);
  }), MONTHLY_REBUILD_WAIT_MS);
  reading = false;
  return points.length ? withDailyRebuiltBars(rows, points, priceDivisor, venue) : rows;
}

/**
 * One listing's bars, dated and checked as `history` prints them. Without
 * `lookups` it does not look up the other venues of a bare symbol or whether
 * its company moved, which a long list skips, as `quote` does.
 */
async function loadListingHistory(
  listing: CliListing,
  market: MarketContext,
  ctx: Parameters<CliCommandDef["execute"]>[1],
  ask: HistoryAsk,
  { lookups }: { lookups: boolean },
): Promise<ListingHistory> {
  const { range, window } = ask;
  // YTD reads the year's daily bars and starts at the last one on or before 31 Dec.
  const loadRange: TimeRange = range === "YTD" ? "1Y" : range;
  const venues = lookups ? loadBareVenues(listing, market) : null;
  const { symbol, exchange } = listing.request;
  const context = { cacheMode: ctx.cliOptions.refresh ? "refresh" as const : "default" as const };
  // --interval reads a range as the dates it reaches back over, in the bar size asked: ALL in daily bars is every day kept.
  const read = window ?? (ask.interval ? rangePriceWindow(loadRange) : null);
  const load = () => read ? loadPriceWindowHistory(market.dataProvider, symbol, exchange, read, context, ask.interval ?? undefined)
    : market.dataProvider.getPriceHistoryWithMetadata
      ? market.dataProvider.getPriceHistoryWithMetadata(symbol, exchange, loadRange, context)
      : market.dataProvider.getPriceHistory(symbol, exchange, loadRange, context).then((points): PriceHistoryResult => ({ points, resolution: null }));
  const quoteAnswer = loadListingQuoteAnswer(market.dataProvider, listing);
  // A future's contract terms, asked beside the bars: its prices are in its contract's unit (US cents / bushel), as FUT
  // and G spell it, and a continuous symbol on the most traded month (GC=F) says so, as `quote` does.
  const futures = isFuturesInstrument(symbol, listing.saved?.metadata.assetCategory);
  const futuresTerms = futures ? settleWithin(loadFuturesContractTerms(symbol), HISTORY_PRICE_UNIT_WAIT_MS) : Promise.resolve(null);
  const priceUnit = futures ? futuresTerms.then((terms) => futuresPriceUnit(futuresBoardContract(symbol), terms)) : Promise.resolve(null);
  const futuresBoard = futures ? futuresBoardContract(symbol) : null;
  const quoted = quoteAnswer.then((answer) => answer.quote);
  const withdrawn = lookups && listing.exchange === "HKEX"
    ? quoted.then((quote) => quote ? null : searchRecordedListingEnd(listing, market.dataProvider)) : null;
  // USDJPY=X's bars name Japan's interventions they span.
  const interventionPair = fxInterventionPair(symbol, exchange);
  const interventions = loadInterventionsFor(interventionPair, market);
  const fate = lookups ? listingFateLoader(listing, market, quoted, { successor: true }) : null;
  const request = { command: historyCommand(ask), noun: "history", ...(fate ? { fate } : {}) };
  const [answered, quote] = await Promise.all([
    loadForListing(listing, market, ctx, async () => {
      const result = await load().catch(async (error: unknown): Promise<PriceHistoryResult> => {
        if (await withdrawn && isNoProviderError(error)) return { points: [], resolution: null };
        throw error;
      });
      return result.points.length === 0 && await withdrawn ? { ...result, withdrawn: true } : result;
    }, (loaded) => loaded.points.length === 0 && !("withdrawn" in loaded), request)
      .catch((error) => failHistory(error, listing.key, ctx, window ? undefined : loadRange)),
    quoted,
  ]);
  // A bare symbol several companies list is never served from the one the data service picked, in a range or a window:
  // it asks for an exchange as `quote` does, and in a list that is the symbol's row alone.
  await failUnchosenListing(listing, market, ctx, request, (await quoteAnswer).error);
  const loaded = quote || window ? answered : await stoppedUsListingHistory(listing, market, loadRange, context, answered);
  // With no quote and no bar in over a month, when the listing last traded is said first.
  const lastTraded = quote || window ? null : noQuoteLastTraded(loaded);
  // The size the bars were served in, else the one asked for, never their spacing alone: B95 on SGX trades a few
  // times a month, and its daily bars a week or two apart are still daily (requestedBarSize).
  const asked = ask.interval ?? (window ? priceWindowInterval(window) : RANGE_HISTORY_RESOLUTION[loadRange]);
  const resolution = loaded.resolution ?? (dailyOrLongerBarSize(asked).barSize
    ? requestedBarSize(loaded.points.map((point) => new Date(point.date).getTime()), asked as "1d" | "1wk" | "1mo") : null);
  // While the session trades the day's bar is the quote's, whatever range the history was cut for (withSessionBar).
  // A window that ended before today has no session in progress.
  const barOptions = { now: Date.now(), venue: quote?.listingExchangeName || exchange || undefined, ...dailyOrLongerBarSize(resolution) };
  const points = window && isPastPriceWindow(window)
    ? resolution === "1d" ? reconcileUsDailyClose(loaded.points, quote, barOptions) : loaded.points
    : withSessionBar(loaded.points, quote, barOptions);
  const fromQuote = points !== loaded.points;
  const endedListing = await withdrawn;
  const identity = listingIdentity(listing, quote);
  if (!identity.name && endedListing) identity.name = endedListing.name;
  // Without a quote currency, the listing metadata research reads (as `ticker` does) may still state it.
  const listed = quote?.currency ? quote : await market.dataProvider.getQuoteMetadata?.(symbol, exchange).catch(logFailure("cli.commands-market", "Read quote metadata for history failed", null));
  // With neither, the currency the listing was saved with from search (TMPV on NSE trades in INR) still names the unit.
  const savedCurrency = listing.saved?.metadata.currency?.trim();
  const contractUnit = futures ? await priceUnit : isFuturesInstrument(symbol, listed?.instrumentType ?? quote?.instrumentType)
    ? await settleWithin(loadFuturesPriceUnit(symbol), HISTORY_PRICE_UNIT_WAIT_MS) : null;
  const unit = historyUnit(listing.key, listed?.currency || quote?.currency || !savedCurrency ? listed ?? quote
    : { ...listed ?? quote ?? {}, currency: savedCurrency }, contractUnit);
  const mostTraded = /=F$/i.test(listing.symbol) && (await futuresTerms)?.roll?.mostTraded === true;
  const traded = {
    listing: listing.key, exchange: quote?.listingExchangeName || exchange || undefined, instrumentType: quote?.instrumentType,
  };
  // A coin's volume is traded value in its quote currency: said in every row and on the status line.
  const volume = historyVolume(unit, traded);
  // Spot FX has no exchange to count its trades: a source's 0 is no volume, printed as missing.
  const pair = quote?.instrumentType === "CURRENCY" || isCurrencyPairListing(symbol, exchange);
  // A London line's bars were priced in pence: cleaned there, and printed to the pence decimals `quote` shows.
  const priceDivisor = quotedPriceDivisor(quote);
  // An index's uncounted 0 (^HSI's hourly bars) is blank, as `quote` and HP leave it.
  const instrumentType = quote?.instrumentType ?? listed?.instrumentType;
  const counted = pair ? points.map(({ volume: _volume, ...point }) => point)
    : isIndexLevel(instrumentType) ? points.map(({ volume: barVolume, ...point }) => {
      const reported = indexBarVolume(barVolume, instrumentType);
      return reported == null ? point : { ...point, volume: reported };
    }) : points;
  const barRows = historyRows(counted, resolution, unit.currency, unit.unit, volume, priceDivisor);
  // A monthly bar whose prices contradict each other keeps its close; its open, high and low come from the daily bars.
  const rows = await withMonthlyBarsRebuilt(barRows, market, symbol, exchange, context, priceDivisor,
    quote?.listingExchangeName || exchange || "");
  // Bars stop arriving on the listing's own trading days, not New York's.
  const venue = quote?.listingExchangeName || exchange || undefined;
  const served = range === "YTD" && !window ? rows.slice(Math.max(0, yearToDateStartIndex(rows.map((row) => row.date), rows[0]?.interval, venue))) : rows;
  // October's monthly bar on 16 Oct runs through the 15th: marked partial, and the status line says how far.
  const forming = formingPeriodBar(served, venue);
  // A complete one is dated by the day its last session closed, the day its close is from.
  const closedDay = forming ? null : closedPeriodBarDay(served, venue);
  // A close that falls a fifth or more below the one before can be a business demerged out of the listing (TMPV's
  // commercial vehicles on 2025-10-14): its corporate actions say, and that bar is flagged rather than read as a crash.
  // One read of the listing's corporate actions serves both, asked only for a share or a fund.
  const actions = shareActionsReader(market, listing, instrumentType);
  // NFLX's bars across its 10-for-1 split are in post-split shares, as META's FB-era bars say they were FB's, and the
  // bar it took effect in is flagged. A long list skips the read, as it skips the other lookups.
  const splits = lookups ? await actions.splits() : [];
  const demergers = lookups ? await actions.demergers() : [];
  const bars = forming?.rows ?? served;
  // CTVA's daily bars before 2026-10-01 are adjusted for the VYLR spin-off (6665:1000): said, and its bar flagged.
  const adjusted = bars.some((row) => row.date.length > 10) ? { rows: bars, adjustments: [], traded: [] }
    : withPriceAdjustmentFlags(bars, splits, demergers);
  // A spin-off the bars are adjusted for, or whose closes do not tell, is no fall in them, and no demerger break. One
  // whose bars fell by its factor is its demerger, however small the fall (1101:1000, from 100 to 90.83).
  const explained = new Set(adjusted.adjustments.flatMap(({ adjustment }) => (adjustment.demerger ? [adjustment.demerger.exDate] : [])));
  const demerged = await listingDemergerFlags(adjusted.rows, actions, explained, adjusted.traded);
  const flaggedSplits = withSplitFlags(demerged.rows, splits, demergers);
  const data = flaggedSplits.rows;
  const interval = data[0]?.interval ?? null;
  const basisBreak = priceBasisBreaks(data, splits, { interval, venue, includeUnrecorded: !futures })[0];
  const splitNote = historySplitNote(listing.symbol, flaggedSplits.splits, !basisBreak);
  // Intraday bars print in UTC, as the charts and time and sales label them, not the host zone.
  const intraday = data.some((row) => row.date.length > 10);
  // A bar history: dated by its last bar, stale once bars of its size stop arriving.
  // The day's own bar, while its session trades, is not a close: dated by the quote it was read from.
  const dayToDate = fromQuote && interval === "1d" && data.at(-1)?.partial === true;
  // Signed out or free, the bars of a session in progress run as late as the delayed quote they end on, and say how late.
  const sessionTrading = quote?.marketState === "REGULAR" || quote?.marketState === "PRE" || quote?.marketState === "POST";
  // A coin priced by an exchange's own trade is still a reader without real-time access, whose bars stay held back.
  const barsHeldBack = quote?.dataSource === "delayed" || (quote?.priceVenue != null && intraday && await cloudRealtimeAccess() === false);
  const delayedTail = barsHeldBack && !quote?.delisting && (dayToDate || (intraday && sessionTrading));
  const usIndexCalendar = intraday ? usIndexBarCalendar(quote) : null;
  // The source that served the bars, a broker or another source when Gloom Cloud could not.
  const source = loaded.sourceName ? { source: loaded.sourceName } : {};
  // A coin's volume unit, or what an index's volume counts (a day's total, an intraday count).
  const volumeNote = historyVolumeNote(volume, interval, historyVolumeBasis(data));
  // A window that closed before today is the history asked for: no later bar makes it stale. The line names the days
  // its bars run over, as the heading does (a window from a Saturday starts at Monday's bar).
  const [shownFrom, shownTo] = [data[0]?.date.slice(0, 10), data.at(-1)?.date.slice(0, 10)];
  const shownDays = !window ? "" : shownFrom && shownTo ? shownFrom === shownTo ? shownFrom : `${shownFrom} to ${shownTo}` : priceWindowText(window);
  const freshness = withSavedCopy(window && isPastPriceWindow(window) ? rowsFreshness(data, {
    ...source,
    status: "not-a-feed", basis: `${interval ? BAR_INTERVAL_LABELS[interval] : "price"} bars, ${shownDays}`, observedKey: "date", oldest: null,
    ...(volumeNote ? { note: volumeNote } : {}),
  }) : rowsFreshness(data, {
    ...source,
    // The size the heading names (served, else asked for), not the spacing a thin listing's few trades leave.
    ...barHistoryFreshness(intraday ? null : interval ?? barResolutionFromDates(data.map((row) => row.date))),
    observedKey: "date",
    oldest: null,
    cadenceExchange: venue || identity.exchange,
    // An intraday bar is dated by its open, so the line names its span: `last bar 15:00–16:00 UTC`.
    ...(intraday && interval && interval in CHART_RESOLUTION_STEP_MS ? { barMinutes: CHART_RESOLUTION_STEP_MS[interval] / 60_000 } : {}),
    // An S&P, Dow Jones or Nasdaq index has no session past its venue's close: its bars are that regular session's.
    ...(usIndexCalendar ? { barSession: "regular" as const, barSessionVenue: usIndexCalendar }
      : loaded.extendedHours ? { barSession: "extended" as const } : loaded.session?.kind === "regular" ? { barSession: "regular" as const }
      : isUsEquityExchange(venue || identity.exchange) ? { barSession: "unreported" as const } : {}),
    ...(forming ? { periodToDate: forming.periodToDate } : closedDay ? { asOf: closedDay } : {}),
    ...(dayToDate ? { basis: "daily bars", ...(quote && Number.isFinite(quote.lastUpdated) ? { asOf: new Date(quote.lastUpdated).toISOString() } : {}) } : {}),
    ...(delayedTail ? { status: "delayed" as const, delayMinutes: CLOUD_QUOTE_DELAY_MINUTES } : {}),
    ...(volumeNote || dayToDate ? { note: [volumeNote, dayToDate ? `the newest bar is ${DAY_SO_FAR_TEXT}` : null].filter(Boolean).join("; ") } : {}),
  // The rows are drawn from the bars served, which say whether they are the saved copy.
  }), loaded);
  const gaps = historyGapNote(data, traded);
  const coverage = window ? historyCoverageNotice(loaded.coverageStart, Date.parse(`${window.from}T00:00:00Z`), loaded.coverageNote)
    : range === "YTD" ? null : historyCoverageWarning(range, loaded);
  // A window before the listing's bars begin says where they do.
  const firstDay = data.length === 0 && window ? await historyFirstBarDay(market.dataProvider, symbol, exchange, context) : null;
  // One decimal count for the table and its notes; an HKEX line's half cents keep their third decimal, as its quote does.
  const decimals = historyPriceDecimals(data, listing.saved?.metadata.assetCategory, priceDivisor, quoteFormatOptions(quote).listingTickTable);
  const notes = [
    ...lastTraded ? [`${noQuoteLastTradeNote(listing.symbol, lastTraded)}.`] : [],
    // A window the source has no bar in (a typo, a weekend, a listing that had not started) is said, not an empty table alone.
    ...endedListing ? [`${listing.key}: ${endedListing.notice}.${data.length === 0 ? " No stored bars for the requested period." : ""}`] : [],
    ...data.length === 0 && !endedListing ? [emptyHistoryNote(listing.key, ask, firstDay)] : [],
    // A read of the oldest dates failed: the bars stop short of the window, and say where.
    ...loaded.truncatedBefore ? [`Bars before ${loaded.truncatedBefore} could not be read; the history shown starts there. Try again for the rest.`] : [],
    // FB's bars are the fund listed there now; META's from 2021 are from when it was FB.
    ...fate ? listingFateNotes(await fate(), { served: data.length > 0, firstDate: data[0]?.date }) : [],
    ...lookups ? await listingChoiceNotes(listing, market, quote, venues) : [],
    // MOVE's bars are Corvex's, GOLD's Gold.com's: the index or future the code is typed for is named, as `quote` names it.
    ...ownedCodeNotes(listing, quote, "history"),
    // ALL says where the source's bars start (BTC-USD's in 2014-09), unless the coverage line does.
    ...window ? [...windowHistoryNotes(window, data), coverage ?? []]
      : range === "YTD" ? ytdHistoryNotes(data) : [...historyNotes(range, interval, data[0]?.date, Date.now(), coverage != null), coverage ?? []],
    // The status line says how far a bar still forming runs; the note is for the bars it does not name.
    gaps ?? [], historyJumpNote(data) ?? [], historyRescaleNote(data) ?? [], historyFlagNote(data, { dailyRebuild: interval === "1mo" }) ?? [], historyOpenNote(data) ?? [], historyWickNote(data) ?? [],
    historyCopiedCloseNote(data) ?? [],
    historyMissingVolumeNote(data) ?? [],
    historyVenueVolumeNote(data) ?? [],
    // NG=F's rows are November's to the 23rd and December's from the 26th: each roll named, and thin bars said.
    historyRollNote(listing.symbol, data, { mostTraded, interval, continuous: isContinuousFuture(listing.symbol) }) ?? [], historyThinNote(data) ?? [],
    historyDemergerNote(data, demerged.breaks, historyPrice(decimals)) ?? [],
    splitNote ?? [],
    ...basisBreak ? [priceBasisDrawdownNotice(listing.symbol, basisBreak)] : [],
    historyAdjustmentNote(listing.symbol, adjusted.adjustments) ?? [],
    historyBarStatusNote(forming ? served : data, { tradingDay: venueTradingDay(venue, Date.now()) }) ?? [],
    await interventionWindowNote(interventions, interventionPair, data) ?? [],
  ].flat();
  return {
    listing, identity, unit, data, resolution, interval, intraday, volume, freshness, notes, mostTraded,
    futuresTick: (await futuresTerms)?.spec?.tick ?? futuresBoard?.tick ?? (futuresBoard ? treasuryFuturesTick(futuresBoard.code) : undefined),
    decimals,
    ...demerged.breaks.length > 0 ? { demergers: demerged.breaks } : {},
    ...basisBreak ? { unverifiedPriceBasis: true } : {},
  };
}

/** How long a history waits for the corporate actions it reads beside a price break; the bars are served without them after. */
const DEMERGER_READ_WAIT_MS = 3_000;

/**
 * A listing's corporate actions, read at most once and only for a share or a fund: a future, a pair or an index has
 * no business to split or demerge. `splits` reads them for the bars' splits; `demergers` only once a close has fallen
 * a fifth or more (hasPriceBreak). Fails soft, and waits no longer than DEMERGER_READ_WAIT_MS.
 */
function shareActionsReader(market: MarketContext, listing: CliListing, instrumentType: string | undefined) {
  const kind = classifyInstrumentType(instrumentType ?? "");
  const share = (kind === "equity" || kind === "fund" || !instrumentType)
    && !isFuturesInstrument(listing.symbol, instrumentType ?? null) && !isCurrencyPairListing(listing.symbol, listing.request.exchange)
    && typeof market.dataProvider.getCorporateActions === "function";
  let read: Promise<CorporateActionsData | null> | null = null;
  const actions = () => read ??= settleWithin(Promise.resolve().then(() => market.dataProvider.getCorporateActions!(listing.request.symbol, listing.request.exchange))
    .catch(logFailure("cli.commands-market", "Read corporate actions for a history failed", null)), DEMERGER_READ_WAIT_MS)
    .then((value) => value ?? null);
  return {
    share,
    splits: async (): Promise<SplitAction[]> => share ? (await actions())?.splits ?? [] : [],
    demergers: async (): Promise<DemergerAction[]> => share ? (await actions())?.demergers ?? [] : [],
  };
}

/**
 * A share's bars with the bar each demerger falls in flagged (withDemergerFlags): one whose bars fell by its own
 * price-adjustment factor (`traded`), and any other read only when a close falls a fifth or more below the one before.
 */
async function listingDemergerFlags(
  rows: HistoryRow[],
  actions: ReturnType<typeof shareActionsReader>,
  explained: ReadonlySet<string> = new Set(),
  traded: readonly DemergerAction[] = [],
): Promise<{ rows: HistoryRow[]; breaks: Array<{ date: string; action: DemergerAction }> }> {
  if (!actions.share) return { rows, breaks: [] };
  const witnessed = new Set(traded.map((action) => action.exDate));
  const broken = hasPriceBreak(rows)
    ? (await actions.demergers()).filter((action) => !explained.has(action.exDate) && !witnessed.has(action.exDate)) : [];
  if (traded.length === 0 && broken.length === 0) return { rows, breaks: [] };
  return withDemergerFlags(rows, [...traded, ...broken]);
}

/**
 * "Splits in range: NFLX 10-for-1 on 2025-11-17 (flag split); bars before it are split-adjusted.": the splits a bar is
 * flagged for (withSplitFlags), which the bars run across in post-split shares, whatever bar size holds them. Null
 * with none.
 */
function historySplitNote(symbol: string, flagged: ReadonlyArray<{ split: SplitAction; barBefore: boolean }>, clearBasis: boolean): string | null {
  if (flagged.length === 0) return null;
  const named = flagged.map(({ split }) => `${splitShareTerms(split)!.split(",")[0]} on ${split.date.slice(0, 10)}`);
  // A window that opens on the split's bar has no bar before it to adjust.
  const adjusted = clearBasis && flagged.some(({ barBefore }) => barBefore) ? `; bars before ${named.length === 1 ? "it" : "each"} are split-adjusted` : "";
  return `Splits in range: ${symbol} ${named.join(" and ")} (flag ${SPLIT_FLAG})${adjusted}.`;
}

/**
 * A bare symbol with no quote whose US listing stopped trading is that
 * listing's history: a source can answer the bare symbol with a listing
 * abroad that took it (STPP's bars from 2026 are a UCITS fund's, the iPath
 * steepener's ended in 2020). The bars as answered otherwise.
 */
async function stoppedUsListingHistory(
  listing: CliListing,
  market: MarketContext,
  range: TimeRange,
  context: { cacheMode: "refresh" | "default" },
  answered: PriceHistoryResult,
): Promise<PriceHistoryResult> {
  if (listing.request.exchange || answered.delisting || !market.dataProvider.getPriceHistoryWithMetadata) return answered;
  const venue = await usVenueOf(listing.request.symbol, market.dataProvider);
  // Asked afresh: a copy saved for the bare symbol (the listing abroad's bars) can otherwise answer for the venue.
  const own = await market.dataProvider.getPriceHistoryWithMetadata(listing.request.symbol, venue, range, { ...context, cacheMode: "refresh" })
    .catch(logFailure("cli.commands-market", "Read a stopped US listing's history failed", null));
  const ended = own ? noQuoteLastTraded(own) : null;
  const newest = answered.points.at(-1)?.date;
  return own && ended && own.points.length > 0 && (!newest || new Date(newest).toISOString().slice(0, 10) > ended.date) ? own : answered;
}

/**
 * A continuous future's history is the front month's, not the contract its
 * quote names now: NG=F's rows from before the roll are November's under a
 * quote of "Natural Gas Dec 2026". The heading says "Natural Gas front month"
 * once the bars name their contracts, and "Gold most traded month" for a
 * symbol that follows the most traded month (GC=F).
 */
function frontMonthIdentity(identity: ListingIdentity, symbol: string, rows: readonly HistoryRow[], mostTraded: boolean): ListingIdentity {
  if (!/=F$/i.test(symbol) || !rows.some((row) => row.contract)) return identity;
  const board = futuresBoardContract(symbol);
  const name = board?.name ?? identity.name?.replace(/\s+[A-Z][a-z]{2}\s+\d{4}$/, "");
  return name ? { ...identity, name: `${name} ${mostTraded ? "most traded month" : "front month"}` } : identity;
}

/**
 * What a listing with no bar for what was asked says, in a warning and in a
 * list's status column; a window before its first bar (`firstDay`) says
 * where its bars start: "No bars for KO from 1950 to 1951; KO's daily bars
 * start 1962-01-02."
 */
function emptyHistoryNote(symbol: string, { range, window }: HistoryAsk, firstDay: string | null = null): string {
  if (!window) return `No bars for ${symbol} in ${range}.`;
  const starts = firstDay && firstDay > window.to ? `; ${symbol}'s daily bars start ${firstDay}` : "";
  return `No bars for ${symbol} from ${priceWindowText(window)}${starts}.`;
}

/** A bar's prices to the decimals its history prints them to. */
function historyPrice(decimals: number) {
  return (value: unknown) => typeof value === "number" ? value.toFixed(decimals) : "";
}

/** The columns a history table prints: Time in UTC for intraday bars, prices to `price`'s decimals. */
function historyTextColumns(intraday: boolean, price: (value: unknown, row: Record<string, unknown>) => string): CliResultColumn[] {
  return [
    intraday
      ? { key: "date", header: "Time", format: (value) => typeof value === "string" ? formatUtcTime(value) : "" }
      : { key: "date", header: "Date" },
    { key: "open", header: "Open", align: "right", format: price },
    { key: "high", header: "High", align: "right", format: price },
    { key: "low", header: "Low", align: "right", format: price },
    { key: "close", header: "Close", align: "right", format: price },
    { key: "volume", header: "Volume", align: "right", format: formatCountCell },
  ];
}

/**
 * The volume a table prints: a bar with one venue's count in place of the
 * market's shows it beside the venue, never as its volume, and a bar without
 * volume in a history that reports it prints as missing, never as 0 or blank.
 */
function historyVolumeCell(missingVolume: (row: Record<string, unknown>) => string, shown?: (row: Record<string, unknown>) => number | undefined) {
  // The newest bars' exact counts print at the step of the rest of the column (historyTextVolumes).
  return (value: unknown, row: Record<string, unknown>) => formatCountCell(shown?.(row) ?? value)
    || (typeof row.venueVolume === "number"
      ? cliStyles.muted(`${formatCountCell(row.venueVolume)} ${typeof row.volumeVenue === "string" ? row.volumeVenue : ""}`.trim())
      : missingVolume(row));
}

/** Text marks a bar still forming, rebuilt from hourly bars or closing before its settlement beside its flag; exports keep them as columns. */
const HISTORY_FLAG_TEXT_COLUMN: CliResultColumn = {
  key: "flag",
  header: "Flag",
  format: (value, row) => [
    typeof value === "string" ? cliStyles.warning(value) : "",
    row.partial ? cliStyles.muted("partial") : "",
    row.filled ? cliStyles.muted("filled") : "",
    row.unsettled ? cliStyles.muted("unsettled") : "",
    row.sessionClose ? cliStyles.muted("close") : "",
    row.beforeClose ? cliStyles.muted("before close") : "",
    row.roll && typeof row.contract === "string" ? cliStyles.muted(`roll to ${row.contract}`) : "",
    row.thin ? cliStyles.muted("thin") : "",
    row.settleOnly ? cliStyles.muted("settle only") : "",
    typeof row.status === "string" ? cliStyles.warning(row.status) : "",
  ].filter(Boolean).join(" "),
};

/**
 * The dates `--from` and `--to` (or `--start` and `--end`) name, each given
 * once, with the start's option as typed; `usage` is the command's, for the
 * messages.
 */
function dateWindowOption(args: string[], usage: string, ctx: Parameters<CliCommandDef["execute"]>[1]): { window: PriceWindow; fromFlag: string } | null {
  const bound = (flag: string, alias: string) => {
    const value = takeOption(args, flag);
    const aliased = takeOption(args, alias);
    if (value != null && aliased != null) ctx.fail(`${alias} is ${flag}; give one of them.`, `Usage: gloom ${usage}`);
    return { value: value ?? aliased, flag: aliased != null ? alias : flag };
  };
  const typedFrom = bound("--from", "--start");
  const typedTo = bound("--to", "--end");
  // Every message names the options as typed: an --end alone asks for a --start, not a --from.
  const from = { ...typedFrom, flag: typedFrom.value == null && typedTo.flag === "--end" ? "--start" : typedFrom.flag };
  const to = { ...typedTo, flag: typedTo.value == null && from.flag === "--start" ? "--end" : typedTo.flag };
  let window: PriceWindow | null;
  try {
    window = readPriceWindow(from.value, to.value, new Date(), undefined, { from: from.flag, to: to.flag });
  } catch (error) {
    return ctx.fail(errorMessage(error) ?? `Invalid ${from.flag} or ${to.flag}.`, `Usage: gloom ${usage}`);
  }
  return window ? { window, fromFlag: from.flag } : null;
}

/** The dates `--from` and `--to` (or `--start` and `--end`) name, each given once. */
function historyWindowOption(args: string[], rangeOption: string | undefined, ctx: Parameters<CliCommandDef["execute"]>[1]): PriceWindow | null {
  const typed = dateWindowOption(args, HISTORY_USAGE, ctx);
  if (typed && rangeOption != null) ctx.fail(`${typed.fromFlag} replaces --range; give one of them.`, `Usage: gloom ${HISTORY_USAGE}`);
  return typed?.window ?? null;
}

/** How many symbols of a list load at once: enough that a few hundred take a minute or two, not one call after another. */
const HISTORY_LIST_CONCURRENCY = 8;

async function runHistory(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const rangeOption = takeOption(args, "--range");
  // --from 2007 --to 2009: those years' bars, daily up to five years, in place of a range ending now.
  const window = historyWindowOption(args, rangeOption, ctx);
  const range = parseRange(rangeOption, ctx);
  // --interval daily: the bar size every range and window is read in, ALL in daily bars included.
  const interval = takeHistoryInterval(args, ctx);
  const requestedExchange = takeOption(args, "--exchange");
  // `--currency USD`: every bar's prices at its date's daily FX close.
  const currencyAsked = takeHistoryCurrency(args, ctx);
  // One row a date and a close column a symbol, as a spreadsheet lays several series side by side.
  const wide = takeFlag(args, "--wide");
  // A continuous future stitched across its rolls, by difference unless `ratio` follows.
  const backAdjust = takeBackAdjust(args, ctx);
  // Stitching reads daily bars: five years, which come weekly as a range, are read as the window from five years back, which comes daily.
  const ask: HistoryAsk = { range, window: window ?? (backAdjust && range === "5Y" && !interval ? yearsBackWindow(5) : null), interval };
  // A list from a file or standard input (`-`), or several symbols typed (AAPL MSFT, AAPL,MSFT), is one long table.
  // One argument with spaces stays one, as before: it may be a company's name.
  const fileOpt = takeFlagOption(args, "--file");
  const file = fileOpt.given ? fileOpt.value ?? "" : undefined;
  // `history swiss franc` is the franc's pair, not SWISS (a Copenhagen listing) and FRANC.
  const currency = file != null || requestedExchange ? null : currencyNameStop(args, "history");
  if (currency) ctx.fail(currency.message, currency.details);
  // `history GC=F 1s` asks for bars of a second, which no listing named 1S has: it says where the finest bars are.
  // Whole arguments only: a quoted name ("3M Company") is one argument, and a name, never a bar size.
  const words = args.filter((arg, index) => !arg.startsWith("-") && !(index > 0 && args[index - 1]!.startsWith("--") && !args[index - 1]!.includes("=")));
  const barSize = file == null ? words.find((arg) => !/\s/.test(arg.trim()) && barSizeTypedAsSymbol(arg)) : undefined;
  if (barSize) failHistoryBarSize(barSize, words, ctx);
  // A catalog series (CAP:bond-yield:jp-10y) is read as a list's is, alone too.
  if (wide || file != null || args.includes("-") || uniqueEntries(args).length > 1 || args.some((arg) => /[,;]/.test(arg))
    || args.some((arg) => catalogSeriesId(arg) != null)) {
    // `history CC=F 1mo` asks for a month of cocoa, not for cocoa and 1MO: it says which option reads it.
    const typedRange = rangeOption == null && !window ? args.find((arg) => rangeTypedAsSymbol(arg)) : undefined;
    if (typedRange) {
      // The command as typed with the range moved to --range: its other options (--wide, --exchange) and the output
      // flags read before the command (--csv, --limit) stay.
      const range = rangeTypedAsSymbol(typedRange)!;
      const at = rawArgs.indexOf(typedRange);
      const { format, limit, tail } = ctx.cliOptions;
      const words = [...rawArgs.filter((_arg, index) => index !== at), "--range", range,
        ...format === "text" ? [] : [`--${format}`], ...limit == null ? [] : ["--limit", String(limit)], ...tail == null ? [] : ["--tail", String(tail)]];
      const shell = (arg: string) => /[\s"'$`\\!&|;<>()*?#~]/.test(arg) ? `"${arg.replace(/(["\\$`])/g, "\\$1")}"` : arg;
      ctx.fail(`"${typedRange}" reads as a range, not a symbol: give it as --range ${range}.`, `gloom history ${words.map(shell).join(" ")}`);
    }
    if (backAdjust) ctx.fail("--back-adjust stitches one continuous future, such as ES=F.", `Usage: gloom ${HISTORY_USAGE}`);
    return runHistoryList(args, file, requestedExchange, ask, ctx, { wide, currency: currencyAsked });
  }
  if (backAdjust && currencyAsked) ctx.fail("--back-adjust stitches a future's prices in its contract's unit; --currency converts a listing's.");
  const raw = requireOneArg(args, HISTORY_USAGE, "symbol", ctx);
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, requestedExchange, market, ctx, { command: "history" });
    const loaded = await loadListingHistory(listing, market, ctx, ask, { lookups: true }).catch((error: unknown) => {
      // A word no source serves that names a currency (`history yen`) says which pair to ask for.
      const currency = !requestedExchange && isNoProviderError(error) ? currencyNameMiss(raw, "history") : null;
      if (currency) ctx.fail(currency.message, currency.details);
      throw error;
    });
    const history = currencyAsked ? await convertListingHistory(loaded, currencyAsked, market, ctx) : loaded;
    const { identity, unit, interval, intraday, volume, freshness } = history;
    // Raw stays the default; --back-adjust stitches the contracts at the rolls the warning names, and lists them.
    const stitched = backAdjust ? await backAdjustListingHistory(history, backAdjust, market, ctx) : null;
    const data = stitched?.rows ?? history.data;
    const notes = stitched ? [stitched.note, ...history.notes] : history.notes;
    const price = historyPrice(stitched && history.futuresTick ? Math.max(history.decimals, tickDecimals(history.futuresTick)) : history.decimals);
    // A bar without volume in a history that reports it prints as missing.
    const missingVolume = historyReportsVolume(data) ? MISSING_VOLUME_TEXT : "";
    const textVolumes = historyTextVolumes(data, intraday);
    const textColumns = historyTextColumns(intraday, price).map((column) => column.key !== "volume" ? column
      : { ...column, format: historyVolumeCell(() => missingVolume, (row) => textVolumes.get(String(row.date))) });
    // The largest fall from a close to a later one in the bars shown, said under the heading: within one contract
    // of a continuous future, never from one month's close to another's across a roll.
    // A yield (^TNX) falls and rises by its level, in bp, and its largest rise is said too.
    const yieldUnits = isYieldIndexSymbol(history.listing.symbol);
    // A week's or month's close is dated by its last session (March 2026 is Tue 31 Mar), not the 1st its bar is dated by.
    // A pair's close its source copied from the open, with nothing to rebuild it from, is no day's close (flag close copied).
    const closes = (interval === "1wk" || interval === "1mo"
      ? data.map((row) => ({ ...row, date: barCloseSession(interval, row.date, identity.exchange || undefined, Date.now()) }))
      : data).filter((row) => !row.flag?.split(",").includes(CLOSE_COPIED_FLAG));
    // Nor from a close that held a business the listing demerged to one that did not (TMPV before 2025-10-14): split
    // before each bar flagged `demerger`, whatever date its close is given, and named by the demerger's own day.
    const demergedOn = history.demergers?.map((entry) => entry.action.exDate) ?? [];
    const contractDrawdown = stitched || history.unverifiedPriceBasis ? null : demergedOn.length > 0
      ? deepestRunDrawdown(demergerRuns(closes).map((run) => historyContractDrawdown(run, yieldUnits ? "yield" : "return")))
      : historyContractDrawdown(closes, yieldUnits ? "yield" : "return");
    // A window's last week can close after the dates asked for (--to 2003, a week ending Fri 2 Jan 2004): measured to its end.
    const until = ask.window?.to;
    const down = stitched ? backAdjustedDrawdown(closes, stitched.from) : contractDrawdown?.drawdown;
    const drawdown = down ? measuredUntil(down, until) : null;
    const rose = yieldUnits ? maxRunUp(closes) : null;
    const runUp = rose && measuredUntil(rose, until);
    const across = demergedOn.length > 0 ? `, not across the ${demergedOn.join(" and ")} ${demergedOn.length === 1 ? "demerger" : "demergers"}` : "";
    const continuousBasis = contractDrawdown && !contractDrawdown.contract && isContinuousFuture(history.listing.symbol) && data.some((row) => !row.contract)
      ? ", continuous, rolls not marked" : "";
    const moveText = interval ? { basis: `${BAR_INTERVAL_LABELS[interval]} closes${stitched ? `, back-adjust window from ${stitched.from}` : contractDrawdown?.contract ? `, ${contractDrawdown.contract}` : continuousBasis}${across}`, price,
      date: (text: string) => intraday ? formatUtcTime(text) : text.slice(0, 10) } : null;
    ctx.printResult({
      data,
      metadata: {
        ...listingMetadata(identity),
        range: window ? null : ask.range,
        resolution: history.resolution,
        requestedRange: window ? null : ask.range,
        ...(window ? { requestedWindow: window } : {}),
        currency: unit.currency,
        unit: unit.unit,
        interval,
        firstDate: data[0]?.date ?? null,
        lastDate: data.at(-1)?.date ?? null,
        // The first bar after the last gap or jump; the first bar when there is none.
        unbrokenFrom: historyUnbrokenFrom(data) ?? data[0]?.date ?? null,
        bars: data.length,
        maxDrawdown: drawdown && contractDrawdown?.contract ? { ...drawdown, contract: contractDrawdown.contract }
          : drawdown && continuousBasis ? { ...drawdown, basis: "continuous-unattributed" } : drawdown,
        ...(history.demergers ? { demergers: history.demergers.map(({ date, action }) => ({ bar: date, ...action })) } : {}),
        ...(runUp ? { maxRunUp: runUp } : {}),
        asOf: freshness?.asOf ?? null,
        ...(history.fx ? { converted: history.fx } : {}),
        ...(volume ? { volumeUnit: volume.unit, volumePeriod: interval === "1d" ? "UTC day" : interval } : {}),
        ...(stitched ? { backAdjust: { method: backAdjust, from: stitched.from, rolls: stitched.rolls,
          ...(stitched.unstitched.length > 0 ? { unstitched: stitched.unstitched } : {}) } } : {}),
      },
      ...(notes.length > 0 ? { warnings: notes } : {}),
      freshness,
    }, {
      heading: [listingHeading(frontMonthIdentity(identity, history.listing.symbol, data, history.mostTraded)), cliStyles.muted(historyFacts(unit, data).join("  ·  ")),
        ...drawdown && moveText ? [cliStyles.muted(maxDrawdownText(drawdown, moveText))] : [],
        ...runUp && moveText ? [cliStyles.muted(maxRunUpText(runUp, moveText))] : []].join("\n"),
      dateKey: "date",
      textColumns: [...textColumns, HISTORY_FLAG_TEXT_COLUMN],
      // One header whatever the market is doing, for one symbol as for a list (historyExportColumns).
      columns: historyExportColumns(data),
      exportStatus: historyExportStatus,
      // Every exported row says what it is a bar of, the currency a price is in and its bar size, so it survives head and concatenation.
      // A pair's rate is in its quote currency per base: JPY per USD, as the JSON's unit and every other export say.
      exportIdentity: { symbolOrSeries: history.listing.key, currencyOrUnit: historyExportUnit(unit), interval },
    });
  });
}

/**
 * The calendar whose session an S&P, Dow Jones or Nasdaq index's bars keep
 * (SNP and DJI follow NYSE, Nasdaq's index feed Nasdaq), each day ending at
 * that venue's close. Null for anything else, Cboe's indices included, whose
 * hours run past the bell (^VIX closes 15 minutes after it).
 */
function usIndexBarCalendar(quote: Quote | null | undefined): string | null {
  if (!quote || !isIndexLevel(quote.instrumentType)) return null;
  const venue = calendarVenue(quote);
  return venue === "NYSE" || venue === "NASDAQ" ? venue : null;
}

/** The deepest of the drawdowns measured within each run between demergers. */
function deepestRunDrawdown(runs: ReadonlyArray<ReturnType<typeof historyContractDrawdown>>): ReturnType<typeof historyContractDrawdown> {
  const depth = (entry: NonNullable<ReturnType<typeof historyContractDrawdown>>) => entry.drawdown.bp ?? entry.drawdown.drawdown;
  return runs.reduce<ReturnType<typeof historyContractDrawdown>>((deepest, run) => run && (!deepest || depth(run) < depth(deepest)) ? run : deepest, null);
}

/** The window from `years` back to today. */
function yearsBackWindow(years: number): PriceWindow | null {
  const from = new Date();
  from.setUTCFullYear(from.getUTCFullYear() - years);
  return readPriceWindow(from.toISOString().slice(0, 10), undefined);
}

/** `--back-adjust` and the method after it (`ratio` or `difference`, the default); null without it. */
function takeBackAdjust(args: string[], ctx: Parameters<CliCommandDef["execute"]>[1]): BackAdjustMethod | null {
  const methods = new Set(["difference", "ratio"]);
  const equals = args.findIndex((arg) => arg.startsWith("--back-adjust="));
  if (equals >= 0) {
    const value = args.splice(equals, 1)[0]!.slice("--back-adjust=".length).toLowerCase();
    if (!methods.has(value)) ctx.fail(`--back-adjust is by difference or ratio, not "${value}".`, `Usage: gloom ${HISTORY_USAGE}`);
    return value as BackAdjustMethod;
  }
  const index = args.indexOf("--back-adjust");
  if (index < 0) return null;
  const next = args[index + 1]?.toLowerCase();
  const method = next && methods.has(next) ? next as BackAdjustMethod : "difference";
  args.splice(index, next && methods.has(next) ? 2 : 1);
  return method;
}

/** Contract reads a back-adjusted history makes at once. */
const BACK_ADJUST_READ_LIMIT = 4;
/** How far before a roll a contract's bars must reach for its close: past a long holiday weekend. */
const ROLL_READ_DAYS = 10;
/** The ranges a contract's bars are read over, each with the days it spans at least. */
const BACK_ADJUST_READ_RANGES: ReadonlyArray<readonly [TimeRange, number]> = [["1M", 28], ["3M", 89], ["6M", 181], ["1Y", 365], ["5Y", 1826]];

/**
 * A continuous future's daily bars back-adjusted at its rolls
 * (backAdjustHistory): each outgoing and incoming contract's bars read
 * around its roll, the stitched rolls and the warning that lists them. Fails
 * for a symbol that is not a continuous future whose bars name their
 * contracts, for bars coarser than daily, and when a roll cannot be priced.
 */
async function backAdjustListingHistory(
  history: ListingHistory,
  method: BackAdjustMethod,
  market: MarketContext,
  ctx: Parameters<CliCommandDef["execute"]>[1],
) {
  const symbol = history.listing.symbol;
  const board = futuresBoardContract(symbol);
  if (!/=F$/i.test(symbol) || !board || !history.data.some((row) => row.contract)) {
    ctx.fail(`--back-adjust stitches a continuous future's contracts, such as ES=F; ${history.listing.key} is not one whose bars name them.`);
  }
  if (history.interval !== "1d") {
    ctx.fail("--back-adjust stitches daily bars: ask for --range 5Y or less, or a --from window of up to five years.", `Usage: gloom ${HISTORY_USAGE}`);
  }
  const rolls = historyRolls(history.data);
  // Each contract's daily bars over the shortest range that reaches back past its earliest roll.
  const oldest = new Map<string, number>();
  for (const roll of rolls) {
    for (const contract of [roll.from, roll.to]) {
      const at = Date.parse(`${roll.date.slice(0, 10)}T00:00:00Z`) - ROLL_READ_DAYS * 86_400_000;
      oldest.set(contract, Math.min(oldest.get(contract) ?? at, at));
    }
  }
  const context = { cacheMode: ctx.cliOptions.refresh ? "refresh" as const : "default" as const };
  // A few contracts at a time: five years of rolls is forty-odd contracts.
  const read = createConcurrencyLimiter(BACK_ADJUST_READ_LIMIT);
  const loaded = await Promise.all([...oldest].map(([contract, from]) => read(() => {
    const range = BACK_ADJUST_READ_RANGES.find(([, days]) => Date.now() - days * 86_400_000 <= from)?.[0] ?? "5Y";
    return market.dataProvider.getPriceHistory(`${contract}.${board!.venue}`, "", range, context)
      .then((points) => ({ contract, closes: contractCloses(points) }))
      .catch(logFailure("cli.commands-market", "Read a futures contract's bars to back-adjust failed", { contract, closes: new Map<string, number>() }));
  })));
  const closes = new Map(loaded.map(({ contract, closes: read }) => [contract, read]));
  // A contract the source has no bars of leaves its rolls as traded, named in the warning, and the rest are stitched.
  const unserved = new Set(loaded.flatMap(({ contract, closes: read }) => read.size === 0 ? [contract] : []));
  const stitched = backAdjustHistory(history.data, method, (contract) => closes.get(contract), history.futuresTick);
  return { ...stitched, note: stitchedRollsNote(symbol, method, stitched.rolls, stitched.from, stitched.unstitched, unserved) };
}

/** A symbol of a list: its bars, or why it has none. */
type ListedHistory = { symbol: string; history: ListingHistory } | { symbol: string; error: string };

/** Minutes in an intraday bar size; null for daily and longer bars. */
const INTRADAY_BAR_MINUTES: Partial<Record<NonNullable<HistoryRow["interval"]>, number>> = {
  "1m": 1, "5m": 5, "15m": 15, "30m": 30, "45m": 45, "1h": 60,
};

/** The index of the latest of ascending `times` at or before `time`, or -1. */
function latestAtOrBefore(times: readonly number[], time: number): number {
  let low = 0;
  let high = times.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (times[middle]! <= time) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
}

/**
 * Where each symbol's intraday bars go in `--wide`. Bars are listed as they
 * come unless one symbol's bar starts inside another's (an hour stamped on
 * the half hour beside one stamped on the hour, 30m bars beside 1h ones):
 * then every bar is set under the bar it starts in of the coarsest symbol,
 * the one with most bars where several share that size, which keeps its own
 * stamps. A bar no such bar covers keeps its own. Null when nothing moves:
 * daily bars, and intraday ones stamped alike, as US stocks' hours all start
 * at :30.
 */
function wideBarSlots(histories: readonly ListingHistory[]): {
  anchor: number;
  slot: (series: number, row: number) => string;
} | null {
  const minutes = histories.map((history) => history.interval ? INTRADAY_BAR_MINUTES[history.interval] : undefined);
  if (histories.length < 2 || minutes.some((value) => value == null)) return null;
  const times = histories.map((history) => history.data.map((row) => Date.parse(row.date)));
  if (times.some((series) => series.some((time) => !Number.isFinite(time)))) return null;
  const inside = (series: number, time: number) => {
    const at = latestAtOrBefore(times[series]!, time);
    return at >= 0 && times[series]![at]! < time && time < times[series]![at]! + minutes[series]! * 60_000;
  };
  // A live last bar can be stamped at the latest trade inside its slot, so only the others say where a symbol's bars start.
  const crossed = times.some((series, index) => series.slice(0, -1).some((time) =>
    times.some((_, other) => other !== index && inside(other, time))));
  if (!crossed) return null;
  const coarsest = Math.max(...minutes as number[]);
  const anchor = histories.reduce((best, history, index) => minutes[index] === coarsest
    && (best < 0 || history.data.length > histories[best]!.data.length) ? index : best, -1);
  const size = coarsest * 60_000;
  return {
    anchor,
    slot: (series, row) => {
      const own = histories[series]!.data[row]!.date;
      if (series === anchor) return own;
      const time = times[series]![row]!;
      const at = latestAtOrBefore(times[anchor]!, time);
      return at >= 0 && time < times[anchor]![at]! + size ? histories[anchor]!.data[at]!.date : own;
    },
  };
}

/** The symbols as a list: `A`, `A and B`, `A, B and C`. */
function listedKeys(keys: readonly string[]): string {
  return keys.length < 2 ? keys.join("") : `${keys.slice(0, -1).join(", ")} and ${keys.at(-1)}`;
}

/**
 * `history USDJPY=X USDCHF=X EURCHF=X --wide`: one row a date and one close
 * column a symbol, its unit in the header (`USDJPY=X close (JPY per USD)`),
 * as a spreadsheet sets several series side by side. A symbol with no bar on
 * a date (another market's holiday) leaves its cell blank. Intraday bars
 * that do not line up are set under the bar they start in (`wideBarSlots`):
 * where a symbol has several in one row, the row's close is the last one's,
 * the slot's close. `notes` names the symbols whose bars moved and those
 * whose bars were merged. `interval` is the bars' size when every symbol came
 * in one, else null. Columns go in `order`, the keys as the list asked for
 * them, a column that served nothing (`failed`) in its place, empty.
 */
function wideHistoryTable(served: readonly ListingHistory[], failed: readonly string[] = [], order: readonly string[] = []): {
  rows: Array<Record<string, string | number | null>>;
  columns: CliResultColumn[];
  interval: string | null;
  notes: string[];
} {
  const histories = served.filter((history, index) => served.findIndex((other) => other.listing.key === history.listing.key) === index);
  const key = (history: ListingHistory) => `close:${history.listing.key}`;
  const slots = wideBarSlots(histories);
  const slotOf = histories.map((history, series) => history.data.map((row, index) => slots?.slot(series, index) ?? row.date));
  const closes = histories.map((history, series) => new Map(history.data.map((row, index) => [slotOf[series]![index]!, row.close] as const)));
  const dates = [...new Set(closes.flatMap((bySlot) => [...bySlot.keys()]))].sort();
  const rows = dates.map((date) => Object.fromEntries([
    ["date", date],
    ...histories.map((history, index) => [key(history), closes[index]!.get(date) ?? null] as const),
  ]));
  const intervals = new Set(histories.map((history) => history.interval));
  const notes: string[] = [];
  if (slots) {
    const anchor = histories[slots.anchor]!;
    const under = `under the ${anchor.listing.key} ${anchor.interval} bar they start in`;
    const moved: string[] = [];
    histories.forEach((history, series) => {
      const rowsOf = new Set(slotOf[series]);
      if (rowsOf.size < history.data.length) {
        notes.push(`${history.listing.key}'s ${history.interval} bars are merged ${under}, ${history.data.length} bars into ${rowsOf.size} rows: a row's close is its last bar's.`);
      // The last bar can be stamped at the latest trade inside its slot; the others say where a symbol's bars start.
      } else if (history.data.slice(0, -1).some((row, index) => slotOf[series]![index] !== row.date)) moved.push(history.listing.key);
    });
    if (moved.length) notes.unshift(`${listedKeys(moved)} bars are listed ${under}.`);
  }
  const columns = new Map<string, CliResultColumn>(histories.map((history) => {
    const unit = historyExportUnit(history.unit);
    const price = historyPrice(history.decimals);
    // A catalog series' value is no close: its column is the series, in its unit.
    return [history.listing.key, {
      key: key(history), header: `${history.listing.key}${history.catalogSeries ? "" : " close"}${unit ? ` (${unit})` : ""}`, align: "right",
      format: (value) => value == null ? "" : price(value),
    }];
  }));
  // A column asked for that served nothing stays, empty: its reason is in the notes.
  for (const symbol of failed) {
    if (!columns.has(symbol)) columns.set(symbol, { key: `close:${symbol}`, header: catalogSeriesId(symbol) ? symbol : `${symbol} close`, align: "right", format: () => "" });
  }
  const ordered = [...new Set([...order.filter((symbol) => columns.has(symbol)), ...columns.keys()])];
  return {
    rows,
    columns: [
      { key: "date", header: histories.some((history) => history.intraday) ? "Time" : "Date" },
      ...ordered.map((symbol) => columns.get(symbol)!),
    ],
    interval: intervals.size === 1 ? [...intervals][0] ?? null : null,
    notes,
  };
}

/**
 * `history --file holdings.txt` (or several symbols, or `-` for standard
 * input): every symbol's bars in one long table, `HISTORY_LIST_CONCURRENCY`
 * symbols loading at once. A symbol that serves nothing is one row with its
 * reason in `status`, and a warning; the command fails only when none served.
 */
async function runHistoryList(
  args: string[],
  file: string | undefined,
  exchange: string | undefined,
  ask: HistoryAsk,
  ctx: Parameters<CliCommandDef["execute"]>[1],
  { wide = false, currency = null }: { wide?: boolean; currency?: string | null } = {},
) {
  const usage = `Usage: gloom ${HISTORY_USAGE}`;
  await withMarketData(ctx, async (market) => {
    const list = await readListedSymbols(args, file, market, ctx, usage);
    const refused = list.symbols.flatMap((symbol) => notASymbolError(symbol) ?? []);
    const symbols = list.symbols.filter((symbol) => !notASymbolError(symbol));
    if (symbols.length === 0) ctx.fail(refused.length === 1 ? refused[0]!.message : `No history to read: ${refusedList(refused)} are not symbols.`, usage);
    // A long list is a batch, not a lookup: it skips the per-symbol venue and moved-company lookups, as `quote` does.
    const lookups = symbols.length <= MAX_CHOICE_LOOKUPS;
    // Words typed apart that name one company ("Elbit Systems") are its listing, as `quote` reads them. A list read
    // from a file or standard input, or past the lookups, is tickers: no word in it costs a quote to read as a name.
    const typedList = file === undefined && !args.includes("-") && !exchange;
    const read = await mapWithConcurrency(symbols, HISTORY_LIST_CONCURRENCY, async (symbol) => {
      // A catalog series is no listing: it is read as a series below.
      if (catalogSeriesId(symbol)) return { typed: symbol, listing: null, error: null };
      try {
        const listing = await resolveCliListing(symbol, exchange, market, {
          ownExchangeWins: true, companyWord: lookups && typedList, listingAbroad: lookups, command: "history",
        });
        return { typed: symbol, listing };
      } catch (error) {
        return { typed: symbol, listing: null, error };
      }
    });
    const entries = typedList ? await joinCompanyNameWords(read, market) : read;
    const listed = await mapWithConcurrency(entries, HISTORY_LIST_CONCURRENCY, async (entry): Promise<ListedHistory> => {
      const symbol = entry.typed;
      try {
        // A catalog series (CAP:bond-yield:jp-10y, FRED:DGS10) is read as `fn G` charts it, dated and in its unit.
        const seriesId = catalogSeriesId(symbol);
        if (seriesId) return { symbol: seriesId, history: catalogListingHistory(await loadCatalogSeriesHistory(seriesId, market, ctx.plugins, ask)) };
        if (!("joined" in entry) && !entry.listing) throw entry.error;
        const listing = "joined" in entry ? await resolveNamedListing(entry.joined, market) : entry.listing!;
        const loaded = await loadListingHistory(listing, market, ctx, ask, { lookups });
        return { symbol, history: currency ? await convertListingHistory(loaded, currency, market, ctx) : loaded };
      } catch (error) {
        const message = errorMessage(error) ?? `No history for ${symbol}`;
        return { symbol, error: isCliFailure(error) ? oneLineFailure(message, error.details) : message };
      }
    });
    // A word typed on the command line that is no ticker (`history GC=F banana`) is a mistake, refused as an unknown option is;
    // a list read from a file or standard input keeps a row for it, so one bad line does not lose the rest.
    if (file === undefined && !args.includes("-")) {
      const typo = refused[0]?.message ?? listed.flatMap((entry) => "error" in entry && notATickerSymbol(entry.error) ? [entry.error] : [])[0];
      if (typo) ctx.fail(typo, usage);
    }
    const served = listed.flatMap((entry) => "history" in entry && entry.history.data.length > 0 ? [entry.history] : []);
    // A symbol with no bars, whether its request failed or came back empty, is one row with the reason.
    const entryRows = (entry: ListedHistory): HistoryListRow[] => "history" in entry
      ? entry.history.data.length > 0
        ? entry.history.data.map((row) => ({ symbol: entry.history.listing.key, ...row }))
        : [historyFailureRow(entry.history.listing.key, emptyHistoryNote(entry.history.listing.key, ask))]
      : [historyFailureRow(entry.symbol, entry.error)];
    // An export of a list read from a file or standard input has rows for every line, in its order, as `quote` has:
    // each bar names the line it is for and the earlier line that is the same listing, and a line that names no
    // listing (a blank line, `N/A`) is one row with why.
    const fromList = (file !== undefined || args.includes("-")) && ctx.cliOptions.format !== "text";
    const rows: HistoryListRow[] = fromList ? historyListRows(listed, entryRows, refused, list) : listed.flatMap(entryRows);
    const bySymbol = new Map(served.map((history) => [history.listing.key, history] as const));
    const notes = [
      ...list.notes,
      ...refused.length > 0 ? [`Not ${refused.length === 1 ? "a symbol" : "symbols"}, no history read: ${refusedList(refused)}.`] : [],
      ...symbolListNotes(listed.map((entry) => ({
        symbol: "history" in entry ? entry.history.listing.key : entry.symbol,
        notes: "history" in entry ? entry.history.notes : [entry.error],
      }))),
    ];
    // The closing lines date the list by its newest bar; each row's as_of is its own symbol's.
    const lastBars = served.flatMap((history) => history.data.at(-1) ?? []);
    const pastWindow = ask.window && isPastPriceWindow(ask.window);
    const listFreshness = served.length === 0 ? undefined : rowsFreshness(lastBars, pastWindow && ask.window ? {
      status: "not-a-feed", basis: `price bars, ${priceWindowText(ask.window)}`, observedKey: "date", oldest: null,
    } : {
      ...barHistoryFreshness(served.some((history) => history.intraday) ? null : served[0]!.interval ?? "1d"),
      observedKey: "date",
      oldest: null,
    });
    // A saved copy is marked on the bars a symbol loaded, not on the rows drawn from them (loadListingHistory
    // reads it there): the list ends "couldn't refresh; saved copy from <time>" for the oldest copy among its symbols.
    const savedAt = served.flatMap((history) => history.freshness?.savedAt ?? []).sort()[0];
    const freshness = listFreshness && savedAt && !listFreshness.savedAt ? { ...listFreshness, savedAt } : listFreshness;
    const symbolsMetadata = listed.map((entry) => "history" in entry ? {
      ...listingMetadata(entry.history.identity),
      currency: entry.history.unit.currency,
      unit: entry.history.unit.unit,
      interval: entry.history.interval,
      firstDate: entry.history.data[0]?.date ?? null,
      lastDate: entry.history.data.at(-1)?.date ?? null,
      bars: entry.history.data.length,
      asOf: entry.history.freshness?.asOf ?? null,
    } : { symbol: entry.symbol, error: entry.error });
    const resultEnvelope = <T,>(data: T) => ({
      data,
      metadata: {
        range: ask.window ? null : ask.range,
        requestedRange: ask.window ? null : ask.range,
        ...(ask.window ? { requestedWindow: ask.window } : {}),
        // Each symbol as a single `history` describes it, or the reason it has no bars.
        symbols: symbolsMetadata,
      },
      ...(notes.length > 0 ? { warnings: notes } : {}),
      ...(served.length === 0 ? { failure: { code: "cli_error", message: `No history for ${symbols.join(", ")}.` } } : {}),
      freshness,
      // With no bars to date, an export still ends its rows with what each is of, under the same header.
      ...(freshness ? {} : { exportFreshness: rowsFreshness([], { status: "not-a-feed", basis: "price bars" }) }),
    });
    if (wide) {
      // A column that served nothing keeps its place, empty, its reason said in the notes.
      const failed = listed.flatMap((entry) => "error" in entry ? [entry.symbol]
        : entry.history.data.length === 0 ? [entry.history.listing.key] : []);
      const table = wideHistoryTable(served, failed, listed.map((entry) => "history" in entry ? entry.history.listing.key : entry.symbol));
      notes.push(...table.notes);
      ctx.printResult(resultEnvelope(table.rows), {
        dateKey: "date",
        columns: table.columns,
        // No symbol served a bar: the table says which, and each one's reason is in the warnings under it.
        empty: `No history for ${listed.map((entry) => "history" in entry ? entry.history.listing.key : entry.symbol).join(", ")}.`,
        // The unit is in each close column's header; a row of several symbols has no one symbol or unit to name.
        exportIdentity: { symbolOrSeries: null, currencyOrUnit: null, interval: table.interval },
      });
    } else {
      const decimals = (row: Record<string, unknown>) => bySymbol.get(String(row.symbol))?.decimals ?? 2;
      const intraday = served.some((history) => history.intraday);
      const textVolumes = new Map(served.map((history) => [history.listing.key, historyTextVolumes(history.data, history.intraday)] as const));
      const textColumns = historyTextColumns(intraday, (value, row) => historyPrice(decimals(row))(value)).map((column) => column.key !== "volume" ? column
        : { ...column, format: historyVolumeCell((row) => {
          const history = bySymbol.get(String(row.symbol));
          return history && row.date && historyReportsVolume(history.data) ? MISSING_VOLUME_TEXT : "";
        }, (row) => textVolumes.get(String(row.symbol))?.get(String(row.date))) });
      ctx.printResult(resultEnvelope(rows), {
        seriesKey: "symbol",
        dateKey: "date",
        textColumns: [{ key: "symbol", header: "Symbol", shrink: false }, ...textColumns,
          { key: "currency", header: "Cur", shrink: false, format: currencyCell }, HISTORY_FLAG_TEXT_COLUMN],
        columns: [...historyExportColumns(rows), ...fromList ? LIST_INPUT_EXPORT_COLUMNS : []],
        exportStatus: historyExportStatus,
        // Every row names its symbol, the currency its prices are in, its bar size and the as-of of its own symbol's bars.
        exportIdentity: (row) => {
          const history = bySymbol.get(String(row.symbol));
          return {
            symbolOrSeries: String(row.symbol),
            currencyOrUnit: history ? historyExportUnit(history.unit) : null,
            interval: history?.interval ?? null,
            // A symbol with no bars has no as-of of its own.
            asOf: history ? history.freshness?.asOf ?? undefined : null,
          };
        },
        // A bar's as_of is its symbol's bars', the same on each of that symbol's rows, never the bar's own day.
        exportAsOfOf: "symbol",
      });
    }
    // The table and the warnings name each symbol with no bars; with none served, the exit status says so too.
    if (served.length === 0) process.exitCode = CLI_EXIT_CODES.error;
  });
}

/** `history`'s rows of a list read from a file or standard input, for each line in its order (`listRows`). */
function historyListRows(
  listed: readonly ListedHistory[],
  entryRows: (entry: ListedHistory) => HistoryListRow[],
  refused: readonly NotASymbolError[],
  list: { symbols: string[]; typedForms: TypedForm[]; byLine: boolean },
): HistoryListRow[] {
  type EntryRow = ListRow & { bars: HistoryListRow[] };
  const row = (input: string, symbol: string, bars: HistoryListRow[]): EntryRow => ({ input, quote: null, listing: { symbol, exchange: null }, bars });
  const unlisted = (typed: string) => row(typed, typed, [historyFailureRow(typed, unlistedLineStatus(typed))]);
  return listRows([
    ...listed.map((entry) => row(entry.symbol, "history" in entry ? entry.history.listing.key : entry.symbol, entryRows(entry))),
    // A cell that is no symbol (`N/A`) has a row in a list of one entry a line only, as `quote`'s export has.
    ...list.byLine ? refused.map((error) => unlisted(error.input)) : [],
  ], list.symbols, list.typedForms, unlisted)
    .flatMap(({ bars, input, duplicateOf }) => bars.map((bar) => ({ ...bar, input, ...duplicateOf ? { duplicateOf } : {} })));
}

type FinancialsView = "statements" | "fundamentals" | "valuation";

const STATEMENT_COLUMNS: CliResultColumn<ReturnType<typeof financialStatementRows>[number]>[] = [
  { key: "date", header: "Date" },
  { key: "revenue", header: "Revenue", align: "right", format: (value) => value == null ? "" : formatCompact(Number(value)) },
  { key: "grossProfit", header: "Gross", align: "right", format: (value) => value == null ? "" : formatCompact(Number(value)) },
  { key: "operatingIncome", header: "Op Inc", align: "right", format: (value) => value == null ? "" : formatCompact(Number(value)) },
  { key: "netIncome", header: "Net Inc", align: "right", format: (value) => value == null ? "" : formatCompact(Number(value)) },
  { key: "eps", header: "EPS", align: "right", format: (value, row) => value == null ? "" : withEstimateMark(formatPerShareNumber(Number(value)), row.epsEstimated) },
  { key: "currency", header: "Cur" },
];

/** A symbol as typed in capitals (`NEE`, `BP:LSE`, `7203.T`), never a word of a company's name. */
const TYPED_SYMBOL = /^[A-Z0-9][A-Z0-9.:^=&-]{0,15}$/;

/**
 * The symbols of a command given several where it takes one: `NEE FSLR` as
 * two words, or as one (`"NEE FSLR"`, `NEE,FSLR`). One word with spaces is
 * a list only when every part is a symbol as typed, so a company's name
 * (`"Bank of America"`) is still searched for. Null for one symbol.
 */
function comparedSymbols(args: readonly string[]): string[] | null {
  const words = args.flatMap((arg) => arg.split(/[\s,]+/)).filter(Boolean);
  if (words.length < 2) return null;
  if (args.length > 1 || args.some((arg) => arg.includes(","))) return words;
  return words.every((word) => TYPED_SYMBOL.test(word)) ? words : null;
}

async function runFinancials(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1], view: FinancialsView) {
  const args = [...rawArgs];
  const exchangeOption = takeOption(args, "--exchange");
  const { given: sectionFlag, value: section } = takeFlagOption(args, "--section");
  const commandName = view === "statements" ? "financials" : view;
  // `fundamentals --tax-rate 40.8 [--state-rate 9.3 --state CA]`: a muni fund's tax-equivalent yield and muni/Treasury ratio.
  let rates: TaxRates | null = null;
  if (view === "fundamentals") {
    const taken = (flag: string) => {
      const { given, value } = takeFlagOption(args, flag);
      if (given && !value?.trim()) ctx.fail(`${flag} needs a value, such as --tax-rate 40.8 --state-rate 9.3 --state CA.`);
      return value;
    };
    try {
      rates = parseTaxRates({ taxRate: taken("--tax-rate"), stateRate: taken("--state-rate"), state: taken("--state") });
    } catch (error) {
      ctx.fail(error instanceof Error ? error.message : String(error));
    }
  }
  const tabular = ctx.cliOptions.format === "csv" || ctx.cliOptions.format === "ndjson";
  if (sectionFlag && !tabular) ctx.fail("--section picks one table of --csv or --ndjson output.");
  if (sectionFlag && !section?.trim()) ctx.fail("--section needs a section title or number.");
  // Several symbols are a comparison, which RV draws side by side.
  const compared = view === "valuation" && !typedCompanyName(args) ? comparedSymbols(args) : null;
  if (compared) {
    ctx.fail(`valuation takes one symbol; got ${compared.join(" ")}.`,
      `To compare their valuations side by side: gloom fn RV ${compared.join(",")}\nUsage: gloom valuation <symbol>`);
  }
  const raw = requireOneArg(args, `${commandName} <symbol>`, "symbol", ctx);
  const selectTables = (tables: CliReportTables) => {
    try {
      return selectReportTables(tables, section);
    } catch (error) {
      return ctx.fail(error instanceof Error ? error.message : String(error));
    }
  };
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, exchangeOption, market, ctx);
    const venues = loadBareVenues(listing, market);
    // The statements carry the listing's quote: what says whether the line can have moved, with no read of its own.
    const read = market.dataProvider.getTickerFinancials(
      listing.request.symbol, listing.request.exchange, { cacheMode: ctx.cliOptions.refresh ? "refresh" : "default" },
    );
    const loaded = await loadForListing(listing, market, ctx, () => read, undefined,
      { command: commandName, noun: commandName === "valuation" ? "valuation data" : commandName, quote: read.then((found) => found.quote ?? null, () => {
        // Intentional ignore: this is the same read loadForListing awaits as the command's load, which reports its failure.
        return null;
      }) });
    // A converted TTM block at the rate `fx` reports, as `ticker` shows it; only the US dollar legs are read.
    // A withdrawn EV's bridge converts a balance sheet in another currency at our close on its date (withBalanceSheetRate).
    const financials = view === "statements" ? loaded
      : await withBalanceSheetRate(await atReportTtmRate(loaded, createBaseConverter(market.dataProvider, "USD")), market.fxHistory ?? apiClient);
    // A trailing yield is measured from the cash history as DVD measures it, a forward yield dated ahead names the
    // distribution it annualizes if confirmed, and one whose dividend stopped says so; read beside the listing notes.
    const distributions = view === "statements" ? null : loadDividendDistributions(
      market.dataProvider, listing.request, financials);
    // A fund's facts: its bond figures beside its distribution yield, and whether fn ETF has any to point to.
    const fundVenue = financials.quote?.tradingExchangeName || listing.request.exchange || financials.quote?.listingExchangeName || financials.quote?.exchangeName;
    const fundFacts = view === "statements" ? null : loadReportFundFacts(listing.request.symbol, fundVenue, financials, listing.saved);
    const treasury = rates ? loadTreasuryTenors() : null;
    const identity = listingIdentity(listing, financials.quote);
    const choice = await listingChoiceNotes(listing, market, financials.quote, venues);
    const data: FinancialsCliData = {
      symbol: listing.key,
      exchange: identity.exchange,
      providerId: financials.quote?.providerId ?? null,
      ...financials,
    };
    if (view !== "statements") {
      // A valuation is measured at the quote's regular session price, so the quote dates it.
      const freshness = view === "valuation" ? valuationFreshness(financials) : fundamentalsFreshness(financials);
      // Market cap, the multiples and the yield at the regular session price, as the text gives them; the quote stays as sent.
      const priced = atLivePriceEarnings(financials);
      // One market cap per view: the share count times the price where the provider's sits more than 2% from it.
      const capitalization = regularSessionMarketCapitalization(financials);
      // The filings behind the latest statements, and for a bank its deposits, uninsured share and CRE.
      const [statementFilings, bank] = view === "fundamentals"
        ? await Promise.all([
          loadStatementFilings(market.statementSources, listing.request, {
            quarter: latestFinancialPeriod(financials.quarterlyStatements, (row) => row.date),
            annual: latestFinancialPeriod(financials.annualStatements, (row) => row.date),
          }),
          loadBankFigures(market.statementSources, listing.request, financials),
        ])
        : [null, { bank: null, note: null }];
      const facts = await fundFacts;
      const bond = facts?.bond ?? null;
      // On the SEC yield when the sponsor publishes one, else the distribution yield the line above shows.
      const taxEquivalent = rates ? analyzeTaxEquivalent({
        symbol: identity.symbol || listing.key, bond, rates, treasury: await treasury,
        // A stock, or a fund listed abroad, says why it has no bond figures rather than that none are loaded,
        // once its quote says what it is.
        noBondFigures: financials.quote ? noBondFigures(resolveTickerInstrumentKind(listing.saved, financials), fundVenue) : null,
        distribution: distributionBasis(priced.fundamentals?.dividendYield, priced.fundamentals?.dividendYieldBasis === "trailing" ? "trailing" : "forward"),
      }) : null;
      const report = { ...data, distributions: await distributions, statementFilings, bank: bank.bank, bankNote: bank.note, bondFund: bond, fundFacts: facts, taxEquivalent,
        // A base currency other than USD reads every amount with its code, as `ticker` does.
        currencyCodes: writesCurrencyCodes(market.config) };
      ctx.printResult({
        // JSON reads a multiple over a loss as null with its reason, never as a number.
        data: {
          ...data,
          ...view === "valuation" ? {
            ...getQuoteSessionFields(financials.quote),
            marketCap: capitalization?.value ?? null,
            marketCapCurrency: capitalization?.currency ?? null,
          } : {},
          // A bank's EV and EV/revenue are null with why: n/m for banks.
          fundamentals: priced.fundamentals && exportedDividendFundamentals(
            exportedFundamentals(withFinancialEnterpriseValue(priced.fundamentals, priced.profile))!, report.distributions),
          // A bond fund's sponsor figures; fundamentals.dividendYield is then its distribution yield, not its SEC yield.
          ...bond ? { bondFund: bond } : {},
          ...view === "fundamentals" ? { statementFilings, bank: bank.bank, ...bank.note ? { bankNote: bank.note } : {} } : {},
          ...taxEquivalent ? { taxEquivalent: taxEquivalentJson(taxEquivalent) } : {},
        },
        freshness,
        ...(choice.length > 0 ? { warnings: choice } : {}),
      }, {
        text: () => renderFundamentalsReport(report, view),
        ...(tabular ? { tables: selectTables(fundamentalsReportTables(report, view, freshness)) } : {}),
        exportIdentity: { symbolOrSeries: listing.key },
      });
      return;
    }
    const rows = financialStatementRows(data);
    const freshness = rowsFreshness(rows, {
      ...REPORTED_DATA, basis: "financial statements", observedKey: "date", oldest: null,
    });
    // The rows are the annual years served; older ones are not, and the closing lines say so, after how old
    // the latest year is when it ended over 15 months ago.
    const stale = stalePeriodNote(rows.map((row) => ({ date: row.date, lead: row.revenue != null })));
    const filled = filledPeriodsNote(financials.annualStatements.filter((statement) => rows.some((row) => row.date === statement.date)),
      new Set(["totalRevenue", "grossProfit", "operatingIncome", "netIncome", "basicEps", "eps"]));
    // GF is pointed to only when the listing's extended history goes further back than these years.
    const dates = rows.map((row) => row.date);
    const older = await hasEarlierGfRevenue(() => market.dataProvider.getTickerFinancials(listing.request.symbol, listing.request.exchange,
      { statementHistory: "extended" }), "annual", dates);
    const basis = rows.length ? financialStatementBasisNote(financials) : null;
    const eps = rows.length > 0 && rows.every((row) => row.eps == null) ? "EPS is not available for the fiscal years shown."
      : rows.some((row) => row.epsEstimated) ? ESTIMATED_PER_SHARE_NOTE : null;
    const historyNotes = [...basis ? [basis] : [], ...stale ? [stale] : [], ...filled ? [filled] : [], ...eps ? [eps] : [], ...statementHistoryNotes("annual", dates, listing.key, older)];
    // No year to list says why, and where its quarters are, rather than "No results.".
    const empty = rows.length === 0 ? noFiscalYearsNote(listing.key, financials) : null;
    const notes = empty ? [...historyNotes, empty] : historyNotes;
    // NDJSON keeps the raw statement rows it always wrote; CSV gets the table and its closing lines.
    const tables = tabular
      ? selectTables({
        tables: [exportRowsTable("Annual statements", STATEMENT_COLUMNS, rows)],
        footer: reportFooterLines({ freshness, notes }),
      })
      : undefined;
    ctx.printResult({
      data,
      metadata: {
        ...listingMetadata(identity),
        providerId: financials.quote?.providerId,
        annualStatements: financials.annualStatements.length,
        quarterlyStatements: financials.quarterlyStatements.length,
        fundamentals: exportedFundamentals(financials.fundamentals),
        profile: financials.profile,
        ...(notes.length > 0 ? { notes } : {}),
      },
      freshness,
      ...(choice.length > 0 ? { warnings: choice } : {}),
    }, {
      heading: listingHeading(identity),
      rows: () => rows,
      columns: STATEMENT_COLUMNS,
      ...(empty ? { empty } : {}),
      ...(historyNotes.length > 0 ? { footnote: historyNotes.join("\n") } : {}),
      ...(notes.length > 0 ? { exportNotes: notes } : {}),
      ...(tables && ctx.cliOptions.format === "csv" ? { tables } : {}),
      // Annual statements in the company's reporting currency.
      exportIdentity: { symbolOrSeries: listing.key, currencyOrUnit: rows.find((row) => row.currency)?.currency ?? null, interval: "annual" },
    });
  });
}

const NEWS_COLUMNS = [
  // UTC with the zone named, as every CLI time prints, rather than the host zone unlabeled.
  {
    key: "publishedAt",
    header: "Published",
    format: (value: unknown) => typeof value === "string" ? formatUtcTime(value) : "",
  },
  { key: "source", header: "Source" },
  // "Transaction in own shares (8 notices since 30 Oct)" for a folded row; exports keep the title and the count apart.
  { key: "title", header: "Title", format: listedRowHeadline },
  { key: "tickers", header: "Tickers" },
  // The short id `fn news-story-pane` opens the story by; exports keep the whole id.
  { key: "id", header: "ID", format: (value: unknown) => typeof value === "string" ? shortStoryId(value) : "" },
  { key: "url", header: "URL", optional: true },
];

/**
 * CSV's columns: the text table's, the story's latest publication and when the service first and last saw it,
 * and how many routine notices a folded row stands for and since when.
 */
const NEWS_EXPORT_COLUMNS = [
  ...NEWS_COLUMNS,
  { key: "lastPublishedAt", header: "Last published" },
  { key: "firstSeenAt", header: "First seen" },
  { key: "lastSeenAt", header: "Last seen" },
  { key: "routineNotices", header: "Routine notices" },
  { key: "routineSince", header: "Routine since" },
];

/**
 * A story's summary under its row, on one line, cut to the width (`rowNote`): the figure a headline leaves out.
 * None for a summary that only repeats the headline; exports keep the summary whole.
 */
const newsRowNote = (row: Record<string, unknown>) => typeof row.summary === "string"
  ? newsSummaryLine({ title: String(row.title ?? ""), summary: row.summary }) : null;

/**
 * Stories matching text, printed as a symbol's news is, under a line saying
 * what they match. A text naming a commodity that matched nothing says so and
 * offers its future's news when that has stories; `commodity: false` for the
 * future's own news, which is that route. A search that failed (`failure`,
 * its message) says so, with `empty`, the lookup's own answer, rather than
 * that no story matches.
 */
async function printNewsSearch(
  text: string,
  articles: NewsArticle[],
  { reason, empty, commodity = true, failure, ticker = null, closest = false, listing }: {
    reason?: string;
    empty?: string;
    commodity?: boolean;
    failure?: string;
    /** The listing a coin pair's search stands in for. */
    ticker?: string | null;
    /** No story has every word: these are the ones with the most. */
    closest?: boolean;
    /** The listing the typed word also names, and how to read its news: a bank's short name ahead of a listing abroad. */
    listing?: { key: string; note: string };
  },
  ctx: Parameters<CliCommandDef["execute"]>[1],
) {
  const searched = failure === undefined;
  const named = searched && commodity && articles.length === 0 && commodityNamedIn(text) !== null;
  const route = named ? await commodityNewsRoute(text) : null;
  const closestReason = closest && articles.length > 0 ? closestStoriesReason(text) : null;
  ctx.printResult({
    data: articles,
    ...(searched ? {} : { warnings: [`Searching stories for "${text}" failed: ${failure}`] }),
    metadata: { ticker, search: text, feed: null, ...(closestReason ? { match: "closest" } : {}), ...(route ? { futuresNews: route.command } : {}),
      ...(listing ? { listing: listing.key } : {}) },
    freshness: rowsFreshness(newsRows(articles), cloudNewsFreshness(await cloudRealtimeAccess())),
  }, {
    heading: newsSearchHeading(text, [reason, closestReason].filter(Boolean).join("  ·  ") || undefined),
    rows: newsRows,
    columns: NEWS_EXPORT_COLUMNS,
    textColumns: NEWS_COLUMNS,
    rowNote: newsRowNote,
    empty: named ? noStoriesMessage(text, route) : empty ?? (searched ? noStoriesMessage(text, null) : "No stories to show."),
    ...(listing ? { footnote: listing.note } : {}),
  });
}

/** The ticker a metal's name is in capitals, when one answers to exactly that: GOLD, Gold.com Inc., for "gold". */
async function tickerOfWord(word: string, market: MarketContext): Promise<{ symbol: string; name: string | null } | null> {
  const symbol = word.toUpperCase();
  const listing = await resolveCliListing(symbol, null, market).catch(() => {
    // Intentional ignore: a word no listing answers to offers no ticker under the metal's news.
    return null;
  });
  if (!listing || listing.symbol.toUpperCase() !== symbol) return null;
  const quote = await loadListingQuote(market.dataProvider, listing);
  const identity = listingIdentity(listing, quote);
  return quote !== null || identity.name != null ? { symbol: listing.symbol, name: identity.name ?? null } : null;
}

/**
 * A metal's market news: the stories tagged METALS that mention
 * it, for its future, its board code or its name. Under them, the ticker its
 * name is in capitals, whose company news `news GOLD` keeps.
 */
async function printMetalNews(route: MetalNewsRoute, limit: number, ctx: Parameters<CliCommandDef["execute"]>[1], market?: MarketContext) {
  const search = searchNewsStories(route.metal, limit, [route.topic]).then((found) => ({ found, failure: undefined }), (error: unknown) => {
    logFailure("cli.commands-market", `Search ${route.topic} news failed`)(error);
    return { found: [] as NewsArticle[], failure: errorMessage(error) ?? "no answer" };
  });
  const word = route.word;
  const ticker = word
    ? await (market ? tickerOfWord(word, market) : withMarketData(ctx, (context) => tickerOfWord(word, context)))
      .catch(logFailure("cli.commands-market", "Read the ticker a metal's name is failed", null))
    : null;
  const { found, failure } = await search;
  const companyNews = ticker ? `gloom news ${ticker.symbol}` : null;
  ctx.printResult({
    data: found,
    ...(failure === undefined ? {} : { warnings: [`Searching ${route.label.toLowerCase()} stories for "${route.metal}" failed: ${failure}`] }),
    metadata: { ticker: null, search: route.metal, topics: [route.topic], feed: null, ...(companyNews ? { companyNews } : {}) },
    freshness: rowsFreshness(newsRows(found), cloudNewsFreshness(await cloudRealtimeAccess())),
  }, {
    heading: metalNewsHeading(route),
    rows: newsRows,
    columns: NEWS_EXPORT_COLUMNS,
    textColumns: NEWS_COLUMNS,
    rowNote: newsRowNote,
    empty: failure === undefined ? noMetalStoriesMessage(route) : "No stories to show.",
    ...(ticker ? { footnote: `${word} ${cliArrow("→")} ${route.metal}'s market news. For ${ticker.name ?? ticker.symbol} (ticker ${ticker.symbol}), try: ${companyNews}` } : {}),
  });
}

const NEWS_WINDOW_USAGE = "news [symbol] --from <year|date> [--to <year|date>]";

/** A window's days as the instants a story's time is read against: its first day from midnight UTC to its last day's end. */
function newsWindowBounds(window: PriceWindow): { since: Date; until: Date } {
  return { since: new Date(`${window.from}T00:00:00.000Z`), until: new Date(`${window.to}T23:59:59.999Z`) };
}

/**
 * The stories dated inside the window, as their rows print them. The service
 * reads the window by when it last saw each story, which can fall a day after
 * the story's last report, and another source may not read it at all.
 */
function inNewsWindow(articles: NewsArticle[], { since, until }: { since: Date; until: Date }): NewsArticle[] {
  return articles.filter((article) => {
    const at = new Date(article.publishedAt as Date | string | number).getTime();
    return at >= since.getTime() && at <= until.getTime();
  });
}

async function runNews(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const feed = parseNewsFeed(takeOption(args, "--feed"));
  const exchangeOption = takeOption(args, "--exchange");
  // --from 2026-11-09 --to 2026-11-13: the stories published on those days, as history takes the dates.
  const typedWindow = dateWindowOption(args, NEWS_WINDOW_USAGE, ctx);
  const window = typedWindow?.window ?? null;
  const bounds = window ? newsWindowBounds(window) : null;
  // Top and breaking rank what matters in the last day, so a past week has none of them.
  if (window && (feed === "top" || feed === "breaking")) {
    ctx.fail(`--feed ${feed} ranks the stories of the last day, so it takes no ${typedWindow!.fromFlag}. Those days' stories: gloom news ${typedWindow!.fromFlag} ${window.from}${window.from === window.to ? "" : ` ${typedWindow!.fromFlag === "--start" ? "--end" : "--to"} ${window.to}`}`,
      `Usage: gloom ${NEWS_WINDOW_USAGE}`);
  }
  // Stories come newest first, so the newest n are the first n either way.
  const limit = ctx.cliOptions.tail ?? ctx.cliOptions.limit ?? 20;
  const text = newsSearchText(args);
  if (text != null) {
    if (typedWindow) {
      ctx.fail(`${typedWindow.fromFlag} goes with a symbol or the market feed, not with text to search stories for: a search reads its best matches, not a window of days.`,
        `Usage: gloom ${NEWS_WINDOW_USAGE}`);
    }
    if (exchangeOption || feed) ctx.fail(`${exchangeOption ? "--exchange" : "--feed"} goes with a symbol, not with text to search stories for.`, "Usage: gloom news <query>");
    const problem = newsSearchTextProblem(text);
    if (problem) ctx.fail(problem);
    // "copom selic", "Bank of Mexico": the bank's latest decision stories, under every name it is reported by.
    const bank = centralBankInNews(text);
    if (bank) {
      await printNewsSearch(text, await searchCentralBankStories(bank, limit, text), { reason: centralBankNewsReason(bank), commodity: false }, ctx);
      return;
    }
    const answer = await searchClosestNewsStories(text, limit);
    await printNewsSearch(text, answer.found, { closest: answer.closest }, ctx);
    return;
  }
  // A metal's future or name is its market's news, not a company's: GOLD in capitals stays Gold.com's.
  // That news is a search, so a window of days reads the listing's own.
  const metal = args.length === 1 && !exchangeOption && !feed && !window ? metalNewsRoute(args[0]!) : null;
  if (metal) {
    await printMetalNews(metal, limit, ctx);
    return;
  }
  if (exchangeOption && !args[0]) ctx.fail("--exchange needs a symbol: gloom news <symbol> --exchange <code>");
  await withMarketData(ctx, async (market) => {
    const listing = args[0] ? await requireCliListing(args[0], exchangeOption, market, ctx) : null;
    const quoteLoad = listing ? loadListingQuote(market.dataProvider, listing) : Promise.resolve(null);
    // A bank's short name typed on its own (ECB, FED, RBI) is the bank's stories ahead of a listing outside the US
    // that trades under it (ECB S.A. on the WSE, "No news" on 7 Nov 2026), which its venue still reaches (ECB:WSE).
    // A US listing (RBA, RB Global) keeps the name.
    const shortBank = listing && !listing.exchange && !feed && !window && args.length === 1 ? centralBankShortNamed(args[0]!) : null;
    if (shortBank) {
      const quote = await quoteLoad;
      const identity = listingIdentity(listing!, quote);
      if (!isUsListingExchange(identity.exchange)) {
        const resolved = quote !== null || identity.name != null;
        const key = identity.exchange ? `${listing!.symbol}:${identity.exchange}` : null;
        const typed = args[0]!.trim();
        const stories = await searchCentralBankStories(shortBank, limit, typed).then((found) => ({ found, failure: undefined }), (error: unknown) => {
          logFailure("cli.commands-market", "Search a central bank's stories failed")(error);
          return { found: [], failure: errorMessage(error) ?? "no answer" };
        });
        await printNewsSearch(typed, stories.found, {
          reason: centralBankNewsReason(shortBank), commodity: false, failure: stories.failure,
          ...(resolved && key ? { listing: { key, note: `${typed} is also ${identity.name ?? listing!.symbol} (${identity.exchange}): gloom news ${key}` } } : {}),
        }, ctx);
        return;
      }
    }
    // A coin pair's feed searches for the coin when no story is filed under the pair, by the name its quote gives.
    const coin = !!listing && !feed && isRoundTheClockCoin(listing.request.symbol, listing.request.exchange);
    const loadNews = async () => market.dataProvider.getNews({
      feed: feed ?? (listing ? "ticker" : "latest"),
      // Still set for news plugins that read the deprecated scope.
      scope: listing ? "ticker" : "global",
      ticker: listing?.request.symbol,
      exchange: listing?.request.exchange || undefined,
      limit,
      ...(bounds ?? {}),
      ...(coin ? { listingName: (await quoteLoad)?.name || listing!.saved?.metadata.name || undefined } : {}),
    }).then((found) => bounds ? inNewsWindow(found, bounds) : found);
    const [articles, quote] = await Promise.all([
      listing ? loadForListing(listing, market, ctx, loadNews, (found) => found.length === 0) : loadNews(),
      quoteLoad,
    ]);
    const searchedFor = listing ? articles[0]?.searchedFor : undefined;
    // A future's feed already searched its commodity's stories when none are filed under it (the pane reads the same
    // way): they print as they did when this command searched them, newest first under "the commodity KC=F trades".
    const searchedFuture = listing && searchedFor && !listing.exchange && !feed && isFuturesInstrument(listing.symbol, quote?.instrumentType)
      ? futuresBoardContract(listing.symbol) ?? bareFuturesCode(args[0]) : null;
    if (searchedFuture && commoditySearchName(searchedFuture) === searchedFor) {
      await printNewsSearch(searchedFor, newestFirst(articles), { reason: `the commodity ${searchedFuture.symbol} trades`, commodity: false }, ctx);
      return;
    }
    if (listing && searchedFor) {
      await printNewsSearch(searchedFor, articles, { reason: `no stories filed under ${listing.symbol}`, ticker: listing.key }, ctx);
      return;
    }
    const identity = listing ? listingIdentity(listing, quote) : null;
    const resolved = quote !== null || identity?.name != null;
    // A window of days with no story in it says so: the searches below read the newest stories, not those days'.
    // A venue search found for a name ("spin-off": ^SPUSSOUN:NYSE) is no venue the user typed.
    const unfiled = !!listing && (!listing.exchange || listing.venueFromSearch === true) && !exchangeOption && !feed && !window && articles.length === 0;
    // A future's news is its commodity's: news is filed under company tickers, so KC=F (or a bare code
    // no security keeps, CT) searches the stories of coffee, which the service matches to KC=F's links too.
    const future = unfiled && isFuturesInstrument(listing!.symbol, quote?.instrumentType)
      ? futuresBoardContract(listing!.symbol) ?? bareFuturesCode(args[0]) : null;
    const commodity = future ? commoditySearchName(future) : null;
    // A bare word no listing answers to is text, and so is a futures board code (TTF), which resolves
    // to its future: the stories that mention the word are the news.
    const word = commodity ?? (unfiled ? newsFallbackText(args[0]!) : null);
    const futuresCode = !!word && !!bareFuturesCode(word) && isFuturesInstrument(listing!.symbol, quote?.instrumentType);
    // A word typed as a word ("corn", not CORN; "spin-off", hyphened) that a ticker answers to but no story is filed
    // under: the stories that mention the word, said to be that (Teucrium Corn Fund had none on 5 Nov 2026; corn's
    // market had plenty; the S&P spin-off index has none, spin-offs have plenty). A hyphened code that is the listing
    // itself (btc-usd for BTC-USD) is that symbol, typed in lower case.
    const typedWord = !!word && isTypedNewsWord(word, listing?.symbol);
    const reason = commodity ? `the commodity ${future!.symbol} trades`
      : !resolved ? "no ticker by that name" : futuresCode ? "a futures code, not a ticker"
        : typedWord ? `no stories filed under ${listing!.symbol}${identity?.name ? ` (${identity.name})` : ""}` : null;
    const emptyMessage = (searched: boolean) => listing && identity
      ? newsEmptyMessage(searched && word ? word : listing.symbol, listingTitle(identity), quote, resolved, searched)
      : undefined;
    // A metal's board code no listing answers to (GC, SI) is the metal's market news.
    const metalCode = !resolved && unfiled && !exchangeOption ? metalCodeNewsRoute(args[0]!) : null;
    if (metalCode) {
      await printMetalNews(metalCode, limit, ctx, market);
      return;
    }
    if (word && reason) {
      // A central bank's name no ticker answers to ("banxico") is its decision stories, under every name it goes by.
      const bank = !resolved && !commodity ? centralBankInNews(word) : null;
      // The lookup that found no ticker already answered; a search that fails leaves that answer.
      const search = await (bank ? searchCentralBankStories(bank, limit, word) : searchNewsStories(word, limit)).then((found) => ({ found, failure: undefined }), (error: unknown) => {
        logFailure("cli.commands-market", "Search news stories failed")(error);
        return { found: [], failure: errorMessage(error) ?? "no answer" };
      });
      const searched = search.failure === undefined;
      await printNewsSearch(word, search.found, { reason: bank ? `${reason}; ${centralBankNewsReason(bank)}` : reason,
        empty: emptyMessage(searched && !commodity), commodity: !commodity, failure: search.failure }, ctx);
      return;
    }
    // A window says which days it read, in its heading and when none of its stories came back.
    const days = window ? `${window.from === window.to ? window.from : priceWindowText(window)} (UTC)` : null;
    const windowEmpty = window && days && (!listing || resolved)
      ? `No ${identity ? `stories for ${listingTitle(identity)}` : "market stories"} ${window.from === window.to ? "on" : "from"} ${days}.`
      : null;
    const empty = windowEmpty ?? emptyMessage(false);
    const heading = identity ? listingHeading(identity) : days ? cliStyles.bold("Market stories") : null;
    // A bare coin ticker read as another listing (ETH, the Grayscale fund) says where the coin is, as `quote` does.
    const read = listing ? [...listingReadNotes(listing), ...coinListingNotes(listing, quote)] : [];
    // A word that is also the company's name ("gold" for Gold.com Inc., "peso" for PesoRama on the TSX Venture)
    // says once which ticker it found and how to search the stories that mention it instead, when those stories
    // are mostly about something else. The word is bare, so a listing abroad is one the lookup found, not one typed.
    const typed = args[0]?.trim() ?? "";
    const wordHint = listing && resolved && !feed && !exchangeOption && !window && commonWordCandidate(typed, identity?.name)
      && wordMeansMore(await searchNewsStories(typed, 20).catch(logFailure("cli.commands-market", "Search news stories for a ticker word failed", [])), listing.symbol,
        listing.exchange ? `${listing.symbol}:${listing.exchange}` : listing.symbol)
      ? `${typed} ${cliArrow("→")} ${identity?.name ?? listing.symbol} (ticker ${listing.symbol}). For stories that mention ${typed.toLowerCase()}, try: ${quotedSearchCommand(typed.toLowerCase())}`
      : null;
    ctx.printResult({
      data: articles,
      ...(read.length > 0 ? { warnings: read } : {}),
      metadata: { ticker: listing?.key ?? null, ...(identity ? listingMetadata(identity) : {}), feed: feed ?? null,
        ...(window ? { from: window.from, to: window.to } : {}), ...(wordHint ? { textSearch: quotedSearchCommand(typed.toLowerCase()) } : {}) },
      freshness: rowsFreshness(newsRows(articles), cloudNewsFreshness(await cloudRealtimeAccess())),
    }, {
      ...(heading ? { heading: days ? `${heading}${cliStyles.muted(`  ·  ${days}`)}` : heading } : {}),
      rows: newsRows,
      columns: NEWS_EXPORT_COLUMNS,
    textColumns: NEWS_COLUMNS,
      rowNote: newsRowNote,
      ...(empty ? { empty } : {}),
      ...(wordHint ? { footnote: wordHint } : {}),
    });
  });
}

// Exports keep the columns they had and add the items after them: codes, then their names.
const FILING_COLUMNS = [
  { key: "filingDate", header: "Date" },
  { key: "form", header: "Form" },
  { key: "companyName", header: "Company", maxWidth: 24 },
  { key: "url", header: "URL", optional: true },
  { key: "items", header: "Items" },
  { key: "itemsLabel", header: "Item names" },
  { key: "pressReleaseUrl", header: "Press release URL" },
  { key: "trade", header: "Trade" },
];

// The text table names the items before the URL, which a narrow terminal drops first. A current report's
// URL is its press release where it has one, the page its figures are on; exports keep both links.
const FILING_TEXT_COLUMNS = [
  { key: "filingDate", header: "Date" },
  { key: "form", header: "Form" },
  { key: "companyName", header: "Company", maxWidth: 24 },
  // A current report's items; a Form 4's trade, which its filer's name alone does not say.
  { key: "itemsLabel", header: "Items", format: (value: unknown, row: Record<string, unknown>) => String(value || row.trade || "") },
  { key: "url", header: "URL", optional: true,
    format: (value: unknown, row: Record<string, unknown>) => String(row.pressReleaseUrl || (value ?? "")) },
];

/** The US listing the SEC files a symbol under, from the symbol's venues: NYSE for SAN's Banco Santander. */
async function registrantUsExchange(market: MarketContext, symbol: string, registrantName: string): Promise<string | null> {
  const venues = (await listingVenues(symbol, market).catch(logFailure("cli.commands-market", "Read listing venues for filings failed", [])))
    .filter((venue) => !nonUsSecListingVenue(symbol, venue.exchange) && !areDifferentCompanies(venue.name, registrantName));
  return (venues.find((venue) => isUsListingExchange(venue.exchange)) ?? venues[0])?.exchange ?? null;
}

/** ASX and HKEX announcements as `filings` lists them for a listing that files nothing with the SEC. */
const ANNOUNCEMENT_COLUMNS = [
  { key: "date", header: "Released", format: formatExchangeReleaseDate },
  { key: "headline", header: "Headline", maxWidth: 60 },
  { key: "type", header: "Type", maxWidth: 36 },
  { key: "priceSensitive", header: "Price sensitive", format: (value: unknown) => value === true ? "yes" : "" },
  { key: "url", header: "URL", optional: true },
];

/** The source line of an exchange's announcements: "ASX company announcements", "HKEXnews announcements". */
const exchangeAnnouncementsFreshness = (publisher: string) => ({
  source: publisher === "ASX" ? "ASX company announcements" : `${publisher} announcements`,
  status: "not-a-feed", basis: "exchange announcements", oldest: null,
} as const);

function announcementRows(payload: ExchangeAnnouncementsPayload, all: boolean) {
  return payload.announcements.filter((item) => all || !isRoutineReturn(item)).map((item) => ({
    date: exchangeReleaseDate(item),
    headline: item.headline,
    type: item.types.join("; "),
    priceSensitive: item.priceSensitive,
    url: item.url,
    ...(item.publisher ? { source: item.publisher } : {}),
    ...(item.dateBasis ? { dateBasis: item.dateBasis } : {}),
  }));
}

async function runFilings(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  // Filings come newest first, so --tail asks for the same first n as --limit.
  const count = parsePositiveInt(takeOption(args, "--count"), ctx.cliOptions.tail ?? ctx.cliOptions.limit ?? 15, "Count", ctx);
  const exchangeOption = takeOption(args, "--exchange");
  const form = takeOption(args, "--form")?.trim() || null;
  // As in fn SEC: a bank's pricing supplements and a trust's other funds stay out unless --all, and the list
  // says how many it left out.
  const all = takeFlag(args, "--all");
  const raw = requireOneArg(args, "filings <symbol> [--count <n>] [--form <form>] [--all]", "symbol", ctx);
  await withMarketData(ctx, async (market) => {
    // NST.AX is NST:ASX, as quote, valuation and the pane functions read it: the SEC is asked by venue.
    const listing = await requireCliListing(raw, exchangeOption, market, ctx, { venueSuffix: true });
    const venues = loadBareVenues(listing, market);
    const { symbol, exchange } = listing.request;
    // A listing outside the US sends its company to the lookup, which needs its quote first.
    const quotePromise = loadListingQuote(market.dataProvider, listing);
    const identity = nonUsSecListingVenue(symbol, exchange) ? listingIdentity(listing, await quotePromise) : null;
    // Where a listing abroad publishes its announcements, whatever the SEC holds for it.
    const page = identity ? listingAnnouncementsPage(identity.symbol, identity.exchange) : null;
    const pageLine = page ? `${page.name}: ${page.url}` : null;
    try {
      const context = identity?.name ? { listingName: identity.name } : undefined;
      const load = (rows: number) => market.dataProvider.getSecFilings(symbol, rows, exchange, context);
      let hidden: HiddenFilings | null = null;
      const [filings, quote] = await Promise.all([
        // What fn SEC shows: a form filter searches every filing listed for the issuer; without one, what fn SEC
        // leaves out by default stays out unless --all.
        loadForListing(listing, market, ctx, () => loadShownSecFilings(load, count, { form, all }).then((shown) => {
          hidden = shown.hidden;
          return shown.filings;
        }),
        (found) => found.length === 0, { command: form ? `filings --form ${form}` : "filings", noun: "SEC filings", quote: quotePromise }),
        quotePromise,
      ]);
      const hiddenNote = hidden ? hiddenFilingsNote(hidden) : null;
      const resolved = identity ?? listingIdentity(listing, quote);
      const choice = await listingChoiceNotes(listing, market, quote, venues);
      // A company on ASX that files nothing with the SEC lists its ASX announcements instead.
      if (identity && filings.length === 0 && !form && listsExchangeAnnouncements(identity.exchange)) {
        await printExchangeAnnouncements(ctx, { resolved, count, choice, page: page!, all });
        return;
      }
      ctx.printResult({
        data: filingsWithItemLabels(filings),
        metadata: {
          ...listingMetadata(resolved), ...(form ? { form } : {}),
          ...(page ? { announcementsPage: page.url } : {}),
          ...hiddenFilingsMetadata(hidden),
        },
        freshness: rowsFreshness(filingRows(filings), SEC_FILING_ROWS),
        ...(choice.length > 0 ? { warnings: choice } : {}),
      }, {
        heading: listingHeading(resolved),
        rows: filingRows,
        columns: FILING_COLUMNS,
        textColumns: FILING_TEXT_COLUMNS,
        // A listing abroad is looked up by its company: none found means the company files nothing with the SEC,
        // and the page its own exchange publishes its announcements on is where to read them.
        empty: [form ? `No ${form} filings found for ${listingTitle(resolved)}.`
          : identity ? noSecReportsNotice(resolved)
          : `No SEC filings found for ${listingTitle(resolved)}.`, pageLine].filter(Boolean).join("\n"),
        ...filingsFootnote(pageLine, filings[0]?.companyFrom, hiddenNote),
      });
    } catch (error) {
      if (!(error instanceof SecRegistrantMismatchError)) throw error;
      // Another company's filings never show under this listing; say whose they were.
      const message = secRegistrantMismatchMessage(
        error.listing, error.registrantName, await registrantUsExchange(market, error.listing.symbol, error.registrantName),
      );
      const resolved = identity ?? listingIdentity(listing, await quotePromise);
      ctx.printResult({
        data: [] as SecFilingItem[],
        metadata: { ...listingMetadata(resolved), secRegistrant: error.registrantName, ...(page ? { announcementsPage: page.url } : {}) },
        warnings: ctx.cliOptions.format === "text" ? undefined : [message],
      }, { rows: filingRows, columns: FILING_COLUMNS, textColumns: FILING_TEXT_COLUMNS, empty: [message, pageLine].filter(Boolean).join("\n") });
    }
  });
}

/**
 * A bare symbol's own row that search marks as delisted (FRC: inactive, last
 * traded 2023-04-28), the service's record of it, for a symbol whose quote
 * and bars said nothing: "FRC last traded 2023-04-28; no longer listed".
 */
async function searchedDelisting(listing: CliListing, market: MarketContext): Promise<NoQuoteLastTrade | null> {
  if (listing.exchange || !market.dataProvider.search || !/^[A-Z][A-Z0-9.-]{0,9}$/.test(listing.symbol)) return null;
  const rows = await market.dataProvider.search(listing.symbol).catch(logFailure("cli.market", "Search a delisted symbol failed", []));
  const row = rows.find((result) => result.delisting && normalizeTickerSymbol(result.symbol) === listing.symbol);
  return row?.delisting ? { date: row.delisting.lastTradeDate, recorded: true } : null;
}

/**
 * The lines `filings` prints under its rows and CSV writes as notes: how
 * many pricing supplements it left out, an ASX listing's announcements page,
 * and whose filings a foreign line shows when they are its company's home
 * line's.
 */
function filingsFootnote(
  pageLine: string | null | undefined,
  companyFrom: CompanyFrom | undefined,
  hiddenNote: string | null = null,
): { footnote?: string; exportNotes?: string[] } {
  const lines = [...(hiddenNote ? [hiddenNote] : []), ...(pageLine ? [pageLine] : []), ...companyDataNotes(companyFrom)];
  return lines.length ? { footnote: lines.join("\n"), exportNotes: lines } : {};
}

/**
 * `filings` for a company on ASX that files nothing with the SEC: its latest
 * ASX announcements from Gloom Cloud, newest first, under the line saying it
 * files no SEC reports, with its ASX announcements page. A failed read still
 * ends on that page, with the reason.
 */
async function printExchangeAnnouncements(
  ctx: Parameters<CliCommandDef["execute"]>[1],
  input: { resolved: ListingIdentity; count: number; choice: string[]; page: ExchangeAnnouncementsPage; all: boolean },
): Promise<void> {
  const { resolved, count, choice, page, all } = input;
  const publisher = exchangeAnnouncementsPublisher(resolved.exchange) ?? resolved.exchange;
  const notice = noSecReportsNotice(resolved);
  let payload: ExchangeAnnouncementsPayload | null = null;
  let failure: string | null = null;
  try {
    // HKEX's routine returns are left out after the read, so its list is asked for whole: a buyback files one a day.
    const limit = publisher === "HKEXnews" && !all ? 100 : Math.min(count, 50);
    payload = await apiClient.getCloudExchangeAnnouncements({ symbol: resolved.symbol, exchange: resolved.exchange, limit });
  } catch (error) {
    failure = `${publisher} announcements unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  const listed = payload ? announcementRows(payload, all) : [];
  const rows = listed.slice(0, count);
  const publishers = [...new Set(rows.map((row) => row.source ?? publisher))];
  const source = publishers.join(", ") || publisher;
  const sourcePage = payload?.page || page.url;
  const pageName = source !== publisher && sourcePage !== page.url ? "Source catalogue" : page.name;
  const pageLine = `${pageName}: ${sourcePage}`;
  const routine = payload && !all ? payload.announcements.filter(isRoutineReturn).length : 0;
  const routineNote = routine > 0
    ? `Left out ${routine} routine ${routine === 1 ? "return" : "returns"} (next day disclosure and monthly returns) of the latest ${payload!.announcements.length}; --all lists them.`
    : null;
  const warnings = [
    ...choice,
    ...payload?.stale ? [`${source} could not be reached; these are the documents Gloom Cloud read last.`] : [],
    ...failure ? [failure] : [],
  ];
  // Only ASX flags price-sensitive announcements; the column is left out where the exchange flags none.
  const columns = rows.some((row) => typeof row.priceSensitive === "boolean")
    ? ANNOUNCEMENT_COLUMNS : ANNOUNCEMENT_COLUMNS.filter((column) => column.key !== "priceSensitive");
  const notes = [...routineNote ? [routineNote] : [], ...source !== publisher && payload?.coverage ? [payload.coverage] : [], pageLine];
  ctx.printResult({
    data: rows,
    metadata: {
      ...listingMetadata(resolved), secFilings: 0, announcementsPage: payload?.page || page.url,
      ...(payload ? { announcementsTotal: payload.total, announcementsRetrievedAt: payload.retrievedAt } : {}),
      ...(routine > 0 ? { routineReturnsHidden: routine } : {}),
    },
    freshness: rowsFreshness(rows, { ...exchangeAnnouncementsFreshness(source), observedKey: "date" }),
    ...(warnings.length > 0 ? { warnings } : {}),
  }, {
    heading: listingHeading(resolved),
    ...(rows.length > 0 ? { summary: () => `${notice} Its latest ${source} ${source === publisher ? "announcements" : "documents"}:` } : {}),
    rows: () => rows,
    columns,
    empty: `${failure ? notice : `${notice} ${publisher} lists no announcements for it.`}\n${notes.join("\n")}`,
    footnote: notes.join("\n"),
    exportNotes: [notice, ...notes],
    exportIdentity: { symbolOrSeries: `${resolved.symbol}:${resolved.exchange}` },
  });
}

type Form4Insiders = "available" | "none" | "foreign-private-issuer" | "no-sec-reports";

/** The company's own Form 4 filings as `fn INS` reads them: whether it has any, and its summary of them. */
interface Form4Report {
  status: Form4Insiders;
  /** `fn INS`'s line of the last 90 days' open-market buys and sales in the filings read; null when it has none. */
  summary: string | null;
  /** The Form 4 lines in the filings read, and how many filings that was. */
  lines: number;
  filings: number;
  /** The newest filing's date (YYYY-MM-DD), which dates the report. */
  newestFiled: string | null;
  /** "Canadian insider reports (SEDI) not covered." beside the reason a company from abroad has none. */
  home: string | null;
}

/**
 * The company's Form 4 filings, read as `fn INS` reads its first page (its
 * latest 20 of its own) and summed up as it sums them; null when they could
 * not be read. A listing abroad the SEC lists nothing for files no SEC
 * reports at all, and a company from abroad with none names its home
 * market's insider reports as not covered either.
 */
async function loadForm4Report(market: MarketContext, listing: CliListing): Promise<Form4Report | null> {
  const { symbol, exchange } = listing.request;
  try {
    const { parsed, foreignPrivateIssuer, noFilings } = await loadParsedInsiderFilings(market.dataProvider, symbol, {
      limit: INSIDER_REPORT_FILINGS,
      exchange,
    });
    if (parsed.length > 0) {
      const filed = parsed.map(({ filing }) => new Date(filing.filingDate).getTime()).filter(Number.isFinite);
      return {
        status: "available",
        summary: buildInsiderSummary(parsed, Date.now(), parsed),
        lines: parsed.filter(({ transaction }) => transaction != null).length,
        filings: new Set(parsed.map(({ filing }) => filing.accessionNumber)).size,
        newestFiled: filed.length > 0 ? new Date(Math.max(...filed)).toISOString().slice(0, 10) : null,
        home: null,
      };
    }
    const status: Form4Insiders = noFilings && nonUsSecListingVenue(symbol, exchange) ? "no-sec-reports"
      : foreignPrivateIssuer ? "foreign-private-issuer" : "none";
    const home = await loadHomeInsiderReportsNote(market.dataProvider, listing.key, exchange, foreignPrivateIssuer);
    return { status, summary: null, lines: 0, filings: 0, newestFiled: null, home };
  } catch (error) {
    logFailure("cli.commands-market", "Read insider filings failed")(error);
    return null;
  }
}

/**
 * The insider lines under `insider`'s holders. A company's insiders file
 * Form 4, which 13F holder lists rarely name, so the report leads with
 * `fn INS`'s summary of the Form 4 filings and points to the transactions;
 * a company with none says why, in the words `fn INS` uses. The insider share
 * of the company follows when the holder data reports it.
 */
function insiderSummary(
  data: HolderData,
  listing: Pick<CliListing, "key">,
  identity: ListingIdentity,
  form4: Form4Report | null,
): string {
  const held = data.summary?.insidersPercentHeld;
  const share = held == null || !Number.isFinite(held)
    ? ""
    : `Insiders hold ${formatFractionPercentCell(held)} of shares outstanding.`;
  // The listing as the command read it (CAR:ASX), not the source's spelling of it (CAR.AX), which fn does not take.
  const transactions = form4?.status === "available"
    ? [
      ...form4.summary ? [form4.summary] : [],
      `${form4.lines} Form 4 ${form4.lines === 1 ? "line" : "lines"} in the latest ${form4.filings} ${form4.filings === 1 ? "filing" : "filings"}${form4.newestFiled ? `, newest filed ${form4.newestFiled}` : ""}: gloom fn INS ${listing.key}`,
    ].join("\n")
    : form4?.status === "no-sec-reports" ? [noSecReportsNotice(identity), form4.home].filter(Boolean).join(" ")
    : form4 ? insiderEmptyNotice(form4.status === "foreign-private-issuer", form4.home) : "";
  return [transactions, share].filter(Boolean).join("\n");
}

/** `holders --form 13d|13g|all`: the 13D/13G beneficial owners, joined by name to the 13F holders. */
async function printBeneficialOwners(
  listing: CliListing,
  market: MarketContext,
  form: Exclude<HolderForm, "13f">,
  history: boolean,
  ctx: Parameters<CliCommandDef["execute"]>[1],
) {
  const { symbol, exchange } = listing.request;
  // A listing outside the US sends its company to the lookup, which needs its quote first.
  const quotePromise = loadListingQuote(market.dataProvider, listing);
  const abroad = nonUsSecListingVenue(symbol, exchange) ? listingIdentity(listing, await quotePromise) : null;
  const request = { form: beneficialRouteForm(form), history, listing: { exchange, name: abroad?.name ?? undefined } };
  const [payload, holders, quote, financials] = await Promise.all([
    loadForListing(listing, market, ctx, () => fetchBeneficialOwners(symbol, request), undefined,
      { command: `holders --form ${form}${history ? " --history" : ""}`, noun: "beneficial owners", quote: quotePromise }),
    market.dataProvider.getHolders?.(symbol, exchange).catch(logFailure("cli.commands-market", "Read company holders failed", null)) ?? null,
    quotePromise,
    // Today's share count, which the filed percents are set against.
    market.dataProvider.getTickerFinancials(symbol, exchange).catch(logFailure("cli.commands-market", "Read company financials for holders failed", null)),
  ]);
  const identity = listingIdentity(listing, quote);
  const sharesOutstanding = classSharesToday(financials);
  const rows = buildBeneficialReportRows(payload, { history, holders, sharesOutstanding });
  const notices = beneficialCoverageNotices(payload.coverage);
  const sharesOutstandingAsOf = classSharesAsOf(financials);
  const legend = beneficialReportLegend(rows, sharesOutstanding, sharesOutstandingAsOf);
  ctx.printResult({
    data: rows,
    ...(notices.length ? { warnings: notices } : {}),
    metadata: {
      ...listingMetadata(identity),
      name: identity.name ?? (payload.companyName || null),
      cik: payload.cik || null,
      form,
      history,
      asOf: payload.asOf,
      coverage: payload.coverage,
      complete: beneficialListComplete(payload),
      sharesOutstanding,
      ...(sharesOutstandingAsOf ? { sharesOutstandingAsOf } : {}),
    },
  }, {
    heading: `${listingHeading(identity)}${cliStyles.muted(beneficialListFacts(payload, form, rows.length, history).map((fact) => `  ·  ${fact}`).join(""))}`,
    // Text draws each column as the HDS report does; CSV and JSON keep the raw values.
    textColumns: BENEFICIAL_REPORT_COLUMNS.map((column) => ({ ...column, format: column.textFormat ?? column.format })),
    // A foreign line's owners read from its company's home line say whose.
    ...(legend || payload.companyFrom ? { footnote: [legend, ...companyDataNotes(payload.companyFrom)].filter(Boolean).join("\n") } : {}),
    columns: [
      ...BENEFICIAL_REPORT_COLUMNS.map(({ key, header, align }) => ({ key, header, ...(align ? { align } : {}) })),
      { key: "otherPersons", header: "Other persons" },
      { key: "status", header: "Status" },
      { key: "filerCik", header: "Filer CIK" },
      { key: "accessionNumber", header: "Accession" },
      { key: "filingUrl", header: "URL" },
    ],
    empty: beneficialListUnreadable(payload)
      ? `13D/13G filings for ${listingTitle(identity)} are listed but could not be read.`
      // The SEC knows no company for a listing abroad that files there under no name of its own.
      : abroad && !payload.cik ? noSecReportsNotice(identity)
      : `No 13D/13G filings in the last 4 years for ${listingTitle(identity)}.`,
  });
}

/** Holder rows `holders` and `13f` print without `--limit`, as fn HDS does. */
const HOLDERS_DEFAULT_ROWS = 25;

async function runHolders(
  rawArgs: string[],
  ctx: Parameters<CliCommandDef["execute"]>[1],
  commandName: string,
  ownerTypes?: Set<string>,
) {
  const args = [...rawArgs];
  const exchangeOption = takeOption(args, "--exchange");
  const formOption = commandName === "holders" ? takeOption(args, "--form") : undefined;
  const history = commandName === "holders" && takeFlag(args, "--history");
  const raw = requireOneArg(args, `${commandName} <symbol>`, "symbol", ctx);
  const form = formOption == null ? "13f" : parseHolderForm(formOption);
  if (!form) ctx.fail(`Unknown form "${formOption}".`, `Use one of ${HOLDER_FORMS.join(", ")}.`);
  if (form === "13f" && history) ctx.fail("--history lists 13D/13G reports.", "Add --form 13d, 13g or all.");
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, exchangeOption, market, ctx);
    if (form !== "13f") return printBeneficialOwners(listing, market, form, history, ctx);
    const insiderCommand = commandName === "insider" && ownerTypes != null;
    const institutional = !ownerTypes?.has("insider");
    const venues = loadBareVenues(listing, market);
    // A US line's institutions are every 13F filer, from the SEC holder index as fn 13F lists them,
    // as many as the limit asks (HDS's 25 by default); elsewhere, or when the index cannot be read, the source's few.
    const indexTicker = institutional ? indexHolderTicker(listing.request.symbol, listing.request.exchange) : null;
    // --tail counts back from the end of the rows loaded, so it loads at least as many as it asks for.
    const tail = ctx.cliOptions.tail;
    const indexLimit = Math.min(ctx.cliOptions.limit ?? Math.max(tail ?? 0, HOLDERS_DEFAULT_ROWS), HOLDER_ROWS_MAX);
    const quoted = loadListingQuote(market.dataProvider, listing);
    const [source, quote, form4, index] = await Promise.all([
      loadForListing(
        listing, market, ctx,
        () => market.dataProvider.getHolders(listing.request.symbol, listing.request.exchange),
        (found) => found.holders.length === 0,
        { command: commandName, noun: "holder data", quote: quoted },
      ).catch(async (error: unknown) => {
        // A symbol whose company moved names its new symbol, as every command does.
        if (isMovedSymbolFailure(error)) throw error;
        // A fund has no ownership breakdown, and a listing may have no holders on record: say so
        // (and what reads a fund) rather than the source's NO_DATA.
        const none = await noHoldersAnswer(listing.key, listing.request.exchange, error, await quoted, apiClient);
        if (none) fail(none.message, none.details.join("\n") || undefined, NO_DATA_CODE);
        throw error;
      }),
      quoted,
      insiderCommand ? loadForm4Report(market, listing) : null,
      indexTicker ? loadIndexedHolders(indexTicker, indexLimit).catch(logFailure("cli.commands-market", "Read the 13F holder index failed", null)) : null,
    ]);
    const indexed = !!index?.rows.length && indexHolderTicker(listing.request.symbol, listing.request.exchange, source) != null;
    const data = indexed
      ? withIndexedHolders(source, indexTicker!, { ...index!, rows: index!.rows.slice(0, indexLimit) }, indexedHolderUnits(source, quote?.price))
      : source;
    const identity = listingIdentity(listing, quote);
    const choice = await listingChoiceNotes(listing, market, quote, venues);
    // A London line's values can be dollars from the 13F filings; the listing's currency is not their unit.
    const valueCurrency = holderValueCurrency(data, "USD")!;
    // The rows, their units and their order are HDS's, so `holders --csv` and `fn HDS --csv` agree.
    const rows = holderReportRows(data, { ownerTypes });
    const shownRows = windowRows(rows, ctx.cliOptions).rows;
    const shown = shownRows.length;
    const total = institutional ? data.summary?.institutionsCount ?? null : null;
    const reportDate = sharedReportDate(rows);
    const valueBasis = rows.length > 0 ? holderValueBasis(reportDate, data.valueBasis, valueCurrency) : null;
    const positionsBasis = rows.length > 0 ? nonUsHolderCaveat(identity.exchange || data.exchange, data.currency) : null;
    const shareBasisNote = holderShareBasisNote(data, rows);
    const markedRows = rows.some((row) => holderShareBasisMarker(row));
    // The heading names the listing; its unit, date and how much of the list follows on the same line.
    // One "as of" only when every row shown is of that date; each row carries its own.
    // An insider list the 13F filings name nobody in is not "none reported": the Form 4 summary under it says what insiders did.
    const form4Only = insiderCommand && rows.length === 0;
    const facts = form4Only ? [] : holderListFacts({
      currency: valueCurrency,
      listingCurrency: data.currency,
      period: holderListPeriod(shownRows, data.asOf),
      shown,
      reported: rows.length,
      total,
      ranked: !positionsBasis,
    });
    const unvaluedNote = unvaluedHoldersNote(shownRows);
    const columns = holderReportColumns(shownRows, valueCurrency);
    // Dated as HDS dates it: by the list's as-of; an insider report of Form 4 filings alone as INS dates it, by the newest.
    const freshness = form4Only
      ? rowsFreshness(form4?.newestFiled ? [{ filingDate: form4.newestFiled }] : [], { ...SEC_FILING_ROWS, basis: "Form 4 filings" })
      : rowsFreshness(shownRows, { ...SEC_FILINGS, basis: "13F filings" }, { asOf: data.asOf ?? null });
    // Named as fn HDS takes it, so the closing notes point to the same listing.
    const requested = exchangeOption && !raw.includes(":") ? `${raw}:${exchangeOption.toUpperCase()}` : raw;
    const { notices } = holderReportNotices({ data, requested, shown: shownRows, reported: rows.length, total, indexed });
    // The index's smallest filers are pages past what was loaded: --tail is the end of the loaded rows, not of every filer.
    const tailNote = indexed && tail != null && total != null && rows.length < total
      ? `--tail ${tail} is the last ${shown} of the largest ${rows.length} loaded, not the smallest of all ${total.toLocaleString("en-US")} holders.`
      : null;
    const partialNote = indexed ? indexedHoldersPartialNote(index, indexLimit) : null;
    const warnings = [...choice, ...(partialNote ? [partialNote] : []), ...(tailNote ? [tailNote] : [])];
    ctx.printResult({
      data: rows,
      ...(freshness ? { freshness } : {}),
      metadata: {
        ...listingMetadata(identity),
        summary: data.summary ?? null,
        currency: data.currency ?? null,
        valueCurrency,
        units: holderReportUnits(valueCurrency),
        asOf: data.asOf ?? null,
        // Each holder's latest period; several when the list mixes quarters.
        reportDates: holderReportDates(shownRows),
        shown,
        reported: rows.length,
        total,
        truncated: shown < (total ?? rows.length),
        valueBasis,
        positionsBasis,
        ...(insiderCommand ? {
          form4Insiders: form4?.status ?? null,
          // INS's summary of the latest Form 4 filings, as `fn INS` gives it in its metadata.
          form4: form4 ? { summary: form4.summary, lines: form4.lines, filings: form4.filings, newestFiled: form4.newestFiled, notCovered: form4.home } : null,
        } : {}),
      },
      ...(warnings.length > 0 ? { warnings } : {}),
    }, {
      heading: `${listingHeading(identity)}${cliStyles.muted(facts.map((fact) => `  ·  ${fact}`).join(""))}`,
      columns,
      textColumns: [
        { key: "ownerType", header: "Type" },
        { key: "name", header: "Holder" },
        { key: "reportDate", header: "Date" },
        { key: "shares", header: "Shares", align: "right", format: formatCountCell },
        // Marks the rows of a home line held as receipts; absent when no row is.
        ...(markedRows ? [{ key: "shareBasis", header: "Basis", value: (row: Record<string, unknown>) => holderShareBasisMarker(row) }] : []),
        {
          key: "value",
          header: moneyColumnHeader("Value", valueCurrency),
          align: "right",
          value: (row) => row.value == null ? "" : formatCompact(Number(row.value)),
        },
        // No stake on any row: the column is left out and the notes say why.
        ...(holderStakesReported(shownRows) ? [{
          key: "percentHeld",
          header: "% Held",
          align: "right" as const,
          format: (value: unknown) => isFiniteNumber(value) ? formatPercentHeld(value) : "",
        }] : []),
      ],
      // CSV and NDJSON are the HDS report's table and closing lines.
      tables: {
        tables: [exportRowsTable("Holders", columns, shownRows)],
        footer: reportFooterLines({ freshness, notes: notices }),
      },
      exportIdentity: { symbolOrSeries: listing.key },
      summary: () => [
        [valueBasis ? `Value = ${valueBasis}.` : "", positionsBasis ?? "", shareBasisNote ?? "", unvaluedNote ?? ""].filter(Boolean).join(" "),
        ...holderPercentBasisNotes(shownRows),
        insiderCommand ? insiderSummary(data, listing, identity, form4) : "",
      ].filter(Boolean).join("\n"),
      empty: `No holders reported for ${listingTitle(identity)}.`,
      // Holders read from the company's home line say whose; the SEC index's are the listing's own.
      ...(!indexed && data.companyFrom ? { footnote: companyDataNotes(data.companyFrom).join("\n") } : {}),
    });
  });
}

async function runAnalyst(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const exchangeOption = takeOption(args, "--exchange");
  const raw = requireOneArg(args, "analyst <symbol>", "symbol", ctx);
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, exchangeOption, market, ctx);
    const venues = loadBareVenues(listing, market);
    const quoted = loadListingQuote(market.dataProvider, listing);
    const [data, quote] = await Promise.all([
      loadForListing(
        // A listing no analyst covers loads as research with nothing in it, said below rather than failed.
        listing, market, ctx, () => loadAnalystResearch(market.dataProvider, listing.request.symbol, listing.request.exchange),
        undefined, { command: "analyst", noun: "analyst research", quote: quoted },
      ),
      quoted,
    ]);
    const identity = listingIdentity(listing, quote);
    const choice = await listingChoiceNotes(listing, market, quote, venues);
    const { upside, reference } = analystUpside(data, quote);
    ctx.printResult({
      data,
      metadata: {
        ...listingMetadata(identity),
        recommendationRating: data.recommendationRating,
        priceTarget: data.priceTarget,
        recommendations: data.recommendations,
        upside: upside ?? null,
        upsideReference: analystReferenceMetadata(reference),
      },
      freshness: rowsFreshness(analystRows(data), {
        ...REPORTED_DATA, basis: "analyst ratings", observedKey: "date", oldest: null,
        // When Gloom Cloud read the targets and the mix, which carry no date of their own.
        ...(data.fetchedAt ? { retrievedAt: data.fetchedAt } : {}),
      }, { stale: data.stale === true }),
      ...(choice.length > 0 ? { warnings: choice } : {}),
    }, {
      heading: listingHeading(identity),
      rows: analystRows,
      summary: (research) => hasAnalystCoverage(research) ? analystSummary(research, quote) : "",
      empty: noAnalystCoverageText(identity.symbol),
      rowNote: analystRowNote,
      columns: [
        { key: "date", header: "Date" },
        { key: "firm", header: "Firm" },
        { key: "action", header: "Action" },
        { key: "current", header: "Current" },
        { key: "target", header: "Target", align: "right" },
      ],
    });
  });
}

async function runEvents(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const exchangeOption = takeOption(args, "--exchange");
  // A central bank's name means the bank, not a listing that shares it; a venue still reaches the listing.
  const bank = exchangeOption ? null : centralBankEventsMessage(args.join(" "));
  if (bank) ctx.fail(bank);
  const raw = requireOneArg(args, "events <symbol>", "symbol", ctx);
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, exchangeOption, market, ctx);
    const venues = loadBareVenues(listing, market);
    // The earnings rows are resolved against the calendar `earnings` reads, so the next report is the same in both.
    const calendar = market.dataProvider.getEarningsCalendar?.([listing.key])
      .catch(logFailure("cli.commands-market", "Read the earnings calendar for events failed", [] as EarningsEvent[]));
    const quoted = loadListingQuote(market.dataProvider, listing);
    const [recorded, quote, events] = await Promise.all([
      loadForListing(
        listing, market, ctx, () => market.dataProvider.getCorporateActions(listing.request.symbol, listing.request.exchange),
        undefined, { command: "events", noun: "corporate events", quote: quoted },
      ),
      quoted,
      calendar,
    ]);
    const indianEtf = isIndianEtfListing(recorded.exchange || listing.request.exchange, recorded.name ?? quote?.name);
    const fund = indianEtf || classifyInstrumentType(quote?.instrumentType) === "fund";
    const data = fund ? fundCorporateActions(recorded, { uncertainEmptyPayouts: indianEtf })
      : withResolvedEarnings(recorded, calendarEventOf(events, listing.key), newYorkDay());
    const identity = listingIdentity(listing, quote);
    const choice = await listingChoiceNotes(listing, market, quote, venues);
    ctx.printResult({
      data: withPriceAdjustmentKinds({ ...data, earnings: data.earnings.map(earningsActionForReport) }),
      metadata: listingMetadata(identity),
      // Dated by when it was read, as EE and fn EVT date the same events: a row's
      // date is when the event happens, and the newest past one is no as-of.
      freshness: rowsFreshness([], { ...REPORTED_DATA, basis: "corporate actions", oldest: null }),
      warnings: [...choice, ...(data.coverage?.dividends === "unavailable" ? [INCOMPLETE_DISTRIBUTIONS] : [])],
    }, {
      heading: listingHeading(identity),
      rows: () => corporateActionRows(data),
      columns: [
        { key: "date", header: "Date" },
        { key: "type", header: "Type" },
        { key: "detail", header: "Detail" },
      ],
    });
  });
}

async function runOptions(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const leapsOptions = takeLeapsOptions(args);
  const expirationOption = takeExpirationOption(args);
  const { value: expiration, flag: expirationFlag } = expirationOption;
  if (expirationOption.both) ctx.fail("--expiry is --expiration; give one of them.", `Usage: gloom ${OPTIONS_USAGE}`);
  const exchangeOption = takeOption(args, "--exchange");
  // Contracts a corporate action adjusted (ETHA1) price another deliverable: listed only when asked for.
  const adjusted = takeFlag(args, "--adjusted");
  if (adjusted && leapsOptions.leaps) ctx.fail("--adjusted lists one chain's adjusted contracts; it does not apply with --leaps.", `Usage: gloom ${OPTIONS_USAGE}`);
  if (leapsOptions.leaps) {
    // With --leaps, --expiration is a window of one expiry.
    const criteria = parseLeapsCriteria({ ...leapsOptions.raw, ...expirationOption.given ? { "--expiration": expiration ?? "" } : {} });
    if ("error" in criteria) ctx.fail(criteria.error, `Usage: gloom ${LEAPS_USAGE}`);
    const entries = normalizeSymbols(args);
    if (entries.length === 0) ctx.fail("--leaps needs at least one symbol.", `Usage: gloom ${LEAPS_USAGE}`);
    await withMarketData(ctx, async (market) => runLeapsScreen(await readSymbols(entries, market.dataProvider), exchangeOption, criteria, market, ctx));
    return;
  }
  if (leapsOptions.given.length > 0) {
    ctx.fail(`${leapsOptions.given.join(", ")} only ${leapsOptions.given.length > 1 ? "apply" : "applies"} with --leaps.`, `Usage: gloom ${LEAPS_USAGE}`);
  }
  // ^GSPC's options are SPX's: its chain is read as the index's own.
  const raw = optionsChainSymbol(requireOneArg(args, OPTIONS_USAGE, "symbol", ctx));
  let expirationDate: number | undefined;
  if (expirationOption.given) {
    const parsed = expiration == null ? null : parseOptionExpiration(expiration);
    if (parsed == null) {
      ctx.fail(
        expiration == null ? `${expirationFlag} needs a date.` : `Invalid ${expirationFlag} "${expiration}".`,
        `Use ${OPTION_EXPIRATION_FORMAT}.${expiration == null ? "" : expirationHint(expiration)}\nUsage: gloom ${OPTIONS_USAGE}`,
      );
    }
    expirationDate = parsed;
  }
  await withMarketData(ctx, async (market) => {
    const listing = await requireCliListing(raw, exchangeOption, market, ctx, { venueSuffix: true, qualifyBareAbroad: true });
    const refusal = optionsListingCoverageTitle(listing.key);
    if (refusal) ctx.fail(refusal, optionsUnavailableDetails(listing.key, (symbol) => `gloom options ${symbol}`));
    const { symbol, exchange } = listing.request;
    const refresh = ctx.cliOptions.refresh;
    const venues = loadBareVenues(listing, market);
    const quotePromise = loadListingQuote(market.dataProvider, listing);
    const fate = listingFateLoader(listing, market, quotePromise, { successor: true });
    const inputsPromise = loadOptionModelInputs(market.dataProvider, listing, quotePromise, refresh);
    const now = Date.now();
    // Expiries close on the listing's clock: a coin's options (Deribit) settle at 08:00 UTC on any day.
    const expiryVenue = optionExpiryVenue(symbol, exchange);
    const readChain = async (expiry: number | undefined) => {
      // The adjusted contracts are their own request, never the standard chain's cached one.
      if (adjusted) {
        return { result: undefined, chain: await market.dataProvider.getOptionsChain(symbol, exchange, expiry, {
          cacheMode: refresh ? "refresh" : "default", adjustedOptions: true,
        }) };
      }
      // A command answers once, so it asks the service as a quote does; the chain saved earlier stands in only when
      // the request fails, and the closing line then says when it was saved.
      const cached = await market.dataProvider.getCachedQuery?.("getOptionsChain", [symbol, exchange, expiry, undefined])
        .load({ force: true });
      return {
        result: cached,
        chain: cached?.value ?? await market.dataProvider.getOptionsChain(symbol, exchange, expiry, {
          cacheMode: refresh ? "refresh" : "default",
        }),
      };
    };
    // An expiry whose last session has closed has no chain to show: it says so, and names the nearest live one.
    if (expirationDate != null && !isLiveOptionExpiry(expirationDate, now, expiryVenue)) {
      const listed = await readChain(undefined).then(({ chain }) => chain.expirationDates,
        logFailure("cli-market", "Read available option expirations failed", []));
      ctx.fail(`expiry ${expiryIsoDate(expirationDate)} for ${listing.key} `
        + expiredExpiryText(expirationDate, listed, now, { exchange: expiryVenue, flag: expirationFlag.slice(2) }),
      `Run gloom options ${listing.key} to list the live expiries.`);
    }
    const { result, chain: read } = await loadForListing(listing, market, ctx, async () => {
      const first = await readChain(expirationDate);
      // A source can still default to the expiry that lapsed at Friday's close; the nearest live one is shown instead.
      const live = expirationDate == null ? liveDefaultExpiry(first.chain, now, expiryVenue) : undefined;
      if (live === null) return { ...first, chain: { ...first.chain, calls: [], puts: [] } };
      if (live == null) return first;
      // The default's list stays the catalogue: a dated chain can list fewer expiries.
      const shown = await readChain(live);
      return { ...shown, chain: { ...shown.chain,
        expirationDates: [...new Set([...first.chain.expirationDates, ...shown.chain.expirationDates])].sort((a, b) => a - b) } };
    }, undefined, { command: "options", noun: "options chain", fate }).catch((error: unknown) => {
      if (!isOptionsUnavailableError(error)) throw error;
      // A coin other than BTC and ETH: say which coins have options, and the bitcoin-linked listings.
      if (isCoinWithoutOptions(listing.key)) return ctx.fail(optionsUnavailableTitle(listing.key), coinOptionsAlternativesText("options"));
      // A future, commodity or FX pair with no chain of its own: name the listed fund whose options stand in.
      // A name read as a fund or an index asks about the company's stock it means, whose options are listed.
      const meant = meantQuestion(listing);
      return ctx.fail(meant ? `${optionsUnavailableTitle(listing.key)} ${meant}` : optionsUnavailableTitle(listing.key),
        optionsUnavailableDetails(listing.key, (symbol) => `gloom options ${symbol}`));
    });
    const loaded = withLiveExpiryList(read, now, expiryVenue);
    const inputs = await inputsPromise;
    if (expirationDate != null && !chainHasExpiry(loaded, expirationDate)) {
      // An unlisted date comes back as an empty chain; its own list of expiries, else the default chain's, says what to pick.
      const listed = loaded.expirationDates.length > 0 ? loaded.expirationDates : await market.dataProvider
        .getOptionsChain(symbol, exchange, undefined, { cacheMode: "default" })
        .then((fallback) => liveOptionExpiries(fallback.expirationDates, now, expiryVenue),
          logFailure("cli-market", "Read available option expirations failed", []));
      const miss = missingExpiryMessage(listing.key, expirationDate, listed);
      ctx.fail(miss.message, miss.details);
    }
    const quote = await quotePromise;
    const identity = listingIdentity(listing, quote);
    // IV and delta are valued at one spot and instant, named under the table and on every exported row. Adjusted
    // contracts deliver something other than 100 shares, so the spot values none of them.
    const { chain, spot: modelSpot } = adjusted ? { chain: loaded, spot: null }
      : valueChainAtModelSpot(loaded, inputs, Date.now(), identity.exchange);
    const snapshot = optionSnapshotFreshness(chain, now, expiryVenue, result?.refreshError != null);
    const basis: OptionsChainBasis = { spot: modelSpot, dividendYield: inputs.dividendYield ?? null,
      openInterest: await loadOptionsChainOpenInterest(symbol, chain), ivFilled: chainHasFilledIv(chain),
      ivUnsolved: !!modelSpot && [...chain.calls, ...chain.puts].length > 0 && !chainHasSolvedIv(chain),
      volumeSession: optionQuoteSession(chain, identity.exchange || undefined), staleSnapshot: snapshot.status === "stale" };
    const basisFields = optionsBasisFields(basis);
    const currency = [...chain.calls, ...chain.puts].find((contract) => contract.currency?.trim())?.currency.trim().toUpperCase()
      ?? quote?.currency ?? null;
    // A failed refresh falls back to the stored chain, which can be days old. One that could not get through
    // (offline, a timeout) is a saved copy the closing line dates; any other failure is said here.
    const refreshWarning = result?.refreshError == null || isTransientFailure(result.refreshError) ? null
      : `Options refresh failed; showing the chain stored ${new Date(result.fetchedAt).toISOString()}`
        + (chain.asOf ? ` (last trade ${chain.asOf})` : "");
    // A venue that marks its contracts (Deribit) states IV and greeks without a quote.
    const marked = isMarkedChain(chain);
    const coin = chainCoinCurrency(chain);
    const modelWarning = !marked && !adjusted && inputs.spot == null && (chain.calls.length > 0 || chain.puts.length > 0)
      ? `IV and delta need a current ${listing.key} quote; those columns are blank`
      : null;
    const listed = chain.expirationDates.length > 0 || chain.calls.length > 0 || chain.puts.length > 0;
    const warnings = [
      // FB's chain is the fund listed there now; a listing that stopped trading has none.
      ...listingFateNotes(await fate(), { served: listed }),
      ...await listingChoiceNotes(listing, market, quote, venues),
      ...[refreshWarning, modelWarning].filter((warning): warning is string => warning != null),
    ];
    // Dated by the chain's last trade; a chain that failed to refresh is the stored one, stale.
    const freshness = rowsFreshness([], snapshot);
    const contractCount = chain.calls.length + chain.puts.length;
    const contractExpiries = new Set([...chain.calls, ...chain.puts].map((contract) => contract.expiration));
    const expiry = expirationDate ?? (contractExpiries.size === 1 ? contractExpiries.values().next().value : undefined);
    const expiryFacts = expiry == null ? null : optionExpiryFacts(expiry, now, expiryVenue);
    ctx.printResult({
      data: optionsChainExport(chain),
      metadata: {
        ...listingMetadata(identity),
        expirations: chain.expirationDates,
        expiry: expiryFacts,
        snapshot,
        currency,
        interval: OPTIONS_EXPORT_INTERVAL,
        units: { iv: "annualized decimal", delta: "decimal per 1.00 move in the underlying" },
        // What each contract's `iv` and `impliedVolatility` are, so neither is read as the other.
        fields: marked ? MARKED_OPTION_FIELDS : OPTION_VOLATILITY_FIELDS,
        // What `iv` and `delta` on each contract are valued from; the provider's own impliedVolatility is left as sent.
        model: marked
          ? { venue: chain.venue ?? null, marks: "venue", rate: chain.rate ?? 0, basis: "the expiry's forward", coin }
          : {
            spot: basisFields.spot, spotBasis: basisFields.spotBasis, spotAsOf: basisFields.spotAsOf,
            valuationTime: modelSpot ? new Date(modelSpot.valuationTime).toISOString() : null,
            dividendYield: inputs.dividendYield ?? null, rate: OPTION_MODEL_RATE,
          },
        volume: { session: basisFields.volumeSession },
        openInterest: { asOf: basisFields.openInterestAsOf, listedAsOf: basis.openInterest?.listedDate ?? null,
          compared: basis.openInterest?.compared ?? 0, matched: basis.openInterest?.matched ?? 0 },
      },
      ...(warnings.length > 0 ? { warnings } : {}),
      freshness,
    }, {
      // Options a venue other than the US exchanges lists (Deribit's) are headed by that venue, not the coin's board.
      heading: chain.venue ? `${cliStyles.bold(identity.name || identity.symbol)}${cliStyles.muted(`  ·  ${chain.venue}`)}` : listingHeading(identity),
      rows: (data) => optionRows(data).map((row) => ({ ...row, ...basisFields })),
      // Choosing an expiry needs the list; once one is chosen the table is that expiry.
      summary: (data) => [expiryFacts && expiry != null ? `Expiry ${expiryFacts.date} (${optionExpiryClock(expiry, now, expiryVenue, modelSpot?.valuationTime)})` : "",
        expirationDate == null ? formatExpiryList(data.expirationDates) : ""].filter(Boolean).join("\n"),
      empty: adjusted ? `No adjusted option contracts for ${listingTitle(identity)} on this expiry.` : `No option contracts for ${listingTitle(identity)}.`,
      ...(contractCount > 0 ? { footnote: optionsBasisFootnote(basis, chain) } : {}),
      exportIdentity: { symbolOrSeries: listing.key, currencyOrUnit: currency, interval: OPTIONS_EXPORT_INTERVAL },
      // Exports state each decimal's unit in its header and end every row with the spot and dates it is as of.
      columns: [
        { key: "side", header: "Side" },
        { key: "contract", header: "Contract" },
        { key: "expiration", header: "Expiry" },
        { key: "strike", header: "Strike" },
        { key: "last", header: "Last" },
        { key: "bid", header: "Bid" },
        { key: "ask", header: "Ask" },
        { key: "iv", header: "IV (annualized decimal)" },
        { key: "ivSource", header: "IV source" },
        { key: "delta", header: "Delta (decimal)" },
        { key: "volume", header: "Vol" },
        { key: "openInterest", header: "OI" },
        { key: "quoteStale", header: "Quote stale" },
        ...(adjusted ? [{ key: "deliverable", header: "Deliverable" }] : []),
        { key: "spot", header: "Spot" },
        { key: "spotBasis", header: "Spot basis" },
        { key: "spotAsOf", header: "Spot as of" },
        { key: "volumeSession", header: "Vol session" },
        { key: "openInterestAsOf", header: "OI as of" },
        { key: "chainAsOf", header: "Chain as of" },
        // A venue's marks and its coin prices (Deribit's BTC and ETH options).
        ...(marked ? [
          { key: "mark", header: "Mark (USD)" }, { key: "gamma", header: "Gamma (per 1.00)" },
          { key: "vega", header: "Vega (USD per vol point)" }, { key: "theta", header: "Theta (USD per day)" },
          { key: "forward", header: "Forward" }, { key: "expiresAt", header: "Settles" },
        ] : []),
        ...(coin ? [
          { key: "coinBid", header: `Bid (${coin})` }, { key: "coinAsk", header: `Ask (${coin})` },
          { key: "coinMark", header: `Mark (${coin})` }, { key: "coinLast", header: `Last (${coin})` },
        ] : []),
      ],
      // A coin's options are quoted in the coin: its bid, ask and mark, then the mark in dollars and the venue's greeks.
      textColumns: coin ? [
        { key: "side", header: "Side" },
        { key: "contract", header: "Contract", shrink: false },
        { key: "strike", header: "Strike", align: "right" },
        { key: "coinBid", header: `Bid ${coin}`, align: "right", format: formatCoinPremiumCell },
        { key: "coinAsk", header: `Ask ${coin}`, align: "right", format: formatCoinPremiumCell },
        { key: "coinMark", header: `Mark ${coin}`, align: "right", format: formatCoinPremiumCell },
        { key: "mark", header: "Mark $", align: "right", format: formatOptionDollarCell },
        { key: "iv", header: "IV", align: "right", format: (value, row) => formatOptionIvCell(value, row) },
        { key: "delta", header: "Delta", align: "right", format: formatOptionDeltaCell },
        { key: "gamma", header: "Gamma", align: "right", format: formatOptionGammaCell, optional: true, dropPriority: 3 },
        { key: "vega", header: "Vega $", align: "right", format: formatOptionDollarCell, optional: true, dropPriority: 2 },
        { key: "theta", header: "Theta $", align: "right", format: formatOptionDollarCell, optional: true, dropPriority: 2 },
        { key: "volume", header: "Vol", align: "right", format: formatCountCell, optional: true, dropPriority: 1 },
        { key: "openInterest", header: "OI", align: "right", format: formatCountCell, optional: true, dropPriority: 1 },
      ] : [
        { key: "side", header: "Side" },
        { key: "contract", header: "Contract", shrink: false },
        // The contract symbol already carries the date, so this goes first when the table is narrow.
        { key: "expiration", header: "Expiry", optional: true, dropPriority: 2 },
        { key: "strike", header: "Strike", align: "right" },
        { key: "last", header: "Last", align: "right", format: formatOptionLastCell },
        { key: "bid", header: "Bid", align: "right", format: (_value, row) => formatOptionQuoteCell(row, "bid") },
        { key: "ask", header: "Ask", align: "right", format: (_value, row) => formatOptionQuoteCell(row, "ask") },
        { key: "iv", header: "IV", align: "right", format: (value, row) => formatOptionIvCell(value, row) },
        { key: "delta", header: "Delta", align: "right", format: formatOptionDeltaCell },
        { key: "volume", header: "Vol", align: "right", format: formatCountCell, optional: true, dropPriority: 1 },
        { key: "openInterest", header: "OI", align: "right", format: formatCountCell, optional: true, dropPriority: 1 },
        ...(adjusted ? [{ key: "deliverable", header: "Deliverable", format: (value: unknown) => typeof value === "string" ? value : "not stated" }] : []),
      ],
    });
  });
}

/** What an options chain export's `interval` says: one quote snapshot, not bars. */
const OPTIONS_EXPORT_INTERVAL = "snapshot";

/** Saturday or Sunday, for a YYYY-MM-DD day. */
function isWeekendDay(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/**
 * `fx --date`: a past day as YYYY-MM-DD, or today on a weekend, which reads the
 * Friday close; a weekday's close is not in yet, so today is refused then, as
 * is a day ahead.
 */
function readFxDate(value: string, ctx: Parameters<CliCommandDef["execute"]>[1]): string {
  let date: string;
  try {
    date = isoDateOption(value, "date");
  } catch (error) {
    return ctx.fail(error instanceof Error ? error.message : String(error));
  }
  if (!date) return ctx.fail("--date takes a day, such as --date 2026-09-02.");
  const today = isoDateToday();
  // A weekend has no close of its own, so today's, on a Saturday or a Sunday, is the Friday close, which is final.
  if (date > today || (date === today && !isWeekendDay(date))) {
    return ctx.fail(`${date} has no daily close yet: --date takes a day before today (${today} UTC), or today on a weekend.`, "Without --date, fx gives the latest rate.");
  }
  return date;
}

/**
 * What the source line says of a day's FX closes: when they were taken, on
 * the UTC clock and New York's (`daily FX close at 21:00 UTC, 17:00 ET`),
 * when the service says, as for the days it sums from hourly bars. An older
 * day is its source's own day bar, whose cutoff the source does not state
 * and which moves with it (21:00 UTC one season, 20:00 UTC another), so the
 * line says that rather than a time.
 */
function fxCloseBasis(closedAt: ReadonlyArray<string | undefined>): string {
  if (closedAt.length === 0) return "daily FX close";
  if (closedAt.some((at) => !at)) return "daily FX close: the source's day bar, no cutoff time published";
  const clock = (at: string) => {
    const time = Date.parse(at);
    const newYork = zonedDateTimeParts(time, "America/New_York");
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${new Date(time).toISOString().slice(11, 16)} UTC, ${pad(newYork.hour)}:${pad(newYork.minute)} ET`;
  };
  return `daily FX close at ${[...new Set(closedAt.map((at) => clock(at!)))].join(" and ")}`;
}

/**
 * `fx <pair> --date <day>`: the rate at that day's daily FX closes, read as
 * a position's purchase-date cost reads them (`fxCloseOnDate`): each
 * currency's USD pair at its close of the day, or of the last trading day
 * before it, which the answer then says, crossed through USD as the latest
 * rate is.
 */
async function runFxOnDate(
  parsed: Exclude<ReturnType<typeof parseFxArgs>, { error: string }>,
  date: string,
  args: readonly string[],
  market: MarketContext,
  ctx: Parameters<CliCommandDef["execute"]>[1],
) {
  const { request, amount, toUsdByDefault } = parsed;
  const { currency, baseCurrency } = request;
  const history = market.fxHistory ?? apiClient;
  const codes = [...new Set([currency, baseCurrency].filter((code) => code !== "USD"))];
  const legs = new Map<string, FxCloseReading>([["USD", { rate: 1, date }]]);
  if (currency !== baseCurrency) {
    for (const code of codes) {
      const leg = dailyFxLeg(code);
      if (!leg) return ctx.fail(`${code} has no daily FX closes to read a rate for ${date} from.`);
      let reading: FxCloseReading | null;
      try {
        reading = await fxCloseOnDate(leg, date, history);
      } catch (error) {
        return ctx.fail(`The daily ${code} FX closes could not be read.`, error instanceof Error ? error.message : String(error));
      }
      if (!reading) {
        return ctx.fail(`No ${leg.invert ? `USD/${code}` : `${code}/USD`} daily close in the week up to ${date}.`,
          "Without --date, fx gives the latest rate.");
      }
      legs.set(code, reading);
    }
  }
  const from = legs.get(currency), into = legs.get(baseCurrency);
  // Converted at the closes as sent, never at a rounded rate; the line names each close it used.
  const rate = currency === baseCurrency ? 1 : crossRate(from?.rate, into?.rate);
  const closes: FxQuotedFigure[] = codes.flatMap((code) => {
    const leg = dailyFxLeg(code), close = legs.get(code)?.close;
    return leg && close != null ? [{ pair: leg.invert ? `USD/${code}` : `${code}/USD`, figure: close }] : [];
  });
  const rateLine = closes.length > 1
    ? `${describeFxRate(request, rate)}  ·  ${describeFxLegs(closes)}`
    : describeFxRate(request, rate, closes[0]);
  // A cross is as old as its older close; a weekend or holiday reads the trading day before it.
  const closeDate = [...legs.values()].map((leg) => leg.date).sort()[0]!;
  // When the closes were taken (17:00 New York), or that the source does not say: a central bank's fixing is another time.
  const basis = fxCloseBasis(codes.map((code) => legs.get(code)?.closedAt));
  // A minor unit (ZAc) is converted at its fraction of the major currency's close; the row is in the unit typed.
  const unitRate = fxUnitRate(request, rate);
  const converted = amount == null ? null : amount * unitRate;
  const row = {
    ...fxRowSides(request, rate), rate: unitRate, asOf: closeDate, stale: false, inverse: 1 / unitRate, date,
    ...(amount == null ? {} : { amount, converted }),
  };
  const warnings = [
    ...request.readAs ?? [],
    ...closeDate < date ? [[...legs.values()].some((leg) => leg.copiedClose === date)
      // The source repeated the day's open as its close and nothing rebuilt it: no close of that day is known.
      ? `No daily close on ${date}: the source repeated that day's open as its close. This is the close of ${closeDate}, the trading day before it.`
      : `No daily close on ${date}, a weekend or market holiday: this is the close of ${closeDate}, the trading day before it.`] : [],
    ...fxDefaultUsdWarning(toUsdByDefault && amount != null, fxSideCode(request, "currency"), args[0]!.trim(), ` --date ${date}`),
  ];
  ctx.printResult({
    data: [row],
    // A past close is what was asked for, never stale.
    freshness: rowsFreshness([], { status: "not-a-feed", basis, asOf: closeDate }),
    warnings: warnings.length > 0 ? warnings : undefined,
  }, {
    text: () => amount == null && !request.units ? rateLine : `${describeFxConversion(request, amount ?? 1, rate)}\n${rateLine}`,
    exportIdentity: { symbolOrSeries: row.pair, currencyOrUnit: `${row.baseCurrency} per ${row.currency}`, interval: "1day" },
    columns: fxSpotColumns({ historical: true, hasAmount: amount != null }),
  });
}

function fxDefaultUsdWarning(enabled: boolean | undefined, code: string, rawAmount: string, extra = "", forward = false): string[] {
  if (!enabled) return [];
  return [forward
    ? `No second currency given, so ${code} is priced against USD; for another, write fx ${rawAmount} ${code}/<to>${extra}.`
    : `No target currency given, so ${code} is converted to USD; for another, write fx ${rawAmount} ${code}/<to>${extra}.`];
}

function fxSpotColumns({ historical = false, hasMove = false, hasAmount = false }): CliResultColumn<Record<string, unknown>>[] {
  return [
    { key: "currency", header: "Currency" },
    { key: "baseCurrency", header: "Base" },
    { key: "rate", header: "Rate", align: "right" },
    ...(historical ? [{ key: "date", header: "Date" }, { key: "asOf", header: "Close" }] : [{ key: "asOf", header: "As Of" }]),
    { key: "stale", header: "Stale" },
    { key: "pair", header: "Pair" },
    { key: "inverse", header: "Inverse", align: "right" },
    ...(hasMove ? [
      { key: "changePercent", header: "Chg %", align: "right" as const },
      { key: "previousClose", header: "Previous close", align: "right" as const },
    ] : []),
    ...(hasAmount ? [
      { key: "amount", header: "Amount", align: "right" as const },
      { key: "converted", header: "Converted", align: "right" as const },
    ] : []),
  ];
}

/**
 * The sides of an `fx` row as typed: a minor unit's code (ZAc/USD) where one
 * was, with the major pair its rate is read from beside it.
 */
function fxRowSides(request: FxRequest, majorRate: number) {
  const currency = fxSideCode(request, "currency"), baseCurrency = fxSideCode(request, "baseCurrency");
  return {
    currency, baseCurrency, pair: `${currency}/${baseCurrency}`,
    ...request.units ? { majorPair: `${request.currency}/${request.baseCurrency}`, majorRate } : {},
  };
}

/**
 * What one unit of `quote` (a forward's quote currency) is worth in the
 * reader's currency at spot, to show a carry in it: 1 when they are the same,
 * the forward's own spot inverted when the reader's is the pair's base,
 * otherwise the pair's own quote. Null when no conversion is needed; the
 * sentence saying why it is missing when no quote came back.
 */
async function carryInCurrency(
  quote: string,
  reader: string,
  base: string,
  spot: number,
  market: MarketContext,
  forceRefresh: boolean | undefined,
): Promise<{ rate: number; text: string } | { missing: string } | null> {
  if (reader === quote) return null;
  const marketText = (rate: number) => {
    const quoted = quotedFxPair(quote, reader, rate);
    return `${quoted.pair} ${quoted.rate.toFixed(fxRateDigits(quoted.pair.slice(4), quoted.rate))}`;
  };
  if (reader === base) return { rate: 1 / spot, text: marketText(1 / spot) };
  // A failed read is said in the carry's warning, with the reason it gave; the forward itself stands.
  const read = await readFxQuoteRate(quote, reader, (targets, options) => market.dataProvider.getQuotesBatch(targets, options),
    { forceRefresh: forceRefresh === true }).catch((error: unknown) => ({ failed: errorMessage(error) }));
  if (read && "rate" in read) return { rate: read.rate, text: marketText(read.rate) };
  const reason = read && "failed" in read && read.failed ? ` (${read.failed})` : "";
  return { missing: `The carry is not shown in ${reader}, your base currency: no ${quote}/${reader} rate came back${reason}.` };
}

/**
 * `USD/MXN -0.68% on the day (previous close 18.75924)`: the move of the pair
 * as markets quote it, as `quote` gives it, whichever way round it was asked.
 */
function describeFxMove(currency: string, baseCurrency: string, rate: number, move: { percent: number; previousRate: number }): string {
  const now = quotedFxPair(currency, baseCurrency, rate);
  const before = quotedFxPair(currency, baseCurrency, move.previousRate);
  const percent = (now.rate / before.rate - 1) * 100;
  return `${now.pair} ${formatSignedPercent(percent, 2)} on the day (previous close ${before.rate.toFixed(fxRateDigits(before.pair.slice(4), before.rate))})`;
}

async function runFx(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const dateOption = takeOption(args, "--date");
  const { given: forwardAsked, value: forwardOption } = takeFlagOption(args, "--forward");
  // `fx USD/BRL --forward` and `fx --forward USD/BRL` name no tenor: say what --forward takes, never print spot alone
  // or the bare usage line.
  if (forwardAsked && (!forwardOption?.trim() || (args.length === 0 && !/^\s*\d/.test(forwardOption)))) {
    const pair = args.length ? args.join(" ") : forwardOption?.trim() || "<base>/<quote>";
    ctx.fail("--forward takes a tenor: 30d, 2w, 3m, up to 1y.", `For the 3-month forward: gloom fx ${pair} --forward 3m`);
  }
  if (args.length === 0) ctx.fail(`Usage: gloom ${FX_USAGE}`);
  // A forward is implied from today's spot and the latest short rates, which are all Gloom Cloud serves.
  if (dateOption != null && forwardOption != null) {
    ctx.fail(
      "fx --forward does not take --date: the forward is implied from today's spot and the latest short rates, and past short rates are not served.",
      `For that day's close: gloom fx ${args.join(" ")} --date ${dateOption}. For today's forward, drop --date.`,
    );
  }
  const date = dateOption == null ? null : readFxDate(dateOption, ctx);
  const tenor = forwardOption == null ? null : parseForwardTenor(forwardOption);
  if (tenor && "error" in tenor) ctx.fail(tenor.error, `Usage: gloom ${FX_FORWARD_USAGE}`);
  await withMarketData(ctx, async (market) => {
    const parsed = parseFxArgs(args, market.config.baseCurrency);
    if ("error" in parsed) return ctx.fail(parsed.error, `Usage: gloom ${forwardOption == null ? FX_USAGE : FX_FORWARD_USAGE}`);
    if (date) return runFxOnDate(parsed, date, args, market, ctx);
    const { request, amount, toUsdByDefault } = parsed;
    const { currency, baseCurrency } = request;
    const pair = `${currency}/${baseCurrency}`;
    // A forward is a pair of currencies; pence or cents have none of their own.
    if (tenor && request.units) {
      const typed = `${fxSideCode(request, "currency")}/${fxSideCode(request, "baseCurrency")}`;
      ctx.fail(`Forwards are on currencies, not their minor units: ${typed} is quoted as ${pair}.`, `gloom fx ${pair} --forward ${forwardOption}`);
    }
    if (tenor && currency === baseCurrency) ctx.fail(`${pair} has no forward: both sides are ${currency}.`, `Usage: gloom ${FX_FORWARD_USAGE}`);
    // A carry is on an amount held: zero or less holds nothing, and a sign would turn who earns it around.
    if (tenor && amount != null && !(amount > 0)) {
      ctx.fail(`The carry is on an amount above zero; ${args[0]!.trim()} is not.`,
        `For the forward alone, drop the amount: gloom fx ${pair} --forward ${forwardOption}.`);
    }
    // The short rates are read alongside spot. A failed read is held as a value, not left to reject
    // unobserved while spot loads, and is raised where the forward needs the rates.
    const shortRates = tenor && !("error" in tenor) ? apiClient.getCloudShortRates().then(
      (payload) => ({ payload }),
      (error: unknown) => ({ error: unavailableOnServer(error, "Forwards are not available from Gloom Cloud yet: it serves no short rates.") }),
    ) : null;
    // A yen pair's rate names Japan's latest intervention in it; a conversion is about the amount, not the pair.
    const interventionPair = amount == null && !tenor && currency !== baseCurrency && (currency === "JPY" || baseCurrency === "JPY")
      ? { base: currency, quote: baseCurrency } : null;
    const interventions = loadInterventionsFor(interventionPair, market);
    // The pair's own quote, as `quote` and the FX board read it; a pair with none is crossed through the dollar.
    const now = Date.now();
    const read = await readFxQuoteRate(currency, baseCurrency, (targets, options) => market.dataProvider.getQuotesBatch(targets, options),
      { forceRefresh: ctx.cliOptions.refresh, now });
    if (read && "missing" in read) {
      // A reason the data service gave for a missing quote (spot gold is not quoted) says more than the generic line;
      // a symbol that names nothing (USDXYZ=X) or a source with nothing to say (No quote provider available) does not.
      const reason = read.errors.map((error) => providerMissReason(error)
        ?? (typeof error === "string" && !/^(?:Not a ticker|No quote provider)\b|unavailable/i.test(error) ? error : undefined)).find(Boolean);
      if (reason) ctx.fail(reason);
      ctx.fail(
        `Exchange rate unavailable for ${read.missing.join(" and ")}.`,
        `No quote came back for ${fxPairListing(currency, baseCurrency).symbol}${currency !== "USD" && baseCurrency !== "USD" ? " or the dollar pairs it crosses from" : ""}. Check the ISO code.`,
      );
    }
    const quoted = read && !("missing" in read) ? read : null;
    // A conversion uses the quote as sent (or the cross of the dollar pairs as sent), never a rounded rate,
    // and the rate line prints each figure it used.
    const rate = quoted ? quoted.rate : 1;
    const observation = quoted ? fxQuoteRateObservation(quoted, now) : null;
    const asOf = observation && Number.isFinite(observation.updatedAt) ? new Date(observation.updatedAt).toISOString() : null;
    // A rate older than its feed's delay is stale, as `quote` says of the same quote.
    const stale = observation?.stale === true;
    // A minor unit (ZAc) is converted at its fraction of the major currency's rate; the row is in the unit typed.
    const unitRate = fxUnitRate(request, rate);
    const converted = amount == null ? null : amount * unitRate;
    // The day's move, as `quote` gives the pair's: against the previous daily close.
    const move = quoted ? fxQuoteRateMove(quoted) : null;
    const row = {
      ...fxRowSides(request, rate), rate: unitRate, asOf, stale, inverse: 1 / unitRate,
      ...(move ? { changePercent: move.percent, previousClose: move.previousRate } : {}),
      ...(quoted ? { quotes: quoted.quotes.map(({ symbol }) => symbol), ...(quoted.viaUsd ? { via: "USD" } : {}) } : {}),
      ...(quoted?.derivedFrom ? { derived: true, derivedFrom: quoted.derivedFrom } : {}),
      ...(amount == null ? {} : { amount, converted }),
    };
    // The closing line is the quote's own, as `quote` prints it: its time, and stale once older than the feed's delay.
    const freshness = observation ? rowsFreshness([observation], undefined, undefined, now) : undefined;
    // A rate that is its pair's bar says which bar, and a stale one why it stands; --refresh says when it found nothing newer.
    const rateNotes = (quoted?.quotes ?? []).flatMap(({ symbol, quote }) => [
      ...quoteBarNotes(symbol, quote, now),
      ...ctx.cliOptions.refresh && !quote.staleReason && isQuoteStaleForCurrentSession(quote, now)
        ? [`${symbol}: --refresh found no newer quote than ${formatUtcDayTime({ time: quote.lastUpdated, dateOnly: false }, now)} UTC.`] : [],
    ]);
    if (tenor && shortRates && !("error" in tenor)) {
      const read = await shortRates;
      if ("error" in read) throw read.error;
      const { rates } = read.payload;
      // BASE/QUOTE: the forward needs the rate of each; a missing one is named, never filled in.
      const base = shortRateFor(currency, rates);
      const quote = shortRateFor(baseCurrency, rates);
      const missing = [base, quote].flatMap((lookup) => "error" in lookup ? [lookup.error] : []);
      if ("error" in base || "error" in quote) {
        return ctx.fail(`No ${tenor.label} forward for ${pair}. ${missing.join(" ")}`, "The forward is implied from both currencies' short rates by covered interest parity.");
      }
      const implied = impliedForward(rate, tenor.days, base.rate, quote.rate);
      const forwardDate = new Date(Math.floor(Date.now() / 86_400_000) * 86_400_000 + tenor.days * 86_400_000).toISOString().slice(0, 10);
      const rateFields = (short: typeof base.rate) => ({
        currency: short.currency, name: short.name, tenor: short.tenor, value: short.value, asOf: short.asOf,
        dayCountBasis: short.dayCountBasis, ...(short.compounding ? { compounding: short.compounding } : {}),
        publisher: short.publisher, sourceUrl: short.sourceUrl, stale: short.stale,
        ...(short.attribution ? { attribution: short.attribution } : {}),
      });
      // A publisher's licence asks for its attribution wherever its rate is shown (MAS's SORA).
      const attributions = [...new Set([base.rate, quote.rate].flatMap((short) => short.attribution
        ? [`${short.name}: ${short.attribution.text.replace(/\.$/, "")} (${short.attribution.licenceUrl}).`] : []))];
      const staleRates = [base.rate, quote.rate].filter((short) => short.stale)
        .map((short) => `${short.name} (${short.currency}) is the last copy read, dated ${short.asOf ?? "undated"}; its source could not be read since.`);
      // With an amount, the carry: the forward points on it over the tenor, in the quote currency and in the
      // reader's base currency at spot, and the side that earns it.
      const carry = amount == null ? null : forwardCarry(amount, implied);
      const readerCurrency = market.config.baseCurrency;
      const carryConversion = carry ? await carryInCurrency(baseCurrency, readerCurrency, currency, rate, market, ctx.cliOptions.refresh) : null;
      const forwardRow = {
        pair, tenor: tenor.label, days: tenor.days, forwardDate, spot: rate, spotAsOf: asOf, forward: implied.forward,
        points: implied.points, pointSize: implied.pointSize, premiumPercent: implied.premiumPercent, annualizedPercent: implied.annualizedPercent,
        baseRate: rateFields(base.rate), quoteRate: rateFields(quote.rate), method: "covered interest parity", label: IMPLIED_FORWARD_LABEL,
        ...(carry ? {
          amount, carry: carry.value, carryCurrency: baseCurrency, carryEarnedBy: carry.earnedBy,
          ...(carryConversion && "rate" in carryConversion
            ? { carryConverted: carry.value * carryConversion.rate, carryConvertedCurrency: readerCurrency, carryConversionRate: carryConversion.rate }
            : {}),
        } : {}),
      };
      const growth = (short: typeof base.rate) => shortRateGrowthText(short, tenor.days);
      const compoundedOverBusinessDays = [base.rate, quote.rate].filter((short) => short.compounding === "business-252").map((short) => short.name);
      const compoundedDaily = [base.rate, quote.rate].filter((short) => short.compounding === "daily-365").map((short) => short.name);
      const simple = [base.rate, quote.rate].filter((short) => !short.compounding).map((short) => short.name);
      // How each leg grows, named: a compounded rate by how it compounds, the rest as simple interest.
      const growthNote = [
        ...compoundedOverBusinessDays.length > 0
          ? [`${compoundedOverBusinessDays.join(" and ")} compounds over business days (252 a year, taken as 252/365 of the ${tenor.days} days)`] : [],
        ...compoundedDaily.length > 0 ? [`${compoundedDaily.join(" and ")} compounds daily on ACT/365`] : [],
        ...simple.length === 2 ? [`each rate earns simple interest over the ${tenor.days} days`]
          : simple.length === 1 ? [`${simple[0]} earns simple interest`] : [],
      ].join(", ");
      // A currency typed as its name (yen) says which code it was read as, as the spot answer does.
      const forwardWarnings = [
        ...request.readAs ?? [], ...rateNotes, ...staleRates,
        ...fxDefaultUsdWarning(toUsdByDefault && amount != null, currency, args[0]!.trim(), ` --forward ${tenor.label}`, true),
        ...carryConversion && "missing" in carryConversion ? [carryConversion.missing] : [],
      ];
      return ctx.printResult({ data: [forwardRow], freshness, ...(forwardWarnings.length > 0 ? { warnings: forwardWarnings } : {}) }, {
        text: () => [
          `${pair} ${tenor.label} forward ${formatFxRate(implied.forward)}, ${IMPLIED_FORWARD_LABEL}`,
          `Spot ${formatFxRate(rate)} · forward points ${formatForwardPoints(implied.points)} (pips of ${implied.pointSize}) · ${implied.premiumPercent >= 0 ? "premium" : "discount"} ${formatSignedPercent(implied.premiumPercent)} over ${tenor.days} days to ${forwardDate}, ${formatSignedPercent(implied.annualizedPercent, 2)} a year (×360/${tenor.days})`,
          `${currency} rate: ${describeShortRate(base.rate)}`,
          `${baseCurrency} rate: ${describeShortRate(quote.rate)}`,
          `Covered interest parity: ${formatFxRate(rate)} × ${growth(quote.rate)} / ${growth(base.rate)}; ${growthNote}, standing in for a ${tenor.label} term rate.`,
          ...carry ? [
            `Carry on ${formatFxAmount(carry.amount, currency)} over ${tenor.days} days: ${formatFxAmount(carry.value, baseCurrency)}${carryConversion && "rate" in carryConversion
              ? `, ${formatFxAmount(carry.value * carryConversion.rate, readerCurrency)} at spot ${carryConversion.text}` : ""}`,
            describeCarrySides(carry, currency, baseCurrency, tenor.days),
          ] : [],
          ...attributions,
        ].join("\n"),
        exportIdentity: { symbolOrSeries: pair, currencyOrUnit: `${baseCurrency} per ${currency}`, interval: `forward ${tenor.label}` },
        columns: [
          { key: "pair", header: "Pair" },
          { key: "tenor", header: "Tenor" },
          { key: "days", header: "Days", align: "right" },
          { key: "forwardDate", header: "Forward date" },
          { key: "spot", header: "Spot", align: "right" },
          { key: "forward", header: "Forward", align: "right" },
          { key: "points", header: "Points", align: "right" },
          { key: "premiumPercent", header: "Premium %", align: "right" },
          { key: "annualizedPercent", header: "Annualized %", align: "right" },
          ...(carry ? [
            { key: "amount", header: "Amount", align: "right" as const },
            { key: "carry", header: "Carry", align: "right" as const },
            { key: "carryCurrency", header: "Carry currency" },
            { key: "carryEarnedBy", header: "Earned by" },
            ...(carryConversion && "rate" in carryConversion ? [
              { key: "carryConverted", header: `Carry (${readerCurrency})`, align: "right" as const },
            ] : []),
          ] : []),
        ],
      });
    }
    // An amount with one currency names no target; the answer says it went to USD.
    const warnings = [
      // A currency typed as its name (yen) says which code it was read as.
      ...request.readAs ?? [],
      ...fxDefaultUsdWarning(toUsdByDefault && amount != null, fxSideCode(request, "currency"), args[0]!.trim()),
      ...rateNotes,
    ];
    const record = await interventions;
    const interventionNote = record && interventionPair ? fxInterventionLatestNote(record, interventionPair) : null;
    if (interventionNote) warnings.push(interventionNote);
    // The peso's dollar rate is the official one; the market rates Buenos Aires prices imply follow it, each with its inputs.
    const peso = isPesoDollarPair(currency, baseCurrency)
      ? await loadPesoDollarRates((targets) => market.dataProvider.getQuotesBatch(targets, { forceRefresh: ctx.cliOptions.refresh }))
      : null;
    if (peso && peso.missing.length > 0) warnings.push(`No price for ${peso.missing.join(", ")}, so the rates from ${peso.missing.length === 1 ? "it are" : "them are"} left out.`);
    // A cross says so, naming the dollar pairs it is read from: the pair has no quote of its own.
    // A metal with no spot quote is priced from its front-month future, and says so.
    const metal = quoted?.derivedFrom ? (METAL_NAMES[currency] ? currency : baseCurrency) : null;
    const rateText = [
      describeFxRate(request, rate, quoted && !quoted.viaUsd ? quoted.quotes[0] : undefined),
      ...move ? [describeFxMove(currency, baseCurrency, rate, move)] : [],
      ...quoted?.viaUsd ? [describeFxLegs(quoted.quotes)] : [],
      ...metal ? [`derived: ${METAL_NAMES[metal]!.toLowerCase()} from ${quoted!.derivedFrom}, the front-month future (spot ${METAL_NAMES[metal]!.toLowerCase()} is not quoted)`] : [],
      ...peso ? [`${peso.spotKind} rate`] : [],
    ].join("  ·  ");
    ctx.printResult({ data: [peso ? { ...row, ...pesoDollarRatesJson(peso) } : row], freshness, warnings: warnings.length > 0 ? warnings : undefined }, {
      // The conversion, then the rate it used; the source line under it dates that rate.
      text: () => [
        // A minor unit says what one of it is, the conversion's step to its major currency, without an amount too.
        ...amount == null && !request.units ? [] : [describeFxConversion(request, amount ?? 1, rate)],
        rateText,
        ...peso ? pesoDollarRateLines(peso) : [],
      ].join("\n"),
      // The rate is the base currency's price of one unit of the other, at the latest quote of each leg: USD per ZAR.
      exportIdentity: { symbolOrSeries: row.pair, currencyOrUnit: `${row.baseCurrency} per ${row.currency}`, interval: quoted?.derivedFrom ? `derived from ${quoted.derivedFrom}` : "spot" },
      columns: fxSpotColumns({ hasMove: !!move, hasAmount: amount != null }),
    });
  });
}

async function runEarnings(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
  const args = [...rawArgs];
  const exchangeOption = takeOption(args, "--exchange");
  const entries = normalizeSymbols(args);
  if (entries.length === 0) ctx.fail("Usage: gloom earnings <symbol...>");
  await withCliServices(ctx, async (services) => {
    const symbols = await readSymbols(entries, services.dataProvider);
    const listings = await Promise.all(symbols.map((symbol) => requireCliListing(
      symbol, exchangeOption, services, ctx, { ownExchangeWins: symbols.length > 1, companyWord: symbols.length <= MAX_CHOICE_LOOKUPS, listingAbroad: symbols.length <= MAX_CHOICE_LOOKUPS },
    )));
    const keys = listings.map((listing) => listing.key);
    // Each bare symbol's venues cost a search, so a long list (a portfolio check, not a lookup) names none.
    const venues = new Map(listings.length > MAX_CHOICE_LOOKUPS ? []
      : listings.map((listing) => [listing, loadBareVenues(listing, services)] as const));
    let calendar: EarningsEvent[];
    try {
      calendar = await loadForListing(
        listings, services, ctx,
        () => services.dataProvider.getEarningsCalendar(keys),
        (found) => found.length === 0,
      );
    } catch (error) {
      const failure = earningsCalendarFailure(error, keys);
      if (failure) ctx.fail(failure);
      throw error;
    }
    // Each date is resolved as events, EE, ERN and OSA resolve it: one that has come is read against the
    // company's quarters on record, for its actual and the next report on record (shared/earnings-calendar).
    // A date is read on its listing's own day: SIE:XETRA's 12 Nov report has passed on Berlin's Friday.
    const now = Date.now();
    const today = newYorkDay(now);
    const dayOf = (listing: CliListing) => listingDay(listing.request.exchange || listing.exchange, now);
    const resolved = await resolveListingEvents(services.dataProvider, listings.map((listing) => ({
      key: listing.key, symbol: listing.request.symbol, exchange: listing.request.exchange, today: dayOf(listing),
    })), calendar, today, { includeReportedFiling: true });
    const events: ResolvedEarningsEvent[] = calendar
      .map((event) => {
        const listing = listings.find((entry) => entry.key.toUpperCase() === event.symbol.toUpperCase());
        return resolved.get(event.symbol.toUpperCase()) ?? resolveCalendarEvent(event, null, listing ? dayOf(listing) : today);
      })
      .sort((left, right) => left.earningsDate.getTime() - right.earningsDate.getTime());
    const eventOf = (listing: CliListing) => events.find((event) => event.symbol.toUpperCase() === listing.key.toUpperCase());
    // A listing the calendar has no date for is named, with when it last reported and where its headlines are: a
    // list never drops a symbol unsaid. Each costs reads, so a long list names the rest without them.
    const undatedListings = listings.filter((listing) => !eventOf(listing));
    const [undatedNotes, choiceNotes] = await Promise.all([
      Promise.all(undatedListings.map((listing, index) => undatedListingNote(listing, services, { now, lookup: index < MAX_CHOICE_LOOKUPS }))),
      Promise.all(listings.map(async (listing) => {
        const listed = venues.get(listing);
        return listed ? earningsChoiceNote(listing, eventOf(listing), await listed) : null;
      })),
    ]);
    const noCalendar = undatedNotes.join("\n");
    // Text prints the listings without a calendar under the table; other formats carry them as warnings.
    const warnings = [
      ...listings.flatMap(listingReadNotes),
      ...choiceNotes.filter((note): note is string => !!note),
      ...ctx.cliOptions.format === "text" ? [] : undatedNotes,
    ];
    ctx.printResult({
      data: events,
      // Dated by when it was read: a row's date is when the report is, not how old the calendar is.
      freshness: rowsFreshness([], { status: "not-a-feed", basis: "calendar", oldest: null }),
      ...(warnings.length > 0 ? { warnings } : {}),
    }, {
      rows: earningsRows,
      columns: [
        { key: "date", header: "Date" },
        { key: "status", header: "Status" },
        { key: "symbol", header: "Symbol" },
        { key: "name", header: "Name" },
        { key: "timing", header: "Timing", format: (value: unknown, row: Record<string, unknown>) => String(row.localTiming || (value ?? "")) },
        { key: "epsEstimate", header: "EPS Est", align: "right", format: formatEpsCell },
        { key: "epsActual", header: "EPS", align: "right", format: formatEpsCell },
      ],
      ...(noCalendar ? { empty: noCalendar, footnote: noCalendar } : {}),
    });
  });
}

export const marketDataCliCommands: BuiltinCliCommandDef[] = [
  {
    name: "quote",
    description: "Show the latest price for one or more symbols",
    help: {
      group: CLI_COMMAND_GROUPS.research,
      usage: ["quote <symbol...>", "quote --file <path>"],
      options: [EXCHANGE_OPTION, LIST_FILE_OPTION],
      sections: [QUOTE_CSV_SECTION],
      examples: ["quote AAPL MSFT NVDA", "quote SAN:EPA BHP:ASX", "quote BTC-USD EURUSD=X", "quote binance:BZUSDT", "quote AAPL --json", "quote --file holdings.csv",
        "quote --file holdings.csv --csv --output quotes.csv"],
    },
    execute: (args, ctx) => runQuote(args, ctx, "quote"),
  },
  {
    name: "compare",
    description: "Compare quotes for several symbols side by side",
    help: {
      group: CLI_COMMAND_GROUPS.research,
      usage: ["compare <symbol...>", "compare --file <path>"],
      options: [EXCHANGE_OPTION, LIST_FILE_OPTION],
      sections: [QUOTE_CSV_SECTION],
      examples: ["compare KO PEP", "compare SAN:EPA SAN:NYSE", "compare SPY QQQ IWM --csv", "compare - < peers.txt"],
    },
    execute: (args, ctx) => runQuote(args, ctx, "compare"),
  },
  {
    name: "history",
    description: "Fetch open, high, low, close, and volume over a range",
    help: {
      group: CLI_COMMAND_GROUPS.research,
      usage: [HISTORY_USAGE, "history --file <path> [--range <range> | --from <year|date> [--to <year|date>]]"],
      options: [
        { flags: "--range <range>", description: `${HISTORY_RANGES.join(", ")} (default 1Y), or as other tools write them: ${HISTORY_RANGE_ALIASES}; ${HISTORY_YTD_RANGE}; ${HISTORY_ALL_RANGE}` },
        { flags: "--from <year|date>, --start <year|date>", description: `${PRICE_WINDOW_FROM_HELP}. Up to five years come in daily bars, up to twenty weekly, longer monthly, unless --interval picks the size` },
        { flags: "--interval <size>", description: "daily, weekly or monthly: the bar size for any range or window in place of the one it comes in, in text, CSV and JSON alike. --range ALL --interval daily is every daily bar kept, read in chunks" },
        { flags: "--to <year|date>, --end <year|date>", description: PRICE_WINDOW_TO_HELP },
        { flags: "--file <path>", description: "Read the symbols from a text or CSV file, one per line (- reads standard input), and write every symbol's bars in one table" },
        { flags: "--wide", description: "One row per date and one close column per symbol, its unit in the header, in place of one long table" },
        { flags: "--currency <code>", description: "Prices converted into that currency (USD) at each bar's date's daily FX close, the close before it on a day with none, the FX series named in a warning; each row keeps its rate, the close's date and its own close (fxRate, fxDate, localClose). Daily, weekly and monthly bars of a listing priced in a currency" },
        { flags: "--back-adjust [ratio]", description: "Stitch a continuous future's daily bars (ES=F) by the difference in the two contracts' closes, or their ratio. Adjusted prices round to the contract tick when known. Drawdown spans stitched rolls but excludes bars before the latest continuous span of attributed, stitchable bars (see --json metadata.backAdjust.from). Earlier bars stay raw; raw front-month prices are the default" },
        EXCHANGE_OPTION,
      ],
      sections: [{
        title: "Bars",
        lines: [
          `Each range comes in one bar size, unless --interval picks one: ${historyIntervalsByRange()}. The line under the heading, and the --json metadata, give the currency, the bar size actually served, the first and last bar and the bar count. A warning says when the bars are coarser, or start later, than the range asked for, and for a coin, which trades every day, names each day it has no bar for.`,
          "A bar whose prices contradict each other (high below the open or close, or low above them) is left blank and flagged, such as high<open, with the count in a warning. A low under half the open and close, or a high over twice them, is left blank alone and flagged low<close/2 or high>2*open. --json rows carry currency, unit, interval and flag.",
          "A break in the series flags the bar after it, which keeps its prices: gap after more than three months with no bar (weeks for weekly, daily and intraday bars), jump when the close is over 100 times the one before or under a hundredth of it. A warning names each break, and the heading says the date the series runs unbroken from.",
          "The heading's last line is the max drawdown of the bars shown: the largest fall from a close to a later close, with the peak and the trough, their dates, and the date a close got back to the peak, if one did (maxDrawdown in --json). A yield (^TNX) reads it in bp, with its max run-up beside it: the largest rise from a close to a later close, found on its own (maxRunUp).",
        ],
      }, {
        title: "CSV",
        lines: [
          "Every --csv has one header, whatever the symbol, range or market state: Date, Open, High, Low, Close, Volume, Flag, Partial, Filled, Unsettled, Volume unit, Volume note, Venue volume, Volume venue, Volume basis, status, then symbol_or_series, currency_or_unit, interval, source, as_of and retrieved_at (when the export read the bars, an ISO time in UTC). Prices are plain numbers in the unit currency_or_unit names: the currency, a pair's quote currency per base (JPY per USD for USDJPY=X) or index points. Partial, Filled and Unsettled are true or false, and status says why a row has no prices.",
          "A continuous future whose bars name their contracts (NG=F) adds Contract, Roll and Thin before status: the contract per bar, and true or false for the bar it rolled at and a bar that traded far below those around it.",
        ],
      }, {
        title: "Several symbols",
        lines: [
          `history AAPL MSFT 000660.KS writes every symbol's bars in one long table, ${HISTORY_LIST_CONCURRENCY} symbols at a time; --file list.txt (- for standard input) reads one symbol a line. symbol_or_series, currency_or_unit and as_of name each row's symbol, unit and as-of.`,
          "A symbol with no bars is one row with why in status; the command fails only when none has any. A word typed on the command line that is no ticker fails it, and a bar size in a symbol's place (1s, 30s, 1m) says where the finest bars are. --tail 5 keeps each symbol's newest five bars.",
          "A --file list of one symbol a line has a row for every line, in its order: a blank line, or one that names no listing, is one row with why in status. A --file list's export adds input, the line as typed, and duplicate_of, the earlier line that is the same listing.",
          "--wide sets the symbols side by side instead: one row per date, one close column per symbol headed with its unit (USDJPY=X close (JPY per USD)), a blank where a symbol has no bar that day. history USDJPY=X USDCHF=X EURCHF=X --csv --wide is a spreadsheet of the three closes; --tail 5 keeps the newest five dates.",
        ],
      }, {
        title: "Long history",
        lines: [
          "ZAR has daily FRED data from 1980: gloom fred DEXSFUS --start 1980 --sort asc --csv",
          "NGN, SAR and ILS have no FRED series. Their daily bars cover the last five years (gloom fn G USDNGN=X --range-preset 5Y --chart-resolution 1d --csv); before that there are monthly bars only (gloom history USDNGN=X --range ALL).",
        ],
      }],
      examples: [
        "history AAPL", "history BHP:ASX --range 5Y", "history JPM --from 2007 --to 2009", "history ZAR=X --range ALL", "history ZAR=X --tail 5",
        "history AAPL --range 5Y --csv --output aapl.csv", "history AAPL MSFT 000660.KS --range 1M --csv",
        "history --file holdings.txt --start 2024-01-01 --end 2024-12-31 --csv --output bars.csv",
      ],
    },
    unknownOptionHint: historyOptionHint,
    execute: runHistory,
  },
  {
    name: "options",
    description: "Fetch an options chain, or rank LEAPS across symbols",
    help: {
      group: CLI_COMMAND_GROUPS.research,
      usage: [OPTIONS_USAGE, LEAPS_USAGE],
      options: [
        {
          flags: `--expiration <${OPTION_EXPIRATION_PLACEHOLDER}>, --expiry <${OPTION_EXPIRATION_PLACEHOLDER}>`,
          description: "Expiration as a date (2028-01-21) or Unix seconds; defaults to the nearest one, and lists the others. With --leaps: rank that expiry alone",
        },
        EXCHANGE_OPTION,
        { flags: "--adjusted", description: "List the contracts a corporate action adjusted (a numbered root such as ETHA1), each with what it delivers, in place of the standard ones" },
        { flags: "--leaps", description: "Rank long-dated contracts across the symbols given, as a stock replacement; more than a year out unless a window says otherwise" },
        { flags: "--side <calls|puts>", description: `With --leaps: the side to rank (default ${DEFAULT_LEAPS_CRITERIA.side}s)` },
        {
          flags: "--delta <low-high>",
          description: `With --leaps: absolute delta band (default ${DEFAULT_LEAPS_CRITERIA.minDelta.toFixed(2)}-${DEFAULT_LEAPS_CRITERIA.maxDelta.toFixed(2)})`,
        },
        {
          flags: "--max-spread <percent>",
          description: `With --leaps: widest bid/ask spread, in percent of the midpoint (default ${DEFAULT_LEAPS_CRITERIA.maxSpreadPercent})`,
        },
        { flags: "--min-oi <contracts>", description: `With --leaps: least open interest (default ${DEFAULT_LEAPS_CRITERIA.minOpenInterest})` },
        {
          flags: "--min-days <days>",
          description: `With --leaps: fewest calendar days to expiry (default ${DEFAULT_LEAPS_CRITERIA.minDays}); 180 reaches six months out`,
        },
        { flags: "--max-days <days>", description: "With --leaps: most calendar days to expiry; --min-days 365 --max-days 730 is 12 to 24 months" },
        { flags: "--expiry-from <date>", description: `With --leaps: first expiry date kept, as ${DATE_OPTION_EXAMPLES}; replaces the one-year floor` },
        { flags: "--expiry-to <date>", description: "With --leaps: last expiry date kept" },
        {
          flags: "--columns <list>",
          description: `With --leaps: add figures, comma-separated: ${LEAPS_EXTRA_COLUMNS.join(", ")}`,
        },
        {
          flags: "--sort <order>",
          description: "With --leaps: carry (extrinsic per year, lowest first; the default), spread, oi, delta, expiry or symbol",
        },
      ],
      sections: [{
        title: "LEAPS",
        lines: [
          "--leaps reads each symbol's expiries in the window and keeps the liquid contracts in the delta band, ranked by extrinsic per year: time value (midpoint less intrinsic) as a percent of spot, per year to expiry.",
          "--min-days, --max-days, --expiry-from and --expiry-to set the window together; without a lower bound it starts a year out. Each symbol reads at most 8 expiries, the ones nearest the window's start, and a warning names any it left.",
          "--columns adds iv (the contract's implied vol), ivr (the underlying's IV rank), cost (midpoint x 100 per contract), breakeven (at the midpoint, and its distance from spot), next-earnings, ex-dividend and carry-net "
            + `(extrinsic per year net of the ${Number((OPTION_MODEL_RATE * 100).toFixed(2))}% rate on the strike and the dividend yield). A figure a symbol lacks is blank, with a warning.`,
          "A symbol without LEAPS, a quote or a chain is named in a warning and the others still rank. docs/research-data.md defines each figure.",
        ],
      }],
      examples: [
        "options AAPL",
        "options AAPL --expiration 2028-01-21",
        "options AAPL:NASDAQ --json",
        "options AAPL MSFT NVDA GOOGL AMZN META --leaps",
        "options SPY QQQ --leaps --side puts --delta 0.20-0.40 --csv",
        "options MSFT --leaps --min-days 365 --max-days 730",
        "options AAPL MSFT NVDA --leaps --min-days 180 --columns iv,ivr,cost,breakeven,carry-net",
      ],
    },
    execute: runOptions,
  },
  {
    name: "provider-search",
    description: "Search instruments at the connected data providers",
    help: {
      group: CLI_COMMAND_GROUPS.research,
      usage: ["provider-search <query>"],
      examples: ["provider-search toyota"],
    },
    execute: async (args, ctx) => {
      const query = args.join(" ");
      if (!query) ctx.fail("Usage: gloom provider-search <query>");
      await withMarketData(ctx, async (market) => {
        const results = await market.dataProvider.search(query);
        ctx.printResult({ data: results.slice(0, ctx.cliOptions.limit ?? results.length) }, {
          textColumns: [
            { key: "symbol", header: "Symbol" },
            { key: "name", header: "Name" },
            { key: "exchange", header: "Exchange" },
            { key: "type", header: "Type" },
            { key: "currency", header: "Currency" },
            { key: "providerId", header: "Provider" },
          ],
          empty: `No instruments match "${query}".`,
        });
      });
    },
  },
  {
    name: "financials",
    description: "Fetch annual revenue, profit, and EPS",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["financials <symbol>"],
      options: [EXCHANGE_OPTION, TABLE_SECTION_OPTION],
      examples: ["financials MSFT", "financials SAN:EPA", "financials MSFT --json", "financials MSFT --csv --output msft.csv"],
    },
    unknownOptionHint: financialsOptionHint,
    execute: (args, ctx) => runFinancials(args, ctx, "statements"),
  },
  {
    name: "fundamentals",
    description: "Fetch fundamentals and the company profile",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["fundamentals <symbol>"],
      options: [EXCHANGE_OPTION, TABLE_SECTION_OPTION, ...TAX_RATE_HELP_OPTIONS],
      examples: ["fundamentals NVDA", "fundamentals ASML:AMS", "fundamentals NVDA --csv --section fundamentals", "fundamentals MUB --tax-rate 40.8",
        "fundamentals CMF --tax-rate 40.8 --state-rate 13.3 --state CA"],
    },
    execute: (args, ctx) => runFinancials(args, ctx, "fundamentals"),
  },
  {
    name: "valuation",
    description: "Fetch market cap, enterprise value, and valuation multiples",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["valuation <symbol>"],
      options: [EXCHANGE_OPTION, TABLE_SECTION_OPTION],
      examples: ["valuation NVDA", "valuation BP:LSE", "valuation NVDA --csv"],
    },
    execute: (args, ctx) => runFinancials(args, ctx, "valuation"),
  },
  {
    name: "earnings",
    description: "Show upcoming and recent earnings dates",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["earnings <symbol...>"],
      options: [EXCHANGE_OPTION],
      examples: ["earnings AAPL MSFT GOOGL", "earnings SAN:EPA"],
    },
    execute: runEarnings,
  },
  {
    name: "events",
    description: "Fetch dividends, splits, and earnings events",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["events <symbol>"],
      options: [EXCHANGE_OPTION],
      examples: ["events KO", "events BHP:ASX"],
    },
    execute: runEvents,
  },
  {
    name: "analyst",
    description: "Fetch analyst rating changes and price targets",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["analyst <symbol>"],
      options: [EXCHANGE_OPTION],
      examples: ["analyst TSLA", "analyst SAN:EPA"],
    },
    execute: runAnalyst,
  },
  {
    name: "holders",
    description: "Fetch institutional holders, or the 13D/13G beneficial owners",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["holders <symbol> [--form 13f|13d|13g|all] [--history]"],
      options: [
        { flags: "--form <form>", description: "13f for the holder table (default); 13d, 13g or all for beneficial owners over 5%" },
        { flags: "--history", description: "With --form 13d, 13g or all, every report newest first instead of the latest per filer" },
        EXCHANGE_OPTION,
      ],
      sections: [{
        title: "Output",
        lines: [
          "Holders run largest value first, as in fn HDS. --csv and --json carry the HDS report's columns: values in the currency the header names, shares, and the quarter's change and the stake in percent (0.59 is 0.59%).",
          "A US listing lists every 13F filer, as fn 13F does: the largest 25, or as many as --limit asks up to 200; --tail counts back from the end of those, not from the smallest filer. A listing abroad has only the source's largest few.",
        ],
      }],
      examples: ["holders AAPL", "holders SAN:EPA", "holders SAN --csv", "holders CAR --form all", "holders CAR --form 13g --history --json"],
    },
    execute: (args, ctx) => runHolders(args, ctx, "holders"),
  },
  {
    name: "insider",
    description: "Fetch insider holders",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["insider <symbol>"],
      options: [EXCHANGE_OPTION],
      examples: ["insider NVDA", "insider BP:LSE"],
    },
    execute: (args, ctx) => runHolders(args, ctx, "insider", new Set(["insider", "direct"])),
  },
  {
    name: "13f",
    description: "Fetch institutional and fund holders",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["13f <symbol>"],
      options: [EXCHANGE_OPTION],
      sections: [{
        title: "13F filings",
        lines: ["For each fund's reported position and its change over the quarter, run gloom fn 13F <symbol>."],
      }],
      examples: ["13f AAPL", "13f BP:NYSE"],
    },
    execute: (args, ctx) => runHolders(args, ctx, "13f", new Set(["institution", "fund"])),
  },
  {
    name: "filings",
    description: "Fetch recent SEC filings; a listing abroad gets its exchange's announcements page, and ASX, HKEX, JPX or SIX listings get the announcements list",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["filings <symbol> [--count <n>] [--form <form>] [--all]"],
      options: [
        { flags: "--count <n>", description: "Number of filings (default 15)" },
        { flags: "--form <form>", description: "Only this form and its amendments, such as 10-K or 13D" },
        { flags: "--all", description: "Also list what fn SEC leaves out by default: the pricing supplements and term sheets (424B2, FWP) a bank files for each structured note, and a fund trust's filings for its other funds; for an HKEX company, its next day disclosure and monthly returns" },
        EXCHANGE_OPTION,
      ],
      examples: ["filings AAPL", "filings BHP:ASX", "filings NST.AX", "filings 9992:HKEX", "filings AAPL --count 40 --json", "filings CAR --form 13G"],
    },
    execute: runFilings,
  },
  {
    name: "news",
    description: "Fetch market headlines, news for one symbol, or stories matching text",
    help: {
      group: CLI_COMMAND_GROUPS.companyData,
      usage: ["news [symbol] [--feed <feed>]", NEWS_WINDOW_USAGE, "news <query>"],
      options: [
        { flags: "--feed <feed>", description: "latest, top, or breaking for market news (default latest)" },
        { flags: "--from <year|date>, --start <year|date>", description: `First day of the stories, as ${PRICE_WINDOW_FORMATS}, in UTC; only stories dated inside the window print, newest first. Not with a text search, --feed top or --feed breaking` },
        { flags: "--to <year|date>, --end <year|date>", description: "Last day of the stories, with --from (default today)" },
        EXCHANGE_OPTION,
      ],
      sections: [{
        title: "Text",
        lines: [
          "Several words, in quotes or not, search the stories that mention them. So does a single word of three letters or more that no listing answers to, and a futures board code such as TTF, a gas benchmark rather than a ticker. A real ticker always gives its own news. The best matches print newest first, 20 unless --limit says otherwise; a search takes neither --feed nor --exchange.",
          "A shell drops the quotes around one word, so news \"gold\" is the ticker GOLD. Keep them to search the text: news '\"gold\"'. When a word you type is also the name of the company it found, and the stories that mention it are mostly about something else, the listing says so under its stories with that command.",
        ],
      }],
      examples: ["news", "news TSLA", "news SAN:EPA", "news TTF", "news \"european gas\"", "news '\"gold\"'", "news --feed top --limit 10"],
    },
    execute: runNews,
  },
  {
    name: "fx",
    description: "Convert a currency into your base currency, quote a pair such as USD/NGN, or convert an amount such as fx 1234.5 EUR/USD",
    help: {
      group: CLI_COMMAND_GROUPS.markets,
      usage: ["fx <currency>", "fx <base>/<quote>", "fx <amount> <from>/<to>", "fx <amount> <from> <to>", "fx <pair> --date <day>", FX_FORWARD_USAGE],
      options: [
        { flags: "--date <day>", description: `The rate at that day's daily FX close, such as a transaction date (${DATE_OPTION_EXAMPLES}); a weekend or holiday reads the trading day before it` },
        { flags: "--forward <tenor>", description: "The forward implied by both currencies' short rates (covered interest parity), not a dealer quote: 30d, 2w, 3m, up to 1y; with an amount, the carry on it and who earns it; today's only, so not with --date" },
      ],
      sections: [{
        title: "Direction",
        lines: [
          "A bare code is one unit of it in your base currency. A pair reads as markets quote it: USD/NGN is how many NGN one USD buys. Two codes neither of which is USD, such as ZAR/NGN, cross through their USD rates.",
          "A currency's name stands for its code: fx yen is JPY, fx rand ZAR, fx Swiss franc CHF, and the answer says which it read. A name several currencies share (peso, dollar, franc, krona, rupee) lists them: write one as its code.",
          "The answer states both directions: 1 NGN = 0.000752791 USD  (USD/NGN 1328.39), then the day's move of the pair as markets quote it, against its previous daily close, as quote gives it. --json, --csv and --ndjson carry rate (base currency per currency), pair, inverse, asOf, stale, and changePercent and previousClose of the rate as asked.",
        ],
      }, {
        title: "Amounts",
        lines: [
          "An amount in front converts it from the first currency to the second: fx 1234.5 EUR/USD, or fx 1234,5 EUR USD. It takes either decimal mark (1.234,5 and 1,234.5 are 1234.5; 1.5 and 1,5 are 1.5). A lone comma or dot before exactly three digits (fx 1,234 EUR, fx 1.234 EUR) could be thousands or a decimal, so fx asks which: type 1234 or 1.2340. An amount and one currency converts to USD. The answer gives the converted amount, then the rate it used, dated by the source line; --json adds amount and converted.",
        ],
      }, {
        title: "A past day",
        lines: [
          "--date gives the rate at that day's daily FX close instead of the latest: fx USD/CAD --date 2026-09-02, or with an amount, fx 1250 USD/CAD --date 2026-09-02. Each currency's USD pair is read at its close of that day and crossed through USD, as the latest rate is. A weekend or market holiday has no close: the answer then gives the trading day before it and says so, today included on a Saturday or Sunday. The source line dates the close; --json adds date (the day asked for) and asOf (the close used).",
        ],
      }, {
        title: "Forwards",
        lines: [
          "--forward <tenor> gives the forward implied by covered interest parity: spot × (1 + quote rate × days/basis) / (1 + base rate × days/basis), a compounded rate (CDI, ZARONIA) grown as it compounds, with the forward points (pips of 0.0001, 0.01 against JPY) and the premium over spot for the period and a year. It is implied by rates, not a dealer quote.",
          "The rates are SOFR (USD), €STR (EUR), SONIA (GBP), TIIE 28d (MXN), CDI (BRL), SORA (SGD) and ZARONIA (ZAR), and for TRY the CBRT's policy rate (one-week repo), each with its day and publisher. A pair whose rate is missing says which one. Tenors count calendar days from today: 30d, 2w, 3m, 1y. The forward is today's: it does not take --date, as only the latest short rates are served.",
          "An amount in front gives the carry on it: fx 5000000 USD/MXN --forward 30d is the forward points on 5,000,000 USD over the 30 days, in MXN and in your base currency at spot, and which side earns it. The side holding the currency whose rate earns more over the tenor earns it: short USD/MXN (selling USD forward) when the forward is above spot. The amount is above zero, and a forward at spot has no carry.",
        ],
      }],
      examples: ["fx EUR", "fx NGN", "fx yen", "fx USD/NGN", "fx ZAR/NGN", "fx 1234.5 EUR/USD", "fx 1234,5 EUR USD", "fx USD/CAD --date 2026-09-02", "fx JPY --json", "fx USD/MXN --forward 30d", "fx EUR/USD --forward 3m", "fx 5000000 USD/MXN --forward 30d"],
    },
    execute: runFx,
  },
];
