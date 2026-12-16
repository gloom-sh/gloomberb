import { MISSING_VALUE } from "../../../../utils/format";
import { plainUntrustedLine, sliceWholeCharacters } from "../../../../utils/untrusted-text";
import type {
  ASKGClientErrorCode,
  ASKGConversationDetail,
  ASKGConversationTool,
} from "../../../../api-client/askg";
import type {
  ASKGArtifactChart,
  ASKGArtifactCitation,
  ASKGArtifactExcerpt,
  ASKGArtifactKpi,
  ASKGArtifactTable,
  ASKGFeedback,
  ASKGLimits,
  ASKGProgressStage,
  ASKGSseEvent,
  ASKGToolCallEvent,
  JsonValue,
  ToolManifestSource,
  ToolResultPayload,
  ToolResultStatus,
  WriteTier,
} from "./protocol";
import { capToolNote } from "./notes";
import { ingestArtifacts } from "./artifacts";
import { hasBlockTags } from "./placed-blocks";

/** What a call that waited too long for approval says, in the timeline and to Gloom. */
export const NOT_APPROVED_IN_TIME_NOTE = "Not approved in time, so nothing was changed.";

/** Lifecycle of one row in the tool timeline. */
type ASKGToolRowStatus =
  | ToolResultStatus
  | "pending"
  | "awaiting-confirmation"
  | "running";

type ASKGUndoStatus = "available" | "running" | "done" | "failed";

interface ASKGUndoState {
  status: ASKGUndoStatus;
  note?: string;
}

export interface ASKGToolRow {
  toolCallId: string;
  name: string;
  /** One line rendering of the call arguments, e.g. `NVDA · range=5Y`. */
  argumentSummary: string;
  /** The arguments themselves, when known, so the row can name what it read. */
  args?: Record<string, JsonValue>;
  /** The number the answer cites this read by, `[n]`; absent on a write and from an older server. */
  ref?: number;
  writeTier: WriteTier;
  /** Server tools are executed by the platform and marked as run by Gloom. */
  origin: "client" | "server";
  source?: ToolManifestSource;
  status: ASKGToolRowStatus;
  requiresConfirmation: boolean;
  /** Dry run description shown before a `user-data` or `broker` call runs. */
  preview?: JsonValue;
  /** What the approval asks, when the call says more than its tool: the control a UI action presses, by label and role. */
  confirmTitle?: string;
  rowCount?: number;
  elapsedMs?: number;
  truncated?: boolean;
  note?: string;
  /** Rows returned locally; server tools only report a sample. */
  result?: JsonValue;
  undoToken?: string;
  undo?: ASKGUndoState;
  expanded: boolean;
}

type ASKGTurnStatus =
  | "streaming"
  | "complete"
  | "cancelled"
  | "error";

export interface ASKGErrorState {
  code: ASKGClientErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
  /** The plan tier a daily cap counted, when the server said: `standard` can upgrade. */
  tier?: string;
}

/** The person's rating of one answer, as the control shows it. */
export interface ASKGTurnFeedback extends ASKGFeedback {
  /** A request is out: the control already shows the choice it carries. */
  pending: "rating" | "share" | null;
  /** Asked to send, and the server had no answer left to send. */
  shareFailed?: boolean;
}

/** Structured visual artifacts attached to one answer turn. */
export interface ASKGTurnArtifacts {
  kpis: ASKGArtifactKpi[];
  charts: ASKGArtifactChart[];
  tables: ASKGArtifactTable[];
  excerpts: ASKGArtifactExcerpt[];
  citations: ASKGArtifactCitation[];
}

/** One line the turn sent about its own work: what it is checking, or what it has found so far. */
interface ASKGProgressNote {
  id: string;
  stage: Exclude<ASKGProgressStage, "thinking">;
  headline?: string;
  body: string;
}

/** What a turn said it was doing while it worked. Never stored: a reopened answer has none. */
interface ASKGTurnProgress {
  /** What the model is turning over now; each replaces the one before. */
  thinking?: string;
  notes: ASKGProgressNote[];
}

/** Most notes a turn keeps; the server sends at most four. */
const MAX_PROGRESS_NOTES = 6;

