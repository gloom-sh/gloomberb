import type { InstrumentSearchResult } from "../../types/instrument";
import { canonicalExchange, isUsListingExchange, parsePublicTickerKey } from "../../utils/exchanges";
import { companyLines, companyNameExtraWords, companyNameMatch, namedByService, otherLegalFormCompany, runTogether, type CompanyLineFacts } from "../company-name";
import { majorListings } from "./major-listings";
import { portfolioExchange } from "../../portfolio/display-ticker";
import { answersOnlyByKeyword, classifyInstrumentKind, getIssuerGroupKey, isPlaceholderLine, isQualifiedTickerQuery, normalizeSearchText, normalizeTickerSymbol, readsAsUsTicker } from "./ranking";
import type { TickerSearchCandidate } from "./types";

/** Venues that only quote shares listed elsewhere: the OTC tiers, Frankfurt's open market and Germany's regional exchanges. */
const SECONDARY_VENUES = new Set(["OTC", "PNK", "OTCQX", "OTCQB", "FWB2", "MUNICH", "XMUN", "XSTU", "XDUS", "XBER", "XHAM", "HANOVER", "XHAN"]);
const RECEIPT_TYPE = /depositary|^(?:ADR|ADS|GDR|CDR|BDR)$/i;

/** The venue a row lists on; broker routing (SMART) names its primary exchange. */
export function candidateExchange(candidate: TickerSearchCandidate): string {
  const savedExchange = candidate.ticker ? (portfolioExchange(candidate.ticker.metadata) ?? "") : "";
  return canonicalExchange(candidate.result?.exchange === "SMART"
    ? candidate.result.primaryExchange
    : candidate.result?.exchange || candidate.result?.primaryExchange || savedExchange || candidate.right);
}

/**
 * How far a listing is from being its company's own line: 0 a plain one, 1 a
 * line that only quotes shares listed elsewhere (a regional venue, OTC, a
 * Milan 4MSFT or London 0XXX code), 2 a depositary receipt.
 */
export function listingDistance(candidate: TickerSearchCandidate): 0 | 1 | 2 {
  return lineDistance(candidate.instrumentType ?? "", candidateExchange(candidate), candidate.symbol);
}

/** B3's own codes: four letters and the class's number (PETR3, PETR4, BOVA11). */
const B3_CODE = /^[A-Z]{4}\d{1,2}$/i;
/** B3's odd-lot (fractional) line of a code: the code and F (PETR3F), which quotes the same shares in lots under 100. */
const B3_ODD_LOT = /^[A-Z]{4}\d{1,2}F$/i;

/** `listingDistance` of a line by its type, its canonical venue and its symbol. */
export function lineDistance(type: string, exchange: string, symbol: string): 0 | 1 | 2 {
  if (RECEIPT_TYPE.test(type)) return 2;
  // An index's code is its own (XU100 for the BIST 100), never a secondary line of shares.
  if (/^\s*index\s*$/i.test(type)) return 0;
  // B3's own codes mix letters and digits (PETR3); its odd-lot line quotes the same shares (PETR3F).
  if (exchange === "B3" && (B3_CODE.test(symbol) || B3_ODD_LOT.test(symbol))) return B3_ODD_LOT.test(symbol) ? 1 : 0;
  // A code mixing digits and letters is a secondary line (Milan's 4MSFT, London's 0R1I), except on SGX, whose
  // own codes mix them (D05, 5E2).
  return SECONDARY_VENUES.has(exchange) || exchange !== "SGX" && /\d/.test(symbol) && /[A-Za-z]/.test(symbol) ? 1 : 0;
}

/** A receipt's name without the words that say it is one: "Tracker Fund of Hong Kong DR" is the fund's name. */
const receiptFreeName = (name: string | null | undefined) => (name ?? "").toLowerCase()
  .replace(/\b(?:adrs?|adss?|gdrs?|cdrs?|drs?|cedears?|(?:american |global )?depositary (?:receipts?|shares?))\b/g, " ")
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** Whether a depositary receipt is one on a fund: search lists a fund under the receipt's name. */
export function isFundReceipt(
  line: { type?: string | null; name?: string | null },
  lines: readonly { type?: string | null; name?: string | null }[],
): boolean {
  if (!RECEIPT_TYPE.test(line.type ?? "")) return false;
  const name = receiptFreeName(line.name);
  return !!name && lines.some((other) => other !== line && !RECEIPT_TYPE.test(other.type ?? "")
    && classifyInstrumentKind(other.type ?? "") === "fund" && receiptFreeName(other.name) === name);
}

