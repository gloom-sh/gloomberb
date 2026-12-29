import { expect, test } from "bun:test";
import { CloudDataApi } from "../../../../api-client/data";
import { ApiRequestError } from "../../../../api-client/errors";
import { deriveHeadlessFreshness } from "../../../../cli/pane-functions/freshness";
import { parsePaneFunctionArgs } from "../../../../cli/pane-functions/options";
import { createPaneCatalog } from "../../../../cli/pane-functions/discovery";
import { applyListingArgument, resolvePaneFunction } from "../../../../cli/pane-functions/resolver";
import { getLoadablePlugins } from "../../../../plugins/catalog";
import { createTestDataProvider, createTestQuote } from "../../../../test-support/data-provider";
import { createDefaultConfig } from "../../../../types/config";
import type { HeadlessPaneContext, HeadlessPaneOptionValues } from "../../../../types/headless";
import type { MarketContext } from "../../../../cli/types";
import { shortVolumeHeadless } from "../short-volume/headless";
import { createShortInterestHeadless } from "./headless";
import { customUniverse } from "./watch-model";

const settlements = ["2026-10-30", "2025-12-15", "2026-11-13", "2026-10-15", "2024-11-29"];
const definition = createShortInterestHeadless({ loadRecords: async () => settlements.map((day) => ({
  settlementDate: new Date(day), sharesShort: 100, shortRatio: null, averageDailyVolume: null, shortPercentFloat: null,
})) });
const now = Date.parse("2026-11-28T15:20:00Z");

async function report(options: HeadlessPaneOptionValues) {
  const result = await definition.load({ rawArgument: "HCI", argument: "HCI", symbols: ["HCI"], options }, {} as HeadlessPaneContext);
  const freshness = deriveHeadlessFreshness(definition, result, now);
  return { days: result.rows.map((row) => row.settlementDate), result, freshness };
}

test("SI picks the latest published settlements before display ordering and dates that selection", async () => {
  const expected = ["2026-10-30", "2026-11-13"];
  for (const order of ["oldest", "newest", "original"]) {
    const { days, freshness } = await report({ order, tail: 2 });
    expect(days).toEqual(order === "newest" ? [...expected].reverse() : expected);
    expect(freshness).toMatchObject({ asOf: "2026-11-13", publishedAt: "2026-11-24" });
    expect(freshness.schedule).toContain("next settlement Mon 30 Nov");
  }
  const { days, freshness } = await report({ asOf: "2026-11-15", order: "original", tail: 2 });
  expect(days).toEqual(["2026-10-30", "2026-10-15"]);
  expect(freshness).toMatchObject({ asOf: "2026-10-30", publishedAt: "2026-11-10" });
});

test("SI historical limits date the rows shown and don't invent missing publication dates", async () => {
  const full = await report({ order: "oldest" });
  expect(full.days).toEqual([...settlements].sort());
  expect(full.result.rows[0]?.publishedDate).toBeNull();
  const limited = await report({ order: "oldest", limit: 2 });
  expect(limited.days).toEqual(["2024-11-29", "2025-12-15"]);
  expect(limited.freshness).toMatchObject({ asOf: "2025-12-15", publishedAt: "2025-12-24" });
  expect(limited.freshness.schedule).not.toContain("next settlement");
  const unknown = await report({ order: "oldest", limit: 1 });
  expect(unknown.freshness.publishedAt).toBeUndefined();
  expect((await report({ asOf: "2025-12-23" })).days).toEqual([]);
});

test("a full-width comma separates the names of Short Squeeze Watch", () => {
  expect(customUniverse("gme，AMC， $CVNA")).toEqual(customUniverse("GME, AMC, CVNA"));
});

test("SIV qualifies bare SGX tickers to SGX, routes to SGX short sales, and turns 401 into a named sign-in message", async () => {
  const config = createDefaultConfig("/synthetic/siv-test");
  const dbs = { providerId: "test", symbol: "D05", name: "DBS Group Holdings Ltd", exchange: "SGX", currency: "SGD", type: "Common Stock" };
  const dataProvider = createTestDataProvider({
    search: async (query) => query.toUpperCase() === "D05" ? [dbs] : [],
    getQuote: async (symbol, exchange) => createTestQuote({
      symbol, name: dbs.name, listingExchangeName: exchange || "SGX", exchangeName: exchange || "SGX", currency: "SGD", price: 54.68,
    }),
  });
  const store = { loadAllTickers: async () => [], loadTicker: async () => null };
  const context = { config, dataProvider, store } as unknown as MarketContext;
  const registry = await createPaneCatalog(context, getLoadablePlugins());
  try {
    const listed = await applyListingArgument(registry, context, parsePaneFunctionArgs(["SIV", "D05"]));
    const resolved = await resolvePaneFunction(registry, context, listed);
    expect(resolved.createOptions?.symbol).toBe("D05:SGX");
  } finally {
    registry.destroy();
  }

  const askedSgx: string[] = [];
  let askedFinra = false;
  const sgxReport = await shortVolumeHeadless.load(
    { rawArgument: "D05:SGX", argument: "D05:SGX", symbols: ["D05:SGX"], options: {} },
    {
      apiClient: {
        getSgxShortSales: async (symbol: string) => {
          askedSgx.push(symbol);
          return {
            symbol, exchange: "SGX", source: "Singapore Exchange", reportsReviewed: 1, newestReport: "2026-12-04",
            points: [{ day: "2026-12-04", shortVolume: 1_200_000, shortValue: 65_000_000, currency: "SGD" }],
          };
        },
        getShortVolume: async () => {
          askedFinra = true;
          throw new Error("FINRA must not be queried for SGX tickers");
        },
      },
    } as unknown as HeadlessPaneContext,
  );
  expect(askedSgx).toEqual(["D05"]);
  expect(askedFinra).toBe(false);
  expect(sgxReport.metadata?.exchange).toBe("SGX");

  // Signed-out 401 surfaces a clear Gloom Cloud sign-in requirement instead of bare "Unauthorized".
  const client = new CloudDataApi(async () => {
    throw new ApiRequestError("Unauthorized", 401);
  });
  await expect(client.getSgxShortSales("D05")).rejects.toThrow(/SGX short sale report requires a free Gloom Cloud sign-in/i);
});
