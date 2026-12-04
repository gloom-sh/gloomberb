import type { TelemetryConfig } from "../types/config";

/** The telemetry switches as the running app has them. */
let reported: { telemetry?: TelemetryConfig } | null = null;

export function reportTelemetryConfig(telemetry: TelemetryConfig | undefined): void {
  reported = { telemetry };
}

/** The switches the app last reported, or the config read at launch until it has. */
export function currentTelemetryConfig(
  launch: { telemetry?: TelemetryConfig } | null | undefined,
): { telemetry?: TelemetryConfig } | null | undefined {
  return reported ?? launch;
}
