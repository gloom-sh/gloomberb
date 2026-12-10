import { MISSING_VALUE } from "../../../../utils/format";
import { daysInTextCell, formatDay, formatDayTime } from "../../../../components/ui/day-cell";
import { formatDaysInText } from "../../../../utils/day-format";
import type { CatalystEvent, CatalystFilters, CatalystResponse, CatalystType } from "../../../../api-client/catalysts";
import type { DataTableCell, DataTableColumn, TableSection } from "../../../../components";
import { markHiddenTableColumns } from "../../../../components/ui/table-layout";
import { publicTickerKey } from "../../../../utils/exchanges";
import { humanLabel, type StateTone } from "../../shared/research-cells";
import { parseInstant, readerDate } from "../../../../utils/utc-time";

export const CATALYST_TABS = [{ value: "calendar", label: "Calendar" }, { value: "changes", label: "Changes" }] as const;
export type CatalystTab = typeof CATALYST_TABS[number]["value"];
export const catalystTab = (value: unknown): CatalystTab => value === "changes" ? "changes" : "calendar";
/** The body an event is filed with or decided by, not the site that publishes it: `SSE (cninfo)` is the Shanghai exchange. */
export const catalystAgency = (value: string) => value === "ClinicalTrials.gov" ? "NIH registry" : value.replace(/\s*\(cninfo\)$/i, "");
export const catalystLabel = (value: string) => value === "pdufa" ? "PDUFA" : value.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
export const catalystSymbol = (event: CatalystEvent): string | null => {
  const party = event.parties.find((party) => party.ticker);
  return party?.ticker ? publicTickerKey(party.ticker, party.exchange ?? undefined) : null;
};
export const catalystTickers = (event: CatalystEvent) => [...new Set(event.parties.filter((p) => p.ticker).map((p) => publicTickerKey(p.ticker!, p.exchange ?? undefined)))].join(", ");
/** A source named the event but withheld its date (a company's PDUFA target without the day). */
export const catalystDateWithheld = (event: Pick<CatalystEvent, "metadata">, field: CatalystFilters["dateField"] = "any") =>
  event.metadata?.dateWithheld === true && field !== "announced" && field !== "observed";
export const CATALYST_DATE_WITHHELD = "Date not disclosed";

type DateField = CatalystFilters["dateField"];
/** How a list reads its rows' dates: a date field, or the query, whose window picks each row's date. */
export type CatalystDateRead = DateField | Pick<CatalystFilters, "dateField" | "from" | "to" | "upcoming">;
const WINDOW_FIELDS = ["deadline", "effective", "announced"] as const;

/** The days a date stands for at its precision: a month-precision completion runs the whole month. */
function dateSpan(value: string, precision: string | undefined): [string, string] {
  if (precision === "year") return [`${value.slice(0, 4)}-01-01`, `${value.slice(0, 4)}-12-31`];
  if (precision === "month") return [`${value.slice(0, 7)}-01`, `${value.slice(0, 7)}-31`];
  return [value.slice(0, 10), value.slice(0, 10)];
}

/**
 * The date field a row is shown under. Any date in a window lists a row by the
 * first of its deadline, effective date and announcement that falls in the
 * window, as the service orders it: a trial updated in October whose primary
 * completion is next January shows October's update, not January. An FDA
 * advisory notice's deadline is its comment deadline, which no window reads,
 * there as here.
 */
function catalystListedField(event: CatalystEvent, read: CatalystDateRead): DateField {
  if (!read || typeof read === "string") return read;
  const field = read.dateField ?? "any";
  if (field !== "any" || read.upcoming || (!read.from && !read.to) || catalystDateWithheld(event)) return field;
  const from = read.from ? dateSpan(read.from, read.from.length === 4 ? "year" : read.from.length === 7 ? "month" : "day")[0] : "0000-01-01";
  const to = read.to ? dateSpan(read.to, read.to.length === 4 ? "year" : read.to.length === 7 ? "month" : "day")[1] : "9999-12-31";
  const comments = event.source === "fda_advisory";
  const shown = event.deadlineDate ? "deadline" : event.effectiveDate ? "effective" : "announced";
  for (const key of WINDOW_FIELDS) {
    if (key === "deadline" && comments) continue;
    const value = event[`${key}Date`];
    if (!value) continue;
    const [start, end] = dateSpan(value, event.datePrecision[key]);
    if (start <= to && end >= from) return key === shown ? "any" : key;
  }
  return "any";
}

