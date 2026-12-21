import { beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import type { PricePoint } from "../../../../types/financials";
import { formingBarsStep } from "../../shared/forming-bars";
import { realizedVolatility, REALIZED_VOLATILITY_WINDOWS } from "../../shared/volatility";
import { DEFAULT_SURFACE_SETTINGS, pendingSurfaceExpiry, type SurfaceExpiry, type SurfaceSnapshot } from "../vol-surface/model";
import { atmIvObservedLabel, projectCurrentAtmIv, projectRealizedVolatility, realizedVolatilityCloseFooter } from "./model";
import { loadCurrentAtmIv } from "./client";
import { fxProxyChain, fxProxyChainText, fxProxyIvLessRv, fxProxyLabel, fxProxySpreadLabel, loadFxVolProxy } from "./fx-proxy";
import { realizedVolHeadless } from "./headless";
import { projectRichCheap, screenCloseSurfaceCapNote, VCA_CLOSE_SURFACE_FALLBACK_LIMIT } from "../iv-history/model";
import { readingLabel, readingValue } from "../iv-history/format";
import { closeSurfaceTag, extractCloseSurfaceAtmIv } from "../vol-surface/stored";
import { createTestDataProvider } from "../../../../test-support/data-provider";
import { createDefaultConfig } from "../../../../types/config";
import type { HeadlessPaneContext } from "../../../../types/headless";
import { setReaderClockZone } from "../../../../utils/utc-time";

// The expected times are UTC's: every test reads them there, whatever the host's zone.
beforeEach(() => setReaderClockZone("UTC"));

function history(length = 1400, end = Date.UTC(2026, 8, 22)): PricePoint[] {
  return Array.from({ length }, (_, index) => {
    const close = 100 * Math.exp(index * 0.0001 + Math.sin(index) * 0.02);
    return { date: new Date(end - (length - 1 - index) * 86400000), close,
      open: close * 0.99, high: close * 1.02, low: close * 0.98 };
  });
}
const now = Date.UTC(2026, 8, 22, 14);
function expiry(days: number, overrides: Partial<SurfaceExpiry> = {}): SurfaceExpiry {
  return { ...pendingSurfaceExpiry(now / 1000 + days * 86400, now), years: days / 365, state: "ready", atmIV: 0.3,
    asOf: "2026-09-22T13:45:00Z", source: "test", ...overrides };
}
function surface(expiries: SurfaceExpiry[], overrides: Partial<SurfaceSnapshot> = {}): SurfaceSnapshot {
  return { symbol: "AAPL", spot: 100, spotAsOf: "2026-09-22T13:59:00Z", phase: "ready",
    settings: DEFAULT_SURFACE_SETTINGS, catalogue: expiries.map((value) => value.expiration), requested: expiries.length,
    loaded: expiries.length, failed: 0, expiries, failures: [], warnings: [], rateAsOf: "2026-09-21", fetchedAt: now, ...overrides };
}

describe("realized-volatility projection", () => {
  test("computes all cone windows with pre-lookback warmup before clipping selected chart series", () => {
    const points = history();
    const result = projectRealizedVolatility(points, { symbol: "aapl", windows: [10, 30], lookbackYears: 2 });
    expect(result.symbol).toBe("AAPL");
    expect(result.history).toHaveLength(730);
    expect(result.series).toHaveLength(730);
    expect(result.cone.map((row) => row.window)).toEqual([...REALIZED_VOLATILITY_WINDOWS]);
    expect(Object.keys(result.series[0]!.values)).toEqual(["10", "30"]);
    expect(result.cone.every((row) => row.sampleSize === 730)).toBe(true);
    expect(result.warnings).toHaveLength(0);
    for (const row of result.cone) expect(row.current).toBeCloseTo(realizedVolatility(points, row.window)!, 12);
    expect(result.series[0]!.values[30]).toBeCloseTo(realizedVolatility(points.slice(0, 671), 30)!, 12);
  });

  /** `fn HVG BTC-USD` on 30 Oct 2026: the 10-bar value (35.00%) counted that day's forming bar, and nothing said so. */
  test("a forming last bar is left out of every estimate, as BT leaves it out, and the model says so", () => {
    const complete = history(1400, Date.UTC(2026, 9, 29));
    const forming = { ...complete.at(-1)!, date: new Date(Date.UTC(2026, 9, 30)), close: complete.at(-1)!.close * 1.08, partial: true };
    const coin = { symbol: "BTC-USD", exchange: "CCC", windows: [10] };
    const result = projectRealizedVolatility([...complete, forming], { ...coin, now: Date.UTC(2026, 9, 30, 15) });
    expect(result.asOf?.toISOString().slice(0, 10)).toBe("2026-10-29");
    for (const row of result.cone) expect(row.current).toBeCloseTo(realizedVolatility(complete, row.window)!, 12);
    expect(result.formingNote).toBe("2026-10-30 is today so far (partial) and left out: the estimates run through 2026-10-29, the last complete session");
    expect(result.warnings).toEqual([]);
    expect(projectRealizedVolatility(complete, coin).formingNote).toBeNull();
  });

  /** `fn HVG NVDA` on Sun 29 Nov 2026 called Friday's early-close bar, still flagged partial, "still forming". */
  test("a US early-close bar is today so far in its session, not final once it closes, and kept as a close where the quote verifies it", () => {
    const complete = history(1400, Date.UTC(2026, 10, 25));
    const friday = { date: new Date(Date.UTC(2026, 10, 27)), close: complete.at(-1)!.close * 1.03, partial: true,
      open: 100, high: 130, low: 99, volume: 5_000_000, volumeBasis: "consolidated" };
    const bell = Date.UTC(2026, 10, 27, 18);
    const nvda = { symbol: "NVDA", exchange: "NASDAQ", windows: [10] };
    const left = (date: string) => `2026-11-27 is ${date} (partial) and left out: the estimates run through 2026-11-25, the last complete session`;
    // 11:00 New York, before the 13:00 bell: the day so far.
    expect(projectRealizedVolatility([...complete, friday], { ...nvda, now: Date.UTC(2026, 10, 27, 16) }).formingNote).toBe(left("today so far"));
    // Half an hour after the early bell, and on Sunday: no quote verifies the close, so the bar is not final.
    for (const now of [bell + 30 * 60_000, Date.UTC(2026, 10, 29, 19, 21)]) {
      const result = projectRealizedVolatility([...complete, friday], { ...nvda, now });
      expect(result.formingNote).toBe(left("not final"));
      expect(result.asOf?.toISOString().slice(0, 10)).toBe("2026-11-25");
      expect(result.closeNote).toBeNull();
      expect(realizedVolatilityCloseFooter(result)).toEqual([]);
    }
    // A quote read after the bell that carries Friday's regular close verifies it: close-to-close reads it, as a close alone.
    const quote = { symbol: "NVDA", price: friday.close, change: 0, changePercent: 0, currency: "USD", lastUpdated: bell + 3_600_000,
      marketState: "CLOSED" as const, regularClose: friday.close, regularCloseSessionDate: "2026-11-27", listingExchangeName: "NASDAQ" };
    const sunday = Date.UTC(2026, 10, 29, 19, 21);
    const closeOnly = { date: friday.date, close: friday.close };
    const step = formingBarsStep([complete.at(-1)!, friday], { listing: { ...nvda, quote }, now: sunday, closesOnly: true });
    expect(step.bars).toEqual([complete.at(-1)!, closeOnly]);
    expect(step.verifiedCloses[0]).toBe(step.bars.at(-1)!);
    const verified = projectRealizedVolatility([...complete, friday], { ...nvda, quote, now: sunday });
    expect(verified.formingNote).toBeNull();
    const closeNote = "regular-session close price verified (not full daily bars)";
    expect(verified.closeNote).toBe(closeNote);
    expect(realizedVolatilityCloseFooter(verified).flatMap(({ parts }) => parts.map(({ text }) => text))).toEqual([closeNote]);
    expect(verified.history.at(-1)).toEqual(closeOnly);
    const closes = [...complete, closeOnly];
    for (const row of verified.cone) expect(row.current).toBeCloseTo(realizedVolatility(closes, row.window)!, 12);
    // A range estimator needs the day's high and low, which nothing verifies: the bar is left out as a close only.
    const parkinson = projectRealizedVolatility([...complete, friday], { ...nvda, quote, now: sunday, estimator: "parkinson" });
    expect(parkinson.formingNote).toBe("2026-11-27 is a verified regular-session close only, not a full daily bar (partial) and left out:"
      + " the estimates run through 2026-11-25, the last complete session");
    expect(parkinson.closeNote).toBeNull();
    expect(realizedVolatilityCloseFooter(parkinson)).toEqual([]);
    // Another day's regular close verifies nothing.
    expect(projectRealizedVolatility([...complete, friday], { ...nvda, quote: { ...quote, regularCloseSessionDate: "2026-11-25" }, now: sunday })
      .formingNote).toBe(left("not final"));
  });

  test("applies estimator and leap-year cutoff, and anchors on the source's last date", () => {
    const points = history(1200, Date.UTC(2024, 1, 29));
    const result = projectRealizedVolatility(points, { symbol: "AAPL", estimator: "yang-zhang", windows: [30] });
    expect(result.history[0]!.date.toISOString()).toBe("2023-03-01T00:00:00.000Z");
    expect(result.history).toHaveLength(366);
    expect(result.asOf!.toISOString()).toBe("2024-02-29T00:00:00.000Z");
    expect(result.series.at(-1)!.values[30]).toBeCloseTo(realizedVolatility(points, 30, "yang-zhang")!, 12);
  });

  test("retains rejected bars as gaps and deduplicates later corrections without mutating input", () => {
    const points = history(100);
    const bad = { ...points[80]!, high: 1 };
    const result = projectRealizedVolatility([...points, bad], { symbol: "AAPL", windows: [10] });
    expect(result.history).toHaveLength(100);
    expect(result.series[80]!.values[10]).toBeNull();
    expect(result.series[90]!.values[10]).toBeNull();
    expect(result.series[91]!.values[10]).toBeNumber();
    expect(result.cone.find((row) => row.window === 30)!.current).toBeNull();
    expect(result.warnings.some((warning) => warning.includes("inconsistent ohlc"))).toBe(true);
    expect(points[80]!.high).toBeGreaterThan(100);
    const corrected = projectRealizedVolatility([...points].reverse(), { symbol: "AAPL", windows: [10] });
    expect(corrected.series.at(-1)!.values[10]).toBeCloseTo(realizedVolatility(points, 10)!, 12);
    // A hundred days of history is a short one: a note, not a warning.
    expect(result.historyNote).toMatch(/^History starts 2026-06-15: 100 daily bars so far; /);
  });

  test("a short history is a note of when it starts and which windows need more, and no warning (HAWK)", () => {
    const points = history(121, Date.UTC(2026, 9, 28));
    const result = projectRealizedVolatility(points, { symbol: "HAWK" });
    expect(result.warnings).toEqual([]);
    expect(result.shortWindows).toEqual([180, 260]);
    expect(result.historyNote).toMatch(/^History starts \d{4}-\d{2}-\d{2}: 121 daily bars so far; the 180- and 260-bar windows need more$/);
    expect(result.cone.filter((row) => row.current == null).map((row) => row.window)).toEqual([180, 260]);
    // A long history has nothing to say.
    expect(projectRealizedVolatility(history(), { symbol: "AAPL", lookbackYears: 2 }).historyNote).toBeNull();
  });

  test("reports incomplete cone coverage after latest estimates recover from an old rejected bar", () => {
    const points = history();
    const baseline = projectRealizedVolatility(points, { symbol: "AAPL", lookbackYears: 2 });
    // Inside the displayed lookback, but more than 260 observations before the latest bar.
    const broken = points.map((point, index) => index === 750 ? { ...point, high: 1 } : point);
    const result = projectRealizedVolatility(broken, { symbol: "AAPL", lookbackYears: 2 });
    expect(result.history).toHaveLength(baseline.history.length);
    expect(result.series.at(-1)!.values).toEqual(baseline.series.at(-1)!.values);
    for (const row of result.cone) {
      expect(row.current).toBeNumber();
      expect(row.sampleSize).toBeLessThan(result.history.length);
      expect(row.sampleSize).toBe(result.history.length - row.window - 1);
    }
    expect(baseline.warnings).toHaveLength(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("cone sample coverage");
  });

  test("does not infer chronology from a history containing invalid dates or substitute OHLC", () => {
    const points = history(50).map(({ date, close }) => ({ date, close }));
    const range = projectRealizedVolatility(points, { symbol: "AAPL", estimator: "parkinson" });
    expect(range.cone.every((row) => row.current === null)).toBe(true);
    expect(range.warnings.some((warning) => warning.includes("missing ohlc"))).toBe(true);
    const invalid = projectRealizedVolatility([...points, { date: new Date(NaN), close: 100 }], { symbol: "AAPL" });
    expect(invalid.history).toHaveLength(0);
    expect(invalid.series).toHaveLength(0);
    expect(invalid.asOf).toBeNull();
    expect(invalid.warnings.some((warning) => warning.includes("invalid history date"))).toBe(true);
  });

  test("withholds annualized daily estimates on weekly or intraday fallback bars but retains price", () => {
    for (const interval of [7 * 86400000, 3600000]) {
      const points = history(100).map((point, index) => ({ ...point, date: new Date(now - (99 - index) * interval) }));
      const result = projectRealizedVolatility(points, { symbol: "AAPL", windows: [30] });
      expect(result.history.length).toBeGreaterThan(0);
      expect(result.series.length).toBe(result.history.length);
      expect(result.series.every((point) => point.values[30] === null)).toBe(true);
      expect(result.cone.every((row) => row.current === null && row.sampleSize === 0)).toBe(true);
      expect(result.warnings.some((warning) => warning.includes("Daily history unavailable"))).toBe(true);
    }
    // Corrections at exactly the same timestamp remain one daily observation.
    const daily = history(100);
    const corrected = projectRealizedVolatility([...daily, daily[50]!], { symbol: "AAPL", windows: [30] });
    expect(corrected.series.at(-1)!.values[30]).toBeNumber();
    expect(corrected.warnings.some((warning) => warning.includes("Daily history unavailable"))).toBe(false);
  });
});

describe("current ATM IV reference", () => {
  test("selects the listed tenor nearest 30 days and keeps only its own and surface-wide caveats", () => {
    const selected = expiry(31, { atmIV: 0.27, warnings: ["9 butterfly arbitrage warnings"] });
    const leaps = expiry(800, { warnings: ["SVI did not converge"] });
    const result = projectCurrentAtmIv(surface([expiry(7), selected, expiry(60), leaps], {
      phase: "partial", failures: [{ expiration: 100, message: "unrelated expiry offline" }],
      warnings: ["SVI did not converge", "9 butterfly arbitrage warnings", "2 calendar arbitrage warnings"],
    }));
    expect(result.reference!.value).toBe(0.27);
    expect(result.reference!.expiration).toBe(selected.expiration);
    expect(result.reference!.daysToExpiry).toBeCloseTo(31, 12);
    expect(result.reference!.date.toISOString()).toBe(new Date(selected.asOf!).toISOString());
    expect(result.reference!.source).toBe("test");
    expect(result.reference!.ivSource).toBe("recomputed");
    expect(result.error).toBeNull();
    expect(result.warnings).toEqual(["9 butterfly arbitrage warnings"]);
    const offline = projectCurrentAtmIv(surface([selected], { failures: [{ expiration: null, message: "Treasury: offline" }] }));
    expect(offline.error).toBe("Treasury: offline");
  });

  test("reads the observation to the minute, never a chain read's seconds and milliseconds", () => {
    expect(atmIvObservedLabel(new Date("2026-10-27T20:14:59.999Z"))).toBe("2026-10-27 20:14 UTC");
  });

  test("says when nearer expiries without usable quotes pushed the reference to a farther tenor", () => {
    const result = projectCurrentAtmIv(surface([expiry(1), expiry(29, { atmIV: null, state: "empty" }), expiry(60, { atmIV: null, state: "error" })]));
    expect(result.reference!.daysToExpiry).toBeCloseTo(1, 12);
    expect(result.warnings).toContain("Expiries nearer 30 days have no usable ATM quotes; reference uses the 1d expiry");
    expect(projectCurrentAtmIv(surface([expiry(29), expiry(60, { atmIV: null, state: "empty" })])).warnings).toEqual([]);
  });

  test("withholds stale, failed and undated observations and chooses the next eligible expiry", () => {
    const stale = expiry(30, { stale: true });
    const failed = expiry(29, { error: "refresh failed" });
    const undated = expiry(31, { asOf: null });
    const result = projectCurrentAtmIv(surface([stale, failed, undated, expiry(40)]));
    expect(result.reference!.daysToExpiry).toBeCloseTo(40, 12);
    expect(result.reference!.stale).toBe(false);
    expect(result.warnings).toHaveLength(2);
    const missing = projectCurrentAtmIv(surface([stale, failed, undated]));
    expect(missing.reference).toBeNull();
    expect(missing.error).toBeTruthy();
    expect(projectCurrentAtmIv(surface([expiry(30, { atmIV: NaN })])).reference).toBeNull();
    // With every short expiry withheld, a LEAPS was the nearest to 30 days.
    expect(projectCurrentAtmIv(surface([stale, expiry(451)])).reference).toBeNull();
  });

  test("continuous futures proxy basis and spread are driven from actual roll coverage, not the symbol alone", () => {
    // Realistic served 6J=F shape: untagged historical bars before contract tagging begins,
    // then tagged 6JZ26 bars covering the full 20-bar window and rolling to 6JH27 on the final bar.
    const startMs = Date.UTC(2026, 7, 1);
    const servedLikeBars: PricePoint[] = Array.from({ length: 80 }, (_, index) => {
      const tagged = index >= 45;
      const rolled = index === 79;
      const base = 0.0064 * Math.exp(Math.sin(index * 0.7) * 0.004);
      const open = rolled ? base * 1.025 : base;
      const close = rolled ? base * 1.026 : base;
      return {
        date: new Date(startMs + index * 86_400_000),
        open,
        close,
        ...(tagged ? { contract: rolled ? "6JH27" : "6JZ26" } : {}),
      };
    });
    const lastDay = (servedLikeBars.at(-1)!.date as Date).toISOString().slice(0, 10);
    const taggedStartDay = (servedLikeBars[45]!.date as Date).toISOString().slice(0, 10);
    const proxy = {
      pair: "USDJPY",
      fund: "FXY",
      iv30: { value: 0.0951, date: lastDay, method: "trade-close" as const, min: 0.06, max: 0.14, rank: 48, percentile: 61, count: 250, minDate: "2026-01-01", maxDate: "2026-06-01" },
      expiries: null,
      status: "ready" as const,
      warnings: [],
      error: null,
    };

    // Case 1: Served-like 6J=F window where tags start well before the 20-bar window -> roll-adjusted and spread shown.
    const servedModel = projectRealizedVolatility(servedLikeBars, { symbol: "6J=F", windows: [20], estimator: "close-to-close" });
    const cone20 = servedModel.cone.find((row) => row.window === 20)!.current!;
    expect(servedModel.rollAdjustedFrom).toBe(taggedStartDay);
    const adjusted = fxProxyIvLessRv(proxy, servedModel.returnHistory, {}, { symbol: servedModel.symbol, adjustedFrom: servedModel.rollAdjustedFrom });
    const unadjustedRaw = fxProxyIvLessRv(proxy, servedLikeBars);
    expect(adjusted.hvBasis).toBe("roll-adjusted");
    expect(adjusted.hv20).toBeCloseTo(cone20, 10);
    expect(adjusted.spread).toBeCloseTo(proxy.iv30.value - cone20, 10);
    expect(adjusted.note).toBeNull();
    expect(unadjustedRaw.hv20!).toBeGreaterThan(cone20 + 0.03);

    // Case 2: Untagged 6J=F bars (no calendar rule for 6J and no contract tags) -> unadjusted, spread withheld.
    const untaggedBars = servedLikeBars.map(({ contract: _c, ...bar }) => bar);
    const untaggedModel = projectRealizedVolatility(untaggedBars, { symbol: "6J=F", windows: [20], estimator: "close-to-close" });
    expect(untaggedModel.rollAdjustedFrom).toBeNull();
    const untaggedReading = fxProxyIvLessRv(proxy, untaggedModel.returnHistory, {}, { symbol: untaggedModel.symbol, adjustedFrom: untaggedModel.rollAdjustedFrom });
    expect(untaggedReading.hvBasis).toBe("unadjusted");
    expect(untaggedReading.spread).toBeNull();
    expect(untaggedReading.note).toContain("IV30 - HV20 withheld");

    // Case 3: Partial tagging starting inside the 20-bar window -> unadjusted across window, spread withheld.
    const lateTaggedBars = servedLikeBars.map(({ contract: _c, ...bar }, index) => (index >= 75 ? { ...bar, contract: "6JH27" } : bar));
    const lateTaggedModel = projectRealizedVolatility(lateTaggedBars, { symbol: "6J=F", windows: [20], estimator: "close-to-close" });
    const lateReading = fxProxyIvLessRv(proxy, lateTaggedModel.returnHistory, {}, { symbol: lateTaggedModel.symbol, adjustedFrom: lateTaggedModel.rollAdjustedFrom });
    expect(lateReading.hvBasis).toBe("unadjusted");
    expect(lateReading.spread).toBeNull();
  });

  test("loadCurrentAtmIv falls back to dated non-stale stored close IV30 when live quotes have no clean ATM IV", async () => {
    const sunday = Date.parse("2026-12-06T15:00:00Z");
    const emptyChainEntry = {
      key: "FXY",
      phase: "ready" as const,
      data: { underlyingSymbol: "FXY", expirationDates: [Date.UTC(2026, 11, 18) / 1000], calls: [], puts: [], asOf: "2026-12-04T20:59:56Z" },
      lastGoodData: null,
      source: "test",
      attempts: [],
      staleAt: null,
      fetchedAt: sunday,
      error: null,
    };
    const deps = {
      loadOptions: async () => emptyChainEntry,
      loadYieldCurve: async () => [],
      now: () => sunday,
    };
    const fallback = await loadCurrentAtmIv({
      instrument: { symbol: "FXY", exchange: "ARCA" },
      spot: 57.06,
      ivApi: {
        impliedVolatility: (async () => ({
          version: 1,
          symbol: "FXY",
          status: "ready",
          coverage: null,
          asOf: "2026-12-04",
          points: [{ sessionDate: "2026-12-04", method: "trade-close", capturedAt: "2026-12-04T21:30:00Z", spot: 57.06, iv7: null, iv30: 0.0951, iv60: null, iv90: null, iv180: null, iv365: null }],
          latest: { sessionDate: "2026-12-04", method: "trade-close", capturedAt: "2026-12-04T21:30:00Z", spot: 57.06, iv7: null, iv30: 0.0951, iv60: null, iv90: null, iv180: null, iv365: null },
          stats: { iv30: { value: 0.0951, date: "2026-12-04", method: "trade-close", min: 0.06, max: 0.14, rank: 48, percentile: 61, count: 250, minDate: "2026-01-01", maxDate: "2026-06-01" }, iv90: null },
          warnings: [],
        })) as never,
      },
    }, deps);
    expect(fallback.error).toBeNull();
    expect(fallback.reference).toMatchObject({
      basis: "stored-close",
      closeDate: "2026-12-04",
      label: "IV30 (stored close)",
      value: 0.0951,
      daysToExpiry: 30,
      stale: false,
    });
    expect(fallback.warnings[0]).toContain("stored close IV30 (2026-12-04)");
  });

  test("fxProxyChain reports surface fills at the open outside US options hours instead of 0 of N", () => {
    const preMarketNow = Date.parse("2026-12-16T11:20:00Z"); // 06:20 ET
    const chain = fxProxyChain({ expiries: { usable: 0, read: 4 } }, preMarketNow);
    expect(chain?.closed).toBe(true);
    const text = fxProxyChainText({ expiries: { usable: 0, read: 4 } }, preMarketNow);
    expect(text).toContain("Surface fills at the open");
    expect(text).not.toContain("0 of 4");
    const openNow = Date.parse("2026-12-16T15:00:00Z"); // 10:00 ET
    expect(fxProxyChainText({ expiries: { usable: 2, read: 4 } }, openNow)).toBe("2 of 4 expiries with ATM IV");
  });

  test("loadCurrentAtmIv and VCA fall back to stored close-surface ATM IV using one dated convention", async () => {
    const preMarket = Date.parse("2026-12-16T13:45:00Z");
    const exp = Date.UTC(2027, 5, 17) / 1000;
    const storedSurfacePayload = {
      version: 1 as const,
      symbol: "FXE",
      sessionDate: "2026-12-15",
      capturedAt: "2026-12-15T20:42:00Z",
      spot: 99.39,
      surface: {
        version: 1,
        symbol: "FXE",
        spot: 99.39,
        spotAsOf: "2026-12-15T20:42:00Z",
        capturedAt: "2026-12-15T20:42:00Z",
        source: "stored close capture",
        failures: [],
        expiries: [{
          expiration: exp,
          years: 184 / 365,
          rate: 0.04,
          rateMethod: "treasury-interpolated",
          rateAsOf: ["2026-12-15"],
          forward: 100.8,
          dividendYield: 0.02,
          atmIV: 0.068271,
          termSlope: null,
          skew: { atm: 0.065352, put25: null, call25: null, riskReversal: null, butterfly: null, moneynessSkew: null },
          expectedMove: { strike: 100, straddle: null, straddlePercent: null, sigma: 4.8, sigmaPercent: 4.83 },
          fit: null,
          filterCounts: { total: 6, accepted: 3, missingQuote: 0, crossedQuote: 0, wideSpread: 0, noOpenInterest: 0, deepItm: 0, solverFailed: 0 },
          warnings: [],
          asOf: "2026-12-15T20:42:00Z",
          points: [[99, 0, 0.068, 1.2, 1.15, 1.25, 100, "FXE270617P00099000"]],
        }],
      },
    };
    const extracted = extractCloseSurfaceAtmIv(storedSurfacePayload, { today: "2026-12-16" });
    expect(extracted?.value).toBeCloseTo(0.068271, 6);
    expect(closeSurfaceTag("2026-12-15")).toBe("close surface 15 Dec");
    expect(closeSurfaceTag("2026-12-15", "iso")).toBe("close surface 2026-12-15");
    // Stale close surfaces (>5 US sessions behind) are rejected.
    expect(extractCloseSurfaceAtmIv(storedSurfacePayload, { today: "2027-01-15" })).toBeNull();

    const emptyChainEntry = {
      key: "FXE",
      phase: "ready" as const,
      data: { underlyingSymbol: "FXE", expirationDates: [exp], calls: [], puts: [], asOf: "2026-12-15T21:00:00Z" },
      lastGoodData: null,
      source: "test",
      attempts: [],
      staleAt: null,
      fetchedAt: preMarket,
      error: null,
    };
    const fallback = await loadCurrentAtmIv({
      instrument: { symbol: "FXE", exchange: "ARCA" },
      spot: 99.39,
      ivApi: {
        impliedVolatility: (async (path: string) => (path.startsWith("surface?")
          ? storedSurfacePayload
          : { version: 1, symbol: "FXE", status: "ready", coverage: null, asOf: "2026-12-15", series: [], latest: null, stats: { iv30: null, iv90: null }, warnings: [] })) as never,
      },
    }, { loadOptions: async () => emptyChainEntry, loadYieldCurve: async () => [], now: () => preMarket });
    expect(fallback.error).toBeNull();
    expect(fallback.reference).toMatchObject({
      basis: "close-surface",
      closeDate: "2026-12-15",
      label: "ATM IV (close surface 15 Dec)",
      expiration: exp,
    });
    expect(fallback.reference!.value).toBeCloseTo(0.068271, 6);

    // VCA uses the same close-surface fallback and convention when IV30 is missing or stale,
    // without fabricating a rank or leaking the older ranked close's spot.
    const [vcaRow, vcaReplacedStale] = projectRichCheap(
      [
        { symbol: "FXE", status: "ready", coverageStatus: "ready", coverage: { source: "demand", addedAt: "2026-10-01T00:00:00Z", backfilledThrough: "2026-12-15" }, iv30: null, iv90: null, latest: null, skew: null },
        {
          symbol: "FXY", status: "ready", coverageStatus: "ready",
          coverage: { source: "demand", addedAt: "2026-10-01T00:00:00Z", backfilledThrough: "2026-12-15" },
          iv30: { value: 0.091, date: "2026-11-10", method: "trade-close", spot: 55.12, rank: 40, percentile: 50, low: 0.06, high: 0.12, samples: 200, windowStart: "2025-11-10" },
          iv90: null, latest: null, skew: null,
        },
      ],
      new Map(),
      new Map([
        ["FXE", { value: 0.068271, sessionDate: "2026-12-15", spot: 99.39 }],
        ["FXY", { value: 0.084, sessionDate: "2026-12-15", spot: null }],
      ]),
    );
    expect(vcaRow?.iv30).toBeCloseTo(0.068271, 6);
    expect(vcaRow?.spot).toBe(99.39);
    expect(vcaRow?.method).toBe("close-surface");
    expect(vcaRow?.rank).toBeNull();
    // Stale ranked close replaced by close-surface must not leak the older ranked close's spot (55.12).
    expect(vcaReplacedStale?.method).toBe("close-surface");
    expect(vcaReplacedStale?.spot).toBeNull();
    expect(vcaReplacedStale?.rank).toBeNull();
    expect(readingLabel(vcaRow!.date!, vcaRow!.method)).toBe("close surface 15 Dec");
    expect(readingValue(vcaRow!.date!, vcaRow!.method)).toBe("close surface 2026-12-15");
    expect(readingLabel("2026-12-15", "close-surface", true, { stale: true })).toBe("close surface 15 Dec, stale");
    expect(readingValue("2026-12-15", "close-surface", false, { stale: true })).toBe("close surface 2026-12-15, stale");
    expect(screenCloseSurfaceCapNote(VCA_CLOSE_SURFACE_FALLBACK_LIMIT)).toBeNull();
    expect(screenCloseSurfaceCapNote(VCA_CLOSE_SURFACE_FALLBACK_LIMIT + 3)).toContain("first 20 of 23");
  });

  test("FX vol proxy close-surface fallback labels ATM IV and close surface date instead of IV30", async () => {
    const preMarket = Date.parse("2026-12-16T13:45:00Z");
    const exp = Date.UTC(2027, 5, 17) / 1000;
    const storedSurfacePayload = {
      version: 1 as const,
      symbol: "FXE",
      sessionDate: "2026-12-15",
      capturedAt: "2026-12-15T20:42:00Z",
      spot: 99.39,
      surface: {
        version: 1,
        symbol: "FXE",
        spot: 99.39,
        spotAsOf: "2026-12-15T20:42:00Z",
        capturedAt: "2026-12-15T20:42:00Z",
        source: "stored close capture",
        failures: [],
        expiries: [{
          expiration: exp,
          years: 184 / 365,
          rate: 0.04,
          rateMethod: "treasury-interpolated",
          rateAsOf: ["2026-12-15"],
          forward: 100.8,
          dividendYield: 0.02,
          atmIV: 0.068271,
          termSlope: null,
          skew: { atm: 0.065352, put25: null, call25: null, riskReversal: null, butterfly: null, moneynessSkew: null },
          expectedMove: { strike: 100, straddle: null, straddlePercent: null, sigma: 4.8, sigmaPercent: 4.83 },
          fit: null,
          filterCounts: { total: 6, accepted: 3, missingQuote: 0, crossedQuote: 0, wideSpread: 0, noOpenInterest: 0, deepItm: 0, solverFailed: 0 },
          warnings: [],
          asOf: "2026-12-15T20:42:00Z",
          points: [[99, 0, 0.068, 1.2, 1.15, 1.25, 100, "FXE270617P00099000"]],
        }],
      },
    };
    const ivApi = {
      impliedVolatility: (async (path: string) => (path.startsWith("surface?")
        ? storedSurfacePayload
        : {
          version: 1, symbol: "FXE", status: "ready", coverage: null, asOf: "2026-12-15",
          series: [], latest: { date: "2026-12-15", method: "trade-close", capturedAt: "2026-12-15T21:00:00Z", spot: 99.35, iv7: null, iv30: null, iv60: 0.069, iv90: null, iv180: null, iv365: null },
          stats: { iv30: null, iv90: null }, warnings: [],
        })) as never,
    };
    const emptyChainEntry = {
      key: "FXE", phase: "ready" as const,
      data: { underlyingSymbol: "FXE", expirationDates: [exp], calls: [], puts: [], asOf: "2026-12-15T21:00:00Z" },
      lastGoodData: null, source: "test", attempts: [], staleAt: null, fetchedAt: preMarket, error: null,
    };
    const proxy = await loadFxVolProxy(
      { symbol: "EURUSD=X" },
      { iv: ivApi, surface: { loadOptions: async () => emptyChainEntry, loadYieldCurve: async () => [], now: () => preMarket } },
    );
    expect(proxy?.iv30).toMatchObject({ date: "2026-12-15", method: "close-surface" });
    expect(fxProxyLabel(proxy!)).toBe("FXE ATM IV");
    expect(fxProxySpreadLabel(proxy!)).toBe("ATM IV - HV20");
    // Stored IV30 keeps its IV30 labels.
    expect(fxProxyLabel({ fund: "FXE", iv30: { value: 0.069, date: "2026-12-15", method: "trade-close" } })).toBe("FXE IV30");
    expect(fxProxySpreadLabel({ iv30: { value: 0.069, date: "2026-12-15", method: "trade-close" } })).toBe("IV30 - HV20");

    // Report section prints "FXE ATM IV" tagged as every close-surface ATM IV is, "close surface 2026-12-15", and "ATM IV - HV20 (pts)".
    const ctx: HeadlessPaneContext = {
      marketData: createTestDataProvider({
        getPriceHistoryForResolution: async () => history(400, Date.UTC(2026, 11, 15)),
        getOptionsChain: async () => emptyChainEntry.data,
      }),
      apiClient: {
        getCloudYieldCurve: async () => [],
        impliedVolatility: ivApi.impliedVolatility,
      } as unknown as HeadlessPaneContext["apiClient"],
      resolveInstrument: async () => ({ symbol: "EURUSD=X", exchange: "CCY" }),
      config: createDefaultConfig("."),
      signal: new AbortController().signal,
    };
    setSystemTime(new Date(preMarket));
    try {
      const report = await realizedVolHeadless("cone").load(
        { rawArgument: "EURUSD=X", argument: "EURUSD=X", symbols: ["EURUSD=X"], options: { tab: "cone", estimator: "close-to-close", windows: "", lookbackYears: 1, showIv: true } },
        ctx,
      );
      const proxySection = report.sections.find((section) => section.title === "FX vol proxy");
      if (!proxySection || !("entries" in proxySection) || !proxySection.entries) throw new Error("Missing FX vol proxy section");
      expect(proxySection.entries.map((entry) => [entry.label, entry.formatted])).toContainEqual(["FXE ATM IV", "6.83% · close surface 15 Dec"]);
      expect(proxySection.entries.map((entry) => [entry.label, entry.formatted])).toContainEqual(["Close", "close surface 2026-12-15"]);
      expect(proxySection.entries.some((entry) => entry.label === "ATM IV - HV20 (pts)")).toBe(true);
      expect(proxySection.entries.some((entry) => entry.label.includes("IV30"))).toBe(false);
    } finally {
      setSystemTime();
    }
  });
});
