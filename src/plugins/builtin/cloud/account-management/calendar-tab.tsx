import { useMemo } from "react";
import {
  Button,
  EmptyState,
  Spinner,
  loadingText,
  usePaneFooter,
  type PaneHint,
} from "../../../../components";
import { t } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { scopedHint } from "../../../../i18n/scoped-display";
import { Box } from "../../../../ui";
import { CalendarLinkStats, CalendarLinkText, useCalendarLink } from "./calendar-link";

/** The Calendar tab of the account pane: one private link to subscribe to in Google, Apple or Outlook Calendar. */
export function CalendarAccountTab({ width, sessionMarker }: { width: number; sessionMarker: string }) {
  const language = useAppLanguage();
  const { feed, loading, loadError, busy, message, shownUrl, retry, copyLink, regenerateLink } = useCalendarLink(sessionMarker);

  const hints = useMemo<PaneHint[]>(() => {
    if (!feed && (loading || loadError)) return [];
    return [
      { id: "copy", key: "c", label: scopedHint("", "Copy Link", "opy link", language), title: t("Copy Calendar Link"), onPress: () => { void copyLink(); }, disabled: busy },
      ...(feed
        ? [{ id: "regenerate", key: "n", label: scopedHint("account:", "New link", "ew link", language), title: t("Regenerate Link"), onPress: () => { void regenerateLink(); }, disabled: busy }]
        : []),
    ];
  }, [busy, copyLink, feed, language, loadError, loading, regenerateLink]);

  usePaneFooter("account-management:calendar", () => ({
    info: [
      ...(busy ? [{ id: "busy", parts: [{ text: t("working"), tone: "muted" as const }] }] : []),
      ...(message && !busy ? [{
        id: "status",
        inWords: "answer" as const,
        parts: [{
          text: message.text,
          tone: message.tone === "error" ? "negative" as const : message.tone === "success" ? "positive" as const : "muted" as const,
        }],
      }] : []),
    ],
    hints,
  }), [busy, hints, language, message]);

  if (loading && !feed) return <Spinner label={loadingText(t("calendar link"))} />;

  if (loadError && !feed) {
    return (
      <EmptyState
        status="error"
        title={loadError}
        retry={{ onRetry: () => retry(), pending: loading }}
      />
    );
  }

  if (!feed) {
    return (
      <EmptyState
        title={t("No calendar link yet.")}
        hint={t("Updates on its own.")}
        actions={(
          <Button
            label={busy ? t("Creating...") : t("Copy Calendar Link")}
            variant="primary"
            onPress={() => { void copyLink(); }}
            disabled={busy}
          />
        )}
      />
    );
  }

  return (
    <Box flexDirection="column" width={width} gap={1}>
      <CalendarLinkStats feed={feed} width={width} />
      <CalendarLinkText url={shownUrl} />
    </Box>
  );
}
