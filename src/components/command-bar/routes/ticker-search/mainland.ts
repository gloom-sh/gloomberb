import { useEffect, useState } from "react";
import { logFailure } from "../../../../utils/log-failure";
import type { TickerRecord } from "../../../../types/ticker";
import { getLanguage, t, tf } from "../../../../i18n";
import { parseExplicitVenueQuery } from "../../../../tickers/search/ranking";
import { foldTypedText } from "../../../../utils/typed-text";
import { conflictsWithCounter, equityListingKey, isCounterName, readEquityNames, savedRowConflictsWithCounter } from "../../../../tickers/search/mainland-names";
import { namesCounter, readListingNames, type ListingMatches } from "../../../../tickers/search/listing-names";
import type { ResultItem } from "../../list/model";
import type { OpenDescription } from "../root/shortcut-items";
import { ROOT_INSTRUMENTS_CATEGORY, ROOT_INSTRUMENTS_LIMIT, SEARCH_BUSY_ITEM_ID, SEARCH_ERROR_ITEM_ID, searchRetryLines } from "./results";

export interface LocalNames {
  matches: Suggestions | null;
  /** `failed` is a directory that did not load, or not yet: it has ruled nothing out, and a late answer still shows. */
  state: "pending" | "failed" | "answered";
}

/** How long typed text waits for the directory. A slow download still answers first, a hung one no longer holds Enter. */
const NAMES_WAIT_MS = 5_000;

/** Whether only the directory can settle the typed name, and it has not. */
export function awaitsLocalNames({ matches, state }: LocalNames): boolean {
  return state !== "answered" && matches?.listings.length === 0;
}

/** Reads the local names for `query` and shows what they answer, once or, after a slow load, twice. Returns how to stop. */
export function followLocalNames(
  query: string,
  show: (names: LocalNames) => void,
  { read = readListingSuggestions, wait = NAMES_WAIT_MS }: { read?: typeof readListingSuggestions; wait?: number } = {},
): () => void {
  let current = true;
  const timer = setTimeout(() => show({ matches: unverified(query), state: "failed" }), wait);
  const settle = (names: LocalNames) => {
    clearTimeout(timer);
    if (current) show(names);
  };
  read(query, { required: true }).then(async (matches) => {
    // An RMB line under a suffix or venue it is not listed with keeps Hong Kong rows a choice.
    settle({
      matches: matches ?? (await namesCounter(query) ? { listings: [], exact: false, otherCounters: new Set<string>() } : null),
      state: "answered",
    });
  }).catch(async (error) => {
    logFailure("command-bar", "Could not read every local listing name")(error);
    // One directory can load without the other. An RMB name or a nickname needs both.
    settle({ matches: unverified(query) ?? await read(query), state: "failed" });
  }).catch(logFailure("command-bar", "Could not show local listing matches"));
  return () => {
    current = false;
    clearTimeout(timer);
  };
}

/** Separate from provider results and their cache. A late chunk can only contribute to its own query. */
export function useEquityNames(query: string | null): LocalNames {
  const [answer, setAnswer] = useState<LocalNames & { query: string } | null>(null);
  useEffect(() => query ? followLocalNames(query, (names) => setAnswer({ query, ...names })) : undefined, [query]);
  if (answer && answer.query === query) return answer;
  return { matches: unverified(query), state: query ? "pending" : "answered" };
}

/** `rows` with why none of them is the default: the local names did not load, which is not the same as no match. */
export function noteLocalNamesFailed(rows: ResultItem[]): ResultItem[] {
  if (rows.some(isSearchStatusRow)) return rows;
  return [...rows.filter((row) => row.id !== "no-results"), {
    id: "local-names-failed", kind: "info", category: ROOT_INSTRUMENTS_CATEGORY, disabled: true,
    label: t("Search failed"), detail: "", action: () => {},
    lines: [{ segments: [{ text: t("Try again in a moment"), emphasis: "muted" }] }],
  }];
}

function isSearchStatusRow(row: ResultItem): boolean {
  return row.id === SEARCH_ERROR_ITEM_ID || row.id === SEARCH_BUSY_ITEM_ID;
}

/** Until the directory verifies a typed RMB name or nickname, a provider can offer its HKD sibling or another company. */
function unverified(query: string | null): Suggestions | null {
  return query && (isCounterName(query) || companyQuery(query)) ? { listings: [], exact: false } : null;
}

/**
 * The note for an RMB line saved in another currency. The saved row need not match the typed name, and search
 * results can omit its currency. The other rows stay, with none of them the default.
 */