export interface ASKGTurn {
  id: string;
  /** Server turn id, known once the stream announces itself. */
  remoteTurnId: string | null;
  prompt: string;
  answer: string;
  tools: ASKGToolRow[];
  status: ASKGTurnStatus;
  error: ASKGErrorState | null;
  startedAt: number;
  /** Absent until rated, here or on a stored conversation. */
  feedback?: ASKGTurnFeedback;
  /** The server numbered this turn's reads for the answer to cite (its stream named a `+sources` prompt version). */
  numbered?: true;
  /** Questions to ask next, from the server once the answer finished. */
  followUps?: string[];
  /** Structured charts, tables, KPIs, highlighted excerpts, and citations emitted by server tools. */
  artifacts?: ASKGTurnArtifacts;
  /**
   * The answer places its own blocks (`[[chart:chart_1]]`, placed-blocks.ts):
   * the server said so for this turn, or a stored answer holds a tag. Only
   * the blocks it places are drawn, where it places them.
   */
  placed?: true;
  /** What the turn said it was doing, while it works and until the app closes. */
  progress?: ASKGTurnProgress;
}

/**
 * What a server adds to a turn's prompt version for each optional section it
 * was sent, after a `+`: `askg-v18-scripts+blocks1+sources`.
 */
function promptVersionMarks(promptVersion: unknown): string[] {
  return typeof promptVersion === "string" ? promptVersion.split("+").slice(1) : [];
}
/** The server numbered the turn's reads for the answer to cite. */
const SOURCES_PROMPT_MARK = "sources";
/** The answer places its own blocks; the digits are the section's revision. */
const PLACEMENT_PROMPT_MARK = /^blocks\d+$/;

export interface ASKGConversationState {
  sessionId: string | null;
  /** The stored conversation these turns belong to, once the server names it. */
  conversationId: string | null;
  model: string | null;
  limits: ASKGLimits | null;
  /** Tool names the session negotiated; anything else is refused locally. */
  acceptedTools: string[];
  turns: ASKGTurn[];
  /** Highest applied `seq`, so a resumed stream skips replayed events. */
  lastSeq: number;
  /** The server takes answer ratings: a session or a reopened conversation said so. */
  feedbackAvailable: boolean;
}

export const EMPTY_ASKG_CONVERSATION: ASKGConversationState = {
  sessionId: null,
  conversationId: null,
  model: null,
  limits: null,
  acceptedTools: [],
  turns: [],
  lastSeq: 0,
  feedbackAvailable: false,
};

export type ASKGAction =
  | {
    type: "session-started";
    sessionId: string;
    model: string;
    limits: ASKGLimits;
    acceptedTools: string[];
    /** The session accepted answer ratings. */
    feedback: boolean;
  }
  | { type: "prompt"; turnId: string; prompt: string; at: number }
  | { type: "feedback"; turnId: string; feedback: ASKGTurnFeedback | null }
  | { type: "feedback-unavailable" }
  | { type: "event"; event: ASKGSseEvent }
  /** `preview` is what the app resolved the call to, in place of the server's account of its arguments. */
  | { type: "tool-awaiting-confirmation"; toolCallId: string; preview?: string; title?: string }
  | { type: "tool-running"; toolCallId: string }
  | { type: "tool-result"; payload: ToolResultPayload }
  | { type: "tool-expanded"; toolCallId: string; expanded: boolean }
  | { type: "undo"; toolCallId: string; undo: ASKGUndoState }
  | { type: "turn-failed"; turnId: string; error: ASKGErrorState }
  | { type: "turn-cancelled"; turnId: string }
  | { type: "drop-turn"; turnId: string }
  | { type: "conversation-opened"; conversation: ASKGConversationDetail }
  | { type: "conversation-started" }
  | { type: "reset" };

/** Tiers that never run without the user saying so. */
export function requiresLocalConfirmation(call: {
  writeTier: WriteTier;
  requiresConfirmation: boolean;
}): boolean {
  return call.requiresConfirmation
    || call.writeTier === "user-data"
    || call.writeTier === "broker";
}

/** A source number as the wire may carry it: a positive whole number, or nothing. */
export function isSourceRef(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function scalarText(value: JsonValue): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(scalarText).filter(Boolean).join(",");
  return JSON.stringify(value);
}

/** Compact single line form of a tool call's arguments for the timeline. */
function summarizeToolArguments(args: Record<string, JsonValue>): string {
  const parts: string[] = [];
  const leading = ["symbol", "symbols", "text", "query", "paneId", "resource"];
  const seen = new Set<string>();
  for (const key of leading) {
    if (!(key in args)) continue;
    seen.add(key);
    const text = scalarText(args[key] as JsonValue);
    if (text) parts.push(text);
  }
  for (const key of Object.keys(args).sort()) {
    if (seen.has(key)) continue;
    const text = scalarText(args[key] as JsonValue);
    if (!text) continue;
    parts.push(`${key}=${text}`);
  }
  return parts.join(" · ");
}

