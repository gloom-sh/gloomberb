import { expect, spyOn, test } from "bun:test";
import { createTestDataProvider, createTestQuote } from "../../../../../test-support/data-provider";
import { apiClient } from "../../../../../api-client";
import type { EarningsCalendarReport } from "../../../../../api-client/earnings";
import type { EarningsEvent } from "../../../../../types/data-provider";
import type { CorporateActionsData } from "../../../../../types/financials";
import { withResolvedEarnings } from "../../../shared/earnings-calendar";
import { createTestTicker } from "../../../../../test-support/ticker";
import { boardReportKind, boardRows, fallbackReport, marketDays, namedReports, ownershipBySymbol, relativeDays } from "../board-model";
import { buildEventRows } from "../../research/event-model";
import { historyRows } from "../history-model";
import { loadBoardReports } from "./board";
import { loadEventCalendar } from "./cache";
import { readListingCalendar } from "./listing-calendar";

const now = Date.parse("2026-12-15T01:00Z");
const today = "2026-12-15";
const estimate = (symbol: string, date: string): EarningsEvent => ({
  symbol, name: symbol, earningsDate: new Date(date), isDateEstimate: true, timing: "BMO",
  epsEstimate: 14, epsActual: null, revenueEstimate: null, revenueActual: null, surprise: null,
});
const actions = (symbol: string): CorporateActionsData => ({
  symbol, dividends: [], splits: [], earnings: [
    { date: "2026-12-31", dateType: "fiscal-period-end" },
    { date: "2026-12-15", dateStatus: "reported" },
    { date: "2026-12-14", dateStatus: "projected" },
    { date: "2027-03-17", dateStatus: "projected", epsEstimate: 6.25, currency: "CNY", epsAnalysts: 12 },
  ],
});

test("a missing calendar row takes the next local announcement, excluding actuals and period ends", async () => {
  const provider = createTestDataProvider({
    getEarningsCalendar: async () => [],
    getCorporateActions: async (symbol) => symbol === "ABC" ? actions(symbol) : { ...actions(symbol), earnings: [] },
  });
  const result = await readListingCalendar(provider, ["ABC:ASX", "XYZ:LSE"], { now });
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ symbol: "ABC:ASX", earningsDate: new Date("2027-03-17"), dateStatus: "projected", dateBasis: "events" });
  expect(fallbackReport(result[0]!, new Map(), today)).toMatchObject({ currency: "CNY", epsEstimate: 6.25, epsAnalysts: 12 });
});

test("a scheduled board meeting overrides a calendar estimate, which overrides the events projection", async () => {
  const provider = createTestDataProvider({
    getQuote: async (symbol) => createTestQuote({ symbol, exchangeName: "HKEX" }),
    getEarningsCalendar: async (symbols) => symbols.map((key) => estimate(key, "2027-03-16")),
    getCorporateActions: async (symbol) => actions(symbol),
  });
  const [projected] = await readListingCalendar(provider, ["0700"], { now, schedule: async () => null });
  expect(projected).toMatchObject({ listingExchange: "HKEX", earningsDate: new Date("2027-03-16"), dateBasis: "calendar", dateStatus: "projected" });
  const [confirmed] = await readListingCalendar(provider, ["0700"], {
    now, schedule: async (key) => key === "0700:HKEX" ? { date: "2027-03-15", basis: "board meeting" } : null,
  });
  const expected = { date: "2027-03-15", dateBasis: "board meeting", dateStatus: "confirmed" };
  expect(withResolvedEarnings(actions("0700"), confirmed, today).earnings[0]).toMatchObject(expected);
  expect(historyRows(null, today, confirmed!, { abroad: true })[0]).toMatchObject(expected);
  const old = fallbackReport(projected!, new Map(), today);
  expect(namedReports([old], [confirmed!], today)).toEqual({ reports: [], uncovered: [confirmed!] });
});

