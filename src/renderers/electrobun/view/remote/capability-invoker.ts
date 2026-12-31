import type { MarketDataRequestContext } from "../../../../types/data-provider";
import { withDeadline } from "../../../../utils/async-deadline";
import { logFailure } from "../../../../utils/log-failure";

type CapabilityRequest = <T>(method: string, payload: unknown) => Promise<T>;
let nextCapabilityInvocationId = 1;

export function createCapabilityInvoker(options: {
  request: CapabilityRequest;
  shouldApplyDeadline(capabilityId: string): boolean;
  timeoutMs: number;
}) {
  const inFlightRequests = new Map<string, Promise<unknown>>();

  return function invoke<T>(
    capabilityId: string,
    operationId: string,
    payload: unknown,
    invokeOptions: { signal?: AbortSignal } = {},
  ): Promise<T> {
    invokeOptions.signal?.throwIfAborted();
    const key = JSON.stringify({ capabilityId, operationId, payload });
    // An isolated picker search belongs to this visit even when its text repeats.
    const context = (payload as { context?: MarketDataRequestContext } | null)?.context;
    const shared = !invokeOptions.signal && !context?.noFallback && !context?.isolated;
    const inFlight = shared ? inFlightRequests.get(key) : undefined;
    if (inFlight) return inFlight as Promise<T>;

    const invocationId = `view:${nextCapabilityInvocationId++}`;
    const request = options.request<T>("capability.invoke", {
      capabilityId,
      operationId,
      payload,
      invocationId,
    });
    const cancel = () => {
      void options.request<null>("capability.cancel", { invocationId }).catch(logFailure("desktop-capabilities", "Could not cancel a capability call"));
    };
    invokeOptions.signal?.addEventListener("abort", cancel, { once: true });
    if (invokeOptions.signal?.aborted) cancel();
    void request.finally(() => invokeOptions.signal?.removeEventListener("abort", cancel)).catch(() => {
      // Intentional ignore: the caller receives this request's rejection; this chain only removes the abort listener.
    });

    const boundedRequest = options.shouldApplyDeadline(capabilityId)
      ? withDeadline(
        request,
        options.timeoutMs,
        `Asset data request timed out after ${options.timeoutMs}ms`,
      )
      : request;
    if (shared) {
      inFlightRequests.set(key, boundedRequest);
      void request.finally(() => {
        if (inFlightRequests.get(key) === boundedRequest) {
          inFlightRequests.delete(key);
        }
      }).catch(() => {
        // Intentional ignore: the returned bounded request owns error delivery to the caller.
      });
    }
    return boundedRequest;
  };
}
