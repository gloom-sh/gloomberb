import { getLanguage, t, type AppLanguage } from "../../../i18n";
import { matchesListingChoice, type QuickAddListing } from "../../../tickers/collection-listings";
import { tickerListingKey } from "../../../tickers/listing-identity";
import { currentListingName } from "../../../tickers/listing-name";
import type { TickerRecord } from "../../../types/ticker";

/** For display only. The ticker field and all writes still use the owner's storage key. */
export function collectionSymbol(ticker: TickerRecord, choice?: QuickAddListing, verifiedName?: string): string | undefined {
  if (getLanguage() !== "zh-CN" || choice?.verify?.currency !== "CNY"
    || !matchesListingChoice(ticker, choice)) return;

  const saved = currentListingName(ticker);
  // Browsing can save the provider's name before AW. Preserve a different name as the user's.
  const directoryName = choice.name?.trim();
  const useDirectory = directoryName && /\p{Script=Han}/u.test(directoryName) && saved === verifiedName?.trim();
  return mainlandSymbol(choice.key, choice.savedSymbol && saved && !useDirectory ? saved : directoryName);
}

/** Removals have no opening choice. Use the saved row's own venue, even for a bare storage key. */
export function removalSymbol(ticker: TickerRecord | null | undefined, language: AppLanguage = getLanguage()) {
  if (language !== "zh-CN" || ticker?.metadata.currency !== "CNY") return;
  return mainlandSymbol(tickerListingKey(ticker), currentListingName(ticker));
}

function mainlandSymbol(key: string | null, name: string | null | undefined) {
  if (!key || !/^\d{6}:(SSE|SZSE)$/.test(key)) return;
  // A stored label can itself be a bare code, MIC key, or suffixed symbol.
  if (!name || name.includes(key.slice(0, 6))) return key;
  return key + " · " + name;
}

/** A narrow title may shorten the name, so keep the action and the listing key first. */
export function collectionAddTitle(
  kind: "watchlist" | "portfolio", ticker: TickerRecord, choice?: QuickAddListing, verifiedName?: string,
) {
  const symbol = collectionSymbol(ticker, choice, verifiedName);
  if (!symbol) return;
  const action = kind === "watchlist" ? t("Add to Watchlist") : t("Add to Portfolio");
  return action + " · " + symbol;
}
