import { estimatedPerShareNote } from "../../../utils/estimated-per-share";
import { parseDisplayDate, formatShortDate } from "../../../utils/datetime-format";
import { formatReportedMoney, REPORTING_CURRENCY_NOT_SOURCED } from "../../../utils/reported-money";
import { reportedEnterpriseValue, fundamentalsCurrency, trailingEpsFiscalYear } from "../../../utils/fundamentals";
import { latestFinancialPeriod } from "../../../utils/latest-financial-period";
import { halfYearGrowthPeriod, financialStatementBasisNote } from "../../../utils/financial-statements";
import { servedRatesNotMeaningful } from "../../../utils/served-rates";
import { type OfferingFiling, cashRunway, burnsCash, runwayMethod, runwayOfferingNote, offeringsAfter } from "../../../utils/cash-runway";
import { exportedFundamentals } from "../../../utils/price-earnings";
import { viewMarketCapitalization, describeFundamentalMarketCap } from "../../../utils/market-capitalization";
import { formatCompact, formatPercentRaw, formatNumber } from "../../../utils/format";
import { getLanguage } from "../../../i18n";
import { quoteFormatOptions, withCurrencyMinorDigits, formatMarketPriceWithCurrency } from "../../../market-data/market/format";
import { cliStyles, colorBySign, wrapToTerminal } from "../../../utils/cli-output";
import { exchangeShortName, quoteMarketStateLabel, getRegularSessionDisplay, getExtendedSessionDisplay, headlineCloseDate, extendedPrintTime, quoteHeadlineTime, EXTENDED_SESSION_LABELS, getQuoteSessionFields } from "../../../market-data/market/status";
import type { FuturesContractTermsPayload } from "../../../api-client/futures-curve";
import { futuresQuoteFromSettle, closeDayLabel, quoteSettleText, changeBasisJson, quoteChangeBasis, quotePreviousCloseDate } from "../../../market-data/market/change-basis";
import { type UsdPerMmbtu, futuresTickOption, futuresPricePer, usdPerMmbtuText } from "../../../market-data/futures-contract";
import { currencyCodeLabel, heldCurrencyUnit } from "../../../utils/currency-units";
import { currencyPairSpelling } from "../../../utils/currency-pair";
import type { AppConfig } from "../../../types/config";
import type { TickerFinancials, FinancialStatement } from "../../../types/financials";
import { regularSessionValuationPrice } from "../../../market-data/quotes/regular-session-valuation";
import { quoteStatsBasisText } from "../../../market-data/quotes/export-identity";
import { computeTickerPriceReturns } from "../../../market-data/ticker-price-returns";
import { instrumentTypeLabel, resolveTickerInstrumentKind } from "../../../tickers/instrument-kind";
import { isIndexLevel, INDEX_POINTS_LABEL, reportedQuoteVolume, quoteVolumeCurrency } from "../../../market-data/market/index-level";
import { isYieldIndexSymbol } from "../../../tickers/index-roots";
import { toBasisPoints } from "../../../utils/basis-points";
import type { NewsArticle } from "../../../news/types";
import { summaryRestatesHeadline } from "../../../news/news-model";
import type { TickerRecord } from "../../../types/ticker";
import type { MarketContext } from "../../types";
import { formatTimestamp, quoteChangeText, formatPriceRange, formatPortfolioNames, formatWatchlistNames } from "../../helpers";
import { secFilingItemCodes } from "../../../utils/sec";
import { type HiddenFilings, hiddenFilingsNote, currentReportItemsLabel } from "../../../utils/sec-filings";
import { canonicalExchange, isKnownExchangeCode, exchangeLabel } from "../../../utils/exchanges";
import { type CliListing, listingIdentity } from "../../listing-arg";
import { type CompanyMemberships, companyMemberships, type ListMembership } from "../../issuer-membership";
import { listingDepositaryPair, depositaryPairText, isReceiptSide, listingCedearRatio, cedearRatioText, fxSymbolSpotRate } from "../../../market-data/depositary-pair";
import { providerMissReason } from "../../../sources/provider-errors";
import { atLivePriceEarnings } from "../../../market-data/quotes/live-valuation";
import { type StatementFilingsReport, statementPeriodText, resultsReleaseText } from "../../statement-filings";
import type { FundBondFacts, FundFactsPayload } from "../../../api-client/fund-facts";
import { type TickerIpo, ipoMetricRows, ipoDetailNotes } from "../../../plugins/builtin/markets/ipo-calendar/listing-ipo";
import { newsFallbackNotice } from "../../../sources/gloomberb-cloud/news";
import { type DividendDistributions, TRAILING_MONEY_METRICS, consolidatedRangeBasis, enterpriseValueCurrency, exportedDividendFundamentals, fundFactsNote, fundamentalsMetrics, fundamentalsNotes, listingEnterpriseView, metricLines, metricName, withNearParCoinDigits, withoutStockRows } from "./fundamentals";
import { METADATA_SEPARATOR, NOTHING_HIDDEN, type RecentFiling, type ReportBaseConverter, type ReportRateNotes, appendDescription, appendFeedSection, appendMetricSection, appendTextSection, appendTickerPositions, bidAskText, boughtRateCurrencies, buildStatementMetrics, conversionNotes, filingItemsMeta, filingMeaning, futuresContractMetrics, getFilingDescription, ttmCurrencySplitNote, writesCurrencyCodes, yearRangeText } from "./sections";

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

export async function buildTickerReport({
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
  const fxControl = pair ? fxSymbolSpotRate(pair.symbol) : null;
  const summaryParts = [
    listingVenueLabel(listingExchange, quote, financials, tickerFile) || undefined,
    yieldIndex ? undefined : indexLevel ? INDEX_POINTS_LABEL : quoteCurrency ? `Currency ${currencyCodeLabel(quoteCurrency)}` : undefined,
    fxControl ? `${fxControl.kind[0]!.toUpperCase()}${fxControl.kind.slice(1)} rate` : undefined,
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
    return ` (${formatCompact(converted, { locale: getLanguage() })} ${baseCurrency})`;
  };
  const marketCapText = capitalization
    ? `${formatCompact(capitalization.value, { locale: getLanguage() })} ${capitalization.currency}${await inBase(capitalization.value, capitalization.currency)}`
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

export function buildTickerStructuredData({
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
export function withoutResearch(financials: TickerFinancials): TickerFinancials {
  return { ...financials, profile: undefined, fundamentals: undefined, annualStatements: [], quarterlyStatements: [] };
}

const QUOTE_UNAVAILABLE = "Quote unavailable.";

/** Asks for the quote the report lacks once more, for the reason the data service gave when it had none. */
export async function quoteUnavailableNote(dataProvider: MarketContext["dataProvider"], symbol: string, exchange: string): Promise<string> {
  try {
    await dataProvider.getQuote(symbol, exchange);
  } catch (error) {
    return providerMissReason(error) ?? QUOTE_UNAVAILABLE;
  }
  return QUOTE_UNAVAILABLE;
}
