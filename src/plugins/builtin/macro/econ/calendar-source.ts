import { apiClient, type CloudEconEventPayload } from "../../../../api-client";
import { ApiRequestError, isPermanentClientError } from "../../../../api-client/errors";
import { withFedUpperBound, withPercentUnits } from "./figures";
import type { EconEvent } from "./types";

function toEconEvent(event: CloudEconEventPayload): EconEvent {
  return {
    ...event,
    date: new Date(event.date),
  };
}

/** The calendar's rows as the app reads them: a percent indicator's figures in percent on every row, the Fed's decision as the upper bound of its range. */
function readableRows(events: readonly CloudEconEventPayload[]): EconEvent[] {
  return withPercentUnits(withFedUpperBound(events.map(toEconEvent)));
}

/** The calendar, a percent indicator's figures in percent on every row (`withPercentUnits`). */
export async function fetchEconCalendar(): Promise<EconEvent[]> {
  return readableRows(await apiClient.getCloudEconomicCalendar());
}

/** The stored calendar from a day, or why it was not read so the caller reads the current calendar instead. */
export type EconCalendarFrom =
  | {
    events: EconEvent[];
    /** The first UTC day the stored calendar holds; null when it holds nothing. */
    storedFrom: string | null;
    /** The first UTC day any read lists (the stored calendar's, or the furthest back it reaches); null from an older server. */
    listedFrom: string | null;
    /** The last UTC day the calendar lists releases for; null from a server that does not say. */
    listedThrough: string | null;
  }
  | {
    events: null;
    /** Null from a server that keeps no past events (404); otherwise what went wrong (no network, a server error). */
    failure: string | null;
  };

/** The calendar from a UTC day, with the past events the stored calendar holds. */
export async function fetchEconCalendarFrom(from: string): Promise<EconCalendarFrom> {
  try {
    const payload = await apiClient.getCloudEconomicCalendarFrom(from);
    if (!payload || !Array.isArray(payload.events) || !(payload.storedFrom === null || /^\d{4}-\d{2}-\d{2}$/.test(String(payload.storedFrom)))) {
      return { events: null, failure: "the server returned an unreadable calendar" };
    }
    return {
      events: readableRows(payload.events),
      storedFrom: payload.storedFrom,
      listedFrom: typeof payload.listedFrom === "string" && /^\d{4}-\d{2}-\d{2}$/.test(payload.listedFrom) ? payload.listedFrom : null,
      listedThrough: typeof payload.listedThrough === "string" && /^\d{4}-\d{2}-\d{2}$/.test(payload.listedThrough) ? payload.listedThrough : null,
    };
  } catch (error) {
    if (error instanceof ApiRequestError && error.status === 404) return { events: null, failure: null };
    if (isPermanentClientError(error)) throw error;
    return { events: null, failure: error instanceof ApiRequestError && error.status ? `server error ${error.status}` : "the server could not be reached" };
  }
}