test("an issuer release crosses midnight in the listing session without carrying receipt estimates", async () => {
  const provider = createTestDataProvider({
    getQuote: async (symbol) => createTestQuote({ symbol, exchangeName: "HKEX",
      depositaryPair: { receipt: "NTES", ordinary: ["9999.HK"], ratio: 5 } }),
    getEarningsCalendar: async (symbols) => symbols.includes("NTES")
      ? [{ ...estimate("NTES", "2027-02-10"), releaseAt: "2027-02-10T21:05:00Z" }] : [],
  });
  const [ordinary] = await readListingCalendar(provider, ["9999:HKEX"], { now, schedule: async () => null });
  expect(ordinary).toMatchObject({ symbol: "9999:HKEX", dateBasis: "issuer calendar", dateStatus: "projected",
    earningsDate: new Date("2027-02-11"), timing: "BMO", epsEstimate: null });
  const rows = historyRows(null, today, ordinary!, { abroad: true });
  expect(rows[0]).toMatchObject({ date: "2027-02-11", timing: "bmo", epsEstimate: null });
});

test("the receipt sees its ordinary listing's confirmed date even with only a snapshot quote", async () => {
  const provider = createTestDataProvider({ getEarningsCalendar: async () => [estimate("BABA", "2027-02-17")] });
  const [receipt] = await readListingCalendar(provider, ["BABA"], {
    now, schedule: async (key) => key === "9988:HKEX" ? { date: "2027-02-19", basis: "board meeting" } : null,
  });
  expect(receipt).toMatchObject({ symbol: "BABA", dateStatus: "confirmed", earningsDate: new Date("2027-02-19") });
});

test("the receipt shares an events-only projection without the ordinary share's EPS", async () => {
  const provider = createTestDataProvider({
    getEarningsCalendar: async () => [],
    getCorporateActions: async (symbol, venue) => symbol === "9988" && venue === "HKEX"
      ? actions(symbol) : { ...actions(symbol), earnings: [] },
  });
  const [receipt] = await readListingCalendar(provider, ["BABA"], { now, schedule: async () => null });
  expect(receipt).toMatchObject({ symbol: "BABA", dateBasis: "events", dateStatus: "projected",
    earningsDate: new Date("2027-03-17"), epsEstimate: null, timing: "" });
});

test("watchlist ownership keeps same-symbol companies on different venues separate", () => {
  const watched = (exchange: string) => createTestTicker("SAN", "Company", { exchange, watchlists: ["list"] });
  expect([...ownershipBySymbol([watched("NYSE"), watched("EPA")])]).toEqual([["SAN", "watched"], ["SAN:EPA", "watched"]]);
});

test("an overlapping company name cannot supply a different issuer's report", async () => {
  const provider = createTestDataProvider({
    getQuote: async (symbol) => createTestQuote({ symbol, name: "Sony Financial Group Inc.", exchangeName: "JPX" }),
    search: async () => [{ providerId: "test", symbol: "SONY", exchange: "NYSE", type: "stock", name: "Sony Group Corporation" }],
    getEarningsCalendar: async (keys) => keys.includes("SONY") ? [{ ...estimate("SONY", "2027-02-05"), isDateEstimate: false }] : [],
  });
  expect(await readListingCalendar(provider, ["8729:JPX"], { now, schedule: async () => null })).toEqual([]);
});

test("Events reads a saved bare symbol on its own venue and selects that calendar row", async () => {
  const requested: string[][] = [];
  const provider = createTestDataProvider({
    getEarningsCalendar: async (keys) => {
      requested.push([...keys]);
      return [estimate("SAN", "2099-01-30"), estimate("SAN:EPA", "2099-02-05")];
    },
  });
  const event = await loadEventCalendar(provider, "SAN", "EPA", true);
  expect(requested).toEqual([["SAN:EPA"]]);
  expect(event).toMatchObject({ symbol: "SAN:XPAR", listingExchange: "EPA", earningsDate: new Date("2099-02-05") });
});

