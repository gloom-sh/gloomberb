import { logFailure } from "../../../utils/log-failure";
import { optionsChainSymbol } from "../../../utils/options";
import { isTransientFailure } from "../../../api-client/errors";
import type { CliCommandDef } from "../../../types/plugin";
import { withMarketData } from "../../context";
import { takeOption, takeFlag, requireOneArg } from "../command-utils";
import { formatCountCell } from "../../helpers";
import { cliStyles } from "../../../utils/cli-output";
import { optionSnapshotFreshness, optionExpiryFacts, optionSessionExchange } from "../../../plugins/builtin/shared/volatility/option-snapshot";
import { optionsListingCoverageTitle, optionsUnavailableDetails, isOptionsUnavailableError, isCoinWithoutOptions, optionsUnavailableTitle, coinOptionsAlternativesText } from "../../../market-data/options-alternatives";
import { takeExpirationOption, OPTIONS_USAGE, parseOptionExpiration, loadOptionModelInputs, chainHasExpiry, valueChainAtModelSpot, type OptionsChainBasis, loadOptionsChainOpenInterest, chainHasFilledIv, chainHasSolvedIv, optionsBasisFields, isMarkedChain, chainCoinCurrency, optionsChainExport, MARKED_OPTION_FIELDS, OPTION_VOLATILITY_FIELDS, OPTION_MODEL_RATE, optionRows, formatExpiryList, optionsBasisFootnote, formatCoinPremiumCell, formatOptionDollarCell, formatOptionIvCell, formatOptionDeltaCell, formatOptionGammaCell, formatOptionLastCell, formatOptionQuoteCell } from "../options-chain";
import { optionExpiryClock } from "../../../plugins/builtin/shared/volatility/option-export";
import { optionQuoteSession } from "../../../plugins/builtin/shared/volatility/quote-session";
import { OPTION_EXPIRATION_FORMAT, expirationHint, optionExpiryVenue, isLiveOptionExpiry, expiryIsoDate, expiredExpiryText, liveDefaultExpiry, withLiveExpiryList, liveOptionExpiries, missingExpiryMessage } from "../../../utils/option-expiry";
import { takeLeapsOptions, parseLeapsCriteria, LEAPS_USAGE, runLeapsScreen } from "../options-leaps";
import { rowsFreshness } from "../../freshness";
import { requireCliListing, loadBareVenues, loadListingQuote, listingFateLoader, loadForListing, meantQuestion, listingIdentity, listingChoiceNotes, listingHeading, listingTitle } from "../../listing-arg";
import { listingFateNotes } from "../../../tickers/listing-fate";
import { listingMetadata, normalizeSymbols, readSymbols } from "./shared";

export async function runOptions(rawArgs: string[], ctx: Parameters<CliCommandDef["execute"]>[1]) {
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
    if (!adjusted && expirationDate != null && !chainHasExpiry(loaded, expirationDate)) {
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
    const sessionExchange = optionSessionExchange(chain, identity.exchange || undefined);
    const freshness = rowsFreshness([], {
      ...snapshot,
      ...(sessionExchange ? { observations: [{ ...(snapshot.asOf ? { asOf: snapshot.asOf } : {}), sessionExchange, ...(snapshot.status === "stale" ? { stale: true } : {}) }] } : {}),
    });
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
        expirationDate == null || (adjusted && contractCount === 0) ? formatExpiryList(data.expirationDates) : "",
        adjusted && contractCount === 0 ? `No adjusted option contracts for ${listingTitle(identity)}${expirationDate == null ? "" : ` on ${expiryIsoDate(expirationDate)}`}.` : ""].filter(Boolean).join("\n"),
      empty: adjusted ? "" : `No option contracts for ${listingTitle(identity)}.`,
      ...(contractCount > 0 ? { footnote: optionsBasisFootnote(basis, chain) } : {}),
      exportIdentity: { symbolOrSeries: listing.key, currencyOrUnit: currency, interval: OPTIONS_EXPORT_INTERVAL },
      // Exports state each decimal's unit in its header and end every row with the spot and dates it is as of.
      columns: [
        { key: "side", header: "Side" },
        { key: "contract", header: "Contract" },
        { key: "expiration", header: "Expiry" },
        { key: "strike", header: "Strike" },
        { key: "last", header: "Last" },
        { key: "lastStale", header: "Last stale" },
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
