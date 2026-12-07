import type { MarketContext } from "../../../../cli/types";
import type { PaneFunctionCatalog } from "../../../../cli/pane-functions/catalog";
import { isLocalOnlyPortfolio, localOnlyScope, publicConfig, publicTicker, type LocalOnlyScope } from "../../../../sync/local-only";
import type { AppConfig } from "../../../../types/config";
import {
  loadResolvedHeadlessPaneModel,
  serializeHeadlessPaneResult,
  type LoadedHeadlessPaneModel,
} from "../../../../cli/pane-functions/headless";
import { resolvePaneFunction } from "../../../../cli/pane-functions/resolver";
import type {
  HeadlessBundleResult,
  HeadlessPaneDefinition,
  HeadlessPaneResult,
  HeadlessSeriesResult,
  HeadlessSnapshotResult,
} from "../../../../types/headless";
import {
  MAX_TOOL_RESULT_BYTES,
  type ASKGToolCallEvent,
  type ClientToolManifest,
  type JsonValue,
  type ToolResultPayload,
  type ToolResultStatus,
} from "./protocol";
import { normalizeJson } from "./json";
import {
  redactRelayResult,
  redactResource,
  storedCredentials,
  withoutStoredCredentials,
} from "../terminal-relay/redact";
import {
  capToolNote,
  joinToolNotes,
  summarizeToolWarnings,
  toolErrorNote,
} from "./notes";
import { describeTrimmedLists, fitResultToBytes } from "./result-budget";
import {
  remoteRequestForTool,
  resolveRemoteToolBinding,
  toolExecutionTimeoutMs,
  type RemoteToolBinding,
} from "./manifest";
import {
  ASKGUndoManager,
  type AppliedUndo,
  type InProcessRemoteControlHandler,
} from "./undo";
import { logFailure } from "../../../../utils/log-failure";
import { isRecord } from "../../../../utils/guards";
import { describeConfirmedOperation, FieldEdits, planUiCall, UiCallRefusal, type UiCallPlan } from "../terminal-relay/policy";

interface HeadlessExecution {
  result: unknown;
  rowCount: number;
  errors?: string[];
}

interface HeadlessToolCall {
  name: string;
  args: Record<string, JsonValue>;
  manifest: ClientToolManifest;
  signal: AbortSignal;
}

type HeadlessToolExecutor = (call: HeadlessToolCall) => Promise<HeadlessExecution>;

export interface ASKGToolExecutorDependencies {
  manifests: readonly ClientToolManifest[];
  registry: PaneFunctionCatalog;
  context: MarketContext;
  getConfig?: () => AppConfig;
  remoteHandler: InProcessRemoteControlHandler;
  headlessExecutor?: HeadlessToolExecutor;
  undoManager?: ASKGUndoManager;
  now?: () => number;
}

interface ASKGToolExecutionOptions {
  signal?: AbortSignal;
  /** The person approved this call (or a dry run found nothing to approve). */
  confirmed?: boolean;
  /** The confirmKey of the preview the person approved, so the app does not ask again. */
  confirmedChange?: string;
  /** The gate the call was asked about with, checked again right before it runs. */
  gate?: ASKGToolGate;
  /** One of Ask Gloom's confirmations waits for the person. */
  promptOpen?: () => boolean;
  isInView?: () => boolean;
}

/**
 * What the per-operation policy shared with the terminal relay
 * (terminal-relay/policy.ts) says about a call that acts on what is on
 * screen (a press, a submit, a command-bar row), or about a confirmed
 * operation it describes (a layout delete, by the layout's name).
 */
export type ASKGToolGate =
  /** Refused before anything is asked: it aims at a confirmation, or one is open. */
  | { kind: "refusal"; message: string }
  /** Scroll, select, setValue, focus, a row that opens a ticker or a pane. */
  | { kind: "silent"; recheck: UiCallPlan["recheck"] }
  /** Asks first, naming the control and its pane, the row it opens, or the layout it deletes. */
  | { kind: "ask"; title: string; lines: string[]; recheck: UiCallPlan["recheck"] };

