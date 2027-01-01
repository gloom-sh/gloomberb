import type { TickerListingRef } from "../types/instrument";
import type { DataProvider } from "../types/data-provider";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { mainlandIndexForCode } from "./terminal-codes";
import { sameCompanyName } from "./company-name";
import { candidateExchange, parseExplicitVenueQuery, searchTickerCandidates } from "./search";
import { classifyInstrumentKind } from "./search/ranking";
import { equityListingKey } from "./search/mainland-names";
import { fundQuery, readListingNames, type ListingMatches } from "./search/listing-names";
import type { SnapshotListing } from "./search/name-snapshot";
import { exchangeNameDirectory, mainlandNameDirectory } from "./search/name-directories";
import { venueFundAlternatives } from "./venue-funds";

/** A listing the Chinese request runner may offer for a read-only action. */
export interface ResolvedChineseListing {
  key: string;
  code: string;
  exchange: string;
  currency: string;
  type: string;
  kind: ReturnType<typeof classifyInstrumentKind>;
  name: string;
  /** Traditional Chinese venue names in Simplified Chinese, for the zh-CN interface. */
  simplifiedName?: string;
  /** Issuer identity supplied by the search source, when it gives one. */
  companyId?: string;
}

/** The identity evidence a search source returned for one listing. */
interface ChineseListingSearchEvidence {
  key: string;
  code: string;
  exchange: string;
  name: string;
  companyId?: string;
  currency?: string;
  type?: string;
}

export type ChineseListingSearch = (
  query: string,
  context: { dataProvider?: DataProvider },
) => Promise<readonly ChineseListingSearchEvidence[]>;

/** Evidence for one local ETF name lookup, separate from the reusable listing identity. */
export interface FundNameMatch {
  source: "current" | "short" | "former";
  name: string;
  manager?: string;
}

export interface FundAlternative {
  listing: ResolvedChineseListing;
  manager: string;
}

export interface ResolveChineseListingOptions {
  onFundAlternatives?: (choices: readonly FundAlternative[]) => void;
  onFundNameMatch?: (key: string, match: FundNameMatch) => void;
  allowCompactCounter?: boolean;
  allowExplicitIndex?: boolean;
  dataProvider?: DataProvider;
  /** Test seam: production uses the public ticker search. */
  search?: ChineseListingSearch;
  readNames?: typeof readListingNames;
}

export type ChineseListingIdentityResult =
  | { kind: "resolved"; listings: ResolvedChineseListing[] }
  | { kind: "none"; venue?: string; security: string };

type LocalDirectoryEntry = ResolvedChineseListing;

interface LocalIndex {
  index: Map<string, LocalDirectoryEntry>;
  funds: Map<string, SnapshotListing>;
}

let localIndexPromise: Promise<LocalIndex> | null = null;

function normalizedName(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, "").toUpperCase();
}

function simplifiedDisplayName(name: string, simplified: Record<string, string>): string | undefined {
  const converted = Array.from(name.normalize("NFKC"), (char) => simplified[char] ?? char).join("");
  return converted !== name ? converted : undefined;
}

async function loadLocalIndex(): Promise<LocalIndex> {
  if (!localIndexPromise) {
    localIndexPromise = (async () => {
      const [shares, exchange] = await Promise.all([mainlandNameDirectory(), exchangeNameDirectory()]);
      const simplified = exchange.directory.simplified as Record<string, string>;
      const index = new Map<string, LocalDirectoryEntry>();
      const funds = new Map<string, SnapshotListing>();
      const add = (row: (typeof shares.directory.names)[number]) => {
        const key = row.code + ":" + row.exchange;
        if (row.type === "ETF" && row.currency === "CNY" && row.manager?.trim()
          && (row.exchange === "SSE" || row.exchange === "SZSE")) funds.set(key, row);
        const simplifiedName = simplifiedDisplayName(row.name, simplified);
        index.set(key, {
          key,
          code: row.code,
          exchange: row.exchange,
          currency: row.currency,
          type: row.type,
          kind: classifyInstrumentKind(row.type),
          name: row.name,
          ...(simplifiedName ? { simplifiedName } : {}),
        });
      };
      for (const row of shares.directory.names) add(row);
      for (const row of exchange.directory.names) add(row);
      return { index, funds };
    })().catch((error) => {
      localIndexPromise = null;
      throw error;
    });
  }
  return localIndexPromise;
}

