import { getLanguage, t } from "../../../i18n";
import { matchesListingChoice, type QuickAddListing } from "../../../tickers/collection-listings";
import { currentListingName } from "../../../tickers/listing-name";
import type { TickerRecord } from "../../../types/ticker";

/** For display only. The ticker field and all writes still use the owner's storage key. */
export function collectionSymbol(ticker: TickerRecord, choice?: QuickAddListing): string | undefined {
  if (getLanguage() !== "zh-CN" || choice?.verify?.currency !== "CNY"
    || !/^\d{6}:(SSE|SZSE)$/.test(choice.key) || !matchesListingChoice(ticker, choice)) return;

  const saved = currentListingName(ticker);
  const name = choice.savedSymbol && saved ? saved : choice.name?.trim();
  // A stored label can itself be a bare code, MIC key, or suffixed symbol.
  if (!name || name.includes(choice.key.slice(0, 6))) return choice.key;
  return choice.key + " · " + name;
}

/** A narrow title may shorten the name, so keep the action and the listing key first. */
export function collectionAddTitle(kind: "watchlist" | "portfolio", ticker: TickerRecord, choice?: QuickAddListing) {
  const symbol = collectionSymbol(ticker, choice);
  if (!symbol) return;
  const action = kind === "watchlist" ? t("Add to Watchlist") : t("Add to Portfolio");
  return action + " · " + symbol;
}
