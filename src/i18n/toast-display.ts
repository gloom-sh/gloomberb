import { getLanguage, type AppLanguage } from ".";
import { scopedText } from "./scoped-display";

/**
 * Toast action labels are usually fixed client verbs, but plugin actions can
 * supply arbitrary text. Only this allowlist is localized; titles, bodies and
 * unknown action labels remain byte-for-byte source content.
 */
const LOCALIZED_ACTIONS = new Set([
  "Open",
  "Undo",
  "Retry",
  "Dismiss",
  "Upgrade",
  "View",
  "Sign in",
  "Revert",
  "View list",
  "Brokers",
  "Copy link",
  "Resend link",
  "Review",
  "Open Plugins",
  "Turn on",
]);

export function toastActionLabel(label: string, language: AppLanguage = getLanguage()): string {
  return LOCALIZED_ACTIONS.has(label) ? scopedText("notifications:", label, language) : label;
}
