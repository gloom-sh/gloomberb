import { THEME_PERIODS, type ThemeMember, type ThemeMembersPayload, type ThemeSummary, type ThemesPayload } from "../../../../api-client/themes";
import { EXTENDED_SESSION_LABELS, type ExtendedSession } from "../../../../market-data/market/status";
import { extendedPriceColumn } from "../../shared/extended-print";
import { argumentText } from "../../shared/headless-options";
import type { HeadlessPaneColumn, HeadlessPaneDefinition, HeadlessPaneFreshness } from "../../../../types/plugin";
import { formatRelativeAge } from "../../../../utils/datetime-format";
import { formatUtcDayTime, newestReportTime, parseReportTime } from "../../../../utils/utc-time";
import { fetchThemeMembers, fetchThemes } from "./client";
import {
  aggregateText, boardClose, boardYtdBase, DEFAULT_SORT, matchTheme, memberExtended, memberExtendedSessions, memberPrice, percent, periodLabel,
  isLiveBoard, noMatchingTheme, SNAPSHOT_STALE_MS, sortMembers, sortThemes, THEME_LISTING_SCOPE,
} from "./model";

/** The period columns; YTD names the close it is measured from, `YTD vs 31 Dec close`. */
const periodColumns = (payload: ThemesPayload | ThemeMembersPayload): HeadlessPaneColumn[] => {
  const base = boardYtdBase(payload);
  return THEME_PERIODS.map((key) => ({ key, header: periodLabel(key, base), align: "right", format: (value) => percent(value as number | null) }));
};

/** The pre-market or after-hours print and its move from the regular close in Price, for the members that have one. */
const extendedColumn = (session: ExtendedSession): HeadlessPaneColumn => extendedPriceColumn(
  session,
  (value, row) => `${memberPrice(value)} ${percent(typeof row.extendedChangePercent === "number" ? row.extendedChangePercent : null)}`,
  { header: `${EXTENDED_SESSION_LABELS[session]} (USD)`, literalHeader: true },
);

/**
 * When a board's figures are from. Outside the regular session they are the
 * completed session's close, so the report is as of that close (its date,
 * from a server that sends no close time), follows NYSE's sessions and says
 * how old the snapshot is, never dated by when the snapshot was put together.
 * A snapshot over 30 minutes old is the news: the report is then dated by it
 * and reads stale, as it does while a session trades and from a server that
 * does not name the close. The snapshot's own time and age ride along.
 */
function boardObservation(payload: ThemesPayload | ThemeMembersPayload, now = Date.now()): {
  metadata: Record<string, unknown>;
  freshness: HeadlessPaneFreshness;
} {
  const assembledAt = Date.parse(payload.asOf);
  const close = boardClose(payload);
  const snapshot = {
    snapshotId: payload.snapshotId,
    stale: payload.stale,
    snapshotAssembledAt: payload.asOf,
    snapshotAgeMinutes: Math.max(0, Math.floor((now - assembledAt) / 60_000)),
    session: payload.session ?? null,
    regularSessionDate: close?.date ?? null,
    regularSessionClosedAt: close?.closedAt ?? null,
  };
  // A Pro account's board is priced from the server's live read while a session trades; outside it the figures are
  // the session's close and the report claims no feed, as the pane's footer names the close instead of "live".
  // Everyone else's, and an older server's, is fifteen minutes delayed.
  const feed = !isLiveBoard(payload) ? { status: "delayed" as const, delayMinutes: 15 } : close ? {} : { status: "live" as const };
  if (close && now - assembledAt <= SNAPSHOT_STALE_MS) {
    return {
      metadata: { asOf: close.closedAt != null ? new Date(close.closedAt).toISOString() : close.date, sessionExchange: "NYSE", ...snapshot },
      freshness: { ...feed, tradingDayMarket: "US", note: `snapshot ${formatRelativeAge(assembledAt, now)}` },
    };
  }
  // While a session trades a basket's prices are each member's quote, older than the snapshot put together from
  // them: a member report is dated by those quotes (memberObservation), the list of baskets by when it was assembled.
  return { metadata: { asOf: payload.asOf, ...snapshot }, freshness: { ...feed, maxAgeMinutes: 30, asOfLabel: "assembled" } };
}