function rowFromToolCall(event: ASKGToolCallEvent): ASKGToolRow {
  return {
    toolCallId: event.toolCallId,
    name: event.name,
    argumentSummary: summarizeToolArguments(event.args),
    args: event.args,
    ...(isSourceRef(event.ref) ? { ref: event.ref } : {}),
    writeTier: event.writeTier,
    origin: "client",
    // A call that needs approval waits here until the app has looked at what it would change.
    status: "pending",
    requiresConfirmation: requiresLocalConfirmation(event),
    ...(event.preview !== undefined && event.preview !== null ? { preview: event.preview } : {}),
    expanded: false,
  };
}

function patchTurn(
  state: ASKGConversationState,
  turnId: string | null,
  patch: (turn: ASKGTurn) => ASKGTurn,
): ASKGConversationState {
  // Newest first: a server that reuses a turn id must not reopen an old turn.
  const index = turnId
    ? state.turns.findLastIndex((turn) => turn.id === turnId || turn.remoteTurnId === turnId)
    : state.turns.length - 1;
  if (index < 0) return state;
  const turns = [...state.turns];
  const current = turns[index];
  if (!current) return state;
  turns[index] = patch(current);
  return { ...state, turns };
}

/** Applies a change to whichever turn owns the tool call. */
function patchToolRow(
  state: ASKGConversationState,
  toolCallId: string,
  patch: (row: ASKGToolRow) => ASKGToolRow,
): ASKGConversationState {
  const index = state.turns.findLastIndex((turn) => (
    turn.tools.some((row) => row.toolCallId === toolCallId)
  ));
  if (index < 0) return state;
  const turns = [...state.turns];
  const turn = turns[index];
  if (!turn) return state;
  turns[index] = {
    ...turn,
    tools: turn.tools.map((row) => (row.toolCallId === toolCallId ? patch(row) : row)),
  };
  return { ...state, turns };
}

function hasClientRow(state: ASKGConversationState, toolCallId: string): boolean {
  return state.turns.some((turn) => turn.tools.some((row) => (
    row.toolCallId === toolCallId && row.origin === "client"
  )));
}

function appendToolRow(turn: ASKGTurn, row: ASKGToolRow): ASKGTurn {
  const existing = turn.tools.findIndex((entry) => entry.toolCallId === row.toolCallId);
  if (existing < 0) return { ...turn, tools: [...turn.tools, row] };
  const tools = [...turn.tools];
  tools[existing] = { ...tools[existing], ...row } as ASKGToolRow;
  return { ...turn, tools };
}

/** A refusal at the daily cap means none are left, whatever the count read earlier. */
function withQuotaSpent(state: ASKGConversationState, code: ASKGClientErrorCode): ASKGConversationState {
  if (code !== "daily_turn_cap" || !state.limits) return state;
  return { ...state, limits: { ...state.limits, turnsRemainingToday: 0 } };
}

