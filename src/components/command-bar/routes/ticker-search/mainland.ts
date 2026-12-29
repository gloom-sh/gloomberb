import { useEffect, useState } from "react";
import { logFailure } from "../../../../utils/log-failure";
import type { TickerRecord } from "../../../../types/ticker";
import { t, tf } from "../../../../i18n";
import { canonicalExchange, parsePublicTickerKey } from "../../../../utils/exchanges";
import { exchangeNameDirectory, mainlandNameDirectory } from "../../../../tickers/search/name-directories";
import { parseExplicitVenueQuery } from "../../../../tickers/search/ranking";
import { foldTypedText } from "../../../../utils/typed-text";
import { isCounterName, equityListingKey, readEquityNames } from "../../../../tickers/search/mainland-names";
import { namesCounter, readListingNames, type ListingMatches } from "../../../../tickers/search/listing-names";
import type { ResultItem } from "../../list/model";
import type { OpenDescription } from "../root/shortcut-items";
import { isExactTickerResultMatch, ROOT_INSTRUMENTS_CATEGORY, ROOT_INSTRUMENTS_LIMIT, SEARCH_BUSY_ITEM_ID, SEARCH_ERROR_ITEM_ID } from "./results";

/** Separate from provider results and their cache. A late chunk can only contribute to its own query. */
export function useEquityNames(query: string | null, allowPinyin: boolean): Suggestions | null {
  const [answer, setAnswer] = useState<{ query: string; allowPinyin: boolean; matches: Suggestions | null } | null>(null);
  useEffect(() => {
    if (!query) return;
    let current = true;
    const counter = isCounterName(query);
    // An RMB name needs an answer: a directory that did not load has not ruled the name out.
    readListingSuggestions(query, counter, allowPinyin).then(async (matches) => {
      // An RMB line under a suffix or venue it is not listed with keeps Hong Kong rows a choice.
      const answered = matches ?? (await namesCounter(query) ? { listings: [], exact: false, otherCounters: new Set<string>() } : null);
      if (current) setAnswer({ query, allowPinyin, matches: answered });
    }).catch(logFailure("command-bar", "Could not show local listing matches"));
    return () => { current = false; };
  }, [query, allowPinyin]);
  if (answer && answer.query === query && answer.allowPinyin === allowPinyin) return answer.matches;
  if (query && allowPinyin && pinyinQuery(query)) return { listings: [], exact: false, pinyin: foldTypedText(query) };
  // Until the directory verifies a typed RMB name, a provider can offer its HKD sibling.
  return query && (isCounterName(query) || companyQuery(query)) ? { listings: [], exact: false } : null;
}

/** Another currency than the RMB line's. A missing one says nothing, and brokers file these lines under CNH. */
function conflictsWithCounter(currency: string | undefined): boolean {
  return !!currency && currency !== "CNY" && currency !== "CNH";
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
    if (![metadata.currency, ...(metadata.broker_contracts ?? []).map((contract) => contract.currency)]
      .some(conflictsWithCounter)) continue;
    return conflictNote(line.key);
  }
  return null;
}

function conflictNote(key: string): ResultItem {
  return {
    id: "counter-conflict:" + key, kind: "info", category: ROOT_INSTRUMENTS_CATEGORY,
    label: t("Could not verify listing") + " · " + key, detail: "", disabled: true, action: () => {},
  };
}

function searchRowKey(row: ResultItem): string {
  const venue = row.listing?.exchange === "SMART"
    ? row.instrument?.primaryExchange || row.right
    : row.listing?.exchange || row.right;
  return equityListingKey(row.label, venue);
}

/** A directory row and the same listing in a later provider answer share the user's selection. */
export function equitySelectionId(row: ResultItem, matches: Suggestions | null): string {
  if (!matches?.pinyin || row.disabled || (row.kind !== "ticker" && row.kind !== "search") || row.contractKey) return row.id;
  return "mainland:" + searchRowKey(row);
}

