import { expect, test } from "bun:test";
import { createTestDataProvider, createTestQuote } from "../../../../../test-support/data-provider";
import type { EarningsEvent } from "../../../../../types/data-provider";
import type { CorporateActionsData } from "../../../../../types/financials";
import { withResolvedEarnings } from "../../../shared/earnings-calendar";
import { createTestTicker } from "../../../../../test-support/ticker";
import { fallbackReport, namedReports, ownershipBySymbol } from "../board-model";
import { historyRows } from "../history-model";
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