export function counterConflictItem(
  listings: readonly { key: string; exchange: string; currency?: string }[],
  tickers: ReadonlyMap<string, TickerRecord>,
): ResultItem | null {
  const line = listings[0];
  if (listings.length !== 1 || line?.exchange !== "HKEX" || line.currency !== "CNY") return null;
  for (const { metadata } of tickers.values()) {
    if (equityListingKey(metadata.ticker, metadata.exchange) !== line.key) continue;
    if (!savedRowConflictsWithCounter(metadata)) continue;
    return {
      id: "counter-conflict:" + line.key, kind: "info", category: ROOT_INSTRUMENTS_CATEGORY,
      label: t("Could not verify listing") + " · " + line.key, detail: "", disabled: true, action: () => {},
    };
  }
  return null;
}

function searchRowKey(row: ResultItem): string {
  const venue = row.listing?.exchange === "SMART"
    ? row.instrument?.primaryExchange || row.right
    : row.listing?.exchange || row.right;
  return equityListingKey(row.label, venue);
}

export function appendEquityRows(
  rows: ResultItem[], matches: Suggestions | null, open: OpenDescription, tickers?: ReadonlyMap<string, TickerRecord>,
): ResultItem[] {
  if (!matches) return rows;
  const count = matches.listings.length;
  if (!count) {
    return rows.map((row) => matches.otherCounters && !searchRowKey(row).endsWith(":HKEX")
      ? row : { ...row, defaultSelectable: false });
  }
  const { alias } = matches;
  const saved = alias ? rows.filter(row =>
    row.kind === "ticker" && (row.name === alias || row.searchAliases?.includes(alias))
  ) : [];
  const conflict = tickers ? counterConflictItem(matches.listings, tickers) : null;
  const fundCount = matches.listings.every((listing) => "type" in listing) ? matches.fundCount : undefined;
  const hasHK = matches.listings.some((listing) => listing.exchange === "HKEX");
  const remaining = new Map(matches.listings.map((listing) => [listing.key, listing]));
  // Count the directory before merging saved rows and limiting the visible suggestions.
  let mixedLabel: string | undefined;
  if (fundCount && getLanguage() === "zh-CN") {
    let indices = 0;
    let funds = 0;
    for (const listing of remaining.values()) {
      if ("type" in listing && listing.type === "INDEX") indices++;
      if ("type" in listing && listing.type === "ETF") funds++;
    }
    if (indices && funds) mixedLabel = tf("{indices} indices · {funds} ETFs", { indices, funds });
  }
  // A late local answer must precede the non-actionable provider status, even in ranked sections.
  const status = rows.find(isSearchStatusRow);
  const merged: ResultItem[] = [];
  for (const row of rows) {
    if (row.id === "no-results" || row === status) continue;
    if (row.kind !== "ticker" && row.kind !== "search") {
      merged.push(row);
      continue;
    }
    const key = searchRowKey(row);
    if (matches.otherCounters?.has(key)) continue;
    const listing = remaining.get(key);
    if (alias) {
      remaining.delete(key);
      const uniqueSaved = !conflict && saved.length === 1 && saved[0] === row;
      const verified = uniqueSaved && !!listing && matchesSavedCurrency(row, listing, tickers?.get(row.label));
      merged.push(verified ? row : { ...(listing ? labelNicknameRow(row, listing) : row), defaultSelectable: false });
      continue;
    }
    if (!listing) {
      const unverified = conflict || matches.compactCounter || (matches.otherCounters && key.endsWith(":HKEX"));
      merged.push(unverified ? { ...row, defaultSelectable: false } : row);
      continue;
    }
    remaining.delete(key);
    if (listing.exchange === "HKEX" && listing.currency === "CNY"
      && (conflict || [row.listing?.currency, row.instrument?.currency].some(conflictsWithCounter))) {
      merged.push({ ...row, defaultSelectable: false });
      continue;
    }
    if ("manager" in listing) {
      if (row.contractKey || row.stoppedTrading || (row.listing?.currency && row.listing.currency !== "CNY")) {
        merged.push(row);
        continue;
      }
      merged.push({
        ...row, badge: "ETF", instrumentType: "ETF",
        name: row.kind === "ticker" && row.name ? row.name : listing.name,
        lines: [{ segments: [{ text: listing.manager }] }, ...(row.lines ?? [])],
        defaultSelectable: count > 1 ? false : row.defaultSelectable,
      });
      continue;
    }
    const keepName = row.kind === "ticker" || row.name?.includes(listing.name);
    merged.push({
      ...row,
      ...(!keepName ? { name: [listing.name, row.name].filter(Boolean).join(" · ") } : {}),
      ...(listing.exchange === "HKEX" ? { badge: listing.currency } : {}),
      ...(hasHK && count > 1 ? { defaultSelectable: false } : {}),
    });
  }
  if (count > 1 && (remaining.size || hasHK || matches.fundCount)) {
    merged.push({
      id: "mainland:count", kind: "info", category: ROOT_INSTRUMENTS_CATEGORY, disabled: true,
      label: mixedLabel ?? (fundCount ? tf("{count} ETFs · choose a listing", { count: fundCount })
        : hasHK ? tf("{count} local matches · refine or choose a listing", { count })
        : tf("{count} mainland matches · refine or choose a listing", { count })),
      detail: "", action: () => {},
    });
  }
  if (conflict) merged.push(conflict);
  for (const listing of [...remaining.values()].slice(0, ROOT_INSTRUMENTS_LIMIT)) {
    const { name, key } = listing;
    const type = "type" in listing ? listing.type : undefined;
    // Use DES's normal qualified lookup only on selection. Snapshot rows are not provider contracts.
    merged.push({
      id: "mainland:" + key, kind: "search", category: ROOT_INSTRUMENTS_CATEGORY,
      label: key, name, detail: name, badge: type ?? (listing.exchange === "HKEX" ? listing.currency : alias ? "CNY" : "EQ"), translate: false,
      ...("manager" in listing ? { lines: [{ segments: [{ text: listing.manager }] }] } : {}),
      instrumentType: type,
      defaultSelectable: type === "INDEX" || ((matches.exact || matches.compactCounter === true) && count === 1 && !conflict),
      action: () => open(key), secondaryAction: () => open(key, { forceNewPane: true }),
    });
  }
  if (status) {
    merged.push({
      ...status, disabled: true, category: ROOT_INSTRUMENTS_CATEGORY,
      ...(count && !rows.some(row => row.kind === "search" || row.kind === "ticker") && status.label === "Search failed"
        ? { label: "Online search failed · local matches" } : {}),
      lines: count ? searchRetryLines(true) : status.lines,
    });
  }
  return merged;
}

