import { t } from "../../../../i18n";
import type { ResolvedChineseListing } from "../../../../tickers/chinese-listing-identity";
import { tickerListingKey } from "../../../../tickers/listing-identity";
import { classifyInstrumentKind, parseExplicitVenueQuery } from "../../../../tickers/search/ranking";
import type { TickerRecord } from "../../../../types/ticker";
import { parsePublicTickerKey } from "../../../../utils/exchanges";
import { foldTypedText } from "../../../../utils/typed-text";
import type { ResultItem } from "../../list/model";
import type { ChineseRequestResolution } from "./chinese-request";

function savedListing(row: TickerRecord): ResolvedChineseListing | null {
  const key = tickerListingKey(row);
  const { name, currency, assetCategory } = row.metadata;
  if (!key || !currency || !assetCategory) return null;
  const { symbol, exchange } = parsePublicTickerKey(key);
  if (!exchange) return null;
  const kind = classifyInstrumentKind(assetCategory);
  const type = kind === "equity" ? "EQUITY" : assetCategory.toUpperCase();
  if (!["EQUITY", "ETF", "INDEX"].includes(type)) return null;
  return {
    key, code: symbol, exchange, name, type, kind,
    currency: exchange === "HKEX" && currency === "CNH" ? "CNY" : currency,
  };
}

/** Match the full stored label, never a provider alias or a prefix. Keep the owner separate from the display key. */
export function savedNameMatches(text: string, tickers: ReadonlyMap<string, TickerRecord>) {
  const venue = parseExplicitVenueQuery(text);
  const name = foldTypedText(venue?.baseQuery ?? text).trim();
  const found = new Map<string, { owner: string; listing: ResolvedChineseListing | null }>();
  if (!name || !/\p{Script=Han}/u.test(name)) return found;
  for (const [owner, row] of tickers) {
    if (typeof row.metadata.name !== "string" || foldTypedText(row.metadata.name).trim() !== name) continue;
    const listing = savedListing(row);
    if (venue && (!listing || !venue.venues.includes(listing.exchange))) continue;
    const id = listing ? identity(listing) : owner;
    if (!found.has(id) || owner === listing?.key) found.set(id, { owner, listing });
  }
  return found;
}

function identity(listing: ResolvedChineseListing) {
  return [listing.key, listing.type, listing.currency].join("/");
}

export function manualRow(row: ResultItem, category: string): ResultItem {
  return { ...row, category, defaultSelectable: false, freshPress: true };
}

export function includeSavedNames(
  resolution: ChineseRequestResolution,
  rows: ResultItem[],
  tickers: ReadonlyMap<string, TickerRecord>,
  openSaved: (owner: string) => ResultItem | null,
  actionFor: (listing: ResolvedChineseListing, owner: string) => ResultItem | undefined,
): ResultItem[] {
  const { request } = resolution;
  const whole = savedNameMatches(request.query, tickers);
  const matches = savedNameMatches(request.securityText, tickers);
  const official = resolution.kind === "resolved" ? resolution.listings : [];
  for (const listing of official) matches.delete(identity(listing));
  if (!whole.size && !matches.size) return rows;

  const choices: ResultItem[] = [];
  for (const { owner, listing } of whole.values()) {
    const item = openSaved(owner);
    if (item) choices.push(manualRow({ ...item, right: listing?.currency ?? item.right }, t("Open saved security")));
  }
  for (const { owner, listing } of matches.values()) {
    const item = listing && actionFor(listing, owner);
    if (item) choices.push(manualRow({ ...item, id: "saved:" + item.id + ":" + owner }, t("Saved")));
    else choices.push({
      id: "unverified:" + owner, kind: "info", disabled: true, category: t("Saved"),
      label: t("Could not verify listing") + " · " + owner, detail: "", translate: false, action: () => {},
    });
  }
  const commands = resolution.kind === "error" ? rows.filter(row => row.kind !== "info") : rows;
  return [...choices, ...commands.map(row => manualRow(row, row.badge === request.action ? t("Command matches") : row.category))];
}
