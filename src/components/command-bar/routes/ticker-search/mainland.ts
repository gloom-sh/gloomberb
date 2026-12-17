import { useEffect, useState } from "react";
import { logFailure } from "../../../../utils/log-failure";
import { tf } from "../../../../i18n";
import { mainlandListingKey, readMainlandNames, type MainlandMatches } from "../../../../tickers/search/mainland-names";
import type { ResultItem } from "../../list/model";
import type { OpenDescription } from "../root/shortcut-items";
import { ROOT_INSTRUMENTS_CATEGORY, ROOT_INSTRUMENTS_LIMIT, SEARCH_BUSY_ITEM_ID, SEARCH_ERROR_ITEM_ID } from "./results";

/** Separate from provider results and their cache. A late chunk can only contribute to its own query. */
export function useMainlandNames(query: string | null): MainlandMatches | null {
  const [answer, setAnswer] = useState<{ query: string; matches: MainlandMatches } | null>(null);
  useEffect(() => {
    if (!query) return;
    let current = true;
    readMainlandNames(query).then((matches) => {
      if (current && matches) setAnswer({ query, matches });
    }).catch(logFailure("command-bar", "Could not show mainland name matches"));
    return () => { current = false; };
  }, [query]);
  return answer && answer.query === query ? answer.matches : null;
}

export function appendMainlandRows(
  rows: ResultItem[], matches: MainlandMatches | null, open: OpenDescription,
): ResultItem[] {
  if (!matches) return rows;
  const remaining = new Map(matches.listings.map((listing) => [listing.key, listing]));
  // A late local answer must precede the non-actionable provider status, even in ranked sections.
  const status = rows.find(row => row.id === SEARCH_ERROR_ITEM_ID || row.id === SEARCH_BUSY_ITEM_ID);
  const merged = rows.filter((row) => row.id !== "no-results" && row !== status).map((row) => {
    if (row.kind !== "ticker" && row.kind !== "search") return row;
    const key = mainlandListingKey(row.label, row.right);
    const listing = remaining.get(key);
    if (!listing) return row;
    remaining.delete(key);
    if (row.kind === "ticker" || row.name?.includes(listing.name)) return row;
    return { ...row, name: [listing.name, row.name].filter(Boolean).join(" · ") };
  });
  const count = matches.listings.length;
  if (count > 1 && remaining.size) {
    merged.push({
      id: "mainland:count", kind: "info", category: ROOT_INSTRUMENTS_CATEGORY, disabled: true,
      label: tf("{count} mainland matches · refine or choose a listing", { count }), detail: "", action: () => {},
    });
  }
  for (const { name, key } of [...remaining.values()].slice(0, ROOT_INSTRUMENTS_LIMIT)) {
    // Use DES's normal qualified lookup only on selection. Snapshot rows are not provider contracts.
    merged.push({
      id: "mainland:" + key, kind: "search", category: ROOT_INSTRUMENTS_CATEGORY,
      label: key, name, detail: name, badge: "EQ", translate: false,
      defaultSelectable: matches.exact && count === 1,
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
