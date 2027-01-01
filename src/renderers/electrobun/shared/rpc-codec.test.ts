import { expect, test } from "bun:test";
import { ApiRequestError, isTransientFailure, markAskedTwice, sourceDidNotAnswer } from "../../../api-client/errors";
import { HistoryRetentionError, type HistoryRecoveryCandidate, type HistoryRetention } from "../../../sources/history-retention";
import { MarketDataCoordinator } from "../../../market-data/coordinator";
import { entryRateLimit, errorStatus } from "../../../market-data/coordinator/entries";
import { snapshotFailureKind } from "../../../market-data/coordinator/financials";
import { quoteFailureKind } from "../../../market-data/coordinator/quotes";
import { DataServiceUnreachableError } from "../../../utils/network-failure";
import { OperationTimeoutError } from "../../../utils/async-deadline";
import {
  answeredNotFound, createProviderMiss, isNoDataAnswer, isNoSourceAnswer, isRateLimited, isSourceFailure,
  isQuoteProviderFallback, isTransientServiceFailure, isTransientSourceFailure, isUnservedWithoutReason, noProviderError,
  noteProviderMiss, OtherListingMiss,
  ProviderBusyError, quoteBatchFailure, quoteFailureEvidence, rateLimitHint, shouldLogProviderError,
} from "../../../sources/provider-errors";
import { assetDataProvider } from "../../../capabilities/factories";
import { searchByReply } from "../../../capabilities/search-reply";
import { AssetDataRouter } from "../../../sources/provider-router";
import { attachTestRegistry, brokerInstance, setBrokerInstances } from "../../../sources/provider-router/test-support";
import { createTestDataProvider, createTestQuote } from "../../../test-support/data-provider";
import { createRpcLoopback } from "../../../test-support/rpc-loopback";
import { decodeRpcResponse, decodeRpcValue, encodeRpcResponse, encodeRpcValue } from "./rpc-codec";

function requestThroughRpc(load: () => unknown | Promise<unknown>, operation?: string): Promise<any> {
  const request = createRpcLoopback(() => encodeRpcResponse(load, operation));
  return request({ method: "capability.invoke", payload: null }).then(decodeRpcResponse);
}

test.each([401, 402, 403, 429, 503, undefined])("API error %s survives Electrobun's JSON transport", async (status) => {
  const failure = await requestThroughRpc(() => { throw new ApiRequestError("Controlled provider failure", status, 2000, "rate_limited"); }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ApiRequestError);
  expect(failure.message).toBe("Controlled provider failure");
  expect(failure.status).toBe(status);
  expect(failure.retryAfterMs).toBe(2000);
  expect(failure.code).toBe("rate_limited");
});

test("successful research preserves dates, maps, nulls and response-shaped payloads", async () => {
  const value = {
    dated: new Date("2026-09-12T00:00:00Z"),
    nested: new Map([["symbol", { observations: [null, 0, 12.34] }]]),
    __gloomRpcResponse: 1, ok: false, error: { message: "This is legitimate data", status: 403 },
  };
  expect(await requestThroughRpc(() => value)).toEqual(value);
  expect(await requestThroughRpc(() => null)).toBeNull();
  expect(await requestThroughRpc(() => undefined)).toBeUndefined();
  expect(decodeRpcValue(encodeRpcValue(value.dated))).toEqual(value.dated);
});

