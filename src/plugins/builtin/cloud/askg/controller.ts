import { createListenerSet } from "../../../../utils/listeners";
import {
  ASKGTransportError,
  type ASKGConversationDetail,
  type ASKGToolResultOutcome,
  type ASKGTransport,
} from "../../../../api-client/askg";
import {
  CONFIRMATION_WAITING_NOTE,
  toolCallRemainingMs,
  type ASKGToolExecutor,
  type ASKGToolGate,
  type ASKGToolPreview,
} from "./executor";
import {
  activeTurn,
  askgReducer,
  canRateTurn,
  EMPTY_ASKG_CONVERSATION,
  isTurnRunning,
  NOT_APPROVED_IN_TIME_NOTE,
  requiresLocalConfirmation,
  type ASKGAction,
  type ASKGConversationState,
  type ASKGErrorState,
  type ASKGTurnFeedback,
} from "./model";
import {
  ASKG_CLIENT_CAPABILITIES,
  ASKG_PROTOCOL_VERSION,
  type ASKGCapabilities,
  type ASKGClientDescriptor,
  type ASKGFeedbackRating,
  type ASKGFeedbackReason,
  type ASKGFeedbackRequest,
  type ASKGSessionContext,
  type ASKGSessionStartResponse,
  type ASKGSseEvent,
  type ASKGToolCallEvent,
  type ASKGTurnRequest,
  type ClientToolManifest,
  type ToolResultPayload,
} from "./protocol";
import { toolErrorNote } from "./notes";
import { logFailure } from "../../../../utils/log-failure";

/** Turns kept as context for the next question. */
const MAX_HISTORY_TURNS = 8;

/** Ceiling used until the server states its own turn budget. */
const DEFAULT_TURN_WALL_CLOCK_MS = 120_000;
/** Sessions are renegotiated a little before they expire. */
const SESSION_EXPIRY_GRACE_MS = 5_000;
/**
 * A confirmation prompt closes this long before the server stops waiting for
 * its call, so an approval still leaves time for the write and its result.
 */
const CONFIRMATION_CLOSE_MARGIN_MS = 2_000;

/** Why a tool call that acts on the UI or needs approval did not run while its conversation was in the background. */
export const DETACHED_TOOL_DENIED_NOTE =
  "This conversation is running in the background while the user views another conversation, so this action did not run. Answer with read-only data or wait until the user returns to this conversation.";

/** How a confirmation prompt ended. */
type ConfirmationAnswer = "approved" | "declined" | "expired" | "abandoned" | "backgrounded";

export interface ASKGControllerManifest {
  tools: ClientToolManifest[];
  manifestHash: string;
}

export interface ASKGToolGuardContext {
  /** True when the call takes turns (non-read write tier, unknown manifest entry, or requires confirmation). */
  takesTurns: boolean;
  /** Manifest write tier when known, or undefined for an unknown tool. */
  manifestWriteTier?: ClientToolManifest["writeTier"];
  /** Gate verdict once `gateCall` has run (`silent`, `ask`, or `refusal`). */
  gate?: ASKGToolGate | null;
  /** True when this call requires user confirmation (manifest, frame, or gate). */
  requiresConfirmation?: boolean;
}

export interface ASKGToolGuard {
  /** Denial note when this call must not run now, or null to allow it. */
  check(call: ASKGToolCallEvent, context?: ASKGToolGuardContext): string | null;
  /** Called when this tool navigates from the full-window tab to a layout. */
  noteLayoutNavigation?(call: ASKGToolCallEvent): void;
  /** Clears per-turn state when a turn ends, cancels, or the session disposes. */
  reset?(): void;
}

export interface ASKGControllerOptions {
  transport: ASKGTransport;
  loadManifest(): Promise<ASKGControllerManifest>;
  /** Null when this runtime cannot run delegated tools. */
  getExecutor(manifest: ASKGControllerManifest): ASKGToolExecutor | null;
  client: ASKGClientDescriptor;
  /** Features this client offers beyond the ones every client does (`ASKG_CLIENT_CAPABILITIES`). */
  capabilities?: ASKGCapabilities;
  getContext?(): ASKGSessionContext;
  accountSignal?: AbortSignal;
  canAsk?(): boolean;
  toolGuard?: ASKGToolGuard;
  now?(): number;
  createId?(): string;
}

