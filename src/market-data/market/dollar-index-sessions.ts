import { zonedDateTimeParts, zonedWallClockToUtcMs } from "../../utils/zoned-date-time";

const ZONE = "America/New_York";
const DAY = 86_400_000;
const MINUTE = 60_000;
export const DOLLAR_INDEX_SYMBOL = "DX-Y.NYB";

function isDate(stamp: number, month: number, day: number): boolean {
  const date = new Date(stamp);
  return date.getUTCMonth() + 1 === month && date.getUTCDate() === day;
}

function fixedHoliday(stamp: number): boolean {
  return isDate(stamp, 12, 25) || isDate(stamp, 1, 1);
}

function possibleObservedHoliday(stamp: number): boolean {
  const weekday = new Date(stamp).getUTCDay();
  return (weekday === 5 && fixedHoliday(stamp + DAY)) || (weekday === 1 && fixedHoliday(stamp - DAY));
}

interface DollarIndexFeedWindow {
  start: number;
  expectedStart: number;
  sessionOpen: number;
  end: number | null;
  finalPrintFrom: number;
}

/** The latest publication window for the cash index, with the next day's evening prints grouped into its chart. */
export function dollarIndexFeedWindow(now: number): DollarIndexFeedWindow {
  const { year, month, day } = zonedDateTimeParts(now, ZONE);
  const localDay = Date.UTC(year, month - 1, day);
  const at = (dayStamp: number, hour: number, minute: number) => {
    const date = new Date(dayStamp);
    return zonedWallClockToUtcMs(ZONE, date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), hour, minute, 0);
  };
  for (let stamp = localDay + DAY; ; stamp -= DAY) {
    const date = new Date(stamp);
    const weekday = date.getUTCDay();
    if (weekday === 0 || weekday === 6 || fixedHoliday(stamp)) continue;
    const dateOfMonth = date.getUTCDate();
    const november = date.getUTCMonth() === 10;
    const thanksgiving = november && weekday === 4 && dateOfMonth >= 22 && dateOfMonth <= 28;
    const blackFriday = november && weekday === 5 && dateOfMonth >= 23 && dateOfMonth <= 29;
    const christmasEve = isDate(stamp, 12, 24);
    const priorDay = stamp - DAY;
    const holidayReopening = fixedHoliday(priorDay) || possibleObservedHoliday(priorDay);
    const sessionOpen = blackFriday ? at(stamp, 9, 30) : weekday === 1 ? at(priorDay, 18, 0) : at(priorDay, 19, 45);
    if (sessionOpen > now) continue;

    // Thanksgiving has only the evening window. Christmas Eve resumes at 09:30 after the same overnight pause.
    const daytimeOpen = christmasEve ? at(stamp, 9, 30) : null;
    const overnightOnly = thanksgiving || (daytimeOpen != null && now < daytimeOpen);
    const start = daytimeOpen != null && !overnightOnly ? daytimeOpen : sessionOpen;
    // Sunday has printed from both 18:00 and 19:00. Allow the later start before calling a missing opening print stale.
    const expectedStart = weekday === 1 && start === sessionOpen ? start + 60 * MINUTE : start;
    // The 13:00 bar is the last one on the short daytime schedule. Black Friday is verified at five-minute resolution.
    const end = overnightOnly ? at(stamp, 0, 0)
      : blackFriday ? at(stamp, 13, 5) : christmasEve ? at(stamp, 13, 1)
        : weekday === 5 ? at(stamp, 17, 0) : at(stamp, 18, 5);
    // The year-end close can be stamped at 18:00 even when the usual window ends at 18:05.
    const finalPrintFrom = end - (isDate(stamp, 12, 31) ? 10 : 5) * MINUTE;
    const confirmed = !possibleObservedHoliday(stamp) && !holidayReopening;
    return { start, expectedStart, sessionOpen, end: confirmed ? end : null, finalPrintFrom };
  }
}