/**
 * The days the date a row is listed under covers, as the service orders the
 * calendar by them; null for an undated or withheld row and the change feed.
 */
export function catalystListedSpan(event: CatalystEvent, read: CatalystDateRead = "any"): [string, string] | null {
  const field = catalystListedField(event, read);
  if (field === "observed" || catalystDateWithheld(event, field)) return null;
  const key = field === "announced" || field === "effective" || field === "deadline" ? field
    : event.deadlineDate ? "deadline" : event.effectiveDate ? "effective" : "announced";
  const value = event[`${key}Date`];
  return value ? dateSpan(value, event.datePrecision[key]) : null;
}

export const catalystDate = (event: CatalystEvent, read: CatalystDateRead = "any"): string => {
  const field = catalystListedField(event, read);
  if (field === "observed") return event.observedAt.slice(0, 16).replace("T", " ");
  if (catalystDateWithheld(event, field)) return MISSING_VALUE;
  const key = field === "announced" || field === "effective" || field === "deadline" ? field
    : event.deadlineDate ? "deadline" : event.effectiveDate ? "effective" : "announced";
  const value = event[`${key}Date`];
  if (!value) return MISSING_VALUE;
  return value.slice(0, event.datePrecision[key] === "year" ? 4 : event.datePrecision[key] === "month" ? 7 : 10);
};
/**
 * A catalyst's date as its table and detail write it: a day first
 * (`02 Nov 2026`), an observation with its time on the reader's clock; a month or year stays
 * as the source dates it. `catalystDate` stays the ISO value exports keep.
 */
export const catalystDateText = (event: CatalystEvent, read: CatalystDateRead = "any"): string => {
  if (catalystListedField(event, read) === "observed") return formatDayTime(event.observedAt);
  const date = catalystDate(event, read);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? formatDay(date) : date;
};
/**
 * A catalyst's date as a table cell: its text (catalystDateText) and what an
 * export writes. An observation's text is on the reader's clock, so it exports
 * the instant itself (`2026-12-04T20:00:00Z` under `Observed (UTC)`), never a
 * time read back from the text; a day exports as its ISO day.
 */
export const catalystDateCell = (event: CatalystEvent, read: CatalystDateRead = "any"): Pick<DataTableCell, "text" | "value"> => {
  const text = catalystDateText(event, read);
  return catalystListedField(event, read) === "observed" ? { text, value: event.observedAt } : daysInTextCell(text);
};
export type FitColumn = DataTableColumn & { min?: number };

/** Cells a table needs for `columns`: a gap after each, both edge paddings and the scrollbar. */
const tableNeed = (columns: readonly FitColumn[]) => columns.reduce((sum, column) => sum + column.width + 1, 3);

/**
 * The columns that fit `width`. The wide-only columns go first, then every
 * column gives up its slack down to `min`, then the date basis and the
 * parties go; date, ticker, event and status always stay. `keep` names a
 * wide-only column a view reads first (a rule's agency), which stays as they do.
 */
export function fitCatalystColumns(columns: FitColumn[], width: number, keep: readonly string[] = []): DataTableColumn[] {
  let kept = columns;
  const drop = (id: string) => { if (tableNeed(kept) > width) kept = kept.filter((column) => column.id !== id); };
  for (const id of ["country", "agency", "type", "phase"]) if (!keep.includes(id)) drop(id);
  // A long date basis gives up only the cells the table lacks before every column shrinks.
  const over = tableNeed(kept) - width;
  if (over > 0) kept = kept.map((column) => column.id === "basis" ? { ...column, width: Math.max(column.min ?? column.width, column.width - over) } : column);
  if (tableNeed(kept) > width) kept = kept.map((column) => ({ ...column, width: column.min ?? column.width }));
  for (const id of ["basis", "parties"]) drop(id);
  return markHiddenTableColumns(columns, kept.map(({ min: _min, ...column }) => column));
}

/** The date basis column as wide as its longest label on screen ("Primary completion (actual)"), never narrower than its heading. */
export const catalystBasisWidth = (events: readonly CatalystEvent[], read: CatalystDateRead) =>
  Math.min(27, events.reduce((widest, event) => Math.max(widest, catalystDateBasis(event, read).length), 10));

