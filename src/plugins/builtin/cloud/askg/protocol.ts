// Wire declarations must match the Gloom Cloud /askg API.
import type {
  HeadlessPaneArgumentDef,
  HeadlessPaneColumn,
  HeadlessPaneOptionDef,
  HeadlessPaneShape,
} from "../../../../types/headless";
import type {
  RemoteJsonSchema,
  RemoteWriteTier,
} from "../../../../remote/types";

/** Major version of the ASKG client and server wire contract. */
export const ASKG_PROTOCOL_VERSION = 1;

/** Maximum accepted JSON-encoded client tool result size. */
export const MAX_TOOL_RESULT_BYTES = 262_144;

/** Source form for valid tool names advertised to ASKG. */
export const TOOL_NAME_PATTERN = "^[a-z0-9][a-z0-9_.]{0,47}$";

/** The server tool that runs a script of tool calls in one step. */
export const SCRIPT_TOOL_NAME = "run_script";

/** Optional protocol features. */
export interface ASKGCapabilities {
  /** 1: the turn may answer by running scripts of tool calls. */
  scripts?: 1;
  /** 1: answers can be rated. */
  feedback?: 1;
  /**
   * 1: every read gets a source number (`ref` on its `tool-call` and `tool-executed` frames and in the
   * stored transcript), and the answer cites it after each figure as `[n]`.
   */
  sources?: 1;
  /** 1: a finished answer is followed by a `follow-ups` frame with one to three questions to ask next. */
  followUps?: 1;
  /**
   * 1: completed server tool calls also emit structured `artifact` frames
   * (inline charts, tables, headline KPIs, highlighted excerpts, and source
   * citations).
   */
  artifacts?: 1;
  /**
   * 1: the turn says what it is doing while it works, as `progress` frames:
   * what the model is thinking about, one line on what it is checking, and
   * what it has found when it needs another round of reads.
   */
  progress?: 1;
  /**
   * 1: the answer places its own blocks (needs `artifacts`). Every chart,
   * table, figure and quote group in an `artifact` frame has a short ref for
   * an id (`chart_1`), and the answer names the ones to draw in a tag alone
   * on a line where each belongs: `[[chart:chart_1]]`. A block no tag names
   * is not drawn. A reopened conversation carries the placed blocks on the
   * read that produced them (`tools[].blocks`).
   */
  placement?: 1;
  /**
   * 1: the answer can hold panes of the app (needs `placement`). The client
   * lists the functions it draws in `context.panes`, and the answer names
   * one in a tag alone on a line, in the words `gloom fn` takes:
   * `[[pane:GP NVDA --range 1Y]]`. A reopened conversation keeps these tags
   * only for a read that asks with `panes=1`.
   */
  panes?: 1;
}

/** What this build offers at session start. */
export const ASKG_CLIENT_CAPABILITIES: ASKGCapabilities = {
  scripts: 1,
  feedback: 1,
  sources: 1,
  followUps: 1,
  artifacts: 1,
  progress: 1,
  placement: 1,
};

/** A thumbs up or down on one answer. */
export type ASKGFeedbackRating = "up" | "down";

/** Why a thumbs down, from a fixed list: a rating never carries text. */
export type ASKGFeedbackReason = "wrong" | "slow" | "missing_data" | "other";

/** Body of `PUT /askg/turns/:turnId/feedback`. Rating again overwrites. */
export interface ASKGFeedbackRequest {
  rating: ASKGFeedbackRating;
  /** Only with a thumbs down. */
  reason?: ASKGFeedbackReason | null;
  /** The person agreed to send this answer. */
  share?: boolean;
}

/** A rating as stored: the route's answer, and what a reopened answer carries. */
export interface ASKGFeedback {
  rating: ASKGFeedbackRating;
  reason: ASKGFeedbackReason | null;
  /** The answer was sent. Sending is one way: a later rating keeps it sent. */
  shared: boolean;
}

/** JSON value accepted on the ASKG wire. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** Safety tier applied before a client tool is executed. */
export type WriteTier = RemoteWriteTier;

/** Runtime that opened an ASKG session. */
type ASKGClientKind = "tui" | "desktop" | "web";

