import { ListingArgError } from "../../../../cli/listing-arg/error";
import { servedFromSavedCopy } from "../../../../data/saved-copies";
import { MarketDataCoordinator, resolveEntryValue, savedCopyEntryAt } from "../../../../market-data/coordinator";
import { formatMarketPrice, formatSignedMarketPrice, liveQuoteFormatOptions } from "../../../../market-data/market/format";
import { loadModelDividendYield } from "../../../../market-data/model-dividend-yield";
import { atRegularSessionPrice } from "../../../../market-data/quotes/regular-session-valuation";
import {
  coinOptionsAlias,
  coinOptionsAlternativesText,
  coinOptionsExchange,
  coinWithoutOptionsRefusal,
  fxVolatilityPair,
  isCoinWithoutOptions,
  isOptionsUnavailableError,
  listedCoinOptions,
  listedOptionsAlternative,
  optionsListingCoverageTitle,
  optionsUnavailableDetails,
  optionsUnavailableTitle,
} from "../../../../market-data/options-alternatives";
import type { OptionsRequest } from "../../../../market-data/request-types";
import type { QueryEntry } from "../../../../market-data/result-types";
import { listingFateEmpty, loadListingFate } from "../../../../tickers/listing-fate";
import { reconcileUsDailyClose } from "../../../../time-series/session-bar";
import type { OptionContract, OptionsChain, Quote, TickerFinancials } from "../../../../types/financials";
import type {
  HeadlessBundleSection,
  HeadlessPaneColumn,
  HeadlessPaneDefinition,
  HeadlessPaneEntry,
  HeadlessPaneFreshness,
  HeadlessPaneRow,
  PaneReportOptionDef,
} from "../../../../types/plugin";
import type { TickerRecord } from "../../../../types/ticker";
import { formatShortDate } from "../../../../utils/datetime-format";
import { canonicalTickerKey, displayTickerKey, parsePublicTickerKey } from "../../../../utils/exchanges";
import { formatFixed, signedFixed, MISSING_VALUE, formatCompact, formatPercentRaw } from "../../../../utils/format";
import { isFiniteNumber } from "../../../../utils/guards";
import { logFailure } from "../../../../utils/log-failure";
import {
  OPTION_EXPIRATION_FORMAT,
  OPTION_EXPIRATION_PLACEHOLDER,
  expirationOptionSeconds,
  expiredExpiryText,
  expiryIsoDate,
  findListedExpiry,
  formatDaysToExpiry,
  isLiveOptionExpiry,
  missingExpiryMessage,
  optionExpiryVenue,
  readOptionExpiration,
  settlementStampTime,
} from "../../../../utils/option-expiry";
import { defaultOptionsChainRequest, formatExpDate, formatStrikeLabel, optionsListingAbroad, resolveOptionsTarget } from "../../../../utils/options";
import { loadFuturesCurve } from "../../commodities/futures-curve/client";
import type { YieldPoint } from "../../macro/yield-curve/treasury-data";
import { withQuotesUnderIntrinsicMarked } from "../../shared/volatility";
import { OPTION_IV_UNIT, isMarkedChain, optionChainAsOf, optionGreekClock, optionIvFields } from "../../shared/volatility/option-export";
import { optionExpiryFacts, optionReportSession, optionSnapshotFreshness } from "../../shared/volatility/option-snapshot";
import { optionQuoteSession } from "../../shared/volatility/quote-session";
import { loadIvHistory, type IvStats } from "../iv-history/client";
import type { SurfaceLoaderDependencies } from "../vol-surface/client";
import {
  closeSurfaceTag,
  formatCloseSurfaceAtmIv,
  loadLatestCloseSurfaceAtmIv,
  type CloseSurfaceAtmIv,
} from "../vol-surface/stored";
import {
  IV_FILLED_NOTE,
  IV_UNSOLVED_NOTE,
  calculateOptionGreeks,
  calculateOptionsSummary,
  optionChainRate,
  solveChainVolatilities,
  type OptionsSummary,
} from "./analytics";
import { optionCarry, optionCostOfSpot } from "./carry";
import { loadOptionsEnrichment } from "./enrichment-client";
import type { OptionsEnrichmentSnapshot } from "./enrichment-model";
import { isStaleOptionLast, optionQuoteSide, optionSpread } from "./market-reference";
import {
  extendedSession,
  formatModelSpotPrice,
  formatSpotTime,
  isVixOptionUnderlying,
  latestOptionSpot,
  modelSpotExtendedPrint,
  modelSpotLabel,
  modelSpotStamp,
  optionChainValuationTime,
  optionModelSpot,
  vixOptionModelSpot,
  type OptionModelSpot,
} from "./model-spot";
import {
  chainOpenInterestAsOf,
  loadListedOpenInterest,
  openInterestAsOfLabel,
  statedOpenInterestAsOf,
  volumeSessionLabel,
} from "./open-interest-as-of";
import {
  ALL_STRIKES,
  STRIKE_WINDOW_SETTING,
  applyStrikeWindow,
  chainDeltasByStrike,
  normalizeStrikeWindowOption,
  resolveStrikeWindow,
  strikeWindowNotice,
  strikeWindowValue,
} from "./strike-window";
import {
  OPTION_FIELD_DEFS,
  buildStrikeList,
  createOptionColumns,
  formatIv,
  formatOptionCellText,
  normalizeOptionColumnsOption,
  resolveDefaultStrikeTarget,
  resolveOptionFieldIds,
} from "./table";
import type { OptionColumn, OptionFieldId, OptionTableRow } from "./types";

