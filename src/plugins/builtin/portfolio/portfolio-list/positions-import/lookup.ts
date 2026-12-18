import type { AppTickerRepositoryPort } from "../../../../../core/app-service-ports";
import { ListingArgError } from "../../../../../cli/listing-arg";
import { StagedTickerRepository } from "../../../../../cli/staged-tickers";
import { resolveTickersForCli } from "../../../../../cli/ticker-resolution";
import { brokerVenueCodes, chooseIsinListing, listingChoiceDetail } from "../../../../../portfolio/positions-import/listing";
import type { FilePosition } from "../../../../../portfolio/positions-import/parse";
import { heldHongKongCounters, listingTargets, type ImportSymbolResolution, type ListingConflict, type ListingOption } from "../../../../../portfolio/positions-import/plan";
import { hongKongCounterCode, tickerHasListingSuffix } from "../../../../../sources/listing-symbols";
import { movedAwayChange, tickerChangeLine } from "../../../../../tickers/ticker-changes";
import { listingExchange, upsertTickerFromSearchResult } from "../../../../../tickers/search";
import type { DataProvider } from "../../../../../types/data-provider";
import type { InstrumentSearchResult } from "../../../../../types/instrument";
import type { TickerRecord } from "../../../../../types/ticker";
import { chunked, mapWithConcurrency } from "../../../../../utils/concurrency";
import { errorMessage } from "../../../../../utils/errors";
import { textOrNull } from "../../../../../utils/guards";
import { isKnownExchangeCode } from "../../../../../utils/exchanges";

export interface PositionSymbolLookup {
  resolutions: Map<string, ImportSymbolResolution>;
  /** Listings the lookup found that are not saved yet, by key: the import saves them, a cancel drops them. */
  unsaved: Set<string>;
  /** Each `listings` key several positions answer to that names no one of them: the import is refused over it. */
  conflicts: ListingConflict[];
}

/** The rows one ISIN search returns: every listing of a security fits well within it. */
const ISIN_SEARCH_LIMIT = 30;
/** ISINs in one batched search request, as the service runs them. */
const ISIN_BATCH_SIZE = 100;
/** ISINs searched at once when the provider cannot batch them. */
const ISIN_SEARCH_CONCURRENCY = 4;