/** Why a call that changes the app did not run while one of Ask Gloom's questions waited (controller.ts). */
export const CONFIRMATION_WAITING_NOTE = "Gloom is waiting for the person to answer a confirmation, and nothing else that changes the app runs until then. This call did not run; retry it after they answer.";

/**
 * What a call needing approval will change, from the operation's own dry run:
 * the list and listing it resolved rather than the arguments as sent.
 */
export type ASKGToolPreview =
  | { kind: "change"; summary: string; confirmKey: string }
  /** Nothing would change (already on the list), so there is nothing to approve. */
  | { kind: "no-change" }
  /** The app refuses the call as asked. */
  | { kind: "refusal"; message: string };

export interface ASKGToolExecutor {
  execute(
    call: ASKGToolCallEvent,
    options?: ASKGToolExecutionOptions,
  ): Promise<ToolResultPayload>;
  /** Null when the call has no dry run that says more than its arguments. */
  preview?(call: ASKGToolCallEvent, signal?: AbortSignal): Promise<ASKGToolPreview | null>;
  /** Null when the policy has nothing to add for the call. */
  gate(call: ASKGToolCallEvent, options: { promptOpen: boolean; signal?: AbortSignal }): Promise<ASKGToolGate | null>;
  undo(token: string, signal?: AbortSignal): Promise<AppliedUndo>;
}

/** A dry run answers from local state and at most one search. */
const PREVIEW_TIMEOUT_MS = 3_000;
export const HIDDEN_TOOL_NOTE = "Show Ask Gloom before it can run tools in this window.";
const LOCAL_ONLY_TOOL_NOTE = "This tool cannot separate data kept on this device.";
const PUBLIC_APP_RESOURCES = new Set([
  "app://pane-types", "app://pane-templates", "app://commands", "app://capabilities", "app://remote/help", "app://accounts",
]);
const PRIVATE_OPERATION_FIELDS = new Map<string, readonly string[]>([
  ["app.openCommandBar", ["commandBar"]],
  ["app.search", ["commandBar"]],
  ["app.setCommandBarQuery", ["commandBar"]],
  ["commandBar.activateResult", ["activatedResult"]],
  ["ui.invoke", ["result"]],
  ["ui.invokeMatching", ["invokedNode", "result"]],
  ["view.create", ["warnings"]],
  ["view.update", ["warnings"]],
]);

interface ExecutionValue {
  status: ToolResultStatus;
  result?: unknown;
  rowCount?: number;
  truncated?: boolean;
  note?: string;
  rev?: string;
  undoToken?: string;
}

const ARGUMENT_KEYS = new Set(["symbol", "symbols", "text"]);
/** The list of shortened values gets this much of the note; the rest is the tool's own. */
const TRIM_DESCRIPTION_LENGTH = 160;

class ToolTimeoutError extends Error {}
class ToolCancelledError extends Error {}

