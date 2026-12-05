// Published TMX (TSX, TSXV) and CSE equity closures (weekend dates omitted), not a holiday-rule engine.
// Source: https://www.tsx.com/trading/calendars-and-trading-hours/calendar
const CA_CLOSURES: Record<number, readonly string[]> = {
  2026: ["01-01", "02-16", "04-03", "05-18", "07-01", "08-03", "09-07", "10-12", "12-25", "12-28"],
  2027: ["01-01", "02-15", "03-26", "05-24", "07-01", "08-02", "09-06", "10-11", "12-27", "12-28"],
};

// Christmas Eve closes at 13:00 ET on TSX, TSXV, and CSE.
const CA_EARLY_CLOSE = 13 * 60;
const CA_EARLY_CLOSES: Record<number, readonly string[]> = {
  2026: ["12-24"],
  2027: ["12-24"],
};

/** True only for a published full-day closure; unpublished years are unknown, not open. */
export function isPublishedCaClosure(date: string): boolean {
  return CA_CLOSURES[Number(date.slice(0, 4))]?.includes(date.slice(5)) ?? false;
}

/** True when the closures of that year are published. */
export function hasPublishedCaCalendar(year: number): boolean {
  return CA_CLOSURES[year] !== undefined;
}

/** Local regular close minute on published Canadian half-days; undefined on any other day. */
export function publishedCaEarlyClose(date: string): number | undefined {
  return CA_EARLY_CLOSES[Number(date.slice(0, 4))]?.includes(date.slice(5)) ? CA_EARLY_CLOSE : undefined;
}
