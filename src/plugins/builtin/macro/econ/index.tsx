import { translatedHintLabel } from "../../../../components/ui/key-hint-words";
import { t, tc, tf } from "../../../../i18n";
import { Box, useUiCapabilities, TextAttributes, type ScrollBoxRenderable } from "../../../../ui";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "../../../../components/ui";
import { withCountryFlag } from "../../../../components/ui/country-flag";
import {
  Button,
  DataTableStackView,
  EmptyState,
  Notice,
  QueryBar,
  useQueryBarSearch,
  usePaneFooter,
  type DataTableCell,
  type DataTableKeyEvent,
  type PaneFooterSegment,
} from "../../../../components";
import { usePluginPaneState } from "../../../runtime";
import { usePaneSettingValue } from "../../../../public/react";
import { useReaderClockZone } from "../../../../components/use-reader-clock-zone";
import { readerTimeZone, zonedClock } from "../../../../utils/utc-time";
import { usePaneInstance } from "../../../../state/app/context";
import { commandRequestParams } from "../../shared/command-tab";
import { cpiCalendarYearGapReason } from "../../shared/cpi-year-gap";
import { draftTextFilter, useDraftField } from "../../shared/draft-field";
import { errorMessage } from "../../../../utils/errors";
import { useAsyncResource } from "../../../../react/async-resource";
import { useAutoRefresh } from "../../../../react/auto-refresh";
import { usePaneVisible } from "../../../../state/app/activity";
import * as i18n from "../../../../i18n";
import { useAppLanguage } from "../../../../i18n/react";
import { calendarText, matchesRelease, releaseCountdown, releaseDay, releaseGap, releaseName } from "./display";
import type { PaneProps } from "../../../../types/plugin";
import type { PluginModule } from "../../plugin-module";
import { colors, blendHex } from "../../../../theme/colors";
import { hasNoReleaseTime, hasNoStatedTime, isAllDayEvent, type EconEvent } from "./types";
import { FRED_CATALOG_SERIES } from "./fred-catalog";
import { ECON_PRINT_NOTIFICATIONS_ENABLED_KEY, retainVisiblePrintRefresh, setupHighImpactPrintNotifications } from "./print-watch";
import { EconDetailView } from "./detail-view";
import { clearCalendarReleaseRequest, getCalendarReleaseRequest, subscribeCalendarReleaseRequest } from "./focus";
import { countryColumnShown, econCalendarColumns } from "./columns";
import {
  COUNTRY_CYCLE,
  COUNTRY_FILTER_HINT,
  countriesWithoutEvents,
  DEFAULT_IMPACT_FILTER,
  FILTER_CYCLE,
  actualNoteWidth,
  attachEconCalendarPersistence,
  awaitsConsensus,
  figureGap,
  calendarDisplayRows,
  dateKey,
  econEventName,
  econFigureCell,
  listedEventName,
  compactReleaseName,
  isUpcomingRelease,
  filteredEmptyTitle,
  getCalendarCache,
  subscribeCalendar,
  impactIndicator,
  loadCalendar,
  lowerImpactHidden,
  econCalendarDay,
  eventCountry,
  loadCalendarFrom,
  parseEcoArgument,
  matchesCountry,
  matchesImpact,
  NO_CONSENSUS_NOTE,
  countriesNotInCalendar,
  noScheduledReleasesMessage,
  notInCalendarMessage,
  noTimeNote as noTimeNoteText,
  parseCountryFilter,
  listingEnd,
  pastListingRows,
  resetEconCalendarPersistence,
  shortCalendarEnd,
  timeLabel,
  type CountryFilter,
  type DisplayRow,
  type EconCalendarColumn,
  type EconCalendarLoadResult,
  type ImpactFilter,
} from "./calendar-model";
import { displayWidth, MISSING_VALUE } from "../../../../utils/format";
import { usePaneStatusFooter } from "../../../../components/layout/pane/status-footer";
import { createDataTableCsv } from "../../../../components/data-table/export";
import { handleRefreshKey } from "../../../../components/data-table/table-pane";
import { useRemoteUiNode } from "../../../../remote/semantic-tree";

const IMPACT_LABELS: Record<ImpactFilter, string> = {
  all: "All",
  high: "High",
  medium: "Med",
  low: "Low",
};

const NO_EVENTS: EconEvent[] = [];
/** The start (UTC) of a YYYY-MM-DD day, to label it. */
const dayStart = (day: string) => new Date(`${day}T00:00:00Z`);
/** A result says whether a forced reload asked for it, so its answer can reset the cursor. */
type CalendarResult = EconCalendarLoadResult & { forced?: boolean };
const loadEvents = async (force: boolean): Promise<CalendarResult> => ({
  ...await loadCalendar(force || getCalendarCache()?.fromEarlierRun === true), forced: force,
});
const cachedEvents = () => getCalendarCache();

