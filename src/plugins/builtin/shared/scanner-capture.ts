import { CloudOffError, isCloudOff } from "../../../api-client/cloud-switch";
import { createContext } from "react";
import type { apiClient, ScannerFeedEvent, ScannerKind } from "../../../api-client";
import { venueSessionNow } from "../../../market-data/market/venue-session";

// The panes that read a scanner feed, and the shot capture that reads it for them.

export const HILO_PANE_ID = "scanner-hilo";
export const FLOW_PANE_ID = "scanner-flow";
/** SCAN, the user's own live scan; it polls Gloom Cloud rather than reading a shared feed. */
export const LIVE_SCAN_PANE_ID = "scanner-live";
export const LIVE_SCAN_TEMPLATE_ID = "scanner-live-pane";
/** The panes that read a scanner feed, by the scanner each one reads. */
export const SCANNER_PANE_KINDS: Readonly<Record<string, ScannerKind>> = { [HILO_PANE_ID]: "hilo", [FLOW_PANE_ID]: "flow" };

export type ScannerClient = Pick<typeof apiClient, "subscribeScanner">;

/**
 * Whether US equities are shut at `now` by the exchange calendar: a weekend, a holiday, or the night
 * between the 20:00 New York close of after-hours and the 04:00 pre-market.
 */
export function usScannerSessionClosed(now: number): boolean {
  const phase = venueSessionNow("NYSE", now)?.phase;
  return phase === "closed" || phase === "holiday";
}
/** Where a scanner pane gets its feed; absent, the shared cloud socket. */
export const ScannerClientContext = createContext<ScannerClient | null>(null);

/** What one scanner answered a capture: its first usable payload, or the server's refusal. */
export type ScannerCapture = readonly [scanner: ScannerKind, event: ScannerFeedEvent];

/** A captured pane has the one answer the capture process read with its own session. */
export function createSnapshotScannerClient(captures: readonly ScannerCapture[]): ScannerClient {
  const answers = new Map(captures);
  return {
    subscribeScanner(scanner, listener) {
      const answer = answers.get(scanner);
      if (answer) listener(answer);
      return () => {};
    },
  };
}

// An idle scanner has to win the lock and seed its universe before it reports, which takes several seconds.
export const SCANNER_SNAPSHOT_TIMEOUT_MS = 30_000;

const SCANNER_LABELS: Record<ScannerKind, string> = {
  hilo: "Highs and lows",
  flow: "Options flow",
};

/** Resolves on the first live or closed payload, or on the server's refusal. */
export function captureScannerEvent(
  client: ScannerClient,
  scanner: ScannerKind,
  signal: AbortSignal,
  timeoutMs = SCANNER_SNAPSHOT_TIMEOUT_MS,
  { acceptStarting = false, closed = false }: { acceptStarting?: boolean; closed?: boolean } = {},
): Promise<ScannerFeedEvent> {
  const label = SCANNER_LABELS[scanner];
  if (isCloudOff()) return Promise.reject(new CloudOffError());
  return new Promise((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    let degraded: ScannerFeedEvent | null = null;
    let starting: ScannerFeedEvent | null = null;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      unsubscribe?.();
      callback();
    };
    const onAbort = () => finish(() => reject(signal.reason instanceof Error
      ? signal.reason
      : new Error(`${label} snapshot aborted`)));
    const timer = setTimeout(() => finish(() => {
      const latest = degraded ?? starting;
      if (latest) resolve(latest);
      else reject(new Error(`${label} snapshot timed out`));
    }), timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });
    unsubscribe = client.subscribeScanner(scanner, (event: ScannerFeedEvent) => {
      if (event.type === "denied" || closed) {
        finish(() => resolve(event));
        return;
      }
      if (event.payload.status === "starting") {
        if (acceptStarting) starting = event;
        return;
      }
      if (event.payload.status === "degraded") {
        degraded = event;
        return;
      }
      finish(() => resolve(event));
    });
    if (settled) unsubscribe();
  });
}