test.each(["NTES", "9999:HKEX"])("a board meeting confirms the release time from %s in both sessions", async (source) => {
  const releaseAt = "2027-02-10T21:05:00Z";
  const provider = createTestDataProvider({
    getEarningsCalendar: async () => [
      source === "NTES" ? { ...estimate("NTES", "2027-02-10"), releaseAt, timing: "AMC" }
        : { ...estimate("NTES", "2027-02-11"), timing: "" },
      { ...estimate("9999:HKEX", "2027-02-11"), epsEstimate: 2.8, timing: "", isDateEstimate: false,
        releaseAt: source === "9999:HKEX" ? releaseAt : null },
    ],
  });
  const [receipt, ordinary] = await readListingCalendar(provider, ["NTES", "9999:HKEX"], {
    now, schedule: async (key) => key === "9999:HKEX" ? { date: "2027-02-11", basis: "board meeting" } : null,
  });
  const confirmed = { releaseAt, dateStatus: "confirmed", dateBasis: "board meeting", isDateEstimate: false };
  expect(receipt).toMatchObject({ ...confirmed, symbol: "NTES", earningsDate: new Date("2027-02-10"), timing: "AMC", epsEstimate: 14 });
  expect(ordinary).toMatchObject({ ...confirmed, symbol: "9999:HKEX", earningsDate: new Date("2027-02-11"), timing: "BMO", epsEstimate: 2.8 });
});

test("a published result survives a stale peer estimate and notice until a distinct report is due", async () => {
  const reported = { ...estimate("JD", today), epsActual: 15, dateStatus: "reported" as const };
  const read = (peerDate: string, notice?: string) => readListingCalendar(createTestDataProvider({
    getEarningsCalendar: async () => [reported, estimate("9618:HKEX", peerDate)],
  }), ["JD"], {
    now: Date.parse("2026-12-15T12:00Z"), includeReportedFiling: true,
    schedule: async () => notice ? { date: notice, basis: "board meeting" } : null,
  });
  const actual = { symbol: "JD", dateStatus: "reported", epsActual: 15, earningsDate: new Date(today) };
  expect((await read(today))[0]).toMatchObject(actual);
  expect((await read(today, "2026-12-16"))[0]).toMatchObject(actual);
  expect((await read("2027-03-16", today))[0]).toMatchObject({
    symbol: "JD", dateStatus: "projected", epsActual: null, earningsDate: new Date("2027-03-16"),
  });
  expect((await read(today, "2027-03-17"))[0]).toMatchObject({
    symbol: "JD", dateStatus: "confirmed", epsActual: null, earningsDate: new Date("2027-03-17"),
  });
});

test.each(["2026-12-14", today, "2026-12-16"])("a published result replaces the stale %s board entry and keeps the next quarter", (date) => {
  const owned = new Map([["JD", "watched" as const]]);
  const stored = (day: string) => fallbackReport(estimate("JD", day), owned, "2026-12-14");
  const next = stored("2027-03-16");
  const actual = { ...estimate("JD", today), dateStatus: "reported" as const, epsActual: 15 };
  const { reports, uncovered } = namedReports([stored(date), next], [actual], today);
  const rows = [...reports, ...uncovered.map((event) => fallbackReport(event, owned, today))];
  expect(rows.filter((row) => boardReportKind(row, today) === "upcoming")).toEqual([next]);
  const reported = rows.filter((row) => boardReportKind(row, today) === "reported");
  expect(reported).toHaveLength(1);
  expect(reported[0]).toMatchObject({ symbol: "JD", owned: "watched", date: today, dateStatus: "reported", epsActual: 15, epsEstimate: 14 });
});

const grouped = (date: string) => ({
  ...fallbackReport(estimate("601939:SSE", date), new Map(), today),
  listings: ["601939:SSE", "0939:HKEX"],
});

test("a grouped listing's published result removes only its stale projection and keeps the March quarter", () => {
  const december = grouped("2026-12-16");
  const march = grouped("2027-03-10");
  const actual = { ...estimate("0939:HKEX", today), dateStatus: "reported" as const, epsEstimate: 2, epsActual: 3 };
  const { reports, uncovered } = namedReports([december, march], [actual], today);
  expect(reports).toEqual([march]);
  expect(uncovered).toEqual([actual]);
  expect(reports[0]).toMatchObject({ symbol: "601939:SSE", epsEstimate: 14, epsActual: null });
  expect(fallbackReport(uncovered[0]!, new Map(), today)).toMatchObject({ symbol: "0939:HKEX", epsEstimate: 2, epsActual: 3 });
  expect(namedReports([march], [actual], today).reports).toEqual([march]);
});