function EconCalendarPane({ focused, width, height }: PaneProps) {
  // loadCalendar serves a fresh cache without a request, so the pane can always
  // ask and still follow the global cadence once the cache goes stale.
  const language = useAppLanguage();
  const chinese = language === "zh-CN";
  const paneVisible = usePaneVisible();
  const calendar = useAsyncResource<CalendarResult>(loadEvents, { initialData: cachedEvents, deferLoad: !paneVisible });
  // A load made elsewhere, such as the print watch asking while a release is
  // due, reaches the open pane through the cache; the newer of the two wins.
  const [cacheVersion, setCacheVersion] = useState(0);
  useEffect(() => subscribeCalendar(() => setCacheVersion((version) => version + 1)), []);
  const cached = useMemo(() => getCalendarCache(), [cacheVersion]);
  const shown: CalendarResult | null = cached && (!calendar.data || cached.fetchedAt > calendar.data.fetchedAt) ? cached : calendar.data;
  useEffect(() => {
    if (shown === cached && calendar.savedAt != null) calendar.load();
  }, [cached, calendar.load, calendar.savedAt, shown]);
  const currentEvents = shown?.data ?? NO_EVENTS;
  const stale = shown?.stale ?? false;
  const fetchedAt = shown?.fetchedAt ?? null;
  // A cache that could not be refreshed arrives as a result, not a failure.
  const currentError = calendar.error ?? (calendar.loading || (!shown && !calendar.error) || shown?.source === "stale-fallback" ? null : shown?.refreshError ?? null);
  // The selected row and the open event are remembered by event id, so a
  // reload or a shared layout comes back to the same release.
  const [selectedKey, setSelectedKey] = usePluginPaneState<string | null>("selectedKey", null);
  // A level a caller named (`fn ECO --impact all`) is where a new pane opens; a level the reader picks is kept.
  const [impactSetting] = usePaneSettingValue<string>("impact", "");
  const openingImpact = FILTER_CYCLE.find((level) => level === impactSetting) ?? DEFAULT_IMPACT_FILTER;
  const [impactFilter, setImpactFilter] = usePluginPaneState<ImpactFilter>("impactFilter", openingImpact);
  const [chosenCountry, setCountryFilter] = usePluginPaneState<CountryFilter>("countryFilter", "all");
  // Countries a caller named (`ECO MX,BR`, `fn ECO --country MX`) are shown once per request; a later choice is the reader's.
  const pane = usePaneInstance();
  const [countrySetting] = usePaneSettingValue<string>("country", "");
  const requestedCountry = pane?.params?.country || countrySetting || null;
  const countryRequest = pane?.params?.country ? `${pane.params.country}|${pane.params.tabAt ?? ""}`
    : countrySetting ? `setting|${countrySetting}` : "";
  const [shownCountryRequest, setShownCountryRequest] = usePluginPaneState("countryRequest", "");
  const countryPending = !!countryRequest && countryRequest !== shownCountryRequest;
  const countryFilter: CountryFilter = countryPending && requestedCountry ? requestedCountry : chosenCountry;
  useEffect(() => {
    if (!countryPending || !requestedCountry) return;
    setShownCountryRequest(countryRequest);
    setCountryFilter(requestedCountry);
  }, [countryPending, countryRequest, requestedCountry, setCountryFilter, setShownCountryRequest]);
  const [now, setNow] = useState(Date.now());
  // The day the calendar lists from (`ECO US 2026-11-10`, the Date field, `fn ECO --from`); empty lists it as it
  // opens, on the present. A day before today reads the stored calendar, which keeps each release and its figures
  // after the current calendar has dropped it.
  const [fromDay, setFromDay] = usePaneSettingValue<string>("from", "");
  const dateField = useDraftField(fromDay);
  const [dateError, setDateError] = useState<string | null>(null);
  const pastFrom = fromDay && fromDay < new Date(now).toISOString().slice(0, 10) ? fromDay : null;
  const loadStored = useCallback(async () => ({ day: pastFrom!, read: await loadCalendarFrom(pastFrom!) }), [pastFrom]);
  const storedResource = useAsyncResource(pastFrom ? loadStored : null);
  const stored = pastFrom && storedResource.data?.day === pastFrom ? storedResource.data.read : null;
  const storedEvents = stored?.events ?? null;
  const awaitingStored = !!pastFrom && !stored && !storedResource.error;
  // A server that keeps no past releases, or one that could not be reached, lists the current calendar instead, and says so.
  const storedUnread = !pastFrom ? null
    : storedResource.error ? i18n.tf("{error}; listing the current calendar", { error: storedResource.error })
    : stored && !stored.events ? (stored.failure ? i18n.tf("Past releases could not be read ({error}); listing the current calendar", { error: stored.failure })
      : calendarText("This server keeps no past releases; listing the current calendar"))
    : null;
  const events = storedEvents ?? currentEvents;
  const loading = awaitingStored || calendar.loading || (!shown && !calendar.error);
  const error = storedEvents ? null : currentError;
  // A day before the first the stored calendar lists says where it starts.
  const storedFrom = stored?.events ? stored.listedFrom ?? stored.storedFrom : null;
  const listedBefore = pastFrom && stored?.events && (storedFrom == null || storedFrom > pastFrom)
    ? storedFrom ? i18n.tf("Listed from {day}; nothing earlier is stored", { day: releaseDay(dayStart(storedFrom)) }) : calendarText("No past releases are stored")
    : null;
  const [openKey, setOpenKey] = usePluginPaneState<string | null>("openKey", null);
  const [search, setSearch] = usePluginPaneState("search", "");
  const searchFocus = useQueryBarSearch();
  const compact = width < 54;
  const [allDates, setAllDates] = usePluginPaneState("allDates", false);
  const upcoming = compact && !allDates && !fromDay;
  const collapsedSearch = compact && !searchFocus.active && !search;
  const editingDate = dateField.active || !!dateError;

  const scrollRef = useRef<ScrollBoxRenderable>(null);
  const headerScrollRef = useRef<ScrollBoxRenderable>(null);

  useAutoRefresh(stale ? null : fetchedAt, calendar.load);

  // In view, a due high-impact print is asked for on the print watch's timing
  // and lands here through the cache; a covered or hidden pane asks nothing.
  useEffect(() => (paneVisible ? retainVisiblePrintRefresh() : undefined), [paneVisible]);
  // Tick every 30s to update the countdown, only while the pane can be seen.
  useEffect(() => {
    if (!paneVisible) return;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(interval);
  }, [paneVisible]);

  const filtered = useMemo(() => events
    .filter((ev) => (!upcoming || isUpcomingRelease(ev, now)) && matchesImpact(ev, impactFilter) && matchesCountry(ev, countryFilter) && (!search.trim() || matchesRelease(ev, search)))
    .sort((a, b) => a.date.getTime() - b.date.getTime()),
  [countryFilter, events, impactFilter, search, upcoming, now, language]);
  const detailEvent = useMemo(
    () => (openKey ? events.find((ev) => ev.id === openKey) ?? null : null),
    [events, openKey],
  );

  // Day headers and the NOW marker between the past and the upcoming events.
  const today = new Date(now);
  const rows = calendarDisplayRows(filtered, now, releaseDay).filter((row) => !upcoming || row.kind !== "now");
  // Rows group by UTC day, so today starts at UTC midnight.
  const todayStart = Math.floor(now / 86_400_000) * 86_400_000;
  // A calendar that stops short of a week ahead says where it stops.
  const listedEnd = shortCalendarEnd(events, todayStart);
  const listedAfter = listedEnd ? i18n.tf("No events listed after {day}", { day: releaseDay(dayStart(listedEnd)) }) : null;
  // Past the listing's end Gloom Cloud lists each central bank's next decision and each country's next CPI release:
  // where the rows shown run past it, the footer says where the releases end and what follows, as the CLI does under
  // its table.
  const releasesThrough = useMemo(() => listingEnd(events), [events]);
  const pastRows = useMemo(() => pastListingRows(filtered, true), [filtered]);
  const pastRowsInFull = useMemo(() => pastListingRows(filtered), [filtered]);

  // Map from eventIdx to flat row index (for scroll tracking)
  const eventIdxToRowIdx = new Map<number, number>();
  let nowRowIdx = -1;
  let nextUpcomingEventIdx = -1;
  let nextUpcomingTime = Number.POSITIVE_INFINITY;
  // The first row of today or later, with the day header and NOW band above it.
  let todayRowIdx = -1;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r]!;
    if (row.kind === "event") {
      eventIdxToRowIdx.set(row.eventIdx, r);
      const eventTime = row.event.date.getTime();
      if (todayRowIdx < 0 && eventTime >= todayStart) {
        todayRowIdx = r;
        while (todayRowIdx > 0 && rows[todayRowIdx - 1]!.kind !== "event") todayRowIdx -= 1;
      }
      if (eventTime > now && eventTime < nextUpcomingTime) {
        nextUpcomingEventIdx = row.eventIdx;
        nextUpcomingTime = eventTime;
      }
    } else if (row.kind === "now") {
      nowRowIdx = r;
    }
  }
  // A day to list from: its first release, with its day header above it; the last release before it when none is that late.
  const fromEventIdx = !fromDay ? -1
    : ((index) => index >= 0 ? index : filtered.length - 1)(filtered.findIndex((ev) => dateKey(ev.date) >= fromDay));
  let fromRowIdx = fromEventIdx >= 0 ? eventIdxToRowIdx.get(fromEventIdx) ?? -1 : -1;
  while (fromRowIdx > 0 && rows[fromRowIdx - 1]!.kind !== "event") fromRowIdx -= 1;
  // Without a remembered row the pane sits at the present: the next release,
  // or the latest one once the week's releases are all out; or at the day it lists from.
  const anchorEventIdx = fromDay ? fromEventIdx : nextUpcomingEventIdx;
  const rememberedIdx = filtered.findIndex((ev) => ev.id === selectedKey);
  const selectedIdx = rememberedIdx >= 0 ? rememberedIdx
    : anchorEventIdx >= 0 ? anchorEventIdx : Math.max(0, filtered.length - 1);

  // The present at the top of the table: NOW a few rows down for context, but
  // never above today, so a Saturday opens on NOW and Monday rather than on
  // Friday's last releases. Asked for on open, on a filter change and on a
  // forced reload; it holds until the user scrolls or moves the selection.
  const presentRowIdx = upcoming ? 0 : fromDay ? fromRowIdx : nowRowIdx >= 0 ? Math.max(0, todayRowIdx, nowRowIdx - 3) : -1;
  const [presentRequest, setPresentRequest] = useState(1);
  const [presentAnchor, setPresentAnchor] = useState<{ index: number; version: number; align?: "center" } | null>(null);
  const servedPresentRequest = useRef(0);
  useEffect(() => {
    // A day before today waits for the stored calendar, so the table is not placed on the current one first.
    if (servedPresentRequest.current === presentRequest || filtered.length === 0 || awaitingStored) return;
    // On open the selection moves to the next release (or the day listed from) as well.
    if (servedPresentRequest.current === 0 && anchorEventIdx >= 0) {
      setSelectedKey(filtered[anchorEventIdx]?.id ?? null);
    }
    servedPresentRequest.current = presentRequest;
    setPresentAnchor(presentRowIdx >= 0 ? { index: presentRowIdx, version: presentRequest } : null);
  }, [awaitingStored, filtered.length, presentRequest]);
  const returnToPresent = useCallback(() => setPresentRequest((request) => request + 1), []);
  // A new day to list from, from the field or a command, places the table on it.
  const shownFrom = useRef(fromDay);
  useEffect(() => {
    if (shownFrom.current === fromDay) return;
    shownFrom.current = fromDay;
    setSelectedKey(null);
    returnToPresent();
  }, [fromDay, returnToPresent, setSelectedKey]);
  const selectDate = useCallback((value: string) => {
    try {
      const next = econCalendarDay(value.trim() === calendarText("Today") ? "" : value);
      setFromDay(next);
      dateField.setDraft(next);
      setDateError(null);
      dateField.leave();
      // The same day again goes back to it.
      if (next === fromDay) {
        setSelectedKey(null);
        returnToPresent();
      }
    } catch (failure) {
      setDateError(errorMessage(failure));
    }
  }, [dateField, fromDay, returnToPresent, setFromDay, setSelectedKey]);
  const leavePresent = useCallback(() => setPresentAnchor(null), []);

  // A release an alert opened the calendar on: its row selected, in the middle of the table, past a filter, a search
  // or an open release that hid it. It takes the table from the present, and holds the same way. A release the
  // calendar no longer lists leaves the pane as it was.
  const requestedRelease = useSyncExternalStore(subscribeCalendarReleaseRequest, getCalendarReleaseRequest, getCalendarReleaseRequest);
  const releasesShown = useRef(0);
  useEffect(() => {
    if (!requestedRelease || events.length === 0) return;
    const release = events.find((ev) => ev.id === requestedRelease);
    if (!release) {
      clearCalendarReleaseRequest();
      return;
    }
    // What hides the row is let go, and the row is in the list on the next render.
    if (upcoming && !isUpcomingRelease(release, now)) setAllDates(true);
    if (!matchesImpact(release, impactFilter)) setImpactFilter("all");
    if (!matchesCountry(release, countryFilter)) setCountryFilter("all");
    if (search.trim() && !matchesRelease(release, search)) setSearch("");
    const index = eventIdxToRowIdx.get(filtered.indexOf(release));
    if (index == null) return;
    clearCalendarReleaseRequest();
    setOpenKey(null);
    setSelectedKey(release.id);
    releasesShown.current += 1;
    setPresentAnchor({ index, version: -releasesShown.current, align: "center" });
  }, [countryFilter, events, filtered, impactFilter, requestedRelease, search, upcoming, now, setAllDates, language]);

  const selectImpactFilter = useCallback((value: ImpactFilter) => {
    setImpactFilter(value);
    setSelectedKey(null);
    returnToPresent();
  }, [returnToPresent, setImpactFilter, setSelectedKey]);
  const selectCountryFilter = useCallback((value: CountryFilter) => {
    setCountryFilter(value);
    setSelectedKey(null);
    returnToPresent();
  }, [returnToPresent, setCountryFilter, setSelectedKey]);
  const showAllEvents = useCallback(() => {
    if (compact) setAllDates(true);
    setImpactFilter("all");
    setCountryFilter("all");
    setSearch("");
    setSelectedKey(null);
    returnToPresent();
  }, [compact, returnToPresent, setAllDates, setCountryFilter, setImpactFilter, setSearch, setSelectedKey]);
  const cycleImpactFilter = useCallback((step: 1 | -1) => {
    setImpactFilter((prev) => FILTER_CYCLE[(FILTER_CYCLE.indexOf(prev) + step + FILTER_CYCLE.length) % FILTER_CYCLE.length]!);
    setSelectedKey(null);
    returnToPresent();
  }, [returnToPresent, setImpactFilter, setSelectedKey]);
  const cycleCountryFilter = useCallback((step: 1 | -1) => {
    setCountryFilter((prev) => COUNTRY_CYCLE[(COUNTRY_CYCLE.indexOf(prev) + step + COUNTRY_CYCLE.length) % COUNTRY_CYCLE.length]!);
    setSelectedKey(null);
    returnToPresent();
  }, [returnToPresent, setCountryFilter, setSelectedKey]);

  // A forced reload goes back to the present once it answers.
  const forcedResult = calendar.savedAt === null && calendar.data?.forced ? calendar.data : null;
  useEffect(() => {
    if (!forcedResult) return;
    setSelectedKey(null);
    returnToPresent();
  }, [forcedResult, returnToPresent, setSelectedKey]);

  const handleRootKeyDown = useCallback((event: DataTableKeyEvent) => (
    handleRefreshKey(event, () => calendar.reload(), { stopPropagation: true })
  ), [calendar.reload]);

  // The desktop and the web lead each country's code with its flag.
  const desktop = useUiCapabilities().nativePaneChrome === true;
  const flagged = desktop && !compact;
  // The reader's clock: the timezone setting, else the system's, as news and footers read their times. UTC stands
  // beside it where both fit.
  const readerZone = readerTimeZone(useReaderClockZone());
  // `awaiting` under Actual on a release past its time: the column keeps the word whole.
  const actualNote = useMemo(() => actualNoteWidth(filtered, now, events), [events, filtered, now]);
  const countryShown = countryColumnShown(countryFilter);
  const displayNameWidth = useMemo(() => chinese
    ? filtered.reduce((max, event) => Math.max(max, displayWidth(releaseName(event, countryShown))), 0)
    : undefined, [chinese, filtered, countryShown]);
  const { columns: rawColumns, exportColumns, exportInReaderOrder } = useMemo(
    () => econCalendarColumns({
      width, events: filtered, countryFilter, impactFilter, flagged, readerZone, actualNote, upcoming, displayNameWidth,
      readerCrossDayWidth: chinese ? 10 : 9,
      minCompactValueWidth: chinese ? 4 : 3,
    }),
    [actualNote, chinese, countryFilter, filtered, flagged, impactFilter, readerZone, width, upcoming, displayNameWidth],
  );
  const columns = useMemo(() => rawColumns.map((column) => ({
    ...column,
    displayLabel: calendarText(column.label),
    title: column.title ? calendarText(column.title) : undefined,
  })), [rawColumns, language]);
  const separatorBg = blendHex(colors.bg, colors.border, 0.3);
  // The calendar has events and the filters hid them all: say which, with the way back.
  // Countries named one by one with nothing in the calendar: a quiet window there, or one the calendar does not cover
  // (EG, NG), said plainly.
  const unscheduled = useMemo(() => countriesWithoutEvents(countryFilter, events), [countryFilter, events]);
  const absent = useMemo(() => countriesNotInCalendar(countryFilter, events), [countryFilter, events]);
  const quiet = unscheduled.filter((code) => !absent.includes(code));
  function emptyTitle() {
    if (!events.length) return null;
    if (unscheduled.length && unscheduled.length === countryFilter.split(",").length) {
      const notes: string[] = [];
      if (absent.length) notes.push(chinese
        ? i18n.tf("{regions} not in calendar", { regions: absent.join("、") })
        : notInCalendarMessage(absent));
      if (quiet.length) {
        const day = releasesThrough ? releaseDay(dayStart(releasesThrough)) : null;
        if (chinese) {
          notes.push(i18n.tf("No scheduled releases for {regions} in this window", { regions: quiet.join("、") }));
          if (day) notes.push(i18n.tf("releases through {day}", { day }));
        } else notes.push(noScheduledReleasesMessage(quiet, day));
      }
      return notes.join(chinese ? "，" : " ").replace(/\.$/, "");
    }
    if (search.trim()) return i18n.tf("No releases matching “{query}” with these filters", { query: search.trim() });
    const title = filteredEmptyTitle(impactFilter, countryFilter);
    return chinese && title ? calendarText("No events match these filters") : title;
  }
  const filterEmptyTitle = !filtered.length ? emptyTitle() : null;
  const emptyStateHint = !loading && !error
    ? [
        impactFilter !== "all" ? i18n.tf("impact: {level}", { level: calendarText(impactFilter) }) : null,
        countryFilter !== "all" ? i18n.tf("country: {region}", { region: countryFilter }) : null,
      ].filter(Boolean).join(" · ") || undefined
    : undefined;

  const selectedEvent = filtered[selectedIdx];
  const nextEvent = nextUpcomingEventIdx >= 0 ? filtered[nextUpcomingEventIdx] : undefined;
  // On a narrow calendar the selected release has no PRIOR column. Keep its
  // comparison and its own countdown together as the reader moves down the list.
  const compactEvent = upcoming || (columns.some((column) => column.id === "release") && (focused || selectedEvent === nextEvent))
    ? selectedEvent : undefined;
  const countdownEvent = compactEvent ?? nextEvent;
  const countdown = !countdownEvent || countdownEvent.actual ? null
    : hasNoReleaseTime(countdownEvent) ? releaseDay(countdownEvent.date)
    : countdownEvent.date.getTime() > now ? releaseCountdown(countdownEvent.date.getTime() - now) : null;
  const prior = compactEvent?.prior ? econFigureCell("prior", compactEvent, now, events).text : null;
  const nextText = compactEvent
    ? [prior ? i18n.tf("Prior {figure}", { figure: prior }) : null, countdown?.replace(/^in /, "In "), !prior && countdown && !upcoming ? releaseName(compactEvent) : null].filter(Boolean).join(" · ")
    : nextEvent && countdown ? i18n.tf("Next {when} · {name}", { when: countdown, name: releaseName(nextEvent) }) : null;
  // The cached first paint is being replaced; its age only counts once a load has answered.
  const showStale = stale && shown?.source !== "stale-fallback" && (!loading || calendar.updatedAt !== null);
  // An empty list says it in its empty state instead.
  const listedAfterStatus = listedAfter && !detailEvent && filtered.length > 0 ? listedAfter : null;
  // What the High filter, where the calendar opens, leaves out, and the key that lists it (Shift+F steps back to All).
  const hiddenCount = useMemo(() => lowerImpactHidden(events, impactFilter, countryFilter), [countryFilter, events, impactFilter]);
  // The dash under Forecast on the row in hand, while its consensus is not in yet.
  const focusedEvent = detailEvent ?? filtered[selectedIdx];
  const noConsensus = !!focusedEvent && awaitsConsensus(focusedEvent);
  // The row in hand is past its time and its figure is not in yet: when it was due, or that the source has none.
  const focusedGap = focusedEvent ? figureGap(focusedEvent, now, events) : null;
  // A US CPI y/y BLS could not publish says why, as `econ` does under its table.
  const unpublished = focusedEvent ? calendarText(cpiCalendarYearGapReason(focusedEvent) ?? "") : null;
  const awaitedFigure = focusedEvent && focusedGap ? releaseGap(focusedEvent, focusedGap) : null;
  // The blank time on the row in hand, with why: a bank whose calendar gives the day and not the time.
  const noTimeNote = focusedEvent && hasNoStatedTime(focusedEvent)
    ? (chinese ? calendarText(focusedEvent.timeNote!) : noTimeNoteText(focusedEvent.timeNote!))
    : null;
  // What the ⚠ says of the row in hand, whichever it is, so a move of the cursor is no new warning: `Selected release: due 13:30 UTC, awaiting figure.`
  const aboutRelease = (note: string) => i18n.tf("Selected release: {note}", { note });
  const pastListingStatus = (!upcoming || (focusedEvent && releasesThrough && dateKey(focusedEvent.date) > releasesThrough)) && pastRows && releasesThrough && !detailEvent && !listedAfterStatus
    ? i18n.tf("releases listed through {day}, then {items}", { day: releaseDay(dayStart(releasesThrough)), items: calendarText(pastRows) }) : null;
  const calendarStatus = useMemo<PaneFooterSegment[]>(() => [
    ...(nextText && !detailEvent ? [{ id: "next", parts: [{ text: nextText, tone: "muted" as const }] }] : []),
    ...(upcoming && selectedEvent && !detailEvent ? [{
      id: "details", parts: [{ text: calendarText("Details ↵") }], label: calendarText("Release details"), onPress: () => setOpenKey(selectedEvent.id),
    }] : []),
    ...(listedAfterStatus ? [{ id: "listed-after", notice: listedAfterStatus, parts: [{ text: listedAfterStatus, tone: "warning" as const }] }] : []),
    ...(pastListingStatus ? [{ id: "listed-through", parts: [{ text: pastListingStatus, tone: "muted" as const }],
      variants: [[{ text: i18n.tf("releases through {day}", { day: releaseDay(dayStart(releasesThrough!)) }), tone: "muted" as const }]] }] : []),
    ...(showStale ? [{ id: "stale", notice: i18n.t("The calendar is out of date."), parts: [{ text: calendarText("STALE"), tone: "warning" as const }] }] : []),
    ...(storedUnread ? [{ id: "stored-unread", notice: storedUnread, parts: [{ text: storedUnread, tone: "warning" as const }],
      variants: [[{ text: calendarText("past releases unread"), tone: "warning" as const }]] }] : []),
    ...(listedBefore && !detailEvent ? [{ id: "listed-before", notice: listedBefore, parts: [{ text: listedBefore, tone: "warning" as const }] }] : []),
    // Behind the warnings, so a narrow footer gives it up before them.
    // The blank time first: of the row in hand's notes it is the one the row cannot say itself.
    ...(noTimeNote ? [{ id: "no-time", notice: aboutRelease(noTimeNote), parts: [{ text: noTimeNote, tone: "muted" as const }],
      variants: [[{ text: calendarText("no time stated"), tone: "muted" as const }]] }] : []),
    ...(unpublished ? [{ id: "not-published", notice: aboutRelease(unpublished), parts: [{ text: unpublished, tone: "muted" as const }],
      variants: [[{ text: calendarText("not published"), tone: "muted" as const }]] }] : []),
    ...(awaitedFigure && !unpublished ? [{ id: "awaiting-figure", notice: aboutRelease(awaitedFigure), parts: [{ text: awaitedFigure, tone: "warning" as const }],
      variants: [[{ text: focusedGap === "none" ? calendarText("no figure") : calendarText("awaiting figure"), tone: "warning" as const }]] }] : []),
    ...(noConsensus ? [{ id: "no-consensus", notice: i18n.t("A dash under Forecast means that no consensus is published yet."), parts: [{ text: calendarText(NO_CONSENSUS_NOTE), tone: "muted" as const }],
      variants: [[{ text: calendarText("no consensus yet"), tone: "muted" as const }]] }] : []),
  ], [language, awaitedFigure, detailEvent, upcoming, selectedEvent, setOpenKey, unpublished, focusedGap, listedAfterStatus, listedBefore, nextText, noConsensus, noTimeNote, pastListingStatus, releasesThrough, showStale, storedUnread]);
  // A report of the pane (`gloom fn ECO`) says it too.
  const listedThrough = listedEnd;
  useRemoteUiNode(listedAfter && listedThrough ? {
    role: "report-notice",
    label: "Listed through",
    getMetadata: () => ({ text: listedAfter, key: "listedThrough", value: listedThrough }),
  } : null);
  useRemoteUiNode(pastListingStatus && releasesThrough ? {
    role: "report-notice",
    label: "Releases listed through",
    getMetadata: () => ({
      text: `No releases listed after ${releasesThrough}; the rows after it are ${pastRowsInFull}.`,
      key: "releasesListedThrough",
      value: releasesThrough,
    }),
  } : null);
  useRemoteUiNode(hiddenCount > 0 ? {
    role: "report-notice",
    label: "Lower-impact hidden",
    getMetadata: () => ({
      text: `${hiddenCount} lower-impact ${hiddenCount === 1 ? "release" : "releases"} hidden: add --impact all to list them.`,
      key: "lowerImpactHidden",
      value: hiddenCount,
    }),
  } : null);
  usePaneStatusFooter({
    registrationId: "econ-calendar",
    loading,
    error,
    emptyResult: !!shown && !rows.length && !detailEvent,
    info: calendarStatus,
  });
  // The filter keys step through the choices; Shift steps back. The pane menu
  // also offers each filter as a direct choice.
  const listOpen = !detailEvent;
  usePaneFooter("econ-calendar:filters", () => {
    if (!listOpen) return null;
    const filters = [
      { id: "impact", key: "f", label: translatedHintLabel("Impact", " impact"), title: t("Next Impact"), onPress: () => cycleImpactFilter(1) },
      { id: "region", key: "c", label: translatedHintLabel("Region", " region"), title: t("Next Region"), onPress: () => cycleCountryFilter(1) },
      // The day to list from, as GC and CTM take theirs.
      { id: "date", key: "d", label: translatedHintLabel("Date", "ate"), title: t("List From a Date"), onPress: dateField.focus },
    ];
    return {
      hints: compact ? [] : filters,
      keys: [
        ...(compact ? filters : []),
        ...(collapsedSearch ? [{ id: "search", key: "/", label: t("Search"), onPress: searchFocus.focus }] : []),
        { id: "impact-back", key: "Shift+F", label: "", onPress: () => cycleImpactFilter(-1) },
        { id: "region-back", key: "Shift+C", label: "", onPress: () => cycleCountryFilter(-1) },
      ],
    };
  }, [compact, cycleCountryFilter, cycleImpactFilter, dateField.focus, listOpen, collapsedSearch, searchFocus.focus]);

  const openDisplayRow = useCallback((row: DisplayRow) => {
    if (row.kind !== "event") return;
    setOpenKey(row.event.id);
  }, [setOpenKey]);
  const renderSectionHeader = useCallback((row: DisplayRow) => {
    if (row.kind === "separator") {
      return {
        text: upcoming ? row.label.replace(/^TOMORROW/, "Tomorrow").replace(/^TODAY/, "Today") : row.label,
        backgroundColor: separatorBg,
        color: colors.textBright,
        attributes: TextAttributes.BOLD,
      };
    }
    if (row.kind === "now") {
      // A filled band instead of repeated rule characters, so the desktop
      // webview paints a real background rather than terminal glyphs.
      return {
        text: " " + calendarText("NOW") + " ",
        color: colors.warning,
        backgroundColor: blendHex(colors.bg, colors.warning, 0.22),
        attributes: TextAttributes.BOLD,
      };
    }
    return null;
  }, [separatorBg, upcoming, language]);
  const rawCell = useCallback((
    row: DisplayRow,
    column: EconCalendarColumn,
  ): DataTableCell => {
    if (row.kind !== "event") return { text: "" };

    const ev = row.event;
    switch (column.id) {
      case "time":
        // A bank that states no time has a dash here, and the footer and its detail say why; an all-day event (a plenum,
        // an election) says so.
        return { text: hasNoStatedTime(ev) ? MISSING_VALUE : isAllDayEvent(ev) ? "All day" : timeLabel(ev.date), color: colors.textMuted };
      case "readerTime":
        // The reader's clock has no time to give a bank that states none: the same dash as its time.
        return {
          text: !readerZone ? "" : hasNoStatedTime(ev) ? MISSING_VALUE : hasNoReleaseTime(ev) ? "" : zonedClock(ev.date.getTime(), readerZone).label,
          color: colors.textMuted,
        };
      case "impact": {
        const indicator = impactIndicator(ev.impact);
        return {
          text: indicator.text,
          color: indicator.color,
        };
      }
      case "country": {
        // The ISO code, led on the desktop by the flag drawn as art, never a
        // flag emoji: emoji widths do not match a fixed column and pushed the
        // right-hand columns off the pane. A national euro-area release is
        // its member's (DE for German Ifo), the ECB's the euro area's.
        const country = eventCountry(ev);
        return withCountryFlag({ text: country, color: colors.textMuted }, country, flagged);
      }
      case "event": {
        // Beside its country a name leaves out the country's adjective; the export writes it whole.
        const name = econEventName(ev);
        const full = listedEventName(ev, countryShown);
        const listed = compact ? compactReleaseName(full) : full;
        return { text: listed, color: colors.text, ...listed === name ? {} : { value: name } };
      }
      case "forecast": {
        const cell = econFigureCell("forecast", ev, now, events);
        return upcoming && ev.forecast ? { ...cell, color: colors.textBright } : cell;
      }
      case "release":
      case "actual":
      case "prior":
        return econFigureCell(column.id, ev, now, events);
    }
  }, [compact, countryShown, events, flagged, now, readerZone, upcoming]);

  const dateControl = draftTextFilter(dateField, focused && !detailEvent, "date", "Date", t("today"), selectDate, fromDay);
  const dateRange = {
    id: "dates", label: "Dates", inline: desktop, navigation: false as const, value: fromDay || (upcoming ? "next" : "all"),
    options: [{ value: "next", label: t("Upcoming") }, { value: "all", label: t("All dates") },
      ...(fromDay ? [{ value: fromDay, label: fromDay }] : []),
      { value: "date", label: t("Go to date…") }],
    onChange: (choice: string) => {
      if (choice === "date" || choice === fromDay) { dateField.focus(); return; }
      setDateError(null);
      setFromDay("");
      setAllDates(choice === "all");
      setSelectedKey(null);
      returnToPresent();
    },
  };
  const fullLabels = desktop && compact && width >= 40 && collapsedSearch;
  const filterControls = (
    <QueryBar
      width={width}
      leading={desktop && collapsedSearch && !editingDate ? (
        <Button label="Search releases" title={t("Search releases (/)")} compact flush variant="plain" onPress={searchFocus.focus}>
          <Icon name="search" color={colors.textDim} />
        </Button>
      ) : undefined}
      search={collapsedSearch ? undefined : { value: search, onChange: setSearch, placeholder: "PMI, Caixin, GDPNow…", focused: focused && !detailEvent, ...searchFocus.searchProps }}
      filters={compact && editingDate ? [dateControl] : compact && searchFocus.active ? [] : [
        ...(compact ? [dateRange] : []),
        { id: "impact", label: "Impact", inline: desktop || !compact, value: impactFilter, defaultValue: DEFAULT_IMPACT_FILTER,
          options: FILTER_CYCLE.map((value) => ({ value, label: value === "all" && hiddenCount
            ? tf("All (+{count})", { count: hiddenCount })
            : tc("calendar", fullLabels ? `${IMPACT_LABELS[value]} impact` : IMPACT_LABELS[value]) })),
          onChange: (value: string) => selectImpactFilter(value as ImpactFilter) },
        { id: "region", label: "Region", inline: desktop || !compact, value: countryFilter, defaultValue: "all",
          // Countries a command named stay a choice beside the regions while they are shown.
          options: [...COUNTRY_CYCLE, ...(COUNTRY_CYCLE.includes(countryFilter) ? [] : [countryFilter])]
            .map((value) => ({ value, label: value === "all" ? t(fullLabels ? "All countries" : "All") : value.split(",").join(", ") })),
          onChange: (value: string) => selectCountryFilter(value as CountryFilter) },
        ...(compact ? [] : [dateControl]),
      ]}
      meta={!compact && selectedEvent ? releaseDay(selectedEvent.date, today) : undefined}
    />
  );
  const rootBefore = dateError ? (
    <Box flexDirection="column" width={width}>
      {filterControls}
      <Notice tone="negative">{chinese ? calendarText("Enter a valid start date (YYYY-MM-DD) or today.") : dateError}</Notice>
    </Box>
  ) : filterControls;

  // The export reads the original release and figure cells, including the publisher's full name.
  const renderCell = useCallback((row: DisplayRow, column: EconCalendarColumn): DataTableCell => {
    const cell = rawCell(row, column);
    if (!chinese || row.kind !== "event") return cell;
    const event = row.event;
    let text = cell.text;
    if (column.id === "event") {
      const name = releaseName(event, countryShown);
      text = compact && name === listedEventName(event, countryShown) ? compactReleaseName(name) : name;
    } else if (column.id === "readerTime" && readerZone && !hasNoReleaseTime(event)) {
      const clock = zonedClock(event.date.getTime(), readerZone);
      if (clock.date !== dateKey(event.date)) text = calendarText(clock.date > dateKey(event.date) ? "Next day" : "Previous day") + " " + clock.time;
    } else if (column.id === "release" && text.startsWith("Est ")) {
      text = i18n.tf("Est {figure}", { figure: text.slice(4) });
    } else if (column.id === "impact" || column.id === "time" || cell.value === null) {
      text = calendarText(text);
    }
    return text === cell.text ? cell : { ...cell, text, reportText: cell.text };
  }, [rawCell, chinese, compact, countryShown, readerZone]);

  const detailContent = detailEvent ? (
    <EconDetailView
      event={detailEvent}
      calendar={events}
      width={width}
      height={Math.max(height - 1, 1)}
      focused={focused}
    />
  ) : (
    <Box flexGrow={1} />
  );

  return (
    <DataTableStackView<DisplayRow, EconCalendarColumn>
      focused={focused && !searchFocus.active && !dateField.active}
      detailOpen={!!detailEvent}
      onBack={() => setOpenKey(null)}
      detailTitle={detailEvent ? releaseName(detailEvent) : undefined}
      detailContent={detailContent}
      rootWidth={width}
      rootHeight={Math.max(1, height - 1 - (dateError ? 1 : 0))}
      rootBefore={rootBefore}
      onRootKeyDown={handleRootKeyDown}
      selection={{
        kind: "index",
        selectedIndex: eventIdxToRowIdx.get(selectedIdx) ?? selectedIdx,
        onChange: (_index, row) => {
          leavePresent();
          if (row.kind === "event") setSelectedKey(row.event.id);
        },
      }}
      scrollToIndex={presentAnchor?.index}
      scrollToIndexAlign={presentAnchor ? presentAnchor.align ?? "start" : "nearest"}
      scrollToIndexVersion={presentAnchor?.version ?? 0}
      onBodyScrollActivity={(source) => {
        if (source === "user") leavePresent();
      }}
      columns={columns}
      columnDropOrder={["time", "prior", "impact", "country", "forecast"]}
      items={rows}
      isNavigable={(row) => row.kind === "event"}
      sortColumnId={null}
      sortDirection="asc"
      headerScrollRef={headerScrollRef}
      scrollRef={scrollRef}
      getItemKey={(row) => row.key}
      onActivate={openDisplayRow}
      renderSectionHeader={renderSectionHeader}
      renderCell={renderCell}
      // Export CSV keeps every figure and the reader's clock at any width: only the table drawn leaves columns out,
      // and what it fits beside the names never decides what the file holds. A column the reader moved stays moved.
      exportCsv={(inReaderOrder) => createDataTableCsv({
        columns: exportInReaderOrder ? inReaderOrder(exportColumns) : exportColumns, items: rows, renderCell: rawCell, renderSectionHeader,
      })}
      selectedTextOverridesCellColor
      status={{ loading: loading && !rows.length, error: !loading && !events.length ? error : null, subject: calendarText("economic events") }}
      emptyContent={filterEmptyTitle ? (
        <Box width="100%" paddingX={1} paddingY={1}>
          <EmptyState title={filterEmptyTitle} actions={<Button label="Show all" compact onPress={showAllEvents} />} />
        </Box>
      ) : undefined}
      emptyStateTitle={listedAfter ?? calendarText("No events")}
      emptyStateHint={emptyStateHint}
    />
  );
}

