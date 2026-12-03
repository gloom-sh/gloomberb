import { logFailure } from "../../utils/log-failure";
import type { DataProvider } from "../../types/data-provider";
import type { Quote } from "../../types/financials";
import type { CliCommandContext } from "../../types/plugin";
import type { TickerRecord } from "../../types/ticker";
import { type ListingVenue, type ListingDeps, type ListingStore, readAmbiguousCurrencyPair, savedRowOfBareSymbol, bareListingExchange, listingVenues, quotedOnVenue } from "../../tickers/listing-venues";
import { readTerminalCodeArg, type CompanyNameListing, serviceMarkedListing } from "../../tickers/company-name-listing";
import { startTickerChangeLookup } from "../../tickers/ticker-changes";
import { listingChangeLine, loadListingFate, SUCCESSOR_CHANGE_WAIT_MS } from "../../tickers/listing-fate";
import { delistingLabel } from "../../market-data/quotes/delisting";
import { shortCompanyName, sameCompany, companyNameExtraWords } from "../../tickers/company-name";
import { canonicalExchange, parsePublicTickerKey, isUsEquityExchange, isUsListingExchange, usShareClassSpellings, isKnownExchangeCode } from "../../utils/exchanges";
import { withMarketData } from "../scoped-context";
import { stripStrayEdges, tickerShapedWord } from "../symbol-args";
import { notATickerSymbol, isNoSourceAnswer } from "../../sources/provider-errors";
import { unquotedGapMessage } from "../known-gaps";
import { currencyNameMiss } from "../currency-name-hint";
import { renamedListingFor, renamedListingSymbol, renamedListingReadAs, renamedListingHint } from "../../tickers/renamed-listings";
import { commodityNameFuture } from "../../market-data/commodity-names";
import { indexRootFor } from "../../tickers/index-roots";
import { unreadBloombergCode, endsInLegalForm, readLondonDottedSymbol, type TerminalListingCode, terminalCodeReadAs, type NearMissListing, unknownBloombergMarket, bloombergCodeOf, bloombergMarketHint, isSearchOnlyVenue } from "../../tickers/terminal-codes";
import { unreadBloombergCodeMessage } from "../terminal-code-hints";
import { readJapaneseName, isKanjiOnlyName, readExactJapaneseName, type JapaneseNameReading, japaneseNameChoice, japaneseNameReadAs } from "../../tickers/search/japanese-names";
import { listingAbroadVenue } from "../../utils/sec";
import { listingSuffixVenue, hongKongWorkingCode } from "../../sources/listing-symbols";
import { fredSeriesArgument, fredSeriesNotListing } from "../../series/fred-argument";
import { MAX_JOINED_NAME_LOOKUPS, MAX_JOINED_NAME_WORDS, NAME_WRITTEN_WORD, ONE_WORD_NAME, busyAsMiss, commodityFutureReadAs, companyListingArg, companyNameListingArg, findCompanyName, oneWordCompanyName, readDollarIndexCode, serviceNamedCompany } from "./names";
import { bareListingVenues, chosenListingNote, coinListingNotes, describeOtherListings, ownedCodeNotes } from "./notes";
import { type BareListingQuote, type BareQuote, type CliListing, type ListingArg, ListingArgError, type ListingDataRequest, MAX_OTHER_LISTINGS, type NotATicker, type ReadListing, bareQuoteOnce, builderDexMarket, checkListingExchange, isNoProviderError, loadListingQuoteAnswer, loadSavedListing, loadSavedListingOf, loadSuffixedRow, notTradedText, nothingTradesAs, parseListingArg, readHongKongShortCode, readVenueSuffix, savedListingCandidates, savedSuffixVenue, settleSharedCode } from "./parse";

/** The listing on one venue, as `SYM:EXCH` names it, under the venue's own symbol when search lists one. */
function namedListing(listing: CliListing, venue: Pick<ListingVenue, "exchange" | "symbol">): CliListing {
  const { exchange } = venue;
  const symbol = venue.symbol ?? listing.symbol;
  const key = `${symbol}:${exchange}`;
  const saved = canonicalExchange(listing.saved?.metadata.exchange) === exchange ? listing.saved : null;
  return { symbol, exchange, key, saved, request: { symbol: key, exchange } };
}

/**
 * Each listing's quote, null where it has none; `undefined` where the request
 * itself failed, which says nothing of whether it has one.
 */
async function quoteListings(
  dataProvider: DataProvider,
  listings: readonly CliListing[],
  refresh: boolean,
  datesChangeBasis = false,
): Promise<Array<Quote | null | undefined>> {
  if (listings.length === 0) return [];
  const targets = listings.map((listing) => listing.request);
  if (dataProvider.getQuotesBatch) {
    const results = await dataProvider.getQuotesBatch(targets, { forceRefresh: refresh, ...(datesChangeBasis ? { datesChangeBasis } : {}) })
      .catch(logFailure("cli.listing-arg", "Read listing quote batch failed", null));
    if (!results) return targets.map(() => undefined);
    return targets.map((target, index) => {
      const result = results.find((entry) => entry.target === target) ?? results[index];
      // No source quotes it, which is an answer; any other failure is none.
      return result?.quote ?? (result && (result.error == null || isNoProviderError(result.error)) ? null : undefined);
    });
  }
  return Promise.all(targets.map((target) => dataProvider.getQuote(target.symbol, target.exchange, {
    cacheMode: refresh ? "refresh" : "default",
    ...(datesChangeBasis ? { datesChangeBasis } : {}),
  }).catch((error: unknown) => {
    logFailure("cli.listing-arg", "Read listing quote failed")(error);
    return isNoProviderError(error) ? null : undefined;
  })));
}

/**
 * The quote for a bare symbol no source quoted. The data service reads a
 * symbol with no US listing on its home listing abroad (`bareListingNote`),
 * so this is left for one it reads on none, and for a home listing with no
 * quote. Search knows where the symbol trades: each listing is asked again by
 * its own key (SXR8:XETRA), as a named one is. The listing the symbol resolved
 * to goes first, then the others together, and the first in search order with a
 * quote is the answer. When none has one, the `otherListingsMessage` failure.
 * A code several companies list (2222) is never answered from one of them: it is
 * that failure, asking which. Null when the symbol named its exchange (a named
 * venue never switches) or search knows no listing of it. It searches, so ask
 * only after a request failed. A search that fails twice for a reason that
 * says nothing of the symbol (a busy moment, the request limit) is thrown,
 * never read as a symbol no venue lists.
 */
