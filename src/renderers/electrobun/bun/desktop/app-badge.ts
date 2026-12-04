import { setMacosDockBadge } from "./macos-dock-badge";

/** A count from 1 to 99, or `99+`: the only labels a badge can carry. */
const BADGE_LABEL = /^(?:[1-9]\d?|99\+)$/;

type NativeBadgeSetter = (label: string) => void;

/** How each platform shows the app badge. */
const NATIVE_BADGE_SETTERS: Partial<Record<NodeJS.Platform, NativeBadgeSetter>> = {
  darwin: setMacosDockBadge,
};

/** The label the badge may show. */
function normalizeAppBadgeLabel(value: unknown): string {
  return typeof value === "string" && BADGE_LABEL.test(value) ? value : "";
}

/** Shows `label` as the app's badge on this platform; an empty label clears it. */
export function setAppBadge(
  label: string,
  platform: NodeJS.Platform = process.platform,
  setters: Partial<Record<NodeJS.Platform, NativeBadgeSetter>> = NATIVE_BADGE_SETTERS,
): void {
  setters[platform]?.(normalizeAppBadgeLabel(label));
}