test("a busy search reaches the view as busy, so its search does not read it as nothing found", async () => {
  const failure = await requestThroughRpc(() => { throw new ProviderBusyError("busy"); }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(ProviderBusyError);
  expect(failure.message).toBe("busy");
});

test("a list searched across the bridge draws a fast broker's rows, then the whole answer, or why it stays short", async () => {
  const row = (providerId: string, symbol: string) => ({ providerId, symbol, name: "Sample", exchange: "NASDAQ", type: "STK" });
  for (const [failure, answer, reported] of [
    [null, ["ZX8", "ZX8A"], []],
    [new Error("catalogue failed"), ["ZX8"], [new Error("catalogue failed")]],
    [new ProviderBusyError("busy"), ["ZX8"], [new ProviderBusyError("busy")]],
  ] as const) {
    let settle!: () => void;
    const router = new AssetDataRouter(createTestDataProvider({ search: () => new Promise((resolve, reject) => {
      settle = () => failure ? reject(failure) : resolve([row("cloud", "ZX8A")]);
    }) }));
    attachTestRegistry(router, { brokers: [["ibkr", { id: "ibkr", name: "IBKR", configSchema: [], validate: async () => true,
      importPositions: async () => [], searchInstruments: async () => [row("ibkr", "ZX8")] }]] });
    setBrokerInstances(router, [brokerInstance()]);
    const { handler } = assetDataProvider(router).operations.search!;
    const partial: string[][] = [];
    const failures: Error[] = [];
    const rows = await searchByReply(
      (request) => requestThroughRpc(() => handler!(JSON.parse(JSON.stringify(request)), {})), "ZX8", {
        onIncomplete: (error) => failures.push(error),
        onPartial: (found) => { partial.push(found.map(({ symbol }) => symbol)); settle(); },
      },
    );
    expect(partial).toEqual([["ZX8"]]);
    expect(rows.map(({ symbol }) => symbol)).toEqual([...answer]);
    expect(failures.map(({ name, message }) => [name, message])).toEqual(reported.map(({ name, message }) => [name, message]));
  }
});

test("generic failures retain their message without inventing API status", async () => {
  const failure = await requestThroughRpc(() => { throw new Error("Research source timed out"); }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure).not.toBeInstanceOf(ApiRequestError);
  expect(failure.message).toBe("Research source timed out");
  expect(failure.status).toBeUndefined();
});

test("malformed response metadata cannot become a trusted API rejection", () => {
  for (const error of [null, {}, { message: 42 }, { message: "x", status: "403" }, { message: "x", status: 0 }, { message: "x", retryAfterMs: -1 }, { message: "x", code: "" }, { message: "x", code: 42 }]) {
    try {
      decodeRpcResponse({ __gloomRpcResponse: 1, ok: false, error });
      throw new Error("Expected a malformed-response rejection");
    } catch (failure) {
      expect(failure).not.toBeInstanceOf(ApiRequestError);
      expect((failure as Error).message).toBe("Invalid desktop response");
    }
  }
  expect(() => decodeRpcResponse({ __gloomRpcResponse: 2, ok: true, value: 42 })).toThrow("Unsupported desktop response");
  expect(() => decodeRpcResponse(encodeRpcValue(new Map([["symbol", 1]])))).toThrow("Invalid desktop response");
});

test("quote evidence survives JSON without changing how a window handles the original message", async () => {
  const fallback = "No quote provider available for ABC";
  const failures = [
    noProviderError(fallback, { notFound: true }, "ABC"),
    noProviderError(fallback, { notFound: true, reason: "Unknown symbol ABC." }, "ABC"),
    new DataServiceUnreachableError(new Error("offline")),
    new OperationTimeoutError("deadline"),
    noProviderError(fallback, { failure: markAskedTwice(sourceDidNotAnswer("TIMEOUT")) }, "ABC"),
    noProviderError(fallback, { failure: markAskedTwice(sourceDidNotAnswer("upstream")) }, "ABC"),
    noProviderError(fallback, {}, "ABC"),
    ...[undefined, 12500].map(ms => noProviderError(fallback, { failure: new ApiRequestError("limited", 429, ms) }, "ABC")),
  ];
  const readers = [
    isTransientSourceFailure, isSourceFailure, isNoSourceAnswer, isNoDataAnswer, isUnservedWithoutReason,
    isTransientServiceFailure, shouldLogProviderError, isRateLimited, isTransientFailure, errorStatus, answeredNotFound, rateLimitHint,
  ];
  for (const failure of failures) {
    const receive = (error: Error) => requestThroughRpc(() => { throw error; }, "getQuote").catch((cause: unknown) => cause);
    const plain = await receive(new Error(failure.message));
    const received = await receive(failure);
    expect(received.constructor).toBe(Error);
    expect(received.message).toBe(failure.message);
    expect(quoteFailureEvidence(plain)).toBeUndefined();
    expect(quoteFailureEvidence(received)).toBeDefined();
    expect(quoteFailureEvidence(received)).toEqual(quoteFailureEvidence(failure));
    expect(readers.map(read => read(received))).toEqual(readers.map(read => read(plain)));
  }
});

test("the requested listing's fallback travels to the window while alerts retain the alternate quote locally", async () => {
  const miss = new OtherListingMiss("another listing", createTestQuote({ exchangeName: "NYSE" }));
  expect(isQuoteProviderFallback(miss, "AAPL")).toBe(false);
  expect(quoteFailureEvidence(miss)).toBeUndefined();
  const note = {};
  noteProviderMiss(note, miss);
  const failure = noProviderError("No quote provider available for AAPL", note, "AAPL");
  expect(failure.cause).toBe(miss);
  expect(isQuoteProviderFallback(failure, "AAPL")).toBe(true);
  expect(isQuoteProviderFallback(failure, "MSFT")).toBe(false);
  const evidence = { kind: "empty", symbol: "AAPL" };
  const received = await requestThroughRpc(() => { throw failure; }, "getQuote").catch(error => error);
  expect(quoteFailureEvidence(received)).toEqual(evidence);
  expect(received.cause).toBeUndefined();
  const [row] = await requestThroughRpc(() => [{ quote: null, error: failure }], "getQuotesBatch");
  expect(quoteBatchFailure(row)).toEqual({ message: failure.message, evidence });
});

test("malformed quote evidence is rejected on errors and successful batches", () => {
  const response = { __gloomRpcResponse: 1, ok: false };
  const batch = { ...response, ok: true, value: [{ error: "x" }] };
  for (const evidence of [
    null, [], {}, "offline", { kind: "other" }, { kind: "request", failure: "blah" }, { kind: "empty", symbol: "" },
    { kind: "limited", retryAfterMs: -1 }, { kind: "limited", retryAfterMs: Infinity }, { kind: "limited", retryAfterMs: "13" },
    { kind: "not-found", retryAfterMs: 5 },
  ]) {
    expect(() => decodeRpcResponse({ ...response, error: { kind: "quote", message: "x", evidence } })).toThrow("Invalid desktop response");
    expect(() => decodeRpcResponse({ ...batch, quoteFailures: [{ message: "x", evidence }] })).toThrow("Invalid desktop response");
  }
  for (const quoteFailures of [{}, [], [false], [{ message: "different", evidence: { kind: "limited" } }]]) {
    expect(() => decodeRpcResponse({ ...batch, quoteFailures })).toThrow("Invalid desktop response");
  }
});

test("a batch keeps typed row failures separate from identical provider text", async () => {
  const error = noProviderError("fallback", { failure: new ApiRequestError("limited", 429, 12500) }, "ABC");
  const rows = await requestThroughRpc(() => [{ error }, { error: error.message }], "getQuotesBatch");
  expect(rows).toEqual(JSON.parse(JSON.stringify([{ error }, { error: error.message }])));
  expect(quoteBatchFailure(rows[0])).toEqual({ message: error.message, evidence: { kind: "limited", retryAfterMs: 12500 } });
  expect(quoteBatchFailure(rows[1])).toBeUndefined();
});

test("the router's follow-ups and refused batch rows reach the quote and snapshot stores", async () => {
  const failures = {
    AAPLL: createProviderMiss("NOT_FOUND", undefined, { notFound: true }),
    WORD: createProviderMiss("NOT_FOUND", "Unknown symbol WORD.", { notFound: true }),
    NOTE: createProviderMiss("NOT_FOUND", "Try the front-month future.", { notFound: true }),
    TEXT: createProviderMiss("NO_DATA", "Unknown symbol TEXT."),
    NONE: createProviderMiss(),
    MSFT: markAskedTwice(sourceDidNotAnswer("failed")),
    LATE: new OperationTimeoutError("deadline"),
    DOWN: new DataServiceUnreachableError(new Error("offline")),
    NVDA: new ApiRequestError("limited", 429, 12500),
    WAIT: new ApiRequestError("limited", 429),
  };
  const instruments = Object.keys(failures).map(symbol => ({ symbol, exchange: "" }));
  const failure = (symbol: string) => failures[symbol as keyof typeof failures];
  const asked: string[] = [];
  const router = new AssetDataRouter(createTestDataProvider({
    getQuote: async symbol => { asked.push(symbol); throw failure(symbol); },
    getTickerFinancials: async symbol => { throw failure(symbol); },
    getQuotesBatch: async targets => targets.map(target => ({ target, quote: null, error: failure(target.symbol) })),
  }));
  const operations = assetDataProvider(router).operations;
  const read = (operation: string, input: unknown) => requestThroughRpc(() => operations[operation]!.handler!(input, {}), operation);
  const coordinator = new MarketDataCoordinator(createTestDataProvider({
    getQuote: (ticker, exchange, context) => read("getQuote", { ticker, exchange, context }),
    getTickerFinancials: (ticker, exchange, context) => read("getTickerFinancials", { ticker, exchange, context }),
    getQuotesBatch: (targets, options) => read("getQuotesBatch", { targets, options }),
    getTickerFinancialsBatch: (targets, options) => read("getTickerFinancialsBatch", { targets, options }),
  }));
  try {
    const batch = await coordinator.loadQuotesBatch(instruments);
    expect(asked.sort()).toEqual(instruments.slice(0, -2).map(item => item.symbol).sort());
    expect(batch.map(entry => quoteFailureKind(entry.error!))).toEqual([
      "unknown-symbol", "unknown-symbol", "provider", "provider", "empty", "UPSTREAM_ERROR", "TIMEOUT", "offline", "provider", "provider",
    ]);
    const snapshots = await coordinator.loadSnapshotsBatch(instruments);
    expect(snapshots.map(entry => snapshotFailureKind(entry.error!))).toEqual([
      undefined, undefined, undefined, undefined, undefined, "UPSTREAM_ERROR", "TIMEOUT", "offline", undefined, undefined,
    ]);
    for (const [index, instrument] of instruments.entries()) {
      const single = await coordinator.loadQuote(instrument, { forceRefresh: true });
      expect(single.error).toEqual(batch[index]!.error);
      expect(quoteFailureKind(single.error!)).toBe(quoteFailureKind(batch[index]!.error!));
      const cause = failure(instrument.symbol);
      const hint = cause instanceof ApiRequestError && cause.status === 429 ? { retryAfterMs: cause.retryAfterMs } : undefined;
      for (const entry of [single, batch[index]!, snapshots[index]!]) expect(entryRateLimit(entry.error!)).toEqual(hint);
    }
  } finally {
    coordinator.destroy();
  }
});

function retentionFixture(): { retention: HistoryRetention; candidate: HistoryRecoveryCandidate } {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const retention: HistoryRetention = { version: 1, source: "gloom", symbol: "BTC-USD", exchange: "CCC", interval: "15min",
    requestedStart: now - 90 * 86_400_000, requestedEnd: now, observedAt: now, availableStart: now - 60 * 86_400_000 };
  return { retention, candidate: { sourceKey: "provider:cloud-test", retention, request: {
    symbol: "BTC-USD", exchange: "CCC", entityKey: "contract:11", brokerId: "ibkr", brokerInstanceId: "work",
    interval: "15min", requestedStart: retention.requestedStart, requestedEnd: retention.requestedEnd,
  } } };
}

test("scoped history failure survives the actual desktop JSON transport with frozen outcomes", async () => {
  const { retention, candidate } = retentionFixture();
  const source = new HistoryRetentionError(retention, { candidates: [candidate], outcomes: [
    { sourceKey: "provider:cloud-test", outcome: "retention" }, { sourceKey: "broker:ibkr:work", outcome: "timeout" },
    { sourceKey: "provider:limited", outcome: "rate-limit", status: 429 },
  ] });
  const failure = await requestThroughRpc(() => { throw source; }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(HistoryRetentionError);
  expect(failure.candidates).toEqual(source.candidates);
  expect(failure.outcomes).toEqual(source.outcomes);
  expect(Object.isFrozen(failure.candidates[0].retention)).toBe(true);
  expect(Object.isFrozen(failure.outcomes)).toBe(true);
  // A raw Cloud failure can also cross a bridge before outer routing binds it.
  expect(await requestThroughRpc(() => { throw new HistoryRetentionError(retention); }).catch((error: unknown) => error)).toBeInstanceOf(HistoryRetentionError);
});

test("malformed desktop retention source, bounds, interval or candidate scope is rejected", () => {
  const { retention, candidate } = retentionFixture();
  const base = { kind: "history-retention", retention, candidates: [candidate], outcomes: [{ sourceKey: candidate.sourceKey, outcome: "retention" }] };
  for (const mutate of [
    (value: any) => { value.retention.source = "arbitrary-url"; },
    (value: any) => { value.retention.interval = "unknown"; },
    (value: any) => { value.retention.interval = "2min"; },
    (value: any) => { value.retention.availableStart += 1000; },
    (value: any) => { value.retention.requestedStart = value.retention.availableStart; },
    (value: any) => { value.retention.observedAt += 60_000; },
    (value: any) => { value.retention.observedAt -= 300_001; },
    (value: any) => { value.candidates[0].request.symbol = "OTHER"; },
    (value: any) => { value.candidates[0].request.symbol = "OTHER"; value.candidates[0].retention.symbol = "OTHER"; },
    (value: any) => { value.candidates[0].sourceKey = "broker:ibkr:work"; },
    (value: any) => { value.outcomes[0].outcome = "rate-limit"; },
  ]) {
    const value = JSON.parse(JSON.stringify(base)); mutate(value);
    expect(() => decodeRpcResponse({ __gloomRpcResponse: 1, ok: false, error: value })).toThrow("Invalid desktop response");
  }
});