/** Options shared between the pane's report declaration and the headless loader. */
export const OPTIONS_REPORT_OPTIONS: PaneReportOptionDef[] = [
  {
    key: "expiration",
    aliases: ["expiry"],
    type: "string",
    placeholder: OPTION_EXPIRATION_PLACEHOLDER,
    description: `The expiry to show, as ${OPTION_EXPIRATION_FORMAT}. Without it, the nearest one.`,
    example: "--expiration 2028-01-21",
    normalize: (value) => expiryIsoDate(expirationOptionSeconds(value)),
  },
  {
    key: STRIKE_WINDOW_SETTING,
    aliases: ["delta"],
    type: "string",
    placeholder: "all|count|delta band",
    description: "Strikes to list: all (the default), a count either side of the money such as 10, "
      + "or a call or put delta band such as 0.70-0.90. --delta 0.70-0.90 reads the same",
    example: "--strikes 0.70-0.90",
    normalize: normalizeStrikeWindowOption,
  },
  {
    key: "columns",
    settingKey: "optionColumnIds",
    type: "string",
    placeholder: "fields",
    description: `Fields mirrored around the strike, in order, as the Columns setting picks them: ${OPTION_FIELD_DEFS.map((field) => field.id).join(", ")}. `
      + "costOfSpot (the put's midpoint as a percent of spot) shows on the put side only",
    example: "--columns bid,ask,spread,delta,openInterest,extrinsicPerYear",
    normalize: normalizeOptionColumnsOption,
  },
];

function optionsUnservedSymbolRefusal(key: string): { message: string; details: string } | null {
  if (!fxVolatilityPair(key) && !listedOptionsAlternative(key)) return null;
  return {
    message: optionsUnavailableTitle(key),
    details: optionsUnavailableDetails(key, (symbol) => `gloom fn OMON ${symbol}`),
  };
}

function formatRatio(value: number | null | undefined): string {
  return value == null || !Number.isFinite(value) ? MISSING_VALUE : formatFixed(value, 2);
}

function chainMatchesExpiration(chain: OptionsChain | null | undefined, expiration: number): boolean {
  if (!chain) return false;
  const contracts = [...chain.calls, ...chain.puts];
  return contracts.length > 0 && contracts.every((contract) => contract.expiration === expiration);
}

function spotSummaryEntry(
  quote: Quote | null | undefined,
  instrumentType: string | undefined,
  modelSpot: OptionModelSpot | null,
): HeadlessPaneEntry {
  if (modelSpot?.basis === "future") return { key: "spot", label: modelSpot.futureSymbol ?? "VX",
    value: modelSpot.price, unit: "pts", formatted: `${modelSpot.price.toFixed(4)} pts` };
  if (!quote || !Number.isFinite(quote.price)) {
    return { key: "spot", label: "Spot", value: null, formatted: MISSING_VALUE };
  }
  const options = liveQuoteFormatOptions(quote, quote.currency, undefined, instrumentType);
  const stamp = modelSpot ? modelSpotStamp(modelSpot) : null;
  if (modelSpot && stamp) {
    const extended = modelSpotExtendedPrint(quote, modelSpot, (price) => formatMarketPrice(price, options));
    const detail = extended ? `${stamp} · ${extended}` : stamp;
    return {
      key: "spot",
      label: "Spot",
      value: modelSpot.price,
      formatted: `${formatMarketPrice(modelSpot.price, options)} · ${detail}`,
      ...(quote.currency ? { unit: quote.currency } : {}),
    };
  }
  if (!modelSpot && extendedSession(quote) != null) {
    const ext = latestOptionSpot(quote);
    return {
      key: "spot",
      label: "Spot",
      value: null,
      formatted: `${MISSING_VALUE} · ${ext.session} ${formatMarketPrice(ext.price, options)} (not applied)`,
      ...(quote.currency ? { unit: quote.currency } : {}),
    };
  }
  const move = Number.isFinite(quote.change) && Number.isFinite(quote.changePercent)
    ? `${formatSignedMarketPrice(quote.change, options)} ${formatPercentRaw(quote.changePercent)}`
    : null;
  const formattedPrice = formatMarketPrice(quote.price, options);
  return {
    key: "spot",
    label: "Spot",
    value: quote.price,
    formatted: move ? `${formattedPrice} · ${move}` : formattedPrice,
    ...(quote.currency ? { unit: quote.currency } : {}),
  };
}