/** How a refused delivery reads in the timeline. */
function refusedResult(
  payload: ToolResultPayload,
  outcome: ASKGToolResultOutcome,
): ToolResultPayload | null {
  switch (outcome) {
    case "accepted":
    case "already-recorded":
      return null;
    case "too-late":
      return {
        ...payload,
        status: "timeout",
        note: "Took too long, so Gloom answered without it.",
      };
    case "too-large":
      return { ...payload, status: "error", note: "Result was too large to send." };
    case "unknown-call":
      return { ...payload, status: "error", note: "Gloom no longer has this tool call." };
  }
}

/** A result whose post failed never reached the turn, which continues without it once the call times out. */
function undeliveredResult(payload: ToolResultPayload): ToolResultPayload {
  return {
    ...payload,
    status: "error",
    note: "Could not send this result to Gloom, so it answered without it.",
  };
}

/**
 * The features a turn on this session asks for: exactly the ones the session response accepted, read
 * from the session the turn runs on, so a renegotiated session never inherits what an earlier one allowed.
 */
function turnCapabilities(session: ASKGSessionStartResponse): ASKGCapabilities | null {
  const capabilities: ASKGCapabilities = {
    ...(session.capabilities?.scripts === 1 ? { scripts: 1 as const } : {}),
    ...(session.capabilities?.sources === 1 ? { sources: 1 as const } : {}),
    ...(session.capabilities?.followUps === 1 ? { followUps: 1 as const } : {}),
    ...(session.capabilities?.artifacts === 1 ? { artifacts: 1 as const } : {}),
    ...(session.capabilities?.progress === 1 ? { progress: 1 as const } : {}),
    ...(session.capabilities?.placement === 1 ? { placement: 1 as const } : {}),
    ...(session.capabilities?.panes === 1 ? { panes: 1 as const } : {}),
  };
  return Object.keys(capabilities).length > 0 ? capabilities : null;
}

/**
 * Refusals that say ratings cannot work from here at all: signed out, no plan that reaches Ask Gloom,
 * or a protocol this build does not speak.
 */
function feedbackUnavailable(error: unknown): boolean {
  return error instanceof ASKGTransportError
    && (error.code === "unauthorized" || error.code === "tier_required" || error.code === "protocol");
}

function errorState(error: unknown): ASKGErrorState {
  if (error instanceof ASKGTransportError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      ...(error.options.tier ? { tier: error.options.tier } : {}),
    };
  }
  return {
    code: "internal",
    message: error instanceof Error ? error.message : "Ask Gloom failed.",
    retryable: true,
  };
}

/**
 * Runs one ASKG conversation: negotiates the session, reads the turn stream, executes delegated tool
 * calls locally, and posts their results back.
 */
export class ASKGSessionController {
  private state: ASKGConversationState = EMPTY_ASKG_CONVERSATION;
  private readonly listeners = createListenerSet();
  private session: ASKGSessionStartResponse | null = null;
  private sessionRequest: Promise<ASKGSessionStartResponse> | null = null;
  private manifest: ASKGControllerManifest | null = null;
  private readonly confirmations = new Map<string, (answer: ConfirmationAnswer) => void>();
  /**
   * Calls that change the app, or ask first, take turns here (enterLane): each decides whether to ask,
   * asks and runs before the next one starts, so at most one question is ever open and nothing it would press changes under it.
   */
  private laneTail: Promise<void> = Promise.resolve();
  /** Calls waiting for their turn, by tool call id; a question that opens refuses them. */
  private readonly queued = new Map<string, () => void>();
  private readonly toolTasks = new Set<Promise<void>>();
  private turnAbort: AbortController | null = null;
  /** Ratings of one answer go out in the order they were made. */
  private readonly feedbackQueues = new Map<string, Promise<void>>();
  /** The latest rating request per answer; an older answer never wins. */
  private readonly feedbackVersions = new Map<string, number>();
  private disposed = false;
  private readonly now: () => number;
  private readonly createId: () => string;

  constructor(private readonly options: ASKGControllerOptions) {
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? (() => globalThis.crypto.randomUUID());
  }

