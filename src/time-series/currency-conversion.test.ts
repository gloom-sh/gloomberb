import { expect, test } from "bun:test";
import { formatCompositeSeriesValue } from "../components/chart/composite/format";
import { fxCloseOnOrBefore, loadDailyFxCloses, type FxCloses, type FxHistoryClient } from "../market-data/fx-closes";
import { currencySeries, loadDailyFxCloses as loadTimeSeriesFxCloses } from "./currency-conversion";
import type { ResolvedSeries, TimeSeriesPoint } from "./types";

const closes = (currency: string, byDay: Record<string, number>): FxCloses => {
  const days = Object.keys(byDay).sort();
  return { currency, closes: new Map(Object.entries(byDay)), first: days[0]!, asOf: days.at(-1)! };
};
const bar = (day: string, close: number): TimeSeriesPoint => ({
  date: new Date(`${day}T00:00:00Z`), observedAt: new Date(`${day}T00:00:00Z`), value: close, close, open: close, volume: 1000,
});
const series = (unit: string, points: TimeSeriesPoint[]) => ({ id: "a", label: "THYAO:BIST Close", unit, unitGroup: `price:${unit.split("/")[0]}`, points }) as unknown as ResolvedSeries;
const dayOf = (point: TimeSeriesPoint) => point.date.toISOString().slice(0, 10);

test("a lira price converts at its day's close into dollars and euros, a weekend bar at Friday's, and a week with no close leaves it out", async () => {
  // USD per lira, and per euro.
  const lira = closes("TRY", { "2025-11-05": 1 / 42, "2025-11-07": 1 / 42.2, "2026-11-05": 1 / 50 });
  const euro = closes("EUR", { "2025-11-05": 1.15, "2025-11-07": 1.16, "2026-11-05": 1.08 });
  const loads: string[] = [];
  const loadCloses = async (currency: string, start: string) => {
    loads.push(`${currency} ${start}`);
    return currency === "TRY" ? lira : euro;
  };
  const thyao = series("TRY/share", [bar("2025-11-05", 294.5), bar("2025-11-08", 296), bar("2026-06-01", 310), bar("2026-11-06", 299.25)]);
  const dollars = await currencySeries(thyao, { target: "USD", priceCurrency: "TRY", loadCloses, dayOf });
  expect(loads).toEqual(["TRY 2025-11-05"]);
  expect(dollars.series).toMatchObject({ unit: "USD/share", unitGroup: "price:USD", convertedFrom: "TRY" });
  const values = dollars.series.points.map((point) => [dayOf(point), point.close, point.volume]);
  // Saturday reads Friday's close; today, not closed yet, the last completed one; June has none in the week before it.
  expect(values).toEqual([["2025-11-05", 294.5 / 42, 1000], ["2025-11-08", 296 / 42.2, 1000], ["2026-11-06", 299.25 / 50, 1000]]);
  expect(dollars.notice).toBe("1 bar with no TRY/USD close in the week before left out.");
  // Neither side in dollars: through both.
  const euros = await currencySeries(thyao, { target: "EUR", priceCurrency: "TRY", loadCloses, dayOf });
  expect(euros.series.points[0]!.close).toBeCloseTo((294.5 / 42) / 1.15, 12);
  // Already in the currency asked for: untouched, nothing read.
  loads.length = 0;
  expect((await currencySeries(thyao, { target: "TRY", priceCurrency: "TRY", loadCloses, dayOf })).series).toBe(thyao);
  expect(loads).toEqual([]);
});

test("pence are pounds over 100, and a pair with no closes leaves the leg in its own currency, saying so", async () => {
  const vod = series("GBp/share", [bar("2026-11-05", 75)]);
  const pounds = await currencySeries(vod, { target: "GBP", priceCurrency: "GBp", loadCloses: async () => { throw new Error("not read"); }, dayOf });
  expect(pounds.series.points[0]!.close).toBeCloseTo(0.75, 12);
  expect(pounds.series.unit).toBe("GBP/share");
  const failed = await currencySeries(vod, { target: "USD", priceCurrency: "GBp", loadCloses: async () => { throw new Error("503"); }, dayOf });
  expect(failed.series).toBe(vod);
  expect(failed.notice).toBe("GBP/USD daily closes unavailable; left in GBP.");
});