/** An online row for a listing the nickname names, with the currency and the name the local rows beside it show. */
function labelNicknameRow(row: ResultItem, listing: ListingMatches["listings"][number]): ResultItem {
  const currency = listing.exchange === "HKEX" ? listing.currency : "CNY";
  if (row.kind !== "search" || [row.listing?.currency, row.instrument?.currency].some((known) => known && known !== currency)) return row;
  return { ...row, badge: currency, name: row.name?.includes(listing.name) ? row.name : [listing.name, row.name].filter(Boolean).join(" · ") };
}

function matchesSavedCurrency(row: ResultItem, listing: ListingMatches["listings"][number], saved?: TickerRecord): boolean {
  const expected = listing.exchange === "HKEX" ? listing.currency : "CNY";
  const metadata = saved?.metadata;
  if (!metadata || equityListingKey(metadata.ticker, metadata.exchange) !== listing.key) return false;
  const currencies = [metadata.currency, row.listing?.currency, row.instrument?.currency,
    ...(metadata.broker_contracts ?? []).map(contract => contract.currency)];
  return !currencies.some(currency => expected === "CNY" ? conflictsWithCounter(currency) : currency && currency !== expected);
}

// Only the interactive search may expand these terms. Resolvers require a published name.
const companyAliases = new Map([
  ["茅台", ["贵州茅台"]],
  ["招行", ["招商银行"]],
  ["工行", ["工商银行"]],
  ["农行", ["农业银行"]],
  ["建行", ["建设银行"]],
  ["中行", ["中国银行"]],
  ["交行", ["交通银行"]],
  ["中移动", ["中国移动"]],
  ["中石油", ["中国石油", "中国石油股份"]],
  ["中石化", ["中国石化", "中国石油化工股份"]],
  ["中海油", ["中国海油", "中国海洋石油"]],
]);

interface Suggestions extends ListingMatches {
  alias?: string;
}

function companyQuery(raw: string) {
  if (!/\p{Script=Han}/u.test(raw)) return null;
  const explicit = parseExplicitVenueQuery(raw);
  const input = foldTypedText(raw).trim();
  const alias = explicit?.baseQuery ?? input.replace(/\.(HK|SS|SH|SZ)$/i, "");
  const names = companyAliases.get(alias);
  if (!names) return null;
  const suffix = explicit ? ":" + explicit.typedCode : input.slice(alias.length);
  return { alias, names, suffix };
}

export async function readListingSuggestions(raw: string, { required = false } = {}): Promise<Suggestions | null> {
  const query = companyQuery(raw);
  const literal = await readListingNames(raw, { required: required || !!query });
  if (!query || literal?.exact) return literal;

  // Keep published prefixes first. A longer name can itself be a prefix on another market.
  const matches = await Promise.all(query.names.map(name => readEquityNames(name + query.suffix, true)));
  const listings = new Map(literal?.listings.map(row => [row.key, row]));
  for (const match of matches) {
    if (!match?.exact) continue;
    for (const row of match.listings) {
      if (!listings.has(row.key)) listings.set(row.key, row);
    }
  }
  if (!listings.size) return null;
  return { ...literal, listings: [...listings.values()], exact: false, alias: query.alias };
}
