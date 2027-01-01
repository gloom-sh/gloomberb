import { ApiRequestError } from "../../../api-client/errors";
import { isHistoryRetentionError, parseHistoryRetentionError } from "../../../sources/history-retention";
import { isRecord } from "../../../utils/guards";
import { carryQuoteFailure, isProviderBusy, ProviderBusyError, quoteFailureEvidence, type QuoteFailureEvidence } from "../../../sources/provider-errors";

const DATE_MARKER = "__gloomDate";
const MAP_MARKER = "__gloomMap";
const RESPONSE_MARKER = "__gloomRpcResponse";

function readEvidence(value: unknown): QuoteFailureEvidence {
  if (isRecord(value)) {
    const { kind, failure, retryAfterMs, symbol } = value;
    const size = Object.keys(value).length;
    switch (kind) {
      case "request":
        if (size === 2 && (failure === "offline" || failure === "TIMEOUT" || failure === "UPSTREAM_ERROR")) return { kind, failure };
        break;
      case "not-found":
      case "worded-not-found":
        if (size === 1) return { kind };
        break;
      case "empty":
        if (size === 2 && typeof symbol === "string" && symbol) return { kind, symbol };
        break;
      case "limited":
        if (size === 1) return { kind };
        if (size === 2 && typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) return { kind, retryAfterMs };
    }
  }
  throw new Error("Invalid desktop response");
}

// Keep metadata outside the value. Ordinary results (and plugin data shaped like errors) stay ordinary data.
export function encodeQuoteBatch(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  const failures = value.map((row) => {
    if (!isRecord(row) || row.error == null) return null;
    const evidence = quoteFailureEvidence(row.error, row);
    if (!evidence) return null;
    return { message: row.error instanceof Error ? row.error.message : row.error, evidence };
  });
  return failures.some(Boolean) ? failures : undefined;
}

export function decodeQuoteBatch(value: unknown, failures: unknown): void {
  if (failures === undefined) return;
  if (!Array.isArray(value) || !Array.isArray(failures) || failures.length !== value.length) throw new Error("Invalid desktop response");
  failures.forEach((failure, index) => {
    if (failure === null) return;
    const row = value[index];
    if (!isRecord(row) || row.error == null || !isRecord(failure) || typeof failure.message !== "string"
      || (typeof row.error === "string" ? row.error !== failure.message : !isRecord(row.error))) throw new Error("Invalid desktop response");
    // The router sends strings. A provider returning an Error directly loses its non-enumerable message in JSON.
    row.error = failure.message;
    carryQuoteFailure(row, readEvidence(failure.evidence));
  });
}

export function decodeQuoteFailure(error: Error, evidence: unknown): Error {
  return carryQuoteFailure(error, readEvidence(evidence));
}

/** Electrobun serializes thrown errors as message strings, losing API status. */
export async function encodeRpcResponse(load: () => unknown | Promise<unknown>, operation?: string): Promise<unknown> {
  try {
    const result = await load();
    const quoteFailures = operation === "getQuotesBatch" || operation === "getTickerFinancialsBatch" ? encodeQuoteBatch(result) : undefined;
    return { [RESPONSE_MARKER]: 1, ok: true, value: encodeRpcValue(result), quoteFailures };
  } catch (error) {
    if (isHistoryRetentionError(error)) return {
      [RESPONSE_MARKER]: 1,
      ok: false,
      error: { kind: "history-retention", retention: error.retention, candidates: error.candidates, outcomes: error.outcomes },
    };
    // A search the view runs must tell a busy source from one that found nothing.
    if (isProviderBusy(error)) return { [RESPONSE_MARKER]: 1, ok: false, error: { kind: "provider-busy", message: error.message } };
    if (!(error instanceof ApiRequestError)) {
      if (operation !== "getQuote" && operation !== "getTickerFinancials") throw error;
      const evidence = quoteFailureEvidence(error);
      if (!evidence || !(error instanceof Error)) throw error;
      return { [RESPONSE_MARKER]: 1, ok: false, error: { kind: "quote", message: error.message, evidence } };
    }
    return {
      [RESPONSE_MARKER]: 1,
      ok: false,
      error: {
        message: error.message,
        status: error.status,
        retryAfterMs: error.retryAfterMs,
        ...(error.code ? { code: error.code } : {}),
      },
    };
  }
}

/** The backend wraps every response in encodeRpcResponse; anything else is malformed. */
export function decodeRpcResponse<T = unknown>(value: unknown): T {
  if (!value || typeof value !== "object" || !(RESPONSE_MARKER in value)) throw new Error("Invalid desktop response");
  const response = value as Record<string, unknown>;
  if (response[RESPONSE_MARKER] !== 1) throw new Error("Unsupported desktop response");
  if (response.ok === true) {
    const result = decodeRpcValue<T>(response.value);
    decodeQuoteBatch(result, response.quoteFailures);
    return result;
  }
  const error = response.error as Record<string, unknown> | null;
  if (response.ok === false && isRecord(error) && error.kind === "quote") {
    if (typeof error.message !== "string" || Object.keys(error).length !== 3) throw new Error("Invalid desktop response");
    throw decodeQuoteFailure(new Error(error.message), error.evidence);
  }
  if (response.ok === false && error && typeof error === "object" && error.kind === "history-retention") {
    const retention = parseHistoryRetentionError(error);
    if (!retention) throw new Error("Invalid desktop response");
    throw retention;
  }
  if (response.ok === false && error && typeof error === "object" && error.kind === "provider-busy") {
    if (typeof error.message !== "string") throw new Error("Invalid desktop response");
    throw new ProviderBusyError(error.message);
  }
  if (response.ok !== false || !error || typeof error !== "object"
    || (error.kind !== undefined && error.kind !== "api")
    || typeof error.message !== "string"
    || (error.status !== undefined && (!Number.isInteger(error.status) || Number(error.status) < 100 || Number(error.status) > 599))
    || (error.retryAfterMs !== undefined && (typeof error.retryAfterMs !== "number" || !Number.isFinite(error.retryAfterMs) || error.retryAfterMs < 0))
    || (error.code !== undefined && (typeof error.code !== "string" || error.code.length === 0))) {
    throw new Error("Invalid desktop response");
  }
  throw new ApiRequestError(
    error.message,
    error.status as number | undefined,
    error.retryAfterMs as number | undefined,
    error.code as string | undefined,
  );
}

export function encodeRpcValue(value: unknown): unknown {
  if (value instanceof Date) {
    return { [DATE_MARKER]: value.toISOString() };
  }
  if (value instanceof Map) {
    return { [MAP_MARKER]: [...value.entries()].map(([key, entry]) => [key, encodeRpcValue(entry)]) };
  }
  if (Array.isArray(value)) {
    return value.map(encodeRpcValue);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, encodeRpcValue(entry)]),
    );
  }
  return value;
}

export function decodeRpcValue<T = unknown>(value: unknown): T {
  if (Array.isArray(value)) {
    return value.map((entry) => decodeRpcValue(entry)) as T;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record[DATE_MARKER] === "string") {
      return new Date(record[DATE_MARKER]) as T;
    }
    if (Array.isArray(record[MAP_MARKER])) {
      return new Map(record[MAP_MARKER].map((entry) => {
        const pair = entry as [unknown, unknown];
        return [pair[0], decodeRpcValue(pair[1])];
      })) as T;
    }
    return Object.fromEntries(
      Object.entries(record).map(([key, entry]) => [key, decodeRpcValue(entry)]),
    ) as T;
  }
  return value as T;
}
