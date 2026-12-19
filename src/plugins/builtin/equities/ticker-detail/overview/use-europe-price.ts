import { useEffect, useRef, useState } from "react";
import { apiClient } from "../../../../../api-client";
import { cloudDisplayScope, usePlanAccess } from "../../../../../api-client/plan-access";
import type { CloudQuotePayload } from "../../../../../api-client/types";
import { getServerClockOffsetMs } from "../../../../../market-data/quotes/clock";
import { europeanMinutes, europeanOverviewQuote, europeanSession, europeanTarget } from "../../../../../market-data/quotes/europe-minute";
import type { Quote } from "../../../../../types/financials";
import { logFailure } from "../../../../../utils/log-failure";

const now = () => Date.now() + (getServerClockOffsetMs() ?? 0);

export function useEuropePrice(key: string, exchange: string, home: Quote | undefined) {
  const access = usePlanAccess();
  const scope = home && access.hasLiveAccess && access.emailVerified ? cloudDisplayScope() : null;
  const line = scope && home ? europeanTarget(key, exchange, home) : null;
  const { symbol, currency, venue } = line ?? {};
  const homeRef = useRef(home);
  useEffect(() => { homeRef.current = home; }, [home]);
  const [shown, setShown] = useState<{ scope: string; symbol: string; price: number; end: number } | null>(null);

  useEffect(() => {
    setShown(null);
    if (!scope || !symbol || !currency || !venue) return;
    const minutes = europeanMinutes({ symbol, currency, venue });
    let disposed = false;
    let release: (() => void) | undefined;
    let nextRead = now() + 5_000;
    let pending = false;
    const display = () => {
      const current = homeRef.current && minutes.current(now(), homeRef.current.lastUpdated);
      setShown(previous => current
        ? previous?.end === current.end && previous.price === current.price ? previous : { scope, symbol, ...current }
        : null);
      return current;
    };
    const receive = (q: CloudQuotePayload) => {
      if (disposed || !homeRef.current) return;
      minutes.add(q, now(), homeRef.current.price);
      display();
    };
    const refresh = () => {
      const at = now();
      const current = display();
      if (!europeanSession(venue, at)) {
        release?.();
        release = undefined;
        return;
      }
      // BCXE is the European MIC. A bare symbol or a US book can name a different security.
      release ??= apiClient.subscribeQuotes([{ symbol, exchange: "BCXE", surface: "detail", visible: true, selected: true }],
        (_, q) => receive(q));
      // The subscription supplies its own first quote. Read once if it goes quiet,
      // including while the shared socket is reconnecting.
      if (pending || at < nextRead || (current && at - current.end < 80_000)) return;
      pending = true;
      nextRead = at + 60_000;
      void apiClient.getCloudQuote(symbol, "BCXE").then(answer => {
        if (answer.data && !answer.stale) receive(answer.data);
      }).catch(logFailure("ticker-detail.overview", "Unable to refresh the European minute price"))
        .finally(() => { pending = false; });
    };
    refresh();
    const timer = setInterval(refresh, 5_000);
    return () => {
      disposed = true;
      clearInterval(timer);
      release?.();
    };
  }, [scope, symbol, currency, venue]);

  const minute = home && shown && shown.scope === scope && shown.symbol === symbol && shown.end > home.lastUpdated
    ? europeanOverviewQuote(home, shown) : null;
  return { minute, eligible: !!line };
}
