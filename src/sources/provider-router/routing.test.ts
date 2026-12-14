import { describe, expect, test } from "bun:test";
import { getRouterEntityKey } from "./cache";
import { isCloudRealtimeInstrument } from "./quote-route";
import { makeRouterRequestIdentity } from "./routing";

const deps = { getEntityKey: getRouterEntityKey };

describe("router request identity", () => {
  test("uses the same canonical variant for cache and revalidation identity", () => {
    const identity = makeRouterRequestIdentity(deps, {
      kind: "options-chain",
      ticker: "aapl",
      variantParts: [["exchange", "NASDAQ"], ["expiration", 1_800_000_000]],
    });

    expect(identity).toEqual({
      kind: "options-chain",
      entityKey: "AAPL",
      variantKey: "exchange=NASDAQ;expiration=1800000000",
      revalidationKey: "options-chain|AAPL|exchange=NASDAQ;expiration=1800000000",
    });
  });

  test("does not collapse concurrent exchange variants", () => {
    const nasdaq = makeRouterRequestIdentity(deps, {
      kind: "holders",
      ticker: "shop",
      variantParts: [["exchange", "NASDAQ"]],
    });
    const tsx = makeRouterRequestIdentity(deps, {
      kind: "holders",
      ticker: "shop",
      variantParts: [["exchange", "TSX"]],
    });

    expect(nasdaq.entityKey).toBe(tsx.entityKey);
    expect(nasdaq.variantKey).not.toBe(tsx.variantKey);
    expect(nasdaq.revalidationKey).not.toBe(tsx.revalidationKey);
  });
});

describe("cloud realtime instrument routing", () => {
  test("recognizes CME Group futures and live US indices without pulling non-CME or foreign venues", () => {
    for (const target of [
      { symbol: "ES=F", exchange: "CME" },
      { symbol: "ES1", exchange: "" },
      { symbol: "ESZ26.CME", exchange: "" },
      { symbol: "ZC=F", exchange: "CBT", context: { instrument: { symbol: "ZC=F", currency: "USX", secType: "FUT" } } },
      { symbol: "CLF27.NYM", exchange: "NYM" },
      { symbol: "GC=F", exchange: "CMX" },
      { symbol: "^GSPC", exchange: "SNP" },
      { symbol: "^VIX", exchange: "CXI" },
      { symbol: "^TNX", exchange: "" },
    ]) {
      expect(isCloudRealtimeInstrument(target), target.symbol).toBe(true);
    }

    for (const target of [
      { symbol: "KC=F", exchange: "NYB" },
      { symbol: "VX1", exchange: "CFE" },
      { symbol: "^FTSE", exchange: "LSE" },
      { symbol: "^N225", exchange: "JPX" },
      { symbol: "VOD.L", exchange: "LSE" },
    ]) {
      expect(isCloudRealtimeInstrument(target), target.symbol).toBe(false);
    }
  });
});