/** Search's rows with each receipt on a fund (`isFundReceipt`) classed as the fund is. */
export function withFundReceiptsAsFunds<T extends TickerSearchCandidate>(items: T[]): T[] {
  const lines = items.map((item) => item.result ?? {});
  return items.map((item, index) => item.kind === "search" && item.instrumentClass !== "fund" && isFundReceipt(lines[index]!, lines)
    ? { ...item, instrumentClass: "fund" as const }
    : item);
}

/** How the primary-listing choice weighs one of a company's lines. */
export interface WeighedCompanyLine {
  /** `listingDistance`: 0 its own line, 1 a line quoting shares listed elsewhere, 2 a receipt. */
  distance: number;
  /** The search score the service gives the listings people look up most; null when it gives none. */
  score: number | null;
}

/**
 * The line a company's search lists as its primary listing instead of `lead`, the line search put
 * first, often the one-off cross-listing whose short name matched the query (LUFTHANSA on Budapest): its lines go by how far each is from being its own line, then by the search score.
 */
export function primaryCompanyLine<T>(
  lead: T,
  lines: readonly T[],
  weigh: (line: T) => WeighedCompanyLine,
  options: { named?: boolean } = {},
): T {
  const order = (line: T) => lines.indexOf(line);
  const [home] = [...lines].sort((a, b) => weigh(a).distance - weigh(b).distance
    || (weigh(b).score ?? -1) - (weigh(a).score ?? -1) || order(a) - order(b));
  if (!home || home === lead) return lead;
  const [best, first] = [weigh(home), weigh(lead)];
  const closer = best.distance < first.distance;
  const moreSearched = !options.named && best.distance === first.distance && best.score != null
    && (first.score == null || best.score >= first.score * 2);
  return closer || moreSearched ? home : lead;
}

/** A row as `companyLines` weighs it. */
function lineFacts(candidate: TickerSearchCandidate): CompanyLineFacts {
  return {
    name: candidateName(candidate),
    exchange: candidateExchange(candidate),
    receipt: listingDistance(candidate) === 2,
    home: candidate.result?.homeListing === true,
  };
}

/**
 * The rows of another company than a name typed with its legal form means (`otherLegalFormCompany`):
 * Blue Owl Capital Inc.'s lines for "Blue Owl Capital Corporation", which is Blue Owl Capital Corp (OBDC).
 */
export function otherLegalFormRows<T extends TickerSearchCandidate>(items: readonly T[], query: string): Set<T> {
  const other = otherLegalFormCompany(query, items.map(candidateName));
  return new Set(items.filter((item) => other(candidateName(item))));
}

/**
 * Search's rows with those of another company than a name typed with its legal form means
 * (`otherLegalFormRows`) stripped of the marks the service gave them for the name: it compares names without their legal forms, so it can mark OWL (Blue Owl Capital Inc.) with "Blue Owl Capital Corporation" as typed, and as the home line, when the name is OBDC's.
 */
export function withoutOtherLegalFormMarks<T extends TickerSearchCandidate>(items: T[], query: string): T[] {
  const other = otherLegalFormRows(items, query);
  if (other.size === 0) return items;
  const typed = runTogether(query);
  const unmarked = (aliases: string[] | undefined) => aliases?.filter((alias) => runTogether(alias) !== typed);
  return items.map((item) => {
    if (!other.has(item)) return item;
    const { homeListing: _home, nameAliases, result, ...rest } = item;
    const names = unmarked(nameAliases);
    const { homeListing: _resultHome, ...row } = result ?? {};
    return {
      ...rest,
      searchAliases: unmarked(item.searchAliases) ?? [],
      ...names?.length ? { nameAliases: names } : {},
      ...result ? { result: { ...row, searchAliases: unmarked(result.searchAliases) } } : {},
    } as T;
  });
}

