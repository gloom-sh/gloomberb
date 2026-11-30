import type { PaneTemplateCreateOptions } from "../../types/plugin";
import type { TickerRecord } from "../../types/ticker";
import type { CommandBarWorkflowRoute } from "../command-bar/workflow/types";

/** A yes-or-no question before an action that is hard to take back. */
export interface ConfirmModalOptions {
  confirmId: string;
  title: string;
  body: string[];
  confirmLabel: string;
  /** Shown as "Cancel" when missing or "Back". */
  cancelLabel?: string;
  /** Danger unless said otherwise: most confirms guard a deletion. */
  tone?: "default" | "danger";
  /** What Enter answers: `cancel` for an opt-in a stray Enter must not accept (ConfirmDialog). */
  defaultAction?: "confirm" | "cancel";
  /** Reads what it acts on when it runs, not when the confirm opened. */
  onConfirm: () => void | Promise<void>;
  /** "stay" keeps the confirm open after it ran; "back" closes it, as "close" does. */
  successBehavior?: "close" | "back" | "stay";
  /**
   * Runs once `onConfirm` succeeded and the confirm has closed (or stayed),
   * for work that belongs after it, such as opening the bar again. Skipped
   * when the confirm was closed before the work finished.
   */
  onSuccess?: () => void;
  /**
   * Says what `onConfirm` threw once the confirm was closed and cannot say it
   * inline: on the row it concerns, say. A toast when missing.
   */
  onFailureAfterClose?: (failure: unknown) => void;
}

/**
 * What to fill in. The host builds the form when it opens, from the state at
 * that moment, so a launch from a menu, a pane or the bar needs no builder of
 * its own.
 */
export type FormModalRequest =
  | { kind: "builtin"; actionId: string }
  /** `focus` is the field typing starts in when `values` fill the ones before it; the first one when missing or hidden. */
  | { kind: "plugin-command"; commandId: string; values?: Record<string, string>; focus?: string }
  /** `options` are the caller's own (a symbol, an instrument), kept for the pane the form creates. */
  | { kind: "pane-template"; templateId: string; arg?: string; options?: PaneTemplateCreateOptions }
  | { kind: "add-to-portfolio"; ticker: TickerRecord; portfolioId?: string | null }
  | { kind: "route"; route: CommandBarWorkflowRoute }
  | { kind: "confirm"; confirm: ConfirmModalOptions };

type FormModalListener = (request: FormModalRequest) => boolean;

const listeners = new Set<FormModalListener>();

/**
 * Opens a form in the central modal. Asked for while a form or confirm is
 * open, it opens once that one closes. False when no host is mounted (a
 * detached window, an isolated render), when there is nothing to fill in, or
 * when another form is already waiting.
 */
export function openFormModal(request: FormModalRequest): boolean {
  // One host answers: the newest, as an older one is on its way out.
  const host = [...listeners].at(-1);
  return host ? host(request) : false;
}

/** Opens a confirm in the same modal, after the form or confirm already open, if any. */
export function openConfirmModal(confirm: ConfirmModalOptions): boolean {
  return openFormModal({ kind: "confirm", confirm });
}

export function subscribeFormModalRequests(listener: FormModalListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