function encodedSize(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/** Room left for the note that says what was trimmed. */
const TRIM_NOTE_RESERVE_BYTES = 1_024;

/** Keeps the posted payload under the server's byte cap. */
function withBoundedPayload(payload: ToolResultPayload): ToolResultPayload {
  if (encodedSize(payload) <= MAX_TOOL_RESULT_BYTES) return payload;

  const status = payload.status === "ok" ? "partial" : payload.status;
  const overhead = encodedSize({ ...payload, result: null }) + TRIM_NOTE_RESERVE_BYTES;
  const fitted = payload.result === undefined
    ? null
    : fitResultToBytes(payload.result, MAX_TOOL_RESULT_BYTES - overhead);
  if (fitted) {
    const trimmed = describeTrimmedLists(fitted.trimmed);
    const bounded: ToolResultPayload = {
      ...payload,
      status,
      result: fitted.result,
      truncated: true,
      note: joinToolNotes(
        payload.note,
        `Trimmed to fit the size limit${trimmed ? `: ${capToolNote(trimmed, TRIM_DESCRIPTION_LENGTH)}` : ""}.`,
      ),
    };
    if (encodedSize(bounded) <= MAX_TOOL_RESULT_BYTES) return bounded;
  }

  const withoutResult: ToolResultPayload = {
    turnId: payload.turnId,
    toolCallId: payload.toolCallId,
    status,
    rowCount: payload.rowCount,
    truncated: true,
    elapsedMs: payload.elapsedMs,
    note: "Result exceeded the client payload limit and was omitted.",
    ...(payload.rev ? { rev: payload.rev } : {}),
    ...(payload.undoToken ? { undoToken: payload.undoToken } : {}),
  };
  return withoutResult;
}

function rawArgumentFor(manifest: ClientToolManifest, args: Record<string, JsonValue>): string {
  switch (manifest.argument?.kind) {
    case "none":
    case undefined:
      return "";
    case "ticker": {
      const symbol = args.symbol;
      if (symbol == null && manifest.argument.optional) return "";
      if (typeof symbol !== "string") throw new Error(`${manifest.name} requires a symbol string.`);
      return symbol;
    }
    case "tickers":
    case "symbol-list": {
      // One ticker as `symbol`, as a call to a function that took one (FA before it read several) names it.
      const symbols = args.symbols ?? (typeof args.symbol === "string" ? [args.symbol] : undefined);
      if (symbols == null && manifest.argument.optional) return "";
      if (!Array.isArray(symbols) || !symbols.every((symbol) => typeof symbol === "string")) {
        throw new Error(`${manifest.name} requires a symbols array.`);
      }
      return symbols.join(",");
    }
    case "free-text": {
      const text = args.text;
      if (text == null && manifest.argument.optional) return "";
      if (typeof text !== "string") throw new Error(`${manifest.name} requires a text string.`);
      return text;
    }
  }
}

function optionArgsFor(manifest: ClientToolManifest, args: Record<string, JsonValue>): Record<string, string | true> {
  const declared = new Set(manifest.options?.map(({ key }) => key) ?? []);
  const options: Record<string, string | true> = {};
  for (const [key, value] of Object.entries(args)) {
    if (ARGUMENT_KEYS.has(key)) continue;
    if (!declared.has(key)) throw new Error(`Unknown option "${key}" for ${manifest.name}.`);
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
      throw new Error(`Option "${key}" for ${manifest.name} must be a scalar value.`);
    }
    options[key] = value === true ? true : String(value);
  }
  return options;
}

function headlessRowCount(definition: HeadlessPaneDefinition, result: HeadlessPaneResult): number {
  switch (definition.shape) {
    case "rows":
      return (result as { rows: unknown[] }).rows.length;
    case "bundle":
      return (result as HeadlessBundleResult).sections.reduce((count, section) => (
        count + ("rows" in section && section.rows ? section.rows.length : section.entries.length)
      ), 0);
    case "series":
      return (result as HeadlessSeriesResult).series.reduce(
        (count, series) => count + series.points.length,
        0,
      );
    case "snapshot":
      return (result as HeadlessSnapshotResult).items.length;
  }
}

function inferRemoteRowCount(value: unknown): number | undefined {
  if (Array.isArray(value)) return value.length;
  if (value == null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of ["rows", "items", "panes", "sections", "series", "results"]) {
    if (Array.isArray(record[key])) return record[key].length;
  }
  return 1;
}

/**
 * An app resource or operation result as an assistant may read it, by the
 * same rules as the terminal relay: configuration without its credentials
 * and broker settings, and no secret-named or typed-password value anywhere.
 */
function redactRemoteData(binding: RemoteToolBinding, args: Record<string, JsonValue>, data: unknown): unknown {
  return redactRelayResult(binding.kind === "resource" ? redactResource(String(args.resource), data) : data);
}