/** Display only. Never turn an unmatched code into a listing search or a saved key. */
export async function chineseStockName(code: string, listing: TickerListingRef): Promise<string | undefined> {
  const venue = canonicalExchange(listing.exchange);
  if ((listing.type !== "Common Stock" && listing.type !== "EQUITY") || !listing.currency) return;
  if (venue !== "SSE" && venue !== "SZSE" && venue !== "HKEX") return;
  const row = (await loadLocalIndex()).index.get(code + ":" + venue);
  if (row?.type !== "EQUITY" || row.currency !== listing.currency) return;
  return row.simplifiedName ?? row.name;
}

function venueConstraint(raw: string): { baseQuery: string; venueLabel: string; venues: readonly string[] } | null {
  const explicit = parseExplicitVenueQuery(raw);
  if (explicit) return { baseQuery: explicit.baseQuery, venueLabel: explicit.venueLabel, venues: explicit.venues };
  const suffix = /^(.*?)(?:\.(HK|SS|SH|SZ))$/i.exec(raw.trim());
  if (!suffix?.[1]?.trim()) return null;
  const venue = suffix[2]!.toUpperCase() === "HK" ? "HKEX" : suffix[2]!.toUpperCase() === "SZ" ? "SZSE" : "SSE";
  return { baseQuery: suffix[1].trim(), venueLabel: venue, venues: [venue] };
}

/** The local directory rows whose official name equals the typed name. */
function exactLocalListings(matches: ListingMatches | null, rawBase: string): ListingMatches["listings"] {
  if (!matches?.listings.length) return [];
  if (matches.exact) return matches.listings;
  const wanted = normalizedName(rawBase);
  return matches.listings.filter((row) => {
    const names = [row.name, "shortName" in row ? row.shortName : undefined, "former" in row ? row.former?.name : undefined];
    return names.some((name) => typeof name === "string" && normalizedName(name) === wanted);
  });
}

/** Whether the whole text is a published listing name, before an action word inside it is considered. */
export async function isCompleteLocalListingName(
  text: string,
  readNames: typeof readListingNames = readListingNames,
): Promise<boolean> {
  const raw = text.trim();
  if (!raw) return false;
  const matches = await readNames(raw, { required: false });
  return exactLocalListings(matches, raw).length > 0;
}

function resolvedFromLocal(
  row: ListingMatches["listings"][number],
  index: Map<string, LocalDirectoryEntry>,
): ResolvedChineseListing | null {
  const entry = index.get(row.key);
  if (entry) return entry;
  const currency = "currency" in row ? row.currency : "CNY";
  const type = "type" in row ? row.type : "EQUITY";
  return {
    key: row.key,
    code: row.code,
    exchange: row.exchange,
    currency,
    type,
    kind: classifyInstrumentKind(type),
    name: row.name,
  };
}

function fundNameMatch(
  row: ListingMatches["listings"][number],
  listing: ResolvedChineseListing,
  baseQuery: string,
): FundNameMatch | undefined {
  if (!("type" in row) || row.type !== "ETF" || listing.type !== "ETF" || listing.currency !== "CNY"
    || row.exchange !== listing.exchange || row.code !== listing.code || row.name !== listing.name
    || ("currency" in row && row.currency !== listing.currency)) return;

  const wanted = normalizedName(baseQuery);
  const manager = row.manager?.trim();
  if (normalizedName(row.name) === wanted) return { source: "current", name: row.name, manager };
  if (row.shortName && normalizedName(row.shortName) === wanted) return { source: "short", name: row.shortName, manager };
  if (row.former && normalizedName(row.former.name) === wanted) return { source: "former", name: row.former.name, manager };
}

/** A fund row the local directory confirms field by field, with the names it answers to. */
function verifiedFund(row: ListingMatches["listings"][number], { index, funds }: LocalIndex) {
  if (!("type" in row) || row.type !== "ETF") return null;
  const fund = funds.get(row.key);
  const listing = index.get(row.key);
  if (!fund || !listing || row.code !== fund.code || row.exchange !== fund.exchange
    || row.name !== fund.name || row.manager !== fund.manager
    || ("currency" in row && row.currency !== fund.currency)) return null;

  const names = [normalizedName(fund.name)];
  if (fund.shortName && row.shortName === fund.shortName) names.push(normalizedName(fund.shortName));
  const former = fund.former && row.former?.name === fund.former.name ? normalizedName(fund.former.name) : undefined;
  return { names, former, choice: { listing: { ...listing }, manager: row.manager } satisfies FundAlternative };
}

