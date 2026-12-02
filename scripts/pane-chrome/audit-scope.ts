export const SHELL_VIEW_IDS = [
  "shell",
  "command-bar",
  "command-bar-search",
  "theme-picker",
  "feedback-dialog",
  "pane-settings-dialog",
  "position-form",
  "pane-menu",
  "foreign-listing",
  "session-cards",
  "session-cards-menu",
  "index-history",
] as const;

export type ShellViewId = typeof SHELL_VIEW_IDS[number];

export function needsAuditRegistry(catalog: readonly { token: string }[], only: readonly string[] | undefined): boolean {
  if (!only) return true;
  const localTokens = new Set([...catalog.map((entry) => entry.token), ...SHELL_VIEW_IDS]);
  return only.some((token) => !localTokens.has(token));
}
