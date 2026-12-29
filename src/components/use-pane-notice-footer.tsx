import { useMemo } from "react";
import { t } from "../i18n";
import { usePaneFooter } from "./layout/pane/footer";
import { usePaneFooterScopeActive } from "./layout/pane/footer/registration";
import { withoutCryptoVenueCode } from "../utils/crypto-pair";
import { readableStatus } from "../utils/reason-codes";
import { localizedUiError } from "../utils/ui-error-text";
import { useRemoteUiNode } from "../remote/semantic-tree";

export interface UsePaneNoticeFooterOptions {
  registrationId: string;
  notices: readonly string[];
  /** No longer read: the footer binds `!` for the pane's one ⚠. */
  focused?: boolean;
  /** Names the dialog when these are the pane's only warnings. */
  title?: string;
  enabled?: boolean;
  /**
   * The notes a picture of the pane prints as its note line, every notice otherwise: for a pane whose
   * footer already says some of them in other words (what its numbers leave out, as segments a capture keeps), the rest.
   */
  captureNotes?: readonly string[];
  /** What a notice reads as on screen; a report of the pane keeps the notice as it is given. */
  displayNotice?: (notice: string) => string;
  /** Those of `notices` that only say how the pane's figures are made: the ⚠ holds them after the warnings and stays muted. */
  explains?: readonly string[];
  /**
   * What stays in the row where a notice asks the reader to sign in or upgrade, longest form first; left out, the
   * asking part of that notice does (`planPrompt`).
   */
  prompt?: readonly string[];
}

const NONE: readonly string[] = [];

/** Said as a reader takes it: a coin's pair without the internal code of the venue it is charted on, and a source's reason code (UPSTREAM_ERROR) as what happened. */
const readableNotice = (notice: string) => readableStatus(withoutCryptoVenueCode(notice.trim()));

/**
 * A pane's data limitations, one plain sentence each. They open from the footer's one ⚠, together with every other
 * warning of the pane (`foldPaneWarnings`), and never stand in its row or in a banner over its body.
 */
export function usePaneNoticeFooter({
  registrationId,
  notices,
  title: rawTitle = "Data warnings",
  enabled = true,
  captureNotes,
  displayNotice = localizedUiError,
  explains = NONE,
  prompt = NONE,
}: UsePaneNoticeFooterOptions): void {
  const scopeActive = usePaneFooterScopeActive();
  const title = t(rawTitle);
  const noticeKey = JSON.stringify([...new Set(notices.map(readableNotice).filter(Boolean))]);
  const currentNotices = useMemo<readonly string[]>(() => JSON.parse(noticeKey), [noticeKey]);
  const capturedKey = captureNotes ? JSON.stringify(captureNotes.map((note) => readableStatus(note.trim())).filter(Boolean)) : null;
  const capturedNotes = useMemo<readonly string[] | null>(() => (capturedKey ? JSON.parse(capturedKey) : null), [capturedKey]);
  const explainKey = JSON.stringify(explains.map(readableNotice));
  const explained = useMemo(() => new Set<string>(JSON.parse(explainKey)), [explainKey]);
  const promptKey = JSON.stringify(prompt);
  const promptParts = useMemo(() => (JSON.parse(promptKey) as string[]).map((text) => [{ text, tone: "warning" as const }]), [promptKey]);
  const active = enabled && scopeActive && currentNotices.length > 0;

  // A report of the pane (`fn`) says the same warnings under its title, as a picture prints them under the pane.
  useRemoteUiNode(active ? {
    role: "report-notice",
    label: title,
    getMetadata: () => ({ texts: currentNotices }),
  } : null);

  usePaneFooter(registrationId, () => active ? {
    order: -10,
    info: [{
      id: "notices",
      icon: "warning",
      notes: currentNotices.map((notice) => displayNotice(notice)),
      explains: currentNotices.filter((notice) => explained.has(notice)).map((notice) => displayNotice(notice)),
      ...(capturedNotes ? { captureNotes: capturedNotes.map((notice) => displayNotice(notice)) } : {}),
      label: title,
      parts: [{ text: "⚠", tone: "warning" }],
      ...(promptParts.length ? { row: { parts: promptParts[0]!, variants: promptParts.slice(1) } } : {}),
    }],
  } : null, [active, title, currentNotices, capturedNotes, displayNotice, explained, promptParts]);
}
