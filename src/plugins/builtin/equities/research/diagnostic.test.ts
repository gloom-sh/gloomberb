import { expect, test } from "bun:test";
import type { CloudEquityDiagnosticResponse } from "../../../../api-client";
import type { CloudDisclosureItem } from "../../../../api-client/disclosures";
import type { PricePoint } from "../../../../types/financials";
import { diagnosticListing, diagnosticPrices, listingReleases } from "./diagnostic";
import { requestDiagnostic } from "./diagnostic-request";

const hongKong = diagnosticListing("0700:XHKG", "NASDAQ", "equity");
const coin = diagnosticListing("BTC-USD", "", "equity");
const day = (offset: number, close: number): PricePoint => ({ date: new Date(Date.UTC(2025, 0, offset + 1)), close });

test("the qualified venue selects the review and only that listing's exchange releases", () => {
  expect(hongKong).toMatchObject({ company: true, symbol: "0700", exchange: "HKEX" });
  expect(diagnosticListing("7203:TSE", "JPX", "equity").exchange).toBe("JPX");
  const items = ["0700:HKEX", "0700:TWSE", "0700", "0700:XHKG"].map((listingKey, id) =>
    ({ listingKey, id, publishedAt: day(id, 0).date.toISOString() } as CloudDisclosureItem));
  expect(listingReleases(items, hongKong).map((item) => item.id)).toEqual([3, 0]);
  expect([coin, diagnosticListing("EURUSD=X", "", "equity"), diagnosticListing("^HSI", "", "equity"),
    diagnosticListing("SPY", "ARCA", "fund")].some(({ company }) => company)).toBe(false);
});

test("price diagnostics use completed closes, calendar bases, and the first recovery after the deepest fall", () => {
  const points = [100, 120, 110, 90, 95, 120, 130, 104].map((value, i) => day(i, value));
  const result = diagnosticPrices([...points.reverse(), { ...day(8, 300), partial: true }], coin);
  if (result.issue !== null) throw new Error(result.issue);
  expect(result.day).toBeCloseTo(-0.2);
  expect(result.week).toBeCloseTo(0.04);
  expect(result.month).toBeNull();
  expect(result.volatility).toBeNull();
  expect(result.offHigh).toBeCloseTo(-0.2);
  expect(result.worst).toMatchObject({ drawdown: -0.25, recovered: "2025-01-06", through: "2025-01-08" });
});

test("the last move is compared with 60 prior moves in either direction, excluding ties", () => {
  const points = [150, 100, 110, 99, 120, ...Array(57).fill(100), 90].map((value, i) => day(i, value));
  expect(diagnosticPrices(points, coin)).toMatchObject({ largerMoves: 2 });
  expect(diagnosticPrices(points.slice(2), coin)).toMatchObject({ largerMoves: null });
});

test("a local Tokyo midnight is a session date, and the session still trading stays out", () => {
  const tokyo = diagnosticListing("7203:JPX", "", "equity");
  const points = [5, 6, 7].map((d) => ({ date: new Date(Date.UTC(2025, 0, d, 15)), close: d }));
  const result = diagnosticPrices(points, tokyo, Date.UTC(2025, 0, 8, 2));
  expect(result).toMatchObject({ closes: [{ date: "2025-01-06" }, { date: "2025-01-07" }] });
});

test("annualized risk uses separate twenty-return windows and the market's trading calendar", () => {
  const points = Array.from({ length: 41 }, (_, i) => day(i, i > 20 && i % 2 ? 110 : 100));
  const result = diagnosticPrices(points, coin);
  if (result.issue !== null) throw new Error(result.issue);
  expect(result.previousVolatility).toBe(0);
  expect(result.volatility).toBeCloseTo(Math.log(1.1) * Math.sqrt(365 * 20 / 19));
  const weekdays = points.filter((point) => ![0, 6].includes(point.date.getUTCDay()));
  expect(diagnosticPrices(weekdays, diagnosticListing("EURUSD=X", "", "currency"))).toMatchObject({ annualization: 260 });
  expect(diagnosticPrices(weekdays, hongKong)).toMatchObject({ annualization: 252 });
});

test("copied closes, gaps, a price basis break and a yield index cannot manufacture price returns", () => {
  const points = [day(0, 50), day(1, 55), { ...day(2, 55), closeCopied: true }, day(3, 60), day(4, 62)];
  expect(diagnosticPrices(points, coin)).toMatchObject({ shortened: true, closes: [{ close: 60 }, { close: 62 }] });
  expect(diagnosticPrices([...points, day(32, 66)], coin).issue).toBeTruthy();
  expect(diagnosticPrices([day(0, 100), day(1, 10)], hongKong).issue).toBeTruthy();
  expect(diagnosticPrices(points, diagnosticListing("^TNX", "", "index")).issue).toBeTruthy();
});

test("only concurrent readers of one listing and plan share a poll, and the last one out cancels it", async () => {
  const signals: AbortSignal[] = [];
  const read = async (_mode: string, signal: AbortSignal) => {
    signals.push(signal);
    return { status: "generating" as const, retryAfterMs: 2_000 };
  };
  const ask = (scope: string, venue: string) => requestDiagnostic(scope, "ABC", venue, "cache-first", read);
  const first = ask("free", "LSE"), second = ask("free", "LSE"), pro = ask("pro", "LSE"), other = ask("free", "ASX");
  const answers = Promise.allSettled([first.promise, second.promise, pro.promise, other.promise]);
  expect(signals.length).toBe(3);
  first.release();
  expect(signals[0]!.aborted).toBe(false);
  second.release();
  expect(signals.map((signal) => signal.aborted)).toEqual([true, false, false]);
  pro.release();
  other.release();
  expect((await answers).every(({ status }) => status === "rejected")).toBe(true);
});

test("a refresh requests generation once then polls the cache", async () => {
  const modes: string[] = [];
  const report = { status: "complete" } as CloudEquityDiagnosticResponse;
  const reader = requestDiagnostic("pro", "XYZ", "NYSE", "refresh", async (mode) => {
    modes.push(mode);
    return modes.length === 1 ? { status: "generating", retryAfterMs: 250 } : report;
  });
  expect(await reader.promise).toBe(report);
  expect(modes).toEqual(["refresh", "cache-first"]);
  reader.release();
});