export async function quoteBareListing(
  listing: CliListing,
  deps: ListingDeps,
  request: ListingDataRequest,
  { refresh = false, datesChangeBasis = false }: { refresh?: boolean; datesChangeBasis?: boolean } = {},
): Promise<BareListingQuote | null> {
  const venues = await bareListingVenues(listing, deps, { failTransient: true });
  if (!venues) return null;
  if (venues.choose) {
    const other = describeOtherListings(listing, venues, request);
    return other && { kind: "missing", ...other };
  }
  const first = [namedListing(listing, venues.resolved ?? { exchange: venues.exchange })];
  const rest = venues.others.map((venue) => namedListing(listing, venue));
  let tried = first;
  let quotes = await quoteListings(deps.dataProvider, first, refresh, datesChangeBasis);
  if (!quotes[0] && rest.length > 0) {
    tried = [...first, ...rest];
    quotes = [...quotes, ...await quoteListings(deps.dataProvider, rest, refresh, datesChangeBasis)];
  }
  const found = quotes.findIndex(Boolean);
  if (found < 0) {
    // A listing just asked that had no quote is no listing to try.
    const without = venues.others.filter((_venue, index) => quotes[index + 1] === null);
    const other = describeOtherListings(listing, venues, request, without);
    return other && { kind: "missing", ...other };
  }
  const answer = tried[found]!;
  const without = tried.slice(0, found).map((entry) => entry.exchange);
  // Listings not asked, or asked and quoted, are still there to name.
  const others = [...first, ...rest]
    .filter((entry, index) => entry !== answer && (index >= tried.length || quotes[index]))
    .map((entry) => entry.exchange);
  return {
    kind: "quoted",
    listing: answer,
    quote: quotes[found]!,
    // Under the venue's own symbol (BP:LSE for `BP.`), the note names the listing, not only its venue.
    note: chosenListingNote(listing.symbol, answer.symbol === listing.symbol ? answer.exchange : answer.key, others, without),
  };
}

/**
 * A bare symbol read as `quote` reads it, for a command that draws its data
 * without asking for a quote (a chart's series): its own quote answers it, a
 * symbol no source quotes is read on the first of its listings that has one
 * (`quoteBareListing`), and a code several companies list (BDI is Black
 * Diamond Group in Toronto and B. D. Industries in Pune) fails asking which,
 * with `quote`'s message and each listing's retry. A symbol whose quote says
 * it is not a ticker and that no listing carries is `NotATicker`, with the
 * error the quote failed with, so the command can say so without asking for
 * its data. Null when nothing better than the symbol itself is known, so the
 * command's own request speaks.
 */
export async function readBareListing(
  symbol: string,
  deps: ListingDeps,
  request: ListingDataRequest,
  /** `successor`: also say what became of the company that had the symbol, looked up beside its quote. */
  { refresh = false, successor = false }: { refresh?: boolean; successor?: boolean } = {},
): Promise<ReadListing | NotATicker | null> {
  // Read on its listings below, beside its own quote, as `quote` reads it.
  const listing = await resolveCliListing(symbol, null, deps, { listingAbroad: false });
  // A code the resolver read as another listing (NDX as ^NDX:NIM, the Nasdaq-100) is that listing, saying so.
  if (listing.exchange) {
    return listing.readAs ? { symbol: listing.symbol, exchange: listing.exchange, name: null, coinNote: null, readAs: listing.readAs } : null;
  }
  const changes = successor ? startTickerChangeLookup(deps.dataProvider, listing.symbol, listing.exchange) : null;
  const answer = await loadListingQuoteAnswer(deps.dataProvider, listing);
  if (answer.quote) {
    const successorNote = changes
      ? listingChangeLine(await loadListingFate(listing, deps.dataProvider, { quote: answer.quote, changes, graceMs: SUCCESSOR_CHANGE_WAIT_MS }))
      : null;
    const ownedNotes = ownedCodeNotes(listing, answer.quote, request.command);
    return { symbol: listing.symbol, exchange: listing.request.exchange, name: answer.quote.name?.trim() || null, coinNote: coinListingNotes(listing, answer.quote)[0] ?? null,
      ...successorNote ? { successorNote } : {}, ...ownedNotes.length ? { ownedNotes } : {}, ...listing.readAs ? { readAs: listing.readAs } : {} };
  }
  if (!isNoProviderError(answer.error)) return null;
  const other = await quoteBareListing(listing, deps, request, { refresh });
  if (other?.kind === "quoted") {
    const ownedNotes = ownedCodeNotes(listing, other.quote, request.command);
    return { symbol: listing.symbol, exchange: other.listing.exchange, name: other.quote.name?.trim() || null, coinNote: coinListingNotes(listing, other.quote)[0] ?? null,
      ...ownedNotes.length ? { ownedNotes } : {} };
  }
  if (other?.choose) throw new ListingArgError(other.message, other.details, other.choices);
  // No venue lists it and its own quote says it is no ticker, as `quote UNISWAP` says.
  const message = answer.error instanceof Error ? answer.error.message : "";
  return !other && notATickerSymbol(message) ? { notATicker: answer.error as Error } : null;
}

/**
 * The saved row a command that changes a list names, and the listing it was
 * found as: one of `savedListingCandidates`, with no request when one is
 * saved (a broker's GARAN.IS while GARAN:BIST has no row), else the typed
 * listing as `requireListingArg` checks it, which fails the command when it
 * is no listing. The row is null when that listing has none.
 */
export async function requireSavedListing(
  raw: string,
  exchangeOption: string | null | undefined,
  ctx: Pick<CliCommandContext, "fail" | "initMarketData">,
  store: ListingStore,
  wanted?: (ticker: TickerRecord) => boolean,
): Promise<{ listing: ListingArg; ticker: TickerRecord | null }> {
  let candidates: ListingArg[] = [];
  try {
    candidates = savedListingCandidates(raw, exchangeOption);
  } catch {
    // Intentional ignore: requireListingArg below fails with what is wrong with the text.
  }
  const saved = await loadSavedListingOf(store, candidates, wanted);
  if (saved) return saved;
  const listing = await requireListingArg(raw, exchangeOption, ctx, { listingSuffix: true });
  return { listing, ticker: (await loadSavedListingOf(store, [listing], wanted))?.ticker ?? null };
}

export function snapshotListingKey(listing: { symbol: string; exchange?: string }): { symbol: string; exchange: string } | null {
  const parsed = parsePublicTickerKey(listing.symbol);
  const reported = canonicalExchange(listing.exchange);
  if (!parsed.symbol || (parsed.exchange && reported && parsed.exchange !== reported)) return null;
  const venue = parsed.exchange || reported;
  const suffix = listingSuffixVenue(parsed.symbol, venue);
  const confirmed = suffix && (!venue || suffix.exchange === venue) ? suffix : null;
  const exchange = confirmed?.exchange ?? venue;
  const symbol = confirmed?.symbol ?? parsed.symbol;
  return { symbol: hongKongWorkingCode(symbol, exchange) ?? symbol, exchange };
}

