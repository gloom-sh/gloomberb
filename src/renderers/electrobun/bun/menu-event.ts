import { recordOrNull } from "../../../utils/guards";

/** The `{ action, data }` of a native menu click. */
export function menuClickPayload(event: unknown): Record<string, unknown> | null {
  const eventRecord = recordOrNull(event);
  if (!eventRecord) return null;

  const wrappedPayload = recordOrNull(eventRecord.data);
  if (typeof wrappedPayload?.action === "string") {
    return wrappedPayload;
  }

  return typeof eventRecord.action === "string" ? eventRecord : null;
}
