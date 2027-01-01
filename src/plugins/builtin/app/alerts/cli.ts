import { alertQuoteError, alertVenue, quoteVenue } from "../../../../market-data/quotes/alert-listing";
import { isDailyMetric, isRelativeMetric, metricDescription, validMetricRule } from "./metric-model";
import { logFailure } from "../../../../utils/log-failure";
import { benchmarkKey, namesTwoListings, parseMetricAlert } from "./metric-command";
import { firstDailyCheck, metricAvailabilityError, metricReadingFields, metricReadings } from "./metric-data";
import { ALERT_ADD_FORMS, RULE_US_DATA, ruleDelivery } from "./cli-forms";
import { alertChangeEntry, appendAlertLog, firedLogStateKey, type AlertLogAction } from "./fired-log";
import { alertLogRule } from "./alert-log";
import {
  alertDisplayPrice, alertListing, isoUtc, listingWithCurrency,
  readingSessionWords,
} from "./format";
import {
  alertCurrencyMismatch, alertQuoteListingFields, assertAlertCurrency, commodityFutureNote, displayOnlyQuoteAlertFields,
  farTargetMessage, isCurrentAlertQuote, levelInQuoteUnit, quoteAlertFields,
} from "./quotes";
import {
  MAX_EVENT_ALERTS,
  eventAlertTarget,
  toggleEventAlert,
  writeEventAlertStores,
  type EventAlertRule,
} from "./events";
import { MAX_LEAD_DAYS, type MacroAlertEvent } from "./research-rules";
import { withConfigData, withMarketData } from "../../../../cli/scoped-context";
import { formatReaderClockLabel } from "../../../../utils/utc-time";
import { checkedWhenSignedIn, NEEDS_SIGN_IN, needsSignInNote } from "./event-rows";
import { checkedOnlyWithPro, checksProRules, NEEDS_PRO, needsProNote, savedWithoutProNote } from "./pro-rules";
import { acceptsAlertSession, regularSessionAlertQuote } from "./session";
import { controlledSpotRateNote, fxSymbolSpotRate } from "../../../../market-data/depositary-pair";
import { resolveLooseOptionContract } from "./option-contract";
import { CLI_COMMAND_GROUPS } from "../../../../cli/help";
import { dryRunNote } from "../../../../cli/helpers";
import { requireArg, takeOption } from "../../../../cli/commands/command-utils";
import { AlertListingRefusal, resolveAlertListing } from "../../../../cli/alert-listing";
import { earningsListingVenue } from "./earnings-listing";
import { coinListingNotes, EXCHANGE_OPTION, listingReadNotes, requireListingArg, usListingsOnlyMessage, type ListingDeps } from "../../../../cli/listing-arg";
import { saveConfig } from "../../../../data/config/store";
import { resumeStateKey } from "../../../registry/plugin-state";
import type { CliCommandDef } from "../../../../types/plugin";
import { cliStyles } from "../../../../utils/cli-output";
import { canonicalExchange, isUsListingExchange } from "../../../../utils/exchanges";
import { isRoundTheClockCoin } from "../../../../utils/crypto-pair";
import { listedCoinOptions } from "../../../../market-data/options-alternatives";
import { notATickerSymbol } from "../../../../sources/provider-errors";
import { newYorkToday } from "../../equities/earnings/board-model";
import { dateKey } from "../../macro/econ/calendar-model";
import { type EconEvent } from "../../macro/econ/types";
import {
  calendarEventLabel,
  expectsFigures,
  macroEventNamed,
  matchCalendarEvent,
  releaseInstant,
  releaseRowOn,
  type CalendarEventChoice,
} from "./calendar-events";
import { createAlert, formatAlertDescription, levelAlreadyMet, rearmAlert, sameLevelRule } from "./alert-engine";
import { alertPriceText, alertPriceWithCurrency, alertQuoteTime } from "./price-text";
import { ALERTS_PLUGIN_ID, PRICE_DELIVERY } from "./constants";
import { alertKindLabel } from "./history";
import { apiClient } from "../../../../api-client";
import { IV_LEVEL_CHECKS_KEY, readIvLevelChecks, rearmIvLevelAlert } from "./iv-level";
import { isPenceQuotedLine, isSharePriceQuote } from "../../../../market-data/market/format";
import { FXY_IV_NOTE, MACRO_EVENT_NAMES, createResearchAlert, ivLevelUnavailable } from "./research-builder";
import {
  createScheduledAlert,
  followsRelease,
  leadStartDate,
  lookupScheduledDates,
  readScheduledRule,
  rearmScheduledAlert,
  scheduledEventName,
  scheduledPhase,
  scheduledToday,
  type ScheduledEventTarget,
} from "./scheduled";
import { scheduledEventSources } from "./scheduled-sources";
import { readAlertStores, writeLevelAlertStores } from "./storage";
import {
  bulkMoveLogRule, MOVE_REARM, moveNowText, planMoveAlerts, quoteSavedListings, quoteTypedSymbols, uniqueInputs, venueCounts,
  watchlistListings, MAX_BULK_ALERTS, type MoveListing,
} from "./cli-move";
import { MOVE_DELIVERY, moveRuleWords } from "./move";
import { MOVE_CHECKS_KEY, moveChecksOf, withMoveChecks, type MoveCheck } from "./move-checks";
import { listAddLookups } from "../../portfolio/portfolio-list/cli/bulk-symbols";
import type { AlertRule } from "./types";
import { errorMessage } from "../../../../utils/errors";
import {
  type AlertAddRequest,
  parseAlertAddArgs,
  PAIR_SHAPE,
  isResearchRequest,
  coinNewsHint,
  lastPrice,
  thousandsDotMessage,
  sameNameSeriesNote,
  researchFormValues,
  type ResearchAddRequest,
  RESEARCH_EXCHANGES,
  createFormRule,
  capitalize,
  ADD_USAGE,
  metricReadingNote,
  researchDelivery,
} from "./cli-add";
import {
  loadAlertCalendar,
  calendarUnavailableMessage,
  noReleaseMessage,
  severalCountriesMessage,
  releaseReadNotes,
  requireEventDate,
  releaseWhen,
  releaseData,
} from "./cli-calendar";
import {
  savedMoveChecks,
  savedSession,
  listEventDates,
  cloudRuleStates,
  priceRow,
  eventRow,
  textRow,
  AUDIT_COLUMNS,
  moveSummaryLines,
  plural,
  eventRuleArmed,
} from "./cli-rows";

