import type { ASKGConversationSummary } from "../../../../api-client/askg";
import { subscribeVerifiedCloudSession } from "../../../../api-client/verified-session";
import { createListenerSet } from "../../../../utils/listeners";
import type { ASKGSessionController } from "./controller";
import { activeTurn, isTurnRunning } from "./model";

export type ASKGConversationRunStatus = "answering" | "done" | "error";

export interface ASKGConversationListItem extends ASKGConversationSummary {
  /** Live indicator for a conversation answering now, finished in the background, or failed. */
  runStatus?: ASKGConversationRunStatus;
}

export interface ASKGLiveConversation {
  /** Server conversation id once known, else `pending:<turnId>`. */
  id: string;
  /** Initial local key before the server assigns a conversation id. */
  localId: string;
  /** Server conversation id once received from the `session` event, else null. */
  conversationId: string | null;
  title: string | null;
  updatedAt: string;
  status: ASKGConversationRunStatus;
  controller: ASKGSessionController;
  attachedPaneIds: Set<string>;
  /** True when the turn finished while detached from every pane; cleared when opened. */
  unseenDone: boolean;
}

const PENDING_PREFIX = "pending:";
const MAX_DETACHED_FINISHED_RUNS = 16;

function deriveTitle(prompt: string | undefined): string | null {
  const firstLine = prompt?.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim();
  return firstLine || null;
}

function liveText(controller: ASKGSessionController): string {
  return controller
    .getState()
    .turns.flatMap((turn) => [turn.prompt, turn.answer])
    .filter(Boolean)
    .join("\n");
}