test.each(["0939:HKEX", "601939:SSE"])("a %s projection respects a confirmed board date and other quarters", (symbol) => {
  const december = { ...grouped("2026-12-16"), dateStatus: "confirmed" as const };
  const march = grouped("2027-03-10");
  const projection = { ...estimate(symbol, "2026-12-17"), epsEstimate: 2 };
  const day = namedReports([december], [projection], today);
  const visible = [...day.reports, ...day.uncovered.map((event) => fallbackReport(event, new Map(), today))]
    .filter((row) => row.date === december.date);
  expect(visible).toEqual([december]);
  expect(visible[0]).toMatchObject({ symbol: "601939:SSE", dateStatus: "confirmed", epsEstimate: 14 });
  expect(namedReports([december, march], [projection], today)).toEqual({ reports: [december, march], uncovered: [] });
  expect(namedReports([march], [projection], today)).toEqual({ reports: [march], uncovered: [projection] });
  const confirmedMarch = { ...march, dateStatus: "confirmed" as const };
  expect(namedReports([confirmedMarch], [projection], today)).toEqual({ reports: [confirmedMarch], uncovered: [projection] });
});

test("a linked estimate replaces only the matching projection, with its own EPS", () => {
  const projection = { ...estimate("0939:HKEX", "2026-12-17"), epsEstimate: 2 };
  const march = grouped("2027-03-10");
  const { reports, uncovered } = namedReports([grouped("2026-12-16"), march], [projection], today);
  expect(reports).toEqual([march]);
  expect(uncovered).toEqual([projection]);
  expect(fallbackReport(uncovered[0]!, new Map(), today)).toMatchObject({ symbol: "0939:HKEX", epsEstimate: 2 });
});

test("a direct projection cannot hide a linked confirmation or displace a different report", () => {
  const december = grouped("2026-12-16");
  const direct = estimate("601939:SSE", december.date);
  const confirmed = { ...estimate("0939:HKEX", "2026-12-17"), isDateEstimate: false, epsEstimate: 2 };
  expect(namedReports([december], [direct, confirmed], today)).toEqual({ reports: [], uncovered: [confirmed] });
  const later = { ...confirmed, earningsDate: new Date("2026-12-20") };
  expect(namedReports([december], [later], today)).toEqual({ reports: [december], uncovered: [later] });
});

test("an uncovered actual keeps its EPS, basis and currency without an estimate", () => {
  const actual = { ...estimate("JD", today), epsEstimate: null, epsActual: 15, epsCurrency: "CNY", epsBasis: "gaap" as const };
  expect(fallbackReport(actual, new Map(), today)).toMatchObject({
    dateStatus: "reported", epsActual: 15, epsEstimate: null, epsBasis: "gaap", currency: "CNY",
  });
});

test.each(["0939:HKEX", "601939:SSE"])("a stored actual suppresses the stale %s forecast while leaving March intact", (symbol) => {
  const actual = { ...grouped(today), epsActual: 15 };
  const march = grouped("2027-03-10");
  const stale = { ...estimate(symbol, "2026-12-16"), epsEstimate: 2 };
  expect(namedReports([actual, march], [stale], today)).toEqual({ reports: [actual, march], uncovered: [] });
});

test("one issuer's stored and linked rows produce a single winner per report, independent of input order", () => {
  const actual = { ...grouped(today), epsActual: 15 };
  const stale = { ...grouped("2026-12-16"), dateStatus: "confirmed" as const };
  const march = grouped("2027-03-10");
  const projection = { ...estimate("0939:HKEX", "2026-12-17"), dateBasis: "events" as const };
  const next = { ...estimate("0939:HKEX", "2027-03-11"), dateBasis: "calendar" as const, epsEstimate: 2 };
  for (const stored of [[actual, stale, march], [march, stale, actual]]) {
    for (const events of [[projection, next], [next, projection]]) {
      expect(namedReports(stored, events, today)).toEqual({ reports: [actual], uncovered: [next] });
    }
  }
});

test("a calendar estimate beats an events projection in either direction without sharing EPS", () => {
  const stored = { ...grouped("2026-12-16"), dateBasis: "calendar" as const };
  const linked = { ...estimate("0939:HKEX", "2026-12-17"), dateBasis: "events" as const, epsEstimate: 2 };
  expect(namedReports([stored], [linked], today)).toEqual({ reports: [stored], uncovered: [] });
  const calendar = { ...linked, dateBasis: "calendar" as const };
  expect(namedReports([{ ...stored, dateBasis: "events" }], [calendar], today)).toEqual({ reports: [], uncovered: [calendar] });
});