  getState(): ASKGConversationState {
    return this.state;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  subscribe(listener: () => void): () => void {
    return this.listeners.subscribe(listener);
  }

  private dispatch(action: ASKGAction): void {
    if (this.disposed || this.options.accountSignal?.aborted) return;
    const next = askgReducer(this.state, action);
    if (next === this.state) return;
    this.state = next;
    this.listeners.notify();
  }

  private async ensureSession(signal: AbortSignal): Promise<ASKGSessionStartResponse> {
    const current = this.session;
    if (current && Date.parse(current.expiresAt) - SESSION_EXPIRY_GRACE_MS > this.now()) {
      return current;
    }
    if (this.sessionRequest) return this.sessionRequest;

    const request = (async () => {
      const manifest = this.manifest ?? await this.options.loadManifest();
      signal.throwIfAborted();
      this.manifest = manifest;
      const session = await this.options.transport.startSession({
        protocolVersion: ASKG_PROTOCOL_VERSION,
        client: this.options.client,
        context: this.options.getContext?.() ?? {},
        tools: manifest.tools,
        manifestHash: manifest.manifestHash,
        capabilities: { ...ASKG_CLIENT_CAPABILITIES, ...this.options.capabilities },
      }, { signal });
      signal.throwIfAborted();
      this.session = session;
      this.dispatch({
        type: "session-started",
        sessionId: session.sessionId,
        model: session.model,
        limits: session.limits,
        acceptedTools: session.acceptedTools,
        feedback: session.capabilities?.feedback === 1,
      });
      return session;
    })();

    this.sessionRequest = request;
    try {
      return await request;
    } finally {
      if (this.sessionRequest === request) this.sessionRequest = null;
    }
  }

  /** Prior questions and answers, oldest first, for the next turn's context. */
  private history(): ASKGTurnRequest["history"] {
    if (this.state.conversationId) return undefined;
    return this.state.turns
      .filter((turn) => turn.answer.trim().length > 0)
      .slice(-MAX_HISTORY_TURNS)
      .flatMap((turn) => ([
        { role: "user" as const, text: turn.prompt },
        { role: "assistant" as const, text: turn.answer },
      ]));
  }

  /** Asks one question and streams the answer until the turn ends. */
  async ask(prompt: string): Promise<void> {
    const trimmed = prompt.trim();
    if (!trimmed || this.disposed || this.options.accountSignal?.aborted || this.options.canAsk?.() === false || isTurnRunning(this.state)) return;

    // The turn id is the client's: a reconnect reuses it verbatim and
    // re-attaches to the same turn instead of asking again.
    const turnId = this.createId();
    const history = this.history();
    const conversationId = this.state.conversationId;
    const abort = new AbortController();
    this.turnAbort = abort;
    this.dispatch({ type: "prompt", turnId, prompt: trimmed, at: this.now() });
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const session = await this.ensureSession(abort.signal);
      abort.signal.throwIfAborted();
      const capabilities = turnCapabilities(session);
      // A stalled stream must fail visibly rather than spin forever.
      const wallClockMs = session.limits.turnWallClockMs > 0
        ? session.limits.turnWallClockMs
        : DEFAULT_TURN_WALL_CLOCK_MS;
      deadline = setTimeout(() => {
        this.dispatch({
          type: "turn-failed",
          turnId,
          error: {
            code: "turn_timeout",
            message: "Gloom stopped responding before the answer finished.",
            retryable: true,
          },
        });
        this.abandonPendingConfirmations();
        abort.abort();
      }, wallClockMs);

      await this.options.transport.streamTurn(session.sessionId, {
        protocolVersion: ASKG_PROTOCOL_VERSION,
        turnId,
        // Absent on the first question, so the platform opens a conversation
        // and names it in the stream's session frame.
        ...(conversationId ? { conversationId } : {}),
        input: trimmed,
        ...(this.options.getContext ? { context: this.options.getContext() } : {}),
        ...(history && history.length > 0 ? { history } : {}),
        ...(capabilities ? { capabilities } : {}),
      }, {
        signal: abort.signal,
        onEvent: (event) => {
          if (!abort.signal.aborted && !this.options.accountSignal?.aborted) this.handleEvent(event);
        },
      });
      // The stream is over, so no approval can reach this turn any more.
      this.abandonPendingConfirmations();
      // Tool calls delivered late in the stream may still be running.
      await Promise.allSettled([...this.toolTasks]);
    } catch (error) {
      if (!abort.signal.aborted) {
        this.dispatch({ type: "turn-failed", turnId, error: errorState(error) });
      }
      this.abandonPendingConfirmations();
    } finally {
      this.options.toolGuard?.reset?.();
      if (deadline) clearTimeout(deadline);
      if (this.turnAbort === abort) this.turnAbort = null;
      const turn = activeTurn(this.state);
      // The stream can end without a `done` event after a resume gives up.
      if (turn?.id === turnId && turn.status === "streaming") {
        this.dispatch({
          type: "turn-failed",
          turnId,
          error: {
            code: "network",
            message: "The answer stream ended before it finished.",
            retryable: true,
          },
        });
      }
    }
  }

