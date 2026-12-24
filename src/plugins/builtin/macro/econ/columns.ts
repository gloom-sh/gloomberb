import { COUNTRY_FLAG_CELLS } from "../../../../components/ui/country-flag";
import { markHiddenTableColumns, tableColumnWidth } from "../../../../components/ui/table-layout";
import { localTimeZoneShortName } from "../../../../utils/datetime-format";
import { zonedClock } from "../../../../utils/utc-time";
import {
  CALENDAR_TIME_ZONE_LABEL,
  figuresBesideNames,
  keptFigureColumns,
  labelledPriorWidth,
  longestEventName,
  valueColumnWidth,
  type CountryFilter,
  type EconCalendarColumn,
  type ImpactFilter,
} from "./calendar-model";
import { hasNoReleaseTime, isAllDayEvent, type EconEvent } from "./types";

const SPELLED_IMPACT = "IMPACT";
const SPELLED_COUNTRY = "COUNTRY";
/** Event names this wide still read; past it the headers spell themselves out. */
const SPELLED_HEADER_MIN_EVENT_WIDTH = 24;

/** The clocks the list gives a release's time on. */
type Clocks = "utc" | "reader" | "both";

/** Whether the list has a country column: not where a filter names one country (the euro area's are several). */
export function countryColumnShown(countryFilter: CountryFilter): boolean {
  return !/^[A-Z]{2}$/.test(countryFilter) || countryFilter === "EU";
}

/**
 * The calendar's columns at `width` cells for the events listed (`events`): `columns` the table draws,
 * `exportColumns` all of them, as Export CSV writes them, in the reader's column order where `exportInReaderOrder`.
 */
