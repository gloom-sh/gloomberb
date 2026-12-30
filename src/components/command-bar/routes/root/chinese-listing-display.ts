import { getLanguage } from "../../../../i18n";
import { scopedText } from "../../../../i18n/scoped-display";
import type { ResolvedChineseListing } from "../../../../tickers/chinese-listing-identity";

/** The translated prefix belongs to the preview only. Selection still carries the original listing. */
export function listingPreview(listings: readonly ResolvedChineseListing[]) {
  const language = getLanguage();
  const isMainland = (row: ResolvedChineseListing) => language === "zh-CN"
    && (row.exchange === "SSE" || row.exchange === "SZSE");
  const fundVenues = new Map<string, Set<string>>();
  for (const row of listings) {
    if (!isMainland(row) || row.type !== "ETF") continue;
    const venues = fundVenues.get(row.name) ?? new Set<string>();
    venues.add(row.exchange);
    fundVenues.set(row.name, venues);
  }

  return (row: ResolvedChineseListing) => {
    const name = language === "zh-CN" && row.simplifiedName ? row.simplifiedName : row.name;
    if (!isMainland(row)) return { name, keyLabel: row.key };
    let type = "";
    if (row.type === "EQUITY") type = scopedText("search-badge:", "Stock", language);
    if (row.type === "INDEX") type = scopedText("search-badge:", "Index", language);
    if (row.type === "ETF") {
      type = fundVenues.get(row.name)?.size === 2
        ? scopedText("search-badge:", row.exchange === "SSE" ? "Shanghai ETF" : "Shenzhen ETF", language)
        : "ETF";
    }
    return { name, keyLabel: type ? type + " " + row.key : row.key };
  };
}
