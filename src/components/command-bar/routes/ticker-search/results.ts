import { displayExchange } from "../../../../portfolio/display-ticker";
import type { TickerRecord } from "../../../../types/ticker";
import {
  buildTickerSearchCandidates,
  createLocalTickerSearchCandidates,
  findExactTickerSearchMatch,
  isOtherVenueItem,
  matchesExplicitVenue,
  OTHER_VENUES_CATEGORY,
  parseExplicitVenueQuery,
  queryRequestsOptionContracts,
  type TickerSearchCandidate,
} from "../../../../tickers/search";
import { exactCoinNameListing, MAJOR_COIN_NAMES } from "../../../../utils/crypto-pair";
import {
  assetClassMarketSymbol,
  instrumentClassCode,
  parseAssetClassQuery,
} from "../../../../tickers/search/asset-classes";
import { isDefaultSelectable, orderListResults, type ResultItem } from "../../list/model";
import type { CommandBarSectionOptions } from "../../view-model";
import { ASSIST_CATEGORY } from "../../assist/model";
import { currencyPairCode } from "../../../../utils/currency-pair";
import { canonicalExchange, exchangeCodeVenues, isUsListingExchange, parsePublicTickerKey, publicExchange } from "../../../../utils/exchanges";
import { bareFuturesCode } from "../../../../market-data/futures-board";
import { renamedListingFor } from "../../../../tickers/renamed-listings";
import { endsInLegalForm, mainlandIndexForName, readNearMissListing, readTerminalListingCode, unknownBloombergMarket } from "../../../../tickers/terminal-codes";
import { listingSuffixExchange, tickerHasListingSuffix } from "../../../../sources/listing-symbols";
import { answersToFutureName, answersToIndexCode, compactSearchText, getIssuerGroupKey, isExplicitMarketSymbol } from "../../../../tickers/search/ranking";
import { searchFailureKind } from "../../../../sources/provider-errors";
import { classifyInstrumentType } from "../../../../tickers/instrument-kind";
import { indexRootFor } from "../../../../tickers/index-roots";
import { savedListingTwins } from "../../../../tickers/saved-listing";
import { escapeRegExp, formatTradeSize } from "../../../../utils/format";
import { tf } from "../../../../i18n";
import { withIndexRootCandidate } from "../../../../tickers/search/index-root-lead";

export const QUICK_LOOK_TICKER_SEARCH_OPTIONS = { includeOptionContracts: false } as const;

export function buildTickerSearchCacheKey(
  query: string,
  brokerId?: string | null,
  brokerInstanceId?: string | null,
): string {
  return [query.trim().toUpperCase(), brokerId || "", brokerInstanceId || ""].join("|");
}

export function createQuickLookTickerCandidates(tickers: Iterable<TickerRecord>, query?: string): TickerSearchCandidate[] {
  const options = query && queryRequestsOptionContracts(query)
    ? { includeOptionContracts: true }
    : QUICK_LOOK_TICKER_SEARCH_OPTIONS;
  return createLocalTickerSearchCandidates(tickers, new Map(), options);
}

/**
 * What tells the saved rows of one listing apart (600519:SSE beside 600519:XSHG), by candidate id: the shares each
 * holds. Empty for a list that shows every listing once.
 */
export function twinHoldings(candidates: readonly TickerSearchCandidate[]): ReadonlyMap<string, string> {
  const saved = candidates.filter((candidate) => candidate.kind === "ticker" && candidate.ticker && !candidate.contractKey);
  const twins = savedListingTwins(saved.map((candidate) => candidate.ticker!));
  return new Map(saved.filter((candidate) => twins.has(candidate.ticker!.metadata.ticker)).map((candidate) => {
    const held = candidate.ticker!.metadata.positions.reduce((total, position) => (
      total + (position.side === "short" ? -Math.abs(position.shares) : position.shares)), 0);
    return [candidate.id, tf("{count} held", { count: formatTradeSize(held) })];
  }));
}

/** Provider type or saved asset category, whichever classified the candidate. */
function rawInstrumentType(candidate: Pick<TickerSearchCandidate, "result" | "ticker">): string {
  return candidate.result?.brokerContract?.secType
    || candidate.result?.type
    || candidate.ticker?.metadata.assetCategory
    || "";
}