let stopPrintWatch: (() => void) | null = null;

export const economicCalendarModule: PluginModule = {
  series: FRED_CATALOG_SERIES,
  panes: [{
    id: "econ-calendar",
    reportFreshness: { status: "not-a-feed", basis: "calendar" },
    name: "Economic Calendar",
    shareItem: { argument: true },
    icon: "E",
    component: EconCalendarPane,
    defaultPosition: "right",
    defaultMode: "floating",
    defaultFloatingSize: { width: 100, height: 30 },
    tableExport: true,
    reportOptions: [{
      key: "country",
      type: "string",
      placeholder: "countries",
      description: "Regions or two-letter country codes to list, comma separated: US, G7, EU, or such as MX,BR,ZA",
      example: "--country MX,BR,ZA",
      exampleWithoutArgument: true,
      normalize: (value) => {
        const parsed = parseCountryFilter(value);
        if ("error" in parsed) throw new Error(`${parsed.error} ${COUNTRY_FILTER_HINT}`);
        return parsed.filter;
      },
    }, {
      key: "from",
      type: "string",
      placeholder: "date",
      description: "The first day to list: an earlier day lists the releases since, with their figures",
      example: "--from 2026-11-10",
      exampleWithoutArgument: true,
      normalize: (value) => econCalendarDay(String(value ?? ""), new Date(), "--from"),
    }, {
      key: "impact",
      type: "enum",
      values: [{ value: "high" }, { value: "medium", aliases: ["med"] }, { value: "low" }, { value: "all" }],
      description: "Impact level to list: high (where the calendar opens, leaving out most PMIs), medium, low or all",
      example: "--impact all",
      exampleWithoutArgument: true,
    }],
    settings: {
      title: "Economic Calendar Settings",
      fields: [{
        key: ECON_PRINT_NOTIFICATIONS_ENABLED_KEY,
        label: "Notifications",
        description: "Notify when a high-impact release prints, even while this pane is closed.",
        type: "toggle",
        storage: "plugin",
      }],
    },
  }],
  paneTemplates: [{
    id: "econ-calendar-pane",
    paneId: "econ-calendar",
    label: "Economic Calendar",
    description: "Upcoming economic events, releases, and indicators.",
    // "econ" stays a keyword so the old ECON prefix still finds this pane.
    keywords: ["econ", "economic", "calendar", "events", "macro", "releases", "fed", "cpi", "gdp", "rate decision", "ipca",
      "brazil inflation", "pmi", "ism", "purchasing managers", "flash pmi", "jobs report", "nfp", "payrolls", "nonfarm"],
    // ECO MX,BR opens the calendar on those countries.
    shortcut: {
      prefix: "ECO",
      argKind: "text", argOnlySelects: true,
      argPlaceholder: "countries, date",
      argOptional: true,
      openWithoutArg: true,
      argOptions: () => [
        { value: "US", label: "United States" },
        { value: "G7", label: "G7" },
        { value: "EU", label: "Euro area" },
        { value: "MX,BR,ZA,IN,KR", label: "Mexico, Brazil, South Africa, India and Korea" },
      ],
    },
    // `ECO US 2026-11-10` lists the US from that day; a command without a day lists from today.
    createInstance: (_context, options) => {
      const typed = options?.arg?.trim();
      if (!typed) return { settings: { from: "" } };
      const parsed = parseEcoArgument(typed);
      if ("error" in parsed) throw new Error(parsed.error);
      return {
        settings: { from: parsed.from },
        ...parsed.country ? { params: commandRequestParams({ country: parsed.country }) } : {},
      };
    },
  }],
  setup(ctx) {
    attachEconCalendarPersistence(ctx.persistence);
    stopPrintWatch?.();
    stopPrintWatch = setupHighImpactPrintNotifications(ctx);
  },
  dispose() {
    stopPrintWatch?.();
    stopPrintWatch = null;
    resetEconCalendarPersistence();
  },
};
