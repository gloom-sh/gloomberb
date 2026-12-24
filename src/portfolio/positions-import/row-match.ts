/**
 * Which securities a row that is not imported could be. A merge writes none of them a partial total and a
 * replace removes none of them, so both ask here, with the same evidence: the row's own cells, the other rows
 * of the file, the saved listings, and what search answered.
 */
import { hongKongWorkingCode } from "../../sources/listing-symbols";
import { companyKey } from "../../tickers/company-name";
import type { TickerMetadata, TickerRecord } from "../../types/ticker";
import { isUsEquityExchange, isUsOtcVenue, parsePublicTickerKey } from "../../utils/exchanges";
import { compatibleVenues } from "../../utils/portfolio-venue";
import { portfolioExchange } from "../display-ticker";
import { readCusip, readIsin } from "./cells";
import { importListingIdentity, importListingKey, listingMismatch, recognizedVenue } from "./listing";
import type { FilePosition, SkipKind, SkippedFileRow } from "./rows";

export function resolvedListingIdentity(ticker: TickerRecord): { symbol: string; exchange: string } {
  const saved = portfolioExchange(ticker.metadata);
  if (saved === null) return { symbol: parsePublicTickerKey(ticker.metadata.ticker).symbol.toUpperCase(), exchange: "" };
  return importListingIdentity(ticker.metadata.ticker, saved);
}

export function listingGroupKey(ticker: TickerRecord): string {
  const saved = portfolioExchange(ticker.metadata);
  if (saved === null) return `malformed:${ticker.metadata.ticker}`;
  return importListingKey(ticker.metadata.ticker, saved);
}