/** Origin of an advertised client tool. */
/** Origin of a tool. */
export type ToolManifestSource = "headless" | "remote-op" | "server";

/** The subset this client is allowed to advertise at session start. */
export type ClientToolManifestSource = Exclude<ToolManifestSource, "server">;

/** Headless result shapes supported by the tool timeline. */
type ToolManifestShape = HeadlessPaneShape;

/** Serializable headless argument declaration. */
export type ToolManifestArgument = HeadlessPaneArgumentDef;

/** Serializable headless option declaration. */
export type ToolManifestOption = Omit<HeadlessPaneOptionDef, "settingKey" | "pluginState" | "normalize">;

/** Serializable headless column declaration. */
export type ToolManifestColumn = Omit<HeadlessPaneColumn, "format">;

/** JSON Schema accepted by a remote operation tool. */
type ToolInputSchema = RemoteJsonSchema;

/** Client or server tool metadata negotiated when a session starts. */
export type ClientToolManifest = ToolManifest & { source: ClientToolManifestSource };

interface ToolManifest {
  /** Lowercase stable identifier matching TOOL_NAME_PATTERN. */
  name: string;
  source: ToolManifestSource;
  title: string;
  description: string;
  writeTier: WriteTier;
  shape?: ToolManifestShape;
  argument?: ToolManifestArgument;
  options?: ToolManifestOption[];
  columns?: ToolManifestColumn[];
  inputSchema?: ToolInputSchema;
  confirm: "never" | "always";
  /** How long the server may wait for the call. */
  timeoutMs: number;
}

/** Client identity included in a session negotiation. */
export interface ASKGClientDescriptor {
  kind: ASKGClientKind;
  version: string;
}

/**
 * The user's portfolios, watchlists and broker accounts by id and display name, so Gloom passes real
 * ids to tools instead of guessing them.
 */
export interface ASKGUserData {
  portfolios?: Array<{ id: string; name: string; kind: "manual" | "broker" }>;
  watchlists?: Array<{ id: string; name: string; count?: number }>;
  brokerAccounts?: Array<{ id: string; name: string; portfolioId?: string }>;
}

/** A function the client can draw as a pane inside an answer (answer-panes.ts). */
export interface ASKGPlaceablePane {
  /** The function's code: `GP`. */
  code: string;
  /** What it runs on: one ticker, several, free text, or nothing. */
  arg: "ticker" | "tickers" | "text" | "none";
  /** What the pane shows, in a few plain words. */
  shows: string;
  /** The options an answer may set, each with the values it takes. */
  options?: Record<string, string[]>;
}

/** Terminal context supplied to the model at session start and with each turn. */
export interface ASKGSessionContext {
  query?: string;
  symbol?: string;
  paneId?: string;
  layout?: JsonValue;
  /** Optional: a server that does not know it ignores it. */
  userData?: ASKGUserData;
  /** What the person wrote about how they invest (profile.ts). Optional: a server that does not know it ignores it. */
  profile?: string;
  /** The panes this client draws inside an answer, sent with the `panes` capability. Optional: a server that does not know it ignores it. */
  panes?: ASKGPlaceablePane[];
  /** The questions shown under the last answer, in order, so "all three" can be read. Optional: a server that does not know it ignores it. */
  suggested?: string[];
}

/** Request used to negotiate tools and limits for an ASKG session. */
export interface ASKGSessionStartRequest {
  protocolVersion: typeof ASKG_PROTOCOL_VERSION;
  client: ASKGClientDescriptor;
  context: ASKGSessionContext;
  /** A client may only advertise tools it executes itself. */
  tools: ClientToolManifest[];
  manifestHash: string;
  capabilities?: ASKGCapabilities;
}

/** Per-user and per-turn limits returned by the platform. */
export interface ASKGLimits {
  requestsPerMinute: number;
  turnsPerDay: number;
  turnsRemainingToday: number;
  maxToolCallsPerTurn: number;
  turnWallClockMs: number;
  clientToolTimeoutMs: number;
}

/** Client tool rejected during session negotiation. */
interface ASKGRejectedTool {
  name: string;
  reason: string;
}

