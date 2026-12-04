import type { GloomPluginContext } from "../../../../types/plugin";
import { requestCalendarRelease } from "../../macro/econ/focus";
import { descriptionPin } from "../../shared/description-pin";
import { readFiredAlerts, type FiredAlertInput } from "./fired-log";
import { requestAlertFocus, type AlertFocusTab } from "./focus";
import { isResearchAlertKind } from "./research-rules";

/** A rule that went off: its row in ALRT, and the listing or the release it is about. */
export interface FiredRule {
  tab: AlertFocusTab;
  ruleId: string;
  /** None for a rule on no listing: an economic release, CPI, FOMC. */
  symbol?: string;
  exchange?: string;
  /** An economic release's row in the calendar, by the row's id, when the calendar lists it. */
  release?: string;
}

/** What opens a listing's DES and shows a pane, from a pane's hooks or a plugin's own context. */
export interface FiredRuleHost {
  openListing(symbol: string, exchange?: string): void;
  showPane(paneId: string): void;
}

/** What of a fired alert's entry says where it opens. */
type FiredEntry = Pick<FiredAlertInput, "kind" | "ruleId" | "symbol" | "exchange" | "release">;

/**
 * A fired alert as its notification opens it, read from the entry the device's log keeps of it: an
 * Events rule (an IV level, a dated event) is on Events, every other on Levels.
 */
function firedRuleOf(entry: FiredEntry): FiredRule {
  return {
    tab: isResearchAlertKind(entry.kind) ? "events" : "prices",
    ruleId: entry.ruleId,
    ...(entry.symbol ? { symbol: entry.symbol } : {}),
    ...(entry.symbol && entry.exchange && entry.exchange !== "US" ? { exchange: entry.exchange } : {}),
    ...(entry.release ? { release: entry.release } : {}),
  };
}

/**
 * The alert a missed notice names by its rule's id, from the device's log: the newest time it went off, which
 * still names its listing once the rule is deleted. With no entry left, the rule alone, on Levels.
 */
export function firedRuleFromLog(log: unknown, ruleId: string): FiredRule {
  const entry = readFiredAlerts(log).findLast((fired) => !fired.action && fired.ruleId === ruleId);
  return entry ? firedRuleOf(entry) : { tab: "prices", ruleId };
}

/**
 * Opens what a rule that went off is about, the same from its toast, a clicked browser banner and its
 * line in Unread: its listing in Ticker Research, as DES opens it; an economic release on its row in the calendar, where its figures sit beside consensus and prior; ALRT for a rule on neither, a date the calendar does not list yet.
 */
export function openFiredRule(host: FiredRuleHost, fired: FiredRule): void {
  requestAlertFocus({ tab: fired.tab, id: fired.ruleId });
  if (fired.symbol) host.openListing(fired.symbol, fired.exchange);
  else if (fired.release) {
    requestCalendarRelease(fired.release);
    host.showPane("econ-calendar");
  } else host.showPane("alerts");
}

type FiredRuleContext = Pick<GloomPluginContext, "getTicker" | "pinTicker" | "showPane">;

/**
 * The action every fired alert's notification carries, whatever its kind, and what Since Last Visit
 * opens for it from the device's log.
 */
export function firedAlertAction(ctx: FiredRuleContext, entry: FiredEntry): { label: string; onClick: () => void } {
  const fired = firedRuleOf(entry);
  return {
    label: "Open",
    onClick: () => openFiredRule({
      openListing: (symbol, exchange) => {
        const pin = descriptionPin(symbol, exchange, (saved) => ctx.getTicker(saved)?.metadata.exchange);
        ctx.pinTicker(pin.symbol, pin.options);
      },
      showPane: (paneId) => ctx.showPane(paneId),
    }, fired),
  };
}
