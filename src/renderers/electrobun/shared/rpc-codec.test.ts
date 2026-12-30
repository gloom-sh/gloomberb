import { expect, test } from "bun:test";
import { ApiRequestError } from "../../../api-client/errors";
import { HistoryRetentionError, type HistoryRecoveryCandidate, type HistoryRetention } from "../../../sources/history-retention";
import { ProviderBusyError } from "../../../sources/provider-errors";
import { assetDataProvider } from "../../../capabilities/factories";
import { searchByReply } from "../../../capabilities/search-reply";
import { AssetDataRouter } from "../../../sources/provider-router";
import { attachTestRegistry, brokerInstance, setBrokerInstances } from "../../../sources/provider-router/test-support";
import { createTestDataProvider } from "../../../test-support/data-provider";
import { createRpcLoopback } from "../../../test-support/rpc-loopback";
import { decodeRpcResponse, decodeRpcValue, encodeRpcResponse, encodeRpcValue } from "./rpc-codec";

function requestThroughRpc(load: () => unknown | Promise<unknown>): Promise<any> {
  const request = createRpcLoopback(() => encodeRpcResponse(load));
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
