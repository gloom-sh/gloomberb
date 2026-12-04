import { reportCrash } from "../telemetry/crash-reports";
import { debugLog } from "./debug-log";
import { RpcTimeoutError } from "./rpc-timeout-error";

const log = debugLog.createLogger("desktop-rpc");

/** Starts a desktop bridge call nobody awaits without leaving its rejection unhandled. */
export function fireAndForget(request: Promise<unknown> | undefined, label: string, onFailure?: () => void): void {
  request?.catch((error: unknown) => {
    onFailure?.();
    if (!(error instanceof RpcTimeoutError)) throw error;
    log.warn(`${label} did not complete: ${error.report}`);
    reportCrash(error, { kind: "unhandled-rejection" });
  });
}
