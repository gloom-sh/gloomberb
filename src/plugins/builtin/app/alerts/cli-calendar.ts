import { ALERT_KINDS_TEXT } from "./cli-forms";
import { readerClockBeside } from "../../../../utils/utc-time";
import { fetchEconCalendarFrom } from "../../macro/econ/calendar-source";
import { dateKey, loadCalendar, type CountryFilter } from "../../macro/econ/calendar-model";
import { isAllDayEvent, type EconEvent } from "../../macro/econ/types";
import {
  calendarEventLabel,
  calendarNameWords,
  releaseRenameNote,
  type CalendarEventChoice,
  type ReleaseRename,
} from "./calendar-events";
import {
  eventDateUnavailableMessage,
  lookupScheduledDates,
  noUpcomingEventMessage,
  scheduledTargetKey,
  type ScheduledEventSources,
  type ScheduledEventTarget,
} from "./scheduled";
import { CALENDAR_EXAMPLES } from "./cli-add";

/** How far back a release is looked for: a monthly one is named in the calendar a month back before its next date is listed. */
const CALENDAR_LOOKBACK_DAYS = 40;

/**
 * The calendar a release is named from: the stored past five weeks and the
 * listing ahead, or the listing alone from a server that keeps no past.
 */
export async function loadAlertCalendar(now: number): Promise<readonly EconEvent[]> {
  const from = new Date(now - CALENDAR_LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);
  const stored = await fetchEconCalendarFrom(from);
  if (stored.events) return stored.events;
  return (await loadCalendar()).data;
}

const quoted = (text: string) => (/\s/.test(text) ? `"${text}"` : text);
const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });

/** "on Sat 2026-10-31 01:30 UTC", "on Mon 2026-10-26, all day": when a release is next listed. */
export function releaseWhen(event: EconEvent): string {
  const day = `on ${weekday.format(event.date)} ${dateKey(event.date)}`;
  if (isAllDayEvent(event)) return `${day}, all day`;
  // The print time in UTC, as the calendar lists it, and on the reader's clock beside it where that is not UTC.
  return event.timeNote ? day : `${day} ${event.date.toISOString().slice(11, 16)} UTC${readerClockBeside(event.date.getTime())}`;
}

/** The release an alert was added for, as `--json` gives it. */
export function releaseData(choice: CalendarEventChoice) {
  return {
    name: choice.name,
    country: choice.country,
    publisher: choice.publisher,
    impact: choice.impact,
    next: choice.next ? { at: choice.next.date.toISOString(), allDay: isAllDayEvent(choice.next) } : null,
  };
}

const choiceList = (choices: readonly CalendarEventChoice[]) => choices.map((choice) => calendarEventLabel({ event: choice.name, country: choice.country }));

/** What a name read as, and what else it names in that country: said beside the alert added. */
export function releaseReadNotes(
  query: string,
  choice: CalendarEventChoice,
  others: readonly CalendarEventChoice[],
  renamed?: ReleaseRename,
): string[] {
  const notes: string[] = [];
  if (calendarNameWords(query).join(" ") !== calendarNameWords(choice.name).join(" ")) {
    notes.push(`Read "${query}" as ${calendarEventLabel({ event: choice.name, country: choice.country })}, ${choice.impact} impact.`
      + (renamed ? ` ${releaseRenameNote(renamed)}` : ""));
  }
  if (others.length > 0) {
    const shown = choiceList(others.slice(0, 4));
    const more = others.length > 4 ? ` and ${others.length - 4} more` : "";
    notes.push(`Also matching: ${shown.join(", ")}${more}. To follow one of them instead: alerts add ${quoted(others[0]!.name)} --country ${others[0]!.country}.`);
  }
  return notes;
}

/** Every kind `alerts add` takes, as a refusal of words none of them reads ends. */
const ADD_FORMS = ALERT_KINDS_TEXT;

/**
 * Why a name could not be looked up. A single word (alerts add AAPL) may be
 * a slip of another form as much as a release, so it also says what each
 * form takes.
 */
export function calendarUnavailableMessage(query: string, country: CountryFilter | null, error: string): string {
  if (country || /\s/.test(query.trim())) return eventDateUnavailableMessage({ kind: "release", event: query, country: country ?? "" }, error);
  return `Unknown event "${query}": the economic calendar could not be loaded to look it up (${error}). ${ADD_FORMS}`;
}

/** The refusal of a name nothing in the calendar matches: the nearest names, and every form `alerts add` takes. */
export function noReleaseMessage(
  query: string,
  country: CountryFilter | null,
  suggestions: readonly CalendarEventChoice[],
  renamed?: ReleaseRename,
): string {
  const near = suggestions.length > 0 ? ` Did you mean ${choiceList(suggestions).join(", ")}?` : "";
  // Words with a country are a release named; anything else may as well be a kind of alert mistyped.
  if (country) {
    return `No release in the economic calendar matches "${query}" in ${country.split(",").join(", ")}.`
      + `${renamed ? ` ${releaseRenameNote(renamed)}` : ""}${near} gloom econ --country <code> lists the calendar.`;
  }
  return `No kind of alert and no release in the economic calendar matches "${query}".`
    + `${renamed ? ` ${releaseRenameNote(renamed)}` : ""}${near} `
    + `${ADD_FORMS} Calendar releases go by name (${CALENDAR_EXAMPLES}); gloom econ --country <code> lists the calendar.`;
}

/** The refusal of a name listed in several countries, with the best of each. */
export function severalCountriesMessage(query: string, choices: readonly CalendarEventChoice[]): string {
  const shown = choiceList(choices.slice(0, 6));
  const more = choices.length > 6 ? ` and ${choices.length - 6} more` : "";
  return `"${query}" is listed for several countries: ${shown.join(", ")}${more}. Name the country: alerts add ${quoted(query)} --country ${choices[0]!.country}.`;
}

/** Looks up the next date for a new event alert, or fails saying why there is none. */
export async function requireEventDate(
  target: ScheduledEventTarget,
  sources: ScheduledEventSources,
  today: string,
  fail: (message: string) => never,
): Promise<string | null> {
  const lookup = (await lookupScheduledDates([target], sources, today)).get(scheduledTargetKey(target));
  if (!lookup || "error" in lookup) fail(eventDateUnavailableMessage(target, lookup?.error ?? "no answer"));
  if (!lookup.date && target.kind !== "earnings") fail(noUpcomingEventMessage(target));
  return lookup.date;
}
