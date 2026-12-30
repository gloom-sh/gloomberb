import { scopedText } from "../../../i18n/scoped-display";
import type { AppLanguage } from "../../../i18n";
import type { CommandBarBadgeTone } from "../../../theme/colors";
import type { ResultItem } from "./model";

export interface CommandBarRowBadge {
  text: string;
  tone: CommandBarBadgeTone;
}

/** Width of the badge column, shared by every row of every list. */
export const BADGE_COLUMN_WIDTH = 6;
/** Gap between the badge column and the label. */
export const BADGE_GAP = 1;

/** A shortcut prefix: EVT, RV, 13F, 10-K. */
const SHORTCUT_PATTERN = /^[A-Z0-9][A-Z0-9-]{0,5}$/;

type BadgeSource = Pick<ResultItem, "accent" | "badge" | "right" | "kind">;

function looksLikeShortcut(value: string | undefined): value is string {
  return value !== undefined && SHORTCUT_PATTERN.test(value);
}

function resolveBadgeTone(item: BadgeSource): CommandBarBadgeTone {
  if (item.accent) return "assist";
  if (item.kind === "ticker" || item.kind === "search") return "instrument";
  return item.badge ? "document" : "command";
}

/**
 * Producers only had `right` for a long time, so rows that put a shortcut there get it lifted into the
 * badge column rather than every producer being rewritten.
 */
export function resolveRowBadge(item: BadgeSource, language?: AppLanguage): CommandBarRowBadge | null {
  if (item.kind === "info" || item.kind === "plugin") return null;
  const lifts = item.kind !== "ticker" && item.kind !== "search";
  const text = item.badge || (lifts && looksLikeShortcut(item.right) ? item.right : null);
  if (!text) return null;
  const tone = resolveBadgeTone(item);
  // Keep command shortcuts and the underlying instrument codes literal.
  if (language === "zh-CN" && tone === "instrument" && (text === "EQ" || text === "IDX" || text === "INDEX")) {
    return { text: scopedText("search-badge:", text === "EQ" ? "Stock" : "Index", language), tone };
  }
  return { text: text.toUpperCase(), tone };
}

/** True when the badge was lifted from `right`, so the right column must not repeat it. */
export function badgeConsumesRight(item: BadgeSource): boolean {
  return !item.badge && resolveRowBadge(item) !== null;
}

