import { getLanguage, t, tc, tf } from "../../../../i18n";
import { formatCountdown } from "../../../../utils/datetime-format";
import { dateKey, dayLabel, figureGapText, listedEventName, matchesEventSearch, shortDayLabel, timeLabel } from "./calendar-model";
import type { EconEvent } from "./types";

export const calendarText = (text: string) => tc("eco:", text);

function eventTerm(text: string): string | undefined {
  const key = "eco-event:" + text;
  const label = t(key);
  return label === key ? undefined : label;
}

// Translate only a recognized indicator. Keep unknown publisher titles intact, including their suffixes.
const qualifiers: Record<string, string> = {
  "y/y": "YoY", "m/m": "MoM", "q/q": "QoQ", YoY: "YoY", MoM: "MoM", QoQ: "QoQ",
  Adv: "Adv", Flash: "Flash", Prel: "Prel", Final: "Final", "s.a": "s.a", NSA: "NSA",
};

function releaseSubject(text: string): string | undefined {
  const direct = eventTerm(text);
  if (direct) return direct;
  const auction = /^(\d+)-(Week|Month|Year) (\w+ Auction)(?: (Allotted at High|Bid-to-Cover|Total Accepted))?$/.exec(text);
  if (auction) {
    const kind = eventTerm(auction[3]!);
    if (!kind) return undefined;
    const term = auction[1]! + (eventTerm(auction[2]!) ?? auction[2]!);
    const metric = auction[4] ? eventTerm(auction[4]) ?? auction[4] : "";
    return tf("{term} {auction}", { term, auction: kind }) + metric;
  }
  const gilt = /^Treasury Gilt (\d{4}) Auction$/.exec(text);
  if (gilt) return tf("Treasury Gilt {year} Auction", { year: gilt[1]! });
  const speaker = /^(.+?) (\S+) Speaks$/.exec(text);
  if (speaker) {
    const role = eventTerm(speaker[1]!);
    if (role) return tf("{role} {name} Speaks", { role, name: speaker[2]! });
  }
  return undefined;
}

export function releaseName(event: EconEvent, countryShown = false): string {
  const original = listedEventName(event, countryShown);
  if (getLanguage() !== "zh-CN") return original;
  const short = countryShown ? original : listedEventName(event, true);
  const country = original.slice(0, original.length - short.length).trim();
  const words = short.split(" ");
  const suffix: string[] = [];
  while (words.length && Object.hasOwn(qualifiers, words.at(-1)!)) {
    suffix.unshift(calendarText(qualifiers[words.pop()!]!));
  }
  const base = releaseSubject(words.join(" "));
  if (!base) return original;
  const prefix = country ? eventTerm(country) ?? country + " " : "";
  return [prefix + base, ...suffix].join(" ");
}

/** Preserve the calendar's existing publisher, FRED series, abbreviation and OR searches. */
export function matchesRelease(event: EconEvent, query: string): boolean {
  if (!/\p{Script=Han}/u.test(query)) return matchesEventSearch(event, query);
  const label = releaseName(event).toLowerCase().replace(/\s/g, "");
  return query.split(/\s+OR\s+/i).some((part) => {
    const words = part.trim().split(/\s+/);
    const other: string[] = [];
    for (const word of words) {
      if (!word) return false;
      if (label.includes(word.toLowerCase())) continue;
      if (/\p{Script=Han}/u.test(word)) return false;
      other.push(word);
    }
    return !other.length || matchesEventSearch(event, other.join(" "));
  });
}

const weekday = new Intl.DateTimeFormat("zh-CN", { timeZone: "UTC", weekday: "short" });

export function releaseDay(date: Date, today?: Date): string {
  if (getLanguage() !== "zh-CN") return today ? dayLabel(date, today) : shortDayLabel(date);
  const iso = dateKey(date);
  const day = (today && date.getUTCFullYear() !== today.getUTCFullYear() ? iso : iso.slice(5)) + " " + weekday.format(date);
  if (!today) return day;
  const distance = (Date.parse(iso) - Date.parse(dateKey(today))) / 86_400_000;
  const relative = distance === 0 ? "Today" : distance === 1 ? "Tomorrow" : distance === -1 ? "Yesterday" : null;
  return relative ? calendarText(relative) + " · " + day : day;
}

export function releaseCountdown(ms: number): string {
  if (ms >= 86_400_000 || getLanguage() !== "zh-CN") return formatCountdown(ms);
  if (ms <= 60_000) return t("in <1m");
  const total = Math.floor(ms / 60_000);
  const hours = Math.floor(total / 60);
  const minutes = total % 60;
  if (!hours) return tf("in {minutes}m", { minutes });
  return minutes ? tf("in {hours}h {minutes}m", { hours, minutes }) : tf("in {hours}h", { hours });
}

export function releaseGap(event: EconEvent, gap: "none" | "awaiting"): string {
  if (getLanguage() !== "zh-CN") return figureGapText(event, gap);
  return gap === "none" ? calendarText("no figure from the source") : tf("due {time} UTC, awaiting figure", { time: timeLabel(event.date) });
}
