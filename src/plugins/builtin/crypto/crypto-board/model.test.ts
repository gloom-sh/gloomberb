import { expect, test } from "bun:test";
import type { CryptoMarketAsset } from "../../../../api-client/crypto-markets";
import { MISSING_VALUE } from "../../../../utils/format";
import { buildCryptoRows, CRYPTO_SORT_OPTIONS, sortCryptoRows, withCryptoSupply } from "./model";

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