/** A symbol with the venue the file names, where the venue is one the app knows: SAP and Xetra look up SAP:XETRA. */
function withVenue(symbol: string, exchange: string | null): string {
  if (!exchange || symbol.includes(":") || tickerHasListingSuffix(symbol)) return symbol;
  const venue = brokerVenueCodes(exchange).find((code) => isKnownExchangeCode(code));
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
  { tickers, holdings = [], store, dataProvider, listings }: {
    holdings?: readonly TickerRecord[];
    tickers?: ReadonlyMap<string, TickerRecord>;
    store: AppTickerRepositoryPort;
    dataProvider: DataProvider;
    listings?: ReadonlyMap<string, string>;
  }, options?: Pick<NonNullable<Parameters<typeof resolveTickersForCli>[4]>, "onRetry" | "onProgress">,
): Promise<PositionSymbolLookup> {
  // A read from the live store advances the next write's baseline. Preview
  // against copies of the loaded snapshot, including for pins and choices.
  const source = tickers ? {
    loadTicker: async (key: string) => structuredClone(tickers.get(key) ?? null),
    loadAllTickers: async () => structuredClone([...tickers.values()]),
    saveTicker: store.saveTicker.bind(store),
  } : store;
  const staging = new StagedTickerRepository(source);
  const resolutions = new Map<string, ImportSymbolResolution>();
  const unsaved = new Set<string>();
  const noteUnsaved = (ticker: TickerRecord) => {
    if (tickers && !tickers.has(ticker.metadata.ticker)) unsaved.add(ticker.metadata.ticker);
  };
  const counters = heldHongKongCounters(holdings);
  const stageListing = async (repository: StagedTickerRepository, result: InstrumentSearchResult, isin: string) => {
    const code = hongKongCounterCode(result.symbol, listingExchange(result));
    const saved = code ? counters.get(code) : undefined;
    if (saved !== undefined) {
      const companyIsin = result.companyId?.match(/^isin:(.+)$/i)?.[1];
      if (!saved || (saved.metadata.currency && result.currency && saved.metadata.currency !== result.currency)
        || (companyIsin && companyIsin.toUpperCase() !== isin)) return null;
      return saved;
    }
    const { ticker, created } = await upsertTickerFromSearchResult(repository, result);
    if (created && !ticker.metadata.isin) ticker.metadata.isin = isin;
    noteUnsaved(ticker);
    return ticker;
  };
  /** Symbol lookups, each with the positions it answers for. */
  const queries = new Map<string, string[]>();
  const ask = (query: string, key: string) => queries.set(query, [...queries.get(query) ?? [], key]);
  const byIsin: FilePosition[] = [];
  const targets = listings?.size ? listingTargets(positions, listings) : null;
  for (const position of positions) {
    const chosen = targets?.picked.get(position.lookupSymbol);
    if (chosen) ask(chosen, position.lookupSymbol);
    else if (position.isin) byIsin.push(position);
    // The ticker as `portfolio add` reads it; the lookup key can carry the venue that tells two rows of it apart.
    else ask(withVenue(position.ticker ?? position.lookupSymbol, position.exchange), position.lookupSymbol);
  }

  const isinAnswers = byIsin.length ? await searchIsins([...new Set(byIsin.map((position) => position.isin!))], dataProvider) : new Map();
  for (const position of byIsin) {
    const isin = position.isin!;
    const answer = isinAnswers.get(isin);
    const choice = Array.isArray(answer)
      ? chooseIsinListing(isin, answer, {
        exchange: position.exchange,
        listingCurrency: position.listingCurrency,
        costCurrency: position.currency,
        ticker: position.ticker,
      })
      : null;
    const conflict = { error: `Review the saved HKEX listings for ${isin} before importing.` };
    if (choice?.kind === "listing") {
      const ticker = await stageListing(staging, choice.result, isin);
      resolutions.set(position.lookupSymbol, ticker ? { ticker, notes: choice.note ? [choice.note] : [] } : conflict);
    } else if (choice?.kind === "choose") {
      const options: ListingOption[] = [];
      for (const result of choice.results) {
        const ticker = await stageListing(new StagedTickerRepository(source), result, isin);
        if (ticker) options.push({ ticker, detail: listingChoiceDetail(result) });
      }
      resolutions.set(position.lookupSymbol, options.length ? { choices: options, reason: choice.reason } : conflict);
    } else if (position.ticker) {
      // Search knows no listing of the ISIN (or could not answer): the ticker beside it is looked up instead.
      ask(withVenue(position.ticker, position.exchange), position.lookupSymbol);
    } else {
      resolutions.set(position.lookupSymbol, {
        error: answer instanceof Error ? `Could not look up ISIN ${isin}: ${errorMessage(answer, "the search failed")}` : `No listing found for ISIN ${isin}.`,
      });
    }
  }

  const conflicts: ListingConflict[] = [];
  const answered = new Set<string>();
  for (const [key, { listing, positions: named }] of targets?.shared ?? []) {
    const waiting = named.filter((position) => {
      const resolution = resolutions.get(position.lookupSymbol);
      return !!resolution && "choices" in resolution && !answered.has(position.lookupSymbol);
    });
    if (waiting.length === 1) {
      const position = waiting[0]!;
      answered.add(position.lookupSymbol);
      resolutions.delete(position.lookupSymbol);
      ask(listing, position.lookupSymbol);
    } else {
      conflicts.push({ key, listing, keys: (waiting.length > 1 ? waiting : named).map((position) => position.lookupSymbol), waiting: waiting.length > 1 });
    }
  }

  // The provider may omit companyId. Verify the actual saved key against
  // the file before exposing an automatic match, a choice or a pinned row.
  const verified = (): PositionSymbolLookup => {
    for (const { lookupSymbol, isin } of positions) {
      const match = resolutions.get(lookupSymbol);
      if (!isin || !match || "error" in match) continue;
      const agrees = ({ ticker }: { ticker: TickerRecord }) => {
        const saved = textOrNull(ticker.metadata.isin)?.toUpperCase();
        return !saved || saved === isin;
      };
      if ("choices" in match) {
        const choices = match.choices.filter(agrees);
        if (choices.length) {
          resolutions.set(lookupSymbol, { ...match, choices });
          continue;
        }
      } else if (agrees(match)) continue;
      resolutions.set(lookupSymbol, { error: `The saved listing has a different ISIN from ${isin}. Review it before importing.` });
    }
    return { resolutions, unsaved, conflicts };
  };

  // A conflict refuses the import: the symbols are not looked up for nothing.
  if (queries.size === 0 || conflicts.length > 0) return verified();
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
    const ticker = await staging.loadTicker(key) ?? lookup.ticker;
    noteUnsaved(ticker);
    set({ ticker, notes: change ? [change] : [] });
  }
  return verified();
}