const storedReport = (date: string, fields: Partial<EarningsCalendarReport> = {}): EarningsCalendarReport => ({
  symbol: "601939:SSE", listings: ["601939:SSE", "0939:HKEX"], date, name: null,
  timing: null, timingSource: null, reportedAt: null, fiscalPeriod: null, marketCap: null,
  epsEstimate: 14, epsAnalysts: null, epsActual: null, revenueEstimate: null, revenueAnalysts: null,
  implied: null, realized: null, averageMove: null, averageReports: 0, dateStatus: "projected", ...fields,
});

async function namedDay(date: string, stored: EarningsCalendarReport[], events: EarningsEvent[], openEnded = false) {
  const { reports, extra } = await loadBoardReports({
    query: { from: date, to: date, symbols: ["0939:HKEX"], perDay: 0 },
    today, owned: new Map(), openEnded,
    readStored: async ({ from, to }) => ({
      payload: { from, to, asOf: today, reports: stored.filter((row) => row.date >= from && row.date <= to) },
    }),
    readEvents: async () => events,
  });
  return [...reports, ...extra];
}

test.each(["2026-12-17", "2026-12-13"])("selecting only the rejected %s projection cannot bring it back", async (date) => {
  const stored = [storedReport("2026-12-16", { dateStatus: "confirmed" }), storedReport("2027-03-10")];
  const events = [{ ...estimate("0939:HKEX", date), dateBasis: "events" as const, epsEstimate: 2 }];
  expect(await namedDay(date, stored, events)).toEqual([]);
  expect(await namedDay("2026-12-16", stored, events)).toMatchObject([
    { symbol: "601939:SSE", date: "2026-12-16", dateStatus: "confirmed", epsEstimate: 14 },
  ]);
  expect(await namedDay("2027-03-10", stored, events)).toMatchObject([{ date: "2027-03-10", epsEstimate: 14 }]);
});

test("a named day filters both stored and linked winners after reconciling publication in either direction", async () => {
  const tomorrow = "2026-12-16";
  const linked = { ...estimate("0939:HKEX", tomorrow), epsEstimate: 2 };
  for (const evidence of [{ epsActual: 15 }, { dateStatus: "reported" as const }, { reportedAt: today + "T08:30:00Z" }]) {
    const stored = [storedReport(today, evidence)];
    expect(await namedDay(tomorrow, stored, [linked])).toEqual([]);
    expect(await namedDay(today, stored, [linked])).toMatchObject([{ symbol: "601939:SSE", date: today, dateStatus: "reported" }]);
  }
  const actual = { ...linked, earningsDate: new Date(today), epsActual: 3 };
  const stale = [storedReport(tomorrow, { dateStatus: "confirmed" })];
  expect(await namedDay(tomorrow, stale, [actual])).toEqual([]);
  expect(await namedDay(today, stale, [actual])).toMatchObject([{ symbol: "0939:HKEX", date: today, epsActual: 3, epsEstimate: 2 }]);
});

test("the default named board reconciles recent results and later reports without leaking surrounding rows", async () => {
  const stored = [
    storedReport("2026-12-09", { epsActual: 15 }),
    storedReport("2026-12-14", { symbol: "JD", listings: [] }),
    storedReport("2027-03-10", { dateStatus: "confirmed" }),
  ];
  const events = [estimate("0939:HKEX", "2026-12-10"), estimate("0939:HKEX", "2027-03-11")];
  const reports = await namedDay(today, stored, events, true);
  expect(reports).toMatchObject([
    { date: "2026-12-09", epsActual: 15 },
    { date: "2027-03-10", dateStatus: "confirmed" },
  ]);
  const rows = boardRows(reports, relativeDays(today), { column: "symbol", direction: "asc" }, false);
  expect(rows.flatMap((row) => row.kind === "report" ? [row.report] : [])).toEqual(reports);
});