/** The rows of `lead`'s company among `items` (`companyLines`): never a line of another business its name is in (Siemens Energy for Siemens). */
function companyRows<T extends TickerSearchCandidate>(lead: T, items: readonly T[]): T[] {
  return companyLines(lead, items.filter((item) => item === lead || isEquityListing(item)), lineFacts);
}

/** `primaryCompanyLine` among `items` of `start`'s company, for the command bar's rows. */
function primaryLineOf<T extends TickerSearchCandidate>(start: T, items: readonly T[], query: string): T {
  const name = candidateName(start);
  const named = !!start.result && namedByService(query, start.result);
  const lines = companyRows(start, items).filter((item) => item === start
    || !named || companyNameExtraWords(candidateName(item), name) != null);
  return primaryCompanyLine(start, lines, (item) => ({
    distance: listingDistance(item), score: item.result?.popularity ?? item.popularity ?? null,
  }), { named });
}

function candidateName(candidate: TickerSearchCandidate): string {
  return candidate.result?.name || candidate.detail.split(" | ")[0] || "";
}

/** How many words two names of one company differ by: Sony Group Corp. is nearer Sony Group ADR than Sony Financial Group. */
function nameGap(left: string, right: string): number {
  return companyNameExtraWords(left, right) ?? companyNameExtraWords(right, left) ?? Number.MAX_SAFE_INTEGER;
}

function isListedEquity(candidate: TickerSearchCandidate): boolean {
  return candidate.kind === "search" && !candidate.saved
    && (candidate.instrumentClass === "equity" || candidate.instrumentClass === "other");
}

/** An equity listing candidate, whether unsaved from search or already saved locally, so saving a home listing never hides it from primary-listing promotion. */
function isEquityListing(candidate: TickerSearchCandidate): boolean {
  return (candidate.kind === "search" || candidate.kind === "ticker")
    && (candidate.instrumentClass === "equity" || candidate.instrumentClass === "other");
}

function nameHoldsQueryWords(query: string, name: string | null | undefined): boolean {
  const asked = normalizeSearchText(query).split(" ").filter(Boolean);
  if (asked.length === 0) return false;
  const words = normalizeSearchText(name ?? "").split(" ").filter(Boolean);
  const held = new Set(words);
  return asked.every((word, index) =>
    held.has(word) || (index === asked.length - 1 && words.some((part) => part.startsWith(word))));
}

function baseFundSymbol(symbol: string): string {
  return normalizeTickerSymbol(symbol).replace(/\.[A-Z]{2,3}$/, "");
}

/**
 * When a name search returns foreign lines of a US fund (such as SPY on ASX/CXA
 * for "SPDR S&P 500") without the US home listing, supplement the US home ETF
 * from the shipped major-listings directory so CLI and TUI rank the primary US
 * listing first even on a fresh profile.
 */
export async function supplementUsFundHomeListings(
  query: string,
  results: readonly InstrumentSearchResult[],
): Promise<InstrumentSearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed || isQualifiedTickerQuery(trimmed)) return [...results];
  const letters = (trimmed.match(/\p{L}/gu) ?? []).length;
  if (letters < 3 || (/\d/.test(trimmed) && !/\s/.test(trimmed))) return [...results];
  const presentUs = new Set(
    results
      .filter((row) => classifyInstrumentKind(row.type) === "fund" && isUsListingExchange(canonicalExchange(row.exchange)))
      .map((row) => baseFundSymbol(row.symbol)),
  );
  const missingSymbols: string[] = [];
  for (const row of results) {
    if (classifyInstrumentKind(row.type) !== "fund") continue;
    if (isUsListingExchange(canonicalExchange(row.exchange))) continue;
    if (/\bUCITS\b/i.test(row.name ?? "")) continue;
    if (!nameHoldsQueryWords(trimmed, row.name)) continue;
    const sym = baseFundSymbol(row.symbol);
    if (!/^[A-Z]{1,5}$/.test(sym) || presentUs.has(sym) || missingSymbols.includes(sym)) continue;
    missingSymbols.push(sym);
    if (missingSymbols.length >= 3) break;
  }
  if (missingSymbols.length === 0) return [...results];
  const missingSet = new Set(missingSymbols);
  const directory = await majorListings();
  const added: InstrumentSearchResult[] = [];
  const seen = new Set<string>();
  for (const [symbol, name, exchange, type, currency, primaryExchange, _home, popularity, more] of directory) {
    const sym = baseFundSymbol(symbol);
    if (!missingSet.has(sym) || seen.has(sym)) continue;
    if (classifyInstrumentKind(type) !== "fund") continue;
    if (!isUsListingExchange(canonicalExchange(exchange))) continue;
    if (!nameHoldsQueryWords(trimmed, name)) continue;
    seen.add(sym);
    const existingAliases = more?.searchAliases ?? [];
    const searchAliases = existingAliases.some((alias) => normalizeSearchText(alias) === normalizeSearchText(trimmed))
      ? existingAliases
      : [...existingAliases, trimmed];
    added.push({
      ...more,
      providerId: more?.providerId ?? "gloomberb-cloud",
      symbol,
      name,
      exchange,
      type,
      ...(currency ? { currency } : {}),
      ...(primaryExchange ? { primaryExchange } : {}),
      homeListing: true,
      ...(popularity != null ? { popularity } : {}),
      searchAliases,
    });
  }
  return added.length > 0 ? [...added, ...results] : [...results];
}

