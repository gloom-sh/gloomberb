import { logFailure } from "../utils/log-failure";
import type { DataProvider } from "../types/data-provider";
import { companyNameQueries, findListingOfCompanyName, isCompanyNameInput, readTerminalCodeArg, settledTerminalCode } from "../tickers/company-name-listing";
import { batchedListLookups } from "../tickers/batched-lookups";
import { mapWithConcurrency } from "../utils/concurrency";
import { isNotATickerMessage } from "./not-a-ticker";
import { splitSymbolWords } from "./symbol-args";
import { isNumberCell } from "./symbol-cells";
import { isProviderBusy, type ProviderBusyError } from "../sources/provider-errors";
import { readNearMissListing, unknownBloombergMarket, unreadBloombergCode } from "../tickers/terminal-codes";
import { renamedListingFor } from "../tickers/renamed-listings";

/** The entries of a list (`splitSymbolArgs`, or a file's lines) as the symbols a command resolves. */
export async function readNameEntries(
  entries: readonly string[],
  source: Pick<DataProvider, "search"> & Partial<Pick<DataProvider, "getQuotesBatch" | "getQuote">>,
): Promise<string[]> {
  return (await readNameEntryGroups(entries, source)).flat();
}

/** `readNameEntries`, entry by entry: what each entry reads as, in the order given, for a reader that keeps each entry's reading. */
export async function readNameEntryGroups(
  entries: readonly string[],
  source: Pick<DataProvider, "search"> & Partial<Pick<DataProvider, "getQuotesBatch" | "getQuote">>,
): Promise<string[][]> {
  // A pasted list's names are searched in batches and their quotes asked together, a few entries at a time: a list
  // of hundreds of names is a few requests, never hundreds at once.
  // A terminal's code abroad (`VOD LN`) is its listing as written: nothing searches for it as a name.
  // So is a code no symbol is read from (`GTJPY10Y Govt`): its lookup refuses it, never GTJPY10Y and the GOVT fund.
  const names = entries.filter((entry) => isCompanyNameInput(entry) && !unknownBloombergMarket(entry) && !unreadBloombergCode(entry)
    && !readNearMissListing(entry) && !settledTerminalCode(entry));
  const full = source as DataProvider;
  const dataProvider = names.length > 1 && full.searchBatch
    ? (await batchedListLookups(full, names.map((name) => ({ searches: companyNameQueries(name), changes: null })))).dataProvider
    : source;
  const read = await mapWithConcurrency(entries, NAME_LOOKUPS_AT_ONCE, async (entry) => {
    // A terminal's code for a listing ("JPM US Equity", "VOD LN") is one entry, like a company's name, and so is a
    // line written as one whose market code is unknown ("AAPL GP"): its lookup refuses it, never AAPL and GP.
    if (unknownBloombergMarket(entry) || unreadBloombergCode(entry) || readNearMissListing(entry) || await readTerminalCodeArg(dataProvider, entry)) return [entry];
    if (!isCompanyNameInput(entry)) return splitSymbolWords([entry]);
    const named = await findListingOfCompanyName(dataProvider, entry).catch(busyAsAnswer);
    const busy = isProviderBusy(named);
    if (named && !busy) return [entry];
    const words = splitSymbolWords([entry]);
    return await wordsAreSymbols(words, dataProvider, { quoteEvery: busy }) ? words : [entry];
  });
  return read;
}

/** Entries of a list read at once: their quotes still go out together, gathered into batches. */
const NAME_LOOKUPS_AT_ONCE = 16;

/** A word typed as a ticker is: in capitals (AAPL, 7203.T), with a venue or class mark (brk.b, bf-b, SAN:EPA), or after a $. */
function writtenAsSymbol(word: string): boolean {
  return /^\$|[:.\-/=^]/.test(word) || /\d/.test(word) || (/\p{Lu}/u.test(word) && !/\p{Ll}/u.test(word));
}

/**
 * Whether the words of an entry search found no company for are symbols: each written as one (2222,
 * BRK.B) or else with a quote, the others asked in one batch (`2222 amd pltr`).
 */