export async function resolveCliListing(
  raw: string,
  exchangeOption: string | null | undefined,
  deps: ListingDeps,
  options: {
    ownExchangeWins?: boolean;
    /** Resolve only the requested security for a current holdings import, not a name or successor. */
    currentSnapshot?: boolean;
    /**
     * Read a venue suffix (RY.TO) as the listing its quote names (RY:TSX).
     * Only pane functions ask for it (`applyListingArgument`, which `fn` and
     * `shot` run through), as their data is read by venue.
     */
    venueSuffix?: boolean;
    /** Read a venue suffix as the venue it names, with no request (`parseListingArg`). */
    listingSuffix?: boolean;
    /**
     * Read a word no source quotes as the company it names (`readBareCompanyName`). On by default;
     * `quote` reads names after its own quote request, and turns it off.
     */
    companyWord?: boolean;
    /**
     * The command a word read as a company's name would have run, which a word naming a currency is pointed back
     * at with its pair (`history yen`: `gloom history USDJPY=X`). `quote` when not given.
     */
    command?: string;
    /**
     * Read a bare symbol no source quotes on the listing `quote` reads it on (`readBareListingAbroad`): O8A
     * is O8A:FWB2. On by default; `quote` reads it after its own quote request, and turns it off, as does a
     * lookup that searches for the listing itself (`resolveCliTicker`).
     */
    listingAbroad?: boolean;
    /** Keep the venue of a bare listing already quoted or saved abroad for venue-specific coverage checks. */
    qualifyBareAbroad?: boolean;
  } = {},
): Promise<CliListing> {
  // "JPM US Equity" is Bloomberg's code for JPM; "Putnam US Equity", whose root is no US ticker, is a name.
  const typed = stripStrayEdges(raw).text || raw;
  // FRED:T10Y2Y is the series the catalog prints, never the symbol FRED on a venue called T10Y2Y.
  const fred = exchangeOption?.trim() ? null : fredSeriesArgument(typed);
  if (fred) {
    const { message, details } = fredSeriesNotListing(fred);
    throw new ListingArgError(message, details);
  }
  // "iron ore" has no live price: it says so and where the monthly one is, never Kumba Iron Ore's stock.
  const unquoted = exchangeOption?.trim() ? null : unquotedGapMessage(typed);
  if (unquoted) throw new ListingArgError(unquoted);
  // "GTJPY10Y Govt" and "VXJ Index" are Bloomberg codes no symbol here is read from: refused with what has them,
  // never searched for as a name (MOVE Index found another venue's product named after the index).
  const unreadCode = exchangeOption?.trim() ? null : unreadBloombergCode(typed);
  if (unreadCode) throw new ListingArgError(unreadBloombergCodeMessage(unreadCode));
  // A name typed in Japanese (ドル円, トヨタ自動車) is the listing it names, which is named in Latin letters; one several
  // companies' names start with (トヨタ) asks which. A name in kanji alone is the service's to read first, below.
  const japanese = exchangeOption?.trim() || options.currentSnapshot ? null : await readJapaneseName(typed);
  if (japanese) return await japaneseNameListing(typed, japanese, deps, options);
  // A listing that moved to a new symbol (ELET3, "eletrobras") is the one it trades as now, saying so.
  const renamed = exchangeOption?.trim() ? null : renamedListingFor(typed);
  if (renamed && !options.currentSnapshot) {
    const now = await resolveCliListing(renamedListingSymbol(renamed), null, deps, options);
    return { ...now, readAs: [renamedListingReadAs(typed, renamed), now.readAs].filter(Boolean).join(" "), readFromName: true };
  }
  // "crude oil" is the benchmark future search ranks first (CL=F, Brent beside it), never a fund named for it.
  const commodity = exchangeOption?.trim() || options.currentSnapshot ? null : commodityNameFuture(typed);
  if (commodity) {
    const future = await resolveCliListing(commodity.contract.symbol, null, deps, options);
    return { ...future, readAs: [commodityFutureReadAs(typed, commodity), future.readAs].filter(Boolean).join(" "), readFromName: true };
  }
  // "BRK B" is Berkshire's class B with a space for its mark, never a fund whose name carries "BRK/B".
  const shareClass = exchangeOption?.trim() ? null : await readShareClassCode(typed, deps);
  if (shareClass) {
    const line = await resolveCliListing(shareClass.key, null, deps, options);
    return { ...line, readAs: shareClass.readAs, readFromName: true, typed: typed.trim() };
  }
  const read = await readTerminalCodeArg(deps.dataProvider, typed);
  // A company's name, an entry of a comma list (`WHR, Whirlpool Corporation`), is the listing search names for it.
  // A name before a legal form ("SAP SE", "SIEMENS AG") is looked up first: SE is also SIX Swiss's market code.
  const legalForm = !!read && endsInLegalForm(typed);
  const asName = !options.currentSnapshot && (!read || legalForm) ? await companyNameListingArg(raw, deps) : null;
  // Read both ways as two companies ("ZURN SE": Zurich Insurance on SIX, Zurn Elkay by name), the code's listing wins.
  const codeWins = legalForm && asName ? await codeOverCompanyName(read!, asName.found, deps) : null;
  const named = codeWins ? null : asName?.listing ?? null;
  const terminal = named ? null : read;
  // "AAPL GP" is written as a code, with a market code no venue answers to and no company's name: one entry, never AAPL and GP.
  if (!terminal && !named) await refuseUnknownMarketCode(typed, deps);
  // `BP.` is London's code for BP: its London line where London lists it, and `GE.` a US ticker with a stray dot.
  const dotted = terminal || named || exchangeOption?.trim() ? null : readLondonDottedSymbol(typed);
  let parsed = named ?? (dotted ? await londonDottedListing(dotted, deps) : parseListingArg(raw, exchangeOption, { ...options, terminalCode: terminal }));
  if (options.currentSnapshot) {
    if (parsed.exchange) {
      const own = snapshotListingKey(parsed);
      if (own && own.symbol !== parsed.symbol) parsed = { ...parsed, symbol: own.symbol, key: `${own.symbol}:${own.exchange}` };
    }
    const successor = renamed ?? renamedListingFor(parsed.key);
    if (successor) throw new ListingArgError(`No exact current listing for "${typed}".`,
      `${renamedListingHint(successor)} Reconcile the holding with your broker before importing the current symbol.`);
  }
  if (codeWins) parsed = { ...parsed, readAs: codeWins };
  if (!parsed.symbol) throw new ListingArgError("Ticker symbol is required.");
  // A bare code's own quote is asked once, however many of the readings below ask whether anything trades as it.
  const ownQuote = bareQuoteOnce(deps);
  // $VIX is Schwab's code for ^VIX, unless a security trades as VIX: $AAPL is a cashtag.
  const index = named || parsed.exchange ? null : await readDollarIndexCode(raw, deps, ownQuote);
  if (index) parsed = index;
  // Ordinary lookup reads NDX as the Nasdaq-100 when no security trades as NDX.
  const rooted = options.currentSnapshot || named || index || terminal || parsed.exchange ? null : await readBareIndexRoot(parsed, typed, deps, ownQuote);
  if (rooted) parsed = rooted;
  // USD-NGN and USDNGN are the pair USDNGN=X unless a security is listed under those letters.
  const pair = parsed.exchange ? null : await readAmbiguousCurrencyPair(parsed.symbol, deps);
  if (pair) parsed = { symbol: pair, exchange: "", key: pair };
  // 700 is how Hong Kong writes Tencent's 0700, and search reads it so.
  const hongKong = pair || named || index ? null : await readHongKongShortCode(parsed, deps);
  if (hongKong) parsed = hongKong;
  // A word no source quotes that names a company (`Naspers`) is its listing, for every command, as `quote` reads it.
  const askCompany = !(options.currentSnapshot || options.companyWord === false || pair || named || index || rooted || hongKong || terminal || dotted);
  // One that names a currency (`yen`) is that currency, never a company named after it (Yen Sun Technology): a ticker
  // first (`real` is The RealReal), then the currency, and only then a company's name.
  const currency = askCompany ? await bareCurrencyWord(parsed, typed, deps, ownQuote, options.command ?? "quote") : null;
  if (currency) throw new ListingArgError(currency.message, currency.details);
  const company = askCompany ? await readBareCompanyName(parsed, typed, deps, ownQuote) : null;
  if (company) parsed = company;
  // A name in kanji alone the service names no company for (中電工; 中電 is CLP in Hong Kong) is a Tokyo company's
  // whole name, when it is one.
  const tokyo = askCompany && !company && !exchangeOption?.trim() && isKanjiOnlyName(typed) ? await readExactJapaneseName(typed) : null;
  if (tokyo) return await japaneseNameListing(typed, tokyo, deps, options);
  // A one-letter suffix (7203.T) is read as its venue only when a row saved there says so; the listing's quote may later.
  const hkex = !parsed.exchange && /^(\d{1,5})\.HK$/.exec(parsed.symbol);
  const hkCode = hkex ? hongKongWorkingCode(hkex[1]!) : null;
  const hkKey = hkCode ? `${hkCode}:HKEX` : null;
  const hkListing = hkCode && hkKey ? { symbol: hkCode, exchange: "HKEX", key: hkKey, readAs: `Read ${parsed.symbol} as ${hkKey}.` } : null;
  const venueRow = hkListing ?? (options.listingSuffix && !pair && !named ? await savedSuffixVenue(parsed, deps.store) : null);
  if (venueRow) parsed = venueRow;
  const suffixed = pair || named || venueRow || !options.venueSuffix ? null : await readVenueSuffix(parsed, deps);
  // The row may be saved under the suffixed key itself: a link or a layout's key is kept as it came.
  const typedKey = suffixed ? parsed.symbol : null;
  if (suffixed) {
    const readAs = [parsed.readAs, suffixed.readAs].filter(Boolean).join(" ");
    parsed = { ...suffixed, ...readAs ? { readAs } : {} };
  }
  try {
    // A code's venue is one the app reads; where search alone knows it (`BBCA IJ`) or the codes differ (`DBS SP`), search says what trades there.
    if (terminal?.market && parsed.exchange === terminal.exchange) await checkTerminalCodeVenue(parsed, terminal.market, deps);
    else parsed = await checkListingExchange(parsed, deps);
  } catch (error) {
    const market = error instanceof ListingArgError ? await builderDexMarket(parsed, deps) : null;
    if (!market) throw error;
    parsed = market;
  }
  let listing = await settleSharedCode(parsed, deps);
  const found = await loadSavedListing(deps.store, listing) ?? (typedKey ? await loadSuffixedRow(deps.store, typedKey, listing.exchange) : null);
  // A bare symbol is its US listing when it has one that trades, whatever row abroad holds the bare key (SHEL saved
  // from SHEL.L). It is read on that line's venue, so a report that reads the store by key never draws the row abroad.
  const bareRow = listing.exchange ? null : await savedRowOfBareSymbol(listing.symbol, found, deps);
  const usLine = bareRow?.usExchange;
  if (usLine) listing = { ...listing, exchange: usLine, key: `${listing.symbol}:${usLine}` };
  const saved = bareRow ? bareRow.row : found;
  // A code nothing could read stays the venue it is saved on.
  const savedExchange = canonicalExchange(saved?.metadata.exchange);
  if (listing.sharedCode && savedExchange) listing = { symbol: listing.symbol, exchange: savedExchange, key: `${listing.symbol}:${savedExchange}` };
  const resolved: CliListing = {
    ...listing,
    saved,
    typed: typed.trim(),
    request: listing.exchange
      ? { symbol: listing.key, exchange: listing.exchange }
      : { symbol: listing.symbol, exchange: saved?.metadata.exchange ?? "" },
    ...usLine ? { bareRead: true as const } : {},
  };
  // A bare code no source quotes (O8A, listed in Frankfurt alone) is the listing `quote` reads it on, for every command.
  const readElse = pair || named || index || rooted || company || hongKong || terminal || dotted || suffixed || venueRow;
  const bare = !(options.currentSnapshot || options.listingAbroad === false || readElse || listing.exchange || saved);
  const abroad = bare ? await readBareListingAbroad(resolved, deps, ownQuote) : null;
  // One whose own quote stopped trading (SOL's Emeren Group) is the company's line that still trades under it.
  const live = bare && !abroad && mayReadPastStopped(resolved, deps) ? await readPastStoppedListing(resolved, (await ownQuote(resolved.symbol)).quote, deps) : null;
  if (options.qualifyBareAbroad && !abroad && !live && !listing.exchange && !readElse) {
    const quote = bare && mayReadPastStopped(resolved, deps) ? (await ownQuote(resolved.symbol)).quote : null;
    const exchange = canonicalExchange(savedExchange || quote?.listingExchangeName || quote?.exchangeName);
    if (listingAbroadVenue(listing.symbol, exchange)) {
      const key = `${listing.symbol}:${exchange}`;
      return { ...resolved, key, exchange, request: { symbol: key, exchange } };
    }
  }
  return abroad ?? live ?? resolved;
}