export const alertsCliCommand: CliCommandDef = {
  name: "alerts",
  aliases: ["alert"],
  description: "List, add, re-arm and remove price, valuation, daily technical and relative strength alerts, alerts before earnings and any economic calendar release (CPI, FOMC, NBS PMI), and every event alert ALRT offers: news, options flow, IV, 52-week range, unusual volume, filings, insiders, short interest, analysts, hiring, perpetuals, catalysts, Congress and 13F",
  help: {
    group: CLI_COMMAND_GROUPS.portfolios,
    // Every form `alerts add` takes, as the refusal of an unknown phrase names them and the CLI docs page lists them.
    usage: [
      "alerts list",
      ...ALERT_ADD_FORMS.map((form) => `alerts add ${form.usage}`),
      "alerts delete <id>",
      "alerts rearm <id>",
    ],
    options: [
      EXCHANGE_OPTION,
      { flags: "--days <n>", description: `Days before the event the alert goes off, 1 to ${MAX_LEAD_DAYS} (default 1); earnings and calendar event alerts` },
      { flags: "--country <code>", description: "The country of a calendar event, as econ --country takes it (CN, US, DE); a code before the name does the same (alerts add CN PMI)" },
      { flags: "--benchmark <symbol>", description: "The listing an RRG alert is measured against; SPY by default, as in RRG" },
      { flags: "--watchlist <name>", description: `A move alert on each listing of the watchlist, up to ${MAX_BULK_ALERTS} (alerts add --watchlist Book up 3%)` },
      { flags: "--session <regular|extended>", description: "Watch regular hours only, or regular and extended hours (default); price and move alerts" },
    ],
    examples: [
      "alerts",
      "alerts add AAPL above 400",
      "alerts add GBPUSD=X moves 0.5%",
      "alerts add HSBA.L BARC.L down 3%",
      "alerts add --watchlist Book up 3%",
      "alerts add VOD.L below 70p",
      "alerts add AAPL pe below 25",
      "alerts add AAPL ps above 12",
      'alerts add NVDA "rsi(14)" under 30',
      'alerts add SPY "ma(50)" crosses above "ma(200)"',
      'alerts add TSLA closes above "ma(200)"',
      "alerts add XLK/SPY above 0.25",
      "alerts add XLE rrg leading",
      "alerts add SMH rrg weakening --benchmark QQQ",
      "alerts add SAN:EPA below 70",
      "alerts add CRWV earnings --days 3",
      "alerts add CRWV earnings results",
      "alerts add CPI --days 1",
      "alerts add \"NBS PMI\"",
      "alerts add \"Industrial Profits\" --country CN --days 2",
      "alerts add AAPL news buyback",
      "alerts add NVDA flow 5m calls sweeps",
      "alerts add IBIT iv above 50",
      "alerts add SPY rr below -6",
      "alerts add XLE 52-week high",
      "alerts add NVDA unusual volume 3x",
      "alerts add AAPL filing 8-K",
      "alerts add TSLA insider sell",
      "alerts add GME short interest increase 20%",
      "alerts add AAPL analyst downgrade",
      "alerts add RIVN hiring slowing",
      "alerts add perps hyperliquid:default:BTC funding above 0.05%",
      "alerts add catalyst type clinical",
      "alerts add congress \"Nancy Pelosi\"",
      "alerts add 13f 1067983",
    ],
  },
  execute: async (rawArgs, ctx) => {
    const args = [...rawArgs];
    const daysFlag = rawArgs.some((arg) => arg === "--days" || arg.startsWith("--days="));
    const daysValue = takeOption(args, "--days");
    const days = daysFlag && daysValue === undefined ? null : daysValue;
    const exchangeOption = takeOption(args, "--exchange");
    const countryFlag = rawArgs.some((arg) => arg === "--country" || arg.startsWith("--country="));
    const countryValue = takeOption(args, "--country");
    const country = countryFlag && countryValue === undefined ? null : countryValue;
    const benchmarkFlag = rawArgs.some((arg) => arg === "--benchmark" || arg.startsWith("--benchmark="));
    const benchmarkValue = takeOption(args, "--benchmark");
    const benchmark = benchmarkFlag && benchmarkValue === undefined ? null : benchmarkValue;
    const watchlistFlag = rawArgs.some((arg) => arg === "--watchlist" || arg.startsWith("--watchlist="));
    const watchlistName = takeOption(args, "--watchlist");
    const sessionFlag = rawArgs.some((arg) => arg === "--session" || arg.startsWith("--session="));
    const sessionMode = takeOption(args, "--session")?.toLowerCase();
    if (sessionFlag && sessionMode !== "regular" && sessionMode !== "extended") ctx.fail("Use --session regular or --session extended (regular and extended hours).");
    const sessionRule = sessionMode === "regular" ? { regularHoursOnly: true as const } : {};
    if (watchlistFlag && !watchlistName?.trim()) ctx.fail("--watchlist takes a watchlist's name: alerts add --watchlist Book up 3%.");
    const action = args[0] ?? "list";
    if (watchlistFlag && action !== "add") ctx.fail("--watchlist is for alerts add: alerts add --watchlist Book up 3%.");
    const now = Date.now();
    const today = newYorkToday(new Date(now));
    const failWith = (error: unknown): never => ctx.fail(errorMessage(error));
    // A symbol whose company moved names the same add on its new symbol.
    const alertRetry = (symbol: string) => `gloom alerts add ${symbol} ${args.slice(2).join(" ")}${sessionMode ? ` --session ${sessionMode}` : ""}`;
    // The listing an alert follows, read as `quote` reads it and held to one that trades (`resolveAlertListing`).
    const requireAlertListing = (typed: string, market: ListingDeps, exchange: string | null | undefined = exchangeOption) =>
      resolveAlertListing(typed, exchange, market, { retry: alertRetry }).catch((error: unknown) => {
        if (error instanceof AlertListingRefusal) return ctx.fail(error.message, error.details);
        throw error;
      });

    const parseAdd = (): AlertAddRequest => {
      try {
        return parseAlertAddArgs(args.slice(1), days, exchangeOption, country, benchmark, watchlistFlag);
      } catch (error) {
        return failWith(error);
      }
    };
    const typedRequest = action === "add" ? parseAdd() : null;
    if (sessionFlag && typedRequest?.kind !== "price" && typedRequest?.kind !== "move") ctx.fail("--session is only for price and move alerts.");
    // A move's listings, each read as `quote` reads it, or a watchlist's as it keeps them, with what was dropped.
    let moves: { listings: MoveListing[]; repeats: number; leftOut: number; watchlist?: string } | null = null;
    if (typedRequest?.kind === "move") {
      const move = typedRequest;
      if (watchlistName && exchangeOption) ctx.fail("--exchange names a symbol's venue; a watchlist's listings keep their own.");
      moves = await withMarketData(ctx, async (opened) => {
        // Signed out, a list's quotes wait for room in the service's allowance rather than being refused.
        const market = { ...opened, dataProvider: await listAddLookups(opened.dataProvider) as typeof opened.dataProvider };
        if (watchlistName) {
          const list = await watchlistListings(market, watchlistName, ctx.fail);
          if (list.listings.length === 0) ctx.fail(`Watchlist "${list.name}" has no listings. Add some with gloom watchlist add ${list.name} <symbols>.`);
          const unique = uniqueInputs(list.listings);
          return { listings: await quoteSavedListings(market, unique.inputs), repeats: 0, leftOut: unique.leftOut, watchlist: list.name };
        }
        const unique = uniqueInputs(move.symbols.map((input) => ({ input })));
        // One symbol, however often it was typed (`ZZZQQQ zzzqqq`), fails the command with why, as a price alert's does;
        // of several, each that fails is named in the summary.
        if (unique.inputs.length === 1) {
          const input = unique.inputs[0]!.input;
          const quoted = await requireAlertListing(input, market);
          const exchange = quoted.listing.exchange || canonicalExchange(quoted.quote.listingExchangeName || quoted.quote.exchangeName);
          return { listings: [{ input, listing: { symbol: quoted.listing.key, ...exchange ? { exchange } : {} }, quote: quoted.quote, notes: quoted.notes }], repeats: unique.repeats, leftOut: 0 };
        }
        const listings = await quoteTypedSymbols(unique.inputs.map((entry) => entry.input), (symbol) => resolveAlertListing(symbol, exchangeOption, market, { retry: alertRetry }));
        return { listings, repeats: unique.repeats, leftOut: unique.leftOut };
      });
    }
    // XLK/SPY is first a listing written with a slash (BRK/B, EUR/USD); one that quotes nothing is the ratio of the two.
    // META:NASDAQ/GOOGL, with a venue before the slash, can only be the ratio.
    const pairListing = typedRequest?.kind === "price" && PAIR_SHAPE.test(typedRequest.symbol)
      ? namesTwoListings(typedRequest.symbol) ? null : await withMarketData(ctx, (market) => resolveAlertListing(typedRequest.symbol, exchangeOption, market, { retry: alertRetry })).catch((error: unknown) => {
        if (!(error instanceof AlertListingRefusal)) throw error;
        if (!notATickerSymbol(error.message)) return ctx.fail(error.message, error.details);
        return null;
      })
      : undefined;
    let request: AlertAddRequest | null = typedRequest;
    if (typedRequest?.kind === "price" && pairListing === null) {
      if (exchangeOption) ctx.fail("A ratio alert names each listing, such as alerts add XLK:NYSEARCA/SPY above 0.25, and takes no --exchange.");
      try {
        request = { kind: "metric", ...parseMetricAlert(`${typedRequest.symbol} ratio ${typedRequest.condition} ${typedRequest.price}`)! };
      } catch (error) {
        failWith(error);
      }
    }
    const research = request && isResearchRequest(request) ? request : null;
    const formRule = request?.kind === "rule" ? request : null;
    const listedSymbol = (request?.kind === "price" || request?.kind === "metric") ? request.symbol
      : research && research.kind !== "iv_spike" ? research.symbol : formRule?.symbol ?? null;
    // Gloom Cloud's research rules follow US listings; hiring and a catalyst's company may list anywhere.
    const usOnly = research ? research.kind === "news" ? "News alerting" : research.kind === "flow" ? "Options flow" : "Options data"
      : formRule?.listing === "us" ? RULE_US_DATA[formRule.event] ?? "This alert" : null;
    // A price alert is kept for the listing `quote` prints for the symbol, and for no symbol that quotes nothing;
    // a news, flow or IV rule on a symbol follows that listing too, and only in the US, where their data is.
    const priced = pairListing ? pairListing : listedSymbol
      ? await withMarketData(ctx, async (market) => {
        const quoted = await requireAlertListing(listedSymbol, market);
        // BTC-USD and ETH-USD have Deribit's options, which OPX and OVDV read: an IV level or risk reversal follows that fit.
        const coinOptions = research?.kind === "iv_level" && listedCoinOptions(quoted.listing.key) != null;
        if (usOnly && !coinOptions) {
          const venue = quoted.listing.exchange || canonicalExchange(quoted.quote.listingExchangeName || quoted.quote.exchangeName);
          const unavailable = research?.kind === "iv_level" ? ivLevelUnavailable(quoted.listing.key, venue, quoted.quote.instrumentType) : null;
          if (unavailable) ctx.fail(unavailable.message, unavailable.details);
          if (!isUsListingExchange(venue)) {
            const { message, details } = await usListingsOnlyMessage(usOnly, quoted.listing, market,
              (key) => `gloom alerts add ${key} ${args.slice(2).join(" ")}`);
            // A coin has no company whose news to follow: a keyword alert reads every story for it.
            ctx.fail(message, research?.kind === "news" && isRoundTheClockCoin(quoted.listing.symbol, venue)
              ? coinNewsHint(quoted.listing.symbol, quoted.quote.name, research.keyword) : details);
          }
        }
        return quoted;
      })
      : null;
    const priceListing = priced?.listing ?? null;
    if (request?.kind === "price" && priced) {
      const error = alertQuoteError({ ...priced.listing, condition: request.condition }, priced.quote);
      if (error) ctx.fail(error);
      priced.listing.exchange = alertVenue(priced.listing) || quoteVenue(priced.quote);
    }
    // A bare coin ticker read as another listing (SOL, a stale company; BTC, the Grayscale trust) gets `quote`'s note
    // naming the coin's pair, before a metric alert names the venue it was read on.
    const coinNote = priced ? coinListingNotes(priced.listing, priced.quote)[0] ?? null : null;
    // GOLD is Gold.com, whose price is no gold future's: `quote` names GC=F beside it, and so does the alert.
    const futureNote = priced && listedSymbol && !exchangeOption && !coinNote
      ? commodityFutureNote(listedSymbol, priced.quote, request?.kind === "price" ? alertRetry : null) : null;
    // What the alert reads now, which it is saved with, so lists and ALRT show it before the app has run.
    let reading: Partial<AlertRule> = {};
    // A daily rule whose close could not be read yet: why, which the add says beside when it is first checked.
    let unread: string | null = null;
    // A ratio or RRG alert's benchmark, as its listing was read.
    const benchmarkNotes: string[] = [];
    if (request?.kind === "metric" && priced) {
      const exchange = canonicalExchange(priced.listing.exchange || priced.quote.listingExchangeName || priced.quote.exchangeName);
      const typedMetric = request.metric;
      if (isRelativeMetric(typedMetric)) {
        // The benchmark is held to a listing that quotes, as the symbol is.
        const reference = await withMarketData(ctx, (market) => requireAlertListing(benchmarkKey(typedMetric), market, null));
        const benchmarkExchange = canonicalExchange(reference.listing.exchange || reference.quote.listingExchangeName || reference.quote.exchangeName);
        if (reference.listing.symbol === priced.listing.symbol && benchmarkExchange === exchange) {
          ctx.fail(`${typedMetric.kind === "rrg" ? "An RRG alert" : "A ratio alert"} compares two listings; ${priced.listing.symbol} is on both sides.`);
        }
        request.metric = { ...typedMetric, benchmark: reference.listing.symbol, ...(benchmarkExchange ? { benchmarkExchange } : {}) };
        // Never save a rule its own list would refuse to read back.
        if (!validMetricRule({ ...request, targetPrice: request.price })) ctx.fail(`${reference.listing.key} cannot be a benchmark: relative strength alerts compare two US listings.`);
        benchmarkNotes.push(...reference.notes);
      }
      const preview = { ...createAlert(priced.listing.symbol, request.condition, request.price, exchange), metric: request.metric };
      // A listing without a published close calendar can never be checked; anything else is saved and checked as it can be.
      const unavailable = metricAvailabilityError(preview);
      if (unavailable) ctx.fail(unavailable);
      try {
        const value = await withMarketData(ctx, market => metricReadings(market.dataProvider, now)(preview));
        reading = metricReadingFields(value, now);
      } catch (error) {
        const message = errorMessage(error);
        // A valuation the inputs cannot give is refused; a daily close not yet final, or history not there yet, is read once it is.
        if (!isDailyMetric(request.metric)) ctx.fail(message);
        unread = message;
      }
      if (priced.quote.currency) reading.lastQuoteCurrency = priced.quote.currency;
      priced.listing.exchange = exchange;
    }
    // A London line's level is in the pence its quote shows: `70p`, or 70 where 70 in pounds is far off its price.
    let penceNote: string | null = null;
    if (request?.kind === "price" && request.currency && !priced) ctx.fail(alertCurrencyMismatch(request.currency, undefined, request.symbol)!);
    if (request?.kind === "price" && priced) {
      try {
        if (alertCurrencyMismatch(request.currency, priced.quote.currency, priced.listing.key)) {
          const typed = request;
          const { quote, listing } = priced;
          await withMarketData(ctx, (market) => assertAlertCurrency(typed, quote, listing.key, market.dataProvider));
        }
        const level = levelInQuoteUnit(request, priced.quote, priced.listing.key);
        request.price = level.price;
        penceNote = level.note;
      } catch (error) {
        failWith(error);
      }
    }
    // The book may have changed while the listing lookup was in flight.
    const checkedAt = Date.now();
    if (request?.kind === "price" && priced && isCurrentAlertQuote(priced.quote, checkedAt)) {
      // The price it is added at is its first reading and the baseline a crossing is measured from, as Add Alert keeps it.
      // For `--session regular` outside regular hours, store a verified regular close for display only without setting a crossing baseline.
      const accepted = acceptsAlertSession(sessionRule, priced.quote);
      const effectiveQuote = sessionRule.regularHoursOnly
        ? regularSessionAlertQuote(priced.quote)
        : (() => {
            const price = lastPrice(priced.quote);
            return price != null ? { ...priced.quote, price } : null;
          })();
      reading = effectiveQuote
        ? accepted
          ? quoteAlertFields(effectiveQuote, checkedAt)
          : displayOnlyQuoteAlertFields(effectiveQuote, checkedAt)
        : alertQuoteListingFields(priced.quote);
    } else if (request?.kind === "price" && priced && sessionRule.regularHoursOnly) {
      reading = alertQuoteListingFields(priced.quote);
    }
    if (request?.kind === "price" && request.thousandsDot && priced) {
      const question = thousandsDotMessage(request, priced.listing.key, lastPrice(priced.quote), exchangeOption);
      if (question) ctx.fail(question);
    }
    if (request?.kind === "price" && priced) {
      // A target ten times away is a slip or another instrument's price, such as bitcoin's on the BTC fund.
      const referencePrice = sessionRule.regularHoursOnly ? priced.quote.price : lastPrice(priced.quote);
      const far = farTargetMessage(priced.listing.key, request.price, referencePrice, coinNote ?? futureNote, isPenceQuotedLine(priced.quote));
      if (far) ctx.fail(far);
    }
    // What a typed listing was read as (7203:TSE as 7203:JPX, MXN as MXN:FWB2), said beside what was added.
    // A bare ticker that is also a series' name (DVOL, a fund, and Deribit's bitcoin volatility index) names what it was saved on.
    const seriesNote = priced && (request?.kind === "price" || request?.kind === "metric") && !exchangeOption && listedSymbol
      && !listedSymbol.includes(":") && !PAIR_SHAPE.test(listedSymbol)
      ? await withMarketData(ctx, (market) => sameNameSeriesNote(listedSymbol, priced, market.findCatalogSeriesNamed?.(listedSymbol), request))
      : null;
    const fxControlNote = priced
      ? (() => {
          const control = fxSymbolSpotRate(priced.quote.symbol || priced.listing.symbol, priced.listing.exchange || priced.quote.listingExchangeName || priced.quote.exchangeName);
          return control ? controlledSpotRateNote([control.currency]) : null;
        })()
      : null;
    let read = [...priced?.notes ?? [], ...coinNote ? [coinNote] : [], ...futureNote ? [futureNote] : [], ...seriesNote ? [seriesNote] : [], ...benchmarkNotes, ...penceNote ? [penceNote] : [], ...fxControlNote ? [fxControlNote] : []];
    let newEventRule: EventAlertRule | null = null;
    let newResearchRule: EventAlertRule | null = null;
    // A contract typed loosely is the one listed contract it names, read from the chain; one past its expiry is
    // kept as typed, for the rule to refuse it as expired.
    if (research?.kind === "iv_spike" && research.loose) {
      const { loose, contract: typedContract } = research;
      const resolved = await withMarketData(ctx, (market) => resolveLooseOptionContract(typedContract, loose, (expiration) => {
        if (!market.dataProvider.getOptionsChain) throw new Error(`Option chains cannot be read here to find ${typedContract}.`);
        return market.dataProvider.getOptionsChain(loose.root, "", expiration);
      }, now)).catch(failWith);
      research.contract = resolved.contract;
      if (resolved.readAs) read = [...read, resolved.readAs];
    }
    if (research) {
      const typed = priceListing?.exchange ? canonicalExchange(priceListing.exchange) : "";
      const { kind, values } = researchFormValues(
        research.kind === "iv_spike" ? research : { ...research, symbol: priceListing?.symbol ?? null } as ResearchAddRequest,
        RESEARCH_EXCHANGES.has(typed) ? typed : "US",
      );
      try {
        newResearchRule = createResearchAlert(kind, values);
      } catch (error) {
        ctx.fail(errorMessage(error));
      }
    }
    if (formRule?.thirteenFFilerOf && priceListing) {
      // The fund the company files its 13F as: the CIK its SEC filings are listed under.
      const filer = await withMarketData(ctx, (market) => market.dataProvider.getSecFilings?.(priceListing.symbol, 1, priceListing.exchange))
        .then((filings) => filings?.[0] ?? null, (error: unknown) => ctx.fail(`${priceListing.key}'s SEC filer could not be read for its 13F alert: ${errorMessage(error)}`));
      if (!filer?.cik) ctx.fail(`${priceListing.key} has no SEC filer to follow 13F filings for. A 13F alert follows a fund by its CIK: gloom alerts add 13f 1067983.`);
      const cik = filer!.cik.replace(/^0+/, "");
      Object.assign(formRule, { symbol: null, values: { value: cik } });
      read = [...read, `A 13F alert follows ${priceListing.key}'s filer, ${filer!.companyName || "its company"} (CIK ${cik}), as gloom alerts add 13f ${cik} does.`];
    }
    if (formRule) {
      try {
        newResearchRule = createFormRule(formRule, formRule.thirteenFFilerOf ? null : priceListing);
      } catch (error) {
        ctx.fail(errorMessage(error));
      }
    }
    // A release named from the calendar, with what the words were read as and what else they name.
    let newRelease: CalendarEventChoice | null = null;
    // CPI and FOMC, typed so or named by one of their calendar rows (CPI y/y, Fed Interest Rate Decision).
    let macro: { event: MacroAlertEvent; leadDays: number } | null = request?.kind === "macro" ? request : null;
    let calendar: readonly EconEvent[] | null = null;
    if (request?.kind === "release") {
      const events = await loadAlertCalendar(now).catch((error: unknown) =>
        ctx.fail(calendarUnavailableMessage(request.query, request.country, errorMessage(error))));
      calendar = events;
      const match = matchCalendarEvent(request.query, request.country, events, now);
      if (match.kind !== "match") {
        return ctx.fail(match.kind === "none"
          ? noReleaseMessage(request.query, request.country, match.suggestions, match.renamed)
          : severalCountriesMessage(request.query, match.choices));
      }
      const { choice, others } = match;
      const macroEvent = macroEventNamed(choice);
      if (macroEvent) {
        macro = { event: macroEvent, leadDays: request.leadDays };
        read = [`Read "${request.query}" as the ${MACRO_EVENT_NAMES[macroEvent]} alert, which follows ${calendarEventLabel({ event: choice.name, country: choice.country })}.`];
      } else {
        newRelease = choice;
        read = releaseReadNotes(request.query, choice, others, match.renamed);
        const target: ScheduledEventTarget = { kind: "release", event: choice.name, country: choice.country, ...(choice.publisher ? { publisher: choice.publisher } : {}) };
        try {
          newEventRule = createScheduledAlert(target, request.leadDays, choice.next ? dateKey(choice.next.date) : null);
          // Its print time, which the Events tab and `fn ALRT` show beside the day.
          const at = choice.next ? releaseInstant(choice.next) : null;
          if (at != null) newEventRule.eventTime = new Date(at).toISOString().replace(/\.000Z$/, "Z");
        } catch (error) {
          ctx.fail(errorMessage(error));
        }
      }
    }
    // When CPI or FOMC came out earlier today: its figures are not sent to an alert set after them.
    let macroOutAt: number | null = null;
    const earnings = request?.kind === "earnings" ? request : null;
    if (macro || earnings) {
      const target: ScheduledEventTarget = macro
        ? { kind: "macro", event: macro.event }
        : await requireListingArg(earnings!.symbol, exchangeOption, ctx)
          .then(async (listing) => {
            read = listingReadNotes(listing);
            if (listing.exchange) return { kind: "earnings" as const, symbol: listing.symbol, exchange: listing.exchange };
            // A bare symbol is the listing `quote` reads it as: D05 and "Singtel" are on SGX, which earnings alerts do not follow.
            const abroad = await withMarketData(ctx, (market) => earningsListingVenue(earnings!.symbol, market, { retry: alertRetry })
              .catch((error: unknown) => error instanceof AlertListingRefusal ? ctx.fail(error.message, error.details) : Promise.reject(error)));
            read.push(...abroad.notes);
            return abroad.exchange
              ? { kind: "earnings" as const, symbol: abroad.symbol, exchange: abroad.exchange }
              : { kind: "earnings" as const, symbol: listing.symbol, exchange: listing.exchange };
          });
      const lead = earnings?.results ? "results" as const : (macro ?? earnings!).leadDays;
      // A listing the rule cannot follow fails before any request.
      try {
        createScheduledAlert(target, lead, null);
      } catch (error) {
        ctx.fail(errorMessage(error));
      }
      const eventDate = target.kind === "earnings"
        ? await withMarketData(ctx, (market) => requireEventDate(target, scheduledEventSources(market.dataProvider), today, (message) => ctx.fail(message)))
        : await requireEventDate(target, scheduledEventSources(null), today, (message) => ctx.fail(message));
      newEventRule = createScheduledAlert(target, lead, eventDate);
      if (target.kind === "macro" && eventDate === today) {
        const events = calendar ?? await loadAlertCalendar(now).catch(() => {
          // Intentional ignore: without the calendar the alert is added as before, only without saying today's release is out.
          return null;
        });
        const row = events ? releaseRowOn(target, eventDate, events) : null;
        const at = row ? releaseInstant(row) : null;
        if (at != null && at <= now) macroOutAt = at;
      }
    }

    if (action === "list") {
      // An IV level's last reading is this device's, beside the rules, as are a move rule's and whether it went off this session.
      const { alerts, alertsError, events, checks, session } = await withConfigData(ctx, (config) => {
        const stores = readAlertStores(config.config);
        return {
          ...stores,
          alerts: withMoveChecks(stores.alerts, savedMoveChecks(config)),
          checks: readIvLevelChecks(config.persistence?.pluginState?.get(ALERTS_PLUGIN_ID, resumeStateKey(IV_LEVEL_CHECKS_KEY))?.value),
          session: savedSession(config),
        };
      });
      // Earnings dates come through market data; CPI, FOMC and calendar dates do not need it.
      const lookup = (targets: ScheduledEventTarget[]) => targets.some((target) => target.kind === "earnings")
        ? withMarketData(ctx, (market) => lookupScheduledDates(targets, scheduledEventSources(market.dataProvider), today, now))
        : lookupScheduledDates(targets, scheduledEventSources(null), today, now);
      const [{ dates, warnings }, cloud] = await Promise.all([listEventDates(events.rules, now, lookup), cloudRuleStates(events.rules, session)]);
      const rows = [
        ...alerts.map(priceRow),
        ...events.rules.map((rule) => eventRow(rule, now, dates.has(rule.id) ? dates.get(rule.id) : rule.eventDate, checks[rule.id], cloud, !!session,
          checksProRules(!!session, apiClient.getCurrentUser()))),
      ];
      const waiting = rows.filter((row) => row.status === NEEDS_SIGN_IN).length;
      // The Pro note `alerts add` prints, once for the list: options flow and IV spikes are checked only with Pro.
      const proRules = events.rules.filter(checkedOnlyWithPro);
      const fxControlNotes = [...new Set(alerts.flatMap((alert) => {
        const control = fxSymbolSpotRate(alert.symbol, alert.exchange || alert.lastQuoteExchange);
        const note = control ? controlledSpotRateNote([control.currency]) : null;
        return note ? [note] : [];
      }))];
      const allWarnings = [...(alertsError ? [alertsError] : []), ...(events.error ? [events.error] : []), ...warnings, ...cloud.warning ? [cloud.warning] : [],
        ...fxControlNotes,
        ...waiting ? [needsSignInNote(waiting)] : [],
        ...proRules.length ? [needsProNote(proRules, rows.filter((row) => row.status === NEEDS_PRO).length)] : []];
      ctx.printResult({ data: rows, ...(allWarnings.length ? { warnings: allWarnings } : {}) }, {
        rows: (data) => data.map(textRow),
        csvTrailingColumns: AUDIT_COLUMNS,
        textColumns: [
          { key: "id", header: "ID", shrink: false },
          { key: "kind", header: "Kind" },
          // A price or technical alert names the listing it is checked on, in its currency.
          { key: "target", header: "Target", format: (value, row) => row.currency ? listingWithCurrency(String(row.listing), String(row.currency)) : String(value ?? "") },
          { key: "trigger", header: "Trigger" },
          { key: "eventDate", header: "Event Date" },
          { key: "status", header: "Status" },
          { key: "lastReading", header: "Last Reading" },
          { key: "lastReadingFeed", header: "Feed", optional: true },
          // ISO 8601 in UTC, as CSV writes it.
          { key: "createdAt", header: "Created", format: (value) => String(value ?? "") },
          { key: "triggeredAt", header: "Triggered", optional: true, format: (value) => String(value ?? "") },
          { key: "session", header: "Session", optional: true },
          { key: "comparatorReading", header: "Against", optional: true },
          { key: "benchmarkListing", header: "Benchmark", optional: true },
        ],
        empty: "No alerts. Add one with gloom alerts add AAPL above 400, alerts add CRWV earnings --days 3, alerts add CPI --days 1, or alerts add CN PMI.",
      });
      return;
    }

    await withConfigData(ctx, async (config) => {
      const stores = readAlertStores(config.config);
      const { pluginState, alertsError, levelErrors, events } = stores;
      // Move rules as this device reads them; saving writes the rules alone (`writeLevelAlertStores`).
      const alerts = withMoveChecks(stores.alerts, savedMoveChecks(config));
      // A move rule's readings are this device's, kept beside its alert log; a dry run keeps nothing.
      const keepMoveChecks = (update: (checks: Record<string, MoveCheck>) => Record<string, MoveCheck>) => {
        const state = config.persistence?.pluginState;
        if (ctx.cliOptions.dryRun || !state) return;
        try {
          state.set(ALERTS_PLUGIN_ID, resumeStateKey(MOVE_CHECKS_KEY), update(savedMoveChecks(config)));
        } catch (error) {
          logFailure("alerts.cli", "Keep move alert readings failed")(error);
        }
      };
      const save = async (next: { alerts?: AlertRule[]; events?: EventAlertRule[] }) => {
        if (next.alerts) for (const [key, value] of Object.entries(writeLevelAlertStores(next.alerts))) {
          if (levelErrors[key] && value !== "[]") ctx.fail(levelErrors[key]!);
        }
        const nextConfig = {
          ...config.config,
          pluginConfig: {
            ...config.config.pluginConfig,
            [ALERTS_PLUGIN_ID]: {
              ...pluginState,
              ...(next.alerts ? Object.fromEntries(Object.entries(writeLevelAlertStores(next.alerts)).filter(([key]) => !levelErrors[key])) : {}),
              // Each list keeps what it holds of kinds this version does not know; IV levels go in their own.
              ...(next.events ? writeEventAlertStores(events.lists, next.events) : {}),
            },
          },
        };
        if (!ctx.cliOptions.dryRun) await saveConfig(nextConfig);
      };
      // Saved event alerts that do not read are never written over.
      const requireEvents = () => {
        if (events.error) ctx.fail(events.error);
        return events.rules;
      };
      // Each rule created, re-armed or deleted here goes in this device's alert log, beside the alerts that fired.
      const record = (action: AlertLogAction, rule: AlertRule | EventAlertRule | Parameters<typeof alertChangeEntry>[1]) => {
        const state = config.persistence?.pluginState;
        if (ctx.cliOptions.dryRun || !state) return;
        const token = savedSession(config);
        let logKey: string | null = firedLogStateKey(null);
        if (token) {
          logKey = null;
          for (const key of ["resume:session", "session"] as const) {
            const saved = state.get<{ sessionToken?: unknown; user?: { id?: unknown } | null }>("gloomberb-cloud", key, 1)?.value;
            if (saved && saved.sessionToken === token && typeof saved.user?.id === "string" && saved.user.id) {
              logKey = firedLogStateKey(saved.user.id);
              break;
            }
          }
        }
        try {
          appendAlertLog({
            get: (key) => state.get(ALERTS_PLUGIN_ID, resumeStateKey(key))?.value,
            set: (key, value) => state.set(ALERTS_PLUGIN_ID, resumeStateKey(key), value),
          }, [alertChangeEntry(action, "ruleId" in rule ? rule : alertLogRule(rule), Date.now())], logKey);
        } catch (error) {
          logFailure("alerts.cli", "Record alert change failed")(error);
        }
      };

      if (request?.kind === "move" && moves) {
        const plan = planMoveAlerts({ ...request, ...sessionRule }, moves.listings, alerts);
        const single = moves.listings.length === 1 && !moves.watchlist;
        const rule = moveRuleWords({ condition: request.condition, targetPrice: request.percent });
        if (single && plan.existing[0]) {
          const existing = plan.existing[0].alert;
          const rearm = existing.status === "triggered" ? "; it went off this session and arms again in the next" : "";
          ctx.fail(`${formatAlertDescription(existing)} already exists as alert ${existing.id}${rearm}. Nothing was added.`);
        }
        // One symbol that made no alert fails with why, never prints an alert it did not make.
        if (single && plan.added.length === 0) ctx.fail(plan.failed[0]?.error ?? "No move alert was added.");
        if (plan.added.length === 0 && !single) {
          ctx.fail(`No move alert was added: ${[plan.existing.length ? `${plan.existing.length} already set` : "", plan.failed.length ? `${plan.failed.length} not quoted` : ""].filter(Boolean).join(", ")}.`,
            moveSummaryLines(plan, moves).join("\n") || undefined);
        }
        await save({ alerts: [...alerts, ...plan.added] });
        // The reading each was added on is its first, on this device, until the app's next check.
        keepMoveChecks((checks) => ({ ...checks, ...moveChecksOf(plan.added) }));
        // One entry for the add, however many alerts it made: "109 move alerts up 3.00% on Book's listings: 1605:JPX, … and 106 more".
        if (plan.added.length === 1) record("created", plan.added[0]!);
        else if (plan.added.length > 1) record("created", bulkMoveLogRule(plan.added, moves.watchlist));
        const moveFxNotes = [...new Set(plan.added.flatMap((alert) => {
          const control = fxSymbolSpotRate(alert.symbol, alert.exchange || alert.lastQuoteExchange);
          const note = control ? controlledSpotRateNote([control.currency]) : null;
          return note ? [note] : [];
        }))];
        const notes = [...request.readAs ? [request.readAs] : [], ...moves.listings.flatMap((entry) => entry.notes ?? []), ...moveFxNotes];
        if (single) {
          const alert = plan.added[0]!;
          const nowText = moveNowText(alert, now);
          ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, alert }, ...(notes.length ? { warnings: notes } : {}) }, {
            text: (data) => `Added alert ${data.alert.id}: ${formatAlertDescription(data.alert)} (${MOVE_REARM}).${nowText ? ` ${capitalize(nowText)}.` : alert.regularHoursOnly ? " Waiting for a regular-hours quote." : ""}${dryRunNote(data.dryRun)}\n${MOVE_DELIVERY}`,
          });
          return;
        }
        const source = moves.watchlist ? `on ${moves.watchlist}'s listings` : "";
        ctx.printResult({
          data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, added: plan.added,
            existing: plan.existing.map((entry) => ({ input: entry.input, id: entry.alert.id })), failed: plan.failed,
            repeats: moves.repeats, leftOut: moves.leftOut },
          ...(notes.length ? { warnings: notes } : {}),
        }, {
          text: (data) => [
            `Added ${data.added.length} move ${data.added.length === 1 ? "alert" : "alerts"}${source ? ` ${source}` : ""}: ${rule} from the previous close (${MOVE_REARM}).${dryRunNote(data.dryRun)}`,
            ...data.added.length ? [`  ${MOVE_DELIVERY}`] : [],
            ...data.added.length ? [`  By venue: ${venueCounts(data.added)}.`] : [],
            ...moveSummaryLines(plan, moves),
          ].join("\n"),
        });
        return;
      }
      if (request?.kind === "price" || request?.kind === "metric") {
        const { condition } = request;
        const symbol = requireArg(priceListing?.key, ADD_USAGE, ctx);
        const alert: AlertRule = { ...createAlert(symbol, condition, request.price, priceListing?.exchange),
          ...(request.kind === "price" && priced?.quote.currency ? { listingCurrency: priced.quote.currency } : {}), ...sessionRule, ...(request.kind === "metric" ? { metric: request.metric } : {}),
          // A London line's level is shown in pence from the first, before any check has read its quote.
          ...request.kind === "price" && priced ? {
            lastQuoteCurrency: priced.quote.currency || undefined, lastQuotePence: isPenceQuotedLine(priced.quote) || undefined,
          } : {}, ...reading };
        // The same rule on the same listing is one alert: a second add names it and adds nothing.
        const existing = alerts.find((entry) => sameLevelRule(entry, alert));
        if (existing) {
          const rearm = existing.status === "triggered" ? `; it went off, so re-arm it with gloom alerts rearm ${existing.id}` : "";
          ctx.fail(`${alertLogRule(alert).rule} already exists as alert ${existing.id}${rearm}. Nothing was added.`);
        }
        await save({ alerts: [...alerts, alert] });
        record("created", alert);
        // A daily rule is first judged on the first close after it was set, once that close has settled.
        // An RRG quadrant, on the last session of that week.
        const weekly = alert.metric?.kind === "rrg";
        const daily = !!alert.metric && isDailyMetric(alert.metric);
        const firstCheck = daily ? firstDailyCheck(alert.exchange, now, weekly) : null;
        const checkedPrice = alertDisplayPrice(alert);
        // An above or below rule that already holds goes off at its first check, not on the next cross: said with the reading.
        const alreadyMet = alert.metric
          ? levelAlreadyMet(alert.condition, alert.lastCheckedPrice, alert.lastCheckedTarget)
          : levelAlreadyMet(alert.condition, checkedPrice, alert.targetPrice);
        const regularClosed = !!alert.regularHoursOnly && !!priced && !acceptsAlertSession(sessionRule, priced.quote);
        const level = alert.metric?.kind === "close_ma" ? "it" : alert.metric ? String(alert.targetPrice) : alertPriceText(alert, alert.targetPrice);
        const met = alreadyMet ? `, already ${alert.condition} ${level}${daily ? "" : regularClosed ? ", so it goes off at the next regular session" : ", so it goes off at the next check"}` : "";
        const goesOffThen = daily && alreadyMet ? ` It goes off then if it is still ${alert.condition}.` : "";
        const notes = [
          alert.metric ? unread ? `Not read yet: ${unread.replace(/\.$/, "")}.` : `${metricReadingNote(alert)}${met}.`
            : checkedPrice != null ? `Last price ${alertPriceWithCurrency(alert, checkedPrice)}${readingSessionWords(alert)} · ${alertQuoteTime(alert.lastQuoteUpdatedAt)}${met}.` : alert.regularHoursOnly ? "Waiting for a regular-hours quote." : null,
          firstCheck ? `First checked on the ${firstCheck.day} ${weekly ? "weekly close" : "close"}, from ${formatReaderClockLabel(firstCheck.at)}.${goesOffThen}`
            : goesOffThen ? `It goes off on the first close it is checked on if it is still ${alert.condition}.` : null,
        ].filter(Boolean).join(" ");
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, alert,
          ...alreadyMet ? { alreadyMet } : {},
          ...firstCheck ? { firstCheck: { close: firstCheck.day, at: isoUtc(firstCheck.at) } } : {},
          ...unread ? { unread } : {} }, ...(read.length > 0 ? { warnings: read } : {}) }, {
          // The delivery, as docs/usage.md states it, before any full stop, which after the price would read as part of it (below 81.).
          // The listing with its venue, the level at its precision and in its unit: `VOD:LSE below 70.00p`, `GBPUSD=X below 1.33750`.
          text: (data) => `Added alert ${data.alert.id}: ${data.alert.metric ? metricDescription(data.alert)
            : `${alertListing(data.alert)} ${condition} ${alertPriceWithCurrency(data.alert, data.alert.targetPrice)}${priced && isSharePriceQuote(priced.quote) ? " per share" : ""}`} (${PRICE_DELIVERY}).${notes ? ` ${notes}` : ""}${dryRunNote(data.dryRun)}`,
        });
        return;
      }
      if (newResearchRule) {
        const rule = newResearchRule;
        const rules = requireEvents();
        const existing = rules.find((entry) => entry.kind === rule.kind && entry.target === rule.target && entry.value.toLowerCase() === rule.value.toLowerCase());
        if (existing) ctx.fail(`This alert already exists (ID ${existing.id}). Nothing was added.`);
        if (rules.length >= MAX_EVENT_ALERTS) ctx.fail(`Keep at most ${MAX_EVENT_ALERTS} event alerts. Delete one with gloom alerts delete <id>.`);
        await save({ events: [...rules, rule] });
        record("created", rule);
        const delivery = research ? researchDelivery(research.kind) : ruleDelivery(formRule!.event);
        // Saved signed out, it waits on a sign-in, and `alerts list` and ALRT say so until there is one.
        // Options flow and an IV spike wait on Pro, which a free sign-in does not bring.
        const session = savedSession(config);
        const needsPro = checkedOnlyWithPro(rule) && !checksProRules(!!session, apiClient.getCurrentUser());
        const needsSignIn = !needsPro && checkedWhenSignedIn(rule) && !session;
        const signIn = needsPro ? savedWithoutProNote(rule) : needsSignIn
          ? " It needs sign-in: nothing checks it while you are signed out. Open the app (gloom) and log in or sign up free from the command bar (Ctrl+P, Log In or Sign Up)."
          : "";
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, alert: rule,
          ...needsPro ? { status: NEEDS_PRO } : needsSignIn ? { status: NEEDS_SIGN_IN } : {} },
          ...(read.length > 0 ? { warnings: read } : {}) }, {
          text: (data) => `Added alert ${data.alert.id}: ${alertKindLabel(rule.kind)} ${eventAlertTarget(rule)} (${delivery}).${signIn}${dryRunNote(data.dryRun)}`
            + (rule.kind === "iv_level" && priceListing?.symbol === "FXY" ? `\n${FXY_IV_NOTE}` : ""),
        });
        return;
      }
      if (newEventRule) {
        const rule = newEventRule;
        const rules = requireEvents();
        const scheduled = readScheduledRule(rule)!;
        const name = scheduledEventName(scheduled.target);
        const existing = rules.find((entry) => entry.kind === rule.kind && entry.value.toLowerCase() === rule.value.toLowerCase());
        if (existing) ctx.fail(scheduled.trigger === "results"
          ? `An alert for ${name} results already exists (ID ${existing.id}). Nothing was added.`
          : `An alert ${plural(scheduled.leadDays, "day")} before ${name} already exists (ID ${existing.id}). Nothing was added.`);
        if (rules.length >= MAX_EVENT_ALERTS) ctx.fail(`Keep at most ${MAX_EVENT_ALERTS} event alerts. Delete one with gloom alerts delete <id>.`);
        await save({ events: [...rules, rule] });
        record("created", rule);
        const eventDate = rule.eventDate ?? null;
        const due = !!eventDate && scheduledPhase(eventDate, scheduled.leadDays, undefined, scheduledToday(scheduled.target, now)) === "due";
        const release = followsRelease(scheduled.target);
        // A release that prints no figures (a plenum, a speech) alerts only before it.
        const prints = release && (!newRelease?.next || expectsFigures(newRelease.next));
        const delivery = release ? ", only while it is running" : " while it is running, or on your phone with Cloud sync";
        const when = !eventDate ? null : newRelease?.next ? releaseWhen(newRelease.next) : `on ${eventDate}`;
        const reminder = !eventDate
          ? scheduled.target.kind === "earnings" ? "waiting for the next earnings date to be published" : "the app alerts once the calendar lists its next date, about two weeks ahead"
          : macroOutAt != null ? `it came out today at ${formatReaderClockLabel(macroOutAt)}, so the app alerts before the next one`
          : due ? "already reached, so the app alerts at its next check" : `the app alerts on ${leadStartDate(eventDate, scheduled.leadDays)}`;
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun, dryRun: ctx.cliOptions.dryRun, alert: rule,
          ...newRelease ? { release: releaseData(newRelease) } : {} }, ...(read.length > 0 ? { warnings: read } : {}) }, {
          // Delivery, as docs/usage.md states it: CPI, FOMC and calendar releases notify in the running app only; earnings also reach the phone,
          // which Gloom Cloud alerts with the same results once the actual EPS is stored for a results alert.
          text: (data) => scheduled.trigger === "results"
            ? `Added alert ${data.alert.id}: ${name}${eventDate ? ` on ${eventDate}` : ""}, when results are out (the app alerts once the actual EPS is in while it is running, and with Cloud sync your phone gets the same alert).${eventDate ? "" : " Waiting for the next earnings date to be published."}${dryRunNote(data.dryRun)}`
            : `Added alert ${data.alert.id}: ${name}${when ? ` ${when}` : ""}, ${plural(scheduled.leadDays, "day")} before${prints ? " and when it prints" : ""} (${reminder}${
              prints ? ", and with the actual, forecast and prior once out" : ""}${delivery}).${dryRunNote(data.dryRun)}`,
        });
        return;
      }
      // `remove`, as the command's own description says it does, and `rm` delete as `delete` does.
      if (action === "delete" || action === "remove" || action === "rm") {
        const id = requireArg(args[1], "Usage: gloom alerts delete <id>", ctx);
        const level = alerts.find((alert) => alert.id === id) ?? null;
        const rule = level ? null : events.rules.find((entry) => entry.id === id) ?? null;
        if (!level && !rule && alertsError) ctx.fail(alertsError);
        if (level) await save({ alerts: alerts.filter((alert) => alert.id !== id) });
        if (rule) await save({ events: requireEvents().filter((entry) => entry.id !== id) });
        const gone = level ?? rule;
        if (gone) record("deleted", gone);
        const changed = !!gone;
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun && changed, dryRun: ctx.cliOptions.dryRun, id } }, {
          text: (data) => changed
            ? `Deleted alert ${id}.${dryRunNote(data.dryRun)}`
            : cliStyles.muted(`No alert with ID ${id}.`),
        });
        return;
      }
      if (action === "rearm") {
        const id = requireArg(args[1], "Usage: gloom alerts rearm <id>", ctx);
        const level = alerts.find((alert) => alert.id === id) ?? null;
        const rule = level ? null : events.rules.find((entry) => entry.id === id) ?? null;
        if (!level && !rule && alertsError) ctx.fail(alertsError);
        // An alert still waiting to go off has nothing to re-arm, and is left as it is.
        const active = level ? level.status === "active" : rule ? eventRuleArmed(rule, now) : false;
        // A move rule that went off this session is armed again on this device, where it went off: its reading goes, the rule stays.
        if (level?.move && !active) keepMoveChecks((checks) => Object.fromEntries(Object.entries(checks).filter(([key]) => key !== id)));
        else if (level && !active) await save({ alerts: alerts.map((alert) => alert.id === id ? rearmAlert(alert) : alert) });
        if (rule && !active) {
          // A scheduled alert alerts again for its coming event; any other event alert resumes.
          const next = readScheduledRule(rule) ? rearmScheduledAlert(rule)
            : rule.kind === "iv_level" && rule.triggeredAt ? rearmIvLevelAlert(rule)
            : rule.status === "paused" ? toggleEventAlert(rule) : rule;
          await save({ events: requireEvents().map((entry) => entry.id === id ? next : entry) });
        }
        const found = level ?? rule;
        if (found && !active) record("rearmed", found);
        ctx.printResult({ data: { changed: !ctx.cliOptions.dryRun && !!found && !active, dryRun: ctx.cliOptions.dryRun, id, ...active ? { active: true } : {} } }, {
          text: (data) => !found ? cliStyles.muted(`No alert with ID ${id}.`)
            : active ? cliStyles.muted(`Alert ${id} is already active; nothing to re-arm.`)
            : `Re-armed alert ${id}.${dryRunNote(data.dryRun)}`,
        });
        return;
      }
      ctx.fail("Usage: gloom alerts list|add|delete|rearm");
    });
  },
};
