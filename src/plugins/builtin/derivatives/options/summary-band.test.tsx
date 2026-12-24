import { expect, test } from "bun:test";
import { act } from "react";
import { createOpenTuiTestHarness, settleFrame } from "../../../../renderers/opentui/test-utils";
import { StatGrid, statGridRows } from "../../../../components/ui/stat-grid";
import type { OptionsSummary } from "./analytics";
import type { OptionsEnrichmentSnapshot } from "./enrichment-model";
import { optionsStatBand, optionsSummaryItems } from "./summary-band";

const tui = createOpenTuiTestHarness({ width: 80, height: 12 });
const EXPIRATION = Date.UTC(2026, 11, 24) / 1000;

async function draw(width: number): Promise<{ rows: number; lines: string[] }> {
  const statWidth = width - 2;
  const band = optionsStatBand({
    figures: optionsSummaryItems({
      spot: { id: "spot", label: "Spot", value: "342.43", detail: "close" },
      summary: {
        atmImpliedVolatility: 0.163, historicalVolatility30d: 0.205, impliedHistoricalRatio: 0.8, atmStrike: 342.5,
        expirationVolume: 127_900, putCallVolumeRatio: 0.55, putCallOpenInterestRatio: 1.18, uncounted: {},
      } as unknown as OptionsSummary,
      enrichment: {
        expiration: EXPIRATION, neighbourExpiration: EXPIRATION + 4 * 86_400, skew25: -0.0088, termSlope: -0.0335,
        expectedMove: { strike: 342.5, straddle: 2.26, straddlePercent: 0.66, sigma: 2.82, sigmaPercent: 0.82 },
      } as unknown as OptionsEnrichmentSnapshot,
      currency: "USD",
      ivRank: { stats: { rank: 18, percentile: 1, date: "2026-12-23" } as never },
    }),
    expiryItem: { id: "expiry", label: "Expiry", value: "24 Dec 2026", detail: "(0d · Greeks ~1d)" },
    width, statWidth,
  });
  await act(async () => { await tui.render(<StatGrid items={band.items} width={statWidth} columns={band.columns} />, { width, height: 12 }); });
  await act(async () => { await settleFrame(tui.setup(), 3); });
  const lines = tui.frame().split("\n").map((line) => line.trim().replace(/\s+/g, " ")).filter(Boolean);
  return { rows: statGridRows(band.items, statWidth, band.columns), lines };
}

test("the expiry and the slope share rows with the other figures, so the chain starts two rows higher", async () => {
  const { rows, lines } = await draw(71);
  expect(lines).toEqual([
    "Expiry 24 Dec 2026 (0d · Greeks ~1d) Spot 342.43",
    "ATM IV 16.3% HV30 20.5% IV/HV 0.80",
    "IV30 Rank 18 pctl 1 Straddle $2.26 1σ fit $2.82",
    "Skew P-C -0.88 pp Volume 127.9k P/C vol 0.55",
    "P/C OI 1.18 Slope -3.35 pp to 28 Dec 2026",
  ]);
  expect(rows).toBe(lines.length);
});

test("at every width the drawn rows are the rows the chain is sized by, and the skew and slope say what their sign is of", async () => {
  for (const width of [36, 49, 64, 65, 80, 100, 110, 125, 160]) {
    const { rows, lines } = await draw(width);
    const text = lines.join(" ");
    expect(rows).toBe(lines.length);
    expect(text).toMatch(/Skew P-C -0\.88 pp|Skew -0\.88 pp 25d P-C/);
    expect(text).toMatch(/Slope -3\.35 pp to 28 Dec/);
    expect(text).toContain("P/C OI 1.18");
  }
});

test("the Simplified Chinese summary band keeps every label, detail template and compact unit localized", () => {
  const band = optionsStatBand({
    figures: optionsSummaryItems({
      spot: { id: "spot", label: "标的价", value: "342.43", detail: "盘前 342.00" },
      summary: {
        atmImpliedVolatility: 0.163, historicalVolatility30d: 0.205, impliedHistoricalRatio: 0.8, atmStrike: 342.5,
        expirationVolume: 1_234_567, putCallVolumeRatio: 0.55, putCallOpenInterestRatio: 1.18, uncounted: { volume: 0, openInterest: 0 },
      } as unknown as OptionsSummary,
      enrichment: {
        expiration: EXPIRATION, neighbourExpiration: EXPIRATION + 4 * 86_400, skew25: -0.0088, termSlope: -0.0335,
        termSlopeAnnualized: false,
        expectedMove: { strike: 342.5, straddle: 2.26, straddlePercent: 0.66, sigma: 2.82, sigmaPercent: 0.82 },
      } as unknown as OptionsEnrichmentSnapshot,
      currency: "USD",
      ivRank: { stats: { rank: 18, percentile: 1, date: "2026-12-23" } as never },
      language: "zh-CN",
    }),
    expiryItem: { id: "expiry", label: "到期日", value: "2026年12月24日", detail: "（23天 · 希腊值 ~1天）" },
    width: 110,
    statWidth: 108,
    language: "zh-CN",
  });
  const text = band.items.flatMap((item) => [item.label, item.value, item.detail ?? ""]).join(" ");
  expect(text).toContain("平值 IV");
  expect(text).toContain("偏斜");
  expect(text).toContain("25d 认沽-认购");
  expect(text).toContain("123.5万");
  expect(text).toContain("至 2026年12月28日");
  expect(text).not.toMatch(/options:|Skew|Straddle|HV30|Spot|Stocks|Share/);
});