/** When a member's price was quoted, an instant; null from a server that names only its day. */
const quotedAt = (row: ThemeMember): string | null => typeof row.priceObservedAt === "string" && Number.isFinite(Date.parse(row.priceObservedAt))
  ? row.priceObservedAt : null;

/**
 * A member report while a session trades: dated by its members' quote times (each row's `priceAsOf`, newest and,
 * when far apart, oldest), not by when the snapshot was assembled, which the note names. Outside the session the
 * close dates it (boardObservation).
 */
function memberObservation(payload: ThemeMembersPayload, observation: ReturnType<typeof boardObservation>): HeadlessPaneFreshness {
  if (observation.freshness.tradingDayMarket) return observation.freshness;
  const newest = newestReportTime(payload.members.map(quotedAt).filter((time) => time !== null));
  const assembled = parseReportTime(payload.asOf);
  if (!newest || !assembled) return observation.freshness;
  const { asOfLabel: _label, ...freshness } = observation.freshness;
  // The footer's date is the newest quote's: the snapshot's time says only the clock on that day, the day too on another.
  const utcDay = (time: number) => new Date(time).toISOString().slice(0, 10);
  const sameDay = utcDay(Date.parse(newest)) === utcDay(assembled.time);
  const time = sameDay ? new Date(assembled.time).toISOString().slice(11, 16) : formatUtcDayTime(assembled);
  return { ...freshness, observedKey: "priceAsOf", citeOldest: true, note: `snapshot assembled ${time} UTC` };
}

/**
 * The report title names the basket shown, and the word that matched it when
 * that is not the basket's own name: `Thematic baskets | Critical minerals
 * (matched lithium)`, since there is no lithium basket.
 */
function themeReportTitle(query: string | undefined, theme: Pick<ThemeSummary, "id" | "name"> | undefined): string {
  const typed = query?.trim();
  if (!typed) return `Thematic baskets · ${THEME_LISTING_SCOPE}`;
  if (!theme) return `Thematic baskets · ${THEME_LISTING_SCOPE} | ${typed}`;
  const named = [theme.id, theme.name].some((label) => label.toLowerCase() === typed.toLowerCase());
  return `Thematic baskets · ${THEME_LISTING_SCOPE} | ${theme.name}${named ? "" : ` (matched ${typed})`}`;
}

