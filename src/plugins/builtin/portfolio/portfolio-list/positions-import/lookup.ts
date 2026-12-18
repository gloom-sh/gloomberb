import type { AppTickerRepositoryPort } from "../../../../../core/app-service-ports";
import { ListingArgError } from "../../../../../cli/listing-arg";
import { StagedTickerRepository } from "../../../../../cli/staged-tickers";
import { resolveTickersForCli } from "../../../../../cli/ticker-resolution";
import { numericBrokerListing } from "../../../../../portfolio/positions-import/brokers";
import { brokerVenueCodes, chooseIsinListing, listingChoiceDetail, matchesFileListing } from "../../../../../portfolio/positions-import/listing";
import type { FilePosition } from "../../../../../portfolio/positions-import/parse";
import { listingTargets, type ImportSymbolResolution, type ListingConflict, type ListingOption } from "../../../../../portfolio/positions-import/plan";
import { hongKongWorkingCode, tickerHasListingSuffix } from "../../../../../sources/listing-symbols";
import { movedAwayChange, tickerChangeLine } from "../../../../../tickers/ticker-changes";
import { currentHongKongCounter } from "../../../../../portfolio/valuation-quote";
import { upsertTickerFromSearchResult } from "../../../../../tickers/search/upsert";
import type { DataProvider } from "../../../../../types/data-provider";
import type { InstrumentSearchResult } from "../../../../../types/instrument";
import type { TickerRecord } from "../../../../../types/ticker";
import { chunked, mapWithConcurrency } from "../../../../../utils/concurrency";
import { errorMessage } from "../../../../../utils/errors";
import { compatibleVenues, portfolioVenue } from "../../../../../utils/portfolio-venue";
import { isKnownExchangeCode, parsePublicTickerKey, publicTickerKey, usShareClassSpellings } from "../../../../../utils/exchanges";

export interface PositionSymbolLookup {
  resolutions: Map<string, ImportSymbolResolution>;
  /** Listings the lookup found that are not saved yet, by key: the import saves them, a cancel drops them. */
  unsaved: Set<string>;
  /** Each `listings` key several positions answer to that names no one of them: the import is refused over it. */
  conflicts: ListingConflict[];
}

function malformedExchange(exchange: unknown): boolean {
  return exchange != null && typeof exchange !== "string";
}

/** A saved HKEX key or a listing with a verified Hong Kong venue, never a bare numeric inference. */
function hongKongCode(ticker: string, exchange?: unknown, allowMalformed = false): string | null {
  const parsed = parsePublicTickerKey(ticker);
  const numeric = numericBrokerListing(parsed.symbol);
  const keyVenue = portfolioVenue(parsed.exchange || numeric?.exchange || "");
  if (keyVenue) return keyVenue === "HKEX" ? hongKongWorkingCode(numeric?.symbol ?? parsed.symbol, "HKEX") : null;
  if (malformedExchange(exchange)) return allowMalformed ? hongKongWorkingCode(parsed.symbol, "HKEX") : null;
  return portfolioVenue(typeof exchange === "string" ? exchange : undefined) === "HKEX"
    ? hongKongWorkingCode(numeric?.symbol ?? parsed.symbol, "HKEX") : null;
}

/**
 * A numeric saved key with no verified venue can still be a Hong Kong alias
 * (`00700`). Identify it only to prevent a verified HKEX import from
 * duplicating or replacing that unverified holding.
 */
function unverifiedHongKongCode(ticker: string, exchange?: unknown): string | null {
  if (malformedExchange(exchange)) return null;
  const parsed = parsePublicTickerKey(ticker);
  const numeric = numericBrokerListing(parsed.symbol);
  const keyVenue = portfolioVenue(parsed.exchange || numeric?.exchange || "");
  if (keyVenue) return keyVenue === "HKEX" ? hongKongWorkingCode(numeric?.symbol ?? parsed.symbol, "HKEX") : null;
  const venue = portfolioVenue(typeof exchange === "string" ? exchange : undefined);
  if (venue && venue !== "HKEX") return null;
  return hongKongWorkingCode(parsed.symbol, "HKEX");
}