  /** Replaces the open transcript with a stored one while no turn is streaming. */
  openConversation(conversation: ASKGConversationDetail): void {
    if (this.disposed || isTurnRunning(this.state)) return;
    this.dispatch({ type: "conversation-opened", conversation });
  }

  /** Clears the pane for a new conversation without dropping the session while idle. */
  startConversation(): void {
    if (this.disposed || isTurnRunning(this.state)) return;
    this.dispatch({ type: "conversation-started" });
  }

  /** Asks a failed or stopped question again. */
  async retryTurn(turnId: string): Promise<void> {
    if (this.disposed || isTurnRunning(this.state)) return;
    const turn = this.state.turns.find((entry) => entry.id === turnId);
    if (!turn || (turn.status !== "error" && turn.status !== "cancelled")) return;
    this.dispatch({ type: "drop-turn", turnId });
    await this.ask(turn.prompt);
  }

  private handleEvent(event: ASKGSseEvent): void {
    this.dispatch({ type: "event", event });
    if (event.type === "done") {
      // Nothing is worth approving once the turn is over.
      this.abandonPendingConfirmations();
      this.options.toolGuard?.reset?.();
      return;
    }
    // The server reports a delegated call it gave up on (timed out, or its script ended) like one it got a result for.
    if (event.type === "tool-executed") {
      this.settleConfirmation(event.toolCallId, "abandoned");
      return;
    }
    if (event.type !== "tool-call") return;
    const task = this.runToolCall(event).finally(() => {
      this.toolTasks.delete(task);
    });
    this.toolTasks.add(task);
  }