/** Successful ASKG session negotiation response. */
export interface ASKGSessionStartResponse {
  protocolVersion: typeof ASKG_PROTOCOL_VERSION;
  sessionId: string;
  manifestHash: string;
  serverTools: ToolManifest[];
  acceptedTools: string[];
  rejectedTools: ASKGRejectedTool[];
  limits: ASKGLimits;
  tier: string;
  model: string;
  promptVersion: string;
  expiresAt: string;
  /** Absent from a server that predates them or has them switched off. */
  capabilities?: ASKGCapabilities;
}

/** Request body for one turn on an open session. */
export interface ASKGTurnRequest {
  protocolVersion?: typeof ASKG_PROTOCOL_VERSION;
  /** Client generated id, reused verbatim to re-attach to a running turn. */
  turnId: string;
  /** Omitted to start a conversation; the stream reports the one it opened. */
  conversationId?: string;
  input: string;
  context?: ASKGSessionContext;
  /** Only read for a turn that named no conversation. */
  history?: Array<{ role: "user" | "assistant"; text: string }>;
  /** The features the session accepted, repeated because each turn decides alone. */
  capabilities?: ASKGCapabilities;
}

/** Shared fields carried by every turn stream event. */
interface ASKGEventBase {
  seq: number;
}

/** Announces the session and turn attached to this stream. */
interface ASKGSessionEvent extends ASKGEventBase {
  type: "session";
  sessionId: string;
  turnId: string;
  model: string;
  promptVersion: string;
  /** The stored conversation this turn was recorded in. */
  conversationId?: string;
}

/** Appends model text to the visible answer. */
interface ASKGTextDeltaEvent extends ASKGEventBase {
  type: "text-delta";
  turnId: string;
  delta: string;
}

/** Delegates one negotiated tool call to the client. */
export interface ASKGToolCallEvent extends ASKGEventBase {
  type: "tool-call";
  turnId: string;
  toolCallId: string;
  name: string;
  args: Record<string, JsonValue>;
  writeTier: WriteTier;
  requiresConfirmation: boolean;
  preview: JsonValue;
  timeoutMs: number;
  expiresAt: string;
  /** The number the answer cites this read by; absent on a write and from an older server. */
  ref?: number;
}

/** Compact result information suitable for the tool timeline. */
interface ToolExecutionSummary {
  rowCount?: number;
  elapsedMs: number;
  truncated: boolean;
  note?: string;
  sample?: JsonValue;
}

/** Status returned by either a server or client tool execution. */
export type ToolResultStatus =
  | "ok"
  | "error"
  | "denied"
  | "timeout"
  | "partial"
  | "cancelled";

/** Reports a completed server tool or an accepted client execution. */
interface ASKGToolExecutedEvent extends ASKGEventBase {
  type: "tool-executed";
  turnId: string;
  toolCallId: string;
  name: string;
  source: ToolManifestSource;
  status: ToolResultStatus;
  summary: ToolExecutionSummary;
  /** What a tool the platform ran was asked, so its row can name the subject. */
  args?: Record<string, JsonValue>;
  /** The number the answer cites this read by, as on its `tool-call` frame. */
  ref?: number;
}

/** Headline KPI item extracted from a tool result. */
export interface ASKGArtifactKpi {
  id: string;
  label: string;
  value: string;
  delta?: string | null;
  tone?: "pos" | "neg" | "neutral";
  source?: string | null;
}

/** One series inside an inline chart artifact. */
interface ASKGArtifactChartSeries {
  label: string;
  unit?: string | null;
  points: Array<{ x: string; y: number | null }>;
}

/** Time-series chart extracted from a tool result. */
export interface ASKGArtifactChart {
  id: string;
  title: string;
  subtitle?: string | null;
  kind: "line" | "bar";
  unit?: string | null;
  source?: string | null;
  series: ASKGArtifactChartSeries[];
}

/** Structured table extracted from a tool result. */
export interface ASKGArtifactTable {
  id: string;
  title: string;
  source?: string | null;
  columns: Array<{ key: string; label: string; align?: "left" | "right" }>;
  rows: Array<Record<string, string | number | null>>;
}

