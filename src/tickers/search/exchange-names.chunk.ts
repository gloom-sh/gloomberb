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
  // Sector words such as 銀行 and 集團 often appear at the end of the short name.
  const listings = rows.filter((row) => row.text.includes(text)).map((row) => row.listing);
  return listings.length ? { exact: false, listings } : null;
}