export function catalystColumns(width: number, changes: boolean, litigation: boolean, basisWidth = 10): DataTableColumn[] {
  return fitCatalystColumns([
    { id: "date", label: changes ? "Observed (UTC)" : "Date", ...(changes ? { clockLabel: "Observed" } : {}), width: changes ? 17 : 11, align: "left" },
    ...(!changes ? [{ id: "basis", label: "Date basis", width: basisWidth, min: 10, align: "left" as const }] : []),
    ...(!litigation ? [{ id: "ticker", label: "Ticker", width: width < 110 ? 12 : 14, min: 10, align: "left" as const }] : []),
    // The entity the event is about, which the title alone buries.
    { id: "parties", label: "Parties", width: Math.max(16, Math.min(28, Math.round(width * 0.16))), min: 14, align: "left" },
    { id: "title", label: litigation ? "Case / docket" : "Event", width: 30, min: 20, flexGrow: 1, align: "left" },
    { id: "type", label: "Type", width: 13, align: "left" },
    { id: "status", label: changes ? "Change" : "Status", width: changes ? width < 110 ? 22 : 34 : width < 110 ? 14 : 20, min: changes ? 18 : 14, align: "left" },
    { id: "agency", label: "Agency", width: 12, align: "left" },
    { id: "country", label: "Country", width: 8, align: "left" },
  ], width);
}

type Party = CatalystEvent["parties"][number];

/** Legal forms dropped from a party in a cell: `Vertex Pharmaceuticals Incorporated` reads `Vertex Pharmaceuticals`. */
const LEGAL_FORM = /(?:,?\s+(?:inc|incorporated|corp|corporation|co|company|llc|l\.l\.c|ltd|limited|plc|p\.l\.c|lp|l\.p|ag|sa|s\.a|se|nv|n\.v|bv|b\.v|a\/s|as|ab|asa|oyj|spa|s\.p\.a|gmbh|kgaa|holdings?)\.?)+$/i;
export const shortPartyName = (name: string) => name.trim().replace(LEGAL_FORM, "").trim() || name.trim();

/**
 * Federal Register titles name the filer before the action: `Self-Regulatory
 * Organizations; Cboe EDGA Exchange, Inc.; Notice of Filing...` and
 * `Dominion Energy South Carolina, Inc.; Notice of Application...`. The
 * service records no parties for these, so the cell reads the filer from the
 * title, and the event from the rest of it.
 */
const SRO_TITLE = /^Self-Regulatory Organizations;\s*([^;]+?);\s*(.+)$/;
const FILER_TITLE = /^([^;]+?(?:Inc\.|LLC|L\.L\.C\.|Corporation|Corp\.|Company|Ltd\.?|L\.P\.|LP));\s*(.+)$/;
function titleFiler(event: Pick<CatalystEvent, "parties" | "title">): { name: string; rest: string } | null {
  if (event.parties.length > 0) return null;
  const match = SRO_TITLE.exec(event.title) ?? FILER_TITLE.exec(event.title);
  return match ? { name: match[1]!.trim(), rest: match[2]!.trim() } : null;
}

/**
 * A title that opens with one of the row's parties (`PolyPid Ltd.: PDUFA
 * target date for D-PLEX`) reads without it, since the parties have their
 * own column. A title whose opening is not a party keeps it.
 */
function titleAfterParty(event: Pick<CatalystEvent, "parties" | "title">): string {
  const at = event.title.indexOf(": ");
  if (at <= 0) return event.title;
  const lead = shortPartyName(event.title.slice(0, at)).toLowerCase();
  return event.parties.some((party) => shortPartyName(party.name).toLowerCase() === lead) ? event.title.slice(at + 2) : event.title;
}

/** The parties a row names, the ones linked to a listing first, so the ticker beside them is the first one's. */
export function catalystParties(event: Pick<CatalystEvent, "parties" | "title">): string {
  const parties = [...event.parties].sort((a, b) => Number(!a.ticker) - Number(!b.ticker));
  const names = [...new Set(parties.map((party) => shortPartyName(party.name)))];
  if (!names.length) {
    const filer = titleFiler(event);
    return filer ? shortPartyName(filer.name) : MISSING_VALUE;
  }
  return names.length > 1 ? `${names[0]} +${names.length - 1}` : names[0]!;
}

/**
 * A status in the tone of what it means for the company: a refusal, a
 * complete response letter, a withdrawal or a charge red, an approval or a
 * cleared review green, a proposal or a decision still pending amber, a trial
 * under way in the accent, and a plain notice quiet. The words stay.
 */