async function wordsAreSymbols(
  words: readonly string[],
  dataProvider: Partial<Pick<DataProvider, "getQuotesBatch" | "getQuote">>,
  { quoteEvery = false }: { quoteEvery?: boolean } = {},
): Promise<boolean> {
  const symbols = words.filter((word) => quoteEvery ? !word.includes(":") : !writtenAsSymbol(word)).map((word) => word.replace(/^\$/, "").toUpperCase());
  if (symbols.length === 0) return true;
  if (dataProvider.getQuotesBatch) {
    const results = await dataProvider.getQuotesBatch(symbols.map((symbol) => ({ symbol, exchange: "" })))
      .catch(logFailure("cli.name-entries", "Read quotes for a pasted line failed", []));
    return results.length === symbols.length && results.every(({ quote }) => !!quote);
  }
  // A source without batches is asked a quote at a time: the few words not written as symbols.
  const { getQuote } = dataProvider;
  if (!getQuote) return false;
  const quoted = await Promise.all(symbols.map((symbol) => getQuote(symbol, "").then(
    (quote) => !!quote,
    logFailure("cli.name-entries", "Read a quote for a pasted line failed", false),
  )));
  return quoted.every(Boolean);
}

/** `findListingOfCompanyName`'s busy answer, returned for the words to be read without it; any other failure as it is. */
function busyAsAnswer(error: unknown): ProviderBusyError {
  if (isProviderBusy(error)) return error;
  throw error;
}

/** What one quoted argument with spaces is (`quotedPhrase`), as `readPhraseArgument` reads it. */
export type PhraseReading =
  | { kind: "name"; name: string }
  | { kind: "symbols"; symbols: string[] }
  | { kind: "phrase"; phrase: string };

/**
 * One quoted argument with spaces: a company's name when search finds the company (`"Whirlpool
 * Corporation"`) or it is a renamed company's former name (renamed-listings.ts), else a pasted line of symbols when no word is one the source says is not a ticker (`"AAPL MSFT"`), else a phrase (`"10 year yield"`), which is never split into symbols such as YEAR and YIELD.
 */
export async function readPhraseArgument(
  phrase: string,
  dataProvider: Pick<DataProvider, "search" | "getQuotesBatch">,
): Promise<PhraseReading> {
  if (unknownBloombergMarket(phrase) || unreadBloombergCode(phrase) || readNearMissListing(phrase) || await readTerminalCodeArg(dataProvider, phrase)) {
    return { kind: "symbols", symbols: [phrase] };
  }
  // A renamed company's former name ("Centrais Elétricas Brasileiras") is the listing it trades as now.
  if (renamedListingFor(phrase)) return { kind: "name", name: phrase };
  const words = splitSymbolWords([phrase]);
  const numbered = words.some(isNumberCell);
  const asked = words.filter((word) => !word.includes(":") && !isNumberCell(word)).map((word) => word.replace(/^\$/, "").toUpperCase());
  const [named, results] = await Promise.all([
    findListingOfCompanyName(dataProvider, phrase).catch((error: unknown) => {
      if (isProviderBusy(error)) return error;
      throw error;
    }),
    asked.length > 0 && dataProvider.getQuotesBatch
      ? dataProvider.getQuotesBatch(asked.map((symbol) => ({ symbol, exchange: "" }))).catch(logFailure("cli.name-entries", "Read quote names failed", []))
      : [],
  ]);
  if (isProviderBusy(named)) {
    if (!numbered && results.length === asked.length && results.every(({ quote }) => !!quote)) return { kind: "symbols", symbols: words };
    throw named;
  }
  if (named) return { kind: "name", name: phrase };
  // A word the source could not answer for (an outage) is given the benefit of the doubt, as the line was before.
  const notTicker = numbered || results.some(({ quote, error }) => !quote && isNotATickerMessage(error instanceof Error ? error.message : String(error ?? "")));
  return notTicker ? { kind: "phrase", phrase } : { kind: "symbols", symbols: words };
}
