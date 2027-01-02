/** @jsxImportSource react */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useAppLanguage } from "../../i18n/react";
import { chineseStockName } from "../../tickers/chinese-listing-identity";
import { hoverStockDisplay } from "../../tickers/search/listing-index";
import { logFailure } from "../../utils/log-failure";
import { TickerPreview } from "../../components/ticker/preview";
import { useInstrumentFinancials } from "../../market-data/hooks";
import { instrumentFromTicker, type InstrumentRef } from "../../market-data/request-types";
import { getSharedMarketDataCoordinator } from "../../market-data/coordinator";
import { getSharedRegistry } from "../../plugins/registry";
import { parsePublicTickerKey } from "../../utils/exchanges";

/** What names the ticker an element stands for: `NVDA`, or `7203:TSE` where the symbol alone is not enough. */
const TICKER_SELECTOR = "[data-gloom-ticker]";
/** Long enough that a pointer on its way somewhere never opens one. */
const REST_MS = 500;
const GAP_PX = 4;
const EDGE_PX = 8;
const CARD_COLUMNS = 32;

interface Rested {
  key: string;
  element: Element;
}

function instrumentFor(key: string): InstrumentRef | null {
  const ticker = getSharedRegistry()?.getTicker(key);
  if (ticker) return instrumentFromTicker(ticker);
  const { symbol, exchange } = parsePublicTickerKey(key);
  return { symbol, exchange: exchange ?? "", instrument: null };
}

/**
 * The card behind every ticker in the app: rest the pointer on one and its price, the day's move and its last
 * year show beside it. It never takes the pointer, so moving on down a list is not in its way, and a symbol
 * nothing prices shows none.
 */
export function TickerHoverCards() {
  const [rested, setRested] = useState<Rested | null>(null);

  useEffect(() => {
    let over: Element | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const close = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      setRested(null);
    };
    const onOver = (event: PointerEvent) => {
      const element = event.target instanceof Element ? event.target.closest(TICKER_SELECTOR) : null;
      if (element === over) return;
      over = element;
      close();
      const key = element?.getAttribute("data-gloom-ticker");
      if (!element || !key || event.pointerType === "touch" || event.buttons !== 0) return;
      timer = setTimeout(() => {
        // A list that re-sorted under the pointer has another ticker here by now.
        const current = element.isConnected ? element.getAttribute("data-gloom-ticker") : null;
        if (current) setRested({ key: current, element });
      }, REST_MS);
    };
    const onLeave = (event: PointerEvent) => {
      if (event.relatedTarget) return;
      over = null;
      close();
    };
    const onScroll = (event: Event) => {
      if (over && event.target instanceof Node && event.target.contains(over)) close();
    };
    const options = { capture: true, passive: true } as const;
    document.addEventListener("pointerover", onOver, options);
    document.addEventListener("pointerout", onLeave, options);
    document.addEventListener("scroll", onScroll, options);
    for (const type of ["pointerdown", "keydown", "wheel"] as const) document.addEventListener(type, close, options);
    window.addEventListener("blur", close);
    return () => {
      close();
      document.removeEventListener("pointerover", onOver, options);
      document.removeEventListener("pointerout", onLeave, options);
      document.removeEventListener("scroll", onScroll, options);
      for (const type of ["pointerdown", "keydown", "wheel"] as const) document.removeEventListener(type, close, options);
      window.removeEventListener("blur", close);
    };
  }, []);

  return rested ? <TickerHoverCard key={rested.key} rested={rested} /> : null;
}

function TickerHoverCard({ rested }: { rested: Rested }) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const instrument = useMemo(() => instrumentFor(rested.key), [rested.key]);
  const financials = useInstrumentFinancials(instrument);
  const quote = financials?.quote;
  const priced = quote != null;
  const metadata = getSharedRegistry()?.getTicker(rested.key)?.metadata;
  const language = useAppLanguage();
  const hovered = language === "zh-CN" && metadata && quote
    ? hoverStockDisplay(rested.key, metadata, quote) : undefined;
  const stockKey = hovered
    ? `${hovered.symbol}\0${hovered.exchange}\0${hovered.name}\0${hovered.currency}\0${hovered.type}` : "";
  const [resolved, setResolved] = useState<{ key: string; name: string }>();
  const name = stockKey && resolved?.key === stockKey ? resolved.name : metadata?.name;

  useEffect(() => {
    if (!hovered || !stockKey) return;
    let current = true;
    void chineseStockName(hovered.symbol, hovered).then(localized => {
      if (current && localized && rested.element.isConnected && rested.element.getAttribute("data-gloom-ticker") === rested.key) {
        setResolved({ key: stockKey, name: localized });
      }
    }).catch(logFailure("ticker-hover-card", "Could not load the Chinese stock name"));
    return () => { current = false; };
  }, [stockKey, rested]);

  useEffect(() => {
    getSharedMarketDataCoordinator()?.warmTickerGaps(instrument);
  }, [instrument]);

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const anchor = rested.element.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = card;
    // Under its own row and past its own column, so the row being read and the tickers below it stay in view.
    const inTable = rested.element.getAttribute("data-gloom-role") === "data-table-cell";
    const left = Math.max(EDGE_PX, Math.min(inTable ? anchor.right : anchor.left, window.innerWidth - width - EDGE_PX));
    const below = anchor.bottom + GAP_PX;
    const top = below + height <= window.innerHeight - EDGE_PX ? below : Math.max(EDGE_PX, anchor.top - GAP_PX - height);
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  }, [rested, priced, name]);

  if (!instrument || !priced) return null;
  return createPortal(
    <div ref={cardRef} className="gloom-ticker-card" role="tooltip" data-gloom-role="ticker-hover-card">
      <TickerPreview instrument={instrument} name={name} width={CARD_COLUMNS} heading />
    </div>,
    document.body,
  );
}