function publicRemoteData(binding: RemoteToolBinding, args: Record<string, JsonValue>, data: unknown, scope: LocalOnlyScope | null): unknown {
  if (!scope) return data;
  if (binding.kind === "operation") {
    if (binding.operation === "capability.invoke") return undefined;
    const fields = PRIVATE_OPERATION_FIELDS.get(binding.operation);
    return fields ? (isRecord(data) ? Object.fromEntries(Object.entries(data).filter(([key]) => !fields.includes(key))) : undefined) : data;
  }
  if (args.resource !== "app://accounts") return data;
  return Array.isArray(data) ? data.filter((entry) => (
    isRecord(entry) && typeof entry.brokerInstanceId === "string" && !scope.instanceIds.has(entry.brokerInstanceId)
  )).map((entry) => ({
    ...entry,
    ...(Array.isArray(entry.portfolioIds) ? { portfolioIds: entry.portfolioIds.filter((id: unknown) => (
      typeof id === "string" && !isLocalOnlyPortfolio({ id }, scope)
    )) } : {}),
  })) : [];
}

function remoteReadErrorIsPrivate(binding: RemoteToolBinding, args: Record<string, JsonValue>): boolean {
  return binding.kind === "resource"
    ? args.resource === "app://accounts"
    : binding.operation === "capability.invoke" || PRIVATE_OPERATION_FIELDS.has(binding.operation);
}

/**
 * How much longer the server waits for this call, by its frame: its timeout,
 * and never past the time it expires.
 */
export function toolCallRemainingMs(call: ASKGToolCallEvent, now: number): number {
  const declared = Math.max(0, call.timeoutMs);
  const expiresAt = Date.parse(call.expiresAt);
  if (!Number.isFinite(expiresAt)) return declared;
  return Math.max(0, Math.min(declared, expiresAt - now));
}

