import { useEffect, useState } from "react";
import { logFailure } from "../../../../utils/log-failure";
import { tf } from "../../../../i18n";
import { isCounterName, equityListingKey } from "../../../../tickers/search/mainland-names";
import { readListingNames, type ListingMatches } from "../../../../tickers/search/listing-names";
import type { ResultItem } from "../../list/model";
import type { OpenDescription } from "../root/shortcut-items";
import { ROOT_INSTRUMENTS_CATEGORY, ROOT_INSTRUMENTS_LIMIT, SEARCH_BUSY_ITEM_ID, SEARCH_ERROR_ITEM_ID } from "./results";

/** Separate from provider results and their cache. A late chunk can only contribute to its own query. */
export function useEquityNames(query: string | null): ListingMatches | null {
  const [answer, setAnswer] = useState<{ query: string; matches: ListingMatches } | null>(null);
  useEffect(() => {
    if (!query) return;
    let current = true;
    readListingNames(query).then((matches) => {
      if (current && matches) setAnswer({ query, matches });
    }).catch(logFailure("command-bar", "Could not show local listing matches"));
    return () => { current = false; };
  }, [query]);
  if (answer && answer.query === query) return answer.matches;
  // Until the directory verifies a typed RMB name, a provider can offer its HKD sibling.
  return query && isCounterName(query) ? { listings: [], exact: false } : null;
}

export function appendEquityRows(
  rows: ResultItem[], matches: ListingMatches | null, open: OpenDescription,
): ResultItem[] {
  if (!matches) return rows;
  const count = matches.listings.length;
  const fundCount = matches.listings.every((listing) => "type" in listing) ? matches.fundCount : undefined;
  const hasHK = matches.listings.some((listing) => listing.exchange === "HKEX");
  const remaining = new Map(matches.listings.map((listing) => [listing.key, listing]));
  // A late local answer must precede the non-actionable provider status, even in ranked sections.
  const status = rows.find(row => row.id === SEARCH_ERROR_ITEM_ID || row.id === SEARCH_BUSY_ITEM_ID);
  const merged: ResultItem[] = [];
  for (const row of rows) {
    if ((row.id === "no-results" && count > 0) || row === status) continue;
    if (row.kind !== "ticker" && row.kind !== "search") {
      merged.push(row);
      continue;
    }
    const venue = row.listing?.exchange === "SMART"
      ? row.instrument?.primaryExchange || row.right
      : row.listing?.exchange || row.right;
    const key = equityListingKey(row.label, venue);
    if (matches.otherCounters?.has(key)) continue;
    if (!count && key.endsWith(":HKEX")) {
      merged.push({ ...row, defaultSelectable: false });
      continue;
    }
    const listing = remaining.get(key);
    if (!listing) {
      merged.push(row);
      continue;
    }
    remaining.delete(key);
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
  for (const listing of [...remaining.values()].slice(0, ROOT_INSTRUMENTS_LIMIT)) {
    const { name, key } = listing;
    const type = "type" in listing ? listing.type : undefined;
    // Use DES's normal qualified lookup only on selection. Snapshot rows are not provider contracts.
    merged.push({
      id: "mainland:" + key, kind: "search", category: ROOT_INSTRUMENTS_CATEGORY,
      label: key, name, detail: name, badge: type ?? (listing.exchange === "HKEX" ? listing.currency : "EQ"), translate: false,
      ...("manager" in listing ? { lines: [{ segments: [{ text: listing.manager }] }] } : {}),
      instrumentType: type,
      defaultSelectable: type === "INDEX" || (matches.exact && count === 1),
      action: () => open(key), secondaryAction: () => open(key, { forceNewPane: true }),
    });
  }
  if (status && !count) return rows;
  if (status) {
    merged.push({
      ...status, disabled: true, category: ROOT_INSTRUMENTS_CATEGORY,
      label: status.id === SEARCH_BUSY_ITEM_ID ? "Online search busy · local matches only" : "Online search failed · local matches only",
    });
  }
  return merged;
}