function applyEvent(
  state: ASKGConversationState,
  event: ASKGSseEvent,
): ASKGConversationState {
  // Resumed streams replay what the client already applied.
  if (event.seq <= state.lastSeq) return state;
  const next = { ...state, lastSeq: event.seq };

  switch (event.type) {
    case "session": {
      const turn = next.turns[next.turns.length - 1];
      // The limits were read when the session opened; every turn the platform
      // admits since then uses one of the questions they counted.
      const admitted = !!turn && !turn.remoteTurnId && !!next.limits;
      return patchTurn(
        {
          ...next,
          sessionId: event.sessionId,
          model: event.model,
          // A turn that named no conversation learns here where it was filed.
          conversationId: event.conversationId ?? next.conversationId,
          ...(admitted && next.limits ? {
            limits: {
              ...next.limits,
              turnsRemainingToday: Math.max(0, next.limits.turnsRemainingToday - 1),
            },
          } : {}),
        },
        null,
        (current) => {
          const named = current.remoteTurnId ? current : { ...current, remoteTurnId: event.turnId };
          const marks = promptVersionMarks(event.promptVersion);
          const numbered = marks.includes(SOURCES_PROMPT_MARK) && !named.numbered;
          const placed = marks.some((mark) => PLACEMENT_PROMPT_MARK.test(mark)) && !named.placed;
          return numbered || placed
            ? { ...named, ...(numbered ? { numbered: true as const } : {}), ...(placed ? { placed: true as const } : {}) }
            : named;
        },
      );
    }
    case "progress": {
      const body = typeof event.body === "string" ? plainUntrustedLine(sliceWholeCharacters(event.body, 500)) : "";
      if (!body || typeof event.turnId !== "string") return next;
      const headline = typeof event.headline === "string"
        ? plainUntrustedLine(sliceWholeCharacters(event.headline, 140)) || undefined
        : undefined;
      return patchTurn(next, event.turnId, (turn) => {
        // Once the answer is being written, the answer is the progress.
        if (turn.status !== "streaming" || turn.answer.trim()) return turn;
        const progress = turn.progress ?? { notes: [] };
        if (event.stage === "thinking") return { ...turn, progress: { ...progress, thinking: body } };
        if (event.stage !== "opening" && event.stage !== "finding") return turn;
        const id = typeof event.id === "string" && event.id ? event.id : `p${progress.notes.length + 1}`;
        if (progress.notes.some((note) => note.id === id) || progress.notes.length >= MAX_PROGRESS_NOTES) return turn;
        return {
          ...turn,
          progress: {
            ...progress,
            notes: [...progress.notes, { id, stage: event.stage, ...(headline ? { headline } : {}), body }],
          },
        };
      });
    }
    case "text-delta":
      return patchTurn(next, event.turnId, (turn) => ({
        ...turn,
        remoteTurnId: turn.remoteTurnId ?? event.turnId,
        answer: turn.answer + event.delta,
      }));
    case "tool-call":
      return patchTurn(next, event.turnId, (turn) => appendToolRow(turn, rowFromToolCall(event)));
    case "tool-executed": {
      // A call this client ran keeps its own row whatever the echo says it
      // was: replacing it would drop its write tier, result and undo.
      if (event.source === "server" && !hasClientRow(next, event.toolCallId)) {
        // A server older than the field sends none, like a stored call that kept none.
        const args = isRecord(event.args) ? event.args : undefined;
        return patchTurn(next, event.turnId, (turn) => appendToolRow(turn, {
          toolCallId: event.toolCallId,
          name: event.name,
          argumentSummary: args ? summarizeToolArguments(args) : (event.summary.note ?? ""),
          ...(args ? { args } : {}),
          ...(isSourceRef(event.ref) ? { ref: event.ref } : {}),
          writeTier: "read",
          origin: "server",
          source: event.source,
          status: event.status,
          requiresConfirmation: false,
          ...(event.summary.rowCount !== undefined ? { rowCount: event.summary.rowCount } : {}),
          elapsedMs: event.summary.elapsedMs,
          truncated: event.summary.truncated,
          ...(event.summary.note ? { note: capToolNote(event.summary.note) } : {}),
          ...(event.summary.sample !== undefined ? { result: event.summary.sample } : {}),
          expanded: false,
        }));
      }
      // The client already holds the full result for its own tools; the server
      // echo only confirms the status it recorded.
      return patchToolRow(next, event.toolCallId, (row) => {
        // The turn gave up on a call still waiting for approval: its prompt
        // closes, and nothing was run.
        if (row.status === "awaiting-confirmation") {
          return {
            ...row,
            source: event.source,
            status: event.status,
            elapsedMs: event.summary.elapsedMs,
            ...(event.status === "timeout" ? { note: NOT_APPROVED_IN_TIME_NOTE } : {}),
          };
        }
        return {
          ...row,
          ...(row.ref === undefined && isSourceRef(event.ref) ? { ref: event.ref } : {}),
          source: event.source,
          status: row.status === "running" || row.status === "pending" ? event.status : row.status,
          elapsedMs: row.elapsedMs ?? event.summary.elapsedMs,
        };
      });
    }
    case "artifact":
      return typeof event.turnId === "string" && event.turnId
        ? patchTurn(next, event.turnId, (turn) => {
          const artifacts = ingestArtifacts(turn.artifacts, event);
          return artifacts === turn.artifacts ? turn : { ...turn, artifacts };
        })
        : next;
    case "tool-result-ack":
      return next;
    case "error":
      return patchTurn(withQuotaSpent(next, event.code), event.turnId ?? null, (turn) => ({
        ...turn,
        status: "error",
        error: {
          code: event.code,
          message: event.message,
          retryable: event.retryable,
          ...(event.retryAfterMs !== undefined ? { retryAfterMs: event.retryAfterMs } : {}),
        },
      }));
    case "usage":
      return next;
    case "follow-ups": {
      const questions = Array.isArray(event.questions)
        ? event.questions.filter((question): question is string => typeof question === "string" && question.trim().length > 0).slice(0, 3)
        : [];
      return questions.length === 0
        ? next
        : patchTurn(next, event.turnId, (turn) => ({ ...turn, followUps: questions.map((question) => question.trim()) }));
    }
    case "done":
      return patchTurn(next, event.turnId, (turn) => ({
        ...turn,
        status: event.reason === "complete"
          ? "complete"
          : event.reason === "cancelled"
            ? "cancelled"
            : turn.error
              ? "error"
              : event.reason === "timeout"
                ? "error"
                : "complete",
        error: turn.error ?? (event.reason === "timeout"
          ? {
            code: "turn_timeout",
            message: "Gloom ran out of time answering this question.",
            retryable: true,
          }
          : null),
        // A stream that stops mid tool call must not leave a row spinning.
        tools: turn.tools.map((row) => (
          row.status === "pending" || row.status === "running" || row.status === "awaiting-confirmation"
            ? { ...row, status: "cancelled" as const }
            : row
        )),
      }));
    default:
      // A frame a newer server adds is skipped, never the end of the answer.
      return next;
  }
}