/** The other funds a typed name matches, once the directory confirms that it names `target`. */
function fundAlternatives(
  raw: string,
  matches: ListingMatches,
  target: ResolvedChineseListing,
  directory: LocalIndex,
): FundAlternative[] {
  const explicit = parseExplicitVenueQuery(raw);
  const query = fundQuery(explicit ? explicit.baseQuery + ":" + explicit.typedCode : raw);
  if (!query || /^\d+$/.test(query.text) || (query.exchange && query.exchange !== target.exchange)
    || (explicit && !explicit.venues.includes(target.exchange))) return [];

  const choices = new Map<string, FundAlternative>();
  let verifiedTarget = false;
  for (const row of matches.listings) {
    if (query.exchange && row.exchange !== query.exchange) continue;
    const fund = verifiedFund(row, directory);
    if (!fund) continue;
    if (row.key === target.key) verifiedTarget ||= fund.names.includes(query.text) || fund.former === query.text;
    else if (fund.names.some(name => name.includes(query.text))) choices.set(row.key, fund.choice);
  }
  return verifiedTarget ? [...choices.values()] : [];
}

/** Re-resolve only a canonical local key, without name search or provider evidence. */
export async function recheckFundAlternative(choice: FundAlternative): Promise<ResolvedChineseListing | null> {
  const { listing, manager } = choice;
  if (!/^\d{6}:(SSE|SZSE)$/.test(listing.key) || listing.key !== listing.code + ":" + listing.exchange) return null;
  const local = await loadLocalIndex().catch(() => null);
  const fund = local?.funds.get(listing.key);
  const resolved = local?.index.get(listing.key);
  if (!fund || !resolved || manager !== fund.manager || listing.name !== fund.name
    || listing.exchange !== fund.exchange || listing.code !== fund.code || listing.currency !== fund.currency
    || listing.type !== fund.type || listing.kind !== resolved.kind) return null;
  return { ...resolved };
}

function providerEvidence(query: string, options: ResolveChineseListingOptions): Promise<readonly ChineseListingSearchEvidence[]> {
  if (options.search) return options.search(query, { dataProvider: options.dataProvider });
  if (!options.dataProvider) return Promise.resolve([]);
  return searchTickerCandidates({
    query,
    tickers: new Map(),
    dataProvider: options.dataProvider,
    includeOptionContracts: false,
    localLimit: 0,
    totalLimit: 30,
    searchContext: { limit: 30, interactive: true },
  }).then((candidates) => candidates.flatMap((candidate) => {
    const exchange = canonicalExchange(candidateExchange(candidate));
    const type = candidate.instrumentType ?? candidate.result?.type ?? "";
    const kind = classifyInstrumentKind(type);
    const key = equityListingKey(candidate.symbol, exchange);
    const name = candidate.result?.name?.trim();
    if (!key || !name || !["SSE", "SZSE", "HKEX"].includes(exchange) || (kind !== "equity" && kind !== "fund")) return [];
    return [{
      key,
      code: parsePublicTickerKey(candidate.symbol).symbol,
      exchange,
      name,
      ...(candidate.result?.companyId ? { companyId: candidate.result.companyId } : {}),
      ...(candidate.result?.currency ? { currency: candidate.result.currency } : {}),
      type,
    }];
  }));
}

function resolvedFromProvider(
  evidence: ChineseListingSearchEvidence,
  index: Map<string, LocalDirectoryEntry>,
): ResolvedChineseListing | null {
  const local = index.get(evidence.key);
  if (local) return evidence.companyId ? { ...local, companyId: evidence.companyId } : local;
  const currency = evidence.currency?.trim().toUpperCase()
    ?? (evidence.exchange === "SSE" || evidence.exchange === "SZSE" ? "CNY" : "");
  const type = evidence.type?.trim() || "EQUITY";
  const kind = classifyInstrumentKind(type);
  if (!currency || (kind !== "equity" && kind !== "fund")) return null;
  return {
    key: evidence.key,
    code: evidence.code,
    exchange: evidence.exchange,
    currency,
    type,
    kind,
    name: evidence.name,
    ...(evidence.companyId ? { companyId: evidence.companyId } : {}),
  };
}

function evidenceConfirmsIssuer(
  anchor: ChineseListingSearchEvidence,
  candidate: ChineseListingSearchEvidence,
): boolean {
  if (anchor.companyId && candidate.companyId) return anchor.companyId === candidate.companyId;
  return !!anchor.name && !!candidate.name && sameCompanyName(anchor.name, candidate.name);
}