test("an HKEX fund converted into dollars prints at the dollar's decimals, not its listing's tick", async () => {
  // 2800 trades in HK$0.002 steps under HK$10 (`hkex-reduced`); HK$25.50 at 7.78 to the dollar is $3.2776.
  const tracker = { ...series("HKD/share", [bar("2026-11-30", 25.5)]), priceAssetCategory: "ETF", priceListingTickTable: "hkex-reduced" } as ResolvedSeries;
  const hkd = closes("HKD", { "2026-11-27": 1 / 7.78, "2026-11-30": 1 / 7.78 });
  const { series: dollars } = await currencySeries(tracker, { target: "USD", priceCurrency: "HKD", loadCloses: async () => hkd, dayOf });
  expect(tracker.priceListingTickTable).toBe("hkex-reduced");
  expect(dollars.priceListingTickTable).toBeUndefined();
  const close = dollars.points[0]!.close!;
  expect(close).toBeCloseTo(25.5 / 7.78, 12);
  // The listing's tick would print $3.278.
  expect(formatCompositeSeriesValue(close, dollars)).toBe("$3.28");
});

test("an ALL-range history since 1986 reads its FX closes a window at a time, never past the service's 10000-bar limit", async () => {
  // EUR/USD weekday closes from the euro's first day; the service refuses a bigger outputsize, as it does.
  const served = new Map<string, number>();
  for (let day = Date.parse("1999-01-04T00:00:00Z"); day < Date.parse("2026-12-01T00:00:00Z"); day += 86_400_000) {
    const weekday = new Date(day).getUTCDay();
    if (weekday !== 0 && weekday !== 6) served.set(new Date(day).toISOString().slice(0, 10), 1 + (day % 7) / 100);
  }
  const asked: { startDate?: string; endDate?: string; outputsize?: number }[] = [];
  const client: FxHistoryClient = {
    getCloudHistory: async (_symbol, _exchange, params) => {
      asked.push({ startDate: params.startDate, endDate: params.endDate, outputsize: params.outputsize });
      if (!params.outputsize || params.outputsize > 10_000) throw new Error("outputsize must be a whole number from 1 to 10000");
      const data = [...served].filter(([day]) => day >= params.startDate! && day <= params.endDate!)
        .map(([day, close]) => ({ date: `${day}T00:00:00.000Z`, close })).slice(-params.outputsize);
      return data.length ? { status: "success", data } : { status: "empty", data: null, reasonCode: "NO_DATA" };
    },
  } as FxHistoryClient;
  const now = new Date("2026-12-01T12:00:00Z");
  for (const load of [loadDailyFxCloses, loadTimeSeriesFxCloses]) {
    asked.length = 0;
    const euro = await load("EUR", "1986-03-13", client, now);
    expect(asked.every((ask) => ask.outputsize! <= 10_000)).toBe(true);
    // Two windows reach back to the pair's first close; nothing is asked before it.
    expect(asked).toHaveLength(2);
    expect(asked[1]!.endDate! < asked[0]!.startDate!).toBe(true);
    expect(euro.first).toBe("1999-01-04");
    expect(euro.asOf).toBe("2026-11-30");
    expect(euro.closes.size).toBe(served.size);
    // A bar of 2001 converts at its own day's close; one of 1990, before the euro, finds none.
    expect(fxCloseOnOrBefore(euro, "2001-06-15")).toEqual({ date: "2001-06-15", rate: served.get("2001-06-15")! });
    expect(fxCloseOnOrBefore(euro, "1990-06-15")).toBeNull();
  }
});
