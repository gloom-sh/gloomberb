import type { WizardStep } from "../../../../types/plugin";
import type { Quote } from "../../../../types/financials";
import { isRegularSessionPrint } from "../../../../market-data/quotes/tick-range";
import { getCompletedRegularSessionDisplay, getRegularSessionDisplay, quoteHeadlineTime } from "../../../../market-data/market/status";
import { isCurrencyPairListing } from "../../../../utils/fx-market-hours";
import type { AlertRule } from "./types";

export const EQUITY_SESSIONS = [
  { value: "extended", label: "Regular and extended" },
  { value: "regular", label: "Regular hours only" },
];

export const FX_SESSIONS = [
  { value: "extended", label: "FX trading week (includes untagged prints)" },
  { value: "regular", label: "FX regular prints only" },
];

export function alertSessionField(kind: "price" | "move"): WizardStep {
  return { key: `${kind}:session`, label: "Session", type: "select", defaultValue: "extended", dependsOn: { key: "kind", value: kind }, options: EQUITY_SESSIONS };
}

/**
 * The session an alert's readings come from. A valuation or daily technical
 * rule reads the regular session's price or settled close, never an extended
 * print, so it is regular hours only however it was saved.
 */
export function alertSessionLabel(rule: Pick<AlertRule, "symbol" | "exchange" | "regularHoursOnly" | "metric">, short = false): string {
  if (isCurrencyPairListing(rule.symbol, rule.exchange) && !rule.metric) {
    if (rule.regularHoursOnly) return short ? "FX regular" : FX_SESSIONS[1]!.label;
    return short ? "FX week" : FX_SESSIONS[0]!.label;
  }
  const regular = !!rule.regularHoursOnly || !!rule.metric;
  if (short) return regular ? "Regular only" : "Reg. + ext.";
  return EQUITY_SESSIONS[regular ? 1 : 0]!.label;
}

export function acceptsAlertSession(rule: Pick<AlertRule, "regularHoursOnly">, quote: Pick<Quote, "marketState" | "overnightPrice">): boolean {
  return !rule.regularHoursOnly || isRegularSessionPrint(quote);
}

/**
 * Extracts the regular-session view of a quote (stripping pre/post/overnight prints).
 * Outside regular hours, returns a quote only when a verified completed regular close
 * exists so untagged or extended-only prints never populate a regular-hours reading.
 */
export function regularSessionAlertQuote(quote: Quote): Quote | null {
  const display = isRegularSessionPrint(quote)
    ? getRegularSessionDisplay(quote)
    : getCompletedRegularSessionDisplay(quote);
  if (!display || !Number.isFinite(display.price)) return null;
  const {
    preMarketPrice: _preP,
    preMarketChange: _preC,
    preMarketChangePercent: _preCp,
    postMarketPrice: _postP,
    postMarketChange: _postC,
    postMarketChangePercent: _postCp,
    overnightPrice: _ovnP,
    overnightPriceKind: _ovnKind,
    overnightChange: _ovnC,
    overnightChangePercent: _ovnCp,
    extendedSessionPrint: _extP,
    ...rest
  } = quote;
  return {
    ...rest,
    price: display.price,
    change: display.change ?? Number.NaN,
    changePercent: display.changePercent ?? Number.NaN,
    lastUpdated: quoteHeadlineTime(quote),
  };
}