test("an elapsed listing estimate cannot displace a linked confirmation or block a new history date", async () => {
  const symbol = "0939:HKEX";
  const elapsed = "2026-12-14";
  const confirmed = "2026-12-16";
  const earnings: CorporateActionsData["earnings"] = [];
  const provider = createTestDataProvider({
    getEarningsCalendar: async () => [{ ...estimate(symbol, elapsed), dateStatus: "projected" }],
    getCorporateActions: async () => ({ symbol, dividends: [], splits: [], earnings }),
  });
  const stored = [storedReport(confirmed, { dateStatus: "confirmed" })];
  const history = spyOn(apiClient, "getCloudEarningsHistory").mockResolvedValue({ asOf: today, symbol, name: null, reports: [] });
  try {
    const read = () => readListingCalendar(provider, [symbol], { now, schedule: async () => null });
    const board = (date: string) => loadBoardReports({
      query: { from: date, to: date, symbols: [symbol], perDay: 0 },
      today, owned: new Map(), readEvents: read,
      readStored: async ({ from, to }) => ({
        payload: { from, to, asOf: today, reports: stored.filter((row) => row.date >= from && row.date <= to) },
      }),
    });
    expect(await board(confirmed)).toMatchObject({
      reports: [{ symbol: "601939:SSE", date: confirmed, dateStatus: "confirmed", epsEstimate: 14 }], extra: [],
    });
    expect(await board(elapsed)).toMatchObject({ reports: [], extra: [] });
    expect(await read()).toEqual([]);

    history.mockResolvedValue({ asOf: today, symbol, name: null, reports: [
      { ...stored[0]!, symbol, epsEstimate: null, revenueActual: null },
    ] });
    expect(await read()).toMatchObject([{ symbol, earningsDate: new Date(confirmed), dateStatus: "confirmed", epsEstimate: null }]);

    earnings.push({ date: elapsed, reportedAt: elapsed + "T08:30:00Z" });
    expect(await board(confirmed)).toMatchObject({ reports: [], extra: [] });
    expect(await board(elapsed)).toMatchObject({
      reports: [], extra: [{ symbol, date: elapsed, dateStatus: "reported", epsActual: null }],
    });
  } finally {
    history.mockRestore();
  }
});

test("elapsed schedules need publication evidence on the board, in history and in events", async () => {
  const date = "2026-12-14";
  const expired = estimate("JD", date);
  const old = fallbackReport(expired, new Map(), today);
  expect(old.dateStatus).toBe("projected");
  expect(boardReportKind(old, today)).toBeNull();
  expect(await namedDay(date, [storedReport(date)], [])).toEqual([]);
  expect(historyRows(null, today, expired)).toEqual([]);
  const recorded = { ...actions("JD"), earnings: [{ date, dateStatus: "projected" as const }] };
  expect(withResolvedEarnings(recorded, expired, today).earnings).toEqual([]);
  const filed = { ...recorded, earnings: [{ date, reportedAt: date + "T21:00:00Z" }] };
  expect(withResolvedEarnings(filed, expired, today).earnings).toMatchObject([{ date, dateStatus: "reported" }]);
  const revenue = { ...expired, revenueActual: 0 };
  expect(historyRows(null, today, revenue)).toMatchObject([{ date, dateStatus: "reported" }]);
  expect(await namedDay(date, [], [revenue])).toMatchObject([{ date, dateStatus: "reported" }]);
});

test("an old event with no release status or figures does not count as a published quarter", () => {
  const data = { ...actions("JD"), earnings: [{ date: "2020-03-10", epsEstimate: 12 }] };
  expect(buildEventRows(data, null, null, "USD")).toMatchObject([{ earningsState: "pending" }]);
});

test("the market's days reach the following week when a holiday leaves no session in this one", () => {
  const spans = (day: string) => marketDays(day).map(({ label, from, to }) => [label, from, to]);
  // Friday 25 December is Christmas: Wednesday's board goes on to the 31st, not to an empty Friday.
  expect(spans("2026-12-23")).toEqual([
    ["Today", "2026-12-23", "2026-12-23"], ["Tomorrow", "2026-12-24", "2026-12-24"], ["Next week", "2026-12-25", "2027-01-01"],
  ]);
  expect(spans("2026-12-15").at(-1)).toEqual(["Rest of week", "2026-12-17", "2026-12-18"]);
  expect(spans("2026-12-17").at(-1)).toEqual(["Next week", "2026-12-19", "2026-12-25"]);
});
