import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { savedCopyAt } from "../../../../data/saved-copies";
import { getLanguage, t, tf } from "../../../../i18n";
import { isQuoteStaleForCurrentSession } from "../../../../market-data/quotes/freshness";
import type { ResolvedChineseListing } from "../../../../tickers/chinese-listing-identity";
import { matchesListingChoice, readListingQuote, retainListingIsin, verifiedListing } from "../../../../tickers/collection-listings";
import { tickerListing } from "../../../../tickers/listing-identity";
import { equityListingKey } from "../../../../tickers/search/mainland-names";
import { resolveTickerSearch } from "../../../../tickers/search";
import type { DataProvider } from "../../../../types/data-provider";
import type { TickerRecord } from "../../../../types/ticker";
import type { ResultItem } from "../../list/model";
import { focusCommandBarPrompt } from "../../panel/prompt-binding";
import type { CommandBarNavigationState } from "../../routing/navigation-state";
import type { CommandBarEnvironment } from "../../surface/environment";
import { listingPreview } from "./chinese-listing-display";
import { isChineseReadOnlyRequest, type ChineseRequestResolution } from "./chinese-request";
import { chineseListingChoice, chineseWriteTargetPreview } from "./chinese-write-items";
import { type buildFundChooser, fundTargetKey } from "./fund-chooser";

/** Saved rows that can match or conflict with any preview choice, including padded HK codes and unresolved aliases. */
export function savedListingsForPreview(
  tickers: Iterable<TickerRecord>,
  choices: readonly ResolvedChineseListing[],
): TickerRecord[] {
  const keys = new Set(choices.map(listing => listing.key));
  const venues = [...new Set(choices.map(listing => listing.exchange))];
  return [...tickers].filter(row => {
    const { key, symbol } = tickerListing(row);
    if (key) return keys.has(key);
    return venues.some(exchange => keys.has(equityListingKey(symbol, exchange)));
  });
}

/** No repository or command executor: a preview can only read evidence. */
export async function verifyCompanyPreview(
  listing: ResolvedChineseListing,
  saved: readonly TickerRecord[],
  provider: DataProvider,
  current: () => boolean,
): Promise<boolean> {
  return listing.kind === "equity" && verifyListingPreview(listing, saved, provider, current);
}

export async function verifyListingPreview(
  listing: ResolvedChineseListing,
  saved: readonly TickerRecord[],
  provider: DataProvider,
  current: () => boolean,
): Promise<boolean> {
  if (!current()) return false;
  let choice = chineseListingChoice(listing);
  for (const ticker of saved) {
    const { key, symbol } = tickerListing(ticker);
    if (!key && equityListingKey(symbol, listing.exchange) === listing.key) return false;
    if (key !== listing.key) continue;
    if (!matchesListingChoice(ticker, choice, { preview: true })) return false;
    choice = retainListingIsin(choice, ticker);
  }

  const found = await resolveTickerSearch({
    query: listing.key, activeTicker: null, tickers: new Map(), dataProvider: provider,
    searchContext: { preferBroker: false, isolated: true },
  });
  if (!current() || found?.kind !== "provider") return false;
  const quote = await readListingQuote(provider, listing.code, listing.exchange, { isolated: true });
  if (!current() || !quote || savedCopyAt(quote) != null || isQuoteStaleForCurrentSession(quote)) return false;
  return verifiedListing(choice, found, quote);
}

interface Preview {
  visit: object;
  listing: ResolvedChineseListing;
  status: "checking" | "failed" | "verified";
}

/** The selected listing never becomes a write row, even if the directory has only one match. */
export function useCompanyPreview(
  resolution: ChineseRequestResolution | null,
  { activeCollectionId, state }: CommandBarEnvironment,
  { rootQuery, rootQueryRef, currentRouteRef, routeVisitRef }: CommandBarNavigationState,
  provider: DataProvider,
  language: string,
): ReturnType<typeof buildFundChooser> {
  const offer = resolution?.kind === "error" && language === "zh-CN" ? resolution : null;
  const request = offer?.companyChoices && !isChineseReadOnlyRequest(offer.request) ? offer.request : null;
  const choices = request ? offer?.companyChoices : undefined;
  const targets = request && fundTargetKey(state, request.targetKind, activeCollectionId);
  const saved = useMemo(
    () => (choices ? savedListingsForPreview(state.tickers.values(), choices) : []),
    [choices, state.tickers],
  );
  const evidence = request && choices && JSON.stringify([
    targets, saved.map(row => row.metadata),
    choices.map(row => chineseWriteTargetPreview(state, activeCollectionId, request.targetKind, row, { preview: true })),
  ]);
  const [page, setPage] = useState(0);
  const visit = useMemo(() => ({}), [choices, rootQuery, evidence, provider, page]);
  const active = useRef<object | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  useLayoutEffect(() => {
    active.current = visit;
    setPreview(null);
    return () => { active.current = null; };
  }, [visit]);

  if (!choices || !request) return null;
  const display = listingPreview(choices);
  const title = t(request.actionLabelKey);
  const back = () => {
    if (active.current !== preview) return;
    active.current = null;
    setPage(value => value + 1);
    queueMicrotask(focusCommandBarPrompt);
  };

  if (preview?.visit === visit) {
    const { listing, status } = preview;
    const { name, keyLabel } = display(listing);
    const target = chineseWriteTargetPreview(state, activeCollectionId, request.targetKind, listing, { preview: true });
    const message = status === "checking" ? tf("Checking {symbol}...", { symbol: listing.key })
      : status === "verified" ? t("Verified · Preview only · Not saved") : t("Could not verify listing");
    const item: ResultItem = {
      id: "company-preview:" + listing.key, kind: "info", category: title, disabled: true,
      label: `${name} · ${listing.currency}`, detail: "", translate: false,
      lines: [
        { segments: [{ text: `${keyLabel} → ${target}` }] },
        { segments: [{ text: message, emphasis: "muted" }] },
      ],
      action: () => {},
    };
    return { items: [item], back };
  }

  const choose = async (listing: ResolvedChineseListing) => {
    if (active.current !== visit || rootQueryRef.current !== rootQuery || currentRouteRef.current) return;
    const pending: Preview = { visit, listing, status: "checking" };
    active.current = pending;
    setPreview(pending);
    const epoch = routeVisitRef.current;
    const current = () => active.current === pending && routeVisitRef.current === epoch
      && !currentRouteRef.current && rootQueryRef.current === rootQuery && getLanguage() === language;
    const ok = await verifyCompanyPreview(listing, saved, provider, current).catch(() => false);
    if (!current()) return;
    const settled: Preview = { ...pending, status: ok ? "verified" : "failed" };
    active.current = settled;
    setPreview(settled);
  };
  const items = choices.map((listing): ResultItem => {
    const { keyLabel, name } = display(listing);
    const target = chineseWriteTargetPreview(state, activeCollectionId, request.targetKind, listing, { preview: true });
    return {
      id: "company-choice:" + listing.key, kind: "action", category: t("Choose a listing"),
      label: `${keyLabel} · ${name}`, detail: title, translate: false, badge: request.action,
      lines: [{ segments: [{ text: `${listing.currency} → ${target}`, emphasis: "muted" }] }],
      freshPress: true, defaultSelectable: false, action: () => choose(listing),
    };
  });
  return { items };
}
