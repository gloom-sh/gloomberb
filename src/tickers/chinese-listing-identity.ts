import type { DataProvider } from "../types/data-provider";
import { canonicalExchange, parsePublicTickerKey } from "../utils/exchanges";
import { sameCompanyName } from "./company-name";
import { candidateExchange, parseExplicitVenueQuery, searchTickerCandidates } from "./search";
import { classifyInstrumentKind } from "./search/ranking";
import { equityListingKey } from "./search/mainland-names";
import { readListingNames, type ListingMatches } from "./search/listing-names";
import { exchangeNameDirectory, mainlandNameDirectory } from "./search/name-directories";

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

export interface ResolveChineseListingOptions {
  onFundNameMatch?: (key: string, match: FundNameMatch) => void;
  allowCompactCounter?: boolean;
  dataProvider?: DataProvider;
  /** Test seam: production uses the public ticker search. */
  search?: ChineseListingSearch;
  readNames?: typeof readListingNames;
}

export type ChineseListingIdentityResult =
  | { kind: "resolved"; listings: ResolvedChineseListing[] }
  | { kind: "none"; venue?: string; security: string };

type LocalDirectoryEntry = ResolvedChineseListing;

let localIndexPromise: Promise<Map<string, LocalDirectoryEntry>> | null = null;

function normalizedName(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, "").toUpperCase();
}

function simplifiedDisplayName(name: string, simplified: Record<string, string>): string | undefined {
  const converted = Array.from(name.normalize("NFKC"), (char) => simplified[char] ?? char).join("");
  return converted !== name ? converted : undefined;
}

async function loadLocalIndex(): Promise<Map<string, LocalDirectoryEntry>> {
  if (!localIndexPromise) {
    localIndexPromise = (async () => {
      const [shares, exchange] = await Promise.all([mainlandNameDirectory(), exchangeNameDirectory()]);
      const simplified = exchange.directory.simplified as Record<string, string>;
      const index = new Map<string, LocalDirectoryEntry>();
      const add = (row: (typeof shares.directory.names)[number]) => {
        const key = row.code + ":" + row.exchange;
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
      return index;
    })().catch((error) => {
      localIndexPromise = null;
      throw error;
    });
  }
  return localIndexPromise;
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
  const index = await loadLocalIndex();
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
  return {
    kind: "resolved",
    listings: venue || matches?.compactCounter ? local : await supplementFromProvider(local, raw, index, options, matches?.otherCounters),
  };
}