const STATUS_TONES: Array<[RegExp, StateTone]> = [
  [/early termination granted|investigation closed/, "positive"],
  [/not available|no longer available|complete response|\bcrl\b|refused|revoked|withdrawn|terminated|suspended|guilty|convict|charges|lapsed|expired|sanctions/, "negative"],
  [/approved|authori[sz]ed|^available$|^completed$/, "positive"],
  [/proposed|pending|re-examination|appeal|^settlement announced/, "warning"],
  [/recruiting|enrolling|^active|^ongoing$/, "accent"],
  // A company date that passed with nothing read since about what came of it.
  [/^(notice|rule|published|presidential document|date passed)$/, "muted"],
];
/** The status an event is shown with: a company date gone by with no outcome reads "Date passed", whatever its source still says. */
export function catalystShownStatus(event: Pick<CatalystEvent, "status" | "datePassed">): string {
  return event.datePassed ? "date_passed" : event.status;
}
export function catalystStatusTone(status: string): StateTone {
  const text = humanLabel(status).toLowerCase();
  return STATUS_TONES.find(([pattern]) => pattern.test(text))?.[1] ?? "text";
}

/** Event types: the adverse ones amber, the binary decisions in the accent, routine rulemaking quiet, a company's own dates plain. */
const TYPE_TONES: Record<CatalystType, StateTone> = {
  litigation: "warning", antitrust: "warning", recall: "warning", sanctions: "warning", export_control: "warning", tariff: "warning",
  pdufa: "accent", advisory: "accent", approval: "accent", clinical: "text",
  regulatory: "muted", rulemaking: "muted",
  results: "text", shareholder_meeting: "text", merger_vote: "text", deal_closing: "text", investor_day: "text",
};
/** `advisory-meeting`, as the service names an advisory committee's meeting, takes its type's tone. */
export const catalystTypeTone = (type: CatalystType): StateTone => TYPE_TONES[type] ?? TYPE_TONES[type.split("-")[0] as CatalystType] ?? "text";
function changeValue(value: unknown): string {
  if (value == null) return MISSING_VALUE;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.map(changeValue).join(", ") || "None";
  if (typeof value === "object") return Object.entries(value).map(([key, part]) => `${humanLabel(key)}: ${changeValue(part)}`).join("; ") || "None";
  return String(value);
}
function partyList(value: unknown): Party[] | null {
  return Array.isArray(value) && value.every((item) => item && typeof item === "object" && typeof item.name === "string"
    && (item.ticker === null || typeof item.ticker === "string")) ? value as Party[] : null;
}
const partyKey = (party: Party) => JSON.stringify([party.name, party.role ?? ""]);
const partyLink = (party: Party) => party.ticker
  ? `${publicTickerKey(party.ticker, party.exchange ?? undefined)}${Number.isFinite(party.confidence) ? ` (${Math.round(party.confidence * 100)}%)` : ""}` : "Unlinked";
/** Compare named parties before rendering so unchanged collaborators do not hide a new issuer link. */
export function catalystChangeText(change: CatalystEvent["changes"][number]): string {
  if (change.field === "parties") {
    const before = partyList(change.before), after = partyList(change.after);
    if (before && after) {
      const old = new Map(before.map((party) => [partyKey(party), party]));
      const next = new Map(after.map((party) => [partyKey(party), party]));
      const changes = [...new Set([...old.keys(), ...next.keys()])].flatMap((key) => {
        const from = old.get(key), to = next.get(key), party = to ?? from!;
        const label = `${party.name}${party.role ? ` (${party.role})` : ""}`;
        if (!from) return [`${label}: added, ${partyLink(to!)}`];
        if (!to) return [`${label}: removed, ${partyLink(from)}`];
        if (partyLink(from) !== partyLink(to)) return [`${partyLink(from)} → ${partyLink(to)}: ${label}`];
        if (JSON.stringify(from) !== JSON.stringify(to)) return [`Link evidence updated: ${label}`];
        return [];
      });
      return changes.join("; ") || "Parties reordered";
    }
    return "Parties updated";
  }
  const field = humanLabel(change.field.replace(/^metadata\./, "").replace(/Date$/, ""));
  return `${field}: ${changeValue(change.before)} → ${changeValue(change.after)}`;
}
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/**
 * Rows under their section headings in the order the server sends them:
 * upcoming dates first, then past ones. A heading starts wherever the label
 * changes, so a month today falls in heads its upcoming days and again its
 * past days, after the later months, never pulling a past day ahead of them.
 */