/** One quoted filing, transcript, or local-news excerpt with optional `<mark>` terms. */
export interface ASKGArtifactExcerptItem {
  id: string;
  ticker?: string | null;
  companyName?: string | null;
  title?: string | null;
  docType?: string | null;
  date?: string | null;
  excerpt: string;
  url?: string | null;
}

/** Group of highlighted source excerpts extracted from a tool result. */
export interface ASKGArtifactExcerpt {
  id: string;
  title: string;
  source?: string | null;
  items: ASKGArtifactExcerptItem[];
}

/** Rich citation metadata for a cited tool read. */
export interface ASKGArtifactCitation {
  index: number;
  title: string;
  source: string;
  date?: string | null;
  url?: string | null;
  metric?: string | null;
}

/** Structured visual artifacts emitted for a completed server tool call. */
interface ASKGArtifactEvent extends ASKGEventBase {
  type: "artifact";
  turnId: string;
  toolCallId: string;
  name: string;
  ref?: number;
  kpis?: ASKGArtifactKpi[];
  charts?: ASKGArtifactChart[];
  tables?: ASKGArtifactTable[];
  excerpts?: ASKGArtifactExcerpt[];
  citation?: ASKGArtifactCitation;
}

/** Which kind of line a `progress` frame is. */
export type ASKGProgressStage = "thinking" | "opening" | "finding";

/**
 * What the turn is doing, for a reader waiting on it; only with `progress`,
 * never stored, always before the answer's text.
 * - `thinking`: what the model is turning over, a few words; each replaces
 *   the one before.
 * - `opening`: what the turn is checking, with its first reads.
 * - `finding`: what the reads so far showed, when more are needed.
 */
interface ASKGProgressEvent extends ASKGEventBase {
  type: "progress";
  turnId: string;
  /** Unique in the turn, in the order sent. */
  id: string;
  stage: ASKGProgressStage;
  headline?: string;
  body: string;
  elapsedMs: number;
}

/** Confirms that one client tool result was accepted by the turn loop. */
interface ASKGToolResultAckEvent extends ASKGEventBase {
  type: "tool-result-ack";
  turnId: string;
  toolCallId: string;
}

/** Stable error codes that clients can handle without parsing text. */
export type ASKGErrorCode =
  | "rate_limited"
  | "daily_turn_cap"
  | "tool_budget_exhausted"
  | "turn_timeout"
  | "model_usage_limit"
  | "model_unavailable"
  | "turn_already_recorded"
  | "internal";

/** Reports a recoverable or terminal session or turn failure. */
interface ASKGErrorEvent extends ASKGEventBase {
  type: "error";
  turnId?: string;
  code: ASKGErrorCode;
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}

/** Token accounting emitted when the model provider supplies it. */
interface ASKGUsageEvent extends ASKGEventBase {
  type: "usage";
  turnId: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  estimated: boolean;
}

/** Questions to ask next, sent once an answer is finished, before `done`. */
interface ASKGFollowUpsEvent extends ASKGEventBase {
  type: "follow-ups";
  turnId: string;
  /** One to three, in the order to offer them. */
  questions: string[];
}

/** Reason a turn stream stopped. */
export type ASKGDoneReason = "complete" | "cancelled" | "error" | "timeout";

/** Terminates a turn stream. */
interface ASKGDoneEvent extends ASKGEventBase {
  type: "done";
  turnId: string;
  reason: ASKGDoneReason;
}

/** Event payloads emitted over the ASKG turn SSE stream. */
export type ASKGSseEvent =
  | ASKGSessionEvent
  | ASKGTextDeltaEvent
  | ASKGToolCallEvent
  | ASKGToolExecutedEvent
  | ASKGArtifactEvent
  | ASKGProgressEvent
  | ASKGToolResultAckEvent
  | ASKGErrorEvent
  | ASKGUsageEvent
  | ASKGFollowUpsEvent
  | ASKGDoneEvent;

/** Client result posted for one delegated tool call. */
export interface ToolResultPayload {
  turnId: string;
  toolCallId: string;
  status: ToolResultStatus;
  result?: JsonValue;
  rowCount?: number;
  truncated: boolean;
  elapsedMs: number;
  note?: string;
  rev?: string;
  undoToken?: string;
}