/**
 * A bare code whose own quote is a listing that stopped trading, read on the
 * company's home line that still trades under it, as the command bar leads
 * with it and `resolveTickerSearch` reads it: SOL, whose NYSE line (Emeren
 * Group) last traded on 12 Dec 2025, is SOL:ASX (Washington H. Soul
 * Pattinson), saying so. Null for a code whose quote trades, one with no such
 * line (HFC, which became DINO, stays its old listing for its successor's
 * note), and when search cannot say.
 */
export async function readPastStoppedListing(
  listing: CliListing,
  /** The bare code's own quote, already asked for. */
  quote: Pick<Quote, "name" | "listingExchangeName" | "exchangeName" | "delisting"> | null | undefined,
  deps: ListingDeps,
): Promise<CliListing | null> {
  if (!mayReadPastStopped(listing, deps)) return null;
  const ended = quote?.delisting;
  if (!quote || !ended) return null;
  const stopped = canonicalExchange(quote.listingExchangeName || quote.exchangeName);
  const exchange = await bareListingExchange(listing.symbol, deps)
    .catch(logFailure("cli.listing-arg", "Read the line a stopped listing gives way to failed", ""));
  if (!exchange || exchange === stopped) return null;
  const key = `${listing.symbol}:${exchange}`;
  const read: ListingArg = { symbol: listing.symbol, exchange, key };
  // "Emeren Group Ltd American Depositary Shares, each representing 10 shares" is Emeren Group's line.
  const company = quote.name?.replace(/\s+(?:American\s+)?Depositary\b.*$/i, "").trim() ?? "";
  const name = company ? shortCompanyName(company) : "";
  const was = `${stopped ? `${listing.symbol}:${stopped}` : listing.symbol}${name ? ` (${name})` : ""}`;
  return {
    ...read,
    saved: await loadSavedListing(deps.store, read),
    typed: listing.typed,
    request: { symbol: key, exchange },
    readAs: [listing.readAs, `${was}: ${delistingLabel(ended)}, so ${listing.symbol} is read as ${key}.`].filter(Boolean).join(" "),
    bareRead: true,
  };
}