export function catalystSections(rows: readonly CatalystEvent[], read: CatalystDateRead, changes: boolean): TableSection<CatalystEvent>[] {
  const sections: TableSection<CatalystEvent>[] = [];
  const seen = new Map<string, number>();
  for (const event of rows) {
    const label = catalystSection(event, read, changes);
    const last = sections.at(-1);
    if (last?.label === label) { last.items.push(event); continue; }
    const repeat = seen.get(label) ?? 0;
    seen.set(label, repeat + 1);
    sections.push({ label, key: repeat ? `${label}:${repeat}` : label, items: [event] });
  }
  return sections;
}

/**
 * The calendar groups by the month of the date it shows; the change feed by
 * the reader's day a change was observed, as its rows' times read.
 */
function catalystSection(event: CatalystEvent, read: CatalystDateRead, changes: boolean): string {
  if (changes) return formatDay(readerDate(parseInstant(event.observedAt)));
  const field = catalystListedField(event, read);
  if (catalystDateWithheld(event, field)) return CATALYST_DATE_WITHHELD;
  const date = catalystDate(event, field);
  if (date === MISSING_VALUE) return "Undated";
  return /^\d{4}-\d{2}/.test(date) ? `${MONTHS[Number(date.slice(5, 7)) - 1]} ${date.slice(0, 4)}` : date;
}
/**
 * The first change in words, before and after, its days in ISO as exports keep
 * them: `Deadline: 2027-03-01 → 2027-04-01`. A table draws them day first.
 */
function changeSummary(event: CatalystEvent): string {
  const [first, ...rest] = event.changes;
  if (!first) return "First observed";
  return `${catalystChangeText(first)}${rest.length ? ` +${rest.length}` : ""}`;
}
export const catalystCell = (event: CatalystEvent, column: string, read: CatalystDateRead, changes: boolean): string => {
  switch (column) {
    case "date": return catalystDateText(event, changes ? "observed" : read);
    case "basis": return catalystDateBasis(event, read);
    case "ticker": return catalystTickers(event) || "Unlinked";
    case "parties": return catalystParties(event);
    // A filer read from the title is in the Parties column; the event is the rest.
    case "title": return titleFiler(event)?.rest ?? titleAfterParty(event);
    case "type": return catalystLabel(event.type.replaceAll("-", " "));
    case "status": return changes ? changeSummary(event) : humanLabel(catalystShownStatus(event));
    case "agency": return catalystAgency(event.agency);
    case "country": return event.country ?? event.jurisdiction;
    default: return "";
  }
};
export function catalystQuery(options: Record<string, unknown>, symbol?: string, litigation = false): CatalystFilters {
  return {
    ...(symbol ? { symbol } : {}), ...(litigation ? { litigation: true } : {}),
    ...Object.fromEntries(["agency", "country", "sector", "status", "search", "from", "to"].flatMap((key) => typeof options[key] === "string" && options[key] ? [[key, options[key]]] : [])),
    ...(options.type ? { type: options.type as CatalystType } : {}),
    ...(options.tab !== "changes" && (options.upcoming === true || options.upcoming === "true") ? { upcoming: true } : {}),
    ...(options.tab === "changes" ? { changed: true, dateField: "observed" as const } : { dateField: (options.dateField as CatalystFilters["dateField"]) ?? "any" }),
  };
}

const FILTER_KEYS = ["type", "agency", "country", "sector", "status", "source", "search", "from", "to", "upcoming"] as const;

/** Why a list is empty: a filter the reader set, or nothing linked to the company. */
export function catalystEmptyTitle(data: Pick<CatalystResponse, "coverage"> | null | undefined, query: CatalystFilters, changes: boolean, noun = "events"): string {
  if (data?.coverage.totalEvents === 0) return "Catalyst history is collecting.";
  if (changes) return "No observed status or date changes match.";
  const filtered = FILTER_KEYS.some((key) => !!query[key]) || (query.dateField ?? "any") !== "any";
  if (filtered || !query.symbol) return "No events match these filters.";
  if (!query.litigation) return `No ${noun} linked to ${query.symbol} yet.`;
  const courts = [...new Set(data?.coverage.sources.filter((source) => !source.enabled && /court/i.test(source.agency)).map((source) => `${source.jurisdiction} court dockets`) ?? [])];
  return `No cases linked to ${query.symbol}.${courts.length ? ` ${courts.join(" and ")} are not collected yet, so only agency and regulator actions show.` : ""}`;
}

