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
   * Those of `notices` that say what is wrong with this listing's data now (its history is out of date, its refresh
   * failed): each listing's is read on its own. Any other notice is read once for every listing it says the same of.
   */
  states?: readonly (string | null | undefined)[];
  /**
   * What stays in the row where a notice asks the reader to sign in or upgrade, longest form first; left out, the
   * asking part of that notice does (`planPrompt`).
   */
  prompt?: readonly string[];
}

const NONE: readonly string[] = [];

/** The notices a caller lists again to say more of them, whichever of them are there now. */
function useNoticeSet(notices: readonly (string | null | undefined)[]): ReadonlySet<string> {
  const key = JSON.stringify(notices.flatMap((notice) => (notice ? [readableNotice(notice)] : [])));
  return useMemo(() => new Set<string>(JSON.parse(key)), [key]);
}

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
  states = NONE,
  prompt = NONE,
}: UsePaneNoticeFooterOptions): void {
  const scopeActive = usePaneFooterScopeActive();
  const title = t(rawTitle);
  const noticeKey = JSON.stringify([...new Set(notices.map(readableNotice).filter(Boolean))]);
  const currentNotices = useMemo<readonly string[]>(() => JSON.parse(noticeKey), [noticeKey]);
  const capturedKey = captureNotes ? JSON.stringify(captureNotes.map((note) => readableStatus(note.trim())).filter(Boolean)) : null;
  const capturedNotes = useMemo<readonly string[] | null>(() => (capturedKey ? JSON.parse(capturedKey) : null), [capturedKey]);
  const explained = useNoticeSet(explains);
  const stated = useNoticeSet(states);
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
      states: currentNotices.filter((notice) => stated.has(notice)).map((notice) => displayNotice(notice)),
      ...(capturedNotes ? { captureNotes: capturedNotes.map((notice) => displayNotice(notice)) } : {}),
      label: title,
      parts: [{ text: "⚠", tone: "warning" }],
      ...(promptParts.length ? { row: { parts: promptParts[0]!, variants: promptParts.slice(1) } } : {}),
    }],
  } : null, [active, title, currentNotices, capturedNotes, displayNotice, explained, stated, promptParts]);
}