/** Whether a listing is a bare code, none saved, the shipped listings do not know as a US stock: only such a code is read past a stopped line. */
function mayReadPastStopped(listing: Pick<CliListing, "symbol" | "exchange" | "saved">, deps: Pick<ListingDeps, "dataProvider">): boolean {
  return !listing.exchange && !listing.saved && BARE_LISTING_CODE.test(listing.symbol) && !deps.dataProvider.knownUsStock?.(listing.symbol);
}

/** A listing's code typed bare: letters and digits alone (O8A, 2222, SXR8), with no venue, suffix, pair or index mark. */
const BARE_LISTING_CODE = /^[A-Z0-9]{1,10}$/;

/**
 * A bare code no source quotes, read on the listing `quote` reads it on, so
 * every command asks that listing for its data and names it: O8A, which
 * Pelican Aqua lists in Frankfurt alone, is O8A:FWB2, saying "O8A -> FWB2",
 * where the data service answers "Not a ticker" for the bare code. As in
 * `quote`, a word the service marks as a company's name is that company
 * first (`serviceNamedCompany`). Null, so the symbol stays as typed, for a
 * code with a quote of its own, whatever venue the service reads it on (AAPL;
 * SXR8, which it reads on Xetra), for one the shipped listings know as a US
 * stock, which costs no request, for a code several companies list (2222),
 * which a command asks about once its own request fails, and when the quote
 * or the search cannot answer.
 */
async function readBareListingAbroad(listing: CliListing, deps: ListingDeps, ownQuote: BareQuote): Promise<CliListing | null> {
  if (!BARE_LISTING_CODE.test(listing.symbol) || deps.dataProvider.knownUsStock?.(listing.symbol)) return null;
  const own = await ownQuote(listing.symbol);
  // Only a source's answer that nothing lists the code: one that failed (a timeout, a refusal) says nothing of it.
  if (own.quote || !isNoSourceAnswer(own.error)) return null;
  try {
    const named = listing.typed ? await serviceNamedCompany(listing.typed, deps) : null;
    if (named) return { ...await resolveNamedListing(named, deps), typed: listing.typed };
    const other = await quoteBareListing(listing, deps, { command: "quote", noun: "a quote" });
    if (other?.kind !== "quoted") return null;
    return { ...other.listing, typed: listing.typed, readAs: [listing.readAs, other.note].filter(Boolean).join(" ") };
  } catch (error) {
    return logFailure("cli.listing-arg", "Read a bare code on its listing abroad failed", null)(error);
  }
}

/**
 * How a symbol and a market code read when the words are also a company's name
 * before its legal form, SE being both SIX Swiss's code and a European
 * company's form: "ZURN SE" is Zurich Insurance on SIX as a code and Zurn
 * Elkay Water Solutions as a name, "NOVN SE" Novartis and Novan, "SAP SE" SAP
 * either way. Two companies: the code names one listing on one venue, as a
 * desk typing a terminal's codes means it, so it wins, and the note names the
 * company the words would be ("Read "ZURN SE" as ZURN:SWX (Zurich Insurance
 * Group AG), not ZWS:NYSE (Zurn Elkay ...)"). One company, by the service's
 * company ids or by name: null, so the name reads the company's home listing
 * (SAP on Xetra, not its SIX line). Null too when the code's venue lists
 * nothing under the symbol.
 */
async function codeOverCompanyName(code: TerminalListingCode, found: CompanyNameListing, deps: ListingDeps): Promise<string | null> {
  if (!code.exchange) return null;
  const venues = await listingVenues(code.symbol, deps).catch(logFailure("cli.listing-arg", "Read a market code's listing failed", [] as ListingVenue[]));
  const line = venues.find((venue) => venue.exchange === code.exchange && venue.name.trim());
  if (!line) return null;
  const company = found.meant ?? found;
  const companyLine = company.symbol.toUpperCase() === code.symbol.toUpperCase()
    ? venues.find((venue) => venue.exchange === company.exchange) : undefined;
  const ids = [line.companyId, companyLine?.companyId];
  if (ids[0] && ids[1] ? ids[0] === ids[1] : sameCompany(line.name, company.name)) return null;
  const key = company.exchange ? `${company.symbol}:${company.exchange}` : company.symbol;
  return `${terminalCodeReadAs(code).replace(/\.$/, "")} (${line.name.trim()}), not ${key} (${company.name.trim()}).`;
}

/** A US share class typed with a space for its mark: `BRK B`, `brk b`. */
const SPACED_SHARE_CLASS = /^([A-Za-z]{1,5})\s+([A-Za-z])$/;

/** A US share class typed with no mark at all, in capitals: `BRKB`, `BFB`. */
const JOINED_SHARE_CLASS = /^([A-Z]{2,5})([A-Z])$/;

/** Lines of the joined code abroad a read names. */
const SHARE_CLASS_OTHER_LINES = 3;