async function supplementFromProvider(
  local: readonly ResolvedChineseListing[],
  query: string,
  index: Map<string, LocalDirectoryEntry>,
  options: ResolveChineseListingOptions,
  otherCounters?: ReadonlySet<string>,
): Promise<ResolvedChineseListing[]> {
  let evidence: readonly ChineseListingSearchEvidence[];
  try {
    evidence = await providerEvidence(query, options);
  } catch {
    // The local directory is sufficient when the optional related-listing lookup fails.
    return [...local];
  }
  const evidenceByKey = new Map(evidence.map((row) => [row.key, row]));
  const localListings = local.map((listing) => {
    const companyId = evidenceByKey.get(listing.key)?.companyId;
    return companyId && !listing.companyId ? { ...listing, companyId } : listing;
  });
  const anchors = localListings
    .map((listing) => evidenceByKey.get(listing.key))
    .filter((row): row is ChineseListingSearchEvidence => row !== undefined);
  if (anchors.length === 0) return [...localListings];

  const seen = new Set(localListings.map((listing) => listing.key));
  const listings = [...localListings];
  for (const candidate of evidence) {
    if (otherCounters?.has(candidate.key)) continue;
    if (seen.has(candidate.key) || !anchors.some((anchor) => evidenceConfirmsIssuer(anchor, candidate))) continue;
    const resolved = resolvedFromProvider(candidate, index);
    if (!resolved) continue;
    seen.add(candidate.key);
    listings.push(resolved);
  }
  return listings;
}

/**
 * Resolve a Chinese security phrase to its official listings without writing
 * securities, collections, or cached quotes. A complete local name wins over
 * any related listing that a search source might also return under the same
 * query alias.
 */
export async function resolveChineseListingIdentity(
  securityText: string,
  options: ResolveChineseListingOptions = {},
): Promise<ChineseListingIdentityResult> {
  const raw = securityText.trim();
  if (!raw) return { kind: "none", security: raw };
  const venue = venueConstraint(raw);
  const directory = await loadLocalIndex();
  const { index } = directory;
  const baseQuery = venue?.baseQuery ?? raw;

  if (/^\d{1,6}$/.test(baseQuery)) {
    let listings = [...index.values()].filter((entry) => entry.code === baseQuery);
    if (listings.length === 0 && venue) {
      const padded = baseQuery.length <= 4
        ? baseQuery.padStart(4, "0")
        : baseQuery.length <= 5 ? baseQuery.padStart(5, "0") : baseQuery.padStart(6, "0");
      listings = [...index.values()].filter((entry) => entry.code === padded);
    }
    if (venue) listings = listings.filter((entry) => venue.venues.includes(entry.exchange));
    // Check the original code, never a padded one. Bare numbers can name stocks on other markets.
    if (options.allowExplicitIndex && baseQuery.length === 6 && venue?.venues.length === 1) {
      const match = mainlandIndexForCode(baseQuery);
      if (match && match.exchange === venue.venues[0]) {
        const key = baseQuery + ":" + match.exchange;
        if (listings.some(row => row.type !== "INDEX" || row.currency !== "CNY")) {
          return { kind: "none", venue: venue.venueLabel, security: baseQuery };
        }
        return { kind: "resolved", listings: [{
          key, code: baseQuery, exchange: match.exchange, name: match.names[0]!,
          currency: "CNY", type: "INDEX", kind: classifyInstrumentKind("INDEX"),
        }] };
      }
    }
    if (listings.length === 0) {
      return { kind: "none", ...(venue ? { venue: venue.venueLabel } : {}), security: baseQuery };
    }
    return { kind: "resolved", listings };
  }

  const matches = await (options.readNames ?? readListingNames)(raw, { required: true });
  const rows = matches?.compactCounter && options.allowCompactCounter
    ? matches.listings
    : exactLocalListings(matches, baseQuery);
  if (rows.length === 0) {
    if (options.onFundAlternatives && matches && venue?.venues.length === 1) {
      const choices = venueFundAlternatives(raw, matches, (row) => verifiedFund(row, directory));
      if (choices.length) options.onFundAlternatives(choices);
    }
    return { kind: "none", ...(venue ? { venue: venue.venueLabel } : {}), security: baseQuery };
  }
  const seen = new Set<string>();
  const local = rows.flatMap((row) => {
    if (seen.has(row.key)) return [];
    seen.add(row.key);
    const resolved = resolvedFromLocal(row, index);
    if (options.onFundNameMatch && resolved && index.has(row.key) && (!venue || venue.venues.includes(row.exchange))) {
      const match = fundNameMatch(row, resolved, baseQuery);
      if (match) options.onFundNameMatch(row.key, match);
    }
    return resolved ? [resolved] : [];
  });
  if (local.length === 0) {
    return { kind: "none", ...(venue ? { venue: venue.venueLabel } : {}), security: baseQuery };
  }
  const listings = venue || matches?.compactCounter
    ? local
    : await supplementFromProvider(local, raw, index, options, matches?.otherCounters);
  if (options.onFundAlternatives && matches && listings.length === 1 && listings[0]?.type === "ETF") {
    const choices = fundAlternatives(raw, matches, listings[0], directory);
    if (choices.length) options.onFundAlternatives(choices);
  }
  return { kind: "resolved", listings };
}