export function appendEquityRows(
  rows: ResultItem[], matches: Suggestions | null, open: OpenDescription, tickers?: ReadonlyMap<string, TickerRecord>,
): ResultItem[] {
  if (!matches) return rows;
  const { pinyin } = matches;
  if (pinyin) {
    // A real symbol can arrive before or after the directory. Only that literal may take Enter.
    const symbol = (parseExplicitVenueQuery(pinyin)?.baseQuery ?? pinyin.trim()).toUpperCase();
    rows = rows.map(row => isExactTickerResultMatch(row, pinyin) && parsePublicTickerKey(row.label).symbol === symbol
      ? row : { ...row, defaultSelectable: false });
    if (!matches.listings.length) return rows;
  }
  const count = matches.listings.length;
  if (!count) {
    return rows.map((row) => matches.otherCounters && !searchRowKey(row).endsWith(":HKEX")
      ? row : { ...row, defaultSelectable: false });
  }
  const { alias } = matches;
  const saved = alias ? rows.filter(row =>
    row.kind === "ticker" && (row.name === alias || row.searchAliases?.includes(alias))
  ) : [];
  const conflict = tickers && !pinyin ? counterConflictItem(matches.listings, tickers) : null;
  const fundCount = matches.listings.every((listing) => "type" in listing) ? matches.fundCount : undefined;
  const hasHK = matches.listings.some((listing) => listing.exchange === "HKEX");
  const remaining = new Map(matches.listings.map((listing) => [listing.key, listing]));
  // A saved listing can be absent from the search rows when its name is written in another script.
  const conflicts = new Set<string>();
  if (pinyin && tickers) {
    for (const record of tickers.values()) {
      const key = equityListingKey(record.metadata.ticker, record.metadata.exchange);
      const listing = remaining.get(key);
      if (listing && !matchesCurrency(undefined, listing, record)) conflicts.add(key);
    }
  }
  // A late local answer must precede the non-actionable provider status, even in ranked sections.
  const status = rows.find(row => row.id === SEARCH_ERROR_ITEM_ID || row.id === SEARCH_BUSY_ITEM_ID);
  const merged: ResultItem[] = [];
  for (const row of rows) {
    if (row.id === "no-results" || row === status) continue;
    if (row.kind !== "ticker" && row.kind !== "search") {
      merged.push(row);
      continue;
    }
    const key = searchRowKey(row);
    if (matches.otherCounters?.has(key) || conflicts.has(key)) continue;
    const listing = remaining.get(key);
    if (pinyin && listing) {
      remaining.delete(key);
      if (matchesCurrency(row, listing)) merged.push(row);
      else conflicts.add(key);
      continue;
    }
    if (alias) {
      remaining.delete(key);
      const uniqueSaved = !conflict && saved.length === 1 && saved[0] === row;
      const verified = uniqueSaved && (!listing || matchesSavedCurrency(row, listing, tickers?.get(row.label)));
      merged.push(verified ? row : { ...row, defaultSelectable: false });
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
      label: fundCount ? tf("{count} ETFs · choose a listing", { count: fundCount })
        : hasHK ? tf("{count} local matches · refine or choose a listing", { count })
        : tf("{count} mainland matches · refine or choose a listing", { count }),
      detail: "", action: () => {},
    });
  }
  if (conflict) merged.push(conflict);
  for (const key of conflicts) {
    remaining.delete(key);
    merged.push(conflictNote(key));
  }
  for (const listing of [...remaining.values()].slice(0, ROOT_INSTRUMENTS_LIMIT)) {
    const { name, key } = listing;
    const type = "type" in listing ? listing.type : undefined;
    // Use DES's normal qualified lookup only on selection. Snapshot rows are not provider contracts.
    merged.push({
      id: "mainland:" + key, kind: "search", category: ROOT_INSTRUMENTS_CATEGORY,
      label: key, name, detail: name, badge: type ?? (listing.exchange === "HKEX" ? listing.currency : alias || pinyin ? "CNY" : "EQ"), translate: false,
      ...("manager" in listing ? { lines: [{ segments: [{ text: listing.manager }] }] } : {}),
      instrumentType: type,
      defaultSelectable: type === "INDEX" || ((matches.exact || matches.compactCounter === true) && count === 1 && !conflict),
      action: () => open(key), secondaryAction: () => open(key, { forceNewPane: true }),
    });
  }
  if (status) {
    merged.push({
      ...status, disabled: true, category: ROOT_INSTRUMENTS_CATEGORY,
      label: status.id === SEARCH_BUSY_ITEM_ID ? "Online search busy · local matches only" : "Online search failed · local matches only",
    });
  }
  return merged;
}