/**
 * A US share class typed without its mark, read as that class's listing:
 * `BRK B` and `BRKB` are BRK.B, the row saved for it first, then the US line
 * search lists for it (a listing exchange before IEX), as `search` ranks it.
 * The answer says so and names the joined code's lines abroad ("Read "BRKB"
 * as BRK.B (Berkshire Hathaway Inc.); also BRKB:BMV, BRKB:WSE."). The
 * spaced form reads so wherever the class trades. The joined form is a code
 * of its own first: one saved under it, one a US venue lists, or one abroad
 * of another company (HEIA is Heineken, not HEI.A) stays as typed, and
 * without `unsaved` only a saved class reads it, so a plain ticker costs no
 * search. Null for anything else, and when no US line of the class is found.
 */
export async function readShareClassCode(
  typed: string,
  deps: ListingDeps,
  { unsaved = false }: { unsaved?: boolean } = {},
): Promise<ListingArg | null> {
  const words = typed.trim();
  const spaced = SPACED_SHARE_CLASS.exec(words);
  const joined = spaced ? null : JOINED_SHARE_CLASS.exec(words);
  const parts = spaced ?? joined;
  if (!parts) return null;
  const code = `${parts[1]}${parts[2]}`.toUpperCase();
  const dotted = `${parts[1]}.${parts[2]}`.toUpperCase();
  const quiet = <T,>(fallback: T) => logFailure("cli.listing-arg", "Read a share class failed", fallback);
  const saved = await loadSavedListing(deps.store, parseListingArg(dotted)).catch(quiet(null));
  if (joined && (!saved && !unsaved || await deps.store.loadTicker(code).catch(quiet(null)))) return null;
  const venues = await listingVenues(code, deps).catch(quiet([] as ListingVenue[]));
  // BRKB has no US line; a code that has one is a ticker of its own.
  if (joined && venues.some((venue) => isUsEquityExchange(venue.exchange))) return null;
  const savedExchange = saved ? canonicalExchange(saved.metadata.exchange) : "";
  const savedLine = saved ? { symbol: saved.metadata.ticker, exchange: savedExchange, name: saved.metadata.name } : null;
  // A class row saved with no exchange (an import, an older profile) is still the class: search names its US
  // line, and with search out of reach the row itself is read. Never the name search, which finds funds on it.
  const searched = savedLine && isUsEquityExchange(savedExchange) ? null : await usShareClassLine(dotted, deps).catch(quiet(null));
  const line = savedLine && isUsEquityExchange(savedExchange)
    ? savedLine
    : searched ? { ...searched, name: searched.name || savedLine?.name || "" } : savedLine && !savedExchange ? savedLine : null;
  if (!line || (line.exchange ? !isUsEquityExchange(line.exchange) : line !== savedLine)) return null;
  const abroad = venues.filter((venue) => !isUsEquityExchange(venue.exchange));
  if (joined && abroad.some((venue) => venue.name && line.name && !sameCompany(venue.name, line.name))) return null;
  const shown = abroad.slice(0, SHARE_CLASS_OTHER_LINES).map((venue) => `${venue.symbol ?? code}:${venue.exchange}`);
  const also = shown.length ? `; also ${shown.join(", ")}${abroad.length > shown.length ? ` and ${abroad.length - shown.length} more` : ""}` : "";
  // A US listing is read bare, as BRK.B is; another US venue keeps its name.
  const key = !line.exchange || isUsListingExchange(line.exchange) ? line.symbol : `${line.symbol}:${line.exchange}`;
  return { ...parseListingArg(key), readAs: `Read "${words}" as ${line.symbol} (${line.name || "share class"})${also}.`, readFromName: true };
}

/** The US line search lists for a share class (BRK.B on NYSE before IEX), null when it lists none. */
async function usShareClassLine(dotted: string, deps: ListingDeps): Promise<{ symbol: string; exchange: string; name: string } | null> {
  const spellings = new Set(usShareClassSpellings(dotted) ?? [dotted]);
  const venues = (await listingVenues(dotted, deps)).filter((venue) => isUsEquityExchange(venue.exchange)
    && (!venue.symbol || spellings.has(venue.symbol)));
  const venue = venues.find((entry) => isUsListingExchange(entry.exchange)) ?? venues[0];
  return venue ? { symbol: dotted, exchange: venue.exchange, name: venue.name } : null;
}

/**
 * A two-letter symbol written with London's trailing dot (`BP.`, `RR.`) as its
 * London line, said as "Read BP. as BP:LSE.", where search lists it on LSE or
 * its quote there says it trades. Elsewhere the dot was a slip after the
 * ticker, dropped as a stray edge is (`GE.` is GE).
 */
