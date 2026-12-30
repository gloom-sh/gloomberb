import { mainlandIndexForName } from "../terminal-codes";
import type { FundListing, FundQuery, ListingMatches } from "./listing-names";
import snapshot from "./exchange-names.json";
import { decodeNames } from "./name-snapshot";
import { findNames, indexName } from "./name-index";
import type { EquityMatches, HongKongListing } from "./mainland-names";

export const directory = { ...snapshot, names: decodeNames(snapshot) };

const simplified: Record<string, string> = snapshot.simplified;
export function foldName(text: string): string {
  return Array.from(text.normalize("NFKC").toLowerCase(), (char) => simplified[char] ?? char).join("");
}

const hkdCounters = new Map<string, string>();
const rows = directory.names.flatMap(({ code, exchange, type, name, currency, reading, hkdCounter }) => {
  if (exchange !== "HKEX" || type !== "EQUITY" || !/\p{Script=Han}/u.test(name)) return [];
  const listing: HongKongListing = { code, exchange, name, currency, key: code + ":HKEX" };
  if (currency === "CNY" && hkdCounter) hkdCounters.set(listing.key, hkdCounter + ":HKEX");
  const text = foldName(name);
  // The base name matches both counters. An explicit marker selects the published line.
  const stem = text.replace(/-(?:sw|w|s|b|p|pf)?r?$/, "");
  return [indexName(listing, text, reading, stem)];
});

// Index only published pairs. A bare R is also accepted for a paired WR or SWR line.
const hkdKeys = new Set(rows.filter(({ listing }) => listing.currency === "HKD").map(({ listing }) => listing.key));
const compactCounters = new Map<string, HongKongListing | null>();
for (const { listing, text } of rows) {
  const sibling = hkdCounters.get(listing.key);
  const match = /^([\p{Script=Han}]+)-(swr|wr|r)$/u.exec(text);
  if (!match || !sibling || !hkdKeys.has(sibling)) continue;
  for (const suffix of new Set([match[2]!, "r"])) {
    const key = match[1]! + suffix;
    compactCounters.set(key, compactCounters.has(key) ? null : listing);
  }
}

export function findHongKongNames(text: string, chinese: boolean): EquityMatches | null {
  const result = findNames(rows, { text, chinese });
  if (!chinese) return result;
  if (/-[a-z]*r$/.test(text)) {
    // Accept 小米集团-R for the published 小米集團－ＷＲ. Exclude only the HKEX-paired HKD line.
    const base = text.replace(/-[a-z]*r$/, "");
    const listings = rows.filter((row) => row.listing.currency === "CNY"
      && (row.text === text || (text.endsWith("-r") && row.alias === base))).map((row) => row.listing);
    if (!listings.length) return null;
    const otherCounters = new Set<string>();
    for (const listing of listings) {
      const sibling = hkdCounters.get(listing.key);
      if (sibling) otherCounters.add(sibling);
    }
    return { exact: true, listings, otherCounters };
  }
  if (result?.exact || text.includes("-")) return result;
  const counter = compactCounters.get(text);
  if (counter) {
    return {
      exact: false,
      compactCounter: true,
      listings: [counter],
      otherCounters: new Set([hkdCounters.get(counter.key)!]),
    };
  }
  // Sector words such as 銀行 and 集團 often appear at the end of the short name.
  const listings = rows.filter((row) => row.text.includes(text)).map((row) => row.listing);
  return listings.length ? { exact: false, listings } : null;
}

const publishedFundNames = new Set<string>();
const funds = directory.names.flatMap(({ code, exchange, type, name, manager, shortName, former }) => {
  if (type !== "ETF" || exchange === "HKEX" || !manager) return [];
  const listing: FundListing = { code, exchange, key: code + ":" + exchange, type, name, manager, shortName };
  const expanded = name.normalize("NFKC").replace(/\s+/g, "").toUpperCase();
  const short = shortName?.normalize("NFKC").replace(/\s+/g, "").toUpperCase();
  publishedFundNames.add(expanded);
  if (short) publishedFundNames.add(short);
  if (former) publishedFundNames.add(former.name.toUpperCase());

  // Only suggest the published manager suffix when the same row confirms it.
  const [, fundName, suffix] = /^(.+ETF)(\p{Script=Han}{2,})$/u.exec(expanded) ?? [];
  const managerFirst = fundName && suffix && manager.startsWith(suffix) ? suffix + fundName : undefined;
  return [{ listing, expanded, short, former, managerFirst }];
});

/** Match the published short name, expanded name or reviewed former name once per listing. */
export function findFunds({ text, exchange }: FundQuery): ListingMatches | null {
  const exact: FundListing[] = [];
  const shanghai: FundListing[] = [];
  const shenzhen: FundListing[] = [];
  const index = mainlandIndexForName(text);
  const partial = text.includes("ETF") || !!index || (/\p{Script=Han}/u.test(text) && /\d/.test(text));
  // Reserve published spellings across venues (易方达货币ETF on SSE vs 货币ETF易方达 on SZSE).
  const allowSuggestion = !publishedFundNames.has(text);
  for (const { listing, expanded, short, former, managerFirst } of funds) {
    if (exchange && listing.exchange !== exchange) continue;
    if (text === listing.code || text === expanded || text === short) {
      exact.push(listing);
    } else if (former && text === former.name.toUpperCase()) {
      exact.push({ ...listing, former: { name: former.name, notice: former.notice } });
    } else if ((allowSuggestion && text === managerFirst)
      || (partial && (expanded.includes(text) || short?.includes(text)))) {
      (listing.exchange === "SSE" ? shanghai : shenzhen).push(listing);
    }
  }
  const fundCount = exact.length + shanghai.length + shenzhen.length;
  // Alternate venues so a short result window is not filled by the first exchange in the file.
  const listings: ListingMatches["listings"] = [...exact];
  for (let i = 0; i < Math.max(shanghai.length, shenzhen.length); i++) {
    const sh = shanghai[i];
    const sz = shenzhen[i];
    if (sh) listings.push(sh);
    if (sz) listings.push(sz);
  }
  if (index && (!exchange || exchange === index.exchange)) {
    listings.unshift({ type: "INDEX", code: index.code, exchange: index.exchange, name: text, key: index.code + ":" + index.exchange });
  }
  if (!listings.length) return null;
  return { listings, fundCount, exact: exact.length === 1 && fundCount === 1 };
}