/** A full page may omit another listing. Require an explicit pick at the limit. */
const ISIN_SEARCH_LIMIT = 30;
/** ISINs in one batched search request, as the service runs them. */
const ISIN_BATCH_SIZE = 100;
/** ISINs searched at once when the provider cannot batch them. */
const ISIN_SEARCH_CONCURRENCY = 4;

/** A symbol with the venue the file names, where the venue is one the app knows: SAP and Xetra look up SAP:XETRA. */
function withVenue(symbol: string, exchange: string | null): string {
  const numeric = numericBrokerListing(symbol);
  if (numeric) return `${numeric.symbol}:${numeric.exchange}`;
  if (!exchange || symbol.includes(":")) return symbol;
  const venue = brokerVenueCodes(exchange).find((code) => code === "TRADEGATE" || isKnownExchangeCode(code));
  if (venue && tickerHasListingSuffix(symbol) && !usShareClassSpellings(symbol, venue)) return symbol;
  return venue ? `${symbol}:${venue}` : symbol;
}

/**
 * Every listing a search finds for each ISIN, or the error that kept it from
 * answering. One batched request per hundred where the provider takes them;
 * an ISIN the batch left out is searched on its own.
 */
async function searchIsins(isins: readonly string[], dataProvider: DataProvider): Promise<Map<string, InstrumentSearchResult[] | Error>> {
  const answers = new Map<string, InstrumentSearchResult[] | Error>();
  if (dataProvider.searchBatch) {
    for (const chunk of chunked(isins, ISIN_BATCH_SIZE)) {
      const batch = await dataProvider.searchBatch(chunk, { limit: ISIN_SEARCH_LIMIT }).catch(() => null);
      if (!batch) continue;
      for (const [query, rows] of batch) answers.set(query.trim().toUpperCase(), rows);
    }
  }
  const rest = isins.filter((isin) => !answers.has(isin));
  await mapWithConcurrency(rest, ISIN_SEARCH_CONCURRENCY, async (isin) => {
    try {
      answers.set(isin, await dataProvider.search(isin));
    } catch (error) {
      answers.set(isin, error instanceof Error ? error : new Error(String(error)));
    }
  });
  return answers;
}

/**
 * Looks up each of the file's positions without saving anything: a symbol
 * as `portfolio add` reads it (on the venue the file names, when the app
 * knows it), an ISIN by searching it and taking the listing the file's
 * venue, ticker or currency names (`chooseIsinListing`), or offering its
 * listings to choose from. `listings` names the listing to use for a
 * position by its own key, ISIN or symbol (the CLI's --listing); a key that
 * several positions answer to (one ISIN on two listings) goes only to the one
 * of them still waiting for a choice, and is a conflict when none or several
 * are, so a listing that resolved on its own never moves. A current snapshot
 * is read: a position never moves to a successor ticker, though a historical
 * lookup can still resolve the old listing.
 */