async function londonDottedListing(dotted: NearMissListing, deps: ListingDeps): Promise<ListingArg> {
  const london = { symbol: dotted.symbol, exchange: "LSE" };
  const venues = await listingVenues(dotted.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", []));
  const listed = venues.some((venue) => venue.exchange === london.exchange) || await quotedOnVenue(london, deps);
  if (!listed) return parseListingArg(dotted.symbol);
  const key = `${london.symbol}:${london.exchange}`;
  return { ...parseListingArg(key), readAs: `Read ${dotted.typed} as ${key}.` };
}

/**
 * Fails a line written as a Bloomberg code whose market code no venue answers
 * to (`AAPL GP`), suggesting the code of the symbol's own listing (`AAPL
 * US`), where else it trades, and, when the words could be two symbols, how
 * to write them as two. A real market no source quotes (`SM PM`) says so.
 * Run once no company's name was found in the words. Returns for anything else.
 */
async function refuseUnknownMarketCode(typed: string, deps: ListingDeps): Promise<void> {
  const unknown = unknownBloombergMarket(typed);
  if (!unknown) return;
  const twoSymbols = unknown.keyed ? null : `For two symbols, separate them with a comma: ${unknown.symbol}, ${unknown.market}.`;
  // A real market no source quotes (PM): the symbol's listings elsewhere are as likely another company's (SM US is SM Energy).
  if (unknown.unquoted) throw new ListingArgError(`${unknown.market} is the ${unknown.unquoted}, which has no quotes here.`, twoSymbols ?? undefined);
  const venues = await listingVenues(unknown.symbol, deps).catch(logFailure("cli.listing-arg", "Read listing venues failed", []));
  const codes = [...new Set(venues.flatMap((venue) => bloombergCodeOf(unknown.symbol, venue.exchange) ?? []))];
  const also = codes.slice(1, 1 + MAX_OTHER_LISTINGS);
  const details = [also.length > 0 ? `${unknown.symbol} also trades as ${also.join(", ")}.` : null, twoSymbols].filter(Boolean).join("\n");
  throw new ListingArgError(`${unknown.market} is not a market code; did you mean ${codes[0] ?? unknown.symbol}?`, details || undefined);
}

/**
 * A code's venue where the exchange table has no entry for it (`BBCA IJ` is
 * JAKARTA) or Bloomberg's ticker is not the venue's code (`MAY MK`, Bursa's
 * 1155): "MAY does not trade on BURSAMY", with where it does and what to
 * type instead, rather than an unknown exchange. Returns for a venue the table
 * knows, which the listing's own request checks, and when search lists the
 * symbol there or cannot say.
 */
async function checkTerminalCodeVenue(listing: ListingArg, market: string, deps: ListingDeps): Promise<void> {
  const hint = bloombergMarketHint(market);
  if (!hint && !isSearchOnlyVenue(listing.exchange)) return;
  // Only what search answers refuses the code: a busy or unreachable search leaves the listing's own request to speak.
  const venues = await listingVenues(listing.symbol, deps, { failTransient: true })
    .catch(logFailure("cli.listing-arg", "Read listing venues failed", null));
  if (!venues) return;
  const there = venues.filter((venue) => venue.exchange === listing.exchange);
  const own = (venue: ListingVenue) => !venue.symbol || venue.symbol.toUpperCase() === listing.symbol.toUpperCase();
  if (there.some(own) || (there.length > 0 && !hint)) return;
  // Where the codes differ, Bloomberg's ticker can name the company search lists there under the venue's code
  // (ARAMCO AB is Saudi Aramco, 2222 on Tadawul): say which one to type.
  const listed = there.find((venue) => !own(venue));
  const line = !hint ? null : listed ? { symbol: listed.symbol!, name: listed.name.trim() } : await venueLineNamed(listing, deps);
  if (line) {
    throw new ListingArgError(`${listing.symbol} is not a ${listing.exchange} code; did you mean ${line.symbol} ${market}${line.name ? ` (${line.name})` : ""}?`, hint!);
  }
  // Search lists the symbol nowhere: the request's own answer says what it finds, as it did before codes were checked.
  if (venues.length === 0) return;
  throw new ListingArgError(await notTradedText(listing, venues, deps), hint ?? undefined);
}

/** The one line search lists on the listing's venue for its symbol read as a name (ARAMCO: 2222 on TADAWUL); null for none or several. */
async function venueLineNamed(listing: ListingArg, deps: ListingDeps): Promise<{ symbol: string; name: string } | null> {
  const found = await deps.dataProvider.search(listing.symbol).catch(logFailure("cli.listing-arg", "Search a code's company failed", []));
  const lines = found.filter((result) => canonicalExchange(result.exchange || result.primaryExchange) === listing.exchange);
  const symbols = [...new Set(lines.map((result) => parsePublicTickerKey(result.symbol).symbol))];
  return symbols.length === 1 && symbols[0] !== listing.symbol.toUpperCase() ? { symbol: symbols[0]!, name: lines[0]!.name.trim() } : null;
}

/**
 * A bare index root (NDX, VIX) no security trades as, read as its index: the
 * listing the service marks for the word (^NDX:NIM), else the ^ symbol, with
 * the line that says so ("Read "NDX" as ^NDX:NIM (NASDAQ-100)."). A source
 * can still serve old bars for the bare code (a stopped Frankfurt line's),
 * which no command means. A code a security trades as (MOVE, Corvex) or a
 * row saved under it stays as typed, as does one whose quote failed another
 * way (the network). Null for any other symbol.
 */
async function readBareIndexRoot(parsed: ListingArg, typed: string, deps: ListingDeps, ownQuote: BareQuote): Promise<ListingArg | null> {
  const root = indexRootFor(parsed.symbol);
  const word = typed.trim();
  if (!root || word.toUpperCase() !== parsed.symbol) return null;
  if (await deps.store.loadTicker(parsed.symbol).catch(logFailure("cli.listing-arg", "Read a saved index root failed", null))) return null;
  if (!await nothingTradesAs(parsed.symbol, ownQuote)) return null;
  const marked = await serviceMarkedListing(deps.dataProvider, word, root.symbol)
    .catch(logFailure("cli.listing-arg", "Read the listing an index root names failed", null));
  const key = marked?.exchange ? `${marked.symbol}:${marked.exchange}` : marked?.symbol ?? root.symbol;
  return { ...parseListingArg(key), readAs: `Read "${word}" as ${key} (${marked?.name || root.name}).`, readFromName: true };
}

/**
 * A company's name typed as one word where a symbol goes (`Naspers`,
 * `Leumi`), written as a name is (NAME_WRITTEN_WORD), once the sources say
 * nothing trades as it, read as `quote` reads it (`oneWordCompanyName`):
 * "Read "Naspers" as NPN:JSE (Naspers Limited).". A real ticker always wins
 * (MTN stays Vail Resorts), and so do a row saved under the word and a code
 * listed abroad under it. Null for anything else, and when search names no
 * company.
 */
async function readBareCompanyName(parsed: ListingArg, typed: string, deps: ListingDeps, ownQuote: BareQuote): Promise<ListingArg | null> {
  const word = typed.trim();
  if (parsed.exchange || !NAME_WRITTEN_WORD.test(word) || word.toUpperCase() !== parsed.symbol) return null;
  if (await deps.store.loadTicker(parsed.symbol).catch(logFailure("cli.listing-arg", "Read a saved word failed", null))) return null;
  const name = oneWordCompanyName(word, deps).catch(logFailure("cli.listing-arg", "Read a word as a company's name failed", null));
  if (!await nothingTradesAs(parsed.symbol, ownQuote)) return null;
  const named = await name;
  // A code listed abroad under the word (FP on TSXV and BVB) is a symbol, whose listings the command names: never a name.
  return named && named.symbol.toUpperCase() !== parsed.symbol ? named : null;
}

/**
 * The stop for a word written as a name that names one currency (`yen`,
 * `euro`), when nothing saved or quoted trades as it: its rate and its pair,
 * pointed at `command`. Null for a word a listing trades as (`real`), one
 * with an exchange, and one that names no currency or several (`franc`).
 */
async function bareCurrencyWord(parsed: ListingArg, typed: string, deps: ListingDeps, ownQuote: BareQuote, command: string) {
  const word = typed.trim();
  if (parsed.exchange || !NAME_WRITTEN_WORD.test(word) || word.toUpperCase() !== parsed.symbol) return null;
  const stop = currencyNameMiss(word, command);
  if (!stop) return null;
  if (await deps.store.loadTicker(parsed.symbol).catch(logFailure("cli.listing-arg", "Read a saved word failed", null))) return null;
  return await nothingTradesAs(parsed.symbol, ownQuote) ? stop : null;
}

/**
 * Words typed apart that name one company: when a word of the arguments is
 * read as a company's name (`wordAsName`: "Group" as UNH:NYSE), the run of
 * words around it is tried as one name first, longest first, and a company
 * whose name has every word of it is that run's listing ("Read "MTN Group"
 * as MTN:JSE (MTN Group Ltd.)."), in place of the words. A word that names
 * no company with its neighbours keeps its own reading. `entries` are the
 * arguments in the order typed, each with the listing it was read as, null
 * where none; the answer is in the same order, a joined run one entry.
 */
export async function joinCompanyNameWords<T extends { typed: string; listing: Pick<ListingArg, "wordAsName"> | null }>(
  entries: readonly T[],
  deps: Pick<ListingDeps, "dataProvider">,
): Promise<Array<T | { typed: string; joined: ListingArg; words: T[] }>> {
  // A word shaped as a ticker (BRK.B, 0700) is never part of a name.
  const word = (entry: T | undefined) => !!entry && ONE_WORD_NAME.test(entry.typed.trim()) && !tickerShapedWord(entry.typed.trim());
  const out: Array<T | { typed: string; joined: ListingArg; words: T[] }> = [];
  const tried = new Set<string>();
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index]!;
    if (!entry.listing?.wordAsName) {
      out.push(entry);
      index += 1;
      continue;
    }
    let first = index;
    let last = index;
    // Words before it still stand as typed at the end of the answer; a run already joined is no word.
    while (first > 0 && index - first + 1 < MAX_JOINED_NAME_WORDS && word(entries[first - 1])
      && out[out.length - (index - first) - 1] === entries[first - 1]) first -= 1;
    while (last < entries.length - 1 && last - index + 1 < MAX_JOINED_NAME_WORDS && word(entries[last + 1])) last += 1;
    const joined = await joinedRun(entries.map((item) => item.typed.trim()), first, last, index, deps, tried);
    if (!joined) {
      out.push(entry);
      index += 1;
      continue;
    }
    // Words before the one read as a name that the run takes were pushed already: they are the run's now.
    out.splice(out.length - (index - joined.start), index - joined.start);
    const words = entries.slice(joined.start, joined.end);
    out.push({ typed: words.map((item) => item.typed.trim()).join(" "), joined: joined.listing, words });
    index = joined.end;
  }
  return out;
}