export function askgReducer(
  state: ASKGConversationState,
  action: ASKGAction,
): ASKGConversationState {
  switch (action.type) {
    case "session-started":
      return {
        ...state,
        sessionId: action.sessionId,
        model: action.model,
        limits: action.limits,
        acceptedTools: action.acceptedTools,
        feedbackAvailable: action.feedback,
      };
    case "feedback": {
      const index = state.turns.findIndex((turn) => turn.id === action.turnId);
      const turn = state.turns[index];
      if (!turn) return state;
      const next: ASKGTurn = { ...turn };
      if (action.feedback) next.feedback = action.feedback;
      else delete next.feedback;
      const turns = [...state.turns];
      turns[index] = next;
      return { ...state, turns };
    }
    case "feedback-unavailable":
      return state.feedbackAvailable ? { ...state, feedbackAvailable: false } : state;
    case "prompt":
      return {
        ...state,
        // Each turn is its own stream, so sequence numbers restart with it.
        lastSeq: 0,
        turns: [...state.turns, {
          id: action.turnId,
          remoteTurnId: null,
          prompt: action.prompt,
          answer: "",
          tools: [],
          status: "streaming",
          error: null,
          startedAt: action.at,
        }],
      };
    case "event":
      return applyEvent(state, action.event);
    case "tool-awaiting-confirmation":
      return patchToolRow(state, action.toolCallId, (row) => ({
        ...row,
        status: "awaiting-confirmation",
        ...(action.preview !== undefined ? { preview: action.preview } : {}),
        ...(action.title !== undefined ? { confirmTitle: action.title } : {}),
      }));
    case "tool-running":
      return patchToolRow(state, action.toolCallId, (row) => ({ ...row, status: "running" }));
    case "tool-result":
      return patchToolRow(state, action.payload.toolCallId, (row) => ({
        ...row,
        status: action.payload.status,
        ...(action.payload.rowCount !== undefined ? { rowCount: action.payload.rowCount } : {}),
        elapsedMs: action.payload.elapsedMs,
        truncated: action.payload.truncated,
        ...(action.payload.note ? { note: capToolNote(action.payload.note) } : {}),
        ...(action.payload.result !== undefined ? { result: action.payload.result } : {}),
        ...(action.payload.undoToken
          ? { undoToken: action.payload.undoToken, undo: { status: "available" as const } }
          : {}),
      }));
    case "tool-expanded":
      return patchToolRow(state, action.toolCallId, (row) => ({
        ...row,
        expanded: action.expanded,
      }));
    case "undo":
      return patchToolRow(state, action.toolCallId, (row) => ({ ...row, undo: action.undo }));
    case "turn-failed":
      return patchTurn(withQuotaSpent(state, action.error.code), action.turnId, (turn) => ({
        ...turn,
        status: "error",
        error: action.error,
        tools: turn.tools.map((row) => (
          row.status === "pending" || row.status === "running" || row.status === "awaiting-confirmation"
            ? { ...row, status: "cancelled" as const }
            : row
        )),
      }));
    case "turn-cancelled":
      return patchTurn(state, action.turnId, (turn) => ({
        ...turn,
        status: turn.status === "streaming" ? "cancelled" : turn.status,
        tools: turn.tools.map((row) => (
          row.status === "pending" || row.status === "running" || row.status === "awaiting-confirmation"
            ? { ...row, status: "cancelled" as const }
            : row
        )),
      }));
    case "drop-turn": {
      const turns = state.turns.filter((turn) => turn.id !== action.turnId);
      if (turns.length === state.turns.length) return state;
      return { ...state, turns };
    }
    case "conversation-opened":
      return {
        ...state,
        conversationId: action.conversation.id,
        turns: turnsFromConversation(action.conversation),
        lastSeq: 0,
        // No session may be open yet, so the stored conversation says it too.
        feedbackAvailable: state.feedbackAvailable
          || action.conversation.capabilities?.feedback === 1,
      };
    case "conversation-started":
      return { ...state, conversationId: null, turns: [], lastSeq: 0 };
    case "reset":
      return {
        ...EMPTY_ASKG_CONVERSATION,
        sessionId: state.sessionId,
        model: state.model,
        limits: state.limits,
        acceptedTools: state.acceptedTools,
        feedbackAvailable: state.feedbackAvailable,
      };
  }
}

