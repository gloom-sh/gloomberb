import { publishedWeekClose } from "../../portfolio/analytics/sharpe-cadence";
import { expect, test } from "bun:test";
import {
  buildRotation,
  rotationCloses,
  rotationInstruments,
  rotationQuadrant,
  rotationTrailWeeks,
  type RotationHistory,
} from "./model";
import { fetchRotation, validateRotationHistory } from "./client";
const DAY = 86_400_000;
const benchmark = { symbol: "SPY", exchange: "NYSEARCA", label: "SPY" };
function history(symbol: string, ratios: number[]): RotationHistory {
  return {
    instrument: { ...benchmark, symbol, label: symbol },
    currency: "USD",
    asOf: null,
    stale: false,
    error: null,
    points: ratios.map((value, index) => ({
      date: publishedWeekClose(
        new Date(Date.parse("2025-01-03") + index * 7 * DAY)
          .toISOString()
          .slice(0, 10),
        "ARCA",
      )!,
      close: value * 100,
    })),
  };
}
test("relative normalization has scale invariance, stable neutral baseline and no use of incomplete weeks", () => {
  const reference = history("SPY", Array(90).fill(1)),
    asset = history("XLK", Array(90).fill(2));
  const data = buildRotation(
      reference,
      [asset],
      6,
      new Date("2026-09-22T12:00:00Z"),
    ),
    row = data.rows[0]!;
  expect(row.strength).toBe(100);
  expect(row.momentum).toBe(100);
  expect(row.quadrant).toBe("Neutral");
  expect(row.strengthRank.percentile).toBe(50);
  expect(row.trail).toHaveLength(6);
  reference.points.push({ date: "2026-09-21", close: 100 });
  asset.points.push({ date: "2026-09-21", close: 1000 });
  expect(
    buildRotation(reference, [asset], 6, new Date("2026-09-22T12:00:00Z"))
      .rows[0]!.strength,
  ).toBe(100);
  expect(rotationQuadrant(101, 99)).toBe("Weakening");
  expect(rotationQuadrant(99, 101)).toBe("Improving");
});
test("missing matched sessions and contradictory duplicates break continuity instead of crossing gaps", () => {
  const ratios = Array.from({ length: 90 }, (_, i) => 1 + i * 0.01),
    asset = history("XLK", ratios),
    reference = history("SPY", Array(90).fill(1));
  const before = buildRotation(reference, [asset], 6, new Date("2026-09-22"));
  expect(before.rows[0]!.strength).toBeGreaterThan(100);
  asset.points.splice(87, 1);
  const missing = buildRotation(reference, [asset], 6, new Date("2026-09-22"))
    .rows[0]!;
  expect(missing.strength).toBeNull();
  expect(missing.trail).toEqual([]);
  const date = reference.points.at(-1)!.date;
  expect(
    rotationCloses(
      [
        { date, close: 1 },
        { date, close: 2 },
      ],
      "2026-09-22",
    ).size,
  ).toBe(0);
  expect(rotationCloses([{ date, close: 0 }], "2026-09-22").size).toBe(0);
});
test("currency mismatch, short history and no-lookahead ranks stay explicit", () => {
  const reference = history("SPY", Array(90).fill(1)),
    asset = history(
      "XLK",
      Array.from({ length: 90 }, (_, i) => 1 + i * 0.01),
    );
  asset.currency = "EUR";
  expect(
    buildRotation(reference, [asset], 6, new Date("2026-09-22")).rows[0]!
      .strength,
  ).toBeNull();
  asset.currency = "USD";
  asset.points = asset.points.slice(-17);
  const row = buildRotation(reference, [asset], 6, new Date("2026-09-22"))
    .rows[0]!;
  expect(row.momentum).not.toBeNull();
  expect(row.momentumRank.percentile).toBeNull();
  expect(row.momentumRank.samples).toBe(1);
  const limited = buildRotation(reference, [asset], 6, new Date("2026-07-01"));
  expect(
    limited.rows[0]!.history.every((point) => point.date < "2026-07-01"),
  ).toBe(true);
});
test("Cloud boundary rejects intraday masquerading as daily data and invalid custom scope", () => {
  expect(() =>
    validateRotationHistory({
      status: "success",
      data: [{ date: "2026-09-21", close: 1 }],
      providerMeta: { servedResolution: "15min" },
    }),
  ).toThrow("daily bars");
  expect(() =>
    validateRotationHistory({
      status: "success",
      data: [{ date: "2026-09-21", close: NaN }],
    }),
  ).toThrow("Invalid daily");
  expect(rotationInstruments("AAPL:NASDAQ AAPL，AAPL:NASDAQ")).toHaveLength(2);
  expect(rotationInstruments("AAPL:NASDAQ AAPL,AAPL:NASDAQ")).toHaveLength(2);
  expect(() =>
    rotationInstruments(
      Array.from({ length: 25 }, (_, i) => `S${i}`).join(","),
    ),
  ).toThrow("at most");
});