/** "Primary completion (est.)" or "(actual)", as the registry types the date; never a bare "Completion". */
function primaryCompletionLabel(event: Pick<CatalystEvent, "metadata">): string {
  const completion = event.metadata?.primaryCompletion;
  const type = completion && typeof completion === "object" && "type" in completion ? String(completion.type).toUpperCase() : "";
  return type === "ESTIMATED" ? "Primary completion (est.)" : type === "ACTUAL" ? "Primary completion (actual)" : "Primary completion";
}

export function catalystDateBasis(event: CatalystEvent, read: CatalystDateRead = "any"): string {
  const field = catalystListedField(event, read);
  if (catalystDateWithheld(event, field)) return CATALYST_DATE_WITHHELD;
  const basis = field === "any" || !field ? event.deadlineDate ? "deadline" : event.effectiveDate ? "effective" : event.announcedDate ? "announced" : "undated" : field;
  const meaning = String(event.metadata?.[`${basis}Meaning`] ?? event.metadata?.[`${basis}DateMeaning`] ?? "");
  if (/primary completion/i.test(meaning)) return primaryCompletionLabel(event);
  // A registry record's announcement is the day the registry last updated it.
  if (basis === "announced" && event.type === "clinical" && event.metadata?.sourceUpdateDate === event.announcedDate) return "Registry update";
  if (basis === "effective" && meaning === "Applications open") return meaning;
  if (/comment/i.test(meaning)) return "Comments";
  if (/meeting/i.test(meaning)) return "Meeting";
  return catalystLabel(basis);
}
export function catalystFacts(event: CatalystEvent): Array<{ label: string; value: string }> {
  const metadata = event.metadata ?? {};
  const facts: Array<{ label: string; value: string }> = [];
  const add = (label: string, value: unknown) => { if (typeof value === "string" && value.trim()) facts.push({ label, value }); };
  const date = (value: unknown) => typeof value === "string" ? value : value && typeof value === "object" && "date" in value ? String(value.date) : "";
  if (event.type === "clinical") {
    add("Trial ID", metadata.nctId);
    if (Array.isArray(metadata.phases)) add("Phase", metadata.phases.join(", ").replaceAll("PHASE", "Phase "));
    if (typeof metadata.enrollment === "number" && Number.isFinite(metadata.enrollment)) add("Enrollment", `${metadata.enrollment.toLocaleString("en-US")} participants${typeof metadata.enrollmentType === "string" ? ` · ${metadata.enrollmentType.toLowerCase()}` : ""}`);
    const completion = metadata.primaryCompletion;
    if (completion && typeof completion === "object") add("Completion basis", "type" in completion ? String(completion.type).toLowerCase() : "");
    if (typeof metadata.hasResults === "boolean") add("Results", metadata.hasResults ? `Posted${date(metadata.resultsPosted) ? ` ${formatDaysInText(date(metadata.resultsPosted))}` : ""}` : "Not posted");
    if (Array.isArray(metadata.conditions)) add("Conditions", metadata.conditions.filter((value) => typeof value === "string").join(", "));
    if (Array.isArray(metadata.countries)) add("Study countries", metadata.countries.filter((value) => typeof value === "string").join(", "));
  }
  for (const [key, label] of [["court", "Court"], ["caseNumber", "Case number"], ["caseCaption", "Case caption"], ["administrativeFileNumber", "Admin file"], ["litigationReleaseNumber", "Release number"]]) add(label!, metadata[key!]);
  add("Drug", event.drug);
  add("Indication", event.indication);
  // A company says the same date again in later filings; the row is its latest.
  if (event.restatedTimes && event.restatedTimes > 0) add("Restated", `${event.restatedTimes} ${event.restatedTimes === 1 ? "time" : "times"} in other filings; this is the latest`);
  // A later filing moved the date: the event stays, out of the calendar, and says where to.
  if (event.supersededBy) add("Moved to", formatDaysInText(`${event.supersededBy.date} by a filing of ${event.supersededBy.announcedDate}`));
  return facts;
}

/**
 * What a free preview holds back, as its Pro line says it: "16 more events
 * (2 upcoming)". The upcoming count is there when the service gives it, on a
 * calendar read by date.
 */
export function catalystLockedText(access: CatalystResponse["access"], noun: "event" | "case"): string | null {
  const locked = access?.pro === false ? access.lockedRows : 0;
  if (locked <= 0) return null;
  const upcoming = access?.lockedUpcoming;
  return `${locked.toLocaleString("en-US")} more ${noun}${locked === 1 ? "" : "s"}${upcoming == null ? "" : ` (${upcoming.toLocaleString("en-US")} upcoming)`}`;
}