/**
 * A stored tool as a timeline row. `result` is deliberately absent: the
 * platform keeps what Gloom ran, not the rows it returned, and a row with no
 * result already renders as one that cannot be expanded.
 */
function rowFromStoredTool(tool: ASKGConversationTool): ASKGToolRow {
  return {
    toolCallId: tool.toolCallId,
    name: tool.name,
    argumentSummary: tool.args
      ? summarizeToolArguments(tool.args as Record<string, JsonValue>)
      : (tool.note ?? ""),
    ...(tool.args ? { args: tool.args as Record<string, JsonValue> } : {}),
    ...(isSourceRef(tool.ref) ? { ref: tool.ref } : {}),
    writeTier: "read",
    origin: tool.origin,
    status: (tool.status as ASKGToolRowStatus) ?? "ok",
    requiresConfirmation: false,
    ...(tool.rowCount === undefined ? {} : { rowCount: tool.rowCount }),
    ...(tool.elapsedMs === undefined ? {} : { elapsedMs: tool.elapsedMs }),
    ...(tool.note ? { note: capToolNote(tool.note) } : {}),
    expanded: false,
  };
}

/** A stored rating, read defensively: an unknown thumb is no rating. */
function storedFeedback(
  feedback: ASKGFeedback | null | undefined,
): ASKGTurnFeedback | null {
  if (!feedback || (feedback.rating !== "up" && feedback.rating !== "down")) return null;
  return {
    rating: feedback.rating,
    reason: feedback.rating === "down" ? feedback.reason ?? null : null,
    shared: feedback.shared === true,
    pending: null,
  };
}

/**
 * Whether an answer shows the rating control: a finished answer with text,
 * filed under a server turn id, on a server that takes ratings. A failed,
 * cancelled or still streaming turn has nothing to rate.
 */
export function canRateTurn(state: ASKGConversationState, turn: ASKGTurn): boolean {
  return state.feedbackAvailable
    && turn.status === "complete"
    && !!turn.remoteTurnId
    && turn.answer.trim().length > 0;
}

/**
 * Rebuilds the transcript of a reopened conversation. Messages arrive oldest
 * first as alternating question and answer, and each pair becomes one turn, so
 * a conversation read from the platform renders through exactly the same view
 * as one that just streamed.
 */