function timestampOf(conversation: Pick<ASKGConversationSummary, "lastMessageAt" | "updatedAt" | "createdAt">): number {
  const raw = conversation.lastMessageAt ?? conversation.updatedAt ?? conversation.createdAt;
  const parsed = raw ? Date.parse(raw) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

interface TrackedEntry {
  run: ASKGLiveConversation;
  wasRunning: boolean;
  unsubscribe: () => void;
  onFinished?: (run: ASKGLiveConversation) => void;
}

/**
 * Tracks Ask Gloom conversations whose answers are streaming (foreground or background)
 * or waiting to be seen after finishing/failing in the background.
 */
export class ASKGLiveRunRegistry {
  private readonly listeners = createListenerSet();
  private readonly byController = new Map<ASKGSessionController, TrackedEntry>();
  private readonly byId = new Map<string, TrackedEntry>();
  /** Maps a pre-session `pending:<turnId>` id to the server `conversationId` it became. */
  private readonly aliases = new Map<string, string>();
  /** Tracks which stored conversation each mounted Ask Gloom pane currently displays. */
  private readonly openByPane = new Map<string, string>();
  private snapshot: readonly ASKGLiveConversation[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  subscribe = (listener: () => void): (() => void) => this.listeners.subscribe(listener);

  getSnapshot = (): readonly ASKGLiveConversation[] => this.snapshot;

  resolveId(id: string): string {
    return this.aliases.get(id) ?? id;
  }

  isPendingId(id: string): boolean {
    const resolved = this.resolveId(id);
    if (!resolved.startsWith(PENDING_PREFIX)) return false;
    return !this.byId.get(resolved)?.run.conversationId;
  }

  find(id: string): ASKGLiveConversation | null {
    const resolved = this.resolveId(id);
    return this.byId.get(resolved)?.run ?? null;
  }

  hasController(controller: ASKGSessionController): boolean {
    return this.byController.has(controller);
  }

  /** True when `controller` is currently attached to an Ask Gloom pane. */
  isAttached(controller: ASKGSessionController): boolean {
    const entry = this.byController.get(controller);
    return entry ? entry.run.attachedPaneIds.size > 0 : false;
  }

  /** True when `controller` is attached to `paneId`. */
  isAttachedToPane(controller: ASKGSessionController, paneId: string): boolean {
    const entry = this.byController.get(controller);
    return entry ? entry.run.attachedPaneIds.has(paneId) : false;
  }

  /** The single pane currently displaying this live conversation, or null when detached/not live. */
  ownerPaneId(id: string): string | null {
    const entry = this.byId.get(this.resolveId(id));
    if (!entry) return null;
    for (const paneId of entry.run.attachedPaneIds) return paneId;
    return null;
  }

  /** Records which conversation a mounted pane is currently showing (idle or running). */
  setPaneOpenConversation(paneId: string, conversationId: string | null): void {
    if (conversationId) this.openByPane.set(paneId, this.resolveId(conversationId));
    else this.openByPane.delete(paneId);
  }

  /** True when another mounted Ask Gloom pane currently displays `conversationId`. */
  isOpenInOtherPane(conversationId: string, paneId: string): boolean {
    const resolved = this.resolveId(conversationId);
    for (const [otherPaneId, openId] of this.openByPane) {
      if (otherPaneId !== paneId && openId === resolved) return true;
    }
    const live = this.byId.get(resolved);
    if (live) {
      for (const attached of live.run.attachedPaneIds) {
        if (attached !== paneId) return true;
      }
    }
    return false;
  }

  /** Ensures `controller` is tracked as a live conversation while running or holding unsaved state. */
  track(
    controller: ASKGSessionController,
    options: {
      paneId: string;
      title?: string | null;
      onFinished?: (run: ASKGLiveConversation) => void;
    },
  ): ASKGLiveConversation {
    const existing = this.byController.get(controller);
    if (existing) {
      if (existing.run.attachedPaneIds.size === 0 || existing.run.attachedPaneIds.has(options.paneId)) {
        existing.run.attachedPaneIds.add(options.paneId);
      }
      existing.run.unseenDone = false;
      if (options.onFinished) existing.onFinished = options.onFinished;
      if (options.title && !existing.run.title) existing.run.title = options.title;
      this.syncEntry(existing);
      return existing.run;
    }

    const state = controller.getState();
    const firstTurn = state.turns[0];
    const localId = `${PENDING_PREFIX}${firstTurn?.id ?? `${this.now()}-${this.byController.size + 1}`}`;
    const conversationId = state.conversationId;
    const id = conversationId ?? localId;
    const running = isTurnRunning(state);
    const lastTurn = activeTurn(state);
    const status: ASKGConversationRunStatus = running
      ? "answering"
      : lastTurn?.status === "error"
        ? "error"
        : "done";

    // Replacing a previous finished entry for the same conversation id (for example a follow-up).
    const prior = this.byId.get(id);
    if (prior && prior.run.controller !== controller) {
      this.dropEntry(prior, prior.run.attachedPaneIds.size === 0);
    }

    const run: ASKGLiveConversation = {
      id,
      localId,
      conversationId,
      title: options.title ?? deriveTitle(firstTurn?.prompt),
      updatedAt: new Date(this.now()).toISOString(),
      status,
      controller,
      attachedPaneIds: new Set([options.paneId]),
      unseenDone: false,
    };

    const entry: TrackedEntry = {
      run,
      wasRunning: running,
      onFinished: options.onFinished,
      unsubscribe: () => {},
    };
    entry.unsubscribe = controller.subscribe(() => {
      this.syncEntry(entry);
    });

    this.byController.set(controller, entry);
    this.byId.set(id, entry);
    if (conversationId) this.aliases.set(localId, conversationId);
    this.emit();
    return run;
  }

  /**
   * Attaches `paneId` to an existing live/background conversation and clears its unread done mark.
   * Refuses if another pane already owns the live controller so two panes never cancel or mutate each other's run.
   */
  attachToPane(id: string, paneId: string): ASKGLiveConversation | null {
    const resolved = this.resolveId(id);
    const entry = this.byId.get(resolved);
    if (!entry) return null;
    if (entry.run.attachedPaneIds.size > 0 && !entry.run.attachedPaneIds.has(paneId)) {
      return null;
    }
    entry.run.attachedPaneIds.add(paneId);
    const changed = entry.run.unseenDone;
    entry.run.unseenDone = false;
    this.setPaneOpenConversation(paneId, entry.run.id);
    if (changed) this.emit();
    return entry.run;
  }

  markSeen(id: string): void {
    const entry = this.byId.get(this.resolveId(id));
    if (!entry || !entry.run.unseenDone) return;
    entry.run.unseenDone = false;
    this.emit();
  }

  /**
   * Detaches `paneId` when the pane switches to another conversation or starts a new one.
   * Running turns and unsaved/errored turns stay alive in the background instead of being cancelled.
   */
  detachFromPane(controller: ASKGSessionController, paneId: string): boolean {
    const entry = this.byController.get(controller);
    if (!entry) return false;
    entry.run.attachedPaneIds.delete(paneId);
    if (entry.run.attachedPaneIds.size === 0) {
      controller.denyPendingConfirmations();
    }
    const state = controller.getState();
    const running = isTurnRunning(state);
    const lastTurn = activeTurn(state);
    const keepDetached = running
      || lastTurn?.status === "error"
      || (!state.conversationId && state.turns.length > 0);
    if (!keepDetached && entry.run.attachedPaneIds.size === 0) {
      this.dropEntry(entry, true);
      this.emit();
      return true;
    }
    this.evictOldFinished();
    this.emit();
    return true;
  }

  /**
   * Releases the foreground controller of a pane that was closed.
   * Stops and disposes it when no other pane holds it.
   */
  disposeForClosedPane(controller: ASKGSessionController, paneId: string): void {
    this.openByPane.delete(paneId);
    const entry = this.byController.get(controller);
    if (!entry) {
      controller.dispose();
      return;
    }
    entry.run.attachedPaneIds.delete(paneId);
    if (entry.run.attachedPaneIds.size === 0) {
      this.dropEntry(entry, true);
      this.emit();
    }
  }

  /** Cancels and removes a conversation (used when deleting it from the list). */
  cancelAndRemove(id: string): void {
    const resolved = this.resolveId(id);
    const entry = this.byId.get(resolved);
    if (!entry) return;
    entry.run.controller.cancel();
    this.dropEntry(entry, true);
    this.emit();
  }

  /** Concatenated prompt + answer text for instant client-side search across live runs. */
  searchText(id: string): string {
    const entry = this.byId.get(this.resolveId(id));
    return entry ? liveText(entry.run.controller) : "";
  }

  clear(): void {
    for (const entry of [...this.byController.values()]) {
      this.dropEntry(entry, true);
    }
    this.byController.clear();
    this.byId.clear();
    this.aliases.clear();
    this.openByPane.clear();
    this.emit();
  }

  private syncEntry(entry: TrackedEntry): void {
    const state = entry.run.controller.getState();
    let changed = false;

    if (state.conversationId && entry.run.conversationId !== state.conversationId) {
      const previousId = entry.run.id;
      this.byId.delete(previousId);
      entry.run.conversationId = state.conversationId;
      entry.run.id = state.conversationId;
      this.aliases.set(entry.run.localId, state.conversationId);
      const collision = this.byId.get(state.conversationId);
      if (collision && collision !== entry) {
        this.dropEntry(collision, collision.run.attachedPaneIds.size === 0);
      }
      this.byId.set(state.conversationId, entry);
      for (const paneId of entry.run.attachedPaneIds) {
        this.openByPane.set(paneId, state.conversationId);
      }
      changed = true;
    }

    const derived = deriveTitle(state.turns[0]?.prompt);
    if (derived && !entry.run.title) {
      entry.run.title = derived;
      changed = true;
    }

    const running = isTurnRunning(state);
    const finished = entry.wasRunning && !running;
    entry.wasRunning = running;

    const lastTurn = activeTurn(state);
    const nextStatus: ASKGConversationRunStatus = running
      ? "answering"
      : lastTurn?.status === "error"
        ? "error"
        : "done";
    if (entry.run.status !== nextStatus) {
      entry.run.status = nextStatus;
      entry.run.updatedAt = new Date(this.now()).toISOString();
      changed = true;
    }

    if (finished) {
      entry.run.updatedAt = new Date(this.now()).toISOString();
      if (entry.run.attachedPaneIds.size === 0 && nextStatus === "done") {
        entry.run.unseenDone = true;
      }
      changed = true;
      entry.onFinished?.(entry.run);
      this.evictOldFinished();
    }

    if (changed) this.emit();
  }

  private evictOldFinished(): void {
    const detachedFinished = [...this.byController.values()]
      .filter((entry) => entry.run.attachedPaneIds.size === 0 && !isTurnRunning(entry.run.controller.getState()))
      .sort((a, b) => Date.parse(a.run.updatedAt) - Date.parse(b.run.updatedAt));
    while (detachedFinished.length > MAX_DETACHED_FINISHED_RUNS) {
      const oldest = detachedFinished.shift();
      if (oldest) this.dropEntry(oldest, true);
    }
  }

  private dropEntry(entry: TrackedEntry, disposeController: boolean): void {
    entry.unsubscribe();
    this.byController.delete(entry.run.controller);
    if (this.byId.get(entry.run.id) === entry) this.byId.delete(entry.run.id);
    if (this.byId.get(entry.run.localId) === entry) this.byId.delete(entry.run.localId);
    if (disposeController) entry.run.controller.dispose();
  }

  private emit(): void {
    this.snapshot = [...this.byController.values()].map((entry) => ({
      ...entry.run,
      attachedPaneIds: new Set(entry.run.attachedPaneIds),
    }));
    this.listeners.notify();
  }
}

export const askgLiveRuns = new ASKGLiveRunRegistry();

subscribeVerifiedCloudSession(() => {
  askgLiveRuns.clear();
});

/**
 * Merges server-listed conversations with active and background live runs so
 * in-flight or just-finished conversations stay visible across list refreshes.
 */
export function mergeConversationsWithLiveRuns(
  stored: readonly ASKGConversationSummary[],
  runs: readonly ASKGLiveConversation[],
): ASKGConversationListItem[] {
  const byId = new Map<string, ASKGConversationListItem>();
  for (const conversation of stored) {
    byId.set(conversation.id, { ...conversation });
  }
  for (const run of runs) {
    const id = run.conversationId ?? run.id;
    const statusBadge: ASKGConversationRunStatus | undefined =
      run.status === "answering"
        ? "answering"
        : run.status === "error"
          ? "error"
          : run.unseenDone
            ? "done"
            : undefined;
    const existing = byId.get(id);
    if (existing) {
      const latestAt = timestampOf({ lastMessageAt: run.updatedAt, updatedAt: run.updatedAt, createdAt: run.updatedAt }) > timestampOf(existing)
        ? run.updatedAt
        : existing.lastMessageAt;
      byId.set(id, {
        ...existing,
        title: existing.title ?? run.title,
        lastMessageAt: latestAt,
        updatedAt: latestAt ?? existing.updatedAt,
        ...(statusBadge ? { runStatus: statusBadge } : {}),
      });
      continue;
    }
    // Only synthesize an unstored row while the turn is running, errored, unseen-done, or has unsaved turns.
    const turns = run.controller.getState().turns;
    if (!statusBadge && turns.length === 0) continue;
    byId.set(id, {
      id,
      title: run.title,
      messageCount: turns.length,
      lastMessageAt: run.updatedAt,
      createdAt: run.updatedAt,
      updatedAt: run.updatedAt,
      ...(statusBadge ? { runStatus: statusBadge } : {}),
    });
  }
  return [...byId.values()].sort(
    (left, right) => timestampOf(right) - timestampOf(left) || right.id.localeCompare(left.id),
  );
}

/**
 * Filters conversations by whitespace-separated terms against titles and any
 * extra text (in-memory transcripts or live turns).
 */
export function filterConversations<T extends ASKGConversationSummary>(
  conversations: readonly T[],
  query: string,
  extraText?: (id: string) => string,
): T[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [...conversations];
  return conversations.filter((conversation) => {
    const haystack = `${conversation.title ?? ""}\n${extraText?.(conversation.id) ?? ""}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
