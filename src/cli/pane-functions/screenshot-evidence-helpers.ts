import { useRemoteUiNode } from "../../remote/semantic-tree";
import type { TickerFinancials } from "../../types/financials";
import { isNonNegativeInt, isRecord, isStringArray } from "../../utils/guards";
import type { DesktopPaneShotPayload } from "../desktop-pane-shot";

/** Publishes a pane's `chart-data` semantic node with standard `kind`/`version`/`complete`/`ready` envelope. */
export function useChartDataEvidence(
  kind: string,
  label: string,
  getFields: () => ({ complete: boolean; ready?: boolean; plottedValueCount: number } & Record<string, unknown>),
  enabled = true,
): void {
  useRemoteUiNode(enabled ? {
    role: "chart-data",
    label,
    getMetadata: () => {
      const fields = getFields();
      return { kind, version: 1, ready: fields.complete, ...fields };
    },
  } : null);
}

/** Validates the shared `kind`, `version === 1`, `complete === true`, and non-negative integer `plottedValueCount` envelope. */
export function readCompleteEvidenceEnvelope(value: unknown, kind: string): Record<string, unknown> | null {
  if (!isRecord(value) || value.kind !== kind || value.version !== 1 || value.complete !== true || !isNonNegativeInt(value.plottedValueCount)) {
    return null;
  }
  return value;
}

/** Validates a complete row-based evidence envelope whose `rowIds` match `plottedValueCount`. */
export function readRowEvidenceEnvelope(value: unknown, kind: string): (Record<string, unknown> & { rowIds: string[] }) | null {
  const record = readCompleteEvidenceEnvelope(value, kind);
  if (!record || !isStringArray(record.rowIds) || record.plottedValueCount !== record.rowIds.length) return null;
  return record as Record<string, unknown> & { rowIds: string[] };
}

/** Reads the captured pane instance settings from a desktop shot payload. */
export function capturedPaneSettings(payload: DesktopPaneShotPayload): Record<string, unknown> | undefined {
  return payload.config?.layout?.instances.find((entry) => entry.instanceId === payload.paneId)?.settings;
}

/** Lists the captured symbols carried by a desktop shot payload. */
export function capturedSymbols({ payload }: { payload: DesktopPaneShotPayload }): string[] {
  return payload.financials.map(([symbol]) => symbol);
}

/** Empty placeholder financials tuples for non-price panes that only need symbol identities. */
export function emptyTickerFinancials(symbols: readonly (string | null | undefined)[]): Array<[string, TickerFinancials]> {
  return symbols.filter((symbol): symbol is string => !!symbol).map((symbol) => [symbol, { annualStatements: [], quarterlyStatements: [], priceHistory: [] }]);
}

/** Runs an evidence validator, returning null when captured observations fail validation. */
export function tryEvidence<T>(validate: () => T | null): T | null {
  try {
    return validate();
  } catch {
    // Intentional ignore: invalid captured observations are rejected as evidence by returning null.
    return null;
  }
}
