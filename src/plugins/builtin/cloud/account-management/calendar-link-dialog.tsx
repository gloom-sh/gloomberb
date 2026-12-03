/**
 * "Add to Calendar…": the account's private calendar link, offered where
 * people read their own names' earnings (the earnings board on their lists,
 * the portfolio pane's menu) instead of only under ACM > Calendar. The same
 * link and the same flow as that tab (`useCalendarLink`): the first copy
 * creates it, and a copied link shows to select by hand. Replacing it stays in
 * ACM.
 *
 * The link is shown in this dialog only, after a copy, and is gone when it
 * closes: it never enters a pane, its state, a share or a log.
 */
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { requestAuthDialog } from "../../../../account/auth-dialog";
import { apiClient } from "../../../../api-client";
import { Button, EmptyState, Spinner, loadingText } from "../../../../components";
import { DialogActions } from "../../../../components/ui/dialog-actions";
import { DialogFrame, fitDialogWidth } from "../../../../components/ui/frame";
import { t } from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { useViewport } from "../../../../react/input";
import { useThemeColors } from "../../../../theme/theme-context";
import { Box, Text, useUiHost } from "../../../../ui";
import { useDialogKeyboard, useOptionalDialog, type DialogApi, type PromptContext } from "../../../../ui/dialog";
import { isPlainKey } from "../../../../utils/keyboard";
import { logFailure } from "../../../../utils/log-failure";
import { usePluginAppActions } from "../../../runtime";
import { CalendarLinkStats, CalendarLinkText, useCalendarLink } from "./calendar-link";

/** The action's name wherever it is offered: a pane menu, a footer hint's title. */
export const ADD_TO_CALENDAR = "Add to Calendar…";

/** Cells: the sentence under the title in two lines, the link in two. */
const CONTENT_WIDTH = 60;
/** Border plus padding the terminal dialog host draws around the content. */
const TERMINAL_DIALOG_CHROME = 6;
/** Where a failed step is recorded, as fixed text: never the link. */
const LOG = "account-management.calendar-link";

/** The signed-in account, by id; empty once signed out. */
function accountId(): string {
  return apiClient.isSignedIn() ? apiClient.getCurrentUser()?.id ?? "account" : "";
}

function CalendarLinkDialog({ dialogId, dismiss }: PromptContext<void>) {
  useAppLanguage();
  const colors = useThemeColors();
  const desktop = useUiHost().kind === "desktop-web";
  // The terminal's box is the window less its border and padding: a narrow one wraps the words inside it.
  const viewport = useViewport();
  const width = Math.max(16, Math.min(CONTENT_WIDTH, viewport.width - TERMINAL_DIALOG_CHROME - 2));
  const account = useSyncExternalStore((onChange) => apiClient.subscribeCurrentUser(onChange), accountId, accountId);
  const { feed, loading, loadError, busy, message, shownUrl, retry, copyLink } = useCalendarLink(account);
  // Signed out under it (another window, an expired session): the link goes with the account.
  useEffect(() => {
    if (!account) dismiss();
  }, [account, dismiss]);

  const failed = !!loadError && !feed;
  const waiting = loading && !feed;
  const copy = useCallback(() => {
    copyLink().catch(logFailure(LOG, "Copying the calendar link failed"));
  }, [copyLink]);
  useDialogKeyboard((event) => {
    if (event.name === "escape") {
      event.stopPropagation?.();
      dismiss();
      return;
    }
    if (!isPlainKey(event, "c", "enter", "return")) return;
    event.preventDefault?.();
    event.stopPropagation?.();
    // A held key copies once.
    if (event.repeat || waiting) return;
    if (failed) retry().catch(logFailure(LOG, "Loading the calendar link failed"));
    else copy();
  }, { scope: dialogId });

  return (
    <DialogFrame
      title="Add to Calendar"
      footer={failed || waiting ? "Esc close" : "c copy link · Esc close"}
      // The desktop's button shows its key, and the close button stands for Esc.
      desktopFooter={null}
      onClose={dismiss}
    >
      <Box flexDirection="column" gap={1} {...(desktop ? { style: { width: fitDialogWidth(CONTENT_WIDTH) } } : { width })}>
        {/* In the body, not the frame's subtitle: a line longer than the body would widen the desktop dialog to fit it. */}
        <Text fg={colors.textDim} wrapText>
          {t("Earnings, ex-dividend dates and major US releases for what you hold and watch, in Google, Apple or Outlook Calendar.")}
        </Text>
        {waiting ? <Spinner label={loadingText(t("calendar link"))} /> : failed ? (
          <EmptyState status="error" title={loadError} retry={{ onRetry: () => retry(), pending: loading }} />
        ) : (
          <>
            {/* The terminal's grid brings a pane's one-cell inset, which a dialog has already. */}
            {feed ? <Box marginLeft={desktop ? 0 : -1}><CalendarLinkStats feed={feed} width={width} /></Box> : null}
            <DialogActions>
              <Button
                label={busy && !feed ? t("Creating...") : t("Copy Calendar Link")}
                variant="primary"
                shortcut="c"
                disabled={busy}
                onPress={copy}
              />
            </DialogActions>
            {message || shownUrl ? (
              <Box flexDirection="column">
                {message ? (
                  <Text fg={message.tone === "error" ? colors.negative : message.tone === "success" ? colors.positive : colors.textDim} wrapText>
                    {message.text}
                  </Text>
                ) : null}
                <CalendarLinkText url={shownUrl} />
              </Box>
            ) : null}
          </>
        )}
      </Box>
    </DialogFrame>
  );
}

/** One at a time: a second press while it is up does nothing. */
let open = false;

/** Opens the dialog for the signed-in account. */
function openCalendarLinkDialog(dialog: DialogApi): void {
  if (open) return;
  open = true;
  dialog
    .prompt<void>({
      closeOnClickOutside: true,
      // The terminal host defaults to 60 columns; the desktop sizes to the content.
      style: { width: CONTENT_WIDTH + TERMINAL_DIALOG_CHROME },
      content: (context) => <CalendarLinkDialog {...context} />,
    })
    .finally(() => {
      open = false;
    })
    .catch(logFailure(LOG, "The calendar link dialog failed"));
}

/**
 * What "Add to Calendar…" does: the calendar link dialog for a signed-in
 * account. Signed out, the account dialog first (the link is kept with an
 * account, on every plan), then the link once the person is in.
 */
export function useAddToCalendar(): () => void {
  const dialog = useOptionalDialog();
  const { openCommandBar } = usePluginAppActions();
  return useCallback(() => {
    if (!dialog) return;
    const show = () => openCalendarLinkDialog(dialog);
    if (apiClient.isSignedIn()) {
      show();
      return;
    }
    const asked = requestAuthDialog({ mode: "signup", reason: t("Your calendar link is kept with your account."), onSignedIn: show });
    if (!asked) openCommandBar("Sign Up");
  }, [dialog, openCommandBar]);
}