function summaryEntries({
  quote,
  instrumentType,
  modelSpot,
  summary,
  closeSurfaceAtm,
  enrichment,
  currency,
  ivRank,
}: {
  quote: Quote | null | undefined;
  instrumentType: string | undefined;
  modelSpot: OptionModelSpot | null;
  summary: OptionsSummary | null;
  closeSurfaceAtm: CloseSurfaceAtmIv | null;
  enrichment: OptionsEnrichmentSnapshot | null;
  currency: string;
  ivRank: IvStats | null;
}): HeadlessPaneEntry[] {
  const iv = (value: number | null | undefined) => value == null || !(value > 0) ? MISSING_VALUE : formatIv(value);
  const whole = (value: number | null | undefined) => value == null ? MISSING_VALUE : String(Math.round(value));
  const points = (value: number | null | undefined) => value == null ? null : signedFixed(value * 100, 2);
  const skew = points(enrichment?.skew25);
  const slope = points(enrichment?.termSlope);
  const slopeAnnualized = enrichment?.termSlopeAnnualized === true;
  const neighbour = enrichment?.neighbourExpiration ?? null;
  const slopeTo = neighbour == null ? null : `to ${formatExpDate(neighbour)}`;

  const uncountedDetail = (count: number, what: string) => `${count} ${count === 1 ? "contract" : "contracts"} without ${what}`;
  const volumeDetail = summary && summary.expirationVolume == null && summary.uncounted.volume
    ? uncountedDetail(summary.uncounted.volume, "a volume count") : null;
  const pcVolumeDetail = summary && summary.putCallVolumeRatio == null && summary.expirationVolume != null
    ? "no call volume" : null;
  const pcOiDetail = !summary || summary.putCallOpenInterestRatio != null ? null
    : summary.uncounted.openInterest ? uncountedDetail(summary.uncounted.openInterest, "an OI count") : "no call OI";

  const straddleStrike = enrichment?.expectedMove.strike ?? null;
  const straddleMatchesUniqueAtm = straddleStrike != null && summary?.atmStrike != null
    && Math.abs(straddleStrike - summary.atmStrike) <= 1e-6;
  const straddleFormatted = (() => {
    const amount = enrichment?.expectedMove.straddle;
    const pct = enrichment?.expectedMove.straddlePercent;
    if (amount == null || pct == null) return MISSING_VALUE;
    const strikeTag = straddleStrike != null && !straddleMatchesUniqueAtm ? ` · K ${formatStrikeLabel(straddleStrike)}` : "";
    return `${formatFixed(amount, 2)} ${currency}`.trim() + ` · ${formatFixed(pct, 2)}%${strikeTag}`;
  })();

  const sigmaFormatted = (() => {
    const amount = enrichment?.expectedMove.sigma;
    const pct = enrichment?.expectedMove.sigmaPercent;
    if (amount == null || pct == null) return MISSING_VALUE;
    return `${formatFixed(amount, 2)} ${currency}`.trim() + ` · ${formatFixed(pct, 2)}%`;
  })();

  const withDetail = (value: string, detail: string | null) => detail ? `${value} · ${detail}` : value;

  const atmIvValue = summary?.atmImpliedVolatility ?? closeSurfaceAtm?.value ?? null;
  const atmIvFormatted = summary?.atmImpliedVolatility != null
    ? iv(summary.atmImpliedVolatility)
    : closeSurfaceAtm
      ? formatCloseSurfaceAtmIv(closeSurfaceAtm, formatIv)
      : MISSING_VALUE;

  return [
    spotSummaryEntry(quote, instrumentType, modelSpot),
    { key: "atmIv", label: "ATM IV", value: atmIvValue, formatted: atmIvFormatted },
    { key: "hv30", label: "HV30", value: summary?.historicalVolatility30d ?? null, formatted: iv(summary?.historicalVolatility30d) },
    { key: "ivHv", label: "IV/HV", value: summary?.impliedHistoricalRatio ?? null, formatted: formatRatio(summary?.impliedHistoricalRatio) },
    {
      key: "ivr",
      label: "IV30 Rank",
      value: ivRank?.rank ?? null,
      formatted: ivRank
        ? `${whole(ivRank.rank)} · pctl ${whole(ivRank.percentile)} · ${formatShortDate(ivRank.date, { year: false, utc: true })}`
        : MISSING_VALUE,
    },
    { key: "straddle", label: "Straddle", value: enrichment?.expectedMove.straddle ?? null, formatted: straddleFormatted },
    { key: "sigma", label: "1σ fit", value: enrichment?.expectedMove.sigma ?? null, formatted: sigmaFormatted },
    { key: "skew", label: "Skew", value: enrichment?.skew25 ?? null, formatted: withDetail(skew == null ? MISSING_VALUE : `${skew} pp`, "25d P-C") },
    {
      key: "slope",
      label: "Slope",
      value: enrichment?.termSlope ?? null,
      formatted: withDetail(slope == null ? MISSING_VALUE : `${slope} ${slopeAnnualized ? "pp/y" : "pp"}`, slopeTo),
    },
    {
      key: "volume",
      label: "Volume",
      value: summary?.expirationVolume ?? null,
      formatted: withDetail(summary?.expirationVolume == null ? MISSING_VALUE : formatCompact(summary.expirationVolume, { fixedDecimals: true }), volumeDetail),
    },
    { key: "pcVolume", label: "P/C vol", value: summary?.putCallVolumeRatio ?? null, formatted: withDetail(formatRatio(summary?.putCallVolumeRatio), pcVolumeDetail) },
    { key: "pcOi", label: "P/C OI", value: summary?.putCallOpenInterestRatio ?? null, formatted: withDetail(formatRatio(summary?.putCallOpenInterestRatio), pcOiDetail) },
  ];
}

