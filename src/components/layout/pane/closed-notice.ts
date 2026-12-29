import { t, tf } from "../../../i18n";
import type { AppNotificationRequest } from "../../../types/plugin-notifications";

const CLOSED_NOTICE_MS = 4_000;

/** Says what just closed, with the way back. One at a time: closing another pane replaces it. */
export function closedPaneNotice(closed: string | { count: number }, undo: () => void): AppNotificationRequest {
  return {
    body: typeof closed === "string" ? tf("{pane} closed", { pane: closed }) : tf("{count} windows closed", closed),
    type: "info",
    key: "pane-closed",
    duration: CLOSED_NOTICE_MS,
    action: { label: t("Undo"), onClick: undo },
  };
}