test("Cloud currency and listing provenance cannot be overridden by a valid quote", async () => {
  const reference = history("SPY", Array(90).fill(1)),
    asset = history("XLK", Array(90).fill(2));
  const data = await fetchRotation(
    reference.instrument,
    [asset.instrument],
    6,
    {
      getCloudQuotesBatch: async () => ({
        status: "success",
        data: {
          items: [reference, asset].map((row) => ({
            symbol: row.instrument.symbol,
            exchange: "NYSEARCA",
            status: "success",
            data: { currency: "USD" } as any,
          })),
        },
      }),
      getCloudHistory: async (symbol) => ({
        status: "success",
        currency: symbol === "XLK" ? "EUR" : "USD",
        data: symbol === "XLK" ? asset.points : reference.points,
      }),
    },
    new Date("2026-09-22"),
  );
  expect(data.rows[0]!.strength).toBeNull();
  expect(data.rows[0]!.gaps.join(" ")).toContain("currency does not match");
  expect(() =>
    validateRotationHistory(
      {
        status: "success",
        data: asset.points,
        providerMeta: { normalizedSymbol: "XLF" },
      },
      asset.instrument,
      "USD",
    ),
  ).toThrow("listing identity");
});

test("calendar gaps, canonical aliases and screenshot trail settings stay consistent", () => {
  expect(publishedWeekClose("2026-07-03", "NYSEARCA")).toBe("2026-07-02");
  expect(publishedWeekClose("2026-09-18", "NYSEARCA")).toBe("2026-09-18");
  expect(publishedWeekClose("2026-09-18", "LSE")).toBeNull();
  expect(rotationInstruments("SPY:NYSEARCA SPY:ARCA")).toHaveLength(1);
  expect(rotationTrailWeeks(3)).toBe(3);
  const reference = history("SPY", Array(90).fill(1)),
    asset = history("XLK", Array(90).fill(2));
  reference.points.at(-1)!.date = "2026-09-17";
  asset.points.at(-1)!.date = "2026-09-17";
  const data = buildRotation(reference, [asset], 3, new Date("2026-09-22"));
  expect(data.asOf).not.toBe("2026-09-17");
  expect(data.gaps.join(" ")).toContain(
    "missing its verified 2026-09-18 close",
  );
  asset.currency = "EUR";
  const mismatched = buildRotation(
    reference,
    [asset],
    3,
    new Date("2026-09-22"),
  ).rows[0]!;
  expect(
    mismatched.history.every(
      (point) => point.strength == null && point.momentum == null,
    ),
  ).toBe(true);
  expect(mismatched.strengthRank.samples).toBe(0);
});