function matchesSavedCurrency(row: ResultItem, listing: ListingMatches["listings"][number], saved?: TickerRecord): boolean {
  const metadata = saved?.metadata;
  if (!metadata || equityListingKey(metadata.ticker, metadata.exchange) !== listing.key) return false;
  return matchesCurrency(row, listing, saved);
}

function matchesCurrency(row: ResultItem | undefined, listing: ListingMatches["listings"][number], saved?: TickerRecord): boolean {
  const expected = listing.exchange === "HKEX" ? listing.currency : "CNY";
  const currencies = [saved?.metadata.currency, row?.listing?.currency, row?.instrument?.currency,
    ...(saved?.metadata.broker_contracts ?? []).map(contract => contract.currency)];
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
  pinyin?: string;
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

const nicknameReadings = new Map([
  ["maotai", "茅台"], ["mao tai", "茅台"],
  ["zhaohang", "招行"], ["zhao hang", "招行"],
]);

export function isSpokenTicker(raw: string): boolean {
  return nicknameReadings.has(foldTypedText(raw).trim().toLowerCase().replace(/ +/g, " "));
}

function pinyinQuery(raw: string) {
  const input = foldTypedText(raw).trim().toLowerCase().replaceAll("ü", "v");
  if (!/^[a-z ]+(?:(?: *: *[a-z]+)+|\.(?:hk|ss|sh|sz))?$/.test(input)) return null;
  const explicit = parseExplicitVenueQuery(input);
  const suffix = /\.(hk|ss|sh|sz)$/.exec(input)?.[1];
  const text = (explicit?.baseQuery ?? (suffix ? input.slice(0, -3) : input)).replace(/ +/g, " ");
  const alias = nicknameReadings.get(text);
  if (!alias && !/^[a-z]{1,6}(?: [a-z]{1,6})+$/.test(text)) return null;
  const exchange = explicit ? canonicalExchange(explicit.typedCode)
    : suffix ? (suffix === "hk" ? "HKEX" : suffix === "sz" ? "SZSE" : "SSE") : undefined;
  if (exchange !== undefined && exchange !== "HKEX" && exchange !== "SSE" && exchange !== "SZSE") return null;
  return { text, alias, exchange } as const;
}

async function separatedReading({ text, exchange }: NonNullable<ReturnType<typeof pinyinQuery>>) {
  const [mainland, hk] = await Promise.all([
    exchange === "HKEX" ? null : mainlandNameDirectory(),
    exchange && exchange !== "HKEX" ? null : exchangeNameDirectory(),
  ]);
  const shares = mainland?.findNames({ text, chinese: false, exchange: exchange === "HKEX" ? undefined : exchange });
  const counters = hk?.findHongKongNames(text, false);
  return [...(shares?.listings ?? []), ...(counters?.listings ?? [])];
}

export async function readListingSuggestions(raw: string, required = false, allowPinyin = true): Promise<Suggestions | null> {
  const reading = allowPinyin && pinyinQuery(raw);
  if (reading) {
    const literal = await readListingNames(raw, { required: true });
    if (literal?.exact) return literal;
    const { alias, exchange } = reading;
    const suffix = exchange ? ":" + exchange : "";
    const company = alias && companyAliases.get(alias)?.[0];
    const published = company ? await readEquityNames(company + suffix, true) : null;
    const extra = !company ? await separatedReading(reading) : published?.exact ? published.listings : null;
    if (!extra?.length) return literal;
    const listings = new Map(literal?.listings.map(row => [row.key, row]));
    for (const row of extra) listings.set(row.key, row);
    return { listings: [...listings.values()], exact: false, pinyin: foldTypedText(raw) };
  }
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
