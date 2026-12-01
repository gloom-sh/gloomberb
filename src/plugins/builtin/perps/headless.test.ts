import { expect, test } from "bun:test";
import type { PerpDepthPayload, PerpLiquidationsPayload } from "../../../api-client/perps";
import type { HeadlessPaneContext } from "../../../types/headless";
import { createTestDataProvider } from "../../../test-support/data-provider";
import { perpsHeadless } from "./headless";

const book = (venue: string, symbol: string, observedAt: string, reach: number) => ({
  marketId: `${venue}:${symbol}`, venue, symbol, dex: "", quoteCurrency: "USDT", stale: false, bucket: "2026-12-01T20:00:00.000Z", observedAt, sourceAsOf: observedAt,
  mid: 86_000, bid05: 10e6, ask05: 11e6, bid1: 20e6, ask1: 21e6, bid2: 30e6, ask2: 31e6, bidReach: reach, askReach: 0.05, levels: 1000, grouping: null,
});
const envelope = { status: "ok", baseAsset: "BTC", asOf: "2026-12-01T20:21:00.000Z", notes: [], locked: false, access: "pro" as const };
const depth: PerpDepthPayload = { ...envelope, history: [], sources: [],
  rows: [book("binance", "BTCUSDT", "2026-12-01T20:15:00.000Z", 0.012), book("hyperliquid", "BTC", "2026-12-01T20:21:00.000Z", 0.05)] };
const liquidations: PerpLiquidationsPayload = { ...envelope, from: "2026-11-24T20:21:00.000Z", collectingSince: "2026-10-01T00:00:00.000Z", hourly: [], streams: [],
  totals: { long24h: 2e6, short24h: 1e6, long7d: 9e6, short7d: 5e6, count24h: 30, count7d: 140 },
  markets: [{ marketId: "okx:BTC-USDT-SWAP", venue: "okx", symbol: "BTC-USDT-SWAP", dex: "", quoteCurrency: "USDT", long24h: 2e6, short24h: 1e6, long7d: 9e6, short7d: 5e6, count24h: 30, count7d: 140, lastEventAt: "2026-12-01T19:58:00.000Z" }],
  largest: [{ marketId: "binance:BTCUSDT", venue: "binance", symbol: "BTCUSDT", dex: "", side: "long", priceKind: "fill", price: 85_900, quantity: 3, notionalUsd: 257_700, eventAt: "2026-12-01T18:02:00.000Z", receivedAt: "2026-12-01T18:02:01.000Z" }],
} as PerpLiquidationsPayload;

const load = (tab: string) => perpsHeadless.load({ rawArgument: "BTC", argument: "BTC", symbols: [], options: { tab } }, {
  signal: new AbortController().signal,
  config: {} as HeadlessPaneContext["config"],
  marketData: createTestDataProvider(),
  apiClient: { getCloudPerpsDepth: async () => depth, getCloudPerpsLiquidations: async () => liquidations } as unknown as HeadlessPaneContext["apiClient"],
});

test("each depth and liquidation row cites its own venue and time, and a book's bands stay numbers beside their floor flag", async () => {
  const books = (await load("depth")).sections.find((section) => section.title === "Order books")!;
  expect(books).toMatchObject({ rowSourceKey: "venueName", rowSymbolKey: "marketId", rowAsOfKey: "observedAt" });
  expect(books.rows?.map((row) => [row.venueName, row.observedAt, row.bid2, row.floorBands])).toEqual([
    ["Binance", "2026-12-01T20:15:00.000Z", 30e6, "Bid 2% USD"],
    ["Hyperliquid", "2026-12-01T20:21:00.000Z", 30e6, ""],
  ]);
  const sections = (await load("liquidations")).sections;
  expect(sections.find((section) => section.title === "By contract")).toMatchObject({ rowSourceKey: "venueName", rowAsOfKey: "lastEventAt", rows: [{ venueName: "OKX" }] });
  expect(sections.find((section) => section.title === "Largest prints")).toMatchObject({ rowSourceKey: "venueName", rowAsOfKey: "eventAt", rows: [{ venueName: "Binance" }] });
});