test("a benchmark typed without its exchange is read on its quote's listing, and a benchmark it cannot use is one error", async () => {
  const reference = history("ACWI", Array(90).fill(1)),
    asset = history("EWJ", Array(90).fill(2));
  const asked: string[] = [];
  const bare = { symbol: "ACWI", exchange: "", label: "ACWI" };
  const client = (listingExchangeName: string | undefined) => ({
    getCloudQuotesBatch: async () => ({
      status: "success" as const,
      data: {
        items: [bare, asset.instrument].map((row) => ({
          symbol: row.symbol,
          exchange: row.exchange,
          status: "success" as const,
          data: { currency: "USD", ...(row === bare ? { listingExchangeName } : {}) } as any,
        })),
      },
    }),
    getCloudHistory: async (symbol: string, exchange?: string) => {
      asked.push(`${symbol}:${exchange ?? ""}`);
      return { status: "success" as const, currency: "USD", data: symbol === "ACWI" ? reference.points : asset.points };
    },
  });
  const data = await fetchRotation(bare, [asset.instrument], 6, client("NASDAQ"), new Date("2026-09-22"));
  expect(asked).toContain("ACWI:NASDAQ");
  expect(data.benchmark.exchange).toBe("NASDAQ");
  expect(data.gaps).toEqual([]);
  expect(data.rows[0]!.strength).toBe(100);

  // No venue to date its weeks by: the benchmark's error, once, and nothing blamed on the rows.
  const unplaced = await fetchRotation(bare, [asset.instrument], 6, client(undefined), new Date("2026-09-22"));
  expect(unplaced.gaps).toEqual(["Benchmark market calendar is outside published coverage."]);
  expect(unplaced.rows[0]!.strength).toBeNull();
  expect(unplaced.rows[0]!.gaps).toEqual([]);
});