function turnsFromConversation(
  conversation: ASKGConversationDetail,
): ASKGTurn[] {
  const turns: ASKGTurn[] = [];
  for (const message of conversation.messages) {
    const startedAt = Date.parse(message.createdAt) || 0;
    if (message.role === "user") {
      turns.push({
        id: `stored:${conversation.id}:${message.seq}`,
        remoteTurnId: message.turnId,
        prompt: message.text,
        answer: "",
        tools: [],
        status: "complete",
        error: null,
        startedAt,
      });
      continue;
    }
    // An answer belongs to the question above it; one that lost its question
    // still shows rather than being dropped on the floor.
    const turn = turns[turns.length - 1];
    const tools = message.tools.map(rowFromStoredTool);
    const feedback = storedFeedback(message.feedback);
    // The blocks the answer placed came back on the reads that produced them.
    const artifacts = message.tools.reduce<ASKGTurnArtifacts | undefined>(
      (found, tool) => ingestArtifacts(found, tool.blocks),
      undefined,
    );
    const drawn = {
      ...(artifacts ? { artifacts } : {}),
      ...(hasBlockTags(message.text) ? { placed: true as const } : {}),
    };
    if (!turn || turn.answer) {
      turns.push({
        id: `stored:${conversation.id}:${message.seq}`,
        remoteTurnId: message.turnId,
        prompt: "",
        answer: message.text,
        tools,
        status: "complete",
        error: null,
        startedAt,
        ...(feedback ? { feedback } : {}),
        ...drawn,
      });
      continue;
    }
    turns[turns.length - 1] = {
      ...turn,
      // The answer's id is the one the rating was filed under.
      remoteTurnId: message.turnId ?? turn.remoteTurnId,
      answer: message.text,
      tools,
      // A saved turn with neither text nor tools was stopped before output.
      status: message.text.trim().length === 0 && tools.length === 0 ? "cancelled" : turn.status,
      ...(feedback ? { feedback } : {}),
      ...drawn,
    };
  }
  return turns;
}

/** The tool call the pane is currently blocking on, if any. */
export function pendingConfirmation(state: ASKGConversationState): ASKGToolRow | null {
  for (const turn of state.turns) {
    for (const row of turn.tools) {
      if (row.status === "awaiting-confirmation") return row;
    }
  }
  return null;
}

export function activeTurn(state: ASKGConversationState): ASKGTurn | null {
  const turn = state.turns[state.turns.length - 1];
  return turn ?? null;
}

export function isTurnRunning(state: ASKGConversationState): boolean {
  return activeTurn(state)?.status === "streaming";
}

interface ASKGResultColumn {
  key: string;
  header: string;
  align?: "left" | "right" | "center";
  width?: number;
}

export interface ASKGResultTable {
  title?: string;
  columns: ASKGResultColumn[];
  rows: Record<string, JsonValue>[];
}

function isRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function columnsFromRows(
  rows: Record<string, JsonValue>[],
  declared: JsonValue | undefined,
): ASKGResultColumn[] {
  if (Array.isArray(declared)) {
    const columns = declared
      .filter(isRecord)
      .map((column) => ({
        key: String(column.key ?? ""),
        header: String(column.header ?? column.key ?? ""),
        ...(typeof column.align === "string"
          ? { align: column.align as ASKGResultColumn["align"] }
          : {}),
        ...(typeof column.width === "number" ? { width: column.width } : {}),
      }))
      .filter((column) => column.key);
    if (columns.length > 0) return columns;
  }
  const keys: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!keys.includes(key)) keys.push(key);
    }
  }
  return keys.map((key) => ({ key, header: key }));
}

function rowRecords(value: JsonValue | undefined): Record<string, JsonValue>[] | null {
  if (!Array.isArray(value)) return null;
  return value.map((entry, index) => (
    isRecord(entry) ? entry : { "#": index + 1, value: entry as JsonValue }
  ));
}

/**
 * Projects a tool result onto tables the shared data table can render. Headless
 * results already carry columns; anything else is described by its own keys so
 * a remote operation result is still readable.
 */
