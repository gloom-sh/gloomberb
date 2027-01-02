import { apiClient, type CloudEquityDiagnosticMode, type CloudEquityDiagnosticResponse } from "../../../../api-client";
import { pause } from "../../../../api-client/request";
import { signalWithTimeout } from "../../../../utils/async-deadline";

type Read = (mode: CloudEquityDiagnosticMode, signal: AbortSignal) => ReturnType<typeof apiClient.getCloudEquityDiagnostic>;

async function poll(read: Read, mode: CloudEquityDiagnosticMode, signal: AbortSignal) {
  let result = await read(mode, signal);
  while (result.status === "generating") {
    const wait = Number.isFinite(result.retryAfterMs) ? Math.max(250, result.retryAfterMs) : 2_000;
    await pause(wait, signal);
    result = await read("cache-first", signal);
  }
  return result;
}

interface Flight {
  controller: AbortController;
  readers: number;
  promise: Promise<CloudEquityDiagnosticResponse>;
}

/** A pane and the same listing in Ticker Research can wait on one generation. Never store
 * completed reports or refusals, or let a poll outlive its last reader. */
const pending = new Map<string, Flight>();

export function requestDiagnostic(
  scope: string, symbol: string, exchange: string, mode: CloudEquityDiagnosticMode,
  read: Read = (next, signal) => apiClient.getCloudEquityDiagnostic(symbol, exchange || undefined, next, signal),
) {
  const key = JSON.stringify([scope, symbol, exchange, mode]);
  let flight = pending.get(key);
  if (!flight) {
    const controller = new AbortController();
    const promise = poll(read, mode, signalWithTimeout(controller.signal, 120_000)).finally(() => {
      if (pending.get(key)?.controller === controller) pending.delete(key);
    });
    flight = { controller, readers: 0, promise };
    pending.set(key, flight);
  }
  const shared = flight;
  shared.readers++;
  return {
    promise: shared.promise,
    release() {
      if (--shared.readers === 0 && pending.get(key) === shared) {
        pending.delete(key);
        shared.controller.abort();
      }
    },
  };
}