/**
 * The company search lists first is listed under its home line, its common stock on its home exchange,
 * ahead of its depositary receipts: "Sony" and "LVMH" match receipts' tickers (SONY in New York, LVMH in Toronto), and a provider can file Toyota's NYSE receipt before Tokyo's 7203.
 */
export function withHomeListingLead<T extends TickerSearchCandidate>(items: T[], query: string): T[] {
  if (isQualifiedTickerQuery(query)) return items;
  const led = leadWithHomeListing(items, query);
  // A numeric code names a listing. The service also sends it as a search alias
  // on other lines of the issuer (002594 on BYD's Hong Kong line, 1211), so no
  // other code leads the one typed; a zero-padded spelling is the same code (700 is 0700).
  const typed = /^\d+$/.test(query.trim()) ? numericListingCode(query.trim()) : null;
  if (typed == null || led === items || !items.some((item) => numericListingCode(item.symbol) === typed)) return led;
  const moved = led.find((item, index) => items[index] !== item);
  return moved && numericListingCode(moved.symbol) !== typed ? items : led;
}

/** The digits of a numeric listing code without its zero padding, or null for any other symbol. */
function numericListingCode(symbol: string): string | null {
  const code = parsePublicTickerKey(symbol).symbol;
  return /^\d+$/.test(code) ? code.replace(/^0+(?=\d)/, "") : null;
}