  private async runToolCall(call: ASKGToolCallEvent): Promise<void> {
    const signal = this.turnAbort?.signal;
    const startedAt = this.now();
    const deliver = (payload: ToolResultPayload) => this.deliver(payload, signal);
    const failure = (note: string): ToolResultPayload => ({
      turnId: call.turnId,
      toolCallId: call.toolCallId,
      status: "error",
      truncated: false,
      elapsedMs: Math.max(0, this.now() - startedAt),
      note: toolErrorNote(note),
    });
    const accepted = this.state.acceptedTools;
    if (accepted.length > 0 && !accepted.includes(call.name)) {
      await deliver({
        turnId: call.turnId,
        toolCallId: call.toolCallId,
        status: "denied",
        truncated: false,
        elapsedMs: 0,
        note: `"${call.name}" was not accepted by this session.`,
      });
      return;
    }

    const deny = (note: string): Promise<void> => deliver({
      turnId: call.turnId,
      toolCallId: call.toolCallId,
      status: "denied",
      truncated: false,
      elapsedMs: Math.max(0, this.now() - startedAt),
      note,
    });
    const manifestTool = this.manifest?.tools.find((entry) => entry.name === call.name);
    // Decided before anything is awaited, so two calls that arrive together
    // take turns in the order they came.
    const exclusive = this.takesTurns(call);
    const localAsks = requiresLocalConfirmation(call) || manifestTool?.confirm === "always";
    const baseGuardContext: ASKGToolGuardContext = {
      takesTurns: exclusive,
      manifestWriteTier: manifestTool?.writeTier,
      requiresConfirmation: localAsks,
    };
    const blockedBeforeQueue = this.options.toolGuard?.check(call, baseGuardContext);
    if (blockedBeforeQueue) {
      await deny(blockedBeforeQueue);
      return;
    }

    const refuse = (): Promise<void> => deny(CONFIRMATION_WAITING_NOTE);
    if (exclusive && this.confirmations.size > 0) {
      await refuse();
      return;
    }
    const turn = exclusive ? this.enterLane(call.toolCallId) : null;

    try {
      if (turn && !(await turn.ready)) {
        await refuse();
        return;
      }
      if (signal?.aborted || this.toolRowStatus(call.toolCallId) !== "pending") return;
      // Its turn came after the server stopped waiting for it.
      if (turn && toolCallRemainingMs(call, this.now()) <= 0) {
        await deliver({
          turnId: call.turnId,
          toolCallId: call.toolCallId,
          status: "timeout",
          truncated: false,
          elapsedMs: Math.max(0, this.now() - startedAt),
          note: "Tool call timed out.",
        });
        return;
      }
      const blockedBeforeGate = this.options.toolGuard?.check(call, baseGuardContext);
      if (blockedBeforeGate) {
        await deny(blockedBeforeGate);
        return;
      }
      // A call that acts on what is on screen goes by the policy shared with
      // the terminal relay: a press asks, a scroll does not, and nothing acts
      // on a confirmation or while one waits.
      const gate = await this.gateCall(call, signal);
      if (signal?.aborted || this.toolRowStatus(call.toolCallId) !== "pending") return;
      if (gate?.kind === "refusal") {
        await deliver({
          turnId: call.turnId,
          toolCallId: call.toolCallId,
          status: "denied",
          truncated: false,
          elapsedMs: Math.max(0, this.now() - startedAt),
          note: gate.message,
        });
        return;
      }
      // This app's own manifest says which tools ask first, whatever the frame says.
      const asks = localAsks || gate?.kind === "ask";
      const gatedGuardContext: ASKGToolGuardContext = {
        ...baseGuardContext,
        gate,
        requiresConfirmation: asks,
      };
      const blockedAfterGate = this.options.toolGuard?.check(call, gatedGuardContext);
      if (blockedAfterGate) {
        await deny(blockedAfterGate);
        return;
      }
      let confirmed = false;
      let confirmedChange: string | undefined;
      if (asks) {
        // A UI action is described by the control it presses; there is no dry run for it.
        const preview = gate?.kind === "ask" ? null : await this.previewCall(call, signal);
        // The turn ended or moved on while the app looked.
        if (signal?.aborted || this.toolRowStatus(call.toolCallId) !== "pending") return;
        if (preview?.kind === "refusal") {
          await deliver(failure(preview.message));
          return;
        }
        const blockedBeforeConfirm = this.options.toolGuard?.check(call, gatedGuardContext);
        if (blockedBeforeConfirm) {
          await deny(blockedBeforeConfirm);
          return;
        }
        if (preview?.kind === "change") confirmedChange = preview.confirmKey;
        // Nothing to approve: the operation re-checks and asks in the app itself if that changed.
        if (preview?.kind === "no-change") {
          confirmed = true;
        } else {
          // One question at a time: every call still waiting for its turn is refused.
          this.refuseQueued();
          this.dispatch({
            type: "tool-awaiting-confirmation",
            toolCallId: call.toolCallId,
            ...(gate?.kind === "ask"
              ? { title: gate.title, ...(gate.lines.length > 0 ? { preview: gate.lines.join("\n") } : {}) }
              : preview?.kind === "change" ? { preview: preview.summary } : {}),
          });
          const answer = await this.awaitConfirmation(
            call.toolCallId,
            startedAt + toolCallRemainingMs(call, startedAt),
          );
          if (answer === "abandoned") return;
          if (answer === "backgrounded") {
            await deny(DETACHED_TOOL_DENIED_NOTE);
            return;
          }
          if (answer === "expired") {
            await deliver({
              turnId: call.turnId,
              toolCallId: call.toolCallId,
              status: "timeout",
              truncated: false,
              elapsedMs: Math.max(0, this.now() - startedAt),
              note: NOT_APPROVED_IN_TIME_NOTE,
            });
            return;
          }
          confirmed = answer === "approved";
        }
        if (!confirmed) {
          await deliver({
            turnId: call.turnId,
            toolCallId: call.toolCallId,
            status: "denied",
            truncated: false,
            elapsedMs: Math.max(0, this.now() - startedAt),
            note: "You declined this action.",
          });
          return;
        }
      }

      const blockedBeforeRun = this.options.toolGuard?.check(call, gatedGuardContext);
      if (blockedBeforeRun) {
        await deny(blockedBeforeRun);
        return;
      }
      this.dispatch({ type: "tool-running", toolCallId: call.toolCallId });
      const manifest = this.manifest ?? await this.options.loadManifest();
      if (signal?.aborted || this.options.accountSignal?.aborted) return;
      this.manifest = manifest;
      const executor = this.options.getExecutor(manifest);
      if (!executor) {
        await deliver(failure("This window cannot run Gloom tools."));
        return;
      }
      const payload = await executor.execute(call, {
        confirmed: confirmed || !asks,
        ...(confirmedChange ? { confirmedChange } : {}),
        ...(gate ? { gate } : {}),
        promptOpen: () => this.confirmationOpen(call.toolCallId),
        onLayoutNavigation: () => this.options.toolGuard?.noteLayoutNavigation?.(call),
        ...(signal ? { signal } : {}),
      });
      await deliver(payload);
    } catch (error) {
      await deliver(failure(
        error instanceof Error ? error.message : "The tool call failed locally.",
      ));
    } finally {
      this.confirmations.delete(call.toolCallId);
      turn?.leave();
    }
  }