export const themesHeadless: HeadlessPaneDefinition<"rows"> = {
  shape: "rows",
  // The pane's stored snapshot, refreshed every 15 minutes, priced in real time for a Pro account and
  // fifteen minutes delayed otherwise (boardObservation says which, and declares the delay). As in the pane,
  // the payload's stale flags are historical; a snapshot over 30 minutes old is what reads stale
  // (boardObservation, which dates a board outside the regular session by its close).
  freshness: { ignoreStaleFlags: true },
  argument: { kind: "free-text", optional: true, placeholder: "theme", description: "Theme name or keyword, such as nuclear; omit for all themes." },
  options: [],
  discovery: { aliases: ["THEM"], dataRequirements: ["Gloom Cloud stored equity snapshot"],
    limitations: ["Prices and 1D are real-time with Pro and fifteen minutes delayed otherwise; the longer returns start from a snapshot updated every 15 minutes.", "Equal-weight price returns; missing observations reduce coverage.", "Below half coverage a period is unavailable.",
      "Outside the regular session Price, 1D and the returns end at the last regular close; a pre-market or after-hours print is shown beside it and never enters them."] },
  describe: (args, result) => themeReportTitle(args.rawArgument, (result?.metadata as { theme?: ThemeSummary } | undefined)?.theme),
  async load(args, context) {
    const board = await fetchThemes(context.apiClient);
    const argument = argumentText(args.argument);
    if (argument) {
      const theme = matchTheme(board.themes, argument);
      if (!theme) throw new Error(noMatchingTheme(board.themes, argument));
      const data = await fetchThemeMembers(theme.id, context.apiClient);
      const observation = boardObservation(data);
      // Price and 1D are the regular session's; an extended print gets a column only when a member has one.
      const extendedSessions = memberExtendedSessions(data.members);
      const periods = periodColumns(data);
      const textColumns: HeadlessPaneColumn[] = [{ key: "symbol", header: "Ticker" }, { key: "name", header: "Name" },
        { key: "price", header: "Price $", align: "right", format: (value) => memberPrice(value as number | null) },
        periods[0]!, ...extendedSessions.map(extendedColumn), ...periods.slice(1)];
      return { rows: sortMembers(data.members, DEFAULT_SORT).map((row) => {
        const extended = memberExtended(row);
        return { ...row, theme: data.theme.name, priceAsOf: quotedAt(row) ?? row.asOf?.price ?? null, extendedSession: extended?.session ?? null, extendedPrice: extended?.price ?? null,
          extendedChange: extended?.change ?? null, extendedChangePercent: extended?.changePercent ?? null };
      }),
        // Each exported member names its ticker and the time of its own quote; prices are in dollars, returns in percent.
        rowSymbolKey: "symbol", rowAsOfKey: "priceAsOf", unit: "USD", interval: "snapshot",
        textColumns, columns: [...textColumns, { key: "theme", header: "Theme", exportLast: true }],
        complete: !data.stale && data.members.every((row) => row.present && THEME_PERIODS.every((period) => row[period] !== null)),
        unavailableSymbols: data.members.filter((row) => !row.present).map((row) => row.symbol),
        freshness: memberObservation(data, observation),
        metadata: { ...observation.metadata, theme: data.theme } };
    }
    const observation = boardObservation(board);
    const periods = periodColumns(board);
    const missingMembers = board.themes.flatMap((theme) => THEME_PERIODS.flatMap((period, index) => {
      const { covered } = theme.returns[period];
      return covered === theme.memberCount ? [] : [`${theme.name} ${periods[index]!.header}: ${covered} of ${theme.memberCount} members`];
    }));
    const coverageGap = missingMembers.length ? [missingMembers[0], missingMembers.length > 1 ? `${missingMembers.length - 1} other partial returns` : null] : [];
    const incompleteDetail = [board.stale ? "Snapshot marked stale" : null, ...coverageGap].filter(Boolean).join("; ");
    return { rows: sortThemes(board.themes, DEFAULT_SORT).map((row) => ({ name: row.name, memberCount: row.memberCount,
      ...Object.fromEntries(THEME_PERIODS.map((period) => [period, row.returns[period].value])), breadth: row.breadth.value, coverage: row.returns,
      breadthCoverage: row.breadth, best: row.best?.symbol ?? null, worst: row.worst?.symbol ?? null })),
      columns: [{ key: "name", header: "Theme" }, { key: "memberCount", header: "N", align: "right" },
        ...periods.map((column) => ({ ...column, format: (_value: unknown, row: Record<string, unknown>) => aggregateText((row.coverage as typeof board.themes[number]["returns"])[column.key as typeof THEME_PERIODS[number]]) })),
        { key: "breadth", header: "Breadth", align: "right", format: (_value, row) => aggregateText(row.breadthCoverage as typeof board.themes[number]["breadth"], true) },
        { key: "best", header: "Best 1D" }, { key: "worst", header: "Worst 1D" }],
      // Each exported basket names itself; its figures are equal-weight percent returns as of the snapshot.
      rowSymbolKey: "name", unit: "%", interval: "snapshot",
      complete: !incompleteDetail,
      ...(incompleteDetail ? { incompleteDetail } : {}),
      freshness: observation.freshness,
      metadata: observation.metadata };
  },
};