export function econCalendarColumns({
  width, events, countryFilter, impactFilter, flagged, readerZone, actualNote = 0, upcoming = false, displayNameWidth,
  readerCrossDayWidth = 9, minCompactValueWidth = 3,
}: {
  width: number;
  events: readonly EconEvent[];
  countryFilter: CountryFilter;
  impactFilter: ImpactFilter;
  flagged: boolean;
  readerZone: string | null;
  actualNote?: number;
  displayNameWidth?: number;
  readerCrossDayWidth?: number;
  minCompactValueWidth?: number;
  upcoming?: boolean;
}): { columns: EconCalendarColumn[]; exportColumns: EconCalendarColumn[]; exportInReaderOrder: boolean } {
  // Named by its zone, as the reader's column is by theirs (HKT): "TIME (UTC)" took 13
  // cells over "07:00" while EVENT read "GDP Growth Ra…" (review, 12 Nov 2026).
  const timeLabelText = CALENDAR_TIME_ZONE_LABEL;
  const timeWidth = tableColumnWidth({ width: events.some(isAllDayEvent) ? "All day".length : 5, label: timeLabelText });
  const compact = width < 58;
  // One country, or one impact level, is the filter's: no column repeats it on each row.
  const showCountry = countryColumnShown(countryFilter);
  const showImpact = impactFilter === "all";
  const actualLabel = compact ? "ACT" : "ACTUAL";
  const forecastLabel = compact ? "EST" : "FORECAST";
  // ACTUAL as wide as its widest figure and `note`, the word a row may say in its place.
  const actualWidth = (note: number) => tableColumnWidth({ width: Math.max(valueColumnWidth(events, "actual", compact ? minCompactValueWidth : 9), note), label: actualLabel });
  const forecastWidth = tableColumnWidth({ width: valueColumnWidth(events, "forecast", compact ? minCompactValueWidth : 10), label: forecastLabel });
  const priorWidth = tableColumnWidth({ width: valueColumnWidth(events, "prior", compact ? 5 : 9), label: "PRIOR" });
  const minEventWidth = tableColumnWidth({ width: compact ? 5 : 12, label: "EVENT" });
  // A prior that names its period stays whole where PRIOR narrows for the names.
  const priorNote = labelledPriorWidth(events);
  // The reader's clock, with the weekday on rows where it is another day than the UTC one they are listed under.
  const readerLabel = readerZone ? localTimeZoneShortName(Date.now(), readerZone) : null;
  const readerWidth = !readerZone || !readerLabel ? 0 : tableColumnWidth({ label: readerLabel,
    width: events.some((ev) => !hasNoReleaseTime(ev) && zonedClock(ev.date.getTime(), readerZone).label.length > 5) ? readerCrossDayWidth : 5 });
  const figureColumnsFor = (note: number): EconCalendarColumn[] => [
    { id: "actual", label: actualLabel, title: "Actual", width: actualWidth(note), align: "right" },
    { id: "forecast", label: forecastLabel, title: "Forecast", width: forecastWidth, align: "right" },
    { id: "prior", label: "PRIOR", width: priorWidth, align: "right" },
  ];
  // Padding, one gap per column boundary, and the vertical scrollbar lane.
  const roomBeside = (figures: readonly EconCalendarColumn[], times: number, timesWidth: number) => (impactWidth: number, countryWidth: number) => (
    width - 3 - (times + 3 + figures.length) + (showCountry ? 0 : 1) + (showImpact ? 0 : 1)
      - (timesWidth + (showImpact ? impactWidth : 0) + (showCountry ? countryWidth : 0) + figures.reduce((sum, column) => sum + column.width, 0))
  );
  const codeWidth = 2 + (flagged ? COUNTRY_FLAG_CELLS : 0);
  const underShortHeaders = (room: (impactWidth: number, countryWidth: number) => number) => room(4, Math.max(3, codeWidth));
  const spelledImpactWidth = tableColumnWidth({ width: 1, label: SPELLED_IMPACT });
  const spelledCountryWidth = Math.max(codeWidth, tableColumnWidth({ width: 1, label: SPELLED_COUNTRY }));

  // The columns before the figures, and the figures kept, beside figure columns as wide as `figureColumns` and names
  // of up to `longestName` cells, with `note` the word ACTUAL keeps whole.
  const layout = (figureColumns: readonly EconCalendarColumn[], longestName: number, note: number, clocks: Clocks) => {
    const times = clocks === "both" ? 2 : 1;
    const timesWidth = (clocks === "reader" ? 0 : timeWidth) + (clocks === "utc" ? 0 : readerWidth);
    // The names come first, as in every narrow table: where three figure columns leave "GDP Growt…", PRIOR goes, and
    // in a narrower pane still the forecast; the single column below labels upcoming estimates. The event's detail has all three.
    const kept = keptFigureColumns(figureColumns, (columns) => underShortHeaders(roomBeside(columns, times, timesWidth)), longestName, minEventWidth,
      note, priorNote);
    // IMPACT and COUNTRY in words while event names keep room to read; the
    // short labels otherwise, with the word on hover where there is one.
    const spelled = roomBeside(kept, times, timesWidth)(spelledImpactWidth, spelledCountryWidth) >= SPELLED_HEADER_MIN_EVENT_WIDTH;
    const impactColumn = spelled
      ? { label: SPELLED_IMPACT, width: spelledImpactWidth }
      : { label: "IMP", width: 4, title: "Impact" };
    const countryColumn = spelled
      ? { label: SPELLED_COUNTRY, width: spelledCountryWidth }
      : { label: "CTY", width: Math.max(3, codeWidth), title: "Country" };
    const eventRoom = (columns: readonly EconCalendarColumn[]) =>
      roomBeside(columns, times, timesWidth)(tableColumnWidth(impactColumn), tableColumnWidth(countryColumn));
    const leading = (eventWidth: number): EconCalendarColumn[] => [
      ...clocks === "reader" ? [] : [{ id: "time" as const, label: timeLabelText, width: timeWidth, align: "left" as const }],
      ...clocks !== "utc" ? [{ id: "readerTime" as const, label: readerLabel!, width: readerWidth, align: "left" as const, title: readerZone! }] : [],
      ...showImpact ? [{ id: "impact" as const, ...impactColumn, align: "left" as const }] : [],
      ...showCountry ? [{ id: "country" as const, ...countryColumn, align: "left" as const }] : [],
      // The names take any room the pane has past these widths too: the desktop and the web otherwise spread it over
      // every column, figures among them, while the names stay cut.
      { id: "event", label: "EVENT", width: eventWidth, align: "left", flexGrow: 1 },
    ];
    return { kept, eventRoom, leading };
  };
  // Both clocks only where the event names keep room to read beside them, under the short headers, and where
  // every figure is whole with one and stays so with two: at 80 columns the figures come before a second clock, and
  // a pane widened past where it first fits keeps it (it came and went between 91 and 105 columns). With room for
  // one it is `single`: on screen the reader's own, which every other pane beside the calendar reads in.
  const arrange = (figureColumns: readonly EconCalendarColumn[], longestName: number, note: number, single: Exclude<Clocks, "both">) => {
    const plain = layout(figureColumns, longestName, note, single);
    // Then the names have what a long figure weeks out took, up to the longest of them: the figure is cut, not every name.
    const figuresOf = (shown: typeof plain) => figuresBesideNames(shown.kept, shown.eventRoom, longestName, minEventWidth, note, priorNote);
    const plainFigures = figuresOf(plain);
    const sameFigures = (figures: readonly EconCalendarColumn[], other: readonly EconCalendarColumn[]) => figures.length === other.length
      && figures.every((column, index) => column.id === other[index]!.id && column.width === other[index]!.width);
    if (!(readerWidth > 0 && sameFigures(plainFigures, figureColumns)
      && underShortHeaders(roomBeside(figureColumns, 2, timeWidth + readerWidth)) >= minEventWidth)) {
      return { shown: plain, figures: plainFigures };
    }
    const clocked = layout(figureColumns, longestName, note, "both");
    const clockedFigures = figuresOf(clocked);
    return sameFigures(clockedFigures, plainFigures) ? { shown: clocked, figures: clockedFigures } : { shown: plain, figures: plainFigures };
  };

  const figureColumns = figureColumnsFor(actualNote);
  const longestName = displayNameWidth ?? longestEventName(events, showCountry);
  const { shown, figures } = arrange(figureColumns, longestName, actualNote, readerWidth > 0 ? "reader" : "utc");
  const displayFigures: EconCalendarColumn[] = figures.length === 1
    ? [{ id: "release", label: "ACT/EST", title: "Actual or upcoming estimate (Est)", align: "right",
        width: Math.max(9, figures[0]!.width, valueColumnWidth(events, "forecast", 0) + 4) }]
    : figures;
  const leading = shown.leading(Math.max(minEventWidth, shown.eventRoom(displayFigures)));
  // Export CSV writes the columns it always did, decided at the figures' own widths and the names as the source
  // writes them: a row awaiting its figure, which widens ACT in the table, never takes the reader's clock from the file.
  const filedFigures = figureColumnsFor(0);
  const { shown: filed } = arrange(filedFigures, longestEventName(events), 0, "utc");
  const listed: EconCalendarColumn[] = upcoming ? [
    ...leading.map((column) => column.id === "country" ? { ...column, width: 2, label: "", title: "Country" }
      : column.id === "event" ? { ...column, width: minEventWidth } : column),
    { id: "forecast", label: "FORECAST", title: "Forecast", width: Math.max(10, forecastWidth), align: "right" },
  ] : [...leading, ...displayFigures];
  return {
    columns: markHiddenTableColumns([...leading, ...figureColumns], listed),
    exportColumns: [...filed.leading(Math.max(minEventWidth, filed.eventRoom(filed.kept))), ...filedFigures],
    // Where those columns keep every figure, the file follows the order the reader left the table's columns in,
    // as the table's own export does; where they leave one out, it writes the pane's own order.
    exportInReaderOrder: filed.kept.length === filedFigures.length,
  };
}