async function runWithDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<T> {
  if (externalSignal?.aborted) throw new ToolCancelledError("Tool call was cancelled.");
  if (timeoutMs <= 0) throw new ToolTimeoutError("Tool call timed out.");

  const controller = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let removeAbortListener: (() => void) | undefined;
  const gate = new Promise<never>((_resolve, reject) => {
    timeoutHandle = setTimeout(() => {
      const error = new ToolTimeoutError("Tool call timed out.");
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    if (externalSignal) {
      const onAbort = () => {
        const error = new ToolCancelledError("Tool call was cancelled.");
        controller.abort(error);
        reject(error);
      };
      externalSignal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => externalSignal.removeEventListener("abort", onAbort);
    }
  });

  try {
    return await Promise.race([run(controller.signal), gate]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    removeAbortListener?.();
  }
}

/**
 * Tools run inside the app, whose API client already holds the signed-in
 * session. The CLI's `withPersistedCloudSession` is for processes that start
 * signed out, and it reads `process.env`, which the desktop and web views lack.
 */
function defaultHeadlessExecutor(
  registry: PaneFunctionCatalog,
  context: MarketContext,
): HeadlessToolExecutor {
  return async ({ name, args, manifest, signal }) => {
    const rawArgument = rawArgumentFor(manifest, args);
    const resolved = await resolvePaneFunction(registry, context, {
      target: name,
      arg: rawArgument,
      options: optionArgsFor(manifest, args),
      outputPath: null,
      width: 1280,
      height: 720,
      theme: null,
      scale: 1,
      watermark: null,
      requireBotSafe: false,
    }, { strictHeadlessOptions: true });
    const loaded = await loadResolvedHeadlessPaneModel(resolved, context, rawArgument, signal);
    const result = compactHeadlessResult(loaded);
    return {
      result: serializeHeadlessPaneResult(loaded.definition, result),
      rowCount: headlessRowCount(loaded.definition, result),
      // Ask Gloom reads a caveat as a partial result, so notes join the errors here.
      ...(result.errors?.length || result.notes?.length ? { errors: [...(result.errors ?? []), ...(result.notes ?? [])] } : {}),
    };
  };
}

function publicHeadlessContext(context: MarketContext, config: AppConfig): MarketContext {
  const scope = localOnlyScope(config);
  if (!scope) return { ...context, config };
  const store = {
    loadAllTickers: async () => (await context.store.loadAllTickers()).map((ticker) => publicTicker(ticker, scope)),
    loadTicker: async (id: string) => {
      const ticker = await context.store.loadTicker(id);
      return ticker ? publicTicker(ticker, scope) : null;
    },
  } as MarketContext["store"];
  return { ...context, config: publicConfig(config, scope), store };
}

/**
 * What Gloom reads is the function's compact form when it has one: the view
 * that was asked for rather than every view and the full model. `fn` and the
 * pane keep the full result.
 */
function compactHeadlessResult({ definition, result, args }: LoadedHeadlessPaneModel): HeadlessPaneResult {
  if (!definition.compact) return result;
  try {
    return definition.compact(result, args);
  } catch {
    return result;
  }
}

export function createASKGToolExecutor(
  dependencies: ASKGToolExecutorDependencies,
): ASKGToolExecutor {
  const manifests = new Map(dependencies.manifests.map((manifest) => [manifest.name, manifest]));
  const now = dependencies.now ?? Date.now;
  const getConfig = () => dependencies.getConfig?.() ?? dependencies.context?.config;
  const undoManager = dependencies.undoManager ?? new ASKGUndoManager(dependencies.remoteHandler);

  const keepsResourceLocal = (binding: RemoteToolBinding | null, args: Record<string, JsonValue>) => {
    if (binding?.kind !== "resource") return false;
    const config = getConfig();
    return !!config && !!localOnlyScope(config) && (typeof args.resource !== "string" || !PUBLIC_APP_RESOURCES.has(args.resource));
  };

  const readResource = async (resource: string, signal?: AbortSignal): Promise<unknown> => {
    const response = await runWithDeadline(
      () => dependencies.remoteHandler({ type: "get", resource }),
      PREVIEW_TIMEOUT_MS,
      signal,
    );
    if (!response.ok) throw new Error(response.error.message);
    return response.data;
  };

  // The fields set in the turn a call belongs to, for the confirmation of a press that sends them.
  let turnEdits: { turnId: string; edits: FieldEdits } | null = null;
  const editsOf = (turnId: string): FieldEdits => {
    if (turnEdits?.turnId !== turnId) turnEdits = { turnId, edits: new FieldEdits() };
    return turnEdits.edits;
  };

  const gate = async (
    call: ASKGToolCallEvent,
    { promptOpen, signal }: { promptOpen: boolean; signal?: AbortSignal },
  ): Promise<ASKGToolGate | null> => {
    if (manifests.get(call.name)?.source !== "remote-op") return null;
    const binding = resolveRemoteToolBinding(call.name);
    if (binding?.kind !== "operation") return null;
    const read = (resource: string) => readResource(resource, signal);
    try {
      const plan = await planUiCall(binding.operation, call.args, { read, promptOpen, edits: editsOf(call.turnId) });
      if (plan) {
        return plan.confirm
          ? {
            kind: "ask",
            title: plan.confirm.title,
            lines: plan.confirm.lines.map(({ label, value }) => `${label}: ${value}`),
            recheck: plan.recheck,
          }
          : { kind: "silent", recheck: plan.recheck };
      }
      const described = await describeConfirmedOperation(binding.operation, call.args, read);
      if (!described) return null;
      const recheck = described.recheck;
      return {
        kind: "ask",
        title: described.confirm.title,
        lines: described.confirm.lines.map(({ label, value }) => `${label}: ${value}`),
        recheck: async () => (recheck ? recheck() : null),
      };
    } catch (error) {
      if (error instanceof UiCallRefusal) return { kind: "refusal", message: error.message };
      throw error;
    }
  };

  const execute = async (
    call: ASKGToolCallEvent,
    options: ASKGToolExecutionOptions = {},
  ): Promise<ToolResultPayload> => {
    const startedAt = now();
    // Whatever leaves the app, a pane function's rows included, without a credential the config stores.
    const config = getConfig();
    const credentials = storedCredentials(config);
    const base = (value: ExecutionValue): ToolResultPayload => withBoundedPayload({
      turnId: call.turnId,
      toolCallId: call.toolCallId,
      status: value.status,
      ...(value.result !== undefined ? { result: withoutStoredCredentials(normalizeJson(value.result), credentials) } : {}),
      ...(value.rowCount !== undefined ? { rowCount: value.rowCount } : {}),
      truncated: value.truncated ?? false,
      elapsedMs: Math.max(0, now() - startedAt),
      ...(value.note ? { note: capToolNote(withoutStoredCredentials(value.note, credentials)) } : {}),
      ...(value.rev ? { rev: value.rev } : {}),
      ...(value.undoToken ? { undoToken: value.undoToken } : {}),
    });

    const manifest = manifests.get(call.name);
    if (!manifest) {
      return base({ status: "denied", note: `Tool "${call.name}" was not advertised by this client.` });
    }
    const binding = manifest.source === "remote-op" ? resolveRemoteToolBinding(call.name) : null;
    const initialScope = config ? localOnlyScope(config) : null;
    const currentScope = () => {
      const current = getConfig();
      return current ? localOnlyScope(current) : null;
    };
    const headlessScopeChanged = () => manifest.source === "headless" && getConfig() !== config && !!currentScope();
    if (options.isInView?.() === false) return base({ status: "denied", note: HIDDEN_TOOL_NOTE });
    if (keepsResourceLocal(binding, call.args)) return base({ status: "denied", note: LOCAL_ONLY_TOOL_NOTE });
    if (call.writeTier !== manifest.writeTier) {
      return base({
        status: "denied",
        note: `Tool tier mismatch: advertised ${manifest.writeTier}, received ${call.writeTier}.`,
      });
    }
    if ((manifest.confirm === "always" || call.requiresConfirmation) && !options.confirmed) {
      return base({ status: "denied", note: "This tool call requires local confirmation." });
    }
    const promptOpen = () => options.promptOpen?.() ?? false;
    let screenGate: ASKGToolGate | null;
    try {
      screenGate = options.gate ?? await gate(call, { promptOpen: promptOpen(), ...(options.signal ? { signal: options.signal } : {}) });
    } catch (error) {
      return base({ status: "error", note: toolErrorNote(error) });
    }
    if (screenGate?.kind === "refusal") return base({ status: "denied", note: screenGate.message });
    if (screenGate?.kind === "ask" && !options.confirmed) {
      return base({ status: "denied", note: "This tool call requires local confirmation." });
    }

    const timeoutMs = Math.min(toolExecutionTimeoutMs(manifest), toolCallRemainingMs(call, now()));
    try {
      const value = await runWithDeadline(async (signal): Promise<ExecutionValue> => {
        if (options.isInView?.() === false) return { status: "denied", note: HIDDEN_TOOL_NOTE };
        if (manifest.source === "headless") {
          const executeHeadless = dependencies.headlessExecutor ?? defaultHeadlessExecutor(
            dependencies.registry, publicHeadlessContext(dependencies.context, config),
          );
          const loaded = await executeHeadless({ name: call.name, args: call.args, manifest, signal });
          const errors = loaded.errors?.filter(Boolean) ?? [];
          return {
            status: errors.length > 0 ? (loaded.rowCount > 0 ? "partial" : "error") : "ok",
            result: loaded.result,
            rowCount: loaded.rowCount,
            ...(errors.length > 0 ? {
              truncated: loaded.rowCount > 0,
              note: summarizeToolWarnings(errors),
            } : {}),
          };
        }

        if (!binding) throw new Error(`Remote tool "${call.name}" has no in-process binding.`);
        let preparedUndo: Awaited<ReturnType<ASKGUndoManager["prepare"]>> = null;
        let undoNote: string | undefined;
        if (manifest.writeTier === "ui-write" && binding.kind === "operation") {
          try {
            preparedUndo = await undoManager.prepare(binding.operation, call.args, signal);
          } catch (error) {
            undoNote = capToolNote(`Undo is unavailable: ${toolErrorNote(error)}`);
          }
        }

        // The last look before it acts: the screen may have changed while the person decided.
        const stale = await screenGate?.recheck(promptOpen());
        if (stale) return { status: "denied", note: stale };
        if (options.isInView?.() === false) return { status: "denied", note: HIDDEN_TOOL_NOTE };
        if (keepsResourceLocal(binding, call.args)) return { status: "denied", note: LOCAL_ONLY_TOOL_NOTE };
        // Nothing that changes the app runs while one of Ask Gloom's questions waits.
        if (manifest.writeTier !== "read" && promptOpen()) return { status: "denied", note: CONFIRMATION_WAITING_NOTE };

        const response = await dependencies.remoteHandler(remoteRequestForTool(binding, call.args), {
          signal,
          ...(options.confirmed && options.confirmedChange ? { confirmed: options.confirmedChange } : {}),
        });
        if (!response.ok) {
          return {
            status: "error",
            result: { code: response.error.code, ...(response.error.details !== undefined ? { details: response.error.details } : {}) },
            note: toolErrorNote(response.error.message),
          };
        }

        let undoToken: string | undefined;
        if (preparedUndo) {
          try {
            undoToken = await undoManager.commit(preparedUndo, signal) ?? undefined;
          } catch (error) {
            undoNote = capToolNote(`Undo is unavailable: ${toolErrorNote(error)}`);
          }
        }
        return {
          status: "ok",
          result: response.data,
          ...(undoNote ? { note: undoNote } : {}),
          ...(response.rev ? { rev: response.rev } : response.state?.rev ? { rev: response.state.rev } : {}),
          ...(undoToken ? { undoToken } : {}),
        };
      }, timeoutMs, options.signal);
      if (options.isInView?.() === false) return base({ status: "denied", note: HIDDEN_TOOL_NOTE });
      if (keepsResourceLocal(binding, call.args) || headlessScopeChanged()) {
        return base({ status: "denied", note: LOCAL_ONLY_TOOL_NOTE });
      }
      if (binding) {
        const scope = currentScope() ?? initialScope;
        if (value.status === "ok") {
          const result = redactRemoteData(binding, call.args, publicRemoteData(binding, call.args, value.result, scope));
          return base({ ...value, result, rowCount: inferRemoteRowCount(result) });
        }
        if (value.status === "error") {
          if (scope && remoteReadErrorIsPrivate(binding, call.args)) return base({ status: "error", note: LOCAL_ONLY_TOOL_NOTE });
          return base({ ...value, result: redactRemoteData(binding, call.args, value.result) });
        }
      }
      return base(value);
    } catch (error) {
      if (keepsResourceLocal(binding, call.args) || headlessScopeChanged()) {
        return base({ status: "denied", note: LOCAL_ONLY_TOOL_NOTE });
      }
      if (error instanceof ToolTimeoutError) {
        return base({ status: "timeout", note: "Tool call timed out." });
      }
      if (error instanceof ToolCancelledError || options.signal?.aborted) {
        return base({ status: "cancelled", note: "Tool call was cancelled." });
      }
      if (binding && (currentScope() || initialScope) && remoteReadErrorIsPrivate(binding, call.args)) {
        return base({ status: "error", note: LOCAL_ONLY_TOOL_NOTE });
      }
      return base({ status: "error", note: toolErrorNote(error) });
    }
  };

  const preview = async (call: ASKGToolCallEvent, signal?: AbortSignal): Promise<ASKGToolPreview | null> => {
    const manifest = manifests.get(call.name);
    if (!manifest || manifest.source !== "remote-op" || manifest.confirm !== "always") return null;
    const binding = resolveRemoteToolBinding(call.name);
    if (binding?.kind !== "operation") return null;
    try {
      const response = await runWithDeadline(
        () => dependencies.remoteHandler({ type: "call", operation: binding.operation, input: call.args, dryRun: true, include: [] }),
        PREVIEW_TIMEOUT_MS,
        signal,
      );
      if (!response.ok) return { kind: "refusal", message: response.error.message };
      const data = response.data as { summary?: unknown; confirmKey?: unknown; changes?: unknown } | null;
      if (typeof data?.summary !== "string" || typeof data.confirmKey !== "string") return null;
      return data.changes === false
        ? { kind: "no-change" }
        : { kind: "change", summary: data.summary, confirmKey: data.confirmKey };
    } catch (error) {
      // The person still approves the call as the server described it.
      if (!signal?.aborted) logFailure("cloud.askg.executor", "Dry-run preview of a tool call failed")(error);
      return null;
    }
  };

  return {
    execute,
    preview,
    gate,
    undo: (token, signal) => undoManager.undo(token, signal),
  };
}