/** Class tag for the badge column. */
export function formatInstrumentBadge(
  candidate: Pick<TickerSearchCandidate, "instrumentClass" | "result" | "ticker">
    & Partial<Pick<TickerSearchCandidate, "symbol" | "exchangeLabel">>,
): string | undefined {
  const code = instrumentClassCode({
    instrumentClass: candidate.instrumentClass,
    instrumentType: rawInstrumentType(candidate),
    symbol: candidate.symbol ?? candidate.result?.symbol ?? candidate.ticker?.metadata.ticker ?? "",
    exchange: candidate.exchangeLabel ?? candidate.result?.exchange ?? displayExchange(candidate.ticker),
  });
  if (code) return code;
  switch (candidate.instrumentClass) {
    case "fund":
      return "FUND";
    case "derivative":
      return "DERIV";
    default:
      return undefined;
  }
}

export function normalizeCommandTickerSearchText(value: string): string {
  const normalized = value.trim().toUpperCase();
  return isExplicitMarketSymbol(normalized) ? normalized : normalized.replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Two letters occur inside many saved symbols and function names, so having them somewhere does not make a row the
 * one Enter runs: that is the instrument the letters name, or a function by its code. The function that leads the
 * list keeps Enter too when its name, search words or description carry the letters as an abbreviation ("fx": FX
 * Cross Rates) and, once search has answered without such a listing, when they begin one of its words ("he": Help).
 * The active ticker is not one of those words ("Add MT to Portfolio"). The other rows stay for the arrow keys.
 *
 * `rows` come and go in the order the list draws them. A section with no row for Enter sinks, so they are ordered again.
 */
export function shortSymbolDefaults(
  query: string,
  rows: ResultItem[],
  { answered, activeTicker, order }: { answered: boolean; activeTicker: string | null; order: CommandBarSectionOptions },
): ResultItem[] {
  if (!/^[a-z]{2}$/i.test(query) || wordNamesCommand(query, rows)) return rows;
  const lead = rows.find(isDefaultSelectable);
  const namesLead = !!lead && (lead.kind === "command" || lead.kind === "action") && lead.category !== ASSIST_CATEGORY
    && functionNamedByTwoLetters(query, lead, answered, activeTicker);
  return orderListResults(rows.map((row) => (
    exactFunctionShortcut(query, row) || instrumentNamedByTwoLetters(query, row) || row.category === "Exact Match"
      || (row === lead && namesLead) ? row : { ...row, defaultSelectable: false }
  )), order);
}

/** The listing of the symbol, a class of its shares (BF.B for "bf"), or the future of a code no security keeps (ZB=F for "zb"). */
function instrumentNamedByTwoLetters(query: string, row: ResultItem): boolean {
  if (isExactTickerResultMatch(row, query)) return true;
  if (!isInstrumentItem(row) || isOtherVenueItem(row)) return false;
  const { symbol } = parsePublicTickerKey(row.label.trim().toUpperCase());
  return symbol === bareFuturesCode(query)?.symbol || new RegExp(`^${query}[.\\-/][A-Z]$`, "i").test(symbol);
}

function functionNamedByTwoLetters(query: string, row: ResultItem, answered: boolean, activeTicker: string | null): boolean {
  const words = [row.shortcutQuery, row.label, row.searchText, row.detail].join(" ");
  // Only where it stands alone: with F active, "FX Cross Rates" keeps its letters.
  const own = activeTicker ? words.replace(new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(activeTicker)}(?![A-Za-z0-9])`, "g"), " ") : words;
  return new RegExp(`(?<![A-Za-z0-9])${query.toUpperCase()}(?![A-Za-z0-9])`).test(own)
    || (answered && new RegExp(`(?<![a-z0-9])${query}`, "i").test(own));
}

export function isThreeLetterTickerQuery(query: string): boolean {
  return /^[A-Z]{3}$/.test(query.trim());
}

export function isLiteralTickerResult(item: ResultItem, query: string): boolean {
  return isInstrumentItem(item) && !item.disabled && parsePublicTickerKey(item.label).symbol === query.trim();
}

export function isExactTickerResultMatch(item: ResultItem, rawQuery: string): boolean {
  if (item.kind !== "ticker" && item.kind !== "search") return false;
  if (isOtherVenueItem(item)) return false;
  const explicitVenue = parseExplicitVenueQuery(rawQuery);
  if (explicitVenue && !matchesExplicitVenue(item, explicitVenue)) return false;
  // "ES FUT" names ES, and the future's own spelling ES=F.
  const assetClass = parseAssetClassQuery(rawQuery);
  const marketSymbol = assetClass ? assetClassMarketSymbol(assetClass) : null;
  return [assetClass?.symbolQuery ?? rawQuery, ...(marketSymbol ? [marketSymbol] : [])].some((query) => (
    findExactTickerSearchMatch([item], query, { allowPeerUsListingVenues: true }) != null
    || parsePublicTickerKey(item.label).symbol === query.trim().toUpperCase()
    // IBOV is how the Ibovespa is typed; its own symbol is ^BVSP.
    || answersToIndexCode(item, query)
    // "brent" and "oil" are how a benchmark future is typed; its own symbol is BZ=F or CL=F.
    || answersToFutureName(item, query)
    // BTC is how bitcoin is typed; its own symbol is BTC-USD.
    || majorCoinPairSymbol(query) === parsePublicTickerKey(item.label.trim().toUpperCase()).symbol
    || exactCoinNameListing(query)?.symbol === parsePublicTickerKey(item.label.trim().toUpperCase()).symbol
    // SPX is how the S&P 500 is typed; its own symbol is ^SPX.
    || indexRootFor(query)?.symbol === parsePublicTickerKey(item.label.trim().toUpperCase()).symbol
  ));
}

/** BTC-USD for BTC: the dollar pair of a coin whose bare ticker is how it is typed (`MAJOR_COIN_NAMES`). */
function majorCoinPairSymbol(query: string): string | null {
  const base = query.trim().toUpperCase();
  return MAJOR_COIN_NAMES.has(base) ? `${base}-USD` : null;
}

/**
 * A major coin's bare ticker (BTC, ETH, SOL) is how the coin is asked for, but
 * search lists only the funds and companies of those letters (BTC is
 * Grayscale's Bitcoin Mini Trust), with no coin among them. The bar adds the
 * coin's dollar pair, the row search sends for "bitcoin", as the CLI's quote
 * points to it ("For bitcoin use BTC-USD"); a pair search sends far down its
 * list (ETH-USD after every ETH listing) moves up the same way. It leads when
 * the listing it would follow cannot be what was meant: one named for the coin,
 * or one that stopped trading. A live company of those letters (LINK is
 * Interlink Electronics) keeps the lead, with the coin right after it.
 */
export function withMajorCoinCandidate(
  query: string,
  candidates: TickerSearchCandidate[],
  tickers: ReadonlyMap<string, TickerRecord>,
): TickerSearchCandidate[] {
  const symbol = majorCoinPairSymbol(query);
  const coin = MAJOR_COIN_NAMES.get(query.trim().toUpperCase());
  if (!symbol || !coin) return candidates;
  const isPair = (candidate: TickerSearchCandidate) => parsePublicTickerKey(candidate.symbol).symbol === symbol;
  const sent = candidates.find(isPair);
  const name = coin.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  const [pair] = sent ? [sent] : buildTickerSearchCandidates({
    query: symbol,
    tickers,
    providerResults: [{ providerId: "gloomberb-cloud", symbol, name, exchange: "CCC", type: "CRYPTOCURRENCY", currency: "USD" }],
    totalLimit: 1,
    localLimit: 0,
  });
  if (!pair) return candidates;
  const rest = candidates.filter((candidate) => !isPair(candidate));
  const base = query.trim().toUpperCase();
  const at = rest.findIndex((candidate) => parsePublicTickerKey(candidate.symbol).symbol === base);
  if (at < 0) return [pair, ...rest];
  const listing = rest[at]!;
  const listingName = listing.result?.name ?? listing.ticker?.metadata.name ?? "";
  const cannotBeIt = !!listing.result?.delisting || new RegExp(`\\b${coin}\\b`, "i").test(listingName);
  const index = cannotBeIt ? at : at + 1;
  return [...rest.slice(0, index), pair, ...rest.slice(index)];
}

/**
 * Search's candidates with the instrument a typed word names and search does
 * not lead with: a major coin's dollar pair (`withMajorCoinCandidate`: BTC is
 * BTC-USD) and an index root's index (`withIndexRootCandidate`: SPX is ^SPX).
 * Every ticker list the bar shows reads its candidates through this, so the
 * root bar, DES and a function's ticker search (SEAS) rank a word alike.
 */
export function withTypedInstrumentCandidates(
  query: string,
  candidates: TickerSearchCandidate[],
  tickers: ReadonlyMap<string, TickerRecord>,
): TickerSearchCandidate[] {
  return withIndexRootCandidate(query, withMajorCoinCandidate(query, candidates, tickers), tickers);
}

export function mergeTickerSearchResultItems(
  query: string,
  rankedItems: ResultItem[],
  fallbackItems: ResultItem[],
): ResultItem[] {
  const merged: ResultItem[] = [];
  const seen = new Set<string>();
  const addItem = (item: ResultItem) => {
    if (item.kind === "info") return;
    const key = `${item.label.trim().toUpperCase()}:${(item.right || "").trim().toUpperCase()}:${item.contractKey ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(item);
  };
  rankedItems.forEach(addItem);
  fallbackItems.forEach(addItem);
  if (merged.length === 0) return rankedItems.length > 0 ? rankedItems : fallbackItems;

  const explicitVenue = parseExplicitVenueQuery(query);
  const collision = merged.find((item) => item.nameCollisionHint);
  return merged.map((item) => {
    if (isOtherVenueItem(item) || (explicitVenue && !matchesExplicitVenue(item, explicitVenue))) {
      return { ...item, category: OTHER_VENUES_CATEGORY, otherVenue: true as const, defaultSelectable: false };
    }
    return isExactTickerResultMatch(item, query) && item.category !== "Saved" && (!collision || item === collision)
      ? { ...item, category: "Exact Match" }
      : item;
  });
}

export const SEARCH_BUSY_ITEM_ID = "search-busy";
export const SEARCH_ERROR_ITEM_ID = "search-error";

/**
 * The busy or failed row among a search's rows: a list left with no
 * instruments keeps it, so a search that did not answer never reads as one
 * that found nothing.
 */
function searchStatusRows(items: readonly ResultItem[]): ResultItem[] {
  return items.filter((item) => item.id === SEARCH_BUSY_ITEM_ID || item.id === SEARCH_ERROR_ITEM_ID);
}

/** One sentence a line: joined, a narrow bar cuts the advice off. The row outlives a language change. */
export function searchRetryLines(incomplete: boolean): Pick<ResultItem, "lines" | "translateLines"> {
  return {
    lines: [...(incomplete ? ["Results may be incomplete"] : []), "Try again in a moment"]
      .map((text) => ({ segments: [{ text, emphasis: "muted" }] })),
    translateLines: true,
  };
}

const failureLabels = {
  timeout: "Search timed out",
  unreachable: "Cannot reach data service",
  limited: "Search rate limit reached",
  unavailable: "Search temporarily unavailable",
  busy: "Search is busy",
  failed: "Search failed",
};

export function tickerSearchFailureItems(error: unknown, query: string, items: ResultItem[]): ResultItem[] {
  const kind = searchFailureKind(error);
  const matches = mergeTickerSearchResultItems(query, [], items.filter(isInstrumentItem));
  return [...matches, {
    id: kind === "busy" || kind === "limited" ? SEARCH_BUSY_ITEM_ID : SEARCH_ERROR_ITEM_ID,
    disabled: true,
    label: failureLabels[kind],
    detail: "",
    ...searchRetryLines(matches.length > 0),
    category: "Search",
    kind: "info",
    action: () => {},
  }];
}

export const ROOT_INSTRUMENTS_CATEGORY = "Instruments";

/** Enough to surface the listing the user means without burying the sections below. */
export const ROOT_INSTRUMENTS_LIMIT = 5;

function isInstrumentItem(item: ResultItem): boolean {
  return item.kind === "ticker" || item.kind === "search";
}

/**
 * Fold symbol-search rows into a plain root query's list. An exact symbol
 * keeps one row per exchange: a saved listing written with its venue
 * (`SAP:XETR`) counts as that exchange, and share-class spellings of one
 * listing (BRK.B and BRK-B on NYSE) are one row. Looser hits stay one row per
 * symbol.
 * When the rows outnumber the cap, each distinct security gets a row before a
 * further exchange of one already shown, so Saputo's SAP on Toronto is not
 * pushed out by SAP SE's fourth German venue; the rows keep their ranked order.
 * A row search marks with the word as typed under another symbol is the
 * company the word names, as the service listed it, and gets a row of its own:
 * China Construction Bank's 0939 in Hong Kong for "ccb" is no further venue of
 * its 601939 in Shanghai, nor HSBC's 0005 of its HSBA in London.
 * Info rows ("no matches", "search failed") are dropped: the instruments are
 * an extra here, never the answer. With no instruments left, a busy or
 * failed search keeps its row, and one that found nothing leaves the list to
 * say so (`buildNativeListRows`).
 */
export function mergePlainRootTickerResults(
  query: string,
  providerItems: ResultItem[],
  rootItems: ResultItem[],
  /** What the typed text reads as when it is a terminal's code or a near miss (`readRootTickerQuery`). */
  reading: RootTickerReading | null = null,
  /** Listings (`listingRowKey`) already on screen for the text: they keep their rows. */
  shown: readonly string[] = [],
): ResultItem[] {
  const seenExactVenues = new Set<string>();
  const seenLooseSymbols = new Set<string>();
  const symbolsWithExact = new Set<string>();
  const candidates: ResultItem[] = [];
  const explicitVenue = parseExplicitVenueQuery(query);
  const isOtherVenue = (item: ResultItem) => isOtherVenueItem(item)
    || (explicitVenue != null && !matchesExplicitVenue(item, explicitVenue));
  const isExact = reading
    ? (item: ResultItem) => !isOtherVenue(item) && reading.names(item)
    : (item: ResultItem) => !isOtherVenue(item) && (item.category === "Exact Match" || isExactTickerResultMatch(item, query));
  for (const item of providerItems) {
    if (!isInstrumentItem(item)) continue;
    const label = item.label.trim().toUpperCase();
    const symbol = parsePublicTickerKey(label).symbol || label;
    const namedListing = isExact(item);
    if (namedListing) {
      const venue = canonicalExchange(parsePublicTickerKey(label).exchange || item.right);
      const key = `${compactSearchText(symbol)}|${venue}|${item.contractKey ?? ""}`;
      if (seenExactVenues.has(key)) continue;
      seenExactVenues.add(key);
      symbolsWithExact.add(label);
      symbolsWithExact.add(symbol);
    } else if (symbolsWithExact.has(label) || symbolsWithExact.has(symbol) || seenLooseSymbols.has(label)) {
      continue;
    } else {
      seenLooseSymbols.add(label);
    }
    // A saved 000001:SZSE can rank for 000001.SS before the named index arrives.
    candidates.push(reading?.indexName && !namedListing ? { ...item, defaultSelectable: false } : item);
  }
  const namedForWord = (item: ResultItem) => !reading && isExact(item) && underAnotherSymbol(item, query);
  if (isThreeLetterTickerQuery(query)) {
    const literal = (item: ResultItem) => isLiteralTickerResult(item, query);
    candidates.sort((left, right) => Number(literal(right)) - Number(literal(left)));
  }
  const named = candidates.filter((item) => !isOtherVenue(item) && item.category === "Name Match");
  const instruments = [...named, ...pickRootInstruments(candidates.filter((item) => !named.includes(item)), isExact, new Set(shown), namedForWord)]
    .slice(0, ROOT_INSTRUMENTS_LIMIT);
  const commandNamed = wordNamesCommand(query, rootItems);
  rootItems = leadWithNamedCommands(query, rootItems);
  if (instruments.length === 0) {
    const status = searchStatusRows(providerItems).filter((row) => row.id !== "no-results" || !rootItems.some((item) => item.id === "assist:ask-gloom"));
    return status.length > 0 ? [...rootItems, ...status] : rootItems;
  }

  // A listing that stopped trading is still the one its symbol names (SIVB, TWTR), unless a live listing
  // answers it too or the word names one of the bar's commands ("full", not EQ FULL of 2016): then it goes last.
  const live = instruments.filter((item) => isExact(item) && !item.stoppedTrading);
  const exactRows = live.length > 0 || commandNamed ? live : instruments.filter(isExact);
  const collision = exactRows.find((item) => item.nameCollisionHint);
  const exact = collision ? [collision] : exactRows;
  // `AAPL GY` names a listing search does not have, `700.HK` nearly names one: the row it was read from is offered.
  const meant = reading && exact.length === 0
    ? instruments.find((item) => !isOtherVenue(item) && reading.meant(item) && !item.stoppedTrading)
      ?? candidates.find((item) => !isOtherVenue(item) && reading.meant(item) && !item.stoppedTrading)
    : undefined;
  const rest = instruments.filter((item) => !exact.includes(item) && !named.includes(item) && item !== meant);
  const onVenueRest = rest.filter((item) => !isOtherVenue(item));
  const otherVenueRows = rest.filter(isOtherVenue);
  return [
    ...exact.map((item) => ({ ...item, category: "Exact Match" })),
    ...named,
    ...meant ? [{ ...meant, category: DID_YOU_MEAN_CATEGORY }] : [],
    ...rootItems,
    ...[...onVenueRest.filter((item) => !item.stoppedTrading), ...onVenueRest.filter((item) => item.stoppedTrading)]
      .map((item) => ({ ...item, category: ROOT_INSTRUMENTS_CATEGORY })),
    ...[...otherVenueRows.filter((item) => !item.stoppedTrading), ...otherVenueRows.filter((item) => item.stoppedTrading)]
      .map((item) => ({ ...item, category: OTHER_VENUES_CATEGORY, otherVenue: true as const, defaultSelectable: false })),
    ...searchStatusRows(providerItems).filter((row) => row.disabled),
  ];
}

export function mergeShortcutTickerResults(query: string, tickerItems: ResultItem[], shortcutItems: ResultItem[]): ResultItem[] {
  const exact = tickerItems.filter((item) => isLiteralTickerResult(item, query) || item.category === "Name Match");
  const merged = mergePlainRootTickerResults(query, [...exact, ...searchStatusRows(tickerItems)], shortcutItems);
  const shortcut = shortcutItems.find((item) => exactFunctionShortcut(query, item));
  if (!shortcut) return merged;
  return [shortcut, ...merged.filter((item) => item.id !== shortcut.id)];
}

/**
 * Whether a row stands under another symbol than the text typed: one that is
 * an exact match only because search marks it with the word as typed (HSBA and
 * 0005 for "hsbc"), not a line of the symbol on some venue.
 */
export function underAnotherSymbol(item: ResultItem, query: string): boolean {
  const symbol = (text: string) => compactSearchText(parsePublicTickerKey(text.trim().toUpperCase()).symbol);
  return symbol(item.label) !== symbol(query);
}

const nameWords = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * The words that name one of the bar's own rows. A function (a code, or a
 * pane it opens) is named by its name's first word, never each word of "Open
 * job postings" nor the examples it takes (EXPO's `NVDA=40%`). An action is
 * named by its `commandWords` alone (Fullscreen Pane's `full`, `maximize`):
 * its label and search text describe it ("Hide Cash Positions", "Open
 * Brokers") and name no ticker away. The AI's rows repeat what was typed
 * ("nvda · Ask Gloom") and name nothing.
 */
function commandWords(item: ResultItem): readonly string[] {
  if (item.category === ASSIST_CATEGORY || item.searchChoice) return [];
  if (item.shortcutQuery || item.id.startsWith("pane-template:")) return nameWords(item.label).slice(0, 1);
  return item.commandWords ?? [];
}

/**
 * Whether a word typed in small letters begins a word that names one of the
 * bar's own commands or actions (`commandWords`): "full" and "maxim" name
 * Fullscreen Pane. Such a word is the command, and a listing the same
 * letters make (EQ FULL) follows it. Explicit shortcut queries are ranked by
 * `mergeShortcutTickerResults`. Three letters name one only as its whole word: "ask"
 * is Ask Gloom, ahead of EQ ASK, but "ful" begins too much to name anything.
 */
export function wordNamesCommand(query: string, items: readonly ResultItem[]): boolean {
  return items.some((item) => commandNamedBy(query, item));
}

function commandNamedBy(query: string, item: ResultItem): boolean {
  const word = query.trim();
  if (exactFunctionShortcut(word, item)) return word !== word.toUpperCase();
  if (item.exactViewMatch) return true;
  return /^[a-z]{3,}$/.test(word) && (item.kind === "command" || item.kind === "action") && !item.disabled
    && commandWords(item).some((part) => word.length >= 4 ? part.startsWith(word) : part === word);
}

export function exactFunctionShortcut(query: string, item: ResultItem): boolean {
  return !item.disabled && item.defaultSelectable !== false
    && (item.kind === "command" || item.kind === "action")
    && !!item.shortcutQuery && item.shortcutQuery.toUpperCase() === query.trim().toUpperCase();
}

/** The bar's own rows with the commands the word names first ("full": Fullscreen Pane before Research Search's "full text"). */
function leadWithNamedCommands(query: string, items: ResultItem[]): ResultItem[] {
  const named = items.filter((item) => commandNamedBy(query, item));
  return named.length ? [...named, ...items.filter((item) => !named.includes(item))] : items;
}

/** The section of the row a near-miss or a terminal's code was read as, when it names no listing outright. */
export const DID_YOU_MEAN_CATEGORY = "Did you mean";

/** What a plain root query reads as when it is written the way a terminal or a broker writes a listing. */
export interface RootTickerReading {
  /** The symbol search is asked for: the code's ticker (VOD for `VOD LN`), or the working form of a near miss (0700.HK). */
  search: string;
  /** A different instrument matching the rewritten symbol needs a deliberate choice. */
  indexName?: boolean;
  /** Rows on the listing the text names: VOD on LSE for `VOD LN`. They are the exact match. */
  names: (item: ResultItem) => boolean;
  /** Rows of the symbol it was read from, the first offered as what it meant when no row is named: AAPL for `AAPL GY`. */
  meant: (item: ResultItem) => boolean;
}

/** The symbol and venue a ticker row stands for: SAP:XETR's or SAP on the XETRA row, in canonical codes. */
function rowListing(item: ResultItem): { symbol: string; exchange: string } {
  const label = parsePublicTickerKey(item.label.trim().toUpperCase());
  return { symbol: label.symbol.replace(/[-/]/g, "."), exchange: canonicalExchange(label.exchange || item.right) };
}

/** One listing however a row came to name it: a saved ticker, a search row, a broker's richer line of it. */
export function listingRowKey(item: ResultItem): string | null {
  if (!isInstrumentItem(item)) return null;
  const { symbol, exchange } = rowListing(item);
  return `${compactSearchText(symbol)}|${exchange}|${item.contractKey ?? ""}`;
}

/**
 * Search's answer with the listings already on screen leading, in the order
 * they were shown: the rows the index named before the answer stay where the
 * user saw them, and the answer's other rows follow. Search may rank the same
 * lines differently once it holds more of them, which would move the row under
 * the cursor.
 */
export function leadWithShownListings(items: ResultItem[], shown: readonly string[]): ResultItem[] {
  if (shown.length === 0) return items;
  const order = new Map(shown.map((key, index) => [key, index]));
  const leading: Array<{ item: ResultItem; at: number }> = [];
  const rest: ResultItem[] = [];
  for (const item of items) {
    const key = listingRowKey(item);
    const at = key == null ? undefined : order.get(key);
    if (at === undefined) rest.push(item);
    else leading.push({ item, at });
  }
  if (leading.length === 0) return items;
  leading.sort((left, right) => left.at - right.at);
  return [...leading.map(({ item }) => item), ...rest];
}

/**
 * A plain root query written as a Bloomberg code (`VOD LN`, `7203 JP Equity`,
 * `SPX Index`), as one whose market code no venue answers to (`AAPL GP`), or
 * nearly as a listing (`700.HK`, `6758.JP`, `BRK/B`), read by the one parser
 * every command reads them with. A code names its listing; the others only
 * name the symbol they were read from, offered as what was meant. Null for
 * anything else, which the bar searches as typed, and for a name before a
 * legal form (`SAP SE`, `SIEMENS AG`), which search finds as the company.
 */
export function readRootTickerQuery(query: string): RootTickerReading | null {
  const trimmed = query.trim();
  if (endsInLegalForm(trimmed)) return null;
  const isInstrument = (item: ResultItem) => item.kind === "ticker" || item.kind === "search";
  const renamed = renamedListingFor(trimmed);
  if (renamed) {
    const targetSymbol = renamed.to.toUpperCase().replace(/[-/]/g, ".");
    const targetExchange = canonicalExchange(renamed.exchange);
    const names = (item: ResultItem) => {
      const row = rowListing(item);
      return isInstrument(item) && row.symbol === targetSymbol && row.exchange === targetExchange;
    };
    return { search: trimmed, names, meant: names };
  }
  const ofSymbol = (symbol: string) => {
    const wanted = symbol.toUpperCase().replace(/[-/]/g, ".");
    return (item: ResultItem) => isInstrument(item) && rowListing(item).symbol === wanted;
  };
  const code = readTerminalListingCode(trimmed);
  if (code?.terminal === "bloomberg") {
    const listings = [code, ...code.alternatives ?? []];
    const named = (item: ResultItem) => {
      const row = rowListing(item);
      return isInstrument(item) && listings.some((listing) => row.symbol === listing.symbol.replace(/[-/]/g, ".")
        && (!code.market ? true : listing.exchange ? row.exchange === listing.exchange : isUsListingExchange(row.exchange)));
    };
    return { search: code.symbol, names: named, meant: ofSymbol(code.symbol) };
  }
  const unknown = unknownBloombergMarket(trimmed);
  if (unknown) return { search: unknown.symbol, names: () => false, meant: ofSymbol(unknown.symbol) };
  const nearMiss = readNearMissListing(trimmed);
  if (!nearMiss) return null;
  // 0700.HK is listed as 0700 on HKEX: the row of the symbol before its suffix.
  const { symbol } = parsePublicTickerKey(nearMiss.symbol);
  const root = tickerHasListingSuffix(symbol) ? symbol.slice(0, symbol.indexOf(".")) : symbol;
  const suffixVenue = listingSuffixExchange(symbol);
  const meant = (item: ResultItem) => (ofSymbol(root)(item) && (!suffixVenue || rowListing(item).exchange === suffixVenue))
    || (isInstrument(item) && isExactTickerResultMatch(item, nearMiss.symbol));
  if (nearMiss.exact && mainlandIndexForName(nearMiss.typed.replaceAll(" ", ""))) {
    const names = (item: ResultItem) => meant(item)
      && (!item.instrumentType || classifyInstrumentType(item.instrumentType) === "index");
    return { search: nearMiss.symbol, names, meant: names, indexName: true };
  }
  return { search: nearMiss.symbol, names: nearMiss.exact ? meant : () => false, meant };
}

function venueMatchesSuffix(item: ResultItem, suffix: string): boolean {
  if (!suffix) return true;
  const displayed = (item.right ?? "").trim().toUpperCase();
  const fromLabel = parsePublicTickerKey(item.label.trim().toUpperCase()).exchange ?? "";
  const canonicalDisplayed = canonicalExchange(displayed);
  const targets = [displayed, canonicalDisplayed, fromLabel, publicExchange(canonicalDisplayed || displayed)];
  if (targets.some((value) => value.startsWith(suffix))) return true;
  // Another spelling of the venue (XPAR, PAR), a code that names several (TSE: Toronto or Tokyo),
  // or a US primary listing exchange (NYSE, NASDAQ, AMEX, ARCA, BATS; never OTC).
  const explicit = parseExplicitVenueQuery(`_:${suffix}`);
  if (explicit) return matchesExplicitVenue(item, explicit);
  const venues = exchangeCodeVenues(suffix).filter((venue) => venue !== suffix);
  return targets.some((value) => venues.includes(canonicalExchange(value)));
}

/** Whether a row is the listing typed with its venue: BAE Systems' BA on LSE for `BA:LSE`, never Boeing's BA on NYSE. */
export function isNamedListingRow(item: ResultItem, listing: { symbol: string; suffix: string }): boolean {
  return isExactTickerResultMatch(item, listing.symbol) && venueMatchesSuffix(item, listing.suffix);
}

/** On the currency venue a pair's code is the pair: EURUSD's CCY row is EURUSD=X. */
function isCurrencyVenuePair(item: ResultItem, symbol: string): boolean {
  const pair = currencyPairCode(symbol, "CCY");
  return pair != null && canonicalExchange(item.right) === "CCY" && currencyPairCode(item.label) === pair;
}

/**
 * The colon query's dropdown: one row per exact venue, in ranked order. A
 * typed exchange prefix keeps the rows it matches.
 */
export function venueDropdownResults(symbol: string, items: ResultItem[], suffix: string): ResultItem[] {
  const rows: ResultItem[] = [];
  for (const item of items) {
    if (item.kind !== "ticker" && item.kind !== "search") continue;
    if (!isExactTickerResultMatch(item, symbol) && !isCurrencyVenuePair(item, symbol)) continue;
    if (!venueMatchesSuffix(item, suffix)) continue;
    rows.push(item.category === "Exact Match" ? item : { ...item, category: "Exact Match" });
  }
  const exactVenue = suffix ? parseExplicitVenueQuery(`_:${suffix}`)?.exactVenue : undefined;
  if (exactVenue && rows.length > 1) {
    const isExactVenue = (item: ResultItem) => {
      const fromLabel = parsePublicTickerKey(item.label.trim().toUpperCase()).exchange;
      return canonicalExchange(fromLabel || item.right) === exactVenue;
    };
    rows.sort((left, right) => Number(isExactVenue(right)) - Number(isExactVenue(left)));
  }
  return [...rows, ...searchStatusRows(items)];
}

/**
 * Up to the cap, in this order: the rows `shown` before search answered,
 * the first exact row of each security, the exact symbol's other exchanges,
 * then looser hits. The rows keep their
 * ranked order. Exchanges of one security share its issuer name and class;
 * a row `ownRow` names stands for itself.
 */
function pickRootInstruments(
  candidates: ResultItem[],
  isExact: (item: ResultItem) => boolean,
  shown: ReadonlySet<string> = new Set(),
  ownRow: (item: ResultItem) => boolean = () => false,
): ResultItem[] {
  if (candidates.length <= ROOT_INSTRUMENTS_LIMIT) return candidates;
  const exact = candidates.filter(isExact);
  const picked = new Set<ResultItem>();
  const securities = new Set<string>();
  const securityOf = (item: ResultItem) => ownRow(item)
    ? `row:${listingRowKey(item)}`
    : `${getIssuerGroupKey(item.detail) || item.id}|${item.badge ?? item.instrumentType ?? ""}`;
  // The rows on screen before search answered stay, and lead (`leadWithShownListings`):
  // another security the answer adds does not take one's row.
  for (const item of candidates) {
    if (picked.size >= ROOT_INSTRUMENTS_LIMIT) break;
    const key = shown.size > 0 ? listingRowKey(item) : null;
    if (key == null || !shown.has(key)) continue;
    picked.add(item);
    securities.add(securityOf(item));
  }
  for (const item of exact) {
    const security = securityOf(item);
    if (securities.has(security)) continue;
    securities.add(security);
    picked.add(item);
  }
  for (const item of [...exact, ...candidates]) {
    if (picked.size >= ROOT_INSTRUMENTS_LIMIT) break;
    picked.add(item);
  }
  return candidates.filter((item) => picked.has(item)).slice(0, ROOT_INSTRUMENTS_LIMIT);
}