  /** Whether a call takes turns with the others: anything but a read this app's manifest knows, and anything that asks first. */
  private takesTurns(call: ASKGToolCallEvent): boolean {
    const tool = this.manifest?.tools.find((entry) => entry.name === call.name);
    return !tool
      || tool.writeTier !== "read"
      || call.writeTier !== "read"
      || tool.confirm === "always"
      || requiresLocalConfirmation(call);
  }

  /** Queues a call behind the ones before it; `ready` is false when a question opened while it waited. */
  private enterLane(toolCallId: string): { ready: Promise<boolean>; leave: () => void } {
    const ahead = this.laneTail;
    let leave!: () => void;
    const left = new Promise<void>((resolve) => {
      leave = resolve;
    });
    this.laneTail = ahead.then(() => left);
    const ready = new Promise<boolean>((resolve) => {
      this.queued.set(toolCallId, () => resolve(false));
      void ahead.then(() => {
        this.queued.delete(toolCallId);
        resolve(true);
      });
    });
    return { ready, leave };
  }

  private refuseQueued(): void {
    for (const refuse of this.queued.values()) refuse();
    this.queued.clear();
  }

  /**
   * The shared policy's word on a call that acts on what is on screen or a confirmed operation it
   * describes; null for any other call.
   */
  private async gateCall(call: ASKGToolCallEvent, signal?: AbortSignal): Promise<ASKGToolGate | null> {
    const manifest = this.manifest ?? await this.options.loadManifest();
    if (signal?.aborted || this.options.accountSignal?.aborted) return null;
    this.manifest = manifest;
    return await this.options.getExecutor(manifest)?.gate(call, {
      promptOpen: this.confirmationOpen(call.toolCallId),
      ...(signal ? { signal } : {}),
    }) ?? null;
  }

  /** A confirmation other than this call's waits for the person. */
  private confirmationOpen(toolCallId: string): boolean {
    for (const pending of this.confirmations.keys()) {
      if (pending !== toolCallId) return true;
    }
    return false;
  }

  /** The operation's own account of a call that needs approval, when it has one. */
  private async previewCall(call: ASKGToolCallEvent, signal?: AbortSignal): Promise<ASKGToolPreview | null> {
    try {
      const manifest = this.manifest ?? await this.options.loadManifest();
      if (signal?.aborted || this.options.accountSignal?.aborted) return null;
      this.manifest = manifest;
      return await this.options.getExecutor(manifest)?.preview?.(call, signal) ?? null;
    } catch (error) {
      return logFailure("cloud.askg.controller", "Preview a tool call for approval failed", null)(error);
    }
  }

  private toolRowStatus(toolCallId: string): string | undefined {
    for (const turn of this.state.turns) {
      const row = turn.tools.find((entry) => entry.toolCallId === toolCallId);
      if (row) return row.status;
    }
    return undefined;
  }