function leadWithHomeListing<T extends TickerSearchCandidate>(items: T[], query: string): T[] {
  const namedHome = items.find((item) => item.result?.preferredNameMatch === true && item.homeListing === true
    && item.instrumentClass === "equity" && isEquityListing(item) && item.result && namedByService(query, item.result));
  if (namedHome && items[0] && !items[0].saved) return namedHome === items[0] ? items : moveAhead(items, namedHome, items[0]);
  // A US primary fund listing leads foreign copies and UCITS variants matching the same fund name.
  const firstUnsaved = items.find((item) => !item.saved && item.kind === "search");
  if (firstUnsaved && firstUnsaved.instrumentClass === "fund" && !isUsListingExchange(candidateExchange(firstUnsaved))) {
    const foreignFundSymbols = new Set(
      items
        .filter((item) => !item.saved && item.kind === "search" && item.instrumentClass === "fund"
          && !isUsListingExchange(candidateExchange(item)) && nameHoldsQueryWords(query, candidateName(item)))
        .map((item) => baseFundSymbol(item.symbol)),
    );
    const usFundHome = items.find((item) => !item.saved && item.kind === "search" && item.instrumentClass === "fund"
      && isUsListingExchange(candidateExchange(item))
      && (item.homeListing === true || item.result?.homeListing === true || foreignFundSymbols.has(baseFundSymbol(item.symbol)))
      && nameHoldsQueryWords(query, candidateName(item)));
    if (usFundHome) return moveAhead(items, usFundHome, firstUnsaved);
  }
  const lead = items.find((item) => item.instrumentClass !== "fund" && item.instrumentClass !== "derivative"
    && !answersOnlyByKeyword(item, query));
  if (!lead || !isListedEquity(lead)) return items;
  const typedSymbol = lead.symbol.toUpperCase() === query.trim().toUpperCase();
  // A lettered symbol typed whole is its US listing, as the app resolves a bare symbol (`quote RACE` is Ferrari on
  // NYSE): the company's home line abroad comes right after it rather than ahead.
  const usLead = typedSymbol && readsAsUsTicker(query) && isUsListingExchange(candidateExchange(lead));
  // A name (not a row's symbol) the service answers first with a line it marks as its company's home, every word
  // typed in its name, is that company: "Panasonic" is Panasonic Holdings on JPX, not a Frankfurt line under the
  // name it had before, nor the Malaysian subsidiary that line's company would lead to.
  const served = typedSymbol ? undefined : items.find((item) => item.providerRank === 0);
  if (served && served !== lead && isEquityListing(served) && served.instrumentClass === "equity" && served.result?.homeListing === true
    && lead.result?.homeListing !== true
    && !items.some((item) => item.symbol.toUpperCase() === query.trim().toUpperCase() || (!!item.result && namedByService(query, item.result)))
    && companyNameMatch(query, candidateName(served))?.abbreviated === 0) {
    return moveAhead(items, served, lead);
  }
  const meant = typedSymbol && !isUsListingExchange(candidateExchange(lead)) && !(lead.result && namedByService(query, lead.result))
    // A company's shares under another symbol: an index the code also names (SPX) or the word's own line elsewhere (SAP) is not it.
    ? items.find((item) => item !== lead && isEquityListing(item) && item.instrumentClass === "equity" && !!item.result
      && item.symbol.toUpperCase() !== lead.symbol.toUpperCase() && namedByService(query, item.result))
    : undefined;
  if (meant) return moveAhead(items, meant, lead);
  // A line abroad that only quotes shares listed elsewhere (a German regional venue) gives way to the line the
  // service marks as a company's home under the same symbol: YAR is Yara on Oslo, not Americold on Hanover.
  // A code with digits led by such a line or a receipt is the first line on an exchange of its own, as a bare
  // symbol resolves: 5E2 is Seatrium on SGX, not Energy Recovery's Frankfurt line.
  const abroadLead = typedSymbol && lead.result?.homeListing !== true && !isUsListingExchange(candidateExchange(lead));
  const sameSymbol = (item: T) => item !== lead && isEquityListing(item) && item.symbol.toUpperCase() === lead.symbol.toUpperCase();
  const homeOfSymbol = !abroadLead ? undefined
    : listingDistance(lead) === 1 && items.find((item) => sameSymbol(item) && item.result?.homeListing === true)
      || /\d/.test(query) && listingDistance(lead) >= 1
        && items.find((item) => sameSymbol(item) && listingDistance(item) === 0 && !isPlaceholderLine(item))
      || undefined;
  if (homeOfSymbol) return moveAhead(items, homeOfSymbol, lead);
  const name = candidateName(lead);
  // Another company's lines under the name typed with another legal form never stand for the lead's (OWL for OBDC).
  const otherForm = otherLegalFormRows(items, query);
  const lines = companyRows(lead, items).filter((item) => item !== lead && (otherForm.has(lead) || !otherForm.has(item)));
  const nearest = (candidates: T[]) => [...candidates].sort((a, b) => nameGap(name, candidateName(a)) - nameGap(name, candidateName(b))
    || items.indexOf(a) - items.indexOf(b))[0];
  const marked = lines.filter((item) => item.result?.homeListing === true);
  const own = listingDistance(lead) === 2 ? nearest(lines.filter((item) => listingDistance(item) === 0)) : undefined;
  const home = lead.result?.homeListing === true ? undefined
    : marked.length ? nearest(marked)
    // A listing searched by its own symbol is that listing, as `search` keeps it.
    : typedSymbol ? own
    : primaryLineOf(own ?? lead, [lead, ...lines], query);
  if (!home || home === lead) return items;
  if (!usLead) return moveAhead(items, home, lead);
  const rest = items.filter((item) => item !== home);
  const after = rest.indexOf(lead) + 1;
  return [...rest.slice(0, after), home, ...rest.slice(after)];
}