function optionColumnRawValue(row: OptionTableRow, column: Pick<OptionColumn, "field" | "side">): number | string | null {
  if (column.field === "strike") return row.strike;
  const contract: OptionContract | undefined = column.side === "call" ? row.call : row.put;
  if (!contract) return null;
  const greeks = column.side === "call" ? row.callGreeks : row.putGreeks;
  switch (column.field) {
    case "bid":
    case "ask":
      return optionQuoteSide(contract, column.field);
    case "last":
      return isStaleOptionLast(contract) ? null : contract.lastPrice > 0 ? contract.lastPrice : null;
    case "spread": {
      const spread = optionSpread(contract);
      return spread.kind === "two-sided" ? spread.percentOfMid : null;
    }
    case "iv": {
      const iv = optionIvFields(contract, row.impliedVolatility, row.impliedVolatilityFilled);
      return iv.iv == null ? null : iv.iv * 100;
    }
    case "delta":
      return greeks?.delta != null && Number.isFinite(greeks.delta) ? greeks.delta : null;
    case "gamma":
      return greeks?.gamma != null && Number.isFinite(greeks.gamma) ? greeks.gamma : null;
    case "theta":
      return greeks?.thetaPerDay != null && Number.isFinite(greeks.thetaPerDay) ? greeks.thetaPerDay : null;
    case "vega":
      return greeks?.vegaPerPoint != null && Number.isFinite(greeks.vegaPerPoint) ? greeks.vegaPerPoint : null;
    case "rho":
      return greeks?.rhoPerPoint != null && Number.isFinite(greeks.rhoPerPoint) ? greeks.rhoPerPoint : null;
    case "volume":
      return contract.volume != null && Number.isFinite(contract.volume) ? contract.volume : null;
    case "openInterest":
      return contract.openInterest != null && Number.isFinite(contract.openInterest) ? contract.openInterest : null;
    case "extrinsicPerYear":
      return column.side === "call" ? row.callExtrinsicPerYear ?? null : row.putExtrinsicPerYear ?? null;
    case "costOfSpot":
      return column.side === "put" ? row.putCostOfSpot ?? null : null;
    default:
      return null;
  }
}