export async function lookUpFilePositions(
  positions: readonly FilePosition[],
  { tickers, store, dataProvider, listings }: {
    tickers?: ReadonlyMap<string, TickerRecord>;
    store: AppTickerRepositoryPort;
    dataProvider: DataProvider;
    listings?: ReadonlyMap<string, string>;
  }, options?: Pick<NonNullable<Parameters<typeof resolveTickersForCli>[4]>, "onRetry" | "onProgress">,
): Promise<PositionSymbolLookup> {
  const staging = new StagedTickerRepository(store);
  // A numeric HKEX code can be filed with four or five digits. Index the
  // original rows, never staged alternatives, and refuse duplicate owners.
  const hkOwners = new Map<string, TickerRecord | null>();
  const hkAliases = new Map<string, TickerRecord[]>();
  const saved = new Map((await store.loadAllTickers()).map((row) => {
    const { metadata } = row;
    const { ticker, exchange, currency, isin } = metadata;
    const malformed = malformedExchange(exchange);
    // A malformed venue cannot identify an owner or rule out a matching
    // numeric counter. A different venue in the key still rules it out.
    const code = hongKongCode(ticker, exchange, true);
    if (code) hkOwners.set(code, malformed || hkOwners.has(code) ? null : row);
    else if (!malformed) {
      const alias = unverifiedHongKongCode(ticker, exchange);
      if (alias) hkAliases.set(alias, [...(hkAliases.get(alias) ?? []), row]);
    }
    return [ticker, { exchange, currency, isin }];
  }));
  type Evidence = { result?: InstrumentSearchResult; liveIsin?: string };
  const valid = (position: FilePosition, { metadata }: TickerRecord, { result, liveIsin }: Evidence) => {
    const { ticker, exchange, currency } = metadata;
    const before = saved.get(ticker);
    if (malformedExchange(before?.exchange) || malformedExchange(exchange)) return false;
    if (!compatibleVenues(before?.exchange, exchange)) return false;
    if (before?.currency?.trim() && currency?.trim() && before.currency.trim().toUpperCase() !== currency.trim().toUpperCase()) return false;
    if (position.isin && [before?.isin, metadata.isin].some((id) => id?.trim() && id.trim().toUpperCase() !== position.isin)) return false;
    if (result && !matchesFileListing({
      ticker: result.symbol, exchange: result.exchange || result.primaryExchange || null,
      listingCurrency: result.currency ?? null,
    }, ticker, exchange, currency)) return false;
    if ((portfolioVenue(exchange) || parsePublicTickerKey(ticker).exchange || portfolioVenue(position.exchange)) === "HKEX") {
      const code = parsePublicTickerKey(ticker).symbol;
      const counter = currentHongKongCounter(numericBrokerListing(code)?.symbol ?? hongKongWorkingCode(code) ?? code);
      if (counter) {
        if ([position.isin, before?.isin, metadata.isin, liveIsin].some((id) =>
          id?.trim() && id.trim().toUpperCase() !== counter.isin)) return false;
        if ([currency, position.listingCurrency, result?.currency].some((value) =>
          value?.trim() && value.trim().toUpperCase() !== counter.currency)) return false;
      }
    }
    return matchesFileListing(position, ticker, exchange, currency);
  };
  const savedListing = (position: FilePosition, ticker: TickerRecord, evidence: Evidence) => {
    if (!valid(position, ticker, evidence)) return null;
    const found = ticker.metadata;
    const code = hongKongCode(found.ticker, found.exchange);
    // Staging may have filled a blank venue even on the exact key. Only the
    // original saved listing can establish ownership of an HKEX counter.
    const aliasCode = code ?? unverifiedHongKongCode(found.ticker, found.exchange);
    const unverified = aliasCode && hkAliases.get(aliasCode);
    if (unverified && (code || portfolioVenue(position.exchange) === "HKEX"
      || unverified.some((row) => row.metadata.ticker !== found.ticker))) return null;
    const owner = code ? hkOwners.get(code) : undefined;
    if (owner !== undefined) {
      if (!owner) return null;
      if (owner.metadata.ticker === found.ticker) return ticker;
      if (!valid(position, owner, evidence)) return null;
      const prior = owner.metadata;
      if (!compatibleVenues(prior.exchange, "HKEX")
        || (prior.currency && found.currency && prior.currency.toUpperCase() !== found.currency.toUpperCase())
        || (prior.isin && found.isin && prior.isin.toUpperCase() !== found.isin.toUpperCase())) return null;
      return { ...owner, metadata: { ...prior, exchange: prior.exchange || found.exchange,
        currency: prior.currency || found.currency, isin: prior.isin || found.isin } };
    }
    if (!code && aliasCode && hkOwners.has(aliasCode) && hkOwners.get(aliasCode)?.metadata.ticker !== found.ticker) return null;
    return ticker;
  };
  const resolutions = new Map<string, ImportSymbolResolution>();
  const unsaved = new Set<string>();
  const noteUnsaved = (ticker: TickerRecord) => {
    if (tickers && !tickers.has(ticker.metadata.ticker)) unsaved.add(ticker.metadata.ticker);
  };
  const stageListing = async (position: FilePosition, result: InstrumentSearchResult) => {
    // Upsert edits metadata in place. Each alternative must see the original
    // saved key, even if a previous alternative filled its missing venue.
    const candidate = new StagedTickerRepository({
      loadTicker: async (key) => {
        const row = await staging.loadTicker(key);
        return row && { ...row, metadata: { ...row.metadata } };
      },
      loadAllTickers: () => staging.loadAllTickers(),
      saveTicker: (row) => staging.saveTicker(row),
    });
    const current = await candidate.loadTicker(result.symbol);
    if (malformedExchange(current?.metadata.exchange)) return null;
    const venue = portfolioVenue(current?.metadata.exchange);
    let tickerSymbol: string | undefined;
    if (current && (!venue || venue === "US" || venue === "CN") && result.exchange
      && compatibleVenues(venue, result.exchange)) {
      // Prefer the existing venue key. If the file contains siblings, a
      // known currency mismatch leaves the bare key for the other row.
      const qualified = publicTickerKey(result.symbol, result.exchange);
      const currency = current.metadata.currency?.trim().toUpperCase();
      const differentUnit = currency && result.currency && currency !== result.currency.toUpperCase();
      if (saved.has(qualified) || (differentUnit && positions.some((other) =>
        other !== position && other.isin === position.isin && other.exchange && position.exchange
        && !compatibleVenues(other.exchange, position.exchange)))) {
        tickerSymbol = qualified;
      } else {
        current.metadata.exchange = result.exchange;
        await candidate.saveTicker(current);
      }
    }
    const { ticker: found } = await upsertTickerFromSearchResult(candidate, result, { tickerSymbol });
    if (!found.metadata.isin?.trim()) found.metadata.isin = position.isin!;
    const ticker = savedListing(position, found, { result });
    if (!ticker) return null;
    // Options may share the saved key until the user actually chooses.
    if (!saved.has(ticker.metadata.ticker)) await staging.saveTicker(ticker);
    noteUnsaved(ticker);
    return ticker;
  };
  /** Symbol lookups, each with the positions it answers for. */
  const queries = new Map<string, string[]>();
  const ask = (query: string, key: string) => queries.set(query, [...queries.get(query) ?? [], key]);
  const byIsin: FilePosition[] = [];
  const byKey = new Map(positions.map((position) => [position.lookupSymbol, position]));
  const targets = listings?.size ? listingTargets(positions, listings) : null;
  for (const position of positions) {
    const chosen = targets?.picked.get(position.lookupSymbol);
    if (position.isin) byIsin.push(position);
    else if (chosen) ask(chosen, position.lookupSymbol);
    // The ticker as `portfolio add` reads it; the lookup key can carry the venue that tells two rows of it apart.
    else ask(withVenue(position.ticker ?? position.lookupSymbol, position.exchange), position.lookupSymbol);
  }

  // An override selects a listing of the ISIN. It cannot substitute a different security.
  const select = (position: FilePosition, listing: string) => {
    const resolution = resolutions.get(position.lookupSymbol);
    const options = resolution && "choices" in resolution ? resolution.choices
      : resolution && "ticker" in resolution ? [resolution] : [];
    const matches = options.filter(({ ticker: { metadata } }) => matchesFileListing(
      { ticker: listing, exchange: null, listingCurrency: null }, metadata.ticker, metadata.exchange, metadata.currency,
    ));
    resolutions.set(position.lookupSymbol, matches.length === 1
      ? { ticker: matches[0]!.ticker }
      : { error: `Cannot verify ${listing} as a unique listing of ${position.isin} matching the file.` });
  };
  const isinAnswers = byIsin.length ? await searchIsins([...new Set(byIsin.map((position) => position.isin!))], dataProvider) : new Map();
  for (const position of byIsin) {
    const isin = position.isin!;
    const answer = isinAnswers.get(isin);
    const chosen = targets?.picked.get(position.lookupSymbol);
    const choice = Array.isArray(answer)
      ? chooseIsinListing(isin, answer, {
        exchange: position.exchange,
        listingCurrency: position.listingCurrency,
        costCurrency: position.currency,
        requireChoice: !!chosen || answer.length >= ISIN_SEARCH_LIMIT,
        ticker: position.ticker,
      })
      : null;
    if (choice?.kind === "listing") {
      const ticker = await stageListing(position, choice.result);
      resolutions.set(position.lookupSymbol, ticker
        ? { ticker, notes: choice.note ? [choice.note] : [] }
        : { error: "The saved listing conflicts with the file or search result." });
    } else if (choice?.kind === "choose") {
      const options: ListingOption[] = [];
      for (const result of choice.results) {
        const ticker = await stageListing(position, result);
        if (ticker) options.push({ ticker, detail: listingChoiceDetail(result) });
      }
      resolutions.set(position.lookupSymbol, options.length
        ? { choices: options, reason: choice.reason }
        : { error: "No listing agrees with the saved security and counter currency." });
    } else {
      resolutions.set(position.lookupSymbol, {
        error: answer instanceof Error ? `Could not look up ISIN ${isin}: ${errorMessage(answer, "the search failed")}` : `No verified listing for ISIN ${isin} matches the file’s ticker, market and trading currency.`,
      });
    }
    if (chosen && choice && choice.kind !== "none") select(position, chosen);
    // A validated automatic result or pin owns its venue for subsequent
    // rows. Never reserve a saved key for an unselected alternative.
    const selected = resolutions.get(position.lookupSymbol);
    if (selected && "ticker" in selected) await staging.saveTicker(selected.ticker);
  }

  const conflicts: ListingConflict[] = [];
  const answered = new Set<string>();
  for (const [key, { listing, positions: named }] of targets?.shared ?? []) {
    const waiting = named.filter((position) => {
      const resolution = resolutions.get(position.lookupSymbol);
      return !!resolution && !("ticker" in resolution) && !answered.has(position.lookupSymbol);
    });
    if (waiting.length === 1) {
      const position = waiting[0]!;
      answered.add(position.lookupSymbol);
      select(position, listing);
    } else {
      conflicts.push({ key, listing, keys: (waiting.length > 1 ? waiting : named).map((position) => position.lookupSymbol), waiting: waiting.length > 1 });
    }
  }

  // A conflict refuses the import: the symbols are not looked up for nothing.
  if (queries.size === 0 || conflicts.length > 0) return { resolutions, unsaved, conflicts };
  for (const lookup of await resolveTickersForCli([...queries.keys()], staging, dataProvider, undefined, { ...options, currentSnapshot: true })) {
    const keys = queries.get(lookup.input) ?? [lookup.input];
    const set = (resolution: ImportSymbolResolution) => { for (const key of keys) resolutions.set(key, resolution); };
    if (lookup.error) {
      const details = lookup.error instanceof ListingArgError ? lookup.error.details : null;
      set({ error: [lookup.error.message, details].filter(Boolean).join(" ").replace(/\s*\n\s*/g, " ") });
      continue;
    }
    const change = tickerChangeLine(lookup.change);
    if (lookup.listingEnd || movedAwayChange(lookup.change)) {
      set({ error: [lookup.listingEnd, change].filter(Boolean).join(" ") });
      continue;
    }
    const key = lookup.ticker.metadata.ticker;
    const found = await staging.loadTicker(key) ?? lookup.ticker;
    const liveIsin = /^isin:(.+)$/i.exec(lookup.snapshotCompanyId?.trim() ?? "")?.[1];
    for (const key of keys) {
      const position = byKey.get(key);
      const ticker = position && savedListing(position, found, { liveIsin });
      if (ticker) noteUnsaved(ticker);
      resolutions.set(key, ticker
        ? { ticker, notes: change ? [change] : [] }
        : { error: "The resolved listing conflicts with the file or saved holding." });
    }
  }
  return { resolutions, unsaved, conflicts };
}