// BTC-USD and ETH-USD daily closes (UTC days), Mon 13 Jul to Sun 29 Nov 2026, as Cloud served them on 30 Nov.
const BTC_USD_CLOSES = [
  62239.12, 64956.11, 64712.38, 63789.28, 63899.46, 64796.6, 64690.8, 65230.03, 66505.13, 66100.8,
  65044.81, 64098.5, 64311.81, 65340.3, 63724.9, 63871.36, 63908.17, 64725.31, 62813.75, 62763.32,
  63482, 63460.9, 64055.95, 64597.5, 64262.11, 64880.19, 64904.69, 64844.89, 63910.59, 63551.88,
  63402.43, 63402.17, 62975.59, 63024.32, 62818.65, 64506.25, 64680.71, 69266.19, 73032.76, 78335.19,
  77083.41, 77755.27, 78964.48, 78564.98, 79027.42, 80257.54, 77830.29, 78245.81, 77667.57, 78548.63,
  77403.63, 77300.48, 81271.74, 79671.97, 79823.87, 80350.05, 79115.85, 78438.58, 78259.52, 76568.13,
  77173.8, 77270.47, 76838.16, 78163.38, 75612.51, 76150.32, 76403.77, 80901.46, 81233.68, 81142.61,
  86602.91, 86172.28, 84383.01, 84379.06, 84034.92, 84406.45, 84458.09, 83502.61, 83622.43, 83553.85,
  84853.1, 84497.21, 84763.58, 86480.3, 85786.59, 85557.56, 83275.93, 81676.34, 82546.32, 82912.23,
  83679.47, 81762.56, 83095.13, 81562.49, 82141.46, 81500.8, 81382.15, 82017.6, 81853.54, 82941,
  84011.97, 81311.89, 81074.19, 80790.84, 80024.01, 80006.66, 80805.08, 81267.59, 77775.11, 77198.21,
  77434.75, 78248.45, 76677.3, 77345.05, 80405.29, 75942.13, 75746.93, 75747.58, 74584.65, 75223.15,
  73720.12, 73964.47, 71342.97, 68249.27, 64128.05, 65305.06, 64855.84, 64893.95, 62987.27, 61901.82,
  58798.98, 60094.09, 61161.91, 61210.98, 59747.77, 60378.2, 60494.71, 59866.37, 59321.42, 59959.48,
];
const ETH_USD_CLOSES = [
  1773.501, 1889.48, 1916.944, 1863.193, 1840.988, 1861.392, 1871.509, 1903.759, 1928.384, 1933.49,
  1877.1, 1860.177, 1873.222, 1953.411, 1890.614, 1919.948, 1908.519, 1917.373, 1860.346, 1843.418,
  1882.522, 1858.256, 1868.386, 1906.526, 1902.057, 1913.279, 1915.533, 1908.683, 1871.279, 1881.374,
  1878.135, 1883.991, 1880.65, 1880.908, 1873.943, 1912.202, 1916.46, 2251.458, 2326.385, 2515.282,
  2424.251, 2463.816, 2481.831, 2443.159, 2506.261, 2510.41, 2442.536, 2457.686, 2417.939, 2466.82,
  2417.842, 2391.501, 2508.021, 2456.078, 2480.736, 2514.549, 2490.958, 2484.941, 2466.914, 2437.099,
  2514.734, 2525.945, 2477.021, 2514.407, 2399.087, 2416.12, 2447.107, 2611.347, 2631.963, 2642.998,
  2776.468, 2752.633, 2684.692, 2687.302, 2690.476, 2695.213, 2686.927, 2688.669, 2676.722, 2683.679,
  2705.537, 2668.151, 2687.255, 2726.509, 2711.031, 2697.516, 2573.527, 2471.913, 2485.539, 2504.028,
  2534.699, 2444.357, 2496.625, 2418.207, 2440.48, 2419.767, 2399.799, 2408.741, 2404.815, 2446.731,
  2470.766, 2386.189, 2384.077, 2355.954, 2326.92, 2320.281, 2347.73, 2357.624, 2249.498, 2241.054,
  2252.748, 2273.052, 2248.886, 2272.726, 2422.312, 2234.476, 2235.047, 2236.315, 2120.98, 2131.499,
  2050.181, 2055.876, 2016.83, 1927.589, 1769.12, 1835.495, 1819.276, 1822.961, 1774.749, 1755.19,
  1619.432, 1682.205, 1721.076, 1708.851, 1677.695, 1690.769, 1687.742, 1661.083, 1645.991, 1654.652,
];
function coinHistory(symbol: string, closes: number[], weekdaysOnly = false): RotationHistory {
  return {
    instrument: { symbol, exchange: "CCC", label: symbol },
    currency: "USD",
    asOf: null,
    stale: false,
    error: null,
    points: closes
      .map((close, index) => ({ date: new Date(Date.parse("2026-07-13") + index * DAY).toISOString(), close }))
      .filter((point) => !weekdaysOnly || ![0, 6].includes(new Date(point.date).getUTCDay())),
  };
}
test("a crypto benchmark closes its weeks on Sunday UTC: ETH-USD against BTC-USD reads every week to 29 Nov", () => {
  const now = new Date("2026-11-30T20:29:00Z");
  const data = buildRotation(coinHistory("BTC-USD", BTC_USD_CLOSES), [coinHistory("ETH-USD", ETH_USD_CLOSES)], 6, now);
  // Before, no week had a published close and every row was blank ("outside published coverage").
  expect(data.gaps).toEqual([]);
  expect(data.asOf).toBe("2026-11-29");
  const row = data.rows[0]!;
  // Twenty weeks: a trail and a reading, short of the year a percentile ranks against.
  expect(row.gaps).toEqual(["Percentile window has fewer than 52 usable weekly observations."]);
  expect(row.history.map((point) => point.date).slice(-3)).toEqual(["2026-11-15", "2026-11-22", "2026-11-29"]);
  expect(row.history.every((point) => new Date(point.date).getUTCDay() === 0)).toBe(true);
  expect(row.strength).not.toBeNull();
  expect(row.momentum).not.toBeNull();
  expect(row.quadrant).not.toBeNull();
  expect(row.trail.at(-1)!.date).toBe("2026-11-29");
  // A stock trades no Sunday, so it has no close on a coin's week close, and says so once.
  const stock = buildRotation(
    coinHistory("BTC-USD", BTC_USD_CLOSES),
    [{ ...coinHistory("COIN", ETH_USD_CLOSES, true), instrument: { symbol: "COIN", exchange: "NASDAQ", label: "COIN" } }],
    6,
    now,
  ).rows[0]!;
  expect(stock.strength).toBeNull();
  expect(stock.gaps).toEqual(["No Sunday closes: a crypto benchmark's weeks end Sunday 24:00 UTC."]);
});