export const optionsHeadless: HeadlessPaneDefinition<"bundle"> = {
  shape: "bundle",
  argument: { kind: "ticker", description: "Underlying ticker" },
  symbolAlias: coinOptionsAlias("OMON"),
  refuseSymbol: (key) => coinWithoutOptionsRefusal("OMON")(key) ?? optionsUnservedSymbolRefusal(key),
  describe: (args) => `Options · ${args.symbols[0] ?? ""}`,
  options: OPTIONS_REPORT_OPTIONS,
  async load(args, ctx) {
    const rawSymbol = args.symbols[0]!;
    const resolved = await ctx.resolveInstrument?.(rawSymbol) ?? null;
    const parsedKey = parsePublicTickerKey(rawSymbol);
    const seedSymbol = resolved?.symbol ?? parsedKey.symbol;
    const seedExchange = resolved?.exchange ?? parsedKey.exchange ?? "";
    const seedTicker: TickerRecord = {
      metadata: {
        ticker: seedSymbol,
        exchange: seedExchange,
        currency: "USD",
        name: seedSymbol,
        portfolios: [],
        watchlists: [],
        positions: [],
        custom: {},
        tags: [],
      },
    };
    const target = resolveOptionsTarget(seedTicker);
    if (!target) {
      throw new ListingArgError(`Options are not available for ${displayTickerKey(rawSymbol)}.`);
    }
    const { effectiveTicker, effectiveExchange: venue, parsedOption: parsed } = target;
    const earlyAbroad = optionsListingAbroad(target);
    if (earlyAbroad) {
      throw new ListingArgError(
        optionsListingCoverageTitle(effectiveTicker, earlyAbroad) ?? optionsUnavailableTitle(effectiveTicker, earlyAbroad),
        optionsUnavailableDetails(effectiveTicker, (symbol) => `gloom fn OMON ${symbol}`, earlyAbroad),
      );
    }
    if (isCoinWithoutOptions(effectiveTicker)) {
      throw new ListingArgError(optionsUnavailableTitle(effectiveTicker), coinOptionsAlternativesText("fn OMON"));
    }

    const requestedExpiration = readOptionExpiration(args.options.expiration);
    const strikeWindow = resolveStrikeWindow(args.options[STRIKE_WINDOW_SETTING] ?? ALL_STRIKES);
    const strikeWindowText = strikeWindowValue(strikeWindow);
    const optionFieldIds: OptionFieldId[] = resolveOptionFieldIds(args.options.columns);

    const coordinator = new MarketDataCoordinator(ctx.marketData);
    const baseRequest: OptionsRequest = defaultOptionsChainRequest(target);
    const forceRefresh = !!ctx.refresh;
    const cacheOpts = forceRefresh ? { cacheMode: "refresh" as const } : undefined;
    const expiryVenue = optionExpiryVenue(effectiveTicker, venue);
    const isVixOptions = isVixOptionUnderlying(effectiveTicker);
    const isCoin = listedCoinOptions(effectiveTicker) != null;

    // Launch every independent read in parallel so cold OMON matches `options` latency.
    const initialChainPromise = coordinator.loadOptions(
      requestedExpiration != null ? { ...baseRequest, expirationDate: requestedExpiration } : baseRequest,
      { forceRefresh },
    );
    const quotePromise = ctx.marketData.getQuote(effectiveTicker, venue)
      .catch(logFailure("options.headless", "Read option underlying quote failed", null as Quote | null));
    const financialsPromise = ctx.marketData.getTickerFinancials(effectiveTicker, venue, cacheOpts)
      .catch(logFailure("options.headless", "Read option underlying financials failed", null as TickerFinancials | null));
    const dailyHistoryPromise = (ctx.marketData.getPriceHistoryForResolution
      ? ctx.marketData.getPriceHistoryForResolution(effectiveTicker, venue, "1Y", "1d")
      : ctx.marketData.getPriceHistory(effectiveTicker, venue, "1Y"))
      .catch(logFailure("options.headless", "Read option underlying daily history failed", []));
    const ivRankPromise = loadIvHistory(effectiveTicker, { days: 30, signal: ctx.signal }, ctx.apiClient)
      .then((payload) => payload.stats.iv30, logFailure("options.headless", "Read option IV rank failed", null as IvStats | null));
    const yieldCurvePromise: Promise<YieldPoint[]> = isCoin
      ? Promise.resolve([])
      : ctx.apiClient.getCloudYieldCurve();
    // Prevent an unhandled rejection if we exit early (e.g., abroad listing or unavailable chain).
    void yieldCurvePromise.catch(() => {});
    const vxCurvePromise = isVixOptions
      ? loadFuturesCurve("VX", forceRefresh).catch(logFailure("options.headless", "Read VX futures curve failed", null))
      : Promise.resolve(null);
    const dividendPromise = isVixOptions
      ? Promise.resolve<number | undefined>(undefined)
      : financialsPromise.then((fin) => {
        const priced = fin ? atRegularSessionPrice(fin) : null;
        return loadModelDividendYield(
          priced?.fundamentals,
          effectiveTicker,
          ctx.marketData.getCorporateActions
            ? () => ctx.marketData.getCorporateActions!(effectiveTicker, venue)
            : null,
          { now: Date.now(), signal: ctx.signal },
        ).then((dividend) => dividend?.value ?? priced?.fundamentals?.dividendYield, () => priced?.fundamentals?.dividendYield);
      });
    void dividendPromise.catch(() => {});

    const [firstEntry, directQuote, financials] = await Promise.all([initialChainPromise, quotePromise, financialsPromise]);
    ctx.signal.throwIfAborted();

    const quote = [directQuote, financials?.quote]
      .find((candidate) => candidate && candidate.stale !== true && isFiniteNumber(candidate.price) && candidate.price > 0)
      ?? directQuote ?? financials?.quote ?? null;
    const abroad = optionsListingAbroad(target, quote?.listingExchangeName || quote?.exchangeName);
    const effectiveExchange = abroad ?? venue;
    if (abroad) {
      throw new ListingArgError(
        optionsListingCoverageTitle(effectiveTicker, abroad) ?? optionsUnavailableTitle(effectiveTicker, abroad),
        optionsUnavailableDetails(effectiveTicker, (symbol) => `gloom fn OMON ${symbol}`, abroad),
      );
    }

    let selectedEntry: QueryEntry<OptionsChain> = firstEntry;
    let firstChain = resolveEntryValue(firstEntry);

    if (!firstChain && firstEntry.error) {
      if (isOptionsUnavailableError(firstEntry.error.message)) {
        throw new ListingArgError(
          optionsUnavailableTitle(effectiveTicker, effectiveExchange),
          optionsUnavailableDetails(effectiveTicker, (symbol) => `gloom fn OMON ${symbol}`, effectiveExchange),
        );
      }
      const fate = await loadListingFate({ symbol: effectiveTicker, exchange: effectiveExchange }, ctx.marketData, { quote });
      return {
        sections: [],
        complete: false,
        unavailableSymbols: [rawSymbol],
        ...listingFateEmpty(fate, [firstEntry.error.message]),
      };
    }

    const now = Date.now();
    const liveExpiration = (expiration: number) => isLiveOptionExpiry(expiration, now, expiryVenue);

    // If an explicit --expiration returned an empty chain, query the default catalogue so errors can list valid dates.
    if (requestedExpiration != null && (!firstChain || firstChain.expirationDates.length === 0)) {
      const catalogueEntry = await coordinator.loadOptions(baseRequest, { forceRefresh });
      ctx.signal.throwIfAborted();
      const catalogueChain = resolveEntryValue(catalogueEntry);
      if (catalogueChain && catalogueChain.expirationDates.length > 0) {
        firstChain = catalogueChain;
        selectedEntry = catalogueEntry;
      }
    }

    if (!firstChain || firstChain.expirationDates.length === 0) {
      const fate = await loadListingFate({ symbol: effectiveTicker, exchange: effectiveExchange }, ctx.marketData, { quote });
      return {
        sections: [],
        complete: false,
        unavailableSymbols: [rawSymbol],
        ...listingFateEmpty(fate, [`No options available for ${displayTickerKey(effectiveTicker)}.`]),
      };
    }

    let availableExpirations = [...new Set(firstChain.expirationDates)].sort((a, b) => a - b);
    const openingExpirations = availableExpirations.some(liveExpiration)
      ? availableExpirations.filter(liveExpiration)
      : availableExpirations;

    let selectedExpiration: number | undefined;
    if (requestedExpiration != null) {
      if (!isLiveOptionExpiry(requestedExpiration, now, expiryVenue) && availableExpirations.some(liveExpiration)) {
        throw new ListingArgError(
          `expiry ${expiryIsoDate(requestedExpiration)} for ${displayTickerKey(effectiveTicker)} `
            + expiredExpiryText(requestedExpiration, availableExpirations, now, { exchange: expiryVenue, flag: "expiration" }),
          `Run gloom options ${displayTickerKey(effectiveTicker)} to list the live expiries.`,
        );
      }
      const matched = findListedExpiry(requestedExpiration, availableExpirations);
      if (matched == null) {
        const miss = missingExpiryMessage(displayTickerKey(effectiveTicker), requestedExpiration, availableExpirations);
        throw new ListingArgError(miss.message, miss.details);
      }
      selectedExpiration = matched;
    } else {
      selectedExpiration = openingExpirations.reduce((best, expiration) => (
        parsed && Math.abs(expiration - parsed.expTs) < Math.abs(best - parsed.expTs) ? expiration : best
      ), openingExpirations[0]!);
    }

    // Only fetch a second slice if the initial response did not already carry the selected expiration.
    let strikeChain: OptionsChain | null = chainMatchesExpiration(firstChain, selectedExpiration) ? firstChain : null;
    if (!strikeChain) {
      const fetchedEntry = await coordinator.loadOptions({ ...baseRequest, expirationDate: selectedExpiration }, { forceRefresh });
      ctx.signal.throwIfAborted();
      const fetchedChain = resolveEntryValue(fetchedEntry);
      if (fetchedChain?.expirationDates.length) {
        availableExpirations = [...new Set([...availableExpirations, ...fetchedChain.expirationDates])].sort((a, b) => a - b);
      }
      if (fetchedChain && chainMatchesExpiration(fetchedChain, selectedExpiration)) {
        strikeChain = fetchedChain;
        selectedEntry = fetchedEntry;
      } else {
        const miss = missingExpiryMessage(displayTickerKey(effectiveTicker), selectedExpiration, availableExpirations);
        throw new ListingArgError(miss.message, miss.details);
      }
    }

    const underlyingStale = quote?.stale === true;
    const underlyingQuote = underlyingStale ? null : quote;
    const instrumentType = quote?.instrumentType ?? financials?.quoteMetadata?.instrumentType;
    const sessionInstrument = { symbol: effectiveTicker, exchange: effectiveExchange, instrumentType };
    const vxCurve = await vxCurvePromise;

    const rawModelSpot = optionModelSpot(underlyingQuote, strikeChain, now, effectiveExchange, sessionInstrument, financials?.priceHistory);
    const chainValuationTime = optionChainValuationTime(strikeChain, now, effectiveExchange, sessionInstrument);
    const modelSpot = isVixOptions
      ? vixOptionModelSpot(rawModelSpot, selectedExpiration, vxCurve, chainValuationTime)
      : rawModelSpot;
    const greeksSpot = modelSpot?.price;
    const useSpotAsForward = modelSpot?.basis === "future";

    // Wave 2: run enrichment (adjacent expiry + already-started yield curve), OI lookup (only if unstated),
    // dividend yield check, and await the already-running dailyHistory + ivRank in parallel.
    const deps: SurfaceLoaderDependencies = {
      loadOptions: (request, options) => coordinator.loadOptions(request, options),
      batchesExpiries: () => coordinator.batchesOptions(),
      loadYieldCurve: () => yieldCurvePromise,
      now: () => now,
    };
    const enrichmentPromise: Promise<OptionsEnrichmentSnapshot | null> = greeksSpot != null && Number.isFinite(greeksSpot)
      ? loadOptionsEnrichment({
        instrument: baseRequest.instrument,
        expiration: selectedExpiration,
        selectedEntry,
        catalogue: availableExpirations,
        spot: greeksSpot,
        spotAsOf: modelSpot?.observedAt,
        signal: ctx.signal,
        forceRefresh,
      }, deps).catch(logFailure("options.headless", "Load options enrichment failed", null as OptionsEnrichmentSnapshot | null))
      : Promise.resolve(null);

    const statedOi = statedOpenInterestAsOf(strikeChain);
    const listedOiPromise = statedOi
      ? Promise.resolve(null)
      : loadListedOpenInterest(canonicalTickerKey(effectiveTicker, effectiveExchange), expiryIsoDate(selectedExpiration), {
        signal: ctx.signal,
        api: ctx.apiClient,
        force: forceRefresh,
      });

    const [enrichment, listedOi, dividendYield, dailyHistory, ivRank] = await Promise.all([
      enrichmentPromise,
      listedOiPromise,
      useSpotAsForward ? Promise.resolve(optionChainRate(strikeChain)) : dividendPromise,
      dailyHistoryPromise,
      ivRankPromise,
    ]);
    ctx.signal.throwIfAborted();

    const greeksDividendYield = useSpotAsForward ? optionChainRate(strikeChain) : dividendYield;
    const pricedChain = withQuotesUnderIntrinsicMarked(strikeChain, greeksSpot);
    const callsByStrike = new Map(pricedChain.calls.map((c) => [c.strike, c]));
    const putsByStrike = new Map(pricedChain.puts.map((p) => [p.strike, p]));
    const volatilities = solveChainVolatilities(strikeChain, greeksSpot, greeksDividendYield, modelSpot?.valuationTime, { useSpotAsForward });

    const allStrikes = buildStrikeList(strikeChain);
    const windowCenter = resolveDefaultStrikeTarget(parsed?.strike, greeksSpot ?? underlyingQuote?.price);
    const windowDeltas = strikeWindow.kind === "delta"
      ? chainDeltasByStrike(strikeChain, greeksSpot, greeksDividendYield, modelSpot?.valuationTime, { useSpotAsForward })
      : null;
    const strikeWindowResult = applyStrikeWindow(allStrikes, strikeWindow, {
      center: windowCenter,
      deltas: windowDeltas,
      keep: parsed?.strike ?? null,
    });
    const strikes = strikeWindowResult.strikes;

    const marked = isMarkedChain(strikeChain);
    const tableRows: OptionTableRow[] = strikes.map((strike) => {
      const call = callsByStrike.get(strike);
      const put = putsByStrike.get(strike);
      return {
        strike,
        call,
        put,
        impliedVolatility: marked ? undefined : volatilities.byStrike.get(strike),
        impliedVolatilityFilled: volatilities.filled.has(strike),
        callGreeks: calculateOptionGreeks(call, "call", greeksSpot, greeksDividendYield, volatilities),
        putGreeks: calculateOptionGreeks(put, "put", greeksSpot, greeksDividendYield, volatilities),
        callExtrinsicPerYear: call ? optionCarry(call, "call", greeksSpot, volatilities.valuationTime)?.extrinsicPerYear ?? null : null,
        putExtrinsicPerYear: put ? optionCarry(put, "put", greeksSpot, volatilities.valuationTime)?.extrinsicPerYear ?? null : null,
        putCostOfSpot: put ? optionCostOfSpot(put, greeksSpot) : null,
        isPositionStrike: !!parsed && strike === parsed.strike,
      };
    });

    const reconciledDailyHistory = reconcileUsDailyClose(dailyHistory, quote, {
      now,
      barSize: "1d",
      venue: effectiveExchange || quote?.listingExchangeName || quote?.exchangeName,
      assetCategory: quote?.instrumentType,
    });
    const summary = calculateOptionsSummary(strikeChain, greeksSpot, reconciledDailyHistory, volatilities);
    const closeSurfaceAtm = summary.atmImpliedVolatility == null && !isCoin
      ? await loadLatestCloseSurfaceAtmIv(effectiveTicker, {
        expiration: selectedExpiration,
        today: new Date(now).toISOString().slice(0, 10),
        signal: ctx.signal,
        api: ctx.apiClient,
      })
      : null;
    ctx.signal.throwIfAborted();
    const openInterestAsOf = statedOi ?? (listedOi ? chainOpenInterestAsOf(strikeChain, listedOi) : null);
    const expiryFacts = optionExpiryFacts(selectedExpiration, now, expiryVenue);
    const expiryDays = formatDaysToExpiry(selectedExpiration, now, expiryVenue);
    const expirySettles = settlementStampTime(selectedExpiration);
    const greekDays = optionGreekClock(selectedExpiration, now, expiryVenue, modelSpot?.valuationTime);
    const optionsExchange = coinOptionsExchange(effectiveTicker);
    const snapshot = optionSnapshotFreshness(strikeChain, now, expiryVenue, selectedEntry.error != null);
    const session = optionsExchange || strikeChain.venue ? null : optionReportSession(sessionInstrument);
    const savedAt = savedCopyEntryAt(selectedEntry);

    const notices: string[] = [
      `Expiry ${expiryFacts.date}${expirySettles ? ` ${expirySettles}` : ""} (${expiryDays})`,
      ...(optionsExchange ? [`Options listed on ${optionsExchange}${expirySettles ? `; each expiry settles at ${expirySettles}` : ""}.`] : []),
      strikeWindowNotice(strikeWindow, strikeWindowResult),
    ];
    if (strikeWindowResult.fallback === "no-delta") {
      notices.push("The delta window needs a current underlying quote; showing every strike.");
    } else if (strikeWindowResult.fallback === "no-price") {
      notices.push("No price to centre the strike window on; showing every strike.");
    }
    if (modelSpot) {
      const lead = modelSpot.basis === "future"
        ? `Greeks at ${modelSpot.futureSymbol ?? "VX"} future ${formatModelSpotPrice(modelSpot.price)} (${modelSpotLabel(modelSpot)}${modelSpot.futureExpiry ? `, matched to ${modelSpot.futureExpiry} expiry` : ""})`
        : modelSpot.vixSpotFallback
          ? `Greeks at spot ^VIX ${formatModelSpotPrice(modelSpot.price)} (${modelSpotLabel(modelSpot)}; no expiry-matched VX future${modelSpot.futureExpiry ? ` for ${modelSpot.futureExpiry}` : ""}; standard VIX options and VX futures cash-settle to the VIX special opening quotation, with the matching VX future as pricing reference)`
          : `Greeks at spot ${formatModelSpotPrice(modelSpot.price)} (${modelSpotLabel(modelSpot)})`;
      notices.push(lead + (greekDays
        ? ` · ${greekDays} to expiry at valuation (${formatSpotTime(modelSpot.valuationTime)})`
        : snapshot.status === "stale" ? ` · valuation ${formatSpotTime(modelSpot.valuationTime)}` : ""));
    }
    const volumeSession = optionQuoteSession(strikeChain, effectiveExchange || undefined);
    if (volumeSession) notices.push(volumeSessionLabel(volumeSession));
    notices.push(openInterestAsOfLabel(openInterestAsOf));
    const ivFilledShown = optionFieldIds.includes("iv") && tableRows.some((row) => row.impliedVolatilityFilled && row.impliedVolatility != null);
    if (ivFilledShown) notices.push(IV_FILLED_NOTE);
    const ivUnsolvedShown = optionFieldIds.includes("iv") && !marked && greeksSpot != null
      && tableRows.some((row) => row.call || row.put) && tableRows.every((row) => row.impliedVolatility == null);
    if (ivUnsolvedShown) notices.push(IV_UNSOLVED_NOTE);
    if (closeSurfaceAtm) {
      notices.push(`ATM IV from ${closeSurfaceTag(closeSurfaceAtm.sessionDate)}${closeSurfaceAtm.matchedExpiry ? "" : ` (${expiryIsoDate(closeSurfaceAtm.expiration)} expiry)`}: live chain yielded no ATM IV.`);
    }

    const warnings = [...(enrichment?.warnings ?? []), ...(enrichment?.error ? [enrichment.error] : [])];
    if (summary.historicalVolatilityUnavailableReason) warnings.push(summary.historicalVolatilityUnavailableReason);

    const displayColumns = createOptionColumns(optionFieldIds);
    const rowAsOf = optionChainAsOf(strikeChain.asOf);
    const textColumns: HeadlessPaneColumn[] = displayColumns.map((column) => ({
      key: column.id,
      header: column.label,
      literalHeader: true,
      align: "right",
      shrink: false,
      ...(column.field === "iv" ? { description: OPTION_IV_UNIT } : {}),
      textFormat: (_value, row) => String((row as Record<string, unknown>)[`_${column.id}Text`] ?? MISSING_VALUE),
    }));
    const exportMetaColumns: HeadlessPaneColumn[] = [
      { key: "expiry", header: "Expiry" },
      { key: "chainAsOf", header: "Chain as of" },
      ...(optionFieldIds.includes("iv") ? [
        { key: "callIvSource", header: "Call IV source" },
        { key: "putIvSource", header: "Put IV source" },
      ] : []),
    ];
    const exportColumns: HeadlessPaneColumn[] = [
      ...displayColumns.map((column): HeadlessPaneColumn => ({
        key: column.id,
        header: column.field === "iv" ? `${column.label} (${OPTION_IV_UNIT})` : column.label,
        literalHeader: true,
        align: "right",
        ...(column.field === "iv" ? { description: OPTION_IV_UNIT } : {}),
      })),
      ...exportMetaColumns,
    ];

    const chainRows: HeadlessPaneRow[] = [];
    const chainTextRows: HeadlessPaneRow[] = [];
    for (const row of tableRows) {
      const exportRecord: HeadlessPaneRow = {
        expiry: expiryFacts.date,
        chainAsOf: rowAsOf,
        ...(optionFieldIds.includes("iv") ? {
          callIvSource: optionIvFields(row.call, row.impliedVolatility, row.impliedVolatilityFilled).ivSource,
          putIvSource: optionIvFields(row.put, row.impliedVolatility, row.impliedVolatilityFilled).ivSource,
        } : {}),
      };
      const textRecord: HeadlessPaneRow = {};
      for (const column of displayColumns) {
        const raw = optionColumnRawValue(row, column);
        exportRecord[column.id] = raw;
        textRecord[column.id] = raw;
        textRecord[`_${column.id}Text`] = formatOptionCellText(row, column);
      }
      chainRows.push(exportRecord);
      chainTextRows.push(textRecord);
    }

    const currency = quote?.currency || "USD";
    const sections: HeadlessBundleSection[] = [
      {
        title: "Summary",
        entries: summaryEntries({ quote, instrumentType, modelSpot, summary, closeSurfaceAtm, enrichment, currency: isVixOptions ? "pts" : currency, ivRank }),
      },
      {
        title: "Chain",
        columns: exportColumns,
        textColumns,
        rows: chainRows,
        textRows: chainTextRows,
        empty: strikeWindowResult.total > 0 ? "No strikes in this window." : "No strikes available.",
      },
    ];

    const freshness: HeadlessPaneFreshness = {
      ...snapshot,
      ...(session ? {
        observations: [{
          ...(snapshot.asOf ? { asOf: snapshot.asOf } : {}),
          ...session,
          ...(snapshot.status === "stale" ? { stale: true } : {}),
        }],
      } : {}),
    };

    const metadata = {
      notices,
      expiry: expiryFacts,
      expirations: availableExpirations.map((ts) => expiryIsoDate(ts)),
      strikes: {
        window: strikeWindowText,
        shown: strikeWindowResult.strikes.length,
        total: strikeWindowResult.total,
        ...(strikeWindowResult.fallback ? { fallback: strikeWindowResult.fallback } : {}),
      },
      ...(optionsExchange ? { optionsExchange } : {}),
      ...(modelSpot ? {
        greeksSpot: {
          spot: modelSpot.price,
          basis: modelSpot.basis === "future" ? "future" : modelSpot.basis === "close" ? "close" : modelSpot.session ?? "last",
          ...(modelSpot.futureSymbol ? { future: modelSpot.futureSymbol } : {}),
          ...(modelSpot.vixSpotFallback ? { usesSpotFallback: true } : {}),
          asOf: new Date(modelSpot.observedAt).toISOString(),
          valuationTime: new Date(modelSpot.valuationTime).toISOString(),
        },
      } : {}),
      ...(volumeSession ? { volumeSession } : {}),
      openInterestAsOf: openInterestAsOf?.date ?? null,
      atmStrike: summary.atmStrike,
      atmStrikes: summary.atmStrikes,
      ...(closeSurfaceAtm ? {
        atmIvSource: {
          basis: "close-surface",
          sessionDate: closeSurfaceAtm.sessionDate,
          capturedAt: closeSurfaceAtm.capturedAt,
          expiration: expiryIsoDate(closeSurfaceAtm.expiration),
          matchedExpiry: closeSurfaceAtm.matchedExpiry,
        },
      } : {}),
      ...(enrichment?.expectedMove.strike != null ? { straddleStrike: enrichment.expectedMove.strike } : {}),
      ...(ivFilledShown ? { ivFilled: true } : {}),
      ...(ivUnsolvedShown ? { ivUnsolved: true } : {}),
    };

    return {
      sections,
      freshness,
      ...(warnings.length ? { notes: warnings } : {}),
      metadata: savedAt != null ? servedFromSavedCopy(metadata, savedAt) : metadata,
    };
  },
};
