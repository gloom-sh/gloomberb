import type { EarningsCalendarPayload, EarningsCalendarQuery } from "../../../../../api-client/earnings";
import type { EarningsEvent } from "../../../../../types/data-provider";
import { logFailure } from "../../../../../utils/log-failure";
import { SAME_REPORT_DAYS } from "../../../shared/earnings-calendar";
import { addDays, boardReport, boardReportKind, fallbackReport, namedReports, type Ownership } from "../board-model";

const eventDay = (event: EarningsEvent) => event.earningsDate.toISOString().slice(0, 10);

/** Named boards need the competing dates on either side of the visible range before choosing a report. */
export async function loadBoardReports<T extends { payload: EarningsCalendarPayload }>({
  query, today, owned, readStored, readEvents, openEnded = false,
}: {
  query: EarningsCalendarQuery;
  today: string;
  owned: ReadonlyMap<string, Ownership>;
  readStored: (query: EarningsCalendarQuery) => Promise<T>;
  readEvents?: () => Promise<EarningsEvent[]>;
  openEnded?: boolean;
}) {
  const window = readEvents
    ? { ...query, from: addDays(query.from, -SAME_REPORT_DAYS), to: addDays(query.to, SAME_REPORT_DAYS) }
    : query;
  const [cloud, fallback] = await Promise.allSettled([readStored(window), readEvents?.() ?? Promise.resolve([])]);
  if (cloud.status === "rejected" && (!readEvents || fallback.status === "rejected")) throw cloud.reason;
  const stored = cloud.status === "fulfilled" ? cloud.value.payload.reports.map((row) => boardReport(row, owned)) : [];
  if (!readEvents) return { cloud, reports: stored.filter((row) => boardReportKind(row, today)), extra: [] };

  const available = fallback.status === "fulfilled" ? fallback.value : [];
  const events = openEnded ? available : available.filter((event) => eventDay(event) >= window.from && eventDay(event) <= window.to);
  // A ticker's last result or next report may be outside the default horizon. Include its competing dates too.
  if (openEnded) {
    async function outside(rows: EarningsEvent[], before: boolean) {
      if (!rows.length) return [];
      const dates = rows.map(eventDay).sort();
      const result = await readStored({
        ...window, symbols: [...new Set(rows.map((event) => event.symbol))],
        from: before ? addDays(dates[0]!, -SAME_REPORT_DAYS) : addDays(window.to, 1),
        to: before ? addDays(window.from, -1) : addDays(dates.at(-1)!, SAME_REPORT_DAYS),
      }).catch(logFailure("earnings", "Read reports outside the default range failed", null));
      return result?.payload.reports ?? [];
    }
    const [past, future] = await Promise.all([
      outside(events.filter((event) => eventDay(event) < query.from), true),
      outside(events.filter((event) => eventDay(event) > query.to), false),
    ]);
    for (const row of [...past, ...future]) stored.push(boardReport(row, owned));
  }
  const { reports, uncovered } = namedReports(stored, events, today, {
    from: query.from, to: query.to, includeOutsideEvents: openEnded,
  });
  return { cloud, reports, extra: uncovered.map((event) => fallbackReport(event, owned, today)) };
}
