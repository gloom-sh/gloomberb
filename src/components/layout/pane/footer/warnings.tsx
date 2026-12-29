import { useCallback, useEffect, useMemo, useRef } from "react";
import { matchesNavigationKey, useKeybindings } from "../../../../app/keybindings";
import { tf } from "../../../../i18n";
import { useViewport } from "../../../../react/input";
import { Box, ScrollBox, type ScrollBoxRenderable } from "../../../../ui";
import { useDialogKeyboard, useOptionalDialog, type AlertContext } from "../../../../ui/dialog";
import { logFailure } from "../../../../utils/log-failure";
import { wrapTextLines } from "../../../../utils/text-wrap";
import { markPaneNoticesSeen, noticeSubject, usePaneNoticesSeen, warningSubject } from "../../../pane-notice-seen";
import { Button } from "../../../ui/button";
import { DialogFrame } from "../../../ui/frame";
import { Prose } from "../../../ui/prose";
import { PANE_WARNINGS_ID, paneWarnings, type CombinedPaneFooter, type PaneWarning } from "./model";

function NoticeDialog({ notices, title, dismiss, dialogId }: AlertContext & {
  notices: readonly string[];
  title: string;
}) {
  const viewport = useViewport();
  // Room for the frame of the dialog and the margin beside it, on a phone too.
  const width = Math.max(8, Math.min(74, viewport.width - 12));
  const contentHeight = notices.reduce((total, notice) => total + wrapTextLines(notice, Math.max(8, width - 1)).length, 0)
    + Math.max(0, notices.length - 1);
  const height = Math.max(1, Math.min(contentHeight, 18, viewport.height - 10));
  const scrollRef = useRef<ScrollBoxRenderable | null>(null);
  const bindings = useKeybindings();
  useDialogKeyboard((event) => {
    const key = event.name ?? event.key;
    const plain = !event.ctrl && !event.alt && !event.meta && !event.super;
    if (plain && (key === "enter" || key === "return" || key === "escape")) {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return;
    }
    const scroll = scrollRef.current;
    if (!scroll) return;
    const down = matchesNavigationKey(bindings, "down", event, { defaultMatches: plain && key === "down" });
    const up = matchesNavigationKey(bindings, "up", event, { defaultMatches: plain && key === "up" });
    const delta = down ? 1 : up ? -1 : plain && key === "pagedown" ? height : plain && key === "pageup" ? -height : null;
    if (delta === null && !(plain && (key === "home" || key === "end"))) return;
    event.preventDefault();
    event.stopPropagation();
    scroll.scrollTo(delta !== null ? Math.max(0, scroll.scrollTop + delta) : key === "home" ? 0 : scroll.scrollHeight);
  }, { scope: dialogId });

  return (
    <DialogFrame title={title}>
      <Box width={width} flexDirection="column">
        <ScrollBox ref={scrollRef} scrollY height={height} width="100%" aria-label={title}>
          {notices.map((notice, index) => (
            <Box key={notice} flexDirection="column" marginBottom={index < notices.length - 1 ? 1 : 0}>
              <Prose text={notice} width={width - 1} />
            </Box>
          ))}
        </ScrollBox>
        <Box height={1} />
        <Button label="Close" onPress={dismiss} />
      </Box>
    </DialogFrame>
  );
}

const TOOLTIP_NOTICES = 3;

/** What the ⚠ says under the pointer: the warnings themselves, before any note, never just that there are some. */
function noticeTooltip(notices: readonly string[]): string {
  const more = notices.length - TOOLTIP_NOTICES;
  return [...notices.slice(0, TOOLTIP_NOTICES), ...(more > 0 ? [tf("+{count} more", { count: more })] : [])].join("\n");
}

/** What the dialog holds, by what it says and, for what is wrong with one listing's data, of which. */
function openSubjects(notices: readonly string[], warnings: readonly PaneWarning[]): string[] {
  const states = warnings.filter(({ state }) => state);
  return [...states.map(warningSubject), ...notices.filter((notice) => !states.some(({ text }) => text === notice)).map(noticeSubject)];
}

interface OpenedWarnings {
  subjects: ReadonlySet<string>;
  dismiss?: () => void;
}

/**
 * A pane's one ⚠ (foldPaneWarnings) with its press: every warning of the pane in one dialog, then what says how to
 * read it. It is yellow until the warnings have been read, there or in a tooltip that held them all, then muted; a new
 * one turns it yellow again, and so does what is wrong with the data of another listing; a changed count or date does not
 * (`warningSubject`), and a note never does.
 */
export function usePaneWarnings(footer: CombinedPaneFooter): CombinedPaneFooter {
  const dialog = useOptionalDialog();
  const folded = footer.info.find((segment) => segment.id === PANE_WARNINGS_ID);
  const title = folded?.label ?? "";
  const noticeKey = folded ? JSON.stringify([folded.notes, paneWarnings(folded)]) : "";
  const [notices, warnings] = useMemo<readonly [readonly string[], readonly PaneWarning[]]>(() => (
    noticeKey ? JSON.parse(noticeKey) : [[], []]), [noticeKey]);
  const seen = usePaneNoticesSeen(warnings);
  const opened = useRef<OpenedWarnings | null>(null);

  // A ticker, window or refresh may change while the dialog is open. It closes once none of what it says holds
  // any more; a count that moved, or one warning of several that cleared, does not take it from its reader.
  useEffect(() => {
    if (opened.current && !openSubjects(notices, warnings).some((subject) => opened.current?.subjects.has(subject))) opened.current.dismiss?.();
  }, [notices, warnings]);
  useEffect(() => () => opened.current?.dismiss?.(), []);

  const tooltip = noticeTooltip(notices);
  // Read under the pointer only when it said every warning, and the ones there are now.
  const readTooltip = useCallback((said: string) => {
    if (warnings.length <= TOOLTIP_NOTICES && said === tooltip) markPaneNoticesSeen(warnings);
  }, [tooltip, warnings]);
  const open = useCallback(() => {
    if (!dialog || opened.current) return;
    const shown: OpenedWarnings = { subjects: new Set(openSubjects(notices, warnings)) };
    opened.current = shown;
    markPaneNoticesSeen(warnings);
    void dialog.alert({
      size: "large",
      closeOnClickOutside: true,
      content: (context: AlertContext) => {
        shown.dismiss = context.dismiss;
        return <NoticeDialog {...context} title={title} notices={notices} />;
      },
    }).catch(logFailure("pane-warnings", "Open data warnings dialog failed")).finally(() => {
      opened.current = null;
    });
  }, [dialog, notices, title, warnings]);

  return useMemo(() => {
    if (notices.length === 0) return footer;
    const tone = seen || warnings.length === 0 ? "muted" as const : "warning" as const;
    const parts = [{ text: "⚠", tone }];
    return {
      ...footer,
      info: footer.info.map((segment) => (segment.id === PANE_WARNINGS_ID ? {
        ...segment,
        parts,
        title: tooltip,
        onTitleRead: readTooltip,
        ...(dialog ? { onPress: open } : {}),
      } : segment)),
      pictureInfo: footer.pictureInfo?.map((segment) => (segment.icon === "warning" ? { ...segment, parts } : segment)),
    };
  }, [dialog, footer, notices, open, readTooltip, seen, tooltip, warnings]);
}