export function toolResultTables(result: JsonValue | undefined): ASKGResultTable[] {
  if (result === undefined || result === null) return [];
  if (Array.isArray(result)) {
    const rows = rowRecords(result) ?? [];
    return rows.length > 0 ? [{ columns: columnsFromRows(rows, undefined), rows }] : [];
  }
  if (!isRecord(result)) return [];

  const rows = rowRecords(result.rows) ?? rowRecords(result.items);
  if (rows) {
    return [{ columns: columnsFromRows(rows, result.columns), rows }];
  }

  if (Array.isArray(result.sections)) {
    const tables: ASKGResultTable[] = [];
    for (const section of result.sections) {
      if (!isRecord(section)) continue;
      const title = typeof section.title === "string" ? section.title : undefined;
      const sectionRows = rowRecords(section.rows);
      if (sectionRows) {
        tables.push({
          ...(title ? { title } : {}),
          columns: columnsFromRows(sectionRows, section.columns),
          rows: sectionRows,
        });
        continue;
      }
      const entries = Array.isArray(section.entries) ? section.entries.filter(isRecord) : [];
      if (entries.length === 0) continue;
      tables.push({
        ...(title ? { title } : {}),
        columns: [{ key: "label", header: "Item" }, { key: "value", header: "Value" }],
        rows: entries.map((entry) => ({
          label: (entry.label ?? entry.key ?? "") as JsonValue,
          value: (entry.formatted ?? entry.value ?? null) as JsonValue,
        })),
      });
    }
    return tables;
  }

  if (Array.isArray(result.series)) {
    const rows = result.series.filter(isRecord).map((series) => {
      const points = Array.isArray(series.points) ? series.points : [];
      const last = points[points.length - 1];
      return {
        series: (series.label ?? series.id ?? "") as JsonValue,
        points: points.length,
        last: isRecord(last) ? (last.value ?? last.close ?? null) : null,
      } satisfies Record<string, JsonValue>;
    });
    return rows.length > 0
      ? [{
        columns: [
          { key: "series", header: "Series" },
          { key: "points", header: "Points", align: "right" },
          { key: "last", header: "Last", align: "right" },
        ],
        rows,
      }]
      : [];
  }

  // A plain object result reads best as label and value pairs.
  const entries = Object.entries(result).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return [];
  return [{
    columns: [{ key: "label", header: "Field" }, { key: "value", header: "Value" }],
    rows: entries.map(([label, value]) => ({
      label,
      value: isRecord(value) || Array.isArray(value) ? JSON.stringify(value) : value,
    })),
  }];
}

/** Symbol a result row points at, used to open the ticker it describes. */
export function rowSymbol(row: Record<string, JsonValue>): string | null {
  for (const key of ["symbol", "ticker", "Symbol", "Ticker"]) {
    const value = row[key];
    if (typeof value === "string" && /^[A-Za-z0-9.\-^]{1,12}$/.test(value.trim())) {
      return value.trim().toUpperCase();
    }
  }
  return null;
}

export function formatCellValue(value: JsonValue | undefined): string {
  if (value == null) return MISSING_VALUE;
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
  }
  if (typeof value === "boolean") return value ? "yes" : "no";
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}

const ERROR_TITLES: Record<ASKGClientErrorCode, string> = {
  rate_limited: "Rate limited",
  daily_turn_cap: "Daily question limit reached",
  tool_budget_exhausted: "Tool budget used up",
  turn_timeout: "Answer timed out",
  model_usage_limit: "Model usage limit reached",
  model_unavailable: "Model unavailable",
  turn_already_recorded: "Turn already answered",
  transport_unsupported: "Streaming unavailable",
  tier_required: "Ask Gloom needs a paid plan",
  unauthorized: "Sign in required",
  network: "Connection lost",
  protocol: "Version mismatch",
  internal: "Ask Gloom failed",
};

/**
 * Failures a fresh turn could still answer. A cap, a refusal, and a version
 * mismatch all need something else to change first, so asking again would
 * only reproduce them; everything else is worth one more attempt.
 */
const UNRETRYABLE_ERROR_CODES = new Set<ASKGClientErrorCode>([
  "daily_turn_cap",
  "model_usage_limit",
  "turn_already_recorded",
  "transport_unsupported",
  "tier_required",
  "unauthorized",
  "protocol",
]);

export function canRetryASKGError(error: ASKGErrorState): boolean {
  return !UNRETRYABLE_ERROR_CODES.has(error.code);
}

/** "12s", "8 min", "22 h": a wait a person can picture. */
function waitText(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} min`;
  return `${Math.round(minutes / 60)} h`;
}

/** Specific, actionable one line description of a failure. */
export function describeASKGError(error: ASKGErrorState): string {
  const title = ERROR_TITLES[error.code] ?? "Ask Gloom failed";
  const wait = error.retryAfterMs && error.retryAfterMs > 0 ? waitText(error.retryAfterMs) : null;
  // A machine code the platform appends ("daily_turn_cap") is not for people.
  const detail = error.message.replace(/\s*\b[a-z]+(?:_[a-z]+)+\b\.?/g, "").trim();
  // The server says how many questions were used and when the count resets.
  if (error.code === "daily_turn_cap") {
    return detail || `No questions left today.${wait ? ` More in ${wait}.` : ""}`;
  }
  const retry = wait ? ` Try again in ${wait}.` : "";
  return detail && detail.toLowerCase() !== title.toLowerCase()
    ? `${title}: ${detail}${retry}`
    : `${title}.${retry}`;
}
