import { expect, test } from "bun:test";
import type { CryptoMarketAsset, DefiTvlPayload } from "../../../../api-client/crypto-markets";
import { MISSING_VALUE } from "../../../../utils/format";
import { getLanguage, setLanguage } from "../../../../i18n";
import { getTableWidth } from "../../../../components/ui/table-layout";
import { createDataTableCsv } from "../../../../components/data-table/export";
import { fetchDefiTvl } from "./client";
import { buildDefiColumns, buildDefiRows } from "./defi";
import { buildCryptoColumns, buildCryptoRows, CRYPTO_SORT_OPTIONS, sortCryptoRows, withCryptoSupply } from "./model";

const asset = (code: string, rank: number, marketCap: number): CryptoMarketAsset => ({
  symbol: `${code}-USD`, code, name: code, rank, kind: "stablecoin", marketCap, price: 0.98,
  previousClose: null, change: null, changePercent: null, dayHigh: null, dayLow: null, volume24h: null,
  circulatingSupply: marketCap / 0.98, maxSupply: null, high52w: null, low52w: null, yearAgoPrice: null,
  quoteTime: null, history: null,
});

test("the crypto board orders displayed caps and does not value a USD supply total twice", () => {
  const rows = buildCryptoRows([asset("SMALL", 1, 980), asset("LARGE", 2, 1_960)], "stablecoin", new Map());
  const supplied = withCryptoSupply(rows, new Map([["SMALL", { supply: 1_000, supply7d: null, supply7dPercent: null,
    supply30d: null, supply30dPercent: null, supplyShare: null, pegType: "peggedUSD" }]]));
  expect(sortCryptoRows(supplied, CRYPTO_SORT_OPTIONS.mcap!).map(({ rank, code, marketCap }) => [rank, code, marketCap]))
    .toEqual([[1, "LARGE", 1_960], [2, "SMALL", 980]]);
});

test("no attribution is inferred when a range has no venue observations", () => {
  const time = "2026-12-04T06:00:00Z";
  const range = { low: 0.97, high: 1, lowAt: time, highAt: time, start: time, end: time, venuesPending: true };
  expect(buildCryptoRows([{ ...asset("COIN", 1, 980), range24h: range }], "stablecoin", new Map())[0])
    .toMatchObject({ low24h: 0.97, high24h: 1, low24hVenueText: MISSING_VALUE, high24hVenueText: MISSING_VALUE });
});

test("negative protocol revenue keeps the DeFi board readable while invalid figures are rejected", async () => {
  const asOf = "2026-12-15";
  const generatedAt = "2026-12-16T00:00:00Z";
  const total = { tvl: 100, change7d: null, change30d: null, change7dPercent: null, change30dPercent: null };
  const chain = { ...total, name: "Ethereum", tokenSymbol: "ETH", share: 100 };
  const protocol = {
    ...total, name: "Spark", category: "Lending", chains: 1, change1dPercent: null,
    fees24h: 10, revenue24h: -2, revenue7d: -5, revenue30d: -6,
  };
  const data: DefiTvlPayload = {
    version: 1, generatedAt, fetchedAt: generatedAt, asOf, status: "available",
    source: { name: "Fixture", url: "https://example.test" }, total, protocols: [protocol],
    protocolsAsOf: generatedAt, incomeAsOf: generatedAt, chains: [chain], history: null, warnings: [],
  };
  const read = (override: Partial<DefiTvlPayload> = {}) => fetchDefiTvl({ getCloudDefiTvl: async () => ({ ...data, ...override }) });
  const valid = await read();
  expect(valid.total?.tvl).toBe(100);
  expect(buildDefiRows(valid, "protocol")[0]).toMatchObject({ revenue24h: -2, revenue7d: -5, revenue30d: -6 });
  await expect(read({ total: { ...total, tvl: -1 } })).rejects.toThrow("invalid DeFi TVL");
  await expect(read({ chains: [{ ...chain, tvl: -1 }] })).rejects.toThrow("invalid DeFi TVL");
  for (const invalid of [{ fees24h: -1 }, { fees7d: -1 }, { fees30d: -1 }, { revenue7d: Infinity }, { tvl: -1 }]) {
    await expect(read({ protocols: [{ ...protocol, ...invalid }] })).rejects.toThrow("invalid DeFi TVL");
  }
});

test("translated headings fit before columns are dropped and the full CSV keeps its original headings", () => {
  const previous = getLanguage();
  const csv = () => createDataTableCsv({
    columns: buildCryptoColumns(85), items: [1], renderCell: (_, column) => ({ text: column.id }),
  });
  try {
    setLanguage("en");
    const original = csv();
    setLanguage("zh-CN");
    for (const width of [85, 110, 160, 240]) {
      for (const columns of [buildCryptoColumns(width), buildDefiColumns(width, "protocol", true)]) {
        const drawn = columns.map((column) => ({ ...column, label: column.displayLabel ?? column.label }));
        expect(getTableWidth(drawn)).toBeLessThanOrEqual(width);
      }
    }
    expect(csv()).toBe(original);
  } finally {
    setLanguage(previous);
  }
});
