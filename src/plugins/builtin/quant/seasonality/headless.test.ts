import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { HeadlessPaneContext } from "../../../../types/headless";
import type { PricePoint } from "../../../../types/financials";
import { createTestDataProvider, createTestQuote } from "../../../../test-support/data-provider";
import { seasonalityHeadless } from "./headless";
import { withEarlierMonthsFromDaily } from "./model";

afterEach(() => setSystemTime());

// Saturday 5 Dec 2026: the source's monthly series holds December 2026 alone, its daily one two years of sessions.
const READ_AT = Date.parse("2026-12-05T12:00:00Z");
/** Each month's sessions close at one level, two percent above the month before's (December 2024 is month 0). */
const level = (date: Date) => 100 * 1.02 ** ((date.getUTCFullYear() - 2024) * 12 + date.getUTCMonth() - 11);
const sessions: PricePoint[] = [];
for (let time = Date.parse("2024-12-02T08:00:00Z"); time <= Date.parse("2026-12-04T08:00:00Z"); time += 86_400_000) {
  const date = new Date(time);
  if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) sessions.push({ date, close: level(date) });
}
const december = { date: new Date("2026-12-01T00:00:00Z"), close: level(new Date("2026-12-04T08:00:00Z")) };
/** The same closes as weeks dated by their Monday, each holding the week's last close. */
const weeks = sessions.filter((point) => point.date.getUTCDay() === 1).map((monday) => ({ date: monday.date,
  close: sessions.filter((point) => point.date >= monday.date && point.date.getTime() < monday.date.getTime() + 5 * 86_400_000).at(-1)!.close }));

/**
 * SEAS from a source that answers the five-year daily read with `daily` and does not say what cadence it served
 * (so the host takes it as the one asked for), and the read for the sessions that date the running month with `recent`.
 */
const load = (symbol: string, daily: PricePoint[], recent = sessions.slice(-22)) => seasonalityHeadless.load({ rawArgument: symbol, argument: symbol, symbols: [symbol], options: {} }, {
  signal: new AbortController().signal,
  config: {} as HeadlessPaneContext["config"],
  apiClient: {} as HeadlessPaneContext["apiClient"],
  marketData: createTestDataProvider({
    getQuote: async () => createTestQuote({ symbol, currency: "HKD" }),
    getPriceHistoryForResolution: async (_symbol, _exchange, range, resolution) => resolution === "1mo" ? [december]
      : range === "1M" ? recent : daily,
  }),
});

test("a monthly series cut short takes its earlier months from daily closes, and only from daily ones", async () => {
  setSystemTime(new Date(READ_AT));
  const filled = await load("HSTECH", sessions);
  expect(filled.complete).toBe(true);
  const returns = filled.sections.find((section) => section.title === "Monthly returns")!.rows!;
  // Every month from January 2025 is its last close against the month before's; December 2024 has no month before it.
  expect(returns.map((row) => row.year)).toEqual([2026, 2025]);
  for (const row of returns) {
    for (let month = 0; month < 12; month += 1) expect(row[`m${month}`] as number).toBeCloseTo(0.02, 10);
  }
  expect(filled.sections.find((section) => section.title === "By month")!.rows![0]).toMatchObject({ month: "Jan", count: 2 });

  // Weeks dated by their Monday would file a week's close under the month it started in (a week opening on
  // 30 Nov would close November at 4 Dec's level): they fill nothing, and one monthly close is no report.
  expect(withEarlierMonthsFromDaily([december], weeks, { symbol: "HSTECH" })).toEqual([december]);
  expect(withEarlierMonthsFromDaily([december], sessions, { symbol: "HSTECH" })).toHaveLength(25);
  expect(await load("HSCEI", weeks)).toMatchObject({ sections: [], complete: false, unavailableSymbols: ["HSCEI"],
    errors: ["HSCEI has 1 monthly close on record, too few for a month's return"] });
});

test("a report with no month's return to compute exits incomplete instead of printing a grid of dashes", async () => {
  setSystemTime(new Date(READ_AT));
  // No daily closes at all, so nothing before the one monthly bar to measure it against.
  expect(await load("HSCI", [], [])).toMatchObject({ sections: [], complete: false, unavailableSymbols: ["HSCI"],
    errors: ["HSCI has 1 monthly close on record, too few for a month's return"] });
});