  /** Records a tool result locally, then posts it to the turn loop. */
  private async deliver(payload: ToolResultPayload, signal?: AbortSignal): Promise<void> {
    if (this.disposed || signal?.aborted || this.options.accountSignal?.aborted) return;
    this.dispatch({ type: "tool-result", payload });
    const sessionId = this.session?.sessionId;
    if (!sessionId) return;
    try {
      const outcome = await this.options.transport.postToolResult(sessionId, payload, {
        ...(signal ? { signal } : {}),
      });
      const refused = refusedResult(payload, outcome);
      if (refused) this.dispatch({ type: "tool-result", payload: refused });
    } catch {
      // A cancelled turn already marked its rows; nothing was lost.
      if (signal?.aborted) return;
      this.dispatch({ type: "tool-result", payload: undeliveredResult(payload) });
    }
  }

  /** Waits for the person's answer to one call. */
  private awaitConfirmation(toolCallId: string, deadlineAt: number): Promise<ConfirmationAnswer> {
    return new Promise<ConfirmationAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleConfirmation(toolCallId, "expired"),
        Math.max(0, deadlineAt - CONFIRMATION_CLOSE_MARGIN_MS - this.now()),
      );
      this.confirmations.set(toolCallId, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
    });
  }

  /** Ends one prompt. Only the first answer counts; a later one does nothing. */
  private settleConfirmation(toolCallId: string, answer: ConfirmationAnswer): void {
    const resolve = this.confirmations.get(toolCallId);
    if (!resolve) return;
    this.confirmations.delete(toolCallId);
    resolve(answer);
  }

  /** Answers a `user-data` or `broker` confirmation prompt. */
  resolveConfirmation(toolCallId: string, approved: boolean): void {
    this.settleConfirmation(toolCallId, approved ? "approved" : "declined");
  }

  /** Denies any waiting confirmation prompts immediately when a turn moves into the background. */
  denyPendingConfirmations(): void {
    for (const toolCallId of [...this.confirmations.keys()]) {
      this.settleConfirmation(toolCallId, "backgrounded");
    }
  }

  /** Drops confirmations whose answer can no longer reach the turn. */
  private abandonPendingConfirmations(): void {
    for (const toolCallId of [...this.confirmations.keys()]) {
      this.settleConfirmation(toolCallId, "abandoned");
    }
  }

  /** Rates one answer. */
  rateAnswer(turnId: string, rating: ASKGFeedbackRating): Promise<void> {
    const current = this.state.turns.find((turn) => turn.id === turnId)?.feedback;
    const reason = rating === "down" && current?.rating === "down" ? current.reason : null;
    return this.sendFeedback(turnId, { rating, reason }, {
      rating,
      reason,
      shared: current?.shared ?? false,
      pending: "rating",
    });
  }

  /** Says why an answer got a thumbs down. */
  chooseFeedbackReason(turnId: string, reason: ASKGFeedbackReason): Promise<void> {
    const current = this.state.turns.find((turn) => turn.id === turnId)?.feedback;
    return this.sendFeedback(turnId, { rating: "down", reason }, {
      rating: "down",
      reason,
      shared: current?.shared ?? false,
      pending: "rating",
    });
  }

  /** Sends one answer to Gloom with its rating. */
  shareAnswer(turnId: string): Promise<void> {
    const current = this.state.turns.find((turn) => turn.id === turnId)?.feedback;
    if (!current?.rating || current.shared) return Promise.resolve();
    return this.sendFeedback(
      turnId,
      { rating: current.rating, reason: current.reason, share: true },
      { rating: current.rating, reason: current.reason, shared: false, pending: "share" },
    );
  }

  private sendFeedback(
    turnId: string,
    request: ASKGFeedbackRequest,
    optimistic: ASKGTurnFeedback,
  ): Promise<void> {
    const turn = this.state.turns.find((entry) => entry.id === turnId);
    if (this.disposed || !turn || !canRateTurn(this.state, turn) || !turn.remoteTurnId) {
      return Promise.resolve();
    }
    const remoteTurnId = turn.remoteTurnId;
    const previous = turn.feedback ? { ...turn.feedback, pending: null } : null;
    const version = (this.feedbackVersions.get(turnId) ?? 0) + 1;
    this.feedbackVersions.set(turnId, version);
    this.dispatch({ type: "feedback", turnId, feedback: optimistic });

    const send = async () => {
      const signal = this.options.accountSignal;
      const latest = () => !this.disposed && !signal?.aborted && this.feedbackVersions.get(turnId) === version;
      if (this.disposed || signal?.aborted) return;
      try {
        const stored = await this.options.transport.sendFeedback(remoteTurnId, request, { signal });
        if (!latest()) return;
        if (!stored) {
          // No answer of this person's under that id: nothing here can rate it.
          this.dispatch({ type: "feedback", turnId, feedback: previous });
          this.dispatch({ type: "feedback-unavailable" });
          return;
        }
        this.dispatch({
          type: "feedback",
          turnId,
          feedback: {
            ...stored,
            pending: null,
            ...(request.share && !stored.shared ? { shareFailed: true } : {}),
          },
        });
      } catch (error) {
        if (!latest()) return;
        this.dispatch({ type: "feedback", turnId, feedback: previous });
        if (feedbackUnavailable(error)) this.dispatch({ type: "feedback-unavailable" });
      }
    };
    const queued = (this.feedbackQueues.get(turnId) ?? Promise.resolve()).then(send);
    this.feedbackQueues.set(turnId, queued);
    return queued;
  }

  setExpanded(toolCallId: string, expanded: boolean): void {
    this.dispatch({ type: "tool-expanded", toolCallId, expanded });
  }

  /** Reverts a `ui-write` tool call through the undo token it returned. */
  async undo(toolCallId: string): Promise<void> {
    const signal = this.options.accountSignal;
    if (this.disposed || signal?.aborted) return;
    const row = this.state.turns
      .flatMap((turn) => turn.tools)
      .find((entry) => entry.toolCallId === toolCallId);
    if (!row?.undoToken || row.undo?.status === "running") return;
    const manifest = this.manifest ?? await this.options.loadManifest();
    if (this.disposed || signal?.aborted) return;
    this.manifest = manifest;
    const executor = this.options.getExecutor(manifest);
    if (!executor) {
      this.dispatch({
        type: "undo",
        toolCallId,
        undo: { status: "failed", note: "This window cannot undo tool calls." },
      });
      return;
    }
    this.dispatch({ type: "undo", toolCallId, undo: { status: "running" } });
    try {
      const applied = await executor.undo(row.undoToken, signal);
      this.dispatch({
        type: "undo",
        toolCallId,
        undo: applied.status === "ok"
          ? { status: "done" }
          : { status: "failed", ...(applied.note ? { note: applied.note } : {}) },
      });
    } catch (error) {
      this.dispatch({
        type: "undo",
        toolCallId,
        undo: {
          status: "failed",
          note: error instanceof Error ? error.message : "Undo failed.",
        },
      });
    }
  }

  /** Stops the current turn locally and tells the server to stop too. */
  cancel(): void {
    if (this.disposed || this.options.accountSignal?.aborted) return;
    const turn = activeTurn(this.state);
    const wasStreaming = turn?.status === "streaming";
    const remoteTurnId = turn?.remoteTurnId ?? (wasStreaming ? turn?.id : undefined);
    this.abandonPendingConfirmations();
    this.options.toolGuard?.reset?.();
    this.turnAbort?.abort();
    this.turnAbort = null;
    if (turn) this.dispatch({ type: "turn-cancelled", turnId: turn.id });
    const sessionId = this.session?.sessionId;
    if (wasStreaming && sessionId && remoteTurnId) {
      void this.options.transport.cancelTurn(sessionId, remoteTurnId, { signal: this.options.accountSignal })
        .catch(logFailure("cloud.askg.controller", "Cancel the turn on the server failed"));
    }
  }

  dispose(): void {
    this.disposed = true;
    this.abandonPendingConfirmations();
    this.options.toolGuard?.reset?.();
    this.turnAbort?.abort();
    this.turnAbort = null;
    this.session = null;
    this.state = EMPTY_ASKG_CONVERSATION;
    this.listeners.notify();
    this.listeners.clear();
  }
}