/** The listing a company's name was read as (`named`), resolved as its key is, still saying what it was read as. */
export async function resolveNamedListing(named: ListingArg, deps: ListingDeps): Promise<CliListing> {
  // The name chose the listing: its key is never read again on another one.
  const resolved = await resolveCliListing(named.key, null, deps, { listingAbroad: false });
  return {
    ...resolved, readAs: named.readAs, ...named.meant ? { meant: named.meant } : {},
    ...named.readFromName ? { readFromName: named.readFromName } : {}, ...named.venueFromSearch ? { venueFromSearch: named.venueFromSearch } : {},
  };
}

/**
 * The longest run of `words[first..last]` holding `at`, two words or more,
 * that names one company, the leftmost of the longest. The runs are searched
 * at once, the shortest first up to MAX_JOINED_NAME_LOOKUPS, and a run
 * searched for an earlier word (`tried`) is not searched again.
 */
async function joinedRun(
  words: readonly string[], first: number, last: number, at: number, deps: Pick<ListingDeps, "dataProvider">, tried: Set<string>,
): Promise<{ start: number; end: number; listing: ListingArg } | null> {
  const runs: Array<{ start: number; end: number; phrase: string }> = [];
  for (let size = 2; size <= Math.min(last - first + 1, MAX_JOINED_NAME_WORDS); size += 1) {
    for (let start = Math.max(first, at - size + 1); start <= Math.min(at, last - size + 1); start += 1) {
      const phrase = words.slice(start, start + size).join(" ");
      if (tried.has(phrase) || runs.length >= MAX_JOINED_NAME_LOOKUPS) continue;
      tried.add(phrase);
      runs.push({ start, end: start + size, phrase });
    }
  }
  const found = await Promise.all(runs.map(async (run) => {
    const company = await findCompanyName(run.phrase, deps).catch(busyAsMiss)
      .catch(logFailure("cli.listing-arg", "Read words as one company's name failed", null));
    return company && companyNameExtraWords(run.phrase, company.name) != null ? { ...run, company } : null;
  }));
  const best = found.filter((run) => run != null)
    .sort((left, right) => (right.end - right.start) - (left.end - left.start) || left.start - right.start)[0];
  return best ? { start: best.start, end: best.end, listing: companyListingArg(best.phrase, best.company) } : null;
}

/** The listing a name typed in Japanese reads as, saying so; one that names several companies asks which, with how many. */
async function japaneseNameListing(
  typed: string,
  reading: JapaneseNameReading,
  deps: ListingDeps,
  options: Parameters<typeof resolveCliListing>[3],
): Promise<CliListing> {
  if (reading.total > 1) throw new ListingArgError(japaneseNameChoice(typed, reading));
  const listing = await resolveCliListing(reading.listings[0]!.key, null, deps, options);
  return { ...listing, readAs: japaneseNameReadAs(typed, reading), readFromName: true, typed: typed.trim() };
}

/** `resolveCliListing` for a command: a bad exchange fails the command with its message. */
export async function requireCliListing(
  raw: string,
  exchangeOption: string | null | undefined,
  deps: ListingDeps,
  ctx: Pick<CliCommandContext, "fail">,
  options: { ownExchangeWins?: boolean; venueSuffix?: boolean; companyWord?: boolean; listingAbroad?: boolean; command?: string; qualifyBareAbroad?: boolean } = {},
): Promise<CliListing> {
  try {
    return await resolveCliListing(raw, exchangeOption, deps, options);
  } catch (error) {
    if (error instanceof ListingArgError) ctx.fail(error.message, error.details);
    throw error;
  }
}

/**
 * The listing for commands that store things by symbol (notes, alerts). The
 * data sources are only opened to check an exchange the app does not know.
 */
export async function requireListingArg(
  raw: string,
  exchangeOption: string | null | undefined,
  ctx: Pick<CliCommandContext, "fail" | "initMarketData">,
  options: { listingSuffix?: boolean } = {},
): Promise<ListingArg> {
  try {
    const listing = parseListingArg(raw, exchangeOption, options);
    if (listing.symbol.endsWith(":") || (listing.exchange && !isKnownExchangeCode(listing.exchange)) || listing.sharedCode) {
      return await withMarketData(ctx, async (market) => settleSharedCode(await checkListingExchange(listing, market), market));
    }
    return listing;
  } catch (error) {
    if (error instanceof ListingArgError) ctx.fail(error.message, error.details);
    throw error;
  }
}