/**
 * A US ticker typed that is also a large company's short name leads with the US line, as a bare ticker
 * resolves, then the rows the service marks with the word as typed: the company the word names, ahead of the ticker's other rows.
 */
export function withNamedCompanyAfterUsLead<T extends TickerSearchCandidate>(items: T[], query: string): T[] {
  if (isQualifiedTickerQuery(query) || !readsAsUsTicker(query)) return items;
  const typed = normalizeTickerSymbol(query);
  const exact = (item: T) => normalizeTickerSymbol(item.symbol || item.label) === typed;
  const [lead, next] = items;
  if (!lead || lead.kind !== "search" || !exact(lead) || !isUsListingExchange(candidateExchange(lead))) return items;
  const at = next && !exact(next) && next.result?.homeListing === true ? 2 : 1;
  const named = items.slice(at).filter((item) => item.kind === "search" && !exact(item) && !!item.result && namedByService(query, item.result));
  let rest = items.slice(at).filter((item) => !named.includes(item));
  const companyOf = (item: T) => getIssuerGroupKey(item.detail) || item.id;
  const listed = new Set(items.slice(0, at).filter(exact).map(companyOf));
  const copies = rest.filter((item) => {
    if (!exact(item)) return false;
    const further = listed.has(companyOf(item));
    listed.add(companyOf(item));
    return further && item.kind === "search" && !item.saved && item.result?.homeListing !== true
      && !isUsListingExchange(candidateExchange(item));
  });
  const others = rest.filter((item) => !copies.includes(item));
  // A line with no name of its own (a nameless Buenos Aires DK) is no other company the copies would crowd out.
  const ownName = (item: T) => !!item.result?.name?.trim() && !isPlaceholderLine(item);
  const last = others.findLastIndex((item) => exact(item) && ownName(item));
  const crowding = copies.length > 0 && last >= 0 && rest.indexOf(copies[0]!) < rest.indexOf(others[last]!);
  if (!named.length && !crowding) return items;
  if (crowding) rest = [...others.slice(0, last + 1), ...copies, ...others.slice(last + 1)];
  return [...items.slice(0, at), ...named, ...rest];
}

/**
 * The lines the service marks with the word as typed (or whose code it is) on the user's own market,
 * ahead of every other row but the saved ones: for a desk whose market is Hong Kong (the header's Hang Seng, the default of a machine in Hong Kong), "aia" is AIA Group's 1299 before the iShares Asia 50 ETF's AIA, "mtr" MTR Corporation's 0066 before Mesa Royalty Trust, "hsbc" HSBC's 0005 before its London line and its New York receipt, "catl" CATL's 3750 before Catalyst Acquisition and its Shenzhen line.
 */
export function withHomeVenueLead<T extends TickerSearchCandidate>(items: T[], query: string, homeVenue: string | null | undefined): T[] {
  const venue = canonicalExchange(homeVenue ?? "");
  if (!venue || isUsListingExchange(venue) || isQualifiedTickerQuery(query)) return items;
  const typed = normalizeTickerSymbol(query);
  // A code in digits leads only with its own listing, zero padding aside (700 is 0700).
  const code = /^\d+$/.test(typed) ? numericListingCode(typed) : null;
  const lead = items.filter((item) => isListedEquity(item) && item.instrumentClass === "equity" && !!item.result
    && candidateExchange(item) === venue && listingDistance(item) === 0
    && (code != null ? numericListingCode(item.symbol) === code
      : normalizeTickerSymbol(item.symbol) === typed || namedByService(query, item.result)));
  if (lead.length === 0) return items;
  // Behind the saved rows the list opens with.
  const rest = items.filter((item) => !lead.includes(item));
  const at = rest.findIndex((item) => item.kind !== "ticker" && !item.saved);
  return at < 0 ? [...rest, ...lead] : [...rest.slice(0, at), ...lead, ...rest.slice(at)];
}

/** `items` with `home` moved just ahead of `lead`. */
function moveAhead<T>(items: readonly T[], home: T, lead: T): T[] {
  const rest = items.filter((item) => item !== home);
  const at = rest.indexOf(lead);
  return [...rest.slice(0, at), home, ...rest.slice(at)];
}