export function squash(text: string): string {
  return text.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/**
 * The spellings a symbol could match a holding by: BRK.B, BRK/B, BRK B and BRK-B are one, and a
 * listing suffix (ASML.AS) or venue (ASML:AMS) may be left off.
 */
export function symbolKeys(symbol: string): string[] {
  const bare = symbol.trim().toUpperCase().split(":")[0] ?? "";
  const keys = new Set([squash(bare)]);
  const hkCode = hongKongWorkingCode(bare);
  if (hkCode) keys.add(hkCode);
  const root = bare.search(/[.\s/-]/);
  if (root > 0) keys.add(squash(bare.slice(0, root)));
  keys.delete("");
  return [...keys];
}

/** The CUSIP a listing goes by: its own, else the one a US or Canadian ISIN is made of. */
export function savedCusip({ cusip, isin }: Partial<Pick<TickerMetadata, "cusip" | "isin">>): string | null {
  return readCusip(cusip) ?? /^(?:US|CA)(.{9})/.exec(readIsin(isin ?? "") ?? "")?.[1] ?? null;
}

export function fileCusips(position: Pick<FilePosition, "sourceRows">): Set<string> {
  return new Set(position.sourceRows.flatMap((row) => row.cusip ?? []));
}

/** The key the lookup keeps a security code's listings under, beside its read-only answers. */
export function codeListingsKey(code: string): string {
  return `code:${code}`;
}

/**
 * Whether a ticker is a listing's own symbol, class included, in any spelling: BRK-B, BRK/B and BRKB for
 * BRK.B, and ASML.AS in Amsterdam. A listing saved without its venue takes the ticker's.
 */
function sameSymbol(ticker: string, listing: TickerRecord): boolean {
  if (portfolioExchange(listing.metadata) === null) return false;
  const { symbol, exchange } = resolvedListingIdentity(listing);
  const other = importListingIdentity(ticker, exchange);
  if (exchange) return other.exchange === exchange && squash(other.symbol) === squash(symbol);
  return squash(other.symbol) === squash(importListingIdentity(listing.metadata.ticker, other.exchange).symbol);
}

function sameVenueListing(left: TickerRecord, right: TickerRecord): boolean {
  if (portfolioExchange(left.metadata) === null || portfolioExchange(right.metadata) === null) return false;
  return !!resolvedListingIdentity(left).exchange && listingGroupKey(left) === listingGroupKey(right);
}

/** Whether a listing is one of a security's, or could be when it is saved without its venue. */
export function couldBeOneOf(listings: readonly TickerRecord[], ticker: TickerRecord): boolean {
  if (portfolioExchange(ticker.metadata) === null) return false;
  const { exchange } = resolvedListingIdentity(ticker);
  return listings.some((listing) => portfolioExchange(listing.metadata) !== null
    && compatibleVenues(exchange, resolvedListingIdentity(listing).exchange)
    && (sameSymbol(ticker.metadata.ticker, listing) || sameSymbol(listing.metadata.ticker, ticker)));
}

/**
 * One symbol, or one company's line on another market (AAPL and APC). Two symbols of a company on one market are
 * two securities (GOOG and GOOGL), and a listing saved without its venue could be on the same one.
 */
export function sameSecurityLine(left: TickerRecord, right: TickerRecord): boolean {
  if (portfolioExchange(left.metadata) === null || portfolioExchange(right.metadata) === null) return false;
  const a = resolvedListingIdentity(left);
  const b = resolvedListingIdentity(right);
  const inUs = (venue: string) => isUsEquityExchange(venue) || isUsOtcVenue(venue);
  const oneMarket = compatibleVenues(a.exchange, b.exchange) || (inUs(a.exchange) && inUs(b.exchange));
  if (oneMarket) return squash(a.symbol) === squash(b.symbol);
  const name = companyKey(left.metadata.name ?? "");
  return !!name && name === companyKey(right.metadata.name ?? "");
}

/** The codes something gives of its security, each with what follows from it: a US ISIN is made of the CUSIP, a German one of the WKN. */
interface SecurityCodes {
  isins: ReadonlySet<string>;
  cusips: ReadonlySet<string>;
  wkns: ReadonlySet<string>;
}
const CODES = ["isins", "cusips", "wkns"] as const;

function securityCodes(given: readonly { isin?: string | null; cusip?: string | null; wkn?: string | null }[]): SecurityCodes {
  const present = (values: readonly (string | null | undefined)[]) => new Set(values.flatMap((value) => value ? [value.toUpperCase()] : []));
  const isins = present(given.map(({ isin }) => isin));
  return {
    isins,
    cusips: present([...given.map(({ cusip }) => readCusip(cusip)), ...[...isins].map((isin) => savedCusip({ isin }))]),
    wkns: present([...given.map(({ wkn }) => wkn), ...[...isins].map((isin) => /^DE000(.{6})/.exec(isin)?.[1])]),
  };
}

const sharesAny = (left: ReadonlySet<string>, right: ReadonlySet<string>) => left.values().some((value) => right.has(value));

/** Whether two sets of codes are one security's, two securities', or cannot be compared. */
function sameCodes(row: SecurityCodes, other: SecurityCodes): boolean | undefined {
  // An ISIN is the security. A CUSIP or a WKN beside it can be a mistake.
  if (row.isins.size && other.isins.size) return sharesAny(row.isins, other.isins);
  if (CODES.some((code) => sharesAny(row[code], other[code]))) return true;
  if (CODES.some((code) => row[code].size && other[code].size)) return false;
  // The security of a CUSIP that starts with a digit has a US or Canadian ISIN.
  const domestic = (codes: SecurityCodes) => codes.cusips.values().some((cusip) => /^\d/.test(cusip));
  return (domestic(row) && other.isins.size) || (domestic(other) && row.isins.size) ? false : undefined;
}

/** A listing a row could be: one about to be written, a holding, or one only saved. */
export interface KnownListing extends SecurityCodes {
  ticker: TickerRecord;
  held: boolean;
  /** The company's names, as saved and as the file's rows of it write them. */
  names: ReadonlySet<string>;
  /** Whether a row of the file is imported as it. */
  inFile: boolean;
  /** No imported row gives its ticker, or one gives a code alone. */
  byCode: boolean;
}

export function knownListing(ticker: TickerRecord, held: boolean, saved?: TickerRecord | null, positions: readonly FilePosition[] = []): KnownListing {
  const listings = saved ? [ticker, saved] : [ticker];
  return {
    ticker, held, inFile: positions.length > 0, byCode: !positions.length || positions.some((part) => !part.ticker),
    names: new Set([...listings.map(({ metadata }) => metadata.name), ...positions.map((part) => part.description)]
      .map((name) => companyKey(name ?? "")).filter(Boolean)),
    ...securityCodes([...listings.map(({ metadata }) => metadata), ...positions, ...positions.flatMap((part) => [...fileCusips(part)].map((cusip) => ({ cusip })))]),
  };
}

/** A row that is not imported, and what looking it up said. */
export interface LeftOutRow {
  row: SkippedFileRow;
  /** Whether its code alone, when nothing knows it, could be any holding's. Else only what it is known to name is. */
  couldBeAny: boolean;
  /** The listings offered for it. It is one of them. */
  choices?: readonly TickerRecord[];
  /** The listings its lookup led to, and whether they are all it can be. */
  found?: readonly TickerRecord[];
  verified?: boolean;
  /** Listings of other rows it was found to go with, by key. */
  keys?: readonly string[];
  /** A listing this row is known to be no part of. */
  except?: (listing: KnownListing) => boolean;
}

/** Other instruments of a company go by its name, and a bond by its ticker. */
const OTHER_INSTRUMENTS: ReadonlySet<SkipKind> = new Set(["bond", "option", "cash", "pending", "unsupported"]);

/** What a row's cells name: a ticker, or the company where the cell or the description is a name. A broken ticker (AA PL) reads as either. */
function rowNames(row: SkippedFileRow): { ticker: string | null; broken: string | null; name: string } {
  if (OTHER_INSTRUMENTS.has(row.kind)) return { ticker: null, broken: null, name: "" };
  const text = row.kind === "badIsin" ? null : row.ticker ?? (row.symbol !== row.isin ? row.symbol : null);
  // IBKR writes a class after a space (BRK B). Any other space makes it a name.
  const isName = !!text && /\s/.test(text) && !/^[A-Z]{1,6} [A-Z]$/.test(text);
  const ticker = isName ? null : text;
  return { ticker, broken: isName && !row.isin ? text : null, name: ticker ? "" : companyKey((isName ? text : row.description) ?? "") };
}

/** Whether two codes differ by one character: wrong, missing, added, or swapped with the next. */
function oneTypoApart(a: string, b: string): boolean {
  let at = 0;
  while (at < a.length && a[at] === b[at]) at += 1;
  const rest = (text: string, skip: number) => text.slice(at + skip);
  return rest(a, 1) === rest(b, 1) || rest(a, 1) === rest(b, 0) || rest(a, 0) === rest(b, 1)
    || (a[at] === b[at + 1] && a[at + 1] === b[at] && rest(a, 2) === rest(b, 2));
}

/** The spellings two codes one typo apart have in common: each as it is, and with any one character left out. */
function typoKeys(code: string): string[] {
  return [code, ...Array.from(code, (_, at) => code.slice(0, at) + code.slice(at + 1))].map((text) => `typo:${text}`);
}

/** Rows that were looked up. A price currency cannot exclude the very listing it was refused for. */
const LOOKED_UP: ReadonlySet<SkipKind> = new Set(["lookup", "choose", "skipChoice"]);

/** Whether a row's venue and price currency leave a listing open. An exchange the app cannot place rules nothing out. */
function placeFits({ exchange, kind, listingCurrency, sharedCurrency }: SkippedFileRow, { metadata }: TickerRecord): boolean {
  const savedExchange = portfolioExchange(metadata);
  if (savedExchange === null) return false;
  const venue = importListingIdentity(metadata.ticker, savedExchange).exchange;
  return !listingMismatch({
    ticker: null, exchange: venue ? recognizedVenue(exchange) : null, sharedCurrency,
    listingCurrency: metadata.currency && !LOOKED_UP.has(kind) ? listingCurrency ?? null : null,
  }, metadata.ticker, savedExchange, metadata.currency);
}

export interface RowMatch {
  row: SkippedFileRow;
  /** The row names the listing. Else nothing says whose it is, and it could be this one. */
  sure: boolean;
}

/**
 * For each known listing, the first row that is or could be more of it. What ties a row to a security is asked in
 * order, and the first answer stands: a choice it was offered, its codes, its ticker, search's listings of its codes,
 * the codes other rows of the file put beside them, and the company's name. Only a code that none of
 * these ties to anything could be any holding that has no code of its own to compare.
 */
export function matchLeftOutRows(
  rows: readonly LeftOutRow[],
  known: readonly KnownListing[],
  positions: readonly FilePosition[],
  codeListings: ReadonlyMap<string, readonly TickerRecord[]> | undefined,
): (listing: KnownListing) => RowMatch | null {
  const index = new Map<string, KnownListing[]>();
  const add = <T>(map: Map<string, T[]>, key: string, value: T) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  for (const listing of known) {
    for (const key of new Set([listing.ticker.metadata.ticker, resolvedListingIdentity(listing.ticker).symbol].flatMap(symbolKeys))) add(index, key, listing);
    for (const code of CODES) for (const value of listing[code]) add(index, `${code}:${value}`, listing);
    for (const key of new Set([...listing.isins].flatMap(typoKeys))) add(index, key, listing);
    for (const name of listing.names) add(index, `name:${name}`, listing);
    add(index, `key:${listingGroupKey(listing.ticker)}`, listing);
  }
  // A row with a code and a ticker, or two codes, says they are one security's, whatever became of the row.
  const beside = new Map<string, { codes: SecurityCodes; ticker: string | null }[]>();
  const stated = new Set<string>();
  for (const given of [...positions, ...rows.map(({ row }) => ({ ...row, ticker: rowNames(row).ticker }))]) {
    const facts = [given.isin, given.cusip, given.wkn, given.ticker];
    if (facts.filter(Boolean).length < 2 || stated.has(facts.join())) continue;
    stated.add(facts.join());
    const row = { codes: securityCodes([given]), ticker: given.ticker };
    for (const code of CODES) for (const value of row.codes[code]) add(beside, `${code}:${value}`, row);
  }

  /** Whether the row is this listing's security, another, or cannot be told. */
  const sameSecurity = (item: LeftOutRow, facts: ReturnType<typeof read>, listing: KnownListing): boolean | undefined => {
    const { row } = item;
    if (item.keys?.includes(listingGroupKey(listing.ticker))) return true;
    if (item.choices) return couldBeOneOf(item.choices, listing.ticker);
    // The very listing its codes lead to is this one, though a saved ISIN is out of date.
    if ([...facts.listings ?? [], ...item.found ?? []].some((found) => sameVenueListing(found, listing.ticker))) return true;
    const same = sameCodes(facts.codes, listing);
    if (facts.ticker) {
      if (same === false && facts.codes.isins.size && listing.isins.size) return false;
      if (sameSymbol(facts.ticker, listing.ticker)) return true;
      // Another ticker of the security is another listing of it, unless a row here has only the code or the ticker
      // was refused. A CUSIP is one line in the US, so beside another ticker one of the two is a mistake.
      return sharesAny(facts.codes.cusips, listing.cusips) && !!row.cusip
        || !!same && (listing.byCode || LOOKED_UP.has(row.kind));
    }
    if (facts.broken && sameSymbol(facts.broken, listing.ticker)) return true;
    if (same !== undefined) return same;
    if (facts.listings) return couldBeOneOf(facts.listings, listing.ticker);
    if (item.found && couldBeOneOf(item.found, listing.ticker)) return true;
    if (item.verified) return false;
    if (row.kind === "badIsin") return listing.isins.values().some((isin) => oneTypoApart(row.symbol!, isin)) || undefined;
    if (facts.beside.some(({ ticker }) => ticker && sameSymbol(ticker, listing.ticker))) return true;
    const tied = facts.beside.map(({ codes }) => sameCodes(codes, listing));
    if (tied.includes(true)) return true;
    if (tied.includes(false)) return false;
    return listing.names.has(facts.name) || undefined;
  };
  const read = (item: LeftOutRow) => {
    const { row } = item;
    const codes = securityCodes([{ ...row, isin: row.isin ?? readIsin(row.symbol ?? "") }]);
    // Search has every listing of a security, unless none is where the row says it is.
    const listings = [...codes.isins, ...codes.cusips].flatMap((code) => codeListings?.get(codeListingsKey(code)) ?? []);
    return {
      codes, ...rowNames(row),
      listings: listings.some((listing) => placeFits(row, listing)) ? listings : null,
      beside: CODES.flatMap((code) => [...codes[code]].flatMap((value) => beside.get(`${code}:${value}`) ?? [])),
    };
  };

  const matches = new Map<KnownListing, RowMatch>();
  const unknown = new Map<string, { item: LeftOutRow; facts: ReturnType<typeof read> }>();
  const seen = new Set<string>();
  const note = (listing: KnownListing, { row, except, keys }: LeftOutRow, sure: boolean, codes?: SecurityCodes) => {
    if (except?.(listing)) return;
    // The code of a holding that nothing else in the file names keeps it, wherever the row says it trades.
    if (!placeFits(row, listing.ticker) && !keys?.includes(listingGroupKey(listing.ticker)) && (listing.inFile || !codes || !sameCodes(codes, listing))) return;
    if (!matches.has(listing) || (sure && !matches.get(listing)!.sure)) matches.set(listing, { row, sure });
  };
  for (const item of rows) {
    const { row } = item;
    const facts = read(item);
    const given = [facts, ...facts.beside];
    // What decides a row beside its names, so rows alike are settled once. A code nothing knows says only what it
    // can be compared with.
    const scope = [LOOKED_UP.has(row.kind), row.kind === "badIsin", !!row.cusip, row.exchange, row.sharedCurrency ? null : row.listingCurrency,
      given.map(({ codes }) => CODES.map((code) => [...codes[code]].map((value) =>
        index.has(`${code}:${value}`) || codeListings?.has(codeListingsKey(value)) ? value : /^\d/.test(value))))];
    const typos = row.kind === "badIsin" ? typoKeys(row.symbol!).filter((key) => index.has(key)) : [];
    if (!item.except && !item.found && !item.choices && !item.keys) {
      const alike = JSON.stringify([scope, item.couldBeAny, typos.length ? row.symbol : null, given.map(({ ticker }) => ticker), facts.broken, facts.name]);
      if (seen.has(alike)) continue;
      seen.add(alike);
    }
    const candidates = new Set([
      ...typos, ...[facts.broken, ...given.map(({ ticker }) => ticker)].flatMap((text) => text ? symbolKeys(text) : []), `name:${facts.name}`,
      ...given.flatMap(({ codes }) => CODES.flatMap((code) => [...codes[code]].map((value) => `${code}:${value}`))),
      ...[...facts.listings ?? [], ...item.found ?? [], ...item.choices ?? []].flatMap(({ metadata }) => symbolKeys(metadata.ticker)),
      ...(item.keys ?? []).map((key) => `key:${key}`),
    ].flatMap((key) => index.get(key) ?? []));
    const named = new Set([...candidates].filter((listing) => sameSecurity(item, facts, listing)));
    for (const listing of named) note(listing, item, true, facts.codes);
    // A holding with no code of its own can be the same company's line on another market. Search can leave one out,
    // so what it answers does not rule out a holding that nothing else in the file names.
    const lines = [...[...named].map(({ ticker }) => ticker), ...!facts.ticker && facts.listings || []];
    const names = new Set([...[...named].flatMap((listing) => [...listing.names]), ...lines.map(({ metadata }) => companyKey(metadata.name ?? ""))]);
    for (const line of [...names].flatMap((name) => index.get(`name:${name}`) ?? [])) {
      if (named.has(line) || matches.has(line) || !lines.some((listing) => sameSecurityLine(listing, line.ticker))) continue;
      const same = !facts.ticker && facts.listings && !line.inFile ? sameCodes(facts.codes, line) : sameSecurity(item, facts, line);
      if (same === undefined) note(line, item, false);
    }
    if (named.size) continue;
    if (!item.couldBeAny || facts.listings || item.verified || !(row.kind === "badIsin" || CODES.some((code) => facts.codes[code].size))) continue;
    // No known listing has these codes, so which ones they are changes nothing.
    const key = JSON.stringify([scope, item.except ? row.line : null]);
    if (!unknown.has(key)) unknown.set(key, { item, facts });
  }
  return (listing) => {
    const match = matches.get(listing);
    if (match || !listing.held) return match ?? null;
    const possible = unknown.values().find(({ item, facts }) => !item.except?.(listing)
      && placeFits(item.row, listing.ticker) && sameSecurity(item, facts, listing) === undefined);
    return possible ? { row: possible.item.row, sure: false } : null;
  };
}
