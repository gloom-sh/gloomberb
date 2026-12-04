import { logFailure } from "../../../utils/log-failure";
import { latestFinancialPeriod } from "../../../utils/latest-financial-period";
import { cashRunway, burnsCash } from "../../../utils/cash-runway";
import { getRegularSessionDisplay } from "../../../market-data/market/status";
import { loadUsdPerMmbtu } from "../../../market-data/futures-contract";
import { currencyPairSpelling } from "../../../utils/currency-pair";
import type { Quote, TickerFinancials } from "../../../types/financials";
import { apiClient } from "../../../api-client";
import { withBalanceSheetRate } from "../../../market-data/quotes/balance-sheet-rate";
import { computeTickerPriceReturns } from "../../../market-data/ticker-price-returns";
import { resolveTickerInstrumentKind } from "../../../tickers/instrument-kind";
import { createBaseConverter } from "../../base-converter";
import { initMarketData, withMarketData } from "../../context";
import { fail } from "../../errors";
import { NotesFiles } from "../../../plugins/builtin/app/notes/files";
import { canonicalExchange } from "../../../utils/exchanges";
import { type CliListing, resolveCliListing, ListingArgError, loadBareVenues, listingFateLoader, type ListingDataRequest, failMovedSymbol, failIfNotTraded, failUnchosenListing, listingIdentity, listingChoiceNotes, coinListingNotes } from "../../listing-arg";
import { movedAwayChange, isUsSymbolVenue } from "../../../tickers/ticker-changes";
import { loadNoQuoteLastTraded, otherListingProfile, noQuoteLastTradeNote, otherListingProfileNote, listingChangeLine } from "../../../tickers/listing-fate";
import { loadCompanyMemberships } from "../../issuer-membership";
import { isNotATickerMessage } from "../../not-a-ticker";
import { cliFreshnessFooter } from "../../result";
import { quotesFreshness, fundamentalsFreshness } from "../../freshness";
import { loadStatementFilings, loadOfferingFilings } from "../../statement-filings";
import { isRoundTheClockCoin } from "../../../utils/crypto-pair";
import { loadTickerIpo } from "../../../plugins/builtin/markets/ipo-calendar/listing-ipo";
import { newsFallbackNotice } from "../../../sources/gloomberb-cloud/news";
import { loadDividendDistributions, loadReportFundFacts } from "./fundamentals";
import { buildTickerReport, buildTickerStructuredData, quoteUnavailableNote, withoutResearch } from "./report";
import { NEWS_ITEM_LIMIT, NOTHING_HIDDEN, type TickerCommandDependencies, atReportTtmRate, cliFuturesContract, loadRecentSecFilings, selectRecentTickerNews, shouldFetchSecFilings, withFilingSummaries } from "./sections";
import { errorMessage } from "../../../utils/errors";

export { selectRecentTickerNews, cliFuturesContract, futuresContractMetrics, atReportTtmRate, writesCurrencyCodes } from "./sections";
export { loadDividendDistributions, exportedDividendFundamentals, loadReportFundFacts, renderFundamentalsReport, fundamentalsReportTables } from "./fundamentals";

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
      const reason = errorMessage(error);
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
