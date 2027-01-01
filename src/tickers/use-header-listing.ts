import { useCallback, useMemo } from "react";
import { useHeaderListing } from "../components/layout/pane/header-tabs";
import { useAppLanguage } from "../i18n/react";
import { useAsyncResource } from "../react/async-resource";
import type { Quote } from "../types/financials";
import { useAppSelector } from "../state/app/context";
import { canonicalTickerKey, displayTickerKey } from "../utils/exchanges";
import { collectionNames, nameDirectories, savedListingConfirmed } from "./collection-names";

/** Cache the directory resolver, never the result for a previous ticker or quote. */
export function useListingTitle(symbol: string | null, quote: Quote | null | undefined, prefix = "", preferredName?: string) {
  const language = useAppLanguage();
  const key = language === "zh-CN" && symbol ? canonicalTickerKey(symbol) : null;
  const code = key ? displayTickerKey(key) : "";
  // Check the saved record before a quote can supply missing metadata or override a conflicting currency.
  const ticker = useAppSelector((state) => key && symbol
    ? state.tickers.get(symbol) ?? state.tickers.get(key) ?? state.tickers.get(code) ?? null : null);
  const eligible = ticker && key && savedListingConfirmed(key, ticker, quote);
  const { shares, exchange } = useMemo(() => nameDirectories(eligible ? [ticker] : []), [eligible, ticker]);
  const load = useCallback(() => collectionNames(language, shares, exchange), [language, shares, exchange]);
  const { data: resolve } = useAsyncResource(shares || exchange ? load : null);
  const verified = eligible ? resolve?.(ticker, quote) : undefined;
  useHeaderListing(prefix + code, code, verified && (preferredName || verified));
}
