// What a rule that went off offers next: the form that adds an alert, filled in with everything the rule has but
// its level, which is where typing starts. Nothing is saved until the form is sent.
import { ADD_ALERT_COMMAND_ID } from "../../../../ui/context-menu";
import type { EventAlertRule } from "./events";
import { alertListing } from "./format";
import { metricShortcut } from "./metric-command";
import { ivLevelAlertValues } from "./research-builder";
import { readResearchRule } from "./research-rules";
import type { AlertRule } from "./types";

/** Add Event Alert, the command whose form adds an IV level alert. */
const ADD_EVENT_ALERT_COMMAND_ID = "set-event-alert";

export interface NextLevelForm {
  commandId: string;
  values: Record<string, string>;
  /** The level's field, left empty. */
  focus: string;
}

/**
 * SA's form for a Levels rule's next level, on the listing the rule is checked on, venue included (BHP:ASX,
 * never BHP's NYSE receipt), with its kind, condition and session. Null for a rule with no level to move: a
 * moving-average cross, a close against its average, an RRG quadrant.
 */
export function levelRuleNextLevel(alert: AlertRule): NextLevelForm | null {
  const symbol = alertListing(alert);
  const session = (kind: "price" | "move") => alert.regularHoursOnly ? { [`${kind}:session`]: "regular" } : {};
  if (alert.move) {
    return { commandId: ADD_ALERT_COMMAND_ID, values: { kind: "move", symbol, "move:condition": alert.condition, ...session("move") }, focus: "move:percent" };
  }
  const metric = alert.metric;
  if (!metric) {
    return { commandId: ADD_ALERT_COMMAND_ID, values: { kind: "price", symbol, condition: alert.condition, ...session("price") }, focus: "price" };
  }
  if (metric.kind === "ma_cross" || metric.kind === "close_ma" || metric.kind === "rrg") return null;
  const focus = `${metric.kind}:target`;
  const { [focus]: _level, ...values } = metricShortcut({ symbol, condition: alert.condition, price: alert.targetPrice, metric });
  return { commandId: ADD_ALERT_COMMAND_ID, values, focus };
}

/** Add Event Alert's form for an IV level rule's next level; null for any other Events rule, which has none. */
export function eventRuleNextLevel(rule: EventAlertRule): NextLevelForm | null {
  if (rule.kind !== "iv_level") return null;
  const config = readResearchRule("iv_level", rule.value);
  if (!config?.symbol || !config.metric || !config.direction) return null;
  return {
    commandId: ADD_EVENT_ALERT_COMMAND_ID,
    values: ivLevelAlertValues({ symbol: config.symbol, exchange: config.exchange, metric: config.metric, direction: config.direction }),
    focus: "iv_level:threshold",
  };
}
